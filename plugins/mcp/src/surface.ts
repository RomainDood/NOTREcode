import { WireError } from '@notrecode/kernel/errors'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { Effect, Option, Schema } from 'effect'
import { listTools } from './catalog.ts'
import { channelOmission, type ToolDescriptor, type ToolsListInput } from '@notrecode/runtime-contracts/exposure'
import {
  type SurfaceChannel,
  ToolCallFailed,
  ToolNotExposed,
  type ToolSchema,
  type ToolSurface,
  type ToolsSurfaceInput,
  type ToolsSurfaceOutput,
} from './contracts.ts'

/** The meta-tools that keep every exposed tool reachable from a progressive surface. Always listed. */
const metaTools: ReadonlyArray<string> = ['tools.search', 'tools.describe', 'tools.call']

/** What a remote caller needs first: who am I talking to, the threads, posting to one, and what waits for me. */
const defaultCore: ReadonlyArray<string> = [
  'runtime.info',
  'threads.list',
  'threads.get',
  'threads.create',
  'messages.list',
  'messages.send',
  'inbox.list',
  'runs.get',
]

/**
 * Clients that defer tools on their own: Claude Code (tool search on by default) and notrecode's own MCP client (its
 * agents search `mcp.*` through agent-loop's catalog).
 */
const defaults = { mode: 'auto', maxTools: 40, maxTokens: 10_000, flatClients: ['claude-code', 'notrecode'] } as const

const matches = (pattern: string, id: string) => (pattern.endsWith('.*') ? id.startsWith(pattern.slice(0, -1)) : pattern === id)

/**
 * The JSON length of one input schema. `tools.list` builds a fresh descriptor per call, so a descriptor is not a stable
 * key, but its schema is: `catalog.ts` holds one JSON Schema document per codec. 533 descriptors are 300 KB of JSON.
 */
const schemaLengths = new WeakMap<object, number>()

const schemaLength = (schema: Schema.Json) => {
  // A schema is a document object in practice; a bare `true`/`false`/null has no identity to key on.
  if (typeof schema !== 'object' || schema === null) return JSON.stringify(schema).length
  const known = schemaLengths.get(schema)
  if (known !== undefined) return known
  const length = JSON.stringify(schema).length
  schemaLengths.set(schema, length)
  return length
}

/** `{"name":N,"description":D,"inputSchema":S}`: the keys and punctuation of one definition, 39 characters. */
const definitionLength = (tool: ToolDescriptor) =>
  39 + JSON.stringify(tool.operation).length + JSON.stringify(tool.description).length + schemaLength(tool.inputSchema)

/**
 * Tokens of tool definitions at 4 characters per token, the estimate agent-loop uses (o200k measured 4.1 on this catalog,
 * plans/26). `JSON.stringify` of the array adds one pair of brackets and one comma between definitions, so the lengths
 * add up to the same number without rebuilding 300 KB of JSON per call.
 */
const estimateTokens = (tools: ReadonlyArray<ToolDescriptor>) =>
  tools.length === 0 ? 0 : Math.ceil((tools.reduce((total, tool) => total + definitionLength(tool), 0) + tools.length + 1) / 4)

/** `threads` and `thread` name the same view; a panel kind names the operations under its id. */
const singular = (word: string) => (word.endsWith('s') ? word.slice(0, -1) : word)
const inView = (view: ReadonlyArray<string>, id: string) => {
  const head = singular(id.split('.')[0] ?? id)
  return view.some(word => word !== '' && singular(word.toLowerCase()) === head)
}

/**
 * The tools a channel lists. Flat: every exposed tool. Progressive: the meta-tools, then the core, then tools of the
 * caller's view while `maxTools` allows; the rest stays reachable through the meta-tools. Pure, so every channel and
 * every test computes the same surface.
 */
const selectSurface = (options: {
  readonly channel: SurfaceChannel
  readonly tools: ReadonlyArray<ToolDescriptor>
  readonly surface?: ToolSurface | undefined
  readonly client?: string | undefined
  readonly view?: ReadonlyArray<string> | undefined
}): ToolsSurfaceOutput => {
  const surface = options.surface ?? {}
  const maxTools = surface.maxTools ?? defaults.maxTools
  const maxTokens = surface.maxTokens ?? defaults.maxTokens
  const flatClients = surface.flatClients ?? defaults.flatClients
  const flatEstimatedTokens = estimateTokens(options.tools)
  const flat = (reason: string): ToolsSurfaceOutput => ({
    channel: options.channel,
    mode: 'flat',
    reason,
    tools: options.tools,
    deferred: 0,
    estimatedTokens: flatEstimatedTokens,
    flatEstimatedTokens,
    flatClients: [...flatClients],
  })
  const mode = surface.mode ?? defaults.mode
  if (mode === 'flat') return flat('configured flat')
  if (options.client !== undefined && flatClients.includes(options.client)) return flat(`${options.client} defers tools itself (flatClients)`)
  const exposed = new Set(options.tools.map(tool => tool.operation))
  const missing = metaTools.filter(id => !exposed.has(id))
  // Without search, describe and call a hidden tool would be unreachable: every capability stays on every channel.
  if (missing.length > 0) return flat(`${missing.join(', ')} not exposed, so every tool is listed`)
  const fits = options.tools.length <= maxTools && flatEstimatedTokens <= maxTokens
  if (mode === 'auto' && fits) return flat(`${options.tools.length} tools, ~${flatEstimatedTokens} tokens fit maxTools ${maxTools} and maxTokens ${maxTokens}`)
  const core = surface.core ?? defaultCore
  const byId = new Map(options.tools.map(tool => [tool.operation, tool]))
  const meta = metaTools.flatMap(id => byId.get(id) ?? [])
  const pinned = options.tools.filter(tool => !metaTools.includes(tool.operation) && core.some(pattern => matches(pattern, tool.operation)))
  const chosen = new Set([...meta, ...pinned].map(tool => tool.operation))
  const room = Math.max(0, maxTools - chosen.size)
  const viewed = options.tools.filter(tool => !chosen.has(tool.operation) && inView(options.view ?? [], tool.operation)).slice(0, room)
  for (const tool of viewed) chosen.add(tool.operation)
  const listed = options.tools.filter(tool => chosen.has(tool.operation))
  return {
    channel: options.channel,
    mode: 'progressive',
    reason:
      mode === 'progressive'
        ? 'configured progressive'
        : `${options.tools.length} tools, ~${flatEstimatedTokens} tokens exceed maxTools ${maxTools} or maxTokens ${maxTokens}`,
    tools: listed,
    deferred: options.tools.length - listed.length,
    estimatedTokens: estimateTokens(listed),
    flatEstimatedTokens,
    flatClients: [...flatClients],
  }
}

/** `tools.surface`: the exposed list cut to what the channel lists now. */
const surfaceOf = Effect.fn('surface of')(function* (input: ToolsSurfaceInput, configured: Partial<Record<SurfaceChannel, ToolSurface>>) {
  const filters: { -readonly [Key in 'include' | 'exclude' | 'channel']?: ToolsListInput[Key] } = {
    channel: input.channel === 'mcp' ? 'mcp' : 'palette',
  }
  if (input.include !== undefined) filters.include = input.include
  if (input.exclude !== undefined) filters.exclude = input.exclude
  const { tools } = yield* listTools(filters)

  return selectSurface({ channel: input.channel, tools, surface: input.surface ?? configured[input.channel], client: input.client, view: input.view })
})

const schemaOf = (tool: ToolDescriptor): ToolSchema => {
  const optional: { -readonly [Key in 'title']?: ToolSchema[Key] } = {}
  if (tool.title !== undefined) optional.title = tool.title
  return {
    operation: tool.operation,
    kind: tool.kind,
    description: tool.description,
    readOnly: tool.readOnly,
    destructive: tool.destructive,
    inputSchema: tool.inputSchema,
    ...optional,
  }
}

/** `tools.describe`: the calling contract of exposed tools by id. */
const describeTools = Effect.fn('describe tools')(function* (operations: ReadonlyArray<string>) {
  const { tools } = yield* listTools({ operations })

  const found = new Set(tools.map(tool => tool.operation))
  return { tools: tools.map(schemaOf), missing: operations.filter(id => !found.has(id)) }
})

const encodeWireError = Schema.encodeSync(Schema.toCodecJson(WireError))

/** `tools.call`: one exposed tool by id, as the current caller; the tool's own guards and approvals decide. */
const callTool = Effect.fn('call tool')(function* (input: { readonly operation: string; readonly input?: typeof Schema.Json.Type }) {
  const { tools } = yield* listTools({ operations: [input.operation] })
  if (tools.length === 0) return yield* new ToolNotExposed({ operation: input.operation, message: `${input.operation} is not an exposed tool` })
  const omitted = channelOmission({ omit: tools[0]?.omit, channel: 'tools' })
  if (omitted !== undefined)
    return yield* new ToolNotExposed({ operation: input.operation, message: `${input.operation} is not offered through tools.call: ${omitted}` })
  const kernel = yield* Kernel
  const output = yield* kernel
    .invokeEncoded(input.operation, input.input ?? {})
    .pipe(
      Effect.mapError(error => new ToolCallFailed({ operation: input.operation, message: `${input.operation}: ${error._tag}`, error: encodeWireError(error) })),
    )

  // The kernel answered with the operation's JSON codec form.
  return Option.getOrElse(toJson(output), () => null)
})

const toJson = Schema.decodeUnknownOption(Schema.Json)

/** The tool surface: what each channel lists from the one exposure declaration, and the meta-tools that reach the rest. */
export class ToolSurfaces {
  static readonly metaTools = metaTools
  static readonly defaultCore = defaultCore
  static readonly estimateTokens = estimateTokens
  static readonly select = selectSurface
  static readonly of = surfaceOf
  static readonly describe = describeTools
  static readonly call = callTool
}
