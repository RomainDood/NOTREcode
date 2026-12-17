// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { pageSlots, slotSource } from '@notrecode/web-plugin/page-sources'
import { slotItemChild } from '@notrecode/web-plugin/slot-items'
import { Effect } from 'effect'
import { ListUrl } from '../src/ui/list-url.ts'
import { LoadThreadsPage, ReadClock, RowPrefetch, ThreadListMessage, ThreadListNoDeps } from '../src/ui/thread-list.ts'

/**
 * The list's own look stays its own: a picked project without a plugin in `threads.list-head` keeps the project picker,
 * Add project and the filters, and draws no project head (that is a layout plugin's).
 */
describe('a picked project with no list head', () => {
  it.effect('keeps the picker and the filters, and draws no channel head', () =>
    Effect.gen(function* () {
      // The list opens on the project, as a link or the rail leaves it.
      ListUrl.write({ project: '/h/dev/notrecode' })
      const s = (yield* HtmlScene.make(ThreadListNoDeps, {})).mounted(RowPrefetch)
      s.resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [], next: null, append: false, empty: [] }))
      s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      s.expect(Locator.attr('id', 'thread-project')).toHaveCount(1)
      s.expect(Locator.attr('id', 'thread-filters')).toHaveCount(1)
      s.expect(Locator.attr('id', 'thread-project-head')).toBeAbsent()
      s.expect(Locator.attr('id', 'thread-archived-row')).toBeAbsent()
    }),
  )
})

/**
 * What an item over or under the list asks the page for reaches it: a layout plugin's head `+` asks for a thread in its
 * project (`thread.new`), and a list that dropped its items' events left that button dead (Martin Ledoux, 2026-12-07).
 */
describe("an item in the list's head", () => {
  it.effect('passes what it asks on to the page', () =>
    Effect.gen(function* () {
      const project = '/h/dev/notrecode'
      const before = slotSource()
      pageSlots.provide({
        ordered: slot => (slot === 'threads.list-head' ? [{ id: 'demo-head' }] : []),
        load: () => new Promise(() => {}),
        version: () => 1,
        subscribe: () => () => undefined,
      })
      yield* Effect.addFinalizer(() => Effect.sync(() => pageSlots.provide(before)))
      ListUrl.write({ project })
      const s = (yield* HtmlScene.make(ThreadListNoDeps, {})).mounted(RowPrefetch)
      s.resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [], next: null, append: false, empty: [] }))
      s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      const asked = IslandEvents.RunCommand({ command: 'thread.new', input: { project } })
      s.childEmit(slotItemChild('threads.list-head', 'demo-head', { project }), 'threads.list-head:demo-head', asked).emitted(asked)
    }).pipe(Effect.scoped),
  )
})
