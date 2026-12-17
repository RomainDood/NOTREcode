import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { readinessImpl } from './readiness.ts'
import { modelPicker, modelsEffortCommand, modelsSettingsSection, modelsStatusItems } from './ui-metadata.ts'
import { contribute } from '@notrecode/kernel/contribution'
import { type InvokeError } from '@notrecode/kernel/errors'
import { invoke, Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { usageRecord } from '@notrecode/runtime-contracts/usage'
import { reportHealth } from '@notrecode/observability/health'
import { Cause, Clock, Context, Duration, Effect, ExecutionPlan, Exit, Option, Schema, Stream } from 'effect'
import { HttpClient } from 'effect/http'
import { SqlClient } from 'effect/sql'
import { ModelCatalog } from './catalog.ts'
import { currentSettings, retrySettings } from './config.ts'
import {
  fallbackProviders,
  type Finish,
  ModelError,
  ModelInfo,
  type ModelPart,
  type ModelRecommendation,
  type ModelRequest,
  type ModelRoute,
  ModelRouteAudit,
  modelsAccount,
  modelsCatalogRefresh,
  modelsInvoke,
  modelsLimits,
  modelsList,
  modelsListRender,
  modelsReadiness,
  modelsRecommend,
  providerOf,
  type RouteAttempt,
} from './contracts.ts'
import { renderOutput } from '@notrecode/runtime-contracts/render'
import { planRoutes } from './routes.ts'
import { modelsPayers, modelsRoutes, type RouteAttemptPlan } from './routes-contracts.ts'
import { type ModelProvider, modelsProviders } from './providers-contracts.ts'
import { modelsFallbacksGet, modelsFallbacksSet, modelsRouteGet, modelsRouteSet } from './picker-contracts.ts'
import { pickerSettingsContributions } from './picker-settings.ts'

/** Providers whose key buys a plan: every catalog row under their prefix is a model the key may call. */
const planProviders: ReadonlyArray<string> = ['opencode-go']

/** Set on the nested calls a fallback chain makes, so a later model's own chain does not expand again. */
const InsideFallback = Context.Reference<boolean>('notrecode/models/InsideFallback', { defaultValue: () => false })

/** Which fallback step the running call belongs to: the chain supplies it, so every wrapper reports the same rung. */
const CurrentRung = Context.Reference<number>('notrecode/models/CurrentRung', { defaultValue: () => 0 })

const isRetryable = (error: unknown): boolean => error instanceof ModelError && error.retryable

/** A refusal that belongs to the account, not the model: another account may still pay. */
const accountRefusals: ReadonlySet<string> = new Set(['quota', 'auth', 'missing-account'])
const isAccountRefusal = (error: unknown): error is ModelError => error instanceof ModelError && accountRefusals.has(error.reason)

/** A `models.fallbacks` entry as a route: a bare id is any account. */
const routeOf = (entry: string | ModelRoute): ModelRoute => (typeof entry === 'string' ? { model: entry } : entry)

/** The account that paid, when one did: a provider billed directly records no account, never an empty one. */
const accountOf = (account: string | null) => (account === null ? EMPTY_ATTRIBUTION : { account })

/** Shared so a provider with no account spreads a constant, not a fresh empty object per call. */
const EMPTY_ATTRIBUTION: Readonly<Record<string, never>> = {}

/** Reports one call to `usage.record`. The tokens are spent either way: a broken meter must not discard the answer. */
const record = (input: typeof usageRecord.input.Type) =>
  invoke(usageRecord, input).pipe(
    // Budgets see the gap as missing usage.
    Effect.catch(error =>
      Effect.andThen(
        Effect.logWarning('usage.record failed; this call is not counted against budgets', { model: input.model, error: String(error) }),
        reportHealth({
          source: 'usage.record',
          problem: 'a model call was not recorded, so usage reports and budgets miss it',
          hint: 'Check that the SQLite database under NOTRECODE_HOME is writable (usage.report shows what was recorded), then retry.',
          error,
        }),
      ),
    ),
  )

/** What one call's timing and purpose add to its usage row: measured on the stream the caller consumes. */
interface CallTiming {
  readonly purpose: NonNullable<ModelRequest['purpose']> | undefined
  readonly started: number
  readonly firstPartAt: number | undefined
}

const timingOf = (timing: CallTiming, now: number) => ({
  ...(timing.purpose === undefined ? EMPTY_ATTRIBUTION : { purpose: timing.purpose }),
  durationMs: Math.max(0, now - timing.started),
  ...(timing.firstPartAt === undefined ? EMPTY_ATTRIBUTION : { ttftMs: Math.max(0, timing.firstPartAt - timing.started) }),
})

const recordFinish = (part: Finish, timing: CallTiming, now: number) =>
  record({
    provider: part.provider,
    model: part.model,
    ...accountOf(part.account),
    inputTokens: part.usage.inputTokens,
    outputTokens: part.usage.outputTokens,
    cachedTokens: part.usage.cachedTokens,
    cacheWriteTokens: part.usage.cacheWriteTokens,
    reasoningTokens: part.usage.reasoningTokens,
    costMicros: part.costMicros,
    measured: part.measured,
    reason: part.reason,
    ...timingOf(timing, now),
  })

/**
 * A call that ended without a Finish: a typed failure, or the caller stopping it. No tokens were reported, so the row
 * counts a request and its time only; a stop before anything streamed is not a request anyone saw, so it records nothing.
 */
const recordUnfinished = (request: ModelRequest, exit: Exit.Exit<unknown, unknown>, timing: CallTiming, now: number) => {
  if (Exit.isSuccess(exit)) return Effect.void
  const error = Exit.findErrorOption(exit)
  const failed = error._tag === 'Some' && error.value instanceof ModelError ? error.value : undefined
  if (failed === undefined && timing.firstPartAt === undefined) return Effect.void
  return record({
    provider: failed?.provider ?? providerOf(request.model),
    model: failed?.model ?? request.model,
    ...(request.account === undefined ? EMPTY_ATTRIBUTION : { account: request.account }),
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    costMicros: 0,
    measured: false,
    outcome: failed === undefined ? 'aborted' : 'failed',
    ...(failed === undefined ? EMPTY_ATTRIBUTION : { reason: failed.reason }),
    ...timingOf(timing, now),
  })
}

const decodeModelList = Schema.decodeUnknownOption(Schema.Array(ModelInfo))
const isFallback = (model: ModelInfo) => fallbackProviders.some(provider => provider === model.provider)
const priceOf = (model: ModelInfo) => (model.price === null ? Number.POSITIVE_INFINITY : model.price.inputPerMillion + model.price.outputPerMillion)

/** Names people know the bundled providers by; another provider shows its id with a capital. */
const providerLabels = new Map<string, string>([
  ['anthropic', 'Anthropic'],
  ['deepseek', 'DeepSeek'],
  ['mistral', 'Mistral'],
  ['offline', 'Offline (tests)'],
  ['openai', 'OpenAI'],
  ['opencode-go', 'OpenCode Go'],
  ['openrouter', 'OpenRouter'],
  ['scripted', 'Scripted'],
])

/** One row of `models.list` as a person reads it: whether a provider answers it, then its id, provider and price. */
const modelListRow =
  '{available|yes:ready}{available|no:no account}\t{id}\t{provider}\t{price|missing:price unknown}[[{price.inputPerMillion|dollars}/M in · {price.outputPerMillion|dollars}/M out[[ · cached {price.cachedInputPerMillion|dollars}]]]]'

/** `models.list`'s declared text, kept as data here and rendered by the `models.list.render` Formatter. */
const modelListSpec = {
  _tag: 'Text' as const,
  lines: [
    {
      each: '',
      lines: [modelListRow],
      empty:
        '[[no model from provider {@input.provider}; `notre models list` shows every provider.]]{@input.provider|missing:no models; configure plugins.builtin.models.config.accounts, or set NOTRECODE_SCRIPTED_MODEL for a scripted model.}',
    },
  ],
}

/** One row per provider `models.list` names, in the order it first appears. */
const providersOf = (models: ReadonlyArray<ModelInfo>): ReadonlyArray<ModelProvider> => {
  const byId = new Map<string, ModelProvider>()
  for (const model of models) {
    const known = byId.get(model.provider)
    byId.set(model.provider, {
      id: model.provider,
      label: providerLabels.get(model.provider) ?? `${model.provider.slice(0, 1).toUpperCase()}${model.provider.slice(1)}`,
      models: (known?.models ?? 0) + 1,
      available: (known?.available ?? false) || model.available,
      keyVariable: known?.keyVariable ?? model.keyVariable ?? null,
    })
  }
  return [...byId.values()]
}

/**
 * What a model costs the account. Every row of a flat-price plan costs what its curated row costs, so a plan's catalog
 * rows never win on their pay-as-you-go list price.
 */
const costOf = (models: ReadonlyArray<ModelInfo>) => {
  const planCost = new Map<string, number>()
  for (const model of models)
    if (model.plan === 'curated') planCost.set(model.provider, Math.min(planCost.get(model.provider) ?? Number.POSITIVE_INFINITY, priceOf(model)))
  return (model: ModelInfo) => (model.plan === undefined ? priceOf(model) : (planCost.get(model.provider) ?? priceOf(model)))
}

/**
 * Within one cost: a plan's curated row first, then its catalog rows by capability tier. The catalog's list price is the
 * only tier it records, so the dearer row ranks higher there.
 */
const planOrder = (left: ModelInfo, right: ModelInfo) =>
  Number(left.plan === 'catalog') - Number(right.plan === 'catalog') ||
  (left.plan === 'catalog' && right.plan === 'catalog' ? priceOf(right) - priceOf(left) : 0)

/**
 * The cheapest available real model (priced ones first; a flat plan's rows at one cost, its curated row first; then by
 * id), else a loaded test fallback (scripted, offline), else none: a live install never offers the offline demo, it
 * names how to add an account instead.
 */
const recommend = (models: ReadonlyArray<ModelInfo>): ModelRecommendation => {
  const cost = costOf(models)
  const real = models
    .filter(model => model.available && !isFallback(model))
    .toSorted((left, right) => cost(left) - cost(right) || planOrder(left, right) || left.id.localeCompare(right.id))
  const fallbacks = fallbackProviders.flatMap(provider => models.filter(model => model.available && model.provider === provider).map(model => model.id))
  const choices = [...real.map(model => model.id), ...fallbacks]
  const starts = real.map(model => ({ id: model.id, name: model.id, pitch: providerLabels.get(model.provider) ?? model.provider }))
  // Only `offline` is the demo that answers "add a model": a scripted provider answers a real prompt from its file.
  const usable = models.some(model => model.available && model.provider !== 'offline')
  const first = real[0]
  if (first !== undefined)
    return {
      recommended: first.id,
      choices,
      starts,
      fallback: false,
      usable,
      reason: first.price === null ? `${first.id}: available, price unknown` : `${first.id}: the cheapest available model`,
    }
  const recommended = choices[0] ?? null
  return {
    recommended,
    choices,
    starts,
    fallback: true,
    usable,
    reason:
      recommended === null
        ? 'no model account is configured: add an account (notre setup, or notre accounts add) and pick again'
        : `no model account is configured, so ${recommended} answers without a provider; add an account (notre setup, or notre accounts add) and pick again`,
  }
}

/**
 * Owns the `models.*` contracts. Providers are separate plugins (`anthropicProvider`, `scriptedModels`, …) that
 * contribute the `models.invoke` impl for their prefix and their catalog to `models.list`.
 *
 * Contributions: `usage` records each Finish through `usage.record` (on by default, `usage: false` turns it off);
 * `fallback` runs a request's own `fallbacks` (an agent's routes), else the configured chain for its model; `reasoning-default` fills the
 * reasoning effort a request leaves out from `models.reasoningEfforts`, only when that setting lists one; `retry`
 * waits out a rate limit (on by default, `models.retry.retries: 0` turns it off); `catalog-limits` adds the context
 * window, maximum output and (when no provider or `models.prices` knows it) the price from the model catalog.
 */
export const modelsPlugin = (options: { readonly usage?: boolean } = {}) =>
  definePlugin({
    id: 'models',
    version: '1.0.0',
    operations: [
      modelsList,
      modelsListRender,
      modelsInvoke,
      modelsAccount,
      modelsPayers,
      modelsRoutes,
      modelsRecommend,
      modelsReadiness,
      modelsLimits,
      modelsCatalogRefresh,
      modelsProviders,
      modelsRouteGet,
      modelsRouteSet,
      modelsFallbacksGet,
      modelsFallbacksSet,
    ],
    setup: Effect.gen(function* () {
      const settings = yield* currentSettings
      const chains = new Map((settings.fallbacks ?? []).map(chain => [routeOf(chain[0]).model, chain.map(routeOf)]))
      const attempts = settings.attemptsPerModel ?? 1
      const efforts = settings.reasoningEfforts ?? {}
      const retry = retrySettings(settings)
      const sql = yield* Effect.serviceOption(SqlClient.SqlClient)
      const http = yield* Effect.serviceOption(HttpClient.HttpClient)
      const catalog = yield* ModelCatalog.make({ url: settings.catalog?.url ?? ModelCatalog.defaultUrl, sql, http })

      const fallback = contribute(modelsInvoke).around({
        name: 'fallback',
        band: 'resilience',
        wrap: next => request => {
          // A request naming its own routes chose who may pay for each. Otherwise a pinned account pays for one route:
          // retrying it is fine, spending another model's money is not.
          const { routes, ...asked } = request
          const pinned: ModelRoute = request.account === undefined ? { model: request.model } : { model: request.model, account: request.account }
          const own = routes === undefined || routes.length === 0 ? undefined : routes[0]?.model === request.model ? routes : [pinned, ...routes]
          const configured = request.account === undefined ? chains.get(request.model) : undefined
          const chain = own ?? configured
          if (!chain) return next(asked)
          return Stream.unwrap(
            Effect.gen(function* () {
              if (yield* InsideFallback) return next(asked)
              const kernel = yield* Kernel
              const planned = yield* kernel.invoke(modelsRoutes, { routes: chain })

              const [first, ...rest] = planned.attempts
              if (first === undefined)
                return Stream.fail(
                  new ModelError({
                    model: request.model,
                    provider: providerOf(request.model),
                    reason: 'missing-account',
                    message: `no account can pay for ${request.model} now: ${planned.skipped.map(skip => `${skip.account} (${skip.reason})`).join('; ')}`,
                    hint: 'Sign an account in or turn one on (notre accounts list), wait for a spent one to reset, or add a route another account pays for.',
                  }),
                )
              const steps = [first, ...rest]
              let failure: { readonly model: string; readonly reason: string } | undefined
              // An account refused once (spent, signed out) is not asked again in this call, whatever model a later step names.
              const refused = new Map<string, ModelError>()
              const attempt = (route: RouteAttemptPlan, rung: number) => {
                const earlier = route.account === null ? undefined : refused.get(route.account)
                if (earlier !== undefined) return Stream.fail(earlier)
                const { account: _asked, ...unpinned } = asked
                const input: ModelRequest =
                  route.account === null ? { ...unpinned, model: route.model } : { ...unpinned, model: route.model, account: route.account }
                const model = route.model
                const nest = Stream.provideService(CurrentRung, rung)
                const parts: Stream.Stream<ModelPart, ModelError | InvokeError, Kernel> =
                  rung === 0 ? next(input).pipe(nest) : kernel.stream(modelsInvoke, input).pipe(Stream.provideService(InsideFallback, true), nest)
                return parts.pipe(
                  Stream.tapError(error =>
                    Effect.sync(() => {
                      failure = { model, reason: error instanceof ModelError ? error.reason : String(error) }
                      if (route.account !== null && isAccountRefusal(error)) refused.set(route.account, error)
                    }),
                  ),
                )
              }
              // A step's `while` sees the failure before it. A refused account moves on to a step paid by another account
              // nobody refused yet. A transient failure (overloaded, rate limited, …) never switches accounts mid-thread:
              // each account has its own prompt cache, so a thread stays on the account it is warm on and the caller's
              // retry (or this route's) waits the failure out instead of paying a cold prompt on another account.
              const tries = (from: RouteAttemptPlan, to: RouteAttemptPlan) => (error: unknown) => {
                if (isAccountRefusal(error)) return to.account !== null && !refused.has(to.account)
                if (!isRetryable(error)) return false
                return to.account === from.account
              }
              const plan = ExecutionPlan.make(
                { provide: Context.empty(), attempts, while: isRetryable },
                ...rest.map((step, index) => ({ provide: Context.empty(), attempts, while: tries(steps[index] ?? first, step) })),
              )
              const attempted = Stream.unwrap(
                Effect.gen(function* () {
                  const metadata = yield* ExecutionPlan.CurrentMetadata
                  const route = steps[metadata.stepIndex] ?? first
                  if (failure) yield* Effect.annotateCurrentSpan({ 'fallback.from': failure.model, 'fallback.reason': failure.reason })
                  yield* Effect.annotateCurrentSpan({ 'model.id': route.model })

                  return attempt(route, metadata.stepIndex)
                }),
              )
              return attempted.pipe(
                Stream.withExecutionPlan(plan, { preventFallbackOnPartialStream: true }),
                Stream.tap(part =>
                  part._tag === 'Finish' ? Effect.annotateCurrentSpan({ 'model.provider': part.provider, 'model.id': part.model }) : Effect.void,
                ),
                // The caller records a model change from this: which model failed and why the chain moved on.
                Stream.map(part =>
                  part._tag === 'Finish' && failure !== undefined && part.model !== request.model
                    ? { ...part, fallbackFrom: { model: failure.model, reason: failure.reason } }
                    : part,
                ),
              )
            }),
          ).pipe(
            Stream.withSpan('models fallback', {
              attributes: { 'model.requested': request.model, 'fallback.chain': chain.map(route => route.model).join(',') },
            }),
          )
        },
      })

      /** The wait this attempt schedules, or `undefined` when nothing follows it on the same route. */
      const nextDelay = (error: ModelError, number: number): number | undefined => {
        if (!error.retryable || number >= retry.retries) return undefined
        const delay = error.retryAfterMillis ?? retry.baseDelayMillis * 2 ** number
        return delay > retry.maxDelayMillis ? undefined : delay
      }

      /**
       * Waits out a rate limit or an overload before giving up: the delay the provider asked for, else exponential
       * backoff. Never replays a stream that already emitted a part (two answers would mix), never waits longer than
       * `maxDelayMillis` (the fallback chain moves on instead), and runs inside `fallback` so each chain step retries
       * first. `Stream.retry` cannot do this: it would restart a partial stream.
       *
       * It is also where one attempted call becomes one `RouteAttempt`: it is the only wrapper that sees a single call
       * end and the wait it leaves behind, so a caller providing a `ModelRouteAudit` sink learns the whole route.
       */
      // Inside `fallback`, so each route retries before the next one runs.
      const ordering = { after: ['models/fallback'] }
      const retryAround = contribute(modelsInvoke).around({
        name: 'retry',
        band: 'resilience',
        ...ordering,
        wrap: next => request =>
          Stream.unwrap(
            Effect.gen(function* () {
              const audit = yield* ModelRouteAudit
              const rung = yield* CurrentRung

              const attempt = (number: number): Stream.Stream<ModelPart, ModelError | InvokeError, Kernel> =>
                Stream.suspend(() => {
                  let emitted = false
                  let failure: ModelError | undefined
                  /** One terminal fact per attempted call: what this call was, how it ended, and what follows it. */
                  const report = (exit: Exit.Exit<unknown, ModelError | InvokeError>): Effect.Effect<void> => {
                    if (audit === undefined) return Effect.void
                    const outcome: RouteAttempt['outcome'] = Exit.isSuccess(exit) ? 'finished' : Cause.hasInterruptsOnly(exit.cause) ? 'interrupted' : 'failed'
                    return audit.record({
                      attempt: number,
                      rung,
                      model: request.model,
                      outcome,
                      reason: failure?.reason ?? null,
                      status: failure?.status ?? null,
                      // A wait is only planned when the retry will actually happen: not after a partial stream.
                      nextDelayMillis: failure === undefined || emitted ? null : (nextDelay(failure, number) ?? null),
                    })
                  }
                  const parts = next(request).pipe(
                    Stream.tap(() => Effect.sync(() => (emitted = true))),
                    Stream.tapError(error =>
                      Effect.sync(() => {
                        if (error instanceof ModelError) failure = error
                      }),
                    ),
                  )
                  return (audit === undefined ? parts : parts.pipe(Stream.onExit(report))).pipe(
                    Stream.catchIf(
                      (error): error is ModelError => error instanceof ModelError,
                      error => {
                        const delay = nextDelay(error, number)
                        if (emitted || delay === undefined) return Stream.fail(error)
                        return Stream.fromEffect(
                          Effect.andThen(
                            Effect.annotateCurrentSpan({ 'retry.attempt': number + 1, 'retry.delay_ms': delay }),
                            Effect.sleep(Duration.millis(delay)),
                          ),
                        ).pipe(Stream.drain, Stream.concat(attempt(number + 1)))
                      },
                    ),
                  )
                })
              return attempt(0)
            }),
          ),
      })

      const usage = contribute(modelsInvoke).around({
        name: 'usage',
        band: 'innermost',
        wrap: next => request =>
          Stream.unwrap(
            Effect.map(Clock.currentTimeMillis, started => {
              let timing: CallTiming = { purpose: request.purpose, started, firstPartAt: undefined }
              let finished = false
              return next(request).pipe(
                Stream.tap(part =>
                  Effect.flatMap(Clock.currentTimeMillis, now => {
                    if (part._tag !== 'Finish') {
                      if (timing.firstPartAt === undefined) timing = { ...timing, firstPartAt: now }
                      return Effect.void
                    }
                    finished = true
                    return recordFinish(part, timing, now)
                  }),
                ),
                Stream.onExit(exit => (finished ? Effect.void : Effect.flatMap(Clock.currentTimeMillis, now => recordUnfinished(request, exit, timing, now)))),
              )
            }),
          ),
      })

      const reasoningDefault = contribute(modelsInvoke).around({
        name: 'reasoning-default',
        band: 'innermost',
        wrap: next => request => {
          if (request.reasoningEffort !== undefined) return next(request)
          const effort = efforts[request.model] ?? efforts[providerOf(request.model)]
          return next(effort === undefined ? request : { ...request, reasoningEffort: effort })
        },
      })

      /**
       * A plan provider's key reaches every model the plan serves, so its listing is the catalog's rows for it rather than
       * the one hand row it calls by default. Each joins only when the provider is listed already, as its listed row is.
       */
      const planModels = (
        models: ReadonlyArray<ModelInfo>,
        rows: ReadonlyMap<string, { readonly price: { readonly inputPerMillion: number } | null }>,
      ): ReadonlyArray<ModelInfo> =>
        planProviders.flatMap(provider => {
          const sibling = models.find(model => model.provider === provider)
          if (sibling === undefined) return []
          const listed = new Set(models.map(model => model.id))
          // An unpriced or free row (a preview) stays out: a budget cannot count what nobody priced.
          return [...rows]
            .filter(([id, row]) => id.startsWith(`${provider}/`) && !listed.has(id) && (row.price?.inputPerMillion ?? 0) > 0)
            .map(([id]) => id)
            .map((id): ModelInfo =>
              sibling.keyVariable === undefined
                ? { id, provider, available: sibling.available, price: null, plan: 'catalog' }
                : { id, provider, available: sibling.available, price: null, keyVariable: sibling.keyVariable, plan: 'catalog' },
            )
        })

      /** A database that cannot be read is a defect, not an unknown model: `models.list` and `models.limits` say so loudly. */
      const catalogRows = Effect.orDie(catalog.rows)

      const catalogLimits = contribute(modelsList).finalize({
        name: 'catalog-limits',
        // Finalizers run in reverse band order, so `outermost` lands after every provider's own catalog: the fields it
        // fills sit next to the hand prices, and it only fills a price the providers left null.
        band: 'outermost',
        map: models =>
          Effect.map(catalogRows, rows => {
            const filledOf = (model: ModelInfo): ModelInfo => {
              const row = rows.get(model.id)
              if (row === undefined) return model
              const filled: ModelInfo = { ...model, contextWindow: row.limits.contextWindow, price: model.price ?? row.price }
              // `null` means the catalog lists no output limit: omit the field rather than report one.
              return row.limits.maxOutputTokens === null ? filled : { ...filled, maxOutputTokens: row.limits.maxOutputTokens }
            }
            const curated = models.map((model): ModelInfo => (planProviders.includes(model.provider) ? { ...model, plan: 'curated' } : model))
            return [...curated, ...planModels(models, rows)].map(filledOf)
          }),
      })

      return [
        contributeUi({ plugin: 'models', entries: [modelsSettingsSection, modelPicker, modelsEffortCommand, ...modelsStatusItems] }),
        ...pickerSettingsContributions(),
        readinessImpl,
        contribute(modelsList).impl({ name: 'catalog', strength: 'default', run: () => Effect.succeed([]) }),
        contribute(modelsListRender).impl({
          name: 'text',
          // The human text `models.list` declares as its Formatter render: the model rows, then each signed-in
          // subscription that answers a turn its CLI runs, so a subscription-only installation never reads
          // `no account` on every row and nothing that answers.
          run: input =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const lines = renderOutput({ spec: modelListSpec, output: input.output, input: input.input })?.lines ?? []
              const rows = Option.getOrElse(decodeModelList(input.output), () => [])
              // Only when no provider lists a callable model: an API model already answers, and the rows say so.
              if (rows.some(model => model.available)) return { lines }
              const recommendation = yield* kernel.invoke(modelsRecommend, {}).pipe(Effect.orElseSucceed(() => undefined))

              return {
                lines: [
                  ...lines,
                  ...(recommendation?.answering ?? []).map((sentence): (typeof lines)[number] => ({ status: false, text: `ready\t${sentence}` })),
                ],
              }
            }),
        }),
        contribute(modelsRecommend).impl({
          name: 'cheapest',
          strength: 'default',
          // Best effort: a catalog nobody can read names no available model, so the answer says how to add an account,
          // and the warning says why. `models.recommend` has no error channel on purpose: a
          // person asking for a default model is never refused.
          run: input =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const models = yield* kernel
                .invoke(modelsList, {})
                .pipe(
                  Effect.catch((error): Effect.Effect<ReadonlyArray<ModelInfo>> =>
                    Effect.as(Effect.logWarning(`models.recommend could not read the catalog (${error._tag}); recommending none`), []),
                  ),
                )

              return recommend(input.vision === true ? models.filter(model => model.vision === true) : models)
            }),
        }),
        contribute(modelsProviders).impl({
          name: 'catalog',
          strength: 'default',
          run: () =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const models = yield* kernel
                .invoke(modelsList, {})
                .pipe(
                  Effect.catch((error): Effect.Effect<ReadonlyArray<ModelInfo>> =>
                    Effect.as(Effect.logWarning(`models.providers could not read the catalog (${error._tag}); listing no provider`), []),
                  ),
                )

              return providersOf(models)
            }),
        }),
        contribute(modelsAccount).impl({
          name: 'settings',
          strength: 'default',
          run: input =>
            Effect.succeed(
              (settings.accounts ?? []).find(account =>
                input.account === undefined ? account.provider === input.provider : account.id === input.account && account.provider === input.provider,
              ) ?? null,
            ),
        }),
        contribute(modelsPayers).impl({
          name: 'settings',
          strength: 'default',
          run: input =>
            Effect.succeed(
              (settings.accounts ?? []).flatMap(account =>
                account.provider === input.provider ? [{ id: account.id, usable: true, reason: null, until: null, left: null }] : [],
              ),
            ),
        }),
        contribute(modelsRoutes).impl({
          name: 'plan',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const providers = [...new Set(input.routes.map(route => providerOf(route.model)))]
              // A provider whose payers cannot be read keeps what its routes name: `models.account` decides on the call.
              const read = yield* Effect.forEach(
                providers,
                provider =>
                  kernel.invoke(modelsPayers, { provider }).pipe(
                    Effect.orElseSucceed(() => []),
                    Effect.map(payers => [provider, payers] as const),
                  ),
                { concurrency: 'unbounded' },
              )

              const payers = new Map(read)
              return planRoutes({ routes: input.routes, payersOf: provider => payers.get(provider) ?? [] })
            }),
        }),
        contribute(modelsLimits).impl({
          name: 'catalog',
          strength: 'default',
          run: input => Effect.map(catalogRows, rows => rows.get(input.model)?.limits ?? null),
        }),
        contribute(modelsCatalogRefresh).impl({
          name: 'refresh',
          run: () =>
            catalog.refresh.pipe(
              Effect.tap(result => Effect.annotateCurrentSpan({ 'catalog.models': result.models, 'catalog.skipped': result.skipped })),
              Effect.withSpan('models catalog refresh'),
            ),
        }),
        catalogLimits,
        ...(options.usage === false ? [] : [usage]),
        ...(retry.retries > 0 ? [retryAround] : []),
        fallback,
        ...(Object.keys(efforts).length > 0 ? [reasoningDefault] : []),
      ]
    }),
  })
