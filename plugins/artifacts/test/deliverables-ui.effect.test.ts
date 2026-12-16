import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Subscription } from '@effect/ui'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { SelectField, SelectFieldEvents } from '@notrecode/web-plugin/select-field'
import { Effect } from 'effect'
import type { Artifact } from '../src/contracts.ts'
import { deliverablesPanel, mediaPanel } from '../src/ui-metadata.ts'
import deliverablesIsland, {
  ArtifactPreview,
  Deliverables,
  DeliverablesEvents,
  DeliverablesMessage,
  DeliverablesNoDeps,
  deliverablesUrl,
  LoadDeliverables,
  LoadExcerpts,
  LoadFiltered,
  LoadPage,
  LoadPreview,
  LoadThumbs,
} from '../src/ui/deliverables.ts'

/**
 * The Deliverables panel: stored files grouped by day as a thumbnail grid, with a real preview for images and
 * Markdown, the source conversation and message on every card, server-side type/thread/name filters kept in the URL,
 * and a lightbox with keyboard arrows. It reads `artifacts.list`, `artifacts.media` and `artifacts.get` and writes
 * nothing.
 *
 * The two-instance scene is writing-plugins rule 7: each panel keeps its own rows and filters.
 */

const digest = (tag: string): string => `sha256:${tag.padEnd(64, '0')}`

const artifact = (tag: string, thread: string | null, over: Partial<Artifact> = {}): Artifact => {
  const id = digest(tag)
  return {
    id,
    uri: `artifact:${id}`,
    mediaType: 'text/plain',
    size: 120,
    name: `${tag}.txt`,
    createdAt: new Date(2026, 11, 4, 10, 0).getTime(),
    createdBy: { id: 'claude', kind: 'agent' },
    thread,
    pinned: false,
    expiresAt: null,
    ...over,
  }
}

const day = (date: number, hour: number, minute = 0) => new Date(2026, 11, date, hour, minute).getTime()

const keyOf = (at: number) => {
  const date = new Date(at)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

type Source = {
  readonly uri: string
  readonly thread: string
  readonly threadTitle: string
  readonly messageId: string
  readonly turn: number
  readonly senderId: string
  readonly senderKind: string
  readonly at: number
}

const source = (row: Artifact, over: Partial<Source> = {}): Source => ({
  uri: row.uri,
  thread: row.thread ?? 'thread-a',
  threadTitle: 'Fix the header',
  messageId: `msg-${row.id.slice(-8)}`,
  turn: 2,
  senderId: 'claude',
  senderKind: 'agent',
  at: row.createdAt,
  ...over,
})

const sourcesOf = (sources: ReadonlyArray<Source>): Record<string, Source> => Object.fromEntries(sources.map(each => [each.uri, each]))

const preview = (row: Artifact, kind: ArtifactPreview['kind'], text: string | null): ArtifactPreview => ({
  id: row.id,
  kind,
  name: row.name ?? row.id,
  artifact: row,
  href: `/artifacts/${encodeURIComponent(row.id)}?token=handle-${row.id.slice(-8)}`,
  src: kind === 'image' ? `data:${row.mediaType};base64,AAAA` : null,
  text,
  truncated: false,
})

const loaded = (artifacts: ReadonlyArray<Artifact>, sources: ReadonlyArray<Source> = [], thread = 'thread-a', next: string | null = null, totalBytes = 900) =>
  DeliverablesMessage.Loaded({
    instance: 'p1',
    thread,
    artifacts: [...artifacts],
    sources: sourcesOf(sources),
    next,
    totalBytes,
  })

/** The key the panel compares a filter change against (`effectiveThread`, kind, query). */
const listKey = (thread: string, kind: string, query: string) => `${thread}\n${kind}\n${query.trim().toLowerCase()}`

describe('Deliverables on Effect UI', () => {
  it.effect('the entry it contributes is a PanelKind whose code is its own island module', () =>
    Effect.sync(() =>
      assert.deepStrictEqual(deliverablesPanel, {
        _tag: 'PanelKind',
        plugin: 'artifacts',
        id: 'deliverables',
        title: 'Deliverables',
        description: 'Files agents stored or a message attached, with a preview of each.',
        icon: 'package',
        multiple: true,
        source: { _tag: 'Island', module: '@notrecode/artifacts/ui/deliverables' },
      }),
    ),
  )

  it.effect('the module the layout loads is the component with its reads provided, and its events schema', () =>
    Effect.sync(() => {
      assert.strictEqual(deliverablesIsland.component, Deliverables)
      assert.strictEqual(deliverablesIsland.events, DeliverablesEvents)
      assert.strictEqual(DeliverablesEvents, IslandEvents)
      assert.notStrictEqual(mediaPanel.id, deliverablesPanel.id)
    }),
  )

  it.effect('scene: a day-grouped thumbnail grid with real previews of images and Markdown, and no helper text', () =>
    Effect.gen(function* () {
      const shot = artifact('shot', 'thread-a', {
        createdAt: day(5, 11),
        mediaType: 'image/png',
        name: 'shot.png',
        size: 3_720,
      })
      const note = artifact('note', 'thread-a', { createdAt: day(5, 10), mediaType: 'text/markdown', name: 'notes.md' })
      const log = artifact('log', 'thread-a', { createdAt: day(4, 12), mediaType: 'text/plain', name: 'trace.log' })
      const page = artifact('page', 'thread-a', { createdAt: day(4, 11), mediaType: 'text/html', name: 'plan.html' })
      const s = yield* HtmlScene.make(DeliverablesNoDeps, {})
      s.resolve(deliverablesUrl.reading, deliverablesUrl.defaults)
        .resolve(LoadDeliverables, loaded([shot, note, log, page], [source(shot), source(note)]))
        .expect(Locator.attr('data-deliverables-panel'))
        .toExist()
        .expect(Locator.attr('data-artifact'))
        .toHaveCount(4)
        .expect(Locator.attr('data-deliverables-day'))
        .toHaveCount(2)
        .expect(Locator.attr('data-deliverables-day', keyOf(day(5, 11))))
        .toExist()
        // The header keeps the title and count; no subtitle, no note under the grid.
        .expect(Locator.text('Files agents stored or a message attached: open one to preview it.'))
        .toBeAbsent()
        .expect(Locator.text('These are the newest files of the whole installation'))
        .toBeAbsent()
        .expect(Locator.text('stored, '))
        .toBeAbsent()
        .expect(Locator.attr('data-panel-title'))
        .toHaveText('Deliverables')
        // Each card names its source conversation and message turn.
        .expect(Locator.attr('data-deliverable-source', shot.id))
        .toHaveText(/Fix the header · #2/u)
        // The image reads its thumbnail and the Markdown note its rendered start.
        .expectExact(LoadThumbs.make({ wanted: [{ id: shot.id }] }))
        .resolve(LoadThumbs, DeliverablesMessage.Thumbs({ read: { [shot.id]: 'data:image/webp;base64,AAAA' }, failed: {} }))
        .expect(Locator.attr('data-deliverables-thumb', shot.id))
        .toHaveAttribute('src', 'data:image/webp;base64,AAAA')
        .expectExact(LoadExcerpts.make({ ids: [note.id] }))
        .resolve(LoadExcerpts, DeliverablesMessage.Excerpts({ read: { [note.id]: '# Plan notes\n\nFirst paragraph.' }, failed: {} }))
        .expect(Locator.attr('data-deliverables-excerpt', note.id))
        .toExist()
        .expect(Locator.text('Plan notes'))
        .toExist()
        // A page without a picture is a compact icon card, not an empty frame.
        .expect(Locator.attr('data-deliverables-kind-icon', 'html'))
        .toExist()
    }),
  )

  it.effect('scene: opening a deliverable previews it in the lightbox, arrows step through the grid, and Jump opens the source', () =>
    Effect.gen(function* () {
      const shot = artifact('shot', 'thread-a', { createdAt: day(5, 11), mediaType: 'image/png', name: 'shot.png' })
      const note = artifact('note', 'thread-a', { createdAt: day(5, 10), mediaType: 'text/markdown', name: 'notes.md', size: 4_096 })
      const log = artifact('log', 'thread-a', { createdAt: day(5, 9), mediaType: 'text/plain', name: 'trace.log' })
      const sources = [source(note), source(log)]
      const s = yield* HtmlScene.make(DeliverablesNoDeps, {})
      s.resolve(deliverablesUrl.reading, deliverablesUrl.defaults)
        .resolve(LoadDeliverables, loaded([shot, note, log], sources))
        .resolve(LoadThumbs, DeliverablesMessage.Thumbs({ read: { [shot.id]: 'data:image/webp;base64,AAAA' }, failed: {} }))
        .resolve(LoadExcerpts, DeliverablesMessage.Excerpts({ read: { [note.id]: '# Notes\n\nBody.' }, failed: {} }))
        .click(Locator.attr('data-deliverable-open', note.id))
        .resolve(deliverablesUrl.writing, undefined)
        .expectExact(LoadPreview.make({ id: note.id }))
        .resolve(LoadPreview, DeliverablesMessage.LoadedPreview({ preview: preview(note, 'markdown', '# Notes\n\nBody.') }))
        .expect(Locator.attr('data-deliverables-lightbox'))
        .toHaveAttribute('data-deliverables-lightbox', note.id)
        .expect(Locator.attr('data-deliverables-markdown'))
        .toExist()
        .expect(Locator.text('Body.'))
        .toExist()
        .expect(Locator.attr('data-deliverables-facts'))
        .toHaveText(/#2 · claude/u)
        .expect(Locator.attr('data-deliverable-raw'))
        .toHaveAttribute('href', preview(note, 'markdown', null).href)
        // → walks the grid to the older item; ← returns.
        .fire(Locator.attr('data-deliverables-lightbox'), 'keydown', { key: 'ArrowRight' })
        .resolve(deliverablesUrl.writing, undefined)
        .expectExact(LoadPreview.make({ id: log.id }))
        .resolve(LoadPreview, DeliverablesMessage.LoadedPreview({ preview: preview(log, 'text', 'Line 1: trace') }))
        .expect(Locator.attr('data-deliverables-lightbox'))
        .toHaveAttribute('data-deliverables-lightbox', log.id)
        .expect(Locator.attr('data-deliverables-preview-text'))
        .toHaveText('Line 1: trace')
        .fire(Locator.attr('data-deliverables-lightbox'), 'keydown', { key: 'ArrowLeft' })
        .resolve(deliverablesUrl.writing, undefined)
        .expectExact(LoadPreview.make({ id: note.id }))
        .resolve(LoadPreview, DeliverablesMessage.LoadedPreview({ preview: preview(note, 'markdown', '# Notes\n\nBody.') }))
        .click(Locator.attr('data-deliverables-jump'))
        .emitted(
          IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 'thread-a', title: 'Fix the header' } }),
          IslandEvents.RunCommand({ command: 'timeline.message.reveal', input: { messageId: `msg-${note.id.slice(-8)}` } }),
        )
        .resolve(deliverablesUrl.writing, undefined)
        .expect(Locator.attr('data-deliverables-lightbox'))
        .toHaveAttribute('data-deliverables-lightbox', '')
      // A picture previews from its own bytes.
      s.click(Locator.attr('data-deliverable-open', shot.id))
        .resolve(deliverablesUrl.writing, undefined)
        .expectExact(LoadPreview.make({ id: shot.id }))
        .resolve(LoadPreview, DeliverablesMessage.LoadedPreview({ preview: preview(shot, 'image', null) }))
        .expect(Locator.attr('data-deliverables-image'))
        .toHaveAttribute('src', 'data:image/png;base64,AAAA')
    }),
  )

  it.effect('scene: clicking a source opens its message, Cmd/Ctrl-click and middle-click open a new tab, and a page previews sandboxed', () =>
    Effect.gen(function* () {
      const page = artifact('page', 'thread-a', { createdAt: day(5, 11), mediaType: 'text/html', name: 'plan.html' })
      const other = artifact('other', 'thread-a', { createdAt: day(5, 10), mediaType: 'text/plain', name: 'note.txt' })
      const s = yield* HtmlScene.make(DeliverablesNoDeps, {})
      s.resolve(deliverablesUrl.reading, deliverablesUrl.defaults)
        .resolve(LoadDeliverables, loaded([page, other], [source(page), source(other)]))
        .click(Locator.attr('data-deliverable-source', page.id))
        .emitted(
          IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 'thread-a', title: 'Fix the header' } }),
          IslandEvents.RunCommand({ command: 'timeline.message.reveal', input: { messageId: `msg-${page.id.slice(-8)}` } }),
        )
        .fire(Locator.attr('data-deliverable-source', page.id), 'click', { meta: true })
        .emitted(IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 'thread-a', title: 'Fix the header', newTab: true } }))
        .fire(Locator.attr('data-deliverable-source', other.id), 'pointerdown', { button: 1 })
        .emitted(IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 'thread-a', title: 'Fix the header', newTab: true } }))
      // The page itself previews in the sandboxed frame, never as markup in the page.
      const p = yield* HtmlScene.make(DeliverablesNoDeps, {})
      p.resolve(deliverablesUrl.reading, deliverablesUrl.defaults)
        .resolve(LoadDeliverables, loaded([page], [source(page)]))
        .click(Locator.attr('data-deliverable-open', page.id))
        .resolve(deliverablesUrl.writing, undefined)
        .expectExact(LoadPreview.make({ id: page.id }))
        .resolve(LoadPreview, DeliverablesMessage.LoadedPreview({ preview: preview(page, 'html', '<h1>Release plan</h1><script>alert(1)</script>') }))
        .expect(Locator.attr('data-deliverables-frame'))
        .toHaveAttribute('sandbox', 'allow-scripts')
        .expect(Locator.text('<h1>Release plan</h1>'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: filters read from the server, live in the URL, and one panel’s filter leaves the other alone', () =>
    Effect.gen(function* () {
      const pageA = artifact('pageA', 'thread-a', { createdAt: day(5, 11), mediaType: 'text/html', name: 'plan.html' })
      const textB = artifact('textB', 'thread-b', { createdAt: day(5, 10), mediaType: 'text/plain', name: 'trace.log' })
      const older = artifact('older', 'thread-b', { createdAt: day(4, 10), mediaType: 'text/markdown', name: 'older.md' })
      const one = yield* HtmlScene.make(DeliverablesNoDeps, {})
      const two = yield* HtmlScene.make(DeliverablesNoDeps, {})
      one
        .resolve(deliverablesUrl.reading, deliverablesUrl.defaults)
        .resolve(LoadDeliverables, loaded([pageA, textB], [source(pageA, { threadTitle: 'Header fix' })], '', 'cursor-2'))
        .expect(Locator.attr('data-artifact'))
        .toHaveCount(2)
        .expect(Locator.attr('data-deliverables-more'))
        .toExist()
        // The next page reads with the same filters: a markdown row queues its excerpt when appended.
        .click(Locator.attr('data-deliverables-more'))
        .expectExact(LoadPage.make({ thread: '', kind: '', query: '', cursor: 'cursor-2', key: listKey('', '', '') }))
        .resolve(LoadPage, DeliverablesMessage.PageLoaded({ artifacts: [older], next: null, key: listKey('', '', '') }))
        .expect(Locator.attr('data-artifact'))
        .toHaveCount(3)
        .expectExact(LoadExcerpts.make({ ids: [older.id] }))
        .resolve(LoadExcerpts, DeliverablesMessage.Excerpts({ read: { [older.id]: '# Older note' }, failed: {} }))
        // Type filter: the server returns only the matching rows.
        .click(Locator.attr('data-deliverables-kind-filter', 'page'))
        .resolve(deliverablesUrl.writing, undefined)
        .expectExact(LoadFiltered.make({ thread: '', kind: 'page', query: '', key: listKey('', 'page', '') }))
        .resolve(LoadFiltered, DeliverablesMessage.Filtered({ artifacts: [pageA], next: null, key: listKey('', 'page', '') }))
        .expect(Locator.attr('data-artifact'))
        .toHaveCount(1)
        .expect(Locator.attr('data-artifact', pageA.id))
        .toExist()
        // Clear the type and pick one thread of the all-threads panel.
        .click(Locator.attr('data-deliverables-kind-filter', ''))
        .resolve(deliverablesUrl.writing, undefined)
        .expectExact(LoadFiltered.make({ thread: '', kind: '', query: '', key: listKey('', '', '') }))
        .resolve(LoadFiltered, DeliverablesMessage.Filtered({ artifacts: [pageA, textB, older], next: null, key: listKey('', '', '') }))
        .childEmit(SelectField, 'deliverables-thread', SelectFieldEvents.Changed({ value: 'thread-b' }))
        .resolve(deliverablesUrl.writing, undefined)
        .expectExact(LoadFiltered.make({ thread: 'thread-b', kind: '', query: '', key: listKey('thread-b', '', '') }))
        .resolve(LoadFiltered, DeliverablesMessage.Filtered({ artifacts: [textB, older], next: null, key: listKey('thread-b', '', '') }))
        .expect(Locator.attr('data-artifact'))
        .toHaveCount(2)
        // Name filter through the search field.
        .type(Locator.attr('data-deliverables-search'), 'trace')
        .resolve(deliverablesUrl.writing, undefined)
        .expectExact(LoadFiltered.make({ thread: 'thread-b', kind: '', query: 'trace', key: listKey('thread-b', '', 'trace') }))
        .resolve(LoadFiltered, DeliverablesMessage.Filtered({ artifacts: [textB], next: null, key: listKey('thread-b', '', 'trace') }))
        .expect(Locator.attr('data-artifact'))
        .toHaveCount(1)
      two
        .resolve(deliverablesUrl.reading, deliverablesUrl.defaults)
        .resolve(LoadDeliverables, loaded([textB], [source(textB)], 'thread-b'))
        .expect(Locator.attr('data-artifact'))
        .toHaveCount(1)
        .expect(Locator.attr('data-deliverables-filters'))
        .toExist()
      // A search that matches nothing keeps the search field and its Clear filters action.
      const none = yield* HtmlScene.make(DeliverablesNoDeps, {})
      none
        .resolve(deliverablesUrl.reading, deliverablesUrl.defaults)
        .resolve(LoadDeliverables, loaded([textB], [source(textB)], ''))
        .type(Locator.attr('data-deliverables-search'), 'nomatch')
        .resolve(deliverablesUrl.writing, undefined)
        .expectExact(LoadFiltered.make({ thread: '', kind: '', query: 'nomatch', key: listKey('', '', 'nomatch') }))
        .resolve(LoadFiltered, DeliverablesMessage.Filtered({ artifacts: [], next: null, key: listKey('', '', 'nomatch') }))
        .expect(Locator.attr('data-deliverables-search'))
        .toExist()
        .expect(Locator.text('Nothing matches'))
        .toExist()
        .click(HtmlLocator.role('button', { name: 'Clear filters' }))
        .resolve(deliverablesUrl.writing, undefined)
        .expectExact(LoadFiltered.make({ thread: '', kind: '', query: '', key: listKey('', '', '') }))
        .resolve(LoadFiltered, DeliverablesMessage.Filtered({ artifacts: [textB], next: null, key: listKey('', '', '') }))
        .expect(Locator.attr('data-artifact'))
        .toHaveCount(1)
      // A link that names kind, thread and query asks the server for those filtered rows.
      const linked = yield* HtmlScene.make(DeliverablesNoDeps, {})
      linked
        .resolve(deliverablesUrl.reading, { ...deliverablesUrl.defaults, kind: 'file', thread: 'thread-b', q: 'trace' })
        .resolve(LoadDeliverables, loaded([pageA, textB], [], ''))
        .expectExact(LoadFiltered.make({ thread: 'thread-b', kind: 'file', query: 'trace', key: listKey('thread-b', 'file', 'trace') }))
        .resolve(LoadFiltered, DeliverablesMessage.Filtered({ artifacts: [textB], next: null, key: listKey('thread-b', 'file', 'trace') }))
        .expect(Locator.attr('data-artifact'))
        .toHaveCount(1)
        .expect(Locator.attr('data-artifact', textB.id))
        .toExist()
    }),
  )

  it.effect('scene: a deep link opens past page one, and a failed preview says so with Retry inside the lightbox', () =>
    Effect.gen(function* () {
      const deep = artifact('deep', 'thread-a', { createdAt: day(4, 10), mediaType: 'text/markdown', name: 'deep.md' })
      const other = artifact('other', 'thread-a', { createdAt: day(5, 10), mediaType: 'text/plain', name: 'note.txt' })
      const s = yield* HtmlScene.make(DeliverablesNoDeps, {})
      s.resolve(deliverablesUrl.reading, { ...deliverablesUrl.defaults, open: deep.id })
        .resolve(LoadDeliverables, loaded([other], [source(deep), source(other)], 'thread-a', 'cursor-2'))
        .expectExact(LoadPreview.make({ id: deep.id }))
        .resolve(LoadPreview, DeliverablesMessage.LoadedPreview({ preview: preview(deep, 'markdown', '# Deep note') }))
        .expect(Locator.attr('data-deliverables-lightbox'))
        .toHaveAttribute('data-deliverables-lightbox', deep.id)
        .expect(Locator.text('Deep note'))
        .toExist()
        .resolve(deliverablesUrl.writing, undefined)
        .click(Locator.attr('data-deliverables-close'))
        .resolve(deliverablesUrl.writing, undefined)
        .expect(Locator.attr('data-deliverables-lightbox'))
        .toHaveAttribute('data-deliverables-lightbox', '')
        .click(Locator.attr('data-deliverable-open', other.id))
        .resolve(deliverablesUrl.writing, undefined)
        .expectExact(LoadPreview.make({ id: other.id }))
        .resolve(LoadPreview, DeliverablesMessage.PreviewFailed({ id: other.id, message: 'ArtifactNotFound: the bytes are gone' }))
        .expect(Locator.attr('data-deliverables-preview-error'))
        .toExist()
        .expect(Locator.text('ArtifactNotFound: the bytes are gone'))
        .toExist()
        .click(Locator.inside(Locator.attr('data-deliverables-preview-error'), HtmlLocator.role('button', { name: 'Retry' })))
        .expectExact(LoadPreview.make({ id: other.id }))
      // A deep link whose artifact cannot be read says so inside the lightbox and offers Retry.
      const missing = yield* HtmlScene.make(DeliverablesNoDeps, {})
      missing
        .resolve(deliverablesUrl.reading, { ...deliverablesUrl.defaults, open: 'sha256:missing' })
        .resolve(LoadDeliverables, loaded([other], [source(other)]))
        .expectExact(LoadPreview.make({ id: 'sha256:missing' }))
        .resolve(LoadPreview, DeliverablesMessage.PreviewFailed({ id: 'sha256:missing', message: 'ArtifactNotFound: missing' }))
        .expect(Locator.attr('data-deliverables-lightbox'))
        .toHaveAttribute('data-deliverables-lightbox', 'sha256:missing')
        .expect(Locator.attr('data-deliverables-preview-error'))
        .toExist()
        .expect(Locator.text('ArtifactNotFound: missing'))
        .toExist()
    }),
  )

  it.effect('scene: a poll update merges into the loaded pages and keeps the open deep-lightbox item', () =>
    Effect.gen(function* () {
      const newest = artifact('newest', 'thread-a', { createdAt: day(5, 11), mediaType: 'text/plain', name: 'newest.txt' })
      const page2 = artifact('page2', 'thread-a', { createdAt: day(4, 11), mediaType: 'text/plain', name: 'page2.txt' })
      const s = yield* HtmlScene.make(DeliverablesNoDeps, {})
      s.resolve(deliverablesUrl.reading, deliverablesUrl.defaults)
        .resolve(LoadDeliverables, loaded([newest], [source(newest), source(page2)], 'thread-a', 'cursor-2'))
        .click(Locator.attr('data-deliverables-more'))
        .expectExact(LoadPage.make({ thread: 'thread-a', kind: '', query: '', cursor: 'cursor-2', key: listKey('thread-a', '', '') }))
        .resolve(LoadPage, DeliverablesMessage.PageLoaded({ artifacts: [page2], next: null, key: listKey('thread-a', '', '') }))
        .click(Locator.attr('data-deliverable-open', page2.id))
        .resolve(deliverablesUrl.writing, undefined)
        .expectExact(LoadPreview.make({ id: page2.id }))
        .resolve(LoadPreview, DeliverablesMessage.LoadedPreview({ preview: preview(page2, 'text', 'page two') }))
        .subscription(
          Subscription.keyOf('deliverables', ['thread-a', '', '', '']),
          DeliverablesMessage.Reloaded({
            thread: 'thread-a',
            artifacts: [newest],
            sources: sourcesOf([source(newest), source(page2)]),
            next: 'cursor-3',
            totalBytes: 900,
          }),
        )
        // The older loaded page stays and the open preview is not moved.
        .expect(Locator.attr('data-artifact', page2.id))
        .toExist()
        .expect(Locator.attr('data-deliverables-lightbox'))
        .toHaveAttribute('data-deliverables-lightbox', page2.id)
        .expect(Locator.attr('data-deliverables-preview-text'))
        .toHaveText('page two')
    }),
  )

  it.effect('scene: the panel offers no write: no put, no delete, no prune', () =>
    Effect.gen(function* () {
      const row = artifact('row', 'thread-a', { createdAt: day(5, 11) })
      const s = yield* HtmlScene.make(DeliverablesNoDeps, {})
      s.resolve(deliverablesUrl.reading, deliverablesUrl.defaults)
        .resolve(LoadDeliverables, loaded([row], [source(row)]))
        .expect(Locator.attr('data-deliverable-remove'))
        .toBeAbsent()
        .expect(Locator.attr('data-deliverable-put'))
        .toBeAbsent()
        .expect(Locator.attr('data-deliverables-prune'))
        .toBeAbsent()
        .expect(HtmlLocator.role('button', { name: /delete|remove|prune/i }))
        .toBeAbsent()
        .expect(Locator.attr('data-deliverable-open', row.id))
        .toExist()
    }),
  )
})
