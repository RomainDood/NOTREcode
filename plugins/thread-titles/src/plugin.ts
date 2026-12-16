import { contribute } from '@notrecode/kernel/contribution'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { modelsInvoke, modelsRecommend } from '@notrecode/models/contracts'
import { type Message, messagesList, messagesSend, threadsGet, threadsRename, ThreadTitles, threadsTree } from '@notrecode/threads/contracts'
import { Cause, Effect, Stream } from 'effect'
import type { ThreadTitlesConfig } from './config.ts'
import {
  operations,
  type RetitleSkip,
  ThreadTitleRefused,
  ThreadTitleUnavailable,
  type ThreadTitleSuggestion,
  threadsRetitle,
  threadsSuggestTitle,
} from './contracts.ts'
import { readTitle, titlePrompt, titleSystem } from './prompt.ts'

const defaultMaxOutputTokens = 200

/** How far into a thread the first answer may come: a first turn longer than this is not titled. */
const firstExchangeMessages = 50

const textOf = (message: Message): string =>
  message.parts
    .flatMap(part => (part._tag === 'Text' ? [part.text] : []))
    .join('\n')
    .trim()

/**
 * The first message a person wrote and the first answer after it, read from the start of the thread. A thread with no
 * message from a person (a subagent's own) is read from its first message with text and the first agent text from it.
 */
const firstExchangeOf = (messages: ReadonlyArray<Message>) => {
  const spoke = (message: Message) => textOf(message) !== ''
  const person = messages.find(message => message.author.kind === 'human' && spoke(message))
  if (person !== undefined) {
    const answer = messages.find(message => message.seq > person.seq && message.author.kind === 'agent' && spoke(message))
    return { prompt: person, answer }
  }
  const first = messages.find(spoke)
  if (first === undefined) return undefined
  const answer =
    messages.find(message => message.seq > first.seq && message.author.kind === 'agent' && spoke(message)) ??
    (first.author.kind === 'agent' ? first : undefined)
  return { prompt: first, answer }
}

const suggestionOf = (config: ThreadTitlesConfig) => {
  /** The caller's model, the configured one, else the cheapest this installation can call. */
  const modelFor = (kernel: KernelShape, requested: string | undefined) =>
    Effect.gen(function* () {
      if (requested !== undefined) return requested
      if (config.model !== undefined) return config.model
      const recommendation = yield* kernel.invoke(modelsRecommend, {})
      if (!recommendation.usable || recommendation.recommended === null)
        return yield* new ThreadTitleUnavailable({
          message: 'no model can suggest a thread title on this installation',
          hint: `Add an account (\`notre accounts add\`), or name a model in Settings › Plugins › Generated titles. ${recommendation.reason}`,
        })

      return recommendation.recommended
    })

  return (input: typeof threadsSuggestTitle.input.Type) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const page = yield* kernel.invoke(messagesList, { thread: input.thread, order: 'asc', limit: firstExchangeMessages })
      const exchange = firstExchangeOf(page.messages)
      if (exchange === undefined)
        return yield* new ThreadTitleUnavailable({
          message: `thread ${input.thread} has no message from a person to name it from`,
          hint: 'Send the thread its first message, then ask for a title again.',
        })
      const model = yield* modelFor(kernel, input.model)
      const parts = yield* kernel
        .stream(modelsInvoke, {
          model,
          system: titleSystem,
          messages: [
            {
              role: 'user',
              content: titlePrompt({
                prompt: textOf(exchange.prompt),
                answer: exchange.answer === undefined || exchange.answer.id === exchange.prompt.id ? '' : textOf(exchange.answer),
              }),
            },
          ],
          maxOutputTokens: config.maxOutputTokens ?? defaultMaxOutputTokens,
        })
        .pipe(Stream.runCollect)
      const answer = parts.flatMap(part => (part._tag === 'TextDelta' ? [part.delta] : [])).join('')
      const read = readTitle(answer)
      const finish = parts.find(part => part._tag === 'Finish')
      if (read === '' || finish === undefined)
        return yield* new ThreadTitleRefused({
          answer: answer.slice(0, 200),
          message: `the title model ${model} answered no title`,
          hint: 'Retry once; if it happens again, name another model in Settings › Plugins › Generated titles.',
        })

      return {
        title: ThreadTitles.fromMessage(read),
        suggestedBy: 'thread-titles/model',
        model: finish.model,
        costMicros: finish.costMicros,
      } satisfies ThreadTitleSuggestion
    }).pipe(Effect.withSpan('thread title suggest'))
}

/** Whether `threadId` hangs under its parent as a subagent's own thread (a CLI subagent's mirror or a delegation). */
const subagentThreadOf = (kernel: KernelShape, threadId: string) =>
  kernel.invoke(threadsTree, { threadId }).pipe(
    Effect.map(tree => tree.nodes.some(node => node.thread.id === threadId && (node.parent?.kind === 'subagent' || node.parent?.kind === 'delegation'))),
    Effect.orElseSucceed(() => false),
  )

/**
 * Retitles a thread once, after its first answer: a thread a person started (no fork or import), or a subagent's thread
 * whose title is still the generic one (`Subagent`) or the first line of its task, and only if nobody renamed it while the
 * title was asked for. A title a person typed is never replaced.
 */
const retitle = (input: typeof threadsRetitle.input.Type) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const thread = yield* kernel.invoke(threadsGet, { thread: input.thread })
    const kept = (skipped: RetitleSkip) => ({ title: thread.title, renamed: false, skipped })
    if (thread.forkedFrom !== null || thread.importedFrom !== null) return kept('not-started-by-a-person')
    const page = yield* kernel.invoke(messagesList, { thread: thread.id, order: 'asc', limit: firstExchangeMessages })
    const exchange = firstExchangeOf(page.messages)
    if (exchange === undefined || exchange.answer?.id !== input.answer) return kept('not-first-answer')
    const byPerson = thread.createdBy.kind === 'human'
    if (!byPerson && !(yield* subagentThreadOf(kernel, thread.id))) return kept('not-started-by-a-person')
    const unnamed =
      thread.title === 'Subagent' ||
      thread.title === ThreadTitles.fromMessage(textOf(exchange.prompt)) ||
      thread.title === ThreadTitles.fromParts(page.messages[0]?.parts ?? [])
    if (!unnamed) return kept('named')
    const suggestion = yield* kernel.invoke(threadsSuggestTitle, { thread: thread.id })
    if (suggestion.title === thread.title) return kept('same-title')
    const current = yield* kernel.invoke(threadsGet, { thread: thread.id })
    if (current.title !== thread.title) return { title: current.title, renamed: false, skipped: 'renamed-meanwhile' as const }
    const renamed = yield* kernel.invoke(threadsRename, { thread: thread.id, title: suggestion.title })

    return { title: renamed.title, renamed: true, skipped: null }
  }).pipe(Effect.withSpan('thread title retitle', { attributes: { thread: input.thread } }))

/**
 * Generated thread titles (DSH's `dsh-session-title`, first-prompt cadence): after a thread's first answer, a short title
 * from `threads.suggestTitle` replaces the one its first message gave it. Off by default — each title spends a model call
 * — so until it is enabled a thread keeps the first-message title every surface gives it.
 */
export const threadTitlesPlugin = (config: ThreadTitlesConfig = {}) =>
  definePlugin({
    id: 'thread-titles',
    version: '0.1.0',
    operations,
    setup: Effect.succeed([
      // Both verbs spend a model call on the plugin's own cadence; neither belongs in an agent's tool list.
      whenLoaded(
        exposeTools({
          name: 'thread-titles',
          entries: [
            {
              _tag: 'Internal',
              operation: threadsSuggestTitle.id,
              reason: 'the title hook and the thread header ask for it; a model spend a person starts, never an agent tool',
            },
            { _tag: 'Internal', operation: threadsRetitle.id, reason: 'the messages.send observer renames a thread after its first answer' },
          ],
        }),
      ),
      contribute(threadsSuggestTitle).impl({ name: 'model', strength: 'default', run: suggestionOf(config) }),
      contribute(threadsRetitle).impl({ name: 'first-answer', strength: 'default', run: retitle }),
      contribute(messagesSend).observe({
        name: 'title-after-first-answer',
        tap: event => {
          if (event._tag !== 'Succeeded') return Effect.void
          const message = event.output
          if (message.author.kind !== 'agent' || message.seq > firstExchangeMessages || textOf(message) === '') return Effect.void
          return Kernel.pipe(
            Effect.flatMap(kernel => kernel.invoke(threadsRetitle, { thread: message.thread, answer: message.id })),
            Effect.asVoid,
            Effect.catchCause(cause =>
              Effect.logWarning(
                `thread ${message.thread} keeps its first-message title: ${Cause.pretty(cause)}; rename it from the thread list, or check the title model in Settings › Plugins › Generated titles`,
              ),
            ),
          )
        },
      }),
    ]),
  })
