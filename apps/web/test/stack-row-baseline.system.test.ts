import { assert, describe, it } from '@effect/vitest'
import { stackCard, stackIcons, stackRow, stackText, textShimmer } from '@notrecode/web-plugin/stack-card'
import { Effect } from 'effect'
import { openSession, platform, type Viewport } from '@notrecode/web-testing'

/**
 * Owner round 38 item 10 (r38-img12): the Working row's bold label, its mono tool line, its timer and Open in Runs sat
 * at four heights, because the row centred boxes of three type sizes and two faces. A row of the stack (Working, a
 * process, a subagent) sets its words on one baseline. The row is the stack's own parts (`stackRow`), drawn in the dev
 * page so the real stylesheet and fonts lay it out; each word's baseline is read from a zero-height inline box inside it.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const row = `
  <div class="${stackCard} ${stackRow.card}" style="position:fixed;left:50%;top:260px;transform:translateX(-50%);width:min(720px, calc(100% - 32px));z-index:9999">
  <div id="baseline-row" class="${stackRow.line}">
    <button type="button" class="${stackRow.toggle}"><span class="${stackIcons.chevron}"></span></button>
    <span data-word class="${stackRow.word}"><span class="${textShimmer}" data-shimmer>Working</span></span>
    <span data-word class="${stackRow.detail} ${stackText}">Fs write path notes.txt · content hello</span>
    <span data-word class="${stackRow.duration}">1.6s</span>
    <button type="button" class="${stackRow.open}"><span data-word class="${stackRow.openWords}">Open in Runs</span><span class="${stackIcons.external}"></span></button>
  </div>
  </div>`

describe('web: a row of the composer stack', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'sets its label, its tool line, its timer and Open in Runs on one baseline',
      () =>
        Effect.gen(function* () {
          const { open, paths } = yield* openSession('[]')
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* Effect.promise(() => page.locator('#message-draft').waitFor({ state: 'visible', timeout: 30_000 }))
            const baselines = yield* Effect.promise(() =>
              page.evaluate(markup => {
                document.body.insertAdjacentHTML('beforeend', markup)
                const words = Array.from(document.querySelectorAll<HTMLElement>('#baseline-row [data-word]'))
                const middle = (element: Element | null) => {
                  const box = element?.getBoundingClientRect()
                  return box === undefined ? Number.NaN : box.top + box.height / 2
                }
                return {
                  fold: middle(document.querySelector('#baseline-row button')),
                  words: words
                    .filter(word => word.getBoundingClientRect().width > 1)
                    .map(word => {
                      const probe = document.createElement('span')
                      probe.style.cssText = 'display:inline-block;width:0;height:0;vertical-align:baseline'
                      word.append(probe)
                      return { text: word.textContent ?? '', baseline: probe.getBoundingClientRect().top, middle: middle(word) }
                    }),
                }
              }, row),
            )
            const words = baselines.words
            assert.isAtLeast(words.length, 3, `${viewport.name}: the label, the tool line and the timer are drawn`)
            const first = words[0]?.baseline ?? 0
            const off = words.filter(word => Math.abs(word.baseline - first) > 0.5).map(word => `${word.text} ${word.baseline - first}px`)
            assert.deepStrictEqual(off, [], `${viewport.name}: every word sits on the label's baseline`)
            // The words still sit in the middle of the row, beside the fold.
            assert.isAtMost(Math.abs((words[0]?.middle ?? 0) - baselines.fold), 2, `${viewport.name}: the label is level with the fold`)
            yield* paths.shoot(page, `${viewport.name}-stack-row-baseline.png`)
            yield* Effect.promise(() => page.close())
          }
        }).pipe(Effect.scoped),
      // Justified: one dev process and Chromium at two viewports.
      90_000,
    )
  })
})
