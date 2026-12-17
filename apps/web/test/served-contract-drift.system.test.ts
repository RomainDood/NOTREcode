import { assert, describe, it } from '@effect/vitest'
import { chromium, type Locator, type Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { ViewManifests } from '../src/view-manifest.ts'
import { buildWeb, platform, runNotre, setupLeft, startOwnedServe } from '@notrecode/web-testing'

/**
 * The owner ran `notre-update` then `notre serve`: a newer server took over under his open page, and besides the reload bar
 * the thread list and the thread said "threads.watch: this client's contract (fingerprint …) differs from the server's".
 * A page whose operation contracts no longer match the server's holds those watches, keeps what it drew and offers the
 * one reload in the bar; the reload lands on the new build with the draft back in the composer.
 *
 * The newer build is a real `vite build` of this tree, served from source with `NOTRECODE_WEB_DIST`. The older page is that
 * build with the `threads.watch` input's field description edited (a contract change, so a different fingerprint) and its
 * manifest saying another shell, which is what the build before an upgrade looks like to the server after it.
 */

const cliEntry = `${import.meta.dirname}/../../cli/src/main.ts`
const watchedField = "Only this installation's own threads"

const Manifest = Schema.fromJsonString(
  Schema.Struct({ build: Schema.String, shell: Schema.String, stylesheet: Schema.NullOr(Schema.String), views: Schema.Record(Schema.String, Schema.String) }),
)

const seen = (locator: Locator, what: string) =>
  Effect.tryPromise(() => locator.waitFor({ state: 'visible', timeout: 90_000 })).pipe(
    Effect.catch(() =>
      Effect.flatMap(
        Effect.promise(() => locator.page().locator('body').innerText()),
        text => Effect.die(new Error(`the page never showed ${what}; it showed:\n${text.slice(0, 1_500)}`)),
      ),
    ),
  )

const composer = (page: Page) => page.getByRole('combobox', { name: 'Message' })

/** `from` with the `threads.watch` contract changed in whichever chunk defines it, and another build id and shell. */
const olderBuild = (options: { readonly from: string; readonly to: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.copy(options.from, options.to)
    const chunks = [
      ...(yield* fs.readDirectory(path.join(options.to, 'assets'))).map(name => path.join(options.to, 'assets', name)),
      ...(yield* fs.readDirectory(path.join(options.to, 'views'))).map(name => path.join(options.to, 'views', name)),
    ].filter(file => file.endsWith('.js'))
    let edited = 0
    for (const chunk of chunks) {
      const code = yield* fs.readFileString(chunk)
      if (!code.includes(watchedField)) continue
      yield* fs.writeFileString(chunk, code.replaceAll(watchedField, "Only this computer's own threads"))
      edited += 1
    }
    assert.isAbove(edited, 0, `no chunk holds the threads.watch field "${watchedField}"`)
    const manifest = Schema.decodeUnknownSync(Manifest)(yield* fs.readFileString(path.join(options.to, ViewManifests.path)))
    yield* fs.writeFileString(path.join(options.to, ViewManifests.path), JSON.stringify({ ...manifest, build: 'olderpg', shell: `${manifest.shell}-older` }))
    const index = path.join(options.to, 'index.html')
    yield* fs.writeFileString(index, (yield* fs.readFileString(index)).replace(`content="${manifest.build}"`, 'content="olderpg"'))
  })

declare global {
  interface Window {
    __driftMarker?: number
  }
}

describe('web: a page older than the server it reconnects to', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'holds its watches and offers the one reload instead of contract errors, and the reload keeps the draft',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-contract-drift-' })
          const newer = path.join(scratch, 'build-newer')
          const older = path.join(scratch, 'build-older')
          yield* buildWeb(newer)
          yield* olderBuild({ from: newer, to: older })

          const home = path.join(scratch, 'home')
          const project = path.join(scratch, 'project')
          const served = path.join(scratch, 'served')
          for (const directory of [home, project]) yield* fs.makeDirectory(directory, { recursive: true })
          yield* fs.copy(older, served)
          yield* fs.writeFileString(path.join(home, 'config.json'), `${JSON.stringify(setupLeft({}), null, 2)}\n`)
          const serve = yield* startOwnedServe({
            bundle: cliEntry,
            home,
            cwd: project,
            env: { NOTRECODE_SHARED_SERVER: 'off', NOTRECODE_SERVE_PROBATION_MS: '2000', NOTRECODE_WEB_DIST: served },
            args: ['--no-hot'],
          })
          yield* Effect.addFinalizer(() => serve.closeOwnerPipe)
          const browser = yield* Effect.acquireRelease(
            Effect.promise(() => chromium.launch()),
            instance => Effect.promise(() => instance.close()),
          )
          const page = yield* Effect.promise(() => browser.newPage({ viewport: { width: 1280, height: 800 } }))
          yield* Effect.promise(() => page.goto(serve.url))
          yield* seen(composer(page), 'the composer')
          yield* seen(page.getByText('All threads').first(), 'the thread list')
          const draft = 'a draft typed before the upgrade'
          yield* Effect.promise(() => composer(page).fill(draft))
          yield* Effect.promise(() => page.evaluate(() => void (globalThis.window.__driftMarker = 1)))
          let loads = 0
          page.on('load', () => (loads += 1))

          // `notre-update` then a takeover: the new server reads the newer build at boot.
          yield* fs.remove(served, { recursive: true })
          yield* fs.copy(newer, served)
          const restarted = yield* runNotre({
            bundle: cliEntry,
            home,
            cwd: project,
            args: ['serve', '--restart', '--no-hot', '--json'],
            env: { NOTRECODE_WEB_DIST: served },
          })
          assert.strictEqual(restarted.code, 0, `notre serve --restart: ${restarted.stderr}${restarted.stdout}`)

          const bar = page.locator('#connection-notice[data-status="update"]')
          yield* seen(bar, 'the reload bar')
          // The watches were refused on the reconnect, before the bar's manifest check: two frames let a refusal draw.
          yield* Effect.promise(() => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))))
          const shown = yield* Effect.promise(() => page.locator('body').innerText())
          assert.notInclude(shown, "differs from the server's", 'no panel shows a contract error')
          assert.notInclude(shown, 'the call was not sent', 'no panel shows a contract error')
          assert.strictEqual(loads, 0, 'the page waits for the person to reload')
          assert.strictEqual(yield* Effect.promise(() => page.evaluate(() => globalThis.window.__driftMarker)), 1, 'the window kept its state')
          assert.isAbove(yield* Effect.promise(() => page.getByText('All threads').count()), 0, 'the thread list keeps what it drew')
          assert.include(yield* Effect.promise(() => composer(page).innerText()), draft, 'the draft is kept')

          yield* Effect.promise(() => bar.locator('[data-connection-retry]').click())
          yield* Effect.promise(() => page.waitForFunction(() => globalThis.window.__driftMarker === undefined))
          yield* seen(page.getByText('All threads').first(), 'the thread list after the reload')
          yield* seen(composer(page).filter({ hasText: draft }), 'the draft after the reload')
          const reloaded = yield* Effect.promise(() => page.locator('body').innerText())
          assert.notInclude(reloaded, "differs from the server's", 'the reloaded page speaks the server’s contracts')
          assert.strictEqual(
            yield* Effect.promise(() => page.locator('meta[name="notrecode-build"]').getAttribute('content')),
            (yield* fs.readFileString(path.join(newer, 'index.html'))).match(/name="notrecode-build" content="([^"]+)"/u)?.[1],
          )
        }).pipe(Effect.scoped),
      // One `vite build` of the web app, two servers from source (one takeover) and a browser.
      300_000,
    )
  })
})
