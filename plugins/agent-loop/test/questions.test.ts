import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { uiContributions } from '@notrecode/runtime-contracts/ui'
import { uiHostPlugin } from '@notrecode/runtime-contracts/ui-host'
import { contribute } from '@notrecode/kernel/contribution'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { runsPlugin } from '@notrecode/runs'
import { threadsPlugin } from '@notrecode/threads'
import { messagesList, threadsArchiveHolds, threadsLink } from '@notrecode/threads/contracts'
import { Clock, Deferred, Effect, Fiber, Schema, type Scope } from 'effect'
import { SqlClient } from 'effect/sql'
import { makeInboxPlugin } from '@notrecode/inbox'
import { inboxCounts, inboxList } from '@notrecode/inbox/contracts'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { threadsCreate } from '@notrecode/threads/contracts'
import {
  questionOperations,
  questionsAnswer,
  questionsAsk,
  questionsGet,
  questionsList,
  QuestionStored,
  questionsWithdraw,
  type QuestionsOptions,
} from '../src/question-contracts.ts'
import { questionNotificationKinds } from '../src/notification.ts'
import { questionContributions } from '../src/questions.ts'

const exposureBase = definePlugin({
  id: 'exposure-base',
  version: '1.0.0',
  operations: [toolsExposed],
  setup: Effect.succeed([contribute(toolsExposed).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
})

const alice = human('alice')
const claude = agent('claude')

/** A fresh SQLite file per test. */
const database = temporaryDatabase('questions.db')

const createThread = (kernel: KernelShape) => kernel.invoke(threadsCreate, { title: 'Pick a database' }).pipe(withInvocation(alice))

/** The agent loop's question contributions alone, so the test needs no model or agent. */
const questionsUnderTest = (options: QuestionsOptions) =>
  definePlugin({ id: 'agent-loop', version: '0.0.0', operations: questionOperations, setup: questionContributions(options) })

/** An agent acting for alice inside a turn of `thread` (run `run-1`), as the agent loop calls its tools. */
const agentIn = (thread: string, runId = 'run-1'): Invocation =>
  agent('agent:coder', { onBehalfOf: alice.participant, scope: { thread }, correlationId: runId })

const withQuestions = <A, E>(options: QuestionsOptions, body: (kernel: KernelShape) => Effect.Effect<A, E, Scope.Scope | SqlClient.SqlClient>) =>
  Effect.gen(function* () {
    const kernel = yield* makeKernelWithBus([
      exposureBase,
      uiHostPlugin(),
      threadsPlugin,
      runsPlugin(),
      // The kinds this writer publishes, registered by the center that stores them.
      makeInboxPlugin({ notificationKinds: [...questionNotificationKinds] }),
      questionsUnderTest(options),
    ])
    return yield* body(kernel)
  }).pipe(Effect.provide(database), Effect.scoped, Effect.provide(NodeServices.layer))

/** Waits until the question shows up as open for alice (the asking fiber stored it). */
const pendingOf = (kernel: KernelShape) =>
  Effect.gen(function* () {
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- waits for another fiber's insert, yielding between reads
    while (true) {
      const [first] = yield* kernel.invoke(questionsList, {}).pipe(withInvocation(alice))
      if (first !== undefined) return first
      yield* Effect.yieldNow
    }
  })

/** The `questions.ask` tool calls a relay posted in `thread` (the asking fiber's `postRelay` wrote them). */
const relayedCallsIn = (kernel: KernelShape, thread: string) =>
  kernel.invoke(messagesList, { thread, order: 'desc', limit: 200 }).pipe(
    withInvocation(alice),
    Effect.map(page =>
      page.messages.flatMap(message => message.parts.flatMap(part => (part._tag === 'ToolCall' && part.tool === questionsAsk.id ? [part] : []))),
    ),
  )

describe('questions (ask the user)', () => {
  it.live('an agent asks, the call waits, the user answers, and the agent gets the choice; the inbox shows the question', () =>
    withQuestions({}, kernel =>
      Effect.gen(function* () {
        const thread = yield* createThread(kernel)
        const asking = yield* kernel
          .invoke(questionsAsk, {
            questions: [
              {
                question: 'Which database should the tests use?',
                options: [
                  { label: 'SQLite (Recommended)', description: 'No setup.', preview: '<table><tr><td>sqlite</td></tr></table>' },
                  { label: 'Postgres' },
                ],
                preview: '<table><tr><td>sqlite</td></tr></table>',
              },
            ],
          })
          .pipe(withInvocation(agentIn(thread.id)), Effect.forkScoped)
        const pending = yield* pendingOf(kernel)
        assert.deepStrictEqual([pending.status, pending.askedBy, pending.recipient, pending.threadId], ['open', 'agent:coder', 'alice', thread.id])
        // A choice can carry its own self-contained HTML, drawn like the question's preview: each stays with its label.
        assert.include(pending.options[0]?.preview ?? '', '<table>', 'the option keeps the preview it was asked with')

        const inbox = yield* kernel.invoke(inboxList, {}).pipe(withInvocation(alice))
        assert.include(
          inbox.items.map(item => item.title),
          'Which database should the tests use?',
        )
        // One neutral row carrying the declared kind; a question waits on a person, so it needs them.
        assert.strictEqual(inbox.items[0]?.notification?.kind, 'questions.asked')
        assert.strictEqual(inbox.items[0]?.needsYou, true)

        const byAgent = yield* Effect.flip(kernel.invoke(questionsAnswer, { id: pending.id, selected: ['Postgres'] }).pipe(withInvocation(claude)))
        assert.strictEqual(byAgent._tag, 'QuestionRefused')
        const notAnOption = yield* Effect.flip(kernel.invoke(questionsAnswer, { id: pending.id, selected: ['MySQL'] }).pipe(withInvocation(alice)))
        assert.include(notAnOption.message, 'not an option: MySQL')
        const twice = yield* Effect.flip(
          kernel.invoke(questionsAnswer, { id: pending.id, selected: ['Postgres', 'SQLite (Recommended)'] }).pipe(withInvocation(alice)),
        )
        assert.include(twice.message, 'takes one choice')

        const answered = yield* kernel
          .invoke(questionsAnswer, { id: pending.id, selected: ['Postgres'], custom: 'with the docker compose file' })
          .pipe(withInvocation(alice))
        assert.strictEqual(answered.status, 'answered')
        const outcome = yield* Fiber.join(asking)
        assert.deepStrictEqual([outcome.status, outcome.selected, outcome.custom], ['answered', ['Postgres'], 'with the docker compose file'])
        assert.strictEqual(outcome.note, 'The user answered: Postgres (“with the docker compose file”).')
        assert.deepStrictEqual(yield* kernel.invoke(questionsList, {}).pipe(withInvocation(alice)), [], 'nothing open any more')

        // The same call asked again (a resumed turn re-runs it) gets the stored answer instead of a second question.
        const again = yield* kernel
          .invoke(questionsAsk, { questions: [{ question: 'Which database should the tests use?' }] })
          .pipe(withInvocation(agentIn(thread.id)))
        assert.deepStrictEqual([again.questionId, again.status], [pending.id, 'answered'])
      }),
    ),
  )

  it.live('a caller providing QuestionStored hears of the question once it is stored, before the answer, also when a resumed call finds it', () =>
    withQuestions({ pollMillis: 10 }, kernel =>
      Effect.gen(function* () {
        const thread = yield* createThread(kernel)
        const askHeard = Effect.fn(function* () {
          const heard = yield* Deferred.make<string>()
          const asking = yield* kernel
            .invoke(questionsAsk, { questions: [{ question: 'Ship on Friday?', options: [{ label: 'Yes' }, { label: 'No' }] }] })
            .pipe(
              Effect.provideService(QuestionStored, question => Effect.asVoid(Deferred.succeed(heard, question.id))),
              withInvocation(agentIn(thread.id)),
              Effect.forkScoped,
            )

          return { id: yield* Deferred.await(heard), asking }
        })
        const first = yield* askHeard()
        // Heard means readable: one read finds it, no retry.
        const [open] = yield* kernel.invoke(questionsList, {}).pipe(withInvocation(alice))
        assert.strictEqual(open?.id, first.id)
        // The same call asked again while it waits (a resumed turn) finds the stored question and says so too.
        const resumed = yield* askHeard()
        assert.strictEqual(resumed.id, first.id)
        yield* kernel.invoke(questionsAnswer, { id: first.id, selected: ['Yes'] }).pipe(withInvocation(alice))
        assert.deepStrictEqual((yield* Fiber.join(first.asking)).selected, ['Yes'])
        assert.deepStrictEqual((yield* Fiber.join(resumed.asking)).selected, ['Yes'])
      }),
    ),
  )

  it.live('answering a settled question with the same answer is idempotent; a different answer is still refused', () =>
    withQuestions({ pollMillis: 10 }, kernel =>
      Effect.gen(function* () {
        const asking = yield* kernel
          .invoke(questionsAsk, { questions: [{ question: 'Ship it today?', options: [{ label: 'Yes' }, { label: 'No' }] }] })
          .pipe(withInvocation(agentIn('t1')), Effect.forkScoped)
        const pending = yield* pendingOf(kernel)
        const first = yield* kernel.invoke(questionsAnswer, { id: pending.id, selected: ['Yes'] }).pipe(withInvocation(alice))
        const resent = yield* kernel.invoke(questionsAnswer, { id: pending.id, selected: ['Yes'] }).pipe(withInvocation(alice))
        assert.strictEqual(resent.status, 'answered')
        assert.deepStrictEqual(resent.answer, first.answer, 'an identical resend returns the same stored answer')
        const changed = yield* Effect.flip(kernel.invoke(questionsAnswer, { id: pending.id, selected: ['No'] }).pipe(withInvocation(alice)))
        assert.include(changed.message, 'already answered')
        yield* Fiber.join(asking)
      }),
    ),
  )

  it.live('an empty answer skips the question; an unanswered one expires with a note the model can act on', () =>
    withQuestions({ pollMillis: 10 }, kernel =>
      Effect.gen(function* () {
        const asking = yield* kernel
          .invoke(questionsAsk, { questions: [{ question: 'Rename the package?' }] })
          .pipe(withInvocation(agentIn('t1')), Effect.forkScoped)
        const pending = yield* pendingOf(kernel)
        yield* kernel.invoke(questionsAnswer, { id: pending.id }).pipe(withInvocation(alice))
        const skipped = yield* Fiber.join(asking)
        assert.deepStrictEqual([skipped.status, skipped.note], ['skipped', 'The user skipped the question: continue without it and do not ask it again.'])

        const expired = yield* kernel
          .invoke(questionsAsk, { questions: [{ question: 'Anyone there?' }], timeoutSeconds: 1 })
          .pipe(withInvocation(agentIn('t1', 'run-2')))
        assert.strictEqual(expired.status, 'expired')
        assert.include(expired.note, 'continue with what the answer does not block')
      }),
    ),
  )

  it.live('an expired question stays answerable by its person, and the asking thread reads the late answer', () =>
    withQuestions({ pollMillis: 10 }, kernel =>
      Effect.gen(function* () {
        const thread = yield* createThread(kernel)
        const expired = yield* kernel
          .invoke(questionsAsk, { questions: [{ question: 'Ship on Friday?', options: [{ label: 'yes' }, { label: 'no' }] }], timeoutSeconds: 1 })
          .pipe(withInvocation(agentIn(thread.id, 'run-late')))
        assert.strictEqual(expired.status, 'expired')
        const byAgent = yield* Effect.flip(kernel.invoke(questionsAnswer, { id: expired.questionId, selected: ['yes'] }).pipe(withInvocation(claude)))
        assert.strictEqual(byAgent._tag, 'QuestionRefused')

        const late = yield* kernel.invoke(questionsAnswer, { id: expired.questionId, selected: ['yes'] }).pipe(withInvocation(alice))
        assert.deepStrictEqual([late.status, late.answer?.selected], ['answered', ['yes']])
        const posted = (yield* kernel.invoke(messagesList, { thread: thread.id, limit: 50 }).pipe(withInvocation(alice))).messages
        const text = posted.flatMap(message => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : []))).join('\n')
        assert.include(text, 'Ship on Friday?')
        assert.include(text, 'yes')
        const again = yield* Effect.flip(kernel.invoke(questionsAnswer, { id: expired.questionId, selected: ['no'] }).pipe(withInvocation(alice)))
        assert.include(again.message, 'already answered')
      }),
    ),
  )

  it.live('lateAnswers: false keeps an expired question closed', () =>
    withQuestions({ pollMillis: 10, lateAnswers: false }, kernel =>
      Effect.gen(function* () {
        const expired = yield* kernel
          .invoke(questionsAsk, { questions: [{ question: 'Anyone there?' }], timeoutSeconds: 1 })
          .pipe(withInvocation(agentIn('t1', 'run-2')))
        const late = yield* Effect.flip(kernel.invoke(questionsAnswer, { id: expired.questionId, custom: 'yes' }).pipe(withInvocation(alice)))
        assert.include(late.message, 'already expired')
      }),
    ),
  )

  it.live('a pending question holds its thread out of auto-archive until it is answered', () =>
    withQuestions({ pollMillis: 10 }, kernel =>
      Effect.gen(function* () {
        const thread = yield* createThread(kernel)
        const asking = yield* kernel
          .invoke(questionsAsk, { questions: [{ question: 'Keep the old API?' }] })
          .pipe(withInvocation(agentIn(thread.id)), Effect.forkScoped)
        const pending = yield* pendingOf(kernel)
        const held = (yield* kernel.invoke(threadsArchiveHolds, { thread: thread.id })).holds
        assert.deepStrictEqual(
          held.map(hold => hold.by),
          ['questions'],
        )
        assert.include(held[0]?.reason ?? '', 'Keep the old API?')
        yield* kernel.invoke(questionsAnswer, { id: pending.id, custom: 'no' }).pipe(withInvocation(alice))
        yield* Fiber.join(asking)
        assert.deepStrictEqual((yield* kernel.invoke(threadsArchiveHolds, { thread: thread.id })).holds, [])
      }),
    ),
  )

  it.live('the card under the questions.ask tool row is an Effect UI island (drawn in test/question-card.effect.test.ts)', () =>
    withQuestions({}, kernel =>
      Effect.gen(function* () {
        const entries = yield* kernel.invoke(uiContributions, { slot: 'timeline.card:questions.ask' })
        assert.deepStrictEqual(
          entries.map(entry => [entry.id, 'source' in entry ? entry.source : null]),
          [['questions.card', { _tag: 'Island', module: '@notrecode/agent-loop/ui/question-card' }]],
        )
      }),
    ),
  )

  it.live("a subagent's question is relayed to the top thread of its delegation chain and answered there", () =>
    withQuestions({ pollMillis: 10 }, kernel =>
      Effect.gen(function* () {
        const parent = yield* createThread(kernel)
        const child = yield* createThread(kernel)
        const grandchild = yield* createThread(kernel)
        yield* kernel.invoke(threadsLink, { threadId: child.id, parentId: parent.id, kind: 'delegation' }).pipe(withInvocation(alice))
        yield* kernel.invoke(threadsLink, { threadId: grandchild.id, parentId: child.id, kind: 'delegation' }).pipe(withInvocation(alice))

        const asking = yield* kernel
          .invoke(questionsAsk, { questions: [{ question: 'Ship it today?', options: [{ label: 'Yes' }, { label: 'No' }] }] })
          .pipe(withInvocation(agentIn(grandchild.id)), Effect.forkScoped)
        const pending = yield* pendingOf(kernel)

        assert.strictEqual(pending.relayThreadId, parent.id)
        const [call] = yield* relayedCallsIn(kernel, parent.id)
        assert.strictEqual(call?.callId, `question:${pending.id}`)
        assert.deepNestedInclude(call?.input ?? {}, { question: 'Ship it today?', questionId: pending.id, askedIn: grandchild.id })
        assert.deepStrictEqual(
          (yield* kernel.invoke(questionsList, { threadId: parent.id }).pipe(withInvocation(alice))).map(question => question.id),
          [pending.id],
        )
        assert.strictEqual((yield* kernel.invoke(questionsGet, { threadId: parent.id, callId: call?.callId ?? '' }).pipe(withInvocation(alice))).id, pending.id)
        const inbox = yield* kernel.invoke(inboxList, {}).pipe(withInvocation(alice))
        const item = inbox.items.find(each => each.title === 'Ship it today?')
        assert.strictEqual(item?.thread, parent.id)
        assert.include(item?.body, `Asked by a subagent in thread ${grandchild.id}.`)

        yield* kernel.invoke(questionsAnswer, { id: pending.id, selected: ['Yes'] }).pipe(withInvocation(alice))
        assert.deepStrictEqual((yield* Fiber.join(asking)).selected, ['Yes'])
        const closed = yield* kernel.invoke(messagesList, { thread: parent.id, order: 'desc', limit: 200 }).pipe(withInvocation(alice))
        const result = closed.messages.flatMap(message => message.parts).find(part => part._tag === 'ToolResult' && part.callId === call?.callId)
        assert.deepNestedInclude(result ?? {}, { 'output.status': 'answered', 'output.selected': ['Yes'] })
      }),
    ),
  )

  it.live('a question withdrawn after its asking call stopped still closes its inbox row (Skip on the card)', () =>
    withQuestions({}, kernel =>
      Effect.gen(function* () {
        const thread = yield* createThread(kernel)
        const asking = yield* kernel
          .invoke(questionsAsk, { questions: [{ question: 'Skip me?', options: [{ label: 'Yes' }] }] })
          .pipe(withInvocation(agentIn(thread.id)), Effect.forkScoped)
        const pending = yield* pendingOf(kernel)
        const openRow = (yield* kernel.invoke(inboxList, {}).pipe(withInvocation(alice))).items.find(item => item.title === 'Skip me?')
        assert.isDefined(openRow, 'the notice is open while the question waits')
        assert.isNull(openRow?.resolvedAt ?? null)
        // The run's card was decided: the turn stops its asking call first, then withdraws what is left open.
        yield* Fiber.interrupt(asking)
        yield* kernel.invoke(questionsWithdraw, { id: pending.id }).pipe(withInvocation(alice))
        const after = (yield* kernel.invoke(inboxList, {}).pipe(withInvocation(alice))).items.find(item => item.title === 'Skip me?')
        assert.isTrue(after === undefined || (after.resolvedAt ?? null) !== null, 'the notice closed with the question')
      }),
    ),
  )

  // Council round 11 (codex-ask21): an agent that asked the same question again in one thread gets one answer; the older
  // ask is withdrawn as `asked again`, and while both wait the bell counts them once.
  it.live('answering the newest of two identical asks in one thread withdraws the older one as asked again', () =>
    withQuestions({}, kernel =>
      Effect.gen(function* () {
        const thread = yield* createThread(kernel)
        const ask = (runId: string) =>
          kernel
            .invoke(questionsAsk, { questions: [{ question: 'Which style?', options: [{ label: 'Concise' }, { label: 'Detailed' }] }] })
            .pipe(withInvocation(agentIn(thread.id, runId)), Effect.forkScoped)
        const first = yield* ask('run-1')
        yield* pendingOf(kernel)
        const second = yield* ask('run-2')
        // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- waits for the second fiber's insert
        while ((yield* kernel.invoke(questionsList, {}).pipe(withInvocation(alice))).length < 2) yield* Effect.yieldNow
        const [newest, older] = yield* kernel.invoke(questionsList, {}).pipe(withInvocation(alice))
        assert.isDefined(newest)
        assert.isDefined(older)
        assert.strictEqual((yield* kernel.invoke(inboxCounts, {}).pipe(withInvocation(alice))).unread, 1, 'a repeated ask counts once')
        yield* kernel.invoke(questionsAnswer, { id: newest?.id ?? '', selected: ['Concise'] }).pipe(withInvocation(alice))
        const withdrawn = yield* kernel.invoke(questionsGet, { id: older?.id ?? '' }).pipe(withInvocation(alice))
        assert.strictEqual(withdrawn.status, 'withdrawn')
        assert.strictEqual(withdrawn.withdrawnReason, 'asked again')
        assert.deepStrictEqual((yield* Fiber.join(second)).selected, ['Concise'])
        assert.strictEqual((yield* Fiber.join(first)).status, 'withdrawn')
        assert.deepStrictEqual(yield* kernel.invoke(questionsList, {}).pipe(withInvocation(alice)), [])
      }),
    ),
  )

  // Council round 12 (codex-ask22, lead decision): Skip on a repeated ask settles every copy, as an answer does; a plain
  // withdrawal (a cancelled turn) leaves the older ask waiting.
  it.live('skipping the newest of two identical asks withdraws the older one as asked again; a plain withdrawal does not', () =>
    withQuestions({}, kernel =>
      Effect.gen(function* () {
        const thread = yield* createThread(kernel)
        const ask = (runId: string) =>
          kernel
            .invoke(questionsAsk, { questions: [{ question: 'Which style?', options: [{ label: 'Concise' }, { label: 'Detailed' }] }] })
            .pipe(withInvocation(agentIn(thread.id, runId)), Effect.forkScoped)
        // Each round asks from runs of its own: a call key seen before resumes its settled question instead.
        const askTwice = (round: string) =>
          Effect.gen(function* () {
            const before = (yield* kernel.invoke(questionsList, {}).pipe(withInvocation(alice))).length
            const first = yield* ask(`${round}-1`)
            // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- waits for the first fiber's insert
            while ((yield* kernel.invoke(questionsList, {}).pipe(withInvocation(alice))).length < before + 1) yield* Effect.yieldNow
            const second = yield* ask(`${round}-2`)
            // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- waits for the second fiber's insert
            while ((yield* kernel.invoke(questionsList, {}).pipe(withInvocation(alice))).length < before + 2) yield* Effect.yieldNow
            const [newest, older] = yield* kernel.invoke(questionsList, {}).pipe(withInvocation(alice))

            assert.isDefined(newest)
            assert.isDefined(older)
            return { first, second, newest: newest?.id ?? '', older: older?.id ?? '' }
          })
        const plain = yield* askTwice('plain')
        yield* kernel.invoke(questionsWithdraw, { id: plain.newest }).pipe(withInvocation(alice))
        assert.strictEqual((yield* kernel.invoke(questionsGet, { id: plain.older }).pipe(withInvocation(alice))).status, 'open')
        yield* kernel.invoke(questionsWithdraw, { id: plain.older }).pipe(withInvocation(alice))
        yield* Fiber.join(plain.first)
        yield* Fiber.join(plain.second)

        const skipped = yield* askTwice('skip')
        yield* kernel.invoke(questionsWithdraw, { id: skipped.newest, skipped: true }).pipe(withInvocation(alice))
        const older = yield* kernel.invoke(questionsGet, { id: skipped.older }).pipe(withInvocation(alice))
        assert.strictEqual(older.status, 'withdrawn')
        assert.strictEqual(older.withdrawnReason, 'asked again')
        assert.strictEqual((yield* Fiber.join(skipped.first)).status, 'withdrawn')
        assert.deepStrictEqual(yield* kernel.invoke(questionsList, {}).pipe(withInvocation(alice)), [])
      }),
    ),
  )

  it.live('relayToParent off keeps a subagent question in its own thread', () =>
    withQuestions({ pollMillis: 10, relayToParent: false }, kernel =>
      Effect.gen(function* () {
        const parent = yield* createThread(kernel)
        const child = yield* createThread(kernel)
        yield* kernel.invoke(threadsLink, { threadId: child.id, parentId: parent.id, kind: 'delegation' }).pipe(withInvocation(alice))
        const asking = yield* kernel
          .invoke(questionsAsk, { questions: [{ question: 'Tag the release?', options: [{ label: 'Yes' }] }] })
          .pipe(withInvocation(agentIn(child.id)), Effect.forkScoped)
        const pending = yield* pendingOf(kernel)
        assert.isUndefined(pending.relayThreadId)
        assert.deepStrictEqual(yield* kernel.invoke(messagesList, { thread: parent.id }).pipe(withInvocation(alice)), { messages: [], next: null })
        yield* kernel.invoke(questionsAnswer, { id: pending.id, selected: ['Yes'] }).pipe(withInvocation(alice))
        assert.deepStrictEqual((yield* Fiber.join(asking)).selected, ['Yes'])
      }),
    ),
  )

  it.live('a question id works by any unique prefix of at least 8 characters, and a short or shared one is refused with its candidates', () =>
    withQuestions({ pollMillis: 10 }, kernel =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        const at = yield* Clock.currentTimeMillis
        const firstId = 'aaaaaaaa-1111-4111-8111-111111111111'
        const secondId = 'aaaaaaaa-2222-4222-8222-222222222222'
        const seeded = (id: string) =>
          JSON.stringify({
            id,
            askedBy: 'agent:coder',
            recipient: 'alice',
            threadId: null,
            question: 'Seeded question.',
            options: [],
            multiSelect: false,
            allowCustom: true,
            preview: null,
            status: 'open',
            answer: null,
            createdAt: at,
            expiresAt: at + 60_000,
          })
        // Two random uuids practically never share eight characters, so the shared prefix is seeded.
        for (const id of [firstId, secondId])
          yield* sql`INSERT INTO inbox_questions (id, call_key, recipient, thread_id, status, created_at, question)
              VALUES (${id}, ${`seeded:${id}`}, 'alice', NULL, 'open', ${at}, ${seeded(id)})`

        const short = yield* Effect.flip(kernel.invoke(questionsAnswer, { id: 'aaaa' }).pipe(withInvocation(alice)))
        assert.strictEqual(short._tag, 'QuestionIdInvalid')
        if (short._tag === 'QuestionIdInvalid') {
          assert.strictEqual(short.reason, 'too-short')
          assert.deepStrictEqual([...short.matches], [])
          assert.include(short.hint, 'at least the first 8 characters')
        }

        const ambiguous = yield* Effect.flip(kernel.invoke(questionsAnswer, { id: 'aaaaaaaa' }).pipe(withInvocation(alice)))
        assert.strictEqual(ambiguous._tag, 'QuestionIdInvalid')
        if (ambiguous._tag === 'QuestionIdInvalid') {
          assert.strictEqual(ambiguous.reason, 'ambiguous')
          assert.deepStrictEqual([...ambiguous.matches].sort(), [firstId, secondId].sort(), 'the refusal names every candidate')
          assert.include(ambiguous.hint, firstId)
          assert.include(ambiguous.hint, secondId)
        }

        const answered = yield* kernel.invoke(questionsAnswer, { id: 'aaaaaaaa-2', custom: 'seeded answer' }).pipe(withInvocation(alice))
        assert.strictEqual(answered.id, secondId)
        assert.strictEqual(answered.status, 'answered')
        assert.strictEqual((yield* kernel.invoke(questionsGet, { id: firstId }).pipe(withInvocation(alice))).id, firstId, 'the full id still works')

        const missing = yield* Effect.flip(kernel.invoke(questionsGet, { id: 'deadbeef' }).pipe(withInvocation(alice)))
        assert.strictEqual(missing._tag, 'QuestionNotFound')
      }),
    ),
  )

  it('keeps every input JSON-Schema encodable, so agents and MCP get the operations as tools', () => {
    for (const operation of questionOperations) {
      const document = Schema.toJsonSchemaDocument(operation.input)
      assert.isTrue(Schema.is(Schema.Record(Schema.String, Schema.Json))(document.schema), operation.id)
    }
  })
})
