import { assert, describe, it } from '@effect/vitest'
import { Option, Schema } from 'effect'
import type { ExternalEvent } from '@notrecode/agent-runtime-contracts/events'
import { copilotProtocol } from '../src/index.ts'

/** Recorded line shapes: `copilot -p --output-format json` writes `{ type, data, id, timestamp }`. */
const eventsOf = (line: typeof Schema.Json.Type) => {
  const parsed = copilotProtocol.parseLine(JSON.stringify(line))
  assert.isTrue(Option.isSome(parsed), `expected ${JSON.stringify(line)} to be recognized`)
  return Option.isSome(parsed) ? parsed.value : []
}

const message = (content: string) => ({
  type: 'assistant.message',
  data: { messageId: 'msg-1', content, turnId: 'turn-1' },
})

const toolStart = (data: typeof Schema.Json.Type) => ({ type: 'tool.execution_start', data })

const toolComplete = (data: typeof Schema.Json.Type) => ({ type: 'tool.execution_complete', data })

const failureTextOf = (events: ReadonlyArray<ExternalEvent>) => events.flatMap(event => (event._tag === 'Failure' ? [event.message] : [])).join('')

describe('copilot arguments', () => {
  it('names the model the thread selected, after the output format', () => {
    assert.deepStrictEqual(copilotProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: false, model: 'claude-sonnet-4.5' }).slice(0, 6), [
      '-p',
      'hi',
      '--output-format',
      'json',
      '--model',
      'claude-sonnet-4.5',
    ])
    assert.notInclude(copilotProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: false }), '--model', 'no model selected adds no flag')
  })
})

describe('copilot --output-format json', () => {
  it('reads the session id from session.start', () => {
    assert.deepStrictEqual(
      eventsOf({
        type: 'session.start',
        data: { sessionId: 'sess-1', version: 1, producer: 'copilot-agent', copilotVersion: '1.0.98', startTime: '2026-11-26T00:00:00.000Z' },
        id: 'evt-1',
        timestamp: '2026-11-26T00:00:00.000Z',
      }),
      [{ _tag: 'Session', sessionId: 'sess-1' }],
    )
  })

  it('turns an assistant message with content into text and drops the empty tool-request message', () => {
    assert.deepStrictEqual(eventsOf(message('hello')), [{ _tag: 'Text', text: 'hello' }])
    assert.deepStrictEqual(eventsOf(message('')), [])
    // A tool request rides on an empty assistant message: the call itself comes from tool.execution_start.
    assert.deepStrictEqual(
      eventsOf({
        type: 'assistant.message',
        data: { messageId: 'msg-1', content: '', turnId: 'turn-1', toolRequests: [{ toolCallId: 'call-1', name: 'shell', arguments: { command: 'ls' } }] },
      }),
      [],
    )
  })

  it('turns assistant reasoning into reasoning', () => {
    const { data } = message('')
    assert.deepStrictEqual(eventsOf({ type: 'assistant.reasoning', data: { ...data, reasoningId: 'r-1', content: 'weighing the request' } }), [
      { _tag: 'Reasoning', text: 'weighing the request' },
    ])
  })

  it('turns a tool execution start into a tool call, with the MCP server so a tool name stays unambiguous', () => {
    assert.deepStrictEqual(eventsOf(toolStart({ toolCallId: 'call-1', toolName: 'shell', arguments: { command: 'ls' } })), [
      { _tag: 'ToolCall', callId: 'call-1', tool: 'shell', input: { command: 'ls' } },
    ])
    assert.deepStrictEqual(eventsOf(toolStart({ toolCallId: 'call-2', toolName: 'create_issue', mcpServerName: 'github', arguments: { title: 'x' } })), [
      { _tag: 'ToolCall', callId: 'call-2', tool: 'github/create_issue', input: { title: 'x' } },
    ])
    // A tool may be called without arguments: the call still posts.
    assert.deepStrictEqual(eventsOf(toolStart({ toolCallId: 'call-3', toolName: 'shell' })), [
      { _tag: 'ToolCall', callId: 'call-3', tool: 'shell', input: null },
    ])
  })

  it('turns a tool execution completion into its result, success or error', () => {
    assert.deepStrictEqual(eventsOf(toolComplete({ toolCallId: 'call-1', success: true, result: { content: 'README.md' } })), [
      { _tag: 'ToolResult', callId: 'call-1', output: { content: 'README.md', error: null }, isError: false },
    ])
    assert.deepStrictEqual(eventsOf(toolComplete({ toolCallId: 'call-1', success: false, error: { message: 'exit 1' } })), [
      { _tag: 'ToolResult', callId: 'call-1', output: { content: null, error: 'exit 1' }, isError: true },
    ])
  })

  it('records assistant usage as Copilot tokens, never a dollar cost (its cost is a credit multiplier)', () => {
    assert.deepStrictEqual(
      eventsOf({
        type: 'assistant.usage',
        data: { model: 'gpt-5', inputTokens: 120, outputTokens: 30, cacheReadTokens: 20, cacheWriteTokens: 10, reasoningTokens: 5 },
      }),
      [
        {
          _tag: 'Usage',
          provider: 'copilot',
          model: 'gpt-5',
          inputTokens: 120,
          outputTokens: 30,
          cachedTokens: 20,
          cacheWriteTokens: 10,
          costMicros: 0,
        },
      ],
    )
  })

  it('turns session.model_change into the model used from then on', () => {
    assert.deepStrictEqual(eventsOf({ type: 'session.model_change', data: { previousModel: 'gpt-5', newModel: 'claude-sonnet-5', source: 'model_command' } }), [
      { _tag: 'Model', model: 'claude-sonnet-5' },
    ])
  })

  it('keeps the CLI error type in the failure, so quota and sign-in stay recognizable', () => {
    const quota = eventsOf({ type: 'session.error', data: { errorType: 'quota', message: 'You have exceeded your quota.' } })
    assert.deepStrictEqual(quota, [{ _tag: 'Failure', message: 'quota: You have exceeded your quota.' }])
    assert.match(failureTextOf(quota), /quota/i)

    const auth = eventsOf({ type: 'session.error', data: { errorType: 'authentication', message: 'Not signed in. Run copilot login.' } })
    assert.deepStrictEqual(auth, [{ _tag: 'Failure', message: 'authentication: Not signed in. Run copilot login.' }])
    assert.match(failureTextOf(auth), /authenticat/i)
  })

  it('ignores deltas, idle and lines that are not JSON or not an event this protocol knows', () => {
    assert.isTrue(Option.isNone(copilotProtocol.parseLine('Warning: something')))
    assert.isTrue(Option.isNone(copilotProtocol.parseLine('')))
    assert.deepStrictEqual(eventsOf({ type: 'assistant.message_delta', data: { messageId: 'm', deltaContent: 'he' } }), [])
    assert.deepStrictEqual(eventsOf({ type: 'session.idle', data: {} }), [])
    // A lifecycle line without a payload is still not unhandled output.
    assert.deepStrictEqual(eventsOf({ type: 'session.abort' }), [])
    assert.deepStrictEqual(eventsOf({ type: 'tool.shell_output', data: { toolCallId: 'call-1', output: 'partial' } }), [])
  })

  it('puts the prompt in the arguments, never on stdin, and resumes by session', () => {
    assert.deepStrictEqual(copilotProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: false }), [
      '-p',
      'hi',
      '--output-format',
      'json',
      '--no-auto-update',
      '--no-color',
      '--no-ask-user',
    ])
    assert.deepStrictEqual(copilotProtocol.args({ prompt: 'hi', sessionId: 'sess-1', fullAccess: false }).slice(-2), ['--resume', 'sess-1'])
    assert.isNull(copilotProtocol.stdin('hi'))
  })

  it('allows every tool only when the thread approval mode is full-access', () => {
    assert.notInclude(copilotProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: false }), '--allow-all-tools')
    assert.include(copilotProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: true }), '--allow-all-tools')
  })

  it('resolves its own CLI name', () => {
    assert.strictEqual(copilotProtocol.binary, 'copilot')
  })
})
