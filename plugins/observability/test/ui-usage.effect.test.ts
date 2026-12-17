// @vitest-environment happy-dom
import { SqliteClient } from '@effect/sql-sqlite-node'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { agent } from '@notrecode/kernel-test/invocation'
import { sqlUsageStore, usagePlugin } from '@notrecode/observability'
import { usageDashboard, usageRequests } from '@notrecode/observability/usage'
import { type UsageRecordInput, usageRecord, usageReport } from '@notrecode/runtime-contracts/usage'
import { Effect, Layer } from 'effect'
import { TestClock } from 'effect/testing'
import { LoadDashboard, LoadQuota, LoadRequests, UsageEvents, ReadInstance, UsageMessage, UsageNoDeps, UsageUrl, usageUrl } from '../src/ui/usage.ts'
import { defaultFilters } from '../src/ui/usage-model.ts'

/**
 * Observe › Usage after dshfiles' Usage page (owner round 28, `plugins/observability/README.md`). The store is
 * real: `usage.record` writes rows into SQLite, and each screen is built from what `usage.dashboard` and
 * `usage.requests` answer there. No fixture stands in for a number.
 */

const day = 86_400_000
/** A fixed "now" on the test clock, mid-afternoon, so the window holds whole days. */
const now = 1_766_000_000_000

const call = (overrides: Partial<UsageRecordInput>): UsageRecordInput => ({
  provider: 'anthropic',
  model: 'anthropic/opus',
  inputTokens: 1_000,
  outputTokens: 100,
  cachedTokens: 600,
  cacheWriteTokens: 100,
  costMicros: 2_000_000,
  measured: true,
  purpose: 'agent',
  ...overrides,
})

const store = Layer.orDie(sqlUsageStore.pipe(Layer.provide(SqliteClient.layer({ filename: ':memory:' }))))

/**
 * A kernel over that store.
 * SAFETY: `makeKernel` builds the runner's full kernel; these tests drive only the usage operations it carries.
 */
const realKernel = Effect.map(makeKernel([usagePlugin]), kernel => kernel as KernelShape)

const recordAt = (kernel: KernelShape, at: number, input: Partial<UsageRecordInput> & { readonly thread?: string }) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(at)
    yield* kernel
      .invoke(usageRecord, call(input))
      .pipe(withInvocation(agent('agent:a', { scope: input.thread === undefined ? {} : { thread: input.thread }, correlationId: 'c' })))
  })

/** Two models, two accounts, two threads, a compaction and a failure in this window; one cheaper call the week before. */
const seed = (kernel: KernelShape) =>
  Effect.gen(function* () {
    yield* recordAt(kernel, now - 9 * day, { costMicros: 1_000_000 })
    yield* recordAt(kernel, now - 2 * day, { thread: 't1', account: 'claude-work', project: '/src/notrecode', ttftMs: 400, durationMs: 4_000 })
    yield* recordAt(kernel, now - day, { thread: 't1', account: 'claude-work', project: '/src/notrecode', ttftMs: 600, durationMs: 6_000 })
    yield* recordAt(kernel, now - day, {
      thread: 't2',
      model: 'openai/gpt',
      provider: 'openai',
      account: 'openai-api',
      project: '/src/web',
      costMicros: 500_000,
      purpose: 'compaction',
    })
    yield* recordAt(kernel, now - 3_600_000, {
      thread: 't2',
      model: 'openai/gpt',
      provider: 'openai',
      outcome: 'failed',
      reason: 'rate-limited',
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      cacheWriteTokens: 0,
      costMicros: 0,
    })
  })

const window = UsageUrl.windowOf(defaultFilters, now)

/** The three `usage.report` groupings the cache hit card draws, from the same kernel as the dashboard. */
const cacheOf = (kernel: KernelShape) =>
  Effect.map(
    Effect.all({
      model: kernel.invoke(usageReport, { groupBy: 'model', ...window }),
      account: kernel.invoke(usageReport, { groupBy: 'account', ...window }),
      harness: kernel.invoke(usageReport, { groupBy: 'participant', ...window }),
    }),
    reports => ({ model: reports.model.groups, account: reports.account.groups, harness: reports.harness.groups }),
  )

const dashboardOf = (kernel: KernelShape) =>
  Effect.map(
    Effect.all([
      kernel.invoke(usageDashboard, {
        ...window,
        grain: 'day',
        group: 'model',
        utcOffsetMinutes: -new Date(now).getTimezoneOffset(),
      }),
      cacheOf(kernel),
    ]),
    ([dashboard, cache]) =>
      UsageMessage.LoadedDashboard({
        key: UsageUrl.dashboardKey(defaultFilters),
        dashboard,
        cache,
        titles: { t1: 'Port the usage page', t2: 'Fix the web build' },
        now,
      }),
  )

describe('Usage overview over the real store', () => {
  it.effect('draws the totals against the previous week, the charts, the table, the calendar and the costliest threads', () =>
    Effect.gen(function* () {
      globalThis.history.replaceState(null, '', '/')
      const kernel = yield* realKernel
      yield* seed(kernel)
      const s = yield* HtmlScene.make(UsageNoDeps, {})
      s.resolve(ReadInstance, UsageMessage.Placed({ scope: '' }))
        .resolve(usageUrl.reading, usageUrl.defaults)
        .expect(Locator.attr('data-usage-loading', ''))
        .toExist()
        .resolve(LoadDashboard, yield* dashboardOf(kernel))
        .expect(Locator.attr('id', 'usage-total-cost'))
        // $4.50 this week against $1.00 the week before.
        .toHaveText('Cost$4.50↑ 350%vs previous period')
        .expect(Locator.attr('id', 'usage-total-requests'))
        .toHaveText('Requests4↑ 300%vs previous period')
        .expect(Locator.attr('id', 'usage-chart'))
        .toExist()
        .expect(Locator.attr('id', 'usage-where-map'))
        .toExist()
        .expect(Locator.attr('id', 'usage-calendar-grid'))
        .toExist()
        .expect(Locator.attr('id', 'usage-tokens-chart'))
        .toExist()
        .expect(Locator.attr('id', 'usage-latency-chart'))
        .toExist()
        // The section notes read as words: a formatter's name never lands in the copy.
        .expect(Locator.text('of input tokens read from the cache'))
        .toExist()
        .expect(Locator.text('Time to first token and duration, answered calls'))
        .toExist()
        .expect(Locator.text('UsageFormat.'))
        .toBeAbsent()
        // Costliest first: opus's $4.00 above gpt's $0.50, each with its share of the window.
        .expect(Locator.attr('data-key', 'anthropic/opus'))
        .toExist()
        .expect(Locator.text('Port the usage page'))
        .toExist()
        .click(HtmlLocator.role('button', { name: /Port the usage page/ }))
        .emitted(UsageEvents.RunCommand({ command: 'thread.open', input: { threadId: 't1', title: 'Port the usage page' } }))
    }).pipe(Effect.provide(store)),
  )

  it.effect('draws cache hit per model, account and harness from the window’s usage reports', () =>
    Effect.gen(function* () {
      globalThis.history.replaceState(null, '', '/')
      const kernel = yield* realKernel
      yield* seed(kernel)
      const s = yield* HtmlScene.make(UsageNoDeps, {})
      s.resolve(ReadInstance, UsageMessage.Placed({ scope: '' }))
        .resolve(usageUrl.reading, usageUrl.defaults)
        .resolve(LoadDashboard, yield* dashboardOf(kernel))
        .expect(Locator.attr('id', 'usage-cache-hit'))
        .toExist()
        .expect(Locator.attr('data-part', 'usage-cache-row'))
        .toExist()
        .expect(Locator.attr('data-group', 'model'))
        .toExist()
        .expect(Locator.text('Harness'))
        .toExist()
        .expect(Locator.text('60%'))
        .toExist()
    }).pipe(Effect.provide(store)),
  )

  it.effect('“Where it went” splits the same window by account and by purpose without another read', () =>
    Effect.gen(function* () {
      globalThis.history.replaceState(null, '', '/')
      const kernel = yield* realKernel
      yield* seed(kernel)
      const s = yield* Story.make(UsageNoDeps, {})
      s.resolve(ReadInstance, UsageMessage.Placed({ scope: '' })).resolve(usageUrl.reading, usageUrl.defaults)
      s.resolve(LoadDashboard, yield* dashboardOf(kernel))
      s.send(UsageMessage.ChoseShare({ share: 'purpose' }))
      const purposes = s.model.dashboard?.shares.purpose.map(share => [share.key, share.costMicros])
      assert.deepStrictEqual(purposes, [
        ['agent', 4_000_000],
        ['compaction', 500_000],
      ])
      assert.strictEqual(s.model.share, 'purpose')
    }).pipe(Effect.provide(store)),
  )

  it.effect('a link names the tab, range, group and purpose it opens on, and a choice writes them back', () =>
    Effect.gen(function* () {
      globalThis.history.replaceState(null, '', '/?p.usage.tab=requests&p.usage.range=30d&p.usage.purpose=agent&p.usage.outcome=failed')
      const s = yield* Story.make(UsageNoDeps, {})
      s.resolve(ReadInstance, UsageMessage.Placed({ scope: '' })).resolve(usageUrl.reading, Effect.runSync(usageUrl.read))
      assert.deepStrictEqual(
        [s.model.tab, s.model.filters.range, s.model.filters.purpose, s.model.requestFilters.outcome],
        ['requests', '30d', 'agent', 'failed'],
      )
      // The page's write as its Command runs it: this view's values, under this panel's names.
      const written = () => {
        const view = {
          tab: s.model.tab,
          filters: s.model.filters,
          requests: s.model.requestFilters,
          sorts: UsageUrl.sortsOf(s.model),
        }
        s.expectHas(UsageUrl.save({ ...view, mode: 'push' }))
        Effect.runSync(usageUrl.write(UsageUrl.valuesOf(view), 'push'))
        s.resolve(usageUrl.writing, undefined)
      }
      s.send(UsageMessage.ChoseGroup({ group: 'project' }))
      written()
      assert.include(globalThis.location.search, 'p.usage.group=project')
      s.send(UsageMessage.ChoseRange({ range: '7d' }))
      written()
      assert.notInclude(globalThis.location.search, 'p.usage.range=', 'the default range is never written')
      // Each choice switched the one read in flight: settle the last.
      s.resolve(LoadRequests, UsageMessage.FailedLoad({ part: 'requests', key: 'settled', message: '' }))
      globalThis.history.replaceState(null, '', '/')
    }),
  )

  it.effect('an answer to an older filter set is dropped, never drawn over the newer one', () =>
    Effect.gen(function* () {
      globalThis.history.replaceState(null, '', '/')
      const kernel = yield* realKernel
      yield* seed(kernel)
      const s = yield* Story.make(UsageNoDeps, {})
      s.resolve(ReadInstance, UsageMessage.Placed({ scope: '' })).resolve(usageUrl.reading, usageUrl.defaults)
      const stale = yield* dashboardOf(kernel)
      s.send(UsageMessage.ChoseRange({ range: '30d' }))
      s.resolve(usageUrl.writing, undefined)
      s.send(stale)
      assert.isNull(s.model.dashboard, 'the 7-day answer arrived after the person chose 30 days')
      s.resolve(LoadDashboard, UsageMessage.FailedLoad({ part: 'dashboard', key: 'settled', message: '' }))
      globalThis.history.replaceState(null, '', '/')
    }).pipe(Effect.provide(store)),
  )
})

describe('Usage requests over the real store', () => {
  it.effect('Quota with no AI account offers the AI accounts panel', () =>
    Effect.gen(function* () {
      globalThis.history.replaceState(null, '', '/?p.usage.tab=quota')
      const s = yield* HtmlScene.make(UsageNoDeps, {})
      s.resolve(ReadInstance, UsageMessage.Placed({ scope: '' }))
        .resolve(usageUrl.reading, Effect.runSync(usageUrl.read))
        .resolve(LoadQuota, UsageMessage.LoadedQuota({ accounts: [] }))
        .resolve(LoadDashboard, yield* dashboardOf(yield* realKernel))
        .expect(Locator.text('No AI account yet'))
        .toExist()
        .click(HtmlLocator.role('button', { name: 'Open AI accounts' }))
        .emitted(UsageEvents.OpenPanel({ kind: 'ai-accounts', params: {} }))
    }).pipe(Effect.provide(store)),
  )

  it.effect('lists each call with its status, counts every outcome, and narrows to the failures', () =>
    Effect.gen(function* () {
      globalThis.history.replaceState(null, '', '/?p.usage.tab=requests')
      const kernel = yield* realKernel
      yield* seed(kernel)
      const page = yield* kernel.invoke(usageRequests, { ...UsageUrl.windowOf(defaultFilters, now), limit: 50, offset: 0 })
      const requests = { outcome: '', search: '' } as const
      const s = yield* HtmlScene.make(UsageNoDeps, {})
      s.resolve(ReadInstance, UsageMessage.Placed({ scope: '' }))
        .resolve(usageUrl.reading, Effect.runSync(usageUrl.read))
        .resolve(
          LoadRequests,
          UsageMessage.LoadedRequests({
            key: UsageUrl.requestsKey(defaultFilters, requests, 0),
            ...page,
            titles: { t2: 'Fix the web build' },
            append: false,
            now,
          }),
        )
        .expect(Locator.attr('data-usage-outcome', ''))
        .toHaveText('All 4')
        .expect(Locator.attr('data-usage-outcome', 'failed'))
        .toHaveText('Failed 1')
        .expect(Locator.attr('data-outcome', 'failed'))
        .toExist()
        .expect(Locator.text('rate-limited'))
        .toExist()
      assert.deepStrictEqual(
        page.requests.map(entry => entry.outcome),
        ['failed', 'succeeded', 'succeeded', 'succeeded'],
      )
      globalThis.history.replaceState(null, '', '/')
    }).pipe(Effect.provide(store)),
  )
})
