import { contribute, contributeEach, Verdict } from '@notrecode/kernel/contribution'
import { type InvokeError, OperationDenied, type PlanDrift } from '@notrecode/kernel/errors'
import type { PlanExplanation } from '@notrecode/kernel/explain'
import { minIdPrefix, resolveIdPrefix } from '@notrecode/kernel/id-prefix'
import { CallerGrant, callerRootedAtOwner, CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, KernelHandle, type KernelShape, type Pin, type PinRef, PlanObserver } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { migrate } from '@notrecode/storage'
import { Cause, Clock, Deferred, Duration, Effect, Match, Option, PubSub, Schema, Semaphore, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import { ApprovalDecision, type ApprovalRemember } from './approval.ts'
import { approvalDigest } from './approval-digest.ts'
import {
  type BatchDecision,
  ApprovalChanged,
  ChildRunFailed,
  type JournalError,
  type RecoveryReport,
  RunNotFound,
  type StaleEpoch,
  RunStateConflict,
  RunSuspended,
  type RunDetail,
  type RunEventBody,
  type RunSummary,
  type StoppedBy,
  runsApprove,
  runsDecideMany,
  runsBody,
  runsCancel,
  runsDrive,
  runsGet,
  runsFence,
  runsLease,
  runsKinds,
  runsList,
  runsPause,
  runsReconcile,
  runsRecover,
  runsReject,
  runsResume,
  runsRetry,
  runsSignal,
  runsStart,
  runsWatch,
  runsChildren,
  runsCompensate,
  runsDriving,
  runsSkip,
  runsTimeline,
  runsDiffRecords,
  runsRecord,
  runsReplay,
  runsFork,
  runsForkInput,
  runsPrune,
  runsStorage,
  runsElsewhere,
  runsElsewhereLines,
  runsStatusLines,
  type ElsewhereProbes,
  type RunForked,
  type RunTreeEntry,
  type SignalDelivery,
  SkipRejected,
  UnknownRunKind,
  WaitOutcome,
  RunStates,
} from './contracts.ts'
import { runsHandover } from './handover.ts'
import { runActivity } from './activity.ts'
import { describe } from './run-control.ts'
import { elsewhereChecked } from './elsewhere.ts'
import type { ElsewhereProbeBudgets } from './elsewhere-probe.ts'
import { runLeftovers } from './leftovers.ts'
import { Housekeeping, type RunsRetention, type RunsStorageWarning } from './housekeeping.ts'
import { buildTimeline } from './timeline.ts'
import { RunRecords } from './records.ts'
import { journalOrder, replayRun } from './replay.ts'
import { type Journal, makeJournal, migrations, type ProjectScope, type RunRow, type SignalRow } from './journal.ts'
import { type LifecycleView, type MachineEvent, RunLifecycle } from './run-machine.ts'
import { parkedStates } from './run-schemas.ts'
import { type ChildStatus, CurrentRunScope, type RunScopeShape } from './run-scope.ts'
import { runsSimulate, simulateRuns } from './simulate.ts'
import { statusLines } from './status-lines.ts'
import { elsewherePanel, elsewhereStatusItem, runChip, runRowKind, runsPanel, runsStatusItem } from './ui-metadata.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { HostLifetime } from '@notrecode/runtime-contracts/services'

/** A decision lives in the journal under its wait key. `{ value }` is the pre-decision envelope, kept so an older run can resume after rePin. */
const StoredApproval = Schema.Union([Schema.Struct({ decision: ApprovalDecision }), Schema.Struct({ value: Schema.String })])
const decodeStoredApproval = Schema.decodeUnknownEffect(Schema.fromJsonString(StoredApproval))
const decodeJsonText = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))
const encodeDecision = Schema.encodeEffect(Schema.fromJsonString(Schema.Struct({ decision: ApprovalDecision })))
const decodeWaitOutcome = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ value: WaitOutcome })))
const encodeWaitOutcome = Schema.encodeEffect(Schema.fromJsonString(Schema.Struct({ value: WaitOutcome })))
const decisionOfStored = (stored: typeof StoredApproval.Type): ApprovalDecision =>
  'decision' in stored ? stored.decision : { _tag: 'Approved', by: stored.value }

/** `RunSummary` with writable fields, so a field the run does not carry is left out. */
type SummaryFields = { -readonly [Key in keyof RunSummary]: RunSummary[Key] }

/** `runs.start`'s input with writable fields, so a fork names a thread only when its source had one. */
type StartInput = { -readonly [Key in keyof typeof runsStart.input.Type]: (typeof runsStart.input.Type)[Key] }

const pinOf = (row: RunRow): PinRef => ({ identity: row.pin_identity, plugins: row.pin_plugins })

/**
 * The plugins a plan runs on. Observers sit off the result path, and a pinned call is admitted by the current
 * generation's guards, so neither makes a run depend on the plugin that contributed it.
 */
const pluginsOf = (plan: PlanExplanation) => plan.steps.filter(step => step.phase !== 'observe' && step.phase !== 'admit').map(step => step.plugin)

/** `sessions@0.1.0` → `sessions`: a pin names plugins with their version, a run's dependencies by id. */
const pluginIdOf = (key: string) => {
  const at = key.lastIndexOf('@')
  return at > 0 ? key.slice(0, at) : key
}

/** The removed plugins a run depends on; every one of them when the run never recorded its dependencies. */
const removedDependencies = (row: RunRow, removed: ReadonlyArray<string>) => {
  const dependsOn = row.depends_on
  if (dependsOn === null) return removed
  return removed.filter(key => dependsOn.includes(pluginIdOf(key)))
}

type DriftDecision = { readonly _tag: 'Continue' | 'Repin' | 'Stop'; readonly removed: ReadonlyArray<string> }

/** What a new run of `kind` depends on before it drives: the plugins its body's plan runs on. Null when unknown. */
const kindDependencies = (kernel: KernelShape, kind: string) =>
  Effect.flatMap(Effect.service(CurrentInvocation), invocation =>
    kernel.explain(runsBody, invocation, { runId: '', kind, input: null }).pipe(
      Effect.map(plan => [...new Set(pluginsOf(plan))].sort()),
      Effect.orElseSucceed(() => null),
    ),
  )

/** The agent fields a turn run's input carries; a run of any other kind decodes to none. */
const decodeTurnAgent = Schema.decodeUnknownOption(
  Schema.Struct({ agent: Schema.String, model: Schema.optionalKey(Schema.String), selectedModel: Schema.optionalKey(Schema.String) }),
)

const summary = (row: RunRow): RunSummary => {
  const view = RunLifecycle.read(row.snapshot)
  const base: SummaryFields = {
    runId: row.run_id,
    kind: row.kind,
    threadId: row.thread_id,
    state: view.state,
    reason: view.reason,
    pendingApproval: view.pendingApproval,
    pendingWait: view.pendingWait,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
  if (row.parent_run_id !== null) base.parentRunId = row.parent_run_id
  if (row.compensation !== null) base.compensation = { state: row.compensation, error: row.compensation_error }
  if (row.timeout_millis !== null) base.timeoutMillis = row.timeout_millis
  if (view.stoppedBy !== null) base.stoppedBy = view.stoppedBy
  const turn = decodeTurnAgent(row.input)
  if (Option.isSome(turn)) base.agent = { id: turn.value.agent, model: turn.value.model ?? turn.value.selectedModel ?? null }
  return base
}

/** The event a parent's child wait listens for. */
const childEvent = (childRunId: string) => `run.child:${childRunId}`

/**
 * A child's drive that broke under its parent (`RunNotFound | RunStateConflict | StaleEpoch | InvokeError`): a typed
 * failure the parent's reason keeps, with the child failure's own recovery path rather than a defect.
 */
const childFailure = (
  spec: { readonly childRunId: string; readonly kind: string },
  error: { readonly _tag: string; readonly message: string; readonly hint?: string | null | undefined },
): ChildRunFailed => {
  const hint = typeof error.hint === 'string' && error.hint.length > 0 ? error.hint : undefined
  const fields = {
    childRunId: spec.childRunId,
    reason: describe(error),
    message: `child run ${spec.childRunId} of kind ${spec.kind} could not be driven: ${error._tag}: ${error.message}`,
  }
  return hint === undefined ? new ChildRunFailed(fields) : new ChildRunFailed({ ...fields, hint })
}

/** A failed run keeps its committed work so `runs.retry` can finish it; a kind opts in to compensating failures on its own. */
const defaultCompensateOn: ReadonlyArray<'failed' | 'cancelled'> = ['cancelled']

/** A saga step that undid an activity: journaled under this name, so a repeat or a restart skips it. */
const compensationName = (name: string) => `compensate:${name}`
const compensationResult = '{"value":null}'

/** What a timed-out run says: it is cancelled (final), so the recovery is a new run with a longer timeout. */
const timeoutReason = (millis: number | null) =>
  `timed out: the run exceeded its ${millis === null ? '?' : `${millis} ms`} timeout; start it again with a larger timeoutMillis (runs.start) or raise its kind's timeout`

/** The participant a cancel or pause came from, and the surface it came in through: what a stop signal carries. */
type StoppedByRecord = { readonly by: string; readonly as: StoppedBy['as']; readonly via?: NonNullable<StoppedBy['via']> }

/** Who a cancel or pause signal says stopped the run, and from where; a signal journaled before `as` or `via` existed reads as a service. */
const stopperOf = (payload: { readonly by: string; readonly as?: StoppedBy['as']; readonly via?: StoppedBy['via'] }): StoppedBy => {
  const stopper: StoppedBy = { id: payload.by, as: payload.as ?? 'service' }
  return payload.via === undefined ? stopper : { ...stopper, via: payload.via }
}

/** Redrives one run gets after a restart unless the installation configures more. */
const defaultMaxRedrives = 3

/**
 * What a run past its redrive cap says. A restart recovery redrove it this many times and it did not get past the same
 * point, so the harness stops driving it; a person starts it again deliberately, once it is worth another try.
 */
const redriveCapReason = (input: { readonly runId: string; readonly redrives: number; readonly maxRedrives: number }) =>
  `stopped redriving: ${input.redrives} restarts did not get it past the same point (maxRedrives ${input.maxRedrives}); read it with \`notre runs show ${input.runId} --json\`, fix what stops it, then run it again with \`notre runs retry ${input.runId}\` — or raise \`plugins.builtin.runs.config.maxRedrives\``

/**
 * What a stranded run says when the process recovering it no longer loads a plugin it pinned: no server can continue it
 * on the code it started on, so a person runs it again on the current plugins.
 */
const pluginsGoneReason = (input: { readonly runId: string; readonly removed: ReadonlyArray<string> }) =>
  `stopped at a restart: ${input.removed.join(', ')} ${input.removed.length === 1 ? 'is' : 'are'} no longer loaded, so this server cannot continue it on the plugins it started on; run it again on the current plugins with \`notre runs retry ${input.runId} --re-pin\``

/** What the stall watchdog records on a run nothing heard of for too long: its exclusive slot is freed either way. */
const stalledReason = (runId: string, millis: number) =>
  `stalled: no heartbeat or progress for ${Math.round(millis / 60_000)} min while it stayed running, so its exclusive slot was freed; read it with \`notre runs show ${runId}\` and run it again with \`notre runs retry ${runId}\``

type LifecycleEvent = Extract<RunEventBody, { readonly _tag: 'Lifecycle' }>

/** A run's lifecycle as its journal event; a cancelled or paused one also says who stopped it, an answered one who answered. */
const lifecycleEvent = (view: LifecycleView, answered?: LifecycleEvent['answered']): LifecycleEvent => {
  const event = {
    _tag: 'Lifecycle' as const,
    state: view.state,
    reason: view.reason,
    pendingApproval: view.pendingApproval,
    pendingWait: view.pendingWait,
  }
  const stopped = view.stoppedBy !== null && (view.state === 'cancelled' || view.state === 'paused') ? { ...event, stoppedBy: view.stoppedBy } : event
  return answered === undefined ? stopped : { ...stopped, answered }
}

const conflict = (runId: string, state: RunSummary['state'], message: string) => new RunStateConflict({ runId, state, message })

/**
 * Why a caller may not start a run of a kind. `Missing`: the kind declares a start operation the caller's grant lacks.
 * `Undeclared`: the plugin declared none, so a caller that reached this installation through a server is refused (fail
 * closed) until the kind says what it costs. `OwnerOnly`: the kind is the owner's alone and the caller is not the owner.
 * `Unreadable`: the kind registry or the run could not be read, so the grant could not be checked: refused too, never
 * waved through.
 */
type StartRefusal =
  | { readonly _tag: 'Missing'; readonly startOperation: string }
  | { readonly _tag: 'Undeclared' }
  | { readonly _tag: 'OwnerOnly' }
  | { readonly _tag: 'Unreadable'; readonly source: string; readonly cause: string }

/** The denial text for a refusal: `what` names the run, kind or child the caller asked for. */
const startRefusalText = (what: string, refusal: StartRefusal) => {
  if (refusal._tag === 'Unreadable')
    return {
      reason: `${what} could not be checked against this caller's grant: ${refusal.source} could not be read (${refusal.cause}); retry, and if it keeps failing run \`notre doctor\` on the installation`,
      hint: `Retry the call. If ${refusal.source} stays unreadable, run \`notre doctor\` on the installation and check the runs database under NOTRECODE_HOME.`,
    }
  if (refusal._tag === 'OwnerOnly')
    return {
      reason: `${what} is owner-only: only the installation owner, or a trigger, agent or task the owner started, may start it; no grant, guest or other installation covers it: start it as the owner, with \`notre runs start\` on the installation or from the owner's web session`,
      hint: 'Start it as the owner: `notre runs start` on the installation, or from the owner’s web session.',
    }
  return refusal._tag === 'Missing'
    ? {
        reason: `${what} spends ${refusal.startOperation}, which this caller was not granted: grant it with \`notre pair --expose ${refusal.startOperation}\` (or \`--scope ui\`) for a paired device, or add ${refusal.startOperation} to server.expose for a token`,
        hint: `Grant ${refusal.startOperation} to this caller: \`notre pair --expose ${refusal.startOperation}\` (or \`--scope ui\`) for a paired device, or add it to server.expose for a token.`,
      }
    : {
        reason: `${what} declares no startOperation, so a caller that reached this installation over a server may not start it: the plugin that registers it must name the operation a caller needs (\`startOperation: 'agent.run'\`), or \`startOperation: null\` for a kind any exposed caller may start`,
        hint: `Ask the plugin that registers this run kind to declare \`startOperation\` (the operation a user calls to start it), or \`startOperation: null\` when any exposed caller may start it, then retry. The person at the keyboard can start it without a grant.`,
      }
}

/**
 * Kernel pins of runs started in this process and parked since (waiting for approval, paused). Holding the pin keeps
 * the pinned generation alive, so a hot reload while a run waits does not turn its approval into `PlanDrift`: the run
 * resumes on the plugins it started with. Outlives generations (the runs plugin's own setup runs again on each one).
 */
type ParkedPins = Map<string, Pin>

/** What driving a run can fail with: the engine's own refusals and journal, and the kernel refusing the pinned call. */
type EngineError = RunNotFound | RunStateConflict | JournalError | StaleEpoch | InvokeError

/** A committed activity's undo, collected by a saga replay. */
interface Compensation {
  readonly name: string
  readonly effect: Effect.Effect<void, unknown>
}

const isParked = (state: RunSummary['state']) => state === 'waitingApproval' || state === 'waiting' || state === 'paused'

/**
 * One lock per run, per database, per process. Keyed on the `SqlClient` and not on the plugin instance: a config apply
 * resolves the builtins again, so the next generation carries a new `runsPlugin()` whose drivers, recovery and timer
 * fiber must still exclude the previous generation's in-flight driver. A held lock is a live driver in this process.
 */
const driverLocks = new WeakMap<SqlClient.SqlClient, ProcessDrivers>()

/**
 * This process's drivers on one database: the per-run locks and the lease owner id. Every generation shares them, so a
 * reload never makes this process look like another one to its own leases.
 */
interface ProcessDrivers {
  readonly locks: Map<string, Semaphore.Semaphore>
  readonly owner: string
  /** Set by `runs.handover`: every drive in this process stops at its next step boundary, leaving the run to another. */
  handingOver: boolean
  /** When this process first opened the journal: a lease that lapsed before it is boot recovery's to redrive. */
  bootedAt: number | undefined
  /**
   * Runs a recovery pass left to another process's live lease, each with the instant the lapse sweep may settle it. The
   * recovery watch asks again at that lease's deadline and redrives the run (long jobs resume), so the sweep leaves it
   * alone until then; a watch that stopped (a failed pass) never comes back, and the sweep resumes the run after that.
   * `rearmed`: the sweep saw the instant pass once and gave the watch one more grace from then, because a clock that
   * jumped (a host waking from sleep) wakes the sweep and the watch together.
   */
  readonly awaitingRecovery: Map<string, { readonly settleAfter: number; readonly rearmed: boolean }>
  /** Recovery passes in flight: a pass that drives long runs reaches a lease after its deadline, and still takes it. */
  recoveryPasses: number
  /**
   * The drive of each run this process drives now, ended by a force stop that took the run from it (`runs.cancel` `force`).
   */
  readonly forceStops: Map<string, Deferred.Deferred<void>>
}

/** How long the recovery watch has, after a lease's deadline, to start the pass that takes the run. */
const recoveryGraceMillis = 5_000

const driversOf = (sql: SqlClient.SqlClient) => {
  const existing = driverLocks.get(sql)
  if (existing !== undefined) return existing
  const created: ProcessDrivers = {
    locks: new Map(),
    owner: WallClock.randomId(),
    handingOver: false,
    bootedAt: undefined,
    awaitingRecovery: new Map(),
    recoveryPasses: 0,
    forceStops: new Map(),
  }
  driverLocks.set(sql, created)
  return created
}

/** What `advance` did: drove the run, or (recovery only) left it to the live driver of another process. */
type Advanced =
  | { readonly _tag: 'Advanced'; readonly run: RunSummary }
  | { readonly _tag: 'Leased'; readonly owner: string; readonly until: number }
  /** Recovery failed the run instead of driving it: past its redrive cap, or a plugin it pinned is no longer loaded. */
  | { readonly _tag: 'Capped'; readonly run: RunSummary }

/** Who a wake from the timer fiber is recorded as. */
const timerParticipant = { id: 'runs:timer', kind: 'service' } as const
/** Who wakes a parent when its child run settles. */
const childParticipant = 'runs:child'

type MutableCreateRun = { -readonly [Key in keyof Parameters<Journal['createRun']>[0]]: Parameters<Journal['createRun']>[0][Key] }

const makeEngine = (options: {
  readonly journal: Journal
  readonly wake: PubSub.PubSub<void>
  readonly timers: PubSub.PubSub<void>
  readonly pollInterval: Duration.Input
  readonly timerPollInterval: Duration.Input
  readonly parkedPins: ParkedPins
  readonly drivers: ProcessDrivers
  readonly leaseMillis: number
  readonly heartbeatMillis: number
  /** How many restarts may redrive one run before recovery fails it instead (`maxRedrives`, default 3). */
  readonly maxRedrives: number
  /** How long a running run may go without an update or progress event before the watchdog fails it as stalled; null is off. */
  readonly stallAfterMillis: number | null
  /** Run records (`runs.record`): the plugin set at start and what each step recorded. */
  readonly records: boolean
  /**
   * Whether this boot owns run recovery of the home: only it resumes a run whose driver went away. Another process
   * leaves such a run to the live server or the next boot instead of failing it.
   */
  readonly recoversRuns: boolean
  /**
   * Why the calling environment may not start a kind, or `undefined` when it may: checked again when a run is created
   * outside `runs.start` (`runs.fork`) and when a body starts a child, so neither is a way around the gate.
   */
  readonly startRefusal: (kind: string) => Effect.Effect<StartRefusal | undefined, never, Kernel>
}) => {
  const { journal, wake, pollInterval, timerPollInterval, parkedPins, leaseMillis, heartbeatMillis, maxRedrives, stallAfterMillis } = options
  const { locks, owner } = options.drivers
  const releasePin = (runId: string) =>
    Effect.suspend(() => {
      const pin = parkedPins.get(runId)
      parkedPins.delete(runId)
      return pin === undefined ? Effect.void : pin.release
    })
  /** Keeps a parked run's pin; a run that moved on (completed, failed, cancelled, running elsewhere) lets its generation close. */
  const settlePin = (row: RunRow) => (isParked(RunLifecycle.read(row.snapshot).state) ? Effect.void : releasePin(row.run_id))

  /** The plugin set a run starts on, with each plugin's kernel hash: what `runs.diffRecords` compares first. */
  const recordStart = (runId: string): Effect.Effect<void, never, Kernel> =>
    options.records
      ? Effect.gen(function* () {
          const generation = yield* (yield* Kernel).generation
          const plugins = generation.plugins.map(plugin => ({ id: plugin.id, version: plugin.version, hash: plugin.hash ?? '' }))
          yield* journal.putRecord({ runId, name: RunRecords.startEntry, data: { plugins } })
        }).pipe(Effect.catch(error => Effect.logWarning(`run ${runId} could not record its plugins; runs.record will miss them`, error)))
      : Effect.void

  const load = (runId: string) =>
    Effect.flatMap(
      journal.loadRun(runId),
      Option.match({
        onNone: () => Effect.fail(new RunNotFound({ runId, message: `no run ${runId}; \`notre runs list\` shows the runs this installation holds` })),
        onSome: Effect.succeed,
      }),
    )

  /** A drive's handle on one claimed run: every write is fenced on `epoch`. */
  const makeCursor = (row: RunRow, epoch: number, kernel?: KernelShape) => {
    const runId = row.run_id
    let snapshot = row.snapshot
    const view = () => RunLifecycle.read(snapshot)

    /** Persists accepted events; a rejected one (already applied, or illegal now) changes nothing. */
    const transition = (event: MachineEvent, output?: typeof Schema.Json.Type, answered?: LifecycleEvent['answered']) =>
      Effect.gen(function* () {
        const step = RunLifecycle.apply(snapshot, event)
        if (!step.accepted) return false
        yield* journal.saveSnapshot({ runId, epoch, snapshot: step.persisted, event: lifecycleEvent(step.view, answered), output })

        snapshot = step.persisted
        return true
      })

    const decisionOf = (key: string) =>
      Effect.flatMap(
        journal.findActivity(runId, key),
        Option.match({
          onNone: () => Effect.succeedNone,
          onSome: stored => Effect.map(Effect.orDie(decodeStoredApproval(stored)), envelope => Option.some(decisionOfStored(envelope))),
        }),
      )

    const outcomeOf = (key: string) =>
      Effect.flatMap(
        journal.findActivity(runId, key),
        Option.match({
          onNone: () => Effect.succeedNone,
          onSome: stored => Effect.map(Effect.orDie(decodeWaitOutcome(stored)), envelope => Option.some(envelope.value)),
        }),
      )

    const commitOutcome = (key: string, outcome: WaitOutcome) =>
      Effect.gen(function* () {
        const result = yield* Effect.orDie(encodeWaitOutcome({ value: outcome }))
        // The outcome and its wait row settle in one transaction: a crash between them left a row that still looked
        // open, so the run parked next to it and the timer spun on its past due date.
        yield* journal.commitActivity({ runId, epoch, name: key, idempotencyKey: `${runId}/${key}`, result, settlesWait: key })
      })

    const commitDecision = (key: string, decision: ApprovalDecision) =>
      Effect.gen(function* () {
        const result = yield* Effect.orDie(encodeDecision({ decision }))
        yield* journal.commitActivity({ runId, epoch, name: key, idempotencyKey: `${runId}/${key}`, result })
      })

    /** A signal for a wait that is no longer pending is consumed without effect, which makes redelivery harmless. */
    const applySignal = (signal: SignalRow) =>
      Effect.gen(function* () {
        const current = view()
        const pending = current.state === 'waitingApproval' ? current.pendingApproval : null
        if (pending !== null && pending.key === signal.payload.key) {
          if (signal.kind === 'approve') {
            if (Option.isNone(yield* decisionOf(pending.key)))
              yield* commitDecision(
                pending.key,
                signal.payload.remember === undefined
                  ? { _tag: 'Approved', by: signal.payload.by }
                  : { _tag: 'Approved', by: signal.payload.by, remember: signal.payload.remember },
              )
            yield* transition({ type: 'approve' }, undefined, { kind: 'approve', by: signal.payload.by })
          }
          if (signal.kind === 'reject') {
            // A body that handles rejections keeps running; the journaled decision is what it reads on resume.
            if (pending.onReject === 'return') {
              const decision: ApprovalDecision =
                signal.payload.reason === undefined
                  ? { _tag: 'Rejected', by: signal.payload.by }
                  : { _tag: 'Rejected', by: signal.payload.by, reason: signal.payload.reason }
              if (Option.isNone(yield* decisionOf(pending.key))) yield* commitDecision(pending.key, decision)
              yield* transition({ type: 'rejectSoft' }, undefined, { kind: 'reject', by: signal.payload.by })
            } else {
              yield* transition({ type: 'reject', reason: signal.payload.reason ?? 'rejected' }, undefined, { kind: 'reject', by: signal.payload.by })
            }
          }
        }
        const waiting = current.state === 'waiting' ? current.pendingWait : null
        if (signal.kind === 'wake' && waiting !== null && waiting.key === signal.payload.key) {
          // A child wait has no outcome of its own: the body reads the child's state when it resumes.
          if (waiting.kind !== 'child' && Option.isNone(yield* outcomeOf(waiting.key))) {
            const at = yield* Clock.currentTimeMillis
            const outcome: WaitOutcome =
              signal.payload.reason === 'event'
                ? { _tag: 'Received', at, by: signal.payload.by, data: signal.payload.data ?? null }
                : waiting.kind === 'event'
                  ? { _tag: 'TimedOut', at }
                  : { _tag: 'Fired', at }
            yield* commitOutcome(waiting.key, outcome)
          }
          yield* transition({ type: 'wake' })
          yield* journal.settleWait(runId, waiting.key)
        }
        if (signal.kind === 'cancel') yield* transition({ type: 'cancel', reason: signal.payload.reason ?? 'cancelled', stoppedBy: stopperOf(signal.payload) })
        if (signal.kind === 'pause') yield* transition({ type: 'pause', stoppedBy: stopperOf(signal.payload) })
        yield* journal.consumeSignal({ runId, epoch, signalId: signal.signal_id })
      })

    const drain = Effect.flatMap(journal.pendingSignals(runId), signals => Effect.forEach(signals, applySignal, { discard: true }))

    const withKernel = <A, E>(effect: Effect.Effect<A, E, Kernel>): Effect.Effect<A, E> =>
      kernel === undefined ? Effect.die('runs: a child run needs the kernel of the drive') : Effect.provideService(effect, Kernel, kernel)

    const scope = (mode: 'forward' | 'compensate' = 'forward', compensations: Array<Compensation> = []): RunScopeShape => {
      let approvals = 0
      let waits = 0
      let children = 0
      let progressFailed = false
      const boundary = Effect.andThen(
        drain,
        // A handed-over process stops here too: the run stays `running`, the lease goes with this drive, the next server resumes it.
        Effect.suspend(() => (view().state === 'running' && !options.drivers.handingOver ? Effect.void : Effect.fail(new RunSuspended()))),
      )
      const activityEvent = (name: string, idempotencyKey: string, status: 'started' | 'failed', error: string | null, attempt: number) =>
        journal.appendEvent(runId, { _tag: 'Activity', name, idempotencyKey, status, error, attempt })
      const stopRequested =
        mode !== 'forward'
          ? Effect.never
          : Effect.scoped(
              Effect.gen(function* () {
                const subscription = yield* PubSub.subscribe(wake)
                while (true) {
                  const signals = yield* journal
                    .pendingSignals(runId)
                    .pipe(
                      Effect.catch(error => Effect.logWarning(`run ${runId} could not read pending signals; waiting for a wake`, error).pipe(Effect.as([]))),
                    )
                  if (signals.some(signal => signal.kind === 'cancel')) return

                  yield* Effect.raceFirst(PubSub.take(subscription), Effect.sleep(pollInterval))
                }
              }),
            )
      return {
        runId,
        epoch,
        mode,
        recording: options.records,
        progress: event => {
          if (mode !== 'forward' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(event.key)) return Effect.void
          const label = event.label !== null && /^[A-Za-z0-9_.:-]{1,128}$/.test(event.label) ? event.label : null
          return Effect.catch(journal.appendProgress(runId, epoch, { _tag: 'Progress', key: event.key, label, phase: event.phase }), error => {
            if (progressFailed) return Effect.void
            progressFailed = true
            return Effect.logWarning(`run ${runId} could not record progress`, error)
          })
        },
        // A record is evidence, not state: failing to store one is logged and the run goes on.
        record: (name, data) =>
          Effect.catch(journal.putRecord({ runId, name, data }), error =>
            Effect.logWarning(`run ${runId} could not record ${name}; runs.record will miss it`, error),
          ),
        verify: () => Effect.void,
        lookup: name => journal.findActivity(runId, name),
        boundary,
        stopRequested,
        started: (name, idempotencyKey, attempt) => activityEvent(name, idempotencyKey, 'started', null, attempt),
        failed: (name, idempotencyKey, error, attempt) => activityEvent(name, idempotencyKey, 'failed', error, attempt),
        commit: (name, idempotencyKey, result, compensable) => journal.commitActivity({ runId, epoch, name, idempotencyKey, result, compensable }),
        registerCompensation: (name, compensation) =>
          Effect.sync(() => {
            if (!compensations.some(entry => entry.name === name)) compensations.push({ name, effect: compensation })
          }),
        pendingSkip: name =>
          Effect.map(
            journal.pendingSkip(runId, name),
            Option.map(signal => ({ signalId: signal.signal_id, value: signal.payload.data ?? null })),
          ),
        settleSkip: (name, idempotencyKey, signalId, outcome) =>
          Effect.andThen(
            outcome._tag === 'Accepted'
              ? journal.commitActivity({ runId, epoch, name, idempotencyKey, result: outcome.result, status: 'skipped' })
              : activityEvent(name, idempotencyKey, 'failed', outcome.error, 1),
            journal.consumeSignal({ runId, epoch, signalId }),
          ),
        nextApprovalKey: Effect.sync(() => `approval:${++approvals}`),
        approval: (key, reason, onReject, request) =>
          Effect.gen(function* () {
            const already = yield* decisionOf(key)
            if (Option.isSome(already)) return already.value
            if (mode === 'compensate') return yield* new RunSuspended()
            yield* boundary
            yield* transition({
              type: 'approvalRequested',
              key,
              reason,
              onReject: onReject === 'return' ? 'return' : null,
              request:
                request === undefined
                  ? null
                  : { tool: request.tool, agent: request.agent, cwd: request.cwd, account: request.account ?? null, digest: approvalDigest(request) },
              live: null,
            })
            // An approval delivered before the wait was persisted is applied here instead of being lost.
            yield* drain
            const decided = yield* decisionOf(key)
            if (Option.isSome(decided)) return decided.value
            return yield* new RunSuspended()
          }),
        liveApproval: (key, reason, request, settledElsewhere) =>
          Effect.gen(function* () {
            const already = yield* decisionOf(key)
            if (Option.isSome(already)) return already.value
            if (mode === 'compensate') return yield* new RunSuspended()
            yield* boundary
            // Subscribed before the wait is persisted, so an answer recorded in between still wakes this drive.
            const answered = yield* PubSub.subscribe(wake)
            yield* transition({
              type: 'approvalRequested',
              key,
              reason,
              onReject: 'return',
              request: { tool: request.tool, agent: request.agent, cwd: request.cwd, account: request.account ?? null, digest: approvalDigest(request) },
              live: true,
            })
            // An answer given on another surface approves this same wait, recorded as the signal `runs.approve` records,
            // so the loop below applies it like any other answer; a card answered first makes this record nothing. A
            // rejection there (what asked is gone) is recorded as `runs.reject` records it.
            if (settledElsewhere !== undefined)
              yield* Effect.forkScoped(
                settledElsewhere.pipe(
                  Effect.flatMap(answered =>
                    journal.recordSignal({
                      runId,
                      signalId: `answer:${key}:${view().approvalRequests}`,
                      kind: answered.rejected === undefined ? 'approve' : 'reject',
                      payload: { key, by: answered.by, reason: answered.rejected ?? 'answered' },
                    }),
                  ),
                  Effect.andThen(PubSub.publish(wake, undefined)),
                  Effect.catchCause(cause => Effect.logWarning(`run ${runId} could not record the answer given elsewhere for ${key}`, cause)),
                ),
              )
            // This drive keeps its lease and its process while it waits: `kick` hands an answer here (an answer from
            // another process is read at the next poll) instead of driving the run again.
            while (true) {
              yield* drain
              const decided = yield* decisionOf(key)
              if (Option.isSome(decided)) return decided.value
              if (view().state !== 'waitingApproval') return yield* new RunSuspended()
              yield* Effect.raceFirst(PubSub.take(answered), Effect.sleep(pollInterval))
            }
          }).pipe(Effect.scoped),
        nextWaitKey: Effect.sync(() => `wait:${++waits}`),
        wait: (key, spec) =>
          Effect.gen(function* () {
            const already = yield* outcomeOf(key)
            if (Option.isSome(already)) return already.value
            if (mode === 'compensate') return yield* new RunSuspended()
            yield* boundary
            const now = yield* Clock.currentTimeMillis
            // A deadline that already passed (a replay after a long restart, a timer of 0) settles without parking.
            if (spec.until !== null && spec.until <= now) {
              const outcome: WaitOutcome = spec.kind === 'timer' ? { _tag: 'Fired', at: now } : { _tag: 'TimedOut', at: now }
              yield* commitOutcome(key, outcome)
              return outcome
            }
            yield* journal.recordWait({ runId, key, kind: spec.kind, until: spec.until, event: spec.event })
            yield* transition({ type: 'waitRequested', key, kind: spec.kind, until: spec.until, event: spec.event, reason: spec.reason ?? null })
            if (spec.until !== null) yield* PubSub.publish(options.timers, undefined)
            // An event delivered before the wait was persisted is applied here instead of being lost.
            yield* drain
            const decided = yield* outcomeOf(key)
            if (Option.isSome(decided)) return decided.value
            return yield* new RunSuspended()
          }),
        nextChildKey: Effect.sync(() => `child:${++children}`),
        child: spec => withKernel(ensureChild({ parent: row, childRunId: spec.childRunId, kind: spec.kind, input: spec.input })),
        awaitChild: childRunId =>
          Effect.gen(function* () {
            // A fresh key per wait: the child may park again after a retry, and each wait takes one wake.
            const key = `child-wait:${childRunId.slice(runId.length + 1)}:${WallClock.randomId().slice(0, 8)}`
            const event = childEvent(childRunId)
            yield* journal.recordWait({ runId, key, kind: 'child', until: null, event })
            yield* transition({ type: 'waitRequested', key, kind: 'child', until: null, event, reason: null })
            // The child may have settled between the parent's look and the parked wait: wake now instead of never.
            const child = yield* journal.loadRun(childRunId)
            if (Option.isSome(child) && RunStates.isTerminal(RunLifecycle.read(child.value.snapshot).state))
              yield* journal.recordSignal({ runId, signalId: `wake:${key}`, kind: 'wake', payload: { key, by: childParticipant, reason: 'child' } })
            yield* drain
            if (view().state === 'running') return
            return yield* new RunSuspended()
          }),
        compensateChild: childRunId => withKernel(compensateRun(childRunId, { rePin: false })),
      }
    }

    return { view, transition, drain, scope }
  }

  /**
   * Collects the plugins a forward drive calls into, and stores them before each activity commits, so every committed
   * step's plugins are on the row by the time recovery reads it. A run that never recorded any (from before the column)
   * keeps none: what its earlier steps called is unknown, so recovery keeps counting every plugin it pinned.
   */
  const trackDependencies = (row: RunRow) => {
    if (row.depends_on === null) return undefined
    const plugins = new Set(row.depends_on)
    let stored = plugins.size
    return {
      observe: (plan: PlanExplanation) => {
        for (const plugin of pluginsOf(plan)) plugins.add(plugin)
      },
      record: Effect.suspend(() => {
        const size = plugins.size
        if (size === stored) return Effect.void
        return journal.recordDependencies({ runId: row.run_id, plugins: [...plugins].sort() }).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              stored = size
            }),
          ),
        )
      }),
    }
  }

  /** Runs on the run's pin (the kernel refused with PlanDrift otherwise); every nested call inherits the pin. */
  const drive = (input: typeof runsDrive.input.Type) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const row = yield* load(input.runId)
      const cursor = makeCursor(row, input.epoch, kernel)
      if (input.mode === 'compensate') return yield* runCompensations(row, input.epoch, cursor)
      const fail = (reason: string) => Effect.as(cursor.transition({ type: 'fail', reason }), Option.none<typeof Schema.Json.Type>())
      const dependencies = trackDependencies(row)
      const scope = cursor.scope()
      const tracked: RunScopeShape =
        dependencies === undefined
          ? scope
          : {
              ...scope,
              commit: (name, idempotencyKey, result, compensable) =>
                Effect.andThen(dependencies.record, scope.commit(name, idempotencyKey, result, compensable)),
            }
      const body = kernel.invoke(runsBody, { runId: row.run_id, kind: row.kind, input: row.input }).pipe(
        Effect.provideService(CurrentRunScope, tracked),
        Effect.provideService(PlanObserver, dependencies?.observe),
        Effect.map(Option.some),
        Effect.catchTags({
          RunSuspended: () => Effect.succeedNone,
          RunBodyFailed: error => fail(error.message),
          ResolutionError: error =>
            fail(error.kind === 'MissingImpl' ? `no plugin registers run kind ${row.kind}; install it, then runs.retry` : `${error._tag}: ${error.message}`),
          OperationDenied: error => fail(`${error._tag}: ${error.reason}`),
          ApprovalRequired: error => fail(`${error._tag}: ${error.reason}`),
          InvalidInput: error => fail(`${error._tag}: ${error.message}`),
        }),
        Effect.map(result => ({ _tag: 'Body' as const, result })),
        Effect.ensuring(
          dependencies === undefined
            ? Effect.void
            : Effect.catch(dependencies.record, error => Effect.logWarning(`run ${row.run_id} could not record the plugins it depends on`, error)),
        ),
      )
      // A hung activity without a timeout of its own still ends: the race interrupts the body at the deadline.
      const deadline = row.deadline_at
      const outcome =
        deadline === null
          ? yield* body
          : yield* Effect.raceFirst(
              body,
              Effect.flatMap(Clock.currentTimeMillis, now =>
                Effect.as(Effect.sleep(Duration.millis(Math.max(0, deadline - now))), { _tag: 'TimedOut' as const }),
              ),
            )
      if (outcome._tag === 'TimedOut') {
        yield* journal.recordSignal({
          runId: row.run_id,
          signalId: 'cancel',
          kind: 'cancel',
          payload: { key: null, by: timerParticipant.id, as: 'timeout', reason: timeoutReason(row.timeout_millis) },
        })
        yield* cursor.drain
        return {}
      }
      const result = outcome.result
      if (Option.isNone(result)) return {}
      yield* cursor.drain
      if (cursor.view().state === 'running') yield* cursor.transition({ type: 'finish' }, result.value)

      return {}
    }).pipe(Effect.withSpan('run drive', { attributes: { runId: input.runId, epoch: input.epoch, mode: input.mode ?? 'forward' } }))

  /**
   * The saga: replays the body in compensate mode (committed activities register their undo, the first step that never
   * committed ends the replay), then runs the undos newest first. Each is journaled as `compensate:<name>`, so a repeat
   * or a restart continues where the last one stopped; a failing undo stops the saga as `failed`.
   */
  const runCompensations = (row: RunRow, epoch: number, cursor: ReturnType<typeof makeCursor>) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const runId = row.run_id
      const collected: Array<Compensation> = []
      const replay = yield* kernel.invoke(runsBody, { runId, kind: row.kind, input: row.input }).pipe(
        Effect.provideService(CurrentRunScope, cursor.scope('compensate', collected)),
        Effect.as(Option.none<string>()),
        Effect.catchTags({
          RunSuspended: () => Effect.succeedNone,
          RunBodyFailed: () => Effect.succeedNone,
          ResolutionError: error => Effect.succeedSome(`${error._tag}: ${error.message}`),
          OperationDenied: error => Effect.succeedSome(`${error._tag}: ${error.reason}`),
          ApprovalRequired: error => Effect.succeedSome(`${error._tag}: ${error.reason}`),
          InvalidInput: error => Effect.succeedSome(`${error._tag}: ${error.message}`),
        }),
      )
      if (Option.isSome(replay)) {
        yield* journal.setCompensation({ runId, epoch, state: 'failed', steps: 0, error: `the saga replay failed: ${replay.value}` })
        return {}
      }
      const steps = [...collected].reverse()
      yield* journal.setCompensation({ runId, epoch, state: 'running', steps: steps.length, error: null })
      for (const step of steps) {
        const name = compensationName(step.name)
        if (Option.isSome(yield* journal.findActivity(runId, name))) continue
        const idempotencyKey = `${runId}/${name}`
        yield* journal.appendEvent(runId, { _tag: 'Activity', name, idempotencyKey, status: 'started', error: null, attempt: 1 })
        const exit = yield* Effect.exit(step.effect.pipe(Effect.withSpan('run compensate', { attributes: { runId, name: step.name } })))
        if (exit._tag === 'Failure') {
          const error = `${name}: ${describe(Cause.squash(exit.cause))}`
          yield* journal.appendEvent(runId, { _tag: 'Activity', name, idempotencyKey, status: 'failed', error, attempt: 1 })
          yield* journal.setCompensation({ runId, epoch, state: 'failed', steps: steps.length, error })
          return {}
        }
        yield* journal.commitActivity({ runId, epoch, name, idempotencyKey, result: compensationResult })
      }
      yield* journal.setCompensation({ runId, epoch, state: 'done', steps: steps.length, error: null })

      return {}
    })

  /**
   * After a run settled in a drive: a cancelled run cancels its live children, and a failed or cancelled run whose
   * committed activities declared compensations starts its saga when its kind's `compensateOn` includes that state.
   */
  const afterSettled = (row: RunRow, epoch: number, pin: PinRef) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const state = RunLifecycle.read(row.snapshot).state
      if (state === 'cancelled') yield* cancelChildren(row.run_id)
      if ((state !== 'failed' && state !== 'cancelled') || row.compensation !== null) return
      if ((yield* journal.compensableCount(row.run_id)) === 0) return
      const kinds = yield* kernel.invoke(runsKinds, {}, { pin })
      const compensateOn = kinds.find(entry => entry.kind === row.kind)?.compensateOn ?? defaultCompensateOn
      if (!compensateOn.includes(state)) return
      yield* journal.setCompensation({ runId: row.run_id, epoch, state: 'pending', steps: 0, error: null })
      yield* kernel.invoke(runsDrive, { runId: row.run_id, epoch, mode: 'compensate' }, { pin })
    })

  /** A child that cannot be cancelled now is logged, not fatal: the parent is cancelled either way. */
  const cancelChildren = (parentRunId: string): Effect.Effect<void, JournalError, Kernel> =>
    Effect.gen(function* () {
      const children = yield* journal.children(parentRunId)
      yield* Effect.forEach(
        children.filter(child => !RunStates.isTerminal(RunLifecycle.read(child.snapshot).state)),
        child =>
          Effect.andThen(
            journal.recordSignal({
              runId: child.run_id,
              signalId: 'cancel',
              kind: 'cancel',
              payload: { key: null, by: childParticipant, as: 'parent', reason: `parent ${parentRunId} was cancelled` },
            }),
            Effect.catchCause(cancelChild(child.run_id), cause =>
              Effect.logWarning(`child ${child.run_id} of cancelled run ${parentRunId} was not cancelled yet; cancel it with runs.cancel`, cause),
            ),
          ),
        { discard: true },
      )
    })

  /** A child left `running` by an interrupted inline drive has no driver: take it over if no live driver holds it. */
  const cancelChild = (runId: string): Effect.Effect<RunSummary, EngineError, Kernel> =>
    Effect.gen(function* () {
      const row = yield* load(runId)
      if (RunLifecycle.read(row.snapshot).state !== 'running') return yield* kick(runId)
      const foreign = row.owner !== null && row.owner !== owner && (row.lease_until ?? 0) > (yield* Clock.currentTimeMillis)
      if (foreign) return summary(row)
      const taken = yield* exclusiveIfFree(runId, advance(runId, { rePin: false, steal: true }))

      return Option.getOrElse(taken, () => summary(row))
    })

  /**
   * The child of `parent` named `childRunId`: created once on the parent's pin and thread, then driven (inline, under
   * its own lock) until it settles or parks. A child another fiber drives is reported as it stands.
   */
  const ensureChild = (spec: {
    readonly parent: RunRow
    readonly childRunId: string
    readonly kind: string
    readonly input: typeof Schema.Json.Type
  }): Effect.Effect<ChildStatus, JournalError | OperationDenied | ChildRunFailed, Kernel> =>
    Effect.gen(function* () {
      // A child is a run of its own kind, so `runs.start`'s rule covers it: the caller must be granted what that kind
      // spends. Checked before the row exists, so a refused child writes nothing.
      const refusal = yield* options.startRefusal(spec.kind)
      if (refusal !== undefined) {
        const text = startRefusalText(`the child run ${spec.childRunId} of kind ${spec.kind}`, refusal)
        return yield* new OperationDenied({ operationId: runsStart.id, by: 'granted-kind', reason: text.reason, hint: text.hint })
      }
      const kernel = yield* Kernel
      const existing = yield* journal.loadRun(spec.childRunId)
      if (Option.isNone(existing)) {
        const initial = RunLifecycle.initial(spec.childRunId)
        // A child never inherits the parent's deadline: its kind's default timeout, its own timer.
        const kinds = yield* kernel.invoke(runsKinds, {}, { pin: pinOf(spec.parent) })
        const timeoutMillis = kinds.find(entry => entry.kind === spec.kind)?.timeoutMillis
        yield* exclusive(
          spec.childRunId,
          Effect.gen(function* () {
            const created = yield* journal.createRun({
              runId: spec.childRunId,
              kind: spec.kind,
              threadId: spec.parent.thread_id,
              input: spec.input,
              snapshot: initial.persisted,
              pin: pinOf(spec.parent),
              parentRunId: spec.parent.run_id,
              timeoutMillis,
              project: spec.parent.project,
              dependsOn: yield* kindDependencies(kernel, spec.kind),
            })
            if (created) yield* journal.appendEvent(spec.childRunId, lifecycleEvent(initial.view))
            if (created) yield* recordStart(spec.childRunId)
            if (created && timeoutMillis !== undefined) yield* PubSub.publish(options.timers, undefined)
          }),
        )
      }
      const run = yield* exclusiveAdvance(spec.childRunId, { rePin: false, steal: false })
      const row = yield* load(run.runId)
      const compensable = (yield* journal.compensableCount(row.run_id)) > 0

      const status: ChildStatus = { state: run.state, reason: run.reason, output: row.output, compensable }
      return status
    }).pipe(
      Effect.catch((error): Effect.Effect<ChildStatus, JournalError | OperationDenied | ChildRunFailed> =>
        error._tag === 'JournalError' || error._tag === 'OperationDenied' ? Effect.fail(error) : Effect.fail(childFailure(spec, error)),
      ),
      Effect.withSpan('run child drive', { attributes: { runId: spec.childRunId, kind: spec.kind } }),
    )

  const lockOf = (runId: string) => {
    const lock = locks.get(runId) ?? Semaphore.makeUnsafe(1)
    locks.set(runId, lock)
    return lock
  }

  /** One driver per run in this process; across processes the claim epoch fences a superseded driver. */
  const exclusive = <A, E, R>(runId: string, effect: Effect.Effect<A, E, R>) => Effect.suspend(() => lockOf(runId).withPermit(effect))

  /** `None` when a driver in this process holds the run: it is live, not stranded. */
  const exclusiveIfFree = <A, E, R>(runId: string, effect: Effect.Effect<A, E, R>) => Effect.suspend(() => lockOf(runId).withPermitsIfAvailable(1)(effect))

  const advanced = (run: RunSummary): Advanced => ({ _tag: 'Advanced', run })

  /** Read on the current plugins: a re-pinned run continues on them, so their declaration of the kind is the one that counts. */
  const repinsOnDrift = (kind: string) =>
    Effect.gen(function* () {
      const kinds = yield* (yield* Kernel).invoke(runsKinds, {})

      return kinds.find(entry => entry.kind === kind)?.repinOnDrift === true
    })

  /**
   * The one rule for a run whose pinned plugins changed, for recovery and an explicit resume or retry alike. Removed
   * plugins it never depended on are ignored (`Continue`); a removed dependency stops it (`Stop`: recovery fails it, an
   * explicit call refuses with PlanDrift), unless its kind declares `repinOnDrift` (`Repin`).
   */
  const driftDecision = (row: RunRow, drift: PlanDrift) =>
    Effect.gen(function* () {
      const removed = removedDependencies(row, drift.removed)
      if (removed.length === 0) return { _tag: 'Continue', removed } satisfies DriftDecision
      const repins = yield* repinsOnDrift(row.kind)

      return { _tag: repins ? 'Repin' : 'Stop', removed } satisfies DriftDecision
    })

  /**
   * Keeps the claim's lease live while this process drives; stops once a newer claim superseded it. A beat that fails
   * (another process held SQLite's write lock past the busy timeout) is retried at the next one: ending here let the
   * lease lapse under a live drive, and the next recovery took the run from it.
   */
  const heartbeat = (runId: string, epoch: number) =>
    Effect.gen(function* () {
      while (true) {
        yield* Effect.sleep(Duration.millis(heartbeatMillis))
        const beat = yield* journal
          .heartbeat({ runId, epoch, leaseMillis })
          .pipe(Effect.catchCause(cause => Effect.as(Effect.logWarning(`run ${runId} missed a lease heartbeat; retrying at the next one`, cause), true)))
        if (!beat) return
      }
    })

  /**
   * Claims the run, applies `event` and pending signals, then drives it if it is running. `steal: false` leaves a
   * `running` run alone: another driver (here or in another process) owns it and drains signals at its next boundary.
   * `respectLease` (recovery) answers `Leased` while another process's lease on it is live. `redrive` (recovery only)
   * counts this drive against the run's cap first, so a run that keeps dying across restarts cannot loop forever.
   */
  const advanceOrLeased = (
    runId: string,
    request: {
      readonly event?: 'resume' | 'retry' | 'reask'
      readonly rePin: boolean
      readonly steal: boolean
      readonly respectLease?: boolean
      readonly redrive?: boolean
    },
  ): Effect.Effect<Advanced, EngineError, Kernel> =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const row = yield* load(runId)
      const state = RunLifecycle.read(row.snapshot).state
      const handedOver = row.handed_over === 1
      if (request.event === 'retry' && state !== 'failed') return yield* conflict(runId, state, `run ${runId} is ${state}; only a failed run can be retried`)
      if (request.event === 'retry' && row.compensation !== null)
        return yield* conflict(runId, state, `run ${runId} was compensated (${row.compensation}); start a new run instead of retrying it`)
      if (RunLifecycle.isFinal(state) || (!request.steal && state === 'running')) return advanced(summary(row))
      // A run another process drives is not stranded, whatever its plan: checked before drift, then again by the claim.
      if (
        request.respectLease === true &&
        row.owner !== null &&
        row.owner !== owner &&
        row.lease_until !== null &&
        row.lease_until > (yield* Clock.currentTimeMillis)
      )
        return { _tag: 'Leased', owner: row.owner, until: row.lease_until } satisfies Advanced
      // A drifted pin goes through `driftDecision`, the same for every caller. An explicit resume or retry it stops fails
      // before it changes anything; recovery cannot ask anyone: the
      // generation a stranded run pinned lives only in the process that started it, so after a restart onto a new build
      // (the same plugins, a changed operation surface) it continues on this process's plugins, and with a pinned plugin
      // gone it fails below, saying how to run it again. Reporting the drift alone left the run `running` with no driver
      // for good (2026-12-15 17:17, a handover from 479686af to 63fd1e25). A kick checks too: claiming first applied the
      // wake, then the drive refused the pin, and the run sat `running` with no driver (2026-12-16 02:36). A run pinned
      // to this process's current generation cannot drift, so it skips the check.
      const drift =
        !request.rePin && row.pin_identity !== (yield* kernel.generation).identity
          ? yield* kernel.invoke(runsKinds, {}, { pin: pinOf(row) }).pipe(
              Effect.as(Option.none<PlanDrift>()),
              Effect.catchTag('PlanDrift', drifted => Effect.succeed(Option.some(drifted))),
            )
          : Option.none<PlanDrift>()
      const decision = Option.isSome(drift) ? Option.some(yield* driftDecision(row, drift.value)) : Option.none<DriftDecision>()
      const lostDependencies = Option.isSome(decision) && decision.value._tag === 'Stop' ? decision.value.removed : []
      if (lostDependencies.length > 0 && request.redrive !== true && Option.isSome(drift)) return yield* Effect.fail(drift.value)
      const rePin = request.rePin || Option.isSome(drift)
      const claimed = yield* journal.claim({ runId, owner, leaseMillis, respectLease: request.respectLease === true })
      if (Option.isNone(claimed)) return { _tag: 'Leased', owner: row.owner ?? 'unknown', until: row.lease_until ?? 0 } satisfies Advanced
      const epoch = claimed.value
      // Interrupted or done, the drive gives the run up at once; only a crash leaves the lease to lapse.
      yield* Effect.addFinalizer(() => Effect.ignore(journal.releaseLease({ runId, epoch })))
      yield* Effect.forkScoped(heartbeat(runId, epoch))
      const cursor = makeCursor(row, epoch, kernel)
      // A parked pass woken while a newer pass of its key is driven yields to it: driving both would break the
      // one-pass-per-key rule (and the unique index), so the older one ends cancelled, with the newer one named.
      if (row.exclusive_key !== null && !RunLifecycle.isFinal(cursor.view().state)) {
        const holder = yield* journal.liveExclusive(row.exclusive_key)
        if (Option.isSome(holder) && holder.value !== runId) {
          yield* cursor.transition({ type: 'cancel', reason: `superseded by ${holder.value}, a newer run of ${row.exclusive_key}`, stoppedBy: null })
          const yielded = yield* load(runId)
          yield* afterSettled(yielded, epoch, pinOf(row))
          yield* settlePin(yielded)
          return advanced(summary(yielded))
        }
      }
      if (lostDependencies.length > 0) {
        if (cursor.view().state === 'queued') yield* cursor.transition({ type: 'start' })
        yield* cursor.transition({ type: 'fail', reason: pluginsGoneReason({ runId, removed: lostDependencies }) })
        const stopped = yield* load(runId)
        yield* afterSettled(stopped, epoch, pinOf(row))
        yield* settlePin(stopped)
        return { _tag: 'Capped', run: summary(stopped) } satisfies Advanced
      }
      if (Option.isSome(decision) && decision.value._tag === 'Repin')
        yield* Effect.logInfo(`run ${runId} re-pinned on this server's plugins: its kind ${row.kind} declares repinOnDrift`).pipe(
          Effect.annotateLogs({ event: 'runs.recover.repinned', runId, kind: row.kind, removed: decision.value.removed.join(', ') }),
        )
      else if (Option.isSome(drift)) yield* Effect.logInfo(`run ${runId} continues on this server's plugins: the generation it pinned is not loaded here`)
      // A recovery drive counts against the run's cap before it does any work: past it the run fails here, with the
      // reason `runs.get` shows and the command that starts it again, instead of being driven on every restart.
      if (request.redrive === true && !handedOver) {
        const redrives = yield* journal.countRedrive({ runId, epoch })
        if (redrives > maxRedrives) {
          // A stranded run is `queued` or `running`; from `queued` the machine needs `start` before it can `fail`.
          if (cursor.view().state === 'queued') yield* cursor.transition({ type: 'start' })
          yield* cursor.transition({ type: 'fail', reason: redriveCapReason({ runId, redrives, maxRedrives }) })
          const capped = yield* load(runId)
          yield* afterSettled(capped, epoch, pinOf(row))
          yield* settlePin(capped)
          return { _tag: 'Capped', run: summary(capped) } satisfies Advanced
        }
      }
      // A live wait whose drive is gone: an answer recorded meanwhile is applied first, so the new drive reads it; an
      // unanswered one runs again, and its body asks again (its owner re-attaches to what asked, or settles the turn).
      if (request.event === 'reask') {
        yield* cursor.drain
        if (cursor.view().state === 'waitingApproval' && cursor.view().pendingApproval?.live === true) yield* cursor.transition({ type: 'reask' })
      } else if (request.event !== undefined) yield* cursor.transition({ type: request.event })
      // A retry restarts the clock: the deadline moves to now + the stored timeout instead of being overdue at once.
      if (request.event === 'retry') {
        yield* journal.rearmDeadline({ runId, epoch })
        yield* PubSub.publish(options.timers, undefined)
      }
      // A retried parent retries its failed children first; the body then finds them completed or parked again.
      if (request.event === 'retry') {
        const failedChildren = (yield* journal.children(runId)).filter(child => RunLifecycle.read(child.snapshot).state === 'failed')
        yield* Effect.forEach(failedChildren, child => exclusiveAdvance(child.run_id, { event: 'retry', rePin: request.rePin, steal: true }), { discard: true })
      }
      yield* cursor.drain
      if (cursor.view().state === 'queued') yield* cursor.transition({ type: 'start' })
      const pin = rePin ? yield* Effect.acquireRelease(kernel.pin, held => held.release) : pinOf(row)
      const pinRef = { identity: pin.identity, plugins: pin.plugins }
      // A parked run takes the new pin too: its approval is refused on drifted plugins, so rePin is how it moves.
      if (pin.identity !== row.pin_identity) yield* journal.repin({ runId, epoch, pin })
      if (cursor.view().state === 'running') yield* Effect.raceFirst(kernel.invoke(runsDrive, { runId, epoch }, { pin: pinRef }), forceStopped(runId))
      const settled = yield* load(runId)
      // A newer claim took the run (a force stop, or a resume elsewhere): settling it is that claim's work.
      if (settled.epoch !== epoch) return advanced(summary(settled))
      yield* afterSettled(settled, epoch, pinRef)
      const after = yield* load(runId)
      yield* settlePin(after)

      return advanced(summary(after))
    }).pipe(Effect.scoped)

  /** Every caller but recovery takes the run regardless of leases: an explicit resume supersedes the old driver by epoch. */
  const advance = (
    runId: string,
    request: { readonly event?: 'resume' | 'retry' | 'reask'; readonly rePin: boolean; readonly steal: boolean },
  ): Effect.Effect<RunSummary, EngineError, Kernel> =>
    Effect.flatMap(advanceOrLeased(runId, request), result =>
      result._tag === 'Leased' ? Effect.die(`run ${runId} was leased although the lease was not respected`) : Effect.succeed(result.run),
    )

  /**
   * A run that settled wakes the parent waiting for it. Called after the run's lock is released, so the parent's drive
   * can take the child's lock again when its body looks at the child.
   */
  const notifyParent = (run: RunSummary): Effect.Effect<void, never, Kernel> =>
    run.parentRunId === undefined || !RunStates.isTerminal(run.state)
      ? Effect.void
      : Effect.gen(function* () {
          const waits = yield* journal.waitingFor({ event: childEvent(run.runId), runId: run.parentRunId })
          yield* Effect.forEach(waits, wait => wakeWait({ runId: wait.run_id, key: wait.key }, { by: childParticipant, reason: 'child' }), { discard: true })
        }).pipe(
          // runs.recover redelivers a lost wake (settledChildWaits), so a failure here only delays the parent.
          Effect.catchCause(cause =>
            Effect.logWarning(`run ${run.runId} settled but could not wake its parent ${run.parentRunId}; runs.recover retries it`, cause),
          ),
        )

  /** `advance` under the run's lock, then the parent learns about a child that settled. */
  const exclusiveAdvance = (runId: string, request: { readonly event?: 'resume' | 'retry' | 'reask'; readonly rePin: boolean; readonly steal: boolean }) =>
    Effect.tap(exclusive(runId, advance(runId, request)), notifyParent)

  /** Ends once a force stop took the run from this process's drive, which then stops instead of holding the run's lock. */
  const forceStopped = (runId: string) =>
    Effect.acquireUseRelease(
      Effect.tap(Deferred.make<void>(), stop => Effect.sync(() => options.drivers.forceStops.set(runId, stop))),
      Deferred.await,
      stop =>
        Effect.sync(() => {
          if (options.drivers.forceStops.get(runId) === stop) options.drivers.forceStops.delete(runId)
        }),
    )

  /**
   * `runs.cancel` with `force`: a running run whose drive never reaches an activity boundary (a hung turn) is claimed
   * past the drive's lease. The new epoch refuses the old drive's lease renewals and writes; a drive in this process is
   * ended at once. The recorded cancel is applied as on a driverless run. Anything but a running run takes `kick`.
   */
  const forceStop = (runId: string): Effect.Effect<RunSummary, EngineError, Kernel> =>
    Effect.gen(function* () {
      const row = yield* load(runId)
      if (RunLifecycle.read(row.snapshot).state !== 'running') return yield* kick(runId)
      const kernel = yield* Kernel
      const claimed = yield* journal.claim({ runId, owner, leaseMillis, respectLease: false })
      if (Option.isNone(claimed)) return yield* kick(runId)
      const epoch = claimed.value
      yield* Effect.addFinalizer(() => Effect.ignore(journal.releaseLease({ runId, epoch })))
      const drive = options.drivers.forceStops.get(runId)
      if (drive !== undefined) yield* Deferred.succeed(drive, undefined)
      const taken = yield* load(runId)
      const cursor = makeCursor(taken, epoch, kernel)
      yield* cursor.drain
      const settled = yield* load(runId)
      yield* afterSettled(settled, epoch, pinOf(taken))
      yield* settlePin(settled)

      return summary(yield* load(runId))
    }).pipe(Effect.scoped, Effect.tap(notifyParent), Effect.withSpan('run force stop', { attributes: { runId } }))

  /** After a signal: applies it at once to a parked run; a running run applies it at its next activity boundary. */
  const kick = (runId: string): Effect.Effect<RunSummary, EngineError, Kernel> =>
    Effect.gen(function* () {
      const row = yield* load(runId)
      const view = RunLifecycle.read(row.snapshot)
      if (RunLifecycle.isFinal(view.state)) return summary(row)
      if (view.state === 'running') {
        // A live drive applies the signal at its next activity boundary; a run whose drive is gone has none, so the
        // signal is applied here or a cancel would be recorded and never seen.
        if (row.lease_until !== null && row.lease_until > (yield* Clock.currentTimeMillis)) {
          yield* PubSub.publish(wake, undefined)
          return summary(row)
        }
        return Option.getOrElse(yield* settleDriverless(runId), () => summary(row))
      }
      if (view.state === 'waitingApproval' && view.pendingApproval?.live === true) {
        // The drive that asked still holds the run and reads the answer itself: driving it again would start a second
        // body beside it. Only a wait whose driver is gone is settled here.
        if (row.lease_until !== null && row.lease_until > (yield* Clock.currentTimeMillis)) {
          yield* PubSub.publish(wake, undefined)
          return summary(row)
        }
        return yield* exclusiveAdvance(runId, { event: 'reask', rePin: false, steal: false })
      }
      return yield* exclusiveAdvance(runId, { rePin: false, steal: false })
    })

  /**
   * A `running` run no drive holds (its process ended): claims it if no live lease or driver here has it, and applies
   * its pending signals without driving the body, so a cancel settles it. `None` when a live driver holds it.
   */
  const settleDriverless = (runId: string) =>
    exclusiveIfFree(
      runId,
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const claimed = yield* journal.claim({ runId, owner, leaseMillis, respectLease: true })
        if (Option.isNone(claimed)) return Option.none<RunSummary>()
        const epoch = claimed.value
        yield* Effect.addFinalizer(() => Effect.ignore(journal.releaseLease({ runId, epoch })))
        const row = yield* load(runId)
        const cursor = makeCursor(row, epoch, kernel)
        yield* cursor.drain
        const settled = yield* load(runId)
        yield* afterSettled(settled, epoch, pinOf(row))
        yield* settlePin(settled)

        return Option.some(summary(yield* load(runId)))
      }).pipe(Effect.scoped),
    ).pipe(
      Effect.map(Option.flatten),
      Effect.tap(run => (Option.isSome(run) ? notifyParent(run.value) : Effect.void)),
    )

  /**
   * `runs.compensate`: claims a failed, cancelled or completed run and runs its saga (again, when one failed). A saga
   * that is done returns at once. `respectLease` (recovery) leaves a run another live process drives.
   */
  const compensateRun = (
    runId: string,
    request: { readonly rePin: boolean; readonly respectLease?: boolean },
  ): Effect.Effect<RunSummary, EngineError, Kernel> =>
    exclusive(
      runId,
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const row = yield* load(runId)
        const state = RunLifecycle.read(row.snapshot).state
        if (!RunStates.isTerminal(state)) return yield* conflict(runId, state, `run ${runId} is ${state}; cancel it with runs.cancel before compensating it`)
        if (row.compensation === 'done') return summary(row)
        if (!request.rePin) yield* kernel.invoke(runsKinds, {}, { pin: pinOf(row) })
        const claimed = yield* journal.claim({ runId, owner, leaseMillis, respectLease: request.respectLease === true })
        if (Option.isNone(claimed)) return summary(row)
        const epoch = claimed.value
        yield* Effect.addFinalizer(() => Effect.ignore(journal.releaseLease({ runId, epoch })))
        yield* Effect.forkScoped(heartbeat(runId, epoch))
        const pin = request.rePin ? yield* Effect.acquireRelease(kernel.pin, held => held.release) : pinOf(row)
        if (pin.identity !== row.pin_identity) yield* journal.repin({ runId, epoch, pin })
        if (row.compensation === null) yield* journal.setCompensation({ runId, epoch, state: 'pending', steps: 0, error: null })
        yield* kernel.invoke(runsDrive, { runId, epoch, mode: 'compensate' }, { pin: { identity: pin.identity, plugins: pin.plugins } })

        return summary(yield* load(runId))
      }).pipe(Effect.scoped),
    ).pipe(Effect.withSpan('run compensate', { attributes: { runId } }))

  /**
   * `runs.skip`: records the replacement value for the failed activity and retries the run; the body validates it with
   * the activity's output Schema when it gets there. A rejected value leaves the run failed and answers SkipRejected.
   */
  const skip = (input: typeof runsSkip.input.Type) =>
    Effect.gen(function* () {
      const run = yield* exclusive(
        input.runId,
        Effect.gen(function* () {
          const row = yield* load(input.runId)
          const state = RunLifecycle.read(row.snapshot).state
          if (state !== 'failed') return yield* conflict(input.runId, state, `run ${input.runId} is ${state}; only an activity of a failed run can be skipped`)
          const events = yield* journal.runEvents(input.runId)
          const last = events.findLast(entry => entry.body._tag === 'Activity' && entry.body.name === input.activity)
          const committed = yield* journal.findActivity(input.runId, input.activity)
          if (last === undefined || last.body._tag !== 'Activity' || last.body.status !== 'failed' || Option.isSome(committed))
            return yield* conflict(input.runId, state, `activity ${input.activity} of run ${input.runId} did not fail; runs.timeline lists its failed activity`)
          yield* journal.recordSignal({
            runId: input.runId,
            signalId: `skip:${input.activity}:${WallClock.randomId()}`,
            kind: 'skip',
            payload: { key: input.activity, by: yield* caller, data: input.value },
          })
          return yield* advance(input.runId, { event: 'retry', rePin: input.rePin ?? false, steal: true })
        }),
      )
      yield* notifyParent(run)
      const marker = `runs.skip value for ${input.activity}`
      if (run.state === 'failed' && run.reason !== null && run.reason.includes(marker))
        return yield* new SkipRejected({ runId: input.runId, activity: input.activity, message: run.reason })

      return run
    }).pipe(Effect.withSpan('run skip', { attributes: { runId: input.runId, activity: input.activity } }))

  const childrenOf = (runId: string) =>
    Effect.gen(function* () {
      yield* load(runId)
      const tree: Array<RunTreeEntry> = []
      const visit = (parent: string, depth: number): Effect.Effect<void, JournalError> =>
        Effect.gen(function* () {
          if (depth > 8) return
          // Depth first in creation order: each child is listed before its own children.
          yield* Effect.forEach(
            yield* journal.children(parent),
            child =>
              Effect.andThen(
                Effect.sync(() => tree.push({ ...summary(child), depth })),
                visit(child.run_id, depth + 1),
              ),
            { discard: true },
          )
        })
      yield* visit(runId, 1)

      return tree
    })

  const timeline = (runId: string) =>
    Effect.gen(function* () {
      const row = yield* load(runId)
      const [events, waits, signals, children] = yield* Effect.all([
        journal.runEvents(runId),
        journal.runWaits(runId),
        journal.runSignals(runId),
        journal.children(runId),
      ])

      return buildTimeline({ run: summary(row), events, waits, signals, children: children.map(summary), now: yield* Clock.currentTimeMillis })
    })

  const caller = Effect.map(Effect.service(CurrentInvocation), invocation => invocation.participant.id)

  /** The caller of a cancel or pause, as the run records who stopped it: the participant, and the surface it came from. */
  const stopper = Effect.map(Effect.service(CurrentInvocation), invocation => {
    const record: StoppedByRecord = {
      by: invocation.participant.id,
      as: invocation.participant.kind === 'human' ? ('person' as const) : invocation.participant.kind === 'agent' ? ('agent' as const) : ('service' as const),
    }
    return invocation.channel === undefined ? record : { ...record, via: invocation.channel }
  })

  /**
   * The answer a wait already recorded, if any: the journaled decision a loser reads back. `key` names the wait when the
   * caller gave one; without it the run's latest approval wait (`approvalRequests`) is the one an answer can land on.
   */
  const answerDecision = (runId: string, key: string | undefined, request: number) =>
    Effect.map(journal.answerSignals(runId), rows => {
      const match = rows.findLast(row => (key === undefined ? row.signal_id.endsWith(`:${request}`) : row.payload.key === key))
      return match === undefined
        ? null
        : { kind: match.kind === 'reject' ? ('reject' as const) : ('approve' as const), by: match.payload.by, at: match.received_at }
    })

  /**
   * Approve and reject target the pending wait; one signal id names the wait for both kinds (`answer:<key>:<n>`), so the
   * first answer wins and every later one is idempotent on the approval (D6) and reports the winning decision.
   */
  const answer = (input: {
    readonly runId: string
    readonly approval?: string | undefined
    readonly kind: 'approve' | 'reject'
    readonly reason?: string
    readonly remember?: ApprovalRemember | undefined
  }) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const row = yield* load(input.runId)
      const view = RunLifecycle.read(row.snapshot)
      const key = input.approval ?? view.pendingApproval?.key
      const pending = view.state === 'waitingApproval' && key !== undefined && view.pendingApproval?.key === key
      if (!pending) {
        const decided = yield* answerDecision(input.runId, key, view.approvalRequests)
        const settled = key !== undefined && Option.isSome(yield* journal.findActivity(input.runId, key))
        if (decided !== null) return { recorded: false, run: summary(row), decision: decided }
        if (settled || RunLifecycle.isFinal(view.state) || view.state === 'failed') return { recorded: false, run: summary(row), decision: null }
        return yield* conflict(
          input.runId,
          view.state,
          `run ${input.runId} is not waiting for approval ${key ?? '(none)'}; read the pending approval with runs.get`,
        )
      }
      // An approval resumes the run on its pinned plugins. A terminal whose plugin files differ (another shell, another
      // env) would record the signal and then fail mid-drive, leaving a live-looking run nobody drives: check first, so a
      // refusal changes nothing and names where to approve it.
      const pinned = yield* Effect.result(kernel.invoke(runsKinds, {}, { pin: pinOf(row) }))
      if (pinned._tag === 'Failure' && pinned.failure._tag === 'PlanDrift')
        return yield* new RunStateConflict({
          runId: input.runId,
          state: view.state,
          message: `run ${input.runId} was started on different plugins in another process, so this one cannot resume it (expected ${pinned.failure.expected}, found ${pinned.failure.actual})`,
          hint: 'Approve it in the terminal that started it (its /approve, or a shell with the same environment and plugin files), or cancel it there with `notre runs cancel <id>`; nothing was changed here.',
        })
      if (pinned._tag === 'Failure') return yield* pinned.failure
      const by = yield* caller
      const answered = input.reason === undefined ? { key, by } : { key, by, reason: input.reason }
      const payload = input.remember === undefined ? answered : { ...answered, remember: input.remember }
      const recorded = yield* journal.recordSignal({
        runId: input.runId,
        signalId: `answer:${key}:${view.approvalRequests}`,
        kind: input.kind,
        payload,
      })
      if (recorded) return { recorded, run: yield* kick(input.runId), decision: { kind: input.kind, by, at: yield* Clock.currentTimeMillis } }
      const decision = yield* answerDecision(input.runId, key, view.approvalRequests)

      return { recorded, run: yield* kick(input.runId), decision }
    })

  /**
   * Multiplayer M6: an approval binds to the request the person read. A wait that now asks for another call (its digest
   * differs) refuses the approval before anything is recorded; no digest, or a wait with no request, binds nothing.
   */
  const boundTo = (runId: string, request: string | undefined) =>
    Effect.gen(function* () {
      if (request === undefined) return
      const asked = RunLifecycle.read((yield* load(runId)).snapshot).pendingApproval
      if (asked?.request === undefined || asked.request.digest === request) return
      return yield* new ApprovalChanged({
        runId,
        approval: asked.key,
        message: `the ${asked.request.tool} call run ${runId} waits on changed since you read it, so this approval was not recorded`,
      })
    })

  const watch = (input: { readonly runId?: string; readonly after?: number; readonly fromNow?: boolean }) =>
    Stream.unwrap(
      Effect.gen(function* () {
        // Subscribe before the first read, so an event committed in between still wakes the watcher.
        const subscription = yield* PubSub.subscribe(wake)
        const page = (after: number) =>
          Effect.gen(function* () {
            const rows = yield* journal.events({ runId: input.runId, after, limit: 256 })
            const last = rows.at(-1)
            if (last !== undefined) {
              const events = rows.map(row => ({ cursor: row.seq, runId: row.run_id, at: row.at, event: row.body }))
              return [events, Option.some(last.seq)] as const
            }
            // Writes from this process wake at once; writes from other processes are picked up by the poll.
            yield* Effect.raceFirst(PubSub.take(subscription), Effect.sleep(pollInterval))

            return [[], Option.some(after)] as const
          })
        const start = input.after ?? (input.fromNow === true ? yield* journal.latestSeq : 0)

        return Stream.paginate(start, page)
      }),
    )

  /**
   * Resumes `listed` only if nothing touched it since it was listed: no driver in this process holds it, and its claim
   * epoch and state are unchanged (a run started or driven here since then is live, not stranded).
   */
  const resumeStranded = (listed: RunRow) =>
    Effect.map(
      exclusiveIfFree(
        listed.run_id,
        Effect.gen(function* () {
          const row = yield* load(listed.run_id)

          const state = RunLifecycle.read(row.snapshot).state
          if (row.epoch !== listed.epoch || (state !== 'queued' && state !== 'running')) return Option.none<Advanced>()
          return Option.some(yield* advanceOrLeased(listed.run_id, { event: 'resume', rePin: false, steal: true, respectLease: true, redrive: true }))
        }),
      ),
      Option.flatten,
    ).pipe(
      // A redriven or a capped run both reach their parent: one moves it on, the other settles it as failed.
      Effect.tap(result => (Option.isSome(result) && result.value._tag !== 'Leased' ? notifyParent(result.value.run) : Effect.void)),
    )

  /**
   * A run that settled but whose saga was never decided: it is `failed` or `cancelled`, has a committed compensable
   * step and still no compensation state, so the saga pass never looks at it. Claim it like a drive would and let
   * `afterSettled` decide it, on the run's own pin.
   */
  const decideSaga = (runId: string) =>
    Effect.map(
      exclusiveIfFree(
        runId,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const row = yield* load(runId)
          const state = RunLifecycle.read(row.snapshot).state
          if (row.compensation !== null || (state !== 'failed' && state !== 'cancelled')) return Option.none<Advanced>()
          const kinds = yield* kernel.invoke(runsKinds, {}, { pin: pinOf(row) })
          const compensateOn = kinds.find(entry => entry.kind === row.kind)?.compensateOn ?? defaultCompensateOn
          if (!compensateOn.includes(state)) return Option.none<Advanced>()
          const claimed = yield* journal.claim({ runId, owner, leaseMillis, respectLease: true })
          if (Option.isNone(claimed)) return Option.none<Advanced>()
          const epoch = claimed.value
          yield* Effect.addFinalizer(() => Effect.ignore(journal.releaseLease({ runId, epoch })))
          yield* afterSettled(row, epoch, pinOf(row))

          return Option.some(advanced(summary(yield* load(runId))))
        }).pipe(Effect.scoped),
      ),
      Option.flatten,
    )

  /**
   * A parked run whose signal was recorded but never applied: a crash between the two (`B4`) leaves it there, and no
   * list calls it stranded. Driving it applies the signal, exactly like the kick that never ran.
   */
  const driveParked = (listed: RunRow) =>
    exclusiveIfFree(listed.run_id, advanceOrLeased(listed.run_id, { rePin: false, steal: false, respectLease: true })).pipe(
      Effect.tap(result => (Option.isSome(result) && result.value._tag === 'Advanced' ? notifyParent(result.value.run) : Effect.void)),
    )

  /**
   * How one listed run's recovery went, as `runs.recover` reports it. A run past its redrive cap is reported under
   * `failed`, with the reason it now carries: recovery could not resume it, and only a person can start it again.
   */
  const recoveredAs = (runId: string) => (listed: Option.Option<Advanced>) =>
    Option.match(listed, {
      onNone: () => ({ _tag: 'live' as const }),
      onSome: (result: Advanced) =>
        result._tag === 'Advanced'
          ? { _tag: 'resumed' as const, run: result.run }
          : result._tag === 'Capped'
            ? { _tag: 'failed' as const, failure: { runId, error: result.run.reason ?? 'redrive cap reached' } }
            : { _tag: 'leased' as const, lease: { runId, owner: result.owner, until: result.until } },
    })

  /** A recovery that failed: drift keeps its own tag (the caller can re-pin), anything else is a failure. */
  const failedAs = (runId: string) => (error: EngineError) =>
    Effect.succeed(
      error._tag === 'PlanDrift'
        ? { _tag: 'drifted' as const, drift: { runId, added: error.added, removed: error.removed } }
        : { _tag: 'failed' as const, failure: { runId, error: `${error._tag}: ${error.message}` } },
    )

  /** A run recovery could resume: the states a legacy run parks or runs in. A settled one is left to its project silently. */
  const resumableState = new Set(['queued', 'running', 'waiting', 'waitingApproval', 'paused'])

  /**
   * The window recovery works in: the invocation's project scope, and the runs from before `runs.project` existed that
   * this project adopts through their thread. A runtime with no project scope recovers every run, as before; a legacy
   * run whose thread belongs elsewhere is reported parked instead of being resumed here.
   */

  /** A wire failure's own tag: an operation's typed error sits encoded inside `OperationFailed`. */
  const TaggedFailure = Schema.Struct({ _tag: Schema.String })
  const taggedFailure = Schema.decodeUnknownOption(TaggedFailure)
  const ThreadProject = Schema.Struct({ project: Schema.NullOr(Schema.String) })
  /** The project a thread records, from the encoded answer of `threads.get`; `undefined` when the answer is not one. */
  const threadProjectOf = (value: Schema.Json): string | null | undefined =>
    Option.getOrUndefined(Option.map(Schema.decodeUnknownOption(ThreadProject)(value), decoded => decoded.project))

  const failureTagOf = (failure: { readonly _tag: string; readonly error?: unknown }): string =>
    failure._tag === 'OperationFailed'
      ? Option.getOrElse(
          Option.map(taggedFailure(failure.error), tagged => tagged._tag),
          () => failure._tag,
        )
      : failure._tag

  const recoveryScope: Effect.Effect<
    { readonly scope: ProjectScope | undefined; readonly parked: ReadonlyArray<RecoveryReport['parked'][number]> },
    JournalError,
    Kernel
  > = Effect.gen(function* () {
    const project = (yield* CurrentInvocation).scope.project
    if (project === undefined) return { scope: undefined, parked: [] }
    const legacy = yield* journal.legacyRuns
    if (legacy.length === 0) return { scope: { project, inherited: [] }, parked: [] }
    const kernel = yield* Kernel
    const resolved = yield* Effect.forEach(
      legacy,
      row =>
        Effect.gen(function* () {
          if (row.thread_id === null)
            return {
              row,
              adopted: undefined,
              parked: {
                runId: row.run_id,
                project: null,
                hint: `run ${row.run_id} records no project and no thread, so no project runtime adopts it: resume it with runs.resume from the runtime of its project`,
              },
            }
          // Read by id: `@notrecode/runs` may not import `@notrecode/threads` (a workspace cycle), and the encoded
          // failure keeps the operation's own tag inside `OperationFailed`.
          const thread = yield* Effect.result(kernel.invokeEncoded('threads.get', { thread: row.thread_id }))
          const threadProject = thread._tag === 'Failure' ? undefined : threadProjectOf(thread.success)

          if (thread._tag === 'Failure' || threadProject === undefined)
            return {
              row,
              adopted: undefined,
              parked: {
                runId: row.run_id,
                project: null,
                hint: `run ${row.run_id} records no project and its thread cannot be read (${
                  thread._tag === 'Failure' ? failureTagOf(thread.failure) : 'InvalidInput'
                }): install the threads plugin, or resume it with runs.resume from the runtime of its project`,
              },
            }
          if (threadProject === project) return { row, adopted: row.run_id, parked: undefined }
          return {
            row,
            adopted: undefined,
            parked:
              threadProject === null
                ? {
                    runId: row.run_id,
                    project: null,
                    hint: `run ${row.run_id} records no project and its thread records none: resume it with runs.resume from the runtime of its project`,
                  }
                : {
                    runId: row.run_id,
                    project: threadProject,
                    hint: `run ${row.run_id} belongs to ${threadProject}: that project's runtime resumes it`,
                  },
          }
        }),
      { concurrency: 4 },
    )

    return {
      scope: { project, inherited: resolved.flatMap(entry => (entry.adopted === undefined ? [] : [entry.adopted])) },
      parked: resolved.flatMap(entry => (entry.parked === undefined || !resumableState.has(entry.row.state) ? [] : [entry.parked])),
    }
  })

  const recover = (input: { readonly concurrency?: number }) =>
    Effect.acquireUseRelease(
      Effect.sync(() => options.drivers.recoveryPasses++),
      () => recoverPass(input),
      () => Effect.sync(() => options.drivers.recoveryPasses--),
    ).pipe(Effect.withSpan('runs recover'))

  const recoverPass = (input: { readonly concurrency?: number }) =>
    Effect.gen(function* () {
      const { scope, parked: parkedLegacy } = yield* recoveryScope
      const stranded = yield* journal.listRuns({ states: ['queued', 'running'], scope, limit: 1000 })
      const results = yield* Effect.forEach(
        stranded,
        row => resumeStranded(row).pipe(Effect.map(recoveredAs(row.run_id)), Effect.catch(failedAs(row.run_id))),
        { concurrency: input.concurrency ?? 4 },
      )
      // A live approval wait whose drive died with its process (a restart): a new drive asks again, so what asked (a
      // CLI under its keeper) gets the answer, or the body settles the turn when nothing that asked is left.
      const now = yield* Clock.currentTimeMillis
      const deadWaits = (yield* journal.listRuns({ states: ['waitingApproval'], scope, limit: 1000 })).filter(
        row => RunLifecycle.read(row.snapshot).pendingApproval?.live === true && (row.lease_until === null || row.lease_until <= now),
      )
      const reasked = yield* Effect.forEach(
        deadWaits,
        row =>
          exclusiveIfFree(row.run_id, advanceOrLeased(row.run_id, { event: 'reask', rePin: false, steal: false, respectLease: true, redrive: true })).pipe(
            Effect.tap(result => (Option.isSome(result) && result.value._tag !== 'Leased' ? notifyParent(result.value.run) : Effect.void)),
            Effect.map(recoveredAs(row.run_id)),
            Effect.catch(failedAs(row.run_id)),
          ),
        { concurrency: input.concurrency ?? 4 },
      )
      results.push(...reasked)
      // A parked run a crash left with an unconsumed signal: driving it drains the signal like the kick that never ran.
      // A signal for a wait that is no longer pending is consumed without effect, so a redelivery would do the same.
      const parked = yield* journal.parkedWithSignals(scope)
      const applied = yield* Effect.forEach(parked, row => driveParked(row).pipe(Effect.map(recoveredAs(row.run_id)), Effect.catch(failedAs(row.run_id))), {
        concurrency: input.concurrency ?? 4,
      })
      results.push(...applied)
      // Sagas a crash interrupted continue where their journal stopped; a run another process drives is left to it.
      const sagas = yield* journal.listRuns({ compensations: ['pending', 'running'], scope, limit: 1000 })
      const compensated = yield* Effect.forEach(
        sagas.filter(row => RunStates.isTerminal(RunLifecycle.read(row.snapshot).state)),
        row =>
          compensateRun(row.run_id, { rePin: false, respectLease: true }).pipe(
            Effect.map(run => ({ _tag: 'resumed' as const, run })),
            Effect.catch(error =>
              Effect.succeed(
                error._tag === 'PlanDrift'
                  ? { _tag: 'drifted' as const, drift: { runId: row.run_id, added: error.added, removed: error.removed } }
                  : { _tag: 'failed' as const, failure: { runId: row.run_id, error: `${error._tag}: ${error.message}` } },
              ),
            ),
          ),
        { concurrency: input.concurrency ?? 4 },
      )
      results.push(...compensated)
      // A run that settled but whose saga was never decided (a crash between the settle and `afterSettled`'s first write):
      // nothing lists it as a pending saga, so the pass above never looks at it. Decide it now.
      const undecided = yield* journal.undecidedSagas(scope)
      const decided = yield* Effect.forEach(
        undecided,
        row => decideSaga(row.run_id).pipe(Effect.map(recoveredAs(row.run_id)), Effect.catch(failedAs(row.run_id))),
        { concurrency: input.concurrency ?? 4 },
      )
      results.push(...decided)
      // A signal that landed on a run already settled: the drive that would have consumed it died first, and the run
      // will never apply it. Consuming it is the whole effect, so recovery closes that window without a drive.
      const settledSignals = yield* journal.settledWithSignals(scope)
      yield* Effect.forEach(settledSignals, row => journal.consumeSignals(row.run_id), { concurrency: input.concurrency ?? 4, discard: true })
      // A child that settled while its parent's wake was lost (a crash in between) wakes the parent now.
      const lostWakes = yield* journal.settledChildWaits(scope)
      yield* Effect.forEach(
        lostWakes,
        wait =>
          wakeWait({ runId: wait.run_id, key: wait.key }, { by: childParticipant, reason: 'child' }).pipe(
            Effect.catchCause(cause => Effect.logWarning(`run ${wait.run_id} could not be woken by its settled child; resume it with runs.resume`, cause)),
          ),
        { discard: true },
      )

      const report: RecoveryReport = {
        resumed: results.flatMap(result => (result._tag === 'resumed' ? [result.run] : [])),
        drifted: results.flatMap(result => (result._tag === 'drifted' ? [result.drift] : [])),
        failed: results.flatMap(result => (result._tag === 'failed' ? [result.failure] : [])),
        leased: results.flatMap(result => (result._tag === 'leased' ? [result.lease] : [])),
        parked: [...parkedLegacy],
      }
      for (const run of [...report.resumed, ...report.drifted, ...report.failed]) options.drivers.awaitingRecovery.delete(run.runId)
      for (const lease of report.leased) options.drivers.awaitingRecovery.set(lease.runId, { settleAfter: lease.until + recoveryGraceMillis, rearmed: false })
      return report
    })

  /**
   * The runs this runtime drives at this instant: a live lease it owns. A project the daemon hosts may be unloaded only
   * when this is empty, so a turn waiting on a question (still `running`) keeps it loaded (opencode `:1177`).
   */
  const driving = () => Effect.map(journal.drivenBy({ owner }), rows => ({ runIds: rows.map(row => row.run_id) }))

  /** `runs.handover`: the runs driven now, each to stop at its next step boundary (see `boundary`). */
  const handover = () =>
    Effect.gen(function* () {
      // Read the driven runs before stopping new work: a drive that reaches its boundary while this query runs releases
      // its lease, and the runs handed over are the ones this process drove at this moment.
      const rows = yield* journal.drivenBy({ owner })
      options.drivers.handingOver = true
      const runIds = rows.map(row => row.run_id)
      yield* Effect.forEach(runIds, runId => journal.markHandedOver({ runId }), { discard: true })

      return { runIds }
    })

  const start = (input: typeof runsStart.input.Type) => startSeeded(input, Effect.void)

  /** `runs.start`, with `seed` written right after the run row (a fork copies the steps it keeps there). */
  const startSeeded = (
    input: typeof runsStart.input.Type,
    seed: Effect.Effect<void, JournalError | StaleEpoch>,
    /** The project the run acts on: a fork keeps its source's; a start takes the caller's project scope. */
    projectOf?: string | null,
  ) =>
    Effect.gen(function* () {
      const project = projectOf === undefined ? ((yield* CurrentInvocation).scope.project ?? null) : projectOf
      // `runs.start` checks this in its admit guard; a fork creates a run without passing through it.
      const refusal = yield* options.startRefusal(input.kind)
      if (refusal !== undefined) {
        const text = startRefusalText(`starting run kind ${input.kind}`, refusal)
        return yield* new OperationDenied({ operationId: runsStart.id, by: 'granted-kind', reason: text.reason, hint: text.hint })
      }
      const kernel = yield* Kernel
      const kinds = yield* kernel.invoke(runsKinds, {})
      if (!kinds.some(entry => entry.kind === input.kind)) {
        const known = kinds.map(entry => entry.kind).sort()
        return yield* new UnknownRunKind({
          kind: input.kind,
          known,
          message: `no plugin registers run kind ${input.kind}; use one of [${known.join(', ')}] or install the plugin that provides it`,
        })
      }
      const runId = input.runId ?? WallClock.randomId()
      const pin = yield* kernel.pin
      const initial = RunLifecycle.initial(runId)
      const timeoutMillis = input.timeoutMillis ?? kinds.find(entry => entry.kind === input.kind)?.timeoutMillis
      // Created under the run's lock, so recovery never sees it `queued` and unheld.
      const started = yield* exclusive(
        runId,
        Effect.gen(function* () {
          // A journaled child (`parentRunId`) is a tree and cancel-cascade relation, not a pin: a fan-out's task runs
          // keep the current plugins and their own threads, and the parent never waits on them.
          const spec: MutableCreateRun = {
            runId,
            kind: input.kind,
            threadId: input.threadId ?? null,
            input: input.input,
            snapshot: initial.persisted,
            pin: { identity: pin.identity, plugins: pin.plugins },
            timeoutMillis,
            project,
            exclusiveKey: input.exclusiveKey,
            dependsOn: yield* kindDependencies(kernel, input.kind),
          }
          if (input.parentRunId !== undefined) spec.parentRunId = input.parentRunId
          const created = yield* journal.createRun(spec)
          if (!created) return Option.none<RunSummary>()
          yield* seed
          yield* recordStart(runId)
          yield* journal.appendEvent(runId, lifecycleEvent(initial.view))
          // The timer fiber may be asleep until a later deadline: wake it to see this one.
          if (timeoutMillis !== undefined) yield* PubSub.publish(options.timers, undefined)
          // A deferred start journals the row and answers; the caller's fork drives it by starting the same id again
          // (that call finds the row, and `kick` advances it). Recovery drives one left queued by a crash.
          if (input.deferDrive === true) return Option.some(summary(yield* load(runId)))

          parkedPins.set(runId, pin)
          // `advance` keeps the pin when the run parks and releases it otherwise; a failed or interrupted start releases it here.
          return Option.some(yield* advance(runId, { rePin: false, steal: true }))
        }).pipe(Effect.onError(() => releasePin(runId))),
      )
      if (Option.isSome(started)) {
        yield* notifyParent(started.value)
        return started.value
      }
      yield* pin.release
      // Not created: this id already exists (idempotent start), or another run holds the exclusive key and answers.
      const holder =
        input.exclusiveKey === undefined || Option.isSome(yield* journal.loadRun(runId))
          ? Option.none<string>()
          : yield* journal.liveExclusive(input.exclusiveKey)
      // A run started as a child (`parentRunId`) can settle on this very drive, and its parent parks on a `child` wait:
      // this is the one settle path outside `exclusiveAdvance`, so it notifies the parent here, after the child's lock.
      const settled = yield* kick(Option.getOrElse(holder, () => runId))
      yield* notifyParent(settled)

      return settled
    }).pipe(Effect.withSpan('run start', { attributes: { kind: input.kind } }))

  const fence = (input: { readonly runId: string; readonly epoch: number }) =>
    Effect.andThen(
      load(input.runId),
      Effect.map(journal.fence(input), held => ({ held })),
    )

  const lease = (runId: string) =>
    Effect.map(load(runId), row => ({ runId: row.run_id, state: row.state, epoch: row.epoch, owner: row.owner, leaseUntil: row.lease_until }))

  const get = (runId: string) =>
    Effect.gen(function* () {
      const row = yield* load(runId)
      const activities = yield* journal.activities(runId)

      const detail: RunDetail = {
        ...summary(row),
        input: row.input,
        output: row.output,
        pin: pinOf(row),
        redrives: row.redrives,
        activities: activities.map(entry => ({ name: entry.name, committedAt: entry.committed_at })),
      }
      return detail
    })

  /** One `wake` signal per wait: the first of the deadline and the event wins, a redelivery records nothing. */
  const wakeWait = (
    wait: { readonly runId: string; readonly key: string },
    payload: { readonly by: string; readonly reason: 'timer' | 'event' | 'child'; readonly data?: typeof Schema.Json.Type },
  ) =>
    Effect.gen(function* () {
      const recorded = yield* journal.recordSignal({
        runId: wait.runId,
        signalId: `wake:${wait.key}`,
        kind: 'wake',
        payload:
          payload.data === undefined
            ? { key: wait.key, by: payload.by, reason: payload.reason }
            : { key: wait.key, by: payload.by, reason: payload.reason, data: payload.data },
      })
      const run = yield* kick(wait.runId)

      const delivery: SignalDelivery = { runId: wait.runId, key: wait.key, recorded, state: run.state }
      return delivery
    })

  /**
   * A parked run past its deadline is cancelled: one fire across processes, through the usual cancel signal.
   *
   * The signal is recorded before the deadline is cleared, on purpose: a crash in between leaves the deadline set, so
   * the next tick fires again and the signal id `cancel` makes that idempotent; a crash after the expiry leaves a
   * pending signal that recovery applies (B2 of the crash-window inventory).
   */
  const timeOutParked = (run: { readonly run_id: string; readonly timeout_millis: number | null }) =>
    Effect.gen(function* () {
      yield* journal.recordSignal({
        runId: run.run_id,
        signalId: 'cancel',
        kind: 'cancel',
        payload: { key: null, by: timerParticipant.id, as: 'timeout', reason: timeoutReason(run.timeout_millis) },
      })
      if (!(yield* journal.expireDeadline(run.run_id))) return
      yield* kick(run.run_id)
    }).pipe(
      Effect.withSpan('run timeout', { attributes: { runId: run.run_id } }),
      Effect.catchCause(cause =>
        Effect.logWarning(`run ${run.run_id} timed out but could not be cancelled; cancel it with \`notre runs cancel ${run.run_id}\``, cause),
      ),
    )

  const signal = (input: typeof runsSignal.input.Type) =>
    Effect.gen(function* () {
      const by = yield* caller
      const waits = yield* journal.waitingFor({ event: input.event, runId: input.runId })
      const delivered = yield* Effect.forEach(waits, wait =>
        wakeWait({ runId: wait.run_id, key: wait.key }, input.data === undefined ? { by, reason: 'event' } : { by, reason: 'event', data: input.data }),
      )

      return { delivered }
    }).pipe(Effect.withSpan('runs signal', { attributes: { event: input.event } }))

  /**
   * The stall watchdog: claims a running run nothing heard of past its lease (its drive is hung, not gone), ends an
   * in-process drive, and fails the run as stalled so its exclusive slot is free for the next pass.
   */
  const settleStalled = (runId: string) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const claimed = yield* journal.claim({ runId, owner, leaseMillis, respectLease: false })
      if (Option.isNone(claimed)) return
      const epoch = claimed.value
      yield* Effect.addFinalizer(() => Effect.ignore(journal.releaseLease({ runId, epoch })))
      const drive = options.drivers.forceStops.get(runId)
      if (drive !== undefined) yield* Deferred.succeed(drive, undefined)
      const row = yield* load(runId)
      const cursor = makeCursor(row, epoch, kernel)
      yield* cursor.drain
      if (cursor.view().state === 'running' && stallAfterMillis !== null)
        yield* cursor.transition({ type: 'fail', reason: stalledReason(runId, stallAfterMillis) })
      const settled = yield* load(runId)
      yield* afterSettled(settled, epoch, pinOf(row))
      yield* settlePin(settled)
      yield* notifyParent(summary(settled))
    }).pipe(Effect.scoped)

  /**
   * The timer fiber: fires every due wait, then sleeps until the next deadline (or `timerPollInterval`, to see waits
   * another process parked). A new wait in this process wakes it at once. Driven by `Clock`, so tests move time with
   * `TestClock`; the poll interval only bounds how late another process's wait can fire here.
   */
  /**
   * Dogfooding F10: a run pinned to plugins that changed fails every timer fire with `PlanDrift`, so every later command
   * printed a warning with a stack. It is reported once per process to health (the inbox hears of it once), with the
   * recovery; without the health plugin, one line without a stack.
   */
  const reportedDrift = new Set<string>()
  const timerFailed = (wait: { readonly run_id: string; readonly key: string }, cause: Cause.Cause<unknown>) => {
    const error = Cause.squash(cause)
    if (!(typeof error === 'object' && error !== null && '_tag' in error && error._tag === 'PlanDrift'))
      return Effect.logWarning(`timer wait ${wait.key} of run ${wait.run_id} failed to wake it; inspect it with runs.get`, cause)
    if (reportedDrift.has(wait.run_id)) return Effect.void
    reportedDrift.add(wait.run_id)
    return Housekeeping.reportHealth({
      source: 'runs.timer',
      problem: `run ${wait.run_id} waits on plugins that changed since it started (PlanDrift), so its timer cannot wake it`,
      hint: `resume it on the current plugins with \`notre runs resume ${wait.run_id} --re-pin\`, or cancel it with \`notre runs cancel ${wait.run_id}\``,
      status: 'failed',
    })
  }

  /**
   * A run whose driving process ended while this one runs: its lease lapsed after this process booted, or its drive
   * released the lease without settling it, so no boot recovery saw it. A runtime that owns recovery resumes it (the
   * recovery watch's leases first, once their deadline and grace passed); any other leaves it to the live server or the
   * next boot instead of failing it.
   */
  const settleLapsed = (now: number) =>
    Effect.gen(function* () {
      if (!options.recoversRuns || options.drivers.handingOver) return
      const lapsed = yield* journal.lapsedRuns({ since: options.drivers.bootedAt ?? now, at: now, limit: 100 })
      const leftToRecovery = (runId: string) => {
        const awaiting = options.drivers.awaitingRecovery.get(runId)
        if (awaiting === undefined) return false
        if (options.drivers.recoveryPasses > 0 || now < awaiting.settleAfter) return true
        if (!awaiting.rearmed) {
          options.drivers.awaitingRecovery.set(runId, { settleAfter: now + recoveryGraceMillis, rearmed: true })
          return true
        }
        options.drivers.awaitingRecovery.delete(runId)
        return false
      }
      yield* Effect.forEach(
        lapsed.filter(row => !leftToRecovery(row.run_id)),
        row =>
          Effect.forkScoped(
            resumeStranded(row).pipe(
              Effect.catchCause(cause =>
                Effect.logWarning(`run ${row.run_id} lost its driver and could not be resumed; run it again with \`notre runs resume ${row.run_id}\``, cause),
              ),
            ),
          ),
        { concurrency: 8, discard: true },
      )
    })

  const timerLoop = Effect.gen(function* () {
    const subscription = yield* PubSub.subscribe(options.timers)
    const ceiling = Duration.toMillis(Duration.fromInputUnsafe(timerPollInterval))
    while (true) {
      const now = yield* Clock.currentTimeMillis
      const next = yield* journal.nextDue
      // One read per tick: the earliest open deadline decides whether anything is due, when to sleep, and nothing else.
      const overdue = Option.match(next, { onNone: () => false, onSome: at => at <= now })
      const due = overdue ? yield* journal.dueWaits({ now, limit: 100 }) : []
      yield* Effect.forEach(
        due,
        wait =>
          wakeWait({ runId: wait.run_id, key: wait.key }, { by: timerParticipant.id, reason: 'timer' }).pipe(
            Effect.withSpan('run timer fire', { attributes: { runId: wait.run_id, key: wait.key } }),
            Effect.catchCause(cause => timerFailed(wait, cause)),
          ),
        { concurrency: 8, discard: true },
      )
      const expired = overdue ? yield* journal.dueDeadlines({ now, limit: 100 }) : []
      yield* Effect.forEach(expired, run => timeOutParked(run), { concurrency: 8, discard: true })
      yield* settleLapsed(now)
      if (stallAfterMillis !== null) {
        const stalled = yield* journal.stalledRuns({ before: now - stallAfterMillis, limit: 100 })
        yield* Effect.forEach(
          stalled,
          ({ run_id: runId }) =>
            settleStalled(runId).pipe(
              Effect.withSpan('run stall settle', { attributes: { runId } }),
              Effect.catchCause(cause =>
                Effect.logWarning(`run ${runId} looks stalled but could not be settled; cancel it with \`notre runs cancel ${runId}\``, cause),
              ),
            ),
          { concurrency: 8, discard: true },
        )
      }
      if (due.length === 100 || expired.length === 100) continue
      // Firing settles waits, so the earliest open deadline moved: re-read it (or keep the fresh one) and sleep until it.
      const after = overdue ? yield* journal.nextDue : next
      const delay = Option.match(after, { onNone: () => ceiling, onSome: at => Math.max(0, Math.min(ceiling, at - now)) })
      yield* Effect.raceFirst(PubSub.take(subscription), Effect.sleep(Duration.millis(delay)))
    }
  }).pipe(Effect.scoped, withInvocation({ participant: timerParticipant, scope: {}, correlationId: 'runs:timer' }))

  const recordOf = (runId: string) =>
    Effect.gen(function* () {
      const row = yield* load(runId)

      return RunRecords.build({
        runId: row.run_id,
        kind: row.kind,
        threadId: row.thread_id,
        createdAt: row.created_at,
        input: row.input,
        pin: pinOf(row),
        entries: yield* journal.records(runId),
      })
    })

  const diff = (input: { readonly a: string; readonly b: string }) =>
    Effect.map(Effect.all([recordOf(input.a), recordOf(input.b)]), ([a, b]) => RunRecords.diff(a, b))

  const replay = replayRun({ journal, load })

  /** The source run's committed steps in journal order, each with its journaled result. */
  const journaledSteps = (runId: string) =>
    Effect.gen(function* () {
      const order = journalOrder(yield* journal.runEvents(runId))
      const results = new Map((yield* journal.activities(runId)).map(entry => [entry.name, entry.result]))
      return yield* Effect.forEach(order, name => Effect.map(Effect.orDie(decodeJsonText(results.get(name) ?? 'null')), result => ({ name, result })))
    })

  const fork = (input: typeof runsFork.input.Type) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const row = yield* load(input.runId)
      const steps = yield* journaledSteps(row.run_id)
      if (input.through > steps.length)
        return yield* conflict(
          row.run_id,
          RunLifecycle.read(row.snapshot).state,
          `run ${row.run_id} has ${steps.length} journaled steps; fork it through at most ${steps.length} (runs.replay lists them in order)`,
        )
      const kept = steps.slice(0, input.through)
      const forked = yield* kernel
        .invoke(runsForkInput, { runId: row.run_id, kind: row.kind, input: row.input, threadId: row.thread_id, kept, journal: steps })
        .pipe(
          Effect.catchTag('ResolutionError', error =>
            error.kind === 'MissingImpl' ? Effect.succeed({ input: row.input, threadId: row.thread_id }) : Effect.fail(error),
          ),
        )
      const runId = WallClock.randomId()
      const seed = Effect.andThen(
        journal.copySteps({ from: row.run_id, to: runId, names: kept.map(step => step.name) }),
        journal.putRecord({ runId, name: 'run:fork', data: { from: row.run_id, through: input.through } }),
      )
      const startInput: StartInput = { kind: row.kind, input: forked.input, runId }
      if (forked.threadId !== null) startInput.threadId = forked.threadId
      const run = yield* startSeeded(startInput, seed, row.project)

      const result: RunForked = { run, from: row.run_id, through: input.through, threadId: forked.threadId }
      return result
    }).pipe(Effect.withSpan('run fork', { attributes: { runId: input.runId, through: input.through } }))

  const dayMillis = 86_400_000

  /** The run and its child runs, children first, each deleted under its lock. */
  const deleteTree = (runId: string): Effect.Effect<ReadonlyArray<string>, JournalError | StaleEpoch> =>
    Effect.gen(function* () {
      const children = yield* journal.children(runId)
      const removed = (yield* Effect.forEach(children, child => deleteTree(child.run_id))).flat()
      yield* exclusive(runId, journal.deleteRun(runId))

      return [...removed, runId]
    })

  const prune = (input: typeof runsPrune.input.Type) =>
    Effect.gen(function* () {
      const rows =
        input.runIds === undefined
          ? yield* journal.prunable({
              before: (yield* Clock.currentTimeMillis) - (input.olderThanDays ?? 30) * dayMillis,
              keepLatest: input.keepLatest ?? 0,
              limit: 1000,
            })
          : yield* Effect.forEach(input.runIds, load)
      for (const row of rows) {
        const state = RunLifecycle.read(row.snapshot).state
        if (!RunStates.isTerminal(state) || row.compensation === 'pending' || row.compensation === 'running')
          return yield* conflict(
            row.run_id,
            state,
            `run ${row.run_id} is ${state}${row.compensation === null ? '' : ` (saga ${row.compensation})`}; cancel it or let its saga finish before pruning it`,
          )
      }
      const pruned = (yield* Effect.forEach(rows, row => deleteTree(row.run_id))).flat()

      return { pruned }
    }).pipe(Effect.withSpan('runs prune'))

  /**
   * The one run kind a queue may reconcile by itself, and the service id that owns it: `integrations.batch`, started by
   * the integration queue's pump as `service:integrations`. A run of any other kind, thread or project is refused, so this
   * operation can never adopt work a caller happened to name.
   */
  const ownedRunKind = 'integrations.batch'
  const ownedService = 'service:integrations'

  /**
   * `runs.reconcile`: exactly one stranded run, resumed for the queue that owns it. A live lease is answered, never
   * stolen (recovery's rule), the redrive cap bounds it like a restart, and it re-pins nothing. It settles nothing itself:
   * the owner reads the run's terminal output and settles its own row, so one landing never settles twice.
   */
  const reconcile = (input: typeof runsReconcile.input.Type) =>
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      const row = yield* load(input.runId)
      const refused =
        row.kind === ownedRunKind && invocation.participant.id === ownedService && row.thread_id === input.thread && row.project === input.project
          ? undefined
          : new OperationDenied({
              operationId: runsReconcile.id,
              by: 'queue-owner',
              reason: `run ${input.runId} is not this caller's to reconcile: it reconciles a ${ownedRunKind} run, started by ${ownedService}, on the thread and project it recorded (run ${row.kind} of thread ${row.thread_id ?? 'none'} in ${row.project ?? 'no project'})`,
              hint: `Only the queue that started the run recovers it. Read the run with \`notre runs get ${input.runId}\`, or resume it yourself with \`notre runs resume ${input.runId}\`.`,
            })
      if (refused !== undefined) return yield* refused
      const state = RunLifecycle.read(row.snapshot).state
      if (RunLifecycle.isFinal(state)) return { _tag: 'settled' as const, run: summary(row) }
      const result = yield* resumeStranded(row)

      if (Option.isNone(result)) return { _tag: 'leased' as const, runId: row.run_id, owner: row.owner ?? 'this process', until: row.lease_until ?? 0 }
      const advanced = result.value
      if (advanced._tag === 'Advanced') return { _tag: 'resumed' as const, run: advanced.run }
      if (advanced._tag === 'Capped') return { _tag: 'capped' as const, run: advanced.run }
      return { _tag: 'leased' as const, runId: row.run_id, owner: advanced.owner, until: advanced.until }
    }).pipe(Effect.withSpan('run reconcile', { attributes: { runId: input.runId } }))

  return {
    drive,
    exclusiveAdvance,
    kick,
    forceStop,
    answer,
    boundTo,
    watch,
    recover,
    reconcile,
    driving,
    handover,
    start,
    get,
    lease,
    fence,
    load,
    caller,
    stopper,
    signal,
    timerLoop,
    compensateRun,
    skip,
    childrenOf,
    timeline,
    recordOf,
    diff,
    replay,
    fork,
    prune,
  }
}

export interface RunsOptions {
  /** How often `runs.watch` re-reads the journal for events other processes wrote; this process's writes wake it at once. */
  readonly pollInterval?: Duration.Input
  /**
   * How often the timer fiber re-reads the journal for waits another process parked (a wait parked here wakes it at
   * once, and a known deadline is slept until exactly). Longer than `pollInterval` on purpose: a late cross-process
   * timer only delays a wake, while the poll cost is paid on every idle tick.
   */
  readonly timerPollInterval?: Duration.Input
  /**
   * How long a claim stays this process's without a heartbeat (milliseconds, default 15 000). Recovery in another
   * process skips a run whose lease is live and takes it once it lapsed, so after a crash a run waits at most this long.
   */
  readonly lease?: number
  /** How often a driving process extends its lease (milliseconds, default 5000). Keep it well under `lease`. */
  readonly heartbeat?: number
  /**
   * How many restarts may redrive one run (default 3). The count lives in the run's row, so it survives the restart that
   * would otherwise retry forever: past the cap recovery fails the run with the command that starts it again by hand.
   */
  readonly maxRedrives?: number
  /**
   * Stall watchdog (milliseconds): a running run with no run update or progress event for this long is failed as
   * stalled, freeing its exclusive slot so the next pass is not blocked. Unset by default: no watchdog runs.
   */
  readonly stallAfterMillis?: number
  /**
   * Run records (default on): the plugin set when a run starts and what each step records (`StepRecords.record`), read
   * with `runs.record` and `runs.diffRecords` and checked by `runs.replay`. Measured +0.5 ms per step (337 → 836 µs,
   * `node plugins/runs/bench/records.ts 200`, Apple M4, load ≈ 68), against seconds per model call; off stores nothing.
   */
  readonly records?: boolean
  /**
   * Prune settled runs daily (first sweep a minute after boot) through `runs.prune`. Off by default: nothing is deleted
   * unless asked, and no fiber runs.
   */
  readonly retention?: RunsRetention
  /**
   * Measure the run journal daily and warn in the inbox (through `health.report`, once per `warnEvery`) when it passes
   * a threshold. On by default; `false` turns it off.
   */
  readonly storageWarning?: RunsStorageWarning | false
  /**
   * The jobs a composition supplies beside this plugin's own (`runs.elsewhere` with `probe`): the runtime builds one per
   * paired server and enrolled machine, deferred and carrying their private host group. Absent, a check covers only the
   * threads this installation holds, and never spends a stored bearer.
   */
  readonly probes?: ElsewhereProbes
  /** The one scan's budgets, so a composition or a test can bound it: 4 host groups at once, 2 s per host, 5 s in all by default. */
  readonly elsewhereProbe?: ElsewhereProbeBudgets
  readonly version?: string
}

/** The durable runs engine. Its setup needs a `SqlClient` (see `@notrecode/storage-sqlite`) and migrates its own tables. */
export const runsPlugin = (options: RunsOptions = {}) => {
  const parkedPins: ParkedPins = new Map()
  return definePlugin({
    id: 'runs',
    version: options.version ?? '0.2.0',
    operations: [
      runsStart,
      runsResume,
      runsRetry,
      runsPause,
      runsCancel,
      runsApprove,
      runsReject,
      runsDecideMany,
      runsGet,
      runsLease,
      runsFence,
      runsList,
      runsWatch,
      runsKinds,
      runsRecover,
      runsReconcile,
      runsDriving,
      runsHandover,
      runsSignal,
      runsCompensate,
      runsSkip,
      runsChildren,
      runsTimeline,
      runsRecord,
      runsDiffRecords,
      runsReplay,
      runsFork,
      runsForkInput,
      runsPrune,
      runsStorage,
      runsSimulate,
      runsElsewhere,
      runsStatusLines,
      runsElsewhereLines,
      runsDrive,
      runsBody,
    ],
    setup: Effect.gen(function* () {
      yield* migrate({ plugin: 'runs', migrations })
      const wake = yield* PubSub.sliding<void>(1)
      const journal = yield* makeJournal({ onEvent: Effect.asVoid(PubSub.publish(wake, undefined)) })
      const timers = yield* PubSub.sliding<void>(1)
      const drivers = driversOf(yield* SqlClient.SqlClient)
      drivers.bootedAt ??= yield* Clock.currentTimeMillis
      const recoversRuns = (yield* HostLifetime).recoverRuns !== false
      /**
       * Why this caller may not start `kind`, or `undefined` when it may. A caller that reached this kernel through a
       * server starts a kind only when its grant covers that kind's declared start operation: `runs.start` (and
       * `runs.fork`, `runs.resume`, `runs.retry`, `runChild`) is not a blank cheque for the kinds that spend the owner's
       * model accounts or machines. A kind that declares none is refused (fail closed). A local caller carries no grant and
       * is unrestricted. An owner-only kind is refused to every caller whose chain is not rooted at the owner, whatever its
       * grant: the owner's own trigger, agent or delegated subagent passes, a grant, a guest or a peer does not.
       */
      const startRefusal = (kind: string) =>
        Effect.gen(function* () {
          const grant = yield* CallerGrant
          const owner = yield* callerRootedAtOwner
          // The person at the keyboard: nothing to check, so the fast path pays no lookup.
          if (grant === undefined && owner) return undefined
          const kernel = yield* Kernel
          const listed = yield* Effect.result(kernel.invoke(runsKinds, {}))

          // Not every gated operation repeats this lookup in its implementation: an unreadable registry is a refusal.
          if (listed._tag === 'Failure')
            return {
              _tag: 'Unreadable',
              source: 'the run kinds',
              cause: listed.failure._tag === 'OperationDenied' ? listed.failure.reason : listed.failure.message,
            } as const
          const entry = listed.success.find(candidate => candidate.kind === kind)
          // An unknown kind is the implementation's to report (`UnknownRunKind`), not a grant refusal.
          if (entry === undefined) return undefined
          if (entry.ownerOnly === true && !owner) return { _tag: 'OwnerOnly' } as const
          if (grant === undefined) return undefined
          // `null` is the explicit "any exposed caller may start this"; a missing declaration is refused, so a new kind
          // never becomes public by forgetting to say what it costs.
          if (entry.startOperation === null) return undefined
          if (entry.startOperation === undefined) return { _tag: 'Undeclared' } as const
          return grant.has(entry.startOperation) ? undefined : ({ _tag: 'Missing', startOperation: entry.startOperation } as const)
        })
      /**
       * The same check for a run already named: `runs.resume` and `runs.retry` re-drive an existing run, so they spend
       * whatever its kind spends. `runs.start` is in `@default`, so without this a plain client token or a paired device
       * could resume a parked agent turn the owner started and spend their model accounts through it.
       */
      const startRefusalOfRun = (runId: string) =>
        Effect.gen(function* () {
          // The person at the keyboard: no lookup at all, so the fast path pays nothing.
          if ((yield* CallerGrant) === undefined && (yield* callerRootedAtOwner)) return undefined
          const loaded = yield* Effect.result(journal.loadRun(runId))
          if (loaded._tag === 'Failure')
            return { kind: undefined, refusal: { _tag: 'Unreadable', source: `run ${runId}`, cause: loaded.failure.message } } as const
          // An unknown run is the implementation's to report (`RunNotFound`), not a denial about the kind.
          if (Option.isNone(loaded.success)) return undefined
          const kind = loaded.success.value.kind
          const refusal = yield* startRefusal(kind)

          return refusal === undefined ? undefined : { kind, refusal }
        })
      /**
       * The thread a `runs.list` filter names: the full id, or the unique prefix of at least 8 characters the runs table
       * prints in its THREAD column, among the threads runs recorded. Anything else filters as typed (and lists nothing).
       */
      const resolveThreadId = (raw: string): Effect.Effect<string, RunStateConflict | JournalError> =>
        Effect.gen(function* () {
          const resolution = yield* resolveIdPrefix({ raw, candidates: prefix => journal.matchingThreadIds(prefix) })
          if (resolution._tag === 'Found') return resolution.id
          if (resolution._tag !== 'Ambiguous') return raw
          return yield* Effect.fail(
            new RunStateConflict({
              runId: resolution.prefix,
              state: 'waitingApproval',
              message: `${resolution.candidates.length} threads start with ${resolution.prefix}: ${resolution.candidates.slice(0, 3).join(', ')}`,
              hint: 'Pass more characters of the thread id you meant.',
            }),
          )
        })
      /**
       * Resolves the id a caller typed: the full id, or the unique prefix of at least 8 characters that `runs list`
       * prints. An id that matches no run keeps the RunNotFound the implementation would have failed with.
       */
      const resolveRunId = (raw: string): Effect.Effect<string, RunNotFound | RunStateConflict | JournalError> =>
        Effect.gen(function* () {
          const direct = yield* journal.loadRun(raw)
          if (Option.isSome(direct)) return direct.value.run_id
          const resolution = yield* resolveIdPrefix({ raw, candidates: prefix => journal.matchingRunIds(prefix) })
          return yield* Match.valueTags(resolution, {
            Found: found => Effect.succeed(found.id),
            TooShort: short =>
              Effect.fail(
                new RunNotFound({
                  runId: short.prefix,
                  message: `run id ${short.prefix} is shorter than ${minIdPrefix} characters`,
                  hint: 'Pass at least the first 8 characters `notre runs list` prints, or the whole run id.',
                }),
              ),
            Ambiguous: ambiguous =>
              Effect.fail(
                new RunStateConflict({
                  runId: ambiguous.prefix,
                  state: 'waitingApproval',
                  message: `${ambiguous.candidates.length} runs start with ${ambiguous.prefix}: ${ambiguous.candidates.slice(0, 3).join(', ')}`,
                  hint: 'Pass more characters of the run id you meant.',
                }),
              ),
            None: none =>
              Effect.fail(
                new RunNotFound({
                  runId: none.prefix,
                  message: `no run ${none.prefix}; \`notre runs list\` shows the runs this installation holds`,
                }),
              ),
          })
        })
      /** `runs approve` without a run id: the one run waiting for approval, when exactly one is. */
      const oneWaitingApproval: Effect.Effect<string, RunNotFound | RunStateConflict | JournalError> = Effect.gen(function* () {
        const waiting = yield* journal.listRuns({ states: ['waitingApproval'], limit: 2 })
        const [first, second] = waiting
        if (first === undefined)
          return yield* Effect.fail(
            new RunNotFound({
              runId: '(none)',
              message: 'no run is waiting for approval',
              hint: '`notre inbox` lists what needs your decision; a run that already passed its approval is no longer waiting.',
            }),
          )
        if (second !== undefined)
          return yield* Effect.fail(
            new RunStateConflict({
              runId: first.run_id,
              state: 'waitingApproval',
              message: `${waiting.length} runs are waiting for approval`,
              hint: `Name one of them: \`notre runs approve ${first.run_id}\` (\`notre inbox\` lists them all).`,
            }),
          )

        return first.run_id
      })
      /** Runs `use` on the full id a caller typed, so the prefix a list prints works everywhere a run id is taken. */
      const withRunId = <A, E, R>(
        raw: string,
        use: (runId: string) => Effect.Effect<A, E, R>,
      ): Effect.Effect<A, E | RunNotFound | RunStateConflict | JournalError, R> => Effect.flatMap(resolveRunId(raw), use)
      const engine = makeEngine({
        journal,
        wake,
        timers,
        pollInterval: options.pollInterval ?? '1 second',
        timerPollInterval: options.timerPollInterval ?? '30 seconds',
        parkedPins,
        drivers,
        leaseMillis: options.lease ?? 15_000,
        heartbeatMillis: options.heartbeat ?? 5_000,
        maxRedrives: options.maxRedrives ?? defaultMaxRedrives,
        stallAfterMillis: options.stallAfterMillis ?? null,
        records: options.records ?? true,
        recoversRuns,
        startRefusal,
      })
      // The timer fiber lives as long as this generation; it reaches the kernel once it is live.
      const handle = yield* KernelHandle
      yield* Effect.forkScoped(
        Effect.flatMap(handle.ready, kernel => Effect.provideService(engine.timerLoop, Kernel, kernel)).pipe(
          Effect.catchCause(cause => Effect.logWarning('the runs timer fiber stopped; durable timers fire again after a restart', cause)),
        ),
      )
      const housekeeping = [
        ...(options.retention === undefined ? [] : [Housekeeping.retentionLoop(options.retention)]),
        ...(options.storageWarning === false ? [] : [Housekeeping.storageCheckLoop({ warning: options.storageWarning ?? {}, retention: options.retention })]),
      ]
      for (const loop of housekeeping) yield* Effect.forkScoped(Effect.flatMap(handle.ready, kernel => Effect.provideService(loop, Kernel, kernel)))

      const kindGranted = (input: typeof runsStart.input.Type) =>
        Effect.map(startRefusal(input.kind), refusal =>
          refusal === undefined ? Verdict.allow : Verdict.deny(startRefusalText(`starting run kind ${input.kind}`, refusal).reason),
        )
      /** `runs.resume`, `runs.retry`, `runs.skip` and `runs.compensate` re-drive the run's kind, so they check the same gate as starting it. */
      const runGranted = (verb: 'resuming' | 'retrying' | 'skipping' | 'compensating', input: { readonly runId: string }) =>
        Effect.map(startRefusalOfRun(input.runId), denial =>
          denial === undefined
            ? Verdict.allow
            : Verdict.deny(
                startRefusalText(denial.kind === undefined ? `${verb} run ${input.runId}` : `${verb} run ${input.runId} of kind ${denial.kind}`, denial.refusal)
                  .reason,
              ),
        )
      return [
        contribute(runsKinds).impl({ name: 'registry', run: () => Effect.succeed([]) }),
        contribute(runsStart).admit({ name: 'granted-kind', guard: kindGranted }),
        contribute(runsStart).impl({ name: 'journal', run: engine.start }),
        contribute(runsDrive).impl({ name: 'journal', run: engine.drive }),
        contribute(runsResume).admit({ name: 'granted-kind', guard: input => runGranted('resuming', input) }),
        contribute(runsRetry).admit({ name: 'granted-kind', guard: input => runGranted('retrying', input) }),
        contribute(runsSkip).admit({ name: 'granted-kind', guard: input => runGranted('skipping', input) }),
        contribute(runsCompensate).admit({ name: 'granted-kind', guard: input => runGranted('compensating', input) }),
        contribute(runsResume).impl({
          name: 'journal',
          run: input => withRunId(input.runId, runId => engine.exclusiveAdvance(runId, { event: 'resume', rePin: input.rePin ?? false, steal: true })),
        }),
        contribute(runsRetry).impl({
          name: 'journal',
          run: input => withRunId(input.runId, runId => engine.exclusiveAdvance(runId, { event: 'retry', rePin: input.rePin ?? false, steal: true })),
        }),
        contribute(runsPause).impl({
          name: 'journal',
          run: input =>
            withRunId(input.runId, runId =>
              Effect.gen(function* () {
                const row = yield* engine.load(runId)
                const state = RunLifecycle.read(row.snapshot).state
                if (state === 'paused') return { recorded: false, run: summary(row) }
                if (state !== 'running') return yield* conflict(runId, state, `run ${runId} is ${state}; only a running run can be paused`)
                const recorded = yield* journal.recordSignal({
                  runId,
                  signalId: `pause:${WallClock.randomId()}`,
                  kind: 'pause',
                  payload: { key: null, ...(yield* engine.stopper), reason: 'paused' },
                })

                return { recorded, run: summary(row) }
              }),
            ),
        }),
        contribute(runsCancel).impl({
          name: 'journal',
          run: input =>
            withRunId(input.runId, runId =>
              Effect.gen(function* () {
                const row = yield* engine.load(runId)
                if (RunLifecycle.isFinal(RunLifecycle.read(row.snapshot).state)) return { recorded: false, run: summary(row) }
                const recorded = yield* journal.recordSignal({
                  runId,
                  signalId: 'cancel',
                  kind: 'cancel',
                  payload: { key: null, ...(yield* engine.stopper), reason: input.reason ?? 'cancelled' },
                })

                return { recorded, run: input.force === true ? yield* engine.forceStop(runId) : yield* engine.kick(runId) }
              }),
            ),
        }),
        contribute(runsApprove).impl({
          name: 'journal',
          run: input =>
            Effect.gen(function* () {
              const raw = input.runId ?? (yield* oneWaitingApproval)
              const runId = yield* resolveRunId(raw)
              yield* engine.boundTo(runId, input.request)
              return yield* engine.answer({ runId, approval: input.approval, kind: 'approve', reason: 'approved', remember: input.remember })
            }),
        }),
        contribute(runsReject).impl({
          name: 'journal',
          run: input =>
            withRunId(input.runId, runId =>
              Effect.gen(function* () {
                yield* engine.boundTo(runId, input.request)
                return yield* engine.answer({
                  runId,
                  kind: 'reject',
                  ...(input.approval === undefined ? {} : { approval: input.approval }),
                  ...(input.reason === undefined ? {} : { reason: input.reason }),
                })
              }),
            ),
        }),
        contribute(runsDecideMany).impl({
          name: 'journal',
          run: input =>
            Effect.gen(function* () {
              const decided = (item: (typeof input.decisions)[number]) =>
                Effect.gen(function* () {
                  const refused = (tag: string, message: string): BatchDecision => ({ _tag: 'Refused', runId: item.runId, tag, message })
                  const runId = yield* Effect.result(resolveRunId(item.runId))
                  if (runId._tag === 'Failure') return refused(runId.failure._tag, runId.failure.message)
                  const bound = yield* Effect.result(engine.boundTo(runId.success, item.request))
                  if (bound._tag === 'Failure') return refused(bound.failure._tag, bound.failure.message)
                  const reason = item.kind === 'approve' ? 'approved' : item.reason
                  const answered = yield* Effect.result(
                    engine.answer({
                      runId: runId.success,
                      kind: item.kind,
                      ...(item.approval === undefined ? {} : { approval: item.approval }),
                      ...(reason === undefined ? {} : { reason }),
                      ...(item.remember === undefined ? {} : { remember: item.remember }),
                    }),
                  )
                  if (answered._tag === 'Failure') return refused(answered.failure._tag, answered.failure.message)

                  return {
                    _tag: 'Answered' as const,
                    runId: runId.success,
                    kind: item.kind,
                    recorded: answered.success.recorded,
                    decision: answered.success.decision,
                    run: answered.success.run,
                  }
                })
              const outcomes = yield* Effect.forEach(input.decisions, decided, { concurrency: 1 })

              return { outcomes }
            }),
        }),
        contribute(runsGet).impl({ name: 'journal', run: input => withRunId(input.runId, engine.get) }),
        contribute(runsLease).impl({ name: 'journal', run: input => withRunId(input.runId, engine.lease) }),
        contribute(runsFence).impl({ name: 'journal', run: input => withRunId(input.runId, runId => engine.fence({ runId, epoch: input.epoch })) }),
        contribute(runsList).impl({
          name: 'journal',
          run: input =>
            Effect.gen(function* () {
              const threadId = input.threadId === undefined ? undefined : yield* resolveThreadId(input.threadId)
              const rows = yield* journal.listRuns({
                limit: input.limit ?? 100,
                states: input.states?.flatMap(state => (state === 'parked' ? parkedStates : [state])),
                kind: input.kind,
                threadId,
                project: input.project,
                latestPerThread: input.latestPerThread,
              })

              return rows.map(summary)
            }),
        }),
        contribute(runsWatch).impl({ name: 'journal', run: engine.watch }),
        contribute(runsRecover).impl({ name: 'journal', run: engine.recover }),
        // Private: the queue that owns a stranded landing reconciles exactly that run (queues own their recovery).
        contribute(runsReconcile).impl({ name: 'journal', run: engine.reconcile }),
        contribute(runsDriving).impl({ name: 'journal', run: engine.driving }),
        contribute(runsHandover).impl({ name: 'journal', run: engine.handover }),
        contribute(runsSignal).impl({ name: 'journal', run: engine.signal }),
        contribute(runsCompensate).impl({
          name: 'journal',
          run: input => withRunId(input.runId, runId => engine.compensateRun(runId, { rePin: input.rePin ?? false })),
        }),
        contribute(runsSkip).impl({ name: 'journal', run: input => withRunId(input.runId, runId => engine.skip({ ...input, runId })) }),
        contribute(runsChildren).impl({ name: 'journal', run: input => withRunId(input.runId, engine.childrenOf) }),
        contribute(runsTimeline).impl({ name: 'journal', run: input => withRunId(input.runId, engine.timeline) }),
        contribute(runsRecord).impl({ name: 'journal', run: input => withRunId(input.runId, engine.recordOf) }),
        contribute(runsDiffRecords).impl({ name: 'journal', run: engine.diff }),
        contribute(runsReplay).impl({ name: 'journal', run: input => withRunId(input.runId, runId => engine.replay({ ...input, runId })) }),
        contribute(runsFork).impl({ name: 'journal', run: input => withRunId(input.runId, runId => engine.fork({ ...input, runId })) }),
        contribute(runsPrune).impl({ name: 'journal', run: engine.prune }),
        contribute(runsStorage).impl({
          name: 'journal',
          run: () => Effect.map(journal.size, size => ({ runs: size.runs, settled: size.settled, heldArtifacts: 0, heldBytes: 0 })),
        }),
        // The seeded simulator (runs.simulate): pure, so it takes nothing from this setup.
        ...simulateRuns,
        // Where else work could be: local reads by operation id, so a plugin this home leaves off costs a lookup, and a
        // check only when the caller asks for one (bounded, and never for a caller that is not the owner).
        contribute(runsElsewhere).impl({
          name: 'elsewhere',
          run: input => elsewhereChecked(input, { probes: options.probes, budgets: options.elsewhereProbe }),
        }),
        // The rows `notre status` prints under Activity and Elsewhere, through `runs.list` and `runs.elsewhere`.
        ...statusLines,
        // Its leftover kind: contributed only when the leftovers plugin is in the generation too.
        ...runLeftovers,
        // Its activity kind: contributed only when the activity plugin is in the generation too.
        ...runActivity,
        // Its panels: the runs list, whose Enter opens a run's stored trace in Settings › Traces; running elsewhere,
        // which draws `runs.elsewhere`; and the other agents still live beside the thread you watch, which draws
        // `runs.list` too. Selected by id rather than through `@notrecode/docklayout/contracts`, which would close the
        // docklayout → mcp → tools-core → inbox → runs workspace cycle; a kernel without the layout plugin simply
        // keeps no entry.
        contributeEach({
          select: operation => operation.id === 'ui.contributions',
          build: () => ({
            phase: 'finalize',
            name: 'ui-runs',
            map: (entries: ReadonlyArray<unknown>, input: { readonly slot?: string | undefined }) =>
              Effect.succeed(
                input.slot === undefined
                  ? [...entries, runsPanel, elsewherePanel, runRowKind, runsStatusItem, elsewhereStatusItem, runChip]
                  : input.slot === runChip.slot
                    ? [...entries, runChip]
                    : entries,
              ),
          }),
        }),
      ]
    }),
  })
}
