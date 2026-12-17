import { assert, describe, it } from '@effect/vitest'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import {
  defineProvider,
  ModelsConfig,
  type ModelsSettings,
  type ModelRequest,
  modelsAccount,
  modelsInvoke,
  modelsList,
  modelsPayers,
  modelsPlugin,
  modelsRoutes,
} from '@notrecode/models'
import { Effect, Redacted, Stream, Tracer } from 'effect'
import { AiError, LanguageModel, type Response } from 'effect/ai'
import { accountsAdd, accountsList, accountsMarkRefused } from '../src/contracts.ts'
import { accountsUpdate } from '../src/panel-contracts.ts'
import { aiAccountsModelsPlugin } from '../src/models-routing.ts'
import { accountsKernel, recordingTracer, sentinel, withEnv } from './harness.ts'

const exhaustedKey = `${sentinel}-exhausted`

/**
 * A provider that refuses one key for quota and answers with the alias of every other one: who paid is visible. Every
 * call it starts is recorded in `hits`, so a test can prove a refused pin sends it nothing at all.
 */
const keyed = (hits: Array<string> = []) =>
  defineProvider({
    id: 'keyed',
    version: '1.0.0',
    needsAccount: true,
    catalog: [{ name: 'm' }],
    languageModel: call =>
      LanguageModel.make({
        generateText: () =>
          Effect.fail(AiError.make({ module: 'Keyed', method: 'generateText', reason: new AiError.InvalidUserInputError({ description: 'stream only' }) })),
        streamText: () => {
          hits.push(call.account?.id ?? 'nobody')
          const key = call.apiKey === undefined ? '' : Redacted.value(call.apiKey)
          if (key === exhaustedKey)
            return Stream.fail(AiError.make({ module: 'Keyed', method: 'streamText', reason: new AiError.QuotaExhaustedError({ metadata: { key } }) }))
          const parts: Array<Response.StreamPartEncoded> = [
            { type: 'text-start', id: 't' },
            { type: 'text-delta', id: 't', delta: `paid by ${call.account?.id ?? 'nobody'}` },
            { type: 'text-end', id: 't' },
            { type: 'finish', reason: 'stop', usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } } },
          ]
          return Stream.fromIterable(parts)
        },
      }),
  })

const keyedProvider = keyed()

const env = { KEY_A: exhaustedKey, KEY_B: `${sentinel}-ok` }

/** The models plugin reads `models.accounts` in its own setup, so a test that configures a local key provides the settings there. */
const withModelsSettings = <R>(settings: ModelsSettings, plugin: Plugin<R | ModelsConfig>): Plugin<R> =>
  definePlugin({
    id: plugin.id,
    version: plugin.version,
    operations: plugin.operations ?? [],
    setup: Effect.provideService(plugin.setup, ModelsConfig, settings),
  })

describe('models.invoke through API-key accounts', () => {
  it.effect('a quota refusal before any output falls back to the next account and records the exhaustion', () =>
    Effect.gen(function* () {
      const { spans, tracer } = recordingTracer()
      const { kernel } = yield* accountsKernel({ plugins: [modelsPlugin({ usage: false }), keyedProvider, aiAccountsModelsPlugin()] })
      yield* kernel.invoke(accountsAdd, { id: 'key-a', kind: 'api', provider: 'keyed', secret: 'secret:KEY_A', priority: 0 })
      yield* kernel.invoke(accountsAdd, { id: 'key-b', kind: 'api', provider: 'keyed', secret: 'secret:KEY_B', priority: 1 })
      const parts = Array.from(
        yield* Stream.runCollect(kernel.stream(modelsInvoke, { model: 'keyed/m', messages: [{ role: 'user', content: 'hi' }] })).pipe(
          withEnv(env),
          Effect.provideService(Tracer.Tracer, tracer),
        ),
      )
      const text = parts.flatMap(part => (part._tag === 'TextDelta' ? [part.delta] : [])).join('')
      assert.strictEqual(text, 'paid by key-b')
      const finish = parts.at(-1)
      assert(finish?._tag === 'Finish')
      assert.strictEqual(finish.account, 'key-b')
      const views = yield* kernel.invoke(accountsList, { kind: 'api' })
      assert.isTrue(views.find(view => view.account.id === 'key-a')?.quota?.exhausted)
      const route = spans.find(span => span.name === 'models account route')
      assert.strictEqual(route?.attributes.get('account.fallback.from'), 'key-a')
      // Neither the provider's message (which echoes the key) nor any span leaks a key.
      const everything = JSON.stringify([views, spans.map(span => ({ name: span.name, attributes: [...span.attributes.entries()], events: span.events }))])
      assert.notInclude(everything, sentinel)

      // The next call skips the exhausted key without trying it.
      const again = Array.from(
        yield* Stream.runCollect(kernel.stream(modelsInvoke, { model: 'keyed/m', messages: [{ role: 'user', content: 'again' }] })).pipe(withEnv(env)),
      )
      assert.strictEqual(again.flatMap(part => (part._tag === 'TextDelta' ? [part.delta] : [])).join(''), 'paid by key-b')
    }),
  )

  it.effect('every account refused: one models error naming each account and the way out, never a key', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel({ plugins: [modelsPlugin({ usage: false }), keyedProvider, aiAccountsModelsPlugin()] })
      yield* kernel.invoke(accountsAdd, { id: 'key-a', kind: 'api', provider: 'keyed', secret: 'secret:KEY_A' })
      const error = yield* Effect.flip(
        Stream.runCollect(kernel.stream(modelsInvoke, { model: 'keyed/m', messages: [{ role: 'user', content: 'hi' }] })).pipe(withEnv(env)),
      )
      assert(error._tag === 'ModelError')
      assert.strictEqual(error.reason, 'quota')
      assert.match(error.message, /key-a \(already tried for this request\)\. .*wait for a reset/)
      assert.notInclude(error.message, sentinel)
    }),
  )

  it.effect('routes plan from the accounts: usable best first, a spent one skipped with why, "first, then any" lands on the next', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel({ plugins: [modelsPlugin({ usage: false }), keyedProvider, aiAccountsModelsPlugin()] })
      yield* kernel.invoke(accountsAdd, { id: 'key-a', kind: 'api', provider: 'keyed', secret: 'secret:KEY_A', priority: 0 })
      yield* kernel.invoke(accountsAdd, { id: 'key-b', kind: 'api', provider: 'keyed', secret: 'secret:KEY_B', priority: 1 })
      yield* kernel.invoke(accountsMarkRefused, { account: 'key-a', refusal: 'quota', message: 'plan window spent' })
      const payers = yield* kernel.invoke(modelsPayers, { provider: 'keyed' }).pipe(withEnv(env))
      assert.deepStrictEqual(
        payers.map(payer => [payer.id, payer.usable]),
        [
          ['key-b', true],
          ['key-a', false],
        ],
      )
      assert.match(payers[1]?.reason ?? '', /spent/)
      const plan = yield* kernel.invoke(modelsRoutes, { routes: [{ model: 'keyed/m', account: { ids: ['key-a'], rest: 'any' } }] }).pipe(withEnv(env))
      assert.deepStrictEqual(
        plan.attempts.map(attempt => attempt.account),
        ['key-b'],
      )
      assert.deepStrictEqual(
        plan.skipped.map(skip => skip.account),
        ['key-a'],
      )
      const request: ModelRequest = {
        model: 'keyed/m',
        messages: [{ role: 'user', content: 'hi' }],
        routes: [{ model: 'keyed/m', account: { ids: ['key-a'], rest: 'any' } }],
      }
      const parts = Array.from(yield* Stream.runCollect(kernel.stream(modelsInvoke, request)).pipe(withEnv(env)))
      assert.strictEqual(parts.flatMap(part => (part._tag === 'TextDelta' ? [part.delta] : [])).join(''), 'paid by key-b')
      // Only the spent account: nothing to call, and the error names it and why.
      const only: ModelRequest = { ...request, routes: [{ model: 'keyed/m', account: 'key-a' }] }
      const error = yield* Effect.flip(Stream.runCollect(kernel.stream(modelsInvoke, only)).pipe(withEnv(env)))
      assert(error._tag === 'ModelError')
      assert.strictEqual(error.reason, 'missing-account')
      assert.match(error.message, /key-a \(.*spent/)
    }),
  )

  // `notre setup` boots ['sessions', 'ai-accounts'] with no models plugin: the routing contributions must skip, not fail the generation.
  it.effect('loads beside ai-accounts alone, contributing nothing when models is off', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel({ plugins: [aiAccountsModelsPlugin()] })
      assert.deepStrictEqual(yield* kernel.invoke(accountsList, {}), [])
    }),
  )

  it.effect('models.list marks a provider available once it has an enabled API-key account; a pinned account bypasses routing', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel({ plugins: [modelsPlugin({ usage: false }), keyedProvider, aiAccountsModelsPlugin()] })
      assert.isFalse((yield* kernel.invoke(modelsList, {}))[0]?.available)
      yield* kernel.invoke(accountsAdd, { id: 'key-a', kind: 'api', provider: 'keyed', secret: 'secret:KEY_A' })
      yield* kernel.invoke(accountsAdd, { id: 'key-b', kind: 'api', provider: 'keyed', secret: 'secret:KEY_B', priority: 5 })
      assert.isTrue((yield* kernel.invoke(modelsList, {}))[0]?.available)
      const pinned = Array.from(
        yield* Stream.runCollect(kernel.stream(modelsInvoke, { model: 'keyed/m', account: 'key-b', messages: [{ role: 'user', content: 'hi' }] })).pipe(
          withEnv(env),
        ),
      )
      assert.strictEqual(pinned.flatMap(part => (part._tag === 'TextDelta' ? [part.delta] : [])).join(''), 'paid by key-b')
    }),
  )

  it.effect('a pinned exhausted account sends zero provider requests and names the quota, never a sibling', () =>
    Effect.gen(function* () {
      const hits: Array<string> = []
      const { kernel } = yield* accountsKernel({ plugins: [modelsPlugin({ usage: false }), keyed(hits), aiAccountsModelsPlugin()] })
      yield* kernel.invoke(accountsAdd, { id: 'key-a', kind: 'api', provider: 'keyed', secret: 'secret:KEY_A', priority: 0 })
      yield* kernel.invoke(accountsAdd, { id: 'key-b', kind: 'api', provider: 'keyed', secret: 'secret:KEY_B', priority: 1 })
      yield* kernel.invoke(accountsMarkRefused, { account: 'key-b', refusal: 'quota', message: 'spent for this request' })
      const error = yield* Effect.flip(
        Stream.runCollect(kernel.stream(modelsInvoke, { model: 'keyed/m', account: 'key-b', messages: [{ role: 'user', content: 'hi' }] })).pipe(withEnv(env)),
      )
      assert(error._tag === 'ModelError')
      assert.strictEqual(error.reason, 'quota')
      // The pin is a pin: not one provider request, and the healthy sibling was not contacted either.
      assert.deepStrictEqual(hits, [])
      assert.notInclude(error.message, 'key-a')
      assert.notInclude(`${error.message} ${error.hint}`, sentinel)
      assert.notInclude(`${error.message} ${error.hint}`, 'secret:KEY_B')
      assert.match(error.hint, /pin another account/)
    }),
  )

  it.effect('a thread keeps its account while usable and moves only when it is spent, staying there after it returns', () =>
    Effect.gen(function* () {
      const hits: Array<string> = []
      const okEnv = { KEY_A: `${sentinel}-ok-a`, KEY_B: `${sentinel}-ok-b` }
      const { kernel } = yield* accountsKernel({ plugins: [modelsPlugin({ usage: false }), keyed(hits), aiAccountsModelsPlugin()] })
      yield* kernel.invoke(accountsAdd, { id: 'key-a', kind: 'api', provider: 'keyed', secret: 'secret:KEY_A', priority: 0 })
      yield* kernel.invoke(accountsAdd, { id: 'key-b', kind: 'api', provider: 'keyed', secret: 'secret:KEY_B', priority: 1 })
      const call = (thread: string) =>
        Stream.runCollect(kernel.stream(modelsInvoke, { model: 'keyed/m', cache: { key: thread }, messages: [{ role: 'user', content: 'hi' }] })).pipe(
          withEnv(okEnv),
          Effect.map(parts => parts.flatMap(part => (part._tag === 'TextDelta' ? [part.delta] : [])).join('')),
        )
      assert.strictEqual(yield* call('thread-1'), 'paid by key-a')
      yield* kernel.invoke(accountsMarkRefused, { account: 'key-a', refusal: 'quota', message: 'spent', until: 4_000_000_000_000 })
      assert.strictEqual(yield* call('thread-1'), 'paid by key-b', 'a spent account moves the thread to the next usable one')
      yield* kernel.invoke(accountsMarkRefused, { account: 'key-a', refusal: 'quota', message: 'spent', until: 0 })
      assert.strictEqual(yield* call('thread-1'), 'paid by key-b', 'the thread stays on the account it moved to, not back to priority')
      assert.strictEqual(yield* call('thread-2'), 'paid by key-a', 'another thread still starts at priority')
      assert.deepStrictEqual(hits, ['key-a', 'key-b', 'key-b', 'key-a'])
    }),
  )

  it.effect('a pinned managed account is checked before its secret: provider, enabled and auth, then a healthy one pays', () =>
    Effect.gen(function* () {
      const hits: Array<string> = []
      const { kernel } = yield* accountsKernel({ plugins: [modelsPlugin({ usage: false }), keyed(hits), aiAccountsModelsPlugin()] })
      yield* kernel.invoke(accountsAdd, { id: 'key-a', kind: 'api', provider: 'keyed', secret: 'secret:KEY_A' })
      yield* kernel.invoke(accountsAdd, { id: 'key-other', kind: 'api', provider: 'other', secret: 'secret:KEY_B' })
      yield* kernel.invoke(accountsAdd, { id: 'key-off', kind: 'api', provider: 'keyed', secret: 'secret:KEY_B', enabled: false })
      yield* kernel.invoke(accountsAdd, { id: 'key-out', kind: 'api', provider: 'keyed', secret: 'secret:KEY_B' })
      yield* kernel.invoke(accountsMarkRefused, { account: 'key-out', refusal: 'auth', message: 'the provider refused the key' })
      yield* kernel.invoke(accountsAdd, { id: 'key-up', kind: 'api', provider: 'keyed', secret: 'secret:KEY_B' })
      const pinned = (account: string) =>
        Stream.runCollect(kernel.stream(modelsInvoke, { model: 'keyed/m', account, messages: [{ role: 'user', content: 'hi' }] })).pipe(withEnv(env))
      const refusal = (account: string) =>
        Effect.gen(function* () {
          const error = yield* Effect.flip(pinned(account))

          assert(error._tag === 'ModelError')
          assert.notInclude(`${error.message} ${error.hint}`, sentinel)
          assert.notInclude(`${error.message} ${error.hint}`, 'secret:KEY_B')
          return error
        })
      const wrongProvider = yield* refusal('key-other')
      assert.strictEqual(wrongProvider.reason, 'missing-account')
      assert.match(wrongProvider.message, /key-other/)
      const disabled = yield* refusal('key-off')
      assert.strictEqual(disabled.reason, 'missing-account')
      assert.match(disabled.hint, /notre accounts enable key-off/)
      const signedOut = yield* refusal('key-out')
      assert.strictEqual(signedOut.reason, 'auth')
      assert.match(signedOut.hint, /notre accounts login key-out/)
      // An id ai-accounts does not manage keeps the settings behaviour: no managed refusal, the provider's own message.
      const unmanaged = yield* refusal('settings-key')
      assert.strictEqual(unmanaged.reason, 'missing-account')
      assert.match(unmanaged.message, /no keyed account is configured/)
      assert.deepStrictEqual(hits, [])
      const healthy = Array.from(yield* pinned('key-up'))
      assert.strictEqual(healthy.flatMap(part => (part._tag === 'TextDelta' ? [part.delta] : [])).join(''), 'paid by key-up')
      assert.deepStrictEqual(hits, ['key-up'])
    }),
  )
})

/**
 * A row on a fleet worker holds a key that lives on that worker: nothing on this installation can resolve it. Routing is
 * host-local, so a remote row bills neither a local alias nor a configured `models.accounts` key.
 */
describe('native account routing stays on this installation', () => {
  const settings: ModelsSettings = { accounts: [{ id: 'settings-key', provider: 'keyed', apiKey: 'secret:KEY_B' }] }
  const routed = (hits: Array<string>) =>
    accountsKernel({ plugins: [withModelsSettings(settings, modelsPlugin({ usage: false })), keyed(hits), aiAccountsModelsPlugin()] })
  const paid = (kernel: KernelShape, input: { readonly account?: string }) =>
    Stream.runCollect(kernel.stream(modelsInvoke, { model: 'keyed/m', ...input, messages: [{ role: 'user', content: 'hi' }] })).pipe(
      Effect.map(parts => parts.flatMap(part => (part._tag === 'TextDelta' ? [part.delta] : [])).join('')),
      withEnv(env),
    )

  it.effect('a remote API row cannot bill a local alias, and resolves to no account', () =>
    Effect.gen(function* () {
      const hits: Array<string> = []
      const { kernel } = yield* routed(hits)
      // The alias the configured local key resolves: a wrong route would pay for it and look like a success.
      yield* kernel.invoke(accountsAdd, { id: 'vibe-linux-key', kind: 'api', host: 'vibe-linux', provider: 'keyed', secret: 'secret:KEY_B' })
      const error = yield* Effect.flip(paid(kernel, { account: 'vibe-linux-key' }))
      assert(error._tag === 'ModelError')
      assert.strictEqual(error.reason, 'missing-account')
      assert.match(error.message, /vibe-linux/)
      assert.match(error.hint, /local account/)
      // Neither the provider nor the resolver ran: no key was read and nothing was billed.
      assert.deepStrictEqual(hits, [])
      assert.notInclude(`${error.message} ${error.hint}`, sentinel)
      assert.notInclude(`${error.message} ${error.hint}`, 'secret:KEY_B')
      // A pinned id known on another host answers null, as any other refused pin: never the configured key.
      assert.isNull(yield* kernel.invoke(modelsAccount, { provider: 'keyed', model: 'keyed/m', account: 'vibe-linux-key' }))
    }),
  )

  it.effect('a remote pin is refused before its secret is resolved', () =>
    Effect.gen(function* () {
      const hits: Array<string> = []
      const { kernel } = yield* routed(hits)
      // This alias is set nowhere: resolving it would report the variable, not the host.
      yield* kernel.invoke(accountsAdd, { id: 'vibe-linux-unset', kind: 'api', host: 'vibe-linux', provider: 'keyed', secret: 'secret:KEY_UNSET' })
      const error = yield* Effect.flip(paid(kernel, { account: 'vibe-linux-unset' }))
      assert(error._tag === 'ModelError')
      assert.strictEqual(error.reason, 'missing-account')
      assert.match(error.message, /vibe-linux/)
      assert.notInclude(error.message, 'KEY_UNSET')
      assert.notInclude(error.hint, 'KEY_UNSET')
      assert.deepStrictEqual(hits, [])
    }),
  )

  it.effect('a remote-only provider adds no locally available model and keeps the configured local fallback', () =>
    Effect.gen(function* () {
      const hits: Array<string> = []
      const { kernel } = yield* routed(hits)
      yield* kernel.invoke(accountsAdd, { id: 'vibe-linux-key', kind: 'api', host: 'vibe-linux', provider: 'keyed', secret: 'secret:KEY_B' })
      const listed = yield* kernel.invoke(modelsList, { provider: 'keyed' })
      assert.isFalse(listed[0]?.available)
      // No local row exists, so the configured local account still pays: a remote row never stands in for one.
      assert.strictEqual(yield* paid(kernel, {}), 'paid by settings-key')
      assert.deepStrictEqual(hits, ['settings-key'])
    }),
  )

  it.effect('a local managed or configured account still pays, never the remote row ahead of it', () =>
    Effect.gen(function* () {
      const hits: Array<string> = []
      const { kernel } = yield* routed(hits)
      // Lower priority runs first: were the remote row routable here, it would always win.
      yield* kernel.invoke(accountsAdd, { id: 'vibe-linux-key', kind: 'api', host: 'vibe-linux', provider: 'keyed', secret: 'secret:KEY_B', priority: 0 })
      yield* kernel.invoke(accountsAdd, { id: 'local-key', kind: 'api', provider: 'keyed', secret: 'secret:KEY_B', priority: 5 })
      assert.strictEqual(yield* paid(kernel, {}), 'paid by local-key')
      assert.strictEqual(yield* paid(kernel, { account: 'local-key' }), 'paid by local-key')
      // A pin on an id ai-accounts does not manage keeps the settings behaviour.
      assert.strictEqual(yield* paid(kernel, { account: 'settings-key' }), 'paid by settings-key')
      assert.deepStrictEqual(hits, ['local-key', 'local-key', 'settings-key'])
    }),
  )
})

describe('API-key account model allow-lists', () => {
  /** The same provider as `keyed`, with two catalog models to choose between. */
  const keyedPair = (hits: Array<string> = []) =>
    defineProvider({
      id: 'keyed',
      version: '1.0.0',
      needsAccount: true,
      catalog: [{ name: 'm' }, { name: 'n' }],
      languageModel: call =>
        LanguageModel.make({
          generateText: () =>
            Effect.fail(AiError.make({ module: 'Keyed', method: 'generateText', reason: new AiError.InvalidUserInputError({ description: 'stream only' }) })),
          streamText: () => {
            hits.push(call.account?.id ?? 'nobody')
            const parts: Array<Response.StreamPartEncoded> = [
              { type: 'text-start', id: 't' },
              { type: 'text-delta', id: 't', delta: `paid by ${call.account?.id ?? 'nobody'}` },
              { type: 'text-end', id: 't' },
              { type: 'finish', reason: 'stop', usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } } },
            ]
            return Stream.fromIterable(parts)
          },
        }),
    })
  const okEnv = { KEY_A: `${sentinel}-ok`, KEY_B: `${sentinel}-ok` }
  const paid = (kernel: KernelShape, model: string, extra: { readonly account?: string } = {}) =>
    Stream.runCollect(kernel.stream(modelsInvoke, { model, ...extra, messages: [{ role: 'user', content: 'hi' }] })).pipe(
      Effect.map(parts => parts.flatMap(part => (part._tag === 'TextDelta' ? [part.delta] : [])).join('')),
      withEnv(okEnv),
    )

  it.effect('a model outside the list fails as missing-account naming what the account allows, before any provider call', () =>
    Effect.gen(function* () {
      const hits: Array<string> = []
      const { kernel } = yield* accountsKernel({ plugins: [modelsPlugin({ usage: false }), keyedPair(hits), aiAccountsModelsPlugin()] })
      yield* kernel.invoke(accountsAdd, { id: 'key-a', kind: 'api', provider: 'keyed', secret: 'secret:KEY_A' })
      yield* kernel.invoke(accountsUpdate, { account: 'key-a', models: ['keyed/m'] })
      const error = yield* Effect.flip(paid(kernel, 'keyed/n'))
      assert(error._tag === 'ModelError')
      assert.strictEqual(error.reason, 'missing-account')
      assert.include(error.message, 'keyed/m')
      assert.deepStrictEqual(hits, [])
    }),
  )

  it.effect('an unlimited account still pays for the models a limited sibling does not allow', () =>
    Effect.gen(function* () {
      const hits: Array<string> = []
      const { kernel } = yield* accountsKernel({ plugins: [modelsPlugin({ usage: false }), keyedPair(hits), aiAccountsModelsPlugin()] })
      yield* kernel.invoke(accountsAdd, { id: 'key-a', kind: 'api', provider: 'keyed', secret: 'secret:KEY_A', priority: 0 })
      yield* kernel.invoke(accountsAdd, { id: 'key-b', kind: 'api', provider: 'keyed', secret: 'secret:KEY_B', priority: 1 })
      yield* kernel.invoke(accountsUpdate, { account: 'key-a', models: ['keyed/m'] })
      assert.strictEqual(yield* paid(kernel, 'keyed/n'), 'paid by key-b')
      assert.strictEqual(yield* paid(kernel, 'keyed/m'), 'paid by key-a')
      const listed = yield* kernel.invoke(modelsList, {})
      assert.isTrue(listed.find(model => model.id === 'keyed/n')?.available, 'the unlimited account keeps every model available')
    }),
  )

  it.effect('pinning a limited account for a model it does not allow is refused, naming the models it allows', () =>
    Effect.gen(function* () {
      const hits: Array<string> = []
      const { kernel } = yield* accountsKernel({ plugins: [modelsPlugin({ usage: false }), keyedPair(hits), aiAccountsModelsPlugin()] })
      yield* kernel.invoke(accountsAdd, { id: 'key-a', kind: 'api', provider: 'keyed', secret: 'secret:KEY_A' })
      yield* kernel.invoke(accountsUpdate, { account: 'key-a', models: ['keyed/m'] })
      const error = yield* Effect.flip(paid(kernel, 'keyed/n', { account: 'key-a' }))
      assert(error._tag === 'ModelError')
      assert.strictEqual(error.reason, 'missing-account')
      assert.include(error.message, 'keyed/m')
      assert.deepStrictEqual(hits, [])
    }),
  )

  it.effect('models.list marks a model unavailable when every local enabled account limits it away', () =>
    Effect.gen(function* () {
      const { kernel } = yield* accountsKernel({ plugins: [modelsPlugin({ usage: false }), keyedPair(), aiAccountsModelsPlugin()] })
      yield* kernel.invoke(accountsAdd, { id: 'key-a', kind: 'api', provider: 'keyed', secret: 'secret:KEY_A' })
      yield* kernel.invoke(accountsUpdate, { account: 'key-a', models: ['keyed/m'] })
      const listed = yield* kernel.invoke(modelsList, {})
      assert.isFalse(listed.find(model => model.id === 'keyed/n')?.available)
      assert.isTrue(listed.find(model => model.id === 'keyed/m')?.available)
    }),
  )

  it.effect('with no allow-list anywhere routing and models.list answer as before', () =>
    Effect.gen(function* () {
      const hits: Array<string> = []
      const { kernel } = yield* accountsKernel({ plugins: [modelsPlugin({ usage: false }), keyedPair(hits), aiAccountsModelsPlugin()] })
      yield* kernel.invoke(accountsAdd, { id: 'key-a', kind: 'api', provider: 'keyed', secret: 'secret:KEY_A' })
      assert.strictEqual(yield* paid(kernel, 'keyed/m'), 'paid by key-a')
      assert.strictEqual(yield* paid(kernel, 'keyed/n'), 'paid by key-a')
      const listed = yield* kernel.invoke(modelsList, {})
      assert.isTrue(listed.every(model => model.available))
      assert.deepStrictEqual(hits, ['key-a', 'key-a'])
    }),
  )
})
