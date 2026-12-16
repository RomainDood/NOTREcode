import type { View } from '@effect/ui'
import type { Html } from '@effect/ui/html'

/**
 * The two views a thread panel draws that belong to another plugin: a thread's queued messages (`queue-component.ts`: the
 * rows, their drag and their changes) and the header's context meter, plan and `+` (`thread-context-component.ts`). Both
 * read `@notrecode/agent-loop` (`agent.queue.list`, `agent.context`, `agent.mode`, `agent.plan.approve`), and `agent-loop`
 * depends on `threads`, so a panel inside `plugins/threads` cannot import them without a workspace cycle; the page can,
 * and names them at boot (`apps/web/src/web/shell/thread-views.ts`), the `page-registry` shape.
 *
 * Each view is a lazy component's call: the page hands `h`, the child's key, the props and what the panel hears.
 */

/** What a queued message's row asks for, as its `Change` event carries it. */
type QueueChange =
  | { readonly _tag: 'Move'; readonly index: number }
  | { readonly _tag: 'Remove' }
  | { readonly _tag: 'SendNow' }
  | { readonly _tag: 'RunNext' }
  | { readonly _tag: 'Edit' }
  | { readonly _tag: 'Retry' }
  | { readonly _tag: 'SendAgain' }
  | { readonly _tag: 'StopAndSend'; readonly runId: string }
  | { readonly _tag: 'Transfer'; readonly toThreadId: string }

/** One picture a queued message carries, in the order its words name it. */
interface QueuedImage {
  readonly uri: string
  readonly name: string
}

/** What the panel hears of a queued message's row. */
type QueueEvent =
  | { readonly _tag: 'Change'; readonly id: string; readonly change: QueueChange }
  | { readonly _tag: 'OpenImages'; readonly images: ReadonlyArray<QueuedImage> }
  | { readonly _tag: 'Read' }
  | { readonly _tag: 'Pause'; readonly paused: boolean }
  | { readonly _tag: 'PickThread'; readonly id: string }

/** A draft this page pressed into the queue, drawn as a pending row until the card reads it back. */
interface PendingQueued {
  readonly text: string
  /** `agent.queue.add` answered: the stored row with the same words replaces it as soon as the card has it. */
  readonly settled: boolean
}

/** The queue of one thread, as the panel draws it: read again on `version`, and idle or busy. */
interface QueueAdd<M> {
  readonly key: string
  readonly props: {
    readonly threadId: string
    /** Changes whenever the queue or the turn did, so the row reads again. */
    readonly version: string
    readonly busy: boolean
    /** Why the queue sends nothing on its own: the thread's last turn was stopped or failed; null while it moves. */
    readonly paused: 'stopped' | 'failed' | null
    readonly pending: ReadonlyArray<PendingQueued>
  }
  readonly onEmit: (event: QueueEvent) => M
}

/** The header's own part the context view draws. */
type ContextPart = 'meter' | 'plan' | 'plus'

/** What the panel hears of the context view: approving a plan started the build turn, which the header follows. */
type ContextEvent = { readonly _tag: 'StartedRun'; readonly runId: string }

/** The context meter, plan or `+` of one thread panel, as the panel draws it. */
interface ContextAdd<M> {
  readonly key: string
  readonly props: {
    /** The layout's panel id: the channel the thread panel publishes this tab's header facts on. */
    readonly panel: string
    readonly part: ContextPart
  }
  readonly onEmit: (event: ContextEvent) => M
}

/** The views as the page names them, or `null` where the page names none (a view drawn outside a page). */
export interface ThreadViews {
  readonly queue: <M>(h: Html.H<M>, input: QueueAdd<M>) => View.Children<M>[number]
  readonly context: <M>(h: Html.H<M>, input: ContextAdd<M>) => View.Children<M>[number]
  /** Starts loading the views' chunks on a thread row's intent, so the first open does not wait for them. */
  readonly prefetch?: (() => void) | undefined
}

const missing: ThreadViews = {
  queue: () => null,
  context: () => null,
}

let views: ThreadViews = missing

/** The queue and context views as a panel draws them, named by the shell at boot (`apps/web/src/web/shell/thread-views.ts`). */
export const pageThreadViews = {
  of: (): ThreadViews => views,
  provide: (next: ThreadViews): void => {
    views = next
  },
}
