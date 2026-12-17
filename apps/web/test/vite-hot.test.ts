import { assert, describe, it } from '@effect/vitest'
import type { InlineConfig } from 'vite'
import { hotTransform } from '../src/vite-hot.ts'

const root = new URL('..', import.meta.url).pathname

const pluginNamed = (config: InlineConfig, name: string): { readonly name?: string | undefined; readonly apply?: string | undefined } | undefined => {
  const entries: ReadonlyArray<unknown> = (config.plugins ?? []).flatMap(entry => (Array.isArray(entry) ? entry : [entry]))
  const found = entries.find(plugin => typeof plugin === 'object' && plugin !== null && 'name' in plugin && plugin.name === name)
  // SAFETY: the plugin table is the only entry with a `name` in the config's flat plugin list.
  return found as { readonly name?: string | undefined; readonly apply?: string | undefined } | undefined
}

const componentSource = `import { Component } from '@effect/ui'
import { Html } from '@effect/ui/html'

const Def = Html.component({ name: 'Probe', model: Schema.Null, message: Message }).make({ view: () => null })
export const Probe = Def.pipe(Component.provide([SomeCommand.layer]))
`

describe('the dev server hot plugin', () => {
  it('is in the dev config by default and never applies to a build', async () => {
    const { webViteConfig } = await import('../src/vite-config.ts')
    const plugin = pluginNamed(webViteConfig({ root }), 'notrecode:web-hot')
    assert.isDefined(plugin, 'the dev config carries the component HMR plugin without a flag')
    assert.strictEqual(plugin?.apply, 'serve', 'a production build never runs the hot plugin')
  })

  it('accepts just the exported Effect UI components of a module', () => {
    const transformed = hotTransform(componentSource, `${root}/src/probe.ts`)
    assert.include(transformed ?? '', 'acceptExports(["Probe"]', 'the component export is accepted')
    assert.include(transformed ?? '', 'Symbol.for("@effect/ui/hot/swap")', 'the swap hook is called')
    assert.include(transformed ?? '', "__notreHotFirst['Probe'] ??= Probe", 'the first export is kept for the swap')
  })

  it('leaves helper modules, non-component exports and modules with their own HMR alone', () => {
    assert.isUndefined(hotTransform('export const helper = (value: number) => value + 1\n', `${root}/src/helper.ts`))
    assert.isUndefined(hotTransform('export const value = Html.component({ name: "X" })\n', `${root}/src/value.ts`), 'a definition alone is not a component')
    assert.isUndefined(
      hotTransform(`export const Probe = Html.component({ name: 'Probe' }).make({})\nimport.meta.hot.accept()\n`, `${root}/src/probe.ts`),
      'a module that registers its own HMR is left to itself',
    )
  })
})
