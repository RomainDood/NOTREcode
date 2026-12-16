import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { activity, runKind, RunScope } from '@notrecode/runs/authoring'
import { runsFence, runsStart } from '@notrecode/runs/contracts'
import { Written } from '@notrecode/sync/contracts'
import { SyncStore } from '@notrecode/sync/store'
import { SyncReconcile } from '@notrecode/sync/reconcile'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { migrate } from '@notrecode/storage'
import { Array, Clock, Effect, FileSystem, Option, Path, Schema } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { SqlClient } from 'effect/sql'
import { WorkstreamCheck } from './check.ts'
import {
  operations,
  workstreamAsksCapture,
  workstreamAsksClose,
  workstreamAsksDecide,
  workstreamAsksGet,
  workstreamAsksList,
  workstreamAsksMerge,
  workstreamAsksStale,
  type ThreadWork,
  type WorkBackend,
  workstreamBackendPull,
  workstreamBackendWrite,
  workstreamBackends,
  workstreamBoard,
  workstreamChangelog,
  workstreamCheck,
  WorkstreamFailure,
  type HistoryEntry,
  workstreamHistory,
  workstreamIntake,
  workstreamProposals,
  workstreamSyncAfterLanding,
  workstreamRestore,
  workstreamLink,
  WorkstreamOptions,
  workstreamRecap,
  SyncPassInput,
  SyncPassResult,
  workstreamSync,
  workstreamThread,
  workstreamUnlink,
} from './contracts.ts'
import { projectionsOf } from './backend.ts'
import { internalNodesOf, localEntitiesOf, workstreamNormalizers, workstreamOwnership } from './sync-entities.ts'
import { migrationsWithSyncState, openSyncState } from './sync-state.ts'
import { Intake } from './intake.ts'
import { questionBoardOf } from '@notrecode/agent-loop/question-board'
import { Question, questionsBoard } from '@notrecode/agent-loop/questions'
import { WorkstreamBoard } from './board.ts'
import { type BoardFilter, WorkstreamFilters } from './filters.ts'
import { type AskLine, AskState, claimedOf, type WorkFile, WorkstreamMarkdown } from './markdown.ts'
import { proposeCaptures } from './asks.ts'
import { type FieldChange, WorkstreamHistory } from './history.ts'
import { askRowsOf } from './question-rows.ts'
import { waitingQuestionsOf } from './waiting-questions.ts'
import { WorkstreamStale } from './stale.ts'
import { WorkstreamRecap } from './recap.ts'
import { WorkstreamRepo } from './repo.ts'
import { makeBoardCacheStore, readCachedBoardRevisions } from './board-cache.ts'
import { makeLinkStore, migrations } from './store.ts'
import { workCard, workOpenCommand, workPanel, threadWorkChip } from './ui-metadata.ts'

const itemLines = {
  each: 'items',
  lines: ['{state} {text} — {workstreamTitle}[[ › {planTitle}]]'],
  empty: 'nothing changed in this window.',
}

/**
 * The board's one screen, declared as data (golden rule 16): what the person owes first, then one group per stage, each
 * row a short id, the title and the next action, and the command under a row that waits on the person. The asks listing
 * draws the same screen.
 */
const boardLines = [
  {
    each: 'groups',
    lines: [
      '{title} · {rows|count}',
      {
        each: 'rows',
        lines: [
          '  {id}  {title|brief:56|pad:58}[[  {next}]]',
          { when: '{command}', lines: ['              {command}'] },
          { each: 'questions', lines: ['              {question}'] },
          { each: 'questions', lines: [{ each: 'options', lines: ['                {label}: {text|brief:44}'] }] },
          { each: 'questions', lines: [{ when: 'recommended', lines: ['                recommended: {recommended}'] }] },
        ],
      },
    ],
    empty: 'nothing on the board: no work item or ask matches these filters.',
  },
  '',
  '{counts.needsYou} needs you · {counts.queued} queued · {counts.inProgress} in progress · {counts.built} built · {counts.landed} landed · {counts.closed} closed',
  'narrow: --stage <stage> --needs-you --kind ask|item --query <text> --limit N',
]

/** What the board and the asks listing read: the project selection, the thread's rows, and the filters every channel sets. */
type BoardInput = {
  readonly roots?: ReadonlyArray<string> | undefined
  readonly threadId?: string | undefined
  readonly since?: number | undefined
  readonly now?: number | undefined
} & BoardFilter

const exposures = exposeTools({
  name: 'workstream',
  entries: [
    {
      _tag: 'Tool',
      operation: workstreamBoard.id,
      cli: { flags: { threadId: 'thread', roots: { name: 'root', aliases: ['roots'] } } },
      render: { _tag: 'Text', lines: boardLines },
    },
    {
      _tag: 'Tool',
      operation: workstreamAsksList.id,
      render: { _tag: 'Text', lines: boardLines },
    },
    {
      _tag: 'Tool',
      operation: workstreamRestore.id,
      cli: { flags: { change: 'change' } },
      render: {
        _tag: 'Text',
        lines: [
          '{item} {field}: {from|default:—} → {to|default:—}[[ {applied|yes:restored|no:(preview: --apply writes it)}]]',
          '  {path}:{line}',
          '  - {before}',
          '  + {after}',
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: workstreamHistory.id,
      cli: { flags: { item: 'item', actor: 'actor' } },
      render: {
        _tag: 'Text',
        lines: [
          {
            each: 'entries',
            group: '{at|day}',
            lines: ['{at|ago|pad:9}{field|map:text=reworded,created=added,removed=dropped,status=state|pad:10}{title|brief:58|pad:60}{actor.name|brief:24}'],
            empty: 'no change in this window: --all reads the whole week, --since <ms> widens the time, or drop --item / --actor.',
          },
          { status: '[[{more|unless:0} more in the newest {commits} trunk commits — --all (7 days · up to 200) · --since <ms> · --json keeps every field]]' },
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: workstreamRecap.id,
      render: { _tag: 'Text', lines: [itemLines] },
    },
    {
      _tag: 'Tool',
      operation: workstreamChangelog.id,
      render: {
        _tag: 'Text',
        lines: [
          { each: 'lines', lines: ['{area}: {text} ({source})'], empty: 'nothing for users in this window.' },
          { each: 'missing', lines: ['no Changelog: line in {.}'] },
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: workstreamCheck.id,
      render: { _tag: 'Text', lines: [{ each: 'issues', lines: ['{path}:{line} {rule}: {message}'], empty: 'no workstream issue in {files} files.' }] },
    },
    {
      _tag: 'Tool',
      operation: workstreamBackends.id,
      render: {
        _tag: 'Text',
        lines: [
          {
            each: '',
            lines: ['{kind}  {id}'],
            empty: 'no tracker backend: enable one (`notre plugins list`); GitHub Issues comes first.',
          },
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: workstreamSync.id,
      render: {
        _tag: 'Text',
        lines: [
          '{from|head:8}..{to|head:8}  {backends|count} backend(s) · {projections|count} changed node(s)[[ · {skipped|unless:0} skipped (audience: internal)]]',
          {
            each: 'passes',
            lines: [
              '  {backend.id}  {plan.creates|count} create(s) · {plan.updates|count} update(s) · {plan.archives|count} archive(s) · {plan.proposals|count} proposal(s)[[ · run {runId|head:8}]]',
            ],
            empty: 'no tracker backend is registered: enable one (`notre plugins list`).',
          },
          {
            each: 'projections',
            lines: ['  {nodeId}  {status|pad:8}{title|brief:52|pad:54}{checklist|count:checked}/{checklist|count} done'],
            empty: 'nothing changed in this window: widen it with --from <rev>.',
          },
          {
            when: '{dryRun|map:true=1,false=}',
            lines: ['[[preview: nothing was written. Run `notre workstream sync --from {from|head:8} --no-dry-run` to write.]]'],
          },
          { when: '{dryRun|map:true=,false=1}', lines: ['[[written: each pass ran as a durable run (`notre runs list`).]]'] },
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: workstreamLink.id,
      cli: { flags: { threadId: 'thread' } },
      render: { _tag: 'Text', lines: [{ each: 'nodes', lines: ['{kind} {title}'] }] },
    },
    {
      _tag: 'Tool',
      operation: workstreamUnlink.id,
      cli: { flags: { threadId: 'thread' } },
      render: { _tag: 'Text', lines: [{ each: 'nodes', lines: ['{kind} {title}'], empty: 'no links left.' }] },
    },
    {
      _tag: 'Tool',
      operation: workstreamThread.id,
      cli: { flags: { threadId: 'thread' } },
      render: { _tag: 'Text', lines: [{ each: 'nodes', lines: ['{kind} {title} ({path})'], empty: 'this thread works on no workstream node.' }] },
    },
    {
      _tag: 'Tool',
      operation: workstreamAsksGet.id,
      cli: { flags: { id: 'id' } },
      render: {
        _tag: 'Text',
        lines: [
          '{state} {title} ({path}:{line}) owner:{owner} claimed:{claimed} canonical:{canonical}',
          { each: 'questions', lines: ['question: {question}'] },
          { each: 'questions', lines: [{ each: 'options', lines: ['  {label}: {text}'] }] },
          { each: 'questions', lines: [{ when: 'recommended', lines: ['  recommended: {recommended}'] }] },
          { each: 'questions', lines: [{ when: 'decision', lines: ['  decided: {decision.option} on {decision.date} by {decision.by}'] }] },
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: workstreamAsksCapture.id,
      render: { _tag: 'Text', lines: [{ each: 'proposed', lines: ['{state} {text} ({seen})[[ dupe {dupe}]]'], empty: 'no new ask.' }] },
    },
    {
      _tag: 'Tool',
      operation: workstreamAsksStale.id,
      render: {
        _tag: 'Text',
        lines: [{ each: 'agentLines', lines: ['{kind} {text} ({ageMs}ms)'], empty: 'no ask to chase.' }],
      },
    },
    {
      _tag: 'Tool',
      operation: workstreamAsksClose.id,
      render: { _tag: 'Text', lines: ['{ask.state} {ask.text} — {ask.reason}'] },
    },
    {
      _tag: 'Tool',
      operation: workstreamAsksDecide.id,
      render: {
        _tag: 'Text',
        lines: [
          '{ask.state} {ask.title}[[ — {ask.reason}]]',
          { each: 'ask.questions', lines: ['question: {question}'] },
          { each: 'ask.questions', lines: [{ each: 'options', lines: ['  {label}: {text}'] }] },
          { each: 'ask.questions', lines: [{ when: 'decision', lines: ['  decided: {decision.option} on {decision.date} by {decision.by}'] }] },
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: workstreamAsksMerge.id,
      render: { _tag: 'Text', lines: ['{merged.text} → {canonical.text}'] },
    },
    {
      _tag: 'Tool',
      operation: 'workstream.proposals',
      render: {
        _tag: 'Text',
        lines: [
          {
            each: '',
            lines: ['{backend}\t{id}\t{field}\t{state}\t{remoteVersion|default:-}'],
            empty: 'no tracker edit is waiting for a decision.',
          },
        ],
      },
    },
    {
      _tag: 'Internal',
      operation: 'workstream.backend.pull',
      reason: 'tracker backend seam: one registered backend reads a page of its objects for workstream.sync',
    },
    {
      _tag: 'Internal',
      operation: 'workstream.backend.write',
      reason: 'tracker backend seam: one registered backend sends one frozen write from workstream.sync',
    },
    {
      _tag: 'Internal',
      operation: 'workstream.intake',
      reason: 'tracker sync seam: workstream.sync writes the waiting tracker edits into work files as proposals',
    },
    {
      _tag: 'Internal',
      operation: 'workstream.syncAfterLanding',
      reason: 'landing hook seam: a landing asks the tracker sync to run for the window it pushed; a backend failure is only a warning',
    },
  ],
})

const noRoot = new WorkstreamFailure({
  message: 'no repository to read: notrecode runs outside a project and no root was given',
  hint: 'Pass --root <repository>, or run `notre` from inside the jj repository.',
})

/** The repository the caller named, else the project the runtime runs in (`runtime.info`). */
const RuntimeInfo = Schema.Struct({ project: Schema.NullOr(Schema.String) })
const decodeRuntimeInfo = Schema.decodeUnknownOption(RuntimeInfo)

const rootOf = Effect.fn('workstream root resolve')(function* (named: string | undefined) {
  if (named !== undefined) return named
  const kernel = yield* Kernel
  if (Option.isNone(yield* Effect.option(kernel.operation('runtime.info')))) return yield* noRoot
  const info = yield* Effect.option(kernel.invokeEncoded('runtime.info', {}))
  const project = Option.flatMap(info, decodeRuntimeInfo)
  if (Option.isNone(project) || project.value.project === null) return yield* noRoot

  return project.value.project
})

/** The answers of other plugins the board reads, decoded once; a plugin that is off reads as empty. */
const ThreadPage = Schema.Struct({ threads: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String, project: Schema.NullOr(Schema.String) })) })
const ProjectList = Schema.Struct({ projects: Schema.Array(Schema.Struct({ path: Schema.String })) })
const QueueList = Schema.Array(Schema.Struct({ thread: Schema.String, target: Schema.String, status: Schema.String }))
/** One line of the fleet's `land-queue.txt` with its place: what `landing.queue` answers when the fleet view is set. */
const FleetQueue = Schema.Array(Schema.Struct({ bookmark: Schema.String, position: Schema.Int, status: Schema.String }))
/** A thread workspace's current bookmark, from `workspaces.changes`: how a fleet queue line finds its board row. */
const WorkspaceBranch = Schema.Struct({ branch: Schema.NullOr(Schema.String) })

const decodeThreadPage = Schema.decodeUnknownOption(ThreadPage)
const decodeProjectList = Schema.decodeUnknownOption(ProjectList)
const decodeQueueList = Schema.decodeUnknownOption(QueueList)
const decodeFleetQueue = Schema.decodeUnknownOption(FleetQueue)
const decodeWorkspaceBranch = Schema.decodeUnknownOption(WorkspaceBranch)
const decodeOpenQuestions = Schema.decodeUnknownOption(Schema.Array(Question))

/** Another plugin's query answer, or none when that plugin is off or the call fails: the board reads without it. */
const readOptional = Effect.fn('workstream board read')(function* (operation: string, payload: { readonly [key: string]: Schema.Json }) {
  const kernel = yield* Kernel
  if (Option.isNone(yield* Effect.option(kernel.operation(operation)))) return Option.none<unknown>()
  return yield* Effect.option(kernel.invokeEncoded(operation, payload))
})

const day = 24 * 3_600_000

const threadOf = Effect.fn('workstream thread resolve')(function* (input: { readonly threadId?: string | undefined }) {
  if (input.threadId !== undefined) return input.threadId
  const thread = (yield* CurrentInvocation).scope.thread
  if (thread !== undefined) return thread
  return yield* new WorkstreamFailure({ message: 'no thread given', hint: 'Pass --thread <id> (threadId); only a call made inside a thread defaults to it.' })
})

const workFiles = (sources: ReadonlyArray<{ readonly path: string; readonly text: string }>): ReadonlyArray<WorkFile> =>
  sources.flatMap(source => {
    const file = WorkstreamMarkdown.parse(source)
    return file === undefined ? [] : [file]
  })

/** An ask with one field the history keeps set back to `value`; undefined for a field it cannot write. */
const askWith = (ask: AskLine, field: string, value: string | null): AskLine | undefined => {
  if (field === 'state') return Option.getOrUndefined(Option.map(Schema.decodeUnknownOption(AskState)(value), state => ({ ...ask, state })))
  if (field === 'answer') return { ...ask, answer: value }
  if (field === 'reason') return { ...ask, reason: value }
  if (field === 'dupe') return { ...ask, dupe: value }
  if (field === 'revs') return { ...ask, revs: value === null ? [] : value.split(' ') }
  if (field === 'text' && value !== null) return { ...ask, text: value }
  return undefined
}

/**
 * The workstream plugin: recap and changelog from landed revisions, the shared check, and a thread's links to work nodes
 * with their context-column card. Reads the repository with jj, read-only; the links live in the entry point's SQLite.
 */
export const workstreamPlugin = (options: WorkstreamOptions = {}) =>
  definePlugin({
    id: 'workstream',
    version: '0.1.0',
    operations,
    setup: Effect.gen(function* () {
      const settings = yield* Schema.decodeUnknownEffect(WorkstreamOptions)(options)
      const roots = settings.roots ?? ['plans']
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'workstream', migrations: migrationsWithSyncState(migrations) })
      const store = makeLinkStore(sql)
      const history = WorkstreamHistory.makeStore(sql)
      const boardCache = makeBoardCacheStore(sql)
      const services = yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path>()

      const readWindow = (input: { readonly root?: string | undefined; readonly from: string; readonly to?: string | undefined }) =>
        Effect.gen(function* () {
          const root = yield* rootOf(input.root)
          const from = yield* WorkstreamRepo.commitOf({ root, revision: input.from })
          const to = yield* WorkstreamRepo.commitOf({ root, revision: input.to ?? 'trunk()' })
          const history = yield* WorkstreamRepo.history({ root, from, to })
          const before = workFiles(yield* WorkstreamRepo.filesAt({ root, revision: from, roots }))
          const after = workFiles(yield* WorkstreamRepo.filesAt({ root, revision: to, roots }))

          return { from, to, before, after, ...WorkstreamRecap.compute({ history, before, after }) }
        }).pipe(Effect.provideContext(services), Effect.withSpan('workstream recap'))

      /** Every failure a sync can raise, as the one typed failure the operation declares. */
      const failureOf = (error: { readonly message?: string | undefined; readonly hint?: string | undefined; readonly _tag?: string | undefined }) =>
        error instanceof WorkstreamFailure
          ? error
          : new WorkstreamFailure({
              message: error.message ?? `${error._tag ?? 'the sync'} failed`,
              hint: error.hint ?? 'Run the sync again; if it repeats, `notre runs list` shows the pass it started.',
            })

      /**
       * One pass's read: the work files at the scanned tip, the tracker's first page, and the plan the engine makes of
       * them. A preview stops here; a real pass records the plan and sends it, each write fenced on the drive that holds
       * the run.
       */
      const passOf = (input: { readonly root: string; readonly backend: WorkBackend; readonly from: string; readonly to: string }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const state = openSyncState({ sql, backend: input.backend.id })
          const window = yield* readWindow({ root: input.root, from: input.from, to: input.to })
          const local = localEntitiesOf({ files: window.after, states: new Map(window.items.map(item => [item.id, item.state])) })
          const page = yield* kernel.invoke(workstreamBackendPull, {
            backend: input.backend.id,
            kind: input.backend.kind,
            cursor: Option.getOrNull(yield* state.cursor),
          })
          const plan = SyncReconcile.plan({
            ownership: workstreamOwnership,
            local,
            links: yield* state.links,
            remote: page.items,
            blocked: yield* state.blocked,
            normalizers: workstreamNormalizers,
            localComplete: true,
            remoteComplete: page.complete,
          })

          return { window, state, plan, cursor: page.cursor, considered: new Set(local.map(entity => entity.id)) }
        })

      /**
       * The fence every write of this drive passes: `runs.fence` answers inside the write's own transaction, so a drive
       * another process superseded writes nothing.
       */
      const fenceOf = (kernel: KernelShape, claim: { readonly runId: string; readonly epoch: number }) =>
        kernel.invoke(runsFence, claim).pipe(
          Effect.map(held => held.held),
          Effect.mapError(error => ({ message: error.message })),
        )

      /** The durable pass: read, record the plan, send every frozen write as its own activity, confirm each one. */
      const syncPass = (input: typeof SyncPassInput.Type) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const scope = yield* RunScope
          const guard = fenceOf(kernel, { runId: scope.runId, epoch: scope.epoch })
          const root = yield* rootOf(input.root)
          const from = yield* WorkstreamRepo.commitOf({ root, revision: input.from })
          const to = yield* WorkstreamRepo.commitOf({ root, revision: input.to ?? 'trunk()' })
          const pass = yield* passOf({ root, backend: { id: input.backend, kind: input.kind }, from, to })
          const now = yield* Clock.currentTimeMillis
          yield* pass.state.record({
            plan: pass.plan,
            commit: to,
            now,
            cursor: pass.cursor ?? undefined,
            guard,
            considered: pass.considered,
            label: input.backend,
          })
          const pending = (yield* pass.state.intents).filter(intent => intent.state === 'pending')
          const answers = yield* Effect.forEach(
            pending,
            intent =>
              Effect.gen(function* () {
                const remote = yield* activity(
                  SyncStore.activityName(intent),
                  () =>
                    kernel.invoke(workstreamBackendWrite, {
                      backend: input.backend,
                      kind: input.kind,
                      request: { op: intent.op, remoteId: intent.remoteId, idempotencyKey: intent.idempotencyKey, patch: intent.patch },
                    }),
                  { output: Written },
                )
                yield* pass.state.confirm({ id: intent.id, generation: intent.generation, remote, guard })

                return remote
              }),
            { concurrency: 1 },
          )

          return {
            backend: input.backend,
            creates: pass.plan.creates.length,
            updates: pass.plan.updates.length,
            archives: pass.plan.archives.length,
            proposals: pass.plan.proposals.length,
            written: answers.length,
          }
        }).pipe(Effect.provideContext(services), Effect.withSpan('workstream sync pass'))

      const sync = (input: {
        readonly root?: string | undefined
        readonly from: string
        readonly to?: string | undefined
        readonly backend?: string | undefined
        readonly dryRun?: boolean | undefined
      }) =>
        Effect.gen(function* () {
          const root = yield* rootOf(input.root)
          const kernel = yield* Kernel
          const registered = yield* kernel.invoke(workstreamBackends, {})
          const selected = input.backend === undefined ? registered : registered.filter(backend => backend.id === input.backend)
          if (input.backend !== undefined && Array.isReadonlyArrayEmpty(selected))
            return yield* new WorkstreamFailure({
              message: `no tracker backend \`${input.backend}\`: ${Array.isReadonlyArrayEmpty(registered) ? 'none is registered' : `registered: ${registered.map(backend => backend.id).join(', ')}`}`,
              hint: 'Run `notre workstream backends` to list them, and `notre plugins list` to see which backend plugin is on.',
            })
          const from = yield* WorkstreamRepo.commitOf({ root, revision: input.from })
          const to = yield* WorkstreamRepo.commitOf({ root, revision: input.to ?? 'trunk()' })
          const window = yield* readWindow({ root, from, to })
          const internal = internalNodesOf(window.after)
          const changed = projectionsOf({ from: window.before, to: window.after, changed: window.items })
          const projections = changed.filter(projection => !internal.has(projection.nodeId))
          const dryRun = input.dryRun ?? true
          const passes = yield* Effect.forEach(
            selected,
            backend =>
              Effect.gen(function* () {
                const pass = yield* passOf({ root, backend, from, to })
                if (dryRun) return { backend, plan: pass.plan, runId: null }
                const started = yield* kernel.invoke(runsStart, {
                  kind: 'workstream.sync',
                  input: { root, backend: backend.id, kind: backend.kind, from, to },
                  exclusiveKey: `workstream.sync:${backend.id}`,
                })

                return { backend, plan: pass.plan, runId: started.runId }
              }),
            { concurrency: 1 },
          )

          return { from: window.from, to: window.to, dryRun, backends: selected, projections, skipped: changed.length - projections.length, passes }
        }).pipe(Effect.provideContext(services), Effect.mapError(failureOf), Effect.withSpan('workstream sync'))

      const resolve = (root: string, ids: ReadonlyArray<string>, now: number) =>
        Effect.gen(function* () {
          const files = workFiles(yield* WorkstreamRepo.workingFiles({ root, roots }))
          const nodes = new Map<string, ThreadWork['nodes'][number]>()
          for (const file of files) {
            nodes.set(file.id, { id: file.id, kind: file.kind, title: file.title, path: file.path, linkedAt: now })
            for (const item of file.items)
              if (item.id !== null) nodes.set(item.id, { id: item.id, kind: 'item', title: item.text, path: file.path, linkedAt: now })
            for (const ask of file.asks) nodes.set(ask.id, { id: ask.id, kind: 'ask', title: ask.text, path: file.path, linkedAt: now })
          }
          const missing = ids.filter(id => !nodes.has(id))
          if (missing.length > 0)
            return yield* new WorkstreamFailure({
              message: `no work file under ${roots.join(', ')} holds ${missing.join(', ')}`,
              hint: 'Check the id (`^id` on a checklist line, `id:` in front matter); `notre workstream check` lists the work files it reads.',
            })

          return ids.flatMap(id => {
            const node = nodes.get(id)
            return node === undefined ? [] : [node]
          })
        }).pipe(Effect.provideContext(services))

      const view = (threadId: string) => Effect.map(store.list(threadId), nodes => ({ threadId, nodes }))

      /** An ask's fields before a call changes it; none when it cannot be read, and the call then fails on its own. */
      const askBefore = (named: string | undefined, id: string) =>
        Effect.option(
          Effect.flatMap(projectOf(named), project =>
            Effect.map(locateAsk(project.root, id), found => ({ root: project.root, fields: WorkstreamHistory.askFields(found.ask) })),
          ),
        )

      /** The repository a call names, as the board keys it: a thread workspace reads as the workspace owning the store. */
      const projectOf = (named: string | undefined) =>
        Effect.flatMap(rootOf(named), root => Effect.provideContext(WorkstreamRepo.canonicalRoot(root), services))

      /** What each trunk commit did to the work items, by commit id: a landed commit never changes, so it is read once. */
      const commitChanges = new Map<string, ReadonlyArray<FieldChange>>()
      const commitCacheCap = 5_000
      /** The most trunk commits one history read walks (476 touched the work files in one week of 2026-12): cached after. */
      const historyCommits = 200
      /** The most entries a page shows when nothing asks for more: the last ~15 changes of the board. */
      const defaultHistoryLimit = 15

      /**
       * What a history read walks when nothing asks for the whole window: the newest commits are where a page of changes
       * comes from, and reading the rest is the 4-7 s `jj log --git` a page never needed. It widens (doubling) while the
       * page is not full, up to `historyCommits`.
       */
      const defaultHistoryCommits = 25

      /** The history entries one walk of trunk commits yields, from the changes its diffs showed. */
      const entriesOf = (
        commits: ReadonlyArray<{ readonly commit: string; readonly at: number; readonly name: string; readonly email: string; readonly title: string }>,
        root: string,
      ) =>
        commits.flatMap(commit =>
          (commitChanges.get(commit.commit) ?? []).map((change, index): HistoryEntry => ({
            id: `${commit.commit}:${String(index)}`,
            at: commit.at,
            project: root,
            item: change.item,
            title: null,
            field: change.field,
            before: change.before,
            after: change.after,
            actor: { kind: 'commit', id: commit.email, name: commit.name, onBehalfOf: null },
            source: 'commit',
            operation: null,
            commit: { id: commit.commit, title: commit.title },
            channel: null,
            thread: null,
          })),
        )

      /** The changes the trunk commits touching the work files show, newest first: what hand edits leave. */
      const commitHistory = (input: { readonly root: string; readonly since: number; readonly limit: number }) =>
        Effect.gen(function* () {
          const commits = yield* WorkstreamRepo.workCommits({ root: input.root, roots, since: input.since, limit: input.limit })
          const rootsKey = roots.join(',')
          if (commitChanges.size > commitCacheCap) commitChanges.clear()
          // A landed commit never changes, so what a read parsed is kept per installation: a page pays the diff once in
          // that commit's life, not once per run. This process's map saves the same commits within one turn.
          const cached = yield* history.cachedChanges({ roots: rootsKey, commits: commits.map(commit => commit.commit) })
          for (const [commit, changes] of cached) if (!commitChanges.has(commit)) commitChanges.set(commit, changes)
          const unread = commits.filter(commit => !commitChanges.has(commit.commit)).map(commit => commit.commit)
          const diffs = yield* WorkstreamRepo.workDiffs({ root: input.root, roots, commits: unread })
          const parsed = unread.map(commit => [commit, WorkstreamHistory.diffChanges(diffs.get(commit) ?? [])] as const)
          for (const [commit, changes] of parsed) commitChanges.set(commit, changes)
          yield* history.rememberChanges({ roots: rootsKey, changes: parsed })

          return { entries: entriesOf(commits, input.root), commits: commits.length }
        }).pipe(Effect.provideContext(services))

      /**
       * The words each work item and ask reads today, so a history row names work instead of a handle. The work files are
       * the working copy's (what the board shows), and a read that fails leaves the handles in place rather than failing
       * the history.
       */
      const titlesOf = (root: string) =>
        Effect.map(
          Effect.option(WorkstreamRepo.workingFiles({ root, roots }).pipe(Effect.provideContext(services))),
          Option.match({
            onNone: () => new Map<string, string>(),
            onSome: sources =>
              new Map(
                workFiles(sources).flatMap(file => [
                  ...file.items.flatMap(item => (item.id === null ? [] : [[item.id, item.title] as const])),
                  ...file.asks.map(ask => [ask.id, ask.title] as const),
                ]),
              ),
          }),
        )

      /** One change `workstream.history` listed, by its id: a recorded row, or a field one trunk commit changed. */
      const changeOf = (input: { readonly root: string; readonly jj: boolean; readonly id: string }) =>
        Effect.gen(function* () {
          const missing = new WorkstreamFailure({
            message: `no change ${input.id} in the history of ${input.root}`,
            hint: 'Pass an entry id `notre workstream history --item <id>` lists (`op:12`, or `<commit>:<n>`).',
          })
          const recorded = /^op:(\d+)$/u.exec(input.id)
          if (recorded !== null) {
            const found = yield* history.entry({ root: input.root, seq: Number(recorded[1]) })
            if (found === undefined) return yield* missing
            if (found.field === 'thread')
              return yield* new WorkstreamFailure({
                message: `${input.id} links a thread: a link is not restored, it is removed`,
                hint: `Run \`notre workstream unlink --thread ${found.after ?? found.before ?? '<thread>'} --nodes ${found.item}\`.`,
              })
            return found
          }
          const committed = /^([0-9a-f]{40}):(\d+)$/u.exec(input.id)
          if (committed === null || !input.jj) return yield* missing
          const commit = committed[1] ?? ''
          const known = commitChanges.get(commit)
          const changes =
            known ?? WorkstreamHistory.diffChanges((yield* WorkstreamRepo.workDiffs({ root: input.root, roots, commits: [commit] })).get(commit) ?? [])
          const found = changes[Number(committed[2])]
          if (found === undefined) return yield* missing

          return found
        }).pipe(Effect.provideContext(services))

      /** An ask's line with one field put back, rendered; undefined for a field the history cannot write. */
      const askLineWith = (ask: AskLine, field: string, value: string | null): string | undefined => {
        const next = askWith(ask, field, value)
        return next === undefined ? undefined : WorkstreamMarkdown.renderAsk(next)
      }

      /** A thread's links before a call changes them, node id → the repository it was linked in. */
      const linksBefore = (input: { readonly threadId?: string | undefined }) =>
        Effect.option(
          Effect.gen(function* () {
            const threadId = yield* threadOf(input)
            const links = yield* store.all()

            return { threadId, roots: new Map(links.filter(link => link.threadId === threadId).map(link => [link.nodeId, link.root] as const)) }
          }),
        )

      const asksFileFailure = (error: { readonly message: string }) =>
        new WorkstreamFailure({
          message: `the asks file could not be read or written: ${error.message}`,
          hint: 'Check that the work file is writable and not locked, then retry; the file is unchanged.',
        })

      /** The ask `id` names in the work files, with the file that holds it; an id no file holds fails naming itself. */
      const locateAsk = (root: string, id: string) =>
        Effect.gen(function* () {
          const files = workFiles(yield* WorkstreamRepo.workingFiles({ root, roots }))
          const found = files.flatMap(file => file.asks.map(ask => ({ ask, path: file.path }))).find(each => each.ask.id === id)
          if (found === undefined)
            return yield* new WorkstreamFailure({
              message: `no ask ^${id} in the work files under ${roots.join(', ')}`,
              hint: 'Capture it first (`notre workstream asks capture --apply`), or list the asks `node --run plans:check` reads.',
            })

          return { files, ...found }
        }).pipe(Effect.provideContext(services))

      /** One ask as every channel reads it: evidence, commits, canonical ask and threads. */
      const viewOfAsk = (input: {
        readonly root: string
        readonly files: ReadonlyArray<WorkFile>
        readonly ask: AskLine
        readonly path: string
        readonly messages?: ReadonlyArray<{ readonly seq: number; readonly text: string }> | undefined
      }) =>
        Effect.gen(function* () {
          const answerSeq = input.ask.answer?.startsWith('#') === true ? Number(input.ask.answer.slice(1)) : null
          const answerMessage = answerSeq === null ? null : (input.messages?.find(message => message.seq === answerSeq) ?? null)
          const proven = yield* WorkstreamRepo.ancestors({ root: input.root, revisions: input.ask.revs })
          const threads = yield* store.threadsOf(input.ask.id)

          return {
            id: input.ask.id,
            text: input.ask.text,
            state: input.ask.state,
            seen: input.ask.seen,
            answer: input.ask.answer,
            revs: input.ask.revs,
            owner: input.ask.owner,
            dupe: input.ask.dupe,
            reason: input.ask.reason,
            title: input.ask.title,
            questions: input.ask.questions,
            claimed: input.ask.claimed,
            path: input.path,
            line: input.ask.line,
            canonical: input.ask.dupe !== null && input.files.some(file => file.asks.some(ask => ask.id === input.ask.dupe)) ? input.ask.dupe : null,
            answerMessage,
            commits: input.ask.revs.map(id => ({ id, onTrunk: proven.has(id) })),
            threads,
          }
        })

      /** One project's rows: its working copy's work files and one `jj log`; a failure names the project instead of failing the board. */
      const boardOf = (input: {
        readonly root: string
        readonly jj: boolean
        readonly threads: ReadonlyMap<string, ReadonlyArray<{ readonly id: string; readonly title: string; readonly at?: number }>>
        readonly queue: ReadonlyMap<string, { readonly position: number; readonly status: string }>
        readonly now: number
        readonly since: number
      }) =>
        Effect.gen(function* () {
          const files = workFiles(yield* WorkstreamRepo.workingFiles({ root: input.root, roots }))
          const revs = files.flatMap(file => file.asks.flatMap(ask => ask.revs))
          // The cached read answers the same rows with a walk bounded by whether trunk moved; a cache that fails falls back
          // to the full read inside it, so the board never reads less than it did.
          const revisions = input.jj ? yield* readCachedBoardRevisions({ store: boardCache, root: input.root, roots, revs, since: input.since }) : []

          return {
            error: null,
            ...WorkstreamBoard.compute({
              project: input.root,
              files,
              revisions,
              threads: input.threads,
              queue: input.queue,
              now: input.now,
              since: input.since,
            }),
          }
        }).pipe(
          Effect.provideContext(services),
          Effect.catchTag('WorkstreamFailure', failure => Effect.succeed({ error: failure.message, rows: [], changelog: [] })),
        )

      /** The board's one read: every project's rows, narrowed by the input's filters, plus the groups and counts a channel prints. */
      const readBoard = (input: BoardInput) =>
        Effect.gen(function* () {
          const now = input.now ?? (yield* Clock.currentTimeMillis)
          const since = input.since ?? now - 7 * day
          const page = Option.flatMap(yield* readOptional('threads.list', { includeArchived: true, limit: 200 }), decodeThreadPage)
          const known = new Map(Option.match(page, { onNone: () => [], onSome: value => value.threads.map(thread => [thread.id, thread] as const) }))
          const links = yield* store.all()
          const linkedNodes = new Set(links.filter(link => link.threadId === input.threadId).map(link => link.nodeId))
          // A thread that works on nothing reads no repository: its card stays away for free.
          if (input.threadId !== undefined && linkedNodes.size === 0)
            return { projects: [], rows: [], groups: [], changelog: [], counts: WorkstreamBoard.counts([]), since }
          const named = yield* Effect.gen(function* () {
            if (input.threadId !== undefined) {
              const linkedIn = [...new Set(links.filter(link => link.threadId === input.threadId && link.root !== '').map(link => link.root))]
              if (linkedIn.length > 0) return linkedIn
              const project = known.get(input.threadId)?.project ?? null
              return project === null ? [yield* rootOf(undefined)] : [project]
            }
            if (input.roots !== undefined) return input.roots
            const projects = Option.flatMap(yield* readOptional('projects.list', {}), decodeProjectList)

            if (Option.isSome(projects) && projects.value.projects.length > 0) return projects.value.projects.map(project => project.path)
            return [yield* rootOf(undefined)]
          })
          const canonical = yield* Effect.forEach(named, root => Effect.provideContext(WorkstreamRepo.canonicalRoot(root), services), { concurrency: 4 })
          const unique = [...new Map(canonical.map(each => [each.root, each])).values()]
          const linkRoots = [...new Set(links.map(link => link.root).filter(root => root !== ''))]
          const canonicalLinkRoots = new Map(
            yield* Effect.forEach(
              linkRoots,
              root => Effect.map(Effect.provideContext(WorkstreamRepo.canonicalRoot(root), services), each => [root, each.root] as const),
              {
                concurrency: 4,
              },
            ),
          )
          /** A project's thread links: the ones resolved in it, and older ones that name no repository. */
          const threadsIn = (project: string) => {
            const threads = new Map<string, Array<{ id: string; title: string; at?: number }>>()
            for (const link of links) {
              if (link.root !== '' && canonicalLinkRoots.get(link.root) !== project) continue
              const list = threads.get(link.nodeId) ?? []
              list.push({ id: link.threadId, title: known.get(link.threadId)?.title ?? 'Untitled thread', at: link.linkedAt })
              threads.set(link.nodeId, list)
            }
            return threads
          }
          const queued = Option.flatMap(yield* readOptional('integrations.list', { status: ['queued', 'running'], limit: 500 }), decodeQueueList)
          const queue = new Map<string, { position: number; status: string }>()
          const perTarget = new Map<string, number>()
          for (const entry of Option.getOrElse(queued, () => [])) {
            const position = (perTarget.get(entry.target) ?? 0) + 1
            perTarget.set(entry.target, position)
            if (!queue.has(entry.thread)) queue.set(entry.thread, { position, status: entry.status })
          }
          const path = yield* Path.Path
          let boards = yield* Effect.forEach(unique, each => boardOf({ root: each.root, jj: each.jj, threads: threadsIn(each.root), queue, now, since }), {
            concurrency: 4,
          })
          // The fleet's landing queue fills the same field when it is visible: a built row whose thread workspace carries
          // the queued bookmark gets that line's place. It reads only the rows already built, so a project with none
          // costs one encode and no jj call; `integrations.list` wins when both name a thread, since that queue lands it.
          const fleet = Option.flatMap(yield* readOptional('landing.queue', {}), decodeFleetQueue)
          if (Option.isSome(fleet) && fleet.value.length > 0) {
            const threads = [
              ...new Set(boards.flatMap(board => board.rows.filter(row => row.stage === 'built').flatMap(row => row.threads.map(thread => thread.id)))),
            ]
            const branches = yield* Effect.forEach(
              threads,
              thread =>
                Effect.map(readOptional('workspaces.changes', { thread }), found =>
                  Option.match(Option.flatMap(found, decodeWorkspaceBranch), {
                    onNone: () => ({ thread, branch: null }),
                    onSome: read => ({ thread, branch: read.branch }),
                  }),
                ),
              { concurrency: 4 },
            )
            const places = WorkstreamBoard.fleetPlaces({ queue: fleet.value, branches })
            let added = false
            for (const [thread, place] of places) {
              if (queue.has(thread)) continue
              queue.set(thread, place)
              added = true
            }
            // Rewritten only when a row gained a place: the projection is pure, so this is the same board plus the queue.
            if (added)
              boards = yield* Effect.forEach(unique, each => boardOf({ root: each.root, jj: each.jj, threads: threadsIn(each.root), queue, now, since }), {
                concurrency: 4,
              })
          }
          const rows = boards
            .flatMap(board => board.rows)
            .filter(
              row =>
                input.threadId === undefined ||
                linkedNodes.has(row.id) ||
                (row.plan !== null && linkedNodes.has(row.plan.id)) ||
                (row.workstream !== null && linkedNodes.has(row.workstream.id)),
            )
          const filtered = WorkstreamFilters.apply(rows, input)
          /**
           * The reverse link, derived and never stored: the open questions whose own link names an item
           * (`plugins/agent-loop/README.md`). Read as the Questions plugin's own query so
           * the record stays the single source of truth and the plugin is replaceable; off, an item waits on nothing.
           */
          const openQuestions = Option.getOrElse(
            Option.flatMap(yield* readOptional('questions.list', { status: 'open', limit: 200 }), decodeOpenQuestions),
            (): ReadonlyArray<Question> => [],
          )

          const waiting = filtered.map(row =>
            row.kind === 'item' ? { ...row, waitingQuestions: waitingQuestionsOf({ id: row.id, questions: openQuestions }) } : row,
          )
          return {
            projects: unique.map((each, index) => ({ root: each.root, name: path.basename(each.root), error: boards[index]?.error ?? null })),
            rows: waiting,
            groups: WorkstreamBoard.groups(waiting),
            changelog: boards.flatMap(board => board.changelog).toSorted((left, right) => right.at - left.at),
            counts: WorkstreamBoard.counts(waiting),
            since,
          }
        }).pipe(Effect.provideContext(services), Effect.withSpan('workstream board'))

      /** The selected backends, refusing an unknown id with the list of the ones that are on. */
      const selectedBackends = (selected: string | undefined) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const registered = yield* kernel.invoke(workstreamBackends, {})
          const chosen = selected === undefined ? registered : registered.filter(backend => backend.id === selected)
          if (selected !== undefined && chosen.length === 0)
            return yield* new WorkstreamFailure({
              message: `no tracker backend \`${selected}\`: ${registered.length === 0 ? 'none is registered' : `registered: ${registered.map(backend => backend.id).join(', ')}`}`,
              hint: 'Run `notre workstream backends` to list them, and `notre plugins list` to see which backend plugin is on.',
            })

          return chosen
        })

      const proposals = (input: { readonly root?: string | undefined; readonly backend?: string | undefined }) =>
        Effect.gen(function* () {
          const chosen = yield* selectedBackends(input.backend)
          const all = yield* Effect.forEach(
            chosen,
            backend =>
              Effect.map(openSyncState({ sql, backend: backend.id }).proposals, rows =>
                rows.map(row => ({
                  backend: backend.id,
                  id: row.id,
                  localId: row.localId,
                  remoteId: row.remoteId,
                  field: row.field,
                  from: row.from,
                  to: row.to,
                  remoteVersion: row.remoteVersion,
                  state: row.state,
                  generation: row.generation,
                })),
              ),
            { concurrency: 1 },
          )

          return all.flat()
        }).pipe(Effect.mapError(failureOf), Effect.withSpan('workstream proposals'))

      const intake = (input: { readonly root?: string | undefined; readonly backend?: string | undefined; readonly windowMillis?: number | undefined }) =>
        Effect.gen(function* () {
          const root = yield* rootOf(input.root)
          const chosen = yield* selectedBackends(input.backend)
          const files = workFiles(yield* WorkstreamRepo.workingFiles({ root, roots }))
          const pathOf = new Map(files.map(file => [file.id, file.path]))
          return yield* Intake.intakeProposals({
            root,
            states: chosen.map(backend => ({ backend: backend.id, state: openSyncState({ sql, backend: backend.id }) })),
            now: yield* Clock.currentTimeMillis,
            windowMillis: input.windowMillis ?? Intake.defaultIntakeWindowMillis,
            paths: localId => pathOf.get(localId),
          })
        }).pipe(Effect.provideContext(services), Effect.mapError(failureOf), Effect.withSpan('workstream intake'))

      /**
       * A landing's sync (B8): the same pass, started for the window the push landed, with every failure turned into a
       * warning. A landing that already pushed is never failed by its tracker.
       */
      const afterLanding = (input: {
        readonly root?: string | undefined
        readonly from: string
        readonly to?: string | undefined
        readonly backend?: string | undefined
      }) =>
        Effect.gen(function* () {
          const outcome = yield* Effect.result(sync({ ...input, dryRun: false }))
          if (outcome._tag === 'Failure')
            return {
              from: input.from,
              to: input.to ?? 'trunk()',
              started: [],
              warnings: [{ backend: input.backend ?? 'all', message: outcome.failure.message }],
            }

          return {
            from: outcome.success.from,
            to: outcome.success.to,
            started: outcome.success.passes.map(pass => ({ backend: pass.backend.id, runId: pass.runId })),
            warnings: [],
          }
        }).pipe(Effect.withSpan('workstream sync after landing'))

      return [
        contribute(workstreamBoard).impl({ name: 'jj', strength: 'default', run: readBoard }),
        contribute(workstreamSyncAfterLanding).impl({ name: 'jj', strength: 'default', run: afterLanding }),
        contribute(workstreamProposals).impl({ name: 'jj', strength: 'default', run: proposals }),
        contribute(workstreamIntake).impl({ name: 'jj', strength: 'default', run: intake }),
        contribute(workstreamAsksList).impl({
          name: 'jj',
          strength: 'default',
          run: input => {
            const roots = input.root === undefined ? undefined : [input.root]
            return Effect.map(readBoard({ ...input, roots, kind: 'ask' }), board => ({ ...board, changelog: [] }))
          },
        }),
        /**
         * The workstream's ask rows in the Questions list (`plugins/agent-loop/README.md`):
         * its own ledger and stages, appended to `questions.board` instead of a second ask projection. With this
         * plugin off the list is the questions alone; a ledger this read cannot answer leaves those rows untouched.
         */
        whenLoaded(
          contribute(questionsBoard).finalize({
            name: 'asks',
            map: (output, input) =>
              Effect.gen(function* () {
                if (input.direction === 'asked-me') return output
                const kernel = yield* Kernel
                const read = yield* kernel
                  .invoke(workstreamBoard, input.threadId === undefined ? {} : { threadId: input.threadId })
                  .pipe(Effect.orElseSucceed(() => ({ rows: [], changelog: [], projects: [], counts: WorkstreamBoard.counts([]), since: 0 })))
                const status = input.status ?? 'all'
                const asks = askRowsOf(read.rows).filter(row => status === 'all' || row.status === status)
                const rows = input.direction === 'me-asked' ? asks : asks.length === 0 ? output.rows : [...output.rows, ...asks]
                const board = questionBoardOf(rows, { now: yield* Clock.currentTimeMillis, viewer: output.viewer })

                return { ...board, rows: board.rows.slice(0, input.limit ?? 100) }
              }).pipe(Effect.withSpan('questions board asks')),
          }),
        ),
        contribute(workstreamRecap).impl({
          name: 'jj',
          strength: 'default',
          run: input =>
            Effect.map(readWindow(input), result => ({
              from: result.from,
              to: result.to,
              items: result.items,
              unattributed: result.unattributed,
              unknown: result.unknown,
            })),
        }),
        contribute(workstreamChangelog).impl({
          name: 'jj',
          strength: 'default',
          run: input => Effect.map(readWindow(input), result => ({ from: result.from, to: result.to, ...WorkstreamRecap.changelog(result) })),
        }),
        contribute(workstreamBackends).impl({ name: 'registry', strength: 'default', run: () => Effect.succeed([]) }),
        contribute(workstreamSync).impl({ name: 'jj', strength: 'default', run: sync }),
        /**
         * The durable pass `workstream.sync` starts when it may write: one run per binding, exclusive by key, each write
         * fenced on the claim the drive holds (B4/B8). A failed pass fails its run and leaves the tracker as it was; the
         * caller that asked for the sync reads it with `runs.get`.
         */
        ...runKind({
          kind: 'workstream.sync',
          description:
            'One tracker sync pass: read the tracker, reconcile it against the work files with per-field ownership, record the plan and send its writes, each fenced on the drive that holds the run. preview() shows the same plan without writing.',
          input: SyncPassInput,
          output: SyncPassResult,
          startOperation: 'workstream.sync',
          run: syncPass,
        }).map(whenLoaded),
        contribute(workstreamCheck).impl({
          name: 'jj',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const root = yield* rootOf(input.root)
              const files = yield* WorkstreamRepo.workingFiles({ root, roots })
              const revisions = yield* WorkstreamRepo.pending({ root, revset: 'trunk()..@' })
              const proven = yield* WorkstreamRepo.ancestors({ root, revisions: WorkstreamCheck.landedRevs(files) })

              return { files: files.length, revisions: revisions.length, issues: WorkstreamCheck.run({ files, revisions, proven }) }
            }).pipe(Effect.provideContext(services), Effect.withSpan('workstream check')),
        }),
        contribute(workstreamLink).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const threadId = yield* threadOf(input)
              const root = yield* rootOf(input.root)
              const nodes = yield* resolve(root, [...new Set(input.nodes)], yield* Clock.currentTimeMillis)
              yield* store.link(threadId, root, nodes)
              return yield* view(threadId)
            }).pipe(Effect.withSpan('workstream link', { attributes: { nodes: input.nodes.length } })),
        }),
        contribute(workstreamUnlink).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const threadId = yield* threadOf(input)
              yield* store.unlink(threadId, input.nodes)
              return yield* view(threadId)
            }),
        }),
        contribute(workstreamThread).impl({ name: 'sqlite', strength: 'default', run: input => Effect.flatMap(threadOf(input), view) }),
        contribute(workstreamAsksGet).impl({
          name: 'jj',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const root = yield* rootOf(input.root)
              const found = yield* locateAsk(root, input.id)
              return yield* viewOfAsk({ root, files: found.files, ask: found.ask, path: found.path, messages: input.messages })
            }).pipe(Effect.provideContext(services), Effect.withSpan('workstream asks get')),
        }),
        contribute(workstreamAsksCapture).impl({
          name: 'jj',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const root = yield* rootOf(input.root)
              const files = workFiles(yield* WorkstreamRepo.workingFiles({ root, roots }))
              const existing = files.flatMap(file => file.asks)
              const result = proposeCaptures({ messages: input.messages, annotations: input.annotations ?? [], existing, cursor: input.cursor })
              if (input.apply !== true) return { applied: false, proposed: [...result.proposed], written: [], skipped: result.skipped }
              const target = input.path ?? `${roots[0] ?? 'plans'}/work/asks.md`
              const file = files.find(each => each.path === target)
              if (file === undefined)
                return yield* new WorkstreamFailure({
                  message: `no work file to capture into at ${target}`,
                  hint: 'Seed `plans/work/asks.md` with front matter `work: workstream` and an `id:` (plans/work/work-hierarchy.md §3), or pass --path <work file>.',
                })
              const fs = yield* FileSystem.FileSystem
              const path = yield* Path.Path
              const fullPath = path.join(root, target)
              const current = yield* fs.readFileString(fullPath).pipe(Effect.mapError(asksFileFailure))
              const ids = new Set(files.flatMap(each => each.asks.map(ask => ask.id)))
              const fresh = result.proposed.filter(proposal => !ids.has(proposal.id))
              if (fresh.length === 0) return { applied: true, proposed: [...result.proposed], written: [], skipped: result.skipped + result.proposed.length }
              const lines = fresh.map(proposal =>
                WorkstreamMarkdown.renderAsk({
                  id: proposal.id,
                  text: proposal.text,
                  checked: false,
                  state: proposal.state,
                  seen: proposal.seen,
                  answer: null,
                  revs: [],
                  owner: null,
                  dupe: proposal.dupe,
                  reason: null,
                  questions: [],
                }),
              )
              const endsWithNewline = current.endsWith('\n')
              const firstLine = current.split('\n').length + (endsWithNewline ? 0 : 1)
              yield* fs.writeFileString(fullPath, `${current}${endsWithNewline ? '' : '\n'}${lines.join('\n')}\n`).pipe(Effect.mapError(asksFileFailure))

              return {
                applied: true,
                proposed: [...result.proposed],
                written: fresh.map((proposal, index) => ({ id: proposal.id, path: target, line: firstLine + index })),
                skipped: result.skipped + (result.proposed.length - fresh.length),
              }
            }).pipe(Effect.provideContext(services), Effect.withSpan('workstream asks capture')),
        }),
        contribute(workstreamAsksStale).impl({
          name: 'jj',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const root = yield* rootOf(input.root)
              const files = workFiles(yield* WorkstreamRepo.workingFiles({ root, roots }))
              const asks = files.flatMap(file => file.asks)
              const revs = yield* WorkstreamRepo.commitTimes({ root, revisions: asks.flatMap(ask => ask.revs) })
              const now = input.now ?? (yield* Clock.currentTimeMillis)

              const view = WorkstreamStale.compute({
                asks,
                messages: input.messages ?? [],
                revs,
                now,
                since: input.since,
                answeredHours: input.answeredHours ?? 12,
                builtHours: input.builtHours ?? 24,
                landedHours: input.landedHours ?? 48,
                expireDays: input.expireDays ?? 14,
                nudgeDays: input.nudgeDays ?? 7,
                maxAgentLines: input.maxAgentLines ?? 5,
                maxNudges: input.maxNudges ?? 3,
              })
              return {
                flags: [...view.flags],
                agentLines: [...view.agentLines],
                nudges: [...view.nudges],
                expired: [...view.expired],
                medianCloseMs: view.medianCloseMs,
              }
            }).pipe(Effect.provideContext(services), Effect.withSpan('workstream asks stale')),
        }),
        contribute(workstreamAsksClose).impl({
          name: 'jj',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const caller = (yield* CurrentInvocation).participant
              if (caller.kind === 'agent')
                return yield* new WorkstreamFailure({
                  message: 'only the person closes or declines an ask',
                  hint: 'Ask the owner to close it (`notre workstream asks close <id> --state closed-by-owner --words "..."`); a machine writes up to landed, never past it.',
                })
              const root = yield* rootOf(input.root)
              const found = yield* locateAsk(root, input.id)
              if (found.ask.state === 'closed-by-owner' || found.ask.state === 'declined')
                return yield* new WorkstreamFailure({
                  message: `ask ^${input.id} is already ${found.ask.state}`,
                  hint: 'A terminal ask does not move again; capture a new ask instead (`notre workstream asks capture`), or read this one with `notre workstream asks get`.',
                })
              const next: AskLine = { ...found.ask, state: input.state, answer: input.answer ?? found.ask.answer, reason: input.words, claimed: false }
              if (input.apply !== true) return { applied: false, ask: yield* viewOfAsk({ root, files: found.files, ask: next, path: found.path }) }
              const fs = yield* FileSystem.FileSystem
              const path = yield* Path.Path
              const fullPath = path.join(root, found.path)
              const current = yield* fs.readFileString(fullPath).pipe(Effect.mapError(asksFileFailure))
              const lines = current.split('\n')
              lines.splice(found.ask.line - 1, found.ask.lineEnd - found.ask.line + 1, ...WorkstreamMarkdown.renderAsk(next).split('\n'))
              yield* fs.writeFileString(fullPath, lines.join('\n')).pipe(Effect.mapError(asksFileFailure))

              return { applied: true, ask: yield* viewOfAsk({ root, files: found.files, ask: next, path: found.path }) }
            }).pipe(Effect.provideContext(services), Effect.withSpan('workstream asks close')),
        }),
        contribute(workstreamAsksDecide).impl({
          name: 'jj',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const caller = (yield* CurrentInvocation).participant
              if (caller.kind === 'agent')
                return yield* new WorkstreamFailure({
                  message: 'only the person decides an ask',
                  hint: 'Ask the owner to decide it (`notre workstream asks decide <id> --option A --by owner`, or --words when it carries no question); a machine writes up to landed, never past it.',
                })
              const root = yield* rootOf(input.root)
              const found = yield* locateAsk(root, input.id)
              if (found.ask.state === 'closed-by-owner' || found.ask.state === 'declined')
                return yield* new WorkstreamFailure({
                  message: `ask ^${input.id} is already ${found.ask.state}`,
                  hint: 'A terminal ask does not move again; capture a new ask instead (`notre workstream asks capture`), or read this one with `notre workstream asks get`.',
                })
              const at = (input.question ?? 1) - 1
              const question = found.ask.questions[at]
              const option = input.option === undefined || input.option === '' ? undefined : input.option
              /** An ask with questions is decided by picking one; an ask without them by the person's own words. */
              const next: AskLine = yield* Effect.gen(function* () {
                if (found.ask.questions.length === 0) {
                  if (input.words === undefined)
                    return yield* new WorkstreamFailure({
                      message: `ask ^${input.id} carries no question to pick an option from`,
                      hint: 'Pass the decision in the person\'s words (`notre workstream asks decide <id> --words "..."`), or write a question with its options under the ask line first.',
                    })
                  return { ...found.ask, state: 'decided' as const, reason: input.words, claimed: false }
                }
                if (question === undefined)
                  return yield* new WorkstreamFailure({
                    message: `ask ^${input.id} has ${String(found.ask.questions.length)} question(s), not number ${String(input.question ?? 1)}`,
                    hint: 'Pass `question: <1-based place>` of the question to decide.',
                  })
                const labels = question.options.map(each => each.label)
                if (option === undefined)
                  return yield* new WorkstreamFailure({
                    message: `ask ^${input.id} offers ${labels.join(', ')}: the decision picks one`,
                    hint: `Pass one of the options as --option (${labels.join(', ')}).`,
                  })
                if (!labels.includes(option))
                  return yield* new WorkstreamFailure({
                    message: `ask ^${input.id} offers ${labels.join(', ')}, not ${option}`,
                    hint: `Pass one of the options as --option (${labels.join(', ')}).`,
                  })
                const date = input.date ?? new Date(yield* Clock.currentTimeMillis).toISOString().slice(0, 10)

                const questions = found.ask.questions.map((each, index) =>
                  index === at ? { ...each, decision: { option, date, by: 'owner' as const } } : each,
                )
                return {
                  ...found.ask,
                  questions,
                  state: found.ask.state === 'built' || found.ask.state === 'landed' ? found.ask.state : ('decided' as const),
                }
              })
              const settled: AskLine = { ...next, claimed: claimedOf(next) }
              if (input.apply !== true) return { applied: false, ask: yield* viewOfAsk({ root, files: found.files, ask: settled, path: found.path }) }
              const fs = yield* FileSystem.FileSystem
              const path = yield* Path.Path
              const fullPath = path.join(root, found.path)
              const current = yield* fs.readFileString(fullPath).pipe(Effect.mapError(asksFileFailure))
              const lines = current.split('\n')
              lines.splice(found.ask.line - 1, found.ask.lineEnd - found.ask.line + 1, ...WorkstreamMarkdown.renderAsk(settled).split('\n'))
              yield* fs.writeFileString(fullPath, lines.join('\n')).pipe(Effect.mapError(asksFileFailure))

              return { applied: true, ask: yield* viewOfAsk({ root, files: found.files, ask: settled, path: found.path }) }
            }).pipe(Effect.provideContext(services), Effect.withSpan('workstream asks decide')),
        }),
        contribute(workstreamAsksMerge).impl({
          name: 'jj',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const root = yield* rootOf(input.root)
              if (input.id === input.into)
                return yield* new WorkstreamFailure({
                  message: `ask ^${input.id} cannot be merged into itself`,
                  hint: 'Pass the canonical ask as --into: the one every digest shows, not the duplicate.',
                })
              const found = yield* locateAsk(root, input.id)
              const canonical = yield* locateAsk(root, input.into)
              if (canonical.ask.dupe !== null)
                return yield* new WorkstreamFailure({
                  message: `ask ^${input.into} is itself a duplicate of ^${canonical.ask.dupe}`,
                  hint: `Merge into ^${canonical.ask.dupe} instead: a canonical ask is never a duplicate.`,
                })
              const merged: AskLine = { ...found.ask, dupe: input.into }
              const moved = canonical.ask.answer === null || canonical.ask.revs.length === 0
              const canonicalNext: AskLine = {
                ...canonical.ask,
                answer: canonical.ask.answer ?? found.ask.answer,
                revs: canonical.ask.revs.length > 0 ? canonical.ask.revs : found.ask.revs,
              }
              const settled: AskLine = { ...canonicalNext, claimed: claimedOf(canonicalNext) }
              if (input.apply !== true)
                return {
                  applied: false,
                  merged: yield* viewOfAsk({ root, files: found.files, ask: merged, path: found.path }),
                  canonical: yield* viewOfAsk({ root, files: canonical.files, ask: settled, path: canonical.path }),
                }
              if (moved) {
                const fs = yield* FileSystem.FileSystem
                const path = yield* Path.Path
                const fullPath = path.join(root, canonical.path)
                const current = yield* fs.readFileString(fullPath).pipe(Effect.mapError(asksFileFailure))
                const lines = current.split('\n')
                lines.splice(canonical.ask.line - 1, canonical.ask.lineEnd - canonical.ask.line + 1, ...WorkstreamMarkdown.renderAsk(settled).split('\n'))
                yield* fs.writeFileString(fullPath, lines.join('\n')).pipe(Effect.mapError(asksFileFailure))
              }
              const fs = yield* FileSystem.FileSystem
              const path = yield* Path.Path
              const fullPath = path.join(root, found.path)
              const current = yield* fs.readFileString(fullPath).pipe(Effect.mapError(asksFileFailure))
              const lines = current.split('\n')
              lines.splice(found.ask.line - 1, found.ask.lineEnd - found.ask.line + 1, ...WorkstreamMarkdown.renderAsk(merged).split('\n'))
              yield* fs.writeFileString(fullPath, lines.join('\n')).pipe(Effect.mapError(asksFileFailure))

              return {
                applied: true,
                merged: yield* viewOfAsk({ root, files: found.files, ask: merged, path: found.path }),
                canonical: yield* viewOfAsk({ root, files: canonical.files, ask: settled, path: canonical.path }),
              }
            }).pipe(Effect.provideContext(services), Effect.withSpan('workstream asks merge')),
        }),
        contribute(workstreamHistory).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const project = yield* projectOf(input.root)
              const since = input.since ?? (yield* Clock.currentTimeMillis) - 7 * day
              const everything = input.all === true
              const narrowed = input.item !== undefined || input.actor !== undefined
              const limit = input.limit ?? (everything ? 500 : defaultHistoryLimit)
              const recorded = yield* history.list({ root: project.root, item: input.item, actor: input.actor, since, limit })
              const recordedTotal = yield* history.count({ root: project.root, item: input.item, actor: input.actor, since })
              const actor = input.actor
              const read = (commits: number) =>
                project.jj ? commitHistory({ root: project.root, since, limit: commits }) : Effect.succeed({ entries: [] as const, commits: 0 })
              // A page of changes comes from the newest commits: walk `defaultHistoryCommits` of them, and widen (doubling)
              // only while that page is not full and the walk hit its cap. `all`, and a read narrowed to one item or
              // actor, walk the whole window instead: their pages are not sampled.
              let scope = everything || narrowed ? historyCommits : defaultHistoryCommits
              let walked = yield* read(scope)
              while (!everything && !narrowed && recordedTotal + walked.entries.length < limit && walked.commits >= scope && scope < historyCommits) {
                scope = Math.min(scope * 2, historyCommits)
                walked = yield* read(scope)
              }
              const committed = walked.entries.filter(
                entry =>
                  (input.item === undefined || entry.item === input.item) &&
                  (actor === undefined || actor === 'commit' || entry.actor.id === actor || entry.actor.name === actor),
              )
              const total = recordedTotal + committed.length
              const merged = [...recorded, ...committed].toSorted((left, right) => right.at - left.at).slice(0, limit)
              const titles = merged.length === 0 ? new Map<string, string>() : yield* titlesOf(project.root)

              const titleOf = (entry: HistoryEntry) =>
                titles.get(entry.item) ??
                // A row about a line's words carries them (an item changed and later removed may be gone from the files).
                (entry.field === 'text' || entry.field === 'created' || entry.field === 'removed' ? (entry.after ?? entry.before) : null) ??
                `^${entry.item}`
              return {
                entries: merged.map(entry => ({ ...entry, title: titleOf(entry) })),
                total,
                more: total - merged.length,
                commits: walked.commits,
              }
            }).pipe(Effect.withSpan('workstream history')),
        }),
        contribute(workstreamRestore).impl({
          name: 'jj',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              if ((yield* CurrentInvocation).participant.kind === 'agent')
                return yield* new WorkstreamFailure({
                  message: 'only the person restores a change',
                  hint: `Ask the owner to run \`notre workstream restore --change ${input.change} --apply\`; an agent reads the history, it does not undo it.`,
                })
              const project = yield* projectOf(input.root)
              const change = yield* changeOf({ root: project.root, jj: project.jj, id: input.change })
              const fs = yield* FileSystem.FileSystem
              const path = yield* Path.Path
              const files = workFiles(yield* WorkstreamRepo.workingFiles({ root: project.root, roots }))
              const ask = files.flatMap(file => file.asks.map(each => ({ ask: each, path: file.path }))).find(each => each.ask.id === change.item)
              const item = files.flatMap(file => file.items.map(each => ({ item: each, path: file.path }))).find(each => each.item.id === change.item)
              const target = ask ?? item
              if (target === undefined)
                return yield* new WorkstreamFailure({
                  message: `no work file under ${roots.join(', ')} holds ^${change.item} any more`,
                  hint: 'A removed line comes back by restoring the file by hand (`jj restore --from <revision> <file>`); `notre workstream history --item <id>` names the commit that removed it.',
                })
              const fullPath = path.join(project.root, target.path)
              const lines = (yield* fs.readFileString(fullPath).pipe(Effect.mapError(asksFileFailure))).split('\n')
              const first = ask === undefined ? (item?.item.line ?? 1) : ask.ask.line
              const last = ask === undefined ? first : ask.ask.lineEnd
              const fields = ask === undefined ? WorkstreamHistory.itemFields(item?.item ?? { text: '', checked: false }) : WorkstreamHistory.askFields(ask.ask)
              const current = new Map(fields).get(change.field) ?? null
              if (current !== change.after)
                return yield* new WorkstreamFailure({
                  message: `${change.field} of ^${change.item} changed since: it reads ${current ?? 'nothing'}, not ${change.after ?? 'nothing'}`,
                  hint: 'Restore the newest change instead: `notre workstream history --item <id>` lists them, newest first.',
                })
              const rewritten =
                ask === undefined
                  ? WorkstreamHistory.itemLineWith({ line: lines[first - 1] ?? '', field: change.field, value: change.before })
                  : askLineWith(ask.ask, change.field, change.before)
              const parsed =
                rewritten === undefined
                  ? undefined
                  : WorkstreamMarkdown.parse({ path: target.path, text: ['---', 'work: workstream', 'id: 00000000', '---', rewritten].join('\n') })
              if (rewritten === undefined || parsed === undefined || (parsed.items.length === 0 && parsed.asks.length === 0))
                return yield* new WorkstreamFailure({
                  message: `the ${change.field} of ^${change.item} cannot be put back from the history`,
                  hint: "Edit that line by hand; the history keeps a status, a box and an ask's fields, not the Markdown of an item's words.",
                })
              const result = {
                item: change.item,
                field: change.field,
                from: current,
                to: change.before,
                path: target.path,
                line: first,
                before: lines.slice(first - 1, last).join('\n'),
                after: rewritten,
              }
              if (input.apply !== true) return { applied: false, ...result }
              lines.splice(first - 1, last - first + 1, ...rewritten.split('\n'))
              yield* fs.writeFileString(fullPath, lines.join('\n')).pipe(Effect.mapError(asksFileFailure))
              yield* history.record({
                root: project.root,
                operation: workstreamRestore.id,
                changes: [{ item: change.item, field: change.field, before: current, after: change.before }],
              })

              return { applied: true, ...result }
            }).pipe(Effect.provideContext(services), Effect.withSpan('workstream restore')),
        }),
        /**
         * History (plugins/workstream/README.md): each mutation reads what it is about to change, runs,
         * and appends one row per changed field once its write succeeded; a preview, a refusal or a no-op appends nothing.
         */
        contribute(workstreamAsksClose).around({
          name: 'history',
          wrap: next => input =>
            Effect.gen(function* () {
              const before = yield* askBefore(input.root, input.id)
              const output = yield* next(input)
              if (output.applied && Option.isSome(before))
                yield* history.record({
                  root: before.value.root,
                  operation: workstreamAsksClose.id,
                  changes: WorkstreamHistory.fieldChanges({ item: input.id, before: before.value.fields, after: WorkstreamHistory.askFields(output.ask) }),
                })

              return output
            }),
        }),
        contribute(workstreamAsksDecide).around({
          name: 'history',
          wrap: next => input =>
            Effect.gen(function* () {
              const before = yield* askBefore(input.root, input.id)
              const output = yield* next(input)
              if (output.applied && Option.isSome(before))
                yield* history.record({
                  root: before.value.root,
                  operation: workstreamAsksDecide.id,
                  changes: WorkstreamHistory.fieldChanges({ item: input.id, before: before.value.fields, after: WorkstreamHistory.askFields(output.ask) }),
                })

              return output
            }),
        }),
        contribute(workstreamAsksMerge).around({
          name: 'history',
          wrap: next => input =>
            Effect.gen(function* () {
              const merged = yield* askBefore(input.root, input.id)
              const canonical = yield* askBefore(input.root, input.into)
              const output = yield* next(input)
              if (output.applied && Option.isSome(merged) && Option.isSome(canonical))
                yield* history.record({
                  root: merged.value.root,
                  operation: workstreamAsksMerge.id,
                  changes: [
                    ...WorkstreamHistory.fieldChanges({ item: input.id, before: merged.value.fields, after: WorkstreamHistory.askFields(output.merged) }),
                    ...WorkstreamHistory.fieldChanges({
                      item: input.into,
                      before: canonical.value.fields,
                      after: WorkstreamHistory.askFields(output.canonical),
                    }),
                  ],
                })

              return output
            }),
        }),
        contribute(workstreamAsksCapture).around({
          name: 'history',
          wrap: next => input =>
            Effect.gen(function* () {
              const output = yield* next(input)
              if (!output.applied || output.written.length === 0) return output
              const texts = new Map(output.proposed.map(proposal => [proposal.id, proposal.text] as const))
              yield* history.record({
                root: (yield* projectOf(input.root)).root,
                operation: workstreamAsksCapture.id,
                changes: output.written.map(written => ({ item: written.id, field: 'created', before: null, after: texts.get(written.id) ?? null })),
              })

              return output
            }),
        }),
        contribute(workstreamLink).around({
          name: 'history',
          wrap: next => input =>
            Effect.gen(function* () {
              const before = yield* linksBefore(input)
              const output = yield* next(input)
              if (Option.isNone(before)) return output
              const threadId = before.value.threadId
              yield* history.record({
                root: (yield* projectOf(input.root)).root,
                operation: workstreamLink.id,
                changes: output.nodes
                  .filter(node => !before.value.roots.has(node.id))
                  .map(node => ({ item: node.id, field: 'thread', before: null, after: threadId })),
              })

              return output
            }),
        }),
        contribute(workstreamUnlink).around({
          name: 'history',
          wrap: next => input =>
            Effect.gen(function* () {
              const before = yield* linksBefore(input)
              const output = yield* next(input)
              if (Option.isNone(before)) return output
              const threadId = before.value.threadId
              const kept = new Set(output.nodes.map(node => node.id))
              const removed = [...before.value.roots].filter(([node]) => input.nodes.includes(node) && !kept.has(node))
              const byRoot = Map.groupBy(removed, ([, root]) => root)
              for (const [root, nodes] of byRoot)
                yield* history.record({
                  root:
                    root === ''
                      ? root
                      : yield* Effect.provideContext(WorkstreamRepo.canonicalRoot(root), services).pipe(
                          Effect.map(project => project.root),
                          Effect.orElseSucceed(() => root),
                        ),
                  operation: workstreamUnlink.id,
                  changes: nodes.map(([node]): FieldChange => ({ item: node, field: 'thread', before: threadId, after: null })),
                })

              return output
            }),
        }),
        whenLoaded(exposures),
        contributeUi({ plugin: 'workstream', entries: [workPanel, workCard, workOpenCommand, threadWorkChip] }),
      ]
    }),
  })
