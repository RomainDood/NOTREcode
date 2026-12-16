import { DecisionCallers } from '@notrecode/runtime-contracts/decision-advice'
import { contribute } from '@notrecode/kernel/contribution'
import { minIdPrefix, resolveIdPrefix } from '@notrecode/kernel/id-prefix'
import { type Invocation, CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape, Kernel, KernelHandle } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import type { Participant } from '@notrecode/kernel/invocation'
import { eventsPublish } from '@notrecode/mcp/contracts'
import { type CheckRun, CheckIsolationUnavailable, checksDone, checksList, checksRun, NoChecksDeclared } from '@notrecode/project-checks/contracts'
import { activity, type RunControl, RunScope, runKind } from '@notrecode/runs/authoring'
import { type ActivityTimedOut, runsCancel, runsGet, runsReconcile, runsStart, type RunSummary, type SkipRejected } from '@notrecode/runs/contracts'
import { migrate } from '@notrecode/storage'
import { messagesSend, type ParticipantRef, threadsGet } from '@notrecode/threads/contracts'
import { baseBookmarkName, workspacesGet, workspacesIntegrate, workspacesStack, workspacesStackDrop, workspacesStackLand } from '@notrecode/workspace/contracts'
import { Cause, Clock, Effect, FileSystem, Option, Path, PubSub, Schedule, Schema, Stream } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { SqlClient } from 'effect/sql'
import {
  type IntegrationEntry,
  type IntegrationPhase,
  type IntegrationPhases,
  IntegrationIdInvalid,
  IntegrationNotActionable,
  IntegrationNotCancellable,
  IntegrationNotFound,
  IntegrationStorageFailure,
  IntegrationQueueOptions,
  type IntegrationStatus,
  IntegrationSourcePinConflict,
  IntegrationWorkspaceUnavailable,
  integrationsCancel,
  integrationsEnqueue,
  integrationsList,
  integrationsMove,
  integrationsRetry,
  integrationsWatch,
  isSettled,
  operations,
} from './contracts.ts'
import { type TrustedPassKey, consultChecks, readTrustedPassKeys } from './cache-consult.ts'
import { exposures } from './exposures.ts'
import { failureLine } from './failure-line.ts'
import { withHostLock } from './host-lock.ts'
import { landingContributions } from './landing.ts'
import { FlakeAdvice, type FlakeAdviceVerdict } from './flake-advice.ts'
import { type ParkedStatus, parkedEvent, parkedStatuses, publishParkedIntegration } from './notification.ts'
import { makeEntryStore, migrations } from './store.ts'
import { queueUi } from './ui-metadata.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { HostLifetime } from '@notrecode/runtime-contracts/services'

/** Whether a settled entry parked: the only outcome its requester hears about. */
const isParked = (status: IntegrationStatus): status is ParkedStatus => parkedStatuses.some(parked => parked === status)

const runKindId = 'integrations.batch'
const serviceId = 'service:integrations'

/**
 * How long a target claim is believed without a renewal. A claim is the fence that says which process owns a landing, so
 * it has to expire on its own: a dead process stops renewing it, and only then may another one settle what it left.
 */
const claimLeaseMillis = 90_000
/** How often the pump renews the claim its batch holds, a third of the lease so one slow turn never loses it. */
const claimRenewMillis = 30_000

/** One unit of a batch: the entry it lands, the thread whose workspace gates it, and the description its revisions get. */
const BatchUnitRun = Schema.Struct({
  entryId: Schema.String,
  thread: Schema.String,
  description: Schema.optionalKey(Schema.String),
  /** The reviewed source the entry pinned: the commit its working copy must still be at for this attempt to stack it. */
  expectedSourceCommit: Schema.optionalKey(Schema.String),
})
type BatchUnitRun = typeof BatchUnitRun.Type

/** What a batch run needs: the units it lands and the target to drain again when it ends. */
const BatchRunInput = Schema.Struct({ target: Schema.String, units: Schema.Array(BatchUnitRun) })
type BatchRunInput = typeof BatchRunInput.Type

/** One entry's outcome in a batch. `requeued` is not a settled status: the entry went back in line, its base moved. */
const BatchResult = Schema.Struct({
  entryId: Schema.String,
  status: Schema.Literals(['landed', 'conflicted', 'refused', 'skipped', 'failed', 'requeued']),
  note: Schema.NullOr(Schema.String),
  conflicts: Schema.Array(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed<ReadonlyArray<string>>([]))),
  checkRunId: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed<string | null>(null))),
  failedChecks: Schema.Array(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed<ReadonlyArray<string>>([]))),
})
type BatchResult = typeof BatchResult.Type
/** What a batch settles an entry with: `requeued` is the one status that leaves it queued. */
type SettledRunStatus = Exclude<BatchResult['status'], 'requeued'>

const BatchRunOutput = Schema.Struct({ results: Schema.Array(BatchResult) })
type BatchRunOutput = typeof BatchRunOutput.Type

/** The gate's answer, turned into data so no failure escapes an activity. */
const ChecksOutput = Schema.Struct({
  verdict: Schema.Literals(['passed', 'skipped', 'refused']),
  checkRunId: Schema.NullOr(Schema.String),
  reason: Schema.String,
  /** The checks that failed in the batch and passed in the isolated rerun: the landing accepted a flake, and names it. */
  flaky: Schema.Array(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed<ReadonlyArray<string>>([]))),
  /** The required checks that failed last: the rerun's failures when it ran, the batch's otherwise. */
  failed: Schema.Array(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed<ReadonlyArray<string>>([]))),
  /** The first line the failing check printed: what the culprit's verdict carries, so a person reads the cause. */
  firstLine: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed(''))),
  /**
   * The judge's answer when `integration-queue.flakeAdvice` asked about an accepted flake, and null when nobody was
   * asked. Recorded on the entry, never acted on: the gate's verdict stands.
   */
  advice: Schema.NullOr(FlakeAdvice.Verdict).pipe(Schema.withDecodingDefaultKey(Effect.succeed<FlakeAdviceVerdict | null>(null))),
  /**
   * The one isolated timeout-only rerun this verdict rests on, when one ran: the receipt it was decided against, the
   * receipt it produced, and the check ids it ran with their `timeoutRerunArgs`. Null when no rerun happened, so a
   * verdict decided by a second run is never indistinguishable from one that was not.
   */
  rerun: Schema.NullOr(Schema.Struct({ of: Schema.String, receipt: Schema.String, isolated: Schema.Array(Schema.String) })).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed<{ readonly of: string; readonly receipt: string; readonly isolated: ReadonlyArray<string> } | null>(null)),
  ),
  /**
   * The machine whose signed pass the gate accepted instead of running the checks, and null when the gate ran them. The
   * entry's note says `cached from <machine>`, so a landing nobody rechecked is never silent about it.
   */
  cachedFrom: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed<string | null>(null))),
})
type ChecksOutput = typeof ChecksOutput.Type

/** `workspaces.stack`'s answer, one unit per entry, turned into data. */
const StackOutput = Schema.Struct({
  error: Schema.NullOr(Schema.String),
  /** The target cannot hold a stack at all (a git base, a multi-repo project): it lands one entry at a time instead. */
  unsupported: Schema.Boolean,
  baseCommit: Schema.String,
  /** The commit the top of the stack is at: the gate's cache key for this tree. Empty when no unit could stack. */
  topCommit: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed(''))),
  units: Schema.Array(
    Schema.Struct({
      entryId: Schema.String,
      thread: Schema.String,
      /** The revision this unit lands: the change id its stack reported. */
      changeId: Schema.String,
      /** The commit the unit's tip was at after the stack; for a unit left alone, the commit it was found at. */
      commitId: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed(''))),
      conflicts: Schema.Array(Schema.String),
      upToDate: Schema.Boolean,
      /** The unit's working copy was not at its pinned source, so the stack left it alone: it is out of the batch. */
      sourceChanged: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
    }),
  ),
})
type StackOutput = typeof StackOutput.Type

/** The landing answer, likewise turned into data. */
const LandOutput = Schema.Struct({
  advanced: Schema.Boolean,
  baseMoved: Schema.Boolean,
  landedCommit: Schema.String,
  note: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
})
type LandOutput = typeof LandOutput.Type

/** `workspaces.integrate`'s rebase answer, for a target a stack cannot hold: turned into data the same way. */
const RebaseOutput = Schema.Struct({
  upToDate: Schema.Boolean,
  conflicts: Schema.Array(Schema.String),
  baseCommits: Schema.Record(Schema.String, Schema.String),
  note: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
})
type RebaseOutput = typeof RebaseOutput.Type

const ErrorInfo = Schema.Struct({
  _tag: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
  hint: Schema.optionalKey(Schema.String),
})
const decodeErrorInfo = Schema.decodeUnknownOption(ErrorInfo)

/** What a failure tells the reader: its tag plus its hint, or its message when it carries none. */
const describeFailure = (error: unknown) =>
  Option.match(decodeErrorInfo(error), {
    onNone: () => String(error),
    onSome: info => {
      const detail = info.hint ?? info.message
      return detail === undefined ? (info._tag ?? 'Error') : `${info._tag ?? 'Error'}: ${detail}`
    },
  })

/** Whether the target simply has nowhere to stack (a git base, a multi-repo project): it lands one entry at a time. */
const isStackUnsupported = (error: unknown) => Option.exists(decodeErrorInfo(error), info => info._tag === 'WorkspaceStackUnsupported')

/** A stored participant as a kernel `Participant`: `installation` is absent when a row has none. */
const asParticipant = (ref: ParticipantRef): Participant =>
  ref.installation === null ? { id: ref.id, kind: ref.kind } : { id: ref.id, kind: ref.kind, installation: ref.installation }

/** The person an invocation works for: a person is themselves, an agent or automation the person behind it. */
const personBehind = (participant: Participant): ParticipantRef => {
  if (participant.kind === 'human') return { id: participant.id, kind: 'human', installation: participant.installation ?? null }
  return participant.onBehalfOf === undefined
    ? { id: participant.id, kind: participant.kind, installation: participant.installation ?? null }
    : personBehind(participant.onBehalfOf)
}

const conflictLine = (revision: { readonly changeId: string; readonly description: string }) =>
  `${revision.changeId} ${revision.description.trim() === '' ? '(no description)' : revision.description}`

const parkedNote = (entry: IntegrationEntry, conflicts: ReadonlyArray<string>) =>
  `Integration ${entry.id.slice(0, 8)} onto ${entry.base} parked: the rebase left conflicts in ${conflicts.join(', ')}. Resolve them in the thread workspace (\`jj status\`, \`jj resolve\`), snapshot (\`notre workspaces snapshot ${entry.thread}\`), then \`notre integrations enqueue ${entry.thread}\`.`

const refusedText = (entry: IntegrationEntry, reason: string) =>
  entry.checkRunId === null
    ? `Integration ${entry.id.slice(0, 8)} onto ${entry.base} parked: the checks could not run: ${reason}. Fix the project checks (\`notre checks list\`), then \`notre integrations enqueue ${entry.thread}\`.`
    : `Integration ${entry.id.slice(0, 8)} onto ${entry.base} parked: the checks failed: ${reason}. Read the receipt with \`notre checks get ${entry.checkRunId}\`, fix, then enqueue again.`

const failedText = (entry: IntegrationEntry, note: string | null) =>
  `Integration ${entry.id.slice(0, 8)} onto ${entry.base} could not land: ${note ?? 'the landing did not say why'}. Enqueue again.`

/**
 * A target no stack can hold on a queue configured to publish: its only landing is local, and reporting that as a
 * landing would claim the base moved while the remote never heard of it.
 */
const localOnlyPushText = (entry: IntegrationEntry) =>
  `Integration ${entry.id.slice(0, 8)} onto ${entry.base} parked: ${entry.project} has no scratch bookmark to stack on (a git base or a multi-repo project), so the queue can only land it locally, and \`integration-queue.remote.push\` is on: a local landing would never reach the remote. Land it with \`notre workspaces integrate ${entry.thread}\` and push ${entry.base} yourself, or turn the queue’s \`remote.push\` off.`

/** The command that puts a thread back in line: every stranded row's recovery names it, in the user's own words. */
const enqueueCommand = (thread: string) => `\`notre integrations enqueue ${thread}\``

/**
 * A claim a dead process left, and nothing else: it was taken (the entry is `running`) but no landing started, so the
 * recovery names the command to queue the thread again instead of replaying a landing whose side effects are unknown.
 */
const claimGapText = (entry: IntegrationEntry) =>
  `Integration ${entry.id.slice(0, 8)} onto ${entry.base} never started: the queue claimed it and stopped before the landing began, and a landing is never replayed from its claim. Inspect ${entry.base}, then run ${enqueueCommand(entry.thread)}.`

/** A landing that started and whose run ended without settling its row: the run's own words, then what to do. */
const strandedText = (entry: IntegrationEntry, reason: string) =>
  `Integration ${entry.id.slice(0, 8)} onto ${entry.base} stopped mid-landing: ${reason}. Inspect ${entry.base} (\`notre integrations list\`), then run ${enqueueCommand(entry.thread)}.`

/** The note a live landing carries once someone asked for its cancel: the driver applies it at its next boundary. */
const cancelRequestedNote = 'cancel requested: the running landing applies it at its next activity boundary'

/**
 * What a one-shot `notre integrations enqueue` records: the entry is durable, and the pump belongs to a process that
 * outlives the call, so the row names the command that starts it instead of pretending a landing began.
 */
const waitForServe =
  'queued: a one-shot command does not pump the queue, so the landing starts when this installation’s long-lived runtime picks it up — start it with `notre serve`, then follow the entry with `notre integrations list`.'

const flakyText = (entry: IntegrationEntry, flaky: ReadonlyArray<string>) =>
  `Integration ${entry.id.slice(0, 8)} onto ${entry.base} landed with a flake: ${flaky.join(', ')} failed in the batch and passed alone. Read the receipt with \`notre checks get\` if it fails again.`

/** What a landed entry carries: the cache's line when it skipped the checks, or the flake line when it accepted one. */
const landedNote = (entry: IntegrationEntry, gateResult: ChecksOutput) => {
  const cached = gateResult.cachedFrom === null ? null : `cached from ${gateResult.cachedFrom}`
  if (gateResult.flaky.length === 0) return gateResult.verdict === 'skipped' ? gateResult.reason : cached
  const flake = flakyText(entry, gateResult.flaky)
  return gateResult.advice === null ? flake : `${flake} ${FlakeAdvice.text(gateResult.advice)}`
}

const exhaustedText = (entry: IntegrationEntry, note: string | null) =>
  `Integration ${entry.id.slice(0, 8)} onto ${entry.base} could not land: its base moved under all ${entry.attempts} attempt(s) (\`integration-queue.maxAttempts\`). ${note ?? 'the landing did not say why'} Enqueue again once the base settles.`

/**
 * A pinned unit whose working copy moved away from the commit a person reviewed. The pin is never refreshed from the
 * workspace: landing the new revision is a decision the person makes again, so the recovery names that exact command.
 */
const sourceChangedText = (entry: IntegrationEntry, actual: string) => {
  const reviewed = entry.expectedSourceCommit === null || entry.expectedSourceCommit === undefined ? 'nothing' : entry.expectedSourceCommit.slice(0, 12)
  const found = actual === '' ? 'a revision the workspace no longer reports' : actual
  const pin = actual === '' ? '<commit id>' : actual
  return `Integration ${entry.id.slice(0, 8)} onto ${entry.base} parked: the expected source moved since it was reviewed (reviewed ${reviewed}, the working copy is at ${found}), so nothing of thread ${entry.thread} was stacked or checked. Review the new revision, then run \`notre integrations enqueue ${entry.thread} --expected-source-commit ${pin}\`.`
}

const recoveryText = (entry: IntegrationEntry) =>
  entry.status === 'conflicted'
    ? parkedNote(entry, entry.conflicts)
    : entry.status === 'refused'
      ? refusedText(entry, entry.note ?? 'a required check failed')
      : failedText(entry, entry.note)

/**
 * The integration queue: opt-in (`enabledByDefault: false` at the builtin). `integrations.enqueue` records an entry and
 * forks a pump; the pump claims one entry per target (SQLite enforces `integration_one_running`), sets the entry's run
 * id and starts the durable run `integrations.entry`, which rebases with `land: false`, runs the project checks, then
 * lands with `expectedBaseCommits` from the rebase. A conflict or a failing check parks the entry and posts the
 * recovery to the thread; a base that moved under the landing requeues the same entry while its attempts last. Setup needs the `SqlClient`; it uses workspace, runs, project-checks, threads
 * and inbox when they are loaded.
 */
export const integrationQueuePlugin = (options: IntegrationQueueOptions = {}) =>
  definePlugin({
    id: 'integration-queue',
    version: '0.1.0',
    operations,
    setup: Effect.gen(function* () {
      const settings = yield* Schema.decodeUnknownEffect(IntegrationQueueOptions)(options)
      const sql = yield* SqlClient.SqlClient
      // The host lock is a `flock` child: taken once at setup, provided to the one call site that spawns it.
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      // The fleet view reads and edits the queue files the shell consumer owns: the same Effect platform services.
      const fileSystem = yield* FileSystem.FileSystem
      const pathService = yield* Path.Path
      yield* migrate({ plugin: 'integration-queue', migrations })
      const store = makeEntryStore(sql)
      // Watchers only need the current entries: a slow one loses old changes, never the newest.
      const changes = yield* PubSub.sliding<IntegrationEntry>(64)
      const handle = yield* KernelHandle
      const forkScope = yield* Effect.scope
      const paused = settings.paused === true
      // A one-shot boot submits and returns: a pump forked into it would die with the process and leave its target
      // claimed, so `notre serve` (or any long-lived runtime) is the only host that pumps. A property of the host, never
      // a setting: a setting cannot turn a durable pump into a fork scoped to a one-shot process.
      const submitOnly = (yield* HostLifetime).submitOnly === true
      const requireChecks = settings.requireChecks === true
      const notify = settings.notify !== false
      // Attempts one entry gets when the base moves under it: two by default, the first attempt and one more.
      const maxAttempts = settings.maxAttempts ?? 2
      // How many queued entries of one target the queue stacks and gates together: four by default, 1 lands one at a time.
      const batchSize = settings.batchSize ?? 4
      // Whether an accepted flake is put to a judge: off by default, since the advice spends tokens per flake.
      const flakeAdvice = settings.flakeAdvice ?? 'off'
      // The path every participating installation on this host holds while it lands: off by default, which serializes
      // one host's targets on nothing.
      const hostLockPath = settings.hostLockPath
      // The remote the base comes from and goes back to: off by default, which is a queue that only touches local bookmarks.
      const remote = settings.remote
      const remoteName = remote?.name ?? 'origin'
      const fetchBase = remote !== undefined && remote.fetch !== false
      const pushBase = remote !== undefined && remote.push !== false
      // Run ids a queue pump in this process is driving right now. The run's own `ensuring` only pumps when it ended a
      // run nobody here drives (one a restart recovered); otherwise the pump that started it continues the loop itself.
      const driving = new Set<string>()

      const serviceInvocation = (entry: IntegrationEntry): Invocation => ({
        participant: { id: serviceId, kind: 'service', onBehalfOf: asParticipant(entry.requestedBy) },
        scope: { thread: entry.thread },
        correlationId: `integration:${entry.id}`,
      })

      /** Settles an entry once and tells watchers; a replay or a second process settles nothing twice. */
      const settle = (
        entry: IntegrationEntry,
        outcome: {
          readonly status: IntegrationStatus
          readonly note: string | null
          readonly conflicts?: ReadonlyArray<string> | undefined
          readonly checkRunId?: string | null | undefined
          readonly failedChecks?: ReadonlyArray<string> | undefined
          /** What the landing spent per phase: written with this row's settle, never as a call of its own. */
          readonly phases?: IntegrationPhases | undefined
        },
      ) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const settled = yield* store.settle({
            id: entry.id,
            status: outcome.status,
            note: outcome.note,
            conflicts: outcome.conflicts ?? entry.conflicts,
            checkRunId: outcome.checkRunId ?? entry.checkRunId,
            failedChecks: outcome.failedChecks,
            phases: outcome.phases,
            now,
          })
          if (settled !== undefined) yield* PubSub.publish(changes, settled)

          return settled ?? entry
        })

      /**
       * Puts a running entry back in line because the base moved under its landing: one attempt more, the same row, and
       * the same place in the queue. The pump that started the run claims it again.
       */
      const requeue = (entry: IntegrationEntry, note: string | null) =>
        Effect.gen(function* () {
          const requeued = yield* store.requeue({ id: entry.id, note })
          if (requeued !== undefined) yield* PubSub.publish(changes, requeued)

          return requeued ?? entry
        })

      /** Best effort: a missing plugin or a local failure is logged, never a reason to fail the run. */
      const notifyEntry = (entry: IntegrationEntry) =>
        Effect.gen(function* () {
          if (!isParked(entry.status)) return false
          const kernel = yield* Kernel
          const as = serviceInvocation(entry)
          // The event feeds automations, so it goes out whatever `notify` says about telling a person.
          const events = yield* Effect.option(kernel.operation(eventsPublish.id))
          if (Option.isSome(events))
            yield* kernel.invoke(eventsPublish, parkedEvent.of(entry)).pipe(
              withInvocation(as),
              Effect.catchCause(cause =>
                Effect.logWarning(
                  `integration ${entry.id}: the parked event was not published; it is still ${entry.status}, read it with \`notre integrations list\``,
                  cause,
                ),
              ),
            )
          if (!notify) return false
          const text = recoveryText(entry)
          const threads = yield* Effect.option(kernel.operation(messagesSend.id))
          if (Option.isSome(threads))
            yield* kernel.invoke(messagesSend, { thread: entry.thread, parts: [{ _tag: 'Text', text }] }).pipe(
              withInvocation(as),
              Effect.catchCause(cause =>
                Effect.logWarning(
                  `integration ${entry.id}: the recovery was not posted to thread ${entry.thread}; it is still ${entry.status}, read it with \`notre integrations list\``,
                  cause,
                ),
              ),
            )
          // One neutral event: a center stores it if one is loaded, and nothing happens when it is not.
          yield* publishParkedIntegration({
            participant: entry.requestedBy,
            title: `Integration ${entry.id.slice(0, 8)} ${entry.status}`,
            body: text,
            thread: entry.thread,
            entry: entry.id,
            status: entry.status,
          }).pipe(
            withInvocation(as),
            Effect.catchCause(cause =>
              Effect.logWarning(
                `integration ${entry.id}: the requester was not notified; it is still ${entry.status}, read it with \`notre integrations list\``,
                cause,
              ),
            ),
          )

          return true
        }).pipe(Effect.catchCause(cause => Effect.as(Effect.logWarning(`integration ${entry.id}: the recovery was not posted`, cause), false)))

      const checksUnavailable = (reason: string): ChecksOutput => ({
        verdict: requireChecks ? 'refused' : 'skipped',
        checkRunId: null,
        reason,
        flaky: [],
        failed: [],
        firstLine: '',
        advice: null,
        cachedFrom: null,
        rerun: null,
      })

      /** A checks run that died leaves no receipt: no landing, and the cause goes into the entry's note. */
      const checksCrashed = (cause: unknown): ChecksOutput => ({
        verdict: 'refused',
        checkRunId: null,
        reason: `the checks crashed before deciding: ${describeFailure(cause)}`,
        flaky: [],
        failed: [],
        firstLine: '',
        advice: null,
        cachedFrom: null,
        rerun: null,
      })

      /** The required checks a receipt says failed, in declared order: the isolated rerun runs exactly these. */
      const failingChecks = (receipt: CheckRun) => receipt.results.filter(result => result.required && result.status !== 'passed').map(result => result.checkId)

      /** The line a failed required check printed that says what failed: the verdict of a bisected culprit, in its words. */
      const firstFailureLine = (receipt: CheckRun) => {
        for (const result of receipt.results.filter(each => each.required && each.status !== 'passed')) {
          const line = failureLine(result.output)
          if (line !== '') return line
        }
        return ''
      }

      /** The check ids a gate on `thread` would run: the queue's own list when it names one, else the declared ones. */
      const gatedChecks = (kernel: KernelShape, thread: string) =>
        Effect.gen(function* () {
          if (settings.checks !== undefined) return [...settings.checks]
          if (Option.isNone(yield* Effect.option(kernel.operation(checksList.id)))) return []
          const listed = yield* Effect.result(kernel.invoke(checksList, { threadId: thread }))

          return listed._tag === 'Success' ? listed.success.checks.map(check => check.id) : []
        })

      /**
       * What the shared result cache says about a gate on `tree` in `thread`: the gate's `passed` answer when a pass a
       * trusted key signed covers every check it would run, and `None` when anything is left to prove. A partial hit runs
       * the whole gate: a receipt of a subset would fail `checks.done`, and half a receipt is not a landing's proof.
       */
      const cachedGate = (kernel: KernelShape, thread: string, tree: string, trusted: Effect.Effect<ReadonlyArray<TrustedPassKey>>) =>
        Effect.gen(function* () {
          // No tree to ask about (a target no stack holds), no cache loaded, or no declared checks: run them.
          if (tree === '' || Option.isNone(yield* Effect.option(kernel.operation('cache.get')))) return Option.none<ChecksOutput>()
          const checks = yield* gatedChecks(kernel, thread)
          if (checks.length === 0) return Option.none<ChecksOutput>()
          const consulted = yield* Effect.result(consultChecks({ kernel, treeHash: tree, checks, trusted: yield* trusted }))
          // A refusal is `CacheConsultUnavailable`, which the two guards above already exclude: run the checks rather
          // than fail a landing over a cache that could not answer.
          if (consulted._tag === 'Failure') return Option.none<ChecksOutput>()
          const answer = consulted.success
          if (answer.trouble !== null) yield* Effect.logWarning(`integration queue: ${answer.trouble}; every check runs for ${tree}`)

          if (answer.run.length > 0 || answer.cached.length === 0) return Option.none<ChecksOutput>()
          const signers = [...new Set(answer.cached.map(pass => pass.signer))].join(', ')
          return Option.some({
            verdict: 'passed' as const,
            checkRunId: null,
            reason: answer.note ?? `cached from ${signers}`,
            flaky: [],
            failed: [],
            firstLine: '',
            advice: null,
            cachedFrom: signers,
            rerun: null,
          } satisfies ChecksOutput)
        })

      /**
       * Whether the receipt proves its red was nothing but the runner's own per-test watchdog: every failed required
       * result carries the complete `tests.timeoutOnly` evidence. A mixed red, a killed run (no report at all), a stale
       * revision and a check that prints no reporter summary are all negatives — never "probably a timeout".
       */
      const provenTimeoutOnly = (receipt: CheckRun) => {
        const failed = receipt.results.filter(result => result.required && result.status !== 'passed')
        return failed.length > 0 && failed.every(result => result.tests?.timeoutOnly === true)
      }

      /**
       * Runs the project checks on the rebased tree; no declared checks is data, not a failure. One red may be given a
       * second look: the gate reruns once, on the same candidate and the same full selection, with the project's own
       * `timeoutRerunArgs` for the checks that failed (`checks.run`'s `isolatedTimeoutChecks`) — and only when the
       * receipt proves every failed required check was the runner's watchdog. A passing rerun is a flake the landing
       * accepts and names; a red rerun refuses. A mixed, killed, unknown or moved-candidate red is never rerun, and no
       * cached pass stands in for the rerun. `tree` is the stacked tip the checks would run on: a signed pass for
       * exactly it skips the run, and its absence proves nothing.
       */
      const runChecks = (kernel: KernelShape, thread: string, tree: string, trusted: Effect.Effect<ReadonlyArray<TrustedPassKey>>) => {
        /** One `checks.run` over `checkIds` (the whole selection when undefined), plus the verdict it leaves. */
        const attempt = (checkIds: ReadonlyArray<string> | undefined, isolated?: ReadonlyArray<string>) =>
          Effect.gen(function* () {
            const base = { threadId: thread }
            const selection = checkIds === undefined ? base : { ...base, checks: [...checkIds] }
            const receipt = yield* kernel.invoke(checksRun, isolated === undefined ? selection : { ...selection, isolatedTimeoutChecks: [...isolated] })
            const done = yield* kernel.invoke(checksDone, { threadId: thread })

            return { receipt, done }
          })
        /** A receipt's verdict as the gate reports it: what a bisection, a refusal and a landing all read. */
        const refused = (
          receipt: CheckRun,
          reason: string,
          rerun: ChecksOutput['rerun'],
          firstLine = firstFailureLine(receipt),
          failedChecks = failingChecks(receipt),
        ): ChecksOutput => ({
          verdict: 'refused',
          checkRunId: receipt.id,
          reason,
          flaky: [],
          failed: [...failedChecks],
          firstLine,
          advice: null,
          cachedFrom: null,
          rerun,
        })
        return Effect.gen(function* () {
          if (Option.isNone(yield* Effect.option(kernel.operation(checksRun.id)))) return checksUnavailable('no project-checks plugin is loaded')
          const cached = yield* cachedGate(kernel, thread, tree, trusted)
          if (Option.isSome(cached)) return cached.value
          const selection = settings.checks === undefined ? undefined : [...settings.checks]
          return yield* attempt(selection).pipe(
            Effect.flatMap(first => {
              const failed = failingChecks(first.receipt)
              if (first.done.done)
                return Effect.succeed({
                  verdict: 'passed' as const,
                  checkRunId: first.receipt.id,
                  reason: first.done.reason,
                  flaky: [],
                  failed: [],
                  firstLine: '',
                  advice: null,
                  cachedFrom: null,
                  rerun: null,
                } satisfies ChecksOutput)
              // A receipt that is not done without a failed check (a stale revision, a skipped required check) has nothing
              // to rerun, and a red that is not watchdog-only has nothing a second run could explain: the reason says
              // what to fix either way.
              if (failed.length === 0 || !provenTimeoutOnly(first.receipt)) return Effect.succeed(refused(first.receipt, first.done.reason, null))
              // The one rerun: the same full selection, the failed ids on their configured `timeoutRerunArgs`.
              return attempt(selection, failed).pipe(
                Effect.map(second => {
                  const rerun = { of: first.receipt.id, receipt: second.receipt.id, isolated: [...failed] }
                  // Both receipts have to describe the same candidate: a rerun that started on another tree proves
                  // nothing about the tree the gate refused (`null` is a target no VCS reports, so nothing to compare).
                  if (first.receipt.revision !== null && second.receipt.revision !== first.receipt.revision)
                    return refused(
                      second.receipt,
                      `the candidate moved between the gate and its rerun: the rerun read ${second.receipt.revision?.slice(0, 12) ?? 'no revision'} after the gate read ${first.receipt.revision.slice(0, 12)}`,
                      rerun,
                      '',
                      failed,
                    )
                  if (second.done.done)
                    return {
                      verdict: 'passed' as const,
                      checkRunId: second.receipt.id,
                      reason: second.done.reason,
                      flaky: [...failed],
                      failed: [],
                      firstLine: '',
                      advice: null,
                      cachedFrom: null,
                      rerun,
                    } satisfies ChecksOutput
                  // The second look saw the same red: the gate's own receipt stays the evidence, the rerun is recorded.
                  return {
                    ...refused(
                      first.receipt,
                      `${second.done.reason}; the isolated timeout rerun of ${failed.join(', ')} failed too`,
                      rerun,
                      firstFailureLine(second.receipt),
                    ),
                  } satisfies ChecksOutput
                }),
                // A check with no `timeoutRerunArgs` cannot be rerun that way: the red stands, and nothing ran twice.
                Effect.catchTag('CheckIsolationUnavailable', (error: CheckIsolationUnavailable) =>
                  Effect.succeed(refused(first.receipt, `${error.message}: ${error.hint}`, null)),
                ),
              )
            }),
            Effect.catchTag('NoChecksDeclared', (error: NoChecksDeclared) => Effect.succeed(checksUnavailable(error.message))),
            // Only `NoChecksDeclared` and a missing plugin mean "nothing to check". A crash or a storage failure leaves no
            // verdict, so the landing is refused with its cause instead of going ahead untested.
            Effect.catchCause(cause => Effect.succeed(checksCrashed(Cause.squash(cause)))),
          )
        })
      }

      /** The run ended: continue its target's queue, unless the pump that started it is still here and will loop itself. */
      const pumpAfterRun = (runId: Option.Option<string>, target: string) =>
        Effect.gen(function* () {
          if (Option.exists(runId, current => driving.has(current))) return
          const kernel = yield* Kernel
          yield* Effect.forkIn(drain(kernel, target), forkScope)
        })

      /** A run that ended without settling its entry (it failed, was cancelled, or its driver died) settles it here. */
      const settleAfterRun = (entry: IntegrationEntry, run: RunSummary) =>
        run.state === 'cancelled'
          ? settle(entry, { status: 'cancelled', note: 'the run was cancelled' })
          : settle(entry, { status: 'failed', note: `run ${run.runId} ended ${run.state}${run.reason === null ? '' : `: ${run.reason}`}` })

      /**
       * One batch at a time per target: claim every queued entry the batch size allows, run them together, then look
       * again. The claim is one row per target (`integration_batches`) carrying a fenced token and an expiry, so a second
       * process starts nothing here, and the claim of a process that stopped renewing it expires instead of holding the
       * target forever. Renewing while the batch runs is what keeps a live owner's claim believed.
       */
      const drainLoop = (kernel: KernelShape, target: string): Effect.Effect<void, IntegrationStorageFailure> => {
        const loop: Effect.Effect<void, IntegrationStorageFailure> = Effect.gen(function* () {
          if (paused || submitOnly) return
          const token = WallClock.randomId()
          const now = yield* Clock.currentTimeMillis
          const claimed = yield* store.claimBatch(target, batchSize, now, { token, expiresAt: now + claimLeaseMillis })
          if (claimed.length === 0) {
            // Another owner holds this target: its claim is not ours to unlink, and the release only frees a claim whose
            // entries are all settled. The next enqueue, or the next boot, looks again.
            const holder = yield* store.claimOf(target)
            if (holder !== undefined)
              yield* Effect.logDebug(
                `integration target ${target}: ${holder.runId === null ? 'a claim holds it before its run started' : `its landing ${holder.runId} runs elsewhere`}; not claiming it`,
              )
            yield* store.releaseBatch(target, token)
            return
          }
          const renewal = Effect.repeat(
            Effect.flatMap(Clock.currentTimeMillis, at => store.renewBatch(target, token, at + claimLeaseMillis)),
            Schedule.spaced(claimRenewMillis),
          )
          yield* Effect.scoped(
            Effect.gen(function* () {
              // Until the batch ends the claim is renewed; the scope interrupts the renewal on the way out.
              yield* Effect.forkScoped(renewal)
              yield* runBatch(kernel, target, claimed, token).pipe(
                // The batch row is the claim: freeing it must never fail the pump, or the target stays held.
                Effect.ensuring(
                  store
                    .releaseBatch(target, token)
                    .pipe(Effect.catchCause(cause => Effect.logWarning(`integration target ${target}: its batch claim could not be released`, cause))),
                ),
              )
            }),
          )
          return yield* loop
        })
        return loop
      }

      /** What `runs.start` answered: the run summary, or what refused it. */
      type StartedRun = { readonly _tag: 'Success'; readonly success: RunSummary } | { readonly _tag: 'Failure'; readonly failure: unknown }

      /** The rows a run means to settle: whatever it left unsettled is settled here, so a batch never loses an entry. */
      const settleLeftovers = (kernel: KernelShape, claimed: ReadonlyArray<IntegrationEntry>, started: StartedRun) =>
        Effect.gen(function* () {
          const after = yield* Effect.forEach(claimed, entry => store.get(entry.id), { concurrency: 1 })
          yield* Effect.forEach(
            after,
            entry =>
              Effect.gen(function* () {
                if (entry === undefined || isSettled(entry.status)) return
                if (started._tag === 'Failure') {
                  yield* settle(entry, { status: 'failed', note: `the run did not start: ${describeFailure(started.failure)}` })
                  return
                }
                // `queued` again means the run requeued it on purpose: the loop claims it next, it is not a lost run.
                if (entry.status !== 'queued') yield* settleAfterRun(entry, started.success)
              }),
            { discard: true, concurrency: 1 },
          )
        })

      /** Starts one batch run for the entries just claimed, driving them as `service:integrations`. */
      const runBatch = (kernel: KernelShape, target: string, claimed: ReadonlyArray<IntegrationEntry>, token: string) =>
        Effect.gen(function* () {
          const [lead] = claimed
          if (lead === undefined) return
          // One run per attempt: a requeued entry starts a new run, and a settled run id cannot be reused.
          const runId = `integration:${lead.id}:${lead.attempts}`
          yield* store.setRunIds(
            claimed.map(entry => entry.id),
            runId,
          )
          // The claim records the run it started, so a restart tells a landing in flight from one that never began.
          yield* store.setBatchRun(target, token, runId)
          yield* Effect.forEach(claimed, entry => PubSub.publish(changes, { ...entry, status: 'running', runId, startedAt: entry.startedAt }), {
            discard: true,
          })
          const units: ReadonlyArray<BatchUnitRun> = claimed.map(entry => {
            const unit = { entryId: entry.id, thread: entry.thread }
            const described = entry.description === null ? unit : { ...unit, description: entry.description }
            const pin = entry.expectedSourceCommit
            // The pin travels with the durable run, so a resumed attempt compares the same commit the enqueue recorded.
            return pin === null || pin === undefined ? described : { ...described, expectedSourceCommit: pin }
          })
          const input: BatchRunInput = { target, units: [...units] }
          driving.add(runId)
          const started = yield* Effect.result(
            kernel
              .invoke(runsStart, { kind: runKindId, input, threadId: lead.thread, runId })
              .pipe(withInvocation(serviceInvocation(lead)), Effect.ensuring(Effect.sync(() => driving.delete(runId)))),
          )
          yield* settleLeftovers(kernel, claimed, started)
        })

      /** One pump per target: the loop above, as the unit of work a span (and the test) can count. */
      const drain = (kernel: KernelShape, target: string): Effect.Effect<void, never, never> =>
        drainLoop(kernel, target).pipe(
          Effect.withSpan('integration queue drain', { attributes: { target } }),
          Effect.catchCause(cause => Effect.logWarning(`integration target ${target}: the queue could not claim its next batch`, cause)),
        )

      /** The states a batch run is still in flight in: anything else is terminal and has an output to read. */
      const inFlight = (state: RunSummary['state']) => ['queued', 'running', 'waiting', 'waitingApproval', 'paused'].includes(state)

      /**
       * A `running` entry a boot found. A claim whose run never started settles here with the command that queues the
       * thread again; a landing in flight is resumed through `runs.reconcile` — the exact run, on this entry's thread and
       * project, respecting a live lease — and settled from the run's own terminal output. A cancel recorded before the
       * crash is applied before anything else the recovery does.
       */
      const recoverOne = (kernel: KernelShape, entry: IntegrationEntry, options: { readonly reconcile: boolean }) =>
        Effect.gen(function* () {
          const cancelled = yield* store.cancelRequested(entry.id)
          const gap = () =>
            settle(entry, cancelled ? { status: 'cancelled', note: 'cancelled: its landing never started' } : { status: 'failed', note: claimGapText(entry) })
          if (entry.runId === null) return yield* gap()
          const before = yield* Effect.result(kernel.invoke(runsGet, { runId: entry.runId }))
          // No journal row for the run: the process stopped between the claim and `runs.start`, and a landing is never
          // replayed from its claim (a publish before the journal commit is ambiguous).
          if (before._tag === 'Failure') return yield* gap()
          if (cancelled) yield* kernel.invoke(runsCancel, { runId: entry.runId }).pipe(withInvocation(serviceInvocation(entry)), Effect.ignore)
          if (options.reconcile && inFlight(before.success.state)) {
            const reconciled = yield* Effect.result(
              kernel.invoke(runsReconcile, { runId: entry.runId, thread: entry.thread, project: entry.project }).pipe(withInvocation(serviceInvocation(entry))),
            )
            if (reconciled._tag === 'Failure')
              yield* Effect.logWarning(`integration ${entry.id}: run ${entry.runId} was not reconciled: ${describeFailure(reconciled.failure)}`)
          }
          const detail = yield* Effect.result(kernel.invoke(runsGet, { runId: entry.runId }))
          if (detail._tag === 'Failure') return yield* gap()
          const run = detail.success
          // A live driver owns it now (its lease was live, or the resume just started one): leave it, and its own settle.
          if (inFlight(run.state)) return
          if (cancelled) return yield* settle(entry, { status: 'cancelled', note: 'cancelled' })
          const output = yield* Effect.result(Schema.decodeUnknownEffect(BatchRunOutput)(run.output))
          const settled = output._tag === 'Success' ? output.success.results.find(result => result.entryId === entry.id) : undefined
          // A requeued entry is queued again, not settled: the boot pump below drains it like any other queued entry.
          if (settled !== undefined && settled.status !== 'requeued')
            return yield* settle(entry, {
              status: settled.status,
              note: settled.note,
              conflicts: settled.conflicts,
              checkRunId: settled.checkRunId,
              failedChecks: settled.failedChecks,
            })
          // A started run that ended without settling its row: its own words, plus the command that queues it again.
          return yield* settle(entry, {
            status: run.state === 'cancelled' ? 'cancelled' : 'failed',
            note:
              run.state === 'cancelled'
                ? 'the run was cancelled'
                : strandedText(entry, `run ${run.runId} ended ${run.state}${run.reason === null ? '' : `: ${run.reason}`}`),
          })
        }).pipe(Effect.catchCause(cause => Effect.logWarning(`integration ${entry.id}: it could not be recovered`, cause)))

      const workspaceOf = (kernel: KernelShape, thread: string) =>
        Effect.gen(function* () {
          if (Option.isNone(yield* Effect.option(kernel.operation(workspacesGet.id))))
            return yield* new IntegrationWorkspaceUnavailable({
              message: `thread ${thread} has no workspace to integrate`,
              hint: 'Enable the workspace plugin (workspace) so a thread has a workspace to land.',
            })
          return yield* kernel.invoke(workspacesGet, { thread }).pipe(
            Effect.mapError(
              error =>
                new IntegrationWorkspaceUnavailable({
                  message: `thread ${thread} has no workspace to integrate: ${describeFailure(error)}`,
                  hint: `Create it first (\`notre workspaces create ${thread} --project <path>\`), then enqueue again.`,
                }),
            ),
          )
        })

      const enqueue = (input: typeof integrationsEnqueue.input.Type) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const invocation = yield* CurrentInvocation
          const existing = yield* store.active(input.thread)
          if (existing !== undefined) {
            // One entry per thread in flight, so the pin it carries is the one that lands: a second enqueue naming another
            // reviewed commit would leave the caller believing a source nobody queued is what lands.
            const queued = existing.expectedSourceCommit ?? null
            if (queued !== (input.expectedSourceCommit ?? null))
              return yield* new IntegrationSourcePinConflict({
                thread: input.thread,
                id: existing.id,
                expectedSourceCommit: input.expectedSourceCommit ?? null,
                activeExpectedSourceCommit: queued,
                message: `thread ${input.thread} already has integration ${existing.id.slice(0, 8)} queued for a ${queued === null ? 'source nobody pinned' : `source pinned at ${queued}`}`,
                hint: `Cancel it (\`notre integrations cancel ${existing.id.slice(0, 8)}\`) and enqueue again to land another source, or read the queued one with \`notre integrations list ${input.thread}\`.`,
              })
            return existing
          }
          const workspace = yield* workspaceOf(kernel, input.thread)
          // An executor has no VCS on the worker, so it cannot describe: an enqueue that names no description lands under the
          // thread's title, and a title the queue cannot read falls back to a line that still names the thread.
          const title = Option.isNone(yield* Effect.option(kernel.operation(threadsGet.id)))
            ? ''
            : yield* kernel.invoke(threadsGet, { thread: input.thread }).pipe(
                Effect.map(thread => thread.title.trim().slice(0, 2_000)),
                Effect.orElseSucceed(() => ''),
              )
          const description = input.description ?? (title === '' ? `Land thread ${input.thread}` : title)
          const entry: IntegrationEntry = {
            id: WallClock.randomId(),
            thread: input.thread,
            project: workspace.project,
            base: baseBookmarkName(workspace.base),
            target: `${workspace.project}#${baseBookmarkName(workspace.base)}`,
            status: 'queued',
            attempts: 0,
            runId: null,
            description,
            requestedBy: personBehind(invocation.participant),
            enqueuedAt: yield* Clock.currentTimeMillis,
            startedAt: null,
            settledAt: null,
            checkRunId: null,
            conflicts: [],
            failedChecks: [],
            note: submitOnly ? waitForServe : null,
            expectedSourceCommit: input.expectedSourceCommit ?? null,
          }
          yield* store.insert(entry)
          yield* PubSub.publish(changes, entry)
          // A one-shot boot records the entry and stops there: a pump forked into it would die with the process and leave
          // this target claimed, so it names the host that pumps instead of starting one.
          if (submitOnly) return entry
          // `runs.start` drives synchronously: never on the caller's fiber, or a one-shot CLI would exit before the landing.
          yield* Effect.forkIn(drain(kernel, entry.target), forkScope)

          return entry
        })

      /**
       * The entry `raw` names: the full uuid, or any unique prefix of at least 8 characters, which is what
       * `integrations.list` prints. A short or shared prefix is refused with what to type instead.
       */
      const resolveEntry = (raw: string) =>
        Effect.gen(function* () {
          const resolution = yield* resolveIdPrefix({
            raw,
            candidates: prefix => Effect.map(store.matching(prefix), entries => entries.map(entry => entry.id)),
          })
          if (resolution._tag === 'TooShort')
            return yield* new IntegrationIdInvalid({
              id: resolution.prefix,
              reason: 'too-short',
              matches: [],
              message: `integration id ${resolution.prefix} is too short to name one entry`,
              hint: `Pass at least the first ${minIdPrefix} characters \`notre integrations list\` prints, or the full id.`,
            })
          if (resolution._tag === 'Ambiguous')
            return yield* new IntegrationIdInvalid({
              id: resolution.prefix,
              reason: 'ambiguous',
              matches: resolution.candidates,
              message: `integration id ${resolution.prefix} matches ${resolution.candidates.length} entries`,
              hint: `Pass a longer prefix or the full id: ${resolution.candidates.join(', ')}.`,
            })
          if (resolution._tag === 'None')
            return yield* new IntegrationNotFound({
              id: resolution.prefix,
              message: `no integration ${resolution.prefix}`,
              hint: 'List the queue with `notre integrations list`.',
            })
          const entry = yield* store.get(resolution.id)
          if (entry === undefined)
            return yield* new IntegrationNotFound({
              id: resolution.id,
              message: `no integration ${resolution.id}`,
              hint: 'List the queue with `notre integrations list`.',
            })

          return entry
        })

      const cancel = (input: typeof integrationsCancel.input.Type) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const entry = yield* resolveEntry(input.id)
          if (isSettled(entry.status))
            return yield* new IntegrationNotCancellable({
              id: entry.id,
              status: entry.status,
              message: `integration ${input.id.trim()} is already ${entry.status}`,
              hint: 'A settled entry is final; enqueue the thread again to try once more.',
            })
          // Recorded first: whatever happens to the process next, a recovery applies this before landing anything.
          yield* store.requestCancel(entry.id, cancelRequestedNote)
          if (entry.status === 'queued') return yield* settle(entry, { status: 'cancelled', note: 'cancelled before it started' })
          const detail = entry.runId === null ? undefined : yield* Effect.result(kernel.invoke(runsGet, { runId: entry.runId }))
          const live = detail !== undefined && detail._tag === 'Success' && inFlight(detail.success.state)
          if (entry.runId !== null) yield* kernel.invoke(runsCancel, { runId: entry.runId }).pipe(withInvocation(serviceInvocation(entry)), Effect.ignore)
          // A driver that is gone applies nothing: the cancel settles the row here, without waiting for another boot.
          if (!live) return yield* settle(entry, { status: 'cancelled', note: 'cancelled: its driver is gone' })

          // A live landing applies the signal at its next activity boundary: the row says so until it does.
          return (yield* store.get(entry.id)) ?? entry
        })

      /** A parked or cancelled entry goes back in line as a new entry of its thread, with the same description and pin. */
      const retry = (input: typeof integrationsRetry.input.Type) =>
        Effect.gen(function* () {
          const entry = yield* resolveEntry(input.id)
          if (!isSettled(entry.status) || entry.status === 'landed')
            return yield* new IntegrationNotActionable({
              id: entry.id,
              status: entry.status,
              action: 'retry',
              message: `integration ${entry.id.slice(0, 8)} is ${entry.status}: there is nothing to retry`,
              hint:
                entry.status === 'landed'
                  ? 'It landed already; enqueue the thread again to land newer work.'
                  : 'It is still in the queue; wait for it to settle.',
            })
          const pinned = entry.expectedSourceCommit ?? null
          const thread = { thread: entry.thread }
          const described = entry.description === null ? thread : { ...thread, description: entry.description }
          return yield* enqueue(pinned === null ? described : { ...described, expectedSourceCommit: pinned })
        })

      const notMovable = (entry: IntegrationEntry, why: string) =>
        new IntegrationNotActionable({
          id: entry.id,
          status: entry.status,
          action: 'move',
          message: `integration ${entry.id.slice(0, 8)} ${why}`,
          hint: 'Only a queued entry moves, within its own target’s line: `notre integrations list` shows the line.',
        })

      /** Reorders one target's waiting line; every entry whose place changed is published, so each open panel follows. */
      const move = (input: typeof integrationsMove.input.Type) =>
        Effect.gen(function* () {
          const entry = yield* resolveEntry(input.id)
          if (entry.status !== 'queued') return yield* notMovable(entry, `is ${entry.status}, not waiting`)
          const before = input.before === undefined ? undefined : yield* resolveEntry(input.before)
          if (before !== undefined && (before.status !== 'queued' || before.target !== entry.target))
            return yield* notMovable(before, `is not waiting in the line of ${entry.target}`)
          const line = (yield* store.list({ target: entry.target, status: ['queued'], limit: 500 })).map(each => each.id).filter(id => id !== entry.id)
          const at = before === undefined ? line.length : line.indexOf(before.id)
          const moved = yield* store.reorder(entry.target, [...line.slice(0, at), entry.id, ...line.slice(at)])
          yield* Effect.forEach(moved, each => PubSub.publish(changes, each), { discard: true })

          return moved
        })

      const watch = (input: typeof integrationsWatch.input.Type) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const subscription = yield* PubSub.subscribe(changes)
            const current = yield* store.list({ ...input, limit: 500 })

            return Stream.concat(
              Stream.fromIterable(current),
              Stream.fromSubscription(subscription).pipe(
                Stream.filter(
                  entry => (input.thread === undefined || entry.thread === input.thread) && (input.target === undefined || entry.target === input.target),
                ),
              ),
            )
          }),
        )

      // A restart resumes the queue: first the entries a dead process left `running`, then every target that has work.
      // Wait for this generation's runs and workspace operations, not the generation being replaced. A one-shot boot pumps
      // nothing at all (`submitOnly`): the pump belongs to the process that outlives the call, and a target it claimed
      // would otherwise wait for a restart that may never come.
      if (!paused && !submitOnly)
        yield* Effect.forkIn(
          Effect.flatMap(handle.ready, kernel =>
            Effect.gen(function* () {
              /**
               * A batch is one run, so the entries a dead process left are reconciled once per distinct run id: redriving
               * the same landing once per row would redo what the first drive settled.
               */
              const running = yield* store.running()
              const runsSeen = new Set<string>()
              yield* Effect.forEach(
                running,
                entry =>
                  Effect.gen(function* () {
                    const runId = entry.runId ?? `entry:${entry.id}`
                    const first = !runsSeen.has(runId)
                    runsSeen.add(runId)
                    yield* recoverOne(kernel, entry, { reconcile: first })
                  }),
                { discard: true, concurrency: 1 },
              )
              // A claim nobody renewed and no landing took: release exactly that claim, never one a live owner holds.
              const now = yield* Clock.currentTimeMillis
              yield* Effect.forEach(
                yield* store.expiredClaims(now),
                claim =>
                  claim.runId === null
                    ? store.releaseBatch(claim.target, claim.token ?? undefined)
                    : Effect.logWarning(
                        `integration target ${claim.target}: its claim expired while run ${claim.runId} still owns it; leaving it to that run's lease`,
                      ),
                { discard: true },
              )
              // The claims whose entries all settled are released here, after the recovery: releasing first is what held
              // a target whose dead landing had not been settled yet, so the entry queued behind it never started.
              yield* store.releaseStale()
              yield* Effect.forEach(yield* store.targetsWithQueued(), target => Effect.forkIn(drain(kernel, target), forkScope), { discard: true })
            }),
          ).pipe(Effect.catchCause(cause => Effect.logWarning('integration queue: it could not resume at boot', cause))),
          forkScope,
        )

      return [
        DecisionCallers.declare({
          plugin: 'integration-queue',
          callers: [
            {
              id: 'flake',
              question: 'Was the failure the gate accepted as a flake really a flake?',
              setting: 'integration-queue.flakeAdvice',
              active: flakeAdvice === 'decide',
            },
          ],
        }),
        contribute(integrationsEnqueue).impl({ name: 'sqlite', strength: 'default', run: enqueue }),
        contribute(integrationsList).impl({
          name: 'sqlite',
          strength: 'default',
          run: input => store.list({ ...input, limit: input.limit ?? 100 }),
        }),
        contribute(integrationsCancel).impl({ name: 'sqlite', strength: 'default', run: cancel }),
        contribute(integrationsRetry).impl({ name: 'sqlite', strength: 'default', run: retry }),
        contribute(integrationsMove).impl({ name: 'sqlite', strength: 'default', run: move }),
        contribute(integrationsWatch).impl({ name: 'pubsub', strength: 'default', run: watch }),
        ...runKind({
          kind: runKindId,
          description:
            'Lands a batch of queued thread integrations: stacks their revisions on one scratch bookmark at the target, runs the project checks once on the stack, then advances the target to the whole stack when the gate passes. A failing gate is bisected by prefix, so the culprit costs O(log N) gate runs and every other entry still lands; an entry that conflicts with the stack is taken out of the batch and landed alone afterwards. Runs only when the queue claimed the batch.',
          // The operation a user calls to queue one; the queue then starts this run. `runs.start` sits in `@default`, so
          // without the gate a paired device could rebase, check and land a thread in the owner's repository.
          startOperation: integrationsEnqueue.id,
          input: BatchRunInput,
          output: BatchRunOutput,
          run: input =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const scope = yield* RunScope
              // A git ref cannot carry the run id's colons: the bookmark is local, never pushed, and dropped when the run ends.
              const bookmark = `merge-queue/staging-${scope.runId.replace(/[^A-Za-z0-9._-]+/gu, '-')}`
              type BatchStep = Effect.Effect<void, IntegrationStorageFailure | RunControl | ActivityTimedOut | SkipRejected, Kernel | RunScope>
              const loaded = yield* Effect.forEach(
                input.units,
                unit => Effect.map(store.get(unit.entryId), entry => (entry === undefined ? undefined : { ...unit, entry })),
                { concurrency: 1 },
              )
              const units = loaded.flatMap(current => (current === undefined ? [] : [current]))
              const byId = new Map(units.map(unit => [unit.entry.id, unit.entry]))
              const results = new Map<string, BatchResult>()
              /** The commit a landing must still find: the stack's base, then each commit this batch landed. */
              let expected: string | null = null
              /**
               * The tree the last stack produced, as the commit id at its tip: what a gate asks the shared result cache
               * about. Empty until a stack holds a unit, so a target that lands one entry at a time never consults.
               */
              let tree = ''
              /**
               * The keys the gated project enrols (`tooling/cache/trusted-keys.json`), read once per batch: a project
               * that enrols none trusts no signed pass, and every check runs.
               */
              const trustedKeys = yield* Effect.cached(readTrustedPassKeys(units[0]?.entry.project ?? ''))
              let step = 0
              /** A stable, unique activity name across a replay: the body is deterministic, so the order repeats. */
              const key = (kind: string) => {
                step += 1
                return `${kind}:${step}`
              }

              /**
               * What each entry spent in each phase of its landing, in ms. Held here and written once, with the entry's
               * own settle: a gate costs no write of its own, which is what keeps the fast path fast.
               */
              const spent = new Map<string, { rebase: number | undefined; gates: Record<string, number>; push: number | undefined }>()
              /** The phase the run is in right now: the one a parked entry says it stopped in. */
              let phase: Exclude<IntegrationPhase, 'queued'> = 'rebase'
              /**
               * Runs one phase's work and books its duration against every entry the phase covered. Measured inside the
               * activity whose phase it is: a resumed run replays a committed activity without running its body, so a
               * replayed phase stays absent instead of claiming a wrong 0.
               */
              const timed = <A, E, R>(
                name: Exclude<IntegrationPhase, 'queued'>,
                book: (took: number) => void,
                work: Effect.Effect<A, E, R>,
              ): Effect.Effect<A, E, R> =>
                Effect.gen(function* () {
                  phase = name
                  const beganAt = yield* Clock.currentTimeMillis
                  const value = yield* work
                  book((yield* Clock.currentTimeMillis) - beganAt)

                  return value
                })
              /** Books `took` ms of `phase` onto every entry it covered: a stack or a landing that served several. */
              const bookPhase = (name: 'rebase' | 'push', covers: ReadonlyArray<string>, took: number) => {
                for (const id of covers) {
                  const known = spent.get(id) ?? { rebase: undefined, gates: {}, push: undefined }
                  spent.set(id, { ...known, [name]: (known[name] ?? 0) + took })
                }
              }
              /** Books one gate run onto every entry the gate saw, under the step name the run journaled it as. */
              const bookGate = (name: string, covers: ReadonlyArray<string>, took: number) => {
                for (const id of covers) {
                  const known = spent.get(id) ?? { rebase: undefined, gates: {}, push: undefined }
                  spent.set(id, { ...known, gates: { ...known.gates, [name]: (known.gates[name] ?? 0) + took } })
                }
              }
              /** One entry's phases, built field by field: a phase the entry never reached is left out, never a wrong 0. */
              type SpentPhases = {
                queued?: number
                rebase?: number
                gates?: Record<string, number>
                push?: number
                parkedIn?: IntegrationPhase
              }
              /**
               * What one entry spent, in the shape the row stores: the queue wait from the enqueue to the claim, each
               * phase it reached, and — when it parked — the phase it stopped in.
               */
              const phasesFor = (entry: IntegrationEntry, status: IntegrationStatus): IntegrationPhases => {
                const times = spent.get(entry.id)
                const gates = times?.gates ?? {}
                const phases: SpentPhases = {}
                if (entry.startedAt !== null) phases.queued = entry.startedAt - entry.enqueuedAt
                if (times?.rebase !== undefined) phases.rebase = times.rebase
                if (Object.keys(gates).length > 0) phases.gates = gates
                if (times?.push !== undefined) phases.push = times.push
                if (isParked(status)) phases.parkedIn = phase
                return phases
              }

              /** Settles one entry once, journals its recovery, and remembers what the run reports for it. */
              const record = (
                entry: IntegrationEntry,
                outcome: {
                  readonly status: SettledRunStatus
                  readonly note: string | null
                  readonly conflicts?: ReadonlyArray<string> | undefined
                  readonly checkRunId?: string | null | undefined
                  readonly failedChecks?: ReadonlyArray<string> | undefined
                },
              ) =>
                Effect.gen(function* () {
                  const phases = phasesFor(entry, outcome.status)
                  const settled = yield* settle(entry, { ...outcome, phases })
                  yield* activity(key('notify'), () => notifyEntry(settled), { output: Schema.Boolean })
                  // One line per landed entry, counts and durations only: what the landing spent, on the span already here.
                  if (outcome.status === 'landed')
                    yield* Effect.annotateCurrentSpan({
                      [`landed.${entry.id.slice(0, 8)}`]: `${phases.queued ?? 0}ms queued, ${phases.rebase ?? 0}ms rebase, ${Object.keys(phases.gates ?? {}).length} gates, ${phases.push ?? 0}ms push`,
                    })
                  results.set(entry.id, {
                    entryId: entry.id,
                    status: outcome.status,
                    note: outcome.note,
                    conflicts: [...(outcome.conflicts ?? settled.conflicts)],
                    checkRunId: outcome.checkRunId ?? settled.checkRunId,
                    failedChecks: [...(outcome.failedChecks ?? settled.failedChecks)],
                  })
                })

              /** What a stack says about one unit, with the entry it lands: what the rest of the body works on. */
              type Stacked = {
                readonly entry: IntegrationEntry
                readonly thread: string
                readonly changeId: string
                /** The commit the unit's tip was at after the stack; for a unit left alone, the commit it was found at. */
                readonly commitId: string
                readonly conflicts: ReadonlyArray<string>
                readonly upToDate: boolean
                /** The stack found the unit's working copy away from its pinned source and did not touch it. */
                readonly sourceChanged: boolean
              }
              const toStacked = (output: StackOutput): ReadonlyArray<Stacked> =>
                output.units.flatMap(unit => {
                  const entry = byId.get(unit.entryId)
                  return entry === undefined
                    ? []
                    : [
                        {
                          entry,
                          thread: unit.thread,
                          changeId: unit.changeId,
                          commitId: unit.commitId,
                          conflicts: unit.conflicts,
                          upToDate: unit.upToDate,
                          sourceChanged: unit.sourceChanged,
                        },
                      ]
                })
              /**
               * The entries whose pinned source this run has already read: the check is a first look, because everything
               * the batch stacks afterwards is the batch's own rewrite of that working copy.
               */
              const sourceChecked = new Set<string>()

              /** Builds (or rebuilds) the stack for `members` on the scratch bookmark: one gate run then sees them all. */
              /** One member of a stack: its thread, its entry, and the two optional things `workspaces.stack` takes. */
              type Member = {
                readonly thread: string
                readonly entryId: string
                readonly description?: string | undefined
                /** The revision the unit sits on now: the base unless it is restacked behind a unit already in the stack. */
                readonly from?: string | undefined
                /** The source a person reviewed, until this run has compared the unit's working copy against it. */
                readonly expectedSource?: string | undefined
              }
              /** One unit as `workspaces.stack` takes it: each optional key added only when this batch has something to say. */
              type StackUnitInput = {
                thread: string
                description?: string
                from?: string
                expectedSource?: string
              }
              /**
               * The member in the shape `workspaces.stack` takes: an absent optional key stays absent, and the pin is only
               * sent for a unit this run has not compared yet.
               */
              const unitOf = (input: Member): StackUnitInput => {
                const unit: StackUnitInput = { thread: input.thread }
                if (input.description !== undefined) unit.description = input.description
                if (input.from !== undefined) unit.from = input.from
                if (input.expectedSource !== undefined && !sourceChecked.has(input.entryId)) unit.expectedSource = input.expectedSource
                return unit
              }

              const stack = (members: ReadonlyArray<Member>, depth: number) =>
                activity(
                  key('stack'),
                  () =>
                    timed(
                      'rebase',
                      took =>
                        bookPhase(
                          'rebase',
                          members.map(member => member.entryId),
                          took,
                        ),
                      Effect.gen(function* () {
                        const units = members.map(unitOf)
                        const called = yield* Effect.result(
                          // The first stack of a batch starts on what the remote has; a restack inside it stays local.
                          depth === 0 && fetchBase
                            ? kernel.invoke(workspacesStack, { bookmark, units, fetch: { remote: remoteName } })
                            : kernel.invoke(workspacesStack, { bookmark, units }),
                        )

                        if (called._tag === 'Failure')
                          return {
                            error: describeFailure(called.failure),
                            unsupported: isStackUnsupported(called.failure),
                            baseCommit: '',
                            topCommit: '',
                            units: [],
                          } satisfies StackOutput
                        // Every pin this stack was given has now been compared: what the batch does to those working copies
                        // from here on is its own rewrite, never a source changing under the landing.
                        for (const member of members) if (member.expectedSource !== undefined) sourceChecked.add(member.entryId)
                        // A gate over this stack keys its cache lookup on exactly the tree the stack produced.
                        if (called.success.topCommit !== '') tree = called.success.topCommit
                        return {
                          error: null,
                          unsupported: false,
                          baseCommit: called.success.baseCommit,
                          topCommit: called.success.topCommit,
                          units: called.success.units.map(unit => ({
                            entryId: members.find(member => member.thread === unit.thread)?.entryId ?? '',
                            thread: unit.thread,
                            changeId: unit.changeId,
                            commitId: unit.commitId,
                            conflicts: unit.conflicts.map(conflictLine),
                            upToDate: unit.upToDate,
                            sourceChanged: unit.sourceChanged === true,
                          })),
                        } satisfies StackOutput
                      }),
                    ),
                  { output: StackOutput },
                ).pipe(Effect.withSpan('integration queue stack', { attributes: { batch: members.length, depth } }))

              /**
               * One gate run: the project checks on the tree the stack of `batch` produces, in its last unit's workspace.
               * A gate that accepted a flake for a single entry puts it to a judge when the setting asks, so the answer is
               * journaled with the gate it belongs to and the landing records it.
               */
              const gate = (batch: ReadonlyArray<Stacked>, last: Stacked, depth: number) => {
                const name = key('gate')
                return activity(
                  name,
                  () =>
                    timed(
                      'gates',
                      took =>
                        bookGate(
                          name,
                          batch.map(unit => unit.entry.id),
                          took,
                        ),
                      Effect.gen(function* () {
                        const result = yield* runChecks(kernel, last.thread, tree, trustedKeys)
                        if (!FlakeAdvice.due({ advice: flakeAdvice, size: batch.length, flaky: result.flaky })) return result
                        const advice = yield* FlakeAdvice.ask(kernel, { checks: result.flaky, size: batch.length, firstLine: result.firstLine })

                        return Option.isSome(advice) ? { ...result, advice: advice.value } : result
                      }),
                    ),
                  { output: ChecksOutput },
                ).pipe(Effect.withSpan('integration queue gate', { attributes: { batch: batch.length, depth } }))
              }

              /** Advances the target to `tip` when the base is still where the gate saw it. */
              const land = (tip: Stacked, covers: ReadonlyArray<string>, depth: number) =>
                activity(
                  key('land'),
                  () =>
                    timed(
                      'push',
                      took => bookPhase('push', covers, took),
                      Effect.gen(function* () {
                        const bounded =
                          expected === null
                            ? { thread: tip.thread, revision: tip.changeId }
                            : { thread: tip.thread, revision: tip.changeId, expectedBaseCommit: expected }
                        // One push: the base lands only if the commit the gate accepted reaches the remote unchanged. A remote
                        // that moved sends the entries back to the queue, which stacks and gates them again.
                        const landInput = pushBase ? { ...bounded, push: { remote: remoteName } } : bounded
                        const called = yield* Effect.result(kernel.invoke(workspacesStackLand, landInput))

                        if (called._tag === 'Failure')
                          return {
                            advanced: false,
                            baseMoved: false,
                            landedCommit: '',
                            note: null,
                            error: describeFailure(called.failure),
                          } satisfies LandOutput
                        const landed = called.success
                        // A push that published nothing is a failed landing, never a landed one: the tree the gate passed is
                        // not on the base.
                        const unpublished = !landed.pushed && !landed.baseMoved && landed.pushNote !== null
                        return {
                          advanced: landed.baseAdvanced,
                          baseMoved: landed.baseMoved,
                          landedCommit: landed.landedCommit,
                          note: landed.baseMoved
                            ? `\`${tip.entry.base}\` moved since the batch was stacked; nothing was landed. Enqueue again so the rebase and the checks see the new base.`
                            : unpublished
                              ? `\`${tip.entry.base}\` was not published: ${landed.pushNote}`
                              : null,
                          error: null,
                        } satisfies LandOutput
                      }),
                    ),
                  { output: LandOutput },
                ).pipe(Effect.withSpan('integration queue land', { attributes: { depth } }))

              /** One entry landing on its own: the entry it settles, the thread whose workspace it lands. */
              type Alone = {
                readonly entry: IntegrationEntry
                readonly thread: string
                readonly description?: string | undefined
              }

              /**
               * Rebases one entry onto the current base without moving it, for a target no stack can hold: a git branch
               * has no scratch bookmark to stack on, and a multi-repo project has no single repository.
               */
              const rebaseAlone = (unit: Alone, depth: number) =>
                activity(
                  key('rebase-alone'),
                  () =>
                    timed(
                      'rebase',
                      took => bookPhase('rebase', [unit.entry.id], took),
                      Effect.gen(function* () {
                        const rebaseInput = { thread: unit.thread, land: false }
                        const called = yield* Effect.result(
                          kernel.invoke(workspacesIntegrate, unit.description === undefined ? rebaseInput : { ...rebaseInput, description: unit.description }),
                        )

                        if (called._tag === 'Failure')
                          return { upToDate: false, conflicts: [], baseCommits: {}, note: null, error: describeFailure(called.failure) } satisfies RebaseOutput
                        return {
                          upToDate: called.success.upToDate,
                          conflicts: called.success.conflicts.map(conflictLine),
                          baseCommits: called.success.baseCommits,
                          note: called.success.note,
                          error: null,
                        } satisfies RebaseOutput
                      }),
                    ),
                  { output: RebaseOutput },
                ).pipe(Effect.withSpan('integration queue rebase alone', { attributes: { depth } }))

              /** Advances the target to one entry's rebased revision, refusing a base that moved since the rebase. */
              const landAlone = (unit: Alone, baseCommits: Record<string, string>, depth: number) =>
                activity(
                  key('land-alone'),
                  () =>
                    timed(
                      'push',
                      took => bookPhase('push', [unit.entry.id], took),
                      Effect.gen(function* () {
                        const landInput = { thread: unit.thread, expectedBaseCommits: baseCommits }
                        const called = yield* Effect.result(
                          kernel.invoke(workspacesIntegrate, unit.description === undefined ? landInput : { ...landInput, description: unit.description }),
                        )

                        if (called._tag === 'Failure')
                          return {
                            advanced: false,
                            baseMoved: false,
                            landedCommit: '',
                            note: null,
                            error: describeFailure(called.failure),
                          } satisfies LandOutput
                        return {
                          advanced: called.success.baseAdvanced,
                          baseMoved: called.success.baseMoved,
                          landedCommit: '',
                          note: called.success.baseMoved
                            ? `\`${unit.entry.base}\` moved since the entry was rebased; nothing was landed. Enqueue again so the rebase and the checks see the new base.`
                            : called.success.note,
                          error: null,
                        } satisfies LandOutput
                      }),
                    ),
                  { output: LandOutput },
                ).pipe(Effect.withSpan('integration queue land alone', { attributes: { depth } }))

              /** What a bisected culprit's verdict says: the gate, how big the batch was, and its first failing line. */
              const refusalNote = (gateResult: ChecksOutput, size: number) => {
                const failing = gateResult.failed.length === 0 ? 'the gate' : gateResult.failed.join(', ')
                const where = size === 1 ? 'alone' : `in a batch of ${size}`
                // A crash, a stale revision or a skipped required check has no failing line: its reason says what to fix.
                const detail = gateResult.firstLine !== '' ? gateResult.firstLine : gateResult.reason
                return `${failing} failed ${where}${detail === '' ? '' : `: ${detail}`}`
              }

              /** A base that moved under a landing is a lost race: the entries it stranded go back in line while attempts last. */
              const stall = (stranded: ReadonlyArray<Stacked>, note: string | null) =>
                Effect.gen(function* () {
                  // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each entry settles once, in queue order
                  for (const unit of stranded) {
                    if (unit.entry.attempts < maxAttempts) {
                      const again = yield* requeue(unit.entry, note)
                      results.set(unit.entry.id, {
                        entryId: unit.entry.id,
                        status: 'requeued',
                        note: again.note,
                        conflicts: [...unit.entry.conflicts],
                        checkRunId: unit.entry.checkRunId,
                        failedChecks: [...unit.entry.failedChecks],
                      })
                      continue
                    }
                    yield* record(unit.entry, { status: 'failed', note: exhaustedText(unit.entry, note) })
                  }
                })

              /** Lands the tip of `passed` after a passing gate, and settles those entries landed. */
              const landPassed = (passed: ReadonlyArray<Stacked>, tip: Stacked, gateResult: ChecksOutput, depth: number) =>
                Effect.gen(function* () {
                  const landed = yield* land(
                    tip,
                    passed.map(unit => unit.entry.id),
                    depth,
                  )
                  if (landed.error !== null) {
                    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each entry settles once, in queue order
                    for (const unit of passed) yield* record(unit.entry, { status: 'failed', note: `the landing failed: ${landed.error}` })
                    return false
                  }
                  if (landed.baseMoved) {
                    yield* stall(passed, landed.note)
                    return false
                  }
                  if (!landed.advanced) {
                    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each entry settles once, in queue order
                    for (const unit of passed) yield* record(unit.entry, { status: 'failed', note: failedText(unit.entry, landed.note) })
                    return false
                  }
                  expected = landed.landedCommit
                  // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each entry settles once, in queue order
                  for (const unit of passed)
                    yield* record(unit.entry, {
                      status: 'landed',
                      note: landedNote(unit.entry, gateResult),
                      checkRunId: gateResult.checkRunId,
                      failedChecks: gateResult.flaky,
                    })

                  return true
                })

              /**
               * A target no stack can hold lands its claimed entries one at a time: rebase one onto the base, gate it, land
               * it, then the next, so a git base or a multi-repo project still lands every entry the gate passes.
               */
              const landOneAtATime = (members: ReadonlyArray<Alone>, depth: number): BatchStep =>
                Effect.gen(function* () {
                  // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one entry lands at a time, in queue order
                  for (const unit of members) {
                    const rebase = yield* rebaseAlone(unit, depth)
                    if (rebase.error !== null) {
                      yield* record(unit.entry, { status: 'failed', note: `the rebase failed: ${rebase.error}` })
                      continue
                    }
                    if (rebase.upToDate) {
                      yield* record(unit.entry, { status: 'skipped', note: 'the workspace has no changes above its base' })
                      continue
                    }
                    if (rebase.conflicts.length > 0) {
                      yield* record(unit.entry, { status: 'conflicted', note: parkedNote(unit.entry, rebase.conflicts), conflicts: rebase.conflicts })
                      continue
                    }
                    // The gate reads the workspace this entry was rebased in: the unit stands in for a stack of one.
                    const alone: Stacked = {
                      entry: unit.entry,
                      thread: unit.thread,
                      changeId: '',
                      commitId: '',
                      conflicts: [],
                      upToDate: false,
                      sourceChanged: false,
                    }
                    const gateResult = yield* gate([alone], alone, depth)
                    if (gateResult.verdict === 'refused') {
                      yield* record(unit.entry, {
                        status: 'refused',
                        note: refusalNote(gateResult, 1),
                        checkRunId: gateResult.checkRunId,
                        failedChecks: gateResult.failed,
                      })
                      continue
                    }
                    const landed = yield* landAlone(unit, rebase.baseCommits, depth)
                    if (landed.error !== null) {
                      yield* record(unit.entry, { status: 'failed', note: `the landing failed: ${landed.error}` })
                      continue
                    }
                    if (landed.baseMoved) {
                      yield* stall([alone], landed.note)
                      continue
                    }
                    if (!landed.advanced) {
                      yield* record(unit.entry, { status: 'failed', note: failedText(unit.entry, landed.note) })
                      continue
                    }
                    yield* record(unit.entry, {
                      status: 'landed',
                      note: landedNote(unit.entry, gateResult),
                      checkRunId: gateResult.checkRunId,
                      failedChecks: gateResult.flaky,
                    })
                  }
                })

              /** Gates one stack, and bisects a red one by prefix so the culprit costs O(log N) runs. */
              const integrate = (stacked: ReadonlyArray<Stacked>, depth: number): BatchStep =>
                Effect.gen(function* () {
                  const last = stacked.at(-1)
                  if (last === undefined) return
                  const gateResult = yield* gate(stacked, last, depth)
                  if (gateResult.verdict !== 'refused') {
                    yield* landPassed(stacked, last, gateResult, depth)
                    return
                  }
                  if (stacked.length === 1) {
                    yield* record(last.entry, {
                      status: 'refused',
                      note: refusalNote(gateResult, 1),
                      checkRunId: gateResult.checkRunId,
                      failedChecks: gateResult.failed,
                    })
                    return
                  }
                  // Prefix bisection: [0, lo) is known good and landed, prefix `hi` is known red.
                  let lo = 0
                  let hi = stacked.length
                  let failing = gateResult
                  while (hi - lo > 1) {
                    const mid = Math.floor((lo + hi) / 2)
                    const prefix = stacked.slice(0, mid)
                    const probe = yield* gate(prefix, prefix.at(-1) ?? last, depth)
                    if (probe.verdict === 'refused') {
                      hi = mid
                      failing = probe
                      continue
                    }
                    const tip = prefix.at(-1)
                    if (tip !== undefined) yield* landPassed(prefix.slice(lo), tip, probe, depth)
                    lo = mid
                  }
                  const culprit = stacked[hi - 1]
                  if (culprit !== undefined)
                    yield* record(culprit.entry, {
                      status: 'refused',
                      note: refusalNote(failing, hi),
                      checkRunId: failing.checkRunId,
                      failedChecks: failing.failed,
                    })
                  const rest = stacked.slice(hi)
                  if (rest.length === 0) return
                  // The entries after the culprit are stacked on it: restack them on what landed and gate them again.
                  // What sits under each restacked unit: the culprit for the first one, the unit before it after that.
                  const rebuilt = yield* stack(
                    rest.map((unit, position) => ({
                      thread: unit.thread,
                      entryId: unit.entry.id,
                      from: position === 0 ? culprit?.changeId : rest[position - 1]?.changeId,
                    })),
                    depth + 1,
                  )
                  if (rebuilt.error !== null) {
                    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each entry settles once, in queue order
                    for (const unit of rest) yield* record(unit.entry, { status: 'failed', note: `the rebase failed: ${rebuilt.error}` })
                    return
                  }
                  yield* runStacked(toStacked(rebuilt), depth + 1)
                })

              /** Takes the stack's own verdicts: a conflicting or empty unit is settled, the rest are gated and landed. */
              const runStacked = (stacked: ReadonlyArray<Stacked>, depth: number): BatchStep =>
                Effect.gen(function* () {
                  const good: Array<Stacked> = []
                  // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each entry settles once, in queue order
                  for (const unit of stacked) {
                    // The reviewed source is gone: the unit is out of the batch, and no gate runs over it.
                    if (unit.sourceChanged) {
                      yield* record(unit.entry, { status: 'refused', note: sourceChangedText(unit.entry, unit.commitId) })
                      continue
                    }
                    if (unit.conflicts.length > 0) {
                      yield* record(unit.entry, { status: 'conflicted', note: parkedNote(unit.entry, unit.conflicts), conflicts: unit.conflicts })
                      continue
                    }
                    if (unit.upToDate) {
                      yield* record(unit.entry, { status: 'skipped', note: 'the workspace has no changes above its base' })
                      continue
                    }
                    good.push(unit)
                  }
                  if (good.length > 0) yield* integrate(good, depth)
                })

              const head = units[0]
              const body = Effect.gen(function* () {
                const built = yield* stack(
                  units.map(unit => ({
                    thread: unit.thread,
                    entryId: unit.entry.id,
                    description: unit.description,
                    expectedSource: unit.entry.expectedSourceCommit ?? undefined,
                  })),
                  0,
                )
                if (built.error !== null) {
                  // A target with nowhere to stack is not a failure: it lands its entries one at a time, in queue order.
                  if (!built.unsupported) {
                    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each entry settles once, in queue order
                    for (const unit of units) yield* record(unit.entry, { status: 'failed', note: `the rebase failed: ${built.error}` })
                    return
                  }
                  // Under `remote.push` the local-only fallback is not a landing: it would report a base the remote never
                  // received. Refuse before anything moves, and leave the queue's local-only behavior to a queue without one.
                  if (pushBase) {
                    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each entry settles once, in queue order
                    for (const unit of units) yield* record(unit.entry, { status: 'refused', note: localOnlyPushText(unit.entry) })
                    return
                  }
                  return yield* landOneAtATime(units, 0)
                }
                expected = built.baseCommit
                const stacked = toStacked(built)
                // An entry that conflicts with the stack is out of the batch and gets its own attempt afterwards.
                const leftovers = stacked.filter(unit => unit.conflicts.length > 0)
                yield* runStacked(
                  stacked.filter(unit => unit.conflicts.length === 0),
                  0,
                )
                // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each leftover lands alone, in queue order
                for (const leftover of leftovers) {
                  // No pin: the first stack of this run already compared it, and this unit's working copy is that stack's
                  // own rewrite (moved back onto the base), not a source changing under the landing.
                  const alone = yield* stack([{ thread: leftover.thread, entryId: leftover.entry.id, description: leftover.entry.description ?? undefined }], 1)
                  if (alone.error !== null) {
                    yield* record(leftover.entry, { status: 'failed', note: `the rebase failed: ${alone.error}` })
                    continue
                  }
                  yield* runStacked(toStacked(alone), 1)
                }
              }).pipe(
                Effect.ensuring(
                  head === undefined
                    ? Effect.void
                    : activity(
                        key('drop'),
                        () =>
                          kernel.invoke(workspacesStackDrop, { thread: head.thread, bookmark }).pipe(
                            Effect.map(dropped => dropped.dropped),
                            Effect.catchCause(() => Effect.succeed(false)),
                          ),
                        { output: Schema.Boolean },
                      ).pipe(Effect.ignore),
                ),
              )
              /**
               * The batch body, held under this host's landing lock when one is configured: the lock covers staging, the
               * gates, the publish and the scratch drop, and a body that cannot take it stages nothing. A resumed run
               * takes it too, because the body is what resumes.
               */
              const holdOnHost = (guarded: BatchStep): BatchStep =>
                hostLockPath === undefined
                  ? guarded
                  : withHostLock(hostLockPath, guarded).pipe(
                      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                      // Fail closed, with the recovery: nothing is stacked, gated or landed without the lock.
                      Effect.catchTag('HostLockUnavailable', error =>
                        Effect.gen(function* () {
                          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each entry settles once, in queue order
                          for (const unit of units) yield* record(unit.entry, { status: 'refused', note: `${error.message}. ${error.hint}` })
                        }),
                      ),
                    )
              yield* holdOnHost(body)

              const output: BatchRunOutput = { results: [...results.values()] }
              return output
            }).pipe(
              Effect.ensuring(
                Effect.flatMap(Effect.serviceOption(RunScope), runScope =>
                  pumpAfterRun(
                    Option.map(runScope, current => current.runId),
                    input.target,
                  ),
                ),
              ),
            ),
        }),
        whenLoaded(exposures),
        // Its panels (NN1): contributions, so a kernel without the layout plugin skips the declarations and still loads
        // the queue, and the page pays for an island only when its panel first draws.
        queueUi,
        // The fleet queue's reads and writes: off unless `fleet.queue` and `fleet.ledger` are set, and then the same
        // file and `.qadd.lock` the lead's scripts use, never a second queue.
        ...landingContributions({ fs: fileSystem, path: pathService, fleet: settings.fleet, spawner }),
      ]
    }),
  })
