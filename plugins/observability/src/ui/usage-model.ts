import { Command, UiSchema } from '@effect/ui'
import { threadsList } from '@notrecode/threads/contracts'
import { Clock, Effect, Option, Schema, type Types } from 'effect'
import { IslandInstance } from '@notrecode/web-plugin'
import { isNotExposed, KernelClient } from '@notrecode/web-plugin/client'
import { describeError } from '@notrecode/web-plugin/errors'
import { PanelUrl, type PanelUrlValues } from '@notrecode/web-plugin/url-state'
import { UsageEntry } from '@notrecode/runtime-contracts/usage'
import { UsageDashboard, usageDashboard, UsageDimension, UsageGrain, usageRequests } from '../usage-contracts.ts'
import { TableSort } from './usage-sort.ts'

/**
 * The Usage page's state, URL and reads (dshfiles' Usage page, `plugins/observability/README.md`): four tabs,
 * a range preset or a custom window, the grain, the group and the purpose, all in the address bar, so a link opens the
 * same view. The reads are `usage.dashboard`, `usage.requests`, `analytics.operations` and `accounts.list`.
 */

export const UsageTab = Schema.Literals(['overview', 'quota', 'requests', 'tools'])
export type UsageTab = typeof UsageTab.Type

/** The range presets, dshfiles' four, and `custom` with its own two days. */
const UsageRange = Schema.Literals(['today', '7d', '30d', '1y', 'custom'])
type UsageRange = typeof UsageRange.Type

/** A day as the date input writes it: `2026-12-05`. */
const Day = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/))

/** What the usage-over-time chart and the calendar measure. */
export const UsageMetric = Schema.Literals(['cost', 'tokens', 'requests'])
export type UsageMetric = typeof UsageMetric.Type

/** What "Where it went" splits the window by. */
export const UsageShareBy = Schema.Literals(['model', 'account', 'project', 'purpose'])
export type UsageShareBy = typeof UsageShareBy.Type

/** The filters every tab reads: the window, the grain, the group and the purpose. `''` is "not chosen". */
export const UsageFilters = Schema.Struct({
  range: UsageRange,
  from: Schema.String,
  to: Schema.String,
  /** `''` picks the grain the range draws best: hours for today, days otherwise. */
  grain: Schema.Literals(['', 'hour', 'day', 'week', 'month']),
  group: UsageDimension,
  purpose: Schema.Literals(['', 'agent', 'compaction', 'summary', 'cache-warm', 'other']),
})
export type UsageFilters = typeof UsageFilters.Type

/** The request log's own filters: the outcome chip and the search text. */
export const RequestFilters = Schema.Struct({ outcome: Schema.Literals(['', 'succeeded', 'failed', 'aborted']), search: Schema.String })
export type RequestFilters = typeof RequestFilters.Type

/** A table whose rows the panel orders: the request log, the traced operations, or the quota cards. */
export const UsageSortTable = Schema.Literals(['requests', 'tools', 'quota'])
export type UsageSortTable = typeof UsageSortTable.Type

/** Each table's order: the column it sorts on, and the way. */
export const UsageSorts = Schema.Struct({ requests: TableSort, tools: TableSort, quota: TableSort })
export type UsageSorts = typeof UsageSorts.Type

export const defaultFilters: UsageFilters = { range: '7d', from: '', to: '', grain: '', group: 'model', purpose: '' }

/** The order each table opens with: the newest call first, the busiest operation first, the accounts A to Z. */
const defaultSorts: UsageSorts = {
  requests: { column: 'when', direction: 'desc' },
  tools: { column: 'calls', direction: 'desc' },
  quota: { column: 'name', direction: 'asc' },
}

/** `defaultSorts` in the shape the Model holds them: the three fields a page opens on. */
export const openingSorts = { requestsSort: defaultSorts.requests, toolsSort: defaultSorts.tools, quotaSort: defaultSorts.quota }

/**
 * The page's own URL state (`p.usage.*`, PanelUrl): a value this build cannot decode reads as its default and a default
 * is never written, so a bare link is the default view and each Usage panel keeps its own.
 */
export const usageUrl = PanelUrl.make({
  plugin: 'usage',
  fields: {
    tab: UsageTab,
    range: UsageRange,
    from: Schema.Union([Day, Schema.Literal('')]),
    to: Schema.Union([Day, Schema.Literal('')]),
    grain: UsageFilters.fields.grain,
    group: UsageDimension,
    purpose: UsageFilters.fields.purpose,
    outcome: RequestFilters.fields.outcome,
    q: Schema.String,
    requestsSort: TableSort,
    toolsSort: TableSort,
    quotaSort: TableSort,
  },
  defaults: {
    tab: 'overview',
    ...defaultFilters,
    outcome: '',
    q: '',
    requestsSort: defaultSorts.requests,
    toolsSort: defaultSorts.tools,
    quotaSort: defaultSorts.quota,
  },
})

type UsageUrlValues = PanelUrlValues<typeof usageUrl.fields>

/** The tab, filters, request filters and table orders one URL reading names. */
const viewOf = (values: UsageUrlValues) => ({
  tab: values.tab,
  filters: { range: values.range, from: values.from, to: values.to, grain: values.grain, group: values.group, purpose: values.purpose },
  requests: { outcome: values.outcome, search: values.q.slice(0, 200) } satisfies RequestFilters,
  sorts: { requests: values.requestsSort, tools: values.toolsSort, quota: values.quotaSort } satisfies UsageSorts,
})

/** The URL values one view names; a custom window's two days only while the range is custom. */
const valuesOf = (options: {
  readonly tab: UsageTab
  readonly filters: UsageFilters
  readonly requests: RequestFilters
  readonly sorts: UsageSorts
}): UsageUrlValues => ({
  tab: options.tab,
  range: options.filters.range,
  from: options.filters.range === 'custom' ? options.filters.from : '',
  to: options.filters.range === 'custom' ? options.filters.to : '',
  grain: options.filters.grain,
  group: options.filters.group,
  purpose: options.filters.purpose,
  outcome: options.requests.outcome,
  q: options.requests.search,
  requestsSort: options.sorts.requests,
  toolsSort: options.sorts.tools,
  quotaSort: options.sorts.quota,
})

/** The Command writing the view to the address bar. */
const save = (options: {
  readonly tab: UsageTab
  readonly filters: UsageFilters
  readonly requests: RequestFilters
  readonly sorts: UsageSorts
  readonly mode: 'push' | 'replace'
}) => usageUrl.save(valuesOf(options), options.mode)

/** The three orders a panel holds, in the shape the address bar and the view's messages carry them. */
const sortsOf = (model: Pick<UsageModel, 'requestsSort' | 'toolsSort' | 'quotaSort'>): UsageSorts => ({
  requests: model.requestsSort,
  tools: model.toolsSort,
  quota: model.quotaSort,
})

const day = 86_400_000

/** Midnight on the reader's clock, for the day holding `at`. */
const midnightOf = (at: number) => {
  const date = new Date(at)
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
}

const parseDay = (value: string): number | undefined => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (match === null) return undefined
  return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])).getTime()
}

/** `2026-12-05` for the reader's day holding `at`: what a date input shows. */
const dayValue = (at: number) => {
  const date = new Date(at)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

const presetDays = { today: 1, '7d': 7, '30d': 30, '1y': 365 } as const

/**
 * The window a range covers on the reader's clock: whole days, today included, so each day bar is a full day and the
 * previous window (the same length before it) compares like with like. A custom window runs from its first day to the
 * end of its last; a custom range missing a day reads as the last 7 days.
 */
const windowOf = (filters: UsageFilters, now: number) => {
  const tomorrow = midnightOf(now) + day
  if (filters.range === 'custom') {
    const from = parseDay(filters.from)
    const to = parseDay(filters.to)
    if (from !== undefined && to !== undefined) return from <= to ? { from, to: to + day } : { from: to, to: from + day }
    return { from: tomorrow - 7 * day, to: tomorrow }
  }
  return { from: tomorrow - presetDays[filters.range] * day, to: tomorrow }
}

/** The grain drawn: the chosen one, else hours for one day and days for longer. */
const grainOf = (filters: UsageFilters): UsageGrain => (filters.grain !== '' ? filters.grain : filters.range === 'today' ? 'hour' : 'day')

/** `analytics.operations`' answer, only what the Tools tab draws: the tracing plugin is reached by id, never imported. */
export const OperationRow = Schema.Struct({
  operationId: Schema.String,
  plugin: Schema.NullOr(Schema.String),
  calls: Schema.Number,
  failures: Schema.Number,
  p50Ms: Schema.Number,
  p95Ms: Schema.Number,
})
export type OperationRow = typeof OperationRow.Type
const decodeOperations = Schema.decodeUnknownEffect(Schema.Struct({ operations: Schema.Array(OperationRow) }))

/** One row of the cache hit card: `usage.report`'s group for a model, an account or a harness (participant). */
const UsageCacheRow = Schema.Struct({
  key: Schema.NullOr(Schema.String),
  calls: Schema.Number,
  inputTokens: Schema.Number,
  cachedTokens: Schema.Number,
  cacheWriteTokens: Schema.Number,
})
type UsageCacheRow = typeof UsageCacheRow.Type

/** Cache hit per model, account and harness (the agent or runtime participant), over the window. */
const UsageCache = Schema.Struct({
  model: Schema.Array(UsageCacheRow),
  account: Schema.Array(UsageCacheRow),
  harness: Schema.Array(UsageCacheRow),
})
const decodeReport = Schema.decodeUnknownEffect(Schema.Struct({ groups: Schema.Array(UsageCacheRow) }))

/** `accounts.list`'s answer, only what the Quota tab draws: ai-accounts depends on this plugin, so it is read by id. */
export const QuotaAccount = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  name: Schema.String,
  provider: Schema.NullOr(Schema.String),
  enabled: Schema.Boolean,
  state: Schema.Literals(['known', 'unreported', 'unknown', 'never']),
  plan: Schema.NullOr(Schema.String),
  checkedAt: Schema.NullOr(Schema.Number),
  windows: Schema.Array(Schema.Struct({ id: Schema.String, label: Schema.String, usedPercent: Schema.Number, resetsAt: Schema.NullOr(Schema.Number) })),
})
export type QuotaAccount = typeof QuotaAccount.Type
const decodeAccounts = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      account: Schema.Struct({
        id: Schema.String,
        kind: Schema.String,
        displayName: Schema.String,
        provider: Schema.NullOr(Schema.String),
        enabled: Schema.Boolean,
      }),
      quota: Schema.NullOr(
        Schema.Struct({
          state: Schema.Literals(['known', 'unreported', 'unknown']),
          plan: Schema.optional(Schema.String),
          checkedAt: Schema.Number,
          windows: QuotaAccount.fields.windows,
        }),
      ),
    }),
  ),
)

export const UsageMessage = UiSchema.TaggedEnum({
  TurnFinished: {},
  /** Which panel this page is drawn in: its control ids carry it, so two Usage panels never share an anchor. */
  Placed: { scope: Schema.String },
  /** The address bar moved (Back or Forward): the page follows it. */
  UrlState: { tab: UsageTab, filters: UsageFilters, requests: RequestFilters, sorts: UsageSorts },
  /** The page opened on the view its URL names. */
  Opened: { tab: UsageTab, filters: UsageFilters, requests: RequestFilters, sorts: UsageSorts },
  ChoseTab: { tab: UsageTab },
  /** A header (or the Quota list's order control) was clicked: that table sorts by that column, or turns the order. */
  ChoseSort: { table: UsageSortTable, column: Schema.String },
  ChoseRange: { range: UsageRange },
  ChoseDay: { edge: Schema.Literals(['from', 'to']), value: Schema.String },
  ChoseGrain: { grain: UsageFilters.fields.grain },
  ChoseGroup: { group: UsageDimension },
  ChosePurpose: { purpose: UsageFilters.fields.purpose },
  ChoseMetric: { metric: UsageMetric },
  ChoseShare: { share: UsageShareBy },
  ToggledMoreNumbers: {},
  ToggledBreakdown: {},
  ChoseOutcome: { outcome: RequestFilters.fields.outcome },
  TypedSearch: { search: Schema.String },
  ShowMoreRequests: {},
  OpenedThread: { threadId: Schema.String, title: Schema.String, intent: Schema.optionalKey(Schema.Literals(['current', 'newTab', 'split'])) },
  Retried: {},
  ClickedStartThread: {},
  /** Quota's empty state: the AI accounts panel adds the account whose limits this tab shows. */
  ClickedOpenAccounts: {},
  LoadedDashboard: {
    key: Schema.String,
    dashboard: UsageDashboard,
    titles: Schema.Record(Schema.String, Schema.String),
    now: Schema.Number,
    cache: Schema.optionalKey(UsageCache),
  },
  LoadedRequests: {
    key: Schema.String,
    requests: Schema.Array(UsageEntry),
    total: Schema.Number,
    outcomes: Schema.Struct({ succeeded: Schema.Number, failed: Schema.Number, aborted: Schema.Number }),
    titles: Schema.Record(Schema.String, Schema.String),
    append: Schema.Boolean,
    now: Schema.Number,
  },
  LoadedTools: { key: Schema.String, operations: Schema.Array(OperationRow) },
  /** This server serves no trace analytics (the tracing plugin is off, or this credential may not read it). */
  ToolsUnavailable: { key: Schema.String },
  LoadedQuota: { accounts: Schema.Array(QuotaAccount) },
  FailedLoad: { part: Schema.Literals(['dashboard', 'requests', 'tools', 'quota']), key: Schema.String, message: Schema.String },
})
export type UsageMsg = typeof UsageMessage.Type

/** One read's identity: an answer to an older filter set is dropped, never drawn over the newer one. */
const keyOf = (...parts: ReadonlyArray<string | number>) => parts.join('|')

const dashboardKey = (filters: UsageFilters) => keyOf(filters.range, filters.from, filters.to, filters.grain, filters.group, filters.purpose)
const requestsKey = (filters: UsageFilters, requests: RequestFilters, offset: number) => keyOf(dashboardKey(filters), requests.outcome, requests.search, offset)
const toolsKey = (filters: UsageFilters) => keyOf(filters.range, filters.from, filters.to)

/** Thread titles by id, so a row names the thread; empty when the read fails, and a row shows the id. */
const titles = (client: KernelClient['Service']): Effect.Effect<Readonly<Record<string, string>>> =>
  client.invoke(threadsList, { limit: 200 }).pipe(
    Effect.map(page => Object.fromEntries(page.threads.map(thread => [thread.id, thread.title]))),
    Effect.catch(() => Effect.succeed<Readonly<Record<string, string>>>({})),
  )

/** One `usage.report` grouping of the window, read by id: the cache hit card splits by model, account and harness. */
const reportGroup = (client: KernelClient['Service'], groupBy: 'model' | 'account' | 'participant', window: { readonly from: number; readonly to: number }) =>
  client.invokeById('usage.report', { groupBy, from: window.from, to: window.to }).pipe(
    Effect.flatMap(decodeReport),
    Effect.map(report => report.groups),
    Effect.orElseSucceed((): ReadonlyArray<UsageCacheRow> => []),
  )

const failed = (part: 'dashboard' | 'requests' | 'tools' | 'quota', key: string) => (error: unknown) =>
  Effect.succeed(UsageMessage.FailedLoad({ part, key, message: describeError(error) }))

/** The reader's offset from UTC, so day bars start at their midnight. */
const offsetMinutes = (at: number) => -new Date(at).getTimezoneOffset()

/** `usage.dashboard`'s input for the filters on screen: an empty filter is no field at all. */
const dashboardQuery = (filters: UsageFilters, now: number) => {
  const query: Types.Mutable<typeof usageDashboard.input.Type> = {
    ...windowOf(filters, now),
    grain: grainOf(filters),
    group: filters.group,
    utcOffsetMinutes: offsetMinutes(now),
  }
  if (filters.purpose !== '') query.purpose = filters.purpose
  return query
}

/** `usage.requests`' input for one page of the log under the filters on screen. */
const requestsQuery = (options: { readonly filters: UsageFilters; readonly requests: RequestFilters; readonly offset: number; readonly now: number }) => {
  const query: Types.Mutable<typeof usageRequests.input.Type> = { ...windowOf(options.filters, options.now), limit: requestsPage, offset: options.offset }
  if (options.filters.purpose !== '') query.purpose = options.filters.purpose
  if (options.requests.outcome !== '') query.outcome = options.requests.outcome
  const search = options.requests.search.trim()
  if (search !== '') query.search = search
  return query
}

export class LoadDashboard extends Command.Service<LoadDashboard>()('usage/LoadDashboard', {
  args: { key: Schema.String, filters: UsageFilters, withTitles: Schema.optionalKey(Schema.Boolean) },
  success: UsageMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ key, filters, withTitles }) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const window = windowOf(filters, now)
          const [dashboard, names, cache] = yield* Effect.all(
            [
              client.invoke(usageDashboard, dashboardQuery(filters, now)),
              withTitles === false ? Effect.succeed({}) : titles(client),
              Effect.all(
                {
                  model: reportGroup(client, 'model', window),
                  account: reportGroup(client, 'account', window),
                  harness: reportGroup(client, 'participant', window),
                },
                { concurrency: 3 },
              ),
            ],
            { concurrency: 3 },
          )

          return UsageMessage.LoadedDashboard({ key, dashboard, titles: names, now, cache })
        }).pipe(Effect.catch(failed('dashboard', key)))
    }),
  )
}

/** One page of the request log. */
const requestsPage = 50

export class LoadRequests extends Command.Service<LoadRequests>()('usage/LoadRequests', {
  args: { key: Schema.String, filters: UsageFilters, requests: RequestFilters, offset: Schema.Number, withTitles: Schema.optionalKey(Schema.Boolean) },
  success: UsageMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ key, filters, requests, offset, withTitles }) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const [page, names] = yield* Effect.all(
            [client.invoke(usageRequests, requestsQuery({ filters, requests, offset, now })), withTitles === false ? Effect.succeed({}) : titles(client)],
            { concurrency: 2 },
          )

          return UsageMessage.LoadedRequests({ key, ...page, titles: names, append: offset > 0, now })
        }).pipe(Effect.catch(failed('requests', key)))
    }),
  )
}

export class LoadTools extends Command.Service<LoadTools>()('usage/LoadTools', {
  args: { key: Schema.String, filters: UsageFilters },
  success: UsageMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ key, filters }) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const answer = yield* client.invokeById('analytics.operations', { since: windowOf(filters, now).from, limit: 100 })
          const decoded = yield* decodeOperations(answer)

          return UsageMessage.LoadedTools({ key, operations: decoded.operations })
        }).pipe(
          Effect.catch(error =>
            Effect.succeed(
              isNotExposed(error) ? UsageMessage.ToolsUnavailable({ key }) : UsageMessage.FailedLoad({ part: 'tools', key, message: describeError(error) }),
            ),
          ),
        )
    }),
  )
}

export class LoadQuota extends Command.Service<LoadQuota>()('usage/LoadQuota', {
  args: {},
  success: UsageMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        Effect.gen(function* () {
          const views = yield* decodeAccounts(yield* client.invokeById('accounts.list', {}))

          return UsageMessage.LoadedQuota({
            accounts: views.map(view => ({
              id: view.account.id,
              kind: view.account.kind,
              name: view.account.displayName,
              provider: view.account.provider,
              enabled: view.account.enabled,
              state: view.quota?.state ?? 'never',
              plan: view.quota?.plan ?? null,
              checkedAt: view.quota?.checkedAt ?? null,
              windows: view.quota?.windows ?? [],
            })),
          })
        }).pipe(Effect.catch(failed('quota', '')))
    }),
  )
}

/**
 * The panel this page is drawn in, as an id suffix (`''` outside a panel). The kit's selects and popovers find their
 * trigger by DOM id, so with two Usage panels open a fixed `usage-purpose` opened the first panel's list from the second.
 */
export const ReadInstance = Command.make('usage/ReadInstance', { args: {} }, () =>
  Effect.map(Effect.serviceOption(IslandInstance), found =>
    UsageMessage.Placed({ scope: Option.match(found, { onNone: () => '', onSome: instance => instance.id.replace(/[^\w-]/gu, '-') }) }),
  ),
)

/** A control's id in this panel: the bare id outside a panel, so a link or a test outside the layout keeps it. */
const scopedId = (scope: string, id: string) => (scope === '' ? id : `${id}--${scope}`)

const Outcomes = Schema.Struct({ succeeded: Schema.Number, failed: Schema.Number, aborted: Schema.Number })

/** What one read part holds: its answer (`null` before the first), whether a read is in flight, and its last failure. */
export const UsageShape = Schema.Struct({
  /** The panel this page is drawn in (`ReadInstance`): the suffix of its control ids. */
  scope: Schema.String,
  tab: UsageTab,
  filters: UsageFilters,
  requestFilters: RequestFilters,
  /** Each table's order, kept per panel like every other choice: the column it sorts on, and the way. */
  requestsSort: TableSort,
  toolsSort: TableSort,
  quotaSort: TableSort,
  metric: UsageMetric,
  share: UsageShareBy,
  moreNumbers: Schema.Boolean,
  breakdown: Schema.Boolean,
  dashboard: Schema.NullOr(UsageDashboard),
  dashboardKey: Schema.String,
  dashboardLoading: Schema.Boolean,
  dashboardError: Schema.String,
  cache: Schema.NullOr(UsageCache),
  requests: Schema.NullOr(Schema.Array(UsageEntry)),
  requestsTotal: Schema.Number,
  outcomes: Outcomes,
  requestsKey: Schema.String,
  requestsLoading: Schema.Boolean,
  requestsError: Schema.String,
  tools: Schema.NullOr(Schema.Array(OperationRow)),
  toolsKey: Schema.String,
  toolsLoading: Schema.Boolean,
  toolsError: Schema.String,
  /** The server answered that it serves no trace analytics: the tab says how to turn it on instead of failing. */
  toolsUnavailable: Schema.Boolean,
  quota: Schema.NullOr(Schema.Array(QuotaAccount)),
  quotaLoading: Schema.Boolean,
  quotaError: Schema.String,
  titles: Schema.Record(Schema.String, Schema.String),
  /** The clock reading of the last read: "5m ago" is drawn from it, never from a `Date.now()` in the view. */
  now: Schema.Number,
})
export type UsageModel = typeof UsageShape.Type

/** The page’s address-bar state, its windows and the identity of each read. */
export class UsageUrl {
  static readonly viewOf = viewOf
  static readonly valuesOf = valuesOf
  static readonly save = save
  static readonly dayValue = dayValue
  static readonly windowOf = windowOf
  static readonly grainOf = grainOf
  static readonly dashboardKey = dashboardKey
  static readonly requestsKey = requestsKey
  static readonly toolsKey = toolsKey
  static readonly sortsOf = sortsOf
  static readonly scopedId = scopedId
}
