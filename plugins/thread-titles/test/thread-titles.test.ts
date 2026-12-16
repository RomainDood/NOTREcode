import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { contribute } from '@notrecode/kernel/contribution'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { human } from '@notrecode/kernel-test/invocation'
import { modelsPlugin, type ScriptedTurn, scriptedModels } from '@notrecode/models'
import { messagesSend, threadsCreate, threadsGet, threadsLink, threadsRename, ThreadTitles } from '@notrecode/threads/contracts'
import { threadsPlugin } from '@notrecode/threads'
import { Effect, Queue } from 'effect'
import type { Prompt } from 'effect/ai'
import { threadsRetitle, threadsSuggestTitle } from '../src/contracts.ts'
import { threadTitlesPlugin } from '../src/index.ts'
import { readTitle } from '../src/prompt.ts'

const alice = human('alice')
const agent: Invocation = { participant: { id: 'claude', kind: 'agent', onBehalfOf: { id: 'alice', kind: 'human' } }, scope: {}, correlationId: 'turn-1' }
const price = { inputPerMillion: 1_000_000, outputPerMillion: 1_000_000 }

const promptText = (prompt: Prompt.Prompt) =>
  prompt.content.flatMap(message => (message.role === 'user' ? message.content.flatMap(part => (part.type === 'text' ? [part.text] : [])) : [])).join('\n')

/** How one `threads.retitle` call the plugin made ended: renamed, skipped with its reason, or failed. */
type Settled = { readonly renamed: boolean; readonly skipped: string | null } | { readonly failed: true }

/**
 * A kernel with threads, a scripted title model and the plugin, plus a probe that observes `threads.retitle`, the call
 * the plugin makes for each agent answer: its settle is the signal that the plugin's work for that answer is over.
 */
const titled = <A, E>(input: {
  readonly turns: ReadonlyArray<ScriptedTurn>
  readonly use: (context: {
    readonly kernel: KernelShape
    readonly prompts: Array<Prompt.Prompt>
    readonly settled: Effect.Effect<Settled>
  }) => Effect.Effect<A, E>
}) =>
  Effect.gen(function* () {
    const prompts: Array<Prompt.Prompt> = []
    const settled = yield* Queue.unbounded<Settled>()
    const probe = definePlugin({
      id: 'probe',
      version: '0.0.0',
      setup: Effect.succeed([
        contribute(threadsRetitle).observe({
          name: 'settled',
          tap: event =>
            event._tag === 'Succeeded'
              ? Queue.offer(settled, { renamed: event.output.renamed, skipped: event.output.skipped })
              : event._tag === 'Failed'
                ? Queue.offer(settled, { failed: true })
                : Effect.void,
        }),
      ]),
    })
    const kernel = yield* makeKernelWithBus([
      threadsPlugin,
      modelsPlugin(),
      scriptedModels({ provider: 'scripted', models: ['titler'], price, turns: input.turns, onPrompt: prompt => prompts.push(prompt) }),
      threadTitlesPlugin({ model: 'scripted/titler' }),
      probe,
    ])
    return yield* input.use({ kernel, prompts, settled: Queue.take(settled) })
  }).pipe(Effect.provide(temporaryDatabase('threads.db')))

/** A thread started the way every surface starts one: titled from its first message, which is then sent. */
const started = (kernel: KernelShape, firstMessage: string) =>
  Effect.gen(function* () {
    const thread = yield* kernel.invoke(threadsCreate, { title: ThreadTitles.fromMessage(firstMessage) }).pipe(withInvocation(alice))
    yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: firstMessage }] }).pipe(withInvocation(alice))

    return thread
  })

const answer = (kernel: KernelShape, thread: string, text: string) =>
  kernel.invoke(messagesSend, { thread, parts: [{ _tag: 'Text', text }] }).pipe(withInvocation(agent))

const titleOf = (kernel: KernelShape, thread: string) => Effect.map(kernel.invoke(threadsGet, { thread }), found => found.title)

describe('thread-titles', () => {
  it.effect('names a thread after its first answer from the first exchange, once', () =>
    titled({
      turns: [{ text: ['**Fix the OAuth login redirect**\nThis title covers the login bug.'] }],
      use: ({ kernel, prompts, settled }) =>
        Effect.gen(function* () {
          const thread = yield* started(kernel, 'the login page loops back to /login after the google callback')
          yield* answer(kernel, thread.id, 'The callback drops the session cookie; I fixed the SameSite flag.')
          assert.deepStrictEqual(yield* settled, { renamed: true, skipped: null })
          assert.strictEqual(yield* titleOf(kernel, thread.id), 'Fix the OAuth login redirect')
          assert.strictEqual(prompts.length, 1)
          assert.include(promptText(prompts[0]!), 'google callback')
          assert.include(promptText(prompts[0]!), 'SameSite flag')

          yield* answer(kernel, thread.id, 'Also added a regression test.')
          assert.deepStrictEqual(yield* settled, { renamed: false, skipped: 'not-first-answer' })
          assert.strictEqual(prompts.length, 1, 'a later answer asks for no other title')
        }),
    }),
  )

  it.effect('leaves a thread a person renamed before the first answer alone, and asks no model', () =>
    titled({
      turns: [{ text: ['Generated'] }],
      use: ({ kernel, prompts, settled }) =>
        Effect.gen(function* () {
          const thread = yield* started(kernel, 'look at the flaky checkout test')
          yield* kernel.invoke(threadsRename, { thread: thread.id, title: 'Checkout flake' }).pipe(withInvocation(alice))
          yield* answer(kernel, thread.id, 'It races the payment mock.')
          assert.deepStrictEqual(yield* settled, { renamed: false, skipped: 'named' })
          assert.strictEqual(yield* titleOf(kernel, thread.id), 'Checkout flake')
          assert.strictEqual(prompts.length, 0)
        }),
    }),
  )

  it.effect('leaves a thread an agent started under its own name alone', () =>
    titled({
      turns: [{ text: ['Generated'] }],
      use: ({ kernel, prompts, settled }) =>
        Effect.gen(function* () {
          const child = yield* kernel.invoke(threadsCreate, { title: 'count apples' }).pipe(withInvocation(agent))
          yield* kernel.invoke(messagesSend, { thread: child.id, parts: [{ _tag: 'Text', text: 'count apples' }] }).pipe(withInvocation(alice))
          yield* answer(kernel, child.id, 'apples: 3')
          assert.deepStrictEqual(yield* settled, { renamed: false, skipped: 'not-started-by-a-person' })
          assert.strictEqual(yield* titleOf(kernel, child.id), 'count apples')
          assert.strictEqual(prompts.length, 0)
        }),
    }),
  )

  it.effect("names a subagent's own thread when its title is only the generic one or its task's first line", () =>
    titled({
      turns: [{ text: ['Map the plugin loader'] }, { text: ['Find the task runner'] }],
      use: ({ kernel, prompts, settled }) =>
        Effect.gen(function* () {
          const parent = yield* kernel.invoke(threadsCreate, { title: 'Parent' }).pipe(withInvocation(alice))
          const task = 'Read plugins/delegation and list what it contributes\nwith more detail'
          const child = yield* kernel.invoke(threadsCreate, { title: ThreadTitles.fromMessage(task) }).pipe(withInvocation(agent))
          yield* kernel.invoke(threadsLink, { threadId: child.id, parentId: parent.id, kind: 'subagent' }).pipe(withInvocation(agent))
          yield* kernel.invoke(messagesSend, { thread: child.id, parts: [{ _tag: 'Text', text: task }] }).pipe(withInvocation(agent))
          assert.deepStrictEqual(yield* settled, { renamed: true, skipped: null })
          assert.strictEqual(yield* titleOf(kernel, child.id), 'Map the plugin loader')
          assert.include(promptText(prompts[0]!), 'Read plugins/delegation')

          const generic = yield* kernel.invoke(threadsCreate, { title: 'Subagent' }).pipe(withInvocation(agent))
          yield* kernel.invoke(threadsLink, { threadId: generic.id, parentId: parent.id, kind: 'subagent' }).pipe(withInvocation(agent))
          yield* kernel
            .invoke(messagesSend, {
              thread: generic.id,
              parts: [{ _tag: 'ToolCall', callId: 'c1', tool: 'Bash', input: { command: 'echo hi' } }],
            })
            .pipe(withInvocation(agent))
          yield* kernel.invoke(messagesSend, { thread: generic.id, parts: [{ _tag: 'Text', text: 'Ran the command.' }] }).pipe(withInvocation(agent))
          assert.deepStrictEqual(yield* settled, { renamed: true, skipped: null })
          assert.strictEqual(yield* titleOf(kernel, generic.id), 'Find the task runner')
        }),
    }),
  )

  it.effect('suggests on request without renaming, and refuses an answer with no title in it', () =>
    titled({
      turns: [{ text: ['Title: “Port the usage page”'] }, { text: ['\n  \n'] }],
      use: ({ kernel }) =>
        Effect.gen(function* () {
          const thread = yield* kernel.invoke(threadsCreate, { title: 'Usage' }).pipe(withInvocation(alice))
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'port the usage page from dsh' }] }).pipe(withInvocation(alice))
          const suggestion = yield* kernel.invoke(threadsSuggestTitle, { thread: thread.id }).pipe(withInvocation(alice))
          assert.deepInclude(suggestion, { title: 'Port the usage page', suggestedBy: 'thread-titles/model', model: 'scripted/titler' })
          assert.isAbove(suggestion.costMicros, 0)
          assert.strictEqual(yield* titleOf(kernel, thread.id), 'Usage')
          const refused = yield* Effect.flip(kernel.invoke(threadsSuggestTitle, { thread: thread.id }).pipe(withInvocation(alice)))
          assert.strictEqual(refused._tag, 'ThreadTitleRefused')
        }),
    }),
  )
})

describe('readTitle', () => {
  it('takes the first line, without a label, emphasis or quotes around it', () => {
    assert.strictEqual(readTitle('\n\n**Fix login**\nmore words'), 'Fix login')
    assert.strictEqual(readTitle('Title: Fix login'), 'Fix login')
    assert.strictEqual(readTitle('"Fix login"'), 'Fix login')
    assert.strictEqual(readTitle('Fix **login** now'), 'Fix **login** now')
    assert.strictEqual(readTitle('  \n '), '')
  })
})
