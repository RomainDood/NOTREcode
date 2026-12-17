import { ApprovalQuestions } from '@notrecode/runtime-contracts/approval-buttons'
import type { KernelClient } from '@notrecode/web-plugin/client'
import { pageTurns } from '@notrecode/web-plugin/page-sources'
import { Effect, Option, Schema } from 'effect'
import type { WaitingQuestion } from '@notrecode/web-plugin/run-control'

/**
 * Reading the open question a run waits on, and answering it. Loaded with the first question wait, so the page's initial
 * chunk carries none of it (`apps/web/test/bundle-budget.test.ts`): the run control part keeps only the messages.
 */

/** What the card reads of an open question: decoded here, so the page carries no agent-loop Schema. */
const OpenQuestions = Schema.Array(
  Schema.Struct({
    id: Schema.String,
    question: Schema.String,
    options: Schema.Array(Schema.Struct({ label: Schema.String, description: Schema.optionalKey(Schema.String) })),
    multiSelect: Schema.Boolean,
    allowCustom: Schema.Boolean,
    batch: Schema.optionalKey(Schema.Struct({ total: Schema.Number })),
  }),
)

/** What a `runs.get` answer names of the run's thread; decoded once, not built per call. */
const RunThread = Schema.Struct({ threadId: Schema.NullOr(Schema.String) })

/** The thread a `runs.get` answer names; null for a run on no thread. */
const threadOfRun = (options: { readonly answer: unknown }): string | null =>
  Option.getOrNull(Option.map(Schema.decodeUnknownOption(RunThread)(options.answer), run => run.threadId))

/** The open question the run parked with (`reason` is its own words), newest first; null when none matches. */
const waitingQuestionOf = (options: { readonly answer: unknown; readonly reason: string; readonly agent: string }): WaitingQuestion | null => {
  const found = Option.getOrUndefined(Schema.decodeUnknownOption(OpenQuestions)(options.answer))?.find(each => each.question === options.reason)
  // A batch is answered as one form in the timeline card: this card's single-question answer would half-answer it.
  return found === undefined || (found.batch?.total ?? 1) > 1
    ? null
    : {
        id: found.id,
        text: ApprovalQuestions.text({ text: found.question, agent: options.agent }),
        asker: options.agent,
        options: found.options.map(option => ({ label: option.label, description: option.description ?? '' })),
        multiSelect: found.multiSelect,
        allowCustom: found.allowCustom,
      }
}

/**
 * The open question a run parked with, among its own thread's, newest first as `questions.list` lists them; null when
 * the questions plugin is off or nothing matches, and the card keeps its declared answers.
 */
export const readWaitingQuestion = (options: {
  readonly invokeById: KernelClient['Service']['invokeById']
  readonly runId: string
  readonly reason: string
  readonly agent: string
}): Effect.Effect<WaitingQuestion | null> =>
  Effect.gen(function* () {
    const threadId = threadOfRun({ answer: yield* options.invokeById('runs.get', { runId: options.runId }) })
    if (threadId === null) return null
    const answer = yield* options.invokeById('questions.list', { threadId, status: 'open' })

    return waitingQuestionOf({ answer, reason: options.reason, agent: options.agent })
  }).pipe(Effect.orElseSucceed(() => null))

/**
 * The person's answer, through the same `questions.answer` the Questions panel and `notre questions answer` call; succeeds
 * with the answer's words ("Concise, short first").
 */
export const answerWaitingQuestion = (options: {
  readonly invokeById: KernelClient['Service']['invokeById']
  readonly id: string
  readonly threadId: string
  readonly selected: ReadonlyArray<string>
  readonly custom: string
}) => {
  const custom = options.custom.trim()
  return options
    .invokeById('questions.answer', custom === '' ? { id: options.id, selected: options.selected } : { id: options.id, selected: options.selected, custom })
    .pipe(
      // The sidebar leaves "Needs you" with the header, not when the run's driver hears the answer.
      Effect.tap(() =>
        Effect.sync(() => {
          if (options.threadId !== '') pageTurns.answered(options.threadId)
        }),
      ),
      Effect.as([...options.selected, custom].filter(part => part !== '').join(', ')),
    )
}
