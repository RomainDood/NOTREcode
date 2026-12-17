import { Component, Subscription } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { runsWatch } from '@notrecode/runs/contracts'
import { Effect, Stream } from 'effect'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { describeError } from '@notrecode/web-plugin/errors'
import { Link } from '@notrecode/web-plugin/link'
import { panelClasses, PanelParts } from '@notrecode/web-plugin/panel'
import {
  defaultFilters,
  LoadDashboard,
  LoadQuota,
  LoadRequests,
  LoadTools,
  openingSorts,
  ReadInstance,
  type RequestFilters,
  type UsageFilters,
  UsageMessage,
  type UsageModel,
  type UsageMsg,
  UsageShape,
  type UsageSortTable,
  type UsageSorts,
  type UsageTab,
  UsageUrl,
  usageUrl,
} from './usage-model.ts'
import { quotaColumns, requestsColumns, toolsColumns } from './usage-columns.ts'
import { overview } from './usage-overview.ts'
import { UsageSort } from './usage-sort.ts'
import { UsageTabs } from './usage-tabs.ts'

/**
 * Usage, the usage plugin's panel kind and Settings section (`ui-metadata.ts`), after dshfiles' Usage page (owner round
 * 28, `plugins/observability/README.md`): Overview, Quota, Requests and Tools under one filter bar whose range,
 * grain, group and purpose live in the URL. Every figure is one operation's answer (`usage.dashboard`,
 * `usage.requests`, `analytics.operations`, `accounts.list`); the view only lays them out.
 */

export { LoadDashboard, LoadQuota, LoadRequests, LoadTools, ReadInstance, UsageMessage, UsageUrl, usageUrl } from './usage-model.ts'

/** What the island tells the page: a thread row opens the thread, the empty state starts one (`RunCommand`). */
export const UsageEvents = IslandEvents

const UsageDef = Html.component({ name: 'Usage', model: UsageShape, message: UsageMessage, events: UsageEvents })

/** Whether this instance holds the thread titles its rows name: once read, a usage reload does not read them again. */
const hasTitles = (model: UsageModel) => Object.keys(model.titles).length > 0

/** The reads a tab needs for its filters; Quota reads the dashboard too, for each account's spend in the window. */
const loadsOf = (tab: UsageTab, filters: UsageFilters, requests: RequestFilters, withTitles = true) => {
  const dashboard = LoadDashboard.make({ key: UsageUrl.dashboardKey(filters), filters, withTitles })
  if (tab === 'overview') return [dashboard]
  if (tab === 'quota') return [LoadQuota.make({}), dashboard]
  if (tab === 'requests') return [LoadRequests.make({ key: UsageUrl.requestsKey(filters, requests, 0), filters, requests, offset: 0, withTitles })]
  return [LoadTools.make({ key: UsageUrl.toolsKey(filters), filters })]
}

/** The model's fields a change of tab or filters resets: the reads in flight are the ones `loadsOf` starts. */
const pending = (tab: UsageTab, filters: UsageFilters, requests: RequestFilters) => ({
  tab,
  filters,
  requestFilters: requests,
  dashboardKey: UsageUrl.dashboardKey(filters),
  dashboardLoading: tab === 'overview' || tab === 'quota',
  dashboardError: '',
  cache: null,
  requestsKey: UsageUrl.requestsKey(filters, requests, 0),
  requestsLoading: tab === 'requests',
  requestsError: '',
  toolsKey: UsageUrl.toolsKey(filters),
  toolsLoading: tab === 'tools',
  toolsError: '',
  quotaLoading: tab === 'quota',
  quotaError: '',
})

/** A new filter set: written to the URL; the fields to reset and the reads the tab on screen starts again. */
const refilter = (options: {
  readonly model: UsageModel
  readonly filters: UsageFilters
  readonly requests: RequestFilters
  readonly mode?: 'push' | 'replace'
}) => {
  // The write runs before the reads: an update's Commands start in order (PanelUrl.save).
  const save = UsageUrl.save({
    tab: options.model.tab,
    filters: options.filters,
    requests: options.requests,
    sorts: UsageUrl.sortsOf(options.model),
    mode: options.mode ?? 'push',
  })
  return {
    fields: pending(options.model.tab, options.filters, options.requests),
    loads: [save, ...loadsOf(options.model.tab, options.filters, options.requests, !hasTitles(options.model))],
  }
}

/** The model fields one table's order lives in. */
const sortFieldOf = { requests: 'requestsSort', tools: 'toolsSort', quota: 'quotaSort' } as const

/** The columns a table declares: every header and every order is read from the same list. */
const sortColumnsOf = (table: UsageSortTable) => (table === 'requests' ? requestsColumns : table === 'tools' ? toolsColumns : quotaColumns)

/** The three orders with `table`'s turned to `column`, in the shape the address bar carries them. */
const sortsAfter = (
  model: UsageModel,
  options: { readonly table: UsageSortTable; readonly sort: { readonly column: string; readonly direction: 'asc' | 'desc' } },
): UsageSorts => {
  const sorts = UsageUrl.sortsOf(model)
  if (options.table === 'requests') return { ...sorts, requests: options.sort }
  if (options.table === 'tools') return { ...sorts, tools: options.sort }
  return { ...sorts, quota: options.sort }
}

const tabLabels = { overview: 'Overview', quota: 'Quota', requests: 'Requests', tools: 'Tools' } as const satisfies Readonly<Record<UsageTab, string>>

const styles = {
  /** The page is a query container: a narrow dock draws the phone layout of the charts at any viewport width. */
  root: css.class({ containerType: 'inline-size', containerName: 'usage' }),
  tabs: css.class({
    display: 'flex',
    gap: 0.5,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    overflowX: 'auto',
  }),
  tab: css.class({
    minHeight: '36px',
    paddingInline: 1.25,
    // The selected tab's underline sits on the row's hairline, not under it.
    $raw: { marginBottom: '-1px' },
    borderWidth: 0,
    borderBottomWidth: '2px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'transparent',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'sm',
    fontWeight: 'medium',
    cursor: 'pointer',
    whiteSpace: 'nowrap',
    _hover: { color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
    '&[aria-selected="true"]': { borderBottomColor: 'accent', color: 'fg' },
    phone: { minHeight: '44px' },
  }),
}

const tabRow = (h: Html.H<UsageMsg>, model: UsageModel) =>
  h.div
    .attr('role', 'tablist')
    .attr('aria-label', 'Usage views')
    .class(styles.tabs)
    .children(
      (['overview', 'quota', 'requests', 'tools'] as const).map(tab =>
        h.button
          .key(tab)
          .attr('type', 'button')
          .attr('role', 'tab')
          .attr('id', UsageUrl.scopedId(model.scope, `usage-tab-${tab}`))
          .attr('aria-selected', String(model.tab === tab))
          .attr('aria-controls', UsageUrl.scopedId(model.scope, 'usage-body'))
          .class(styles.tab)
          .on('click', UsageMessage.ChoseTab({ tab }))
          .children(tabLabels[tab]),
      ),
    )

const failure = (h: Html.H<UsageMsg>, message: string) =>
  PanelParts.error(h, {
    id: 'usage-error',
    message,
    recovery: 'Check the connection to the server, then retry.',
    action: { label: 'Retry', onPress: UsageMessage.Retried() },
  })

const loading = (h: Html.H<UsageMsg>) => PanelParts.loading(h, { label: 'Reading usage', rows: 4, marker: 'data-usage-loading' })

const overviewBody = (h: Html.H<UsageMsg>, model: UsageModel) => {
  if (model.dashboardError !== '') return failure(h, model.dashboardError)
  if (model.dashboard === null) return loading(h)
  if (model.dashboard.totals.requests === 0 && model.dashboard.previous.requests === 0)
    return h.div
      .attr('id', 'usage-empty')
      .children(
        PanelParts.empty(h, { title: 'No model call in this window', text: 'A model call records its tokens, cost and timing here.' }),
        h.button
          .attr('type', 'button')
          .attr('id', 'usage-start-thread')
          .class(buttonClasses.primarySm)
          .on('click', UsageMessage.ClickedStartThread())
          .children('Start a thread'),
      )
  return overview(h, model, model.dashboard)
}

const body = (h: Html.H<UsageMsg>, model: UsageModel) => {
  if (model.tab === 'overview') return overviewBody(h, model)
  if (model.tab === 'requests') {
    if (model.requestsError !== '') return failure(h, model.requestsError)
    return model.requests === null ? loading(h) : UsageTabs.requestsTab(h, model, model.requests)
  }
  if (model.tab === 'tools') {
    if (model.toolsError !== '') return failure(h, model.toolsError)
    if (model.toolsUnavailable)
      return PanelParts.empty(h, {
        marker: 'data-usage-tools-off',
        title: 'Tools needs tracing',
        text: 'Turn on the tracing plugin in Settings › Plugins: it times every operation and tool call, and this tab lists them.',
      })
    return model.tools === null ? loading(h) : UsageTabs.toolsTab(h, model, model.tools)
  }
  if (model.quotaError !== '') return failure(h, model.quotaError)
  return model.quota === null ? loading(h) : UsageTabs.quotaTab(h, model, model.quota, model.dashboard)
}

export const UsageNoDeps = UsageDef.make({
  // A link names the tab and the filters: the page reads exactly those, then asks.
  init: $ =>
    $.set({
      scope: '',
      ...pending('overview', defaultFilters, { outcome: '', search: '' }),
      metric: 'cost',
      share: 'model',
      moreNumbers: false,
      breakdown: false,
      dashboard: null,
      cache: null,
      requests: null,
      requestsTotal: 0,
      outcomes: { succeeded: 0, failed: 0, aborted: 0 },
      tools: null,
      toolsUnavailable: false,
      quota: null,
      titles: {},
      now: 0,
      ...openingSorts,
    }).run(
      ReadInstance.make({}),
      usageUrl.load(values => UsageMessage.Opened(UsageUrl.viewOf(values))),
    ),
  update: {
    Placed: ($, { scope }) => $.evolve({ scope }),
    TurnFinished: $ => $.run(...loadsOf($.model.tab, $.model.filters, $.model.requestFilters, !hasTitles($.model))),
    Retried: $ =>
      $.evolve(pending($.model.tab, $.model.filters, $.model.requestFilters)).run(
        ...loadsOf($.model.tab, $.model.filters, $.model.requestFilters, !hasTitles($.model)),
      ),
    Opened: ($, { tab, filters, requests, sorts }) =>
      $.evolve({
        ...pending(tab, filters, requests),
        requestsSort: sorts.requests,
        toolsSort: sorts.tools,
        quotaSort: sorts.quota,
      }).run(...loadsOf(tab, filters, requests, !hasTitles($.model))),
    UrlState: ($, { tab, filters, requests, sorts }) => {
      // The orders are drawn from the model, never read: a Back or Forward that only turns a table redraws it.
      const orders = { requestsSort: sorts.requests, toolsSort: sorts.tools, quotaSort: sorts.quota }
      return tab === $.model.tab &&
        UsageUrl.dashboardKey(filters) === UsageUrl.dashboardKey($.model.filters) &&
        UsageUrl.requestsKey(filters, requests, 0) === UsageUrl.requestsKey($.model.filters, $.model.requestFilters, 0)
        ? $.evolve(orders)
        : $.evolve({ ...pending(tab, filters, requests), ...orders }).run(...loadsOf(tab, filters, requests, !hasTitles($.model)))
    },
    ChoseTab: ($, { tab }) =>
      $.evolve(pending(tab, $.model.filters, $.model.requestFilters)).run(
        UsageUrl.save({ tab, filters: $.model.filters, requests: $.model.requestFilters, sorts: UsageUrl.sortsOf($.model), mode: 'push' }),
        ...loadsOf(tab, $.model.filters, $.model.requestFilters, !hasTitles($.model)),
      ),
    ChoseSort: ($, { table, column }) => {
      const sort = UsageSort.toggled({ sort: $.model[sortFieldOf[table]], columns: sortColumnsOf(table), column })
      // A column this table does not draw keeps the order it has: a hand-edited link never blanks a table.
      if (sort === null) return $
      const sorts = sortsAfter($.model, { table, sort })
      const write = UsageUrl.save({ tab: $.model.tab, filters: $.model.filters, requests: $.model.requestFilters, sorts, mode: 'push' })
      if (table === 'requests') return $.evolve({ requestsSort: sort }).run(write)
      if (table === 'tools') return $.evolve({ toolsSort: sort }).run(write)
      return $.evolve({ quotaSort: sort }).run(write)
    },
    ChoseRange: ($, { range }) => {
      // Custom starts from the window on screen, so its two days are never blank.
      const seeded = range === 'custom' && ($.model.filters.from === '' || $.model.filters.to === '')
      const window = $.model.dashboard
      const filters: UsageFilters = seeded
        ? {
            ...$.model.filters,
            range,
            from: UsageUrl.dayValue(window?.from ?? $.model.now),
            to: UsageUrl.dayValue(Math.max(0, (window?.to ?? $.model.now) - 1)),
          }
        : { ...$.model.filters, range }
      const change = refilter({ model: $.model, filters, requests: $.model.requestFilters })
      return $.evolve(change.fields).run(...change.loads)
    },
    ChoseDay: ($, { edge, value }) => {
      const change = refilter({ model: $.model, filters: { ...$.model.filters, [edge]: value }, requests: $.model.requestFilters })
      return $.evolve(change.fields).run(...change.loads)
    },
    ChoseGrain: ($, { grain }) => {
      const change = refilter({ model: $.model, filters: { ...$.model.filters, grain }, requests: $.model.requestFilters })
      return $.evolve(change.fields).run(...change.loads)
    },
    ChoseGroup: ($, { group }) => {
      const change = refilter({ model: $.model, filters: { ...$.model.filters, group }, requests: $.model.requestFilters })
      return $.evolve(change.fields).run(...change.loads)
    },
    ChosePurpose: ($, { purpose }) => {
      const change = refilter({ model: $.model, filters: { ...$.model.filters, purpose }, requests: $.model.requestFilters })
      return $.evolve(change.fields).run(...change.loads)
    },
    ChoseOutcome: ($, { outcome }) => {
      const change = refilter({ model: $.model, filters: $.model.filters, requests: { ...$.model.requestFilters, outcome } })
      return $.evolve(change.fields).run(...change.loads)
    },
    TypedSearch: ($, { search }) => {
      const change = refilter({ model: $.model, filters: $.model.filters, requests: { ...$.model.requestFilters, search }, mode: 'replace' })
      return $.evolve(change.fields).run(...change.loads)
    },
    ChoseMetric: ($, { metric }) => $.evolve({ metric }),
    ChoseShare: ($, { share }) => $.evolve({ share }),
    ToggledMoreNumbers: $ => $.evolve({ moreNumbers: !$.model.moreNumbers }),
    ToggledBreakdown: $ => $.evolve({ breakdown: !$.model.breakdown }),
    ShowMoreRequests: $ => {
      const offset = $.model.requests?.length ?? 0
      const key = UsageUrl.requestsKey($.model.filters, $.model.requestFilters, offset)
      return $.evolve({ requestsKey: key, requestsLoading: true }).run(
        LoadRequests.make({ key, filters: $.model.filters, requests: $.model.requestFilters, offset, withTitles: !hasTitles($.model) }),
      )
    },
    OpenedThread: ($, { threadId, title, intent }) =>
      $.emit(UsageEvents.RunCommand(Link.command({ command: 'thread.open', input: { threadId, title } }, intent ?? 'current'))),
    ClickedStartThread: $ => $.emit(UsageEvents.RunCommand({ command: 'thread.new', input: {} })),
    ClickedOpenAccounts: $ => $.emit(UsageEvents.OpenPanel({ kind: 'ai-accounts', params: {} })),
    LoadedDashboard: ($, { key, dashboard, titles, now, cache }) =>
      key === $.model.dashboardKey
        ? $.evolve({
            dashboard,
            cache: cache ?? $.model.cache,
            titles: Object.keys(titles).length === 0 ? $.model.titles : titles,
            now,
            dashboardLoading: false,
            dashboardError: '',
          })
        : $,
    LoadedRequests: ($, { key, requests, total, outcomes, titles, append, now }) =>
      key === $.model.requestsKey
        ? $.evolve({
            requests: append ? [...($.model.requests ?? []), ...requests] : requests,
            requestsTotal: total,
            outcomes,
            titles: Object.keys(titles).length === 0 ? $.model.titles : titles,
            now,
            requestsLoading: false,
            requestsError: '',
          })
        : $,
    LoadedTools: ($, { key, operations }) =>
      key === $.model.toolsKey ? $.evolve({ tools: operations, toolsLoading: false, toolsError: '', toolsUnavailable: false }) : $,
    ToolsUnavailable: ($, { key }) => (key === $.model.toolsKey ? $.evolve({ tools: [], toolsLoading: false, toolsError: '', toolsUnavailable: true }) : $),
    LoadedQuota: ($, { accounts }) => $.evolve({ quota: accounts, quotaLoading: false, quotaError: '' }),
    FailedLoad: ($, { part, key, message }) => {
      if (part === 'dashboard') return key === $.model.dashboardKey ? $.evolve({ dashboardLoading: false, dashboardError: message }) : $
      if (part === 'requests') return key === $.model.requestsKey ? $.evolve({ requestsLoading: false, requestsError: message }) : $
      if (part === 'tools') return key === $.model.toolsKey ? $.evolve({ toolsLoading: false, toolsError: message }) : $
      return $.evolve({ quotaLoading: false, quotaError: message })
    },
  },
  subscriptions: () => [
    // The filters live in the URL, so Back and Forward are the same choices again.
    Subscription.make('usageUrl', usageUrl.changes.pipe(Stream.map(values => UsageMessage.UrlState(UsageUrl.viewOf(values))))),
    Subscription.make(
      'turns',
      // A run that changed state (a turn finished) is what records usage: the page reads it again.
      Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(runsWatch, { fromNow: true })))).pipe(
        Stream.filter(watched => watched.event._tag === 'Lifecycle'),
        Stream.map(() => UsageMessage.TurnFinished()),
        Stream.catch(error => Stream.make(UsageMessage.FailedLoad({ part: 'dashboard', key: '', message: describeError(error) }))),
      ),
    ),
  ],
  view: (h, model) =>
    h.section
      .attr('id', 'usage')
      .attr('data-panel-page', '')
      .attr('data-tab', model.tab)
      .attr('aria-busy', String(model.dashboardLoading || model.requestsLoading || model.toolsLoading || model.quotaLoading))
      .class(panelClasses.page, styles.root)
      .children(
        PanelParts.header(h, { title: 'Usage', subtitle: 'Cost, tokens, requests and limits across models, accounts and projects.' }),
        tabRow(h, model),
        UsageTabs.filterBar(h, model),
        h.div
          .attr('id', UsageUrl.scopedId(model.scope, 'usage-body'))
          .attr('role', 'tabpanel')
          .attr('aria-labelledby', UsageUrl.scopedId(model.scope, `usage-tab-${model.tab}`))
          .children(body(h, model)),
      ),
})

/** Usage on Effect UI: its Commands read through the page's connection, provided by the island at mount. */
export const Usage = UsageNoDeps.pipe(
  Component.provide(LoadDashboard.layer),
  Component.provide(LoadRequests.layer),
  Component.provide(LoadTools.layer),
  Component.provide(LoadQuota.layer),
)

export default { component: Usage, events: UsageEvents } satisfies IslandModule
