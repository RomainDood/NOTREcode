import { Host } from '@notrecode/host'
import { type ApprovalIssuerShape, withApproval } from '@notrecode/kernel/approval'
import { ParticipantSchema } from '@notrecode/kernel/delegation'
import { WireError } from '@notrecode/kernel/errors'
import { type Invocation, type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { type AnyOperation } from '@notrecode/kernel/operation'
import { CurrentPin } from '@notrecode/kernel/pin'
import { invoke } from '@notrecode/kernel/kernel-service'
import type { ApprovalGrantsShape } from '@notrecode/runs'
import type { WaitReason } from '@notrecode/runs/contracts'
import { activity, awaitApproval, awaitEvent, RunScope, StepRecords } from '@notrecode/runs/authoring'
import {
  type AccountChoice,
  type Finish,
  type ModelMessage,
  ModelError,
  type ModelRequest,
  ReasoningEffort,
  routeAttemptSink,
} from '@notrecode/models/contracts'
import { modelsLimits } from '@notrecode/models'
import { type MessagePart, type ModelChange, modelChangePartKind, messagesList } from '@notrecode/threads/contracts'
import { Deferred, Duration, Effect, Random, Ref, Schema } from 'effect'
import { type Exposure, toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { toolsSearch } from '@notrecode/mcp/contracts'
import { workspaceRoot } from '@notrecode/tools-core/contracts'
import { assemblePrompt, threadMessages } from './context.ts'
import type { ContextInjection } from './context-injection-contracts.ts'
import { StoredContextInjection } from './context-injection.ts'
import { contextInjectionRecipient } from './context-injection-delta.ts'
import { type AgentEvent, AgentLoopFailure, type AgentMode, contextCompact, ThreadModelRoute } from './contracts.ts'
import { DeferredTools } from './deferred.ts'
import { callModel, postOnce } from './engine.ts'
import { ModelRecord } from './model-record.ts'
import { type CeilingSignals, LimitedStep, ModelRetry } from './model-retry.ts'
import { CacheBreak } from './cache-break.ts'
import type { CacheWarmer } from './cache-warm.ts'
import { type PreExpiryCompactor, PreExpiryCache } from './pre-expiry-compaction.ts'
import { Conversation, partKinds, type StepMeta, type StepPrefix } from './history.ts'
import { memoryForPrompt } from './memory.ts'
import type { FrozenPrefixes } from './prompt-prefix.ts'
import { AgentPresets } from './presets.ts'
import { agentStopCheck, PresetOverlay, StopCheckOutput, ToolFeedback, type ToolFeedbackNote } from './seams.ts'
import { missingJournalMessages } from './missing-journal-messages.ts'
import { makeStepRecorder, replayModelStep } from './step-record.ts'
import type { ResolvedAgent, Settings } from './settings.ts'
import { ThreadSettings } from './thread-settings.ts'
import type { Steering } from './steering.ts'
import { scheduleTools, type ToolSlot } from './tool-scheduler.ts'
import { AgentChange, agentChangePartKind } from './agent-change.ts'
import { capToolResult } from './tools.ts'

export const TurnInput = Schema.Struct({
  threadId: Schema.String,
  agent: Schema.String,
  model: Schema.String,
  /** The participant the agent acts for. */
  user: ParticipantSchema,
  project: Schema.NullOr(Schema.String),
  /** The thread's preset as `agent.run` resolved it: fixed for the turn, so a `set` mid-turn applies from the next one. */
  preset: Schema.optionalKey(PresetOverlay),
  /**
   * The model the caller named (`agent.run { model }`), `null` when the thread, the preset or the agent chose it: a later
   * turn (a follow-up, a steer after the turn ended) keeps a named model and re-resolves any other. Absent on turns
   * recorded before presets, which keep their model.
   */
  requestedModel: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /**
   * The reasoning effort the caller named (`agent.run { reasoningEffort }`) for this run's turns; absent when it named
   * none, so each turn reads `agent-loop.reasoningEffort`. Never written back as a thread setting.
   */
  reasoningEffort: Schema.optionalKey(ReasoningEffort),
  route: Schema.optionalKey(ThreadModelRoute),
  /** The agent switch this turn makes the thread's own, recorded on its first answer. */
  agentChange: Schema.optionalKey(AgentChange),
})
export type TurnInput = typeof TurnInput.Type

export const TurnOutput = Schema.Struct({
  steps: Schema.Int,
  stopReason: Schema.Literals(['stop', 'max-steps', 'rejected']),
  /** Highest thread seq the last model call saw; messages after it that the agent did not write are still pending. */
  seenThrough: Schema.Int,
})
export type TurnOutput = typeof TurnOutput.Type

const ToolCallRecord = Schema.Struct({ callId: Schema.String, toolName: Schema.String, operationId: Schema.NullOr(Schema.String), input: Schema.Json })
type ToolCallRecord = typeof ToolCallRecord.Type

const ModelStep = Schema.Struct({
  interrupted: Schema.Boolean,
  toolCalls: Schema.Array(ToolCallRecord),
  finishReason: Schema.NullOr(Schema.String),
  promptThrough: Schema.Int,
  messageSeq: Schema.NullOr(Schema.Int),
})

/** A model step's committed result: its answer, or the failure a wait can fix (`model-retry.ts`). */
const ModelAttempt = Schema.Union([LimitedStep, ModelStep])

const ToolOutcome = Schema.Union([
  Schema.TaggedStruct('Done', { output: Schema.Json, isError: Schema.Boolean }),
  Schema.TaggedStruct('NeedsApproval', { reason: Schema.String }),
])
type ToolOutcome = typeof ToolOutcome.Type

const Nothing = Schema.Struct({})
const Seq = Schema.Int

/** `reviews.open` and `reviews.decision` (`@notrecode/reviews`), by id: the loop works without the reviews plugin. */
const GateOutcome = Schema.Union([Schema.TaggedStruct('Off', {}), Schema.TaggedStruct('Gated', { reviewId: Schema.String, event: Schema.String })])
const ReviewStatus = Schema.Struct({ status: Schema.Literals(['reviewing', 'pending', 'accepted', 'changes-requested', 'rejected']) })
const decodeReviewStatus = Schema.decodeUnknownEffect(ReviewStatus)
const decodeGate = Schema.decodeUnknownEffect(GateOutcome)
/** How long a held turn waits for its review's wake before it reads the stored decision again. */
const reviewRecheck = '5 minutes'

/** `envelopes.invoke` (`@notrecode/reviews`): an approval envelope admitted the call and ran it, or the call is outside it. */
const EnvelopeAdmission = Schema.Union([
  Schema.TaggedStruct('Outside', { reason: Schema.String }),
  Schema.TaggedStruct('Admitted', {
    envelopeId: Schema.String,
    outcome: Schema.Union([
      Schema.TaggedStruct('Done', { output: Schema.Json, isError: Schema.Boolean }),
      Schema.TaggedStruct('Asked', { reason: Schema.String }),
    ]),
  }),
])
const decodeAdmission = Schema.decodeUnknownOption(EnvelopeAdmission)

/** True when the kernel has the operation: optional seams are called only when a plugin provides them. */
const registered = (operationId: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel => Effect.map(Effect.option(kernel.operation(operationId)), operation => operation._tag === 'Some'))

/**
 * True when another plugin changes what `agent.stopCheck` answers. The loop's own default impl always says "stop", and
 * guards or observers (tracing, audit) do not change that, so without such a contribution the check is skipped and the
 * turn journals nothing for it.
 */
const stopCheckContributed = (invocation: Invocation) =>
  Effect.flatMap(Effect.service(Kernel), kernel =>
    Effect.map(
      Effect.option(kernel.explain(agentStopCheck, invocation)),
      plan => plan._tag === 'Some' && plan.value.steps.some(step => step.plugin !== 'agent-loop' && step.phase !== 'admit' && step.phase !== 'observe'),
    ),
  )

const encodeWireError = Schema.encodeUnknownEffect(Schema.toCodecJson(WireError))
const toJson = Schema.decodeUnknownEffect(Schema.Json)

/** Who an agent acts as: itself, for the user who started the turn, scoped to the thread. */
const agentInvocation = (input: {
  readonly agent: ResolvedAgent
  readonly user: Participant
  readonly threadId: string
  readonly project: string | undefined
  readonly correlationId: string
}): Invocation => ({
  participant: { id: input.agent.participantId, kind: 'agent', onBehalfOf: input.user },
  scope: input.project === undefined ? { thread: input.threadId } : { project: input.project, thread: input.threadId },
  correlationId: input.correlationId,
})

export interface TurnDeps {
  readonly settings: Settings
  readonly publish: (event: AgentEvent) => Effect.Effect<void>
  /** Steering delivery states and the `now` cut (`agent.steer`). */
  readonly steering: Steering
  /** Mints the grant an approved tool call re-runs with; `undefined` when the kernel does not trust this plugin to approve. */
  readonly approvals: ApprovalIssuerShape | undefined
  /** The per-thread frozen prompt prefix, shared with `agent.context` and `context.compact`. */
  readonly prefixes: FrozenPrefixes
  /**
   * Under the thread's lock: `true` when input arrived the turn has not seen; otherwise the turn's journal is ended, so
   * `agent.run` starts a new turn instead of joining this one.
   */
  readonly closeTurn: (input: {
    readonly runId: string
    readonly threadId: string
    readonly seenThrough: number
    readonly selfId: string
  }) => ReturnType<typeof hasPending>
  /** Marks the turn ended (a resumed turn replays its journaled close). */
  readonly markEnded: (runId: string) => Effect.Effect<void>
  /** "Allow for this thread": who approved a tool for a thread's turns started by one person, as stored rows. */
  readonly remembered: ApprovalGrantsShape
  /** Keep-warm pings for idle threads (`promptCache.warm`); undefined while warming is off. */
  readonly warmer: CacheWarmer | undefined
  /** Pre-expiry compaction for long root threads (`promptCache.preExpiryCompaction`); undefined while it is off. */
  readonly compactor: PreExpiryCompactor<Kernel> | undefined
}

/** The person a turn acts for: the end of the agent's `onBehalfOf` chain. */
const personOf = (participant: Participant): string => (participant.onBehalfOf === undefined ? participant.id : personOf(participant.onBehalfOf))

/** What a tool call becomes when a `now` steer cancels or skips it: an error result the model reads before the message. */
const steeredAway = (started: boolean): ToolOutcome => ({
  _tag: 'Done',
  output: {
    error: started
      ? 'cancelled: the user sent a message that interrupts this call; read it, then decide whether to call again'
      : 'skipped: the user sent a message before this call started; read it, then decide whether to call it',
  },
  isError: true,
})

/** True when someone other than the agent posted after `seenThrough`: the turn has input it has not answered. */
export const hasPending = Effect.fn('has pending')(function* (input: { readonly threadId: string; readonly seenThrough: number; readonly selfId: string }) {
  const kernel = yield* Kernel
  const page = yield* kernel.invoke(messagesList, { thread: input.threadId, cursor: input.seenThrough, limit: 500 })

  return page.messages.some(
    message => contextInjectionRecipient(message) === undefined && !(message.author.kind === 'agent' && message.author.id === input.selfId),
  )
})

/**
 * The input a grant covers: the decoded input, whose key order is the schema's, not the model's. An undecodable input
 * falls back to its raw form, so the grant never matches and the kernel reports `InvalidInput` as usual.
 */
const grantInputOf = (operation: AnyOperation, input: typeof Schema.Json.Type) =>
  Schema.decodeUnknownEffect(Schema.toCodecJson(operation.input))(input).pipe(Effect.orElseSucceed((): typeof Schema.Json.Type => input))

/**
 * Runs one tool call as an operation. Approval asks come back as `NeedsApproval`; every other refusal or failure is an
 * error result for the model. A `tools.search` is scoped to the agent's catalog.
 */
/**
 * A call that asked for approval, offered to the thread's approval envelope: `Done` when the envelope admitted and ran it
 * (its grant comes from the envelopes plugin's issuer, never from here), `undefined` when it is outside or no plugin offers
 * envelopes, so the call parks as before.
 */
const viaEnvelope = (call: ToolCallRecord, as: Invocation) =>
  Effect.gen(function* () {
    if (call.operationId === null || !(yield* registered('envelopes.invoke'))) return undefined
    const kernel = yield* Kernel
    const admission = decodeAdmission(
      yield* kernel.invokeEncoded('envelopes.invoke', { operationId: call.operationId, input: call.input }).pipe(withInvocation(as)),
    )

    if (admission._tag === 'None' || admission.value._tag === 'Outside' || admission.value.outcome._tag === 'Asked') return undefined
    return { _tag: 'Done', output: admission.value.outcome.output, isError: admission.value.outcome.isError } satisfies ToolOutcome
  }).pipe(Effect.catchCause(cause => Effect.as(Effect.logWarning('the approval envelope check failed; the call asks as usual', cause), undefined)))

/** Plan mode is read-only: a mutation the model calls anyway (by name, from an older step) is refused with what to do instead. */
const planRefusal = (operationId: string): ToolOutcome => ({
  _tag: 'Done',
  output: {
    error: `plan mode is read-only, so ${operationId} was not run. Describe this change in your plan instead; the user approves the plan (agent.plan.approve, or /plan off) to switch to build mode and carry it out.`,
  },
  isError: true,
})

/** Notes hooks added while the call ran go into the result the model reads, beside the operation's own output. */
const withFeedback = (outcome: ToolOutcome, notes: ReadonlyArray<ToolFeedbackNote>): ToolOutcome =>
  outcome._tag !== 'Done' || notes.length === 0
    ? outcome
    : {
        ...outcome,
        output: {
          result: outcome.output,
          hookFeedback: notes.map(note => `${note.kind === 'block' ? 'Blocked by' : 'Context from'} ${note.source}: ${note.text}`),
        },
      }

const runTool = Effect.fn('tool run')(function* (call: ToolCallRecord, as: Invocation, agent: ResolvedAgent, mode: AgentMode) {
  const kernel = yield* Kernel
  if (call.operationId === null)
    return {
      _tag: 'Done',
      output: { error: `unknown tool ${call.toolName}; call one of the offered tools, or find it with tools_search when offered` },
      isError: true,
    } satisfies ToolOutcome
  if (mode === 'plan') {
    const operation = yield* Effect.option(kernel.operation(call.operationId))
    if (operation._tag === 'None' || operation.value.kind !== 'query') return planRefusal(call.operationId)
  }
  const refused = AgentPresets.refusal(agent, call.operationId, call.input)
  if (refused !== undefined) return { _tag: 'Done', output: { error: refused }, isError: true } satisfies ToolOutcome
  const input = call.operationId === toolsSearch.id ? yield* DeferredTools.scopeSearch(agent, call.input) : call.input
  const notes = yield* Ref.make<ReadonlyArray<ToolFeedbackNote>>([])
  const feedback = { add: (note: ToolFeedbackNote) => Ref.update(notes, current => [...current, note]) }
  const outcome = yield* kernel.invokeEncoded(call.operationId, input).pipe(
    withInvocation(as),
    Effect.provideService(ToolFeedback, feedback),
    Effect.flatMap(toJson),
    Effect.map((output): ToolOutcome => ({ _tag: 'Done', output, isError: false })),
    Effect.catch(error =>
      Effect.gen(function* () {
        if (error._tag === 'ApprovalRequired') return { _tag: 'NeedsApproval', reason: error.reason } satisfies ToolOutcome
        if (error._tag === 'SchemaError')
          return {
            _tag: 'Done',
            output: { error: `tool ${call.operationId ?? call.toolName} returned a result that could not be encoded as JSON: ${error.message}` },
            isError: true,
          } satisfies ToolOutcome
        const output = yield* Effect.orDie(Effect.flatMap(encodeWireError(error), toJson))

        return { _tag: 'Done', output, isError: true } satisfies ToolOutcome
      }),
    ),
  )

  return withFeedback(outcome, yield* Ref.get(notes))
})

/** A title set after `wants to`: `Write to the demo journal` reads as `write to the demo journal`. */
const midSentence = (title: string) => title.charAt(0).toLowerCase() + title.slice(1)

/**
 * The title the plugin gave its tool (`ToolExposure.title`): the words the palette, the CLI and the tool row already
 * call the call by, or `undefined` when it gave none. Read from `tools.exposed`, the one exposure list, so the sentence
 * never invents a name of its own.
 */
const toolTitle = Effect.fn('tool title')(function* (operationId: string) {
  if (!(yield* registered(toolsExposed.id))) return undefined
  const kernel = yield* Kernel
  const exposed = yield* kernel.invoke(toolsExposed, {}).pipe(Effect.orElseSucceed((): ReadonlyArray<Exposure> => []))

  for (const entry of exposed) if (entry._tag === 'Tool' && entry.operation === operationId) return entry.title
  return undefined
})

/**
 * The sentence a person reads before approving, and the only one: the web card and the TUI both print the run's parked
 * reason. So it stands alone: who asks by name, what the call would do in the words its plugin gave it (the operation
 * id only when no plugin titled it, since the card's details carry the call either way), then the guard's own reason.
 */
const CallDirectory = Schema.Struct({ cwd: Schema.String })

const JsonRecord = Schema.Record(Schema.String, Schema.Json)
const isJsonObject = Schema.is(JsonRecord)
const isJsonArray = Schema.is(Schema.Array(Schema.Json))

/** The instruction a step-cap summary step appends: tools are off, and the model writes done, left and next as text only. */
const limitSummaryInstruction = (stepCap: number) =>
  `The run reached its configured step limit of ${stepCap} model calls (maxSteps). Tools are disabled for this final step. Respond with text only: say that the step limit was reached, summarize what is done so far, what is left, and what should be done next.`

/** Stable JSON for comparing two tool inputs: object keys sorted, arrays in order. */
const canonicalJson = (value: typeof Schema.Json.Type): string => {
  if (isJsonArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (isJsonObject(value)) {
    const entries = Object.entries(value).sort(([left], [right]) => left.localeCompare(right))
    return `{${entries.map(([key, field]) => `${JSON.stringify(key)}:${canonicalJson(field)}`).join(',')}}`
  }
  return JSON.stringify(value)
}

/**
 * Where a parked call runs, for the approval card and the request digest (multiplayer M6): the call's own `cwd`
 * argument, else the thread's workspace root, else none (a plain chat, or no workspace plugin).
 */
const callDirectory = Effect.fn('agent approval directory')(function* (input: typeof Schema.Json.Type, as: Invocation) {
  const own = Schema.decodeUnknownOption(CallDirectory)(input)
  if (own._tag === 'Some') return own.value.cwd
  if (!(yield* registered(workspaceRoot.id))) return null
  const kernel = yield* Kernel
  return yield* kernel.invoke(workspaceRoot, {}).pipe(withInvocation(as), Effect.match({ onFailure: (): string | null => null, onSuccess: root => root.root }))
})

const approvalSentence = Effect.fn('approval sentence')(function* (options: {
  readonly agent: ResolvedAgent
  readonly operation: AnyOperation
  readonly reason: string
}) {
  const title = yield* toolTitle(options.operation.id)

  const what = title === undefined ? `run ${options.operation.id}` : midSentence(title)
  const who = options.agent.isDefault ? 'The agent' : `The ${options.agent.id} agent`
  return `${who} wants to ${what} — ${options.reason}`
})

/**
 * The agent's own routes, when the turn runs on the agent's own model: its model and who pays for it, then its
 * switched-on fallbacks, each expanded into one call per paying account by `models.routes`. A model a person, the
 * thread or a preset picked has none of them; an agent with no account choice and no fallback sends none, so any
 * account pays as before.
 */
/** The account id of an account choice, `null` when it names a set instead of one account or names none. */
const accountIdOf = (choice: AccountChoice | null | undefined): string | null => (typeof choice === 'string' ? choice : null)

const routesOf = (agent: Pick<ResolvedAgent, 'model' | 'account' | 'fallbacks'>, model: string): Pick<ModelRequest, 'routes'> => {
  if (agent.model !== model) return {}
  const routeOf = (route: { readonly model: string; readonly account?: AccountChoice | undefined }) =>
    route.account === undefined ? { model: route.model } : { model: route.model, account: route.account }
  const fallbacks = agent.fallbacks.flatMap(route => (route.enabled === false ? [] : [routeOf(route)]))
  if (agent.account === undefined && fallbacks.length === 0) return {}
  return { routes: [routeOf({ model, account: agent.account }), ...fallbacks] }
}

/** The body of an `agent.turn` run: model call, tool calls, repeat, each step journaled so a resume skips what committed. */
export const turnBody = (deps: TurnDeps) => (input: TurnInput) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const scope = yield* RunScope
    const runId = scope.runId
    // Read once per turn: a thread setting changed mid-turn applies from the next turn.
    const overrides = yield* ThreadSettings.overrides(input.threadId)
    const agent: ResolvedAgent = AgentPresets.withPreset(ThreadSettings.agentFor(yield* deps.settings.agent(input.agent), overrides), input.preset)
    const user: Participant = input.user
    const project = input.project ?? undefined
    const as = agentInvocation({ agent, user, threadId: input.threadId, project, correlationId: runId })
    const compaction = ThreadSettings.compactionFor(deps.settings, overrides)
    const mode = ThreadSettings.modeFor(deps.settings, overrides)
    // The caller's own effort wins for this run, then the agent's own; otherwise one read of the thread, project and
    // installation layers. A route that picked no effort (a model kept from a first turn) reads those layers too.
    const reasoningEffort =
      input.route === undefined
        ? (input.reasoningEffort ?? agent.reasoningEffort ?? (yield* ThreadSettings.reasoningEffortFor(input.threadId)))
        : (input.reasoningEffort ?? input.route.effort ?? (yield* ThreadSettings.reasoningEffortFor(input.threadId)))
    const cache = deps.settings.promptCache
    // An `own`-memory preset reads its role's notes; anything else keeps the shared digest it always had.
    const memoryRole = input.preset?.memory === 'own' ? input.preset.id : undefined
    const promptOptions = {
      threadId: input.threadId,
      agent,
      model: input.model,
      memory: deps.settings.memory,
      project,
      role: memoryRole,
      mode,
      dropTools: deps.settings.droppedTools(agent, input.model),
      frozen: cache.enabled ? deps.prefixes : undefined,
      forModel: true,
    }
    // A replay never calls the model; a live drive cuts an in-flight call when a cancel is recorded for this run.
    const replaying = scope.mode === 'replay'
    const abort = yield* Deferred.make<void>()
    if (!replaying) yield* Effect.forkScoped(Effect.andThen(scope.stopRequested, Deferred.succeed(abort, undefined)))
    const base = { runId, threadId: input.threadId }
    const recorder = makeStepRecorder()
    // Set once a compaction this turn could not bring the prompt under the threshold: a retry each step would only burn
    // a summary per step for the same result, so the turn stops asking.
    const stalledCompaction = yield* Ref.make<string | undefined>(undefined)
    // The thread's last recorded model, read once per turn on the first answer: undefined until then.
    const lastModel = yield* Ref.make<ModelChange | null | undefined>(undefined)
    const pendingAgentChange = yield* Ref.make(input.agentChange)
    // Tool calls of the current step that named a catalog tool before any load: their first result carries the full
    // description so the model reads its instructions before the next step offers the schema.
    let firstUseDescriptions = new Map<string, string>()
    // The previous step's provider-reported prompt tokens and message count: the next step adds only its new tail.
    let lastUsage: { readonly inputTokens: number; readonly messages: number } | undefined
    // The account the latest model call was paid by, so an approval card can name who the run spends.
    const accountUsed = yield* Ref.make<string | null>(null)
    const modelChangeFor = (finish: Finish) =>
      Effect.gen(function* () {
        const known = yield* Ref.get(lastModel)
        const last = known === undefined ? yield* ModelRecord.latest(input.threadId) : known
        const next = ModelRecord.next({ last, finish, requested: input.model, by: input.user.id, runId })
        // The first answer names who handled it (owner round 37): this machine, and the account the call was paid by.
        const change =
          next?.reason === 'initial' ? { ...next, via: { machine: (yield* (yield* Host).hostname) ?? 'this machine', account: finish.account } } : next
        yield* Ref.set(lastModel, change ?? last)

        return change
      })
    // The journal takes a JSON value: a step with no configured cap records `maxSteps: null`, never undefined.
    const params = {
      cache: cache.enabled ? { key: input.threadId, ttl: cache.ttl ?? null } : null,
      maxSteps: agent.maxSteps ?? null,
      approvalMode: agent.approvalMode,
    }

    const modelStep = (stepInput: { readonly step: number; readonly key: string; readonly signals: CeilingSignals; readonly limitSummary?: boolean }) =>
      Effect.gen(function* () {
        const limitSummary = stepInput.limitSummary === true
        const step = stepInput.step
        const key = stepInput.key
        yield* deps.publish({ _tag: 'StepStarted', ...base, step })
        if (deps.warmer !== undefined) yield* deps.warmer.disarm(input.threadId)
        if (deps.compactor !== undefined) yield* deps.compactor.disarm(input.threadId)
        const readMemory = yield* Effect.cached(
          memoryForPrompt({ threadId: input.threadId, project, role: memoryRole, maxBytes: deps.settings.memory.maxBytes }),
        )
        const options = { ...promptOptions, readMemory }
        let assembled = yield* assemblePrompt(options)
        const window = yield* invoke(modelsLimits, { model: input.model })
        const windowTokens = compaction.windowOf(input.model, window?.contextWindow ?? null)
        const limit = Math.floor(windowTokens * compaction.thresholdOf(input.model))
        /** Provider usage of the previous step plus this step's new tail, else the four-characters-per-token estimate. */
        const promptTokens = (messages: ReadonlyArray<ModelMessage>, estimated: number) => {
          if (lastUsage === undefined || messages.length < lastUsage.messages) return estimated
          const tail = messages.slice(lastUsage.messages)
          return lastUsage.inputTokens + (tail.length === 0 ? 0 : Math.ceil(JSON.stringify(tail).length / 4))
        }
        let measured = promptTokens(assembled.prompt.messages, assembled.prompt.estimatedTokens)
        if (compaction.enabled && measured > limit && (yield* Ref.get(stalledCompaction)) === undefined) {
          const result = yield* kernel
            .invoke(contextCompact, {
              threadId: input.threadId,
              agent: agent.id,
              model: input.model,
              idempotencyKey: `${key}/compact`,
              measuredTokens: measured,
            })
            .pipe(withInvocation(as))
          if (result.compacted) {
            yield* deps.publish({ _tag: 'Compacted', ...base, step, pruned: result.pruned.length, summarizedThrough: result.summarizedThrough })
            lastUsage = undefined
            assembled = yield* assemblePrompt(options)
          }
          measured = promptTokens(assembled.prompt.messages, assembled.prompt.estimatedTokens)
          if (result.refusal !== undefined || measured > limit)
            yield* Ref.set(
              stalledCompaction,
              result.refusal ??
                `Compaction left about ${measured} tokens, over the ${limit}-token threshold. Next: start a new thread with a handoff, or switch to a model with a larger context window.`,
            )
        }
        const stalled = yield* Ref.get(stalledCompaction)
        // With no history at all the request would still not fit: no provider accepts it, so the turn stops here.
        const fixedTokens = Conversation.estimateTokens({ system: assembled.prompt.system, messages: [], tools: assembled.prompt.tools })
        if (stalled !== undefined && fixedTokens > windowTokens)
          return yield* new AgentLoopFailure({
            message: `The system prompt and tool specs alone take about ${fixedTokens} tokens, more than the ${windowTokens}-token context window of ${input.model}.`,
            hint: stalled,
          })
        const drift = assembled.prompt.drift
        // A change to the frozen system prompt's live pieces (an instruction file edited, memory saved or cleared, the
        // agent's brief changed) rides as an appended reminder: the cached prefix keeps its bytes.
        const injections: Array<ContextInjection> = []
        if (drift?.agent !== undefined) injections.push({ kind: 'instructions', key: 'agent', text: drift.agent, source: 'agent-loop/instructions' })
        for (const document of drift?.instructions ?? [])
          injections.push({
            kind: 'instructions',
            key: document.path,
            text: `Instructions from ${document.path}:\n\n${document.content.trim()}`,
            source: 'agent-loop/instructions',
          })
        if (drift?.memory !== undefined)
          injections.push({
            kind: 'memory',
            key: 'digest',
            text: drift.memory.text ?? 'No notes are currently in scope. Disregard the earlier memory digest.',
            source: 'agent-loop/memory',
          })
        const injected = yield* StoredContextInjection.post({
          threadId: input.threadId,
          agent: agent.id,
          step,
          key: `${key}/context`,
          as,
          after: assembled.prompt.history.summary?.throughSeq ?? 0,
          messages: assembled.messages,
          injections,
        })
        if (injected) assembled = yield* assemblePrompt(options)
        const toolset = assembled.toolset
        // The final step a configured maxSteps allows has tools off and asks the model for a text summary instead of more work.
        const prompt: typeof assembled.prompt = limitSummary
          ? {
              ...assembled.prompt,
              tools: [],
              messages: [...assembled.prompt.messages, { role: 'user', content: limitSummaryInstruction(stepCap ?? 0) }],
            }
          : assembled.prompt
        yield* deps.steering.delivered({ ...base, step, through: prompt.through })
        const cut = yield* deps.steering.arm({ threadId: input.threadId, step, through: prompt.through })
        const stepRequest = {
          model: input.model,
          ...(input.route?.account == null ? routesOf(agent, input.model) : { account: input.route.account }),
          system: prompt.system,
          messages: prompt.messages,
          tools: prompt.tools,
          acceptUnofferedToolCalls: true,
          ...(cache.enabled ? { cache: cache.ttl === undefined ? { key: input.threadId } : { key: input.threadId, ttl: cache.ttl } } : {}),
        }
        // What this step sends, hashed per section, and which section moved since the newest stamped step: recorded on
        // the step's own message, never in `stepRequest`, or the bytes being measured would move.
        const prefix = CacheBreak.fingerprint({ system: prompt.system, tools: prompt.tools, messages: prompt.messages })
        let previousPrefix: StepPrefix | undefined
        let previousSeq = -1
        for (const message of assembled.messages) {
          const previousStep = Conversation.stepOf(message)
          if (previousStep?.prefix === undefined) continue
          previousPrefix = previousStep.prefix
          previousSeq = message.seq
        }
        const compactedSince = previousSeq >= 0 && assembled.messages.some(message => message.seq > previousSeq && Conversation.markerOf(message) !== undefined)
        const section = CacheBreak.sectionOf({ previous: previousPrefix, request: stepRequest, compactedSince })
        // What the route did is evidence, not state: a run that records nothing (records off, or a replay) samples no
        // route and writes no receipt.
        const routes = (yield* StepRecords.recording) ? routeAttemptSink() : undefined
        /**
         * The receipt: every attempted call the resilience wrappers reported to `routes`, in ordinal order, with the count
         * of the ones past the cap. It is written once the call settles, so a failure or an interruption is recorded too:
         * what a route did is the step's evidence even when it never answered. The name is stable, so a retried attempt
         * replaces its own receipt instead of appending a misleading second one.
         */
        const recordRoutes = () => {
          if (routes === undefined) return Effect.void
          const attempts = routes.attempts()
          if (attempts.length === 0) return Effect.void
          return Effect.provideService(StepRecords.record(`step:${step}:routes`, { attempts, dropped: routes.dropped() }), RunScope, scope)
        }
        let streamedText = ''
        let streamedReasoning = ''
        const call = {
          // An effort nothing set sends no field at all, so the provider keeps its own default.
          request: { ...(reasoningEffort === undefined ? stepRequest : { ...stepRequest, reasoningEffort }), purpose: 'agent' as const },
          as,
          onText: (delta: string) => {
            streamedText += delta
            return deps.publish({ _tag: 'TextDelta', ...base, step, delta })
          },
          onReasoning: (delta: string) => {
            streamedReasoning += delta
            return deps.publish({ _tag: 'ReasoningDelta', ...base, step, delta })
          },
          abort,
          cut,
        }
        /** Keeps the output a failed stream already sent, marked interrupted so the next step reads it as partial. */
        const keepPartial = Effect.fn('keep partial step')(function* (error: ModelError) {
          if (streamedText.length === 0 && streamedReasoning.length === 0) return
          const partialMeta: StepMeta = {
            runId,
            step,
            promptThrough: prompt.through,
            prefix,
            interrupted: true,
            ...(section === undefined ? {} : { cacheBreak: section }),
          }
          const partial: Array<MessagePart> = []
          if (streamedReasoning.length > 0) partial.push({ _tag: 'Extension', kind: partKinds.reasoning, data: { text: streamedReasoning } })
          if (streamedText.length > 0) partial.push({ _tag: 'Text', text: streamedText })
          yield* postOnce({
            threadId: input.threadId,
            parts: [{ _tag: 'Extension', kind: partKinds.step, data: partialMeta }, ...partial],
            key: `${key}/partial`,
            as,
          })
          yield* Effect.logWarning('a failed model step kept its partial text in the thread', { threadId: input.threadId, step, reason: error.reason })
        })
        const answer = yield* callModel({
          ...(routes === undefined ? call : { ...call, audit: routes.sink, onSettled: Effect.suspend(recordRoutes) }),
          onPart: stepInput.signals.streaming,
        }).pipe(
          Effect.catchTag('ModelError', error => Effect.flatMap(keepPartial(error), () => Effect.fail(error))),
          Effect.ensuring(deps.steering.disarm({ threadId: input.threadId, cut })),
        )
        yield* stepInput.signals.answered
        if (!answer.interrupted && !answer.steered) yield* deps.steering.applied({ ...base, step })
        lastUsage =
          answer.finish !== undefined && answer.finish.measured && answer.finish.usage.inputTokens > 0
            ? { inputTokens: answer.finish.usage.inputTokens, messages: prompt.messages.length }
            : undefined
        // Pre-expiry compaction replaces warming for this idle stretch: it rewrites the prompt, so a ping would refresh a
        // prefix the thread no longer sends.
        const compactAt = PreExpiryCache.lifetime({
          enabled: cache.preExpiryOn,
          ancestors: prompt.ancestors,
          promptTokens: answer.finish?.usage.inputTokens ?? 0,
          minTokens: cache.preExpiryMinTokens,
          lifetime: cache.lifetime(input.model),
        })
        const warmLifetime = cache.warmLifetime(input.model)
        if (compactAt !== undefined && deps.compactor !== undefined && !replaying && !answer.interrupted)
          yield* deps.compactor.arm({ threadId: input.threadId, agent: agent.id, model: input.model, as, lifetime: compactAt })
        else if (
          deps.warmer !== undefined &&
          warmLifetime !== undefined &&
          !replaying &&
          !answer.interrupted &&
          prompt.ancestors === 0 &&
          (answer.finish?.usage.inputTokens ?? 0) >= cache.warmMinTokens
        )
          yield* deps.warmer.arm({ threadId: input.threadId, request: call.request, as, lifetime: warmLifetime, duration: cache.warmDuration })
        // A cut step keeps its partial text; its tool calls were never complete, so none of them runs.
        const toolCalls: Array<ToolCallRecord> =
          limitSummary || answer.interrupted || answer.steered
            ? []
            : answer.toolCalls.map(call => ({
                callId: call.id,
                toolName: call.name,
                operationId: toolset.operationOf.get(call.name)?.id ?? null,
                input: call.params,
              }))
        // Only a step that missed carries a section: a stamp without one is a step the provider cache served.
        const offeredNames = new Set(prompt.tools.map(spec => spec.name))
        firstUseDescriptions = new Map(
          toolCalls.flatMap(call => {
            const operation = toolset.operationOf.get(call.toolName)
            return operation === undefined || offeredNames.has(call.toolName) || operation.description === undefined
              ? []
              : [[call.callId, operation.description] as const]
          }),
        )
        const stepStamp: StepMeta = { runId, step, promptThrough: prompt.through, prefix }
        const stamp: StepMeta = section === undefined ? stepStamp : { ...stepStamp, cacheBreak: section }
        const answered = answer.finish
        const cutShort = answer.interrupted || answer.steered
        if (answered?.account != null) yield* Ref.set(accountUsed, answered.account)
        const meta: StepMeta =
          answered === undefined
            ? cutShort
              ? { ...stamp, interrupted: true }
              : stamp
            : { ...stamp, model: { model: answered.model, provider: answered.provider, effort: answered.reasoningEffort ?? null } }
        const content: Array<MessagePart> = []
        if (answer.reasoning.length > 0) content.push({ _tag: 'Extension', kind: partKinds.reasoning, data: { text: answer.reasoning } })
        if (answer.text.length > 0) content.push({ _tag: 'Text', text: answer.text })
        for (const call of toolCalls) content.push({ _tag: 'ToolCall', callId: call.callId, tool: call.operationId ?? call.toolName, input: call.input })
        const change = answer.finish === undefined ? undefined : yield* modelChangeFor(answer.finish)
        if (change !== undefined) content.unshift({ _tag: 'Extension', kind: modelChangePartKind, data: change })
        const agentChange = content.length === 0 ? undefined : yield* Ref.getAndSet(pendingAgentChange, undefined)
        if (agentChange !== undefined) content.unshift({ _tag: 'Extension', kind: agentChangePartKind, data: agentChange })
        const posted =
          content.length === 0
            ? null
            : yield* postOnce({ threadId: input.threadId, parts: [{ _tag: 'Extension', kind: partKinds.step, data: meta }, ...content], key, as })
        yield* recorder.record({ name: `step:${step}:model`, prompt, toolset, calls: toolCalls, threadId: input.threadId, params, as })
        for (const call of toolCalls)
          yield* deps.publish({ _tag: 'ToolCalled', ...base, step, callId: call.callId, operationId: call.operationId ?? call.toolName, input: call.input })
        yield* deps.publish({
          _tag: 'StepFinished',
          ...base,
          step,
          finishReason: answer.finishReason ?? (answer.steered ? 'steered' : 'interrupted'),
          messageSeq: posted?.seq ?? null,
        })

        return {
          interrupted: answer.interrupted,
          toolCalls,
          finishReason: answer.finishReason ?? null,
          promptThrough: prompt.through,
          messageSeq: posted?.seq ?? null,
        }
      })

    /** Runs a call, unless a `now` steer arrived after the step's prompt; an interruptible one is cancelled by a later one. */
    const steerableTool = (call: ToolCallRecord, operation: AnyOperation | undefined, at: { readonly step: number; readonly through: number }) =>
      Effect.gen(function* () {
        if (yield* deps.steering.nowPending({ threadId: input.threadId, through: at.through })) return steeredAway(false)
        if (operation === undefined || !deps.settings.steering.interruptible(operation)) return yield* runTool(call, as, agent, mode)
        const cut = yield* deps.steering.arm({ threadId: input.threadId, step: at.step, through: at.through })
        return yield* Effect.raceFirst(runTool(call, as, agent, mode), Effect.as(Deferred.await(cut), steeredAway(true))).pipe(
          Effect.ensuring(deps.steering.disarm({ threadId: input.threadId, cut })),
        )
      })

    const toolStep = (step: number, index: number, call: ToolCallRecord, through: number, slot: ToolSlot) =>
      Effect.gen(function* () {
        // The activity keeps the call it ran in its name, beside its step: the index alone repeats across steps, so a
        // journal that named the call `step:<n>:tool:<i>` could not tell two tools' failures apart (runs.timeline groups
        // repeated failures by activity). It is the tool's operation when the kernel knows one, its name otherwise.
        const name = `step:${step}:tool:${index}:${call.operationId ?? call.toolName}`
        const operation = call.operationId === null ? undefined : yield* kernel.operation(call.operationId)
        // Plan mode refuses mutations outright, so asking for approval first would only make the user answer for nothing.
        // A call the preset refuses is refused at once: a person is never asked to approve what cannot run.
        const asksFirst =
          mode === 'build' &&
          agent.approvalMode === 'ask' &&
          operation !== undefined &&
          operation.kind === 'mutation' &&
          AgentPresets.refusal(agent, operation.id, call.input) === undefined
        const first = yield* activity(
          name,
          Effect.gen(function* () {
            yield* slot.started
            const tried: ToolOutcome = asksFirst
              ? { _tag: 'NeedsApproval', reason: `agent ${agent.id} asks before every change` }
              : yield* steerableTool(call, operation, { step, through })
            yield* slot.ready(tried._tag === 'NeedsApproval')
            const outcome: ToolOutcome = tried._tag === 'NeedsApproval' ? ((yield* viaEnvelope(call, as)) ?? tried) : tried
            if (outcome._tag === 'NeedsApproval') yield* deps.publish({ _tag: 'ApprovalNeeded', ...base, step, callId: call.callId, reason: outcome.reason })

            return outcome
          }),
          { output: ToolOutcome },
        )
        yield* slot.ready(first._tag === 'NeedsApproval')
        if (first._tag === 'Done') return first
        if (operation === undefined)
          return {
            _tag: 'Done' as const,
            output: { error: `unknown tool ${call.toolName}; call one of the offered tools` },
            isError: true,
          } satisfies ToolOutcome
        const rememberKey = [input.threadId, operation.id, personOf(as.participant)].join('\u0000')
        const rememberedBy = yield* deps.remembered.find(rememberKey)
        const sentence = yield* approvalSentence({ agent, operation, reason: first.reason })
        const request = {
          tool: operation.id,
          input: call.input,
          cwd: yield* callDirectory(call.input, as),
          agent: agent.id,
          account: (yield* Ref.get(accountUsed)) ?? accountIdOf(input.route?.account) ?? accountIdOf(agent.account),
        }
        // A remembered approval is journaled under its own name, so a replay reads who allowed it instead of asking.
        const approval =
          rememberedBy === undefined
            ? yield* awaitApproval(sentence, { key: name, onReject: 'return', request })
            : { _tag: 'Approved' as const, by: yield* activity(`${name}:remembered`, Effect.succeed(rememberedBy), { output: Schema.String }) }
        if (approval._tag === 'Approved' && 'remember' in approval && approval.remember === 'thread') yield* deps.remembered.keep(rememberKey, approval.by)
        if (approval._tag === 'Rejected') {
          // The rejection is an answer to the model, not the end of the turn: an error result it can read and react to.
          const reason = approval.reason === undefined ? '' : `: ${approval.reason}`
          const output = { error: `the user rejected ${operation.id}${reason}; do not retry this call unless the user asks`, rejectedBy: approval.by }
          return { _tag: 'Done' as const, output, isError: true } satisfies ToolOutcome
        }
        if (deps.approvals === undefined)
          return {
            _tag: 'Done' as const,
            output: {
              error: `approved, but this kernel does not let agent-loop issue approval grants, so ${operation.id} cannot run as the agent; add agent-loop to the kernel's approvalIssuers, or run the call yourself`,
            },
            isError: true,
          } satisfies ToolOutcome
        // The grant admits the guard's Ask for this exact call only, so the call keeps the agent as its participant.
        const grant = deps.approvals.issue({ operationId: operation.id, input: yield* grantInputOf(operation, call.input), by: approval.by })
        const second = yield* activity(`${name}:approved`, runTool(call, as, agent, mode).pipe(withApproval(grant)), { output: ToolOutcome })

        return second._tag === 'Done'
          ? second
          : { _tag: 'Done' as const, output: { error: `still not allowed after approval: ${second.reason}` }, isError: true }
      })

    /**
     * The review gate: when a reviews plugin holds this turn, wait for its decision. A forged or early event finds the
     * review still open and waits again. Returns the decided status, or `undefined` when no gate applies.
     */
    const reviewGate = (step: number, round: number) =>
      Effect.gen(function* () {
        if (!(yield* registered('reviews.open'))) return undefined
        const opened = yield* activity(
          `step:${step}:review`,
          kernel
            .invokeEncoded('reviews.open', {
              runId,
              threadId: input.threadId,
              agent: agent.id,
              startedBy: { id: input.user.id, kind: input.user.kind },
              project: input.project,
              round,
            })
            .pipe(withInvocation(as), Effect.flatMap(decodeGate)),
          { output: GateOutcome },
        )
        if (opened._tag === 'Off') return undefined
        // Read the stored decision before each wait, and wake every few minutes: an event delivered before the run parked
        // is not buffered, so a lost wake costs a short delay instead of a run held forever.
        for (let attempt = 1; ; attempt++) {
          const decided = yield* activity(
            `step:${step}:review:${attempt}:decision`,
            kernel.invokeEncoded('reviews.decision', { reviewId: opened.reviewId }).pipe(withInvocation(as), Effect.flatMap(decodeReviewStatus)),
            { output: ReviewStatus },
          )
          if (decided.status !== 'pending' && decided.status !== 'reviewing') return decided.status
          yield* awaitEvent(opened.event, { key: `step:${step}:review:${attempt}`, timeout: reviewRecheck })
        }
      })

    /** Refuses a resumed step whose journal saw thread messages the thread no longer holds. */
    const verifyResumed = (seqs: ReadonlyArray<number | null | undefined>) =>
      Effect.gen(function* () {
        if (replaying) return
        const missing = missingJournalMessages({ messages: yield* threadMessages(input.threadId), seqs })
        if (missing.length === 0) return
        return yield* new AgentLoopFailure({
          message: `This run's journal references thread messages ${missing.join(', ')} that thread ${input.threadId} no longer holds, so its committed steps cannot resume on this conversation.`,
          hint: 'The thread history changed after the run journaled its steps. Start a new turn, or call runs.replay to inspect the journal.',
        })
      })

    let seenThrough = 0
    let reviewRound = 0
    let stopContinues = 0
    // A configured cap, or none: an unconfigured loop runs until the model stops (the budgets plugin bounds the spend).
    const stepCap = agent.maxSteps
    // A stop check's reason is posted by the loop itself, so the model reads it as input rather than as its own words.
    const stopper: Invocation = { ...as, participant: { id: 'agent-loop/stop-check', kind: 'service' } }
    // A loop guard's notice is the loop's own words too: the model reads it as input, never as its own text.
    const guard: Invocation = { ...as, participant: { id: 'agent-loop/loop-guard', kind: 'service' } }
    /** The event that wakes a run parked by a loop guard or the step limit: Retry now on any surface, or runs.signal. */
    const continueEvent = `agent.continue:${runId}`
    /** Wakes the run on its results and returns once someone continued it: `runs.signal` on `continueEvent`. */
    const parkForContinue = (options: { readonly key: string; readonly label: string; readonly detail: string; readonly hint: string }) =>
      awaitEvent(continueEvent, {
        key: options.key,
        reason: {
          label: options.label,
          detail: options.detail,
          hint: options.hint,
          attempt: null,
          attempts: null,
          retryNow: continueEvent,
        } satisfies WaitReason,
      })
    // Consecutive calls that named a tool the model was not offered: a call to an offered tool resets the count.
    let unknownToolStreak = 0
    let lastUnknownTool = ''
    const unknownToolLimit = deps.settings.loopGuard.unknownToolCalls
    // Consecutive identical calls (same tool and input) to an offered tool: a different call resets the count.
    let identicalStreak = 0
    let lastCallSignature: string | undefined
    let lastCallTool = ''
    const identicalLimit = deps.settings.loopGuard.identicalCalls
    const callSignature = (operationId: string, input: typeof Schema.Json.Type) => `${operationId}\u0000${canonicalJson(input)}`
    /**
     * The step's model call, waited out and tried again while a rate limit, an overload or a quota with a known reset
     * stops it (owner round 52; `model-retry.ts`). Each failed attempt is committed, and each wait is a durable
     * `awaitEvent` whose reason every surface draws as a countdown: a run resumed from its journal skips the attempts that
     * failed and the waits that passed, and never repeats a call or a side effect. Retry now (`runs.signal` on
     * `agent.retry-now:<runId>`) ends a wait at once; Stop cancels the parked run.
     */
    const answeredStep = (step: number, limitSummary = false) =>
      Effect.gen(function* () {
        const retryNow = ModelRetry.retryNowEvent(runId)
        for (let attempt = 1; ; attempt++) {
          if (attempt > 1) yield* deps.publish({ _tag: 'PartialDropped', ...base, step })
          const baseName = limitSummary ? `step:${step}:limit-summary` : `step:${step}:model`
          const name = attempt === 1 ? baseName : `${baseName}:${attempt}`
          const journaled = scope.mode === 'forward' && (yield* scope.lookup(name))._tag === 'Some'
          const tried = yield* activity(
            name,
            ({ idempotencyKey }) =>
              Effect.gen(function* () {
                // A provider that rejects the prompt as too long gets one forced compaction and one retry of the step.
                let overflowRetried = false
                while (true) {
                  const attempted = yield* Effect.result(
                    ModelRetry.withinCeiling({ model: input.model, settings: deps.settings.modelRetry })(signals =>
                      modelStep({ step, key: idempotencyKey, signals, ...(limitSummary ? { limitSummary: true } : {}) }),
                    ),
                  )
                  if (attempted._tag === 'Success') return attempted.success
                  const error = attempted.failure
                  if (error._tag === 'ModelError' && error.reason === 'context-length' && !overflowRetried) {
                    overflowRetried = true
                    const result = yield* kernel
                      .invoke(contextCompact, {
                        threadId: input.threadId,
                        agent: agent.id,
                        model: input.model,
                        force: true,
                        idempotencyKey: `${idempotencyKey}/overflow-compact`,
                      })
                      .pipe(withInvocation(as))
                    if (result.compacted)
                      yield* deps.publish({
                        _tag: 'Compacted',
                        ...base,
                        step,
                        pruned: result.pruned.length,
                        summarizedThrough: result.summarizedThrough,
                      })
                    yield* deps.publish({ _tag: 'PartialDropped', ...base, step })
                    continue
                  }
                  if (error._tag === 'ModelError') {
                    const limited = deps.settings.modelRetry.maxAttempts === 0 ? undefined : ModelRetry.limitedOf(error)
                    if (limited !== undefined) return limited
                  }
                  return yield* attempted.failure
                }
              }),
            { output: ModelAttempt, replayCheck: committed => ('_tag' in committed ? Effect.succeed({}) : replayModelStep(promptOptions)(committed)) },
          )
          if (journaled && !('_tag' in tried)) yield* verifyResumed([tried.promptThrough, tried.messageSeq])
          if (!('_tag' in tried)) return tried
          const next = ModelRetry.plan({ limited: tried, attempt, settings: deps.settings.modelRetry, retryNow, jitter: yield* Random.next })
          const key = `step:${step}:retry:${attempt}`
          yield* awaitEvent(
            retryNow,
            next._tag === 'Wait' ? { key, reason: next.reason, timeout: Duration.millis(next.waitMillis) } : { key, reason: next.reason },
          )
        }
      })

    // One window of `stepCap` working steps, then a summary step and a park; continuing grants another window.
    let stepLimit = stepCap
    for (let step = 1; ; step++) {
      if (stepCap !== undefined && stepLimit !== undefined && step > stepLimit) {
        const summary = yield* answeredStep(step, true)
        seenThrough = Math.max(seenThrough, summary.promptThrough)
        yield* parkForContinue({
          key: `step:${step}:limit`,
          label: 'Step limit reached',
          detail: `Reached the configured ${stepCap} model calls (maxSteps); the summary above says what is done, what is left and what comes next.`,
          hint: 'Continue resumes on its results; Stop cancels this turn.',
        })
        stepLimit += stepCap
        continue
      }
      const answer = yield* answeredStep(step)
      seenThrough = Math.max(seenThrough, answer.promptThrough)
      if (answer.interrupted) {
        // The recorded cancel applies at this boundary and suspends the run as cancelled.
        yield* activity(`step:${step}:interrupted`, deps.publish({ _tag: 'TurnFinished', ...base, step, stopReason: 'interrupted' }).pipe(Effect.as({})), {
          output: Nothing,
        })
        continue
      }
      if (answer.toolCalls.length === 0) {
        const pending = yield* activity(`step:${step}:pending`, hasPending({ threadId: input.threadId, seenThrough, selfId: agent.participantId }), {
          output: Schema.Boolean,
        })
        if (pending) continue
        reviewRound++
        const reviewed = yield* reviewGate(step, reviewRound)
        // Changes requested: the request is a thread message after this step, so the next model call answers it.
        if (reviewed === 'changes-requested') continue
        if (reviewed === 'rejected') {
          yield* StepRecords.outsideReplay(Effect.andThen(deps.markEnded(runId), deps.publish({ _tag: 'TurnFinished', ...base, step, stopReason: 'rejected' })))
          return { steps: step, stopReason: 'rejected', seenThrough } satisfies TurnOutput
        }
        if (stopContinues < deps.settings.maxStopContinues && (yield* stopCheckContributed(as))) {
          const check = yield* activity(
            `step:${step}:stop-check`,
            kernel
              .invoke(agentStopCheck, { runId, threadId: input.threadId, agent: agent.id, step, stopHookActive: stopContinues > 0 })
              .pipe(withInvocation(as)),
            { output: StopCheckOutput },
          )
          if (check.continue) {
            stopContinues++
            yield* activity(
              `step:${step}:stop-feedback`,
              ({ idempotencyKey }) =>
                postOnce({
                  threadId: input.threadId,
                  parts: [{ _tag: 'Text', text: `A stop hook kept this turn going: ${check.reason ?? 'continue the task'}` }],
                  key: idempotencyKey,
                  as: stopper,
                }).pipe(Effect.map(message => message.seq)),
              { output: Seq },
            )
            continue
          }
        }
        // The last look for input, under the thread lock agent.run claims with: a message that lands after it starts a
        // new turn; one that landed before it is answered by this one.
        const reopened = yield* activity(`step:${step}:close`, deps.closeTurn({ runId, threadId: input.threadId, seenThrough, selfId: agent.participantId }), {
          output: Schema.Boolean,
        })
        if (reopened) continue
        yield* StepRecords.outsideReplay(Effect.andThen(deps.markEnded(runId), deps.publish({ _tag: 'TurnFinished', ...base, step, stopReason: 'stop' })))
        return { steps: step, stopReason: 'stop', seenThrough } satisfies TurnOutput
      }
      const results: Array<MessagePart> = []
      const outcomes = new Map<string, ToolOutcome>()
      yield* scheduleTools({
        calls: answer.toolCalls,
        concurrency: deps.settings.toolConcurrency,
        isRead: call =>
          Effect.gen(function* () {
            if (call.operationId === null) return false
            const pin = yield* CurrentPin
            const generation = yield* kernel.generation
            // The registry describes the current generation, but the tool itself executes on the run's pin.
            if (pin === undefined || pin.identity !== generation.identity) return false
            const read = yield* kernel.operation(call.operationId).pipe(
              Effect.map(operation => operation.kind === 'query' && operation.approval !== true),
              Effect.catchTag('ResolutionError', () => Effect.succeed(false)),
            )

            return read && (yield* kernel.generation).id === generation.id
          }),
        run: (call, index, slot) =>
          Effect.gen(function* () {
            const outcome = yield* toolStep(step, index, call, answer.promptThrough, slot)
            outcomes.set(call.callId, outcome)
            if (outcome._tag !== 'Done') return
            const description = firstUseDescriptions.get(call.callId)
            const output = description === undefined || outcome.isError ? outcome.output : { result: outcome.output, toolDescription: description }
            results.push({
              _tag: 'ToolResult',
              callId: call.callId,
              output: capToolResult({ tool: call.operationId ?? call.toolName, output, maxChars: deps.settings.maxToolResultChars }),
              isError: outcome.isError,
            })
            yield* StepRecords.outsideReplay(deps.publish({ _tag: 'ToolFinished', ...base, step, callId: call.callId, isError: outcome.isError }))
          }),
      })
      const meta: StepMeta = { runId, step, promptThrough: answer.promptThrough }
      const resultsName = `step:${step}:results`
      const resultsJournaled = scope.mode === 'forward' && (yield* scope.lookup(resultsName))._tag === 'Some'
      const resultsSeq = yield* activity(
        resultsName,
        ({ idempotencyKey }) =>
          postOnce({ threadId: input.threadId, parts: [{ _tag: 'Extension', kind: partKinds.step, data: meta }, ...results], key: idempotencyKey, as }).pipe(
            Effect.map(message => message.seq),
          ),
        { output: Seq },
      )
      if (resultsJournaled) yield* verifyResumed([resultsSeq])
      for (const call of answer.toolCalls) {
        const outcome = outcomes.get(call.callId)
        if (outcome === undefined || outcome._tag !== 'Done') continue
        if (call.operationId === null && outcome.isError) {
          unknownToolStreak += 1
          lastUnknownTool = call.toolName
        } else unknownToolStreak = 0
        if (call.operationId === null) {
          identicalStreak = 0
          lastCallSignature = undefined
        } else {
          const signature = callSignature(call.operationId, call.input)
          if (signature === lastCallSignature) identicalStreak += 1
          else {
            identicalStreak = 1
            lastCallSignature = signature
          }
          lastCallTool = call.toolName
        }
      }
      if (unknownToolLimit > 0 && unknownToolStreak >= unknownToolLimit) {
        const notice = `The model called ${lastUnknownTool}, a tool it was not offered, ${unknownToolStreak} times in a row. Parked the turn as resumable: call one of the offered tools, or find one with tools_search, then Continue.`
        yield* activity(
          `step:${step}:loop-guard`,
          ({ idempotencyKey }) =>
            postOnce({
              threadId: input.threadId,
              parts: [{ _tag: 'Text', text: notice }],
              key: idempotencyKey,
              as: guard,
            }).pipe(Effect.map(message => message.seq)),
          { output: Seq },
        )
        yield* parkForContinue({
          key: `step:${step}:loop-guard`,
          label: 'Unknown tool loop',
          detail: notice,
          hint: 'Continue resumes the run on its results; Stop cancels this turn.',
        })
        unknownToolStreak = 0
        lastUnknownTool = ''
      }
      if (identicalLimit > 0 && identicalStreak >= identicalLimit) {
        const notice = `The model called ${lastCallTool} with the same input ${identicalStreak} times in a row. Parked the turn as resumable; Continue to keep working on its results, or Stop to cancel.`
        yield* activity(
          `step:${step}:identical-calls`,
          ({ idempotencyKey }) =>
            postOnce({
              threadId: input.threadId,
              parts: [{ _tag: 'Text', text: notice }],
              key: idempotencyKey,
              as: guard,
            }).pipe(Effect.map(message => message.seq)),
          { output: Seq },
        )
        yield* parkForContinue({
          key: `step:${step}:identical-calls`,
          label: 'Repeated identical calls',
          detail: notice,
          hint: 'Continue resumes the run on its results; Stop cancels this turn.',
        })
        identicalStreak = 0
        lastCallSignature = undefined
      }
    }
  }).pipe(Effect.scoped)
