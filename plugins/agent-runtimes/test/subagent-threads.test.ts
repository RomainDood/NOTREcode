import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { SubagentThreads } from '../src/subagent-threads.ts'

/** Owner 2026-12-14: a CLI's own subagent opens as any other thread, so each one is mirrored into a thread of its own. */
describe("a CLI subagent's own thread", () => {
  it.effect('is titled by its launch, and reads what it was asked, what it wrote and the tools it called', () =>
    Effect.sync(() => {
      assert.strictEqual(SubagentThreads.title(SubagentThreads.nameOf({ description: 'Map the plugin', prompt: 'Read it' })), 'Map the plugin')
      assert.strictEqual(SubagentThreads.title(SubagentThreads.nameOf({ prompt: 'Find the fold\nand report' })), 'Find the fold')
      assert.strictEqual(SubagentThreads.title(null), 'Subagent')
      // Owner 2026-12-16: a launch that names no subagent is named by its task's or first message's first line.
      assert.strictEqual(SubagentThreads.title(null, 'Find the fold'), 'Find the fold')
      assert.strictEqual(SubagentThreads.title(null, 'untitled'), 'Subagent')
      assert.strictEqual(SubagentThreads.title('Map the plugin', 'Read it'), 'Map the plugin')
      const launch = { description: 'Map', prompt: 'Read plugins/delegation' }
      assert.deepStrictEqual(SubagentThreads.partsOf({ _tag: 'Started', background: true, name: null, task: null, model: null }, launch), [
        { _tag: 'Text', text: 'Read plugins/delegation' },
      ])
      assert.deepStrictEqual(SubagentThreads.partsOf({ _tag: 'ToolCall', callId: 'c', tool: 'Read', input: { file_path: 'x' } }, launch), [
        { _tag: 'ToolCall', callId: 'c', tool: 'Read', input: { file_path: 'x' } },
      ])
      assert.deepStrictEqual(SubagentThreads.partsOf({ _tag: 'Ended', state: 'finished', text: 'done' }, launch), [])
      assert.strictEqual(SubagentThreads.resumedAgent({ to: 'agent-7', message: 'go on' }), 'agent-7')
      assert.deepStrictEqual(SubagentThreads.decode({ parent: 'toolu_1', threadId: 'sub-1' }), { parent: 'toolu_1', threadId: 'sub-1' })
    }),
  )

  it.effect("records the route it runs on: its own model, else its launch call's, else its turn's, on the turn's account", () =>
    Effect.sync(() => {
      const turn = { agent: 'claude-code', turnModel: 'opus', account: 'claude-a' }
      assert.deepStrictEqual(SubagentThreads.routeOf({ ...turn, launch: { prompt: 'Read it' }, started: null }), {
        model: 'claude-code/opus',
        account: 'claude-a',
        effort: null,
      })
      assert.strictEqual(SubagentThreads.routeOf({ ...turn, launch: { prompt: 'Read it', model: 'haiku' }, started: null })?.model, 'claude-code/haiku')
      assert.strictEqual(SubagentThreads.routeOf({ ...turn, launch: { model: 'haiku' }, started: 'sonnet' })?.model, 'claude-code/sonnet')
      assert.strictEqual(SubagentThreads.routeOf({ ...turn, launch: undefined, started: 'claude-code/sonnet' })?.model, 'claude-code/sonnet')
      // Unknown is not absent: with no model named anywhere, nothing is recorded.
      assert.isNull(SubagentThreads.routeOf({ ...turn, turnModel: null, launch: undefined, started: null }))
    }),
  )
})
