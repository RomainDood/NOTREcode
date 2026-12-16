// @vitest-environment happy-dom
import { Subscription } from '@effect/ui'
import { BrowserHost } from '@effect/ui/html'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { ToolViews } from '@notrecode/runtime-contracts/tool-view'
import { IslandEvents } from '@notrecode/web-plugin'
import { mountIsland, SceneKernel } from '@notrecode/web-testing/scene'
import { Effect } from 'effect'
import { liveWorkItem, turnWorkItem } from '../src/ui-metadata.ts'
import liveWorkIsland, { LiveWork, LiveWorkMessage, LiveWorkNoDeps, ReadPlace } from '../src/ui/live-work.ts'

/** Resolves once `element` holds a node matching `selector` showing `text`: the island's reads answer on their own fiber. */
const appeared = (element: Element, selector: string, text: string) =>
  Effect.callback<Element>(resume => {
    const find = () => [...element.querySelectorAll(selector)].find(node => node.textContent === text) ?? null
    const found = find()
    if (found !== null) return resume(Effect.succeed(found))
    const observer = new MutationObserver(() => {
      const match = find()
      if (match === null) return
      observer.disconnect()
      resume(Effect.succeed(match))
    })
    observer.observe(element, { subtree: true, childList: true, attributes: true, characterData: true })
    return Effect.sync(() => observer.disconnect())
  })

const placed = (runId: string) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(LiveWorkNoDeps, {})
    s.resolve(ReadPlace, LiveWorkMessage.Placed({ threadId: 't1', runId }))

    return s
  })

describe('the Working row', () => {
  it.effect('is declared as an island leading the running turn’s Working line, and under it as the turn live view', () =>
    Effect.sync(() => {
      assert.deepStrictEqual(liveWorkItem.source, { _tag: 'Island', module: '@notrecode/agent-loop/ui/live-work' })
      assert.strictEqual(liveWorkItem.slot, 'thread.composer.working')
      assert.deepStrictEqual(turnWorkItem, {
        _tag: 'SlotItem',
        plugin: 'agent-loop',
        slot: 'timeline.turn.live',
        id: 'agent-loop.turn-work',
        rank: 50,
        title: 'Running work',
        source: liveWorkItem.source,
      })
      assert.strictEqual(liveWorkIsland.component, LiveWork)
      assert.strictEqual(liveWorkIsland.events, IslandEvents)
    }),
  )

  it.effect("names the running call with the turn's duration, unfolds into the steps, and opens Runs", () =>
    Effect.gen(function* () {
      const s = yield* placed('r1')
      assert.includeMembers([...s.subscriptions], [Subscription.keyOf('calls', ['t1']), Subscription.keyOf('turn', ['r1']), 'tick'])
      const turn = Subscription.keyOf('calls', ['t1'])
      // The first call can arrive before the run's start is read: the start then fills in under it.
      s.subscription(turn, LiveWorkMessage.Called({ runId: 'r1', callId: 'c0', tool: 'fs.glob', detail: 'Fs glob *.md', at: 1_500 }))
      s.subscription(Subscription.keyOf('turn', ['r1']), LiveWorkMessage.TurnStarted({ runId: 'r1', startedAt: 1_000 }))
      s.subscription(turn, LiveWorkMessage.Finished({ runId: 'r1', callId: 'c0', failed: false, at: 1_800 }))
      s.subscription(turn, LiveWorkMessage.Called({ runId: 'r1', callId: 'c1', tool: 'fs.read', detail: 'Fs read README.md', at: 2_000 }))
      s.subscription(turn, LiveWorkMessage.Finished({ runId: 'r1', callId: 'c1', failed: false, at: 3_000 }))
      s.subscription(turn, LiveWorkMessage.Called({ runId: 'r1', callId: 'c2', tool: 'shell.exec', detail: 'pnpm exec vitest run', at: 4_000 }))
      s.expect(Locator.attr('data-part', 'working-detail')).toHaveText('pnpm exec vitest run')
      // The turn's time moves with each tick, while the call that started at 4 s has run only 2 s.
      s.subscription('tick', LiveWorkMessage.Ticked({ now: 6_000 }))
      s.expect(Locator.attr('data-part', 'working-duration')).toHaveText('5s')
      s.subscription('tick', LiveWorkMessage.Ticked({ now: 58_000 }))
      s.expect(Locator.attr('data-part', 'working-duration')).toHaveText('57s')
      s.click(Locator.attr('data-part', 'working-toggle'))
      s.expect(Locator.attr('data-step', 'c0')).toHaveAttribute('data-status', 'done')
      s.expect(Locator.attr('data-step', 'c1')).toHaveAttribute('data-status', 'done')
      s.expect(Locator.attr('data-step', 'c1')).toHaveText(/Fs read.*README\.md.*1s/u)
      s.expect(Locator.attr('data-step', 'c2')).toHaveAttribute('data-status', 'running')
      s.subscription(turn, LiveWorkMessage.Finished({ runId: 'r1', callId: 'c2', failed: true, at: 58_000 }))
      s.expect(Locator.attr('data-step', 'c2')).toHaveAttribute('data-status', 'failed')
      s.click(Locator.attr('data-live-action', 'runs')).emitted(IslandEvents.OpenPanel({ kind: 'runs', params: {} }))
    }),
  )

  it.effect('draws no Working row until the turn has a tool call to name', () =>
    Effect.gen(function* () {
      const s = yield* placed('r1')
      const calls = Subscription.keyOf('calls', ['t1'])
      const turn = Subscription.keyOf('turn', ['r1'])
      s.subscription(turn, LiveWorkMessage.TurnStarted({ runId: 'r1', startedAt: 1_000 }))
      s.expect(Locator.attr('data-part', 'working')).toBeAbsent()
      s.subscription(calls, LiveWorkMessage.Called({ runId: 'r1', callId: 'c0', tool: 'shell.run', detail: 'ls -la', at: 1_500 }))
      s.expect(Locator.attr('data-part', 'working')).toExist()
      s.expect(Locator.attr('data-part', 'working-detail')).toHaveText('ls -la')
      s.click(Locator.attr('data-part', 'working-toggle'))
      s.expect(Locator.attr('data-part', 'working-steps')).toHaveText(/ls -la/u)
    }),
  )

  it.effect('a call parked on an approval marks the row, so the stack above the composer may grow for it', () =>
    Effect.gen(function* () {
      const s = yield* placed('r1')
      const turn = Subscription.keyOf('calls', ['t1'])
      s.subscription(turn, LiveWorkMessage.Called({ runId: 'r1', callId: 'c0', tool: 'demo.write', detail: 'Demo write', at: 1_500 }))
      s.expect(Locator.attr('data-dock-approval', '')).toBeAbsent()
      s.subscription(turn, LiveWorkMessage.Parked({ runId: 'r1', callId: 'c0' }))
      s.expect(Locator.attr('data-part', 'working')).toHaveAttribute('data-dock-approval', '')
    }),
  )

  it.effect('placed with no turn: no Working row, no turn watch, no tick', () =>
    Effect.gen(function* () {
      const s = yield* placed('')
      s.expect(Locator.attr('data-part', 'working')).toBeAbsent()
      assert.deepStrictEqual(s.subscriptions, [Subscription.keyOf('calls', ['t1'])])
    }),
  )

  it.effect('as the turn live view, names what the thread waits on with its clock, opens each, and sweeps its words', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(LiveWorkNoDeps, {})
      s.resolve(ReadPlace, LiveWorkMessage.Placed({ threadId: 't1', runId: '', mode: 'live', workingSince: 1_000 }))
      const work = Subscription.keyOf('work', ['t1', '', '1000', 'live'])
      assert.includeMembers([...s.subscriptions], [work, 'tick'])
      assert.notInclude([...s.subscriptions], Subscription.keyOf('calls', ['t1']))
      assert.notInclude([...s.subscriptions], Subscription.keyOf('turn', ['']))
      s.subscription(
        work,
        LiveWorkMessage.WorkLoaded({
          now: 66_000,
          items: [
            {
              id: 'host:test:vitest',
              kind: 'test',
              name: 'vitest',
              detail: 'vitest run',
              startedAt: 1_000,
              open: { _tag: 'Panel', kind: 'host', params: {} },
            },
            {
              id: 'subagent:r1',
              kind: 'subagent',
              name: 'suite',
              detail: 'Run the tests',
              startedAt: 5_000,
              open: { _tag: 'Panel', kind: 'thread', params: { threadId: 'child-1' } },
            },
            {
              id: 'job:c1',
              kind: 'command',
              name: 'watch',
              detail: 'node --watch src',
              startedAt: 10_000,
              open: { _tag: 'Command', command: 'timeline.tool.reveal', input: { callId: 'c1' } },
            },
            {
              id: 'run:tests-1',
              kind: 'run',
              name: 'Tests',
              detail: 'tests.run',
              startedAt: 2_000,
              open: { _tag: 'Panel', kind: 'runs', params: { runId: 'tests-1' } },
            },
          ],
        }),
      )
      const row = Locator.attr('data-part', 'turn-work')
      s.expect(row).toHaveText(/vitest1m 05s.*suite1m 01s.*watch56s.*Tests1m 04s/u)
      // The running mark is the light sweep on the name, not a spinner.
      s.expect(Locator.inside(Locator.attr('data-work-item', 'host:test:vitest'), Locator.attr('data-shimmer', ''))).toExist()
      s.expect(Locator.attr('data-work-item', 'host:test:vitest')).toHaveAttribute('data-tip', 'vitest run')
      s.click(Locator.attr('data-work-item', 'host:test:vitest')).emitted(IslandEvents.OpenPanel({ kind: 'host', params: {} }))
      s.click(Locator.attr('data-work-item', 'subagent:r1')).emitted(IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: 'child-1' } }))
      s.click(Locator.attr('data-work-item', 'job:c1')).emitted(IslandEvents.RunCommand({ command: 'timeline.tool.reveal', input: { callId: 'c1' } }))
      s.click(Locator.attr('data-work-item', 'run:tests-1')).emitted(IslandEvents.OpenPanel({ kind: 'runs', params: { runId: 'tests-1' } }))
      s.subscription('tick', LiveWorkMessage.Ticked({ now: 126_000 }))
      s.expect(Locator.inside(Locator.attr('data-work-item', 'host:test:vitest'), Locator.attr('data-part', 'work-time'))).toHaveText('2m 05s')
    }),
  )

  it.effect('the turn live view draws nothing when the thread waits on nothing', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(LiveWorkNoDeps, {})
      s.resolve(ReadPlace, LiveWorkMessage.Placed({ threadId: 't1', runId: '', mode: 'live', workingSince: 1_000 }))
      s.subscription(Subscription.keyOf('work', ['t1', '', '1000', 'live']), LiveWorkMessage.WorkLoaded({ now: 66_000, items: [] }))
      s.expect(Locator.attr('data-part', 'turn-work')).toHaveAttribute('hidden', '')
    }),
  )

  /**
   * Owner 2026-12-11: a page that opened while a Claude Code turn ran a long shell command showed "Working · Thinking" for
   * minutes: the card heard tool calls only from `agent.events` after it mounted, and the call had started before. The run
   * journal (`runs.watch`) names it.
   */
  it.effect('names the call the turn started before the page opened, from its run journal', () =>
    Effect.gen(function* () {
      const element = document.createElement('div')
      document.body.append(element)
      yield* Effect.addFinalizer(() => Effect.sync(() => element.remove()))
      const kernel = yield* SceneKernel.make({
        scene: 'live-work-mid-call',
        fixtures: [
          {
            operation: 'runs.watch',
            reply: {
              ok: true,
              output: { cursor: 4, runId: 'run-1', at: 1_000, event: { _tag: 'Progress', key: 'call-1', label: 'Bash', phase: 'started' } },
            },
          },
        ],
      })
      const island = mountIsland({ component: LiveWork, layers: [], kernel, params: { threadId: 't1', runId: 'run-1' } })
      yield* BrowserHost.mountEffect(island, {}, element, { head: false })
      const label = ToolViews.label(undefined, 'Bash')
      const detail = yield* appeared(element, '[data-part="working-detail"]', label)
      assert.strictEqual(detail.textContent, label)
      assert.strictEqual(element.querySelector('[data-part="working-toggle"]')?.getAttribute('aria-label'), 'Show the steps so far (1)')
    }).pipe(Effect.scoped),
  )

  it.effect('the composer’s Working card lists the other things the thread waits on under its line', () =>
    Effect.gen(function* () {
      const s = yield* placed('r1')
      const calls = Subscription.keyOf('calls', ['t1'])
      const turn = Subscription.keyOf('turn', ['r1'])
      s.subscription(turn, LiveWorkMessage.TurnStarted({ runId: 'r1', startedAt: 1_000 }))
      s.subscription(calls, LiveWorkMessage.Called({ runId: 'r1', callId: 'c0', tool: 'shell.run', detail: 'ls -la', at: 1_500 }))
      s.subscription(
        Subscription.keyOf('work', ['t1', 'r1', '1000', 'composer']),
        LiveWorkMessage.WorkLoaded({
          now: 66_000,
          items: [
            {
              id: 'host:test:vitest',
              kind: 'test',
              name: 'vitest',
              detail: 'vitest run',
              startedAt: 1_000,
              open: { _tag: 'Panel', kind: 'host', params: {} },
            },
          ],
        }),
      )
      s.expect(Locator.inside(Locator.attr('data-part', 'working-work'), Locator.attr('data-part', 'turn-work'))).toHaveText(/vitest1m 05s/u)
    }),
  )
})
