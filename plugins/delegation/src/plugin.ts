import { DecisionCallers } from '@notrecode/runtime-contracts/decision-advice'
import { contributeUi, type ToolView, uiContributions } from '@notrecode/runtime-contracts/ui'
import { entries as catalogRows } from './exposures.ts'
import { SubagentFacts } from './thread-facts.ts'
import { firstModelResponse, makeStagger, type StaggerOptions } from '@notrecode/fanout'
import { contribute, contributeEach } from '@notrecode/kernel/contribution'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { runsGet, runsKinds, runsList } from '@notrecode/runs'
import { type Migration, migrate } from '@notrecode/storage'
import { type Message, messagesList, messagesSend, threadsCreate, threadsGet, threadsLink, threadsModel } from '@notrecode/threads/contracts'
import { triggersCreate, triggersDisable, triggersUpdate } from '@notrecode/triggers/contracts'
import { Clock, Effect, Option, Schema } from 'effect'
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
  subagentRowsItem,
  subagentsCard,
  subagentsCardBody,
  backgroundJobsCard,
  subagentsPanel,
  subagentWorkingItem,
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
 * What this plugin adds to `ui.contributions`: everything when no slot is asked, else its items in that slot (the
 * subagent rows of the composer stack, the notices of its reports in the timeline).
 */
const slotEntries = (input: { readonly entries: ReadonlyArray<unknown>; readonly slot: string | undefined }): ReadonlyArray<unknown> => {
  const items = [
    subagentRowsItem,
    subagentWorkingItem,
    resultsNoticeItem,
    turnSubagentsItem,
    turnSubagentsLiveItem,
    rowSubagentsItem,
    subagentsCardBody,
    ...callSubagentItems,
  ]
  if (input.slot === undefined) return [...input.entries, subagentsPanel, subagentsCard, backgroundJobsCard, ...items]
  return [...input.entries, ...items.filter(item => item.slot === input.slot)]
}

/** The model a run names in its input (an agent turn's `model`). */
const decodeRunModel = Schema.decodeUnknownOption(Schema.Struct({ model: Schema.String }))

/** The run states a run never leaves: a child in one of them is done working. */

/** Pages of a child thread `delegation.activity` reads for its tool calls: 20 × 500 messages, a bound on one read. */
const activityPages = 20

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

      /** The calling agent turn: an agent's tool call carries its run id as the correlation id. */
      const callerRun = Effect.gen(function* () {
        const kernel = yield* Kernel
        const invocation = yield* CurrentInvocation
        const run = yield* Effect.option(kernel.invoke(runsGet, { runId: invocation.correlationId }))

        return Option.filter(run, detail => detail.kind === 'agent.turn')
      })

      const lastResult = (threadId: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const page = yield* kernel.invoke(messagesList, { thread: threadId, order: 'desc', limit: 50 })

          const answer = page.messages.find(message => message.author.kind === 'agent' && textOf(message) !== '')
          return answer === undefined ? null : textOf(answer)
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
          for (const [index, task] of input.tasks.entries()) {
            const title = task.title ?? `${parent.title.slice(0, 80)} · subtask ${index + 1}`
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
            const model = task.model ?? Option.getOrUndefined(Option.map(turn, value => value.model))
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

              return {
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
          const finished = settled.filter(child => !resumedRuns.has(child.runId))
          /**
           * Only a child that finished is reported as a result. A child resumed by this wave hands its task back, so the
           * answer it left is not a result: its entry names the resume and says where the answer comes from. A child whose
           * run replaced a settled one reports the result of that resume, labelled so the coordinator reads where it came
           * from (a child that hands back again after its resume reports that answer as it stands, also labelled).
           */
          const entry = (child: (typeof settled)[number]) =>
            resumedRuns.has(child.runId)
              ? `\n### ${child.title} — handed the task back; resumed once\nthread ${child.threadId}\n\nIt was started again with the task restated; the answer of that run is its result.`
              : `\n### ${child.title} — ${child.state}${child.reason === null ? '' : ` (${child.reason})`}${child.alreadyResumed ? ' (handed the task back; resumed once)' : ''}\nthread ${child.threadId}\n\n${(child.text ?? '(no answer)').slice(0, 6_000)}`
          const turnRunId = rows.find(row => row.parent_run !== null)?.parent_run ?? undefined
          const reported = {
            children: finished.map(child => ({
              threadId: child.threadId,
              runId: child.runId,
              title: child.title,
              state: child.state,
              text: (child.text ?? '').slice(0, 2_000),
              ...(child.reason === null ? {} : { reason: child.reason }),
            })),
            resumed: settled.filter(child => resumedRuns.has(child.runId)).map(child => ({ threadId: child.threadId, title: child.title })),
          } satisfies DelegationResults
          const results: DelegationResults = turnRunId === undefined ? reported : { ...reported, turnRunId }
          const text = [`Subagent result${finished.length === 1 ? '' : 's'} (${finished.length} reported):`, ...settled.map(entry)].join('\n')
          const message = yield* kernel
            .invoke(messagesSend, {
              thread: input.parentThreadId,
              parts: [
                { _tag: 'Text', text },
                {
                  _tag: 'Extension',
                  kind: 'delegation.results',
                  data: results,
                },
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
          // Wake the coordinator with the agent and model it delegated from.
          const [latest] = yield* kernel.invoke(runsList, { kind: 'agent.turn', threadId: input.parentThreadId, limit: 1 }).pipe(Effect.orElseSucceed(() => []))
          // A coordinator parked on a person (an approval card, a pause) is never woken: the results message already sits
          // in its thread for when the wait resolves, and starting or joining a turn beside the decision it owes steals it.
          if (latest !== undefined && (latest.state === 'waitingApproval' || latest.state === 'paused'))
            return { messageId: message.id, runId: null, reported: reportedIds }
          const coordinator = latest === undefined ? Option.none() : yield* Effect.option(kernel.invoke(runsGet, { runId: latest.runId }))
          const remembered = Option.flatMap(coordinator, detail => decodeTurnInput(detail.input))
          const woken = yield* kernel
            .invokeEncoded('agent.run', {
              threadId: input.parentThreadId,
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

          return { messageId: message.id, runId: woken.runId, reported: reportedIds }
        }).pipe(Effect.withSpan('delegation report', { attributes: { parent: input.parentThreadId, children: input.runIds.length } }))

      const children = (input: typeof agentChildren.input.Type) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const invocation = yield* CurrentInvocation
          const parentId = input.threadId ?? invocation.scope.thread
          if (parentId === undefined) return yield* new DelegationRefused({ message: 'agent.children needs a thread', hint: 'Pass threadId.' })
          const rows = yield* byParent(parentId)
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
                task: row.task,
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

      /** The turn's messages, newest first in pages, until the pages reach back before the turn started. */
      const turnMessages = (threadId: string, startedAt: number, pages = activityPages) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const messages: Array<Message> = []
          let cursor: number | null = null
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each page starts at the previous page's cursor
          for (let page = 0; page < pages; page++) {
            const answer: typeof messagesList.output.Type = yield* kernel.invoke(
              messagesList,
              cursor === null ? { thread: threadId, order: 'desc', limit: 500 } : { thread: threadId, order: 'desc', limit: 500, cursor },
            )
            messages.push(...answer.messages)
            const oldest = answer.messages.at(-1)
            if (answer.next === null || oldest === undefined || oldest.at < startedAt) break
            cursor = answer.next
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
          const model = yield* kernel.invoke(threadsModel, { thread: input.row.child_thread }).pipe(
            Effect.map(found => found.current?.model ?? null),
            Effect.orElseSucceed(() => null),
          )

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

      const turnChildren = (input: typeof delegationTurnChildren.input.Type) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const turn = yield* Effect.option(kernel.invoke(runsGet, { runId: input.runId }))
          // Read once per answer, and only when a row runs.
          const views = yield* Effect.cached(toolViews)
          const own = yield* Effect.forEach(yield* byParentRun(input.runId), row => childRow({ row, parent: null, depth: 0, views }), {
            concurrency: 4,
          })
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
              yield* byParentRun(parent.id),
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
          const started = Option.match(turn, { onNone: () => 0, onSome: found => found.createdAt })
          const messages = yield* turnMessages(input.threadId, started)
          const cli = cliTurnChildren({
            messages,
            runId: input.runId,
            turnSettled: Option.match(turn, { onNone: () => true, onSome: found => RunStates.isTerminal(found.state) }),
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
      const mirroredSubagents = (threadId: string) =>
        Effect.gen(function* () {
          const perTurn = yield* Effect.forEach(yield* recentTurnsOf(threadId), turn => turnChildren({ threadId, runId: turn.runId }), { concurrency: 2 })

          return perTurn.flat().filter(child => child.source === 'cli' && child.threadId !== null)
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
                    Effect.map(turnChildren({ threadId, runId: each.runId }), children =>
                      index === 0 && !RunStates.isTerminal(each.state) ? children : children.filter(child => child.state === 'running'),
                    ),
                  { concurrency: 2 },
                )

                const children = perTurn.flat()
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
      /**
       * One thread's subagents for its card and its expanded list: the ones still working first (in start order), then
       * the recent settled ones, newest end first. Every delegation its coordinator recorded — whether it ran inside a
       * turn or outside one — plus a CLI's own Agent calls from the thread's newest 1 000 messages, deduplicated by id.
       * Bounded so a long CLI thread cannot make the card's read slow enough to drop it: the card stays there while the
       * thread has children.
       */
      const threadSubagents = (threadId: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const views = yield* Effect.cached(toolViews)
          // Delegations: classified once, every running one kept and the recent settled ones capped.
          const rows = yield* byParent(threadId)
          const states = yield* Effect.forEach(rows, row => Effect.map(Effect.option(kernel.invoke(runsGet, { runId: row.run_id })), run => ({ row, run })), {
            concurrency: 8,
          })
          const isActive = (run: Option.Option<typeof runsGet.output.Type>) => Option.exists(run, detail => !RunStates.isTerminal(detail.state))
          const activeRows = states.filter(({ run }) => isActive(run))
          const settledRows = states
            .filter(({ run }) => !isActive(run))
            .toSorted(
              (a, b) =>
                Option.match(b.run, { onNone: () => 0, onSome: detail => detail.updatedAt }) -
                  Option.match(a.run, { onNone: () => 0, onSome: detail => detail.updatedAt }) || a.row.created_at - b.row.created_at,
            )
            .slice(0, recentSettled)
          const delegatedActive = yield* Effect.forEach(activeRows, ({ row, run }) => childRow({ row, parent: null, depth: 0, views, run }), {
            concurrency: 6,
          })
          const delegatedSettled = yield* Effect.forEach(settledRows, ({ row, run }) => childRow({ row, parent: null, depth: 0, views, run }), {
            concurrency: 6,
          })
          // CLI subagents: the newest messages only, never a long thread's whole transcript.
          const messages = yield* turnMessages(threadId, 0, 2)
          const launching = CallSubagents.launchingRuns(messages).slice(0, 8)
          const cli = yield* Effect.gen(function* () {
            if (launching.length === 0) return [] as ReadonlyArray<TurnChild>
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
