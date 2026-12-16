import { Subscription } from '@effect/ui'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import type { ThreadSubagent } from '../src/contracts.ts'
import { subagentRowsItem, subagentWorkingItem } from '../src/ui-metadata.ts'
import subagentRowsIsland, { LoadSubagentRows, SubagentRows, SubagentRowsMessage, SubagentRowsNoDeps } from '../src/ui/subagent-rows.ts'

/**
 * The composer stack's word for the working subagents: "3 subagents ↗" on the Working line while that turn runs (a
 * plain jump to the turn's list, `page.timeline.turn.reveal`), and on its own line in the dock after. The dock's line
 * expands that same compact subagent list in place (owner 2026-12-16): active subagents first, the first five rows
 * then Show more, each row its own ↗ to open its thread — never a separate Subagents page.
 */

const link = Locator.attr('data-subagent-link', 'turn-1')

const subagent = (id: string, over: Partial<ThreadSubagent> = {}): ThreadSubagent => ({
  source: 'notrecode',
  id,
  name: id,
  task: `Task: ${id}`,
  state: 'running',
  result: null,
  detail: null,
  current: null,
  steps: [],
  model: 'scripted/default',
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
  modelName: 'default',
  since: 1_000,
  ...over,
})

const loaded = (input: {
  readonly runId: string | null
  readonly waiting?: boolean
  readonly covered?: boolean
  readonly inline?: boolean
  readonly rows?: ReadonlyArray<ThreadSubagent>
  readonly finished?: number
}) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(SubagentRowsNoDeps, {})

    s.expectHas(LoadSubagentRows.make()).resolve(
      LoadSubagentRows,
      SubagentRowsMessage.Loaded({
        threadId: 'parent',
        link: { runId: input.runId, total: 3, running: 1, waiting: input.waiting ?? false, covered: input.covered ?? false },
        inline: input.inline ?? false,
        rows: [...(input.rows ?? [])],
        finished: input.finished ?? 0,
        now: 10_000,
      }),
    )
    // The page answers whether that turn's list is in view; until then the line waits.
    if (input.runId !== null && !(input.covered ?? false)) {
      s.expect(link).toBeAbsent()
      s.subscription(Subscription.keyOf('list', input.runId), SubagentRowsMessage.ListSeen({ shown: false }))
    }
    return s
  })

describe('the subagent line of the composer stack', () => {
  it.effect('its slot item sits under the processes, and the module is the provided component', () =>
    Effect.sync(() => {
      assert.deepStrictEqual(subagentRowsItem, {
        _tag: 'SlotItem',
        plugin: 'delegation',
        slot: 'thread.composer.dock',
        id: 'delegation.rows',
        rank: 120,
        title: 'Subagents',
        source: { _tag: 'Island', module: '@notrecode/delegation/ui/subagent-rows' },
      })
      assert.deepStrictEqual(
        [subagentWorkingItem.slot, subagentWorkingItem.id, subagentWorkingItem.source],
        ['thread.composer.working', 'delegation.working', subagentRowsItem.source],
        'the same word on the Working line',
      )
      assert.strictEqual(subagentRowsIsland.component, SubagentRows)
      assert.strictEqual(subagentRowsIsland.events, IslandEvents)
    }),
  )

  it.effect("one plain link names the turn's total, with no spinner or running count of its own, and expands the list in place", () =>
    Effect.gen(function* () {
      const s = yield* loaded({ runId: 'turn-1', rows: [subagent('a', { name: 'Parser' })] })
      s.expect(link).toHaveText('3 subagents')
      s.expect(Locator.inside(link, Locator.attr('role', 'status'))).toBeAbsent()
      s.expect(Locator.inside(link, Locator.attr('aria-hidden', 'true'))).toHaveCount(1)
      s.expect(Locator.attr('data-part', 'subagent-row')).toBeAbsent()
      assert.includeMembers([...s.subscriptions], [Subscription.keyOf('thread', 'parent'), 'poll'])
      s.click(link)
      s.expect(link).toHaveAttribute('aria-expanded', 'true')
      s.expect(Locator.attr('data-part', 'subagent-row')).toHaveCount(1)
      s.expect(Locator.inside(Locator.attr('data-subagent', 'a'), Locator.attr('data-part', 'subagent-name'))).toHaveText('Parser')
    }),
  )

  it.effect("on the Working line it is one quiet link after the clock that jumps to the turn's list; the dock's line stays quiet while that turn runs", () =>
    Effect.gen(function* () {
      const inline = yield* loaded({ runId: 'turn-1', inline: true })
      inline.expect(link).toHaveText('3 subagents')
      inline.expect(Locator.attr('data-dock-approval', '')).toBeAbsent()
      inline.click(link).emitted(IslandEvents.RunCommand({ command: 'timeline.turn.reveal', input: { runId: 'turn-1' } }))
      const covered = yield* loaded({ runId: 'turn-1', covered: true })
      covered.expect(link).toBeAbsent()
      covered.expect(Locator.attr('data-subagent-rows', '0')).toHaveAttribute('hidden', '')
      assert.includeMembers([...covered.subscriptions], ['poll'], 'it keeps reading, to speak once the turn is over')
    }),
  )

  it.effect("it hides while the turn's own list is on screen and comes back once that list scrolls away", () =>
    Effect.gen(function* () {
      for (const inline of [true, false]) {
        const s = yield* loaded({ runId: 'turn-1', inline })
        assert.includeMembers([...s.subscriptions], [Subscription.keyOf('list', 'turn-1')], "it watches that turn's list")
        s.subscription(Subscription.keyOf('list', 'turn-1'), SubagentRowsMessage.ListSeen({ shown: true }))
        s.expect(link).toBeAbsent()
        s.subscription(Subscription.keyOf('list', 'turn-1'), SubagentRowsMessage.ListSeen({ shown: false }))
        s.expect(link).toHaveText('3 subagents')
      }
      const outside = yield* loaded({ runId: null })
      assert.isFalse(
        [...outside.subscriptions].some(key => String(key).startsWith('list')),
        'no turn, no list to watch',
      )
    }),
  )

  // Owner 2026-12-16: the line opened a full "Subagents" page of raw task cards. It expands the same compact rows the
  // turn's subagent list draws, in place: active first, the first five then Show more, no page.
  it.effect('the dock’s line expands the thread’s subagents in place: active first, five then Show more, each opening its own thread', () =>
    Effect.gen(function* () {
      const rows = [
        subagent('a', { name: 'Alpha', current: 'Run pnpm test' }),
        subagent('b', { name: 'Beta', state: 'finished', mark: 'passed', result: 'beta: 2', finishedAt: 9_000, since: null }),
        subagent('c', { name: 'Gamma', state: 'failed', mark: 'failed', result: 'Failed · the model rejected the request', finishedAt: 8_000, since: null }),
        subagent('d', { name: 'Delta', state: 'finished', mark: 'passed', result: 'delta: 4', finishedAt: 7_000, since: null }),
        subagent('e', { name: 'Epsilon', state: 'finished', mark: 'passed', result: 'epsilon: 5', finishedAt: 6_000, since: null }),
        subagent('f', { name: 'Zeta', state: 'finished', mark: 'passed', result: 'zeta: 6', finishedAt: 5_000, since: null }),
      ]
      const s = yield* loaded({ runId: null, rows, finished: 5 })
      s.expect(Locator.attr('data-part', 'subagent-row')).toBeAbsent()
      s.click(Locator.attr('data-subagent-link', ''))
      s.expect(Locator.attr('data-subagent-link', '')).toHaveAttribute('aria-expanded', 'true')
      s.expect(Locator.attr('data-part', 'subagent-row')).toHaveCount(5)
      s.expect(Locator.attr('data-part', 'subagent-show-more')).toHaveAttribute('data-remaining', '1')
      const first = Locator.attr('data-subagent', 'a')
      s.expect(Locator.inside(first, Locator.attr('data-part', 'subagent-outcome'))).toHaveText('Running · Run pnpm test')
      s.expect(Locator.inside(first, Locator.attr('data-part', 'subagent-model'))).toHaveText('default')
      s.expect(Locator.inside(first, Locator.attr('data-part', 'subagent-time'))).toHaveText('9s')
      s.click(Locator.inside(first, Locator.attr('data-part', 'subagent-open'))).emitted(
        IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: 'child-a' } }),
      )
      // A CLI subagent with no thread of its own opens the call that started it.
      const failed = Locator.attr('data-subagent', 'c')
      s.expect(Locator.inside(failed, Locator.attr('data-part', 'subagent-outcome'))).toHaveText('Failed · the model rejected the request')
      s.expect(Locator.inside(failed, Locator.attr('data-state', 'failed'))).toExist()
      s.click(Locator.attr('data-part', 'subagent-show-more'))
      s.expect(Locator.attr('data-part', 'subagent-row')).toHaveCount(6)
      s.expect(Locator.attr('data-part', 'subagent-show-more')).toBeAbsent()
    }),
  )

  it.effect('a CLI subagent row whose thread is not mirrored opens its call', () =>
    Effect.gen(function* () {
      const cli = subagent('cli', { source: 'cli', name: 'Map the plugin', threadId: null, callId: 'toolu_1', openThreadId: 'parent' })
      const s = yield* loaded({ runId: null, rows: [cli] })
      s.click(Locator.attr('data-subagent-link', ''))
      s.click(Locator.inside(Locator.attr('data-subagent', 'cli'), Locator.attr('data-part', 'subagent-open'))).emitted(
        IslandEvents.RunCommand({ command: 'timeline.tool.reveal', input: { callId: 'toolu_1' } }),
      )
    }),
  )

  it.effect('a child parked on an approval marks the line, so the stack may grow; none working draws nothing', () =>
    Effect.gen(function* () {
      const waiting = yield* loaded({ runId: 'turn-1', waiting: true })
      waiting.expect(Locator.attr('data-dock-approval', '')).toHaveCount(1)
      const quiet = yield* loaded({ runId: 'turn-1' })
      quiet.expect(Locator.attr('data-dock-approval', '')).toBeAbsent()
      quiet.subscription('poll', SubagentRowsMessage.Refresh())
      quiet.expectHas(LoadSubagentRows.make()).resolve(
        LoadSubagentRows,
        SubagentRowsMessage.Loaded({
          threadId: 'parent',
          link: { runId: null, total: 0, running: 0, waiting: false, covered: false },
          inline: false,
          rows: [],
          finished: 0,
          now: 0,
        }),
      )
      quiet.expect(Locator.attr('data-subagent-rows', '0')).toHaveAttribute('hidden', '')
      assert.deepStrictEqual([...quiet.subscriptions], [Subscription.keyOf('thread', 'parent')])
    }),
  )
})
