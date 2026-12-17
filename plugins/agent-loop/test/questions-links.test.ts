import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { threadsCreate } from '@notrecode/threads/contracts'
import { threadsPlugin } from '@notrecode/threads'
import { Effect, Fiber, type Scope } from 'effect'
import {
  questionOperations,
  questionsAsk,
  questionsAnswer,
  questionsGet,
  questionsLink,
  questionsList,
  questionsUnlink,
  type Question,
  type QuestionsOptions,
} from '../src/question-contracts.ts'
import { questionContributions } from '../src/questions.ts'

/**
 * Slice 2 of plugins/agent-loop/README.md, op 5: a question is linked to the work that resolved it by an
 * explicit id the caller passes, never by a commit's trailers and never by a URL. A link is a claim with no proof of its
 * own, so a commit link carries no trunk state: the workstream ledger proves that, not this record.
 */

const alice = human('alice')
const claude = agent('claude')

const database = temporaryDatabase('questions-links.db')

const questionsUnderTest = (options: QuestionsOptions) =>
  definePlugin({ id: 'agent-loop', version: '0.0.0', operations: questionOperations, setup: questionContributions(options) })

const agentIn = (thread: string, runId: string, id = 'agent:coder'): Invocation =>
  agent(id, { onBehalfOf: alice.participant, scope: { thread }, correlationId: runId })

const withQuestions = <A, E>(options: QuestionsOptions, body: (kernel: KernelShape) => Effect.Effect<A, E, Scope.Scope>) =>
  Effect.gen(function* () {
    const kernel = yield* makeKernelWithBus([threadsPlugin, questionsUnderTest(options)])
    return yield* body(kernel)
  }).pipe(Effect.provide(database), Effect.scoped, Effect.provide(NodeServices.layer))

const createThread = (kernel: KernelShape) => kernel.invoke(threadsCreate, { title: 'Link the work' }).pipe(withInvocation(alice))

/** An open question asked in a turn of `thread`: the ask fiber and the stored record. */
const asked = (kernel: KernelShape, thread: string, question: string, runId: string) =>
  Effect.gen(function* () {
    const asking = yield* kernel
      .invoke(questionsAsk, { questions: [{ question, options: [{ label: 'yes' }, { label: 'no' }] }] })
      .pipe(withInvocation(agentIn(thread, runId)), Effect.forkScoped)
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- waits for another fiber's insert, yielding between reads
    let found: Question | undefined
    while (found === undefined) {
      yield* Effect.yieldNow
      const listed = yield* kernel.invoke(questionsList, { status: 'open' }).pipe(withInvocation(alice))
      found = listed.find(each => each.question === question)
    }

    return { asking, question: found }
  })

const get = (kernel: KernelShape, id: string) => kernel.invoke(questionsGet, { id }).pipe(withInvocation(alice))

describe('questions: links (op 5)', () => {
  it.live('a question links to a commit, a revset, a plan row, a checklist item and an ask, append-only and by explicit id', () =>
    withQuestions({}, kernel =>
      Effect.gen(function* () {
        const thread = yield* createThread(kernel)
        const { asking, question } = yield* asked(kernel, thread.id, 'Ship on Friday?', 'run-ship')

        const commit = yield* kernel
          .invoke(questionsLink, { id: question.id, kind: 'commit', value: '940b0ff3', label: 'the fix' })
          .pipe(withInvocation(agentIn(thread.id, 'run-ship')))
        assert.deepStrictEqual(
          commit.links.map(link => [link.kind, link.value, link.label]),
          [['commit', '940b0ff3', 'the fix']],
        )
        yield* kernel.invoke(questionsLink, { id: question.id, kind: 'revset', value: 'main@origin..@' }).pipe(withInvocation(alice))
        yield* kernel
          .invoke(questionsLink, { id: question.id, kind: 'plan', value: 'plans/work/work-hierarchy.md#WH30', label: 'plan row WH30' })
          .pipe(withInvocation(alice))
        yield* kernel.invoke(questionsLink, { id: question.id, kind: 'check', value: 'WH30' }).pipe(withInvocation(alice))
        yield* kernel.invoke(questionsLink, { id: question.id, kind: 'ask', value: 'ak000001' }).pipe(withInvocation(alice))
        yield* kernel.invoke(questionsLink, { id: question.id, kind: 'pr', value: '412' }).pipe(withInvocation(alice))
        yield* kernel.invoke(questionsLink, { id: question.id, kind: 'phase', value: 'P2' }).pipe(withInvocation(alice))
        yield* kernel.invoke(questionsLink, { id: question.id, kind: 'change', value: 'sqpqzoxp' }).pipe(withInvocation(alice))

        const linked = yield* get(kernel, question.id)
        assert.deepStrictEqual(
          linked.links.map(link => `${link.kind}:${link.value}`),
          [
            'commit:940b0ff3',
            'revset:main@origin..@',
            'plan:plans/work/work-hierarchy.md#WH30',
            'check:WH30',
            'ask:ak000001',
            'pr:412',
            'phase:P2',
            'change:sqpqzoxp',
          ],
          'every link is the id passed, appended in order, with no stub invented for a kind nobody linked',
        )
        assert.deepStrictEqual(
          Object.keys(linked.links[0] ?? {}).sort(),
          ['at', 'by', 'kind', 'label', 'value'],
          'a link carries who, when and what: no `onTrunk`, `proven` or url field claims a proof or a location',
        )
        assert.strictEqual(linked.links[0]?.by, 'agent:coder', 'the agent that added it is recorded')
        assert.deepStrictEqual((yield* kernel.invoke(questionsList, { status: 'all' }).pipe(withInvocation(alice)))[0]?.links.length, 8)

        // The same kind and value again is the link already there, not a second row.
        const twice = yield* kernel.invoke(questionsLink, { id: question.id, kind: 'commit', value: '940b0ff3' }).pipe(withInvocation(alice))
        assert.strictEqual(twice.links.length, 8)

        yield* kernel.invoke(questionsAnswer, { id: question.id, selected: ['yes'] }).pipe(withInvocation(alice))
        yield* Fiber.join(asking)
        assert.strictEqual((yield* get(kernel, question.id)).links.length, 8, 'the answer keeps the links')
      }),
    ),
  )

  it.live('a link value that is not shaped like its kind is refused, and nothing is stored', () =>
    withQuestions({}, kernel =>
      Effect.gen(function* () {
        const thread = yield* createThread(kernel)
        const { asking, question } = yield* asked(kernel, thread.id, 'Keep the old API?', 'run-api')
        const cases = [
          { kind: 'commit' as const, value: 'https://github.com/notrecode/notrecode/pull/412', says: 'at least 4 letters or digits' },
          { kind: 'pr' as const, value: '#412', says: 'change-request number' },
          { kind: 'plan' as const, value: 'plans/work', says: 'plans/<file>.md' },
          { kind: 'check' as const, value: '^WH30', says: 'letters, digits' },
        ] as const
        for (const each of cases) {
          const refused = yield* Effect.flip(kernel.invoke(questionsLink, { id: question.id, ...each }).pipe(withInvocation(alice)))
          assert.strictEqual(refused._tag, 'QuestionRefused', `${each.kind} ${each.value} is refused`)
          if (refused._tag === 'QuestionRefused') assert.include(refused.message, each.says)
        }
        assert.deepStrictEqual((yield* get(kernel, question.id)).links, [])
        yield* kernel.invoke(questionsAnswer, { id: question.id, selected: ['no'] }).pipe(withInvocation(alice))
        yield* Fiber.join(asking)
      }),
    ),
  )

  it.live('only the agent that added a link, or the person, removes it', () =>
    withQuestions({}, kernel =>
      Effect.gen(function* () {
        const thread = yield* createThread(kernel)
        const { asking, question } = yield* asked(kernel, thread.id, 'Rename the package?', 'run-rename')
        yield* kernel
          .invoke(questionsLink, { id: question.id, kind: 'plan', value: 'plans/work/asks.md#ak000001' })
          .pipe(withInvocation(agentIn(thread.id, 'run-rename')))

        const otherAgent = yield* Effect.flip(
          kernel.invoke(questionsUnlink, { id: question.id, kind: 'plan', value: 'plans/work/asks.md#ak000001' }).pipe(withInvocation(claude)),
        )
        assert.strictEqual(otherAgent._tag, 'QuestionRefused')
        if (otherAgent._tag === 'QuestionRefused') assert.include(otherAgent.message, 'only that agent or the person removes it')

        const missing = yield* Effect.flip(kernel.invoke(questionsUnlink, { id: question.id, kind: 'commit', value: '940b0ff3' }).pipe(withInvocation(alice)))
        assert.strictEqual(missing._tag, 'QuestionRefused')

        // The person removes the agent's link.
        const removed = yield* kernel
          .invoke(questionsUnlink, { id: question.id, kind: 'plan', value: 'plans/work/asks.md#ak000001' })
          .pipe(withInvocation(alice))
        assert.deepStrictEqual(removed.links, [])

        // An agent removes its own.
        yield* kernel.invoke(questionsLink, { id: question.id, kind: 'commit', value: '940b0ff3' }).pipe(withInvocation(agentIn(thread.id, 'run-rename')))
        const own = yield* kernel
          .invoke(questionsUnlink, { id: question.id, kind: 'commit', value: '940b0ff3' })
          .pipe(withInvocation(agentIn(thread.id, 'run-rename')))
        assert.deepStrictEqual(own.links, [])

        yield* kernel.invoke(questionsAnswer, { id: question.id, selected: ['yes'] }).pipe(withInvocation(alice))
        yield* Fiber.join(asking)
      }),
    ),
  )
})
