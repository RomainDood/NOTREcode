import { assert, describe, it } from '@effect/vitest'
import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer'
import { makeKernel } from '@notrecode/kernel/kernel'
import { memoryUsageStore, usagePlugin } from '@notrecode/observability'
import { ConfigProvider, Effect, Layer } from 'effect'
import { HttpClient, HttpClientResponse, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { modelsConfig } from '../src/config.ts'
import { ModelError, modelsAccount, modelsLimits, modelsList } from '../src/contracts.ts'
import { mistralProvider } from '../src/mistral.ts'
import { modelsPlugin } from '../src/models-plugin.ts'
import { envSecrets } from '../src/secrets.ts'
import { ask, collect, modelsKernel, textOf } from './harness.ts'

/**
 * The Mistral API-credit lane, end to end inside this package: an account whose shape is exactly what `accounts.add`
 * stores for an API key (`{ id, provider, apiKey: 'secret:ALIAS' }`, see `@notrecode/ai-accounts` `modelAccountOf`) selects
 * the native model, the wire id the Chat Completions endpoint receives is the provider's own name, and text and tool
 * calls decode through the same path every OpenAI-compatible provider uses.
 *
 * What no Mistral API key buys is also asserted: ai-accounts' Vibe & Studio account is `kind: 'vibe'`, which carries no
 * provider and no secret, so it never selects for a model; `models` has no ambient-key preference and no subscription
 * lane, so a turn with no `api`/`mistral` account fails before any byte leaves this process.
 */
const sentinel = 'sk-mistral-fixture-never-a-real-key'

/** One delta of the stream: the fields this fixture sets. */
interface Delta {
  readonly role?: 'assistant'
  readonly content?: string
  readonly tool_calls?: ReadonlyArray<{
    readonly index: number
    readonly id: string
    readonly type: 'function'
    readonly function: { readonly name: string; readonly arguments: string }
  }>
}

/** The usage block of the last chunk. */
interface Usage {
  readonly prompt_tokens: number
  readonly completion_tokens: number
  readonly total_tokens: number
}

const chunk = (delta: Delta, finish: 'stop' | 'tool_calls' | null = null, usage?: Usage) =>
  `data: ${JSON.stringify({
    id: 'm1',
    object: 'chat.completion.chunk',
    created: 0,
    model: 'mistral-large-latest',
    choices: [{ index: 0, delta, finish_reason: finish }],
    usage,
  })}\n\n`

const answer = [
  chunk({ role: 'assistant', content: 'Hel' }),
  chunk({ content: 'lo' }),
  chunk({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'read', arguments: '{"path":"README.md"}' } }] }),
  chunk({}, 'tool_calls', { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 }),
  'data: [DONE]\n\n',
].join('')

/** A real HTTP server speaking Mistral's Chat Completions stream; it keeps what each request carried. */
const chatServer = Effect.gen(function* () {
  const received: Array<{ readonly authorization: string | undefined; readonly body: unknown }> = []
  const context = yield* Layer.build(NodeHttpServer.layerTest)
  const baseUrl = yield* Effect.gen(function* () {
    yield* HttpServer.serveEffect(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        received.push({ authorization: request.headers['authorization'], body: yield* request.json })

        return HttpServerResponse.text(answer, { contentType: 'text/event-stream' })
      }),
    )
    return yield* HttpServer.addressFormattedWith(address => Effect.succeed(address))
  }).pipe(Effect.provideContext(context))

  return { baseUrl, received }
})

const withKey = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.provide(effect, ConfigProvider.layer(ConfigProvider.fromUnknown({ MISTRAL_API_KEY: sentinel })))

describe('the Mistral API-key provider', () => {
  it.live('a mistral account selects the native model, sends its own id and decodes text and a tool call', () =>
    withKey(
      Effect.gen(function* () {
        const server = yield* chatServer
        // `notre accounts add --kind api --id mistral-api --provider mistral --secret secret:MISTRAL_API_KEY` stores this.
        const accounts = [{ id: 'mistral-api', provider: 'mistral', apiKey: 'secret:MISTRAL_API_KEY', baseUrl: server.baseUrl }]
        const kernel = yield* modelsKernel([mistralProvider()], { accounts })

        const selected = yield* kernel.invoke(modelsAccount, { provider: 'mistral', model: 'mistral/mistral-large-latest' })
        assert.deepStrictEqual(selected, { id: 'mistral-api', provider: 'mistral', apiKey: 'secret:MISTRAL_API_KEY', baseUrl: server.baseUrl })

        const listed = yield* kernel.invoke(modelsList, { provider: 'mistral' })
        assert.deepStrictEqual(
          listed.map(model => model.id),
          [
            'mistral/mistral-large-latest',
            'mistral/mistral-small-latest',
            'mistral/ministral-14b-latest',
            'mistral/ministral-8b-latest',
            'mistral/ministral-3b-latest',
            'mistral/codestral-latest',
            'mistral/deepseek-v4-1-flash-1017',
          ],
        )
        const large = listed[0]
        assert.isTrue(large?.available)
        // Sized and priced from the bundled models.dev rows, so a turn is costed, never free.
        assert.include(large, { contextWindow: 1_048_576, maxOutputTokens: 262_144 })
        assert.deepInclude(large?.price, { inputPerMillion: 700_000, outputPerMillion: 2_100_000, cachedInputPerMillion: 70_000 })
        // Every model the preset offers is sized and priced: a model with no verified rate is left out of the preset, never
        // listed at 0 (`catalog-prices.test.ts` holds the same rule for the other shipped providers).
        assert.deepStrictEqual(
          listed.filter(
            model =>
              model.price === null ||
              !(model.price.inputPerMillion > 0) ||
              !(model.price.outputPerMillion > 0) ||
              !((model.price.cachedInputPerMillion ?? 0) > 0) ||
              !((model.contextWindow ?? 0) > 0),
          ),
          [],
        )
        // Codestral reads text and PDFs, not images, so it is the one entry that is not a vision model.
        assert.deepStrictEqual(
          listed.filter(model => model.vision === true).map(model => model.id),
          [
            'mistral/mistral-large-latest',
            'mistral/mistral-small-latest',
            'mistral/ministral-14b-latest',
            'mistral/ministral-8b-latest',
            'mistral/ministral-3b-latest',
          ],
        )

        const parts = yield* collect(kernel, {
          ...ask('mistral/mistral-large-latest', 'hi'),
          system: 'be terse',
          tools: [{ name: 'read', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }],
        })
        assert.strictEqual(textOf(parts), 'Hello')
        assert.deepStrictEqual(
          parts.filter(part => part._tag === 'ToolCall'),
          [{ _tag: 'ToolCall', id: 'call_1', name: 'read', params: { path: 'README.md' } }],
        )
        const finish = parts.at(-1)
        assert(finish?._tag === 'Finish')
        assert.strictEqual(finish.model, 'mistral/mistral-large-latest')
        assert.strictEqual(finish.account, 'mistral-api')
        assert.strictEqual(finish.reason, 'tool-calls')
        assert.isTrue(finish.measured)
        // 100 prompt tokens at $0.70/M and 10 output tokens at $2.10/M, the published Mistral rate.
        assert.strictEqual(finish.costMicros, 91)

        const [request] = server.received
        assert.strictEqual(request?.authorization, `Bearer ${sentinel}`)
        // The wire id is the provider's own name: never the `mistral/` prefix, never a notrecode alias.
        assert.deepInclude(request?.body, { model: 'mistral-large-latest' })
        assert.include(JSON.stringify(request?.body), '"name":"read"')
      }),
    ),
  )

  it.live('an account that names no baseUrl posts to the official Mistral endpoint', () =>
    withKey(
      Effect.gen(function* () {
        // The client the kernel boots with, recorded instead of sent: the account names no `baseUrl`, so the URL is the
        // provider's own default and no byte leaves this process.
        const urls: Array<string> = []
        const record = HttpClient.make(request =>
          Effect.sync(() => {
            urls.push(request.url)
            return HttpClientResponse.fromWeb(request, new Response(`${chunk({ content: 'ok' })}\n\ndata: [DONE]\n\n`, { status: 200 }))
          }),
        )
        const kernel = yield* makeKernel([usagePlugin, modelsPlugin(), mistralProvider()]).pipe(
          Effect.provide(
            Layer.mergeAll(
              memoryUsageStore,
              modelsConfig({ accounts: [{ id: 'mistral-api', provider: 'mistral', apiKey: 'secret:MISTRAL_API_KEY' }], retry: { retries: 0 } }),
              envSecrets,
              Layer.succeed(HttpClient.HttpClient, record),
            ),
          ),
        )
        const parts = yield* collect(kernel, ask('mistral/mistral-small-latest', 'hi'))
        assert.strictEqual(textOf(parts), 'ok')
        assert.deepStrictEqual(urls, ['https://api.mistral.ai/v1/chat/completions'])
      }),
    ),
  )

  // The trap this lane must not fall into: a Mistral subscription is not a native-model credential.
  it.live('with no API key a turn sends nothing and the picker marks every Mistral model unavailable', () =>
    Effect.gen(function* () {
      const server = yield* chatServer
      const kernel = yield* modelsKernel([mistralProvider()], { accounts: [], retry: { retries: 0 } })
      const listed = yield* kernel.invoke(modelsList, { provider: 'mistral' })
      assert.isNotEmpty(listed)
      assert.deepStrictEqual(
        listed.filter(model => model.available).map(model => model.id),
        [],
      )
      const failure = yield* collect(kernel, ask('mistral/mistral-large-latest', 'hi')).pipe(Effect.flip)
      assert.instanceOf(failure, ModelError)
      assert.strictEqual(failure.reason, 'missing-account')
      assert.match(failure.hint ?? '', /accounts\.add|models\.accounts/)
      assert.deepStrictEqual(server.received, [])
    }),
  )

  it.effect('the bundled catalog sizes the Mistral models an account may serve beyond the preset', () =>
    Effect.gen(function* () {
      const kernel = yield* modelsKernel([mistralProvider()])
      // `mistral-large-4` is the id `mistral-large-latest` resolves to on the account's own /v1/models list: callable
      // by full id even though the preset offers the alias.
      assert.deepStrictEqual(yield* kernel.invoke(modelsLimits, { model: 'mistral/mistral-large-4' }), {
        contextWindow: 1_048_576,
        maxOutputTokens: 262_144,
      })
      assert.isNull(yield* kernel.invoke(modelsLimits, { model: 'mistral/not-a-model' }))
    }),
  )
})
