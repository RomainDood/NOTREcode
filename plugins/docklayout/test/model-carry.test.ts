// @vitest-environment happy-dom
import { UiSchema } from '@effect/ui'
import { BrowserHost, Html } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents, type IslandParams } from '@notrecode/web-plugin'
import { transient } from '@notrecode/web-plugin/transient'
import { Effect, Layer, Redacted, Schema } from 'effect'
import { documentVersion, emptyLayout, type Layout, Layouts } from '../src/layout/index.ts'
import { type Body, createRegistry } from '../src/ui/body.ts'
import { LayoutMessage, LayoutModel } from '../src/ui/model.ts'
import { layoutCommands, makeLayoutPart } from '../src/ui/update.ts'
import { makeLayoutView } from '../src/ui/view.ts'
import { afterEach, beforeEach, vi } from 'vitest'
import { appeared, memoryStore } from './ui-host.ts'

/**
 * A view swapped from a new build keeps each drawn instance's Model (plans/work/true-hmr.md P1): the old Model is
 * encoded with the old component's model Schema and decoded with the new one's. A Model that changed shape starts over
 * and the panel says so; a secret and a field marked `transient` never cross. Only the `notre serve --hot` build carries
 * it (`import.meta.env.NOTRECODE_HOT`); every other build swaps as before.
 */

const PickerMessage = UiSchema.TaggedEnum({ Toggled: {}, Typed: { text: Schema.String }, Saving: {} })

const pickerFields = {
  open: Schema.Boolean,
  text: Schema.String,
  busy: transient(Schema.Boolean),
  key: Schema.Redacted(Schema.String),
}

/** One build of the Picker view: a popover, a field, a save in flight and a pasted secret, all in its Model. */
const picker = (build: string): Body<IslandParams> => ({
  component: Html.component({ name: 'PickerBody', model: Schema.Struct(pickerFields), message: PickerMessage, events: IslandEvents }).make({
    init: () => ({ open: false, text: '', busy: false, key: Redacted.make('') }),
    update: {
      Toggled: $ => $.evolve({ open: !$.model.open }),
      Typed: ($, { text }) => $.evolve({ text }),
      Saving: $ => $.evolve({ busy: true, key: Redacted.make('pasted-secret') }),
    },
    view: (h, model) =>
      h.div.children(
        h.span.attr('data-build', build).children(build),
        h.button.attr('data-toggle', '').on('click', PickerMessage.Toggled()).children('Menu'),
        h.button.attr('data-save', '').on('click', PickerMessage.Saving()).children('Save'),
        model.open && h.div.attr('data-popover', '').children('Popover'),
        h.input
          .attr('data-text', '')
          .value(model.text)
          .on('input', ({ value }) => PickerMessage.Typed({ text: value })),
        h.div.attr('data-scroll', '').children(h.div.attr('data-scroll-content', '').children('scrollable content')),
        h.p.attr('data-state', '').children(JSON.stringify({ open: model.open, text: model.text, busy: model.busy, key: Redacted.value(model.key) })),
      ),
  }),
  events: IslandEvents,
})

/** A build whose Model gained a field: the Model the page holds no longer decodes with it. */
const reshapedPicker: Body<IslandParams> = {
  component: Html.component({
    name: 'PickerBody',
    model: Schema.Struct({ ...pickerFields, sort: Schema.String }),
    message: PickerMessage,
    events: IslandEvents,
  }).make({
    init: () => ({ open: false, text: '', busy: false, key: Redacted.make(''), sort: 'name' }),
    update: { Toggled: $ => $.evolve({ open: !$.model.open }), Typed: ($, { text }) => $.evolve({ text }), Saving: $ => $.evolve({ busy: true }) },
    view: (h, model) =>
      h.div.children(
        h.span.attr('data-build', 'reshaped').children('reshaped'),
        h.p.attr('data-state', '').children(JSON.stringify({ open: model.open, text: model.text, busy: model.busy, key: Redacted.value(model.key) })),
      ),
  }),
  events: IslandEvents,
}

const mountPickers = (layout: Layout, builds: { current: Body<IslandParams> }) =>
  Effect.gen(function* () {
    const registry = createRegistry<IslandParams>()
    registry.registerKind({ id: 'picker', title: 'Picker', body: () => Promise.resolve(builds.current) })
    const part = makeLayoutPart({ registry, defaultDocument: () => ({ version: documentVersion, layout, states: {} }) })
    const view = makeLayoutView(registry)
    const panels = Object.keys(layout.panels)
    const Host = Html.component({ name: 'CarryHost', model: LayoutModel, message: LayoutMessage }).make({
      init: $ => {
        const started = part.layoutInit()
        return $.set(started.model).run(...started.commands)
      },
      update: ($, message) => {
        const next = part.layoutUpdate($.model, message)
        return $.set(next.model).run(...next.commands)
      },
      subscriptions: $ => part.layoutSubscriptions($.model, message => message),
      view: (h, model) =>
        h.div.children(
          panels.map(panel => h.button.attr('data-show', panel).on('click', LayoutMessage.ActivatedTab({ panel })).children(panel)),
          view(h, model, { wrap: message => message }),
        ),
    })
    const element = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement('div'))),
      created => Effect.sync(() => created.remove()),
    )
    yield* BrowserHost.mountEffect(Host, {}, element, { head: false }).pipe(Effect.provide(layoutCommands.pipe(Layer.provide(memoryStore))))

    return { registry, element }
  })

const within = (panel: string, selector: string) => `[data-wb-body="${panel}"] ${selector}`

const click = (element: Element, selector: string) =>
  Effect.map(appeared(element, selector), found => {
    if (found instanceof HTMLElement) found.click()
  })

const typeInto = (element: Element, panel: string, text: string) =>
  Effect.gen(function* () {
    const field = yield* appeared(element, within(panel, '[data-text]'))
    if (!(field instanceof HTMLInputElement)) return assert.fail('a text field')
    field.value = text
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })

const stateOf = (element: Element, panel: string, state: { readonly open: boolean; readonly text: string; readonly busy: boolean; readonly key: string }) =>
  appeared(element, within(panel, '[data-state]'), JSON.stringify(state))

const eventuallyTrue = (fact: () => boolean) =>
  Effect.promise(async () => {
    for (let frame = 0; frame < 60; frame += 1) {
      if (fact()) return true
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
    }
    return fact()
  })

describe('a view swapped from a new build keeps each instance’s Model', () => {
  // The --hot watch build defines it; Vitest reads it from the environment.
  beforeEach(() => void vi.stubEnv('NOTRECODE_HOT', '1'))
  afterEach(() => void vi.unstubAllEnvs())

  it.effect('outside the --hot build the registry carries nothing, and a swapped view starts from init as before', () =>
    Effect.gen(function* () {
      vi.unstubAllEnvs()
      const builds = { current: picker('first') }
      const layout = Layouts.openPanel(emptyLayout, { kind: 'picker' })
      const [panel = ''] = Object.keys(layout.panels)
      const { registry, element } = yield* mountPickers(layout, builds)
      assert.isUndefined(registry.carry)
      yield* click(element, within(panel, '[data-toggle]'))
      yield* stateOf(element, panel, { open: true, text: '', busy: false, key: '' })
      builds.current = picker('second')
      registry.reload('picker')
      yield* appeared(element, within(panel, '[data-build]'), 'second')
      yield* stateOf(element, panel, { open: false, text: '', busy: false, key: '' })
    }).pipe(Effect.scoped),
  )

  it.effect('an open popover stays open across the swap; a field marked transient and a secret start from init', () =>
    Effect.gen(function* () {
      const builds = { current: picker('first') }
      const layout = Layouts.openPanel(emptyLayout, { kind: 'picker' })
      const [panel = ''] = Object.keys(layout.panels)
      const { registry, element } = yield* mountPickers(layout, builds)
      yield* click(element, within(panel, '[data-toggle]'))
      yield* typeInto(element, panel, 'half typed')
      yield* click(element, within(panel, '[data-save]'))
      yield* stateOf(element, panel, { open: true, text: 'half typed', busy: true, key: 'pasted-secret' })

      builds.current = picker('second')
      registry.reload('picker')
      yield* appeared(element, within(panel, '[data-build]'), 'second')
      yield* stateOf(element, panel, { open: true, text: 'half typed', busy: false, key: '' })
      assert.isNotNull(element.querySelector(within(panel, '[data-popover]')), 'the popover is still open')
      assert.isNull(element.querySelector('[data-wb-restarted]'), 'nothing started over')
    }).pipe(Effect.scoped),
  )

  it.effect('two panels of the same view keep their own Models across the swap', () =>
    Effect.gen(function* () {
      const builds = { current: picker('first') }
      const layout = Layouts.openPanel(Layouts.openPanel(emptyLayout, { kind: 'picker' }), { kind: 'picker' })
      const [first = '', second = ''] = Object.keys(layout.panels)
      const { registry, element } = yield* mountPickers(layout, builds)
      yield* click(element, `[data-show="${first}"]`)
      yield* click(element, within(first, '[data-toggle]'))
      yield* typeInto(element, first, 'first panel')
      yield* stateOf(element, first, { open: true, text: 'first panel', busy: false, key: '' })
      yield* click(element, `[data-show="${second}"]`)
      yield* typeInto(element, second, 'second panel')
      yield* stateOf(element, second, { open: false, text: 'second panel', busy: false, key: '' })

      builds.current = picker('second')
      registry.reload('picker')
      yield* appeared(element, within(second, '[data-build]'), 'second')
      yield* stateOf(element, second, { open: false, text: 'second panel', busy: false, key: '' })
      yield* click(element, `[data-show="${first}"]`)
      yield* appeared(element, within(first, '[data-build]'), 'second')
      yield* stateOf(element, first, { open: true, text: 'first panel', busy: false, key: '' })
    }).pipe(Effect.scoped),
  )

  it.effect('a swapped view keeps each scrolled element’s offset', () =>
    Effect.gen(function* () {
      const builds = { current: picker('first') }
      const layout = Layouts.openPanel(emptyLayout, { kind: 'picker' })
      const [panel = ''] = Object.keys(layout.panels)
      const { registry, element } = yield* mountPickers(layout, builds)
      const scroll = yield* appeared(element, within(panel, '[data-scroll]'))
      scroll.scrollTop = 120
      scroll.scrollLeft = 8

      builds.current = picker('second')
      registry.reload('picker')
      yield* appeared(element, within(panel, '[data-build]'), 'second')
      const kept = yield* eventuallyTrue(() => {
        const next = element.querySelector(within(panel, '[data-scroll]'))
        return next?.scrollTop === 120 && next.scrollLeft === 8
      })
      assert.isTrue(kept, 'the swapped view kept its scroll offsets')
    }).pipe(Effect.scoped),
  )

  it.effect('a Model that changed shape starts from init, and the panel says the view started over', () =>
    Effect.gen(function* () {
      const builds = { current: picker('first') }
      const layout = Layouts.openPanel(emptyLayout, { kind: 'picker' })
      const [panel = ''] = Object.keys(layout.panels)
      const { registry, element } = yield* mountPickers(layout, builds)
      yield* click(element, within(panel, '[data-toggle]'))
      yield* stateOf(element, panel, { open: true, text: '', busy: false, key: '' })

      builds.current = reshapedPicker
      registry.reload('picker')
      yield* appeared(element, within(panel, '[data-build]'), 'reshaped')
      yield* stateOf(element, panel, { open: false, text: '', busy: false, key: '' })
      const notice = yield* appeared(element, '[data-wb-restarted="picker"]')
      assert.include(notice.textContent, 'Picker was updated and started over')

      builds.current = picker('third')
      registry.reload('picker')
      yield* appeared(element, within(panel, '[data-build]'), 'third')
      assert.isNull(element.querySelector('[data-wb-restarted]'), 'the next swap answers the notice')
    }).pipe(Effect.scoped),
  )
})
