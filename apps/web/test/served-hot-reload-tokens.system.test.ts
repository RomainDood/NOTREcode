import { assert, describe, it } from '@effect/vitest'
import { chromium } from '@playwright/test'
import { Effect } from 'effect'
import { checkoutFile, composer, designTokens, eventually, seen, servedHome, hotLayerTimeout, webBuildLayer } from './served-hot-reload-harness.ts'

/** A design token edited under `--hot` repaints the open page through a takeover (plans/work/true-hmr.md; the shared harness and its checkout lock: `served-hot-reload-harness.ts`). */
describe('notre serve --hot: a design token edit repaints the open page', () => {
  it.layer(webBuildLayer, { excludeTestServices: true, timeout: hotLayerTimeout })(it => {
    // Breaker findings P2 (round 1) and R3 (round 2), plans/work/true-hmr.md: a design token is core code (every view's
    // chunk imports its module), so an edit hands the server over through S5. The successor serves the new stylesheet, but
    // the shell hash moved too (the tokens chunk is shared), so the swap refused and the open page kept its old `<link>`:
    // the body stayed the old colour while the bar only said "Update ready / Reload to update". The stylesheet is not module
    // state: it now swaps in place even when the JS cannot, so the tokens and rules the person sees update without a
    // reload, and a bar after a reconnect says the server restarted rather than offering a plain update.
    it.effect(
      'a design token edit under --hot hands the server over and repaints the open page in place, saying that it restarted',
      () =>
        Effect.gen(function* () {
          const tokens = yield* checkoutFile(designTokens)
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
          const page = yield* Effect.promise(() => browser.newPage({ viewport: { width: 1280, height: 800 } }))
          let loads = 0
          yield* Effect.promise(() => page.goto(served.serve.url))
          yield* seen(composer(page), 'the composer')
          yield* seen(page.getByText('All threads').first(), 'the thread list')
          page.on('load', () => (loads += 1))
          const background = () => Effect.promise(() => page.evaluate(() => getComputedStyle(document.body).backgroundColor))
          const stylesheet = () => Effect.promise(() => page.evaluate(() => document.querySelector('link[rel="stylesheet"]')?.getAttribute('href') ?? null))
          assert.strictEqual(yield* background(), 'rgb(254, 252, 250)', 'the page starts on the palette this checkout ships')
          const before = yield* stylesheet()

          // The edit alone: design tokens are core code, so --hot hands the address to a server on the new code (S5).
          yield* tokens.write(tokens.original.replace("'$tone-0': '#fefcfa'", "'$tone-0': '#fff200'"))
          yield* eventually(
            Effect.map(served.recordedPid, pid => pid !== served.serve.pid),
            '120 seconds',
            served.failure('the token edit to hand the server over'),
          )
          // The successor rebuilds the web UI; its stylesheet reaches the page that is still open, on its own link.
          yield* eventually(
            Effect.map(background(), colour => colour === 'rgb(255, 242, 0)'),
            '240 seconds',
            served.failure('the new stylesheet to reach the open page'),
          )
          assert.strictEqual(loads, 0, 'the page did not reload to get the new colour')
          assert.notStrictEqual(yield* stylesheet(), before, "the page links the new build's stylesheet")

          // The new shell still needs a reload, and the bar says why: the server restarted on it.
          const notice = page.locator('#connection-notice[data-status="update"]')
          yield* eventually(
            Effect.promise(() => notice.count().then(count => count > 0)),
            '60 seconds',
            served.failure('the bar to offer the reload the new shell needs'),
          )
          assert.match(yield* Effect.promise(() => notice.innerText()), /Server updated/u, 'the prompt says the server restarted, not a plain "Update ready"')
          // The reload the bar offers brings the same colour from the build the successor serves.
          // The old page's composer stays visible until the reload commits: wait for the new page's load before reading it.
          yield* Effect.promise(() => Promise.all([page.waitForEvent('load'), page.locator('#connection-notice [data-connection-retry]').click()]))
          yield* seen(composer(page), 'the composer after the reload')
          assert.strictEqual(yield* background(), 'rgb(255, 242, 0)', 'the reloaded page runs the new build')
          assert.strictEqual(loads, 1, "the bar's reload was the only reload")
        }).pipe(Effect.scoped),
      // Two servers from source (the successor boots on the edit), its web build and one browser.
      600_000,
    )
  })
})
