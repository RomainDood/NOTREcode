import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Option, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import {
  openSession,
  pairedTools,
  platform,
  pointAtServer,
  seeAttached,
  seeText,
  setupLeft,
  stopSupervisorOnClose,
  type Viewport,
  webmcpBrowser,
  writeScreenshotReported,
} from '@notrecode/web-testing'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * The Secrets page's share form on a real `notre serve` that coordinates a fleet: the machine field lists the fleet's
 * hosts (here one named before it joined, so offline) beside Other…, and picking a worker asks for the key it never
 * advertised. With `NOTRECODE_SCREENSHOTS=1` it refreshes `plugins/secret-sharing/artifacts/secrets-picker-{desktop,phone}.png`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const screenshots = globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1'
const cliMain = `${import.meta.dirname}/../../cli/src/main.ts`
const script = JSON.stringify([{ text: ['Nothing to run here.'] }])

const runIn = (options: { readonly home: string; readonly args: ReadonlyArray<string>; readonly env: Readonly<Record<string, string>> }) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    return yield* spawner.spawn(
      ChildProcess.make(globalThis.process.execPath, options.args, {
        env: { HOME: options.home, NOTRECODE_HOME: options.home, NOTRECODE_OPEN: '0', ...options.env },
        extendEnv: false,
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      }),
    )
  })

const Endpoints = Schema.fromJsonString(Schema.Struct({ url: Schema.String, wsUrl: Schema.String }))

const startServe = (options: { readonly home: string; readonly env: Readonly<Record<string, string>> }) =>
  Effect.gen(function* () {
    const child = yield* runIn({ home: options.home, args: [cliMain, 'serve', '--no-hot', '--json', '--port', '0'], env: options.env })
    yield* child.stderr.pipe(Stream.decodeText, Stream.runDrain, Effect.forkScoped)
    const line = yield* child.stdout.pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.filter(candidate => candidate.startsWith('{')),
      Stream.runHead,
    )
    if (Option.isNone(line)) return yield* Effect.die(new Error(`notre serve exited ${yield* child.exitCode} before printing its address`))
    const endpoints = yield* Schema.decodeUnknownEffect(Endpoints)(line.value)

    return { child, url: endpoints.url }
  })

/** One CLI call against the running server, as its owner; its output is drained and its exit awaited. */
const call = (options: { readonly home: string; readonly url: string; readonly env: Readonly<Record<string, string>>; readonly args: ReadonlyArray<string> }) =>
  Effect.gen(function* () {
    const child = yield* runIn({ home: options.home, args: [cliMain, ...options.args, '--remote-url', options.url], env: options.env })
    const [out, err] = yield* Effect.all([child.stdout.pipe(Stream.decodeText, Stream.mkString), child.stderr.pipe(Stream.decodeText, Stream.mkString)], {
      concurrency: 'unbounded',
    })
    const code = yield* child.exitCode
    if (code !== 0) return yield* Effect.die(new Error(`notre ${options.args.join(' ')} exited ${code}: ${out} ${err}`))
  })

const shoot = (page: Page, name: string) =>
  Effect.gen(function* () {
    if (!screenshots) return
    const directory = yield* Path.Path.pipe(Effect.map(path => path.resolve(import.meta.dirname, '..', '..', '..', 'plugins', 'secret-sharing', 'artifacts')))
    const bytes = yield* Effect.promise(() => page.screenshot({ fullPage: true, animations: 'disabled' }))
    yield* writeScreenshotReported({ file: `${directory}/${name}`, bytes })
  })

describe('web: secret sharing machine picker', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'the share form lists the fleet host to pick and Other…, and a picked worker asks for its key, at 1280 and 390 px',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-web-secrets-' })
          const serveHome = path.join(scratch, 'serve')
          const cliHome = path.join(scratch, 'cli')
          const webToken = `web-${WallClock.randomId()}`
          const secrets = { NOTRECODE_SECRET_WEB: webToken }
          yield* fs.makeDirectory(serveHome, { recursive: true })
          yield* fs.makeDirectory(cliHome, { recursive: true })
          yield* stopSupervisorOnClose({ home: serveHome })
          yield* stopSupervisorOnClose({ home: cliHome })
          yield* fs.writeFileString(
            path.join(serveHome, 'config.json'),
            `${JSON.stringify(
              setupLeft({
                participant: { id: 'owner', kind: 'human' },
                plugins: { builtin: { fleet: { enabled: true }, 'secret-sharing': { enabled: true } } },
                server: {
                  port: 0,
                  tokens: [{ token: 'secret:WEB', participant: { id: 'owner', kind: 'human' } }],
                  expose: ['@default', '@ui', '@admin', '@tools'],
                },
              }),
              null,
              2,
            )}\n`,
          )
          yield* fs.writeFileString(
            path.join(cliHome, 'config.json'),
            `${JSON.stringify({ server: { tokens: [{ token: 'secret:WEB', participant: { id: 'owner', kind: 'human' } }] } }, null, 2)}\n`,
          )
          const serve = yield* Effect.acquireRelease(startServe({ home: serveHome, env: secrets }), ({ child }) => child.kill().pipe(Effect.ignore))
          const port = serve.url.slice(serve.url.lastIndexOf(':') + 1)
          // A host the fleet knows by name before it ever joined: listed, offline, without a key.
          yield* call({ home: cliHome, url: serve.url, env: secrets, args: ['ops', 'run', 'fleet.hostSet', '--input', '{"host":"mini","note":"eval box"}'] })
          const { openAt, pageErrors } = yield* openSession(script, {
            browserArgs: [...webmcpBrowser, '--disable-features=LocalNetworkAccessChecks'],
            devArgs: ['--token', webToken],
          })

          for (const viewport of viewports) {
            const page = yield* openAt(viewport, '/', { serviceWorkers: 'block' })
            yield* pointAtServer(page, `ws://127.0.0.1:${port}`)
            const tools = yield* pairedTools(page, viewport)
            yield* tools.call('page.layout.open', { kind: 'secrets' })
            if (viewport.width < 768) yield* Effect.promise(() => page.locator('[data-wb-switch]', { hasText: /^Secrets$/u }).click())
            yield* seeAttached(page, '#secrets-panel')
            yield* Effect.promise(() => page.locator('[data-secret-action="share-new"]').click())
            yield* seeText(page, '[data-share-machine="worker:mini"]', 'mini')
            yield* seeText(page, '[data-share-machine="other"]', 'Other…')
            yield* Effect.promise(() => page.locator('#share-secret').fill('DISCORD_TOKEN'))
            yield* Effect.promise(() => page.locator('[data-share-machine="worker:mini"]').click())
            yield* seeText(page, '[data-share-problem]', 'run notre federation id on mini')
            if (viewport.touch === true) {
              const box = yield* Effect.promise(() => page.locator('[data-share-machine="worker:mini"]').boundingBox())
              assert.isAtLeast(box?.height ?? 0, 44, 'a machine is a 44 px target on a phone')
            }
            yield* shoot(page, `secrets-picker-${viewport.name}.png`)
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // Boots Vite and its runtime, a real `notre serve` coordinating a fleet, and Chromium at two viewports.
      240_000,
    )
  })
})
