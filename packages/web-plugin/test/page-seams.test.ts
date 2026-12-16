import { assert, describe, it } from '@effect/vitest'
import { Effect, Fiber, Schema, Stream } from 'effect'
import { SceneKernel } from '../../../tooling/ui-scenes/kernel.ts'
import { KernelClient } from '../src/client.ts'
import { folderPicker } from '../src/folder-picker.ts'
import { IslandEvents } from '../src/island.ts'
import { pageSlots, pageTurns } from '../src/page-sources.ts'
import { pageRegistry } from '../src/page-registry.ts'
import { headerId, threadHeaderChannels } from '../src/thread-header-channels.ts'
import { registryVersions } from '../src/slot-items.ts'

/**
 * What a plugin's view reads from the page it is drawn in without importing the shell: the turns a thread list follows,
 * the slot items a view draws inside itself, a folder picker another view opens, and a row dragged out of a plugin's
 * list. The shell names each source once at boot (`apps/web/src/web/shell/page-registry.ts`).
 */
describe('the page seams a plugin view reads', () => {
  it.effect('turns: a view reads the steps the shell provides', () =>
    Effect.gen(function* () {
      pageTurns.provide(() => Stream.make({ threadId: 't1', state: 'running', refresh: true }, { threadId: 't1', state: null, refresh: true }))
      const kernel = yield* SceneKernel.make({ scene: 'turns', fixtures: [] })
      const steps = yield* Stream.runCollect(pageTurns.steps).pipe(Effect.provideService(KernelClient, KernelClient.of(kernel.client)))
      assert.deepStrictEqual(steps, [
        { threadId: 't1', state: 'running', refresh: true },
        { threadId: 't1', state: null, refresh: true },
      ])
    }),
  )

  it.effect('slots: a view reads the provided registry’s items and redraws on its versions', () =>
    Effect.gen(function* () {
      const listeners = new Set<() => void>()
      let version = 4
      pageSlots.provide({
        ordered: slot => (slot === 'thread.row.badges' ? [{ id: 'inbox:unread' }] : []),
        load: () => Promise.resolve(undefined),
        version: () => version,
        subscribe: listener => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
      })
      assert.deepStrictEqual(pageSlots.ordered('thread.row.badges', {}), [{ id: 'inbox:unread' }])
      assert.strictEqual(pageSlots.version(), 4)
      const read = yield* registryVersions.pipe(Stream.take(1), Stream.runCollect, Effect.forkChild({ startImmediately: true }))
      version = 5
      for (const listener of listeners) listener()
      assert.deepStrictEqual(yield* Fiber.join(read), [5])
    }),
  )

  it.effect('folder picker: a request reaches the picker listening for it', () =>
    Effect.gen(function* () {
      const read = yield* folderPicker.requests.pipe(Stream.take(1), Stream.runCollect, Effect.forkChild({ startImmediately: true }))
      folderPicker.open('composer-1')
      assert.deepStrictEqual(yield* Fiber.join(read), ['composer-1'])
    }),
  )

  it('drag: a plugin view’s row starts the page’s drag gesture with the panel it opens', () => {
    const event = Schema.decodeUnknownSync(IslandEvents)({
      _tag: 'PressedSource',
      kind: 'thread',
      params: { threadId: 't1' },
      title: 'Alpha',
      x: 10,
      y: 20,
    })
    assert.strictEqual(event._tag, 'PressedSource')
  })

  it.effect('page registry: a view reads the slots and tool views the shell names, and nothing before it', () =>
    Effect.sync(() => {
      // A view drawn outside a page, before the shell names its registry: no slot holds an item and no tool declares a
      // view, so a card with its own fallback draws the fallback.
      assert.isFalse(pageRegistry.of().hasItems('timeline.card:agent'))
      assert.strictEqual(pageRegistry.of().version(), 0)

      const asked: Array<string> = []
      const listeners = new Set<() => void>()
      let version = 3
      pageRegistry.provide({
        hasItems: slot => slot === 'timeline.card:agent',
        groups: () => false,
        toolView: tool => {
          asked.push(tool)
          return undefined
        },
        version: () => version,
        subscribe: listener => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
      })

      const view = pageRegistry.of()
      assert.isTrue(view.hasItems('timeline.card:agent'))
      assert.isFalse(view.hasItems('timeline.part:questions'))
      assert.strictEqual(view.toolView('agent'), undefined)
      assert.deepStrictEqual(asked, ['agent'])
      assert.strictEqual(view.version(), 3)
      // A view that subscribed redraws on the next version, and stops when it unsubscribes.
      let redraws = 0
      const unsubscribe = view.subscribe(() => {
        redraws += 1
      })
      for (const listener of listeners) listener()
      assert.strictEqual(redraws, 1)
      unsubscribe()
      for (const listener of listeners) listener()
      assert.strictEqual(redraws, 1)
    }),
  )
  it('thread header: one set of facts per tab, empty until that tab publishes, and its ids scoped', () => {
    const channel = threadHeaderChannels.of('header-panel-a')
    const empty = { scope: '', threadId: '', runId: '', runActive: false }
    assert.deepStrictEqual(channel.current(), empty)

    const facts = { scope: 'header-panel-a', threadId: 't1', runId: 'r1', runActive: true }
    channel.publish(facts)
    assert.deepStrictEqual(threadHeaderChannels.of('header-panel-a').current(), facts)
    // The other tab keeps the facts it never published: two panels of the same view stay independent.
    assert.deepStrictEqual(threadHeaderChannels.of('header-panel-b').current(), empty)

    assert.strictEqual(headerId(facts, 'attach'), 'attach--header-panel-a')
    assert.strictEqual(headerId(empty, 'attach'), 'attach')
  })
})
