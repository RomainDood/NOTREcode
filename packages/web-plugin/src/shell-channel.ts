import { Effect, Queue, Schema, Stream } from 'effect'

/**
 * What the shell root publishes for its child panels: a child is made once with its props (`shell/children.ts` keeps one
 * per entry and params), so a fact the root changes later — the thread it shows, the threads open in other panels —
 * reaches a panel through this channel instead of through a new child, which would throw away its rows, scroll and
 * search (`plans/30-effect-ui.md`, phase 3).
 */
export const ShellSnapshot = Schema.Struct({
  /** The thread the main column shows, so the list rows can mark it current. */
  activeThreadId: Schema.String,
  /** The threads open in any panel: their rows never wear an unread badge. */
  openThreadIds: Schema.Array(Schema.String),
})
export type ShellSnapshot = typeof ShellSnapshot.Type

/** A value one side of the page publishes and the other follows: one per page, and one per test, so a suite never reads another's. */
export interface PageChannel<A> {
  /** The value right now: a reader takes it at init, before its subscription's first emission. */
  readonly current: () => A
  /** The current value on subscribe, then every distinct one published. */
  readonly changes: Stream.Stream<A>
  /** Publishes the value just drawn with; an equal value again publishes nothing. */
  readonly publish: (next: A) => void
}

export type ShellChannel = PageChannel<ShellSnapshot>

const sameIds = (left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean =>
  left.length === right.length && left.every((id, index) => id === right[index])

const sameSnapshot = (left: ShellSnapshot, right: ShellSnapshot): boolean =>
  left.activeThreadId === right.activeThreadId && sameIds(left.openThreadIds, right.openThreadIds)

export const makePageChannel = <A>(initial: A, same: (left: A, right: A) => boolean): PageChannel<A> => {
  let current = initial
  const listeners = new Set<(value: A) => void>()
  return {
    current: () => current,
    changes: Stream.callback<A>(queue =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const listener = (value: A) => Queue.offerUnsafe(queue, value)
          listeners.add(listener)
          listener(current)
          return listener
        }),
        listener => Effect.sync(() => listeners.delete(listener)),
      ),
    ),
    publish: next => {
      if (same(current, next)) return
      current = next
      for (const listener of listeners) listener(next)
    },
  }
}

export const makeShellChannel = (initial: ShellSnapshot = { activeThreadId: '', openThreadIds: [] }): ShellChannel => makePageChannel(initial, sameSnapshot)

/** The page's channel: the shell publishes in its view (`shell/shell-view.ts`), the thread list reads it. */
export const shellChannel = makeShellChannel()

/**
 * The thread ids in the order the thread list draws them (folded groups left out): the list publishes it from its view,
 * the shell's `page.thread.next` / `page.thread.previous` follow it, so Alt+↑/↓ walk what the person sees.
 */
export const threadOrderChannel = makePageChannel<ReadonlyArray<string>>([], sameIds)

/** The pins the list knows, by thread id: one pin concept, so the open thread tabs follow the list's thread marks. */
type ThreadPinStates = Readonly<Record<string, boolean>>

const samePins = (left: ThreadPinStates, right: ThreadPinStates): boolean => {
  const keys = Object.keys(left)
  return keys.length === Object.keys(right).length && keys.every(key => right[key] === left[key])
}

/** The list publishes each loaded row's thread pin from its view; the shell follows it to pin or unpin the open tabs. */
export const threadPinsChannel = makePageChannel<ThreadPinStates>({}, samePins)

/** A value one side publishes once, without a current value for a late subscriber (one mark per press, not state). */
interface PageEvents<A> {
  readonly changes: Stream.Stream<A>
  readonly publish: (event: A) => void
}

const makePageEvents = <A>(): PageEvents<A> => {
  const listeners = new Set<(event: A) => void>()
  return {
    changes: Stream.callback<A>(queue =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const listener = (event: A) => Queue.offerUnsafe(queue, event)
          listeners.add(listener)
          return listener
        }),
        listener => Effect.sync(() => listeners.delete(listener)),
      ),
    ),
    publish: event => {
      for (const listener of listeners) listener(event)
    },
  }
}

/** A thread pin toggled from a tab's own menu: the open list applies it at once, then reconciles with `threads.facts`. */
interface ThreadPinMark {
  readonly threadId: string
  readonly pinned: boolean
}

export const threadPinMarks = makePageEvents<ThreadPinMark>()
