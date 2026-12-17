import { openAiCompatibleProvider } from './openai-compatible.ts'
import { type CatalogEntry, dollarsPerMillion } from './provider.ts'

/**
 * `mistral/<model>`: the API-credit lane of Mistral's own platform (Chat Completions,
 * https://docs.mistral.ai/api/endpoint/chat), on an API-key account. It is not the Vibe & Studio subscription: that one
 * runs through `@notrecode/agent-runtimes`' `vibe` CLI and never pays for a call made here, and this provider never reads a
 * Vibe login or an ambient key (only a `secret:` reference on an account whose provider is `mistral`).
 *
 * Prices are Mistral's published per-million rates with the cached-input rate, read 2026-12-01
 * (https://docs.mistral.ai/inference/pricing, cross-checked against the provider's page on https://models.dev, MIT). A
 * model this preset does not list stays callable by full id (`mistral/<id>`), and its price then comes from
 * `models.prices`: an unlisted model is never silently priced at zero, because a rate nobody verified is left out rather
 * than written as 0.
 *
 * `mistral-large-latest` and the other `-latest` ids are the aliases the account's own `GET /v1/models` lists; the wire
 * id sent is exactly the name in the catalog (never prefixed), which is what those aliases resolve. The context window
 * and maximum output of every id here come from the bundled models.dev rows (`catalog.ts`), so `models.list` and
 * `models.limits` size them without a network read.
 */
const mistralCatalog: ReadonlyArray<CatalogEntry> = [
  // 1 048 576 context, 262 144 maximum output; reads images and PDFs.
  { name: 'mistral-large-latest', price: dollarsPerMillion(0.7, 2.1, 0.07), vision: true },
  // 262 144 context, 256 000 maximum output; the small model, images and PDFs too.
  { name: 'mistral-small-latest', price: dollarsPerMillion(0.15, 0.6, 0.015), vision: true },
  // The Ministral 3 family: 262 144 / 131 072 context, image and PDF input, open weights.
  { name: 'ministral-14b-latest', price: dollarsPerMillion(0.2, 0.2, 0.02), vision: true },
  { name: 'ministral-8b-latest', price: dollarsPerMillion(0.15, 0.15, 0.015), vision: true },
  { name: 'ministral-3b-latest', price: dollarsPerMillion(0.1, 0.1, 0.01), vision: true },
  // Codestral: 256 000 context, 4 096 maximum output, text and PDF input (no images), so `vision` stays off.
  { name: 'codestral-latest', price: dollarsPerMillion(0.3, 0.9, 0.03) },
  // DeepSeek V4.1 Flash served by Mistral (the model-fallback lane when OpenCode Go quota is spent): 1 048 576 context,
  // 128 000 maximum output, priced from the bundled catalog.
  { name: 'deepseek-v4-1-flash-1017', price: dollarsPerMillion(0.3, 1.2, 0.007) },
]

/** `mistral/<model>` over Chat Completions on an API-key account; `baseUrl` on an account points it at a gateway. */
export const mistralProvider = (options: { readonly catalog?: ReadonlyArray<CatalogEntry> } = {}) =>
  openAiCompatibleProvider({
    id: 'mistral',
    baseUrl: 'https://api.mistral.ai/v1',
    // The platform's own `GET /models` lists every model the key can call.
    completeList: true,
    // Chat Completions takes `reasoning_effort` on some models but not on all (Codestral and the Ministral 3 family take
    // none), so no effort is sent: the model decides.
    catalog: options.catalog ?? mistralCatalog,
  })
