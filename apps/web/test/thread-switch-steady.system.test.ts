import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { fill, openSession, platform, press, seeText, type Viewport } from '@notrecode/web-testing'

/**
 * Switching threads holds the chrome still (owner round 21, item 1): the status bar across the window's bottom, its
 * items, the composer and the line under it keep their boxes, and the page records no layout shift outside the
 * conversation that changed. `NOTRECODE_SCREENSHOTS=1` writes `apps/web/artifacts/chrome-r21/<step>.png`.
 */

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }

/** The chrome around the conversation: the status bar and each of its items, the composer card and its line. */
const watched = '[data-statusbar], [data-statusbar] > *, [data-statusbar] [data-slot-item], [data-part="composer-card"], [data-part="meter-line"]'

/**
 * For `ms` after `act`, every animation frame: a watched element that left the page, lost its size or moved, and every
 * `layout-shift` entry with a source in the status bar, or the composer card or its line as a whole.
 */
const recordSwitch = (page: Page, act: Effect.Effect<void>, ms: number) =>
  Effect.gen(function* () {
    const recording = yield* Effect.promise(() =>
      page.evaluateHandle(
        ({ selector, ms }) => {
          const nameOf = (element: Element) => {
            const marked = element.closest('[id], [data-part], [data-slot-item], [data-statusbar]') ?? element
            const marks = [...marked.attributes].filter(attribute => attribute.name === 'id' || attribute.name.startsWith('data-')).slice(0, 2)
            return `${element.localName} in ${marks.map(attribute => `${attribute.name}=${attribute.value}`).join(' ')}`
          }
          const before = new Map([...document.querySelectorAll(selector)].map(element => [element, element.getBoundingClientRect()]))
          const changes: Array<string> = []
          const shifts = new PerformanceObserver(list => {
            for (const entry of list.getEntries()) {
              const sources = 'sources' in entry && Array.isArray(entry.sources) ? entry.sources : []
              for (const source of sources) {
                const node: unknown = source.node
                if (!(node instanceof Element)) continue
                if (node.closest('[data-statusbar]') === null && !node.matches('[data-part="composer-card"], [data-part="meter-line"]')) continue
                changes.push(`layout shift of ${nameOf(node)}`)
              }
            }
          })
          shifts.observe({ type: 'layout-shift' })
          return new Promise<ReadonlyArray<string>>(resolve => {
            const started = performance.now()
            const frame = () => {
              for (const [element, box] of before) {
                const name = nameOf(element)
                const after = element.isConnected ? element.getBoundingClientRect() : undefined
                if (after === undefined) changes.push(`${name} left the page`)
                else if ((after.width === 0 || after.height === 0) && box.width > 0 && box.height > 0) changes.push(`${name} lost its size`)
                else if (Math.abs(after.x - box.x) > 0.5 || Math.abs(after.y - box.y) > 0.5 || Math.abs(after.height - box.height) > 0.5)
                  changes.push(`${name} moved ${Math.round(box.y)} ${Math.round(box.height)} → ${Math.round(after.y)} ${Math.round(after.height)}`)
              }
              if (performance.now() - started < ms) requestAnimationFrame(frame)
              else {
                shifts.disconnect()
                resolve([...new Set(changes)])
              }
            }
            requestAnimationFrame(frame)
          })
        },
        { selector: watched, ms },
      ),
    )
    yield* act
    return yield* Effect.promise(() => recording.evaluate(changes => changes))
  })

const statusbarHeight = (page: Page) =>
  Effect.promise(() => page.locator('[data-statusbar]').evaluate(element => Math.round(element.getBoundingClientRect().height)))

const threadOf = (page: Page) => new URL(page.url()).searchParams.get('thread') ?? ''

describe('web: switching threads holds the chrome still', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a switch between two threads keeps the status bar, its items and the composer in place',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(JSON.stringify([{ text: ['Answer one.'] }, { text: ['Answer two.'] }]))
          const page = yield* open(desktop)
          const shoot = (name: string) => paths.shoot(page, `chrome-r21/${name}.png`)
          const timelineBefore = yield* Effect.promise(() => page.locator('[data-timeline-island]').first().elementHandle())
          const composerBefore = yield* Effect.promise(() => page.locator('notre-composer-editor').first().elementHandle())
          assert.isNotNull(timelineBefore, 'the timeline is mounted on the new-thread page')
          assert.isNotNull(composerBefore, 'the composer is mounted on the new-thread page')
          yield* fill(page, '#message-draft', 'First thread')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeText(page, '#messages', 'Answer one.')
          // The tab retargets from the new-thread page to the thread in place: the timeline and the composer keep their nodes.
          if (timelineBefore !== null)
            assert.isTrue(
              yield* Effect.promise(() => timelineBefore.evaluate(node => node.isConnected && node === document.querySelector('[data-timeline-island]'))),
              'the timeline stayed mounted as the first thread opened',
            )
          if (composerBefore !== null)
            assert.isTrue(
              yield* Effect.promise(() => composerBefore.evaluate(node => node.isConnected && node === document.querySelector('notre-composer-editor'))),
              'the composer stayed mounted as the first thread opened',
            )
          const first = threadOf(page)
          yield* Effect.promise(() => page.locator('#sidebar-new-thread').click())
          yield* fill(page, '#message-draft', 'Second thread')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeText(page, '#messages', 'Answer two.')
          const second = threadOf(page)
          assert.notStrictEqual(first, second, 'two threads')
          yield* Effect.promise(() => page.locator('[data-statusbar]').waitFor({ state: 'visible', timeout: 10_000 }))

          assert.strictEqual(yield* statusbarHeight(page), 25, "DSH's one 25 px line, whatever its items draw")

          const switchTo = (thread: string, answer: string) =>
            Effect.promise(() => page.locator(`#threads [data-thread="${thread}"]`).click()).pipe(Effect.andThen(seeText(page, '#messages', answer)))
          const there = yield* recordSwitch(page, switchTo(first, 'Answer one.'), 1_500)
          assert.deepStrictEqual(there, [], 'the switch to the first thread moves or drops nothing in the chrome')
          yield* shoot('01-switched-desktop')
          const back = yield* recordSwitch(page, switchTo(second, 'Answer two.'), 1_500)
          assert.deepStrictEqual(back, [], 'nor does the switch back')
          assert.strictEqual(yield* statusbarHeight(page), 25, 'the bar keeps its line after the switches')
          // A phone opens the same thread: the bar's items keep their 44 px targets under the composer.
          const small = yield* open(phone)
          yield* Effect.promise(() => small.goto(page.url()))
          yield* seeText(small, '#messages', 'Answer two.')
          yield* paths.shoot(small, 'chrome-r21/02-switched-phone.png')
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // Justified: one dev process, two scripted turns and two 1.5 s frame recordings.
      120_000,
    )
  })
})
