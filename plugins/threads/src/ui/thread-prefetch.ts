import { pageSlots, type SlotSource } from '@notrecode/web-plugin/page-sources'
import { pageThreadViews } from '@notrecode/web-plugin/thread-views'

/** What the prefetch reads of the page's slot registry: no subscription, and injectable for a test. */
type PrefetchSource = Pick<SlotSource, 'ordered' | 'load' | 'version'>

/**
 * Intent prefetch for a thread panel (Linear's row hover): while the pointer or focus rests on a thread row, start the
 * chunks a first open would request — the panel's lazy widgets, the page's queue/context views and every slot item the
 * thread and timeline regions draw — so the click appears from cache instead of waiting on the network.
 */

/** The slots a thread panel draws for one thread: its chrome, body, composer, rail and the timeline's row parts. */
const threadSlots: ReadonlyArray<string> = [
  'thread.header',
  'thread.header.actions',
  'thread.header.lead',
  'thread.body',
  'thread.composer',
  'thread.composer.attachments',
  'thread.composer.binder',
  'thread.composer.start',
  'thread.composer.end',
  'thread.composer.dock',
  'thread.composer.working',
  'thread.composer.meter',
  'thread.start',
  'thread.rail',
  'thread.replay',
  'thread.context',
  'timeline.card:artifacts.put',
  'timeline.card:checks.run',
  'timeline.card:questions.ask',
  'timeline.card:todos.write',
  'timeline.message.meta',
  'timeline.part:agent-loop.context-injection',
  'timeline.part:delegation.results',
  'timeline.rail.meta',
  'timeline.tool.meta',
  'timeline.turn.footer',
  'timeline.turn.live',
]

/** The panel's own lazy chunks (`Component.lazy` and `loadChunk` sites in the thread panel and view). */
const panelChunks: ReadonlyArray<() => Promise<void>> = [
  () => import('./composer-component.ts').then(() => undefined),
  () => import('./composer-more-component.ts').then(() => undefined),
  () => import('./composer-tray-component.ts').then(() => undefined),
  () => import('./image-gallery-component.ts').then(() => undefined),
  () => import('./image-menu-component.ts').then(() => undefined),
  () => import('./settings-fix-component.ts').then(() => undefined),
  () => import('./steer-guard-component.ts').then(() => undefined),
  () => import('./timeline-component.ts').then(() => undefined),
  () => import('./turn-rail-component.ts').then(() => undefined),
  () => import('./queue-change-run.ts').then(() => undefined),
  () => import('./call-reveal.ts').then(() => undefined),
  () => import('@notrecode/threads/seen').then(() => undefined),
]

/** Every slot item a thread panel would draw for `threadId`, started through the registry's own loaders. */
export const prefetchThreadSlots = (source: PrefetchSource, threadId: string): ReadonlyArray<Promise<void>> => {
  const params = { threadId }
  return threadSlots.flatMap(slot =>
    source.ordered(slot, params).map(item =>
      Promise.resolve(source.load(slot, item.id)).then(
        () => undefined,
        () => undefined,
      ),
    ),
  )
}

let warmedVersion = -1
let warming: Promise<void> | undefined

/** Starts the thread panel's chunks and slot items once per registry version; later hovers do nothing. */
export const prefetchThreadPanel = (threadId: string, source: PrefetchSource = pageSlots): void => {
  const version = source.version()
  if (warming !== undefined && warmedVersion === version) return
  warmedVersion = version
  pageThreadViews.of().prefetch?.()
  const loads = [...panelChunks.map(load => load().catch(() => undefined)), ...prefetchThreadSlots(source, threadId)]
  warming = Promise.allSettled(loads).then(() => undefined)
}
