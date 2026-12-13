import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { Created, drawn, panelsOf, stateOf } from './all-kinds-session.ts'
import { lowContrast } from './fixtures/contrast.ts'
import {
  composerValue,
  fill,
  openSession,
  pairedTools,
  platform,
  press,
  pressKey,
  seeAttached,
  seeText,
  seeVisible,
  type Viewport,
  webmcpBrowser,
} from '@notrecode/web-testing'

/**
 * The polish round the owner approved on 2026-12-04 (R13-N), one case per item, on the real dev app. Screenshots under
 * `apps/web/artifacts/polish-r13/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }
const desktopDark: Viewport = { name: 'desktop-dark', width: 1280, height: 800, colorScheme: 'dark' }
const modKey = globalThis.process?.platform === 'darwin' ? 'Meta' : 'Control'

const artifacts = (paths: { readonly artifacts: string }) =>
  Effect.flatMap(FileSystem.FileSystem, fs => fs.makeDirectory(`${paths.artifacts}/polish-r13`, { recursive: true }))

/** Where each cell of one tool row is drawn, relative to the others. */
const toolCells = (page: Page, selector: string) =>
  Effect.promise(() =>
    page.locator(selector).evaluate(row =>
      [...row.querySelectorAll(':scope > [role="cell"]')].map(cell => {
        const box = cell.getBoundingClientRect()
        return { top: box.top, bottom: box.bottom, left: box.left, right: box.right }
      }),
    ),
  )

/**
 * The phone switcher's tabs cut by its edge, at the strip's start and once scrolled to its end: a tab is either whole
 * inside the strip or not drawn in it at all.
 */
const cutTabs = (page: Page) =>
  Effect.promise(() =>
    page.locator('[data-wb-switcher] [role="tablist"]').evaluate(list => {
      const cut = (where: string) => {
        const edge = list.getBoundingClientRect()
        return [...list.querySelectorAll('[data-wb-switch]')].flatMap(tab => {
          const box = tab.getBoundingClientRect()
          const overlaps = box.right > edge.left && box.left < edge.right && box.bottom > edge.top && box.top < edge.bottom
          const whole = box.left >= edge.left - 0.5 && box.right <= edge.right + 0.5 && box.top >= edge.top - 0.5 && box.bottom <= edge.bottom + 0.5
          return overlaps && !whole
            ? [
                `${where}: ${tab.getAttribute('data-wb-switch') ?? ''} (${Math.round(box.left)}–${Math.round(box.right)} in ${Math.round(edge.left)}–${Math.round(edge.right)})`,
              ]
            : []
        })
      }
      list.scrollLeft = 0
      const start = cut('start')
      list.scrollLeft = list.scrollWidth
      const end = cut('end')
      list.scrollLeft = 0
      return [...start, ...end]
    }),
  )

/**
 * A sticky header painted another surface than the box it sticks in: in light the page and a dialog are one tone, so a
 * header that paints `bg` inside a raised dialog only shows in dark, as a darker band across the dialog.
 */
const stickyBands = (page: Page, scope: string) =>
  Effect.promise(() =>
    page.evaluate(root => {
      const painted = (element: Element | null): string => {
        for (let at = element; at !== null; at = at.parentElement) {
          const color = getComputedStyle(at).backgroundColor
          if (color !== 'rgba(0, 0, 0, 0)' && color !== 'transparent') return color
        }
        return ''
      }
      return [...document.querySelectorAll(`${root} *`)].flatMap(element => {
        const style = getComputedStyle(element)
        if (style.position !== 'sticky' || element.getBoundingClientRect().height === 0) return []
        const own = style.backgroundColor
        if (own === 'rgba(0, 0, 0, 0)' || own === 'transparent') return []
        const under = painted(element.parentElement)
        return own === under ? [] : [`<${element.localName}> "${(element.textContent ?? '').trim().slice(0, 30)}" paints ${own} over ${under}`]
      })
    }, scope),
  )

/** Tabs from the top of the page to the composer, and names every first-run control the walk stopped on before it. */
const cardStopsBeforeComposer = (page: Page) =>
  Effect.promise(async () => {
    await page.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : undefined))
    const stops: Array<string> = []
    for (let step = 0; step < 80; step += 1) {
      await page.keyboard.press('Tab')
      const at = await page.evaluate(() => {
        const active = document.activeElement
        return {
          composer: active?.closest('#message-draft, [id$="message-draft"]') !== null,
          card: active?.closest('#onboarding') !== null,
          id: active?.id ?? '',
        }
      })
      if (at.composer) return { reached: true, stops }
      if (at.card) stops.push(at.id)
    }
    return { reached: false, stops }
  })

describe('web: R13-N polish', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'the agent toolkit docked in a sidebar stacks each tool row: the chips under the name, the description under them',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(JSON.stringify([{ text: ['Noted.'] }]), { browserArgs: webmcpBrowser })
          yield* artifacts(paths)
          for (const viewport of [desktop, phone]) {
            const page = yield* open(viewport)
            const { call, request } = yield* pairedTools(page, viewport)
            const threadId = Schema.decodeUnknownSync(Created)((yield* request('threads.create', { title: 'Toolkit' })).body).id
            const opened = yield* call('page.layout.open', { kind: 'agent-toolkit', params: { threadId }, to: { _tag: 'Dock', side: 'right', index: 0 } })
            const panel = panelsOf(stateOf(opened)).find(candidate => candidate.kind === 'agent-toolkit')
            assert.isDefined(panel)
            yield* call('page.layout.activate', { panel: panel?.id ?? '' })
            const row = `[data-wb-body="${panel?.id ?? ''}"] [data-toolkit-tool="demo_write"]`
            yield* seeVisible(page, row, 30_000)
            const [name, source, description] = yield* toolCells(page, row)
            assert.isDefined(name)
            assert.isDefined(source)
            assert.isDefined(description)
            assert.isAtLeast(source?.top ?? 0, (name?.bottom ?? 0) - 1, `${viewport.name}: the chips sit under the name, not beside it`)
            assert.isAtLeast(description?.top ?? 0, (source?.bottom ?? 0) - 1, `${viewport.name}: the description sits under the chips`)
            yield* paths.shoot(page, `polish-r13/toolkit-docked-${viewport.name}.png`)
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [], 'the page reported no error')
        }).pipe(Effect.scoped),
      // Boots the dev server and Chromium, then opens the panel at two viewports.
      240_000,
    )

    it.effect(
      'a crowded phone switcher draws whole tabs only, the shown one always among them',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(JSON.stringify([{ text: ['Noted.'] }]), { browserArgs: webmcpBrowser })
          yield* artifacts(paths)
          const page = yield* open(phone)
          const { call } = yield* pairedTools(page, phone)
          const kinds = stateOf(yield* call('page.state')).kinds.filter(kind => kind.instanceKey === null && kind.params.length === 0 && kind.id !== 'thread')
          for (const kind of kinds.slice(0, 7)) yield* call('page.layout.open', { kind: kind.id })
          const panels = panelsOf(stateOf(yield* call('page.state')))
          assert.isAtLeast(panels.length, 8, 'enough panels to crowd the strip')
          yield* seeVisible(page, '[data-wb-switcher] [data-wb-switch][aria-selected="true"]')
          assert.deepStrictEqual(yield* cutTabs(page), [], 'no tab is cut at either edge')
          yield* paths.shoot(page, 'polish-r13/phone-strip-crowded-phone.png')
          // The first panel shown: the strip still holds it whole.
          yield* call('page.layout.activate', { panel: panels[0]?.id ?? '' })
          yield* seeVisible(page, `[data-wb-switch="${panels[0]?.id ?? ''}"][aria-selected="true"]`)
          assert.deepStrictEqual(yield* cutTabs(page), [], 'no tab is cut with the first panel shown')
          const shownInside = yield* Effect.promise(() =>
            page.locator('[data-wb-switcher] [role="tablist"]').evaluate(list => {
              const shown = list.querySelector('[aria-selected="true"]')?.getBoundingClientRect()
              const edge = list.getBoundingClientRect()
              return shown !== undefined && shown.left >= edge.left - 0.5 && shown.right <= edge.right + 0.5 && shown.top >= edge.top - 0.5
            }),
          )
          assert.isTrue(shownInside, 'the shown tab is in the strip')
          yield* paths.shoot(page, 'polish-r13/phone-strip-first-phone.png')
          assert.deepStrictEqual(pageErrors, [], 'the page reported no error')
        }).pipe(Effect.scoped),
      // Boots the dev server and Chromium, then opens seven panels on a phone.
      240_000,
    )

    it.effect(
      'the first-run card: the composer comes first in Tab order, and the card folds to one line once a thread exists',
      () =>
        Effect.gen(function* () {
          // A fresh home has no model: the scripted one connects it, which completes the card's required steps and hides it.
          const { paths, open, pageErrors } = yield* openSession(JSON.stringify([{ text: ['Noted.'] }]), { env: { NOTRECODE_SCRIPTED_MODEL: undefined } })
          yield* artifacts(paths)
          for (const viewport of [desktop, phone]) {
            const page = yield* open(viewport)
            yield* seeVisible(page, '#onboarding #onboarding-title', 30_000)
            const walk = yield* cardStopsBeforeComposer(page)
            assert.isTrue(walk.reached, `${viewport.name}: Tab reaches the composer`)
            assert.deepStrictEqual(walk.stops, [], `${viewport.name}: no first-run control comes before the composer`)
            if (viewport.name === 'desktop') {
              yield* paths.shoot(page, `polish-r13/first-run-card-${viewport.name}.png`)
              const { request } = yield* pairedTools(page, viewport)
              yield* request('threads.create', { title: 'First thread' })
            }
            yield* Effect.promise(() => page.reload())
            yield* seeVisible(page, '#onboarding[data-onboarding-collapsed]', 30_000)
            const height = yield* Effect.promise(() => page.locator('#onboarding').evaluate(card => card.getBoundingClientRect().height))
            assert.isAtMost(height, viewport.touch === true ? 76 : 64, `${viewport.name}: the card is one line once a thread exists (${height} px)`)
            yield* paths.shoot(page, `polish-r13/first-run-collapsed-${viewport.name}.png`)
            yield* Effect.promise(() => page.locator('#onboarding [data-onboarding-expand]').click())
            yield* seeVisible(page, '#onboarding #onboarding-essentials')
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [], 'the page reported no error')
        }).pipe(Effect.scoped),
      // Boots the dev server and Chromium, then walks two viewports.
      240_000,
    )

    it.effect(
      'a composer reference is reachable from the keyboard: an arrow picks it, Enter and Space open its card, Escape returns to the text',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const { paths, open, home, pageErrors } = yield* openSession(JSON.stringify([{ text: ['Noted.'] }]), { browserArgs: webmcpBrowser })
          yield* artifacts(paths)
          const skill = path.join(home, 'skills', 'release-notes')
          yield* fs.makeDirectory(skill, { recursive: true })
          yield* fs.writeFileString(path.join(skill, 'SKILL.md'), '---\nname: release-notes\ndescription: Write release notes by area.\n---\nGroup by area.\n')
          for (const viewport of [desktop, phone, desktopDark]) {
            const page = yield* open(viewport)
            const { request } = yield* pairedTools(page, viewport)
            const thread = Schema.decodeUnknownSync(Created)((yield* request('threads.create', { title: `Refs ${viewport.name}` })).body).id
            yield* Effect.promise(() => page.goto(`${new URL(page.url()).origin}/?thread=${thread}`))
            const field = '#message-draft'
            yield* Effect.promise(() => page.locator(field).waitFor({ timeout: 15_000 }))
            // The thread's stored draft lands after the field is drawn: type once it did, so it does not overwrite the words.
            yield* Effect.promise(() => page.locator(`[data-thread-panel="${thread}"] ${field}`).waitFor({ timeout: 15_000 }))
            yield* fill(page, field, 'use ')
            yield* Effect.promise(() => page.waitForFunction(selector => document.querySelector(selector)?.textContent === 'use ', field, { timeout: 10_000 }))
            yield* Effect.promise(() => page.locator(field).pressSequentially('@skill:release', { delay: 15 }))
            yield* Effect.promise(() =>
              page
                .locator('#mentions[aria-busy="false"] [data-mention="skill"][data-active="true"]', { hasText: 'release-notes' })
                .waitFor({ timeout: 15_000 }),
            )
            yield* press(page, field, 'Enter')
            yield* Effect.promise(() => page.locator('#mentions').waitFor({ state: 'detached', timeout: 10_000 }))
            yield* Effect.promise(() => page.locator(field).pressSequentially('now', { delay: 15 }))
            yield* seeVisible(page, `${field} [data-mention-chip="skill"][data-state="known"]`, 10_000)
            const drafted = yield* Effect.promise(() => composerValue(page.locator(field)))
            assert.strictEqual(drafted, 'use @skill:release-notes now')

            // Back over "now" and the space the pick wrote: the next arrow picks the reference instead of skipping it.
            for (let step = 0; step < 4; step += 1) yield* press(page, field, 'ArrowLeft')
            yield* press(page, field, 'ArrowLeft')
            yield* seeAttached(page, `${field} [data-picked] [data-mention-chip="skill"]`)
            yield* press(page, field, 'Enter')
            yield* seeText(page, '[data-part="mention-card"]', 'Write release notes by area.')
            assert.strictEqual(
              yield* Effect.promise(() => composerValue(page.locator(field))),
              drafted,
              'Enter on a reference opens its card, it sends nothing',
            )
            yield* paths.shoot(page, `polish-r13/composer-reference-card-${viewport.name}.png`)
            assert.deepStrictEqual(yield* lowContrast(page, '[data-part="mention-card"]'), [], `${viewport.name}: the card's text is readable`)
            yield* press(page, field, 'Escape')
            yield* Effect.promise(() => page.locator('[data-part="mention-card"]').waitFor({ state: 'detached', timeout: 5_000 }))
            yield* Effect.promise(() => page.locator(`${field} [data-picked]`).waitFor({ state: 'detached', timeout: 5_000 }))

            // Escape gave the caret back to the text, right after the reference.
            const caret = yield* Effect.promise(() =>
              page.locator(field).evaluate(node => ('selectionStart' in node && 'selectionEnd' in node ? [node.selectionStart, node.selectionEnd] : [])),
            )
            assert.deepStrictEqual(caret, ['use @skill:release-notes'.length, 'use @skill:release-notes'.length])
            // Space opens the card too.
            yield* press(page, field, 'ArrowLeft')
            yield* seeAttached(page, `${field} [data-picked] [data-mention-chip="skill"]`)
            yield* press(page, field, ' ')
            yield* seeText(page, '[data-part="mention-card"]', 'Write release notes by area.')
            yield* press(page, field, 'Escape')
            assert.strictEqual(yield* Effect.promise(() => composerValue(page.locator(field))), drafted)
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [], 'the page reported no error')
        }).pipe(Effect.scoped),
      // Boots the dev server and Chromium, then drives the composer at two viewports.
      240_000,
    )

    it.effect(
      'dark mode: every panel, Settings, the add-account dialog, the palette, the rail popovers and the notifications keep 4.5:1 text',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(JSON.stringify([{ text: ['Noted.'] }]), { browserArgs: webmcpBrowser })
          yield* artifacts(paths)
          const page = yield* open(desktopDark)
          const { call, request } = yield* pairedTools(page, desktopDark)
          const threadId = Schema.decodeUnknownSync(Created)((yield* request('threads.create', { title: 'Dark' })).body).id
          yield* request('messages.send', { thread: threadId, parts: [{ _tag: 'Text', text: 'One message, so thread views have a thread.' }] })
          const failures: Array<string> = []
          const check = (label: string, scope?: string) =>
            Effect.map(lowContrast(page, scope), low => {
              for (const finding of low) failures.push(`${label}: ${finding}`)
            })

          // Every panel kind, in the centre.
          for (const kind of stateOf(yield* call('page.state')).kinds) {
            const before = new Set(panelsOf(stateOf(yield* call('page.state'))).map(panel => panel.id))
            const params = kind.instanceKey === 'threadId' || kind.params.includes('threadId') ? { threadId } : {}
            const opened = yield* call('page.layout.open', { kind: kind.id, params })
            if (opened.isError) continue
            const panel = panelsOf(stateOf(opened)).find(candidate => candidate.kind === kind.id && !before.has(candidate.id))
            if (panel === undefined) continue
            yield* call('page.layout.activate', { panel: panel.id })
            if ((yield* drawn(page, panel.id)) === 'text') {
              yield* check(`panel ${kind.id}`, `[data-wb-body="${panel.id}"]`)
              for (const band of yield* stickyBands(page, `[data-wb-body="${panel.id}"]`)) failures.push(`panel ${kind.id}: ${band}`)
            }
            yield* call('page.layout.close', { panel: panel.id })
          }

          // The palette and its rows.
          yield* pressKey(page, `${modKey}+k`)
          yield* seeVisible(page, '#palette-input', 20_000)
          yield* fill(page, '#palette-input', 'open')
          yield* seeVisible(page, '#palette-list [role="option"] >> nth=0', 20_000)
          yield* check('palette', '#palette')
          yield* paths.shoot(page, 'polish-r13/dark-palette-desktop.png')
          yield* pressKey(page, 'Escape')

          // The rail's + popover, then the notifications popover.
          yield* Effect.promise(() => page.locator('[data-wb-rail-add="left"]').click())
          yield* seeVisible(page, '[data-wb-rail-add-popover="left"] [data-wb-rail-add-kind] >> nth=0', 30_000)
          yield* check('rail add popover', '[data-wb-rail-add-popover="left"]')
          yield* paths.shoot(page, 'polish-r13/dark-rail-add-desktop.png')
          yield* pressKey(page, 'Escape')
          yield* Effect.promise(() => page.locator('[data-rail-foot] #open-notifications').click())
          yield* seeVisible(page, '[data-inbox-popover]', 15_000)
          yield* check('notifications popover', '[data-inbox-popover]')
          yield* paths.shoot(page, 'polish-r13/dark-notifications-desktop.png')
          yield* pressKey(page, 'Escape')

          // Settings, section by section.
          yield* call('page.settings.open', {})
          const dialog = page.getByRole('dialog')
          yield* Effect.promise(() => dialog.getByRole('tab').first().waitFor({ timeout: 30_000 }))
          const tabs = dialog.getByRole('tab')
          const count = yield* Effect.promise(() => tabs.count())
          for (let index = 0; index < count; index += 1) {
            const tab = tabs.nth(index)
            if (!(yield* Effect.promise(() => tab.isVisible()))) continue
            const name = (yield* Effect.promise(() => tab.innerText())).trim()
            yield* Effect.promise(() => tab.click())
            yield* Effect.promise(() =>
              page
                .waitForFunction(() => document.querySelector('[role="dialog"] [aria-busy="true"]') === null, undefined, { timeout: 15_000 })
                .catch(() => undefined),
            )
            yield* check(`settings ${name}`, '[role="dialog"]')
            for (const band of yield* stickyBands(page, '[role="dialog"]')) failures.push(`settings ${name}: ${band}`)
          }
          yield* paths.shoot(page, 'polish-r13/dark-settings-desktop.png')
          yield* pressKey(page, 'Escape')

          // The add-account dialog.
          yield* pressKey(page, `${modKey}+k`)
          yield* fill(page, '#palette-input', 'Open AI accounts')
          yield* Effect.promise(() => page.locator('#palette-list [data-value="action:panel.open:ai-accounts"]').first().click())
          yield* seeVisible(page, '[data-ai-accounts-panel]', 30_000)
          yield* Effect.promise(() => page.locator('[data-add-account="head"]').first().click())
          yield* seeText(page, '[data-add-account-dialog] [data-add-step="choose"]', 'Choose a provider.')
          yield* check('add account', '[data-add-account-dialog]')
          yield* paths.shoot(page, 'polish-r13/dark-add-account-desktop.png')

          assert.deepStrictEqual(failures, [], 'every dark surface keeps its text readable')
          assert.deepStrictEqual(pageErrors, [], 'the page reported no error')
        }).pipe(Effect.scoped),
      // Justified: one dev process, every default panel kind opened and read in turn, then Settings section by section.
      600_000,
    )
  })
})
