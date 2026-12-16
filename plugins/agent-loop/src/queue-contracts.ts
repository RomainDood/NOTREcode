import { defineOperation } from '@notrecode/kernel/operation'
import { MessagePart } from '@notrecode/threads/contracts'
import { Schema } from 'effect'

/**
 * A thread's message queue (DSH's queued input): what a person typed while a turn ran and wants sent after it, not
 * read by the running turn the way a steer is. Each message waits unposted; when the thread's turn completes, the first
 * one is sent as the next turn, the rest wait for theirs. A failed or stopped turn sends nothing: the person decides,
 * with Send now or Remove.
 *
 * A row stays stored until its turn has started (plans/work/claude-runtime.md S6): `sending` while it is posted, `failed`
 * when the post or the start refused it (with the reason), and `uncertain` when the server stopped after it was posted
 * but before its turn was known to start. Nothing is re-sent on its own from `failed` or `uncertain`: Send now or Remove.
 */

export const QueuedState = Schema.Literals(['queued', 'sending', 'failed', 'uncertain'])
export type QueuedState = typeof QueuedState.Type

export const QueuedMessage = Schema.Struct({
  id: Schema.String,
  threadId: Schema.String,
  text: Schema.String,
  createdAt: Schema.Number,
  /** What the message carries besides its text (pictures, files, their `@ImageN` names): posted with it. */
  attachments: Schema.Array(MessagePart),
  state: QueuedState,
  /** Why a `failed` or `uncertain` row did not go out; null otherwise. */
  error: Schema.NullOr(Schema.String),
  /**
   * The running turn that refused this message on Send now (it reads none mid-turn, or the message carries pictures):
   * agent.interrupt that turn, then agent.queue.send, sends it now. Null otherwise, and cleared when the row is sent.
   */
  heldBy: Schema.NullOr(Schema.String),
})
export type QueuedMessage = typeof QueuedMessage.Type

/** The queue could not be read or changed. Recovery is in `hint`. */
export class QueueFailure extends Schema.TaggedError<QueueFailure>()('QueueFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export const agentQueueList = defineOperation({
  id: 'agent.queue.list',
  kind: 'query',
  exposure: ['ui', 'guest'],
  description: "The thread's queued messages, oldest first: what is sent, one per turn, after the turn that runs now completes. Read-only.",
  input: Schema.Struct({ threadId: Schema.String.annotate({ description: 'Thread id whose queue is read.' }) }),
  output: Schema.Struct({ messages: Schema.Array(QueuedMessage), paused: Schema.Boolean }),
  error: QueueFailure,
})

export const agentQueueAdd = defineOperation({
  id: 'agent.queue.add',
  kind: 'mutation',
  exposure: ['ui', 'guest'],
  description:
    'Queues a message on a thread, with its pictures and files (`attachments`), to be sent as its next turn once the turn that runs now completes. It answers once the row is stored; on a thread with no turn running the row is then sent at once (`sending` in agent.queue.list, then gone, or `failed` with the reason). Runs only when the user asked.',
  input: Schema.Struct({
    threadId: Schema.String.annotate({ description: 'Thread id whose queue takes the message.' }),
    text: Schema.String.annotate({ description: 'The message text to queue.' }),
    /** Pictures and files sent with the text, as the composer attaches them (`AttachmentRef` parts). */
    attachments: Schema.optionalKey(Schema.Array(MessagePart)),
    clientId: Schema.optionalKey(
      Schema.NonEmptyString.annotate({
        description:
          "The sender's id for this message (the composer's message uuid): a second add with the same id on the thread queues nothing and answers the first.",
      }),
    ),
  }),
  output: Schema.Struct({ queued: QueuedMessage }),
  error: QueueFailure,
})

export const agentQueueRemove = defineOperation({
  id: 'agent.queue.remove',
  kind: 'mutation',
  exposure: ['ui', 'guest'],
  description:
    'Removes one queued message before it is sent and answers it (`removed`), so an edit can put its text back in the composer; `removed: null` when it was already sent or removed. Runs only when the user asked.',
  input: Schema.Struct({
    threadId: Schema.String.annotate({ description: 'Thread id holding the queued message.' }),
    id: Schema.String.annotate({ description: 'Queued message id, as agent.queue.list prints it.' }),
  }),
  output: Schema.Struct({ removed: Schema.NullOr(QueuedMessage) }),
  error: QueueFailure,
})

export const agentQueueMove = defineOperation({
  id: 'agent.queue.move',
  kind: 'mutation',
  exposure: ['ui', 'guest'],
  description:
    "Moves one queued message to `index` in its thread's queue (0 runs first; past the end means last) and answers the new order. `moved: false` when it was already sent or removed. Nothing is sent. Runs only when the user asked.",
  input: Schema.Struct({
    threadId: Schema.String.annotate({ description: 'Thread id holding the queued message.' }),
    id: Schema.String.annotate({ description: 'Queued message id, as agent.queue.list prints it.' }),
    index: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({ description: 'New position in the queue: 0 runs first, past the end means last.' }),
  }),
  output: Schema.Struct({ moved: Schema.Boolean, messages: Schema.Array(QueuedMessage) }),
  error: QueueFailure,
})

export const agentQueueTransfer = defineOperation({
  id: 'agent.queue.transfer',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    'Moves one queued message to another thread (`toThreadId`), keeping its text, attachments and sender; `moved: null` when it was already sent or removed. A busy thread gets it last in its queue (`drafted: false`); an idle thread gets it in its composer draft (`drafted: true`) and nothing runs until the person sends. Runs only when the user asked.',
  input: Schema.Struct({
    threadId: Schema.String.annotate({ description: 'Thread id holding the queued message.' }),
    id: Schema.String.annotate({ description: 'Queued message id, as agent.queue.list prints it.' }),
    toThreadId: Schema.NonEmptyString.annotate({ description: 'Thread id that receives the message.' }),
  }),
  output: Schema.Struct({ moved: Schema.NullOr(QueuedMessage), drafted: Schema.Boolean }),
  error: QueueFailure,
})

export const agentQueueSend = defineOperation({
  id: 'agent.queue.send',
  kind: 'mutation',
  exposure: ['ui', 'guest'],
  description:
    'Sends one queued message now instead of waiting: as a steer the running turn reads at its next step, or as a new turn when none runs. A message with pictures, files or annotations, or any message for a running turn that reads none until it ends (an external CLI turn), is refused and keeps its place as `queued`: the completion of that turn sends it, and after a stop or a failure Send now does. `sent: null` when it was already sent or removed. Runs only when the user asked.',
  input: Schema.Struct({
    threadId: Schema.String.annotate({ description: 'Thread id holding the queued message.' }),
    id: Schema.String.annotate({ description: 'Queued message id, as agent.queue.list prints it.' }),
  }),
  output: Schema.Struct({ sent: Schema.NullOr(Schema.Struct({ runId: Schema.String })) }),
  error: QueueFailure,
})

export const agentQueuePause = defineOperation({
  id: 'agent.queue.pause',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    "Pauses a thread's queue: completed turns, the boot recovery and adds leave it alone until it resumes. Send now still sends. Runs only when the user asked.",
  input: Schema.Struct({ threadId: Schema.String.annotate({ description: 'Thread id whose queue is paused.' }) }),
  output: Schema.Struct({ paused: Schema.Boolean }),
  error: QueueFailure,
})

export const agentQueueResume = defineOperation({
  id: 'agent.queue.resume',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    "Resumes a thread's queue and sends its next message once the thread is idle (`sent` names the turn). Send now still sends. Runs only when the user asked.",
  input: Schema.Struct({ threadId: Schema.String.annotate({ description: 'Thread id whose queue resumes.' }) }),
  output: Schema.Struct({ paused: Schema.Boolean, sent: Schema.NullOr(Schema.Struct({ runId: Schema.String })) }),
  error: QueueFailure,
})

export const queueOperations = [
  agentQueueList,
  agentQueueAdd,
  agentQueueRemove,
  agentQueueMove,
  agentQueueTransfer,
  agentQueueSend,
  agentQueuePause,
  agentQueueResume,
] as const
