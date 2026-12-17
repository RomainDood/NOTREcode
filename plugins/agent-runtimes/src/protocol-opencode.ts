import { Option, Schema } from 'effect'
import type { ExternalEvent } from '@notrecode/agent-runtime-contracts/events'
import { opencodeProtocolId } from '@notrecode/agent-runtime-contracts/ids'
import type { ExternalProtocol, ExternalProtocolArgs } from '@notrecode/agent-runtime-contracts/protocol'
import { jsonOf, short } from './protocol-lines.ts'
import { cliActivity } from './tool-views.ts'

const OpencodeText = Schema.Struct({ type: Schema.Literal('text'), text: Schema.String })
const OpencodeReasoning = Schema.Struct({ type: Schema.Literal('reasoning'), text: Schema.String })

const OpencodeTool = Schema.Struct({
  type: Schema.Literal('tool'),
  id: Schema.String,
  tool: Schema.String,
  state: Schema.Union([
    Schema.Struct({
      status: Schema.Literal('completed'),
      input: Schema.optionalKey(Schema.Json),
      output: Schema.optionalKey(Schema.NullOr(Schema.String)),
      metadata: Schema.optionalKey(Schema.Json),
    }),
    Schema.Struct({
      status: Schema.Literal('error'),
      input: Schema.optionalKey(Schema.Json),
      // A live event carries the text; a reconciled message carries the structured error part.
      error: Schema.Union([Schema.String, Schema.Struct({ message: Schema.String })]),
    }),
  ]),
})

const OpencodeStepFinish = Schema.Struct({
  type: Schema.Literal('step-finish'),
  cost: Schema.optionalKey(Schema.Number),
  tokens: Schema.Struct({
    input: Schema.Number,
    output: Schema.Number,
    cache: Schema.Struct({ read: Schema.optionalKey(Schema.Number), write: Schema.optionalKey(Schema.Number) }),
  }),
})

/** `opencode run --format json` writes `{ type, timestamp, sessionID, part | error }`; `sessionID` is on every line. */
const OpencodeLine = Schema.Union([
  Schema.Struct({ type: Schema.Literal('text'), sessionID: Schema.String, part: OpencodeText }),
  Schema.Struct({ type: Schema.Literal('reasoning'), sessionID: Schema.String, part: OpencodeReasoning }),
  Schema.Struct({ type: Schema.Literal('tool_use'), sessionID: Schema.String, part: OpencodeTool }),
  Schema.Struct({ type: Schema.Literal('step_finish'), sessionID: Schema.String, part: OpencodeStepFinish }),
  Schema.Struct({ type: Schema.Literal('error'), sessionID: Schema.String, error: Schema.Struct({ message: Schema.String }) }),
])
const decodeLine = Schema.decodeUnknownOption(OpencodeLine)

/** The provider's own dollars as micros, the unit usage is recorded in: a cost is carried, never rounded to zero. */
const costMicros = (cost: number | undefined) => (cost === undefined || !Number.isFinite(cost) ? 0 : Math.max(0, Math.round(cost * 1_000_000)))

const errorTextOf = (error: string | { readonly message: string }) => (typeof error === 'string' ? error : error.message)

const decodeLaunch = Schema.decodeUnknownOption(
  Schema.Struct({
    description: Schema.String,
    prompt: Schema.String,
    agent: Schema.optionalKey(Schema.String),
    model: Schema.optionalKey(Schema.String),
    sessionID: Schema.optionalKey(Schema.String),
  }),
)
const decodeSession = Schema.decodeUnknownOption(Schema.Struct({ metadata: Schema.Struct({ sessionID: Schema.String }) }))

const toolEvents = (tool: typeof OpencodeTool.Type): ReadonlyArray<ExternalEvent> => {
  const state = tool.state
  const call: ExternalEvent = { _tag: 'ToolCall', callId: tool.id, tool: tool.tool, input: state.input ?? null }
  if (state.status === 'completed' && (tool.tool === 'subagent' || tool.tool === 'task')) {
    const launch = Option.getOrUndefined(decodeLaunch(state.input))
    if (launch) {
      // The completed part acknowledges the launch. The CLI waits for the child, but only prints the parent's reply.
      const sessionID = Option.getOrUndefined(decodeSession(state.metadata))?.metadata.sessionID ?? launch.sessionID
      const input = sessionID === undefined ? launch : { ...launch, sessionID }
      return [
        { ...call, input },
        {
          _tag: 'Subagent',
          parent: tool.id,
          activity: { _tag: 'Started', background: true, outlivesTurn: false, name: launch.description, task: launch.prompt, model: launch.model ?? null },
        },
      ]
    }
  }
  const result: ExternalEvent =
    state.status === 'completed'
      ? { _tag: 'ToolResult', callId: tool.id, output: { output: state.output ?? null, error: null }, isError: false }
      : { _tag: 'ToolResult', callId: tool.id, output: { output: null, error: errorTextOf(state.error) }, isError: true }
  return [call, result]
}

/**
 * Each line carries the session id, so the first turn stores it and the next one resumes it. Reconcile can print a text
 * part's tail as a second line: two Text parts are the same answer, not a duplicate to merge.
 */
const opencodeEvents = (line: string): Option.Option<ReadonlyArray<ExternalEvent>> => {
  const parsed = jsonOf(line)
  if (Option.isNone(parsed)) return Option.none()
  const decoded = decodeLine(parsed.value)
  if (Option.isNone(decoded)) return Option.none()
  const value = decoded.value
  const session: ExternalEvent = { _tag: 'Session', sessionId: value.sessionID }
  if (value.type === 'error') return Option.some([session, { _tag: 'Failure', message: short(value.error.message, 2_000) }])
  const part = value.part
  if (part.type === 'text') return Option.some([session, { _tag: 'Text', text: part.text }])
  if (part.type === 'reasoning') return Option.some([session, { _tag: 'Reasoning', text: part.text }])
  if (part.type === 'tool') return Option.some([session, ...toolEvents(part)])
  return Option.some([
    session,
    {
      _tag: 'Usage',
      provider: opencodeProtocolId,
      model: null,
      inputTokens: Math.trunc(part.tokens.input),
      outputTokens: Math.trunc(part.tokens.output),
      cachedTokens: Math.trunc(part.tokens.cache.read ?? 0),
      ...(part.tokens.cache.write === undefined || part.tokens.cache.write === 0 ? {} : { cacheWriteTokens: Math.trunc(part.tokens.cache.write) }),
      costMicros: costMicros(part.cost),
    },
  ])
}

const opencodeArgs = (input: ExternalProtocolArgs) => [
  'run',
  '--format',
  'json',
  // OpenCode names a model `provider/model` (`opencode-go/<model>`), `#variant` included: the id goes through whole.
  ...(input.model == null ? [] : ['--model', input.model]),
  // A private server inside the account profile's XDG directories: the shared background service would answer for
  // another profile. `--auto` only in a full-access thread: otherwise a turn needing a permission it was not granted
  // is refused, which is this runtime's default: a CLI never auto-approves work on the user's machine.
  '--standalone',
  ...(input.fullAccess ? ['--auto'] : []),
  ...(input.sessionId === null ? [] : ['--session', input.sessionId]),
  ...(input.images ?? []).flatMap(image => ['--file', image.path]),
]

/** `opencode run --format json [--model <provider/model>] --standalone [--session <id>] [--file <image>…]`, prompt on stdin. */
export const opencodeProtocol: ExternalProtocol = {
  id: opencodeProtocolId,
  binary: 'opencode',
  defaultModel: 'opencode',
  args: opencodeArgs,
  stdin: prompt => prompt,
  images: true,
  parseLine: opencodeEvents,
  // OpenCode reads its global AGENTS.md from its config directory (and `~/.claude/CLAUDE.md` when that is missing); its
  // login lives in the data directory, so an empty config directory keeps the account and drops the instructions.
  withoutGlobalInstructions: scratch => ({ OPENCODE_CONFIG_DIR: scratch, OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: '1' }),
  // OpenCode's tool names and inputs (`shell` is the newer `bash`; a file is `filePath`, or `path` in newer releases).
  toolViews: [
    { tool: 'bash', label: 'Run', summary: ['{input.command}'], activity: cliActivity.ran },
    { tool: 'shell', label: 'Run', summary: ['{input.command}'], activity: cliActivity.ran },
    { tool: 'read', label: 'Read', summary: ['{input.filePath}', '{input.path}'], activity: cliActivity.read },
    { tool: 'write', label: 'Write', summary: ['{input.filePath}', '{input.path}'], activity: cliActivity.wrote },
    { tool: 'edit', label: 'Edit', summary: ['{input.filePath}', '{input.path}'], activity: cliActivity.edited },
    { tool: 'glob', label: 'Glob', summary: ['{input.pattern} in {input.path}', '{input.pattern}'], activity: cliActivity.searched },
    { tool: 'grep', label: 'Grep', summary: ['{input.pattern} in {input.path}', '{input.pattern}'], activity: cliActivity.searched },
    { tool: 'webfetch', label: 'Fetch', summary: ['{input.url}'] },
  ],
  // OpenCode 2.4 reads OPENCODE_CONFIG_CONTENT as one more config layer in its `--standalone` server (measured 2026-12-07:
  // the background service ignores it). `timeout.startup` covers `notre mcp serve` booting every capability, 5–9 s on a busy
  // Mac: with the default the first step's catalog was built before the server answered, and the agent saw no notrecode.
  gatewayEnvironment: gateway => ({
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      mcp: {
        servers: {
          [gateway.name]: { type: 'local', command: [gateway.command, ...gateway.args], environment: gateway.env, timeout: { startup: 60_000 } },
        },
      },
    }),
  }),
}
