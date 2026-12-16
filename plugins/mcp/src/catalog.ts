import { Kernel } from '@notrecode/kernel/kernel-service'
import { type AnyOperation } from '@notrecode/kernel/operation'
import { isUnaryOperation } from '@notrecode/kernel/operation-kind'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { Context, Effect, Option, Schema } from 'effect'
import {
  channelOmission,
  type Exposure,
  type ResourceDescriptor,
  type ToolDescriptor,
  type ToolExposure,
  toolsExposed,
  type ToolsListInput,
} from '@notrecode/runtime-contracts/exposure'

/**
 * What the harness offers out of the box: reads of its own state, starting a thread and posting to it (what a remote
 * MCP caller needs to drive work), and the live lists as resources. Operations that are not loaded are skipped.
 */
export const defaultExposures: ReadonlyArray<Exposure> = [
  { _tag: 'Tool', operation: 'runtime.info' },
  {
    _tag: 'Internal',
    operation: 'notifications.audience',
    reason:
      'The routing and inbox adapters resolve an audience in-process when they publish an event; a transport caller must not enumerate recipients, infer a thread audience or read a team roster.',
  },
  { _tag: 'Tool', operation: 'threads.list' },
  { _tag: 'Tool', operation: 'threads.get' },
  { _tag: 'Tool', operation: 'threads.search' },
  { _tag: 'Tool', operation: 'messages.list' },
  { _tag: 'Tool', operation: 'runs.list' },
  { _tag: 'Tool', operation: 'runs.get' },
  // `notre inbox` is the list: the bare word runs this read with its own flags (`--status all`), and its help still lists
  // the verbs below it (`cli.default`). `notre inbox list` is the same read under its own name, `notre notifications list`
  // is the same rows under the notification center's own group (QA remote #8), and `i` is the letter the exposure claims
  // for the group word the bare call already runs: `notre i` is `notre inbox`, so the shortcut is declared where the command is.
  {
    _tag: 'Tool',
    operation: 'inbox.list',
    cli: { aliases: ['i', ['notifications', 'list']], positional: ['status'], default: true, capabilities: [] },
  },
  // The two writes behind `inbox read`: ids to mark read, then every unread row. Generated, like the read above, so the
  // CLI keeps no renderer of its own for the inbox.
  { _tag: 'Tool', operation: 'inbox.markRead', cli: { path: ['inbox', 'read'], positional: ['ids'], capabilities: [] } },
  { _tag: 'Tool', operation: 'inbox.markAllRead', cli: { path: ['inbox', 'read-all'], capabilities: [] } },
  { _tag: 'Tool', operation: 'inbox.counts' },
  { _tag: 'Tool', operation: 'tools.list' },
  {
    _tag: 'Tool',
    // The selection of tools.list without building its JSON Schemas: agent-loop, tools.search and the runtime server call
    // it in-process, `notre tools` reads it locally and, since the compact listing, over `--remote` too (`notre tools`
    // otherwise answers locally what it should ask the server for).
    operation: 'tools.ids',
    cli: { path: ['tools', 'ids'] },
    // One id per line: the whole answer of this read. A generated verb that prints raw JSON has nothing declaring
    // whether that JSON is the answer (`cli-output-inventory`, "every generated verb declares what a person sees").
    render: { _tag: 'Text', lines: [{ each: 'operations', lines: ['{.}'] }] },
  },
  { _tag: 'Tool', operation: 'tools.search', cli: { positional: ['query'] } },
  { _tag: 'Tool', operation: 'tools.describe', cli: { positional: ['operations'] } },
  { _tag: 'Tool', operation: 'tools.call', cli: { positional: ['operation'], flags: { input: { name: 'input', aliases: ['input-value'] } } } },
  {
    _tag: 'Tool',
    operation: 'tools.surface',
    cli: { positional: ['channel'] },
    render: {
      _tag: 'Text',
      lines: [
        '{channel}: {mode} ({reason})',
        'lists {tools|count} tools (~{estimatedTokens} tokens), {deferred} through tools.search/describe/call; flat: ~{flatEstimatedTokens} tokens',
        { each: 'tools', lines: ['  {operation}'] },
      ],
    },
  },
  { _tag: 'Tool', operation: 'mcp.servers.list' },
  { _tag: 'Tool', operation: 'events.recent' },
  { _tag: 'Tool', operation: 'threads.create' },
  { _tag: 'Tool', operation: 'messages.send' },
  {
    _tag: 'Resource',
    uri: 'notrecode://threads',
    name: 'threads',
    description: 'Threads, most recently updated first.',
    read: 'threads.list',
    watch: 'threads.watch',
  },
  { _tag: 'Resource', uri: 'notrecode://runs', name: 'runs', description: 'Durable runs and their states.', read: 'runs.list', watch: 'runs.watch' },
  {
    _tag: 'Resource',
    uri: 'notrecode://inbox',
    name: 'inbox',
    description: "The caller's attention inbox: approvals, failures, finished runs and mentions.",
    read: 'inbox.list',
    watch: 'inbox.watch',
  },
  {
    _tag: 'Resource',
    uri: 'notrecode://events',
    name: 'events',
    description: 'Recent harness events (MCP notifications, plugin events).',
    read: 'events.recent',
    watch: 'events.watch',
  },
]

const toJson = Schema.decodeUnknownOption(Schema.Json)

/**
 * A codec's schema document never changes, and a generation resolves one per exposed operation on every `tools.list`,
 * `tools.surface`, `tools.describe` and `tools.call`: 533 descriptors cost 25.5 ms to rebuild that way. Held per codec
 * identity, which a reload replaces along with the operations it describes.
 */
const schemaByCodec = new WeakMap<Schema.Top, Schema.Json>()

/** A JSON Schema 2020-12 document for one codec, shaped exactly like `notre ops describe` prints it. */
export const jsonSchemaOf = (codec: Schema.Top): Schema.Json => {
  const cached = schemaByCodec.get(codec)
  if (cached !== undefined) return cached
  const document = Schema.toJsonSchemaDocument(codec)
  const definitions = Object.keys(document.definitions).length === 0 ? {} : { $defs: document.definitions }
  const schema = Option.getOrElse(toJson({ $schema: 'https://json-schema.org/draft/2020-12/schema', ...document.schema, ...definitions }), () => ({}))
  schemaByCodec.set(codec, schema)
  return schema
}

/**
 * Where the catalog reports each tool it describes, so a boot that serves no MCP can prove it described none: a
 * `Context` service a test provides its own layer for, never a module-level counter.
 */
export class ToolDescribes extends Context.Service<ToolDescribes, { readonly describe: (operation: string) => void }>()('notrecode/mcp/ToolDescribes') {}

const describeTool = (operation: AnyOperation, exposure: ToolExposure | undefined, describes: ToolDescribes['Service'] | undefined): ToolDescriptor => {
  const kind = operation.kind === 'query' ? 'query' : 'mutation'
  describes?.describe(operation.id)
  // A descriptor carries a title, a render spec, CLI naming or completions only when the exposure sets them.
  // A tool with no declared title is named by its description's first sentence: a reader picking tools in Settings
  // lists a name, never only the raw operation id (`mcp.surface.core`).
  const optional: { -readonly [Key in 'title' | 'render' | 'cli' | 'complete' | 'audience' | 'omit']?: ToolDescriptor[Key] } = {}
  if (exposure?.title !== undefined) optional.title = exposure.title
  if (exposure?.render !== undefined) optional.render = exposure.render
  if (exposure?.cli !== undefined) optional.cli = exposure.cli
  if (exposure?.complete !== undefined) optional.complete = exposure.complete
  if (exposure?.audience !== undefined) optional.audience = exposure.audience
  if (exposure?.omit !== undefined) optional.omit = exposure.omit
  return {
    operation: operation.id,
    kind,
    description: operation.description ?? operation.id,
    readOnly: exposure?.readOnly ?? kind === 'query',
    destructive: exposure?.destructive ?? false,
    inputSchema: jsonSchemaOf(operation.input),
    outputSchema: jsonSchemaOf(operation.output),
    ...optional,
  }
}

interface SelectedTool {
  readonly operation: AnyOperation
  readonly exposure: ToolExposure | undefined
}

/**
 * The marked exposures (plus `include`) resolved against the unary operations this generation serves: what `tools.list`
 * and `tools.ids` both start from, without building a JSON Schema.
 */
const selectTools = Effect.fn('tools select')(function* (input: ToolsListInput) {
  const kernel = yield* Kernel
  const registry = new Map((yield* kernel.operations).map(operation => [operation.id, operation]))
  const marked = yield* kernel.invoke(toolsExposed, {})

  const excluded = (id: string) => (input.exclude ?? []).some(pattern => ToolCatalog.matchesToolPattern(pattern, id))
  const wanted = (id: string) => (input.operations === undefined || input.operations.includes(id)) && !excluded(id)
  // Two entries for one operation merge, the later one's fields winning: a plugin may add a `render` to a default entry.
  const markedTools = new Map<string, ToolExposure>()
  for (const entry of marked) if (entry._tag === 'Tool') markedTools.set(entry.operation, { ...markedTools.get(entry.operation), ...entry })
  // A channel asks only for what it reaches: a tool whose exposure omits it (with its reason) is left out.
  const reaches = (id: string) => input.channel === undefined || channelOmission({ omit: markedTools.get(id)?.omit, channel: input.channel }) === undefined
  const ids =
    input.scope === 'all'
      ? [...registry.keys()]
      : [
          ...[...markedTools.keys()].filter(reaches),
          ...[...registry.keys()].filter(id => (input.include ?? []).some(pattern => ToolCatalog.matchesToolPattern(pattern, id))),
        ]
  const entries = [...new Set(ids)]
    .filter(wanted)
    .filter(reaches)
    .sort()
    .flatMap((id): ReadonlyArray<SelectedTool> => {
      const operation = registry.get(id)
      return operation === undefined || !isUnaryOperation(operation) ? [] : [{ operation, exposure: markedTools.get(id) }]
    })
  const resources = marked.flatMap((entry): ReadonlyArray<ResourceDescriptor> => {
    if (entry._tag !== 'Resource') return []
    const read = registry.get(entry.read)
    if (read === undefined || !isUnaryOperation(read) || excluded(entry.read)) return []
    const watch = entry.watch === undefined ? undefined : registry.get(entry.watch)
    return [
      {
        uri: entry.uri,
        name: entry.name,
        description: entry.description ?? read.description ?? entry.name,
        read: entry.read,
        readInput: entry.readInput ?? {},
        watch: watch === undefined || watch.kind !== 'subscription' ? null : watch.id,
        watchInput: entry.watchInput ?? {},
      },
    ]
  })
  return { entries, resources }
})

/** One page of a tool list; `nextCursor` is set only when more items follow. */
const pageOf = <T>(items: ReadonlyArray<T>, options: { readonly limit?: number | undefined; readonly cursor?: string | undefined }) => {
  const parsed = Number(options.cursor ?? '0')
  const start = Number.isInteger(parsed) && parsed > 0 ? parsed : 0
  if (options.limit === undefined) return { items: items.slice(start), nextCursor: undefined }
  const end = start + options.limit
  return { items: items.slice(start, end), nextCursor: end < items.length ? String(end) : undefined }
}

/**
 * `tools.list`: the marked exposures (plus `include`), resolved against the operations this generation serves. Its JSON
 * Schemas are built here and nowhere earlier: a command that serves no MCP never describes a tool.
 */
export const listTools = Effect.fn('tools list')(function* (input: ToolsListInput) {
  const describes = Option.getOrUndefined(yield* Effect.serviceOption(ToolDescribes))
  const selected = yield* selectTools(input)
  const page = pageOf(selected.entries, input)

  return {
    // Each tool carries a title: the exposure's, else its description's first sentence, so Settings lists a name.
    tools: page.items.map(entry => {
      const described = describeTool(entry.operation, entry.exposure, describes)
      return described.title === undefined ? { ...described, title: TextKit.toolName(entry.operation.description ?? entry.operation.id) } : described
    }),
    resources: selected.resources,
    ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
  }
})

/** `tools.ids`: the same selection, keeping only the ids: no JSON Schema is built. */
const listToolIds = Effect.fn('tool ids list')(function* (input: ToolsListInput) {
  const selected = yield* selectTools(input)
  const page = pageOf(selected.entries, input)
  const kernel = yield* Kernel
  const served = new Set((yield* kernel.operations).map(operation => operation.id))
  // A plugin's own views' operations: reached by a client granted `@tools`, never listed as tools.
  const views = (yield* kernel.invoke(toolsExposed, {})).flatMap(entry => (entry._tag === 'View' && served.has(entry.operation) ? [entry.operation] : []))

  return {
    operations: page.items.map(entry => entry.operation.id),
    views: [...new Set(views)].sort(),
    ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
  }
})

/** The catalog every caller starts from: the selection without schemas (`select`), and its ids (`ids`). */
export class ToolCatalog {
  /**
   * The one pattern language `include`, `exclude` and `--expose` share: an exact operation id, or `prefix.*` for every id
   * under that prefix (`threads.*`, never `threads` itself, which is no id). The CLI asks it which `--expose` patterns
   * select nothing, so the answer is the rule the selection itself applies.
   */
  static readonly matchesToolPattern = (pattern: string, id: string) => (pattern.endsWith('.*') ? id.startsWith(pattern.slice(0, -1)) : pattern === id)
  static readonly select = selectTools
  static readonly ids = listToolIds
  static readonly page = pageOf
}
