import { contribute } from '@notrecode/kernel/contribution'
import { defineOperation } from '@notrecode/kernel/operation'
import { Effect, Schema } from 'effect'
import { CliNaming } from './cli-naming.ts'
import { RenderSpec } from './render.ts'

/**
 * Where a field's candidate values come from: the `id` (or `name`) of each row of an exposed list operation's output, or
 * the row field `value` names; a picker shows the row's `label` field (else its title or name).
 */
export const CompletionSource = Schema.Struct({
  list: Schema.NonEmptyString,
  rows: Schema.optionalKey(Schema.String),
  value: Schema.optionalKey(Schema.String),
  label: Schema.optionalKey(Schema.String),
})

/**
 * Who calls a tool: `people` (the default) see it among the palette's operations; `agents` marks plumbing an agent or a
 * pairing drives (a paired terminal's actions, a page's WebMCP calls), still listed under the palette's `>` commands.
 */
export const ToolAudience = Schema.Literals(['people', 'agents'])

/**
 * The harness catalog's mark: this entry was a row of the mcp plugin's hand-written catalog, moved next to the plugin
 * that owns the operation (composition wave 6c) so the row's owner changes and the authorization does not. It is what
 * `mcp.defaultExposures: false` drops: an installation that turned the harness catalog off keeps exactly the entries its
 * plugins published themselves, with no former harness row coming back. Omitted means the plugin published it.
 */
const HarnessDefault = Schema.optionalKey(Schema.Boolean)

/**
 * The channels a `Tool` entry reaches from its one declaration: a generated `notre` command (`cli`), an MCP/agent tool
 * listed by `tools.list` (`mcp`), a web and TUI palette action (`palette`), and `tools.call` plus the server's `@tools`
 * group (`tools`). A tool reaches every channel by default; a channel it is deliberately kept off names its reason in
 * `omit`, so the guard test fails on a missing channel without a declared reason.
 */
export const ToolChannel = Schema.Literals(['cli', 'mcp', 'palette', 'tools'])
export type ToolChannel = typeof ToolChannel.Type

/** One channel a tool is deliberately kept off, with the reason a reader can act on. */
const ToolChannelOmission = Schema.Struct({
  channel: ToolChannel,
  reason: Schema.NonEmptyString,
})
type ToolChannelOmission = typeof ToolChannelOmission.Type

/** The reason a tool is not offered on `channel`, when its exposure omits it. */
export const channelOmission = (options: { readonly omit?: ReadonlyArray<ToolChannelOmission> | undefined; readonly channel: ToolChannel }) =>
  options.omit?.find(entry => entry.channel === options.channel)?.reason

/** An operation a plugin offers as a tool to other plugins, agents and MCP callers. */
export const ToolExposure = Schema.TaggedStruct('Tool', {
  operation: Schema.NonEmptyString,
  harnessDefault: HarnessDefault,
  /** A query is read-only by default; set it for a mutation that changes nothing. */
  readOnly: Schema.optionalKey(Schema.Boolean),
  /** Destroys or overwrites state: MCP clients show it with a warning. */
  destructive: Schema.optionalKey(Schema.Boolean),
  title: Schema.optionalKey(Schema.String),
  /** How the CLI, the TUI and the web palette show the result as text (`@notrecode/runtime-contracts/render`); omitted is pretty JSON. */
  render: Schema.optionalKey(RenderSpec),
  /** The command-line spelling of the generated `notre` command; without it the path is the id and flags are the fields. */
  cli: Schema.optionalKey(CliNaming),
  /** Input field → the exposed list whose rows complete it, and the dotted path to those rows (`backlog.list`, `columns`). */
  complete: Schema.optionalKey(Schema.Record(Schema.String, CompletionSource)),
  /** `agents` keeps plumbing out of the palette's everyday list; omitted is `people`. */
  audience: Schema.optionalKey(ToolAudience),
  /** Channels deliberately left out, each with the reason; omitted reaches every channel. */
  omit: Schema.optionalKey(Schema.Array(ToolChannelOmission)),
})
export type ToolExposure = typeof ToolExposure.Type

/**
 * An operation deliberately not offered as a tool, with the reason: a plugin-to-plugin seam, a boot step, an agent-only
 * tool. `tools.list` ignores it; `pnpm run audit` counts an operation that is neither exposed nor internal as unclassified.
 */
export const InternalExposure = Schema.TaggedStruct('Internal', {
  operation: Schema.NonEmptyString,
  harnessDefault: HarnessDefault,
  reason: Schema.NonEmptyString,
})
export type InternalExposure = typeof InternalExposure.Type

/** Live state as an MCP resource: `read` answers `resources/read`; each element of `watch` sends `resources/updated`. */
export const ResourceExposure = Schema.TaggedStruct('Resource', {
  uri: Schema.NonEmptyString,
  harnessDefault: HarnessDefault,
  name: Schema.NonEmptyString,
  description: Schema.optionalKey(Schema.String),
  read: Schema.NonEmptyString,
  readInput: Schema.optionalKey(Schema.Json),
  watch: Schema.optionalKey(Schema.NonEmptyString),
  watchInput: Schema.optionalKey(Schema.Json),
})
export type ResourceExposure = typeof ResourceExposure.Type

/**
 * An operation a plugin's own views call and nothing else does (a panel's live feed, a stream it plays): discoverable
 * through `tools.ids` (`views`), never offered as a tool to agents or MCP callers, and never part of what `@tools` grants a
 * remote client.
 */
export const ViewExposure = Schema.TaggedStruct('View', {
  operation: Schema.NonEmptyString,
  harnessDefault: HarnessDefault,
  reason: Schema.NonEmptyString,
})
export type ViewExposure = typeof ViewExposure.Type

export const Exposure = Schema.Union([ToolExposure, ResourceExposure, InternalExposure, ViewExposure])
export type Exposure = typeof Exposure.Type

export const toolsExposed = defineOperation({
  id: 'tools.exposed',
  kind: 'query',
  description:
    'What plugins mark as exposed: operations offered as tools and live state offered as resources. Plugins add entries with `exposeTools` (a finalize contribution); `tools.list` resolves them against the registry.',
  input: Schema.Struct({}),
  output: Schema.Array(Exposure),
})

export const ToolDescriptor = Schema.Struct({
  /** The operation id; also the MCP tool name (MCP allows letters, digits, `_`, `-` and `.`). */
  operation: Schema.String,
  kind: Schema.Literals(['query', 'mutation']),
  title: Schema.optionalKey(Schema.String),
  description: Schema.String,
  readOnly: Schema.Boolean,
  destructive: Schema.Boolean,
  /** JSON Schema 2020-12 of the encoded input, the same document `notre ops describe <id>` prints as `input`. */
  inputSchema: Schema.Json,
  outputSchema: Schema.Json,
  render: Schema.optionalKey(RenderSpec),
  cli: Schema.optionalKey(CliNaming),
  complete: Schema.optionalKey(Schema.Record(Schema.String, CompletionSource)),
  audience: Schema.optionalKey(ToolAudience),
  /** Channels this tool is deliberately left off, each with its reason. */
  omit: Schema.optionalKey(Schema.Array(ToolChannelOmission)),
})
export type ToolDescriptor = typeof ToolDescriptor.Type

export const ResourceDescriptor = Schema.Struct({
  uri: Schema.String,
  name: Schema.String,
  description: Schema.String,
  read: Schema.String,
  readInput: Schema.Json,
  watch: Schema.NullOr(Schema.String),
  watchInput: Schema.Json,
})
export type ResourceDescriptor = typeof ResourceDescriptor.Type

export const ToolsListInput = Schema.Struct({
  operations: Schema.optionalKey(Schema.Array(Schema.String)).annotate({ description: 'Only these operation ids (repeatable).' }),
  scope: Schema.optionalKey(Schema.Literals(['exposed', 'all'])).annotate({
    description: '`exposed` (default): what plugins marked plus `include`; `all`: every unary operation in the registry.',
  }),
  include: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description: 'Extra operation ids or `prefix.*` patterns to expose on top of the marked ones (repeatable).',
  }),
  exclude: Schema.optionalKey(Schema.Array(Schema.String)).annotate({ description: 'Ids or `prefix.*` patterns to leave out (repeatable).' }),
  /** Page size: at most this many tools. Omitted: every match. */
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))).annotate({
    description: 'Page size: at most this many tools. Omitted: every match.',
  }),
  /** The `nextCursor` of the previous page; omitted: the first page. */
  cursor: Schema.optionalKey(Schema.String).annotate({ description: 'The `nextCursor` of the previous page; omit for the first page.' }),
  /** Only the tools this channel reaches: a tool whose `omit` names it is left out. Omitted: every exposed tool. */
  channel: Schema.optionalKey(ToolChannel).annotate({
    description:
      'Only the tools this channel reaches (`cli`, `mcp`, `palette`, `tools`): a tool whose exposure omits it is left out. Omitted: every exposed tool.',
  }),
})
export type ToolsListInput = typeof ToolsListInput.Type

export const toolsList = defineOperation({
  id: 'tools.list',
  kind: 'query',
  exposure: ['ui'],
  description:
    'Exposed operations as tools with the JSON Schema of their input and output, and exposed resources. Agents and the MCP server derive their tool lists from it. `limit` and `cursor` page the tools, with `nextCursor` when more follow.',
  input: ToolsListInput,
  output: Schema.Struct({ tools: Schema.Array(ToolDescriptor), resources: Schema.Array(ResourceDescriptor), nextCursor: Schema.optionalKey(Schema.String) }),
})

/**
 * The exposure convention: a plugin marks what it offers by returning this contribution from its setup. Entries naming
 * operations that are not loaded are ignored by `tools.list`, so a plugin may mark optional operations.
 */
/**
 * The exposure convention: a plugin marks what it offers by returning this contribution from its setup. Entries naming
 * operations that are not loaded are ignored by `tools.list`, so a plugin may mark optional operations.
 *
 * `defaults: true` says an entry was a row of the mcp plugin's harness catalog: it keeps that provenance so
 * `mcp.defaultExposures: false` still drops it (see `HarnessDefault`).
 */
export const exposeTools = (options: { readonly name: string; readonly entries: ReadonlyArray<Exposure>; readonly defaults?: boolean }) =>
  contribute(toolsExposed).finalize({
    name: `expose-${options.name}`,
    map: exposed => Effect.succeed([...exposed, ...options.entries.map(entry => (options.defaults === true ? { ...entry, harnessDefault: true } : entry))]),
  })
