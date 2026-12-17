import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { makeInboxPlugin } from '@notrecode/inbox'
import { inboxList } from '@notrecode/inbox/contracts'
import { runsPlugin } from '@notrecode/runs'
import { threadsPlugin } from '@notrecode/threads'
import { messagesList, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { uiHostPlugin } from '@notrecode/runtime-contracts/ui-host'
import { toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { contribute } from '@notrecode/kernel/contribution'
import { Effect, Fiber, type Scope } from 'effect'
import { SqlClient } from 'effect/sql'
import {
  questionOperations,
  questionsAnswer,
  questionsAsk,
  questionsBatch,
  questionsGet,
  questionsList,
  questionsWithdraw,
  type QuestionsOptions,
} from '../src/question-contracts.ts'
import { questionNotificationKinds } from '../src/notification.ts'
import { questionContributions } from '../src/questions.ts'

/**
 * One `questions.ask` call that asks several questions: each question is its own record under one batch, the call waits
 * for all of them, and the timeline reads the whole batch by call id (`questions.batch`) to draw one form.
 */

const alice = human('alice')

const database = temporaryDatabase('questions-batch.db')

const exposureBase = definePlugin({
  id: 'exposure-base',
  version: '1.0.0',
  operations: [toolsExposed],
  setup: Effect.succeed([contribute(toolsExposed).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
})

const questionsUnderTest = (options: QuestionsOptions) =>
  definePlugin({ id: 'agent-loop', version: '0.0.0', operations: questionOperations, setup: questionContributions(options) })

const agentIn = (thread: string, runId: string): Invocation => agent('agent:coder', { onBehalfOf: alice.participant, scope: { thread }, correlationId: runId })

const withQuestions = <A, E>(options: QuestionsOptions, body: (kernel: KernelShape) => Effect.Effect<A, E, Scope.Scope | SqlClient.SqlClient>) =>
  Effect.gen(function* () {
    const kernel = yield* makeKernelWithBus([
      exposureBase,
      uiHostPlugin(),
      threadsPlugin,
      runsPlugin(),
      makeInboxPlugin({ notificationKinds: [...questionNotificationKinds] }),
      questionsUnderTest(options),
    ])
    return yield* body(kernel)
  }).pipe(Effect.provide(database), Effect.scoped, Effect.provide(NodeServices.layer))

const createThread = (kernel: KernelShape) => kernel.invoke(threadsCreate, { title: 'Batch questions' }).pipe(withInvocation(alice))

/** Waits until every asked question is stored, oldest first. */
const pendingBatch = (kernel: KernelShape, count: number) =>
  Effect.gen(function* () {
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- waits for another fiber's inserts, yielding between reads
    while (true) {
      const listed = yield* kernel.invoke(questionsList, {}).pipe(withInvocation(alice))
      if (listed.length >= count) return listed.toSorted((left, right) => (left.batch?.index ?? 0) - (right.batch?.index ?? 0))
      yield* Effect.yieldNow
    }
  })

describe('questions.ask with several questions', () => {
  it.live('asks one batch of questions, waits for all answers, and returns every answer in ask order', () =>
    withQuestions({ pollMillis: 10 }, kernel =>
      Effect.gen(function* () {
        const thread = yield* createThread(kernel)
        yield* kernel
          .invoke(messagesSend, {
            thread: thread.id,
            parts: [
              {
                _tag: 'ToolCall',
                callId: 'call-batch',
                tool: questionsAsk.id,
                input: { questions: [{ question: 'Which database?' }, { question: 'Which runtime?' }] },
              },
            ],
          })
          .pipe(withInvocation(agentIn(thread.id, 'run-batch')))
        const asking = yield* kernel
          .invoke(questionsAsk, {
            questions: [
              { question: 'Which database?', header: 'Database', options: [{ label: 'SQLite' }, { label: 'Postgres' }] },
              { question: 'Which runtime?', header: 'Runtime', options: [{ label: 'Node' }, { label: 'Bun' }], allowCustom: true },
            ],
          })
          .pipe(withInvocation(agentIn(thread.id, 'run-batch')), Effect.forkScoped)
        const pending = yield* pendingBatch(kernel, 2)
        const [first, second] = pending
        assert.isDefined(first)
        assert.isDefined(second)
        assert.deepStrictEqual([first.batch?.index, first.batch?.total, second.batch?.index, second.batch?.total], [0, 2, 1, 2])
        assert.strictEqual(first.batch?.id, second.batch?.id, 'one batch id groups both rows')
        assert.strictEqual(first.id, first.batch?.id, 'the first question id is the batch id')
        assert.strictEqual(first.header, 'Database')
        assert.deepStrictEqual([first.question, second.question], ['Which database?', 'Which runtime?'])

        // One inbox row for the whole batch, still open after only one question is answered.
        const inbox = yield* kernel.invoke(inboxList, {}).pipe(withInvocation(alice))
        assert.deepStrictEqual(
          inbox.items.map(item => item.title),
          ['Which database?'],
        )
        assert.strictEqual(inbox.items[0]?.resolvedAt ?? null, null)

        // The timeline reads the whole batch by call id, in the order the call asked them.
        const batch = yield* kernel.invoke(questionsBatch, { threadId: thread.id, callId: 'call-batch' }).pipe(withInvocation(alice))
        assert.deepStrictEqual(
          batch.map(question => question.question),
          ['Which database?', 'Which runtime?'],
        )
        assert.strictEqual((yield* kernel.invoke(questionsGet, { threadId: thread.id, callId: 'call-batch' }).pipe(withInvocation(alice))).id, first.id)

        yield* kernel.invoke(questionsAnswer, { id: first.id, selected: ['SQLite'] }).pipe(withInvocation(alice))
        assert.isUndefined(asking.pollUnsafe(), 'the call still waits on the second question')
        yield* kernel.invoke(questionsAnswer, { id: second.id, custom: 'deno' }).pipe(withInvocation(alice))
        const outcome = yield* Fiber.join(asking)
        assert.strictEqual(outcome.status, 'answered')
        assert.deepStrictEqual(
          outcome.answers.map(answer => [answer.question, answer.status, answer.selected, answer.custom]),
          [
            ['Which database?', 'answered', ['SQLite'], null],
            ['Which runtime?', 'answered', [], 'deno'],
          ],
        )
        assert.include(outcome.note, '2 of 2')
        assert.include(outcome.note, 'Which database? → SQLite')
        assert.include(outcome.note, 'Which runtime? → “deno”')

        const closed = (yield* kernel.invoke(inboxList, {}).pipe(withInvocation(alice))).items.find(item => item.title === 'Which database?')
        assert.isTrue(closed === undefined || (closed.resolvedAt ?? null) !== null, 'the one inbox row closes once the batch settled')

        const settled = yield* kernel.invoke(questionsBatch, { threadId: thread.id, callId: 'call-batch' }).pipe(withInvocation(alice))
        assert.deepStrictEqual(
          settled.map(question => [question.status, question.answer?.selected ?? [], question.answer?.custom ?? null]),
          [
            ['answered', ['SQLite'], null],
            ['answered', [], 'deno'],
          ],
        )

        // A resumed call finds its batch by run, thread and question texts instead of asking twice.
        const again = yield* kernel
          .invoke(questionsAsk, { questions: [{ question: 'Which database?' }, { question: 'Which runtime?' }] })
          .pipe(withInvocation(agentIn(thread.id, 'run-batch')))
        assert.deepStrictEqual([again.answers.length, again.status], [2, 'answered'])
        const messages = (yield* kernel.invoke(messagesList, { thread: thread.id, limit: 50 }).pipe(withInvocation(alice))).messages
        assert.strictEqual(messages.length, 1, 'answering posts nothing extra into the thread: the call result carries the answers')
      }),
    ),
  )

  it.live('an ask without a tool-call message posts its own anchored timeline row and closes it once answered', () =>
    withQuestions({ pollMillis: 10 }, kernel =>
      Effect.gen(function* () {
        const thread = yield* createThread(kernel)
        const asking = yield* kernel
          .invoke(questionsAsk, {
            questions: [
              { question: 'Ship on Friday?', header: 'Release', options: [{ label: 'Yes' }, { label: 'No' }] },
              { question: 'Which runtime?', options: [{ label: 'Node' }] },
            ],
          })
          .pipe(withInvocation(agentIn(thread.id, 'run-row')), Effect.forkScoped)
        const pending = yield* pendingBatch(kernel, 2)
        const batchId = pending[0]?.batch?.id ?? ''
        const callId = `question:${batchId}`
        // The row is posted after the rows exist: the card can read the whole batch as soon as it sees the call.
        // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- waits for the ask's own message insert
        let opened = (yield* kernel.invoke(messagesList, { thread: thread.id, limit: 50 }).pipe(withInvocation(alice))).messages
        while (!opened.some(message => message.parts.some(part => part._tag === 'ToolCall' && part.callId === callId))) {
          yield* Effect.yieldNow
          opened = (yield* kernel.invoke(messagesList, { thread: thread.id, limit: 50 }).pipe(withInvocation(alice))).messages
        }
        const call = opened.flatMap(message => message.parts).find(part => part._tag === 'ToolCall' && part.callId === callId)
        assert.include(call ?? {}, { tool: questionsAsk.id })
        const batch = yield* kernel.invoke(questionsBatch, { threadId: thread.id, callId }).pipe(withInvocation(alice))
        assert.deepStrictEqual(
          batch.map(question => question.question),
          ['Ship on Friday?', 'Which runtime?'],
        )
        yield* kernel.invoke(questionsAnswer, { id: pending[0]?.id ?? '', selected: ['Yes'] }).pipe(withInvocation(alice))
        yield* kernel.invoke(questionsAnswer, { id: pending[1]?.id ?? '', selected: ['Node'] }).pipe(withInvocation(alice))
        yield* Fiber.join(asking)
        const after = (yield* kernel.invoke(messagesList, { thread: thread.id, limit: 50 }).pipe(withInvocation(alice))).messages
        const result = after.flatMap(message => message.parts).find(part => part._tag === 'ToolResult' && part.callId === callId)
        assert.include(result ?? {}, { isError: false })
      }),
    ),
  )

  it.live('a Claude Code AskUserQuestion tool row carries the batch and the ask adds no second row', () =>
    withQuestions({ pollMillis: 10 }, kernel =>
      Effect.gen(function* () {
        const thread = yield* createThread(kernel)
        yield* kernel
          .invoke(messagesSend, {
            thread: thread.id,
            parts: [
              {
                _tag: 'ToolCall',
                callId: 'toolu_ask',
                tool: 'AskUserQuestion',
                input: { questions: [{ question: 'Which database?' }, { question: 'Which runtime?' }] },
              },
            ],
          })
          .pipe(withInvocation(agentIn(thread.id, 'run-claude')))
        const asking = yield* kernel
          .invoke(questionsAsk, {
            questions: [
              { question: 'Which database?', options: [{ label: 'SQLite' }] },
              { question: 'Which runtime?', options: [{ label: 'Node' }] },
            ],
          })
          .pipe(withInvocation(agentIn(thread.id, 'run-claude')), Effect.forkScoped)
        const pending = yield* pendingBatch(kernel, 2)
        const batch = yield* kernel.invoke(questionsBatch, { threadId: thread.id, callId: 'toolu_ask' }).pipe(withInvocation(alice))
        assert.deepStrictEqual(
          batch.map(question => question.id),
          pending.map(question => question.id),
          'the Claude Code tool row anchors the stored batch',
        )
        const calls = (yield* kernel.invoke(messagesList, { thread: thread.id, limit: 50 }).pipe(withInvocation(alice))).messages.flatMap(message =>
          message.parts.filter(part => part._tag === 'ToolCall'),
        )
        assert.strictEqual(calls.length, 1, 'the AskUserQuestion row is the one row the timeline shows')
        yield* kernel.invoke(questionsAnswer, { id: pending[0]?.id ?? '', selected: ['SQLite'] }).pipe(withInvocation(alice))
        yield* kernel.invoke(questionsAnswer, { id: pending[1]?.id ?? '', selected: ['Node'] }).pipe(withInvocation(alice))
        yield* Fiber.join(asking)
      }),
    ),
  )

  it.live('two questions of one batch with the same prompt keep each other open', () =>
    withQuestions({ pollMillis: 10 }, kernel =>
      Effect.gen(function* () {
        const asking = yield* kernel
          .invoke(questionsAsk, {
            questions: [
              { question: 'Which one?', options: [{ label: 'First' }] },
              { question: 'Which one?', options: [{ label: 'Second' }] },
            ],
          })
          .pipe(withInvocation(agentIn('t-same', 'run-same')), Effect.forkScoped)
        const pending = yield* pendingBatch(kernel, 2)
        yield* kernel.invoke(questionsAnswer, { id: pending[0]?.id ?? '', selected: ['First'] }).pipe(withInvocation(alice))
        const after = (yield* kernel.invoke(questionsList, { status: 'open' }).pipe(withInvocation(alice))).toSorted(
          (left, right) => (left.batch?.index ?? 0) - (right.batch?.index ?? 0),
        )
        assert.deepStrictEqual(
          after.map(question => question.status),
          ['open'],
          'answering one question of the batch leaves its same-prompt sibling open',
        )
        yield* kernel.invoke(questionsAnswer, { id: after[0]?.id ?? '', selected: ['Second'] }).pipe(withInvocation(alice))
        const outcome = yield* Fiber.join(asking)
        assert.deepStrictEqual(
          outcome.answers.map(answer => answer.selected),
          [['First'], ['Second']],
        )
      }),
    ),
  )

  it.live('a batch skipped question by question returns skipped with a note that says none should be asked again', () =>
    withQuestions({ pollMillis: 10 }, kernel =>
      Effect.gen(function* () {
        const asking = yield* kernel
          .invoke(questionsAsk, {
            questions: [
              { question: 'Ship today?', options: [{ label: 'Yes' }, { label: 'No' }] },
              { question: 'Tag the release?', options: [{ label: 'Yes' }, { label: 'No' }] },
            ],
          })
          .pipe(withInvocation(agentIn('t-batch', 'run-skip')), Effect.forkScoped)
        const [first, second] = yield* pendingBatch(kernel, 2)
        yield* kernel.invoke(questionsAnswer, { id: first?.id ?? '' }).pipe(withInvocation(alice))
        yield* kernel.invoke(questionsAnswer, { id: second?.id ?? '' }).pipe(withInvocation(alice))
        const outcome = yield* Fiber.join(asking)
        assert.strictEqual(outcome.status, 'skipped')
        assert.strictEqual(outcome.note, 'The user skipped the questions: continue without them and do not ask again.')
        assert.deepStrictEqual(
          outcome.answers.map(answer => answer.status),
          ['skipped', 'skipped'],
        )
      }),
    ),
  )

  it.live('withdrawing one question of a batch withdraws the whole batch and returns the waiting call', () =>
    withQuestions({ pollMillis: 10 }, kernel =>
      Effect.gen(function* () {
        const asking = yield* kernel
          .invoke(questionsAsk, {
            questions: [
              { question: 'First?', options: [{ label: 'Yes' }] },
              { question: 'Second?', options: [{ label: 'Yes' }] },
            ],
          })
          .pipe(withInvocation(agentIn('t-withdraw', 'run-withdraw')), Effect.forkScoped)
        const [first] = yield* pendingBatch(kernel, 2)
        const withdrawn = yield* kernel.invoke(questionsWithdraw, { id: first?.id ?? '' }).pipe(withInvocation(agentIn('t-withdraw', 'run-withdraw')))
        assert.strictEqual(withdrawn.status, 'withdrawn')
        const outcome = yield* Fiber.join(asking)
        assert.strictEqual(outcome.status, 'withdrawn')
        assert.deepStrictEqual(
          outcome.answers.map(answer => answer.status),
          ['withdrawn', 'withdrawn'],
        )
        assert.deepStrictEqual(yield* kernel.invoke(questionsList, { status: 'open' }).pipe(withInvocation(alice)), [])
      }),
    ),
  )
})
