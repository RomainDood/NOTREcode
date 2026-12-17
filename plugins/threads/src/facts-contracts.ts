import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { ReadError } from './contracts.ts'

/**
 * What a thread list row says about each thread, read for a whole page at once (DSH's thread list): the threads plugin
 * answers `unread` from the caller's place (`threads.seen`), and the plugins that own the other facts fill theirs in a
 * `finalize` of this operation — the agent loop the state and what it is doing, the inbox how many notices it holds for
 * the caller, processes its running jobs, delegation its subagents. A fact nobody fills keeps its default.
 */

const ThreadState = Schema.Literals(['idle', 'working', 'waiting', 'failed'])

export const ThreadFacts = Schema.Struct({
  thread: Schema.String,
  /** Someone else posted after the caller last read it. */
  unread: Schema.Boolean,
  /** `working` while a turn runs, `waiting` while one waits on a person or a timer, `failed` when the last turn failed. */
  state: ThreadState,
  /** What the running turn is doing now, in a few words (`Thinking`, `Using fs.read`); `''` when nothing runs. */
  activity: Schema.String,
  /** The caller's unread inbox notices about the thread. */
  notified: Schema.Number,
  /** Background jobs the thread started that still run. */
  jobs: Schema.Number,
  /** Subagents the thread delegated to. */
  subagents: Schema.Number,
  /** The caller pinned it (`threads.mark`). */
  pinned: Schema.Boolean,
  /** The caller marked it done, and nobody else posted since. */
  done: Schema.Boolean,
  /** The caller snoozed it until then; `null` when not snoozed or the time has passed. */
  snoozedUntil: Schema.NullOr(Schema.Number),
  /**
   * No write for the settle delay (`threads.settleAfterHours`, the delay `threads.housekeeping` reads), and not pinned:
   * the list draws it under Done without anyone marking it. A new message un-settles it.
   */
  settled: Schema.Boolean,
  /** The thread it was made from (`threads.link`: a subagent's, a handoff's), so the list nests it there. */
  parent: Schema.NullOr(Schema.String),
  /** No message yet: a draft the list groups apart. */
  empty: Schema.Boolean,
  /** The fleet worker its last turn was bound to; `''` when it ran here. */
  host: Schema.String,
  /**
   * The tool a run on the thread waits on the person for (`question`, `fs.write`): the list groups the row under Needs
   * you. `''` when no run waits on a person.
   */
  waitingOn: Schema.String,
  /**
   * When its latest work began: its latest turn's start, or for a thread that mirrors a CLI subagent the subagent's.
   * `null` when none is on record.
   */
  startedAt: Schema.NullOr(Schema.Number),
  /** When that work ended; `null` while it still runs, or when none is on record. */
  endedAt: Schema.NullOr(Schema.Number),
  /** The model the last turn ran, as `<provider>/<name>`; `''` while unknown. */
  model: Schema.String,
  /** The display name of the account the last turn was routed to; `''` when none. */
  account: Schema.String,
})
export type ThreadFacts = typeof ThreadFacts.Type

export const threadsFacts = defineOperation({
  id: 'threads.facts',
  kind: 'query',
  exposure: ['ui'],
  description:
    "A thread list row's facts for up to 100 threads at once: unread for the caller, state and activity, the caller's notices, running jobs and subagents. Read-only.",
  input: Schema.Struct({ threads: Schema.Array(Schema.String).check(Schema.isMaxLength(100)) }),
  output: Schema.Struct({ facts: Schema.Array(ThreadFacts) }),
  error: ReadError,
})

/**
 * How many threads each of the thread list's presets and sections holds for the caller, over every thread (not one
 * page): the threads plugin counts all, archived, pinned, done and unread; the agent loop fills `working` and `attention` in a finalize.
 * Pinned wins over done, so a thread is counted in one of them.
 */
export const ThreadCounts = Schema.Struct({
  all: Schema.Number,
  archived: Schema.Number,
  pinned: Schema.Number,
  done: Schema.Number,
  unread: Schema.Number,
  working: Schema.Number,
  /** Threads blocked on the caller: a turn waiting for an approval or a question waiting for an answer (Discord's mentions). */
  attention: Schema.Number,
  /**
   * Each section's rows over every unarchived thread, placed by the list's own rules (`thread-sections.ts`): subagents
   * nested under their parent and empty drafts are in no section.
   */
  sections: Schema.Struct({
    'needs-you': Schema.Number,
    pinned: Schema.Number,
    active: Schema.Number,
    failed: Schema.Number,
    idle: Schema.Number,
    done: Schema.Number,
  }),
})

export const threadsCounts = defineOperation({
  id: 'threads.counts',
  kind: 'query',
  exposure: ['ui'],
  description:
    "How many threads the caller's thread list holds per preset and section: all unarchived, archived, pinned, done (marked done, or settled: no write for the settle delay; never pinned), unread, working (a turn queued, running, waiting, parked or waiting on the person), attention (waiting on the caller: an approval or a question), and each section's rows as the list places them (`sections`: subagents and empty drafts in none). `project` counts that project's threads only. Read-only.",
  input: Schema.Struct({
    project: Schema.optionalKey(Schema.String).annotate({ description: "A project's path; `''` counts the threads with no project." }),
    open: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
      description: 'Threads the caller has open: an empty one is drawn as a row of its section, not as a draft.',
    }),
  }),
  output: ThreadCounts,
  error: ReadError,
})

/**
 * The facts the thread list places a row by (`thread-sections.ts`), for every unarchived thread at once: the threads
 * plugin answers its marks, parent, settle and messages in one read; the agent loop fills `state`, `waitingOn` and `empty`
 * from its runs in one `finalize`. What `threads.counts` counts the sections from.
 */
export const PlacementFacts = ThreadFacts.mapFields(fields => ({
  thread: fields.thread,
  state: fields.state,
  pinned: fields.pinned,
  done: fields.done,
  snoozedUntil: fields.snoozedUntil,
  settled: fields.settled,
  parent: fields.parent,
  empty: fields.empty,
  waitingOn: fields.waitingOn,
}))
export type PlacementFacts = typeof PlacementFacts.Type

export const threadsPlacementFacts = defineOperation({
  id: 'threads.placementFacts',
  kind: 'query',
  description:
    "Internal to `threads.counts`: every unarchived thread's placement facts (state, marks, settled, parent, empty, what it waits on the person for), or `project`'s, in one read per plugin. Not exposed. Read-only.",
  input: Schema.Struct({ project: Schema.optionalKey(Schema.String) }),
  output: Schema.Struct({ facts: Schema.Array(PlacementFacts) }),
  error: ReadError,
})

/** A fact with nothing known yet: what each contributing plugin starts from. */
export const emptyFacts = (thread: string): ThreadFacts => ({
  thread,
  unread: false,
  state: 'idle',
  activity: '',
  notified: 0,
  jobs: 0,
  subagents: 0,
  pinned: false,
  done: false,
  snoozedUntil: null,
  settled: false,
  parent: null,
  empty: false,
  host: '',
  waitingOn: '',
  startedAt: null,
  endedAt: null,
  model: '',
  account: '',
})

/**
 * Sets the caller's own marks on a thread (DSH's Pin, Done, Snooze): each field given changes, the others stay. Done holds
 * until someone else posts in the thread; a snooze hides it from the active sections until the time. Marks are the
 * caller's: another reader's list is untouched.
 */
export const threadsMark = defineOperation({
  id: 'threads.mark',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    "Pins or unpins a thread, marks it done or not, snoozes it until a time (`snoozedUntil`, epoch ms; `null` wakes it) or marks it unread (`unread: true`) — the caller's own marks, as the thread list's row menu does. Runs only when the user asked.",
  input: Schema.Struct({
    thread: Schema.String.annotate({ description: 'Thread id, as `notre threads list` prints it.' }),
    pinned: Schema.optionalKey(Schema.Boolean).annotate({ description: 'Pin the thread (`true`) or unpin it (`false`).' }),
    done: Schema.optionalKey(Schema.Boolean).annotate({ description: 'Mark the thread done (`true`) or not (`false`).' }),
    snoozedUntil: Schema.optionalKey(Schema.NullOr(Schema.Number)).annotate({
      description: 'Snooze the thread until this epoch time in ms; `null` wakes it.',
    }),
    /** `true` moves the caller's place back before the newest message someone else posted (DSH's Mark unread). */
    unread: Schema.optionalKey(Schema.Literal(true)),
  }),
  output: Schema.Struct({ thread: Schema.String, pinned: Schema.Boolean, done: Schema.Boolean, snoozedUntil: Schema.NullOr(Schema.Number) }),
  error: ReadError,
})
