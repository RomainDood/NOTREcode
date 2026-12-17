import { assert, describe, it } from '@effect/vitest'
import { chromium } from '@playwright/test'
import { Effect } from 'effect'
import {
  agentsPanels,
  agentsView,
  checkoutFile,
  composer,
  eventually,
  palette,
  seen,
  servedHome,
  hotLayerTimeout,
  webBuildLayer,
} from './served-hot-reload-harness.ts'

/** A view swapped under `--hot` keeps each panel's state (plans/work/true-hmr.md; the shared harness and its checkout lock: `served-hot-reload-harness.ts`). */
describe('notre serve --hot: a view swap keeps each panel’s state', () => {
  it.layer(webBuildLayer, { excludeTestServices: true, timeout: hotLayerTimeout })(it => {
    // Page-side finding P1 (plans/work/true-hmr.md): a swapped view started from init, so an open menu closed and two
    // Agents panels both went back to the list.
    it.effect(
      'a view swapped under --hot keeps each panel’s state: an open menu stays open, two Agents panels keep their own, scroll stays, a changed Model starts over and says so',
      () =>
        Effect.gen(function* () {
          const view = yield* checkoutFile(agentsView)
          const served = yield* servedHome({ args: ['--hot'], ownWebBuild: true })
          yield* eventually(
            Effect.map(served.serve.stderr, text => text.includes('web build ready')),
            '240 seconds',
            served.failure('the first web build of --hot'),
          )
          const browser = yield* Effect.acquireRelease(
            Effect.promise(() => chromium.launch()),
            instance => Effect.promise(() => instance.close()),
          )
          const page = yield* Effect.promise(() => browser.newPage({ viewport: { width: 1280, height: 600 } }))
          yield* Effect.promise(() => page.goto(served.serve.url))
          yield* seen(composer(page), 'the composer')

          // Two Agents panels: the first shows an agent, the copy its list with a row's menu open.
          yield* palette(page, { query: 'Open Agents', row: '[role="option"][data-value="action:panel.open:agents"]' })
          yield* seen(page.locator('#agents-panel [data-agent-row]').first(), 'the Agents panel')
          const [first = ''] = yield* agentsPanels(page)
          yield* Effect.promise(() => page.locator(`[data-wb-body="${first}"] [data-agent-row] button`).first().click({ timeout: 60_000 }))
          yield* seen(page.locator(`[data-wb-body="${first}"] #agents-panel[data-agents-view="detail"]`), 'the first panel showing an agent')
          yield* palette(page, { query: 'Open another in a tab', row: '[role="option"]:has-text("Open another in a tab")' })
          yield* eventually(
            Effect.map(agentsPanels(page), panels => panels.some(panel => panel !== first)),
            '30 seconds',
            Effect.succeed('a second Agents panel'),
          )
          const second = (yield* agentsPanels(page)).find(panel => panel !== first) ?? ''
          yield* Effect.promise(() => page.locator(`[data-wb-body="${second}"] [data-agent-menu]`).first().click({ timeout: 60_000 }))
          // Every row holds its menu; only the open one shows its entries.
          const menuItem = page.locator('[data-agent-menu-action="duplicate"]:visible')
          yield* seen(menuItem, 'the row menu open in the second panel')
          let loads = 0
          page.on('load', () => (loads += 1))

          // A cosmetic edit: the same Model, so every panel keeps its own.
          yield* view.write(view.original.replace("children('Agents'),", "children('Agents, swapped'),"))
          yield* seen(page.locator(`[data-wb-body="${second}"] #agents-panel`).getByText('Agents, swapped'), 'the second panel from the rebuilt view')
          assert.isTrue(yield* Effect.promise(() => menuItem.isVisible()), 'the open menu stayed open across the swap')
          assert.strictEqual(
            yield* Effect.promise(() => page.locator(`[data-wb-body="${second}"] #agents-panel`).getAttribute('data-agents-view')),
            'list',
            'the second panel still shows its list',
          )
          yield* Effect.promise(() => page.keyboard.press('Escape'))
          yield* Effect.promise(() => page.locator(`#wb-tab-${first}`).click())
          yield* seen(page.locator(`[data-wb-body="${first}"] #agents-panel`).getByText('Agents, swapped'), 'the first panel from the rebuilt view')
          yield* seen(page.locator(`[data-wb-body="${first}"] #agents-panel[data-agents-view="detail"]`), 'the first panel still showing its agent')
          assert.strictEqual(yield* Effect.promise(() => page.locator('[data-wb-restarted]').count()), 0, 'nothing started over')

          // A scrolled detail pane keeps its offset across a swapped view; the short viewport makes the form overflow.
          const detail = page.locator(`[data-wb-body="${first}"] [role="region"][aria-label="Agent detail"]`)
          const scrolled = yield* Effect.promise(() =>
            detail.evaluate(element => {
              element.scrollTop = 120
              return element.scrollTop
            }),
          )
          assert.isAbove(scrolled, 0, 'the agent detail scrolls before the edit')
          yield* view.write(view.original.replace("children('Agents'),", "children('Agents, scrolled'),"))
          yield* seen(page.locator(`[data-wb-body="${first}"] #agents-panel`).getByText('Agents, scrolled'), 'the first panel from the rebuilt scrolled view')
          yield* eventually(
            Effect.promise(() => detail.evaluate(element => element.scrollTop === 120)),
            '30 seconds',
            served.failure('the swapped detail to keep its scroll offset'),
          )
          assert.strictEqual(yield* Effect.promise(() => page.locator('[data-wb-restarted]').count()), 0, 'nothing started over')

          // A field added to the Model: the state the page holds no longer decodes, so the view starts over and says so.
          yield* view.write(
            view.original
              .replace("children('Agents'),", "children('Agents, reshaped'),")
              .replace('  error: Schema.String,\n})\ntype AgentsModel', '  error: Schema.String,\n  shapeProbe: Schema.String,\n})\ntype AgentsModel')
              .replace("      error: '',\n    }).run(LoadDirectory", "      error: '',\n      shapeProbe: '',\n    }).run(LoadDirectory"),
          )
          yield* seen(page.locator(`[data-wb-body="${first}"] #agents-panel`).getByText('Agents, reshaped'), 'the first panel from the reshaped view')
          yield* seen(page.locator(`[data-wb-body="${first}"] #agents-panel[data-agents-view="list"]`), 'the first panel back on its list')
          const notice = page.locator(`[data-wb-body="${first}"] [data-wb-restarted]`)
          yield* seen(notice, 'the notice that the view started over')
          assert.include(yield* Effect.promise(() => notice.innerText()), 'Agents was updated and started over')
          assert.strictEqual(loads, 0, 'the page did not reload')
        }).pipe(Effect.scoped),
      // The --hot server's first full web build, three rebuilds and one browser.
      420_000,
    )
  })
})
