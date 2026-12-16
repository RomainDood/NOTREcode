// @vitest-environment happy-dom
import type { Thread } from '../src/contracts.ts'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { HtmlCommand } from '@effect/ui/html'
import { Locator, Story } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Menu, MenuEvents, PreviewCard, PreviewCardEvents } from '@effect/ui-kit'
import { Component, Subscription } from '@effect/ui'
import { Effect, Option } from 'effect'
import { viewer } from '@notrecode/web-plugin/viewer'
import { IslandEvents } from '@notrecode/web-plugin'
import { pageMenuItems } from '@notrecode/web-plugin/menu-items'
import { shellChannel } from '@notrecode/web-plugin/shell-channel'
import { pageRegistry } from '@notrecode/web-plugin/page-registry'
import {
  ArchiveSelected,
  ExpireToast,
  LoadThreadsPage,
  CopyLink,
  MarkThread,
  ReadClock,
  RemoveProject,
  RenameThread,
  RowPrefetch,
  SearchThreads,
  SelectRenameTitle,
  ThreadListMessage,
  ThreadListNoDeps,
  UnarchiveThread,
  UndoSelected,
  WaitSlowMore,
} from '../src/ui/thread-list.ts'
import { RememberListFolds } from '../src/ui/list-folds.ts'

/**
 * The sidebar's thread list as an Effect UI component: its page, its paging cursor, its search, its presets and the
 * row actions. These replace the Foldkit body's cases now that the rows are an island (`plans/30-effect-ui.md`, phase 3).
 */

const thread = (id: string, updatedAt: number, archivedAt: number | null = null): Thread => ({
  id,
  title: id,
  project: null,
  createdBy: { id: 'web-dev', kind: 'human', installation: null },
  createdAt: 1,
  updatedAt,
  archivedAt,
  forkedFrom: null,
  importedFrom: null,
})

/** A row's facts (`threads.facts`): only `unread` and `empty` differ between rows here. */
const fact = (id: string, unread: boolean, empty = false) => ({
  thread: id,
  unread,
  state: 'idle' as const,
  activity: '',
  notified: 0,
  jobs: 0,
  subagents: 0,
  pinned: false,
  done: false,
  snoozedUntil: null,
  settled: false,
  parent: null,
  empty,
  host: '',
  waitingOn: '',
  startedAt: null,
  endedAt: null,
  model: '',
  account: '',
})

/** `threads.counts`' answer: zero but for the presets and sections a test names. */
const counts = (input: {
  readonly all?: number
  readonly pinned?: number
  readonly done?: number
  readonly working?: number
  readonly sections: Partial<Record<'needs-you' | 'pinned' | 'active' | 'failed' | 'idle' | 'done', number>>
}) => ({
  all: input.all ?? 0,
  archived: 0,
  pinned: input.pinned ?? 0,
  done: input.done ?? 0,
  unread: 0,
  working: input.working ?? 0,
  sections: { 'needs-you': 0, pinned: 0, active: 0, failed: 0, idle: 0, done: 0, ...input.sections },
})

/** A story whose first page is already loaded: the init's read resolved, so later commands assert exactly. */
const loaded = (threads: ReadonlyArray<Thread> = [], next: string | null = null) =>
  Effect.gen(function* () {
    const s = yield* Story.make(ThreadListNoDeps, {})

    s.resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads, next, append: false, empty: [] }))
    // Two clock reads wait here: the init's own, and the one the received page asks for to keep the row ages honest.
    s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
    s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
    return s
  })

/**
 * The same first page in a scene, so the row controls can be clicked as a person clicks them. `facts: 'pending'` leaves
 * `threads.facts` unanswered; by default it answered with nothing to say about the rows.
 */
const loadedScene = (threads: ReadonlyArray<Thread>, options: { readonly facts: 'read' | 'pending' } = { facts: 'read' }) =>
  Effect.gen(function* () {
    const s = (yield* HtmlScene.make(ThreadListNoDeps, {})).mounted(RowPrefetch)

    s.resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads, next: null, append: false, empty: [] }))
    s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
    s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
    if (options.facts === 'read')
      s.subscription(
        Subscription.keyOf('facts', [
          threads
            .map(each => each.id)
            .sort()
            .join(','),
          0,
        ]),
        ThreadListMessage.LoadedFacts({ facts: [] }),
      )
    return s
  })

type LoadedScene = Effect.Success<ReturnType<typeof loadedScene>>

/**
 * Picks a row-menu entry as a person does: the row's `⋯` opens the menu for that row, and the menu (ui-kit's, a child a
 * scene does not run) reports the pick. What the menu draws and its keys are the browser tests' (`thread-list-archived`).
 */
const pick = (s: LoadedScene, threadId: string, value: string) => {
  s.click(Locator.attr('data-row-actions', threadId))
  s.childEmit(Menu, 'row-menu', MenuEvents.Picked({ value }))
}

/** Picks an entry of the filters popover (a preset, an order, a grouping, Select threads) as the menu reports it. */
const listOption = (s: LoadedScene, value: string) => {
  s.childEmit(Menu, 'list-filters', MenuEvents.Picked({ value }))
}

// Multiplayer M8: an invitation's guest acts only on its thread; its list offers no New thread, no project `+`, no Add project.
describe('a guest’s thread list', () => {
  it.effect('offers no way to start a thread or add a project to an invitation’s guest', () =>
    Effect.gen(function* () {
      const owner = yield* loadedScene([thread('a', 2)])
      owner.expect(Locator.attr('id', 'new-thread')).toHaveCount(1)
      viewer.participant = Option.some('guest:inv_a:1')
      const guest = yield* loadedScene([thread('a', 2)])
      guest.expect(Locator.attr('id', 'new-thread')).toBeAbsent()
      guest.expect(Locator.attr('data-project-new')).toBeAbsent()
      guest.expect(Locator.attr('data-add-project')).toBeAbsent()
    }).pipe(Effect.ensuring(Effect.sync(() => void (viewer.participant = Option.none())))),
  )
})

describe('the thread list pages and searches', () => {
  // Owner 2026-12-12: "Loading…" flashed under the list every few seconds. A background refresh re-read the first page and
  // replaced every row, so the next page fell out, the end marker came back into view and loaded it again.
  it.effect('a background refresh keeps the pages already loaded, and says Loading only for a slow next page', () =>
    Effect.gen(function* () {
      const s = yield* loaded([thread('a', 3), thread('b', 2)], 'cursor-1')
      s.send(ThreadListMessage.ReachedEnd())
        .expectExact(LoadThreadsPage.make({ cursor: 'cursor-1', append: true }), WaitSlowMore.make({ cursor: 'cursor-1' }))
        .resolve(WaitSlowMore, ThreadListMessage.SlowMore({ cursor: 'cursor-1' }))
        .check(current => assert.isTrue(current.model.slowMore, 'still loading after the wait: now it says so'))
        .resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [thread('c', 1)], next: 'cursor-2', append: true, empty: [] }))
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 11_000 }))
        .check(current => assert.isFalse(current.model.slowMore))
        .send(ThreadListMessage.Refresh())
        .expectExact(LoadThreadsPage.make({ append: false, refresh: true }))
        .resolve(
          LoadThreadsPage,
          ThreadListMessage.ReceivedPage({ threads: [thread('a', 4), thread('b', 2)], next: 'cursor-1', append: false, empty: [], refresh: true }),
        )
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 12_000 }))
        .check(current => {
          assert.deepStrictEqual(
            current.model.threads.map(entry => entry.id),
            ['a', 'b', 'c'],
            'the second page stays',
          )
          assert.strictEqual(current.model.next, 'cursor-2', 'and so does its cursor: the end marker loads nothing again')
          assert.isFalse(current.model.loadingMore)
        })
      // A page that answers before the wait is never marked slow.
      s.send(ThreadListMessage.ReachedEnd())
        .expectExact(LoadThreadsPage.make({ cursor: 'cursor-2', append: true }), WaitSlowMore.make({ cursor: 'cursor-2' }))
        .resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [thread('d', 0)], next: null, append: true, empty: [] }))
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 13_000 }))
        .resolve(WaitSlowMore, ThreadListMessage.SlowMore({ cursor: 'cursor-2' }))
        .check(current => assert.isFalse(current.model.slowMore))
    }),
  )

  // An archived thread leaves the first page the re-read answers: a row of that page is not a later page's, even when the
  // list above it shifts up (the sidebar used to keep the archived row until a reload).
  it.effect('a background refresh drops a row the first page no longer has, and keeps only the pages after it', () =>
    Effect.gen(function* () {
      const s = yield* loaded([thread('b', 3), thread('a', 2)], 'cursor-1')
      s.send(ThreadListMessage.ReachedEnd())
        .expectExact(LoadThreadsPage.make({ cursor: 'cursor-1', append: true }), WaitSlowMore.make({ cursor: 'cursor-1' }))
        .resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [thread('c', 1)], next: 'cursor-2', append: true, empty: [] }))
        .resolve(WaitSlowMore, ThreadListMessage.SlowMore({ cursor: 'cursor-1' }))
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 11_000 }))
        .check(current =>
          assert.deepStrictEqual(
            current.model.threads.map(entry => entry.id),
            ['b', 'a', 'c'],
          ),
        )
        .send(ThreadListMessage.Refresh())
        .expectExact(LoadThreadsPage.make({ append: false, refresh: true }))
        .resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [thread('b', 3)], next: 'cursor-1', append: false, empty: [], refresh: true }))
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 12_000 }))
        .check(current =>
          assert.deepStrictEqual(
            current.model.threads.map(entry => entry.id),
            ['b', 'c'],
            'the archived row left, the second page stayed',
          ),
        )
    }),
  )

  it.effect('replaces the first page, appends the next one without duplicates, and reads the clock after each', () =>
    Effect.gen(function* () {
      const s = yield* loaded([thread('a', 2), thread('b', 1)], 'cursor-1')
      assert.deepStrictEqual(
        s.model.threads.map(entry => entry.id),
        ['a', 'b'],
      )
      assert.strictEqual(s.model.next, 'cursor-1')
      s.send(ThreadListMessage.ReachedEnd())
        .expectExact(LoadThreadsPage.make({ cursor: 'cursor-1', append: true }), WaitSlowMore.make({ cursor: 'cursor-1' }))
        .check(current => assert.strictEqual(current.model.loadingMore, true))
        .resolve(WaitSlowMore, ThreadListMessage.SlowMore({ cursor: 'cursor-1' }))
        .resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [thread('b', 1), thread('c', 0)], next: null, append: true, empty: [] }))
        .expectExact(ReadClock.make())
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 11_000 }))
        .check(current => {
          assert.deepStrictEqual(
            current.model.threads.map(entry => entry.id),
            ['a', 'b', 'c'],
          )
          assert.strictEqual(current.model.next, null)
          assert.strictEqual(current.model.loadingMore, false)
        })
    }),
  )

  it.effect('asks for the next page only while one exists, and not while another is loading', () =>
    Effect.gen(function* () {
      const s = yield* loaded([thread('a', 2)], null)
      s.send(ThreadListMessage.ReachedEnd()).expectNone()
      s.check(current => assert.strictEqual(current.model.loadingMore, false))
    }),
  )

  // Owner 2026-12-15: Done 17 opened onto "Loading…" forever, Idle 52 over 2 rows. `LoadThreadsPage` is a `switch`
  // group, so a refresh issued while the next page loads cuts that page's run, which delivers nothing.
  it.effect('asks for the next page again when a refresh cut the one loading', () =>
    Effect.gen(function* () {
      const s = yield* loaded([thread('b', 3), thread('a', 2)], 'cursor-1')
      s.send(ThreadListMessage.ReachedEnd())
        .expectExact(LoadThreadsPage.make({ cursor: 'cursor-1', append: true }), WaitSlowMore.make({ cursor: 'cursor-1' }))
        .resolve(WaitSlowMore, ThreadListMessage.SlowMore({ cursor: 'cursor-1' }))
        .send(ThreadListMessage.Refresh())
        .expectExact(LoadThreadsPage.make({ append: false, refresh: true }))
        .resolve(
          LoadThreadsPage,
          ThreadListMessage.ReceivedPage({ threads: [thread('b', 4), thread('a', 2)], next: 'cursor-1', append: false, empty: [], refresh: true }),
        )
        .expectExact(ReadClock.make(), LoadThreadsPage.make({ cursor: 'cursor-1', append: true }), WaitSlowMore.make({ cursor: 'cursor-1' }))
        .check(current => {
          assert.isTrue(current.model.loadingMore)
          assert.isFalse(current.model.slowMore, 'the new run gets its own wait before it says Loading…')
        })
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 11_000 }))
        .resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [thread('c', 1)], next: null, append: true, empty: [] }))
        .resolve(WaitSlowMore, ThreadListMessage.SlowMore({ cursor: 'cursor-1' }))
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 12_000 }))
        .check(current => {
          assert.deepStrictEqual(
            current.model.threads.map(entry => entry.id),
            ['b', 'a', 'c'],
          )
          assert.isFalse(current.model.loadingMore)
          assert.isFalse(current.model.slowMore)
        })
    }),
  )

  it.effect('types a query, searches once it rests, shows the hits and clears on Escape', () =>
    Effect.gen(function* () {
      const s = yield* loaded([thread('a', 2)])
      s.send(ThreadListMessage.TypedQuery({ value: 'Say hi' }))
        .expectExact(SearchThreads.make({ query: 'Say hi' }))
        .check(current => {
          assert.strictEqual(current.model.query, 'Say hi')
          assert.strictEqual(current.model.searching, true)
        })
        .resolve(SearchThreads, ThreadListMessage.FoundHits({ hits: [{ thread: thread('a', 2), snippet: 'Say hi', matches: 1 }] }))
        .check(current => {
          assert.strictEqual(current.model.hits.length, 1)
          assert.strictEqual(current.model.searching, false)
        })
        .send(ThreadListMessage.ClearedQuery())
        .check(current => {
          assert.strictEqual(current.model.query, '')
          assert.deepStrictEqual(current.model.hits, [])
          assert.deepStrictEqual(
            current.model.threads.map(entry => entry.id),
            ['a'],
          )
        })
    }),
  )
})

describe('the thread list tells the shell what was picked', () => {
  it.effect('a picked row selects its thread, in its panel or beside it', () =>
    Effect.gen(function* () {
      const s = yield* loaded([thread('a', 2)])
      s.send(ThreadListMessage.Selected({ threadId: 'a', title: 'Alpha', newTab: false, preview: true })).emitted(
        IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 'a', title: 'Alpha', preview: true } }),
      )
      s.send(ThreadListMessage.Selected({ threadId: 'a', title: 'Alpha', newTab: true })).emitted(
        IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 'a', title: 'Alpha', newTab: true } }),
      )
      s.send(ThreadListMessage.StartedNew()).emitted(IslandEvents.RunCommand({ command: 'thread.new', input: {} }))
    }),
  )

  it.effect('a section another plugin draws under the list opens its rows through the list (a DSH session)', () =>
    Effect.gen(function* () {
      const s = yield* loaded([thread('a', 2)])
      const open = IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 'dsh:session-1', title: 'From DSH' } })
      s.send(ThreadListMessage.SectionAsked({ event: open })).emitted(open)
    }),
  )

  // 2026-12-16: every message in any thread sent the page back to threads.list; the watch feed carries the change itself.
  it.effect('a threads.watch event updates, removes or adds its row in place and never re-reads the page', () =>
    Effect.gen(function* () {
      const s = yield* loaded([thread('a', 3), thread('b', 2)])
      const renamed = { ...thread('b', 9), title: 'Renamed' }
      s.subscription('threads', ThreadListMessage.Watched({ event: { _tag: 'Upserted', thread: renamed } }))
        .expectNone()
        .check(current => {
          assert.deepStrictEqual(
            current.model.threads.find(row => row.id === 'b'),
            renamed,
          )
        })
        .subscription('threads', ThreadListMessage.Watched({ event: { _tag: 'Removed', thread: 'a' } }))
        .expectNone()
        .check(current => {
          assert.deepStrictEqual(
            current.model.threads.map(row => row.id),
            ['b'],
          )
        })
        .subscription('threads', ThreadListMessage.Watched({ event: { _tag: 'Upserted', thread: thread('new', 10) } }))
        .expectNone()
        .check(current => {
          assert.deepStrictEqual(
            current.model.threads.map(row => row.id),
            ['new', 'b'],
          )
        })
    }),
  )

  it.effect("a project's + starts a thread in that folder; Add project groups by project; Remove forgets the folder only", () =>
    Effect.gen(function* () {
      const s = yield* loaded([thread('a', 2)])
      s.send(ThreadListMessage.StartedIn({ project: '/srv/app' })).emitted(IslandEvents.RunCommand({ command: 'thread.new', input: { project: '/srv/app' } }))
      s.send(ThreadListMessage.ReceivedKnownProjects({ paths: ['/srv/app', '/srv/docs'] }))
      assert.deepStrictEqual(s.model.known, ['/srv/app', '/srv/docs'])
      s.send(ThreadListMessage.AddedProject({ path: '/srv/new' }))
      assert.strictEqual(s.model.group, 'project', 'a folder just added shows under its own header')
      assert.strictEqual(s.model.knownVersion, 1, 'projects.list is read again')
      s.send(ThreadListMessage.RemovedProject({ project: '/srv/docs' })).expectExact(RemoveProject.make({ project: '/srv/docs' }))
      s.resolve(RemoveProject, ThreadListMessage.ProjectRemoved({ project: '/srv/docs', error: '' }))
      assert.deepStrictEqual(s.model.known, ['/srv/app'])
      assert.deepStrictEqual(
        s.model.threads.map(each => each.id),
        ['a'],
        'its threads stay',
      )
    }),
  )

  it.effect('an archived row leaves the list, and raises the undo toast (the shell closes its tab from threads.watch)', () =>
    Effect.gen(function* () {
      const s = yield* loaded([thread('a', 2), thread('b', 1)])
      s.send(ThreadListMessage.Archived({ threadId: 'a' }))
        .expectExact(ExpireToast.make({ id: 1 }))
        .check(current => {
          assert.deepStrictEqual(
            current.model.threads.map(entry => entry.id),
            ['b'],
          )
          assert.deepStrictEqual(current.model.toast, { id: 1, message: 'Archived “a”', unarchive: 'a' })
        })
        .resolve(ExpireToast, ThreadListMessage.ToastExpired({ id: 1 }))
    }),
  )
})

describe('the thread list Unread preset', () => {
  it.effect('scene: draws the threads the caller has not read, as threads.facts says, with no inbox of its own', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 2), thread('b', 1)])
      s.subscription(Subscription.keyOf('facts', ['a,b', 0]), ThreadListMessage.LoadedFacts({ facts: [fact('a', true), fact('b', false)] }))
      listOption(s, 'filter:unread')
      s.expect(Locator.attr('data-thread', 'a')).toExist()
      s.expect(Locator.attr('data-thread', 'b')).toBeAbsent()
    }),
  )
})

describe('the thread list No grouping mode', () => {
  it.effect('keeps a chosen grouping in the URL state, and unselects the chosen one back to no grouping', () => {
    const reset = Effect.sync(() => globalThis.history.replaceState(null, '', '/'))
    return Effect.gen(function* () {
      yield* reset
      const s = yield* loaded([thread('newest', 30), thread('middle', 20), thread('oldest', 10)])
      s.send(ThreadListMessage.ChoseGroup({ group: 'none' }))
      assert.strictEqual(s.model.group, 'none')
      assert.include(globalThis.location.search, 'p.threads.group=none')
      s.send(ThreadListMessage.ChoseSort({ sort: 'title' }))
      const reloaded = yield* loaded([thread('newest', 30), thread('middle', 20), thread('oldest', 10)])
      assert.strictEqual(reloaded.model.group, 'none')
      assert.strictEqual(reloaded.model.sort, 'title')
      // Picking the grouping already chosen unselects it and falls back to no grouping (owner 2026-12-16).
      reloaded.send(ThreadListMessage.ChoseGroup({ group: 'state' }))
      assert.strictEqual(reloaded.model.group, 'state')
      reloaded.send(ThreadListMessage.ChoseGroup({ group: 'state' }))
      assert.strictEqual(reloaded.model.group, 'none')
      assert.include(globalThis.location.search, 'p.threads.group=none')
    }).pipe(Effect.ensuring(reset))
  })

  it.effect('scene: draws one flat list in the chosen order and keeps a pinned row in its sort place', () =>
    Effect.gen(function* () {
      globalThis.history.replaceState(null, '', '/')
      const threads = [
        { ...thread('a', 30), title: 'Zulu' },
        { ...thread('b', 20), title: 'Alpha' },
        { ...thread('c', 10), title: 'Bravo' },
      ]
      const s = yield* loadedScene(threads)
      s.subscription(
        Subscription.keyOf('facts', ['a,b,c', 0]),
        ThreadListMessage.LoadedFacts({ facts: [fact('a', false), { ...fact('b', false), pinned: true }, fact('c', false)] }),
      )
      listOption(s, 'group:none')
      s.expect(Locator.attr('data-section')).toBeAbsent()
      s.expect(Locator.attr('data-project')).toBeAbsent()
      s.expect(Locator.attr('data-host')).toBeAbsent()
      const ids = () => s.all(Locator.attr('data-thread')).map(node => node.attrs?.['data-thread'])
      assert.deepStrictEqual(ids(), ['a', 'b', 'c'], 'pinned stays in its sort place, as in the other groupings')
      listOption(s, 'sort:oldest')
      assert.deepStrictEqual(ids(), ['c', 'b', 'a'])
      listOption(s, 'sort:title')
      assert.deepStrictEqual(ids(), ['b', 'c', 'a'])
      globalThis.history.replaceState(null, '', '/')
    }),
  )
})

describe('the thread list project avatar', () => {
  const inProject = (id: string, project: string): Thread => ({ ...thread(id, 1), project })

  it.effect('scene: a list of one project draws no avatar, since every row would repeat it', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([inProject('a', '/home/me/project'), inProject('b', '/home/me/project')])
      s.expect(Locator.inside(Locator.attr('data-thread', 'a'), Locator.attr('data-part', 'row-activity'))).toExist()
      s.expect(Locator.attr('data-part', 'row-avatar')).toBeAbsent()
    }),
  )

  it.effect('scene: a list that spans projects draws each row its project avatar', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([inProject('a', '/home/me/project'), inProject('b', '/home/me/other')])
      s.expect(Locator.inside(Locator.attr('data-thread', 'a'), Locator.attr('data-part', 'row-avatar'))).toHaveText('PR')
      s.expect(Locator.inside(Locator.attr('data-thread', 'b'), Locator.attr('data-part', 'row-avatar'))).toHaveText('OT')
    }),
  )
})

describe('the thread list row names its model and account', () => {
  it.effect('scene: a row with a model shows its maker mark, model name and account; a row without one shows neither', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 1), thread('b', 1)], { facts: 'pending' })
      s.subscription(
        Subscription.keyOf('facts', ['a,b', 0]),
        ThreadListMessage.LoadedFacts({
          facts: [{ ...fact('a', false), model: 'opencode-go/deepseek-v4.1-flash', account: 'opencode-go-mathias' }, fact('b', false)],
        }),
      )
      s.expect(Locator.inside(Locator.attr('data-thread', 'a'), Locator.attr('data-part', 'row-model'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-thread', 'a'), Locator.attr('data-part', 'row-model'))).toHaveText(/deepseek-v4\.1-flash/u)
      s.expect(Locator.inside(Locator.attr('data-thread', 'a'), Locator.attr('data-part', 'row-account'))).toHaveText('opencode-go-mathias')
      s.expect(Locator.inside(Locator.attr('data-thread', 'a'), Locator.attr('data-maker', 'deepseek'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-thread', 'b'), Locator.attr('data-part', 'row-model'))).toBeAbsent()
    }),
  )
})

describe('the row hover card', () => {
  // Owner 2026-12-15: resting on a sidebar row shows a card with the machine, model, account, turn, usage and project;
  // usage is read lazily once the card opens, and Escape closes it.
  it.effect('scene: resting on a row opens its card with facts and lazily read usage, and Escape closes it', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 3)], { facts: 'pending' })
      s.subscription(Subscription.keyOf('hover-capable'), ThreadListMessage.HoverCapable({ yes: true }))
      s.subscription(
        Subscription.keyOf('facts', ['a', 0]),
        ThreadListMessage.LoadedFacts({
          facts: [
            {
              ...fact('a', false),
              state: 'working',
              startedAt: 5_000,
              model: 'opencode-go/deepseek-v4.1-flash',
              account: 'opencode-go-mathias',
            },
          ],
        }),
      )
      s.fire(Locator.attr('data-thread', 'a'), 'mouseenter')
      s.subscription(Subscription.keyOf('row-rest', 'a'), ThreadListMessage.RestedOnRow({ thread: 'a' }))
      s.expect(Locator.attr('data-row-card', 'a')).toExist()
      s.expect(Locator.attr('data-row-card-line', 'Model')).toHaveText(/deepseek-v4\.1-flash/u)
      s.expect(Locator.attr('data-row-card-line', 'Account')).toHaveText(/opencode-go-mathias/u)
      s.expect(Locator.attr('data-row-card-line', 'Turn')).toHaveText(/Running · 5s/u)
      s.expect(Locator.attr('data-row-card-line', 'Usage')).toHaveText(/reading…/u)
      s.subscription(
        Subscription.keyOf('row-usage', ['a', 0]),
        ThreadListMessage.LoadedRowUsage({ thread: 'a', usage: { turns: 2, steps: 5, tokens: 12_345, cacheHit: 81.4, costMicros: 420_000 } }),
      )
      s.expect(Locator.attr('data-row-card-line', 'Tokens')).toHaveText(/12K tok · cache 81%/u)
      s.childEmit(PreviewCard, 'row-card', PreviewCardEvents.RequestedClose({ reason: 'escape-key' }))
      s.expect(Locator.attr('data-row-card', 'a')).toBeAbsent()
    }),
  )

  it.effect('scene: a touch-only device never opens a row card', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 3)])
      s.fire(Locator.attr('data-thread', 'a'), 'mouseenter')
      s.expect(Locator.attr('data-row-card', 'a')).toBeAbsent()
    }),
  )

  it.effect('scene: the row the keyboard focuses opens its card too', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 3)])
      s.subscription(Subscription.keyOf('hover-capable'), ThreadListMessage.HoverCapable({ yes: true }))
      s.focus(Locator.attr('id', 'select-a'))
      s.subscription(Subscription.keyOf('row-rest', 'a'), ThreadListMessage.RestedOnRow({ thread: 'a' }))
      s.expect(Locator.attr('data-row-card', 'a')).toExist()
      s.blur(Locator.attr('id', 'select-a'))
      s.subscription(Subscription.keyOf('row-linger', 'a'), ThreadListMessage.ClosedRowCard())
      s.expect(Locator.attr('data-row-card', 'a')).toBeAbsent()
    }),
  )
})

describe('the thread list empty drafts', () => {
  it.effect('scene: a page that names its empty threads draws a draft in Empty drafts on the first draw, under Idle never', () =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(ThreadListNoDeps, {})).mounted(RowPrefetch)
      // The page is read before any fact: a thread nothing was sent in is already known to be a draft.
      s.resolve(
        LoadThreadsPage,
        ThreadListMessage.ReceivedPage({ threads: [thread('draft', 2), thread('sent', 1)], next: null, append: false, empty: ['draft'] }),
      )
      s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      // The first frame: the draft is counted in the folded group, not under Idle; the sent thread waits for its facts.
      s.expect(Locator.inside(Locator.attr('data-section', 'idle'), Locator.attr('data-thread', 'draft'))).toBeAbsent()
      s.expect(Locator.attr('data-thread', 'sent')).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('data-extra-group', 'drafts'), Locator.attr('aria-expanded', 'false'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-extra-group', 'drafts'), Locator.text('1'))).toExist()
      // Folded until opened: the group's own press shows the row there.
      s.expect(Locator.attr('data-thread', 'draft')).toBeAbsent()
      s.click(Locator.inside(Locator.attr('data-extra-group', 'drafts'), Locator.attr('aria-expanded')))
      s.resolve(RememberListFolds, Component.noop)
      s.expect(Locator.inside(Locator.attr('data-extra-group', 'drafts'), Locator.attr('data-thread', 'draft'))).toExist()
      // The facts arriving change nothing: they never placed the row, so nothing moves when they land.
      s.subscription(
        Subscription.keyOf('facts', ['draft,sent', 0]),
        ThreadListMessage.LoadedFacts({ facts: [fact('draft', false, true), fact('sent', false)] }),
      )
      s.expect(Locator.inside(Locator.attr('data-section', 'idle'), Locator.attr('data-thread', 'draft'))).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('data-extra-group', 'drafts'), Locator.attr('data-thread', 'draft'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-section', 'idle'), Locator.attr('data-thread', 'sent'))).toExist()
    }),
  )

  it.effect('scene: a thread with a running turn or an agent message is never drawn as an empty draft', () =>
    Effect.gen(function* () {
      const s = (yield* HtmlScene.make(ThreadListNoDeps, {})).mounted(RowPrefetch)
      s.resolve(
        LoadThreadsPage,
        ThreadListMessage.ReceivedPage({
          threads: [thread('running', 3), thread('answered', 2), thread('draft', 1)],
          next: null,
          append: false,
          empty: ['running', 'answered', 'draft'],
        }),
      )
      s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      s.subscription(
        Subscription.keyOf('facts', ['answered,draft,running', 0]),
        ThreadListMessage.LoadedFacts({
          facts: [{ ...fact('running', false, true), state: 'working', activity: 'Thinking' }, fact('answered', false), fact('draft', false, true)],
        }),
      )
      s.expect(Locator.inside(Locator.attr('data-section', 'active'), Locator.attr('data-thread', 'running'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-section', 'idle'), Locator.attr('data-thread', 'answered'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-extra-group', 'drafts'), Locator.text('1'))).toExist()
      s.click(Locator.inside(Locator.attr('data-extra-group', 'drafts'), Locator.attr('aria-expanded')))
      s.resolve(RememberListFolds, Component.noop)
      s.expect(Locator.inside(Locator.attr('data-extra-group', 'drafts'), Locator.attr('data-thread', 'draft'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-extra-group', 'drafts'), Locator.attr('data-thread', 'running'))).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('data-extra-group', 'drafts'), Locator.attr('data-thread', 'answered'))).toBeAbsent()
    }),
  )

  it.effect('a refreshed page drops a thread that gained a message from Empty drafts', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ThreadListNoDeps, {})
      s.resolve(
        LoadThreadsPage,
        ThreadListMessage.ReceivedPage({
          threads: [thread('a', 3), thread('b', 2), thread('c', 1)],
          next: 'cursor-1',
          append: false,
          empty: ['b'],
        }),
      )
      s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      s.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      assert.deepStrictEqual(s.model.empty, ['b'])
      // A later refresh re-reads the first page only (the second page stays loaded) and b now has messages.
      s.send(ThreadListMessage.Refresh())
        .expectExact(LoadThreadsPage.make({ append: false, refresh: true }))
        .resolve(
          LoadThreadsPage,
          ThreadListMessage.ReceivedPage({
            threads: [thread('a', 4), thread('b', 3)],
            next: 'cursor-1',
            append: false,
            empty: [],
            refresh: true,
          }),
        )
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 11_000 }))
        .check(current => assert.deepStrictEqual(current.model.empty, [], 'b left Empty drafts'))
    }),
  )

  it.effect('scene: a thread whose run waits on the person sits under Needs you, first, never under Idle or Active', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('asks', 2), thread('works', 1)])
      s.subscription(
        Subscription.keyOf('facts', ['asks,works', 0]),
        ThreadListMessage.LoadedFacts({
          facts: [
            { ...fact('asks', false), state: 'waiting', activity: 'Waiting for you', waitingOn: 'question' },
            { ...fact('works', false), state: 'working', activity: 'Thinking' },
          ],
        }),
      )
      s.expect(Locator.inside(Locator.attr('data-section', 'needs-you'), Locator.attr('data-thread', 'asks'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-section', 'needs-you'), Locator.text('Needs you'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-section', 'idle'), Locator.attr('data-thread', 'asks'))).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('data-section', 'active'), Locator.attr('data-thread', 'asks'))).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('data-section', 'active'), Locator.attr('data-thread', 'works'))).toExist()
      // Answered: the turn runs again, so the row goes back to Active with the same facts until they are read again.
      s.subscription('turns', ThreadListMessage.TurnProgress({ step: { threadId: 'asks', state: 'running', refresh: false } }))
      s.expect(Locator.inside(Locator.attr('data-section', 'active'), Locator.attr('data-thread', 'asks'))).toExist()
      s.expect(Locator.attr('data-section', 'needs-you')).toBeAbsent()
    }),
  )

  // Owner 2026-12-11: four-day-old threads sat under Idle, and the working row read like an idle one.
  it.effect('scene: a settled thread leaves Idle for Done, and a working row spins its glyph', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('quiet', 1), thread('works', 2), thread('fresh', 3)])
      s.subscription(
        Subscription.keyOf('facts', ['fresh,quiet,works', 0]),
        ThreadListMessage.LoadedFacts({
          facts: [{ ...fact('quiet', false), settled: true }, { ...fact('works', false), state: 'working', activity: 'Thinking' }, fact('fresh', false)],
        }),
      )
      s.expect(Locator.inside(Locator.attr('data-section', 'idle'), Locator.attr('data-thread', 'quiet'))).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('data-section', 'idle'), Locator.attr('data-thread', 'fresh'))).toExist()
      s.expect(Locator.attr('data-section', 'done')).toExist()
      s.expect(Locator.inside(Locator.attr('data-thread', 'works'), Locator.attr('data-state', 'working'))).toExist()
    }),
  )

  // Owner 2026-12-15: past the hundredth loaded row no facts were read, so a settled thread stayed under Idle and a
  // subagent's thread was drawn as a root row.
  it.effect('scene: rows past the hundredth read their facts too: a settled one sits under Done, a subagent under its parent', () =>
    Effect.gen(function* () {
      const recent = Array.from({ length: 100 }, (_, index) => thread(`recent-${index}`, 1_000 - index))
      const threads = [...recent, thread('old-settled', 2), thread('old-sub', 1)]
      const s = yield* loadedScene(threads, { facts: 'pending' })
      s.subscription(
        Subscription.keyOf('facts', [
          threads
            .map(each => each.id)
            .sort()
            .join(','),
          0,
        ]),
        ThreadListMessage.LoadedFacts({
          facts: [
            ...recent.map(each => fact(each.id, false)),
            { ...fact('old-settled', false), settled: true },
            { ...fact('old-sub', false), parent: 'recent-0' },
          ],
        }),
      )
      // Done is folded: only the settled row puts it there.
      s.expect(Locator.attr('data-section', 'done')).toExist()
      s.expect(Locator.attr('data-thread', 'old-settled')).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('data-section', 'idle'), Locator.attr('data-thread', 'recent-99'))).toExist()
      s.expect(Locator.attr('data-thread', 'old-sub')).toBeAbsent()
    }),
  )

  // QA 2026-12-11 codex-b row I: the header said Failed while the sidebar drew the thread under Idle.
  it.effect('scene: a thread whose last turn failed sits under Failed until it is marked done', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('broke', 2), thread('quiet', 1), thread('handled', 3)])
      s.subscription(
        Subscription.keyOf('facts', ['broke,handled,quiet', 0]),
        ThreadListMessage.LoadedFacts({
          facts: [{ ...fact('broke', false), state: 'failed' }, fact('quiet', false), { ...fact('handled', false), state: 'failed', done: true }],
        }),
      )
      s.expect(Locator.inside(Locator.attr('data-section', 'failed'), Locator.attr('data-thread', 'broke'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-section', 'idle'), Locator.attr('data-thread', 'broke'))).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('data-section', 'idle'), Locator.attr('data-thread', 'quiet'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-section', 'failed'), Locator.attr('data-thread', 'handled'))).toBeAbsent()
      s.expect(Locator.attr('data-section', 'done')).toExist()
    }),
  )

  // Owner 2026-12-15: a failed row's "Review" was a label inside the row's own button, so pressing it only opened the
  // thread the row already opens; the row had no visible way to clear it from Failed.
  it.effect('scene: a failed row offers Dismiss, which marks it done through threads.mark, and no Review label', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('broke', 2), thread('quiet', 1)])
      s.subscription(
        Subscription.keyOf('facts', ['broke,quiet', 0]),
        ThreadListMessage.LoadedFacts({ facts: [{ ...fact('broke', false), state: 'failed' }, fact('quiet', false)] }),
      )
      s.expect(Locator.attr('data-part', 'row-review')).toBeAbsent()
      s.expect(Locator.attr('data-row-dismiss', 'quiet')).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('data-thread', 'broke'), Locator.text('Dismiss'))).toExist()
      s.click(Locator.attr('data-row-dismiss', 'broke'))
      s.expectExact(MarkThread.make({ threadId: 'broke', mark: 'done' })).resolve(MarkThread, ThreadListMessage.Marked({ threadId: 'broke' }))
    }),
  )

  // Council round 5 (codex-ask13): the first paint said "Loading…" beside a live ask.
  it.effect('scene: before the facts are read the list holds a quiet skeleton, never Loading…, and no next-page sentinel', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('asks', 2)], { facts: 'pending' })
      s.expect(Locator.attr('data-threads-loading')).toHaveAttribute('aria-busy', 'true')
      s.expect(Locator.text('Loading…')).toBeAbsent()
      s.subscription(Subscription.keyOf('facts', ['asks', 0]), ThreadListMessage.LoadedFacts({ facts: [] }))
      s.expect(Locator.attr('data-threads-loading')).toBeAbsent()
    }),
  )

  it.effect('scene: a row is never drawn under Idle before its facts are read, so a waiting run lands under Needs you (codex-ask10 #2)', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('asks', 2)], { facts: 'pending' })
      s.expect(Locator.attr('data-thread', 'asks')).toBeAbsent()
      s.expect(Locator.attr('data-section', 'idle')).toBeAbsent()
      s.subscription(
        Subscription.keyOf('facts', ['asks', 0]),
        ThreadListMessage.LoadedFacts({ facts: [{ ...fact('asks', false), state: 'waiting', activity: 'Waiting for you', waitingOn: 'question' }] }),
      )
      s.expect(Locator.inside(Locator.attr('data-section', 'needs-you'), Locator.attr('data-thread', 'asks'))).toExist()
      s.expect(Locator.attr('data-section', 'idle')).toBeAbsent()
    }),
  )

  it.effect('scene: a facts read that failed still draws the rows, under Idle', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('quiet', 2)])
      s.subscription(Subscription.keyOf('facts', ['quiet', 0]), ThreadListMessage.LoadedFacts({ facts: [] }))
      s.expect(Locator.inside(Locator.attr('data-section', 'idle'), Locator.attr('data-thread', 'quiet'))).toExist()
    }),
  )

  it.effect('scene: a pinned thread waiting on the person is counted under Needs you only, and every section counts its rows', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('asks', 2), thread('works', 1)])
      s.subscription(
        Subscription.keyOf('facts', ['asks,works', 0]),
        ThreadListMessage.LoadedFacts({
          facts: [
            { ...fact('asks', false), state: 'waiting', activity: 'Waiting for you', waitingOn: 'question', pinned: true },
            { ...fact('works', false), state: 'working', activity: 'Thinking' },
          ],
        }),
      )
      // The server's presets count both turns as working and the pinned one as pinned; its sections place them as the list does.
      s.subscription(
        Subscription.keyOf('counts', ['', '', '0:2:2']),
        ThreadListMessage.LoadedCounts({ counts: counts({ all: 2, pinned: 1, working: 2, sections: { 'needs-you': 1, active: 1 } }) }),
      )
      s.expect(Locator.inside(Locator.attr('id', 'section-needs-you'), Locator.text('1'))).toExist()
      s.expect(Locator.inside(Locator.attr('id', 'section-active'), Locator.text('1'))).toExist()
      s.expect(Locator.attr('data-section', 'pinned')).toBeAbsent()
      s.expect(Locator.attr('data-section', 'idle')).toBeAbsent()
    }),
  )

  // Owner 2026-12-15: Idle 52 over 2 rows. The list took Idle as every thread minus the other sections, so the subagents and
  // empty drafts of the pages not loaded yet were counted in Idle. Each section's count is now `threads.counts`' own.
  it.effect('scene: each section draws threads.counts’ count for it, also over rows not loaded yet, never every thread minus the others', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('works', 2), thread('quiet', 1)])
      s.subscription(
        Subscription.keyOf('facts', ['quiet,works', 0]),
        ThreadListMessage.LoadedFacts({ facts: [{ ...fact('works', false), state: 'working', activity: 'Thinking' }, fact('quiet', false)] }),
      )
      // 52 threads: 2 loaded rows, 17 done, 3 failed, and 30 subagents and empty drafts drawn in no section.
      s.subscription(
        Subscription.keyOf('counts', ['', '', '0:2:2']),
        ThreadListMessage.LoadedCounts({ counts: counts({ all: 52, done: 17, working: 1, sections: { active: 1, failed: 3, idle: 1, done: 17 } }) }),
      )
      s.expect(Locator.inside(Locator.attr('id', 'section-active'), Locator.text('1'))).toExist()
      s.expect(Locator.inside(Locator.attr('id', 'section-idle'), Locator.text('1'))).toExist()
      s.expect(Locator.inside(Locator.attr('id', 'section-failed'), Locator.text('3'))).toExist()
      s.expect(Locator.inside(Locator.attr('id', 'section-done'), Locator.text('17'))).toExist()
    }),
  )

  it.effect('scene: a section holding a row a live run moved there is drawn, also before threads.counts reads it', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('cli', 2), thread('quiet', 1)])
      s.subscription(Subscription.keyOf('facts', ['cli,quiet', 0]), ThreadListMessage.LoadedFacts({ facts: [fact('cli', false), fact('quiet', false)] }))
      s.subscription(Subscription.keyOf('counts', ['', '', '0:2:2']), ThreadListMessage.LoadedCounts({ counts: counts({ all: 2, sections: { idle: 2 } }) }))
      s.subscription('turns', ThreadListMessage.TurnProgress({ step: { threadId: 'cli', state: 'running', refresh: false } }))
      s.expect(Locator.inside(Locator.attr('data-section', 'active'), Locator.attr('data-thread', 'cli'))).toExist()
      s.expect(Locator.inside(Locator.attr('id', 'section-active'), Locator.text('1'))).toExist()
    }),
  )
})

describe('the thread list rows', () => {
  it.effect('scene: a rename field with an empty name stays open and says why Enter saves nothing', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 2)])
      pick(s, 'a', 'rename')
      s.expect(Locator.attr('id', 'rename-a')).toExist()
      s.mounted(SelectRenameTitle)
      s.expect(Locator.attr('id', 'rename-a')).toHaveValue('a')
      s.type(Locator.attr('id', 'rename-a'), '   ')
      s.keydown(Locator.attr('id', 'rename-a'), 'Enter')
      s.expect(Locator.attr('id', 'rename-a')).toExist()
      s.expect(Locator.attr('id', 'rename-empty-a')).toExist()
      s.expect(HtmlLocator.role('alert')).toHaveText('A thread needs a title.')
    }),
  )

  it.effect('scene: Cmd/Ctrl-click and middle-click open a row in a background tab, Shift-click splits beside it', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 2)])
      const pointer = { button: 0, shift: false, ctrl: false, alt: false, meta: false, pointerType: 'mouse' }
      s.fire(Locator.attr('id', 'select-a'), 'click', { ...pointer, meta: true }).emitted(
        IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 'a', title: 'a', newTab: true, background: true } }),
      )
      s.fire(Locator.attr('id', 'select-a'), 'click', { ...pointer, ctrl: true }).emitted(
        IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 'a', title: 'a', newTab: true, background: true } }),
      )
      s.fire(Locator.attr('id', 'select-a'), 'pointerdown', { ...pointer, button: 1 }).emitted(
        IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 'a', title: 'a', newTab: true, background: true } }),
      )
      s.fire(Locator.attr('id', 'select-a'), 'click', { ...pointer, shift: true }).emitted(
        IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: 'a' }, beside: true }),
      )
    }),
  )

  it.effect('scene: a double-click on a row keeps the thread open in its tab, and does not start a rename', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 2)])
      s.fire(Locator.attr('id', 'select-a'), 'dblclick').emitted(IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 'a', title: 'a' } }))
      s.expect(Locator.attr('id', 'rename-a')).toBeAbsent()
    }),
  )

  it.effect('scene: F2 renames in place, Finder and VS Code style: the glyph stays beside the field and Enter saves', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 2)])
      s.keydown(Locator.attr('id', 'select-a'), 'F2')
      s.mounted(SelectRenameTitle)
      s.expect(Locator.attr('id', 'rename-a')).toHaveValue('a')
      s.expect(Locator.inside(Locator.attr('data-thread', 'a'), Locator.attr('data-part', 'row-glyph'))).toExist()
      s.type(Locator.attr('id', 'rename-a'), 'Plan the launch')
      s.keydown(Locator.attr('id', 'rename-a'), 'Enter')
      s.resolve(RenameThread, ThreadListMessage.Renamed({ threadId: 'a', title: 'Plan the launch' }))
      s.expect(Locator.attr('id', 'rename-a')).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('data-thread', 'a'), Locator.attr('data-part', 'row-title'))).toHaveText('Plan the launch')
    }),
  )

  it.effect('scene: the row menu pins, marks done, snoozes and marks unread through threads.mark; hover Done is one press', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 2)])
      for (const mark of ['pin', 'done', 'snooze-hour', 'snooze-tomorrow', 'unread'] as const) {
        pick(s, 'a', mark)
        s.expectExact(MarkThread.make({ threadId: 'a', mark })).resolve(MarkThread, ThreadListMessage.Marked({ threadId: 'a' }))
      }
      // The keys a focused row answers (DSH's P, E, H, U) send the same marks.
      for (const [key, mark] of [
        ['p', 'pin'],
        ['e', 'done'],
        ['h', 'snooze-hour'],
        ['u', 'unread'],
      ] as const) {
        s.keydown(Locator.attr('id', 'select-a'), key)
        s.expectExact(MarkThread.make({ threadId: 'a', mark })).resolve(MarkThread, ThreadListMessage.Marked({ threadId: 'a' }))
      }
      // Hover Done is the same mark in one press.
      s.click(Locator.attr('data-row-done', 'a'))
      s.expectExact(MarkThread.make({ threadId: 'a', mark: 'done' })).resolve(MarkThread, ThreadListMessage.Marked({ threadId: 'a' }))
      pick(s, 'a', 'copy-link')
      s.expectExact(CopyLink.make({ threadId: 'a' })).resolve(CopyLink, ThreadListMessage.CopiedLink({ copied: true }))
      s.resolve(ExpireToast, ThreadListMessage.ToastExpired({ id: 1 }))
    }),
  )

  it.effect('scene: Unpin thread shows at once in the list, while threads.mark is still in flight, and reconciles on its answer', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 2)])
      s.subscription(Subscription.keyOf('facts', ['a', 0]), ThreadListMessage.LoadedFacts({ facts: [{ ...fact('a', false), pinned: true }] }))
      s.subscription(
        Subscription.keyOf('counts', ['', '', '0:1:2']),
        ThreadListMessage.LoadedCounts({ counts: counts({ all: 1, pinned: 1, sections: { pinned: 1 } }) }),
      )
      s.expect(Locator.inside(Locator.attr('data-section', 'pinned'), Locator.attr('data-thread', 'a'))).toExist()
      s.click(Locator.attr('data-row-actions', 'a'))
      s.expect(Locator.attr('data-row-menu-item', 'unpin')).toHaveText(/Unpin thread/u)
      s.childEmit(Menu, 'row-menu', MenuEvents.Picked({ value: 'unpin' }))
      // No resolve yet: the row has already left Pinned and its count moved, not a minute later.
      s.expect(Locator.attr('data-section', 'pinned')).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('data-section', 'idle'), Locator.attr('data-thread', 'a'))).toExist()
      s.expectExact(MarkThread.make({ threadId: 'a', mark: 'unpin' })).resolve(MarkThread, ThreadListMessage.Marked({ threadId: 'a', mark: 'unpin' }))
      s.subscription(Subscription.keyOf('facts', ['a', 1]), ThreadListMessage.LoadedFacts({ facts: [fact('a', false)] }))
      s.expect(Locator.inside(Locator.attr('data-section', 'idle'), Locator.attr('data-thread', 'a'))).toExist()
    }),
  )

  it.effect('scene: a failed unpin puts the row back in Pinned at once and names the failure', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 2)])
      s.subscription(Subscription.keyOf('facts', ['a', 0]), ThreadListMessage.LoadedFacts({ facts: [{ ...fact('a', false), pinned: true }] }))
      s.subscription(
        Subscription.keyOf('counts', ['', '', '0:1:2']),
        ThreadListMessage.LoadedCounts({ counts: counts({ all: 1, pinned: 1, sections: { pinned: 1 } }) }),
      )
      pick(s, 'a', 'unpin')
      s.expect(Locator.inside(Locator.attr('data-section', 'idle'), Locator.attr('data-thread', 'a'))).toExist()
      s.resolve(MarkThread, ThreadListMessage.MarkFailed({ threadId: 'a', mark: 'unpin', message: 'Could not mark the thread: offline' }))
      s.expect(Locator.inside(Locator.attr('data-section', 'pinned'), Locator.attr('data-thread', 'a'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-section', 'idle'), Locator.attr('data-thread', 'a'))).toBeAbsent()
    }),
  )

  it.effect("scene: a pin toggled from a thread tab's own menu moves the row at once and reconciles", () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 2)])
      s.subscription(Subscription.keyOf('facts', ['a', 0]), ThreadListMessage.LoadedFacts({ facts: [fact('a', false)] }))
      s.expect(Locator.inside(Locator.attr('data-section', 'idle'), Locator.attr('data-thread', 'a'))).toExist()
      s.subscription('thread-pin-marks', ThreadListMessage.RemotePinned({ threadId: 'a', pinned: true }))
      s.expect(Locator.inside(Locator.attr('data-section', 'pinned'), Locator.attr('data-thread', 'a'))).toExist()
      s.subscription(Subscription.keyOf('facts', ['a', 1]), ThreadListMessage.LoadedFacts({ facts: [{ ...fact('a', false), pinned: true }] }))
      s.expect(Locator.inside(Locator.attr('data-section', 'pinned'), Locator.attr('data-thread', 'a'))).toExist()
    }),
  )

  it.effect('scene: a search with no hit offers Clear search, which empties the field', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 2)])
      s.type(Locator.attr('id', 'thread-search'), 'nothing-matches')
      s.resolve(SearchThreads, ThreadListMessage.FoundHits({ hits: [] }))
      s.expect(Locator.text('No threads found.')).toExist()
      s.expect(HtmlLocator.role('button', { name: 'Clear search' })).toExist()
      s.click(HtmlLocator.role('button', { name: 'Clear search' }))
      s.expect(Locator.attr('id', 'thread-search')).toHaveValue('')
    }),
  )

  it.effect('scene: marks a thread from another installation, and leaves a local row as it was', () =>
    Effect.gen(function* () {
      const remote = 'notre://peer/thread-9'
      const s = yield* loadedScene([thread('a', 2), thread(remote, 1)])
      const localRow = Locator.attr('data-thread', 'a')
      const remoteRow = Locator.attr('data-thread', remote)
      const marker = HtmlLocator.label('On another installation')
      s.expect(localRow).toExist()
      s.expect(remoteRow).toExist()
      // The marker sits beside the title, never instead of it: the row is still the thread's own name and actions.
      s.expect(Locator.inside(remoteRow, Locator.text(remote))).toExist()
      s.expect(Locator.inside(remoteRow, marker)).toExist()
      s.expect(Locator.inside(remoteRow, marker)).toHaveText('Remote')
      // A thread this installation hosts wears nothing, so the marker means exactly one thing.
      s.expect(Locator.inside(localRow, marker)).toBeAbsent()
      // The actions are the same on both rows: a remote row opens, renames and archives like a local one.
      s.expect(HtmlLocator.role('button', { name: `Thread actions for ${remote}` })).toExist()
      s.expect(HtmlLocator.role('button', { name: 'Thread actions for a' })).toExist()
    }),
  )

  it.effect('scene: the row of the thread the shell shows reads as current', () =>
    Effect.gen(function* () {
      shellChannel.publish({ activeThreadId: 'a', openThreadIds: [] })
      const s = yield* loadedScene([thread('a', 2), thread('b', 1)])
      s.expect(Locator.attr('data-thread', 'a')).toExist()
      s.expect(Locator.attr('aria-current', 'page')).toExist()
    }),
  )
})

/**
 * Inspiration 13: Paseo's batch affordance without a new domain operation. A component-local selection mode, one
 * existing `threads.archive` call per picked row, and an Undo that restores exactly the rows that succeeded.
 */
describe('the thread list archives a selection', () => {
  const count = Locator.attr('id', 'selection-count')
  const pick = (title: string) => HtmlLocator.role('checkbox', { name: `Select ${title}` })
  const row = (id: string) => Locator.attr('data-thread', id)
  const notice = Locator.attr('id', 'batch-message')

  it.effect('scene: offers a selection mode with one accessible checkbox per drawn row, and only the rows agree', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 3), thread('b', 2), thread('c', 1)])
      listOption(s, 'select')
      s.expect(Locator.attr('id', 'thread-select')).toHaveAttribute('aria-pressed', 'true')
      for (const title of ['a', 'b', 'c']) s.expect(pick(title)).toExist()
      s.click(pick('a')).expect(pick('a')).toBeChecked().expect(pick('b')).toBeChecked(false).expect(count).toHaveText('1 selected')
      // Picking the same row again drops it: the checkbox is the whole state, not a one-way switch.
      s.click(pick('a')).expect(count).toHaveText('Select threads to archive')
      // Leaving the mode forgets the picks and the checkboxes.
      s.click(pick('b')).click(Locator.attr('id', 'thread-select'))
      s.expect(Locator.attr('id', 'thread-select')).toBeAbsent()
      s.expect(count).toBeAbsent()
    }),
  )

  it.effect('scene: archives selected threads, keeps the refused row and undoes only the one that succeeded', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 3), thread('b', 2), thread('c', 1)])
      listOption(s, 'select')
      s.click(pick('a'))
        .click(pick('c'))
        .expect(count)
        .toHaveText('2 selected')
        // The explicit action carries the two picked ids, in the order the list drew them, and nothing else.
        .click(Locator.attr('id', 'archive-selected'))
        .expectExact(ArchiveSelected.make({ threadIds: ['a', 'c'] }))
        // `threads.archive` refuses the second row (`ThreadNotFound`): the batch reports it instead of pretending.
        .resolve(ArchiveSelected, ThreadListMessage.ArchivedSelected({ archived: ['a'], refusedThreadId: 'c', refusedReason: 'ThreadNotFound: no thread c' }))
        .expectExact(LoadThreadsPage.make({ append: false }))
        .resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [thread('b', 2), thread('c', 1)], next: null, append: false, empty: [] }))
        .expectExact(ReadClock.make())
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
        // No timer: the batch notice stays until the person dismisses it or undoes it.
        .expectNone()
        .expect(row('a'))
        .toBeAbsent()
        .expect(row('b'))
        .toExist()
        .expect(row('c'))
        .toExist()
        .expect(notice)
        .toHaveText('Archived 1 thread of 2. “c” could not be archived: ThreadNotFound: no thread c')
        // Undo asks for the one id that was archived, never the one that was refused.
        .click(Locator.attr('id', 'batch-undo'))
        .expectExact(UndoSelected.make({ threadIds: ['a'] }))
        .resolve(UndoSelected, ThreadListMessage.UndoneSelected({ restored: ['a'], refusedThreadId: null, refusedReason: '' }))
        .expectExact(LoadThreadsPage.make({ append: false }))
        .resolve(
          LoadThreadsPage,
          ThreadListMessage.ReceivedPage({ threads: [thread('a', 3), thread('b', 2), thread('c', 1)], next: null, append: false, empty: [] }),
        )
        .expectExact(ReadClock.make())
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
        .expect(Locator.attr('id', 'batch-notice'))
        .toBeAbsent()
        .expect(row('a'))
        .toExist()
    }),
  )

  it.effect('scene: a failed undo keeps the ids it could not restore, and Dismiss closes the notice', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('a', 3), thread('b', 2), thread('c', 1)])
      listOption(s, 'select')
      s.click(pick('a'))
        .click(Locator.attr('id', 'archive-selected'))
        .expectExact(ArchiveSelected.make({ threadIds: ['a'] }))
        .resolve(ArchiveSelected, ThreadListMessage.ArchivedSelected({ archived: ['a'], refusedThreadId: null, refusedReason: '' }))
        .expectExact(LoadThreadsPage.make({ append: false }))
        .resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [thread('b', 2), thread('c', 1)], next: null, append: false, empty: [] }))
        .expectExact(ReadClock.make())
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
        .expect(notice)
        .toHaveText('Archived 1 thread.')
        // The restore fails too: the id stays in the notice, so the button can be pressed again.
        .click(Locator.attr('id', 'batch-undo'))
        .expectExact(UndoSelected.make({ threadIds: ['a'] }))
        .resolve(UndoSelected, ThreadListMessage.UndoneSelected({ restored: [], refusedThreadId: 'a', refusedReason: 'ThreadNotFound: no thread a' }))
        .expectExact(LoadThreadsPage.make({ append: false }))
        .resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [thread('b', 2), thread('c', 1)], next: null, append: false, empty: [] }))
        .expectExact(ReadClock.make())
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
        .expect(notice)
        .toHaveText('Could not restore “a”: ThreadNotFound: no thread a')
        .expect(Locator.attr('id', 'batch-undo'))
        .toExist()
        .click(Locator.attr('id', 'batch-undo'))
        .expectExact(UndoSelected.make({ threadIds: ['a'] }))
        .resolve(UndoSelected, ThreadListMessage.UndoneSelected({ restored: ['a'], refusedThreadId: null, refusedReason: '' }))
        .expectExact(LoadThreadsPage.make({ append: false }))
        .resolve(
          LoadThreadsPage,
          ThreadListMessage.ReceivedPage({ threads: [thread('a', 3), thread('b', 2), thread('c', 1)], next: null, append: false, empty: [] }),
        )
        .expectExact(ReadClock.make())
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
        .expect(Locator.attr('id', 'batch-notice'))
        .toBeAbsent()
      // Dismissing a notice leaves the rows alone.
      listOption(s, 'select')
      s.click(pick('b'))
        .click(Locator.attr('id', 'archive-selected'))
        .expectExact(ArchiveSelected.make({ threadIds: ['b'] }))
        .resolve(ArchiveSelected, ThreadListMessage.ArchivedSelected({ archived: ['b'], refusedThreadId: null, refusedReason: '' }))
        .expectExact(LoadThreadsPage.make({ append: false }))
        .resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [thread('a', 3), thread('c', 1)], next: null, append: false, empty: [] }))
        .expectExact(ReadClock.make())
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
        .expect(notice)
        .toHaveText('Archived 1 thread.')
        .click(Locator.attr('id', 'batch-dismiss'))
        .expect(Locator.attr('id', 'batch-notice'))
        .toBeAbsent()
        .expect(row('a'))
        .toExist()
    }),
  )
})

/**
 * A row a run is working on sorts first and says which state it is in: the two facts a person scanning the sidebar
 * needs, drawn from the events the list already reads (`agent.events`) instead of a second poll.
 */
describe('the thread list puts the rows a run is working on first', () => {
  const chip = (id: string) => Locator.inside(Locator.attr('data-thread', id), Locator.attr('data-part', 'run-state'))
  const drawn = (s: HtmlScene.Steps<typeof ThreadListNoDeps>) => s.all(Locator.attr('data-thread')).map(node => node.attrs?.['data-thread'])

  it.effect('scene: a running row sorts above a newer idle one and wears its state in words', () =>
    Effect.gen(function* () {
      // `busy` is the older thread, so the sort alone would draw it second.
      const s = yield* loadedScene([thread('busy', 1), thread('idle', 2)])
      assert.deepStrictEqual(drawn(s), ['idle', 'busy'])
      // A step of its turn reaches the list on the stream it already reads, and the row moves above the idle one.
      s.subscription('turns', ThreadListMessage.TurnProgress({ step: { threadId: 'busy', state: 'running', refresh: false } }))
      assert.deepStrictEqual(drawn(s), ['busy', 'idle'])
      // The word carries the state: a colour alone would not reach a screen reader or a monochrome screen.
      s.expect(chip('busy')).toHaveText('running')
      s.expect(chip('busy')).toHaveAttribute('aria-label', 'A turn is running')
      s.expect(chip('idle')).toBeAbsent()
      // A turn parked on an approval waits for the person, and keeps its place above the idle row.
      s.subscription('turns', ThreadListMessage.TurnProgress({ step: { threadId: 'busy', state: 'waiting', refresh: false } }))
      s.expect(chip('busy')).toHaveText('waiting')
      s.expect(chip('busy')).toHaveAttribute('aria-label', 'Waiting for you')
      assert.deepStrictEqual(drawn(s), ['busy', 'idle'])
      // The turn ended: the row goes back where its age puts it, the chip goes with it, and the page is read again.
      s.subscription('turns', ThreadListMessage.TurnProgress({ step: { threadId: 'busy', state: null, refresh: true } }))
        .expectExact(LoadThreadsPage.make({ append: false, refresh: true }))
        .resolve(
          LoadThreadsPage,
          ThreadListMessage.ReceivedPage({ threads: [thread('busy', 1), thread('idle', 2)], next: null, append: false, empty: [], refresh: true }),
        )
        .expectExact(ReadClock.make())
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      assert.deepStrictEqual(drawn(s), ['idle', 'busy'])
      s.expect(chip('busy')).toBeAbsent()
    }),
  )

  // Owner 2026-12-13: "Active threads should not change order." A row someone is watching must not jump because a message
  // landed in it or because its turn paused on a tool; only a thread starting or ending its run moves a row.
  it.effect('scene: active rows keep their places when one gets a message or flips between running and waiting', () =>
    Effect.gen(function* () {
      const first = { ...thread('first', 5), createdAt: 1 }
      const second = { ...thread('second', 4), createdAt: 2 }
      const s = yield* loadedScene([first, second])
      s.subscription('turns', ThreadListMessage.TurnProgress({ step: { threadId: 'first', state: 'running', refresh: false } }))
      s.subscription('turns', ThreadListMessage.TurnProgress({ step: { threadId: 'second', state: 'running', refresh: false } }))
      const active = () => s.all(Locator.inside(Locator.attr('data-section', 'active'), Locator.attr('data-thread'))).map(node => node.attrs?.['data-thread'])
      // The newer thread first, as a new row lands on top; from here on the two stay put.
      assert.deepStrictEqual(active(), ['second', 'first'])
      // A turn pauses on a tool in the newer one: it waits, and keeps its place.
      s.subscription('turns', ThreadListMessage.TurnProgress({ step: { threadId: 'second', state: 'waiting', refresh: false } }))
      assert.deepStrictEqual(active(), ['second', 'first'])
      // A message lands in the older one: the step asks for the page again, its `updatedAt` now past the other's, and it
      // still keeps its place.
      s.subscription('turns', ThreadListMessage.TurnProgress({ step: { threadId: 'first', state: 'running', refresh: true } }))
        .expectExact(LoadThreadsPage.make({ append: false, refresh: true }))
        .resolve(
          LoadThreadsPage,
          ThreadListMessage.ReceivedPage({ threads: [{ ...first, updatedAt: 9 }, second], next: null, append: false, empty: [], refresh: true }),
        )
        .expectExact(ReadClock.make())
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      assert.deepStrictEqual(active(), ['second', 'first'])
    }),
  )
})

/**
 * VISION 418's archived half: the filter the list already offered drew nothing, because `threads.list` hides archived
 * threads unless it is asked for them. The Archived view asks, and its rows offer Restore — the one action an archived
 * thread can take — instead of Archive.
 */
describe('the thread list archived view', () => {
  it.effect('scene: the Archived filter reads the archived page and a row there offers Restore, which restores it once', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('open', 2)])
      listOption(s, 'filter:archived')
      s.expectExact(LoadThreadsPage.make({ append: false, includeArchived: true }))
        .resolve(
          LoadThreadsPage,
          ThreadListMessage.ReceivedPage({ threads: [thread('gone', 1, 900), thread('open', 2)], next: null, append: false, empty: [] }),
        )
        .expectExact(ReadClock.make())
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      // The scope is the filter's, not the page's: only the archived thread is drawn.
      s.expect(Locator.attr('data-thread', 'gone')).toExist()
      s.expect(Locator.attr('data-thread', 'open')).toBeAbsent()
      // An archived row cannot be archived again, and cannot be picked for a batch: it offers its one way back.
      s.expect(Locator.attr('id', 'thread-select')).toBeAbsent()
      pick(s, 'gone', 'restore')
      s.expectExact(UnarchiveThread.make({ threadId: 'gone' }))
        .resolve(UnarchiveThread, ThreadListMessage.Unarchived({ threadId: 'gone' }))
        .expectExact(LoadThreadsPage.make({ append: false, includeArchived: true }))
        .resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [thread('open', 2)], next: null, append: false, empty: [] }))
        .expectExact(ReadClock.make())
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      // Restored, the row leaves the Archived view: the page it comes back on no longer holds it.
      s.expect(Locator.attr('data-thread', 'gone')).toBeAbsent()
      // Leaving the view asks for the plain page again, so an unarchived thread is not drawn from a stale archive.
      listOption(s, 'filter:all')
      s.expectExact(LoadThreadsPage.make({ append: false }))
        .resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [thread('open', 2), thread('gone', 1)], next: null, append: false, empty: [] }))
        .expectExact(ReadClock.make())
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
      s.expect(Locator.attr('data-thread', 'gone')).toExist()
    }),
  )

  it.effect('a restore leaves a toast that is about another thread up, and takes its own with it', () =>
    Effect.gen(function* () {
      // The archive toast for "b" is still counting down when the person restores "gone". That toast is not what this
      // restore settled, so it keeps its place and its five seconds: `UndoArchive` dismisses it, and only for "b".
      const s = yield* loaded([thread('gone', 1, 900), thread('b', 0)])
      s.send(ThreadListMessage.Archived({ threadId: 'b' }))
        .expectExact(ExpireToast.make({ id: 1 }))
        .keepPending(ExpireToast)
        .check(current => assert.deepStrictEqual(current.model.toast, { id: 1, message: 'Archived “b”', unarchive: 'b' }))
      // Restore, from the row menu, a thread the toast says nothing about.
      s.send(ThreadListMessage.RestoreThread({ threadId: 'gone' }))
        // The toast's own timer is still counting down beside the command the restore runs.
        .expectExact(ExpireToast.make({ id: 1 }), UnarchiveThread.make({ threadId: 'gone' }))
        .resolve(UnarchiveThread, ThreadListMessage.Unarchived({ threadId: 'gone' }))
        .expectHas(LoadThreadsPage.make({ append: false }))
        .resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [thread('b', 0)], next: null, append: false, empty: [] }))
        .expectHas(ReadClock.make())
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
        .check(current => assert.deepStrictEqual(current.model.toast, { id: 1, message: 'Archived “b”', unarchive: 'b' }))
      // Restoring the thread the toast is about does take that toast with it: its Undo has nothing left to undo.
      s.send(ThreadListMessage.RestoreThread({ threadId: 'b' }))
        // The archive toast's timer is still counting down beside it.
        .expectExact(ExpireToast.make({ id: 1 }), UnarchiveThread.make({ threadId: 'b' }))
        .resolve(UnarchiveThread, ThreadListMessage.Unarchived({ threadId: 'b' }))
        .expectHas(LoadThreadsPage.make({ append: false }))
        .resolve(LoadThreadsPage, ThreadListMessage.ReceivedPage({ threads: [], next: null, append: false, empty: [] }))
        .expectHas(ReadClock.make())
        .resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
        .check(current => assert.strictEqual(current.model.toast, null))
      // The kept timer settles last, and finds nothing left to dismiss.
      s.resolve(ExpireToast, ThreadListMessage.ToastExpired({ id: 1 }))
    }),
  )
})

/** A plugin's `thread.row` MenuItem is an entry of a row's menu, after the list's own, run with that row's thread. */
describe("a row's menu lists the plugins' entries", () => {
  it.effect('a contributed entry is drawn and runs its page command with the row', () =>
    Effect.gen(function* () {
      pageMenuItems.provide(() => [
        {
          _tag: 'MenuItem',
          plugin: 'share',
          id: 'row',
          menu: 'thread.row',
          title: 'Share thread',
          command: 'page.share.thread',
          input: { threadId: '{threadId}' },
        },
      ])
      yield* Effect.addFinalizer(() => Effect.sync(() => pageMenuItems.provide(() => [])))
      const s = yield* loadedScene([thread('a', 2)])
      s.click(Locator.attr('data-row-actions', 'a'))
      s.expect(Locator.attr('data-row-menu-item', 'plugin:share/row')).toHaveText('Share thread')
      s.childEmit(Menu, 'row-menu', MenuEvents.Picked({ value: 'plugin:share/row' })).emitted(
        IslandEvents.RunCommand({ command: 'share.thread', input: { threadId: 'a' } }),
      )
    }).pipe(Effect.scoped),
  )
})

describe('the thread list keyboard walk', () => {
  // Owner 2026-12-16: Arrow up/down moves between rows including subagent rows, Enter opens the row, Right/Left expand and
  // collapse, and focus is visible.
  it.effect('scene: Right expands a row’s subagent threads and arrows walk into them, Left folds them, Enter opens the row', () =>
    Effect.gen(function* () {
      const s = yield* loadedScene([thread('lead', 3), thread('sub', 2)])
      s.subscription(
        Subscription.keyOf('facts', ['lead,sub', 0]),
        ThreadListMessage.LoadedFacts({
          facts: [
            { ...fact('lead', false), state: 'working', activity: 'Thinking' },
            { ...fact('sub', false), parent: 'lead' },
          ],
        }),
      )
      const settleMove = () => s.expectHas(HtmlCommand.Focus).resolve(HtmlCommand.Focus, { found: true }).resolve(HtmlCommand.ScrollIntoView, { found: true })
      s.expect(Locator.attr('data-thread', 'sub')).toBeAbsent()
      s.keydown(Locator.attr('id', 'select-lead'), 'ArrowRight').resolve(RememberListFolds, Component.noop)
      s.expect(Locator.attr('data-thread', 'sub')).toExist()
      s.expect(Locator.attr('data-row-children', 'lead')).toHaveAttribute('aria-expanded', 'true')
      // Right again steps into the first subagent row, whose button takes the row tab stop.
      s.keydown(Locator.attr('id', 'select-lead'), 'ArrowRight')
      settleMove()
      s.expect(Locator.attr('id', 'select-sub')).toHaveAttribute('tabindex', '0')
      // Down and up walk between the subagent row and its parent.
      s.keydown(Locator.attr('id', 'select-sub'), 'ArrowUp')
      settleMove()
      s.expect(Locator.attr('id', 'select-lead')).toHaveAttribute('tabindex', '0')
      s.keydown(Locator.attr('id', 'select-lead'), 'ArrowDown')
      settleMove()
      s.expect(Locator.attr('id', 'select-sub')).toHaveAttribute('tabindex', '0')
      // Left from a subagent row goes back to its parent; Left on the parent folds it again.
      s.keydown(Locator.attr('id', 'select-sub'), 'ArrowLeft')
      settleMove()
      s.expect(Locator.attr('id', 'select-lead')).toHaveAttribute('tabindex', '0')
      s.keydown(Locator.attr('id', 'select-lead'), 'ArrowLeft').resolve(RememberListFolds, Component.noop)
      s.expect(Locator.attr('data-thread', 'sub')).toBeAbsent()
      s.keydown(Locator.attr('id', 'select-lead'), 'Enter').emitted(
        IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 'lead', title: 'lead', focus: true } }),
      )
    }),
  )
})

describe("a thread's sub-threads in the list", () => {
  // Owner 2026-12-14: under a working thread each running subagent read twice, a line of its subagent list and a nested
  // thread row. The list's line stays (the owner's pick); a sub-thread nests only once it settled, so each reads once.
  it.effect("lists a running sub-thread once, on its parent's subagent list, and nests the settled ones", () =>
    Effect.gen(function* () {
      const before = pageRegistry.of()
      yield* Effect.addFinalizer(() => Effect.sync(() => pageRegistry.provide(before)))
      pageRegistry.provide({ ...before, hasItems: slot => slot === 'thread.row.children' })
      const s = yield* loadedScene([thread('lead', 3), thread('sub-a', 2), thread('sub-b', 1)], { facts: 'pending' })
      s.subscription(
        Subscription.keyOf('facts', ['lead,sub-a,sub-b', 0]),
        ThreadListMessage.LoadedFacts({
          facts: [
            { ...fact('lead', false), state: 'working', activity: 'Thinking' },
            { ...fact('sub-a', false), state: 'working', activity: 'Using Bash', parent: 'lead' },
            { ...fact('sub-b', false), parent: 'lead' },
          ],
        }),
      )
      s.expect(Locator.attr('aria-label', 'Show 1 subagent threads of lead')).toExist()
      s.click(Locator.attr('data-row-children', 'lead')).resolve(RememberListFolds, Component.noop)
      s.expect(Locator.attr('data-thread', 'sub-b')).toExist()
      s.expect(Locator.attr('data-thread', 'sub-a')).toBeAbsent()
    }).pipe(Effect.scoped),
  )
})

// Owner 2026-12-15: a reload opened every section again and folded every row's subagents.
describe('the thread list remembers what was folded on this device', () => {
  it.effect('scene: a folded section and an opened row come back after a reload', () =>
    Effect.gen(function* () {
      globalThis.localStorage.clear()
      const facts = [
        { ...fact('lead', false), state: 'working' as const, activity: 'Thinking' },
        { ...fact('sub', false), parent: 'lead' },
        fact('quiet', false),
      ]
      const first = yield* loadedScene([thread('lead', 3), thread('sub', 2), thread('quiet', 1)])
      first.subscription(Subscription.keyOf('facts', ['lead,quiet,sub', 0]), ThreadListMessage.LoadedFacts({ facts }))
      first.click(Locator.attr('id', 'section-idle'))
      const folded = RememberListFolds.make({ folds: { collapsed: ['section:idle'], expandedParents: [] } })
      first.expectExact(folded).resolve(RememberListFolds, Component.noop)
      yield* folded.effect
      first.click(Locator.attr('data-row-children', 'lead'))
      const opened = RememberListFolds.make({ folds: { collapsed: ['section:idle'], expandedParents: ['lead'] } })
      first.expectExact(opened).resolve(RememberListFolds, Component.noop)
      yield* opened.effect

      const reloaded = yield* loadedScene([thread('lead', 3), thread('sub', 2), thread('quiet', 1)])
      reloaded.subscription(Subscription.keyOf('facts', ['lead,quiet,sub', 0]), ThreadListMessage.LoadedFacts({ facts }))
      reloaded.expect(Locator.inside(Locator.attr('data-section', 'idle'), Locator.attr('aria-expanded', 'false'))).toExist()
      reloaded.expect(Locator.attr('data-thread', 'quiet')).toBeAbsent()
      reloaded.expect(Locator.attr('data-thread', 'sub')).toExist()
      globalThis.localStorage.clear()
    }).pipe(Effect.scoped),
  )

  // The opened rows are thread ids that outlive their threads: the store keeps the most recent 200, not every one ever opened.
  it.effect('scene: opening one more subagent row past 200 forgets the oldest', () =>
    Effect.gen(function* () {
      const older = Array.from({ length: 200 }, (_, index) => `old-${index}`)
      globalThis.localStorage.setItem('notrecode.thread-list.folds', JSON.stringify({ collapsed: [], expandedParents: older }))
      const s = yield* loadedScene([thread('lead', 2), thread('sub', 1)])
      s.subscription(
        Subscription.keyOf('facts', ['lead,sub', 0]),
        ThreadListMessage.LoadedFacts({
          facts: [
            { ...fact('lead', false), state: 'working', activity: 'Thinking' },
            { ...fact('sub', false), parent: 'lead' },
          ],
        }),
      )
      s.click(Locator.attr('data-row-children', 'lead'))
      s.expectExact(RememberListFolds.make({ folds: { collapsed: [], expandedParents: [...older.slice(1), 'lead'] } })).resolve(
        RememberListFolds,
        Component.noop,
      )
      globalThis.localStorage.clear()
    }).pipe(Effect.scoped),
  )
})
