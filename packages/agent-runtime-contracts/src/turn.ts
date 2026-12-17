import { ParticipantSchema } from '@notrecode/kernel/delegation'
import { Schema } from 'effect'
import { Count } from './count.ts'

/** What one CLI process produced. Thread messages are the durable output; this is the process activity's journal entry. */
export const ExternalProcessResult = Schema.Struct({
  exitCode: Schema.NullOr(Schema.Int),
  /** Set when the exit was a signal (an interrupt) instead of a code. */
  signal: Schema.NullOr(Schema.String),
  /** Lines that were not JSON in the protocol's shape; a diagnostic, never a failure by itself. */
  unhandledLines: Count,
  events: Count,
  /** Last lines of stderr, bounded: the recovery path names the CLI's own error. */
  stderr: Schema.String,
  /** The account the final attempt ran as, and the accounts that failed before it (quota or sign-in). */
  account: Schema.optionalKey(Schema.NullOr(Schema.String)),
  failedAccounts: Schema.optionalKey(Schema.Array(Schema.String)),
  /** `local`, or the worker the CLI ran on when the lease named one (`ExternalAccountLease.host`). */
  ranOn: Schema.optionalKey(Schema.String),
  /** Set when a remote turn hit its limit and the worker killed it: the limit that killed it, in milliseconds. */
  timedOutAfterMs: Schema.optionalKey(Count),
  /**
   * What a remote turn changed here: the files it wrote back into the workspace, and the paths it left untouched because
   * this side changed them while it ran. Absent for a local turn, an older worker, or a turn that changed nothing.
   */
  edits: Schema.optionalKey(
    Schema.Struct({
      changed: Count,
      conflicts: Schema.Array(Schema.String),
      /** The patch was cut at its cap, so the files after it were not applied. */
      truncated: Schema.Boolean,
    }),
  ),
})
export type ExternalProcessResult = typeof ExternalProcessResult.Type

/**
 * The executor a turn was started for: the fleet worker that holds `account`, and that account. A bound turn proves that
 * account's headroom, leases exactly it on exactly that worker, and refuses instead of running another account, another
 * worker or the CLI's ambient login. Never a profile path or a credential.
 */
const ExternalExecutionBinding = Schema.Struct({
  workerId: Schema.NonEmptyString,
  account: Schema.NonEmptyString,
  model: Schema.optionalKey(Schema.NonEmptyString),
})

/** The reasoning efforts notrecode names (`agent-loop.reasoningEffort`), which every effort-taking CLI accepts as they are. */
export const ExternalReasoningEffort = Schema.Literals(['low', 'medium', 'high'])
export type ExternalReasoningEffort = typeof ExternalReasoningEffort.Type

/** A running spend: what a CLI reported so far, in the units a usage row records. */
export const ExternalSpent = Schema.Struct({
  inputTokens: Count,
  outputTokens: Count,
  cachedTokens: Count,
  /** Absent on markers written before cache writes were reported: they read as 0. */
  cacheWriteTokens: Schema.optionalKey(Count),
  costMicros: Count,
})
export type ExternalSpent = typeof ExternalSpent.Type

/** The turn run's input. The body re-reads the thread between `after` and `through`, so no prompt text is journaled. */
export const ExternalTurnInput = Schema.Struct({
  threadId: Schema.String,
  agent: Schema.String,
  /** The participant the CLI acts for. */
  user: ParticipantSchema,
  /** The thread's project, so the usage this turn records is grouped under it. */
  project: Schema.optionalKey(Schema.String),
  /** Highest thread seq the previous turn answered; only messages after it are the new prompt. */
  after: Count,
  /** Highest thread seq this turn reads. Messages posted while it runs are the next turn's input. */
  through: Count,
  /** The CLI session to resume, or null for a fresh one. */
  sessionId: Schema.NullOr(Schema.String),
  /**
   * Why `sessionId` is null although the thread recorded a session: `asked` (agent.run with `freshSession`),
   * `model-changed` (a CLI that keeps a session's model was asked for another), `never-resumes` (the runtime opens a new
   * session every turn, so it gets no continuation brief). Absent: no session was recorded, or it is resumed.
   */
  freshCause: Schema.optionalKey(Schema.Literals(['asked', 'model-changed', 'never-resumes'])),
  /**
   * A wake turn (plans/work/claude-runtime.md S10): no message of its own, it reads what a warm Claude Code session printed
   * after its keeper's line `after` (a background task finished after the turn that started it) up to the session's next
   * result, and posts it on the thread.
   */
  wake: Schema.optionalKey(
    Schema.Struct({
      keeperId: Schema.String,
      after: Count,
      /** The run of the turn that armed the watcher: the wake folds only into another live turn, not that one. */
      armedBy: Schema.optionalKey(Schema.String),
    }),
  ),
  /** The account that session was created under; a different account starts a fresh session (its profile lacks it). */
  sessionAccount: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /**
   * The model alias the stored session was opened with, when the marker recorded one: a CLI that refuses `--model` on a
   * resume (Vibe) keeps running that alias, so a turn that selects none reports and stores this one instead of claiming
   * the runtime's default.
   */
  sessionModel: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** What the stored session had spent so far (`sessionSpentKind`), so this turn records only its own spend. */
  sessionSpent: Schema.optionalKey(ExternalSpent),
  /**
   * The model `agent.run { model }` asked this turn to run, frozen when the turn was claimed: the CLI's own flag carries
   * it, and a steering follow-up stays on the same model instead of resolving the thread again.
   */
  model: Schema.optionalKey(Schema.String),
  /**
   * The thread's own `agent-loop.defaultModel` as it read at the turn boundary, so the turn's model is the thread's and
   * not the next turn's: it stands in when the caller selected none.
   */
  selectedModel: Schema.optionalKey(Schema.String),
  /**
   * The reasoning effort this turn asks the CLI for, frozen when it was claimed: `agent.run { reasoningEffort }`, else
   * the thread's `agent-loop.reasoningEffort`, as for a native turn. Absent leaves the CLI's own default.
   */
  reasoningEffort: Schema.optionalKey(ExternalReasoningEffort),
  /** The exact subscription chosen for this turn, even if its hosting worker changes. */
  account: Schema.optionalKey(Schema.NonEmptyString),
  /**
   * Strict quota for this turn, frozen when it was claimed: the account lease may only be one whose own fresh, known
   * reading shows plan headroom, and a turn that cannot get one is refused instead of running the CLI's ambient login.
   */
  strictQuota: Schema.optionalKey(Schema.Boolean),
  /**
   * The account and worker this turn was bound to, frozen when it was claimed: the turn leases exactly that account on
   * exactly that worker, or refuses before the CLI starts.
   */
  execution: Schema.optionalKey(ExternalExecutionBinding),
  /**
   * The standing brief of the agent profile (role) the turn carries (`agent.run { profile }`), frozen when it was claimed:
   * the CLI appends it to its own system prompt. Absent when the turn names no profile or the profile has none.
   */
  instructions: Schema.optionalKey(Schema.String),
})
export type ExternalTurnInput = typeof ExternalTurnInput.Type

export const ExternalTurnOutput = Schema.Struct({
  sessionId: Schema.NullOr(Schema.String),
  /** The account the turn ran as, null without an account plugin. */
  account: Schema.optionalKey(Schema.NullOr(Schema.String)),
  exitCode: Schema.NullOr(Schema.Int),
  toolCalls: Count,
  /** `local`, or the idle worker that ran the CLI when the account's profile lives there. */
  ranOn: Schema.optionalKey(Schema.String),
  /** Strict admission accepted an authenticated CLI that cannot report quota (`unreported`) or whose quota nobody could read (`unknown`). */
  quota: Schema.optionalKey(Schema.Literals(['unreported', 'unknown'])),
  /** Lines the CLI printed that this protocol could not read, whole or in part (a newer CLI's shape); absent when none. */
  unhandledLines: Schema.optionalKey(Count),
})
export type ExternalTurnOutput = typeof ExternalTurnOutput.Type

/** An external turn failed: the run carries this message, so `runs.get` shows the CLI's own error and the way out. */
export class ExternalAgentFailure extends Schema.TaggedError<ExternalAgentFailure>()('ExternalAgentFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}
