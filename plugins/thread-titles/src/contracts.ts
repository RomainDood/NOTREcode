import { defineOperation } from '@notrecode/kernel/operation'
import { ModelError, ModelId } from '@notrecode/models/contracts'
import { ReadError, ThreadArchived } from '@notrecode/threads/contracts'
import { Schema } from 'effect'

/**
 * The title seam: a short title for a thread from its first exchange. The default implementation (`thread-titles/model`)
 * asks the cheapest model this installation can call; a plugin replaces it — a local model, a rule, another prompt — by
 * contributing an `impl` that overrides that name:
 *
 * ```ts
 * contribute(threadsSuggestTitle).impl({ name: 'local', overrides: ['thread-titles/model'], run: suggestLocally })
 * ```
 *
 * The plugin calls it once per thread, after the first answer, and renames the thread only while its title is still the
 * one its first message gave it: a title a person typed always wins.
 */

/** No model can answer on this installation, and none could be recommended. */
export class ThreadTitleUnavailable extends Schema.TaggedError<ThreadTitleUnavailable>()('ThreadTitleUnavailable', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** The model answered nothing usable as a title (nothing, or only markup). */
export class ThreadTitleRefused extends Schema.TaggedError<ThreadTitleRefused>()('ThreadTitleRefused', {
  /** What the model answered, bounded. */
  answer: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

export const ThreadTitleSuggestion = Schema.Struct({
  /** One line, at most 60 characters, cleaned of escapes and markup. */
  title: Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(200)),
  /** The implementation that answered (`thread-titles/model`, or a plugin's), so a title is traceable. */
  suggestedBy: Schema.String,
  /** The model that answered, when the implementation is a model call. */
  model: Schema.NullOr(Schema.String),
  /** What the call spent, in micro-dollars; 0 when no model was called. */
  costMicros: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
})
export type ThreadTitleSuggestion = typeof ThreadTitleSuggestion.Type

export const threadsSuggestTitle = defineOperation({
  id: 'threads.suggestTitle',
  kind: 'mutation',
  description:
    'Suggests a short title for a thread from its first message and the start of the first answer; it renames nothing. The default implementation spends a few tokens on the cheapest available model unless `model` names one; a plugin may replace it. Runs only when the user asked, or when the thread-titles plugin titles a thread after its first exchange.',
  input: Schema.Struct({
    thread: Schema.String.annotate({ description: 'Thread id, as `notre threads list` prints it.' }),
    model: Schema.optionalKey(ModelId).annotate({
      description: 'The model this call asks; defaults to the configured title model, else the cheapest available one.',
    }),
  }),
  output: ThreadTitleSuggestion,
  error: Schema.Union([ThreadTitleUnavailable, ThreadTitleRefused, ModelError, ReadError]),
})

/** Why `threads.retitle` left a thread's title alone. */
export const RetitleSkip = Schema.Literals(['not-first-answer', 'not-started-by-a-person', 'named', 'renamed-meanwhile', 'same-title'])
export type RetitleSkip = typeof RetitleSkip.Type

export const threadsRetitle = defineOperation({
  id: 'threads.retitle',
  kind: 'mutation',
  description:
    'Renames a thread with the title `threads.suggestTitle` gives, once its first answer arrived: a thread a person started (no fork or import), or a subagent’s own thread while its title is still the generic one or its task’s first line, and not when someone renamed it during the call. `skipped` says why a title stayed. Runs only when the thread-titles plugin titles a thread after its first exchange.',
  input: Schema.Struct({
    thread: Schema.String.annotate({ description: 'Thread id, as `notre threads list` prints it.' }),
    answer: Schema.String.annotate({ description: 'The id of the thread’s first agent answer; any other message is skipped.' }),
  }),
  output: Schema.Struct({ title: Schema.String, renamed: Schema.Boolean, skipped: Schema.NullOr(RetitleSkip) }),
  error: Schema.Union([ThreadTitleUnavailable, ThreadTitleRefused, ModelError, ReadError, ThreadArchived]),
})

export const operations = [threadsSuggestTitle, threadsRetitle] as const
