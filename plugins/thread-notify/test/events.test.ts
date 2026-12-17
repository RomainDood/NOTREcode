import { assert, describe, it } from '@effect/vitest'
import { goalsBlock, goalsComplete, goalsCreate } from '@notrecode/goals/contracts'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import type { ModelRequest } from '@notrecode/models/contracts'
import { type Message, messagesSend, threadsArchive, threadsCreate } from '@notrecode/threads/contracts'
import { agentRun } from '@notrecode/agent-loop'
import { questionsAnswer, questionsList } from '@notrecode/agent-loop/questions'
import { Effect, Queue } from 'effect'
import { agentThread, noticeFeed, prompt, scratch, session, textOf } from './harness.ts'

/** Cold SQLite boots with scripted turns; the default is too tight for a runtime boot plus several turns. */
const timeout = 10_000

const userText = (request: ModelRequest) => request.messages.flatMap(message => (message.role === 'user' ? [String(message.content)] : [])).join('\n')

/** Fails a turn on `break it`, asks a question on `ask me`, acknowledges notices, and answers anything else. */
const script = (request: ModelRequest) => {
  const text = userText(request)
  if (text.includes('[thread notice]')) return { text: ['acknowledged'] }
  if (text.includes('break it')) return { fail: 'auth' as const }
  if (request.messages.at(-1)?.role === 'tool') return { text: ['asked'] }
  if (text.includes('ask me'))
    return { toolCalls: [{ name: 'questions_ask', params: { questions: [{ question: 'Which parser should I fix?', options: [{ label: 'json' }] }] } }] }
  return { text: ['done'] }
}

const kindOf = (message: Message) => message.parts.flatMap(part => (part._tag === 'Extension' ? [part.kind] : []))[0]

/** The next notice of one kind; turn-end notices of the same thread arrive in between and are skipped. */
const nextOfKind = (queue: Queue.Queue<Message>, kind: string) =>
  Effect.gen(function* () {
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one notice at a time, in arrival order
    while (true) {
      const message = yield* Queue.take(queue)
      if (kindOf(message) === kind) return message
    }
  }).pipe(Effect.timeout('6 seconds'))

const childOf = (kernel: KernelShape, title: string) =>
  Effect.gen(function* () {
    const lead = yield* kernel.invoke(threadsCreate, { title: 'Lead' })
    const child = yield* agentThread(kernel, { creator: lead.id, title })

    return { lead, child, feed: yield* noticeFeed(kernel, lead.id) }
  })

describe('thread-notify: what a lead hears besides a clean turn end', () => {
  it.live(
    'a failed child turn reaches its creator with the failure reason',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, script },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const { child, feed } = yield* childOf(kernel, 'Flaky child')
            yield* prompt(kernel, child.id, 'break it').pipe(Effect.ignore)
            const notice = yield* nextOfKind(feed, 'thread-notify.turn')
            assert.include(textOf(notice), 'status: failed')
            assert.match(textOf(notice), /reason: .+/u)
          }),
        )
      }),
    timeout,
  )

  it.live(
    'a child asking a question tells its creator while the question still waits',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, script, agent: { tools: ['questions.ask'] } },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const { child, feed } = yield* childOf(kernel, 'Curious child')
            yield* kernel.invoke(messagesSend, { thread: child.id, parts: [{ _tag: 'Text', text: 'ask me' }] })
            yield* kernel.invoke(agentRun, { threadId: child.id })
            const notice = yield* nextOfKind(feed, 'thread-notify.question')
            assert.include(textOf(notice), 'Which parser should I fix?')
            assert.include(textOf(notice), 'questions answer')
            const pending = yield* kernel.invoke(questionsList, { threadId: child.id })
            assert.strictEqual(pending.length, 1, 'the notice arrives before the answer, not after it')
            yield* kernel.invoke(questionsAnswer, { id: pending[0]?.id ?? '', selected: ['json'] })
          }),
        )
      }),
    timeout,
  )

  it.live(
    'a child goal that completes or blocks tells its creator',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, script },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const { child, feed } = yield* childOf(kernel, 'Goal child')
            const done = yield* kernel.invoke(goalsCreate, { threadId: child.id, objective: 'Ship the parser fix', start: false })
            yield* kernel.invoke(goalsComplete, { id: done.id, evidence: 'pnpm test passed on the parser suite' })
            const completed = yield* nextOfKind(feed, 'thread-notify.goal')
            assert.include(textOf(completed), 'goal complete')
            assert.include(textOf(completed), 'Ship the parser fix')
            assert.include(textOf(completed), 'pnpm test passed')

            const stuck = yield* kernel.invoke(goalsCreate, { threadId: child.id, objective: 'Publish the release', start: false })
            yield* kernel.invoke(goalsBlock, { id: stuck.id, reason: 'the registry token is missing on this host' })
            const blocked = yield* nextOfKind(feed, 'thread-notify.goal')
            assert.include(textOf(blocked), 'goal blocked')
            assert.include(textOf(blocked), 'registry token is missing')
          }),
        )
      }),
    timeout,
  )

  it.live(
    "an archived thread's goal stop sends no notice",
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, script },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const { lead, child, feed } = yield* childOf(kernel, 'Archived child')
            const archivedGoal = yield* kernel.invoke(goalsCreate, { threadId: child.id, objective: 'Archived objective', start: false })
            yield* kernel.invoke(threadsArchive, { thread: child.id })
            yield* kernel.invoke(goalsBlock, { id: archivedGoal.id, reason: 'archived reason' })

            const live = yield* agentThread(kernel, { creator: lead.id, title: 'Live child' })
            const liveGoal = yield* kernel.invoke(goalsCreate, { threadId: live.id, objective: 'Live objective', start: false })
            yield* kernel.invoke(goalsComplete, { id: liveGoal.id, evidence: 'the live objective was met' })

            const notice = yield* nextOfKind(feed, 'thread-notify.goal')
            assert.include(textOf(notice), 'Live objective')
            assert.notInclude(textOf(notice), 'Archived objective')
          }),
        )
      }),
    timeout,
  )
})
