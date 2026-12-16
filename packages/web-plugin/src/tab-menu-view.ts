import { Mount, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Menu, type MenuParts } from './menu.ts'
import { Array, Effect, Schema } from 'effect'
import { classes, truncate } from './design.ts'
import { css } from '@notrecode/design/css'
import { iconMasks, isMask } from './icons.ts'
import { PaletteCommand, pageCommandId } from './palette-command.ts'

/**
 * A tab's menu as drawn (DSH's, owner round 4): Pin tab and Edit title, a thread's Mention thread, Change status › and
 * Copy ›, then Close tab, Close other tabs, Close tabs to the right, and Layout ›, each with its icon. Every entry runs a
 * typed page command (`page.tab.*`, `page.thread.*`): the palette, WebMCP and a test run the same ones without a mouse.
 *
 * A main-area tab also offers Add to left sidebar and Add to right sidebar before Close: the same `page.tab.layout`
 * `toLeft` / `toRight` that Layout › and the panel's own Move to … menu run, so the panel lands in that rail's dock (as a
 * stacked panel when the rail already holds one) without a submenu in the way.
 * A tab that is not a thread offers what applies to any tab: Pin, Close… and Layout; a sidebar's rail item drops Pin and
 * Close… (it is not a tab) and adds Collapse, Hide from rail and Organize rail…
 *
 * DSH's "Show plugin in thread panel" and "Show in thread panel" are not here: notrecode has no thread side panel to show
 * a plugin or a thread in (a thread tab is the thread panel); Layout › moves a tab into a sidebar instead.
 *
 * A child of the shell root and a chunk of its own, loaded with the first menu a person opens, so ui-kit's Menu and its
 * modal machinery stay out of the entry (`test/bundle-budget.test.ts`).
 */

/** What the menu needs to know of its tab, read by the shell (`tab-menu.ts`). */
const TabFacts = Schema.Struct({
  panel: Schema.String,
  /** The element the menu hangs from: the tab, or the thread's ⋯ in its top bar. */
  anchor: Schema.String,
  /** The thread the tab shows; `''` for a tab that is not a thread (or the new-thread page). */
  threadId: Schema.String,
  pinned: Schema.Boolean,
  /** The title edits in place: a thread tab in a strip (a sidebar's rail shows a short label). */
  editable: Schema.Boolean,
  othersClosable: Schema.Boolean,
  rightClosable: Schema.Boolean,
  place: Schema.Literals(['main', 'floating', 'left', 'right']),
  maximized: Schema.Boolean,
  /** Its kind may open a second instance with its own state (Open another in a tab); a thread keeps one tab. */
  copiable: Schema.Boolean,
  /** Its panel is the one its dock shows, unfolded: only then does a rail icon offer Collapse (that dock folds). */
  shown: Schema.Boolean,
  /** The plugins' `tab` menu entries, filled from this tab (`pageMenuItems`), after its own Copy and before Close. */
  pluginEntries: Schema.Array(
    Schema.Struct({
      value: Schema.String,
      label: Schema.String,
      icon: Schema.UndefinedOr(Schema.String),
      group: Schema.String,
      command: Schema.String,
      input: Schema.Record(Schema.String, Schema.Json),
    }),
  ),
})
export type TabFacts = typeof TabFacts.Type

const TabMenuProps = Schema.Struct({
  facts: TabFacts,
  /** The open submenu's row value, `''` for none. */
  submenu: Schema.String,
  /** Opened from the thread's ⋯ in its header, with the header chips that did not fit (the `chips` slot). */
  header: Schema.Boolean,
})

const TabMenuEvents = UiSchema.TaggedEnum({ Ran: { command: PaletteCommand }, Closed: {}, ToggledSubmenu: { value: Schema.String } })
const TabMenuMessage = UiSchema.TaggedEnum({ Picked: { value: Schema.String }, Closed: {}, ToggledSubmenu: { value: Schema.String } })

/**
 * Tab and Shift+Tab inside the thread's ⋯: the header chips it carries are controls of their own, so the keys go round
 * them and back to the first entry, where the arrows take over (a kit menu closes on Tab, which left the chips to a
 * pointer). Listened for on the document before the kit's own listener, which skips a key already handled, and before
 * a chip's own key handler, which would otherwise take the key from the popup's. A menu with no chip closes on Tab.
 */
const TabKeys = Mount.make('TabMenuTabKeys', { args: {} }, (chipRow: HTMLElement) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const listener = (event: KeyboardEvent) => {
        const node = chipRow.closest<HTMLElement>('[data-tab-menu]')
        if (event.key !== 'Tab' || event.altKey || event.ctrlKey || event.metaKey || node === null || !node.contains(document.activeElement)) return
        const chips = [
          ...node.querySelectorAll<HTMLElement>('[data-tab-menu-chips] :is(button, a[href], input, [tabindex]):not([disabled], [tabindex="-1"])'),
        ].filter(element => element.getClientRects().length > 0)
        const entry = node.querySelector<HTMLElement>('[data-tab-menu-item]:not([data-disabled])')
        if (chips.length === 0 || entry === null) return
        event.preventDefault()
        const stops = [...chips, entry]
        const at = stops.findIndex(stop => stop === document.activeElement || stop.contains(document.activeElement))
        const from = at === -1 ? stops.length - 1 : at
        stops[(from + (event.shiftKey ? -1 : 1) + stops.length) % stops.length]?.focus({ focusVisible: true })
      }
      document.addEventListener('keydown', listener, true)
      return listener
    }),
    listener => Effect.sync(() => document.removeEventListener('keydown', listener, true)),
  ).pipe(Effect.andThen(Effect.never)),
)

interface Entry {
  readonly value: string
  readonly label: string
  readonly icon: keyof typeof iconMasks
  readonly disabled?: boolean
  /** A submenu's own row has entries. */
  readonly entries?: ReadonlyArray<Entry>
}

const statusEntries: ReadonlyArray<Entry> = [
  { value: 'mark:done', label: 'Mark done', icon: 'circleCheck' },
  { value: 'mark:undone', label: 'Mark not done', icon: 'circleCheck' },
  { value: 'mark:unread', label: 'Mark unread', icon: 'mail' },
  { value: 'mark:snooze-hour', label: 'Snooze for an hour', icon: 'clock' },
  { value: 'mark:snooze-tomorrow', label: 'Snooze until tomorrow 9:00', icon: 'clock' },
  { value: 'mark:wake', label: 'Wake now', icon: 'bell' },
]

const copyEntries: ReadonlyArray<Entry> = [
  { value: 'copy:id', label: 'Copy thread ID', icon: 'copy' },
  { value: 'copy:link', label: 'Copy thread link', icon: 'link' },
]

/** The Layout › entries the tab's group menu offers, for where the group is. */
const layoutEntries = (facts: TabFacts): ReadonlyArray<Entry> => {
  if (facts.place === 'left' || facts.place === 'right')
    return [
      { value: 'layout:toMain', label: 'Move to main area', icon: 'tab' },
      facts.place === 'left'
        ? { value: 'layout:toRight', label: 'Move to right sidebar', icon: 'panel' }
        : { value: 'layout:toLeft', label: 'Move to left sidebar', icon: 'panel' },
    ]
  const floating = facts.place === 'floating'
  return [
    { value: 'layout:splitRight', label: 'Split right', icon: 'panel' },
    { value: 'layout:splitDown', label: 'Split down', icon: 'panel' },
    floating ? { value: 'layout:dock', label: 'Dock', icon: 'tab' } : { value: 'layout:float', label: 'Float', icon: 'expand' },
    ...(floating ? [] : [{ value: 'layout:maximize', label: facts.maximized ? 'Restore' : 'Maximize', icon: 'expand' } satisfies Entry]),
    { value: 'layout:zen', label: 'Zen mode', icon: 'expand' },
    { value: 'layout:toLeft', label: 'Move to left sidebar', icon: 'panel' },
    { value: 'layout:toRight', label: 'Move to right sidebar', icon: 'panel' },
  ]
}

/** The tab is a sidebar's rail item. */
const rail = (facts: TabFacts): boolean => facts.place === 'left' || facts.place === 'right'

/**
 * What the menu offers for the tab, section by section (a separator between two). The thread's own ⋯ also offers Replay:
 * a phone's header has no room for its button beside the title (`thread-panel-part.ts`), so the ⋯ carries it.
 */
export const sectionsOf = (facts: TabFacts, header: boolean): ReadonlyArray<ReadonlyArray<Entry>> =>
  allSectionsOf(facts, header).filter(Array.isReadonlyArrayNonEmpty)

const allSectionsOf = (facts: TabFacts, header: boolean): ReadonlyArray<ReadonlyArray<Entry>> => [
  [
    // A rail icon is not a tab: no Pin tab or Close… rows bury its own (council 2026-12-13). One pin concept for a
    // thread: the same Pin thread / Unpin thread the thread list's row menu offers, both updating the list and its tab.
    ...(rail(facts)
      ? []
      : [
          {
            value: facts.pinned ? 'unpin' : 'pin',
            label: facts.threadId === '' ? (facts.pinned ? 'Unpin tab' : 'Pin tab') : facts.pinned ? 'Unpin thread' : 'Pin thread',
            icon: 'pin',
          } satisfies Entry,
        ]),
    ...(facts.editable ? [{ value: 'rename', label: facts.threadId === '' ? 'Rename' : 'Edit title', icon: 'pencil' } satisfies Entry] : []),
    // A browser's Duplicate tab, VS Code's split of one editor: the same view again, among the main area's tabs.
    ...(facts.copiable ? [{ value: 'layout:openCopy', label: 'Open another in a tab', icon: 'plus' } satisfies Entry] : []),
  ],
  ...(facts.threadId === ''
    ? []
    : [
        [
          { value: 'mention', label: 'Mention thread', icon: 'at' },
          { value: 'status', label: 'Change status', icon: 'circleCheck', entries: statusEntries },
          { value: 'copy', label: 'Copy', icon: 'copy', entries: copyEntries },
          ...(header ? [{ value: 'replay', label: 'Replay this thread', icon: 'clock' } satisfies Entry] : []),
        ] satisfies ReadonlyArray<Entry>,
      ]),
  ...(facts.pluginEntries.length === 0
    ? []
    : [
        facts.pluginEntries.map(
          entry => ({ value: entry.value, label: entry.label, icon: entry.icon !== undefined && isMask(entry.icon) ? entry.icon : 'command' }) satisfies Entry,
        ),
      ]),
  // A main-area tab may be added to either rail straight from its menu; a tab already in one, or floated, has no such row
  // (a floating group docks before it can join a rail). Layout › keeps the same two actions among the other moves.
  ...(facts.place === 'main'
    ? [
        [
          { value: 'sidebar:left', label: 'Add to left sidebar', icon: 'panel' },
          { value: 'sidebar:right', label: 'Add to right sidebar', icon: 'panel' },
        ] satisfies ReadonlyArray<Entry>,
      ]
    : []),
  ...(rail(facts)
    ? []
    : [
        [
          { value: 'close', label: 'Close tab', icon: 'close' },
          { value: 'close-others', label: 'Close other tabs', icon: 'close', disabled: !facts.othersClosable },
          { value: 'close-right', label: 'Close tabs to the right', icon: 'close', disabled: !facts.rightClosable },
        ] satisfies ReadonlyArray<Entry>,
      ]),
  // A rail icon's two moves are rows of their own: a two-row Layout › only adds a hover (council 2026-12-13).
  rail(facts) ? layoutEntries(facts) : [{ value: 'layout', label: 'Layout', icon: 'panel', entries: layoutEntries(facts) }],
  // A rail item's own (VS Code's activity bar menu). Collapse folds the dock, so only the open icon offers it, in a group
  // of its own: a quick press on it never lands on Hide from rail, which changes the rail itself (council 2026-12-13).
  ...(rail(facts) && facts.shown ? [[{ value: 'rail:collapse', label: 'Collapse sidebar', icon: 'collapse' }] satisfies ReadonlyArray<Entry>] : []),
  ...(rail(facts)
    ? [
        [
          { value: 'rail:hide', label: 'Hide from rail', icon: 'eyeOff' },
          { value: 'rail:organize', label: 'Organize rail…', icon: 'listChecks' },
        ] satisfies ReadonlyArray<Entry>,
      ]
    : []),
]

/** The page command an entry runs for the tab; a submenu's own row (`status`, `copy`, `layout`, no option) runs none. */
const commandOf = (facts: TabFacts, value: string): PaletteCommand | undefined => {
  const [verb = '', option = ''] = value.split(':')
  const tab = { panel: facts.panel }
  const thread = { threadId: facts.threadId }
  const run = (name: string, input: Schema.Json): PaletteCommand => ({ id: pageCommandId(name), input })
  switch (verb) {
    case 'pin':
    case 'unpin':
      return run('tab.pin', { ...tab, pinned: verb === 'pin' })
    case 'rename':
      return run('tab.rename', tab)
    case 'mention':
      return run('thread.mention', thread)
    case 'replay':
      return run('thread.replay', {})
    case 'close':
      return run('tab.close', tab)
    case 'close-others':
      return run('tab.closeothers', tab)
    case 'close-right':
      return run('tab.closeright', tab)
    case 'mark':
      return option === '' ? undefined : run('thread.mark', { ...thread, mark: option })
    case 'copy':
      return option === '' ? undefined : run('thread.copy', { ...thread, what: option })
    case 'layout':
      return option === '' ? undefined : run('tab.layout', { ...tab, action: option })
    case 'sidebar':
      return option === '' ? undefined : run('tab.layout', { ...tab, action: option === 'left' ? 'toLeft' : 'toRight' })
    case 'plugin': {
      const entry = facts.pluginEntries.find(each => each.value === value)
      return entry === undefined ? undefined : { id: entry.command, input: entry.input }
    }
    case 'rail': {
      const side = facts.place === 'right' ? 'right' : 'left'
      if (option === 'hide') return run('rail.hide', { panel: facts.panel, hidden: true })
      return option === 'collapse' ? run('sidebar.collapse', { side, collapsed: true }) : run('rail.organize', { side })
    }
    default:
      return undefined
  }
}

const styles = {
  // The menu floats in the top layer; until the kit has placed it (`--anchor-width` written) it sits at the viewport's
  // corner, so it stays see-through and lets presses pass until then (the thread list's row menu does the same).
  positioner: css.class({
    margin: 0,
    padding: 0,
    border: 0,
    backgroundColor: 'transparent',
    overflow: 'visible',
    zIndex: 30,
    '&:not([style*="--anchor-width"])': { opacity: 0, pointerEvents: 'none' },
  }),
  popup: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 'px',
    minWidth: '220px',
    padding: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    color: 'fg',
    boxShadow: 'popover',
    outline: 'none',
  }),
  entry: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1.25,
    minHeight: '32px',
    paddingInline: 1.25,
    borderRadius: 'md',
    fontSize: 'sm',
    cursor: 'pointer',
    userSelect: 'none',
    outline: 'none',
    '&[data-highlighted]': { backgroundColor: 'bg-hover' },
    '&[data-disabled]': { color: 'fg-subtle', cursor: 'default' },
    phone: { minHeight: '44px' },
  }),
  label: css.class({ flex: 1, minWidth: 0 }),
  separator: css.class({ height: '1px', marginBlock: 0.5, backgroundColor: 'border' }),
  // The header's folded chips as they draw in the bar, wrapped, over a separator; none folded draws nothing.
  chips: css.class({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 0.5,
    paddingBlock: 0.5,
    paddingInline: 0.5,
    marginBottom: 0.5,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    '&:not(:has(:is(button, a, p, li, [role])))': { display: 'none' },
  }),
}

const itemOf = (entry: Entry) =>
  entry.disabled === true ? { value: entry.value, label: entry.label, disabled: true } : { value: entry.value, label: entry.label }

const TabMenuDef = Html.component({
  name: 'TabMenu',
  props: TabMenuProps,
  model: Schema.Null,
  message: TabMenuMessage,
  events: TabMenuEvents,
  // The header chips the thread's ⋯ carries above its entries: drawn by the shell, the plugins' own islands.
  slots: ['chips'],
})

export const TabMenuView = TabMenuDef.make({
  init: () => null,
  update: {
    Picked: ($, { value }) => {
      const command = commandOf($.props.facts, value)
      return command === undefined ? $.model : $.emit(TabMenuEvents.Ran({ command }))
    },
    Closed: $ => $.emit(TabMenuEvents.Closed()),
    ToggledSubmenu: ($, { value }) => $.emit(TabMenuEvents.ToggledSubmenu({ value })),
  },
  view: h => {
    const props = h.props
    const events = {
      Picked: ({ value }: { readonly value: string }) => TabMenuMessage.Picked({ value }),
      Highlighted: () => undefined,
      RequestedQuery: () => undefined,
      Settled: () => undefined,
    }
    const body = (entry: Entry) => [
      h.span.class(iconMasks[entry.icon]).attr('aria-hidden', 'true'),
      h.span.class(classes(styles.label, truncate)).children(entry.label),
    ]
    const item = (menu: MenuParts, entry: Entry) =>
      menu
        .item({ element: h.div, value: entry.value })
        .class(styles.entry)
        .attr('data-tab-menu-item', entry.value)
        .children(...body(entry))
    const submenu = (menu: MenuParts, row: Entry, entries: ReadonlyArray<Entry>) =>
      Menu(h, {
        key: `tab-menu-${row.value}`,
        props: { open: props.submenu === row.value, items: entries.map(itemOf), parentItem: row.value },
        onEmit: {
          ...events,
          RequestedOpen: () => TabMenuMessage.ToggledSubmenu({ value: row.value }),
          RequestedClose: () => TabMenuMessage.ToggledSubmenu({ value: '' }),
        },
        view: (inner: MenuParts) =>
          h.div.children(
            menu
              .item({ element: inner.submenuTrigger(h.div), value: row.value })
              .class(styles.entry)
              .attr('data-tab-menu-item', row.value)
              .children(...body(row), h.span.class(iconMasks.chevron).attr('aria-hidden', 'true')),
            inner
              .positioner(h.div.class(styles.positioner))
              .children(inner.popup(h.div.class(styles.popup)).children(...entries.map(entry => item(inner, entry)))),
          ),
      })
    const row = (menu: MenuParts, entry: Entry) => (entry.entries === undefined ? item(menu, entry) : submenu(menu, entry, entry.entries))
    const sections = sectionsOf(props.facts, props.header)
    const anchor = props.facts.anchor
    const chipRow = h.div.class(styles.chips).attr('data-tab-menu-chips', '')
    return Menu(h, {
      key: 'tab-menu',
      // The shell gives the focus back itself (to the tab, or to what the entry opened, an edited title's field), so the
      // kit's own return would take it from that field.
      props: { open: true, id: 'tab-menu', triggerId: anchor, anchor, items: sections.flat().map(itemOf), side: 'bottom', align: 'start', finalFocus: false },
      // A press on an entry asks the menu to close before a submenu reports its pick: closing here would unmount the
      // menu and drop Copy › and Change status › picks. The pick's own command closes the menu (`RanTabMenu`).
      onEmit: {
        ...events,
        RequestedOpen: () => undefined,
        RequestedClose: ({ reason }) => (reason === 'item-press' ? undefined : TabMenuMessage.Closed()),
      },
      view: (menu: MenuParts) =>
        menu.positioner(h.div.class(styles.positioner)).children(
          menu
            .popup(h.div.class(styles.popup))
            .attr('aria-label', 'Tab actions')
            .attr('data-tab-menu', props.facts.panel)
            .children(
              (props.header ? chipRow.onMount(TabKeys({})) : chipRow).children(h.slots.chips),
              ...sections.flatMap((section, index) => [
                ...(index === 0 ? [] : [menu.separator(h.div.class(styles.separator))]),
                ...section.map(entry => row(menu, entry)),
              ]),
            ),
        ),
    })
  },
})
