// @vitest-environment happy-dom
import { type View } from '@effect/ui'
import { BrowserHost, Html } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import { Schema } from 'effect'
import { Effect } from 'effect'
import { Menu } from '../src/menu.ts'

/**
 * The shared menu wrapper: a menu opened from an island's own state takes the focus (so arrows, Enter and Escape work),
 * answers the shortcut keys its rows show before the kit's typeahead, and gives the focus back to its trigger on close.
 */

const TestMessage = Schema.Struct({ open: Schema.Boolean, picked: Schema.String })
const TestEvents = Schema.Union([Schema.TaggedStruct('Picked', { value: Schema.String }), Schema.TaggedStruct('Closed', {})])
type TestEvent = typeof TestEvents.Type

const MenuHost = Html.component({ name: 'MenuHost', model: TestMessage, message: TestEvents }).make({
  init: () => ({ open: true, picked: '' }),
  update: ($, event: TestEvent) => (event._tag === 'Picked' ? $.set({ picked: event.value, open: false }) : $.set({ ...$.model, open: false })),
  view: (h, model): View.Content<TestEvent> =>
    h.div.children(
      h.button.attr('id', 'menu-trigger').attr('type', 'button').children('Open'),
      model.open
        ? Menu(h, {
            key: 'menu',
            shortcuts: { p: 'pin', e: 'done' },
            props: {
              open: true,
              id: 'test-menu',
              triggerId: 'menu-trigger',
              items: [
                { value: 'pin', label: 'Pin thread' },
                { value: 'done', label: 'Done' },
              ],
              side: 'bottom',
              align: 'start',
              topLayer: false,
            },
            onEmit: {
              Picked: ({ value }: { readonly value: string }): TestEvent => ({ _tag: 'Picked', value }),
              Highlighted: () => undefined,
              RequestedQuery: () => undefined,
              Settled: () => undefined,
              RequestedOpen: () => undefined,
              RequestedClose: (): TestEvent => ({ _tag: 'Closed' }),
            },
            view: menu =>
              menu
                .positioner(h.div)
                .children(
                  menu
                    .popup(h.div)
                    .children(
                      menu.item({ element: h.div, value: 'pin' }).children('Pin thread'),
                      menu.item({ element: h.div, value: 'done' }).children('Done'),
                    ),
                ),
          })
        : h.p.attr('id', 'picked').children(model.picked),
    ),
})

const waitFor = (holds: () => boolean): Effect.Effect<void> =>
  Effect.callback<void>(resume => {
    let frame = 0
    const tick = () => {
      if (holds()) {
        resume(Effect.void)
        return
      }
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return Effect.sync(() => cancelAnimationFrame(frame))
  })

describe('the shared menu wrapper', () => {
  it.effect('focuses the menu on open, answers its shortcut keys, and gives the focus back to the trigger on close', () =>
    Effect.gen(function* () {
      const element = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const created = document.createElement('div')
          document.body.append(created)
          return created
        }),
        created => Effect.sync(() => created.remove()),
      )
      yield* BrowserHost.mountEffect(MenuHost, {}, element, { head: false })
      yield* waitFor(() => {
        const popup = document.querySelector('[data-menu-popup]')
        return popup !== null && document.activeElement !== null && popup.contains(document.activeElement)
      })
      const popup = document.querySelector('[data-menu-popup]')
      assert.isNotNull(popup, 'the menu popup drew')
      assert.isTrue(document.activeElement === popup || popup?.contains(document.activeElement) === true, 'the menu holds the focus')
      const event = new KeyboardEvent('keydown', { key: 'p', bubbles: true, cancelable: true })
      document.activeElement?.dispatchEvent(event)
      assert.isTrue(event.defaultPrevented, 'the shortcut key cancels the browser default')
      yield* waitFor(() => document.querySelector('#picked')?.textContent === 'pin')
      yield* waitFor(() => document.activeElement?.id === 'menu-trigger')
      assert.strictEqual(document.activeElement?.id, 'menu-trigger', 'the focus goes back to the trigger')
    }).pipe(Effect.scoped),
  )
})
