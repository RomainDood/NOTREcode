import { assert, describe, it } from '@effect/vitest'
import { chromium } from '@playwright/test'
import { Clock, Effect, Schema } from 'effect'
import {
  HealthEntries,
  checkoutFile,
  composer,
  eventually,
  seen,
  servedHome,
  threadListView,
  hotLayerTimeout,
  webBuildLayer,
} from './served-hot-reload-harness.ts'

/** A web view edited under `--hot` swaps into the open page, and a broken one is reported (plans/work/true-hmr.md; the shared harness and its checkout lock: `served-hot-reload-harness.ts`). */
describe('notre serve --hot: a web view edit swaps into the open page', () => {
  it.layer(webBuildLayer, { excludeTestServices: true, timeout: hotLayerTimeout })(it => {
    it.effect(
      'a web view edited under --hot swaps into the open page: no reload, the draft, the window and the socket kept, no server reload',
      () =>
        Effect.gen(function* () {
          const view = yield* checkoutFile(threadListView)
          const served = yield* servedHome({ args: ['--hot'], ownWebBuild: true })
          // The server's own build first: the page boots on what the watcher serves, so only the edit can differ.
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
          const sockets: Array<{ readonly url: string; closed: boolean }> = []
          page.on('websocket', socket => {
            const entry = { url: socket.url(), closed: false }
            sockets.push(entry)
            socket.on('close', () => (entry.closed = true))
          })
          yield* Effect.promise(() => page.goto(served.serve.url))
          yield* seen(composer(page), 'the composer')
          yield* seen(page.getByText('All threads').first(), 'the thread list')
          const draft = 'a draft typed before the view edit'
          yield* Effect.promise(() => composer(page).fill(draft))
          yield* Effect.promise(() => page.evaluate(() => void (globalThis.window.__hotMarker = 1)))
          let loads = 0
          page.on('load', () => (loads += 1))
          const openBeforeEdit = sockets.filter(socket => !socket.closed)
          const builds = (yield* served.serve.stderr).split('web build ready').length

          const started = yield* Clock.currentTimeMillis
          yield* view.write(view.original.replaceAll("'All threads'", "'Every thread'"))
          yield* seen(page.getByText('Every thread').first(), 'the thread list from the rebuilt view')
          const elapsed = (yield* Clock.currentTimeMillis) - started
          yield* Effect.sync(() => {
            process.stdout.write(`[hmr] --hot view swap (write to rebuilt view drawn): ${elapsed} ms\n`)
          })

          assert.strictEqual(loads, 0, 'the page did not reload')
          assert.strictEqual(yield* Effect.promise(() => page.evaluate(() => globalThis.window.__hotMarker)), 1, 'the window kept its state')
          assert.include(yield* Effect.promise(() => composer(page).innerText()), draft, 'the draft is kept')
          assert.strictEqual(yield* Effect.promise(() => page.locator('#connection-notice[data-status="update"]').count()), 0, 'no Reload to update prompt')
          assert.isTrue(
            openBeforeEdit.some(socket => !socket.closed),
            `the page kept a connection it held before the edit: ${JSON.stringify(sockets)}`,
          )
          const stderr = yield* served.serve.stderr
          assert.isAbove(stderr.split('web build ready').length, builds, 'the watcher rebuilt the web UI')
          assert.notInclude(stderr, 'hot: reloaded @notrecode/threads', 'a view the server never imports reloads no server code')
        }).pipe(Effect.scoped),
      // The --hot server's first full web build, one rebuild and one browser.
      420_000,
    )

    // Page-side finding P4 (plans/work/true-hmr.md): a web syntax error logged only "web build failed", with no file or
    // line, and nothing reached the person outside the server's terminal.
    it.effect(
      'a web view saved with a syntax error is reported with its file and line in health.list; the fix answers it',
      () =>
        Effect.gen(function* () {
          const view = yield* checkoutFile(threadListView)
          const served = yield* servedHome({ args: ['--hot'], ownWebBuild: true })
          yield* eventually(
            Effect.map(served.serve.stderr, text => text.includes('web build ready')),
            '240 seconds',
            served.failure('the first web build of --hot'),
          )
          const reported = Effect.map(served.call('health.list', { source: 'hot:web build' }), body => Schema.decodeUnknownSync(HealthEntries)(body).entries)
          yield* view.write(`${view.original}\nconst = ;\n`)
          yield* eventually(
            Effect.map(reported, entries => entries.length > 0),
            '120 seconds',
            served.failure('the failed web build to be reported'),
          )
          const [entry] = yield* reported
          assert.match(entry?.problem ?? '', /thread-list\.ts:\d+:\d+/u, 'the entry names the file and line')
          yield* view.write(view.original)
          yield* eventually(
            Effect.map(reported, entries => entries.length === 0),
            '120 seconds',
            served.failure('the next good build to answer the entry'),
          )
        }).pipe(Effect.scoped),
      // The --hot server's first full web build and two rebuilds.
      420_000,
    )
  })
})
