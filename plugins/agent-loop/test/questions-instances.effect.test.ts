// @vitest-environment happy-dom
import { Component, UiSchema } from '@effect/ui'
import { BrowserHost, Html } from '@effect/ui/html'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { CurrentInvocation, type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { threadsCreate } from '@notrecode/threads/contracts'
import { threadsSee } from '@notrecode/threads/seen'
import { threadsPlugin } from '@notrecode/threads'
import { IslandInstance, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Layer, Schema, Stream } from 'effect'
import { questionOperations, questionsAsk, questionsList } from '../src/question-contracts.ts'
import { questionContributions } from '../src/questions.ts'
import { Questions } from '../src/ui/questions.ts'

/**
 * Two Questions panels on one page, as the dock layout hosts them: each instance gets its own panel params
 * (`IslandParams`) and panel id. With an unscoped panel already open, "See all questions" from thread A's card opens a
 * second panel on `{ thread: A }`: it must list only A's questions, drop "where", and name the "since" baseline.
 */

const alice = human('alice')
const database = temporaryDatabase('questions-instances.db')

const questionsUnderTest = definePlugin({ id: 'agent-loop', version: '0.0.0', operations: questionOperations, setup: questionContributions({}) })

const agentIn = (thread: string): Invocation => agent('agent:coder', { onBehalfOf: alice.participant, scope: { thread }, correlationId: `run-${thread}` })

const connectionAs = (kernel: KernelShape, reader: Invocation) =>
  KernelClient.of({
    participant: reader.participant,
    invoke: (operation, input) => kernel.invoke(operation, input).pipe(withInvocation(reader)),
    invokeById: (operation, input) => kernel.invokeEncoded(operation, input).pipe(withInvocation(reader)),
    stream: (operation, input) => kernel.stream(operation, input).pipe(Stream.provideService(CurrentInvocation, reader)),
    generations: Stream.empty,
    status: Stream.empty,
    nextAttempt: Stream.empty,
    retryNow: Effect.void,
    protocol: Effect.succeed(2),
    backlog: Effect.succeed({ streams: 0, queued: 0 }),
  })

/** Asks `question` in `thread` as the agent and returns once the list holds it; the ask waits on its own fiber. */
const asked = (kernel: KernelShape, thread: string, question: string) =>
  Effect.gen(function* () {
    yield* kernel
      .invoke(questionsAsk, { questions: [{ question, options: [{ label: 'yes' }, { label: 'no' }] }] })
      .pipe(withInvocation(agentIn(thread)), Effect.forkScoped)
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- waits for another fiber's insert, yielding between reads
    while (true) {
      const listed = yield* kernel.invoke(questionsList, { status: 'open' }).pipe(withInvocation(alice))
      if (listed.some(each => each.question === question)) return
      yield* Effect.yieldNow
    }
  })

/** A panel body as the layout provides it (`makeLayoutView`'s `componentOf`): its params and its panel id. */
const panelBody = (instance: string, params: Readonly<Record<string, string>>) =>
  Questions.pipe(
    Component.provide([
      Layer.succeed(IslandParams, IslandParams.of(params)),
      Layer.succeed(IslandInstance, IslandInstance.of({ id: instance, live: () => true })),
    ]),
  )

const HostMessage = UiSchema.TaggedEnum({ Emitted: {} })

const twoPanels = (thread: string) => {
  const across = panelBody('p8', {})
  const pinned = panelBody('p9', { thread })
  return Html.component({ name: 'TwoQuestionsPanels', model: Schema.Null, message: HostMessage }).make({
    init: () => null,
    update: { Emitted: $ => $ },
    view: h =>
      h.div.children(
        h.section.attr('data-panel', 'p8').children(across(h, { key: 'p8', props: {}, onEmit: () => HostMessage.Emitted() })),
        h.section.attr('data-panel', 'p9').children(pinned(h, { key: 'p9', props: {}, onEmit: () => HostMessage.Emitted() })),
      ),
  })
}

/** Resolves once `predicate` holds for `element`: the panels' Commands answer on their own fibers. */
const settled = (element: Element, predicate: () => boolean) =>
  Effect.callback<void>(resume => {
    if (predicate()) return resume(Effect.void)
    const observer = new MutationObserver(() => {
      if (!predicate()) return
      observer.disconnect()
      resume(Effect.void)
    })
    observer.observe(element, { subtree: true, childList: true, attributes: true, characterData: true })
    return Effect.sync(() => observer.disconnect())
  })

const rowsOf = (element: Element, panel: string) =>
  [...element.querySelectorAll(`[data-panel="${panel}"] [data-question-row]`)].map(row => ({
    text: row.querySelector('[data-open]')?.textContent ?? '',
    meta: row.querySelector('[data-question-meta]')?.textContent ?? '',
  }))

describe('two Questions panels on one page', () => {
  it.live('a panel opened on a thread beside one across threads lists only that thread, without "where", since its last read', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin, questionsUnderTest])
      const check = yield* kernel.invoke(threadsCreate, { title: 'Questions check' }).pipe(withInvocation(alice))
      const notes = yield* kernel.invoke(threadsCreate, { title: 'Release notes' }).pipe(withInvocation(alice))
      yield* kernel.invoke(threadsSee, { thread: check.id, seq: 0 }).pipe(withInvocation(alice))
      yield* asked(kernel, check.id, 'Ship the composer behind a flag?')
      yield* asked(kernel, notes.id, 'Publish the changelog on Friday?')

      const element = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement('div'))),
        created => Effect.sync(() => created.remove()),
      )
      yield* BrowserHost.mountEffect(twoPanels(check.id), {}, element, { head: false }).pipe(Effect.provideService(KernelClient, connectionAs(kernel, alice)))
      yield* settled(element, () => rowsOf(element, 'p8').length === 2 && rowsOf(element, 'p9').length > 0)

      assert.deepStrictEqual(
        rowsOf(element, 'p8')
          .map(row => row.text)
          .sort(),
        ['Publish the changelog on Friday?', 'Ship the composer behind a flag?'],
      )
      const pinned = rowsOf(element, 'p9')
      assert.deepStrictEqual(
        pinned.map(row => row.text),
        ['Ship the composer behind a flag?'],
        'only the thread it was opened on',
      )
      assert.notInclude(pinned[0]?.meta ?? '', 'Questions check', 'no "where" on a panel pinned to one thread')
      yield* settled(element, () => element.querySelector('[data-panel="p9"] [data-questions-new]') !== null)
      assert.match(element.querySelector('[data-panel="p9"] [data-questions-new]')?.textContent ?? '', / since /u)
    }).pipe(Effect.provide(database), Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
