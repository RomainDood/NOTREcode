import { assert, describe, it } from '@effect/vitest'
import { Option, Schema } from 'effect'
import type { ExternalEvent } from '@notrecode/agent-runtime-contracts/events'
import { piProtocol, piReadOnlyTools } from '../src/index.ts'

/**
 * Recorded line shapes: `pi --mode json` writes the events `--mode rpc` emits, one JSON object per line
 * (`packages/coding-agent/docs/json.md`: session, message_end, tool_execution_end, auto_retry_end and the lifecycle
 * events this runtime adds nothing for).
 */
const eventsOf = (line: typeof Schema.Json.Type) => {
  const parsed = piProtocol.parseLine(JSON.stringify(line))
  assert.isTrue(Option.isSome(parsed), `expected ${JSON.stringify(line)} to be recognized`)
  return Option.isSome(parsed) ? parsed.value : []
}

const failureTextOf = (events: ReadonlyArray<ExternalEvent>) => events.flatMap(event => (event._tag === 'Failure' ? [event.message] : [])).join('')

describe('pi --mode json', () => {
  it('turns the session header into the session to resume', () => {
    assert.deepStrictEqual(eventsOf({ type: 'session', version: 3, id: 'pi-sess-1', timestamp: '2026-11-30T00:00:00.000Z', cwd: '/w' }), [
      { _tag: 'Session', sessionId: 'pi-sess-1' },
    ])
  })

  it('turns a completed assistant message into model, text, reasoning, tool call and usage', () => {
    const events = eventsOf({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'weighing' },
          { type: 'text', text: 'ok' },
          { type: 'toolCall', id: 'call-1', name: 'bash', arguments: { command: 'ls' } },
        ],
        provider: 'anthropic',
        model: 'claude-sonnet-5',
        usage: {
          input: 100,
          output: 20,
          cacheRead: 30,
          cacheWrite: 10,
          totalTokens: 160,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.0012 },
        },
        stopReason: 'toolUse',
        timestamp: 1,
      },
    })
    assert.deepStrictEqual(events, [
      { _tag: 'Model', model: 'claude-sonnet-5' },
      { _tag: 'Reasoning', text: 'weighing' },
      { _tag: 'Text', text: 'ok' },
      { _tag: 'ToolCall', callId: 'call-1', tool: 'bash', input: { command: 'ls' } },
      {
        _tag: 'Usage',
        provider: 'pi',
        model: 'claude-sonnet-5',
        inputTokens: 140,
        outputTokens: 20,
        cachedTokens: 30,
        cacheWriteTokens: 10,
        costMicros: 1200,
      },
    ])
  })

  it('drops the user echo and tool-result messages, and keeps the tool result from its execution end', () => {
    assert.deepStrictEqual(eventsOf({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: 'list the files' }], timestamp: 1 } }), [])
    assert.deepStrictEqual(
      eventsOf({
        type: 'tool_execution_end',
        toolCallId: 'call-1',
        toolName: 'bash',
        result: { content: [{ type: 'text', text: 'README.md' }], details: {} },
        isError: false,
        durationMs: 3,
      }),
      [{ _tag: 'ToolResult', callId: 'call-1', output: { content: [{ type: 'text', text: 'README.md' }], details: {} }, isError: false }],
    )
  })

  it('an errored assistant message and a final failed retry fail the turn with pi’s own text', () => {
    const errored = eventsOf({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [],
        model: 'claude-sonnet-5',
        stopReason: 'error',
        errorMessage: '429 rate limited',
        timestamp: 2,
      },
    })
    assert.strictEqual(failureTextOf(errored), '429 rate limited')
    assert.deepStrictEqual(eventsOf({ type: 'auto_retry_end', success: false, attempt: 3, finalError: '529 overloaded' }), [
      { _tag: 'Failure', message: '529 overloaded' },
    ])
  })

  it('recognizes the streaming and lifecycle events and adds nothing for them', () => {
    assert.deepStrictEqual(eventsOf({ type: 'agent_start' }), [])
    assert.deepStrictEqual(
      eventsOf({
        type: 'message_update',
        message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], timestamp: 1 },
        assistantMessageEvent: { type: 'text_delta', delta: 'o' },
      }),
      [],
    )
    assert.deepStrictEqual(eventsOf({ type: 'agent_settled' }), [])
  })

  it('ignores lines that are not JSON or not a pi event', () => {
    assert.isTrue(Option.isNone(piProtocol.parseLine('warning')))
    assert.isTrue(Option.isNone(piProtocol.parseLine('')))
    assert.isTrue(Option.isNone(piProtocol.parseLine('{"id":"x"}')))
  })

  it('puts the prompt after --, resumes the session and asks for the configured model', () => {
    assert.deepStrictEqual(piProtocol.args({ prompt: '-hi', sessionId: 'pi-sess-1', fullAccess: true, model: 'anthropic/claude-sonnet-5' }), [
      '--mode',
      'json',
      '--session',
      'pi-sess-1',
      '--model',
      'anthropic/claude-sonnet-5',
      '--approve',
      '--',
      '-hi',
    ])
    assert.isNull(piProtocol.stdin('hi'))
  })

  it('gives a thread that is not full-access only the read-only tools', () => {
    assert.deepStrictEqual(piProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: false, model: null }), [
      '--mode',
      'json',
      '--no-approve',
      '--tools',
      piReadOnlyTools,
      '--',
      'hi',
    ])
  })

  it('resolves its own CLI name and names the sign-in in its failure hint', () => {
    assert.strictEqual(piProtocol.binary, 'pi')
    assert.include(piProtocol.failureHint ?? '', 'pi auth login')
  })
})
