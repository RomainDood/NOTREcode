import { PageCommands } from '@notrecode/runtime-contracts/page-commands'
import type { UiContribution } from '@notrecode/runtime-contracts/ui'
import { Schema } from 'effect'

/**
 * The thread parameter the Deliverables panel reads (`IslandParams`): the thread whose files it lists, so two panels of
 * two threads show their own deliverables, and no panel borrows another thread's.
 */
export const deliverablesThreadParam = 'threadId'

/**
 * The Deliverables panel (`VISION.md` line 118, "a view of deliverables"; `COMPARISON.md` "Rich artifacts"): the
 * store's files, or one thread's, as a day-grouped thumbnail grid with a real preview of images and Markdown, each
 * card's source conversation and message, URL filters and a lightbox with ← →. Its kind is declared next to the plugin
 * and its code is the island the page fetches from `@notrecode/artifacts/ui/deliverables` when a panel first draws it,
 * never with the page's first load.
 *
 * `multiple: true`: two panels keep their own loaded pages, filters and open lightbox.
 */
export const deliverablesPanel = {
  _tag: 'PanelKind',
  plugin: 'artifacts',
  id: 'deliverables',
  title: 'Deliverables',
  description: 'Files agents stored or a message attached, with a preview of each.',
  icon: 'package',
  multiple: true,
  source: { _tag: 'Island', module: '@notrecode/artifacts/ui/deliverables' },
} satisfies UiContribution

/**
 * The page and diagram card under each `artifacts.put` tool row: a stored HTML page in a sandboxed, no-network frame, a
 * Mermaid diagram through the diagrams plugin's `markdown.code:mermaid` item. The slot hands it the tool call as
 * `threadId` + `callId`; its code is the island the page fetches from `@notrecode/artifacts/ui/render-card`.
 */
export const renderCardSlot = {
  _tag: 'SlotItem',
  plugin: 'artifacts',
  slot: 'timeline.card:artifacts.put',
  id: 'artifacts.render-card',
  title: 'Page or diagram',
  source: { _tag: 'Island', module: '@notrecode/artifacts/ui/render-card' },
} satisfies UiContribution

/** The thread parameter the Media panel reads: the thread whose media it shows; empty for every thread. */
export const mediaThreadParam = 'threadId'

/**
 * The Media panel (owner round 43, `plugins/artifacts/README.md`): every picture, page card and file
 * a thread's messages carry or name, as Google Photos' day-grouped grid with Telegram's shared-media scope, opened from
 * the thread's ⋯ and the palette. `threadId` is filled from the focused thread; `page.artifacts.allmedia` opens it with
 * none, over every thread. Two panels keep their own filters, order and open item (`PanelUrl`, rule 7).
 */
export const mediaPanel = {
  _tag: 'PanelKind',
  plugin: 'artifacts',
  id: 'media',
  title: 'Media',
  description: 'Every picture, page and file sent in a thread, by day.',
  icon: 'image',
  multiple: true,
  params: [mediaThreadParam],
  keywords: 'gallery photos screenshots images pictures files',
  source: { _tag: 'Island', module: '@notrecode/artifacts/ui/media' },
} satisfies UiContribution

/** Media… on one thread: the thread's ⋯, a tab's menu, the palette and WebMCP all run it. */
export const mediaCommand = {
  _tag: 'PageCommand',
  plugin: 'artifacts',
  id: 'page.artifacts.media',
  title: 'Media…',
  description: 'Open the Media panel on one thread: every picture, page and file its messages carry or name, by day, with who sent each and in which turn.',
  input: PageCommands.input(Schema.Struct({ threadId: Schema.NonEmptyString })),
  authority: 'any',
  readOnly: true,
  run: { _tag: 'OpenPanel', kind: 'media', params: { threadId: '{input.threadId}' } },
} satisfies UiContribution

/** The Media panel over every thread the person may read. */
export const allMediaCommand = {
  _tag: 'PageCommand',
  plugin: 'artifacts',
  id: 'page.artifacts.allmedia',
  title: 'All media',
  description: 'Open the Media panel over every thread: every picture, page and file, by day, filterable by thread, sender and kind.',
  input: PageCommands.input(Schema.Struct({})),
  authority: 'any',
  readOnly: true,
  run: { _tag: 'OpenPanel', kind: 'media', params: { threadId: '' } },
  palette: [{ label: 'Open all media', icon: 'image', keywords: 'gallery photos screenshots images pictures files every thread', input: {} }],
} satisfies UiContribution

/** Media… as an entry of a thread tab's menu and the thread's ⋯ (a tab that is not a thread leaves it out). */
export const mediaMenuItem = {
  _tag: 'MenuItem',
  plugin: 'artifacts',
  id: 'media',
  menu: 'tab',
  title: 'Media…',
  icon: 'image',
  group: 'open',
  command: 'page.artifacts.media',
  input: { threadId: '{threadId}' },
} satisfies UiContribution
