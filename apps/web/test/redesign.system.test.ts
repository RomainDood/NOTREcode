import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import {
  click,
  fill,
  openMenu,
  openSession,
  platform,
  press,
  pressKey,
  seeAttached,
  seeGone,
  seeText,
  settingsTab,
  type Viewport,
} from '@notrecode/web-testing'
import { lowContrast } from './fixtures/contrast.ts'
import { openFolds } from './fixtures/folds.ts'
import { tappableHeight } from './fixtures/targets.ts'

/**
 * The redesign proof: every main view at desktop and phone, light and dark. One test per viewport, each with its own
 * dev server and Chromium, so a 2-core runner spends one walk against one budget instead of four against one. With
 * `NOTRECODE_SCREENSHOTS=1` it writes `artifacts/redesign/<phase>/<viewport>-<scheme>-NN-<view>.png`, where the phase
 * is `NOTRECODE_REDESIGN_PHASE` (default `after`). Without it, it still walks every view and checks the rules: no
 * horizontal pan and every visible control at least 44 px on a phone, and text contrast of at least 4.5:1 in both
 * schemes.
 */
const turns = [
  { text: ['Here is a helper:\n\n', '```ts\nexport const add = (a: number, b: number) => a + b\n```\n\n', 'It adds two numbers.'] },
  { text: ['Writing.'], toolCalls: [{ name: 'demo_write', params: { text: 'hello' } }] },
  { text: ['Saved.'] },
]

const variants: ReadonlyArray<Viewport> = [
  { name: 'desktop-light', width: 1280, height: 800, colorScheme: 'light' },
  { name: 'desktop-dark', width: 1280, height: 800, colorScheme: 'dark' },
  { name: 'phone-light', width: 390, height: 844, colorScheme: 'light', touch: true },
  { name: 'phone-dark', width: 390, height: 844, colorScheme: 'dark', touch: true },
]

const script = JSON.stringify(turns)
const phase = globalThis.process?.env.NOTRECODE_REDESIGN_PHASE ?? 'after'
const isPhone = (viewport: Viewport) => viewport.width < 768
const modKey = globalThis.process?.platform === 'darwin' ? 'Meta' : 'Control'

/**
 * Visible buttons, links, inputs and selects smaller than 44 px on either side, as `id or text (w×h)`. A control's
 * target is what a thumb hits, not what it draws: `tappableHeight` counts the `::after` hit box a 24 px process line
 * draws to be 44 px on a phone.
 */
const smallTargets = (page: Page) =>
  Effect.promise(async () => {
    const measured = await page.evaluate(() =>
      [...document.querySelectorAll('button, a[href], input:not([type="hidden"]), select, textarea, [role="button"], [role="tab"]')].flatMap(element => {
        const box = element.getBoundingClientRect()
        const style = getComputedStyle(element)
        if (box.width === 0 || box.height === 0 || style.visibility === 'hidden') return []
        // A skip link is clipped out of sight until the keyboard reaches it; focused, it is a full-size target.
        if (style.clipPath === 'inset(50%)' && element.matches(':not(:focus)')) return []
        // A checkbox or radio sits inside a 44 px label row; the row is the target.
        if (element instanceof HTMLInputElement && (element.type === 'checkbox' || element.type === 'radio') && element.closest('label') !== null) return []
        if (box.width >= 43.5 && box.height >= 43.5) return []
        const after = getComputedStyle(element, '::after')
        const name = element.id === '' ? (element.textContent ?? '').trim().slice(0, 24) : `#${element.id}`
        return [{ name, width: box.width, height: box.height, after: { content: after.content, top: after.top, bottom: after.bottom } }]
      }),
    )
    return measured
      .filter(target => target.width < 43.5 || tappableHeight(target.height, target.after) < 43.5)
      .map(target => `${target.name} (${Math.round(target.width)}×${Math.round(tappableHeight(target.height, target.after))})`)
  })

/** The page's scroll width and the elements whose right edge passes the viewport (id, part or tag). */
const overflowX = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() => {
      const clipped = (element: Element) => {
        for (let parent = element.parentElement; parent !== null && parent !== document.body; parent = parent.parentElement)
          if (getComputedStyle(parent).overflowX !== 'visible') return true
        return false
      }
      const offenders = [...document.querySelectorAll('body *')]
        .filter(element => {
          const box = element.getBoundingClientRect()
          return box.width > 0 && box.right > window.innerWidth + 0.5 && !clipped(element)
        })
        .slice(-3)
        .map(element => `${element.tagName.toLowerCase()}${element.id === '' ? '' : `#${element.id}`}[${getComputedStyle(element).position}]`)
      // What a person feels: can the page itself be panned sideways?
      window.scrollTo(10_000, window.scrollY)
      const panned = window.scrollX
      window.scrollTo(0, window.scrollY)
      return { width: window.innerWidth + panned, offenders }
    }),
  )

/**
 * A popover is shifted inside the window on the frame after it mounts, to fit: measured in that frame, a sheet still sits
 * at its trigger's end past the window's edge and reads as a page that pans sideways — not what a person, who sees the
 * placed sheet, ever gets. Waits for that frame, and fails naming the popover when it never lands inside.
 */
const seeInsideWindow = (page: Page, selector: string) =>
  Effect.promise(async () => {
    const placed = await page
      .waitForFunction(
        target => {
          const element = document.querySelector(target)
          if (element === null) return false
          const box = element.getBoundingClientRect()
          return box.width > 0 && box.left >= -0.5 && box.right <= window.innerWidth + 0.5
        },
        selector,
        { timeout: 10_000 },
      )
      .then(
        () => true,
        () => false,
      )
    if (placed) return
    const box = await page.evaluate(target => {
      const element = document.querySelector(target)
      if (element === null) return `${target} never mounted`
      const measured = element.getBoundingClientRect()
      return `${target} is at ${String(Math.round(measured.left))}..${String(Math.round(measured.right))} in a ${String(window.innerWidth)}px window`
    }, selector)
    throw new Error(`the popover is not placed inside the window: ${box}`)
  })

/**
 * Tabs through the page from the top, keyboard only, and reports every stop that is not a visible, ringed control:
 * hidden or off-screen (a closed drawer that still takes focus) or without the focus ring (a 2 px outline on it or its box).
 * Returns the stops in order as `tag#id or label`, so a test can also check what is reachable.
 */
const tabWalk = (page: Page, limit: number) =>
  Effect.promise(async () => {
    await page.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : undefined))
    const stops: Array<string> = []
    const problems: Array<string> = []
    for (let step = 0; step < limit; step++) {
      await page.keyboard.press('Tab')
      const stop = await page.evaluate(async () => {
        const element = document.activeElement
        if (element === null || element === document.body) return null
        await Promise.all(element.getAnimations({ subtree: false }).map(animation => animation.finished.catch(() => undefined)))
        const style = getComputedStyle(element)
        const box = element.getBoundingClientRect()
        const label = element.id === '' ? (element.getAttribute('aria-label') ?? (element.textContent ?? '').trim().slice(0, 24)) : `#${element.id}`
        const hasRing = (candidate: Element) => {
          const own = getComputedStyle(candidate)
          return own.outlineStyle !== 'none' && Number.parseFloat(own.outlineWidth) > 0
        }
        // A field inside a box may hand its ring to the box through :focus-within: its parent, or the composer card (DSH's
        // card holds the draft, its tray and its control row, so the draft sits a few wrappers inside it).
        const card = element.closest('[data-part="composer-card"]')
        const ringed = hasRing(element) || (element.parentElement !== null && hasRing(element.parentElement)) || (card !== null && hasRing(card))
        const shown =
          box.width > 0 &&
          box.height > 0 &&
          box.right > 0 &&
          box.bottom > 0 &&
          box.left < window.innerWidth &&
          box.top < window.innerHeight &&
          style.visibility !== 'hidden'
        return { name: `${element.tagName.toLowerCase()} ${label}`, ringed, shown }
      })
      if (stop === null) break
      if (stops.includes(stop.name) && stops[0] === stop.name) break
      stops.push(stop.name)
      if (!stop.shown) problems.push(`${stop.name}: focused but not visible`)
      else if (!stop.ringed) problems.push(`${stop.name}: no focus ring`)
    }
    return { stops, problems }
  })

describe('web redesign: every view, desktop and phone, light and dark', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    for (const viewport of variants) {
      it.effect(
        `walks every view, ${viewport.name}`,
        () =>
          Effect.gen(function* () {
            const { paths, open, pageErrors } = yield* openSession(script, { env: { NOTRECODE_WEB_ENABLE: 'backlog,tracing,budgets' } })
            const findings: Array<string> = []

            const page = yield* open(viewport)
            const shoot = (name: string) => paths.shoot(page, `redesign/${phase}/${viewport.name}-${name}.png`)
            const openSidebar = openMenu(page, viewport)
            const checkContrast = (view: string) =>
              Effect.map(lowContrast(page), low => {
                if (low.length > 0) findings.push(`${viewport.name} ${view}: contrast under 4.5:1: ${low.join(', ')}`)
              })
            const checkPhone = (view: string) =>
              Effect.gen(function* () {
                if (!isPhone(viewport)) return
                const overflow = yield* overflowX(page)
                if (overflow.width > viewport.width)
                  findings.push(`${viewport.name} ${view}: page is ${overflow.width}px wide (${overflow.offenders.join(', ')})`)
                const small = yield* smallTargets(page)
                if (small.length > 0) findings.push(`${viewport.name} ${view}: under 44px: ${small.join(', ')}`)
              })

            yield* seeAttached(page, '#thread-view[data-empty="true"]')
            // The main area is the layout; its body loads after the first paint and draws the thread panel's tab.
            yield* seeAttached(page, '#thread-view [data-wb-root]:not([data-wb-loading])')
            // The one group fills the main area (an atom only packages/docklayout uses was once left out of the sheet).
            const widths = yield* Effect.promise(() =>
              page.evaluate(() => ({
                main: document.querySelector('[data-wb-center]')?.getBoundingClientRect().width ?? 0,
                group: document.querySelector('[data-wb-center] [data-wb-group]')?.getBoundingClientRect().width ?? 0,
              })),
            )
            if (!isPhone(viewport)) assert.isAtLeast(widths.group, widths.main - 2, 'the layout group fills the main area')
            yield* seeAttached(page, 'section#onboarding')
            yield* shoot('01-empty')
            yield* checkPhone('empty')
            yield* checkContrast('empty')

            // Keyboard only: every Tab stop is visible and ringed, and the composer and Settings are reachable.
            // 60 stops: the first-run card lists one adopt button per CLI login this machine has, before the composer, so a
            // machine with every CLI signed in used all of 40 on the shell and the card (main failed the same way).
            const walk = yield* tabWalk(page, 60)
            for (const problem of walk.problems) findings.push(`${viewport.name} keyboard: ${problem}`)
            assert.isTrue(
              walk.stops.some(stop => stop.includes('#message-draft')),
              `composer reachable by Tab: ${walk.stops.join(' → ')}`,
            )
            if (!isPhone(viewport)) {
              assert.isTrue(
                walk.stops.some(stop => stop.includes('#open-settings')),
                `Settings reachable by Tab: ${walk.stops.join(' → ')}`,
              )
              // Opening Settings by keyboard moves focus into the dialog; Escape closes it and gives focus back.
              yield* Effect.promise(() => page.locator('#open-settings').focus())
              yield* pressKey(page, 'Enter')
              yield* seeAttached(page, '#config')
              const inside = yield* Effect.promise(() =>
                page
                  .waitForFunction(() => document.activeElement?.closest('dialog, [role="dialog"]') !== null, undefined, { timeout: 3000 })
                  .then(
                    () => 'inside',
                    () =>
                      page.evaluate(
                        () =>
                          `${document.activeElement?.tagName}#${document.activeElement?.id} in ${document.querySelector('#config')?.closest('dialog, [role="dialog"]')?.tagName}`,
                      ),
                  ),
              )
              assert.strictEqual(inside, 'inside', 'focus moves into the settings dialog')
              yield* pressKey(page, 'Escape')
              yield* seeGone(page, '#config')
              const back = yield* Effect.promise(() => page.evaluate(() => document.activeElement?.id))
              assert.strictEqual(back, 'open-settings', 'focus returns to the Settings button')
            }

            yield* fill(page, '#message-draft', `Say hi (${viewport.name})`)
            yield* press(page, '#message-draft', 'Enter')
            yield* seeText(page, '#messages', 'It adds two numbers.')
            yield* shoot('02-conversation')
            yield* checkPhone('conversation')

            yield* Effect.promise(() => page.locator('#model-chip').click())
            yield* seeAttached(page, '#model-picker')
            yield* seeInsideWindow(page, '#model-picker')
            yield* shoot('03-picker')
            yield* checkPhone('picker')
            yield* press(page, '#picker-search', 'Escape')
            yield* seeGone(page, '#model-picker')
            // Escape hands the focus back to the chip it opened from, one step after the popover leaves the page: the
            // composer may only take it once that step has run, or the Enter meant for the draft reopens the picker.
            yield* seeAttached(page, '#model-chip:focus')

            yield* fill(page, '#message-draft', 'Write a note')
            yield* press(page, '#message-draft', 'Enter')
            yield* seeText(page, '#approval', 'Demo write')
            yield* shoot('04-approval')
            yield* checkPhone('approval')
            yield* checkContrast('approval')
            yield* click(page, 'button', 'Allow once')
            yield* seeText(page, '#messages', 'Saved.')
            // The run ended: its settled tool calls fold under one "Worked for" row, opened to read them.
            yield* openFolds(page)
            yield* seeAttached(page, '#run-state[data-state="completed"]')
            yield* Effect.promise(() => page.locator('[data-part="tool-head"]', { hasText: 'Demo write' }).click())
            yield* seeText(page, '[data-part="tool-body"]', 'written')
            yield* shoot('05-tool')

            yield* Effect.promise(() => page.locator('#context-meter').click())
            yield* seeAttached(page, '#context-sheet')
            yield* seeInsideWindow(page, '#context-sheet')
            yield* shoot('06-context')
            yield* checkPhone('context')
            yield* press(page, '#context-meter', 'Escape')
            yield* seeGone(page, '#context-sheet')

            yield* pressKey(page, `${modKey}+k`)
            yield* seeAttached(page, '#palette')
            yield* fill(page, '#palette-input', 'new')
            yield* shoot('09-palette')
            yield* checkPhone('palette')
            yield* press(page, '#palette-input', 'Escape')
            yield* seeGone(page, '#palette')

            yield* openSidebar
            if (isPhone(viewport)) {
              yield* shoot('10-drawer')
              yield* checkPhone('drawer')
            }
            yield* click(page, 'button', 'Settings')
            // A phone opens Settings on its section list: General is the panel this walk screenshots and measures.
            yield* settingsTab(page, 'General')
            yield* seeAttached(page, '#config')
            yield* shoot('11-settings-general')
            yield* checkPhone('settings')
            yield* checkContrast('settings')
            for (const [tab, selector, name] of [
              ['Plugins', '#plugin-manager', '12-settings-plugins'],
              ['Usage', '#usage', '13-settings-usage'],
              ['Traces', '#traces', '14-settings-traces'],
              ['Budgets', '#budgets', '15-settings-budgets'],
            ] as const) {
              yield* settingsTab(page, tab)
              yield* seeAttached(page, selector)
              yield* shoot(name)
            }
            yield* pressKey(page, 'Escape')
            yield* seeGone(page, '#budgets')

            yield* openSidebar
            yield* click(page, 'button', 'Board')
            yield* seeAttached(page, '#backlog')
            yield* shoot('16-backlog')
            yield* checkPhone('backlog')
            yield* checkContrast('backlog')

            // The primitives gallery: every component of DESIGN.md, no kernel connection.
            yield* Effect.promise(() => page.goto(`${new URL(page.url()).origin}/?gallery`))
            yield* seeAttached(page, '#gallery')
            yield* shoot('17-gallery')
            yield* checkPhone('gallery')
            yield* checkContrast('gallery')
            yield* Effect.promise(() => page.close())

            assert.deepStrictEqual(pageErrors, [], 'no page errors')
            if (phase === 'after') assert.deepStrictEqual(findings, [], `phone and contrast rules at ${viewport.name}`)
            else if (findings.length > 0) yield* Effect.logWarning(`phone findings before the redesign:\n${findings.join('\n')}`)
          }),
        // Justified: one dev process, one Chromium, one viewport and its seventeen views.
        90_000,
      )
    }
  })
})
