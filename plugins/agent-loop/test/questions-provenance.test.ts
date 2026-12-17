import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { threadsPlugin } from '@notrecode/threads'
import { Effect, Fiber, type Scope } from 'effect'
import { SqlClient } from 'effect/sql'
import {
  questionOperations,
  questionsAnswer,
  questionsAsk,
  questionsGet,
  questionsList,
  questionsProposeAnswer,
  questionsWithdraw,
  type Question,
  type QuestionsOptions,
} from '../src/question-contracts.ts'
import { questionContributions } from '../src/questions.ts'

/**
 * Slice 1 of plugins/agent-loop/README.md: the record and its provenance. Where a question was asked is
 * stored at ask time, an answer from a chat reply is only the person's after they confirm it, and an agent can withdraw
 * its own open question. The first test is Sol's (§5): a genuine "yes" proposed for the wrong question leaves it open
 * and resumes nothing.
 */

const alice = human('alice')
const claude = agent('claude')

const database = temporaryDatabase('questions-provenance.db')

const createThread = (kernel: KernelShape) => kernel.invoke(threadsCreate, { title: 'Pick a database' }).pipe(withInvocation(alice))

/** The agent loop's question contributions alone, so the test needs no model or agent. */
const questionsUnderTest = (options: QuestionsOptions) =>
  definePlugin({ id: 'agent-loop', version: '0.0.0', operations: questionOperations, setup: questionContributions(options) })

/** An agent acting for alice inside a turn of `thread` (run `runId`), as the agent loop calls its tools. */
const agentIn = (thread: string, runId: string): Invocation => agent('agent:coder', { onBehalfOf: alice.participant, scope: { thread }, correlationId: runId })

const withQuestions = <A, E>(options: QuestionsOptions, body: (kernel: KernelShape) => Effect.Effect<A, E, Scope.Scope | SqlClient.SqlClient>) =>
  Effect.gen(function* () {
    const kernel = yield* makeKernelWithBus([threadsPlugin, questionsUnderTest(options)])
    return yield* body(kernel)
  }).pipe(Effect.provide(database), Effect.scoped, Effect.provide(NodeServices.layer))

/** Waits until an open question with this text is stored (the asking fiber wrote it). */
const openQuestion = (kernel: KernelShape, text: string) =>
  Effect.gen(function* () {
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- waits for another fiber's insert, yielding between reads
    while (true) {
      const found = yield* kernel.invoke(questionsList, {}).pipe(withInvocation(alice))
      const match = found.find(question => question.question === text)
      if (match !== undefined) return match
      yield* Effect.yieldNow
    }
  })

const openOf = (kernel: KernelShape) => kernel.invoke(questionsList, {}).pipe(withInvocation(alice))

const get = (kernel: KernelShape, id: string) => kernel.invoke(questionsGet, { id }).pipe(withInvocation(alice))

/** A person's message in a thread, and the id it was stored under. */
const said = (kernel: KernelShape, thread: string, text: string) =>
  kernel.invoke(messagesSend, { thread, parts: [{ _tag: 'Text', text }] }).pipe(withInvocation(alice))

describe('questions: slice 1 (anchor, answer provenance, withdraw, list)', () => {
  it.live('the ask stores where it was asked, so a card still finds it after 500 later messages', () =>
    withQuestions({}, kernel =>
      Effect.gen(function* () {
        const thread = yield* createThread(kernel)
        // The agent loop posted the tool-call message before it ran the tool; the ask finds it and records it.
        yield* kernel
          .invoke(messagesSend, {
            thread: thread.id,
            parts: [{ _tag: 'ToolCall', callId: 'call-ship', tool: questionsAsk.id, input: { questions: [{ question: 'Ship on Friday?' }] } }],
          })
          .pipe(withInvocation(agentIn(thread.id, 'run-ship')))
        const asking = yield* kernel
          .invoke(questionsAsk, { questions: [{ question: 'Ship on Friday?', options: [{ label: 'yes' }, { label: 'no' }] }] })
          .pipe(withInvocation(agentIn(thread.id, 'run-ship')), Effect.forkScoped)
        const asked = yield* openQuestion(kernel, 'Ship on Friday?')
        assert.strictEqual((yield* kernel.invoke(questionsGet, { threadId: thread.id, callId: 'call-ship' }).pipe(withInvocation(alice))).id, asked.id)

        // Further back than the 200-message page the pre-slice lookup read to find the call.
        yield* Effect.forEach(
          Array.from({ length: 205 }, (_, index) => index),
          index => kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: `later ${index}` }] }).pipe(withInvocation(alice)),
          { discard: true },
        )
        assert.strictEqual(
          (yield* kernel.invoke(questionsGet, { threadId: thread.id, callId: 'call-ship' }).pipe(withInvocation(alice))).id,
          asked.id,
          'the stored anchor answers the card without reading the thread again',
        )

        yield* kernel.invoke(questionsAnswer, { id: asked.id, selected: ['yes'] }).pipe(withInvocation(alice))
        yield* Fiber.join(asking)
      }),
    ),
  )

  it.live('a genuine "yes" proposed for the wrong question leaves it open, resumes nothing, and only answers the one the person confirms', () =>
    withQuestions({}, kernel =>
      Effect.gen(function* () {
        const thread = yield* createThread(kernel)
        const firstRun = yield* kernel
          .invoke(questionsAsk, { questions: [{ question: 'Ship on Friday?', options: [{ label: 'yes' }, { label: 'no' }] }] })
          .pipe(withInvocation(agentIn(thread.id, 'run-ship')), Effect.forkScoped)
        const first = yield* openQuestion(kernel, 'Ship on Friday?')
        const secondRun = yield* kernel
          .invoke(questionsAsk, { questions: [{ question: 'Tag the release?', options: [{ label: 'yes' }, { label: 'no' }] }] })
          .pipe(withInvocation(agentIn(thread.id, 'run-tag')), Effect.forkScoped)
        const second = yield* openQuestion(kernel, 'Tag the release?')
        assert.notStrictEqual(first.id, second.id)

        const reply = yield* said(kernel, thread.id, 'yes')
        // The agent reads the person's "yes" as the answer to the wrong question: that is a proposal, not an answer.
        const proposed = yield* kernel
          .invoke(questionsProposeAnswer, { id: second.id, messageId: reply.id, selected: ['yes'] })
          .pipe(withInvocation(agentIn(thread.id, 'run-tag')))
        assert.deepStrictEqual([proposed.status, proposed.proposal?.messageId], ['open', reply.id])
        assert.deepStrictEqual((yield* get(kernel, second.id)).status, 'open')
        assert.isUndefined(firstRun.pollUnsafe(), 'the first run is still blocked')
        assert.isUndefined(secondRun.pollUnsafe(), 'the second run is still blocked')

        // The same reply, proposed for the question it answers, and confirmed there: only that question settles.
        yield* kernel
          .invoke(questionsProposeAnswer, { id: first.id, messageId: reply.id, selected: ['yes'] })
          .pipe(withInvocation(agentIn(thread.id, 'run-ship')))
        const answered = yield* kernel.invoke(questionsAnswer, { id: first.id, fromMessageId: reply.id }).pipe(withInvocation(alice))
        assert.deepStrictEqual([answered.status, answered.answer?.selected, answered.answer?.fromMessageId], ['answered', ['yes'], reply.id])
        assert.deepStrictEqual((yield* Fiber.join(firstRun)).selected, ['yes'])
        // Confirming the same reply twice is the stored answer again: the run is not resumed a second time.
        assert.strictEqual((yield* kernel.invoke(questionsAnswer, { id: first.id, fromMessageId: reply.id }).pipe(withInvocation(alice))).id, first.id)
        assert.isUndefined(secondRun.pollUnsafe(), 'answering the first resumed only the first run')

        // One reply answers one question: borrowing the confirmed "yes" for the other one is refused.
        assert.deepStrictEqual((yield* get(kernel, second.id)).status, 'open')
        const borrowed = yield* Effect.flip(kernel.invoke(questionsAnswer, { id: second.id, fromMessageId: reply.id }).pipe(withInvocation(alice)))
        assert.strictEqual(borrowed._tag, 'QuestionRefused')
        if (borrowed._tag === 'QuestionRefused') assert.include(borrowed.message, 'already answers question')

        yield* kernel.invoke(questionsAnswer, { id: second.id, selected: ['no'] }).pipe(withInvocation(alice))
        assert.deepStrictEqual((yield* Fiber.join(secondRun)).selected, ['no'])
      }),
    ),
  )

  it.live('an answer from a chat reply needs the person’s own message, in that thread, posted after the question, and proposed for it', () =>
    withQuestions({}, kernel =>
      Effect.gen(function* () {
        const thread = yield* createThread(kernel)
        const other = yield* createThread(kernel)
        const asking = yield* kernel
          .invoke(questionsAsk, { questions: [{ question: 'Keep the old API?', options: [{ label: 'yes' }, { label: 'no' }] }] })
          .pipe(withInvocation(agentIn(thread.id, 'run-api')), Effect.forkScoped)
        const asked = yield* openQuestion(kernel, 'Keep the old API?')

        const byAgent = yield* kernel
          .invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'yes' }] })
          .pipe(withInvocation(agentIn(thread.id, 'run-api')))
        const notTheirs = yield* Effect.flip(
          kernel.invoke(questionsProposeAnswer, { id: asked.id, messageId: byAgent.id, selected: ['yes'] }).pipe(withInvocation(agentIn(thread.id, 'run-api'))),
        )
        assert.strictEqual(notTheirs._tag, 'QuestionRefused')
        if (notTheirs._tag === 'QuestionRefused') assert.include(notTheirs.message, "not the person's own reply")

        const elsewhere = yield* said(kernel, other.id, 'yes')
        const wrongThread = yield* Effect.flip(
          kernel
            .invoke(questionsProposeAnswer, { id: asked.id, messageId: elsewhere.id, selected: ['yes'] })
            .pipe(withInvocation(agentIn(thread.id, 'run-api'))),
        )
        assert.strictEqual(wrongThread._tag, 'QuestionRefused')
        if (wrongThread._tag === 'QuestionRefused') assert.include(wrongThread.message, `messages of thread ${thread.id}`)

        // Without a proposal the person's reply is not the answer: the choices are.
        const reply = yield* said(kernel, thread.id, 'yes')
        const unproposed = yield* Effect.flip(kernel.invoke(questionsAnswer, { id: asked.id, fromMessageId: reply.id }).pipe(withInvocation(alice)))
        assert.strictEqual(unproposed._tag, 'QuestionRefused')
        if (unproposed._tag === 'QuestionRefused') assert.include(unproposed.message, 'is not the reply the agent proposed')
        // The person proposes nothing: their answer is `questions.answer`.
        const byPerson = yield* Effect.flip(
          kernel.invoke(questionsProposeAnswer, { id: asked.id, messageId: reply.id, selected: ['yes'] }).pipe(withInvocation(alice)),
        )
        assert.strictEqual(byPerson._tag, 'QuestionRefused')
        assert.strictEqual((yield* get(kernel, asked.id)).status, 'open')

        // A record seeded as asked after the reply: a reply from before a question cannot answer it.
        const sql = yield* SqlClient.SqlClient
        const futureId = 'bbbbbbbb-1111-4111-8111-111111111111'
        // A record seeded as asked after the reply already posted: a fixed future instant, no wall clock in the test.
        const at = 4_000_000_000_000
        yield* sql`INSERT INTO inbox_questions (id, call_key, recipient, thread_id, status, created_at, question)
            VALUES (${futureId}, 'seeded:future', 'alice', ${thread.id}, 'open', ${at}, ${JSON.stringify({
              id: futureId,
              askedBy: 'agent:coder',
              recipient: 'alice',
              threadId: thread.id,
              question: 'Seeded after the fact?',
              options: [{ label: 'yes' }],
              multiSelect: false,
              allowCustom: true,
              preview: null,
              status: 'open',
              answer: null,
              createdAt: at,
              expiresAt: at + 60_000,
            })})`
        const before = yield* Effect.flip(
          kernel.invoke(questionsProposeAnswer, { id: futureId, messageId: reply.id, selected: ['yes'] }).pipe(withInvocation(agentIn(thread.id, 'run-api'))),
        )
        assert.strictEqual(before._tag, 'QuestionRefused')
        if (before._tag === 'QuestionRefused') assert.include(before.message, 'was posted before question')

        yield* kernel.invoke(questionsAnswer, { id: asked.id, selected: ['no'] }).pipe(withInvocation(alice))
        yield* Fiber.join(asking)
      }),
    ),
  )

  it.live('the agent withdraws its own open question: the waiting call returns without an answer, and nothing resumes', () =>
    withQuestions({}, kernel =>
      Effect.gen(function* () {
        const thread = yield* createThread(kernel)
        const asking = yield* kernel
          .invoke(questionsAsk, { questions: [{ question: 'Rename the package?', options: [{ label: 'yes' }, { label: 'no' }] }] })
          .pipe(withInvocation(agentIn(thread.id, 'run-rename')), Effect.forkScoped)
        const asked = yield* openQuestion(kernel, 'Rename the package?')

        const byOtherAgent = yield* Effect.flip(kernel.invoke(questionsWithdraw, { id: asked.id }).pipe(withInvocation(claude)))
        assert.strictEqual(byOtherAgent._tag, 'QuestionRefused')

        const withdrawn = yield* kernel.invoke(questionsWithdraw, { id: asked.id }).pipe(withInvocation(agentIn(thread.id, 'run-rename')))
        assert.strictEqual(withdrawn.status, 'withdrawn')
        const outcome = yield* Fiber.join(asking)
        assert.strictEqual(outcome.status, 'withdrawn')
        assert.include(outcome.note, 'withdrawn')
        assert.deepStrictEqual(yield* openOf(kernel), [], 'a withdrawn question waits on nobody')

        const twice = yield* Effect.flip(kernel.invoke(questionsWithdraw, { id: asked.id }).pipe(withInvocation(agentIn(thread.id, 'run-rename'))))
        assert.strictEqual(twice._tag, 'QuestionRefused')
        const answerIt = yield* Effect.flip(kernel.invoke(questionsAnswer, { id: asked.id, selected: ['yes'] }).pipe(withInvocation(alice)))
        assert.strictEqual(answerIt._tag, 'QuestionRefused')

        // Answered is terminal for the agent too.
        const answeredAsk = yield* kernel
          .invoke(questionsAsk, { questions: [{ question: 'Keep the CLI?', options: [{ label: 'yes' }] }] })
          .pipe(withInvocation(agentIn(thread.id, 'run-cli')), Effect.forkScoped)
        const answered = yield* openQuestion(kernel, 'Keep the CLI?')
        yield* kernel.invoke(questionsAnswer, { id: answered.id, selected: ['yes'] }).pipe(withInvocation(alice))
        yield* Fiber.join(answeredAsk)
        const tooLate = yield* Effect.flip(kernel.invoke(questionsWithdraw, { id: answered.id }).pipe(withInvocation(agentIn(thread.id, 'run-cli'))))
        assert.strictEqual(tooLate._tag, 'QuestionRefused')
      }),
    ),
  )

  it.live('the list reads open by default, any status with "all", and answers are part of the ledger', () =>
    withQuestions({}, kernel =>
      Effect.gen(function* () {
        const thread = yield* createThread(kernel)
        const answering = yield* kernel
          .invoke(questionsAsk, { questions: [{ question: 'Ship on Friday?', options: [{ label: 'yes' }] }] })
          .pipe(withInvocation(agentIn(thread.id, 'run-ship')), Effect.forkScoped)
        const shipped = yield* openQuestion(kernel, 'Ship on Friday?')
        yield* kernel.invoke(questionsAnswer, { id: shipped.id, selected: ['yes'] }).pipe(withInvocation(alice))
        yield* Fiber.join(answering)

        const open = yield* kernel
          .invoke(questionsAsk, { questions: [{ question: 'Tag the release?', options: [{ label: 'yes' }] }] })
          .pipe(withInvocation(agentIn(thread.id, 'run-tag')), Effect.forkScoped)
        const tagging = yield* openQuestion(kernel, 'Tag the release?')
        yield* kernel.invoke(questionsWithdraw, { id: tagging.id }).pipe(withInvocation(agentIn(thread.id, 'run-tag')))
        yield* Fiber.join(open)

        assert.deepStrictEqual(yield* openOf(kernel), [], 'nothing open any more')
        const all = yield* kernel.invoke(questionsList, { status: 'all' }).pipe(withInvocation(alice))
        assert.deepStrictEqual(
          all.map((question: Question) => [question.question, question.status]),
          [
            ['Tag the release?', 'withdrawn'],
            ['Ship on Friday?', 'answered'],
          ],
        )
        assert.deepStrictEqual(
          (yield* kernel.invoke(questionsList, { status: 'answered' }).pipe(withInvocation(alice))).map(question => question.question),
          ['Ship on Friday?'],
        )
        assert.deepStrictEqual(
          (yield* kernel.invoke(questionsList, { status: 'withdrawn' }).pipe(withInvocation(alice))).map(question => question.question),
          ['Tag the release?'],
        )
      }),
    ),
  )
})
