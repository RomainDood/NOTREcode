import { contribute, type Contribution } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { questionsList } from '@notrecode/agent-loop/questions'
import { runsList } from '@notrecode/runs/contracts'
import { threadsGet } from '@notrecode/threads/contracts'
import { Clock, Effect, type FileSystem } from 'effect'
import {
  type LandAllOutcome,
  type LandingProject,
  type LandingRow,
  type Workspace,
  type WorkspaceRepo,
  baseBookmarkName,
  workspaceRepos,
  workspacesAutoLand,
  workspacesIntegrate,
  workspacesLandAll,
  workspacesLanding,
  workspacesLandReady,
  workspacesRevision,
} from './contracts.ts'
import { publishAutoLanded } from './notification.ts'
import type { Git } from './git.ts'
import type { Jj } from './jj.ts'
import { type LandingFacts, LandingModel } from './landing-model.ts'
import type { WorkspaceStore } from './store.ts'

/** DSH's default stale window: work main moved past and nobody touched for a week is not offered as Ready. */
const defaultStaleAfterDays = 7

/** jj processes one board read keeps running at once: two per workspace, bounded so a 600-workspace read stays polite. */
const readConcurrency = 4

/** One pending revision per line: conflict, emptiness, committer time (epoch seconds), the description's first line. */
const pendingTemplate = String.raw`if(conflict, "c", "-") ++ "\t" ++ if(empty, "e", "-") ++ "\t" ++ committer.timestamp().utc().format("%s") ++ "\t" ++ description.first_line() ++ "\n"`

interface RepoFacts {
  readonly pending: number
  readonly conflicted: number
  readonly undescribed: number
  readonly behind: number | null
  readonly changedAt: number | null
}

const parsePending = (output: string): Omit<RepoFacts, 'behind'> => {
  const lines = output
    .split('\n')
    .filter(line => line !== '')
    .map(line => {
      const [conflict = '-', empty = '-', seconds = '', ...description] = line.split('\t')
      return { conflicted: conflict === 'c', empty: empty === 'e', at: Number(seconds) * 1000, description: description.join('\t') }
    })
    .filter(revision => !revision.empty)
  const times = lines.map(revision => revision.at).filter(Number.isFinite)
  return {
    pending: lines.length,
    conflicted: lines.filter(revision => revision.conflicted).length,
    undescribed: lines.filter(revision => LandingModel.isPlaceholder(revision.description)).length,
    changedAt: times.length === 0 ? null : Math.max(...times),
  }
}

const projectName = (project: string): string =>
  project
    .split('/')
    .filter(part => part !== '')
    .at(-1) ?? project

/**
 * `workspaces.landing` and `workspaces.landAll`: the landing board across every project (DSH's Workspaces page, GitHub's
 * pull request dashboard), read from the workspace records, two VCS reads per repository and the thread's runs and
 * questions. A repository that cannot be read leaves its row's counts unknown instead of failing the board.
 */
export const landingContributions = (deps: {
  readonly store: WorkspaceStore
  readonly jj: Jj
  readonly git: Git
  readonly fs: FileSystem.FileSystem
}): ReadonlyArray<Contribution> => {
  const { store, jj, git, fs } = deps

  const isGit = (repo: WorkspaceRepo) => repo.vcs === 'git'

  const repoFacts = (repo: WorkspaceRepo): Effect.Effect<RepoFacts> =>
    Effect.gen(function* () {
      if (isGit(repo)) {
        const revisions = yield* git.revisions({ cwd: repo.path, base: repo.base })
        const newest = yield* git.text(['log', '-1', '--format=%ct', `${repo.base}..HEAD`], { cwd: repo.path })
        const behind = yield* git.text(['rev-list', '--count', `HEAD..${repo.base}`], { cwd: repo.path })
        const work = revisions.filter(revision => !revision.empty)
        return {
          pending: work.length,
          conflicted: work.filter(revision => revision.conflicted).length,
          undescribed: work.filter(revision => LandingModel.isPlaceholder(revision.description)).length,
          behind: Number.isFinite(Number(behind)) ? Number(behind) : null,
          changedAt: newest === '' ? null : Number(newest) * 1000,
        }
      }
      // A read records nothing: snapshotting each working copy wrote one jj operation per workspace, every one waiting on
      // the repository's lock while any busy working copy was scanned (owner r70 #2). The board shows what jj last
      // recorded; the workspace's own next jj command records newer edits.
      const pending = parsePending(
        yield* jj.text(['log', '-r', `(${repo.base})..@`, '--no-graph', '-T', pendingTemplate], { cwd: repo.path, ignoreWorkingCopy: true }),
      )
      const behind = yield* jj
        .text(['log', '-r', `(@..(${repo.base})) ~ empty()`, '--no-graph', '-T', '"x"'], { cwd: repo.path, ignoreWorkingCopy: true })
        .pipe(
          Effect.map(marks => marks.length),
          Effect.orElseSucceed(() => null),
        )

      return { ...pending, behind }
    }).pipe(Effect.orElseSucceed((): RepoFacts => ({ pending: 0, conflicted: 0, undescribed: 0, behind: null, changedAt: null })))

  const withRepos = (workspace: Workspace) =>
    workspace.vcs === 'multi' ? Effect.map(store.repos(workspace.thread), repos => ({ ...workspace, repos })) : Effect.succeed(workspace)

  /** Who is working and who waits on the person: `unknown` when neither the runs nor the questions plugin answered. */
  const activity = Effect.gen(function* () {
    const kernel = yield* Kernel
    const runs = yield* kernel.invoke(runsList, { states: ['queued', 'running', 'waitingApproval'], limit: 1000 }).pipe(Effect.option)
    const questions = yield* kernel.invoke(questionsList, { status: 'open', limit: 200 }).pipe(Effect.option)

    const working = new Set<string>()
    const waiting = new Map<string, 'question' | 'approval'>()
    for (const run of runs._tag === 'Some' ? runs.value : []) {
      if (run.threadId === null) continue
      if (run.state === 'waitingApproval') waiting.set(run.threadId, 'approval')
      else working.add(run.threadId)
    }
    for (const question of questions._tag === 'Some' ? questions.value : []) if (question.threadId !== null) waiting.set(question.threadId, 'question')
    return { working, waiting, known: runs._tag === 'Some' || questions._tag === 'Some' }
  })

  type Live = Effect.Success<typeof activity>

  /** One workspace's row: its repositories read, its thread's runs and questions, then one classification. */
  const rowOf = (recorded: Workspace, live: Live, staleAfterDays: number) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const now = yield* Clock.currentTimeMillis
      const workspace = yield* withRepos(recorded)
      const missing = !(yield* fs.exists(workspace.path).pipe(Effect.orElseSucceed(() => false)))
      const perRepo = missing ? [] : yield* Effect.forEach(workspaceRepos(workspace), repoFacts, { concurrency: 1 })
      const behinds = perRepo.map(each => each.behind)
      const times = perRepo.flatMap(each => (each.changedAt === null ? [] : [each.changedAt]))
      const facts: LandingFacts = {
        pending: perRepo.reduce((sum, each) => sum + each.pending, 0),
        conflicted: perRepo.reduce((sum, each) => sum + each.conflicted, 0),
        undescribed: perRepo.reduce((sum, each) => sum + each.undescribed, 0),
        behind: behinds.length === 0 || behinds.includes(null) ? null : behinds.reduce<number>((sum, each) => sum + (each ?? 0), 0),
        changedAt: times.length === 0 ? null : Math.max(...times),
        missing,
        working: live.working.has(workspace.thread),
        waiting: live.waiting.get(workspace.thread) ?? null,
      }
      const base = baseBookmarkName(workspace.base)
      const verdict = LandingModel.classify({ facts, now, staleAfterDays, base })
      const title = yield* kernel.invoke(threadsGet, { thread: workspace.thread }).pipe(
        Effect.map(thread => thread.title),
        Effect.orElseSucceed(() => ''),
      )

      return {
        thread: workspace.thread,
        title,
        workspace: workspace.name,
        path: workspace.path,
        base,
        pending: facts.pending,
        behind: facts.behind,
        state: verdict.state,
        reason: verdict.reason,
        changedAt: facts.changedAt,
      } satisfies LandingRow
    })

  const board = (input: { readonly project?: string | undefined; readonly staleAfterDays?: number | undefined }) =>
    Effect.gen(function* () {
      const staleAfterDays = input.staleAfterDays ?? defaultStaleAfterDays
      const workspaces = yield* store.list(input.project)
      const live = yield* activity
      const auto = yield* store.autoLand()
      const rows = yield* Effect.forEach(
        workspaces,
        recorded => Effect.map(rowOf(recorded, live, staleAfterDays), row => ({ project: recorded.project, row })),
        { concurrency: readConcurrency },
      )

      const byProject = Map.groupBy(rows, entry => entry.project)
      const projects = [...byProject].map(([project, entries]): LandingProject => {
        const ordered = LandingModel.order(entries.map(entry => entry.row))
        return { project, name: projectName(project), counts: LandingModel.counts(ordered), autoLand: auto.has(project), rows: ordered }
      })
      return { projects: LandingModel.orderProjects(projects), activity: live.known ? ('known' as const) : ('unknown' as const) }
    })

  /** One auto-landing, as the inbox shows it: what landed, and how to take it back. */
  const announce = (input: { readonly row: LandingRow; readonly project: string; readonly revisions: ReadonlyArray<{ readonly changeId: string }> }) =>
    publishAutoLanded({
      thread: input.row.thread,
      title: `Landed “${input.row.title === '' ? input.row.workspace : input.row.title}” on ${input.row.base}`,
      body: `${input.revisions.length} revision(s) landed by Auto in ${projectName(input.project)}. To take them back: \`jj revert -r '${input.revisions
        .map(revision => revision.changeId.slice(0, 12))
        .join(' | ')}' --onto ${input.row.base}\` in ${input.project}. To stop it, turn Auto off for ${projectName(input.project)} in Workspaces.`,
    })

  const landReady = (input: { readonly thread: string; readonly checkedCommit: string }) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const recorded = yield* store.get(input.thread)
      const skipped = (note: string) => ({ outcome: 'skipped' as const, note })
      if (!(yield* store.autoLand()).has(recorded.project)) return skipped(`Auto is off for ${projectName(recorded.project)}.`)
      const current = yield* kernel.invoke(workspacesRevision, { thread: input.thread }).pipe(Effect.option)
      if (current._tag === 'None' || current.value.commitId !== input.checkedCommit)
        return skipped('The checks passed on an older revision than the workspace holds now.')
      // The caller is this thread's own stop hook: its turn is ending, so it does not count as working.
      const live = yield* activity
      live.working.delete(input.thread)
      const row = yield* rowOf(recorded, live, defaultStaleAfterDays)
      if (row.state !== 'ready') return skipped(row.reason === '' ? `It is ${row.state}, not ready.` : row.reason)
      const landed = yield* kernel.invoke(workspacesIntegrate, { thread: input.thread }).pipe(Effect.option)
      if (landed._tag === 'None') return skipped(`It did not land: run \`notre workspaces integrate ${input.thread}\` to see why.`)
      if (landed.value.conflicts.length > 0)
        return { outcome: 'conflicted' as const, note: `${landed.value.conflicts.length} conflicted revision(s) against ${landed.value.base}; nothing moved.` }
      if (!landed.value.baseAdvanced) return skipped(landed.value.note ?? `${landed.value.base} did not move.`)
      yield* announce({ row, project: recorded.project, revisions: landed.value.revisions })

      return { outcome: 'landed' as const, note: `Landed ${landed.value.revisions.length} revision(s) on ${landed.value.base}.` }
    })

  return [
    contribute(workspacesLanding).impl({ name: 'workspace', strength: 'default', run: input => board(input) }),
    contribute(workspacesAutoLand).impl({
      name: 'workspace',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          yield* store.setAutoLand({ project: input.project, enabled: input.enabled, at: yield* Clock.currentTimeMillis })

          return { project: input.project, enabled: input.enabled }
        }),
    }),
    contribute(workspacesLandReady).impl({ name: 'workspace', strength: 'default', run: input => landReady(input) }),
    contribute(workspacesLandAll).impl({
      name: 'workspace',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const read = yield* board({ project: input.project })
          const ready = read.projects.flatMap(project => project.rows).filter(row => row.state === 'ready')
          if (input.confirm !== true)
            return {
              project: input.project,
              outcomes: ready.map((row): LandAllOutcome => ({
                thread: row.thread,
                title: row.title,
                outcome: 'planned',
                note: `Lands ${row.pending} onto ${row.base}`,
              })),
            }
          // One after the other, oldest change first: each landing moves the base the next one rebases onto.
          const outcomes = yield* Effect.forEach(
            ready.toReversed(),
            row =>
              kernel.invoke(workspacesIntegrate, { thread: row.thread }).pipe(
                Effect.map((landed): LandAllOutcome =>
                  landed.conflicts.length > 0
                    ? { thread: row.thread, title: row.title, outcome: 'conflicted', note: `${landed.conflicts.length} conflicted against ${landed.base}` }
                    : landed.baseAdvanced
                      ? { thread: row.thread, title: row.title, outcome: 'landed', note: `Landed ${landed.revisions.length} on ${landed.base}` }
                      : { thread: row.thread, title: row.title, outcome: 'failed', note: landed.note ?? `${landed.base} did not move` },
                ),
                Effect.catch(error =>
                  Effect.succeed<LandAllOutcome>({
                    thread: row.thread,
                    title: row.title,
                    outcome: 'failed',
                    note:
                      'hint' in error && typeof error.hint === 'string'
                        ? error.hint
                        : `It did not land: run \`notre workspaces integrate ${row.thread}\` to see why.`,
                  }),
                ),
              ),
            { concurrency: 1 },
          )

          return { project: input.project, outcomes }
        }),
    }),
  ]
}
