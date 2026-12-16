import { Subscription, UiSchema } from '@effect/ui'
import { Html, HtmlCommand } from '@effect/ui/html'
import { MenuTrigger } from '@effect/ui-kit'
import { Menu } from '@notrecode/web-plugin/menu'
import { Schema, Stream } from 'effect'
import { classes, popupHeight } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { segmented } from '../design/segmented.ts'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { PaletteCommand, pageCommandId } from '@notrecode/web-plugin/palette-command'
import { type SettingsOrigin as Origin, SettingsOrigin } from '../url-state.ts'
import { SettingsSectionsFacts, settingsSectionsFacts } from './settings-sections-facts.ts'

/**
 * Settings' section list as an Effect UI island (DSH's settings shell): the All / notrecode / Plugins switch with its
 * counts, one vertical tablist grouped under headings with an icon per row, and on a phone the Back over a pushed
 * panel. The shell keeps the state its commands and the address bar act on, draws the search and the shown section
 * (`settings-sections-facts.ts`); this reports every choice up and moves the focus between its own rows. The panel lives
 * outside the island, so `@effect/ui-kit`'s Tabs, which draws its panels, does not fit.
 */

export const SettingsSectionsMessage = UiSchema.TaggedEnum({
  Received: { facts: SettingsSectionsFacts },
  ChoseOrigin: { origin: SettingsOrigin },
  Moved: { value: Schema.String },
  Chose: { value: Schema.String },
  BackPressed: {},
  FocusMoved: {},
  /** A row was pressed with a mouse or pen: the layout drags it over its drop targets, and a drop opens its panel there. */
  PressedRow: { kind: Schema.String, section: Schema.String, title: Schema.String, x: Schema.Number, y: Schema.Number },
  /** A row's ⋯ was pressed (or its row got the context-menu key): its menu opens, or closes when it was open. */
  MenuToggled: { value: Schema.String },
  /** Escape with the menu open: the menu closes, the dialog stays, and the focus goes back to its ⋯. */
  MenuDismissed: { value: Schema.String },
  /** Move to folder…: the menu lists the rail's folders. */
  FoldersShown: {},
  MenuClosed: {},
  /** A menu item: one of the page's typed commands. */
  Ran: { command: PaletteCommand },
  Opened: { kind: Schema.String, section: Schema.String, title: Schema.String, docked: Schema.Boolean },
  Closed: { panel: Schema.String },
  /** Words typed in the list's own filter: only the sections whose name holds them stay; `''` shows every section. */
  Filtered: { value: Schema.String },
})

/** What the list asks the shell. */
export const SettingsSectionsEvents = UiSchema.TaggedEnum({
  ChoseOrigin: { origin: SettingsOrigin },
  Focused: { value: Schema.String },
  Opened: { value: Schema.String, push: Schema.Boolean },
  Back: {},
  Ran: { command: PaletteCommand },
  /** The layout's `layout.open` and `layout.close`, as the page's tools run them: a panel opened (on the left rail when `docked`) or closed. */
  OpenedPanel: { kind: Schema.String, section: Schema.String, title: Schema.String, docked: Schema.Boolean },
  ClosedPanel: { panel: Schema.String },
  /** A row pressed: the shell starts the layout's own press, so a drop opens the section where it lands. */
  PressedSource: { kind: Schema.String, section: Schema.String, title: Schema.String, x: Schema.Number, y: Schema.Number },
})

const SettingsSectionsModel = Schema.Struct({
  facts: SettingsSectionsFacts,
  /**
   * The section the shell's list showed and the plugin whose views its `Open …` row offers, as the last draw learned them
   * (`asked`): kept here so its own draws keep offering the right plugin, across a search too. `null` until a draw learns
   * one; a draw that learned none keeps the last.
   */
  shown: Schema.NullOr(Schema.Struct({ section: Schema.String, plugin: Schema.String })),
  /** The row whose ⋯ menu is open (`''`: none), and whether it lists the folders. */
  menu: Schema.String,
  folders: Schema.Boolean,
  /** The row whose ⋯ opened the menu last: the kit hands the focus back to that ⋯ as the menu closes. */
  trigger: Schema.String,
  /** Back was pressed: the next draw without the push puts the focus back on the row that opened the panel. */
  returning: Schema.Boolean,
  /** The list's own filter (VS Code's and Linear's settings): the column's state, not a settings search. */
  filter: Schema.String,
})

const sectionRef = (value: string) => Html.ref(`SettingsSection-${value}`, 'button')

const moreRef = (value: string) => Html.ref(`SettingsMore-${value}`, 'button')

/** The focused row after an arrow, Home or End: the list wraps, as a vertical tablist does. */
const targetIndex = (length: number, index: number, key: string): number => {
  if (key === 'ArrowDown') return (index + 1) % length
  if (key === 'ArrowUp') return (index - 1 + length) % length
  if (key === 'Home') return 0
  if (key === 'End') return length - 1
  return index
}

const styles = {
  // The All / notrecode / Plugins switch stays at the column's top; only the sections under it scroll (owner round 13).
  nav: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1.5,
    flex: '1 1 auto',
    minHeight: 0,
    overflow: 'hidden',
  }),
  // A small field at the column's top (DSH's 28 px controls), its icon inside; 44 px on a phone.
  filterBox: css.class({ position: 'relative', display: 'flex', alignItems: 'center', flex: '0 0 auto' }),
  filterIcon: css.class({ position: 'absolute', left: '8px', width: '14px', height: '14px', color: 'fg-subtle', pointerEvents: 'none' }),
  filter: css.class({
    boxSizing: 'border-box',
    width: '100%',
    minHeight: '28px',
    paddingLeft: 3,
    paddingRight: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    _placeholder: { color: 'fg-subtle' },
    _focusVisible: { borderColor: 'accent', outline: 'none' },
    phone: { minHeight: '44px', fontSize: 'base' },
  }),
  scroll: css.class({ flex: '1 1 auto', minHeight: 0, overflowY: 'auto', overscrollBehavior: 'contain', phone: { paddingBottom: 2 } }),
  empty: css.class({ margin: 0, paddingInline: 1.5, color: 'fg-subtle', fontSize: 'sm' }),
  // DSH's settings column: 16 px above each heading, 2 px between its rows.
  tablist: css.class({ display: 'flex', flexDirection: 'column', gap: 2 }),
  group: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25 }),
  groupTitle: css.class({ margin: 0, paddingInline: 1.5, paddingBottom: 0.5, color: 'fg-muted', fontSize: 'xs', fontWeight: 'medium' }),
  // A 32 px row, its words at the small size, 8 px between the glyph and the words (DSH's `navCell`).
  section: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    width: '100%',
    minHeight: '32px',
    paddingLeft: 1.5,
    paddingRight: 1,
    borderWidth: 0,
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    '&[aria-selected="true"]': { backgroundColor: 'bg-active', fontWeight: 'medium' },
    phone: { minHeight: '44px', fontSize: 'md' },
  }),
  rowIcon: css.class({ flex: 'none', width: '16px', height: '16px' }),
  rowLabel: css.class({ flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  kept: css.class({ flex: 'none', width: '12px', height: '12px', color: 'fg-subtle' }),
  opens: css.class({ flex: 'none', width: '14px', height: '14px', color: 'fg-muted', transform: 'rotate(-45deg)' }),
  // A row and its ⋯: the ⋯ shows while the row is hovered, holds the focus or has its menu open; a phone always shows it.
  row: css.class({
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
    '& > [data-settings-section]': { paddingRight: 4 },
    _hover: { '& > [data-settings-more]': { opacity: 1 } },
    '&:focus-within > [data-settings-more], &[data-menu-open="true"] > [data-settings-more]': { opacity: 1 },
  }),
  more: css.class({
    position: 'absolute',
    right: '4px',
    top: '50%',
    transform: 'translateY(-50%)',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '28px',
    height: '28px',
    padding: 0,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    cursor: 'pointer',
    opacity: 0,
    _hover: { backgroundColor: 'bg-active', color: 'fg' },
    phone: { opacity: 1, width: '44px', height: '44px', right: '0px' },
  }),
  // The kit's positioner draws the popup in the top layer, so the list's scroll box neither grows nor clips it (PP2).
  menuPositioner: css.class({ margin: 0, padding: 0, border: 0, backgroundColor: 'transparent', overflow: 'visible', outline: 'none' }),
  menu: css.class({
    display: 'flex',
    flexDirection: 'column',
    minWidth: '200px',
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
  menuItem: css.class({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 1,
    minHeight: '32px',
    paddingInline: 1,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    textAlign: 'left',
    cursor: 'pointer',
    outline: 'none',
    '&[data-highlighted]': { backgroundColor: 'bg-hover' },
    phone: { minHeight: '44px' },
  }),
  menuRule: css.class({ height: '1px', marginBlock: 0.5, backgroundColor: 'border' }),
  phoneHead: css.class({ display: 'flex', flex: '0 0 auto', alignItems: 'center', gap: 1 }),
  back: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    minHeight: '44px',
    minWidth: '44px',
    paddingInline: 1,
    borderWidth: 0,
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'md',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
  }),
  backIcon: css.class({ transform: 'rotate(180deg)' }),
  phoneTitle: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 'md', fontWeight: 'semibold' }),
}

/**
 * Each heading's identity tone on its rows' glyphs (DSH's settings column: one tone per group, never a state colour), from
 * the six identity slots the Agents directory uses.
 */
const toneOf = {
  general: css.class({ color: 'agent-1' }),
  models: css.class({ color: 'agent-4' }),
  data: css.class({ color: 'agent-6' }),
  advanced: css.class({ color: 'agent-3' }),
  plugins: css.class({ color: 'agent-2' }),
} satisfies Record<SettingsSectionsFacts['groups'][number]['category'], string>

/** The section and plugin a draw asked the shell's list to keep (`SettingsSectionsFacts.asked`), or `null` when none did. */
const askedShown = (asked: SettingsSectionsFacts['asked']) => {
  const pair = asked.find(([, tag]) => tag === 'SectionAsked')
  const message: unknown = pair?.[0]
  if (typeof message !== 'object' || message === null) return null
  const section = 'section' in message ? message.section : undefined
  const plugin = 'plugin' in message ? message.plugin : undefined
  return typeof section === 'string' && typeof plugin === 'string' ? { section, plugin } : null
}

const SettingsSectionsDef = Html.component({
  name: 'SettingsSections',
  model: SettingsSectionsModel,
  message: SettingsSectionsMessage,
  events: SettingsSectionsEvents,
})

type FactsSection = SettingsSectionsFacts['groups'][number]['sections'][number]

/** The rail view showing a row: its own `settings-section` panel, or the kind the row opens; `undefined` when not kept. */
const keptOf = (facts: SettingsSectionsFacts, section: FactsSection) =>
  facts.rail.find(entry => (section.opens === '' ? entry.kind === 'settings-section' && entry.section === section.value : entry.kind === section.opens))

const run = (name: string, input: Schema.Json) => SettingsSectionsMessage.Ran({ command: { id: pageCommandId(name), input } })

/** A row's press: its section here, or the page it opens in the layout. */
const choose = (section: FactsSection) =>
  section.opens === ''
    ? SettingsSectionsMessage.Chose({ value: section.value })
    : SettingsSectionsMessage.Opened({ kind: section.opens, section: section.value, title: section.label, docked: false })

/** The page's id for a row's ⋯, which the shared menu anchors to while that row's menu is open. */
const moreId = (section: FactsSection) => `settings-more-${section.index}`

const menuId = 'settings-section-menu'

/** One entry of a row's menu: what it says, the page's typed command it runs, and whether it opens a further list. */
interface MenuEntry {
  readonly value: string
  readonly label: string
  readonly message: typeof SettingsSectionsMessage.Type
  readonly more?: boolean
}

/**
 * A row's ⋯ menu as DSH's settings column has it, each item one of the page's typed commands: Keep in sidebar opens the
 * section on its own on the left rail (`layout.open`; Remove from sidebar closes it), Move to folder… and Remove from
 * folder are the rail's `page.rail.folder.*`.
 */
const menuEntries = (model: typeof SettingsSectionsModel.Type, section: FactsSection): ReadonlyArray<MenuEntry> => {
  const rail = keptOf(model.facts, section)
  const kept = rail?.panel ?? ''
  const folder = rail?.folder ?? ''
  if (model.folders)
    return [
      ...model.facts.folders
        .filter(each => each.id !== folder)
        .map(each => ({
          value: `folder:${each.id}`,
          label: each.name === '' ? each.id : each.name,
          message: run('rail.folder.add', { panel: kept, onto: each.id }),
        })),
      { value: 'new-folder', label: 'New folder', message: run('rail.folder.create', { panels: [kept] }) },
    ]
  if (kept === '')
    return [
      {
        value: 'keep',
        label: 'Keep in sidebar',
        message: SettingsSectionsMessage.Opened({ kind: section.opens, section: section.value, title: section.label, docked: true }),
      },
    ]
  return [
    { value: 'unkeep', label: 'Remove from sidebar', message: SettingsSectionsMessage.Closed({ panel: kept }) },
    { value: 'move', label: 'Move to folder…', message: SettingsSectionsMessage.FoldersShown(), more: true },
    ...(folder === '' ? [] : [{ value: 'remove-folder', label: 'Remove from folder', message: run('rail.folder.remove', { panel: kept }) }]),
  ]
}

/**
 * The rows share one `@effect/ui-kit` Menu, anchored to the ⋯ of the row whose menu is open (the thread list's row menu
 * does the same): the kit places it in the top layer, flips it above when the window leaves no room below, moves the
 * focus into it and back to the ⋯, and closes it on Escape or a press outside.
 */
const menuView = SettingsSectionsDef.fragment((h, model: typeof SettingsSectionsModel.Type, sections: ReadonlyArray<FactsSection>) => {
  const section = sections.find(each => each.value === model.menu)
  const trigger = sections.find(each => each.value === model.trigger)
  const entries = section === undefined ? [] : menuEntries(model, section)
  return Menu(h, {
    key: 'settings-section-menu',
    props: {
      open: section !== undefined,
      id: menuId,
      triggerId: trigger === undefined ? null : moreId(trigger),
      items: entries.map(entry => ({ value: entry.value, label: entry.label })),
      side: 'bottom',
      align: 'end',
    },
    onEmit: {
      Picked: ({ value }) => entries.find(entry => entry.value === value)?.message,
      Highlighted: () => undefined,
      RequestedQuery: () => undefined,
      Settled: () => undefined,
      RequestedOpen: () => undefined,
      // A pick closes the menu through its own message; Move to folder… keeps it open on the folders.
      RequestedClose: ({ reason }) => (reason === 'item-press' ? undefined : SettingsSectionsMessage.MenuClosed()),
    },
    view: menu =>
      menu.positioner(h.div.class(styles.menuPositioner)).children(
        menu
          .popup(h.div.class(classes(styles.menu, popupHeight)))
          .attr('aria-label', section === undefined ? 'Section actions' : `${section.label} actions`)
          .attr('data-settings-menu', section?.value ?? '')
          .children(
            ...entries.flatMap(entry => [
              ...(entry.value === 'remove-folder' ? [menu.separator(h.div.class(styles.menuRule))] : []),
              menu
                .item({ element: h.div, value: entry.value })
                .class(styles.menuItem)
                .attr('data-settings-menu-item', entry.value)
                .children(entry.label, entry.more === true && h.span.class(iconMasks.chevron).attr('aria-hidden', 'true')),
            ]),
          ),
      ),
  })
})

export const SettingsSections = SettingsSectionsDef.make({
  init: $ => $.set({ facts: settingsSectionsFacts.current(), shown: null, returning: false, menu: '', folders: false, trigger: '', filter: '' }),
  subscriptions: () => [Subscription.make('facts', settingsSectionsFacts.changes.pipe(Stream.map(facts => SettingsSectionsMessage.Received({ facts }))))],
  update: {
    Received: ($, { facts }) => {
      // The section the shell's list showed and the plugin whose views its `Open …` row offers travel with the draw that
      // learned them (`SettingsSectionsFacts.asked`): the list keeps them, so its next draw (and the row that draw shows,
      // a search's included) already knows the plugin. A draw that learned nothing keeps the last (`shown` is nullable, and
      // a bare `evolve({ facts })` would wipe it).
      const learned = facts.asked.some(([, tag]) => tag === 'SectionAsked')
      const next = $.evolve({ facts, shown: learned ? (askedShown(facts.asked) ?? $.model.shown) : $.model.shown })
      if (!$.model.returning || facts.pushed || facts.focused === '') return next
      return next.evolve({ returning: false }).run(HtmlCommand.focus(sectionRef(facts.focused), () => SettingsSectionsMessage.FocusMoved()))
    },
    ChoseOrigin: ($, { origin }) => $.emit(SettingsSectionsEvents.ChoseOrigin({ origin })),
    PressedRow: ($, row) => $.emit(SettingsSectionsEvents.PressedSource(row)),
    Moved: ($, { value }) =>
      $.evolve({ facts: { ...$.model.facts, focused: value } })
        .run(HtmlCommand.focus(sectionRef(value), () => SettingsSectionsMessage.FocusMoved()))
        .emit(SettingsSectionsEvents.Focused({ value })),
    Chose: ($, { value }) => $.emit(SettingsSectionsEvents.Opened({ value, push: $.model.facts.phone })),
    BackPressed: $ => $.evolve({ returning: true }).emit(SettingsSectionsEvents.Back()),
    FocusMoved: $ => $,
    MenuToggled: ($, { value }) =>
      $.model.menu === value ? $.evolve({ menu: '', folders: false }) : $.evolve({ menu: value, folders: false, trigger: value }),
    // Escape on the row that opened the menu with the context-menu key: the menu closes, the dialog stays, the focus goes to its ⋯.
    MenuDismissed: ($, { value }) =>
      $.model.menu === value ? $.evolve({ menu: '', folders: false }).run(HtmlCommand.focus(moreRef(value), () => SettingsSectionsMessage.FocusMoved())) : $,
    FoldersShown: $ => $.evolve({ folders: true }),
    MenuClosed: $ => $.evolve({ menu: '', folders: false }),
    Ran: ($, { command }) => $.evolve({ menu: '', folders: false }).emit(SettingsSectionsEvents.Ran({ command })),
    Opened: ($, opened) => $.evolve({ menu: '', folders: false }).emit(SettingsSectionsEvents.OpenedPanel(opened)),
    Closed: ($, { panel }) => $.evolve({ menu: '', folders: false }).emit(SettingsSectionsEvents.ClosedPanel({ panel })),
    Filtered: ($, { value }) => $.evolve({ filter: value }),
  },
  view: (h, model) => {
    const facts = model.facts
    if (facts.phone && facts.pushed)
      return h.div.class(styles.phoneHead).children(
        h.button
          .attr('id', 'settings-section-back')
          .attr('type', 'button')
          .class(styles.back)
          .on('click', () => SettingsSectionsMessage.BackPressed())
          .children(h.span.class(classes(iconMasks.chevron, styles.backIcon)).attr('aria-hidden', 'true'), 'Back'),
        h.span.class(styles.phoneTitle).children(facts.activeLabel === '' ? 'Settings' : facts.activeLabel),
      )
    const words = facts.phone ? '' : model.filter.trim().toLowerCase()
    const groups = facts.groups.flatMap(group => {
      const sections = words === '' ? group.sections : group.sections.filter(section => section.label.toLowerCase().includes(words))
      return sections.length === 0 ? [] : [{ ...group, sections }]
    })
    const flat = groups.flatMap(group => group.sections)
    const originButton = (origin: Origin, label: string, count: number) =>
      h.button
        .key(origin)
        .attr('type', 'button')
        .attr('id', `settings-origin-${origin}`)
        .attr('aria-pressed', String(facts.origin === origin))
        .class(segmented.segment)
        .on('click', () => SettingsSectionsMessage.ChoseOrigin({ origin }))
        .children(label, h.span.class(segmented.count).children(String(count)))
    return h.div.class(styles.nav).children(
      h.div
        .attr('role', 'group')
        .attr('aria-label', 'Which sections')
        .class(segmented.track)
        .children(
          originButton('all', 'All', facts.counts.all),
          originButton('harness', 'NOTREcode', facts.counts.harness),
          originButton('plugins', 'Plugins', facts.counts.plugins),
        ),
      // A phone has one search, above this list (VS Code's settings search): it narrows the sections by their names and
      // by the settings they hold, so a second field over the list would only repeat it.
      !facts.phone &&
        h.label.class(styles.filterBox).children(
          h.span.class(classes(iconMasks.search, styles.filterIcon)).attr('aria-hidden', 'true'),
          h.input
            .attr('id', 'settings-sections-filter')
            .attr('type', 'search')
            .attr('aria-label', 'Filter sections')
            .attr('placeholder', 'Filter sections')
            .attr('autocomplete', 'off')
            .attr('spellcheck', 'false')
            .class(styles.filter)
            .value(model.filter)
            .on('input', ({ value }) => SettingsSectionsMessage.Filtered({ value }))
            .on('keydown', ({ key }) => (key === 'Escape' && model.filter !== '' ? SettingsSectionsMessage.Filtered({ value: '' }) : undefined)),
        ),
      // Modified with nothing modified is not a search that missed: it says nothing differs (dogfood 2026-12-04 #16).
      flat.length === 0 &&
        h.p
          .attr('id', 'settings-sections-empty')
          .class(styles.empty)
          .children(facts.modified && facts.query.trim() === '' && words === '' ? 'Nothing differs from the defaults.' : 'No section matches.'),
      h.div
        .key('settings-sections-scroll')
        .class(styles.scroll)
        .children(
          h.div
            .attr('role', 'tablist')
            .attr('aria-label', 'Settings sections')
            .attr('aria-orientation', 'vertical')
            .class(styles.tablist)
            .children(
              ...groups.map(group =>
                h.div
                  .key(group.title)
                  .attr('role', 'presentation')
                  .class(styles.group)
                  .attr('data-settings-group', group.title)
                  .children(
                    h.h3.class(styles.groupTitle).attr('aria-hidden', 'true').children(group.title),
                    ...group.sections.map(section => {
                      const shown = section.value === facts.selected
                      const tab = h.button
                        .ref(sectionRef(section.value))
                        .attr('id', `settings-section-${section.index}`)
                        .attr('role', 'tab')
                        .attr('type', 'button')
                        .attr('aria-selected', String(shown))
                        .attr('tabindex', section.value === facts.focused ? '0' : '-1')
                        .attr('aria-controls', shown ? 'settings-section-panel' : undefined)
                        .attr('data-settings-section', section.value)
                        .class(styles.section)
                        .on('click', () => choose(section))
                        .on('pointerdown', pointer =>
                          pointer.button === 0 && pointer.pointerType !== 'touch'
                            ? SettingsSectionsMessage.PressedRow({
                                kind: section.opens === '' ? 'settings-section' : section.opens,
                                section: section.value,
                                title: section.label,
                                x: pointer.x,
                                y: pointer.y,
                              })
                            : undefined,
                        )
                        .on(
                          'keydown',
                          ({ key }) => {
                            if (key === 'Enter' || key === ' ') return choose(section)
                            if (key === 'ContextMenu') return SettingsSectionsMessage.MenuToggled({ value: section.value })
                            // Escape closes this row's menu and leaves the dialog, as Escape with the menu's focus does.
                            if (key === 'Escape' && model.menu === section.value) return SettingsSectionsMessage.MenuDismissed({ value: section.value })
                            // The position among the rows on show: the filter may have left some out.
                            const at = flat.findIndex(each => each.value === section.value)
                            const target = targetIndex(flat.length, at, key)
                            const next = flat[target]
                            return target === at || next === undefined ? undefined : SettingsSectionsMessage.Moved({ value: next.value })
                          },
                          { preventDefault: true },
                        )
                        .children(
                          h.span.class(classes(section.icon, styles.rowIcon, toneOf[group.category])).attr('aria-hidden', 'true'),
                          h.span.class(styles.rowLabel).children(section.label),
                          keptOf(facts, section) !== undefined &&
                            h.span.class(classes(iconMasks.pin, styles.kept)).attr('data-tip', 'In the sidebar').attr('aria-hidden', 'true'),
                          // DSH's ↗: the row opens its page in the layout, not a section here.
                          section.opens !== '' &&
                            h.span.class(classes(iconMasks.arrowRight, styles.opens)).attr('data-settings-opens', section.opens).attr('aria-hidden', 'true'),
                        )
                      const open = model.menu === section.value
                      return h.div
                        .key(section.value)
                        .attr('role', 'presentation')
                        .class(styles.row)
                        .attr('data-menu-open', String(open))
                        .children(
                          tab,
                          // DSH's row ⋯ (Keep in sidebar, Move to folder…, Remove from folder); the context-menu key on the row opens it too.
                          MenuTrigger(h, {
                            element: h.button
                              .ref(moreRef(section.value))
                              .attr('type', 'button')
                              .attr('id', moreId(section))
                              .attr('tabindex', '-1')
                              .attr('aria-label', `More for ${section.label}`)
                              .attr('data-settings-more', section.value)
                              // The kit's final-focus mark: the trigger loses its open state as the menu closes, so the ⋯
                              // that opened it says where the focus goes back.
                              .attr('data-final-focus', model.trigger === section.value ? menuId : undefined)
                              .class(styles.more),
                            props: { open, popupId: menuId },
                            onPress: SettingsSectionsMessage.MenuToggled({ value: section.value }),
                          }).children(h.span.class(iconMasks.dots).attr('aria-hidden', 'true')),
                        )
                    }),
                  ),
              ),
            ),
        ),
      menuView(h, model, flat),
    )
  },
})
