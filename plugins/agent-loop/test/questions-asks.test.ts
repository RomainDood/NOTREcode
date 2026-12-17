import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { threadsPlugin } from '@notrecode/threads'
import { threadsCreate } from '@notrecode/threads/contracts'
import { workstreamPlugin } from '@notrecode/workstream'
import { Effect, Fiber, FileSystem, Path, type Scope } from 'effect'
import { questionOperations, questionsAsk, questionsAnswer, questionsBoard, questionsList, type QuestionsOptions } from '../src/question-contracts.ts'
import { questionContributions } from '../src/questions.ts'

/**
 * Slice 2 of plugins/agent-loop/README.md, decision 1: `questions.board` projects the questions in
 * agent-loop and the workstream contributes its ask rows through `contribute(questions.board)` from its own ledger. The
 * list is one place to read with the plugin loaded, and the questions alone when it is off (its pure mapping lives in
 * `plugins/workstream/test/question-rows.test.ts`).
 */

const alice = human('alice')

const database = temporaryDatabase('questions-asks.db')

const asks = [
  '---',
  'work: workstream',
  'id: wsqst001',
  '---',
  '# Asks',
  '',
  '- [ ] Show the Questions card on a phone ^ak000001 state:built rev:940b0ff3 owner:agent',
  '- [ ] Close the question once its commit lands ^ak000002 state:open owner:person',
].join('\n')

const questionsUnderTest = (options: QuestionsOptions) =>
  definePlugin({ id: 'agent-loop', version: '0.0.0', operations: questionOperations, setup: questionContributions(options) })

const agentIn = (thread: string, runId: string): Invocation => agent('agent:coder', { onBehalfOf: alice.participant, scope: { thread }, correlationId: runId })

/** A repository with one work file: nothing for jj to read, so the board stages from the asks alone. */
const repository = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped()
  yield* fs.makeDirectory(path.join(root, 'plans', 'work'), { recursive: true })
  yield* fs.writeFileString(path.join(root, 'plans', 'work', 'asks.md'), asks)

  return root
})

const withKernel = <A, E>(options: { readonly withWorkstream: boolean }, body: (kernel: KernelShape, root: string) => Effect.Effect<A, E, Scope.Scope>) =>
  Effect.gen(function* () {
    const root = yield* repository
    const kernel = yield* makeKernelWithBus([
      threadsPlugin,
      questionsUnderTest({}),
      ...(options.withWorkstream ? [workstreamPlugin({ roots: ['plans'] })] : []),
    ])
    return yield* body(kernel, root)
  }).pipe(Effect.provide(database), Effect.scoped, Effect.provide(NodeServices.layer))

/** The agent asks one question in a new thread of `root`, and the person answers it: the two sides the list merges. */
const seededQuestion = (kernel: KernelShape, root: string) =>
  Effect.gen(function* () {
    const thread = yield* kernel.invoke(threadsCreate, { title: 'Questions and asks', project: root }).pipe(withInvocation(alice))
    const asking = yield* kernel
      .invoke(questionsAsk, { questions: [{ question: 'Ship on Friday?', options: [{ label: 'yes' }, { label: 'no' }] }] })
      .pipe(withInvocation(agentIn(thread.id, 'run-ship')), Effect.forkScoped)
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- waits for another fiber's insert, yielding between reads
    while (true) {
      const listed = yield* kernel.invoke(questionsList, { status: 'open' }).pipe(withInvocation(alice))
      const found = listed[0]
      if (found !== undefined) {
        yield* kernel.invoke(questionsAnswer, { id: found.id, selected: ['yes'] }).pipe(withInvocation(alice))
        yield* Fiber.join(asking)
        return found
      }
      yield* Effect.yieldNow
    }
  })

describe('questions.board: the asks the workstream contributes', () => {
  it.live('a loaded workstream appends “You asked” rows with their stage and commits', () =>
    withKernel({ withWorkstream: true }, (kernel, root) =>
      Effect.gen(function* () {
        const question = yield* seededQuestion(kernel, root)
        const board = yield* kernel.invoke(questionsBoard, {}).pipe(withInvocation(alice))
        assert.deepStrictEqual(
          board.rows.map(row => [row.source, row.directionText, row.status, row.text]),
          [
            ['ask', 'You asked', 'open', 'Close the question once its commit lands'],
            ['ask', 'You asked', 'built', 'Show the Questions card on a phone'],
            ['question', 'Asked you', 'answered', 'Ship on Friday?'],
          ],
          'no id collides, the asks keep their stages, and the open ask comes first',
        )
        const built = board.rows.find(row => row.text === 'Show the Questions card on a phone')
        assert.deepStrictEqual([built?.mark, built?.detail], ['waiting', 'Built'], 'an ask shows its stage')
        assert.strictEqual(built?.cardDetail, 'Built', 'the card names the same state word as the panel')
        assert.deepStrictEqual(
          built?.links.map(link => `${link.kind}:${link.value}`),
          ['commit:940b0ff3'],
          'an ask of a workstream file links the commit that did it; a plan row links its plan',
        )
        assert.strictEqual(built?.missingWorkLink, false, 'a commit is linked, so nothing is flagged')
        const open = board.rows.find(row => row.text === 'Close the question once its commit lands')
        assert.deepStrictEqual([open?.needsPerson, open?.missingWorkLink], [true, true], 'an ask the person owns with no commit is flagged')
        assert.strictEqual(open?.cardDetail, 'Needs you', 'one state word, the panel’s own')
        assert.strictEqual(question.question, 'Ship on Friday?', 'the question the agent asked is the row that reads “Asked you”')
        assert.deepStrictEqual(board.rows.find(row => row.source === 'question')?.directionText, 'Asked you')

        // One direction each side: what the agent asked, then what the person asked for.
        const askedMe = yield* kernel.invoke(questionsBoard, { direction: 'asked-me' }).pipe(withInvocation(alice))
        assert.deepStrictEqual(
          askedMe.rows.map(row => row.source),
          ['question'],
        )
        const meAsked = yield* kernel.invoke(questionsBoard, { direction: 'me-asked' }).pipe(withInvocation(alice))
        assert.deepStrictEqual(
          meAsked.rows.map(row => row.source),
          ['ask', 'ask'],
        )
      }),
    ),
  )

  it.live('without the workstream the list is the questions alone, with no id collision', () =>
    withKernel({ withWorkstream: false }, (kernel, root) =>
      Effect.gen(function* () {
        yield* seededQuestion(kernel, root)
        const board = yield* kernel.invoke(questionsBoard, {}).pipe(withInvocation(alice))
        assert.deepStrictEqual(
          board.rows.map(row => row.source),
          ['question'],
        )
        assert.strictEqual(board.counts.total, 1)
        assert.deepStrictEqual((yield* kernel.invoke(questionsBoard, { direction: 'me-asked' }).pipe(withInvocation(alice))).rows, [])
      }),
    ),
  )
})
