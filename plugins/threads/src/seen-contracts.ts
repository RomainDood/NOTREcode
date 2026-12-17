import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { ReadError } from './contracts.ts'

/** Where one reader last read a thread: the newest message seq they saw, and when; seq 0 when never. */
export const ThreadSeen = Schema.Struct({ thread: Schema.String, seq: Schema.Number, at: Schema.NullOr(Schema.Number) })
export type ThreadSeen = typeof ThreadSeen.Type

export const threadsSeen = defineOperation({
  id: 'threads.seen',
  kind: 'query',
  exposure: ['ui'],
  description:
    'Where the caller last read a thread: the newest message seq they saw and when (seq 0 when never). What a client\'s "since you left" divider reads. Read-only.',
  input: Schema.Struct({ thread: Schema.String.annotate({ description: 'Thread id, as `notre threads list` prints it.' }) }),
  output: ThreadSeen,
  error: ReadError,
})

export const threadsSeenMany = defineOperation({
  id: 'threads.seenMany',
  kind: 'query',
  exposure: ['ui'],
  description:
    "Where the caller last read each of up to 200 threads, in one read: the same answer as `threads.seen` per thread, in the order asked (seq 0 and no time for a thread never read or not found). What a list that marks each row against its own thread's last read reads. Read-only.",
  input: Schema.Struct({
    threads: Schema.Array(Schema.String).check(Schema.isMaxLength(200)).annotate({ description: 'Thread ids, as `notre threads list` prints them.' }),
  }),
  output: Schema.Struct({ seen: Schema.Array(ThreadSeen) }),
  error: ReadError,
})

export const threadsSee = defineOperation({
  id: 'threads.see',
  kind: 'mutation',
  // It only moves forward: a call a restart or a handoff cut is sent again instead of failing as `Disconnected`.
  idempotent: true,
  exposure: ['ui'],
  description:
    "Records that the caller read a thread up to message `seq`; it only moves forward. It runs only when a client shows the thread's newest messages to its reader; it changes nothing another reader sees.",
  input: Schema.Struct({
    thread: Schema.String.annotate({ description: 'Thread id, as `notre threads list` prints it.' }),
    seq: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({ description: 'The newest message seq the caller saw; the place only moves forward.' }),
  }),
  output: ThreadSeen,
  error: ReadError,
})

export const seenOperations = [threadsSeen, threadsSeenMany, threadsSee] as const
