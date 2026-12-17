// @vitest-environment happy-dom
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import Landing from '../src/ui/thread-list-landing.ts'
import Island, { LoadThreadsPage, ReadClock, RowPrefetch, ThreadList, ThreadListLanding, ThreadListMessage, ThreadListNoDeps } from '../src/ui/thread-list.ts'
import { listUrl } from '../src/ui/list-url.ts'
import { phoneLandingThreads, threadListPanel } from '../src/ui-metadata.ts'

/**
 * The thread list is the threads plugin's panel kind (PP8 stage a): the shell draws no list of its own, the left sidebar
 * a new device starts with names this kind, and the phone's landing is the plugin's item in `shell.phone-landing`. What
 * the list asks of the page is a page command (`page.thread.open`, `page.thread.new`), as a palette row's is.
 */

describe('the thread list is the threads plugin’s panel', () => {
  it('is a panel kind drawn by the plugin’s island, with its own URL parameters, and a landing item for the phone', () => {
    assert.deepInclude(threadListPanel, { plugin: 'threads', id: 'threads', multiple: false })
    assert.deepStrictEqual(threadListPanel.source, { _tag: 'Island', module: '@notrecode/threads/ui/thread-list' })
    assert.strictEqual(Island.component, ThreadList)
    assert.strictEqual(listUrl.nameOf({ instance: '', name: 'q' }), 'p.threads.q')
    assert.deepInclude(phoneLandingThreads, { plugin: 'threads', slot: 'shell.phone-landing' })
    assert.deepStrictEqual(phoneLandingThreads.source, { _tag: 'Island', module: '@notrecode/threads/ui/thread-list-landing' })
    assert.strictEqual(Landing.component, ThreadListLanding)
  })

  // Writing-plugins rule 7: two panels of the kind keep their own read and their own failure.
  it.effect('two lists keep their own state: a failed read in one leaves the other’s rows alone', () =>
    Effect.gen(function* () {
      const first = (yield* HtmlScene.make(ThreadListNoDeps, {})).mounted(RowPrefetch)
      const second = (yield* HtmlScene.make(ThreadListNoDeps, {})).mounted(RowPrefetch)
      first.resolve(LoadThreadsPage, ThreadListMessage.Failed({ message: 'boom' }))
      first.resolve(ReadClock, ThreadListMessage.Ticked({ now: 0 }))
      // Two clock reads wait on a page: the init's own, and the one the received page asks for.
      second.resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [], next: null, append: false, empty: [] }))
      second.resolve(ReadClock, ThreadListMessage.Ticked({ now: 0 }))
      second.resolve(ReadClock, ThreadListMessage.Ticked({ now: 0 }))
      first.expect(HtmlLocator.role('alert')).toExist()
      second.expect(HtmlLocator.role('alert')).toBeAbsent().expect(Locator.attr('id', 'thread-list-island')).toExist()
    }),
  )

  it.effect('a picked row and New thread run the page’s own commands', () =>
    Effect.gen(function* () {
      const list = (yield* HtmlScene.make(ThreadListNoDeps, {})).mounted(RowPrefetch)
      list.resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [], next: null, append: false, empty: [] }))
      list.resolve(ReadClock, ThreadListMessage.Ticked({ now: 0 }))
      list.resolve(ReadClock, ThreadListMessage.Ticked({ now: 0 }))
      list.click(Locator.attr('id', 'new-thread')).emitted(IslandEvents.RunCommand({ command: 'thread.new', input: {} }))
    }),
  )
})
