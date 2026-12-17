import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { messagesList, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Fiber } from 'effect'
import { questionsAnswer, questionsAsk, questionsGet, questionsList } from '../src/question-contracts.ts'
import { scratch, session } from './harness.ts'

/**
 * Who may answer a question: only a person — never a service, an agent, an agent wearing a person's kind, a paired device
 * or a federated peer — and only one who can read the thread the question waits in. The whole runtime is booted for this
 * so the members plugin's own `threads.access` decides, the same authority every other guarded call goes through
 * (`@notrecode/members` is not a dependency of this package's test workspace; faking its decision would prove nothing).
 */

/** The installation's configured participant: the person at the keyboard, and the owner of the organization below. */
const person: Participant = { id: 'local', kind: 'human' }

/** The agent whose turn asked, standing in for the person it runs for. */
const askingAgent: Participant = { id: 'agent:coder', kind: 'agent', onBehalfOf: person }

/** Any caller as one participant, in the scope it acts in. */
const as = (participant: Participant, scope: { readonly thread?: string } = {}) =>
  withInvocation({ participant, scope, correlationId: `test-${participant.id}` })

/** Waits until the question shows up as pending for the person (the asking fiber stored it). */
const pendingOf = (kernel: KernelShape) =>
  Effect.gen(function* () {
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- waits for another fiber's insert, yielding between reads
    while (true) {
      const [first] = yield* kernel.invoke(questionsList, {}).pipe(as(person))
      if (first !== undefined) return first
      yield* Effect.yieldNow
    }
  })

describe('questions.answer is answered by the person who can see the question', () => {
  // The whole runtime boots on a scratch home (config, SQLite, every built-in): above the 10 s default.
  it.live(
    'a service, an agent, a wrapped agent, a paired device, a peer and a stranger who cannot read the thread are refused',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session({ home: dirs.home, workspace: dirs.workspace, turns: [], agentLoop: { defaultModel: 'scripted/default' } }, body.pipe(Effect.scoped))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )
})

const body = Effect.gen(function* () {
  const kernel = yield* Kernel
  // An organization makes membership enforced: 'local' owns the installation, everyone else must be a member of the
  // thread's organization to read it.
  yield* kernel.invokeEncoded('orgs.create', { id: 'acme', name: 'Acme' }).pipe(as(person))
  const thread = yield* kernel.invoke(threadsCreate, { title: 'Pick a database' }).pipe(as(person))

  const asking = yield* kernel
    .invoke(questionsAsk, {
      questions: [{ question: 'Which database should the tests use?', options: [{ label: 'SQLite' }, { label: 'Postgres' }] }],
      threadId: thread.id,
    })
    .pipe(as(askingAgent, { thread: thread.id }), Effect.forkScoped)
  const pending = yield* pendingOf(kernel)

  /** One caller tries to answer for the person; the question still waits. */
  const refused = (caller: Participant) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(kernel.invoke(questionsAnswer, { id: pending.id, selected: ['Postgres'] }).pipe(as(caller)))
      assert.strictEqual(error._tag, 'QuestionRefused', `${caller.kind} ${caller.id} must not answer a question meant for a person`)
      assert.strictEqual((yield* kernel.invoke(questionsGet, { id: pending.id }).pipe(as(person))).status, 'open')
    })

  // A caller the kernel knows is not a person at all.
  yield* refused({ id: 'svc:deploy', kind: 'service' })
  // The agent whose turn asked, and an agent wearing a person's kind.
  yield* refused(askingAgent)
  yield* refused({ id: 'agent:delegate', kind: 'human', onBehalfOf: askingAgent })
  // A paired device and a federated peer call with a person's kind (the relay builds them that way).
  yield* refused({ id: 'phone', kind: 'human', installation: 'did:key:z6MkPhone' })
  yield* refused({ id: 'did:key:zPeer', kind: 'human', installation: 'did:key:zPeer' })
  // A person who is not a member of the thread's organization, so cannot read the thread the question waits in.
  yield* refused({ id: 'bob', kind: 'human' })

  const answered = yield* kernel.invoke(questionsAnswer, { id: pending.id, selected: ['Postgres'] }).pipe(as(person))
  assert.strictEqual(answered.status, 'answered')
  assert.strictEqual(answered.answer?.by, 'local')
  // The answer is the record and the choice, never a chat message: a thread must not grow a second copy of the person's
  // words (the r2 captures showed the same reply twice; that was two fixture sends, and this pins the real invariant).
  // The ask posts its own tool-call row so the timeline can draw the form; the answer itself adds no message.
  const shown = yield* kernel.invoke(messagesList, { thread: thread.id }).pipe(as(person))
  assert.deepStrictEqual(
    shown.messages.flatMap(message => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : []))),
    [],
    'answering a question posts no text into the thread',
  )
  assert.isTrue(
    shown.messages.every(message => message.author.kind !== 'human'),
    'the only messages are the ask tool row and my answer is the record, not a chat message',
  )
  assert.deepStrictEqual((yield* Fiber.join(asking)).selected, ['Postgres'])
})
