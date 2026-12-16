import { Kernel } from '@notrecode/kernel/kernel-service'
import { type AnyOperation } from '@notrecode/kernel/operation'
import { toolsIds, toolsSearch } from '@notrecode/mcp/contracts'
import type { ToolSpec } from '@notrecode/models/contracts'
import type { Message } from '@notrecode/threads/contracts'
import { Effect, Option, Schema } from 'effect'
import { toolsFor } from './default-tools.ts'
import { AgentPresets } from './presets.ts'
import { registered } from './registry.ts'
import type { ResolvedAgent } from './settings.ts'
import { toolNameOf } from './tool-name.ts'
import { type Toolset, toolsetFor } from './tools.ts'

/** Stands for what plugins mark as exposed (`tools.list` without a scope) in an agent's `deferredTools`. */
const exposedMark = '@exposed'

const matches = (pattern: string, id: string) => (pattern.endsWith('.*') ? id.startsWith(pattern.slice(0, -1)) : pattern === id)

/** `JSON.stringify(spec).length` per spec object; specs are shared per operation (`tools.ts`), so each is measured once. */
const specLengths = new WeakMap<ToolSpec, number>()

const specLength = (spec: ToolSpec) => {
  const known = specLengths.get(spec)
  if (known !== undefined) return known
  const length = JSON.stringify(spec).length
  specLengths.set(spec, length)
  return length
}

/**
 * Estimated tokens of tool schemas, the 4-characters-per-token rule the prompt estimate uses: the length of
 * `JSON.stringify(specs)` (the brackets, one comma between specs, each spec), without serializing the catalog per call.
 */
const estimateSpecTokens = (specs: ReadonlyArray<ToolSpec>) =>
  specs.length === 0 ? 0 : Math.ceil((specs.reduce((total, spec) => total + specLength(spec), 0) + specs.length + 1) / 4)

/**
 * Trims one tool description until its spec fits `maxTokens` estimated tokens, naming the budget in the cut marker.
 * The parameters stay whole; a schema alone over budget keeps the marker in place of the description.
 */
const capSpec = (spec: ToolSpec, maxTokens: number) => {
  const limit = maxTokens * 4
  if (specLength(spec) <= limit) return spec
  const base: ToolSpec = { name: spec.name, parameters: spec.parameters }
  const marker = `… [description trimmed to the per-tool budget of ${maxTokens} tokens]`
  const room = Math.max(0, limit - specLength({ ...base, description: marker }))
  return { ...base, description: `${(spec.description ?? '').slice(0, room)}${marker}` } satisfies ToolSpec
}

/**
 * The operation ids of an agent's catalog: its `deferredTools` patterns resolved through `tools.ids` (so only unary,
 * loaded operations), without the tools it always has and without `tools.search` itself. Empty without the MCP plugin.
 */
const catalogOf = Effect.fn('catalog of')(function* (agent: ResolvedAgent, always: ReadonlyArray<string>) {
  const patterns = agent.deferral.catalog
  if (patterns.length === 0 || !(yield* registered(toolsIds.id))) return []
  const kernel = yield* Kernel
  const exclude = patterns.flatMap(pattern => (pattern.startsWith('!') ? [pattern.slice(1)] : []))
  const include = patterns.filter(pattern => !pattern.startsWith('!') && pattern !== exposedMark)
  const exposed = patterns.includes(exposedMark)
  const listed = yield* kernel.invoke(toolsIds, exposed ? { include, exclude, channel: 'mcp' } : { scope: 'all', exclude, channel: 'mcp' })

  const skip = new Set([...always, toolsSearch.id])
  return AgentPresets.filterTools(
    agent,
    listed.operations.filter(id => !skip.has(id) && (exposed || include.some(pattern => matches(pattern, id)))),
  )
})

const SearchOutput = Schema.Struct({ tools: Schema.Array(Schema.Struct({ operation: Schema.String })) })
const decodeSearchOutput = Schema.decodeUnknownOption(SearchOutput)

/**
 * Catalog tools the agent found in this thread: the matches of its successful `tools.search` calls, plus catalog tools
 * the agent called by name before any search (first use loads the schema for the next step). Derived from the stored
 * messages, so the loaded set survives a restart, a resume and compaction without state of its own.
 */
const loadedFrom = (messages: ReadonlyArray<Message>, participantId: string, catalogIds: ReadonlyArray<string>) => {
  const pending = new Set<string>()
  const loaded = new Set<string>()
  const catalog = new Set(catalogIds)
  for (const message of messages)
    for (const part of message.parts) {
      if (part._tag === 'ToolCall' && message.author.id === participantId) {
        if (part.tool === toolsSearch.id) pending.add(part.callId)
        if (catalog.has(part.tool)) loaded.add(part.tool)
      }
      if (part._tag !== 'ToolResult' || !pending.has(part.callId)) continue
      pending.delete(part.callId)
      if (part.isError) continue
      for (const tool of Option.match(decodeSearchOutput(part.output), { onNone: () => [], onSome: output => output.tools })) loaded.add(tool.operation)
    }
  return loaded
}

interface ResolvedToolset {
  /** What the model call offers; `operationOf` also maps every catalog tool, so calling one by name before loading it works. */
  readonly toolset: Toolset
  readonly mode: 'none' | 'eager' | 'deferred'
  readonly alwaysLoaded: ReadonlyArray<string>
  readonly loaded: ReadonlyArray<string>
  readonly catalogSize: number
  readonly catalogTokens: number
  /** Offered tools whose schema plus description exceeded the per-tool token budget; their description was trimmed. */
  readonly oversized: ReadonlyArray<string>
  /** The catalog's operation ids: callable by name before a search loads them. */
  readonly catalogIds: ReadonlyArray<string>
}

const toolRefsOf = (ids: ReadonlyArray<string>) => ids.map(operationId => ({ operationId, toolName: toolNameOf(operationId) }))

/**
 * The agent's tools for one model call. Its own tools are always offered. The catalog (`deferredTools`) is offered in
 * full when eager; when deferred the model gets `tools_search` instead, plus the full schema of every catalog tool a
 * search in this thread found (Anthropic's tool-search semantics: a search result loads its matches).
 */
const resolveToolset = Effect.fn('toolset resolve')(function* (
  agent: ResolvedAgent,
  messages: ReadonlyArray<Message>,
  /** Which loaded operations the call may offer (plan mode keeps queries, an edit format drops one edit tool). */
  keep: (operation: AnyOperation) => boolean = () => true,
  /** Operation ids this thread always loads on top of the agent's own (an active goal's tools). */
  extra: ReadonlyArray<string> = [],
) {
  const always = AgentPresets.filterTools(agent, [...new Set([...(yield* toolsFor(agent)), ...extra])])
  const catalog = yield* catalogOf(agent, always)
  const searchable = yield* registered(toolsSearch.id)
  const ids = [...new Set([...always, ...(catalog.length > 0 && searchable ? [toolsSearch.id] : []), ...catalog])]
  const all = yield* toolsetFor(ids)

  const specOf = new Map(all.specs.map(spec => [spec.name, spec]))
  const specsFor = (operationIds: ReadonlyArray<string>) =>
    operationIds.flatMap(id => {
      const spec = specOf.get(toolNameOf(id))
      return spec === undefined ? [] : [spec]
    })
  const available = (operationIds: ReadonlyArray<string>) =>
    operationIds.filter(id => {
      const operation = all.operationOf.get(toolNameOf(id))
      return specOf.has(toolNameOf(id)) && operation !== undefined && keep(operation)
    })
  const alwaysIds = available(always)
  const catalogIds = available(catalog)
  const alwaysTokens = estimateSpecTokens(specsFor(alwaysIds))
  const catalogTokens = estimateSpecTokens(specsFor(catalogIds))
  // The always-offered tools count against the same budget as the catalog: deferring only the catalog would still send
  // over the threshold the setting names.
  const deferring =
    catalogIds.length > 0 &&
    searchable &&
    (agent.deferral.mode === 'always' ||
      (agent.deferral.mode === 'auto' &&
        (alwaysIds.length + catalogIds.length > agent.deferral.maxTools || alwaysTokens + catalogTokens > agent.deferral.maxTokens)))
  const mode = catalogIds.length === 0 ? 'none' : deferring ? 'deferred' : 'eager'
  const found = loadedFrom(messages, agent.participantId, catalogIds)
  // First-loaded order, never catalog order: a tool loaded later appends at the end so the tools a provider cached keep
  // their positions.
  const loaded = deferring ? [...found].filter(id => catalogIds.includes(id)) : []
  const offeredIds = mode === 'deferred' ? [...new Set([...alwaysIds, toolsSearch.id])] : mode === 'eager' ? [...alwaysIds, ...catalogIds] : alwaysIds
  const offeredSpecs = specsFor([...offeredIds, ...loaded])
  const oversized = offeredSpecs.flatMap(spec => (specLength(spec) > agent.deferral.perToolTokens * 4 ? [all.operationOf.get(spec.name)?.id ?? spec.name] : []))
  const toolset: Toolset = { specs: offeredSpecs.map(spec => capSpec(spec, agent.deferral.perToolTokens)), operationOf: all.operationOf, tools: all.tools }
  const resolved: ResolvedToolset = {
    toolset,
    mode,
    alwaysLoaded: offeredIds,
    loaded,
    catalogSize: catalogIds.length,
    catalogTokens,
    oversized,
    catalogIds,
  }
  return resolved
})

const SearchInput = Schema.Struct({ query: Schema.String, limit: Schema.optionalKey(Schema.Number) })
const decodeSearchInput = Schema.decodeUnknownOption(SearchInput)

/**
 * The input an agent's `tools.search` call runs with: the model's query and limit, scoped to the agent's catalog so a
 * search never offers a tool the agent could not call. Other fields the model sent are dropped.
 */
const scopedSearchInput = Effect.fn('scoped search input')(function* (agent: ResolvedAgent, input: typeof Schema.Json.Type) {
  const catalog = yield* catalogOf(agent, yield* toolsFor(agent))

  const decoded = decodeSearchInput(input)
  if (catalog.length === 0 || Option.isNone(decoded)) return input
  const scoped: typeof Schema.Json.Type = { query: decoded.value.query, scope: 'all', operations: catalog }
  return decoded.value.limit === undefined ? scoped : { ...scoped, limit: decoded.value.limit }
})

/** The deferred-tool helpers agent-loop's prompt, turn and `agent.tools` share. */
export class DeferredTools {
  static readonly resolve = resolveToolset
  static readonly scopeSearch = scopedSearchInput
  static readonly refsOf = toolRefsOf
  static readonly estimateTokens = estimateSpecTokens
}
