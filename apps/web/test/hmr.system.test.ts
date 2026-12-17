import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Clock, Effect, FileSystem } from 'effect'
import { composerValue, fill, openSession, platform, press, seeText, seeVisible } from '@notrecode/web-testing'

/**
 * Hot reload with state kept by default in dev (`apps/web/src/vite-hot.ts`): no devtools flag is set, and editing a
 * component redraws the mounted instance in place, edit after edit. The page keeps the thread it selected, the draft in
 * the composer, the open menu, the scrolled element, a value on the window and the island's own model; nothing navigates.
 * The dev swap time (file write to drawn line) is printed for the change's measurement, not asserted: speed claims live
 * in `verification/bench`.
 */
declare global {
  interface Window {
    /** Set before the edit, read after: a full reload starts a new page and the marker is gone. */
    __hmrMarker?: number
  }
}

const fixture = `${import.meta.dirname}/fixtures/hmr-island.ts`

/** The line the test appends to the island's source, and the text the page must then draw. */
const appended = "\n// The HMR edit: this island draws one more line without the page reloading.\nlines.push('edited without a reload')\n"
const edited = 'edited without a reload'
/** The second edit, appended after the first: a swap that keeps state must keep it for the second edit too. */
const appendedAgain =
  "\n// The second HMR edit: the swap happened once already, and this island still keeps its instance.\nlines.push('edited twice without a reload')\n"
const editedAgain = 'edited twice without a reload'

/** The island's tap count, as it draws it: the model the swap keeps. */
const taps = (page: Page) => Effect.promise(() => page.locator('#hmr-island [data-hmr-island]').getAttribute('data-hmr-island'))

/** The island's drawn text, once it holds `text`. */
const seeDrawn = (page: Page, text: string) =>
  Effect.promise(() => page.locator('[data-hmr-lines]', { hasText: text }).waitFor({ state: 'visible', timeout: 20_000 }))

/** The island's scroll offset: what the swap must keep when the DOM stays mounted. */
const scrollOf = (page: Page) => Effect.promise(() => page.locator('[data-hmr-scroll]').evaluate(element => element.scrollTop))

const printSwapTime = (label: string, ms: number) =>
  Effect.sync(() => {
    process.stdout.write(`[hmr] ${label}: ${ms} ms\n`)
  })

describe('hot reload keeps the page’s state', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'edits a mounted island and redraws it in place, without a reload',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const source = yield* fs.readFileString(fixture)
          // A test that fails mid-run must still leave the repository as it found it.
          yield* Effect.addFinalizer(() => fs.writeFileString(fixture, source).pipe(Effect.orDie))

          const { open, pageErrors } = yield* openSession(JSON.stringify([{ text: ['Done.'] }]))
          const page = yield* open({ name: 'desktop', width: 1280, height: 800 })

          // A thread to come back to: sending the message opens it, and its draft is what the edit must keep.
          yield* seeVisible(page, '#message-draft')
          yield* fill(page, '#message-draft', 'Which thread is open?')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeText(page, '#messages', 'Done.')
          // Every navigation of the top page from here on: a full reload is one, a hot swap is none.
          const navigations: Array<string> = []
          page.on('framenavigated', frame => {
            if (frame === page.mainFrame()) navigations.push(frame.url())
          })
          yield* fill(page, '#message-draft', 'keep this draft')
          // Where the page is: a reload lands on the same place with fresh state, so the URL alone proves nothing; the
          // marker, the draft and the taps do. It still must not change.
          const url = page.url()

          // The island, mounted as the shell mounts one. The page's own imports are bare specifiers Vite rewrites, so
          // the start call goes through a module the dev server serves.
          yield* Effect.promise(() => page.addScriptTag({ type: 'module', content: "import('/test/fixtures/hmr-island.ts').then(module => module.start())" }))
          yield* seeVisible(page, '[data-hmr-island="0"]')
          yield* Effect.promise(() => page.getByRole('button', { name: 'tap', exact: true }).click())
          yield* Effect.promise(() => page.getByRole('button', { name: 'tap', exact: true }).click())
          yield* seeVisible(page, '[data-hmr-island="2"]')
          yield* Effect.promise(() => page.getByRole('button', { name: 'menu', exact: true }).click())
          yield* seeVisible(page, '[data-hmr-menu]')
          yield* Effect.promise(() => page.locator('[data-hmr-scroll]').evaluate(element => void (element.scrollTop = 120)))
          yield* Effect.promise(() =>
            page.evaluate(() => {
              window.__hmrMarker = 1
            }),
          )

          // The edit: one appended line, which the island draws as a second line.
          let started = yield* Clock.currentTimeMillis
          yield* fs.writeFileString(fixture, source + appended)
          yield* seeDrawn(page, edited)
          yield* printSwapTime('dev swap 1 (write to drawn line)', (yield* Clock.currentTimeMillis) - started)

          assert.strictEqual(yield* Effect.promise(() => page.evaluate(() => window.__hmrMarker)), 1, 'the window kept its marker')
          assert.strictEqual(yield* Effect.promise(() => page.locator('[data-hmr-menu]').count()), 1, 'the open menu stayed open')
          assert.strictEqual(yield* scrollOf(page), 120, 'the scrolled element kept its offset')
          assert.strictEqual(yield* Effect.promise(() => composerValue(page.locator('#message-draft'))), 'keep this draft', 'the composer kept its draft')
          assert.strictEqual(yield* taps(page), '2', 'the island kept its model')
          assert.strictEqual(
            yield* Effect.promise(() => page.locator('[data-hmr-lines]').getAttribute('data-hmr-lines')),
            '2',
            'the page ran the edited source: two lines',
          )
          assert.deepStrictEqual(navigations, [], 'nothing navigated: the update was a hot swap')
          assert.strictEqual(yield* Effect.promise(() => page.locator('#thread-view').count()), 1, 'the thread stayed open')

          // The second edit, on the instance the first swap kept: a swap that dropped the mounted island would draw the
          // new line on a fresh one, with its taps back at 0.
          yield* Effect.promise(() => page.getByRole('button', { name: 'tap', exact: true }).click())
          yield* seeVisible(page, '[data-hmr-island="3"]')
          started = yield* Clock.currentTimeMillis
          yield* fs.writeFileString(fixture, source + appended + appendedAgain)
          yield* seeDrawn(page, editedAgain)
          yield* printSwapTime('dev swap 2 (write to drawn line)', (yield* Clock.currentTimeMillis) - started)

          assert.strictEqual(
            yield* Effect.promise(() => page.locator('[data-hmr-lines]').getAttribute('data-hmr-lines')),
            '3',
            'the page ran the twice-edited source: three lines',
          )
          assert.strictEqual(yield* taps(page), '3', 'the island kept the tap the first swap’s model allowed')
          assert.strictEqual(yield* Effect.promise(() => page.evaluate(() => window.__hmrMarker)), 1, 'the window kept its marker')
          assert.strictEqual(yield* Effect.promise(() => page.locator('[data-hmr-menu]').count()), 1, 'the open menu stayed open')
          assert.strictEqual(yield* scrollOf(page), 120, 'the scrolled element kept its offset')
          assert.strictEqual(yield* Effect.promise(() => composerValue(page.locator('#message-draft'))), 'keep this draft', 'the composer kept its draft')
          assert.strictEqual(yield* Effect.sync(() => page.url()), url, 'the page kept its URL')
          assert.deepStrictEqual(navigations, [], 'neither edit navigated: both were hot swaps')
          assert.deepStrictEqual(pageErrors, [], 'the page reported no error')
        }).pipe(Effect.scoped),
      // The dev server boots, a scripted turn answers, and the edit round-trips through Vite's watcher: three real
      // processes, a file edit and six system files sharing the machine, so the budget is not the 10 s of an in-process
      // test. The edit's own wait above is the tighter one, so a full reload fails on the missing line before this does.
      { timeout: 90_000 },
    )
  })
})
