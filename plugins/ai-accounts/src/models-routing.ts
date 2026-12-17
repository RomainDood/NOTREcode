import { contribute } from '@notrecode/kernel/contribution'
import { type InvokeError } from '@notrecode/kernel/errors'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { ModelError, type ModelPart, type ModelRequest, modelsAccount, modelsInvoke, modelsList, modelsPayers, providerOf } from '@notrecode/models'
import { Effect, Option, Ref, Result, Stream } from 'effect'
import { type Account, type AccountView, accountsList, accountsMarkRefused, accountsSelect, localHost } from './contracts.ts'

type Next = (request: ModelRequest) => Stream.Stream<ModelPart, ModelError | InvokeError, Kernel>

const refusals: ReadonlySet<string> = new Set(['quota', 'auth'])

const modelAccountOf = (account: Account) =>
  account.provider === null || account.secret === null ? null : { id: account.id, provider: account.provider, apiKey: account.secret }

/** Every API-key row known here, local or on a fleet worker: only a pinned id needs to see a remote one, to refuse it. */
const apiAccountRows = Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(accountsList, { kind: 'api' }).pipe(Effect.orElseSucceed(() => [])))

/**
 * The API-key rows this installation can pay from: a row on a fleet worker keeps its key on that worker, so it is never
 * this installation's inventory. Enabled or not, a provider with a local row is routed by this plugin; one without keeps
 * `models.accounts`, the configured local keys.
 */
const apiAccountsFor = (provider: string) =>
  Effect.map(apiAccountRows, views => views.filter(view => view.account.provider === provider && view.account.host === localHost))

const accountErrorTags = ['AccountNotFound', 'AccountExists', 'InvalidAccount', 'IdentityMismatch', 'AccountCliFailure', 'AccountStoreFailure'] as const

/** What stops an explicitly pinned account from paying, with the next step; built before its secret is resolved. */
interface PinRefusal {
  readonly reason: 'quota' | 'auth' | 'missing-account'
  readonly message: string
  readonly hint: string
}

/**
 * A pin selects an account, it does not vouch for it: the account must live on this installation and be managed for the
 * model's own provider, enabled, signed in and unspent. Never carries the account's secret reference or a key: ids and
 * counts only, plus the host a nonlocal row lives on.
 */
const pinRefusal = (provider: string, view: AccountView, model: string): PinRefusal | null => {
  const account = view.account
  if (account.models !== undefined && !account.models.includes(model)) {
    const list = account.models.join(', ')
    return {
      reason: 'missing-account',
      message: `account ${account.id} allows only ${list}, not ${model}`,
      hint: `Route to one of ${list}, or change the list with notre accounts update ${account.id} --models …`,
    }
  }
  if (account.host !== localHost)
    return {
      reason: 'missing-account',
      message: `account ${account.id} lives on worker ${account.host}, not on this installation: its key is never resolved here`,
      hint: `Pin a local account for ${provider} (notre accounts list shows the host of each one), or run this call on ${account.host} where that account's key lives.`,
    }
  if (account.provider !== provider)
    return {
      reason: 'missing-account',
      message: `account ${account.id} is managed for provider ${account.provider ?? 'none'}, not ${provider}`,
      hint: `Pin an account that pays for ${provider}; notre accounts list shows the provider of each one.`,
    }
  if (!account.enabled)
    return {
      reason: 'missing-account',
      message: `account ${account.id} is disabled`,
      hint: `Enable it with notre accounts enable ${account.id}, then retry, or pin another account.`,
    }
  if (view.auth?.state === 'unauthenticated')
    return {
      reason: 'auth',
      message: `account ${account.id} is signed out: ${view.auth.detail}`,
      hint: `Sign it in again with notre accounts login ${account.id}, then retry, or pin another account.`,
    }
  if (view.quota?.exhausted === true)
    return {
      reason: 'quota',
      message: `account ${account.id} is spent${view.quota.reason === null ? '' : `: ${view.quota.reason}`}`,
      hint: 'Wait for the plan window to reset, pin another account, or check notre accounts list. A pinned account is never retried as another.',
    }
  return null
}

/**
 * The pinned id from `accounts.list`, or `none` when ai-accounts does not manage it (the settings decide then). Rows on a
 * fleet worker are included on purpose: `pinRefusal` refuses them by host instead of letting the pin read as unmanaged. A
 * read failure is refused, never read as "not managed": that would route a spent pin onto the settings key.
 */
const managedView = (request: ModelRequest, account: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel =>
    kernel.invoke(accountsList, { kind: 'api' }).pipe(
      Effect.map(views => Option.fromNullishOr(views.find(view => view.account.id === account))),
      Effect.mapError(
        error =>
          new ModelError({
            model: request.model,
            provider: providerOf(request.model),
            reason: 'missing-account',
            message: `could not read the accounts ai-accounts manages (${error._tag}); not routing the pinned account ${account} on a guess`,
            hint: 'Check that ai-accounts can read its store (notre accounts list), then retry.',
          }),
      ),
    ),
  )

const pinnedError = (request: ModelRequest, refusal: PinRefusal) =>
  new ModelError({ model: request.model, provider: providerOf(request.model), reason: refusal.reason, message: refusal.message, hint: refusal.hint })

/** An explicit `account` is a pin: it answers on its own terms or fails with why, never on a sibling. */
const routePinned = (next: Next, request: ModelRequest, account: string): Stream.Stream<ModelPart, ModelError | InvokeError, Kernel> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const view = yield* managedView(request, account)

      if (Option.isNone(view)) return next(request)
      const refusal = pinRefusal(providerOf(request.model), view.value, request.model)
      return refusal === null ? next(request) : Stream.fail(pinnedError(request, refusal))
    }),
  )

/**
 * Pins the selected account on the request; when the provider refuses it for quota or credentials before any part
 * streamed, records the refusal (accounts.markRefused) and tries the next one. Band `default` sits inside the models
 * fallback chain (`resilience`), so every account of a model is tried before another model. A named conversation
 * (`cache.key`) routes sticky: its previous account stays while usable.
 */
const routeAccounts = (next: Next, request: ModelRequest): Stream.Stream<ModelPart, ModelError | InvokeError, Kernel> => {
  if (request.account !== undefined) return routePinned(next, request, request.account)
  const provider = providerOf(request.model)
  return Stream.unwrap(
    Effect.gen(function* () {
      if ((yield* apiAccountsFor(provider)).length === 0) return next(request)
      const kernel = yield* Kernel
      // A thread keeps the account it was routed to while that account stays usable: each account has its own prompt
      // cache, so a call that switched accounts mid-conversation would pay a cold prompt. Only a refused or spent
      // account moves the thread to another one, which then stays sticky too.
      const thread = request.cache?.key

      const attempt = (exclude: ReadonlyArray<string>): Stream.Stream<ModelPart, ModelError | InvokeError, Kernel> =>
        Stream.unwrap(
          Effect.gen(function* () {
            const selection = yield* kernel
              .invoke(accountsSelect, {
                kind: 'api',
                provider,
                model: request.model,
                exclude: [...exclude],
                ...(thread === undefined ? {} : { thread, strategy: 'sticky' }),
              })
              .pipe(
                Effect.catchTag('NoAccountAvailable', error =>
                  Effect.fail(
                    new ModelError({
                      model: request.model,
                      provider,
                      reason: exclude.length > 0 ? 'quota' : 'missing-account',
                      message: `no usable ${provider} account: ${error.skipped.map(entry => `${entry.account} (${entry.reason})`).join('; ')}. ${error.hint}`,
                      hint: error.hint,
                    }),
                  ),
                ),
                Effect.catchTag(accountErrorTags, error =>
                  Effect.fail(
                    new ModelError({
                      model: request.model,
                      provider,
                      reason: 'missing-account',
                      message: `could not choose a ${provider} account (${error._tag}); ${error.hint}`,
                      hint: error.hint,
                    }),
                  ),
                ),
              )
            const account = selection.account.id
            const streamed = yield* Ref.make(false)

            return next({ ...request, account }).pipe(
              Stream.tap(() => Ref.set(streamed, true)),
              Stream.catchIf(
                (error): error is ModelError => error instanceof ModelError && refusals.has(error.reason),
                error =>
                  Stream.unwrap(
                    Effect.gen(function* () {
                      if (yield* Ref.get(streamed)) return Stream.fail(error)
                      yield* Effect.ignore(
                        kernel.invoke(accountsMarkRefused, {
                          account,
                          refusal: error.reason === 'auth' ? 'auth' : 'quota',
                          message: error.message.slice(0, 500),
                        }),
                      )
                      yield* Effect.annotateCurrentSpan({ 'account.fallback.from': account, 'account.fallback.reason': error.reason })

                      return attempt([...exclude, account])
                    }),
                  ),
              ),
            )
          }),
        )
      return attempt([])
    }),
  ).pipe(Stream.withSpan('models account route', { attributes: { 'model.provider': provider } }))
}

/** Why a route skips an account, in the two or three words a chip has room for, and when it comes back if known. */
interface SkipWhy {
  readonly reason: string
  readonly until: number | null
}

const shortWhy = (view: AccountView, selection: string | undefined) => {
  if (!view.account.enabled) return { reason: 'turned off', until: null } satisfies SkipWhy
  if (view.quota?.exhausted === true) return { reason: 'spent', until: view.quota.exhaustedUntil } satisfies SkipWhy
  if (view.auth?.state === 'unauthenticated') return { reason: 'signed out', until: null } satisfies SkipWhy
  // `accounts.select` words a skip as `<state>: <detail>`; the state is what a chip shows.
  return { reason: selection?.split(':')[0]?.trim() || 'not usable now', until: null } satisfies SkipWhy
}

/**
 * Every local API-key account for a provider, best first: the usable ones in `accounts.select`'s order, then the others
 * with why (`pinRefusal`'s words, else what the selection skipped them for). A provider with no local row falls through
 * to the settings.
 */
const payersFor = Effect.fn('accounts payers')(function* (provider: string) {
  const kernel = yield* Kernel
  const rows = yield* apiAccountsFor(provider)
  if (rows.length === 0) return Option.none()
  const selected = yield* Effect.result(kernel.invoke(accountsSelect, { kind: 'api', provider }))

  const ranked = Result.isSuccess(selected) ? [selected.success.account.id, ...selected.success.alternatives] : []
  const skipped = Result.isSuccess(selected) ? selected.success.skipped : selected.failure._tag === 'NoAccountAvailable' ? selected.failure.skipped : []
  const usable = ranked.flatMap(id => {
    const row = rows.find(each => each.account.id === id)
    return row === undefined ? [] : [{ id, usable: true, reason: null, until: null, left: row.quota?.remainingPercent ?? null }]
  })
  const others = rows.flatMap(row =>
    ranked.includes(row.account.id)
      ? []
      : [
          {
            id: row.account.id,
            usable: false,
            left: row.quota?.remainingPercent ?? null,
            ...shortWhy(row, skipped.find(entry => entry.account === row.account.id)?.reason),
          },
        ],
  )
  return Option.some([...usable, ...others])
})

/**
 * Routes `models.invoke` through ai-accounts' API-key accounts: `models.account` selects among them, a refusal falls
 * back to the next account, and `models.list` marks providers with an enabled key as available. Loaded with the
 * ai-accounts built-in; contributes nothing when the models plugin is off. Providers without a local API-key account
 * keep the `models.accounts` settings, and a row on a fleet worker is never routed here: its key lives on that worker.
 */
export const aiAccountsModelsPlugin = () =>
  definePlugin({
    id: 'ai-accounts-models',
    version: '0.1.0',
    setup: Effect.succeed([
      whenLoaded(
        contribute(modelsAccount).impl({
          name: 'accounts',
          strength: 'normal',
          run: (input, previous) =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const fallThrough = Option.match(previous, { onNone: () => Effect.succeed(null), onSome: settings => settings(input) })
              if (input.account !== undefined) {
                // The pin is looked up among every row, not the local ones: a known remote id is refused, never unknown,
                // because falling through would hand the call to a configured key it was not pinned to.
                const pinned = (yield* apiAccountRows).find(view => view.account.id === input.account)
                if (pinned === undefined) return yield* fallThrough
                // A refused pin resolves to no account: its secret reference is never handed out for a call it cannot pay.
                return pinRefusal(input.provider, pinned, input.model) === null ? modelAccountOf(pinned.account) : null
              }
              if ((yield* apiAccountsFor(input.provider)).length === 0) return yield* fallThrough
              const selection = yield* Effect.option(kernel.invoke(accountsSelect, { kind: 'api', provider: input.provider, model: input.model }))

              return Option.isNone(selection) ? null : modelAccountOf(selection.value.account)
            }),
        }),
      ),
      whenLoaded(
        contribute(modelsPayers).impl({
          name: 'accounts',
          strength: 'normal',
          run: (input, previous) =>
            Effect.flatMap(payersFor(input.provider), found =>
              Option.match(found, {
                onSome: payers => Effect.succeed(payers),
                onNone: () => Option.match(previous, { onNone: () => Effect.succeed([]), onSome: settings => settings(input) }),
              }),
            ),
        }),
      ),
      whenLoaded(contribute(modelsInvoke).around({ name: 'account-route', band: 'default', wrap: next => request => routeAccounts(next, request) })),
      whenLoaded(
        contribute(modelsList).finalize({
          name: 'accounts',
          map: models => {
            // Only a local enabled key makes a provider available here: a remote row's key is not on this installation.
            const local = apiAccountRows.pipe(Effect.map(views => views.filter(view => view.account.enabled && view.account.host === localHost)))
            return Effect.map(local, views => {
              const rowsFor = (provider: string) => views.filter(view => view.account.provider === provider)
              return models.map(model => {
                const rows = rowsFor(model.provider)
                if (rows.length === 0) return model
                const allLimited = rows.every(view => view.account.models !== undefined)
                const allowed = !allLimited || rows.some(view => view.account.models?.includes(model.id) === true)
                return allowed ? { ...model, available: true } : { ...model, available: false }
              })
            })
          },
        }),
      ),
    ]),
  })
