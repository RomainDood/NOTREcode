import { Option, Schema } from 'effect'
import type { ExternalEvent } from '@notrecode/agent-runtime-contracts/events'
import { copilotProtocolId } from '@notrecode/agent-runtime-contracts/ids'
import type { ExternalProtocol, ExternalProtocolArgs } from '@notrecode/agent-runtime-contracts/protocol'
import { jsonOf, short } from './protocol-lines.ts'

/**
 * `copilot -p --output-format json` writes one JSON line per session event: `{ type, data, id, timestamp, parentId? }`.
 * Only the events this runtime maps are listed; a delta, an idle or a type a newer CLI adds is recognized and dropped.
 */
const CopilotEnvelope = Schema.Struct({ type: Schema.String, data: Schema.optionalKey(Schema.Json) })
const decodeEnvelope = Schema.decodeUnknownOption(CopilotEnvelope)

const SessionStart = Schema.Struct({ sessionId: Schema.String })
const ModelChange = Schema.Struct({ newModel: Schema.String })
const AssistantMessage = Schema.Struct({ content: Schema.String })
const AssistantReasoning = Schema.Struct({ content: Schema.String })
const ToolStart = Schema.Struct({
  toolCallId: Schema.String,
  toolName: Schema.String,
  // Present when the tool comes from an MCP server; the tool name alone would be ambiguous across servers.
  mcpServerName: Schema.optionalKey(Schema.String),
  arguments: Schema.optionalKey(Schema.Json),
})
const ToolComplete = Schema.Struct({
  toolCallId: Schema.String,
  success: Schema.Boolean,
  result: Schema.optionalKey(Schema.Struct({ content: Schema.optionalKey(Schema.NullOr(Schema.String)) })),
  error: Schema.optionalKey(Schema.Struct({ message: Schema.String })),
})
const AssistantUsage = Schema.Struct({
  model: Schema.optionalKey(Schema.String),
  inputTokens: Schema.optionalKey(Schema.Number),
  outputTokens: Schema.optionalKey(Schema.Number),
  cacheReadTokens: Schema.optionalKey(Schema.Number),
  cacheWriteTokens: Schema.optionalKey(Schema.Number),
})
const SessionError = Schema.Struct({ errorType: Schema.String, message: Schema.String })

const decodeSessionStart = Schema.decodeUnknownOption(SessionStart)
const decodeModelChange = Schema.decodeUnknownOption(ModelChange)
const decodeAssistantMessage = Schema.decodeUnknownOption(AssistantMessage)
const decodeAssistantReasoning = Schema.decodeUnknownOption(AssistantReasoning)
const decodeToolStart = Schema.decodeUnknownOption(ToolStart)
const decodeToolComplete = Schema.decodeUnknownOption(ToolComplete)
const decodeAssistantUsage = Schema.decodeUnknownOption(AssistantUsage)
const decodeSessionError = Schema.decodeUnknownOption(SessionError)

/** `mcpServerName` prefixes the tool so two servers' `create_issue` stay distinct; a built-in tool keeps its own name. */
const toolNameOf = (tool: typeof ToolStart.Type) => (tool.mcpServerName === undefined ? tool.toolName : `${tool.mcpServerName}/${tool.toolName}`)

const toolResultOf = (tool: typeof ToolComplete.Type): ExternalEvent => ({
  _tag: 'ToolResult',
  callId: tool.toolCallId,
  output: { content: tool.result?.content ?? null, error: tool.error?.message ?? null },
  isError: !tool.success,
})

const copilotEvents = (line: string): Option.Option<ReadonlyArray<ExternalEvent>> => {
  const parsed = jsonOf(line)
  if (Option.isNone(parsed)) return Option.none()
  const envelope = decodeEnvelope(parsed.value)
  if (Option.isNone(envelope)) return Option.none()
  const data = envelope.value.data
  switch (envelope.value.type) {
    case 'session.start':
      return Option.map(decodeSessionStart(data), start => [{ _tag: 'Session', sessionId: start.sessionId }])
    case 'session.model_change':
      return Option.map(decodeModelChange(data), change => [{ _tag: 'Model', model: change.newModel }])
    case 'assistant.message':
      return Option.map(decodeAssistantMessage(data), message => (message.content.trim() === '' ? [] : [{ _tag: 'Text', text: message.content }]))
    case 'assistant.reasoning':
      return Option.map(decodeAssistantReasoning(data), reasoning => [{ _tag: 'Reasoning', text: reasoning.content }])
    case 'tool.execution_start':
      return Option.map(decodeToolStart(data), tool => [{ _tag: 'ToolCall', callId: tool.toolCallId, tool: toolNameOf(tool), input: tool.arguments ?? null }])
    case 'tool.execution_complete':
      return Option.map(decodeToolComplete(data), tool => [toolResultOf(tool)])
    case 'assistant.usage':
      return Option.map(decodeAssistantUsage(data), usage => [
        {
          _tag: 'Usage',
          provider: copilotProtocolId,
          model: usage.model ?? null,
          inputTokens: Math.trunc(usage.inputTokens ?? 0),
          outputTokens: Math.trunc(usage.outputTokens ?? 0),
          cachedTokens: Math.trunc(usage.cacheReadTokens ?? 0),
          ...(usage.cacheWriteTokens === undefined || usage.cacheWriteTokens === 0 ? {} : { cacheWriteTokens: Math.trunc(usage.cacheWriteTokens) }),
          // Copilot's `cost` is a premium-request multiplier, not USD: reporting it as micros would invent a price.
          costMicros: 0,
        },
      ])
    case 'session.error':
      return Option.map(decodeSessionError(data), error => [{ _tag: 'Failure', message: short(`${error.errorType}: ${error.message}`, 2_000) }])
    // Deltas, idle, permission requests and the other lifecycle events carry nothing to post: recognized, dropped.
    default:
      return Option.some([])
  }
}

const copilotArgs = (input: ExternalProtocolArgs) => [
  '-p',
  input.prompt,
  '--output-format',
  'json',
  ...(input.model == null ? [] : ['--model', input.model]),
  // A prompt-mode turn has no user to ask, so an unapproved tool is refused. Only a full-access thread permits every
  // tool up front; without the flag a turn that needs one fails (and the run hint names the approval-mode switch).
  ...(input.fullAccess ? ['--allow-all-tools'] : []),
  '--no-auto-update',
  '--no-color',
  // The prompt is the whole turn: never pause for a clarification on stdin.
  '--no-ask-user',
  ...(input.sessionId === null ? [] : ['--resume', input.sessionId]),
]

/** `copilot -p <prompt> --output-format json [--model <id>] [--allow-all-tools] [--resume <session>]`, no stdin. */
export const copilotProtocol: ExternalProtocol = {
  id: copilotProtocolId,
  binary: 'copilot',
  defaultModel: 'copilot',
  args: copilotArgs,
  stdin: () => null,
  parseLine: copilotEvents,
}
