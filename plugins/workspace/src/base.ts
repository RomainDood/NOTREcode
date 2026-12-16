import { Effect, Option } from 'effect'
import { JjCommandFailed } from './command-errors.ts'
import type { Jj } from './jj.ts'

/**
 * A thread workspace starts on the repository's landed line. A local `main` bookmark can be conflicted (a local move
 * raced a git import, or another tool landed directly on it) or ahead of `origin` with unpushed commits. Creation
 * resolves the base from the remote-tracking tip in those cases, without touching local `main`; the thread's notice
 * offers the repair as a separate press.
 */

/** A recorded base selector that names one local bookmark (`main`, `main@origin`, `trunk()`), else null. */
export const localBaseBookmark = (selector: string): string | null => {
  if (selector.includes('@')) {
    const match = /^(.+)@([A-Za-z0-9._-]+)$/u.exec(selector)
    const name = match?.[1]
    return name !== undefined && /^[A-Za-z0-9][A-Za-z0-9._/-]*$/u.test(name) && !/^(?:[0-9a-f]{7,64}|[k-z]{8,64})$/iu.test(name) ? name : null
  }
  return /^[A-Za-z0-9][A-Za-z0-9._/-]*$/u.test(selector) && !/^(?:[0-9a-f]{7,64}|[k-z]{8,64})$/iu.test(selector) ? selector : null
}

/** The local bookmark a workspace base lands on: `main` for `main` or `main@origin`, else the selector itself. */
export const baseBookmarkName = (selector: string): string => localBaseBookmark(selector) ?? selector

type BaseState = 'clean' | 'conflicted' | 'ahead' | 'diverged'

interface BaseInspection {
  readonly state: BaseState
  /** Local bookmark name (`main`), or the selector itself when it is not a plain bookmark. */
  readonly base: string
  /** Remote-tracking selector (`main@origin`, `trunk()`), null when none resolves. */
  readonly remote: string | null
  /** Commits local base has that its remote does not. */
  readonly ahead: number
  /** Commits the remote has that local base does not. */
  readonly behind: number
}

interface ResolvedCommit {
  readonly commit: Option.Option<string>
  readonly failure: Option.Option<JjCommandFailed>
  readonly conflicted: boolean
}

interface RemoteBase {
  readonly selector: string
  readonly commit: string
}

const resolveCommit = (jj: Jj, project: string, revset: string): Effect.Effect<ResolvedCommit> =>
  Effect.result(jj.text(['log', '--no-graph', '-r', revset, '-T', 'commit_id'], { cwd: project, ignoreWorkingCopy: true })).pipe(
    Effect.map(result => {
      if (result._tag === 'Success') {
        const commit = result.success.trim()
        return { commit: commit === '' ? Option.none<string>() : Option.some(commit), failure: Option.none<JjCommandFailed>(), conflicted: false }
      }
      const conflicted = result.failure.kind === 'conflicted-bookmark' || /Name [`"][^`"]+[`"] is conflicted/u.test(result.failure.stderr)
      return { commit: Option.none<string>(), failure: Option.some(result.failure), conflicted }
    }),
  )

const failureOf = (failure: Option.Option<JjCommandFailed>, command: string, hint: string): JjCommandFailed =>
  failure.pipe(
    Option.getOrElse(
      () =>
        new JjCommandFailed({
          command,
          exitCode: -1,
          stderr: '',
          hint,
        }),
    ),
  )

/** The remote-tracking tip of a local bookmark: `<name>@origin`, else the remote bookmark `trunk()` names for it. */
const remoteBaseOf = Effect.fn('workspace base remote')(function* (jj: Jj, project: string, name: string, pluginBase: string) {
  const origin = yield* resolveCommit(jj, project, `${name}@origin`)
  if (Option.isSome(origin.commit)) return Option.some({ selector: `${name}@origin`, commit: origin.commit.value })
  // A repository with no origin remote (or a different default remote) can still name its trunk; trunk() on a
  // repository with no remotes resolves to the virtual root, which is no base to branch from. Only a trunk-like base
  // (the plugin's base or `main`) falls back to trunk(), and only when trunk() actually names that branch: an explicit
  // side bookmark never borrows main's tip, and a ledger of another branch never answers `main`.
  if (name !== pluginBase && name !== 'main') return Option.none<RemoteBase>()
  const trunk = yield* Effect.result(
    jj.text(
      [
        'log',
        '--no-graph',
        '-r',
        'trunk() ~ root()',
        '-T',
        'commit_id ++ "\\t" ++ remote_bookmarks.map(|b| stringify(b.name() ++ "@" ++ b.remote())).join(" ")',
      ],
      { cwd: project, ignoreWorkingCopy: true },
    ),
  )
  if (trunk._tag === 'Failure') return Option.none<RemoteBase>()
  const [commit = '', refs = ''] = trunk.success.trim().split('\t')
  if (commit === '') return Option.none<RemoteBase>()
  const ref = refs.split(' ').find(candidate => candidate.startsWith(`${name}@`) && !candidate.endsWith('@git'))
  if (ref === undefined) return Option.none<RemoteBase>()

  return Option.some({ selector: ref, commit })
})

/** How many commits of `left` are reachable from `left` but not from `right`. A failed read fails, never reads zero. */
const uniqueCommits = (jj: Jj, project: string, left: string, right: string): Effect.Effect<number, JjCommandFailed> =>
  jj
    .text(['log', '--no-graph', '-r', `(::(${left})) ~ (::(${right}))`, '-T', '"x\\n"'], { cwd: project, ignoreWorkingCopy: true })
    .pipe(Effect.map(output => output.split('\n').filter(line => line.trim() !== '').length))

/** Every revision a conflicted bookmark points at, and their maximal heads, newest first with a stable tie-break. */
const conflictedBookmark = Effect.fn('workspace base conflicted')(function* (jj: Jj, project: string, bookmark: string) {
  const sides = (yield* jj.text(
    [
      'bookmark',
      'list',
      `exact:${bookmark}`,
      '-T',
      'if(conflict, removed_targets.map(|c| c.commit_id()).join(" ") ++ " " ++ added_targets.map(|c| c.commit_id()).join(" "), "")',
    ],
    { cwd: project, ignoreWorkingCopy: true },
  ))
    .split(/\s+/u)
    .filter(side => side !== '')
  if (sides.length === 0) return { sides: [], heads: [] }
  const listed = yield* jj.text(
    ['log', '--no-graph', '-r', `heads(${sides.join(' | ')})`, '-T', 'commit_id ++ "\\t" ++ committer.timestamp().utc().format("%s") ++ "\\n"'],
    { cwd: project, ignoreWorkingCopy: true },
  )
  const heads = listed
    .split('\n')
    .map(line => line.trim())
    .filter(line => line !== '')
    .flatMap(line => {
      const [commit, seconds] = line.split('\t')
      if (commit === undefined || commit === '') return []
      const timestamp = Number(seconds)
      return [{ commit, timestamp: Number.isFinite(timestamp) ? timestamp : 0 }]
    })
    .toSorted((left, right) => right.timestamp - left.timestamp || right.commit.localeCompare(left.commit))

  return { sides, heads }
})

const backupName = (bookmark: string, commit: string) => `keep/${bookmark.replaceAll('/', '-')}-${commit.slice(0, 12)}`

/**
 * Settles a conflicted local bookmark to one revision and returns its commit id. One head is settled as before; when
 * the sides sit on different lines the newest head wins (stable tie-break). Every side that is not an ancestor of the
 * winner is preserved under a `keep/<bookmark>-<short>` bookmark first, so creation never fails on repository state.
 */
const settleConflictedBookmark = Effect.fn('workspace base settle')(function* (jj: Jj, project: string, bookmark: string, failure: JjCommandFailed) {
  const conflict = yield* conflictedBookmark(jj, project, bookmark)
  const [head] = conflict.heads
  if (head === undefined)
    return yield* Effect.fail(
      new JjCommandFailed({
        command: failure.command,
        exitCode: failure.exitCode,
        stderr: failure.stderr,
        hint: `\`${bookmark}\` is conflicted and has no target to settle on in ${project}: set it with \`jj bookmark set ${bookmark} -r <revision>\`, then create the workspace again`,
      }),
    )
  const backedUp = (yield* Effect.forEach(
    [...new Set(conflict.sides)].filter(side => side !== head.commit),
    side =>
      Effect.gen(function* () {
        const unique = yield* uniqueCommits(jj, project, side, head.commit)
        if (unique === 0) return []
        const backup = backupName(bookmark, side)
        yield* jj.text(['bookmark', 'set', '--allow-backwards', '-r', side, '--', backup], { cwd: project, ignoreWorkingCopy: true })

        return [backup]
      }),
    { concurrency: 1 },
  )).flat()
  yield* jj.text(['bookmark', 'set', '--allow-backwards', '-r', head.commit, '--', bookmark], { cwd: project, ignoreWorkingCopy: true })
  yield* Effect.logInfo(`workspace base: settled conflicted bookmark ${bookmark} to ${head.commit} in ${project}`)

  return { revision: head.commit, backedUp }
})

/**
 * What the repository's local base bookmark looks like next to its remote-tracking tip. Read-only and never fails: a
 * read that cannot answer reads as clean so a notice never hides a working thread.
 */
export class JjBase {
  static readonly inspect = Effect.fn('workspace base inspect')(function* (
    jj: Jj,
    options: { readonly project: string; readonly base: string; readonly pluginBase: string },
  ) {
    const clean: BaseInspection = { state: 'clean', base: options.base, remote: null, ahead: 0, behind: 0 }
    const name = localBaseBookmark(options.base)
    if (name === null) return clean
    const local = yield* resolveCommit(jj, options.project, name)
    const remote = yield* remoteBaseOf(jj, options.project, name, options.pluginBase)
    const remoteSelector = Option.getOrNull(Option.map(remote, each => each.selector))
    if (local.conflicted) return { state: 'conflicted', base: name, remote: remoteSelector, ahead: 0, behind: 0 } satisfies BaseInspection
    if (Option.isNone(local.commit)) return clean
    if (Option.isNone(remote)) return { ...clean, base: name } satisfies BaseInspection
    if (local.commit.value === remote.value.commit) return { ...clean, base: name, remote: remoteSelector } satisfies BaseInspection
    const ahead = yield* Effect.option(uniqueCommits(jj, options.project, local.commit.value, remote.value.commit))
    const behind = yield* Effect.option(uniqueCommits(jj, options.project, remote.value.commit, local.commit.value))
    if (Option.isNone(ahead) || Option.isNone(behind))
      return { state: 'diverged', base: name, remote: remoteSelector, ahead: 0, behind: 0 } satisfies BaseInspection
    if (ahead.value === 0) return { ...clean, base: name, remote: remoteSelector } satisfies BaseInspection
    const state: BaseState = behind.value > 0 ? 'diverged' : 'ahead'

    return { state, base: name, remote: remoteSelector, ahead: ahead.value, behind: behind.value } satisfies BaseInspection
  })

  /**
   * Picks the base a new jj workspace branches from: the requested base when it matches the remote-tracking tip (or no
   * remote exists), else that tip (`main@origin`, or `trunk()` for a trunk-like base); with no remote at all a conflict
   * settles to its newest head and keeps the losing sides under backup bookmarks. The returned revision is an immutable
   * commit id, so `jj workspace add` never re-resolves an ambiguous bookmark.
   */
  static readonly resolve = Effect.fn('workspace base resolve')(function* (
    jj: Jj,
    options: { readonly project: string; readonly requested: string; readonly pluginBase: string },
  ) {
    if (localBaseBookmark(options.requested) === null) {
      const resolved = yield* resolveCommit(jj, options.project, options.requested)
      if (Option.isSome(resolved.commit)) return { base: options.requested, revision: resolved.commit.value }
      return yield* Effect.fail(
        failureOf(
          resolved.failure,
          `jj log -r ${options.requested}`,
          `\`${options.requested}\` resolved to no revision in ${options.project}; fetch or create it, then create the workspace again.`,
        ),
      )
    }
    const local = yield* resolveCommit(jj, options.project, options.requested)
    const remote = yield* remoteBaseOf(jj, options.project, options.requested, options.pluginBase)
    if (local.conflicted) {
      if (Option.isSome(remote)) {
        yield* Effect.logInfo(
          `workspace base: ${options.requested} is conflicted in ${options.project}, starting from ${remote.value.selector} without moving it`,
        )
        return { base: remote.value.selector, revision: remote.value.commit }
      }
      const failure = failureOf(local.failure, `jj log -r ${options.requested}`, `\`${options.requested}\` is conflicted in ${options.project}.`)
      const settled = yield* settleConflictedBookmark(jj, options.project, options.requested, failure)
      return { base: options.requested, revision: settled.revision }
    }
    if (Option.isSome(local.commit)) {
      if (Option.isSome(remote)) {
        if (local.commit.value === remote.value.commit) return { base: options.requested, revision: local.commit.value }
        yield* Effect.logInfo(
          `workspace base: ${options.requested} differs from ${remote.value.selector} in ${options.project}, starting from ${remote.value.selector}`,
        )
        return { base: remote.value.selector, revision: remote.value.commit }
      }
      return { base: options.requested, revision: local.commit.value }
    }
    if (Option.isSome(remote)) return { base: remote.value.selector, revision: remote.value.commit }
    return yield* Effect.fail(
      failureOf(
        local.failure,
        `jj log -r ${options.requested}`,
        `\`${options.requested}\` resolved to no revision in ${options.project}; fetch or create it, then create the workspace again.`,
      ),
    )
  })

  /**
   * Points local base bookmark at its remote-tracking tip when it is conflicted or differs from it, preserving every
   * local-only target under a deterministic `keep/<base>-<short>` bookmark first. A clean base changes nothing, and a
   * local move that lands between the reads stops the repair instead of overwriting it.
   */
  static readonly repair = Effect.fn('workspace base repair')(function* (
    jj: Jj,
    options: { readonly project: string; readonly base: string; readonly pluginBase: string },
  ) {
    const name = localBaseBookmark(options.base)
    if (name === null) return { repaired: false, base: options.base, remote: null, backedUp: [] }
    const local = yield* resolveCommit(jj, options.project, name)
    const remote = yield* remoteBaseOf(jj, options.project, name, options.pluginBase)
    if (Option.isNone(remote)) {
      if (!local.conflicted) return { repaired: false, base: name, remote: null, backedUp: [] }
      const failure = failureOf(local.failure, `jj log -r ${name}`, `\`${name}\` is conflicted in ${options.project}.`)
      const settled = yield* settleConflictedBookmark(jj, options.project, name, failure)
      return { repaired: true, base: name, remote: null, backedUp: settled.backedUp }
    }
    const targets = local.conflicted ? (yield* conflictedBookmark(jj, options.project, name)).sides : Option.toArray(local.commit)
    if (local.conflicted && targets.length === 0)
      return yield* new JjCommandFailed({
        command: `jj bookmark list exact:${name}`,
        exitCode: -1,
        stderr: '',
        hint: `\`${name}\` is conflicted in ${options.project} and its targets could not be read; nothing was moved. Run \`jj bookmark list ${name}\` there to see it, then repair again.`,
      })
    const backedUp = (yield* Effect.forEach(
      [...new Set(targets)],
      target =>
        Effect.gen(function* () {
          const unique = yield* uniqueCommits(jj, options.project, target, remote.value.commit)
          if (unique === 0) return []
          const backup = backupName(name, target)
          yield* jj.text(['bookmark', 'set', '--allow-backwards', '-r', target, '--', backup], { cwd: options.project, ignoreWorkingCopy: true })

          return [backup]
        }),
      { concurrency: 1 },
    )).flat()
    const clean = !local.conflicted && backedUp.length === 0
    if (!clean) {
      const current = yield* resolveCommit(jj, options.project, name)
      const moved = local.conflicted
        ? !current.conflicted
        : current.conflicted || Option.isNone(local.commit) || Option.isNone(current.commit) || local.commit.value !== current.commit.value
      if (moved)
        return yield* new JjCommandFailed({
          command: `jj bookmark set ${name}`,
          exitCode: -1,
          stderr: '',
          hint: `\`${name}\` changed while repairing it in ${options.project}: nothing was moved. Run the repair again once the landing or local move finishes.`,
        })
      yield* jj.text(['bookmark', 'set', '--allow-backwards', '-r', remote.value.commit, '--', name], {
        cwd: options.project,
        ignoreWorkingCopy: true,
      })
    }

    return { repaired: !clean, base: name, remote: remote.value.selector, backedUp }
  })
}
