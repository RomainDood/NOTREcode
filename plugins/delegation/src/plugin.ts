import { DecisionCallers } from '@notrecode/runtime-contracts/decision-advice'
import { contributeUi, type ToolView, uiContributions } from '@notrecode/runtime-contracts/ui'
import { entries as catalogRows } from './exposures.ts'
import { SubagentFacts } from './thread-facts.ts'
import { firstModelResponse, makeStagger, type StaggerOptions } from '@notrecode/fanout'
import { contribute, contributeEach } from '@notrecode/kernel/contribution'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, KernelHandle } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { runsGet, runsKinds, runsList } from '@notrecode/runs'
import { type Migration, migrate } from '@notrecode/storage'
import { type Message, messagesList, messagesSend, ModelChanges, threadsCreate, threadsGet, threadsLink, ThreadTitles } from '@notrecode/threads/contracts'
import { triggersCreate, triggersDisable, triggersUpdate } from '@notrecode/triggers/contracts'
import { Cache, Clock, Duration, Effect, Option, Schedule, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { BackgroundJobs } from './background-jobs.ts'
import { childSettled } from './child-settled.ts'
import { settledSteps } from './settled.ts'
import { HandbackAdvice, type HandbackAdviceMode } from './handback-advice.ts'
import {
  agentChildren,
  agentDelegate,
  type Child,
  delegationCallSubagents,
  type ChildActivity,
  type ChildStatus,
  delegationActivity,
  delegationChildCounts,
  DelegationFailure,
  DelegationRefused,
  delegationReport,
  type DelegationResults,
  delegationRunning,
  delegationThreadSubagents,
  delegationThreadBackgroundJobs,
  delegationSettled,
  delegationTurnChildren,
  operations,
  type TurnChild,
} from './contracts.ts'
import { ChildOutcome, cliTurnChildren, maxTurnChildDepth, oneLine } from './turn-children.ts'
import { CallSubagents } from './call-subagents.ts'
import {
  callSubagentItems,
  resultsNoticeItem,
  rowSubagentsItem,
  subagentsCard,
  subagentsCardBody,
  backgroundJobsCard,
  turnSubagentsItem,
  turnSubagentsLiveItem,
} from './ui-metadata.ts'
import { RunStates } from '@notrecode/runs/contracts'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

export interface DelegationOptions {
  /** How deep delegation may nest: a coordinator's children are depth 1, their children depth 2. Default 2. */
  readonly maxDepth?: number
  /** Children one thread may have unreported at once. Default 8, so a full call of `maxTasksPerCall` fits. */
  readonly maxChildren?: number
  /** Tasks one `agent.delegate` call may start. Default 8; spend is bounded by the budgets plugin, not by this count. */
  readonly maxTasksPerCall?: number
  /**
   * How the children of one `agent.delegate` call are spaced: the first starts at once and each next one as soon as the
   * previous one's first model response arrived, so the provider has cached the batch's prefix by then and every later
   * sibling reads it warm. Bounded by `maxWaitMs`, and on by default (it saves tokens and spends none). Only a batch of
   * two or more is spaced; a singleton never waits. The wait is interruptible: a cancelled `agent.delegate` stops it,
   * forgets the children it never started (they no longer count against `maxChildren`), and the children already started
   * keep their trigger and report.
   */
  readonly stagger?: StaggerOptions
  /**
   * Describe every child that settled to its coordinator as a `child-settled` entry on `agent.context.inject`, so the
   * coordinator's next model step reads that the child finished without polling `agent.children`. Default false: it adds
   * bytes to the prompt at the moment the coordinator wakes, and the cache measurement must pay for them first
   * (plugins/agent-loop/README.md). `delegation.report` already carries the same results, so this is a second copy.
   */
  readonly injectSettled?: boolean
  /**
   * What delegation does with a child's final answer that looks like it handed the task back instead of doing it: `off`
   * (default) reads the answer as the result; `decide` puts an answer the fixed rule cannot name to the `decide.ask`
   * seam and resumes the child once, with the task restated. Costs one judge call per completed child the rule does not
   * name, plus the resumed turn, so it stays off until asked for.
   */
  readonly handbackAdvice?: HandbackAdviceMode
  /**
   * After how many minutes a child with no live run and nothing due to wake it (its turn parked on an event nobody sends,
   * a report that never fired) is reported to its coordinator as stalled. Default 30; 0 turns it off.
   */
  readonly stalledMinutes?: number
}

const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-delegations',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.andThen(
        sql`CREATE TABLE delegations (
          child_thread TEXT PRIMARY KEY,
          parent_thread TEXT NOT NULL,
          run_id TEXT NOT NULL,
          agent TEXT,
          title TEXT NOT NULL,
          task TEXT NOT NULL,
          depth INTEGER NOT NULL,
          trigger_id TEXT,
          created_at INTEGER NOT NULL,
          reported_at INTEGER
        )`,
        sql`CREATE INDEX delegations_parent ON delegations (parent_thread, created_at)`,
      ),
    ),
  },
  {
    // When a child was resumed because it handed its task back: one resume per child, and the count survives a restart.
    id: '002-delegations-resumed',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => sql`ALTER TABLE delegations ADD COLUMN resumed_at INTEGER`),
  },
  {
    // The coordinator turn that delegated: a turn lists its own subagents (`delegation.turnChildren`).
    id: '003-delegations-parent-run',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.andThen(sql`ALTER TABLE delegations ADD COLUMN parent_run TEXT`, sql`CREATE INDEX delegations_parent_run ON delegations (parent_run)`),
    ),
  },
  {
    // When the coordinator was told a child's turn ended with its work still running: told once, its result follows.
    id: '004-delegations-waiting',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => sql`ALTER TABLE delegations ADD COLUMN waiting_at INTEGER`),
  },
  {
    // When the coordinator was told a child sat idle with nothing to wake it: told once, its later end still reports.
    id: '005-delegations-stalled',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => sql`ALTER TABLE delegations ADD COLUMN stalled_at INTEGER`),
  },
]

const Row = Schema.Struct({
  child_thread: Schema.String,
  parent_thread: Schema.String,
  run_id: Schema.String,
  agent: Schema.NullOr(Schema.String),
  title: Schema.String,
  task: Schema.String,
  depth: Schema.Number,
  trigger_id: Schema.NullOr(Schema.String),
  created_at: Schema.Number,
  reported_at: Schema.NullOr(Schema.Number),
  resumed_at: Schema.NullOr(Schema.Number),
  parent_run: Schema.NullOr(Schema.String),
  waiting_at: Schema.NullOr(Schema.Number),
  stalled_at: Schema.NullOr(Schema.Number),
})
type Row = typeof Row.Type
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Row))

const TurnInput = Schema.Struct({ agent: Schema.String, model: Schema.String })
const decodeTurnInput = Schema.decodeUnknownOption(TurnInput)
const AgentRunOutput = Schema.Struct({ runId: Schema.String, started: Schema.Boolean })
const decodeAgentRun = Schema.decodeUnknownEffect(AgentRunOutput)
const decodeAgentIds = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ id: Schema.String })))
/** An external CLI turn's account: its result's, else its input's (a picked account, else the session's). */
const decodeTurnAccount = Schema.decodeUnknownOption(
  Schema.Struct({ account: Schema.optionalKey(Schema.NullOr(Schema.String)), sessionAccount: Schema.optionalKey(Schema.NullOr(Schema.String)) }),
)
/** `accounts.list`, read only for each account's display name, so this plugin holds no contract of ai-accounts. */
const decodeAccountNames = Schema.decodeUnknownOption(
  Schema.Array(Schema.Struct({ account: Schema.Struct({ id: Schema.String, displayName: Schema.String }) })),
)

const failure = (what: string) => (error: { readonly _tag: string; readonly message?: string }) =>
  new DelegationFailure({
    message: `${what} failed: ${error._tag}${error.message === undefined ? '' : `: ${error.message}`}`,
    hint: 'Check the plugin that provides it (threads, runs, agent-loop, triggers), then delegate again.',
  })

const InnerFailure = Schema.Struct({ _tag: Schema.String, message: Schema.optionalKey(Schema.String), hint: Schema.optionalKey(Schema.String) })
const decodeInner = Schema.decodeUnknownOption(InnerFailure)

/**
 * A by-id call fails with `OperationFailed` wrapping the operation's own error: name that one, with its message and
 * hint, so the coordinator (and the person reading its thread) sees why the child did not start.
 */
const describeFailure = (what: string, error: { readonly _tag: string; readonly error?: unknown; readonly hint?: unknown }, fallbackHint: string) => {
  const inner = decodeInner(error.error)
  const detail = inner._tag === 'Some' ? `${inner.value._tag}${inner.value.message === undefined ? '' : `: ${inner.value.message}`}` : error._tag
  const hint = inner._tag === 'Some' && inner.value.hint !== undefined ? inner.value.hint : typeof error.hint === 'string' ? error.hint : fallbackHint
  return new DelegationFailure({ message: `${what} failed: ${detail}`, hint })
}

/**
 * What this plugin adds to `ui.contributions`: everything when no slot is asked, else its items in that slot (a turn's
 * subagent list, the notices of its reports in the timeline).
 */
const slotEntries = (input: { readonly entries: ReadonlyArray<unknown>; readonly slot: string | undefined }): ReadonlyArray<unknown> => {
  const items = [resultsNoticeItem, turnSubagentsItem, turnSubagentsLiveItem, rowSubagentsItem, subagentsCardBody, ...callSubagentItems]
  if (input.slot === undefined) return [...input.entries, subagentsCard, backgroundJobsCard, ...items]
  return [...input.entries, ...items.filter(item => item.slot === input.slot)]
}

/** The model a run names in its input (an agent turn's `model`). */
const decodeRunModel = Schema.decodeUnknownOption(Schema.Struct({ model: Schema.String }))

/** The run states a run never leaves: a child in one of them is done working. */

/** Pages of a child thread `delegation.activity` reads for its tool calls: 20 × 500 messages, a bound on one read. */
const activityPages = 20
/** agent.children's answer: the newest children it lists by default, and how much of each task it keeps (the UI shows one line). */
const defaultChildrenLimit = 20
const childTaskChars = 500

const textOf = (message: Message) =>
  message.parts
    .flatMap(part => (part._tag === 'Text' ? [part.text] : []))
    .join('\n')
    .trim()

/**
 * Coordinator and subagents on the trigger primitive: `agent.delegate` starts one child thread + turn per task and creates
 * one `run` trigger whose action (`delegation.report`) posts the children's results to the coordinator and runs it again.
 * The coordinator's turn ends after delegating; nothing polls.
 */
export const delegationPlugin = (options: DelegationOptions = {}) =>
  definePlugin({
    id: 'delegation',
    version: '0.1.0',
    operations,
    setup: Effect.gen(function* () {
      yield* migrate({ plugin: 'delegation', migrations })
      const sql = yield* SqlClient.SqlClient
      const maxDepth = options.maxDepth ?? 2
      const maxChildren = options.maxChildren ?? 8
      const maxTasksPerCall = options.maxTasksPerCall ?? 8
      const stagger = yield* makeStagger(options.stagger)
      const injectSettled = options.injectSettled ?? false
      const handbackAdvice = options.handbackAdvice ?? 'off'
      const stalledMillis = (options.stalledMinutes ?? 30) * 60_000
      const storage = (what: string) => (cause: unknown) =>
        new DelegationFailure({ message: `${what}: ${String(cause)}`, hint: 'Check the installation database, then retry.' })

      const byParent = (parent: string) =>
        Effect.flatMap(sql`SELECT * FROM delegations WHERE parent_thread = ${parent} ORDER BY created_at, child_thread`, decodeRows).pipe(
          Effect.mapError(storage('read delegations')),
        )
      const byChild = (child: string) =>
        Effect.map(
          Effect.flatMap(sql`SELECT * FROM delegations WHERE child_thread = ${child}`, decodeRows).pipe(Effect.mapError(storage('read delegations'))),
          rows => Option.fromUndefinedOr(rows[0]),
        )
      const byRuns = (runIds: ReadonlyArray<string>) =>
        runIds.length === 0
          ? Effect.succeed<ReadonlyArray<Row>>([])
          : Effect.flatMap(sql`SELECT * FROM delegations WHERE ${sql.in('run_id', runIds)}`, decodeRows).pipe(Effect.mapError(storage('read delegations')))

      const byParentRun = (runId: string) =>
        Effect.flatMap(sql`SELECT * FROM delegations WHERE parent_run = ${runId} ORDER BY created_at, child_thread`, decodeRows).pipe(
          Effect.mapError(storage('read delegations')),
        )

      /** How many children each of these threads delegated to, in one grouped read. */
      const childCounts = (parents: ReadonlyArray<string>) =>
        parents.length === 0
          ? Effect.succeed(new Map<string, number>())
          : sql<{ readonly parent_thread: string; readonly count: number }>`
              SELECT parent_thread, COUNT(*) AS count FROM delegations WHERE ${sql.in('parent_thread', parents)} GROUP BY parent_thread`.pipe(
              Effect.mapError(storage('read delegations')),
              Effect.map(rows => new Map(rows.map(row => [row.parent_thread, row.count] as const))),
            )

      /**
       * One turn's delegations: the rows its run recorded (`parent_run`), plus rows of a delegation whose parent run was never
       * recorded (a CLI runtime turn was refused by the old kind check) that were created while this turn ran.
       */
      const rowsOfTurn = (input: { readonly threadId: string; readonly runId: string; readonly started: number | null; readonly until: number | null }) => {
        if (input.started === null) return byParentRun(input.runId)
        const legacy =
          input.until === null
            ? sql`(parent_run IS NULL AND parent_thread = ${input.threadId} AND created_at >= ${input.started})`
            : sql`(parent_run IS NULL AND parent_thread = ${input.threadId} AND created_at >= ${input.started} AND created_at < ${input.until})`
        return Effect.flatMap(sql`SELECT * FROM delegations WHERE parent_run = ${input.runId} OR ${legacy} ORDER BY created_at, child_thread`, decodeRows).pipe(
          Effect.mapError(storage('read delegations')),
        )
      }

      /**
       * The calling agent turn: an agent's tool call carries its run id as the correlation id. The kinds `agent.run` starts
       * cover the native loop (`agent.turn`) and every CLI runtime (`agent.external.<agent>`), never a background run.
       * A CLI runtime's MCP gateway names only its thread under a warm session (its run id would be stale on the next
       * turn), so such a call is the thread's running turn: without it the child had no model and refused to start.
       */
      const callerRun = Effect.gen(function* () {
        const kernel = yield* Kernel
        const invocation = yield* CurrentInvocation
        const turnKinds = yield* kernel.invoke(runsKinds, {}).pipe(
          Effect.map(kinds => new Set(kinds.filter(kind => kind.startOperation === 'agent.run').map(kind => kind.kind))),
          Effect.orElseSucceed(() => new Set<string>(['agent.turn'])),
        )
        if (turnKinds.size === 0) turnKinds.add('agent.turn')
        const run = yield* Effect.option(kernel.invoke(runsGet, { runId: invocation.correlationId }))
        if (Option.isSome(run)) return turnKinds.has(run.value.kind) ? run : Option.none()
        const thread = invocation.scope.thread
        if (invocation.participant.kind !== 'mcp' || thread === undefined) return Option.none()
        const running = (yield* kernel.invoke(runsList, { threadId: thread }).pipe(Effect.orElseSucceed(() => []))).find(
          summary => turnKinds.has(summary.kind) && !RunStates.isTerminal(summary.state),
        )
        if (running === undefined) return Option.none()

        return yield* Effect.option(kernel.invoke(runsGet, { runId: running.runId }))
      })

      const lastResult = (threadId: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const page = yield* kernel.invoke(messagesList, { thread: threadId, order: 'desc', limit: 50 })

          const answer = page.messages.find(message => message.author.kind === 'agent' && textOf(message) !== '')
          return answer === undefined ? null : textOf(answer)
        }).pipe(Effect.orElseSucceed(() => null))

      /**
       * The model a child answers on, from its newest 100 messages: every step stamps it. Not `threads.model`, which reads
       * the child's whole history and the parent's (up to 10k messages each): a coordinator's panel paid that per child
       * on every refresh and pushed serve past its heap.
       */
      const currentModel = (threadId: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const page = yield* kernel.invoke(messagesList, { thread: threadId, order: 'desc', limit: 100 })

          return ModelChanges.currentOf(page.messages.toReversed())?.model ?? null
        }).pipe(Effect.orElseSucceed(() => null))

      /** A running child's newest tool call, from its last page of 20 messages: one read per running row. */
      const latestStep = (threadId: string, views: ReadonlyMap<string, ToolView>) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const page = yield* kernel.invoke(messagesList, { thread: threadId, order: 'desc', limit: 20 })

          return ChildOutcome.currentStep({ messages: page.messages, views })
        }).pipe(Effect.orElseSucceed(() => null))

      /**
       * The tool rows the plugins declare (`ToolView` in `ui.contributions`), by tool: a running row names its step as the
       * timeline's row of that call does. A kernel without the layout plugin has none, and every step reads generic.
       */
      const toolViews = Effect.gen(function* () {
        const kernel = yield* Kernel
        const entries = yield* kernel.invoke(uiContributions, {})

        return new Map(entries.flatMap(entry => (entry._tag === 'ToolView' ? [[entry.tool, entry] as const] : [])))
      }).pipe(Effect.orElseSucceed((): ReadonlyMap<string, ToolView> => new Map()))

      /**
       * The one wake trigger of a coordinator: it watches the runs named, and its action reports them to the coordinator.
       * `each` reports per child, `all` when every watched run settled. A hand-back resume re-arms the same trigger with
       * the run it started, batched, so the coordinator is woken by the resumed answers and not once per child.
       */
      const reportTrigger = (input: { readonly parentId: string; readonly watched: ReadonlyArray<string>; readonly each: boolean }) => ({
        name: `subagents of ${input.parentId} report back (${input.each ? 'each' : 'all'})`.slice(0, 120),
        source: { type: 'run' as const, config: { runIds: input.watched, all: !input.each } },
        action: {
          _tag: 'Invoke' as const,
          operation: delegationReport.id,
          input: { parentThreadId: input.parentId, runIds: input.each ? ['{{event.data.runId}}'] : input.watched },
        },
        // One report per child (each) or per batch (all), whatever the rate of other triggers.
        rateLimit: { max: Math.max(1, input.watched.length), perSeconds: 60 },
      })

      const delegate = (input: typeof agentDelegate.input.Type) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const invocation = yield* CurrentInvocation
          const parentId = input.threadId ?? invocation.scope.thread
          if (parentId === undefined)
            return yield* new DelegationRefused({ message: 'agent.delegate needs a coordinator thread', hint: 'Pass threadId, or call it from an agent turn.' })
          if (input.tasks.length > maxTasksPerCall)
            return yield* new DelegationRefused({
              message: `${input.tasks.length} tasks in one call exceed the limit of ${maxTasksPerCall}`,
              hint: 'Split the work into several agent.delegate calls, or raise plugins.builtin.delegation.config.maxTasksPerCall.',
            })
          const parent = yield* kernel.invoke(threadsGet, { thread: parentId }).pipe(Effect.mapError(failure(`threads.get ${parentId}`)))
          const depth = Option.match(yield* byChild(parentId), { onNone: () => 0, onSome: row => row.depth }) + 1
          if (depth > maxDepth)
            return yield* new DelegationRefused({
              message: `delegation depth ${depth} exceeds the limit ${maxDepth}`,
              hint: 'Do this task yourself, or raise plugins.builtin.delegation.config.maxDepth.',
            })
          const open = (yield* byParent(parentId)).filter(row => row.reported_at === null).length
          if (open + input.tasks.length > maxChildren)
            return yield* new DelegationRefused({
              message: `${open} children are still running and ${input.tasks.length} more would exceed ${maxChildren}`,
              hint: 'Wait for the running children to report (end your turn), or raise maxChildren.',
            })
          const caller = yield* callerRun
          const turn = Option.flatMap(caller, detail => decodeTurnInput(detail.input))
          const parentRun = Option.getOrNull(Option.map(caller, detail => detail.runId))
          // A model id names its runtime (`claude-code/claude-opus-5-5`): such a task runs there, not on the coordinator's
          // agent, and a task whose explicit agent is another runtime refuses the whole batch before any child exists.
          const agentIds = yield* kernel.invokeEncoded('agents.list', {}).pipe(
            Effect.flatMap(decodeAgentIds),
            Effect.map(agents => new Set(agents.map(each => each.id))),
            Effect.orElseSucceed(() => new Set<string>()),
          )
          const runtimeOf = (model: string | undefined) => {
            const namespace = model?.split('/', 1)[0]
            return namespace !== undefined && namespace !== model && agentIds.has(namespace) ? namespace : undefined
          }
          for (const [index, task] of input.tasks.entries()) {
            const named = runtimeOf(task.model)
            if (task.agent !== undefined && named !== undefined && named !== task.agent)
              return yield* new DelegationRefused({
                message: `task ${index + 1} names agent ${task.agent} and model ${task.model ?? ''}, which the ${named} runtime runs: no subagent was started`,
                hint: `Leave out agent (the model picks ${named}), or name agent: "${named}", then delegate again.`,
              })
          }
          const at = yield* Clock.currentTimeMillis
          const children: Array<Child> = []
          const pending: Array<{ readonly child: Child; readonly model: string | undefined }> = []
          // One child after the other: a failure stops before more threads and turns are created, and titles keep task order.
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- ordered, fail-fast creation
          for (const task of input.tasks) {
            const title = task.title ?? ThreadTitles.fromMessage(task.task)
            // Delegation reports its children itself (`delegation.report`), so the generic creator notice opts out here.
            const create = parent.project === null ? { title, notifyCreator: false } : { title, notifyCreator: false, project: parent.project }
            const child = yield* kernel.invoke(threadsCreate, create).pipe(Effect.mapError(failure('threads.create')))
            if (input.workspace === 'isolated') {
              if (parent.project === null)
                return yield* new DelegationRefused({
                  message: 'isolated workspaces need a project on the coordinator thread',
                  hint: 'Use workspace: "shared".',
                })
              yield* kernel.invokeEncoded('workspaces.create', { thread: child.id, project: parent.project }).pipe(
                Effect.mapError(
                  error =>
                    new DelegationFailure({
                      message: `workspaces.create failed: ${error._tag}`,
                      hint: 'Enable the workspace plugin, or use workspace: "shared".',
                    }),
                ),
              )
            }
            const agent = task.agent ?? runtimeOf(task.model) ?? Option.getOrUndefined(Option.map(turn, value => value.agent))
            // An agent's own messages are never input to it: a task the coordinator posts to a child running the same
            // agent (the default one, typically) would leave the child with nothing to run. That task is posted by the
            // delegation instead, on the coordinator's behalf.
            const sameAgent = invocation.participant.kind === 'agent' && (agent === undefined || `agent:${agent}` === invocation.participant.id)
            const post = kernel
              .invoke(messagesSend, { thread: child.id, parts: [{ _tag: 'Text', text: task.task }] })
              .pipe(Effect.mapError(failure('messages.send')))
            yield* sameAgent
              ? post.pipe(
                  withInvocation({ ...invocation, participant: { id: `delegation:${parentId}`, kind: 'automation', onBehalfOf: invocation.participant } }),
                )
              : post
            // The calling turn's model goes only to a child of that same agent: another agent runs its own configured model,
            // and a Claude Code turn's `claude-code/…` id handed to a codex agent was refused before the child started.
            const model =
              task.model ??
              Option.getOrUndefined(
                Option.map(
                  Option.filter(turn, value => value.agent === agent),
                  value => value.model,
                ),
              )
            // The run id is chosen here, so the wake trigger can watch it before the child starts (agent.run takes it).
            const runId = WallClock.randomId()
            yield* sql`INSERT INTO delegations (child_thread, parent_thread, run_id, agent, title, task, depth, created_at, parent_run)
              VALUES (${child.id}, ${parentId}, ${runId}, ${agent ?? null}, ${title}, ${task.task}, ${depth}, ${at}, ${parentRun})`.pipe(
              Effect.mapError(storage('record delegation')),
            )
            pending.push({ child: { threadId: child.id, runId, agent: agent ?? null, title, depth }, model })
          }
          const runIds = pending.map(entry => entry.child.runId)
          const each = input.wake === 'each'
          const triggerSpec = (watched: ReadonlyArray<string>) => reportTrigger({ parentId, watched, each })
          // The trigger exists (and its rows name it) before any child starts: a child that finishes at once still wakes
          // the coordinator, and its report can disable the trigger once every sibling reported.
          const trigger = yield* kernel.invoke(triggersCreate, triggerSpec(runIds)).pipe(Effect.mapError(failure('triggers.create')))
          yield* sql`UPDATE delegations SET trigger_id = ${trigger.id} WHERE ${sql.in('run_id', runIds)}`.pipe(Effect.mapError(storage('record delegation')))
          const starts = Effect.gen(function* () {
            // The child whose first model response the batch is waiting for before it starts the next one.
            let previous: string | undefined
            // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- ordered, fail-fast starts with a stagger
            for (const entry of pending) {
              // Children start in task order: the first pays the cold prefix, and every later sibling starts once the
              // previous child's first model response is in, so it reads that same cache entry warm. A singleton never
              // waits; `maxWaitMs` releases a sibling when the response is slower than the window.
              if (previous !== undefined) {
                yield* stagger.waitFor(previous)
                yield* stagger.forget(previous)
              }
              const child = entry.child
              yield* stagger.track(child.runId)
              yield* kernel
                .invokeEncoded('agent.run', {
                  threadId: child.threadId,
                  runId: child.runId,
                  ...(child.agent === null ? {} : { agent: child.agent }),
                  ...(entry.model === undefined ? {} : { model: entry.model }),
                })
                .pipe(
                  Effect.flatMap(decodeAgentRun),
                  Effect.mapError(error => describeFailure('agent.run', error, 'Check agents.list and the agent-loop plugin, then delegate again.')),
                  Effect.flatMap(started =>
                    started.runId === child.runId
                      ? Effect.sync(() => children.push(child))
                      : // An agent.run implementation that does not honor runId: record the id it chose and watch that one instead.
                        sql`UPDATE delegations SET run_id = ${started.runId} WHERE run_id = ${child.runId}`.pipe(
                          Effect.mapError(storage('record delegation')),
                          Effect.andThen(Effect.sync(() => children.push({ ...child, runId: started.runId }))),
                        ),
                  ),
                  // A cancel lands between starts, never inside one: a run is either recorded as started or never asked for.
                  Effect.uninterruptible,
                )
              const started = children.at(-1)
              if (started === undefined) continue
              // An `agent.run` that chose its own run id is tracked under that one: the batch reads the response it sends.
              if (started.runId !== child.runId) {
                yield* stagger.forget(child.runId)
                yield* stagger.track(started.runId)
              }
              previous = started.runId
            }
            if (previous !== undefined) yield* stagger.forget(previous)
          })
          // A batch cancelled or failed mid-way: no run will report for the children that never started, so their rows go
          // (an unreported row holds a maxChildren slot forever) and the trigger watches only the runs that did start.
          const abandonUnstarted = Effect.gen(function* () {
            const unstarted = pending.slice(children.length).map(entry => entry.child.runId)
            if (unstarted.length > 0)
              yield* sql`DELETE FROM delegations WHERE ${sql.in('run_id', unstarted)}`.pipe(Effect.mapError(storage('forget unstarted children')))
            const waiting = (yield* byParent(parentId)).filter(row => row.trigger_id === trigger.id && row.reported_at === null)
            if (waiting.length === 0) return yield* kernel.invoke(triggersDisable, { id: trigger.id })
            yield* kernel.invoke(triggersUpdate, { id: trigger.id, ...triggerSpec(children.map(child => child.runId)) })
          }).pipe(Effect.ignore)
          yield* Effect.onError(starts, () => abandonUnstarted)
          if (children.some((child, index) => child.runId !== runIds[index]))
            yield* kernel
              .invoke(triggersUpdate, { id: trigger.id, ...triggerSpec(children.map(child => child.runId)) })
              .pipe(Effect.mapError(failure('triggers.update')))
          // Each child hangs under its coordinator in `threads.tree`. Linked after the trigger exists, so the children's runs
          // and the trigger creation are not spread further apart; a threads plugin without lineage links skips it.
          if (Option.isSome(yield* Effect.option(kernel.operation(threadsLink.id))))
            yield* Effect.forEach(children, child => kernel.invoke(threadsLink, { threadId: child.threadId, parentId, kind: 'delegation' }), {
              discard: true,
            }).pipe(Effect.mapError(failure('threads.link')))

          return {
            children,
            triggerId: trigger.id,
            note: `${TextKit.plural({ count: children.length, one: 'subagent' })} started. End your turn now: you will be woken with ${each ? 'each result as it arrives' : 'all results once every child finished'}.`,
          }
        }).pipe(Effect.withSpan('agent delegate', { attributes: { tasks: input.tasks.length } }))

      /** Wakes the coordinator with the agent and model it delegated from: the run it started, `null` when it was left asleep. */
      const wakeCoordinator = (parentThreadId: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const [latest] = yield* kernel.invoke(runsList, { kind: 'agent.turn', threadId: parentThreadId, limit: 1 }).pipe(Effect.orElseSucceed(() => []))
          // A coordinator parked on a person (an approval card, a pause) is never woken: the results message already sits
          // in its thread for when the wait resolves, and starting or joining a turn beside the decision it owes steals it.
          if (latest !== undefined && (latest.state === 'waitingApproval' || latest.state === 'paused')) return null
          const coordinator = latest === undefined ? Option.none() : yield* Effect.option(kernel.invoke(runsGet, { runId: latest.runId }))
          const remembered = Option.flatMap(coordinator, detail => decodeTurnInput(detail.input))
          const woken = yield* kernel
            .invokeEncoded('agent.run', {
              threadId: parentThreadId,
              ...Option.match(remembered, { onNone: () => ({}), onSome: value => ({ agent: value.agent, model: value.model }) }),
            })
            .pipe(
              Effect.flatMap(decodeAgentRun),
              Effect.mapError(
                error =>
                  new DelegationFailure({
                    message: `agent.run on the coordinator failed: ${error._tag}`,
                    hint: 'Run the coordinator with agent.run; the results are in its thread.',
                  }),
              ),
            )

          return woken.runId
        })

      const report = (input: typeof delegationReport.input.Type) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const invocation = yield* CurrentInvocation
          const found = (yield* byRuns(input.runIds)).filter(row => row.parent_thread === input.parentThreadId)
          if (found.length === 0)
            return yield* new DelegationRefused({
              message: `no child of ${input.parentThreadId} has run ${input.runIds.join(', ')}`,
              hint: 'List children with agent.children.',
            })
          // A child reports once: a trigger delivery replayed after a crash, or a retry of a failed wake, reports no
          // message and wakes nobody for a child whose results the coordinator already read.
          const rows = found.filter(row => row.reported_at === null)
          if (rows.length === 0) return { messageId: '', runId: null, reported: [] }
          const settled = yield* Effect.forEach(rows, row =>
            Effect.gen(function* () {
              const run = yield* Effect.option(kernel.invoke(runsGet, { runId: row.run_id }))
              // A turn that ended while its work still runs (a CLI's background task, the wake turn it starts) is not a result.
              const live = yield* kernel
                .invoke(runsList, { threadId: row.child_thread, states: ['queued', 'running', 'waiting', 'waitingApproval'], limit: 20 })
                .pipe(
                  Effect.map(runs => Option.fromUndefinedOr(runs.find(each => each.runId !== row.run_id))),
                  Effect.orElseSucceed(() => Option.none()),
                )

              return {
                live,
                waitingAt: row.waiting_at,
                threadId: row.child_thread,
                runId: row.run_id,
                title: row.title,
                task: row.task,
                agent: row.agent,
                triggerId: row.trigger_id,
                alreadyResumed: row.resumed_at !== null,
                state: Option.match(run, { onNone: () => 'unknown', onSome: detail => detail.state }),
                reason: Option.getOrNull(Option.flatMap(run, detail => Option.fromNullishOr(detail.reason))),
                text: yield* lastResult(row.child_thread),
              }
            }),
          )
          const at = yield* Clock.currentTimeMillis
          /**
           * A child that handed its task back is started again once: the task is restated in its own thread, and its row
           * names the run that replaces the settled one, so the resumed answer is the one reported and the coordinator's
           * trigger watches that run. Every entry is the run that settled and was resumed — the old one, which is what
           * the report compares — and that is all the report asks of it. A child resumed before is never resumed again:
           * the answer it hands back stands.
           */
          const resumedRuns = new Set<string>(
            (yield* Effect.forEach(
              settled,
              child =>
                Effect.gen(function* () {
                  if (Option.isSome(child.live)) return []
                  if (!HandbackAdvice.due({ advice: handbackAdvice, state: child.state, answer: child.text, resumed: child.alreadyResumed })) return []
                  const advice = yield* HandbackAdvice.advise(kernel, { task: child.task, answer: child.text ?? '' })
                  if (Option.isNone(advice) || advice.value.verdict !== 'handback') return []
                  const runId = WallClock.randomId()
                  // Posted as the delegation, not as the coordinator's agent: a task the coordinator's own agent wrote in
                  // the child thread would never be input to that agent.
                  yield* kernel
                    .invoke(messagesSend, {
                      thread: child.threadId,
                      parts: [{ _tag: 'Text', text: HandbackAdvice.resumeText({ task: child.task, reason: advice.value.reason }) }],
                    })
                    .pipe(
                      Effect.mapError(failure('messages.send')),
                      withInvocation({
                        ...invocation,
                        participant: { id: `delegation:${input.parentThreadId}`, kind: 'automation', onBehalfOf: invocation.participant },
                      }),
                    )
                  yield* sql`UPDATE delegations SET run_id = ${runId}, resumed_at = ${at} WHERE run_id = ${child.runId}`.pipe(
                    Effect.mapError(storage('record resume')),
                  )
                  const resumeRun = child.agent === null ? { threadId: child.threadId, runId } : { threadId: child.threadId, runId, agent: child.agent }
                  yield* kernel.invokeEncoded('agent.run', resumeRun).pipe(
                    Effect.flatMap(decodeAgentRun),
                    Effect.mapError(
                      error =>
                        new DelegationFailure({
                          message: `agent.run on the resumed child failed: ${error._tag}`,
                          hint: 'The child handed its task back; run it again with agent.run, or disable delegation.handbackAdvice.',
                        }),
                    ),
                    // The row already names the new run: a resume that could not start is the child's last answer.
                    Effect.ignore,
                  )

                  return [child.runId]
                }),
              // One nudge at a time: a resumed child reads the task restated after its own answer, in thread order.
              { concurrency: 1 },
            )).flat(),
          )
          const working = settled.flatMap(child => (Option.isSome(child.live) ? [{ ...child, live: child.live.value }] : []))
          const finished = settled.filter(child => !resumedRuns.has(child.runId) && Option.isNone(child.live))
          // The coordinator hears once that a child still works; the row follows the run that works now, so its end reports.
          yield* Effect.forEach(
            working,
            child =>
              Effect.gen(function* () {
                const armed = yield* kernel
                  .invoke(triggersCreate, reportTrigger({ parentId: input.parentThreadId, watched: [child.live.runId], each: false }))
                  .pipe(Effect.mapError(failure('triggers.create')))
                yield* sql`UPDATE delegations SET run_id = ${child.live.runId}, trigger_id = ${armed.id}, waiting_at = COALESCE(waiting_at, ${at})
                  WHERE run_id = ${child.runId}`.pipe(Effect.mapError(storage('record waiting child')))
              }),
            { discard: true },
          )
          const announced = working.filter(child => child.waitingAt === null)
          const waitingOn = (live: (typeof working)[number]['live']) => live.pendingWait?.reason?.label ?? `${live.kind} ${live.state}`
          /**
           * Only a child that finished is reported as a result. A child resumed by this wave hands its task back, so the
           * answer it left is not a result: its entry names the resume and says where the answer comes from. A child whose
           * run replaced a settled one reports the result of that resume, labelled so the coordinator reads where it came
           * from (a child that hands back again after its resume reports that answer as it stands, also labelled).
           */
          const entry = (child: (typeof settled)[number]) =>
            Option.isSome(child.live)
              ? `\n### ${child.title} — waiting (${waitingOn(child.live.value)})\nthread ${child.threadId}\n\nIts turn ended while its work still runs; its result is reported when that ends.\n\n${(child.text ?? '(no answer)').slice(0, 2_000)}`
              : resumedRuns.has(child.runId)
                ? `\n### ${child.title} — handed the task back; resumed once\nthread ${child.threadId}\n\nIt was started again with the task restated; the answer of that run is its result.`
                : `\n### ${child.title} — ${child.state}${child.reason === null ? '' : ` (${child.reason})`}${child.alreadyResumed ? ' (handed the task back; resumed once)' : ''}\nthread ${child.threadId}\n\n${(child.text ?? '(no answer)').slice(0, 6_000)}`
          const turnRunId = rows.find(row => row.parent_run !== null)?.parent_run ?? undefined
          const reported = {
            children: [
              ...finished.map(child => ({
                threadId: child.threadId,
                runId: child.runId,
                title: child.title,
                state: child.state,
                text: (child.text ?? '').slice(0, 2_000),
                ...(child.reason === null ? {} : { reason: child.reason }),
              })),
              ...announced.map(child => ({
                threadId: child.threadId,
                runId: child.live.runId,
                title: child.title,
                state: 'waiting',
                text: (child.text ?? '').slice(0, 2_000),
                reason: waitingOn(child.live),
              })),
            ],
            resumed: settled.filter(child => resumedRuns.has(child.runId)).map(child => ({ threadId: child.threadId, title: child.title })),
          } satisfies DelegationResults
          const results: DelegationResults = turnRunId === undefined ? reported : { ...reported, turnRunId }
          const told = settled.filter(child => Option.isNone(child.live) || child.waitingAt === null)
          const text = [`Subagent result${finished.length === 1 ? '' : 's'} (${finished.length} reported):`, ...told.map(entry)].join('\n')
          // A child whose work still runs, already announced, is followed silently: its own end reports.
          const message =
            told.length === 0
              ? { id: '' }
              : yield* kernel
                  .invoke(messagesSend, {
                    thread: input.parentThreadId,
                    parts: [
                      { _tag: 'Text', text },
                      { _tag: 'Extension', kind: 'delegation.results', data: results },
                    ],
                  })
                  .pipe(Effect.mapError(failure('messages.send')))
          const reportedIds = finished.map(child => child.runId)
          if (reportedIds.length > 0)
            yield* sql`UPDATE delegations SET reported_at = ${at} WHERE ${sql.in('run_id', reportedIds)}`.pipe(Effect.mapError(storage('record report')))
          // Once every child of a trigger reported, the trigger has nothing left to watch; a resumed child still running
          // needs a trigger watching the run it was started with.
          const triggerIds = [...new Set(settled.flatMap(child => (child.triggerId === null ? [] : [child.triggerId])))]
          for (const triggerId of triggerIds) {
            const waiting = (yield* byParent(input.parentThreadId)).filter(row => row.trigger_id === triggerId && row.reported_at === null)
            if (waiting.length === 0) yield* Effect.ignore(kernel.invoke(triggersDisable, { id: triggerId }))
            else if (resumedRuns.size > 0) {
              // The trigger that just fired is spent: a batch trigger fires once and is disabled after it, and the rows it
              // watched now name the runs that replaced the resumed ones. A trigger of its own watches those, so their
              // answers wake the coordinator — updating the spent one would leave it disabled and their runs unreported.
              const armed = yield* kernel
                .invoke(triggersCreate, reportTrigger({ parentId: input.parentThreadId, watched: waiting.map(row => row.run_id), each: false }))
                .pipe(Effect.mapError(failure('triggers.create')))
              yield* sql`UPDATE delegations SET trigger_id = ${armed.id} WHERE trigger_id = ${triggerId} AND reported_at IS NULL`.pipe(
                Effect.mapError(storage('record resume trigger')),
              )
              yield* Effect.ignore(kernel.invoke(triggersDisable, { id: triggerId }))
            }
          }
          // A wave that only handed its tasks back wakes nobody: the resumed children wake the coordinator with their
          // results, and the message above already says what was started again.
          if (finished.length === 0) return { messageId: message.id, runId: null, reported: reportedIds }

          return { messageId: message.id, runId: yield* wakeCoordinator(input.parentThreadId), reported: reportedIds }
        }).pipe(Effect.withSpan('delegation report', { attributes: { parent: input.parentThreadId, children: input.runIds.length } }))

      const children = (input: typeof agentChildren.input.Type) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const invocation = yield* CurrentInvocation
          const parentId = input.threadId ?? invocation.scope.thread
          if (parentId === undefined) return yield* new DelegationRefused({ message: 'agent.children needs a thread', hint: 'Pass threadId.' })
          // A coordinator delegates hundreds of children over its life: their full tasks and results ran to 374K characters
          // in one answer (ae2be877, 87 children), past what an agent's tool result may hold.
          const rows = (yield* byParent(parentId)).slice(-(input.limit ?? defaultChildrenLimit))
          return yield* Effect.forEach(rows, row =>
            Effect.gen(function* () {
              const run = yield* Effect.option(kernel.invoke(runsGet, { runId: row.run_id }))
              const status: ChildStatus = {
                threadId: row.child_thread,
                runId: row.run_id,
                agent: row.agent,
                title: row.title,
                depth: row.depth,
                parentThreadId: row.parent_thread,
                task: TextKit.clip({ text: row.task, max: childTaskChars }),
                state: Option.match(run, { onNone: () => 'unknown', onSome: detail => detail.state }),
                reported: row.reported_at !== null,
                result: Option.getOrNull(Option.map(Option.fromNullishOr(yield* lastResult(row.child_thread)), text => text.slice(0, 2_000))),
                triggerId: row.trigger_id,
              }

              return status
            }),
          )
        })

      /** A child thread's tool calls so far and its latest message with text, read in pages from its start. */
      const reading = (threadId: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          let toolCalls = 0
          let lastMessage: string | null = null
          let cursor: number | null = null
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each page starts at the previous page's cursor
          for (let page = 0; page < activityPages; page++) {
            const answer: typeof messagesList.output.Type = yield* kernel.invoke(
              messagesList,
              cursor === null ? { thread: threadId, limit: 500 } : { thread: threadId, limit: 500, cursor },
            )
            for (const message of answer.messages) {
              toolCalls += message.parts.filter(part => part._tag === 'ToolCall').length
              const text = message.author.kind === 'agent' ? textOf(message) : ''
              if (text !== '') lastMessage = text.slice(0, 2_000)
            }
            if (answer.next === null) break
            cursor = answer.next
          }

          return { toolCalls, lastMessage }
        }).pipe(Effect.orElseSucceed(() => ({ toolCalls: 0, lastMessage: null })))

      const activity = (input: typeof delegationActivity.input.Type) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const invocation = yield* CurrentInvocation
          const parentId = input.threadId ?? invocation.scope.thread
          if (parentId === undefined) return yield* new DelegationRefused({ message: 'delegation.activity needs a thread', hint: 'Pass threadId.' })
          const rows = yield* byParent(parentId)
          const working = yield* Effect.forEach(
            rows,
            row =>
              Effect.gen(function* () {
                const run = yield* Effect.option(kernel.invoke(runsGet, { runId: row.run_id }))
                if (Option.isNone(run) || RunStates.isTerminal(run.value.state)) return []
                const read = yield* reading(row.child_thread)

                const child: ChildActivity = {
                  threadId: row.child_thread,
                  runId: row.run_id,
                  parentRunId: row.parent_run,
                  title: row.title,
                  task: row.task,
                  agent: row.agent,
                  model: Option.getOrNull(Option.map(decodeRunModel(run.value.input), turn => turn.model)),
                  state: run.value.state,
                  startedAt: run.value.createdAt,
                  toolCalls: read.toolCalls,
                  lastMessage: read.lastMessage,
                }
                return [child]
              }),
            { concurrency: 4 },
          )

          return working.flat()
        }).pipe(Effect.withSpan('delegation activity', { attributes: { thread: input.threadId ?? null } }))

      /**
       * The turn's messages, newest first in pages, until the pages reach back before the turn started. A turn's start
       * is usually a few dozen messages back on a long thread, so the pages start small and grow: the facts poll reads
       * this for every parent of a mirrored row, and a full first page cost each one ~0.8 MB on a coordinator thread.
       */
      const turnMessages = (threadId: string, startedAt: number, pages = activityPages) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const messages: Array<Message> = []
          const reach = pages * 500
          let cursor: number | null = null
          let limit = startedAt > 0 ? 25 : 500
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each page starts at the previous page's cursor
          while (messages.length < reach) {
            const answer: typeof messagesList.output.Type = yield* kernel.invoke(
              messagesList,
              cursor === null ? { thread: threadId, order: 'desc', limit } : { thread: threadId, order: 'desc', limit, cursor },
            )
            messages.push(...answer.messages)
            const oldest = answer.messages.at(-1)
            if (answer.next === null || oldest === undefined || oldest.at < startedAt) break
            cursor = answer.next
            limit = Math.min(500, limit * 4, reach - messages.length)
          }

          return messages
        }).pipe(Effect.orElseSucceed((): ReadonlyArray<Message> => []))

      /** One delegation row under `parent` (null for the turn's own): the row a view draws, and nothing about its own children. */
      const childRow = (input: {
        readonly row: Row
        readonly parent: string | null
        readonly depth: number
        readonly views: Effect.Effect<ReadonlyMap<string, ToolView>, never, Kernel>
        /** The run read already, when the caller classified this row first. */
        readonly run?: Option.Option<typeof runsGet.output.Type>
      }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const run = input.run ?? (yield* Effect.option(kernel.invoke(runsGet, { runId: input.row.run_id })))
          const settled = Option.match(run, { onNone: () => true, onSome: found => RunStates.isTerminal(found.state) })
          const state: TurnChild['state'] = Option.match(run, {
            onNone: () => 'failed',
            onSome: found => (!settled ? 'running' : found.state === 'completed' ? 'finished' : 'failed'),
          })
          // `runs.retry` takes a failed run back to running; a cancelled one is final.
          const retryBlockedBy =
            state !== 'failed'
              ? null
              : Option.match(run, {
                  onNone: () => 'Its run is gone: delegate the task again.',
                  onSome: found => (found.state === 'failed' ? null : 'A cancelled run cannot be retried: delegate the task again.'),
                })
          const answer = settled ? yield* lastResult(input.row.child_thread) : null
          const current = settled ? null : yield* latestStep(input.row.child_thread, yield* input.views)
          const model = yield* currentModel(input.row.child_thread)

          const reason = Option.getOrNull(Option.flatMap(run, found => Option.fromNullishOr(found.reason)))
          const result =
            state === 'failed'
              ? ChildOutcome.verdict({ cancelled: Option.exists(run, found => found.state === 'cancelled'), error: reason })
              : answer === null
                ? null
                : oneLine(answer)
          const detail = state === 'failed' ? (reason ?? answer) : answer
          return {
            source: 'notrecode' as const,
            id: input.row.run_id,
            name: input.row.title,
            task: oneLine(input.row.task),
            state,
            result: result === '' ? null : result,
            detail: detail === null || detail.trim() === '' ? null : TextKit.clip({ text: detail.trim(), max: 4_000 }),
            startedAt: Option.match(run, { onNone: () => input.row.created_at, onSome: found => found.createdAt }),
            finishedAt: settled ? Option.getOrNull(Option.map(run, found => found.updatedAt)) : null,
            current,
            steps: [],
            model,
            threadId: input.row.child_thread,
            callId: null,
            retryBlockedBy,
            parent: input.parent,
            depth: input.depth,
          } satisfies TurnChild
        })

      const turnChildren = (input: typeof delegationTurnChildren.input.Type & { readonly until?: number | null }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const turn = yield* Effect.option(kernel.invoke(runsGet, { runId: input.runId }))
          // Read once per answer, and only when a row runs.
          const views = yield* Effect.cached(toolViews)
          const started = Option.getOrNull(Option.map(turn, found => found.createdAt))
          const settled = Option.match(turn, { onNone: () => true, onSome: found => RunStates.isTerminal(found.state) })
          const until = input.until === undefined ? (settled ? Option.getOrNull(Option.map(turn, found => found.updatedAt)) : null) : input.until
          const own = yield* Effect.forEach(
            yield* rowsOfTurn({ threadId: input.threadId, runId: input.runId, started, until }),
            row => childRow({ row, parent: null, depth: 0, views }),
            { concurrency: 4 },
          )
          // One read per opened row: a row a view opened (`expand`) lists its own delegations one level in, and the ones
          // it opened list theirs, recursively. The same thread-read check runs on that child's thread, so a viewer who
          // may not read it gets no nested rows — never an error and never a row they could not open anyway.
          const drawn = new Map<string, TurnChild>(own.map(row => [row.id, row] as const))
          const nested: Array<TurnChild> = []
          const opened = new Set(input.expand ?? [])
          const waiting = [...opened]
          while (waiting.length > 0) {
            const id = waiting.shift()
            if (id === undefined || !opened.has(id)) continue
            opened.delete(id)
            const parent = drawn.get(id)
            if (parent === undefined || parent.threadId === null) continue
            const readable = yield* kernel.invoke(threadsGet, { thread: parent.threadId }).pipe(
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            )
            if (!readable) continue
            const children = yield* Effect.forEach(
              yield* rowsOfTurn({ threadId: parent.threadId, runId: parent.id, started: parent.startedAt, until: null }),
              row => childRow({ row, parent: id, depth: Math.min(parent.depth + 1, maxTurnChildDepth), views }),
              { concurrency: 4 },
            )
            for (const child of children) {
              if (drawn.has(child.id)) continue
              drawn.set(child.id, child)
              nested.push(child)
              if (opened.has(child.id)) waiting.push(child.id)
            }
          }
          const messages = yield* turnMessages(input.threadId, started ?? 0)
          const cli = cliTurnChildren({
            messages,
            runId: input.runId,
            turnSettled: settled,
            turnStopped: Option.match(turn, { onNone: () => false, onSome: found => found.state === 'cancelled' || found.state === 'failed' }),
            // A CLI subagent's steps read through the tool views, read only when the turn has one.
            views: messages.some(message => message.parts.some(part => part._tag === 'Extension' && part.kind === 'agent.subagent')) ? yield* views : new Map(),
            now: yield* Clock.currentTimeMillis,
          })
          const account = cli.length === 0 ? null : yield* accountOfTurn(turn)

          const named = account === null ? cli : cli.map(child => ({ ...child, account }))
          return [...own, ...nested, ...named].map(child => ({ ...child, turnRunId: input.runId })).toSorted((a, b) => a.startedAt - b.startedAt)
        }).pipe(Effect.withSpan('turn subagents list', { attributes: { thread: input.threadId, run: input.runId } }))

      /**
       * The account a CLI turn ran as, by display name: its result names it once settled, its input before (a picked
       * account, else the session's); the name comes from the accounts plugin when one is loaded, else the id stays.
       */
      const accountOfTurn = (turn: Option.Option<typeof runsGet.output.Type>) =>
        Effect.gen(function* () {
          const id = Option.getOrNull(
            Option.flatMap(turn, detail =>
              Option.orElse(
                Option.flatMap(decodeTurnAccount(detail.output), each => Option.fromNullishOr(each.account)),
                () => Option.flatMap(decodeTurnAccount(detail.input), each => Option.fromNullishOr(each.account ?? each.sessionAccount)),
              ),
            ),
          )
          if (id === null) return null
          const kernel = yield* Kernel
          const listed = yield* kernel.invokeEncoded('accounts.list', {}).pipe(
            Effect.map(decodeAccountNames),
            Effect.orElseSucceed(() => Option.none()),
          )

          return Option.match(listed, { onNone: () => id, onSome: views => views.find(view => view.account.id === id)?.account.displayName ?? id })
        })

      /**
       * Each thread's latest turn while it runs, with its subagents (`turnChildren`): the thread list's child rows. A
       * turn is any run `agent.run` starts, the native loop's or an external runtime's, read from the run kinds so a
       * runtime loaded later counts without this plugin naming it.
       */
      /** How many of a thread's latest turns are read for subagents still running: a background one outlives its turn. */
      const recentTurns = 6
      /** A thread's latest turns, newest first: any run `agent.run` starts, read from the run kinds. */
      const recentTurnsOf = (threadId: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const kinds = (yield* kernel.invoke(runsKinds, {})).filter(kind => kind.startOperation === 'agent.run').map(kind => kind.kind)
          const turns = yield* Effect.forEach(kinds, kind => kernel.invoke(runsList, { kind, threadId, limit: recentTurns }), { concurrency: 'unbounded' })

          return turns
            .flat()
            .toSorted((a, b) => b.updatedAt - a.updatedAt)
            .slice(0, recentTurns)
        })
      /** The CLI subagents a thread's recent turns started, running and settled, each with the thread it is mirrored into. */
      // The page's facts poll reads this for every mirrored row: one transcript read back to the oldest recent turn serves
      // every turn, and each turn's state comes from the list, never a runs.get or a delegation row's own reads.
      const mirroredSubagents = (threadId: string) =>
        Effect.gen(function* () {
          const turns = yield* recentTurnsOf(threadId)
          const oldest = turns.at(-1)
          if (oldest === undefined) return []
          const messages = yield* turnMessages(threadId, oldest.createdAt)
          const views = messages.some(message => message.parts.some(part => part._tag === 'Extension' && part.kind === 'agent.subagent'))
            ? yield* toolViews
            : new Map<string, ToolView>()
          const now = yield* Clock.currentTimeMillis

          return turns
            .flatMap(turn =>
              cliTurnChildren({
                messages,
                runId: turn.runId,
                turnSettled: RunStates.isTerminal(turn.state),
                turnStopped: turn.state === 'cancelled' || turn.state === 'failed',
                views,
                now,
              }),
            )
            .filter(child => child.threadId !== null)
        })
      const running = (input: typeof delegationRunning.input.Type) =>
        Effect.gen(function* () {
          const rows = yield* Effect.forEach(
            [...new Set(input.threads)],
            threadId =>
              Effect.gen(function* () {
                const recent = yield* recentTurnsOf(threadId)
                const turn = recent[0]
                if (turn === undefined) return []
                // A CLI's background subagent outlives the turn that started it (owner 2026-12-12: the row listed none while
                // three ran, started by earlier turns): every recent turn's still-running children count, and the latest
                // turn's settled ones too while it runs.
                const perTurn = yield* Effect.forEach(
                  recent,
                  (each, index) =>
                    Effect.map(turnChildren({ threadId, runId: each.runId, until: index === 0 ? null : (recent[index - 1]?.createdAt ?? null) }), children =>
                      index === 0 && !RunStates.isTerminal(each.state) ? children : children.filter(child => child.state === 'running'),
                    ),
                  { concurrency: 2 },
                )

                // A warm CLI session replays an earlier Agent call stamped with a later run, so the same subagent call sits
                // in several recent turns: each child is listed once, as the newest turn that read it.
                const seen = new Set<string>()
                const children = perTurn
                  .flat()
                  .filter(child => {
                    const key = `${child.source}:${child.id}`
                    if (seen.has(key)) return false
                    seen.add(key)
                    return true
                  })
                  .toSorted((a, b) => Number(b.state === 'running') - Number(a.state === 'running') || a.startedAt - b.startedAt)
                return children.length === 0 ? [] : [{ threadId, runId: turn.runId, children }]
              }),
            { concurrency: 4 },
          )

          return rows.flat()
        }).pipe(
          Effect.mapError(error => (error._tag === 'DelegationFailure' ? error : failure('reading the running turns')(error))),
          Effect.withSpan('running subagents read', { attributes: { threads: input.threads.length } }),
        )

      /** How many settled subagents a thread's card and expanded list keep: the recent ones, never a whole history. */
      const recentSettled = 25
      /** Finished children's rows by viewer and run, oldest first; bounded so a long-lived serve cannot grow it forever. */
      const finishedChildren = new Map<string, TurnChild>()
      const rememberFinished = (key: string, child: TurnChild) => {
        finishedChildren.set(key, child)
        if (finishedChildren.size <= 4096) return
        const oldest = finishedChildren.keys().next()
        if (!oldest.done) finishedChildren.delete(oldest.value)
      }
      /**
       * One thread's subagents for its card and its expanded list: the ones still working first (in start order), then
       * the recent settled ones, newest end first. Every delegation its coordinator recorded — whether it ran inside a
       * turn or outside one — plus a CLI's own Agent calls from the thread's newest 1 000 messages, deduplicated by id.
       * Bounded so a long CLI thread cannot make the card's read slow enough to drop it: the card stays there while the
       * thread has children.
       */
      const readThreadSubagents = (threadId: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const viewer = (yield* CurrentInvocation).participant.id
          const finishedKey = (runId: string) => `${viewer}\u0000${runId}`
          const views = yield* Effect.cached(toolViews)
          // Delegations: classified once, every running one kept and the recent settled ones capped. A child that
          // completed or was cancelled never changes again, so its row is read once per viewer and kept.
          const rows = yield* byParent(threadId)
          type Classified = { readonly row: Row; readonly run: Option.Option<typeof runsGet.output.Type>; readonly known: TurnChild | null }
          const states = yield* Effect.forEach(
            rows,
            (row): Effect.Effect<Classified, never, Kernel> => {
              const known = finishedChildren.get(finishedKey(row.run_id))
              return known === undefined
                ? Effect.map(Effect.option(kernel.invoke(runsGet, { runId: row.run_id })), run => ({ row, run, known: null }))
                : Effect.succeed({ row, run: Option.none<typeof runsGet.output.Type>(), known })
            },
            { concurrency: 8 },
          )
          const isActive = (run: Option.Option<typeof runsGet.output.Type>) => Option.exists(run, detail => !RunStates.isTerminal(detail.state))
          const endedAt = (state: (typeof states)[number]) =>
            state.known?.finishedAt ?? Option.match(state.run, { onNone: () => 0, onSome: detail => detail.updatedAt })
          const activeRows = states.filter(({ run }) => isActive(run))
          const settledRows = states
            .filter(({ run }) => !isActive(run))
            .toSorted((a, b) => endedAt(b) - endedAt(a) || a.row.created_at - b.row.created_at)
            .slice(0, recentSettled)
          const delegatedActive = yield* Effect.forEach(activeRows, ({ row, run }) => childRow({ row, parent: null, depth: 0, views, run }), {
            concurrency: 6,
          })
          const delegatedSettled = yield* Effect.forEach(
            settledRows,
            ({ row, run, known }): Effect.Effect<TurnChild, never, Kernel> =>
              known !== null
                ? Effect.succeed(known)
                : childRow({ row, parent: null, depth: 0, views, run }).pipe(
                    Effect.tap(child =>
                      Effect.sync(() => {
                        if (Option.exists(run, detail => detail.state === 'completed' || detail.state === 'cancelled'))
                          rememberFinished(finishedKey(row.run_id), child)
                      }),
                    ),
                  ),
            { concurrency: 6 },
          )
          // CLI subagents: the newest messages only, never a long thread's whole transcript.
          const messages = yield* turnMessages(threadId, 0, 2)
          const launching = CallSubagents.launchingRuns(messages).slice(0, 8)
          const cli = yield* Effect.gen(function* () {
            if (launching.length === 0) return []
            const map = yield* views
            const now = yield* Clock.currentTimeMillis
            const runs = yield* Effect.forEach(launching, runId => Effect.map(Effect.option(kernel.invoke(runsGet, { runId })), run => ({ runId, run })), {
              concurrency: 6,
            })

            return runs.flatMap(({ runId, run }) =>
              cliTurnChildren({
                messages,
                runId,
                turnSettled: Option.match(run, { onNone: () => true, onSome: detail => RunStates.isTerminal(detail.state) }),
                turnStopped: Option.exists(run, detail => detail.state === 'cancelled' || detail.state === 'failed'),
                views: map,
                now,
              }).filter(child => child.parent === null),
            )
          })
          const byId = new Map<string, TurnChild>()
          for (const child of [...delegatedActive, ...delegatedSettled, ...cli]) if (!byId.has(child.id)) byId.set(child.id, child)
          const all = [...byId.values()]
          const active = all.filter(child => child.state === 'running').toSorted((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id))
          const settled = all
            .filter(child => child.state !== 'running')
            .toSorted((a, b) => (b.finishedAt ?? b.startedAt) - (a.finishedAt ?? a.startedAt) || a.id.localeCompare(b.id))
            .slice(0, recentSettled)

          return { active, settled }
        })
      /**
       * Concurrent reads of one thread for one viewer share a single read (the card, its expanded list and
       * `ui.contextCards` all ask at once on every change); a read that ends is not kept, so the next call is fresh.
       */
      const inFlight = yield* Cache.make({
        lookup: (key: string) => readThreadSubagents(key.slice(key.indexOf('\u0000') + 1)),
        capacity: 256,
        timeToLive: Duration.zero,
        requireServicesAt: 'lookup',
      })
      const threadSubagents = (threadId: string) =>
        Effect.gen(function* () {
          const viewer = (yield* CurrentInvocation).participant.id
          return yield* Cache.get(inFlight, `${viewer}\u0000${threadId}`)
        })

      /**
       * The subagent calls of a thread's newest 1 000 messages, as their timeline rows read them: an older call's row keeps
       * its title and reads no state, as a page that loaded that far back is rare and a read of the whole history is not.
       */
      const callSubagents = (input: typeof delegationCallSubagents.input.Type) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const messages = yield* turnMessages(input.threadId, 0, 2)
          const states = new Map(
            yield* Effect.forEach(
              CallSubagents.launchingRuns(messages),
              runId => Effect.map(Effect.option(kernel.invoke(runsGet, { runId })), run => [runId, Option.map(run, found => found.state)] as const),
              { concurrency: 4 },
            ),
          )
          const stateOf = (runId: string) => Option.flatten(Option.fromNullishOr(states.get(runId)))
          const now = yield* Clock.currentTimeMillis

          return {
            calls: CallSubagents.of({
              messages,
              settled: runId => Option.match(stateOf(runId), { onNone: () => true, onSome: RunStates.isTerminal }),
              stopped: runId => Option.exists(stateOf(runId), state => state === 'cancelled' || state === 'failed'),
              now,
            }),
          }
        }).pipe(Effect.withSpan('subagent calls read', { attributes: { thread: input.threadId } }))

      /**
       * A child no run works for and nothing is due to wake (a turn parked on an event nobody sends, a report trigger that
       * never fired) for `stalledMinutes`: a settled child is reported as usual, any other is reported once as stalled and
       * its coordinator woken, so a coordinator never sleeps on a child that will not report (2026-12-17).
       */
      const sweepStalled = Effect.gen(function* () {
        const kernel = yield* Kernel
        const now = yield* Clock.currentTimeMillis
        const open = yield* Effect.flatMap(sql`SELECT * FROM delegations WHERE reported_at IS NULL AND stalled_at IS NULL`, decodeRows).pipe(
          Effect.mapError(storage('read delegations')),
        )
        yield* Effect.forEach(
          open,
          row =>
            Effect.gen(function* () {
              const runs = yield* kernel.invoke(runsList, { threadId: row.child_thread, limit: 20 })
              const due = runs.some(
                run =>
                  run.state === 'queued' ||
                  run.state === 'running' ||
                  run.state === 'waitingApproval' ||
                  (run.state === 'waiting' && run.pendingWait !== null && run.pendingWait.until !== null),
              )
              const idleSince = Math.max(row.created_at, ...runs.map(run => run.updatedAt))
              if (due || now - idleSince < stalledMillis) return
              const own = runs.find(run => run.runId === row.run_id)
              if (own !== undefined && RunStates.isTerminal(own.state)) {
                yield* report({ parentThreadId: row.parent_thread, runIds: [row.run_id] })
                return
              }
              const latest = own ?? runs[0]
              const why = latest?.pendingWait?.reason?.label ?? (latest === undefined ? 'no run' : `${latest.kind} ${latest.state}`)
              const minutes = Math.round((now - idleSince) / 60_000)
              const text = `Subagent stalled:\n\n### ${row.title} — stalled (${why}, idle ${minutes} min)\nthread ${row.child_thread}\n\n${((yield* lastResult(row.child_thread)) ?? '(no answer)').slice(0, 2_000)}`
              const results: DelegationResults = {
                children: [{ threadId: row.child_thread, runId: row.run_id, title: row.title, state: 'stalled', text: '', reason: why }],
                resumed: [],
                ...(row.parent_run === null ? {} : { turnRunId: row.parent_run }),
              }
              yield* kernel
                .invoke(messagesSend, {
                  thread: row.parent_thread,
                  parts: [
                    { _tag: 'Text', text },
                    { _tag: 'Extension', kind: 'delegation.results', data: results },
                  ],
                })
                .pipe(Effect.mapError(failure('messages.send')))
              yield* sql`UPDATE delegations SET stalled_at = ${now} WHERE child_thread = ${row.child_thread}`.pipe(Effect.mapError(storage('record stalled')))
              yield* wakeCoordinator(row.parent_thread)
            }).pipe(Effect.catchCause(cause => Effect.logWarning('delegation: a stalled child was not reported', { child: row.child_thread, cause }))),
          { discard: true },
        )
      }).pipe(Effect.withSpan('delegation stalled sweep'))
      if (stalledMillis > 0) {
        const handle = yield* KernelHandle
        yield* Effect.forkScoped(
          Effect.flatMap(handle.ready, kernel =>
            sweepStalled.pipe(
              Effect.provideService(Kernel, kernel),
              withInvocation({ participant: { id: 'automation:delegation-stalled', kind: 'automation' }, scope: {}, correlationId: 'delegation-stalled' }),
            ),
          ).pipe(
            Effect.catchCause(cause => Effect.logWarning('delegation: the stalled sweep failed; the next one retries', { cause: String(cause) })),
            Effect.repeat(Schedule.spaced(Duration.millis(Math.min(stalledMillis, 60_000)))),
          ),
        )
      }

      return [
        whenLoaded(exposeTools({ name: 'delegation-catalog', defaults: true, entries: catalogRows })),
        contribute(delegationCallSubagents).impl({ name: 'threads', run: callSubagents }),
        contribute(agentDelegate).impl({ name: 'threads', run: delegate }),
        contribute(delegationRunning).impl({ name: 'threads', run: running }),
        contribute(delegationThreadSubagents).impl({
          name: 'threads',
          run: input =>
            threadSubagents(input.threadId).pipe(
              Effect.mapError(error => (error._tag === 'DelegationFailure' ? error : failure('reading the running turns')(error))),
              Effect.map(({ active, settled }) => {
                const listed = (child: TurnChild) => ({
                  ...child,
                  openKind: 'thread' as const,
                  openThreadId: child.threadId ?? input.threadId,
                  mark: child.state === 'running' ? ('running' as const) : child.state === 'failed' ? ('failed' as const) : ('passed' as const),
                  modelName: child.model === null ? null : child.model.slice(child.model.lastIndexOf('/') + 1),
                  since: child.state === 'running' ? child.startedAt : null,
                })
                const rows = [...active, ...settled].map(listed)
                const runningCount = active.length
                const finished = settled.length
                return {
                  rows,
                  count: rows.length,
                  running: runningCount,
                  finished,
                  runningText: runningCount === 0 ? '' : `${String(runningCount)} running`,
                  finishedText: finished === 0 ? '' : `${String(finished)} finished`,
                }
              }),
            ),
        }),
        contribute(delegationThreadBackgroundJobs).impl({
          name: 'threads',
          run: input =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              // The newest page is enough: a command older than it either ended long ago or its thread moved on.
              const page = yield* kernel.invoke(messagesList, { thread: input.threadId, order: 'desc', limit: 300 })
              const now = yield* Clock.currentTimeMillis

              // A warm session's `*.background` run waits in `waiting` while it follows tasks, so any run still active
              // on the thread can report a job's end. A failed read counts as not followed: a job whose end nobody can
              // report reads `No end reported` rather than showing a timer forever.
              const active = yield* kernel
                .invoke(runsList, { threadId: input.threadId, states: ['queued', 'running', 'waiting', 'waitingApproval'], limit: 20 })
                .pipe(Effect.orElseSucceed(() => []))
              const rows = BackgroundJobs.of(page.messages.toReversed(), now, active.length > 0)
              const runningCount = rows.filter(row => row.mark === 'running').length

              return { rows, count: rows.length, running: runningCount, runningText: runningCount === 0 ? '' : `${String(runningCount)} running` }
            }).pipe(Effect.mapError(failure("reading the thread's background commands"))),
        }),
        contribute(delegationTurnChildren).impl({ name: 'threads', run: turnChildren }),
        DecisionCallers.declare({
          plugin: 'delegation',
          callers: [
            {
              id: 'handback',
              question: 'Did the subagent finish its task, or hand it back?',
              setting: 'delegation.handbackAdvice',
              active: handbackAdvice === 'decide',
            },
          ],
        }),
        contribute(delegationActivity).impl({ name: 'threads', run: activity }),
        contribute(delegationReport).impl({ name: 'threads', run: report }),
        contribute(agentChildren).impl({ name: 'threads', run: children }),
        contribute(delegationChildCounts).impl({
          name: 'threads',
          run: input => Effect.map(childCounts(input.threads), counts => ({ counts: [...counts].map(([thread, count]) => ({ thread, count })) })),
        }),
        contribute(delegationSettled).impl({
          name: 'threads',
          run: settledSteps({ children: threadId => children({ threadId }), pollEvery: '500 millis' }),
        }),
        SubagentFacts.contribution({ subagentsOf: mirroredSubagents }),
        // The delegate tool's timeline row: how many tasks it handed out, and to how many children.
        contributeUi({
          plugin: 'delegation',
          entries: [
            {
              _tag: 'ToolView',
              plugin: 'delegation',
              id: 'delegation.view.agent.delegate',
              tool: 'agent.delegate',
              label: 'Delegate',
              summary: ['{input.tasks.length} tasks'],
            },
          ],
        }),
        // Releases a batch: a child's first model response is what makes its prefix a warm cache entry for its siblings.
        firstModelResponse(stagger),
        // Off by default: it adds prompt bytes where `delegation.report` already carries the same results.
        ...(injectSettled ? [childSettled({ sql, result: lastResult })] : []),
        // Its panel: one coordinator thread's children, with Open (that child's thread) and Stop (its run, behind a
        // confirm); and its rows of the composer stack, the children still working. Selected by id rather than through `@notrecode/docklayout/contracts`, which would close the
        // docklayout → mcp → tools-core → … → delegation workspace cycle; a kernel without the layout plugin simply
        // keeps no entry.
        contributeEach({
          select: operation => operation.id === 'ui.contributions',
          build: () => ({
            phase: 'finalize',
            name: 'ui-subagents',
            map: (entries: ReadonlyArray<unknown>, input: { readonly slot?: string | undefined }) => Effect.succeed(slotEntries({ entries, slot: input.slot })),
          }),
        }),
        ...[
          exposeTools({
            name: 'delegation',
            entries: [
              { _tag: 'Tool', operation: agentDelegate.id },
              { _tag: 'Tool', operation: agentChildren.id },
              { _tag: 'Tool', operation: delegationActivity.id },
              { _tag: 'Tool', operation: delegationTurnChildren.id },
              { _tag: 'Tool', operation: delegationRunning.id },
              { _tag: 'Tool', operation: delegationThreadSubagents.id },
              { _tag: 'Tool', operation: delegationThreadBackgroundJobs.id },
            ],
          }),
        ].map(whenLoaded),
      ]
    }),
  })
