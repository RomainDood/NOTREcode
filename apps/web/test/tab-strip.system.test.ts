import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { openSession, platform, type Viewport } from '@notrecode/web-testing'

/**
 * A strip's `+` and a tab's menu (owner round 4, items 6 and 12): every strip ends with a `+` right after its last tab,
 * on the tabs' own centre line, that opens a new thread tab in that strip's group; a right click on a thread tab opens
 * DSH's tab menu, whose Pin tab, Edit title and Close other tabs act on that tab.
 */
const desktop: Viewport = { name: 'desktop-light', width: 1280, height: 800, colorScheme: 'light' }
const script = JSON.stringify([{ text: ['The strip answer.'] }])

const strip = '[data-wb-center] [data-wb-strip]'
const tabs = `${strip} [data-wb-tab]`

/** The `+` and the strip's last tab, read in the page: the gap between them and their centre lines. */
const measure = () => {
  const area = document.querySelector('[data-wb-center] [data-wb-strip]')
  const plus = area?.querySelector('[data-wb-new-tab]')
  const last = [...(area?.querySelectorAll('[data-wb-tab]') ?? [])].at(-1)
  if (plus === undefined || plus === null || last === undefined) return null
  const button = plus.getBoundingClientRect()
  const tab = last.getBoundingClientRect()
  return {
    gap: button.left - tab.right,
    centres: { plus: button.top + button.height / 2, tab: tab.top + tab.height / 2 },
    size: { width: button.width, height: button.height },
  }
}

/** The tab menu is placed once the kit wrote its anchor's size on the positioner (before that it sits at the corner). */
const menuPlaced = () => {
  const popup = document.querySelector('[data-tab-menu]')
  return popup instanceof HTMLElement && popup.parentElement !== null && popup.parentElement.style.getPropertyValue('--anchor-width') !== ''
}

const openMenu = (page: Page, panel: string) =>
  Effect.promise(async () => {
    await page.locator(`[data-wb-tab="${panel}"]`).click({ button: 'right' })
    await page.waitForFunction(menuPlaced, undefined, { timeout: 10_000 })
  })

const pick = (page: Page, value: string) => Effect.promise(() => page.locator(`[data-tab-menu-item="${value}"]`).click())

const tabIds = (page: Page) => Effect.promise(() => page.locator(tabs).evaluateAll(found => found.map(tab => tab.getAttribute('data-wb-tab') ?? '')))

describe('tab strip', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'ends every strip with a + on the tabs’ centre line, and a thread tab’s menu pins, renames and closes the others',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(script)
          const page = yield* open(desktop)
          yield* Effect.promise(() => page.locator('#thread-view [data-wb-root]:not([data-wb-loading])').waitFor({ timeout: 0 }))
          // A thread with a first message (an empty one folds into Empty drafts).
          yield* Effect.promise(() => page.locator('[data-wb-center] #message-draft').fill('Start the strip thread'))
          yield* Effect.promise(() => page.locator('[data-wb-center] #message-draft').press('Enter'))
          yield* Effect.promise(() => page.getByText('The strip answer.').first().waitFor({ timeout: 0 }))
          const [thread = ''] = yield* tabIds(page)
          assert.notStrictEqual(thread, '', 'the thread has a tab')

          // The `+` sits right after the last tab, centred on it, and opens a new thread tab in that group.
          const placed = yield* Effect.promise(() => page.evaluate(measure))
          assert.isNotNull(placed, 'the strip ends with a +')
          if (placed === null) return
          assert.isAtLeast(placed.gap, 0, `the + is after the last tab: ${JSON.stringify(placed)}`)
          assert.isAtMost(placed.gap, 8, `the + is right after the last tab: ${JSON.stringify(placed)}`)
          assert.isAtMost(Math.abs(placed.centres.plus - placed.centres.tab), 1, `the + is on the tabs' centre line: ${JSON.stringify(placed)}`)
          assert.isAtLeast(placed.size.width, 28)
          assert.isAtMost(placed.size.width, 30)
          yield* Effect.promise(() => page.locator(`${strip} [data-wb-new-tab]`).hover())
          yield* Effect.promise(() => page.getByRole('tooltip').filter({ hasText: 'New tab' }).waitFor({ timeout: 10_000 }))
          yield* paths.shoot(page, 'tabs/desktop-tabs-01-plus.png')
          // Owner round 8 (item 6): the + opens the launcher's view picker in a new tab; a pick replaces that tab.
          const stripTabs = (count: number) =>
            Effect.promise(() =>
              page.waitForFunction(count => document.querySelectorAll('[data-wb-center] [data-wb-strip] [data-wb-tab]').length === count, count),
            )
          yield* Effect.promise(() => page.locator(`${strip} [data-wb-new-tab]`).click())
          yield* stripTabs(2)
          yield* Effect.promise(() => page.locator('[data-launcher] [data-launcher-start="thread"]').waitFor({ timeout: 30_000 }))
          // A view of one thread is offered while that thread is focused, as the rail `+` lists it (owner round 1216).
          assert.isAtLeast(yield* Effect.promise(() => page.locator('[data-launcher] [data-launcher-view="review"]').count()), 1)
          yield* paths.shoot(page, 'tabs/desktop-tabs-01b-launcher.png')
          yield* Effect.promise(() => page.locator('[data-launcher] [data-launcher-start="thread"]').click())
          yield* Effect.promise(() => page.locator('[data-launcher]').waitFor({ state: 'detached', timeout: 10_000 }))
          yield* stripTabs(2)
          yield* Effect.promise(() => page.locator(`${strip} [data-wb-new-tab]`).click())
          yield* stripTabs(3)
          yield* Effect.promise(() => page.locator('[data-launcher] [data-launcher-search]').fill('activity'))
          yield* Effect.promise(() => page.locator('[data-launcher] [data-launcher-search]').press('Enter'))
          yield* Effect.promise(() => page.locator('[data-launcher]').waitFor({ state: 'detached', timeout: 10_000 }))
          const opened = yield* tabIds(page)
          assert.strictEqual(opened[0], thread)
          assert.strictEqual(
            yield* Effect.promise(() => page.locator(`[data-wb-tab="${opened[2]}"]`).getAttribute('aria-selected')),
            'true',
            'the new tab shows',
          )
          assert.strictEqual(yield* Effect.promise(() => page.locator(`[data-wb-tab="${opened[1]}"]`).innerText()), 'New thread')
          assert.strictEqual(yield* Effect.promise(() => page.locator(`[data-wb-tab="${opened[2]}"]`).innerText()), 'Activity')
          // The + still ends the strip after it grew.
          const after = yield* Effect.promise(() => page.evaluate(measure))
          assert.isTrue(after !== null && after.gap >= 0 && after.gap <= 8, `the + follows the new last tab: ${JSON.stringify(after)}`)

          // The thread tab's menu: DSH's entries, each with its icon.
          yield* openMenu(page, thread)
          for (const value of ['pin', 'rename', 'mention', 'status', 'copy', 'close', 'close-others', 'close-right', 'layout'])
            assert.strictEqual(yield* Effect.promise(() => page.locator(`[data-tab-menu-item="${value}"]`).count()), 1, `the menu offers ${value}`)
          yield* paths.shoot(page, 'tabs/desktop-tabs-02-menu.png')

          // Pin tab: the tab is pinned (its pin instead of a close button) and leads its strip.
          yield* pick(page, 'pin')
          yield* Effect.promise(() => page.locator(`[data-wb-tab="${thread}"][data-wb-pinned]`).waitFor({ timeout: 10_000 }))
          assert.strictEqual((yield* tabIds(page))[0], thread)

          // Edit title: the title becomes a field; Enter renames the thread, a space in it included.
          yield* openMenu(page, thread)
          yield* pick(page, 'rename')
          const field = page.locator(`[data-tab-title-input="${thread}"]`)
          yield* Effect.promise(() => field.waitFor({ timeout: 10_000 }))
          // The field takes the caret by itself, its text selected: typing replaces it.
          yield* Effect.promise(() => page.waitForFunction(thread => document.activeElement?.getAttribute('data-tab-title-input') === thread, thread))
          yield* Effect.promise(() => page.keyboard.type('Renamed strip thread'))
          yield* Effect.promise(() => page.keyboard.press('Enter'))
          yield* Effect.promise(() => page.locator(`[data-wb-tab="${thread}"]`, { hasText: 'Renamed strip thread' }).waitFor({ timeout: 10_000 }))
          yield* paths.shoot(page, 'tabs/desktop-tabs-03-pinned-renamed.png')

          // Close other tabs: the two New thread tabs close, the thread stays.
          yield* openMenu(page, thread)
          yield* pick(page, 'close-others')
          yield* Effect.promise(() => page.waitForFunction(() => document.querySelectorAll('[data-wb-center] [data-wb-strip] [data-wb-tab]').length === 1))
          assert.deepStrictEqual(yield* tabIds(page), [thread])
          yield* paths.shoot(page, 'tabs/desktop-tabs-04-others-closed.png')
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
          yield* Effect.promise(() => page.close())
        }),
      // Justified: one dev process, Chromium and one scripted turn.
      90_000,
    )
  })
})
