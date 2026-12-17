import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Option, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { panelsOf, stateOf } from './all-kinds-session.ts'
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
 * Managing the fleet's machines on a real `notre serve` that coordinates a fleet (the r28 fleet gaps): a host renamed in the
 * Fleet panel reads by its name with its id beside it, Forget host… shows what forgetting removes before anything goes,
 * and the Host panel's machine picker offers that fleet worker, which it cannot read, and says so with what it last
 * reported and the step that makes it readable. With `NOTRECODE_SCREENSHOTS=1` it refreshes
 * `plugins/fleet/artifacts/fleet-{desktop,phone}-03-forget.png` and `plugins/host-monitor/artifacts/host-{desktop,phone}-worker.png`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const screenshots = globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1'
const cliMain = `${import.meta.dirname}/../../cli/src/main.ts`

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

    return { child, url: (yield* Schema.decodeUnknownEffect(Endpoints)(line.value)).url }
  })

/** One CLI call against the running server, as its owner. */
const call = (options: { readonly home: string; readonly url: string; readonly env: Readonly<Record<string, string>>; readonly args: ReadonlyArray<string> }) =>
  Effect.gen(function* () {
    const child = yield* runIn({ home: options.home, args: [cliMain, ...options.args, '--remote-url', options.url], env: options.env })
    const [out, err] = yield* Effect.all([child.stdout.pipe(Stream.decodeText, Stream.mkString), child.stderr.pipe(Stream.decodeText, Stream.mkString)], {
      concurrency: 'unbounded',
    })
    const code = yield* child.exitCode
    if (code !== 0) return yield* Effect.die(new Error(`notre ${options.args.join(' ')} exited ${code}: ${out} ${err}`))
  })

const shoot = (page: Page, plugin: string, name: string) =>
  Effect.gen(function* () {
    if (!screenshots) return
    const directory = yield* Path.Path.pipe(Effect.map(path => path.resolve(import.meta.dirname, '..', '..', '..', 'plugins', plugin, 'artifacts')))
    const bytes = yield* Effect.promise(() => page.screenshot({ fullPage: true, animations: 'disabled' }))
    yield* writeScreenshotReported({ file: `${directory}/${name}`, bytes })
  })

const click = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).first().click())

/**
 * Picks a machine in the Host panel's picker as a person does. The kit places the list once it measured its trigger, so a
 * click on a loaded machine could land while the option still moved: the option is clicked only once it sits still.
 */
const pickMachine = (page: Page, value: string) =>
  Effect.promise(async () => {
    await page.locator('#host-target').click()
    const selector = `[data-select-option="host-target"][data-value="${value}"]`
    await page.locator(selector).waitFor({ state: 'visible', timeout: 10_000 })
    await page.waitForFunction(
      wanted =>
        new Promise<boolean>(resolve => {
          const top = () => document.querySelector(wanted)?.getBoundingClientRect().top
          const before = top()
          requestAnimationFrame(() => requestAnimationFrame(() => resolve(before !== undefined && before === top())))
        }),
      selector,
      { timeout: 10_000 },
    )
    await page.locator(selector).click()
    await page.locator(selector).waitFor({ state: 'hidden', timeout: 10_000 })
  })

/** Opens a panel kind and brings it to the front through the page commands, so a phone shows it too. */
const openPanel = (tools: Effect.Success<ReturnType<typeof pairedTools>>, page: Page, kind: string) =>
  Effect.gen(function* () {
    const opened = yield* tools.call('page.layout.open', { kind })
    assert.isFalse(opened.isError, `${kind} opens: ${opened.content[0]?.text ?? ''}`)
    const panel = panelsOf(stateOf(opened))
      .filter(each => each.kind === kind)
      .at(-1)
    assert.isDefined(panel, `${kind} is in the layout`)
    yield* tools.call('page.layout.activate', { panel: panel?.id ?? '' })
    yield* seeAttached(page, `[data-wb-body="${panel?.id ?? ''}"]`)
  })

describe('web: managing fleet machines', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a renamed host reads by its name, Forget host… previews what goes, and the Host panel says a fleet worker is not readable, at 1280 and 390 px',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-web-fleet-hosts-' })
          const serveHome = path.join(scratch, 'serve')
          const cliHome = path.join(scratch, 'cli')
          const webToken = `web-${WallClock.randomId()}`
          const secrets = { NOTRECODE_SECRET_WEB: webToken }
          yield* fs.makeDirectory(serveHome, { recursive: true })
          yield* fs.makeDirectory(cliHome, { recursive: true })
          yield* stopSupervisorOnClose({ home: serveHome })
          yield* stopSupervisorOnClose({ home: cliHome })
          const owner = { token: 'secret:WEB', participant: { id: 'owner', kind: 'human' } }
          yield* fs.writeFileString(
            path.join(serveHome, 'config.json'),
            `${JSON.stringify(setupLeft({ participant: owner.participant, plugins: { builtin: { fleet: { enabled: true } } }, server: { port: 0, tokens: [owner], expose: ['@default', '@ui', '@admin', '@tools'] } }), null, 2)}\n`,
          )
          yield* fs.writeFileString(path.join(cliHome, 'config.json'), `${JSON.stringify({ server: { tokens: [owner] } }, null, 2)}\n`)
          const serve = yield* Effect.acquireRelease(startServe({ home: serveHome, env: secrets }), ({ child }) => child.kill().pipe(Effect.ignore))
          const port = serve.url.slice(serve.url.lastIndexOf(':') + 1)
          const hostSet = (input: { readonly host: string; readonly name?: string; readonly note?: string; readonly weight?: 1 | 2 | 4 }) =>
            call({ home: cliHome, url: serve.url, env: secrets, args: ['ops', 'run', 'fleet.hostSet', JSON.stringify(input)] })
          // Two machines the fleet knows by name before they joined, as an owner sets them up from the CLI.
          yield* hostSet({ host: 'wsl-box', name: 'WSL Windows box', note: 'Windows; at most one suite', weight: 2 })
          yield* hostSet({ host: 'studio', note: 'eval box' })
          const { openAt, pageErrors } = yield* openSession('[]', {
            browserArgs: [...webmcpBrowser, '--disable-features=LocalNetworkAccessChecks'],
            devArgs: ['--token', webToken],
          })

          for (const viewport of viewports) {
            const page = yield* openAt(viewport, '/', { serviceWorkers: 'block' })
            yield* pointAtServer(page, `ws://127.0.0.1:${port}`)
            const tools = yield* pairedTools(page, viewport)
            yield* openPanel(tools, page, 'fleet.hosts')
            yield* seeText(page, '[data-fleet-host="wsl-box"] [data-fleet-name]', 'WSL Windows box')
            yield* seeText(page, '[data-fleet-host="wsl-box"] [data-fleet-id]', 'wsl-box')
            yield* click(page, '[data-fleet-host="wsl-box"] button[aria-expanded="false"]')
            yield* click(page, '[data-fleet-forget="wsl-box"]')
            yield* seeText(page, '[data-fleet-forget-preview="wsl-box"]', 'Would forget WSL Windows box (wsl-box)')
            if (viewport.touch === true) {
              const box = yield* Effect.promise(() => page.locator('[data-fleet-forget-confirm="wsl-box"]').boundingBox())
              assert.isAtLeast(box?.height ?? 0, 44, 'Forget is a 44 px target on a phone')
            }
            yield* Effect.promise(() => page.locator('[data-fleet-forget-confirm="wsl-box"]').scrollIntoViewIfNeeded())
            yield* shoot(page, 'fleet', `fleet-${viewport.name}-03-forget.png`)

            yield* openPanel(tools, page, 'host')
            yield* seeAttached(page, '#host-panel [data-host-tile="cpu"]')
            yield* pickMachine(page, 'worker:wsl-box')
            yield* seeText(page, '#host-panel [data-host-unreadable="wsl-box"]', 'WSL Windows box is not readable from here')
            yield* seeText(page, '#host-panel [data-host-unreadable="wsl-box"]', 'notre pair')
            // The pick is in the URL, so a link opens the machine it names.
            yield* Effect.promise(() => page.waitForURL(url => [...url.searchParams.values()].includes('worker:wsl-box'), { timeout: 10_000 }))
            yield* shoot(page, 'host-monitor', `host-${viewport.name}-worker.png`)
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // Boots Vite and its runtime, a real `notre serve` coordinating a fleet, and Chromium at two viewports.
      240_000,
    )
  })
})
