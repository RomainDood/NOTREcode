import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { Menu } from '@notrecode/web-plugin/menu'
import { ActivityEntry, activityList, KindReport } from '../contracts.ts'
import { Clock, Effect, Schema, Stream } from 'effect'
import { panelClasses, panelIcons, PanelParts } from '@notrecode/web-plugin/panel'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { describeError } from '@notrecode/web-plugin/errors'
import { KernelClient } from '@notrecode/web-plugin/client'
import { PanelUrl } from '@notrecode/web-plugin/url-state'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { headerChip } from '@notrecode/web-plugin/header-chip'

/**
 * The Activity panel (`plans/activity-log.md`): one newest-first timeline over `activity.list` — runs, guard decisions,
 * traces, background failures, trigger fires, plugin generations and server sessions — with the kinds the caller may
 * not read or the installation could not read reported beside the rows, never as an empty list. One row per entry; a tap
 * opens its detail and the command that digs in. An Effect UI island (`effect-ui/island.ts`): it reads through the page's
 * connection and the shell gives it a palette row and a panel kind (`effect-ui/islands.ts`). Every filter lives on this
 * instance's model, so two Activity panels never share one (AGENTS writing-plugins rule 7).
 */

/** What the panel asks the timeline for unless a filter says otherwise. */
const pageSize = 100

/** An input field present only when this panel's filter names it: the operation takes no explicit `undefined`. */
const optional = <Key extends keyof Schema.Schema.Type<typeof activityList.input>>(
  key: Key,
  value: Schema.Schema.Type<typeof activityList.input>[Key] | undefined,
) => (value === undefined ? {} : { [key]: value })

/** The windows of lookback: the trigger says the short label, the menu the long one; `''` asks for everything kept. */
const sinceWindows = [
  { value: '', label: 'All', long: 'All time' },
  { value: '30m', label: '30m', long: 'Last 30 minutes' },
  { value: '2h', label: '2h', long: 'Last 2 hours' },
  { value: '7d', label: '7d', long: 'Last 7 days' },
] as const

/** The minimum levels: `''` keeps info, warn drops info, error keeps only errors. */
const levels = [
  { value: '', label: 'All', long: 'Every level' },
  { value: 'warn', label: 'Warn', long: 'Warnings and errors' },
  { value: 'error', label: 'Error', long: 'Errors only' },
] as const

/**
 * The filter menus: a wide pane draws one per filter (Linear's filter bar, Vercel's log filters), a narrow one a single
 * `all` menu holding the three (Linear's narrow "Filter" button). Their items share one value space, `since:<window>`,
 * `level:<level>`, `kind:<kind>`, so a pick means the same in either.
 */
type FilterMenu = 'since' | 'level' | 'kinds' | 'all'
const wideMenus: ReadonlyArray<FilterMenu> = ['since', 'level', 'kinds']
const menuId = (menu: FilterMenu) => `activity-filter-${menu}`

/**
 * The panel's own URL state (`p.activity.<panel>.since`, `.level`, `.kinds`, `.entry`): the window its chips name, the
 * level, the kinds it asks for and the entry it has open, so a link, a reload and Back land on the same view, and two
 * panels keep their own.
 */
export const activityUrl = PanelUrl.make({
  plugin: 'activity',
  fields: { since: Schema.String, level: Schema.String, kinds: PanelUrl.list, entry: Schema.String },
  defaults: { since: '', level: '', kinds: [], entry: '' },
})

export const ActivityMessage = UiSchema.TaggedEnum({
  /** The timeline and the kinds' states, with when the read answered (epoch ms): what Today and Yesterday mean. */
  Loaded: { entries: Schema.Array(ActivityEntry), kinds: Schema.Array(KindReport), now: Schema.Number },
  ClickedSince: { since: Schema.String },
  ClickedLevel: { level: Schema.String },
  ToggledKind: { kind: Schema.String },
  ClickedClear: {},
  /** A filter menu asked to open (`since`, `level`, `kinds`, `all`), or to close. */
  OpenedMenu: { menu: Schema.String },
  ClosedMenu: {},
  ClickedEntry: { id: Schema.String },
  ClickedRetry: {},
  /** A kind no enabled plugin records: open the plugins, where its owner is turned on. */
  ClickedPlugins: {},
  /** The panel opened, or the address bar moved (Back or Forward): these filters and this open entry are the ones it names now. */
  FilteredByUrl: { since: Schema.String, level: Schema.String, kinds: Schema.Array(Schema.String), entry: Schema.String },
  Failed: { message: Schema.String },
})

/** The minimum level the chips name, or `undefined` for "info and up": the operation takes those two words only. */
const minimumLevel = (level: string): 'warn' | 'error' | undefined => (level === 'warn' ? 'warn' : level === 'error' ? 'error' : undefined)

/** `activity.list`: the merged timeline, narrowed by this panel's one window, level and kind set. */
export class LoadActivity extends Command.Service<LoadActivity>()('activity-island/LoadActivity', {
  args: { since: Schema.String, level: Schema.String, kinds: Schema.Array(Schema.String) },
  success: ActivityMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ since, level, kinds }: { readonly since: string; readonly level: string; readonly kinds: ReadonlyArray<string> }) =>
        client
          .invoke(activityList, {
            limit: pageSize,
            ...optional('since', since === '' ? undefined : since),
            ...optional('level', minimumLevel(level)),
            ...optional('kinds', kinds.length === 0 ? undefined : [...kinds]),
          })
          .pipe(
            Effect.zip(Clock.currentTimeMillis),
            Effect.match({
              onSuccess: ([result, now]) => ActivityMessage.Loaded({ entries: result.entries, kinds: result.kinds, now }),
              onFailure: error => ActivityMessage.Failed({ message: describeError(error) }),
            }),
          )
    }),
  )
}

const styles = {
  /** The whole row is the tap target: 44 px on a phone, and the keyboard reaches it as one button. */
  rowButton: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1.5,
    width: '100%',
    minHeight: '44px',
    paddingBlock: 0.75,
    paddingInline: 1,
    borderWidth: 0,
    borderStyle: 'none',
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg',
    fontFamily: 'sans',
    textAlign: 'left',
    cursor: 'pointer',
    overflowWrap: 'anywhere',
    _hover: { backgroundColor: 'bg-hover' },
    '&[aria-expanded="true"]': { backgroundColor: 'bg-hover' },
    _focusVisible: { outlineOffset: '-2px' },
  }),
  // DSH's Activity feed: flat rows under a quiet day heading, no box around them.
  list: css.class({ margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column' }),
  days: css.class({ display: 'flex', flexDirection: 'column', gap: 2 }),
  day: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25 }),
  dayLabel: css.class({ margin: 0, paddingInline: 1, fontSize: 'xs', fontWeight: 'medium', color: 'fg-subtle' }),
  at: css.class({ color: 'fg-subtle', fontFamily: 'mono', fontSize: 'xs', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap', flexShrink: 0 }),
  title: css.class({ flex: '1 1 auto', minWidth: '0px', fontSize: 'sm' }),
  // One drawn kind per width: the badge on a wide pane, a dot in the level's tone on a narrow one or a phone.
  badge: css.class({ flexShrink: 0, paneNarrow: { display: 'none' }, phone: { display: 'none' } }),
  dot: css.class({
    display: 'none',
    flex: 'none',
    width: '8px',
    height: '8px',
    borderRadius: 'round',
    paneNarrow: { display: 'inline-block' },
    phone: { display: 'inline-block' },
  }),
  // One tone class per level and no default on the dot: two atomic background classes would race on stylesheet order.
  dotInfo: css.class({ backgroundColor: 'fg-subtle' }),
  dotWarning: css.class({ backgroundColor: 'warning' }),
  dotDanger: css.class({ backgroundColor: 'danger' }),
  detail: css.class({ margin: 0, paddingInline: 1, paddingTop: 0.5, paddingBottom: 1, color: 'fg-muted', fontSize: 'sm', overflowWrap: 'anywhere' }),
  inspect: css.class({
    display: 'block',
    margin: 0,
    marginInline: 1,
    marginBottom: 1.25,
    paddingBlock: 0.75,
    paddingInline: 1,
    backgroundColor: 'bg-code',
    borderRadius: 'md',
    fontFamily: 'mono',
    fontSize: 'xs',
    overflowWrap: 'anywhere',
  }),
  reports: css.class({ margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 0.5 }),
  // A quiet notice (GitHub's flash, Linear's inline banner without the colour): a hairline box, muted words, its action at the end.
  report: css.class({
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 1,
    paddingBlock: 0.75,
    paddingInline: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    color: 'fg-muted',
    fontSize: 'sm',
  }),
  reportText: css.class({ flex: '1 1 240px', minWidth: 0, overflowWrap: 'anywhere' }),
  // One drawn filter row per width: three menus on a wide pane, one Filter menu on a narrow one or a phone.
  wideFilters: css.class({ display: 'contents', paneNarrow: { display: 'none' }, phone: { display: 'none' } }),
  narrowFilters: css.class({ display: 'none', paneNarrow: { display: 'contents' }, phone: { display: 'contents' } }),
  menuHead: css.class({ paddingInline: 1.25, paddingTop: 0.75, paddingBottom: 0.25, color: 'fg-subtle', fontSize: 'xs', fontWeight: 'medium' }),
  choiceLabel: css.class({ flex: '1 1 auto', minWidth: 0 }),
  choiceCount: css.class({ color: 'fg-subtle', fontSize: 'xs', fontVariantNumeric: 'tabular-nums' }),
  check: css.class({ display: 'inline-flex', justifyContent: 'center', flex: 'none', width: '14px', color: 'fg-muted' }),
  activeCount: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    minWidth: '16px',
    height: '16px',
    paddingInline: 0.5,
    borderRadius: 'sm',
    backgroundColor: 'bg-active',
    color: 'fg',
    fontSize: 'xs',
    fontVariantNumeric: 'tabular-nums',
  }),
}

const ActivityModel = Schema.Struct({
  entries: Schema.Array(ActivityEntry),
  /** What each requested kind answered: `ok`, `unavailable`, `failed` or `withheld`, with its message. */
  kinds: Schema.Array(KindReport),
  /** Every kind this installation fans out over, from the first unfiltered read: the chips never shrink to the filter. */
  catalog: Schema.Array(Schema.String),
  /** `''` (everything the kinds keep), `30m`, `2h` or `7d`. */
  since: Schema.String,
  /** `''` (info and up), `warn` or `error`. */
  level: Schema.String,
  /** The kinds the panel asks for; empty asks for every configured kind. */
  kindsFilter: Schema.Array(Schema.String),
  /** The entry whose detail is open; `''` when every row is collapsed. */
  expanded: Schema.String,
  /** When the last read answered (epoch ms): the day headings name Today and Yesterday against it. */
  now: Schema.Number,
  /** The filter menu that is open (`since`, `level`, `kinds`, `all`); `''` when none is. */
  menu: Schema.String,
  error: Schema.String,
})

type ActivityModel = typeof ActivityModel.Type
type ActivityRow = typeof ActivityEntry.Type
type KindRow = typeof KindReport.Type

const ActivityDef = Html.component({ name: 'Activity', model: ActivityModel, message: ActivityMessage, events: IslandEvents })

/** `2026-11-26 18:02` in UTC: the same moment in every reader's browser, short enough for a phone's one line. */
const moment = (at: number): string => new Date(at).toISOString().slice(0, 16).replace('T', ' ')

/** `18:02` in UTC: a row under its day heading needs the time only. */
const clock = (at: number): string => new Date(at).toISOString().slice(11, 16)

/** The UTC day a moment falls on, `2026-11-26`: what rows group under. */
const dayOf = (at: number): string => new Date(at).toISOString().slice(0, 10)

const dayFormat = new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })

/** A day heading: Today, Yesterday, else the date with its weekday (`Tue, Nov 14, 2023`). */
const dayLabel = (day: string, now: number): string =>
  day === dayOf(now) ? 'Today' : day === dayOf(now - 86_400_000) ? 'Yesterday' : dayFormat.format(new Date(`${day}T00:00:00Z`))

const toggle = (values: ReadonlyArray<string>, value: string): ReadonlyArray<string> =>
  values.includes(value) ? values.filter(each => each !== value) : [...values, value]

/** What the kinds trigger says: every kind, the one or two picked, or how many. */
const kindsLabel = (kinds: ReadonlyArray<string>): string => (kinds.length === 0 ? 'All' : kinds.length <= 2 ? kinds.join(', ') : `${kinds.length} kinds`)

const labelOf = (options: ReadonlyArray<{ readonly value: string; readonly label: string }>, value: string): string =>
  options.find(option => option.value === value)?.label ?? value

/** How many of the three filters narrow the timeline: the narrow Filter button's count. */
const activeFilters = (model: ActivityModel): number => [model.since !== '', model.level !== '', model.kindsFilter.length > 0].filter(Boolean).length

/** A menu item's value back to the message it stands for; `undefined` for a value no menu draws. */
const pickedFilter = (value: string): typeof ActivityMessage.Type | undefined => {
  const [group, ...rest] = value.split(':')
  const choice = rest.join(':')
  if (group === 'since') return ActivityMessage.ClickedSince({ since: choice })
  if (group === 'level') return ActivityMessage.ClickedLevel({ level: choice })
  if (group === 'kind') return ActivityMessage.ToggledKind({ kind: choice })
  return undefined
}

/** What a kind this read could not count says in its place, in words rather than its state. */
const unreadKind = { withheld: 'hidden', unavailable: 'not recorded', failed: 'failed' } as const

/** The count beside each kind, as this read reported it; nothing for a kind this read did not ask for. */
const kindCount = (model: ActivityModel, kind: string): string | undefined => {
  const report = model.kinds.find(each => each.kind === kind)
  if (report === undefined) return undefined
  return report.state === 'ok' ? String(report.count) : unreadKind[report.state]
}

const menuItems = (model: ActivityModel, menu: FilterMenu) =>
  (menu === 'all' ? wideMenus : [menu]).flatMap(group =>
    group === 'since'
      ? sinceWindows.map(window => ({ value: `since:${window.value}`, label: window.long }))
      : group === 'level'
        ? levels.map(level => ({ value: `level:${level.value}`, label: level.long }))
        : model.catalog.map(kind => ({ value: `kind:${kind}`, label: kind })),
  )

/**
 * One filter menu (ui-kit `Menu`): its trigger names the filter and its choice, its popup the choices with a check on
 * the current ones. The wide row's window and level menus close on a pick; the kinds menu and the narrow `all` menu stay
 * open, so several choices take one visit.
 */
const filterMenu = ActivityDef.fragment((h, model: ActivityModel, menu: FilterMenu) => {
  const groups = menu === 'all' ? wideMenus : [menu]
  const closeOnPick = menu === 'since' || menu === 'level'
  const active = activeFilters(model)
  return Menu(h, {
    key: menuId(menu),
    props: { open: model.menu === menu, id: menuId(menu), items: menuItems(model, menu), side: 'bottom', align: 'start' },
    onEmit: {
      RequestedOpen: () => ActivityMessage.OpenedMenu({ menu }),
      RequestedClose: () => ActivityMessage.ClosedMenu(),
      Picked: ({ value }) => pickedFilter(value),
      Highlighted: () => undefined,
      RequestedQuery: () => undefined,
      Settled: () => undefined,
    },
    view: parts => {
      const radio = (value: string, attribute: string, choice: string, label: string) => {
        const indicator = parts.radioItemIndicator({ element: h.span.class(styles.check), value })
        return parts
          .radioItem({ element: h.div, value, closeOnClick: closeOnPick })
          .attr(attribute, choice)
          .class(headerChip.entry)
          .children(h.span.class(styles.choiceLabel).children(label), indicator === undefined ? h.span.class(styles.check) : indicator.children('✓'))
      }
      const section = (group: FilterMenu) => {
        const head = h.div.class(styles.menuHead).children(filterTitles[group])
        if (group === 'since')
          return parts
            .radioGroup({ element: h.div, value: `since:${model.since}` })
            .children(head, ...sinceWindows.map(window => radio(`since:${window.value}`, 'data-filter-since', window.value, window.long)))
        if (group === 'level')
          return parts
            .radioGroup({ element: h.div, value: `level:${model.level}` })
            .children(head, ...levels.map(level => radio(`level:${level.value}`, 'data-filter-level', level.value, level.long)))
        return h.div.children(
          head,
          ...model.catalog.map(kind => {
            const value = `kind:${kind}`
            const checked = model.kindsFilter.includes(kind)
            const indicator = parts.checkboxItemIndicator({ element: h.span.class(styles.check), value })
            const count = kindCount(model, kind)
            return parts
              .checkboxItem({ element: h.div, value, checked })
              .attr('data-filter-kind', kind)
              .class(headerChip.entry)
              .children(
                h.span.class(styles.choiceLabel).children(kind),
                count !== undefined && h.span.attr('data-filter-count', '').class(styles.choiceCount).children(count),
                indicator === undefined ? h.span.class(styles.check) : indicator.children('✓'),
              )
          }),
        )
      }
      const triggerBody =
        menu === 'all'
          ? [h.span.class(headerChip.strong).children('Filter'), active === 0 ? null : h.span.class(styles.activeCount).children(String(active))]
          : [h.span.class(headerChip.muted).children(filterTitles[menu]), h.span.class(headerChip.strong).children(triggerValue(model, menu))]
      return h.span.children(
        parts
          .trigger({ element: h.button.attr('id', `${menuId(menu)}-trigger`) })
          .attr('data-filter-menu', menu)
          .attr(menu === 'all' ? 'data-filter-active' : 'data-filter-value', menu === 'all' ? String(active) : triggerValue(model, menu))
          .class(headerChip.outlined)
          .children(...triggerBody, h.span.class(headerChip.chevron).attr('aria-hidden', 'true')),
        parts.positioner(h.div.class(headerChip.positioner)).children(
          parts
            .popup(h.div.class(headerChip.popup))
            .attr('aria-label', menu === 'all' ? 'Filters' : `${filterTitles[menu]} filter`)
            .children(...groups.map(section)),
        ),
      )
    },
  })
})

const filterTitles = { since: 'Since', level: 'Level', kinds: 'Kinds', all: 'Filter' } as const satisfies Record<FilterMenu, string>

const triggerValue = (model: ActivityModel, menu: FilterMenu): string =>
  menu === 'since' ? labelOf(sinceWindows, model.since) : menu === 'level' ? labelOf(levels, model.level) : kindsLabel(model.kindsFilter)

/**
 * Consecutive entries that say the same thing (one kind, one level, one title): one row with their count, and every
 * entry's id, newest first. The ids are what makes a link to one entry of the fold resolve: an entry folded into a row
 * keeps naming it, even once newer ones arrive in front.
 */
interface ActivityRun {
  readonly row: ActivityRow
  readonly ids: ReadonlyArray<string>
}

const runs = (entries: ReadonlyArray<ActivityRow>): ReadonlyArray<ActivityRun> =>
  entries.reduce<Array<ActivityRun>>((grouped, row) => {
    const last = grouped.at(-1)
    if (
      last !== undefined &&
      last.row.kind === row.kind &&
      last.row.level === row.level &&
      last.row.title === row.title &&
      dayOf(last.row.at) === dayOf(row.at)
    ) {
      grouped[grouped.length - 1] = { row: last.row, ids: [...last.ids, row.id] }
      return grouped
    }
    grouped.push({ row, ids: [row.id] })
    return grouped
  }, [])

/** The runs under the UTC day they happened on, newest day first: the entries already come newest first. */
const byDay = (entries: ReadonlyArray<ActivityRow>): ReadonlyArray<{ readonly day: string; readonly runs: ReadonlyArray<ActivityRun> }> =>
  runs(entries).reduce<Array<{ day: string; runs: Array<ActivityRun> }>>((days, run) => {
    const day = dayOf(run.row.at)
    const last = days.at(-1)
    if (last !== undefined && last.day === day) last.runs.push(run)
    else days.push({ day, runs: [run] })
    return days
  }, [])

/**
 * One row: the time, the kind and the title, and how many times in a row it happened; a tap opens the newest one's
 * detail. A folded row answers to the entry the address bar names when it is one of them, so reloading a link that names
 * an older entry of the fold opens the row that holds it instead of nothing.
 */
const entryRow = ActivityDef.fragment((h, model: ActivityModel, run: ActivityRun) => {
  const row = run.row
  const named = run.ids.includes(model.expanded) ? model.expanded : ''
  const names = named === '' ? row.id : named
  const open = named !== ''
  return h.li
    .key(names)
    .attr('data-activity', row.id)
    .attr('data-activity-level', row.level)
    .children(
      Button(h, { props: { type: 'button' }, onPress: ActivityMessage.ClickedEntry({ id: open ? '' : row.id }) })
        .attr('data-activity-toggle', names)
        .attr('aria-expanded', String(open))
        .class(styles.rowButton)
        .children(
          h.span
            .attr('data-activity-at', '')
            .attr('data-tip', `${moment(row.at)} UTC`)
            .class(styles.at)
            .children(clock(row.at)),
          h.span
            .attr('data-activity-dot', '')
            .attr('data-tip', row.kind)
            .attr('aria-label', row.kind)
            .attr('role', 'img')
            .class(styles.dot, row.level === 'error' ? styles.dotDanger : row.level === 'warn' ? styles.dotWarning : styles.dotInfo),
          h.span
            .attr('data-activity-kind', row.kind)
            .class(styles.badge, row.level === 'error' ? panelClasses.chipDanger : row.level === 'warn' ? panelClasses.chipWarning : panelClasses.chip)
            .children(row.kind),
          h.span.attr('data-activity-title', '').class(styles.title).children(row.title),
          run.ids.length !== 1 && h.span.attr('data-activity-repeat', String(run.ids.length)).class(panelClasses.chip).children(`×${run.ids.length}`),
        ),
      ...(open
        ? [
            ...(row.detail === null ? [] : [h.p.attr('data-activity-detail', '').class(styles.detail).children(row.detail)]),
            ...(row.inspect === null ? [] : [h.code.attr('data-activity-inspect', '').class(styles.inspect).children(row.inspect)]),
          ]
        : []),
    )
})

const capitalized = (word: string): string => `${word.slice(0, 1).toUpperCase()}${word.slice(1)}`

/**
 * What a kind that is not `ok` says, in a person's words. An unavailable kind's server message names a config key, so
 * the panel says what is missing and offers the Plugins section instead; a failed or withheld kind's message is the
 * recovery its owner wrote.
 */
const reportText = (report: KindRow): string => {
  const kind = `${capitalized(report.kind)} activity`
  if (report.state === 'unavailable') return `${kind} is not recorded: no enabled plugin records it.`
  const said = report.state === 'withheld' ? `${kind} is hidden from you.` : `${kind} could not be read.`
  return report.message === null ? said : `${said} ${report.message}`
}

/** A kind that could not be read, or that the caller may not read: one quiet notice with its message, always drawn. */
const kindReport = ActivityDef.fragment((h, report: KindRow) =>
  h.li
    .key(report.kind)
    .attr('data-kind-report', report.kind)
    .attr('data-kind-state', report.state)
    .attr('role', 'note')
    .class(styles.report)
    .children(
      h.span.attr('data-kind-text', '').class(styles.reportText).children(reportText(report)),
      report.state === 'unavailable' &&
        Button(h, { props: { type: 'button' }, onPress: ActivityMessage.ClickedPlugins() })
          .attr('data-kind-action', report.kind)
          .class(buttonClasses.secondarySm)
          .children('Plugins'),
    ),
)

/** The filter row: one menu per filter on a wide pane, one Filter menu on a narrow one, and Clear once any is set. */
const filterBar = ActivityDef.fragment((h, model: ActivityModel) =>
  h.div
    .attr('data-activity-filters', '')
    .class(panelClasses.toolbar)
    .children(
      h.div.class(styles.wideFilters).children(...wideMenus.map(menu => filterMenu(h, model, menu))),
      h.div.class(styles.narrowFilters).children(filterMenu(h, model, 'all')),
      activeFilters(model) !== 0 &&
        Button(h, { props: { type: 'button' }, onPress: ActivityMessage.ClickedClear() })
          .attr('data-filter-clear', '')
          .class(buttonClasses.ghostSm)
          .children('Clear'),
    ),
)

const load = (model: ActivityModel) => LoadActivity.make({ since: model.since, level: model.level, kinds: [...model.kindsFilter] })

export const ActivityNoDeps = ActivityDef.make({
  // A link names the window, the level, the kinds and the open entry: the panel reads exactly those, then asks.
  init: $ =>
    $.set({ entries: [], kinds: [], catalog: [], since: '', level: '', kindsFilter: [], expanded: '', menu: '', now: 0, error: '' }).run(
      activityUrl.load(values => ActivityMessage.FilteredByUrl(values)),
    ),
  update: {
    // A filter change asks again from this instance's own model: the answer carries the kinds' states for it.
    Loaded: ($, { entries, kinds, now }) =>
      $.evolve({ entries, kinds, now, error: '', catalog: $.model.kindsFilter.length === 0 ? kinds.map(kind => kind.kind) : $.model.catalog }),
    ClickedSince: ($, { since }) => $.evolve({ since, expanded: '', error: '' }).run(activityUrl.save({ since }), load({ ...$.model, since })),
    ClickedLevel: ($, { level }) => $.evolve({ level, expanded: '', error: '' }).run(activityUrl.save({ level }), load({ ...$.model, level })),
    ToggledKind: ($, { kind }) => {
      const kindsFilter = toggle($.model.kindsFilter, kind)
      return $.evolve({ kindsFilter: [...kindsFilter], expanded: '', error: '' }).run(
        activityUrl.save({ kinds: kindsFilter }),
        load({ ...$.model, kindsFilter }),
      )
    },
    ClickedClear: $ =>
      $.evolve({ since: '', level: '', kindsFilter: [], expanded: '', error: '' }).run(
        activityUrl.save({ since: '', level: '', kinds: [] }),
        load({ ...$.model, since: '', level: '', kindsFilter: [] }),
      ),
    OpenedMenu: ($, { menu }) => $.evolve({ menu }),
    ClosedMenu: $ => $.evolve({ menu: '' }),
    ClickedEntry: ($, { id }) => $.evolve({ expanded: id }).run(activityUrl.save({ entry: id })),
    ClickedRetry: $ => $.evolve({ error: '' }).run(load($.model)),
    ClickedPlugins: $ => $.emit(IslandEvents.RunCommand({ command: 'settings.section', input: { section: 'plugin:plugins' } })),
    FilteredByUrl: ($, { since, level, kinds, entry }) => {
      const kindsFilter = [...kinds]
      return $.evolve({ since, level, kindsFilter, expanded: entry, error: '' }).run(load({ ...$.model, since, level, kindsFilter }))
    },
    Failed: ($, { message }) => $.evolve({ error: message }),
  },
  subscriptions: () => [
    // The chips and the open entry are what a link carries, so Back and Forward are those choices again.
    Subscription.make('activityUrl', activityUrl.changes.pipe(Stream.map(values => ActivityMessage.FilteredByUrl(values)))),
  ],
  view: (h, model) =>
    h.section
      .attr('id', 'activity-panel')
      .attr('data-panel-page', '')
      .class(panelClasses.page)
      .children(
        PanelParts.header(h, { title: 'Activity', subtitle: 'Runs, decisions, traces and failures across this installation, newest first.' }),
        model.error === '' ? h.p.attr('id', 'activity-error') : PanelParts.error(h, { message: model.error, id: 'activity-error' }),
        model.error !== '' || model.kinds.some(kind => kind.state === 'failed')
          ? Button(h, { props: { type: 'button' }, onPress: ActivityMessage.ClickedRetry() })
              .attr('id', 'activity-retry')
              .class(buttonClasses.secondarySm)
              .children('Retry')
          : [],
        filterBar(h, model),
        // A kind that is unavailable, failed or withheld says so in one line: a reader never mistakes it for "nothing happened".
        model.kinds.some(kind => kind.state !== 'ok')
          ? h.ul
              .attr('data-kind-reports', '')
              .class(styles.reports)
              .children(...model.kinds.filter(kind => kind.state !== 'ok').map(kind => kindReport(h, kind)))
          : [],
        model.entries.length === 0
          ? // A failed read, or a kind that could not be read, knows nothing about the timeline: the alert or the kind line says
            // why, and no empty state claims there is none.
            model.error !== '' || model.kinds.some(kind => kind.state !== 'ok')
            ? []
            : h.div.attr('id', 'activity-empty').children(
                PanelParts.empty(h, {
                  icon: panelIcons.clock,
                  title: 'No activity in this window',
                  text: 'Widen the window, lower the level, or clear the kind filter.',
                }),
              )
          : h.div
              .attr('id', 'activity-list')
              .class(styles.days)
              .children(
                ...byDay(model.entries).map(group => {
                  const label = dayLabel(group.day, model.now)
                  return h.section
                    .key(group.day)
                    .attr('data-activity-day', label === 'Today' ? 'today' : group.day)
                    .attr('aria-label', label)
                    .class(styles.day)
                    .children(
                      h.h2.attr('data-activity-day-label', '').class(styles.dayLabel).children(label),
                      h.ul.class(styles.list).children(...group.runs.map(run => entryRow(h, model, run))),
                    )
                }),
              ),
      ),
})

/** What the panel tells the shell: the one upward event an island has (`effect-ui/island.ts`). */
export const ActivityEvents = IslandEvents

/** Activity on Effect UI: its one Command reads the timeline through the page's connection. */
export const Activity = ActivityNoDeps.pipe(Component.provide([LoadActivity.layer]))

export default { component: Activity, events: ActivityEvents } satisfies IslandModule
