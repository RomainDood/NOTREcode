import { assert, describe, it } from '@effect/vitest'
import { chromium } from '@playwright/test'
import { Effect } from 'effect'
import { checkoutFile, composer, eventually, seen, servedHome, threadListView, hotLayerTimeout, webBuildLayer } from './served-hot-reload-harness.ts'

/** Ten web view swaps keep the page's preload links, listeners and chunk heap bounded (plans/work/true-hmr.md; the shared harness and its checkout lock: `served-hot-reload-harness.ts`). */
describe('notre serve --hot: repeated web view swaps stay bounded', () => {
  it.layer(webBuildLayer, { excludeTestServices: true, timeout: hotLayerTimeout })(it => {
    // Breaker finding P3 (plans/work/true-hmr.md): every web view swap left one more `<link rel=modulepreload>` in the
    // head (30 swaps: 204 → 235 links, +1 per swap; ten swaps show it as +9): Vite's preload helper links each new chunk and nothing ever removes
    // an older build's hint. The old view's listeners are not leaked (the registry unmounts it); the chunk heap a swap keeps
    // is what a browser never unloads for an ES module: measured 0.55 MB per swap on this view (its own 61 KB chunk and
    // the 43 KB table chunk, imported afresh per build), so the stated bound is 0.6 MB per swap. A reload reclaims it.
    it.effect(
      'ten web view swaps keep the preload links and listeners flat, and the chunk heap within its stated bound',
      () =>
        Effect.gen(function* () {
          const view = yield* checkoutFile(threadListView)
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
          const session = yield* Effect.promise(() => page.context().newCDPSession(page))
          // `Runtime.getHeapUsage` is the JS heap, after a collection so one swap's garbage is not read as growth.
          const measure = Effect.promise(async () => {
            const objectId = async (expression: string) => {
              const evaluated = await session.send('Runtime.evaluate', { expression, returnByValue: false })
              if (evaluated.result.objectId === undefined) throw new Error(`no object for ${expression}`)
              return evaluated.result.objectId
            }
            const listeners = async (expression: string) =>
              (await session.send('DOMDebugger.getEventListeners', { objectId: await objectId(expression) })).listeners.length
            await session.send('HeapProfiler.collectGarbage')
            const heap = await session.send('Runtime.getHeapUsage')
            return {
              links: await page.evaluate(() => document.querySelectorAll('link[rel=modulepreload]').length),
              elements: await page.evaluate(() => document.querySelectorAll('*').length),
              listeners: (await listeners('window')) + (await listeners('document')),
              heapMb: heap.usedSize / 1_048_576,
            }
          })
          const swaps = 10
          let first = { links: 0, elements: 0, listeners: 0, heapMb: 0 }
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each swap waits for the rebuild before the next save
          for (let index = 1; index <= swaps; index++) {
            yield* view.write(view.original.replaceAll("'All threads'", `'All threads ${index}'`))
            yield* seen(page.getByText(`All threads ${index}`).first(), `the thread list of swap ${index}`)
            if (index === 1) first = yield* measure
          }
          const last = yield* measure
          assert.strictEqual(last.links, first.links, "the preload links stay flat: the old build's hints are released on the swap")
          assert.strictEqual(last.listeners, first.listeners, 'the listeners stay flat: the old view is unmounted with its handlers')
          assert.isAtMost(last.elements - first.elements, 5, 'the drawn elements stay flat apart from a lazy view')
          assert.isAtMost(
            last.heapMb - first.heapMb,
            (swaps - 1) * 0.6 + 2,
            `the chunk heap stays within 0.6 MB per swap + 2 MB (measured ${first.heapMb.toFixed(1)} → ${last.heapMb.toFixed(1)} MB)`,
          )
          assert.strictEqual(loads, 0, 'the page never reloaded')
          assert.strictEqual(yield* Effect.promise(() => page.locator('#connection-notice[data-status="update"]').count()), 0, 'no Reload to update prompt')
        }).pipe(Effect.scoped),
      // The --hot server's first full web build and ten rebuilds (~30 s each on emi), each waited on before the next save.
      600_000,
    )
  })
})
