import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import type { ThreadSubagent } from '../src/contracts.ts'
import { subagentsCardBody } from '../src/ui-metadata.ts'
import subagentsCardIsland, { LoadCard, SubagentsCard, SubagentsCardMessage, SubagentsCardNoDeps } from '../src/ui/subagents-card.ts'

/**
 * The Subagents card's body in the right context column (owner 2026-12-16): the same compact rows the composer's
 * expanded list draws, active subagents with their live step, model and elapsed time (and their own ↗), plus the
 * finished count; the generic raw rows no longer stand in its way.
 */

const row = (id: string, over: Partial<ThreadSubagent> = {}): ThreadSubagent => ({
  source: 'notrecode',
  id,
  name: id,
  task: `Task: ${id}`,
  state: 'running',
  result: null,
  detail: null,
  current: 'Run pnpm test',
  steps: [],
  model: 'claude-code/claude-opus-5-5',
  account: 'Claude Alex',
  startedAt: 1_000,
  finishedAt: null,
  threadId: `child-${id}`,
  callId: null,
  retryBlockedBy: null,
  parent: null,
  depth: 0,
  turnRunId: 'turn-1',
  openKind: 'thread',
  openThreadId: `child-${id}`,
  mark: 'running',
  modelName: 'claude-opus-5-5',
  since: 1_000,
  ...over,
})

const loaded = (rows: ReadonlyArray<ThreadSubagent>, finished: number, now = 10_000) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(SubagentsCardNoDeps, {})
    s.expectHas(LoadCard.make()).resolve(LoadCard, SubagentsCardMessage.Loaded({ rows: [...rows], finished, now }))

    return s
  })

describe('the Subagents card body', () => {
  it.effect('its slot item is the context.card:delegation.subagents body and the module is the provided component', () =>
    Effect.sync(() => {
      assert.deepStrictEqual(subagentsCardBody, {
        _tag: 'SlotItem',
        plugin: 'delegation',
        slot: 'context.card:delegation.subagents',
        id: 'delegation.subagents.body',
        title: 'Subagents',
        source: { _tag: 'Island', module: '@notrecode/delegation/ui/subagents-card' },
      })
      assert.strictEqual(subagentsCardIsland.component, SubagentsCard)
      assert.strictEqual(subagentsCardIsland.events, IslandEvents)
    }),
  )

  it.effect('lists the active subagents with live step, model and elapsed time, and opens one in its thread', () =>
    Effect.gen(function* () {
      const s = yield* loaded([row('a', { name: 'Split agent turns' }), row('b', { name: 'Settled', state: 'finished', mark: 'passed', result: 'done' })], 1)
      s.expect(Locator.attr('data-part', 'subagents-card')).toHaveAttribute('data-subagents-active', '1')
      s.expect(Locator.attr('data-part', 'subagents-card')).toHaveAttribute('data-subagents-finished', '1')
      s.expect(Locator.attr('data-part', 'subagent-row')).toHaveCount(1)
      s.expect(Locator.inside(Locator.attr('data-subagent', 'a'), Locator.attr('data-part', 'subagent-name'))).toHaveText('Split agent turns')
      s.expect(Locator.inside(Locator.attr('data-subagent', 'a'), Locator.attr('data-part', 'subagent-outcome'))).toHaveText('Running · Run pnpm test')
      s.expect(Locator.inside(Locator.attr('data-subagent', 'a'), Locator.attr('data-part', 'subagent-model'))).toHaveText('claude-opus-5-5')
      s.expect(Locator.inside(Locator.attr('data-subagent', 'a'), Locator.attr('data-part', 'subagent-time'))).toHaveText('9s')
      s.click(Locator.inside(Locator.attr('data-subagent', 'a'), Locator.attr('data-part', 'subagent-open'))).emitted(
        IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: 'child-a' } }),
      )
    }),
  )

  it.effect('once nothing runs the body says how many finished, and a CLI row opens the call that started it', () =>
    Effect.gen(function* () {
      const s = yield* loaded([], 3)
      s.expect(Locator.attr('data-part', 'subagent-row')).toBeAbsent()
      s.expect(Locator.attr('data-part', 'subagents-finished-count')).toHaveText('3 subagents finished')
      const cli = yield* loaded([row('cli', { source: 'cli', name: 'Map the plugin', threadId: null, callId: 'toolu_1', openThreadId: 'parent' })], 0)
      cli
        .click(Locator.inside(Locator.attr('data-subagent', 'cli'), Locator.attr('data-part', 'subagent-open')))
        .emitted(IslandEvents.RunCommand({ command: 'timeline.tool.reveal', input: { callId: 'toolu_1' } }))
    }),
  )
})
