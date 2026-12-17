import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Option, Schema } from 'effect'
import { opencodeProtocol } from '../src/index.ts'

/** Recorded line shapes: `opencode run --format json` writes `{ type, timestamp, sessionID, part | error }`. */
const eventsOf = (line: typeof Schema.Json.Type) => {
  const parsed = opencodeProtocol.parseLine(JSON.stringify(line))
  assert.isTrue(Option.isSome(parsed), `expected ${JSON.stringify(line)} to be recognized`)
  return Option.isSome(parsed) ? parsed.value : []
}

const textLine = (text: string) => ({
  type: 'text',
  timestamp: 1_764_000_000_000,
  sessionID: 'ses-1',
  part: { id: 'prt-1', sessionID: 'ses-1', messageID: 'msg-1', type: 'text', text, time: { start: 1, end: 2 } },
})

const toolLine = (state: typeof Schema.Json.Type) => ({
  type: 'tool_use',
  timestamp: 1_764_000_000_000,
  sessionID: 'ses-1',
  part: { partID: 'prt-2', sessionID: 'ses-1', messageID: 'msg-1', type: 'tool', id: 'call-1', tool: 'bash', state },
})

describe('opencode run --format json', () => {
  it.effect('records the real 2.4.2 background launch, not its receipt as an answer or its child as the session', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const lines = yield* fs.readFileString(`${import.meta.dirname}/fixtures/opencode/real-subagent.ndjson`)
      const events = lines
        .trim()
        .split('\n')
        .flatMap(line => Option.getOrElse(opencodeProtocol.parseLine(line), () => []))
      assert.deepStrictEqual(
        events.filter(event => event._tag === 'Subagent'),
        [
          {
            _tag: 'Subagent',
            parent: 'call_4',
            activity: {
              _tag: 'Started',
              background: true,
              outlivesTurn: false,
              name: 'child',
              task: 'Do not use any tools. Reply with exactly: child',
              model: null,
            },
          },
        ],
      )
      assert.isFalse(events.some(event => event._tag === 'ToolResult' || (event._tag === 'Session' && event.sessionId !== 'ses_0')))
      assert.deepInclude(events, {
        _tag: 'ToolCall',
        callId: 'call_4',
        tool: 'subagent',
        input: { agent: 'general', description: 'child', prompt: 'Do not use any tools. Reply with exactly: child', sessionID: 'ses_5' },
      })
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it('recognizes task, but never invents a child on a failed launch', () => {
    const task = (state: Schema.Json) => {
      const line = toolLine(state)
      return eventsOf({ ...line, part: { ...line.part, tool: 'task' } }).map(event => event._tag)
    }
    assert.deepStrictEqual(task({ status: 'completed', input: { description: 'scan', prompt: 'check files' } }), ['Session', 'ToolCall', 'Subagent'])
    assert.deepStrictEqual(task({ status: 'error', error: 'launch refused' }), ['Session', 'ToolCall', 'ToolResult'])
  })

  it('reads the session id every line carries', () => {
    assert.deepStrictEqual(eventsOf(textLine('hello')), [
      { _tag: 'Session', sessionId: 'ses-1' },
      { _tag: 'Text', text: 'hello' },
    ])
  })

  it('turns a reasoning part into reasoning', () => {
    const { part } = textLine('considering')
    assert.deepStrictEqual(eventsOf({ ...textLine('considering'), type: 'reasoning', part: { ...part, type: 'reasoning', metadata: {} } }), [
      { _tag: 'Session', sessionId: 'ses-1' },
      { _tag: 'Reasoning', text: 'considering' },
    ])
  })

  it('turns a completed tool into a call and its result', () => {
    assert.deepStrictEqual(
      eventsOf(toolLine({ status: 'completed', input: { command: 'ls' }, output: 'README.md', title: 'bash', metadata: {}, time: { start: 1, end: 2 } })),
      [
        { _tag: 'Session', sessionId: 'ses-1' },
        { _tag: 'ToolCall', callId: 'call-1', tool: 'bash', input: { command: 'ls' } },
        { _tag: 'ToolResult', callId: 'call-1', output: { output: 'README.md', error: null }, isError: false },
      ],
    )
  })

  it('keeps a failed tool as an error result, whether its error is text or a structured part', () => {
    const failed = (error: typeof Schema.Json.Type) =>
      eventsOf(toolLine({ status: 'error', input: { command: 'false' }, error, metadata: {}, time: { start: 1, end: 2 } }))[2]
    assert.deepStrictEqual(failed('exit 1'), { _tag: 'ToolResult', callId: 'call-1', output: { output: null, error: 'exit 1' }, isError: true })
    assert.deepStrictEqual(failed({ message: 'exit 2' }), { _tag: 'ToolResult', callId: 'call-1', output: { output: null, error: 'exit 2' }, isError: true })
  })

  it('records a step finish as usage, with the cost in micros', () => {
    const events = eventsOf({
      type: 'step_finish',
      timestamp: 1_764_000_000_000,
      sessionID: 'ses-1',
      part: {
        id: 'prt-3',
        sessionID: 'ses-1',
        messageID: 'msg-1',
        type: 'step-finish',
        reason: 'stop',
        snapshot: 'snap-1',
        cost: 0.0123,
        tokens: { input: 120, output: 30, reasoning: 5, cache: { read: 20, write: 10 } },
      },
    })
    assert.deepStrictEqual(events, [
      { _tag: 'Session', sessionId: 'ses-1' },
      {
        _tag: 'Usage',
        provider: 'opencode',
        model: null,
        inputTokens: 120,
        outputTokens: 30,
        cachedTokens: 20,
        cacheWriteTokens: 10,
        costMicros: 12_300,
      },
    ])
  })

  it('turns an error line into a Failure carrying the CLI message', () => {
    const events = eventsOf({
      type: 'error',
      timestamp: 1_764_000_000_000,
      sessionID: 'ses-1',
      error: { type: 'unknown', message: 'OpenCode Go usage limit reached' },
    })
    assert.deepStrictEqual(events, [
      { _tag: 'Session', sessionId: 'ses-1' },
      { _tag: 'Failure', message: 'OpenCode Go usage limit reached' },
    ])
  })

  it('ignores lines that are not JSON or not an event this protocol knows', () => {
    assert.isTrue(Option.isNone(opencodeProtocol.parseLine('Warning: something')))
    assert.isTrue(Option.isNone(opencodeProtocol.parseLine('{"type":"step_start","sessionID":"ses-1","part":{}}')))
    assert.isTrue(Option.isNone(opencodeProtocol.parseLine('')))
  })

  it('runs a private server with the prompt on stdin, resuming its session', () => {
    assert.deepStrictEqual(opencodeProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: false }), ['run', '--format', 'json', '--standalone'])
    assert.deepStrictEqual(opencodeProtocol.args({ prompt: 'hi', sessionId: 'ses-1', fullAccess: false }).slice(-2), ['--session', 'ses-1'])
    assert.strictEqual(opencodeProtocol.stdin('hi'), 'hi')
  })

  it('names the model as `provider/model`, the full id with any variant, before its own flags', () => {
    assert.deepStrictEqual(opencodeProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: false, model: 'opencode-go/kimi-k2#fast' }).slice(0, 6), [
      'run',
      '--format',
      'json',
      '--model',
      'opencode-go/kimi-k2#fast',
      '--standalone',
    ])
    assert.notInclude(opencodeProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: false }), '--model')
  })

  it('auto-approves permission asks only when the thread approval mode is full-access', () => {
    assert.notInclude(opencodeProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: false }), '--auto')
    assert.include(opencodeProtocol.args({ prompt: 'hi', sessionId: null, fullAccess: true }), '--auto')
  })

  it('resolves its own CLI name', () => {
    assert.strictEqual(opencodeProtocol.binary, 'opencode')
  })
})
