import { assert, describe, it } from '@effect/vitest'
import type { Locator, Page } from '@playwright/test'
import { semanticColors } from '@notrecode/design/tokens'
import { Effect, FileSystem } from 'effect'
import { openSession, platform, type Viewport } from '@notrecode/web-testing'

/**
 * The shell as docklayout areas (user feedback 2026-11-25, items 4, 5, 6, 8, 9): an icon rail and a list sidebar on
 * the left, the main area, an optional right sidebar; any panel moves between them by drag or by the group menu, a
 * sidebar collapses, the arrangement survives a reload. The theme follows the system until picked (switch, palette),
 * Settings opens as a dialog that expands or becomes a tab, and settings draw per-type controls.
 * `NOTRECODE_SCREENSHOTS=1` writes `artifacts/shell-{desktop,phone}-NN-*.png`.
 */
const desktop: Viewport = { name: 'desktop', width: 1440, height: 900, colorScheme: 'light' }
const phone: Viewport = { name: 'phone', width: 390, height: 844, colorScheme: 'dark' }

const wait = (locator: Locator, state: 'visible' | 'attached' | 'detached' = 'visible') => Effect.promise(() => locator.waitFor({ state, timeout: 40_000 }))
const ready = (page: Page) => wait(page.locator('#thread-view [data-wb-root]:not([data-wb-loading])'))

/** A pointer drag with intermediate moves, so the layout sees a press, a drag past its threshold and a release. */
const drag = (page: Page, from: Locator, to: { readonly x: number; readonly y: number }) =>
  Effect.promise(async () => {
    const box = await from.boundingBox()
    if (box === null) throw new Error('the dragged element is not drawn')
    await page.mouse.move(box.x + Math.min(24, box.width / 2), box.y + box.height / 2)
    await page.mouse.down()
    await page.mouse.move(box.x + 40, box.y + 30, { steps: 4 })
    await page.mouse.move(to.x, to.y, { steps: 10 })
    await page.mouse.up()
  })

const centerOf = (page: Page, selector: string) =>
  Effect.promise(async () => {
    const box = await page.locator(selector).first().boundingBox()
    if (box === null) throw new Error(`${selector} is not drawn`)
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
  })

const count = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).count())
const attribute = (page: Page, name: string) => Effect.promise(() => page.evaluate(key => document.documentElement.getAttribute(key), name))
const saved = (page: Page) => wait(page.locator('[data-wb-root][data-wb-saved="true"]'), 'attached')

describe('the shell as docklayout areas', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'moves a thread into the sidebar and back, docks on the right, collapses, keeps it all over a reload',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(JSON.stringify([]), { env: { NOTRECODE_WEB_ENABLE: 'tracing' } })
          const page = yield* open(desktop)
          const shoot = (name: string) => paths.shoot(page, `shell-desktop-${name}.png`)
          yield* ready(page)
          // Usage, Traces, Storage and the VCS graph are their plugins' rail views (round 12 gave the VCS graph a rail tab
          // on purpose, like DSH's Jujutsu page; disk joined the default profile with its Storage tab).
          yield* wait(page.locator('[data-wb-rail="left"] [data-wb-rail-item][data-tip="VCS"]'))
          yield* wait(page.locator('[data-wb-rail="left"] [data-wb-rail-item][data-tip="Storage"]'))
          assert.strictEqual(
            yield* count(page, '[data-wb-rail="left"] [data-wb-rail-item]'),
            5,
            'Threads, Usage, Traces, Storage and the VCS graph in the rail',
          )
          yield* wait(page.locator('[data-wb-dock="left"] #thread-search'))
          yield* shoot('01-rail')

          // Drag the New thread tab onto the rail: it becomes a rail item and its view moves into the sidebar.
          const rail = yield* centerOf(page, '[data-wb-rail="left"] [role="tablist"]')
          yield* drag(page, page.locator('[data-wb-center] [data-wb-tab]').first(), { x: rail.x, y: rail.y + 120 })
          yield* wait(page.locator('[data-wb-dock="left"] [data-thread-panel]'))
          assert.strictEqual(yield* count(page, '[data-wb-rail="left"] [data-wb-rail-item]'), 6)
          yield* wait(page.locator('#main-new-thread'))
          yield* shoot('02-thread-in-sidebar')

          // And back: the rail item dragged onto the main area makes it a tab there again.
          const main = yield* centerOf(page, '[data-wb-center]')
          yield* drag(page, page.locator('[data-wb-rail="left"] [data-wb-rail-item][data-tip="New thread"]'), main)
          yield* wait(page.locator('[data-wb-center] [data-thread-panel]'))
          assert.strictEqual(yield* count(page, '[data-wb-rail="left"] [data-wb-rail-item]'), 5)

          // The shown rail item collapses its sidebar (the rail stays); clicking Threads opens it on the list again.
          yield* Effect.promise(() => page.locator('[data-wb-rail="left"] [data-wb-rail-item][aria-selected="true"]').click())
          yield* wait(page.locator('[data-wb-dock="left"]'), 'detached')
          yield* shoot('03-collapsed')
          yield* Effect.promise(() => page.locator('[data-wb-rail="left"] [data-wb-rail-item]').first().click())
          yield* wait(page.locator('[data-wb-dock="left"] #thread-search'))

          // The keyboard way: the main group's menu moves its tab into the right sidebar.
          yield* Effect.promise(() => page.locator('[data-wb-center] [data-wb-menu]').first().click())
          yield* Effect.promise(() => page.locator('[data-wb-center] [data-wb-action="toRight"]').click())
          yield* wait(page.locator('[data-wb-rail="right"] [data-wb-rail-item]'))
          yield* wait(page.locator('[data-wb-dock="right"] [data-thread-panel]'))
          yield* shoot('04-right-sidebar')

          // The arrangement is the kernel's (`docklayout.set`, per device): a reload restores it.
          yield* saved(page)
          yield* Effect.promise(() => page.reload())
          yield* ready(page)
          yield* wait(page.locator('[data-wb-dock="right"] [data-thread-panel]'))
          yield* Effect.promise(() => page.locator('[data-wb-dock="right"] [data-wb-menu]').click())
          yield* Effect.promise(() => page.locator('[data-wb-dock="right"] [data-wb-action="toMain"]').click())
          yield* wait(page.locator('[data-wb-center] [data-thread-panel]'))
          yield* wait(page.locator('[data-wb-rail="right"]'), 'detached')
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
          yield* Effect.promise(() => page.close())
        }),
      // Justified: one dev process (≈20 s to READY on a loaded machine), Chromium, pointer drags and a reload.
      180_000,
    )

    it.effect(
      'switches light and dark and the built-in themes, opens Settings as a dialog, expanded, then as a tab, with typed controls',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(JSON.stringify([]))
          const page = yield* open(desktop)
          const shoot = (name: string) => paths.shoot(page, `shell-desktop-${name}.png`)
          yield* ready(page)
          // System first: Chromium here reports light, and nothing is forced.
          assert.strictEqual(yield* attribute(page, 'data-scheme-mode'), 'system')
          assert.strictEqual(yield* attribute(page, 'data-scheme'), 'light')
          // The switch: system → light → dark.
          yield* Effect.promise(() => page.locator('#theme-switch').click())
          yield* wait(page.locator('#theme-switch[data-theme-mode="light"]'), 'attached')
          yield* Effect.promise(() => page.locator('#theme-switch').click())
          yield* wait(page.locator('#theme-switch[data-theme-mode="dark"]'), 'attached')
          assert.strictEqual(yield* attribute(page, 'data-scheme'), 'dark')
          const background = yield* Effect.promise(() => page.evaluate(() => getComputedStyle(document.body).backgroundColor))
          // The dark page background is the preset's `bg` (DSH's palette since round 4), read from the tokens, not copied.
          const dark = semanticColors.dark.bg
          const rgb = `rgb(${[1, 3, 5].map(at => Number.parseInt(dark.slice(at, at + 2), 16)).join(', ')})`
          assert.strictEqual(background, rgb, 'the dark page background')
          yield* shoot('05-dark')

          // The palette's theme actions: a query lists them.
          yield* Effect.promise(() => page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k'))
          yield* Effect.promise(() => page.fill('#palette-input', 'high contrast'))
          yield* wait(page.locator('#palette', { hasText: 'Theme: high contrast' }))
          yield* Effect.promise(() => page.press('#palette-input', 'Enter'))
          yield* Effect.promise(() => page.waitForFunction(() => document.documentElement.dataset['theme'] === 'contrast'))
          yield* shoot('06-contrast-dark')
          yield* Effect.promise(() => page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k'))
          yield* Effect.promise(() => page.fill('#palette-input', 'warm'))
          yield* wait(page.locator('#palette', { hasText: 'Theme: warm' }))
          yield* Effect.promise(() => page.press('#palette-input', 'Enter'))
          yield* Effect.promise(() => page.waitForFunction(() => document.documentElement.dataset['theme'] === 'warm'))
          // The widgets repaint with the theme, not only the views: the dialog, tab and switch controls read the preset's
          // accent token, which is the warm theme's clay under the same `data-theme` (plans/17 WB10, retired).
          const accents = yield* Effect.promise(() =>
            page.evaluate(() => {
              const root = document.documentElement
              const read = () => getComputedStyle(root).getPropertyValue('--notre-color-accent').trim()
              const warm = read()
              root.dataset['theme'] = 'default'
              const plain = read()
              root.dataset['theme'] = 'warm'
              return { warm, plain }
            }),
          )
          assert.notStrictEqual(accents.warm, '', 'the page paints an accent token')
          assert.notStrictEqual(accents.warm, accents.plain, 'the widgets take the warm accent, not the default one')
          yield* shoot('07-warm-dark')

          // The choice is the installation's `web.theme`: a reload paints it again.
          yield* wait(page.locator('#theme-switch[data-theme-saved="true"]'), 'attached')
          yield* Effect.promise(() => page.reload())
          yield* ready(page)
          yield* Effect.promise(() =>
            page.waitForFunction(() => document.documentElement.dataset['theme'] === 'warm' && document.documentElement.dataset['scheme'] === 'dark'),
          )

          // Settings: a dialog, Expand fills the window, Open as tab makes it a panel.
          yield* Effect.promise(() => page.locator('#open-settings').click())
          yield* wait(page.locator('#settings-expand'))
          yield* Effect.promise(() => page.locator('#settings-expand').click())
          yield* wait(page.locator('[data-settings-expanded="true"]'))
          const dialogWidth = yield* Effect.promise(async () => (await page.getByRole('dialog').boundingBox())?.width ?? 0)
          assert.isAbove(dialogWidth, 1200, 'the expanded dialog fills the window')
          // The theme as a setting: the mode as a segmented choice, the name as a field (a plugin's theme id fits), not JSON.
          yield* Effect.promise(() => page.fill('#config-search', 'web.theme'))
          yield* wait(page.locator('[data-key="web.theme"][data-shape="object"] #setting-web-theme--mode [data-setting-option="dark"][aria-pressed="true"]'))
          yield* shoot('08-settings-expanded')
          yield* Effect.promise(() => page.fill('#setting-web-theme--name', 'default'))
          yield* Effect.promise(() => page.press('#setting-web-theme--name', 'Tab'))
          yield* Effect.promise(() => page.waitForFunction(() => document.documentElement.dataset['theme'] === undefined))
          yield* Effect.promise(() => page.locator('#settings-as-tab').click())
          yield* wait(page.locator('[data-wb-center] [data-settings-panel]'))
          yield* wait(page.getByRole('dialog'), 'detached')
          // Settings is now a tab: the Settings button focuses it instead of opening the dialog.
          yield* Effect.promise(() => page.locator('#open-settings').click())
          yield* wait(page.locator('[data-wb-tab][aria-selected="true"]', { hasText: 'Settings' }))
          // A closed popup (the project picker's) stays attached and hidden: no dialog is on screen.
          assert.strictEqual(yield* count(page, '[role="dialog"]:visible'), 0)

          // Per-type controls: a value that may be off is a switch over its fields, bounds are checked before sending.
          yield* Effect.promise(() => page.fill('[data-settings-panel] #config-search', 'plugins.probation'))
          const row = page.locator('[data-key="plugins.probation"][data-shape="nullable-object"]')
          yield* wait(row.locator('[role="switch"][aria-checked="true"]'))
          yield* Effect.promise(() => page.fill('#setting-plugins-probation--windowSeconds', '0'))
          yield* Effect.promise(() => page.press('#setting-plugins-probation--windowSeconds', 'Tab'))
          yield* wait(row.locator('[role="alert"]', { hasText: 'windowSeconds must be a whole number from 1 to' }))
          yield* shoot('09-settings-tab-invalid')
          yield* Effect.promise(() => page.fill('#setting-plugins-probation--windowSeconds', '300'))
          yield* Effect.promise(() => page.press('#setting-plugins-probation--windowSeconds', 'Tab'))
          yield* wait(page.locator('[data-key="plugins.probation"][data-modified="true"]'))
          assert.strictEqual(yield* count(page, '[data-key="plugins.probation"] [role="alert"]'), 0)
          yield* wait(page.locator('#reset-setting-plugins-probation'))
          yield* Effect.promise(() => page.locator('#reset-setting-plugins-probation').click())
          yield* wait(page.locator('[data-key="plugins.probation"][data-modified="false"]'))
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
          yield* Effect.promise(() => page.close())
        }),
      // Justified: one dev process, Chromium, a reload and several kernel writes (each `web.theme` write swaps a generation).
      180_000,
    )

    it.effect(
      'switches profile from Settings and applies its theme, on a desktop and a phone',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors, home } = yield* openSession(JSON.stringify([]))
          // A personal profile in the home asking for the warm theme in dark (`theme` words, plans/17 UP2).
          const fs = yield* FileSystem.FileSystem
          yield* fs.makeDirectory(`${home}/profiles`, { recursive: true })
          yield* fs.writeFileString(
            `${home}/profiles/tester.json`,
            JSON.stringify({ format: 'notrecode.profile', version: 1, name: 'tester', description: 'A test person', theme: 'dark warm' }),
          )
          for (const viewport of [desktop, { ...phone, colorScheme: 'light' as const }]) {
            const page = yield* open(viewport)
            const shoot = (name: string) => paths.shoot(page, `shell-${viewport.name}-${name}.png`)
            yield* ready(page)
            yield* Effect.promise(() => page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k'))
            yield* Effect.promise(() => page.fill('#palette-input', 'switch profile'))
            // Profile is the config plugin's Settings section: the palette finds it by its words.
            yield* wait(page.locator('#palette', { hasText: 'Settings: Profile' }))
            yield* Effect.promise(() => page.press('#palette-input', 'Enter'))
            yield* wait(page.locator('#profiles [data-profile="tester"]'))
            if (viewport === desktop) {
              yield* wait(page.locator('#profiles [data-profile="minimal"][data-active="true"]'))
              yield* Effect.promise(() => page.locator('[data-profile-use="tester"]').click())
            }
            // Active, with where it came from, and its theme painted.
            yield* wait(page.locator('#profile-active[data-active-profile="tester"]', { hasText: 'the installation default' }))
            yield* Effect.promise(() =>
              page.waitForFunction(() => document.documentElement.dataset['theme'] === 'warm' && document.documentElement.dataset['scheme'] === 'dark'),
            )
            yield* shoot('10-profile')
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }),
      // Justified: one dev process, Chromium, two pages and a profile switch (a generation swap).
      180_000,
    )

    it.effect(
      'shows one area at a time on a phone, with the app menu as a drawer',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(JSON.stringify([]))
          const page = yield* open(phone)
          const shoot = (name: string) => paths.shoot(page, `shell-phone-${name}.png`)
          yield* ready(page)
          assert.strictEqual(yield* count(page, '[data-wb-rail]'), 0, 'a phone draws no rail')
          assert.strictEqual(yield* attribute(page, 'data-scheme'), 'dark', 'the system scheme (dark here)')
          yield* shoot('01-thread')
          // The switcher lists every area's panels; Threads shows the list alone.
          yield* Effect.promise(() => page.locator('[data-wb-switch]', { hasText: 'Threads' }).click())
          yield* wait(page.locator('#thread-search'))
          yield* shoot('02-threads')
          // The app menu: Settings, the theme switch and the connection.
          yield* Effect.promise(() => page.locator('[data-wb-switch]', { hasText: 'New thread' }).click())
          yield* Effect.promise(() => page.locator('#open-sidebar').first().click())
          yield* wait(page.locator('[data-sidebar="open"] #theme-switch'))
          yield* shoot('03-menu')
          yield* Effect.promise(() => page.locator('#open-settings').click())
          yield* wait(page.locator('#settings-as-tab'))
          yield* shoot('04-settings')
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
          yield* Effect.promise(() => page.close())
        }),
      // Justified: one dev process (≈20-60 s to READY on a loaded fleet host: 64 s on emi, 2026-12-13) and Chromium.
      120_000,
    )
  })
})
