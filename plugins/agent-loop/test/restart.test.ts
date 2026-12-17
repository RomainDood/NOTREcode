import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { runsGet, runsList } from '@notrecode/runs'
import { messagesList, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Fiber, Option, type Scope } from 'effect'
import { agentRun, questionsAnswer, questionsAsk, questionsList, turnRunKind } from '../src/index.ts'
import { scratch, session, settled } from './harness.ts'

/**
 * `questions.ask` across a restart (plans/17 AD5): a turn waiting for an answer is closed with the process, the kernel
 * boots again on the same SQLite file, and the answer given after the restart reaches the turn. The turn's run stays
 * `running` while it waits, so the second boot's `runs.recover` re-drives it, and the re-run of the unfinished tool call
 * finds its question by run, thread and text instead of asking a second one (`src/questions.ts`, the call key).
 * `questions.test.ts` proves the same call asked again inside one process; this proves the same call asked again after a
 * real boot.
 */

const model = 'scripted/default'
/** The one tool this turn may call: the question tool the loop registers as an agent tool, no file or shell tool. */
const loop = { defaultModel: model, questions: { pollMillis: 10 }, agents: [{ id: 'default', model, tools: [questionsAsk.id] }] }
const question = 'Which database should the tests use?'

const live = <A, E>(name: string, test: () => Effect.Effect<A, E, Scope.Scope>, timeout?: number) => it.live(name, test, timeout)

/** Every part of the thread's messages, oldest first. */
const partsOf = (kernel: KernelShape, threadId: string) =>
  Effect.map(kernel.invoke(messagesList, { thread: threadId, limit: 500 }), page => page.messages.flatMap(message => message.parts))

/** The outcomes of the `questions.ask` calls whose tool result the loop committed. */
const askOutcomes = (kernel: KernelShape, threadId: string) =>
  Effect.map(partsOf(kernel, threadId), parts =>
    parts.flatMap(part =>
      part._tag === 'ToolResult' && typeof part.output === 'object' && part.output !== null && 'questionId' in part.output ? [part.output] : [],
    ),
  )

describe('a question held across a restart', () => {
  live(
    'a turn waiting on questions.ask is closed mid-wait, and the answer given after the restart reaches it',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const common = { home: dirs.home, workspace: dirs.workspace }

        // Boot 1: the model asks, and the turn parks in the question, which nothing in this process answers.
        const held = yield* session(
          {
            ...common,
            agentLoop: loop,
            turns: [{ toolCalls: [{ name: 'questions_ask', params: { questions: [{ question, options: [{ label: 'SQLite' }, { label: 'Postgres' }] }] } }] }],
          },
          Effect.scoped(
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const thread = yield* kernel.invoke(threadsCreate, { title: 'pick a database' })
              yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Ask me which database to use.' }] })
              const running = yield* kernel.invoke(agentRun, { threadId: thread.id }).pipe(Effect.forkScoped)
              const pending = yield* kernel
                .invoke(questionsList, {})
                .pipe(Effect.repeat({ until: questions => questions.length > 0 }), Effect.timeoutOption('10 seconds'))
              assert.isTrue(Option.isSome(pending), 'the asking call stores its question')
              const [asked] = Option.getOrThrow(pending)
              const [run] = yield* kernel.invoke(runsList, { kind: turnRunKind, threadId: thread.id, limit: 5 })
              assert.isDefined(run)
              assert.strictEqual(run.state, 'running', 'a turn waiting on its person stays running, so a restart is what re-drives it')
              // The process goes away mid-wait: the turn's fiber dies with it, and the question is still unanswered.
              yield* Fiber.interrupt(running)
              assert.deepStrictEqual(yield* askOutcomes(kernel, thread.id), [], 'the asking call never returned before the restart')
              if (asked === undefined) return yield* Effect.die('the asking call stored no question')

              return { threadId: thread.id, runId: run.runId, questionId: asked.id }
            }),
          ),
        )

        // Boot 2 on the same home, with one scripted turn left: a replay that called the model again would fail here.
        yield* session(
          { ...common, agentLoop: loop, turns: [{ text: ['We will use SQLite.'] }] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            assert.strictEqual((yield* kernel.invoke(runsGet, { runId: held.runId })).state, 'running', 'the restart finds the run waiting on its question')
            // Answering in the process that restarted is what the person does; the re-run ask polls for it.
            const answered = yield* kernel.invoke(questionsAnswer, { id: held.questionId, selected: ['SQLite'] })
            assert.strictEqual(answered.status, 'answered')

            const completed = yield* settled(held.runId).pipe(Effect.timeoutOption('10 seconds'))
            assert.isTrue(Option.isSome(completed), 'the answer given after the restart reaches the turn that was waiting for it')
            assert.strictEqual(Option.getOrThrow(completed).state, 'completed')

            assert.deepStrictEqual(
              (yield* askOutcomes(kernel, held.threadId)).map(outcome => ({
                questionId: outcome.questionId,
                status: outcome.status,
                selected: outcome.selected,
              })),
              [{ questionId: held.questionId, status: 'answered', selected: ['SQLite'] }],
              'one asking call returned, with the answer, on the question it asked before the restart',
            )
            assert.deepStrictEqual(
              (yield* kernel.invoke(questionsList, { status: 'all' })).map(listed => [listed.id, listed.status]),
              [[held.questionId, 'answered']],
              'the resumed call re-attached to its question instead of asking a second one',
            )
            const texts = (yield* partsOf(kernel, held.threadId)).flatMap(part => (part._tag === 'Text' ? [part.text] : []))
            assert.deepStrictEqual(
              texts.filter(text => text === 'We will use SQLite.'),
              ['We will use SQLite.'],
              'the answer the resumed turn read from the model lands once',
            )
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Two boots (migrations, every built-in, two recovery passes), a question and one bounded wait on the run.
    30_000,
  )
})
