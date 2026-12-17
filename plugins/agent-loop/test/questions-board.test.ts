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
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Fiber, type Scope, Stream } from 'effect'
import { answerRow, QuestionsMessage } from '../src/ui/questions.ts'
import {
  questionOperations,
  questionsAsk,
  questionsAnswer,
  questionsBoard,
  questionsLink,
  questionsList,
  questionsWithdraw,
  type QuestionsOptions,
} from '../src/question-contracts.ts'
import { questionContributions } from '../src/questions.ts'

/**
 * Slice 2 of plugins/agent-loop/README.md, op 7 as agent-loop answers it: the questions alone, in one
 * list with the direction, the answer and the links. The workstream plugin appends its ask rows (its own test); this file
 * proves the list is right with that plugin off, and that a missing work link is flagged only once follow-up work was
 * agreed.
 */

const alice = human('alice')

const database = temporaryDatabase('questions-board.db')

const questionsUnderTest = (options: QuestionsOptions) =>
  definePlugin({ id: 'agent-loop', version: '0.0.0', operations: questionOperations, setup: questionContributions(options) })

const agentIn = (thread: string, runId: string): Invocation => agent('agent:coder', { onBehalfOf: alice.participant, scope: { thread }, correlationId: runId })

const withQuestions = <A, E>(options: QuestionsOptions, body: (kernel: KernelShape) => Effect.Effect<A, E, Scope.Scope>) =>
  Effect.gen(function* () {
    const kernel = yield* makeKernelWithBus([threadsPlugin, questionsUnderTest(options)])
    return yield* body(kernel)
  }).pipe(Effect.provide(database), Effect.scoped, Effect.provide(NodeServices.layer))

const createThread = (kernel: KernelShape) => kernel.invoke(threadsCreate, { title: 'Ship it' }).pipe(withInvocation(alice))

/** The agent's tool call, then the ask it runs: the anchor is stored while the call's page is still recent. */
const asked = (kernel: KernelShape, thread: string, question: string, runId: string) =>
  Effect.gen(function* () {
    const call = yield* kernel
      .invoke(messagesSend, { thread, parts: [{ _tag: 'ToolCall', callId: `call-${runId}`, tool: questionsAsk.id, input: { questions: [{ question }] } }] })
      .pipe(withInvocation(agentIn(thread, runId)))
    const asking = yield* kernel
      .invoke(questionsAsk, { questions: [{ question, options: [{ label: 'yes' }, { label: 'no' }] }] })
      .pipe(withInvocation(agentIn(thread, runId)), Effect.forkScoped)
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- waits for another fiber's insert, yielding between reads
    while (true) {
      const listed = yield* kernel.invoke(questionsList, { status: 'open' }).pipe(withInvocation(alice))
      const found = listed.find(each => each.question === question)
      if (found !== undefined) return { asking, question: found, callId: `call-${runId}`, messageId: call.id }
      yield* Effect.yieldNow
    }
  })

/** The page's connection over the real kernel, as the reader: what the panel's commands call. */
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

describe("the panel's answer command", () => {
  it.live('answers the question a row stands for: the row id is q:<id>, questions.answer gets the bare id', () =>
    withQuestions({}, kernel =>
      Effect.gen(function* () {
        const thread = yield* createThread(kernel)
        const ship = yield* asked(kernel, thread.id, 'Ship on Friday?', 'run-ship')
        // The panel's answer command calls exactly this over the page's connection (AnswerQuestion.layer).
        const message = yield* answerRow(connectionAs(kernel, alice), { id: `q:${ship.question.id}`, selected: ['yes'], custom: '' })
        assert.deepStrictEqual(message, QuestionsMessage.Answered({ id: `q:${ship.question.id}` }), 'the panel row reads as answered')
        yield* Fiber.join(ship.asking)
        const board = yield* kernel.invoke(questionsBoard, { threadId: thread.id }).pipe(withInvocation(alice))
        assert.strictEqual(board.rows[0]?.status, 'answered')
      }),
    ),
  )
})

describe('questions.board: the questions list without the workstream', () => {
  // Council round 7 (codex-ask16): the card's latest answer said "codex asks:" after it was answered, unlike the transcript.
  it.live('a CLI question reads "asks" while it waits and "asked" once answered', () =>
    withQuestions({}, kernel =>
      Effect.gen(function* () {
        const thread = yield* createThread(kernel)
        yield* asked(kernel, thread.id, 'codex asks: Ship on Friday?', 'run-ship')
        const second = yield* asked(kernel, thread.id, 'codex asks: Tag the release?', 'run-tag')
        yield* kernel.invoke(questionsAnswer, { id: second.question.id, selected: ['yes'], custom: 'after the notes' }).pipe(withInvocation(alice))
        yield* Fiber.join(second.asking)
        const board = yield* kernel.invoke(questionsBoard, { threadId: thread.id }).pipe(withInvocation(alice))
        // Council round 9 (codex-ask18): own words read as the transcript's record says them, unquoted.
        assert.deepStrictEqual(
          board.card.map(row => [row.text, row.cardWhoName, row.cardValue, row.cardDetail]),
          [
            ['codex asks: Ship on Friday?', 'coder', 'coder · now', ''],
            ['codex asked: Tag the release?', 'coder', 'You answered · now', 'yes, after the notes'],
          ],
        )
      }),
    ),
  )

  // Council round 12 (codex-ask22): the folded Questions card said "2 waiting" for a question the inbox shows as one row.
  it.live('counts and lists a question asked twice in one thread once, as the inbox folds it', () =>
    withQuestions({}, kernel =>
      Effect.gen(function* () {
        const thread = yield* createThread(kernel)
        yield* asked(kernel, thread.id, 'codex asks: Which style?', 'run-1')
        yield* asked(kernel, thread.id, 'codex asks: Which style?', 'run-2')
        yield* asked(kernel, thread.id, 'codex asks: Tag the release?', 'run-3')
        const board = yield* kernel.invoke(questionsBoard, { threadId: thread.id }).pipe(withInvocation(alice))
        assert.strictEqual(board.counts.needsYou, 2)
        assert.strictEqual(board.counts.open, 3, 'every copy is still its own open question')
        assert.deepStrictEqual(
          board.card.filter(row => row.needsPerson).map(row => row.text),
          ['codex asks: Tag the release?', 'codex asks: Which style?'],
        )
      }),
    ),
  )

  it.live('reads the direction, the answer, the anchor and the counts, open first', () =>
    withQuestions({}, kernel =>
      Effect.gen(function* () {
        const thread = yield* createThread(kernel)
        const first = yield* asked(kernel, thread.id, 'Ship on Friday?', 'run-ship')
        const second = yield* asked(kernel, thread.id, 'Tag the release?', 'run-tag')
        yield* kernel.invoke(questionsAnswer, { id: second.question.id, selected: ['yes'] }).pipe(withInvocation(alice))
        yield* Fiber.join(second.asking)

        const board = yield* kernel.invoke(questionsBoard, { threadId: thread.id }).pipe(withInvocation(alice))
        assert.deepStrictEqual(
          board.rows.map(row => [row.id.startsWith('q:'), row.directionText, row.status, row.detail]),
          [
            [true, 'Asked you', 'open', ''],
            [true, 'Asked you', 'answered', '→ yes'],
          ],
          'the open question comes first, and an answer reads as the choice made',
        )
        assert.deepStrictEqual([board.counts.open, board.counts.answered, board.counts.needsYou], [1, 1, 1])
        assert.deepStrictEqual(
          board.card.map(row => row.status),
          ['open', 'answered'],
          'the card shows the open question, then the newest answer',
        )
        assert.deepStrictEqual(
          board.card.map(row => [row.cardDetail, row.cardValue, row.cardMark]),
          [
            ['', 'coder · now', ''],
            ['yes', 'You answered · now', 'done'],
          ],
          'each open row names who asked and when, as the panel does; the answer carries the answered glyph and who gave it',
        )
        assert.deepStrictEqual(board.rows[0]?.anchor, { messageId: first.messageId, callId: first.callId }, 'where it was asked, from the anchor')
        assert.strictEqual(board.rows[0]?.participant, 'agent:coder')
        assert.strictEqual(board.rows[0]?.threadId, thread.id)

        // `me-asked` reads what the person asked for: with no workstream there is nothing on that side.
        assert.deepStrictEqual((yield* kernel.invoke(questionsBoard, { threadId: thread.id, direction: 'me-asked' }).pipe(withInvocation(alice))).rows, [])
        assert.strictEqual((yield* kernel.invoke(questionsBoard, { threadId: thread.id, status: 'answered' }).pipe(withInvocation(alice))).rows.length, 1)
        yield* kernel.invoke(questionsAnswer, { id: first.question.id, selected: ['no'] }).pipe(withInvocation(alice))
        yield* Fiber.join(first.asking)
      }),
    ),
  )

  it.live('flags a missing work link only once the answer created follow-up work', () =>
    withQuestions({}, kernel =>
      Effect.gen(function* () {
        const thread = yield* createThread(kernel)
        // A choice that needed no work: "no work link" is a quiet fact, never a flag.
        const mockup = yield* asked(kernel, thread.id, 'Which mockup?', 'run-mockup')
        yield* kernel.invoke(questionsAnswer, { id: mockup.question.id, selected: ['yes'] }).pipe(withInvocation(alice))
        yield* Fiber.join(mockup.asking)
        const quiet = (yield* kernel.invoke(questionsBoard, { threadId: thread.id }).pipe(withInvocation(alice))).rows.find(row => row.text === 'Which mockup?')
        assert.deepStrictEqual([quiet?.followUp, quiet?.missingWorkLink], [false, false], 'a mockup choice is complete without a work link')

        // A decision that agreed follow-up work, with the ask linked and the commit not yet: that is the flag.
        const decision = yield* asked(kernel, thread.id, 'Adopt the new API?', 'run-api')
        yield* kernel.invoke(questionsAnswer, { id: decision.question.id, selected: ['yes'] }).pipe(withInvocation(alice))
        yield* Fiber.join(decision.asking)
        yield* kernel.invoke(questionsLink, { id: decision.question.id, kind: 'ask', value: 'ak000001', label: 'adopt the API' }).pipe(withInvocation(alice))
        const flagged = yield* kernel.invoke(questionsBoard, { threadId: thread.id }).pipe(withInvocation(alice))
        assert.deepStrictEqual(
          flagged.rows.filter(row => row.missingWorkLink).map(row => row.text),
          ['Adopt the new API?'],
        )
        assert.strictEqual(flagged.counts.missingWorkLink, 1)

        // The commit that did it clears the flag; the row's link carries it, its detail is the answer alone.
        yield* kernel.invoke(questionsLink, { id: decision.question.id, kind: 'commit', value: '940b0ff3c2a1' }).pipe(withInvocation(alice))
        const linked = (yield* kernel.invoke(questionsBoard, { threadId: thread.id }).pipe(withInvocation(alice))).rows.find(
          row => row.text === 'Adopt the new API?',
        )
        assert.deepStrictEqual([linked?.missingWorkLink, linked?.detail], [false, '→ yes'])
        assert.deepStrictEqual(
          [linked?.link?.kind, linked?.link?.value, linked?.link?.label],
          ['commit', '940b0ff3c2a1', '940b0ff3'],
          'the link keeps the whole id and reads short',
        )
      }),
    ),
  )

  it.live('counts a withdrawn question as history and leaves it out of the card', () =>
    withQuestions({}, kernel =>
      Effect.gen(function* () {
        const thread = yield* createThread(kernel)
        const gone = yield* asked(kernel, thread.id, 'Rename the package?', 'run-rename')
        yield* kernel.invoke(questionsWithdraw, { id: gone.question.id }).pipe(withInvocation(agentIn(thread.id, 'run-rename')))
        yield* Fiber.join(gone.asking)
        const board = yield* kernel.invoke(questionsBoard, { threadId: thread.id }).pipe(withInvocation(alice))
        assert.deepStrictEqual([board.counts.withdrawn, board.counts.history, board.card.length], [1, 1, 0])
        assert.strictEqual(board.rows[0]?.detail, 'Withdrawn')
      }),
    ),
  )
})
