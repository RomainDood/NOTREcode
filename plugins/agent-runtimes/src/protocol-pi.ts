import { Option, Schema } from 'effect'
import type { ExternalEvent } from '@notrecode/agent-runtime-contracts/events'
import { piProtocolId } from '@notrecode/agent-runtime-contracts/ids'
import type { ExternalProtocol, ExternalProtocolArgs } from '@notrecode/agent-runtime-contracts/protocol'
import { jsonOf, short } from './protocol-lines.ts'

/**
 * The tools a thread that is not full-access gets: pi never asks before running a tool it enabled, so the only safe
 * narrowing is pi's own read-only built-ins (`packages/coding-agent/src/core/tools/index.ts`, the four `readOnly` ones).
 */
export const piReadOnlyTools = 'read,grep,find,ls'

const PiTextBlock = Schema.Struct({ type: Schema.Literal('text'), text: Schema.String })
const PiThinkingBlock = Schema.Struct({ type: Schema.Literal('thinking'), thinking: Schema.String })
const PiToolCallBlock = Schema.Struct({ type: Schema.Literal('toolCall'), id: Schema.String, name: Schema.String, arguments: Schema.Json })
// A redacted image block carries no payload this runtime could post; it is recognized so its message still decodes.
const PiImageBlock = Schema.Struct({ type: Schema.Literal('image') })
const PiBlock = Schema.Union([PiTextBlock, PiThinkingBlock, PiToolCallBlock, PiImageBlock])

const PiUsage = Schema.Struct({
  input: Schema.Number,
  output: Schema.Number,
  cacheRead: Schema.optionalKey(Schema.Number),
  cacheWrite: Schema.optionalKey(Schema.Number),
  cost: Schema.optionalKey(Schema.Struct({ total: Schema.Number })),
})

const PiAssistant = Schema.Struct({
  role: Schema.Literal('assistant'),
  content: Schema.Array(PiBlock),
  model: Schema.optionalKey(Schema.String),
  usage: Schema.optionalKey(PiUsage),
  stopReason: Schema.optionalKey(Schema.String),
  errorMessage: Schema.optionalKey(Schema.String),
})

/** The user's echo, a tool result and a custom role: none of them is the answer this runtime posts. */
const PiOtherMessage = Schema.Struct({ role: Schema.String })

/** The lifecycle and streaming lines `pi --mode json` writes beside the ones this runtime reads. */
const piSilentTypes = [
  'agent_start',
  'agent_end',
  'agent_settled',
  'turn_start',
  'turn_end',
  'message_start',
  'message_update',
  'tool_execution_start',
  'tool_execution_update',
  'queue_update',
  'compaction_start',
  'compaction_end',
  'auto_retry_start',
  'session_info_changed',
  'thinking_level_changed',
  'entry_appended',
  'summarization_retry_scheduled',
  'summarization_retry_attempt_start',
  'summarization_retry_finished',
] as const

const PiLine = Schema.Union([
  Schema.Struct({ type: Schema.Literal('session'), id: Schema.String }),
  Schema.Struct({ type: Schema.Literal('message_end'), message: Schema.Union([PiAssistant, PiOtherMessage]) }),
  Schema.Struct({
    type: Schema.Literal('tool_execution_end'),
    toolCallId: Schema.String,
    toolName: Schema.String,
    result: Schema.optionalKey(Schema.Json),
    isError: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({ type: Schema.Literal('auto_retry_end'), success: Schema.Boolean, finalError: Schema.optionalKey(Schema.String) }),
  Schema.Struct({ type: Schema.Literals(piSilentTypes) }),
])
const decodeLine = Schema.decodeUnknownOption(PiLine)

const whole = (value: number | undefined) => (value === undefined || !Number.isFinite(value) ? 0 : Math.max(0, Math.trunc(value)))

/** The provider's own dollars as micros, the unit usage is recorded in: a cost is carried, never rounded to zero. */
const costMicros = (cost: number | undefined) => (cost === undefined || !Number.isFinite(cost) ? 0 : Math.max(0, Math.round(cost * 1_000_000)))

/**
 * `message_end` carries the whole assistant message once, so its blocks become the text, the reasoning and the calls in
 * the order pi produced them; usage comes with them. A tool result comes from the execution's own end, not from the
 * `toolResult` message pi also echoes.
 */
const assistantEvents = (message: typeof PiAssistant.Type): ReadonlyArray<ExternalEvent> => {
  const events: Array<ExternalEvent> = []
  if (message.model !== undefined) events.push({ _tag: 'Model', model: message.model })
  for (const block of message.content) {
    if (block.type === 'text') events.push({ _tag: 'Text', text: block.text })
    // An empty thinking block is a redacted one: there is no reasoning to show.
    else if (block.type === 'thinking') {
      if (block.thinking !== '') events.push({ _tag: 'Reasoning', text: block.thinking })
    } else if (block.type === 'toolCall') events.push({ _tag: 'ToolCall', callId: block.id, tool: block.name, input: block.arguments })
  }
  const usage = message.usage
  if (usage !== undefined && whole(usage.input) + whole(usage.output) > 0) {
    events.push({
      _tag: 'Usage',
      provider: piProtocolId,
      model: message.model ?? null,
      // Every usage row counts the whole prompt in `inputTokens`: pi reports `input` as the uncached part, its cache
      // reads and writes beside it.
      inputTokens: whole(usage.input) + whole(usage.cacheRead) + whole(usage.cacheWrite),
      outputTokens: whole(usage.output),
      cachedTokens: whole(usage.cacheRead),
      ...(whole(usage.cacheWrite) === 0 ? {} : { cacheWriteTokens: whole(usage.cacheWrite) }),
      costMicros: costMicros(usage.cost?.total),
    })
  }
  // An aborted turn is an interrupt, which the runtime already names; only a recorded error fails the turn.
  if (message.stopReason === 'error') events.push({ _tag: 'Failure', message: short(message.errorMessage ?? 'pi reported an error', 2_000) })
  return events
}

/** One `pi --mode json` line: the same events `--mode rpc` emits, one per line. */
const piEvents = (line: string): Option.Option<ReadonlyArray<ExternalEvent>> => {
  const parsed = jsonOf(line)
  if (Option.isNone(parsed)) return Option.none()
  const decoded = decodeLine(parsed.value)
  if (Option.isNone(decoded)) return Option.none()
  const value = decoded.value
  if (value.type === 'session') return Option.some([{ _tag: 'Session', sessionId: value.id }])
  if (value.type === 'tool_execution_end')
    return Option.some([{ _tag: 'ToolResult', callId: value.toolCallId, output: value.result ?? null, isError: value.isError ?? false }])
  if (value.type === 'auto_retry_end')
    return Option.some(value.success ? [] : [{ _tag: 'Failure', message: short(value.finalError ?? 'pi gave up retrying the model call', 2_000) }])
  if (value.type !== 'message_end') return Option.some([])
  const message = value.message
  // The user echo and the tool results come from elsewhere: `message.role` is what tells them apart.
  if (message.role !== 'assistant' || !('content' in message)) return Option.some([])
  return Option.some(assistantEvents(message))
}

/**
 * `--` ends pi's flag parsing, so a prompt that starts with `-` or `@` stays a message instead of a flag or a file
 * mention. `--approve` is pi's project trust, not a per-tool approval: pi runs an enabled tool unasked either way.
 */
const piArgs = (input: ExternalProtocolArgs) => [
  '--mode',
  'json',
  ...(input.sessionId === null ? [] : ['--session', input.sessionId]),
  ...(input.model == null ? [] : ['--model', input.model]),
  ...(input.fullAccess ? ['--approve'] : ['--no-approve', '--tools', piReadOnlyTools]),
  '--',
  input.prompt,
]

const piFailureHint =
  'Sign pi in with `pi auth login <provider>` (check it with `pi auth check --provider <provider>`), or set the runtime option { model: "<provider/id>" } to choose another model. A thread that is not full-access runs pi with its read-only tools only (read, grep, find, ls).'

/** `pi --mode json [--session <id>] [--model <m>] (--approve | --no-approve --tools read,grep,find,ls) -- <prompt>`, no stdin. */
export const piProtocol: ExternalProtocol = {
  id: piProtocolId,
  binary: 'pi',
  defaultModel: 'pi',
  args: piArgs,
  stdin: () => null,
  parseLine: piEvents,
  failureHint: piFailureHint,
}
