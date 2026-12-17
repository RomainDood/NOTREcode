import { Effect, Option, type Redacted, Schema, Stream } from 'effect'
import { HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http'
import type { Account, ModelRequest, PromptCache, ReasoningEffort } from './contracts.ts'
import { type CatalogEntry, defineProvider } from './provider.ts'

/** Static headers for every request, or a function of the call's cache hint (its conversation key). */
type CompatibleHeaders = Readonly<Record<string, string>> | ((request: { readonly cache?: PromptCache | undefined }) => Readonly<Record<string, string>>)

export interface CompatibleOptions {
  /** Provider prefix and `matchKey`, e.g. `deepseek`. */
  readonly id: string
  /** Used when the account sets no `baseUrl`. */
  readonly baseUrl: string
  readonly catalog: ReadonlyArray<CatalogEntry>
  /** How the server takes a reasoning effort; omitted means it does not (the model decides). */
  readonly reasoning?: 'reasoning-object' | 'reasoning_effort'
  /** Extra headers on every request, for a gateway that needs a session or routing header. A function derives them per call. */
  readonly headers?: CompatibleHeaders
  /** Vision for models the catalog does not list (a local vision model). Default false. */
  readonly vision?: boolean
  /**
   * Whether `models.list { read: true }` asks the server for its own `GET /models` list. Default true; a router that
   * lists every model it can reach (hundreds) keeps its catalog instead.
   */
  readonly listModels?: boolean
  /** Its `GET /models` answer names every model the provider serves (its own API, not a gateway's). Default false. */
  readonly completeList?: boolean
}

/**
 * The OpenAI `GET /models` answer, with the fields gateways add: `type` (`chat`, `embedding`, …) when the server says
 * what a model is for, and the input `modalities` when it says what a model reads.
 */
const ModelList = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      type: Schema.optionalKey(Schema.String),
      modalities: Schema.optionalKey(Schema.Struct({ input: Schema.optionalKey(Schema.Array(Schema.String)) })),
    }),
  ),
})

/** The chat models of one `GET /models` answer: a model the server types as anything else (embedding, decision) is not one a turn can run. */
const chatModels = (list: typeof ModelList.Type): ReadonlyArray<CatalogEntry> =>
  list.data
    .filter(model => model.type === undefined || model.type === 'chat')
    .map(model => {
      const inputs = model.modalities?.input
      return inputs === undefined ? { name: model.id } : { name: model.id, vision: inputs.some(input => input.startsWith('image')) }
    })

/** Unknown request properties pass through to the chat-completions body. */
const reasoningConfig = (style: CompatibleOptions['reasoning'], effort: ReasoningEffort | undefined) => {
  if (effort === undefined || style === undefined) return {}
  if (style === 'reasoning-object') return { reasoning: { effort } }
  return { reasoning_effort: effort }
}

const JsonObject = Schema.Record(Schema.String, Schema.Json)
type JsonObject = typeof JsonObject.Type

/** The two fields DeepSeek adds to OpenAI's usage, as the server sends them. */
const DeepSeekUsage = Schema.Struct({
  prompt_cache_hit_tokens: Schema.optionalKey(Schema.Number),
  prompt_tokens_details: Schema.optionalKey(JsonObject),
})

const decodeJsonObject = Schema.decodeUnknownOption(JsonObject)
const decodeJsonObjectText = Schema.decodeUnknownOption(Schema.fromJsonString(JsonObject))
const decodeDeepSeekUsage = Schema.decodeUnknownOption(DeepSeekUsage)

/**
 * DeepSeek counts the prompt tokens it served from its cache in `prompt_cache_hit_tokens` (and the rest in
 * `prompt_cache_miss_tokens`), where OpenAI puts them in `prompt_tokens_details.cached_tokens`
 * (https://api-docs.deepseek.com/guides/kv_cache). The compat SDK reads only the OpenAI field, so a DeepSeek turn would
 * report every prompt token as uncached and `notre context` would show 0 % cached. Copy the count into the OpenAI shape on
 * the way past. DeepSeek's own number wins when both are present: it is the server that counted.
 */
const usageWithCacheRead = (usage: JsonObject): JsonObject => {
  const counted = Option.getOrUndefined(decodeDeepSeekUsage(usage))
  const hits = counted?.prompt_cache_hit_tokens
  if (hits === undefined) return usage
  const details = counted?.prompt_tokens_details ?? {}
  return { ...usage, prompt_tokens_details: { ...details, cached_tokens: hits } }
}

/** One chat-completion payload with that rewrite, or `undefined` when it carries no usage to rewrite. */
const payloadWithCacheRead = (payload: string): JsonObject | undefined => {
  const completion = Option.getOrUndefined(decodeJsonObjectText(payload))
  const usage = completion?.usage === undefined ? undefined : Option.getOrUndefined(decodeJsonObject(completion.usage))
  if (completion === undefined || usage === undefined) return undefined
  return { ...completion, usage: usageWithCacheRead(usage) }
}

/** One line of the body: a `data:` chunk of a stream or the whole of a non-streaming answer, otherwise untouched. */
const lineWithCacheRead = (line: string): string => {
  if (!line.includes('prompt_cache_hit_tokens')) return line
  const bare = line.startsWith('data:') ? line.slice('data:'.length).trim() : line
  const rewritten = payloadWithCacheRead(bare)
  return rewritten === undefined ? line : `${line.startsWith('data:') ? 'data: ' : ''}${JSON.stringify(rewritten)}`
}

/** The body a wrong-endpoint answer is replaced with: what the caller can act on, never the page that arrived. */
const notHtmlBody = JSON.stringify({ error: { message: 'Expected JSON or SSE, not HTML', type: 'invalid_request_error' } })

/**
 * A 2xx page instead of an answer. An edge gateway in front of the API answers a challenge with HTML and status 200, so
 * the SDK would read the page as a stream that happens to carry nothing: an empty answer, billed as a call. The status
 * is corrected here, at the adapter, so the provider's own error classification does the rest.
 *
 * Two cases, two corrections: a branded challenge page (`server: cloudflare` with a `cf-ray`, which the vendor always
 * sends together) is an upstream failure the same request may retry, so it becomes a 502; any other page means the
 * account's `baseUrl` is not a chat-completions endpoint, so it becomes a 400 the SDK reports as an invalid request.
 * The page itself is never parsed, logged or forwarded: only `retry-after` survives the correction.
 */
const statusForHtml = (response: HttpClientResponse.HttpClientResponse, headers: Readonly<Record<string, string>>): Response | undefined => {
  if (response.status < 200 || response.status >= 300) return undefined
  if (!(headers['content-type'] ?? '').trim().toLowerCase().startsWith('text/html')) return undefined
  const branded = (headers['server'] ?? '').trim().toLowerCase() === 'cloudflare' && (headers['cf-ray'] ?? '').trim() !== ''
  if (!branded) return new Response(notHtmlBody, { status: 400, headers: { 'content-type': 'application/json' } })
  const retryAfter = headers['retry-after']
  return new Response(null, retryAfter === undefined ? { status: 502 } : { status: 502, headers: { 'retry-after': retryAfter } })
}

/** Releases the body of a response whose content is discarded, so the connection is not held open by an unread page. */
const cancelBody = (response: HttpClientResponse.HttpClientResponse): Effect.Effect<void> => {
  const web = HttpClientResponse.toWeb(response)
  if (Option.isNone(web)) return Effect.void
  const body = web.value.body
  if (body === null) return Effect.void
  return Effect.catchCause(
    Effect.promise(() => body.cancel()),
    () => Effect.void,
  )
}

/** `response`, unless it is a 2xx page: then the corrected status with an empty or invented body, and no page on it. */
const withoutHtml = (response: HttpClientResponse.HttpClientResponse): Effect.Effect<HttpClientResponse.HttpClientResponse> => {
  const corrected = statusForHtml(response, response.headers)
  if (corrected === undefined) return Effect.succeed(response)
  return Effect.as(cancelBody(response), HttpClientResponse.fromWeb(response.request, corrected))
}

/**
 * The same response with that rewrite applied to its body and every other byte as the server sent it. Backends that
 * hand over no Web body keep the original response: only a fetch-backed client can be rewritten this way.
 */
const withCacheRead = (response: HttpClientResponse.HttpClientResponse): HttpClientResponse.HttpClientResponse => {
  const web = HttpClientResponse.toWeb(response)
  if (Option.isNone(web)) return response
  const headers = new Headers(web.value.headers)
  // The rewrite changes the body's length, and a reader that trusts a stale one would cut the answer short.
  headers.delete('content-length')
  const body = response.stream.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.map(lineWithCacheRead),
    Stream.map(line => `${line}\n`),
    Stream.encodeText,
    Stream.toReadableStream,
  )
  return HttpClientResponse.fromWeb(response.request, new Response(body, { status: response.status, headers }))
}

/** The headers one call sends: the options' static map, or what their function derives for this call's cache hint. */
const headersOf = (headers: CompatibleHeaders | undefined, request: Pick<ModelRequest, 'cache'>): Readonly<Record<string, string>> | undefined =>
  typeof headers === 'function' ? headers(request) : headers

/** `GET <baseUrl>/models` with the paying key and the provider's own headers: the chat models the server lists. */
const listModelsFrom =
  (options: CompatibleOptions) => (call: { readonly account: Account | undefined; readonly apiKey: Redacted.Redacted<string> | undefined }) =>
    Effect.gen(function* () {
      const http = HttpClient.filterStatusOk(yield* HttpClient.HttpClient)
      const base = (call.account?.baseUrl ?? options.baseUrl).replace(/\/+$/u, '')
      const request = HttpClientRequest.get(`${base}/models`).pipe(HttpClientRequest.setHeaders(headersOf(options.headers, {}) ?? {}))
      const response = yield* http.execute(call.apiKey === undefined ? request : HttpClientRequest.bearerToken(request, call.apiKey))

      return chatModels(yield* HttpClientResponse.schemaBodyJson(ModelList)(response))
    })

/** Any OpenAI-compatible chat-completions server: DeepSeek, OpenRouter, a local llama.cpp or vLLM. */
export const openAiCompatibleProvider = (options: CompatibleOptions) =>
  defineProvider({
    id: options.id,
    version: '1.0.0',
    needsAccount: true,
    catalog: options.catalog,
    // Unset and `false` mean the same thing here (`provider.ts` reads `spec.vision === true`), so the spec is always explicit.
    vision: options.vision === true,
    listModels: options.listModels === false ? undefined : listModelsFrom(options),
    completeList: options.completeList === true,
    languageModel: call =>
      Effect.gen(function* () {
        // The provider SDK loads on the first call, not at boot (plans/03-harness.md "Performance budgets").
        const { OpenAiClient, OpenAiLanguageModel } = yield* Effect.promise(() => import('@effect/ai-openai-compat'))
        const headers = headersOf(options.headers, call.request)
        const client = yield* OpenAiClient.make({
          apiKey: call.apiKey,
          apiUrl: call.account?.baseUrl ?? options.baseUrl,
          transformClient: (inner: HttpClient.HttpClient) =>
            // The transformation receives the response effect, not the response: `flatMap` is what sees the status and
            // the headers of the answer before `withCacheRead` rewrites a body that carries a model answer.
            HttpClient.transformResponse(headers === undefined ? inner : HttpClient.mapRequest(inner, HttpClientRequest.setHeaders(headers)), responses =>
              Effect.flatMap(responses, response => Effect.map(withoutHtml(response), withCacheRead)),
            ),
        })
        return yield* OpenAiLanguageModel.make({
          model: call.model,
          config: { max_output_tokens: call.request.maxOutputTokens, ...reasoningConfig(options.reasoning, call.request.reasoningEffort) },
        }).pipe(Effect.provideService(OpenAiClient.OpenAiClient, client))
      }),
  })
