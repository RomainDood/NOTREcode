import type { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { panelClasses } from '@notrecode/web-plugin/panel'
import { Link } from '@notrecode/web-plugin/link'
import type { UsageDashboard, UsageTotals } from '../usage-contracts.ts'
import { UsageCharts } from './usage-charts.ts'
import { UsageFormat } from './usage-format.ts'
import { UsageMessage, type UsageModel, type UsageMsg, type UsageShareBy, UsageUrl } from './usage-model.ts'
import { UsageParts } from './usage-parts.ts'

/** Overview, dshfiles' first tab: totals, usage over time, where it went, the table, the UsageCharts.calendar and the four charts. */

const styles = {
  tiles: css.class({ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 2 }),
  tile: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0 }),
  tileLabel: css.class({ color: 'fg-muted', fontSize: 'sm' }),
  tileValue: css.class({ fontSize: 'xl', fontWeight: 'semibold', fontVariantNumeric: 'tabular-nums', lineHeight: 'tight' }),
  tileDelta: css.class({ display: 'flex', flexWrap: 'wrap', columnGap: 0.5, alignItems: 'baseline', color: 'fg-subtle', fontSize: 'xs', whiteSpace: 'nowrap' }),
  up: css.class({ color: 'warning-ink' }),
  down: css.class({ color: 'success-ink' }),
  more: css.class({ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(120px, 1fr))', gap: 1.5, margin: 0 }),
  moreItem: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, margin: 0 }),
  moreTerm: css.class({ color: 'fg-subtle', fontSize: 'xs' }),
  moreValue: css.class({ margin: 0, fontSize: 'md', fontWeight: 'medium', fontVariantNumeric: 'tabular-nums' }),
  toggle: css.class({
    alignSelf: 'flex-start',
    minHeight: '32px',
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'sm',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    phone: { minHeight: '44px' },
  }),
  scroll: css.class({ overflowX: 'auto', minWidth: 0 }),
  table: css.class({ width: '100%', borderCollapse: 'collapse', fontSize: 'sm' }),
  th: css.class({
    paddingBlock: 0.75,
    paddingInline: 1,
    textAlign: 'left',
    color: 'fg-subtle',
    fontSize: 'xs',
    fontWeight: 'medium',
    whiteSpace: 'nowrap',
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
  }),
  thNumber: css.class({ textAlign: 'right' }),
  td: css.class({ paddingBlock: 0.75, paddingInline: 1, borderBottomWidth: '1px', borderBottomStyle: 'solid', borderBottomColor: 'border', maxWidth: '28ch' }),
  threads: css.class({ display: 'flex', flexDirection: 'column', margin: 0, padding: 0, listStyle: 'none' }),
  thread: css.class({
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr) auto',
    alignItems: 'center',
    columnGap: 1.5,
    paddingBlock: 0.25,
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
  }),
  threadName: css.class({ display: 'flex', flexDirection: 'column', minWidth: 0 }),
  threadTitle: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 'medium' }),
  failed: css.class({ color: 'danger' }),
  root: css.class({ display: 'flex', flexDirection: 'column', gap: 2 }),
  threadMeta: css.class({ color: 'fg-subtle', fontSize: 'xs', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
}

/** A tile's change against the previous window. More spend reads warm and less reads cool; nothing before reads nothing. */
const deltaLine = (h: Html.H<UsageMsg>, current: number, previous: number) => {
  const change = UsageFormat.delta(current, previous)
  if (change === null) return h.span.class(styles.tileDelta).children('No previous period')
  const arrow = change.direction === 'up' ? '↑' : change.direction === 'down' ? '↓' : '→'
  return h.span
    .attr('data-part', 'usage-delta')
    .attr('data-direction', change.direction)
    .class(styles.tileDelta)
    .children(
      h.span.class(change.direction === 'up' ? styles.up : change.direction === 'down' ? styles.down : '').children(`${arrow} ${change.text}`),
      'vs previous period',
    )
}

const tokensOfTotals = (totals: UsageTotals) => totals.inputTokens + totals.outputTokens

const tile = (
  h: Html.H<UsageMsg>,
  options: { readonly id: string; readonly label: string; readonly value: string; readonly current: number; readonly previous: number },
) =>
  h.div
    .attr('id', options.id)
    .class(styles.tile)
    .children(
      h.span.class(styles.tileLabel).children(options.label),
      h.span.attr('data-part', 'usage-tile-value').class(styles.tileValue).children(options.value),
      deltaLine(h, options.current, options.previous),
    )

const cacheHit = (totals: UsageTotals) => UsageFormat.percent(totals.cachedTokens, totals.inputTokens)

const totalsCard = (h: Html.H<UsageMsg>, model: UsageModel, dashboard: UsageDashboard) => {
  const totals = dashboard.totals
  const previous = dashboard.previous
  const days = Math.max(1, dashboard.days.length)
  const estimated = totals.estimatedCalls === 0 ? '' : ' (estimate)'
  const more: ReadonlyArray<readonly [string, string]> = [
    ['Per day', UsageFormat.money(totals.costMicros / days)],
    ['Per request', totals.requests === 0 ? '–' : UsageFormat.money(totals.costMicros / totals.requests)],
    ['Failures', `${UsageFormat.count(totals.failures)} · ${UsageFormat.percent(totals.failures, totals.requests)}`],
    ['Threads', UsageFormat.count(totals.threads)],
    ['Cache hit', cacheHit(totals)],
    ['Cache reads', UsageFormat.tokens(totals.cachedTokens)],
    ['Cache writes', UsageFormat.tokens(totals.cacheWriteTokens)],
    ['Output tokens', UsageFormat.tokens(totals.outputTokens)],
  ]
  return UsageParts.card(
    h,
    { id: 'usage-totals', title: 'Totals', note: UsageFormat.windowLabel(dashboard.from, dashboard.to) },
    h.div.class(styles.tiles).children(
      tile(h, {
        id: 'usage-total-cost',
        label: `Cost${estimated}`,
        value: UsageFormat.money(totals.costMicros),
        current: totals.costMicros,
        previous: previous.costMicros,
      }),
      tile(h, {
        id: 'usage-total-tokens',
        label: 'Tokens',
        value: UsageFormat.tokens(tokensOfTotals(totals)),
        current: tokensOfTotals(totals),
        previous: tokensOfTotals(previous),
      }),
      tile(h, {
        id: 'usage-total-requests',
        label: 'Requests',
        value: UsageFormat.count(totals.requests),
        current: totals.requests,
        previous: previous.requests,
      }),
    ),
    h.button
      .attr('type', 'button')
      .attr('id', UsageUrl.scopedId(model.scope, 'usage-more-numbers'))
      .attr('aria-expanded', String(model.moreNumbers))
      .attr('aria-controls', UsageUrl.scopedId(model.scope, 'usage-more'))
      .class(styles.toggle)
      .on('click', UsageMessage.ToggledMoreNumbers())
      .children(model.moreNumbers ? 'Fewer numbers' : 'More numbers'),
    model.moreNumbers
      ? h.dl
          .attr('id', UsageUrl.scopedId(model.scope, 'usage-more'))
          .class(styles.more)
          .children(
            more.map(([term, value]) =>
              h.div.key(term).class(styles.moreItem).children(h.dt.class(styles.moreTerm).children(term), h.dd.class(styles.moreValue).children(value)),
            ),
          )
      : null,
  )
}

const overTimeCard = (h: Html.H<UsageMsg>, model: UsageModel, dashboard: UsageDashboard) => {
  const columns = dashboard.buckets.map((bucket, index) => UsageFormat.bucketLabel(bucket.start, dashboard.grain, index === 0))
  const names = dashboard.series.map(key => ({ key: key ?? '(none)', label: UsageParts.nameOf(dashboard.group, key) }))
  const keys = dashboard.other ? [...names, { key: '(other)', label: 'Other' }] : names
  // `Other` takes the quiet tone whatever its index, so it never reads as one more model.
  const stacks = keys.map((key, index) => ({
    ...key,
    tone: UsageCharts.toneOf(index === dashboard.series.length ? 6 : index),
    values: dashboard.buckets.map(bucket => {
      const amount = bucket.series[index]
      return amount === undefined ? 0 : UsageParts.metricValue(model.metric, amount)
    }),
  }))
  const grain = { hour: 'Hourly', day: 'Daily', week: 'Weekly', month: 'Monthly' }[dashboard.grain]
  return UsageParts.card(
    h,
    {
      id: 'usage-over-time',
      title: 'Usage over time',
      note: `${grain} · by ${UsageParts.dimensionLabels[dashboard.group].toLowerCase()}${model.metric === 'cost' ? ' · list-price estimate' : ''}`,
      control: UsageParts.segmented(h, {
        label: 'Measure',
        value: model.metric,
        options: (['cost', 'tokens', 'requests'] as const).map(metric => ({ value: metric, label: UsageParts.metricLabels[metric] })),
        marker: 'data-usage-metric',
        onPick: metric => UsageMessage.ChoseMetric({ metric }),
      }),
    },
    UsageCharts.barChart(h, {
      id: 'usage-chart',
      label: `${UsageParts.metricLabels[model.metric]} over time by ${UsageParts.dimensionLabels[dashboard.group].toLowerCase()}`,
      columns,
      stacks,
      format: UsageParts.metricFormat(model.metric),
    }),
  )
}

const shareLabels = { model: 'Models', account: 'Accounts', project: 'Projects', purpose: 'Purpose' } as const satisfies Readonly<Record<UsageShareBy, string>>

/** The map draws five rows; the rest add up into one "N more" row, as dshfiles' does. */
const mapRows = 5

const whereCard = (h: Html.H<UsageMsg>, model: UsageModel, dashboard: UsageDashboard) => {
  const shares = dashboard.shares[model.share]
  const total = shares.reduce((sum, share) => sum + UsageParts.metricValue(model.metric, share), 0)
  const format = UsageParts.metricFormat(model.metric)
  const shown = shares.slice(0, mapRows)
  const rest = shares.slice(mapRows)
  const restValue = rest.reduce((sum, share) => sum + UsageParts.metricValue(model.metric, share), 0)
  return UsageParts.card(
    h,
    {
      id: 'usage-where',
      title: 'Where it went',
      control: UsageParts.segmented(h, {
        label: 'Share by',
        value: model.share,
        options: (['model', 'account', 'project', 'purpose'] as const).map(share => ({ value: share, label: shareLabels[share] })),
        marker: 'data-usage-share',
        onPick: share => UsageMessage.ChoseShare({ share }),
      }),
    },
    shares.length === 0
      ? h.p.class(panelClasses.note).children('Nothing to split in this window.')
      : UsageCharts.whereItWent(h, {
          id: 'usage-where-map',
          total: format(total),
          name: model.filters.purpose === '' ? 'All usage' : UsageParts.nameOf('purpose', model.filters.purpose),
          note: UsageFormat.windowLabel(dashboard.from, dashboard.to),
          rows: shown.map(share => ({
            key: share.key ?? '(none)',
            mark: UsageParts.markOf(h, model.share, share.key),
            name: model.share === 'project' ? UsageParts.titleOf('project', share.key) : UsageParts.nameOf(model.share, share.key),
            value: UsageParts.metricValue(model.metric, share),
            amount: format(UsageParts.metricValue(model.metric, share)),
            share: UsageFormat.percent(UsageParts.metricValue(model.metric, share), total),
          })),
          more: rest.length === 0 ? null : { count: rest.length, amount: format(restValue), share: UsageFormat.percent(restValue, total) },
        }),
  )
}

const tableCard = (h: Html.H<UsageMsg>, model: UsageModel, dashboard: UsageDashboard) => {
  const totalCost = dashboard.totals.costMicros
  const head = (label: string, number = true) =>
    h.th
      .attr('scope', 'col')
      .class(styles.th, number ? styles.thNumber : '')
      .children(label)
  const cell = (value: string) => h.td.class(styles.td, UsageParts.partStyles.number).children(value)
  return UsageParts.card(
    h,
    {
      id: 'usage-distribution',
      title: 'Usage distribution',
      note: `By ${UsageParts.dimensionLabels[dashboard.group].toLowerCase()}, costliest first`,
      control: h.button
        .attr('type', 'button')
        .attr('id', 'usage-breakdown')
        .attr('aria-pressed', String(model.breakdown))
        .class(styles.toggle)
        .on('click', UsageMessage.ToggledBreakdown())
        .children(model.breakdown ? 'Hide breakdown' : 'Show breakdown'),
    },
    h.div.class(styles.scroll).children(
      h.table
        .attr('id', 'usage-table')
        .class(styles.table)
        .children(
          h.thead(
            h.tr.children(
              head(UsageParts.dimensionLabels[dashboard.group], false),
              head('Requests'),
              head('Threads'),
              ...(model.breakdown ? [head('Input'), head('Cache read'), head('Cache write'), head('Output'), head('Cache hit')] : [head('Tokens')]),
              head('Cost'),
              head('Share'),
            ),
          ),
          h.tbody(
            dashboard.rows.map(row =>
              h.tr
                .key(row.key ?? '(none)')
                .attr('data-part', 'usage-table-row')
                .attr('data-key', row.key ?? '')
                .children(
                  h.td.class(styles.td).children(UsageParts.named(h, dashboard.group, row.key)),
                  cell(UsageFormat.count(row.requests)),
                  cell(UsageFormat.count(row.threads)),
                  ...(model.breakdown
                    ? [
                        cell(UsageFormat.tokens(Math.max(0, row.inputTokens - row.cachedTokens - row.cacheWriteTokens))),
                        cell(UsageFormat.tokens(row.cachedTokens)),
                        cell(UsageFormat.tokens(row.cacheWriteTokens)),
                        cell(UsageFormat.tokens(row.outputTokens)),
                        cell(cacheHit(row)),
                      ]
                    : [cell(UsageFormat.tokens(row.inputTokens + row.outputTokens))]),
                  cell(`${row.estimatedCalls === 0 ? '' : '≈'}${UsageFormat.money(row.costMicros)}`),
                  cell(UsageFormat.percent(row.costMicros, totalCost)),
                ),
            ),
          ),
        ),
    ),
  )
}

const cacheGroups = [
  { label: 'Model', key: 'model', dimension: 'model' },
  { label: 'Account', key: 'account', dimension: 'account' },
  { label: 'Harness', key: 'harness', dimension: undefined },
] as const

/** Cache hit per model, account and harness (the agent or runtime a call ran through). */
const cacheHitCard = (h: Html.H<UsageMsg>, model: UsageModel) => {
  const cache = model.cache
  if (cache === null) return null
  const rows = cacheGroups.flatMap(group => cache[group.key].toSorted((left, right) => right.inputTokens - left.inputTokens).map(row => ({ group, row })))
  const head = (label: string, number = true) =>
    h.th
      .attr('scope', 'col')
      .class(styles.th, number ? styles.thNumber : '')
      .children(label)
  const cell = (value: string) => h.td.class(styles.td, UsageParts.partStyles.number).children(value)
  return UsageParts.card(
    h,
    { id: 'usage-cache-hit', title: 'Cache hit' },
    rows.length === 0
      ? h.p.class(panelClasses.note).children('No cached call in this window.')
      : h.div.class(styles.scroll).children(
          h.table
            .attr('id', 'usage-cache-table')
            .class(styles.table)
            .children(
              h.thead(
                h.tr.children(
                  head('Group', false),
                  head('Name', false),
                  head('Requests'),
                  head('Prompt'),
                  head('Cache read'),
                  head('Cache write'),
                  head('Cache hit'),
                ),
              ),
              h.tbody(
                rows.map(({ group, row }) =>
                  h.tr
                    .key(`${group.key}:${row.key ?? '(none)'}`)
                    .attr('data-part', 'usage-cache-row')
                    .attr('data-group', group.key)
                    .attr('data-key', row.key ?? '')
                    .children(
                      h.td.class(styles.td).children(group.label),
                      h.td.class(styles.td).children(group.dimension === undefined ? (row.key ?? '–') : UsageParts.named(h, group.dimension, row.key)),
                      cell(UsageFormat.count(row.calls)),
                      cell(UsageFormat.tokens(row.inputTokens)),
                      cell(UsageFormat.tokens(row.cachedTokens)),
                      cell(UsageFormat.tokens(row.cacheWriteTokens)),
                      cell(UsageFormat.percent(row.cachedTokens, row.inputTokens)),
                    ),
                ),
              ),
            ),
        ),
  )
}

/** Monday first: the weekday header starts on the day a week bar starts on. */
const weekdayIndex = (at: number) => (new Date(at).getDay() + 6) % 7
const monday = new Date(2024, 0, 1).getTime()
const weekdays = Array.from({ length: 7 }, (_, index) => UsageFormat.weekdayLabel(monday + index * 86_400_000))

const calendarCard = (h: Html.H<UsageMsg>, model: UsageModel, dashboard: UsageDashboard) => {
  const values = dashboard.days.map(cell => UsageParts.metricValue(model.metric, cell))
  const largest = Math.max(0, ...values)
  const format = UsageParts.metricFormat(model.metric)
  return UsageParts.card(
    h,
    { id: 'usage-calendar', title: 'Daily calendar', note: `${UsageParts.metricLabels[model.metric]} per day` },
    UsageCharts.calendar(h, {
      id: 'usage-calendar-grid',
      weekdays,
      days: dashboard.days.map((cell, index) => ({
        start: cell.start,
        day: String(new Date(cell.start).getDate()),
        weekday: weekdayIndex(cell.start),
        heat: largest === 0 ? 0 : (values[index] ?? 0) / largest,
        title: `${UsageFormat.dayTitle(cell.start)}: ${format(values[index] ?? 0)} · ${UsageFormat.count(cell.requests)} requests`,
      })),
    }),
  )
}

const tokenTones = [UsageCharts.toneOf(0), UsageCharts.toneOf(1), UsageCharts.toneOf(2), UsageCharts.toneOf(3)] as const

const chartsCards = (h: Html.H<UsageMsg>, dashboard: UsageDashboard) => {
  const columns = dashboard.buckets.map((bucket, index) => UsageFormat.bucketLabel(bucket.start, dashboard.grain, index === 0))
  const buckets = dashboard.buckets
  return [
    UsageParts.card(
      h,
      { id: 'usage-tokens', title: 'Tokens', note: 'Input, cache reads, cache writes and output' },
      UsageCharts.barChart(h, {
        id: 'usage-tokens-chart',
        label: 'Tokens by type over time',
        columns,
        format: UsageFormat.tokens,
        stacks: [
          { key: 'input', label: 'Input', tone: tokenTones[0], values: buckets.map(bucket => bucket.uncachedTokens) },
          { key: 'cache-read', label: 'Cache read', tone: tokenTones[1], values: buckets.map(bucket => bucket.cachedTokens) },
          { key: 'cache-write', label: 'Cache write', tone: tokenTones[2], values: buckets.map(bucket => bucket.cacheWriteTokens) },
          { key: 'output', label: 'Output', tone: tokenTones[3], values: buckets.map(bucket => bucket.outputTokens) },
        ],
      }),
    ),
    UsageParts.card(
      h,
      { id: 'usage-cache', title: 'Cache hit ratio', note: `${cacheHit(dashboard.totals)} of input tokens read from the cache` },
      UsageCharts.lineChart(h, {
        id: 'usage-cache-chart',
        label: 'Cache hit ratio over time',
        columns,
        max: 100,
        format: value => `${Math.round(value)}%`,
        lines: [
          {
            key: 'hit',
            label: 'Cache hit',
            tone: UsageCharts.toneOf(1),
            values: buckets.map(bucket => {
              const input = bucket.uncachedTokens + bucket.cachedTokens + bucket.cacheWriteTokens
              return input === 0 ? null : (bucket.cachedTokens / input) * 100
            }),
          },
        ],
      }),
    ),
    UsageParts.card(
      h,
      {
        id: 'usage-requests-chart-card',
        title: 'Requests and failures',
        note: `${UsageFormat.count(dashboard.totals.failures)} failed of ${UsageFormat.count(dashboard.totals.requests)}`,
      },
      UsageCharts.barChart(h, {
        id: 'usage-requests-chart',
        label: 'Requests and failures over time',
        columns,
        format: UsageFormat.count,
        stacks: [
          { key: 'ok', label: 'Answered', tone: UsageCharts.toneOf(0), values: buckets.map(bucket => bucket.requests - bucket.failures) },
          { key: 'failed', label: 'Failed', tone: styles.failed, values: buckets.map(bucket => bucket.failures) },
        ],
      }),
    ),
    UsageParts.card(
      h,
      { id: 'usage-latency', title: 'Latency percentiles', note: 'Time to first token and duration, answered calls' },
      UsageCharts.lineChart(h, {
        id: 'usage-latency-chart',
        label: 'Latency percentiles over time',
        columns,
        format: UsageFormat.duration,
        lines: [
          { key: 'ttft-p50', label: 'TTFT p50', tone: UsageCharts.toneOf(0), values: buckets.map(bucket => bucket.ttftP50) },
          { key: 'ttft-p90', label: 'TTFT p90', tone: UsageCharts.toneOf(1), values: buckets.map(bucket => bucket.ttftP90) },
          { key: 'duration-p50', label: 'Duration p50', tone: UsageCharts.toneOf(2), values: buckets.map(bucket => bucket.durationP50) },
          { key: 'duration-p90', label: 'Duration p90', tone: UsageCharts.toneOf(3), values: buckets.map(bucket => bucket.durationP90) },
        ],
      }),
    ),
  ]
}

const topThreadsCard = (h: Html.H<UsageMsg>, model: UsageModel, dashboard: UsageDashboard) =>
  UsageParts.card(
    h,
    { id: 'usage-top-threads', title: 'Top threads by cost' },
    dashboard.topThreads.length === 0
      ? h.p.class(panelClasses.note).children('No call ran in a thread in this window.')
      : h.ol
          .class(styles.threads)
          .attr('data-list', '')
          .children(
            dashboard.topThreads.map(thread => {
              const title = UsageParts.threadName(model, thread.thread)
              return h.li
                .key(thread.thread)
                .attr('data-part', 'usage-top-thread')
                .class(styles.thread)
                .children(
                  Link.on(
                    h.button
                      .attr('type', 'button')
                      .attr('data-usage-thread', '')
                      .attr('data-list-row', '')
                      .class(UsageParts.partStyles.link, styles.threadName),
                    {
                      as: 'button',
                      activate: intent => UsageMessage.OpenedThread({ threadId: thread.thread, title, intent }),
                    },
                  ).children(
                    h.span.class(styles.threadTitle).children(title),
                    thread.project !== null && h.span.class(styles.threadMeta).children(UsageParts.nameOf('project', thread.project)),
                  ),
                  h.span
                    .class(UsageParts.partStyles.number, UsageParts.partStyles.muted)
                    .children(h.strong.children(UsageFormat.money(thread.costMicros)), ` · ${UsageFormat.count(thread.requests)} req`),
                )
            }),
          ),
  )

export const overview = (h: Html.H<UsageMsg>, model: UsageModel, dashboard: UsageDashboard) => {
  const [tokensCard, cacheCard, requestsCard, latencyCard] = chartsCards(h, dashboard)
  return h.div
    .attr('id', 'usage-overview')
    .class(styles.root)
    .children(
      totalsCard(h, model, dashboard),
      overTimeCard(h, model, dashboard),
      whereCard(h, model, dashboard),
      tableCard(h, model, dashboard),
      cacheHitCard(h, model),
      h.div.class(UsageParts.partStyles.twoUp).children(calendarCard(h, model, dashboard), tokensCard ?? null),
      h.div.class(UsageParts.partStyles.twoUp).children(cacheCard ?? null, requestsCard ?? null),
      h.div.class(UsageParts.partStyles.twoUp).children(latencyCard ?? null, topThreadsCard(h, model, dashboard)),
    )
}
