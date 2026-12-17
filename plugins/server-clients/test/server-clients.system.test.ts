import { assert, describe, it } from '@effect/vitest'
import { Host } from '@notrecode/host'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Option, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import {
  checkout,
  openPhonePanel,
  openSession,
  openThreads,
  pairedTools,
  platform,
  pointAtServer,
  seeAttached,
  seePopoverContract,
  seeText,
  setupLeft,
  stopSupervisorOnClose,
  type Viewport,
  webmcpBrowser,
  writeScreenshotReported,
} from '@notrecode/web-plugin/testing'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * The `server-clients` web surface on the real thing: a real `notre serve` process tracks its connections, a real `notre`
 * command from another home calls it over this machine's own address (`--remote-url http://<lan-ip>:<port>`, so the
 * server records a remote session, not loopback), and the page — served by the dev Vite server, pointed at that server
 * — shows it live: the status-bar chip counts it, and the Clients panel folds the CLI's one-shot calls and its live watcher
 * into one device row (who, what client, where, since when, what it runs), expandable to its sessions, that moves to
 * "Seen before" once the watcher stops. `NOTRECODE_SCREENSHOTS=1` writes
 * `plugins/server-clients/artifacts/server-clients-{desktop,phone}-0{1,2,3}-*.png`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const screenshots = globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1'

const script = JSON.stringify([{ text: ['Nothing to run here.'] }])

const chip = '[data-server-clients="chip"]'
const panel = '[data-server-clients-panel]'
const hiddenChip = '[data-server-clients="hidden"]'

/** One command in a scratch installation: the CLI reads its own home, so it never sees this checkout's config. */
const runIn = (options: { readonly home: string; readonly args: ReadonlyArray<string>; readonly env: Readonly<Record<string, string>> }) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const cliMain = (yield* checkout).cliMain
    return yield* spawner.spawn(
      ChildProcess.make(globalThis.process.execPath, [cliMain, ...options.args], {
        env: { HOME: options.home, NOTRECODE_HOME: options.home, NOTRECODE_OPEN: '0', ...options.env },
        extendEnv: false,
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      }),
    )
  })

/** What `notre serve --json` prints once bound: the endpoints it serves. */
const Endpoints = Schema.fromJsonString(Schema.Struct({ url: Schema.String, wsUrl: Schema.String }))

/** `notre serve --json` prints its endpoints on stdout once bound; stderr is drained so the server never blocks on a pipe. */
const startServe = (options: { readonly home: string; readonly env: Readonly<Record<string, string>> }) =>
  Effect.gen(function* () {
    const child = yield* runIn({ home: options.home, args: ['serve', '--no-hot', '--json', '--port', '0'], env: options.env })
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

/** One shell command in this checkout's environment, for the machine facts the test needs (no `node:*` here). */
const shell = (command: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const child = yield* spawner.spawn(ChildProcess.make('sh', ['-c', command], { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore' }))
    const text = yield* child.stdout.pipe(Stream.decodeText, Stream.mkString)
    yield* child.exitCode

    return text.trim()
  })

/** The address this machine answers on, so the CLI's call reaches the server from a non-loopback one: the point. */
const localAddress = Effect.gen(function* () {
  const host = yield* Host

  return (yield* host.networkAddresses).find(entry => entry.family === 'IPv4' && !entry.internal)?.address ?? ''
})

/** A watcher stream from another installation: a real remote client that stays in flight until it is stopped. */
const watchServer = (options: { readonly home: string; readonly url: string; readonly env: Readonly<Record<string, string>> }) =>
  Effect.gen(function* () {
    const child = yield* runIn({ home: options.home, args: ['ops', 'watch', 'server.activity', '--remote-url', options.url], env: options.env })
    yield* child.stdout.pipe(Stream.decodeText, Stream.runDrain, Effect.forkScoped)
    yield* child.stderr.pipe(Stream.decodeText, Stream.runDrain, Effect.forkScoped)

    return child
  })

/** A browser login's session token: `notre web login` mints the one-time code, `POST /web/login` trades it as the page does. */
const loginToken = (options: { readonly home: string; readonly url: string; readonly env: Readonly<Record<string, string>> }) =>
  Effect.gen(function* () {
    const child = yield* runIn({
      home: options.home,
      args: ['web', 'login', '--origin', options.url.replace('0.0.0.0', '127.0.0.1'), '--json'],
      env: options.env,
    })
    const [printed, errors] = yield* Effect.all(
      [child.stdout.pipe(Stream.decodeText, Stream.mkString), child.stderr.pipe(Stream.decodeText, Stream.mkString)],
      {
        concurrency: 'unbounded',
      },
    )
    yield* child.exitCode
    const code = /#login=([A-Za-z0-9_-]+)/u.exec(printed)?.[1]
    if (code === undefined) return yield* Effect.die(new Error(`notre web login printed no link: ${printed.replace(/[A-Za-z0-9_-]{20,}/gu, '<id>')} ${errors}`))
    const origin = options.url.replace('0.0.0.0', '127.0.0.1')
    // The route takes a login from the served page only: the same origin the page would send.
    const answer = yield* Effect.promise(() =>
      fetch(`${origin}/web/login`, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify({ code }) }).then(response =>
        response.json(),
      ),
    )
    return yield* Schema.decodeUnknownEffect(Schema.Struct({ token: Schema.String }))(answer)
  }).pipe(Effect.map(answer => answer.token))

/**
 * On a touch screen every control of the panel and the chip is a 44 px target; on a desktop the panel keeps DSH's
 * density (a 28 px disclosure, a 32 px Refresh). Neither scrolls sideways at 390 px.
 */
const assertTargets = (page: Page, viewport: Viewport) =>
  Effect.promise(async () => {
    const least = viewport.touch === true ? 44 : 28
    for (const control of await page.locator(viewport.touch === true ? `${chip} button:visible, ${panel} button` : `${panel} button`).all()) {
      const box = await control.boundingBox()
      assert.isNotNull(box)
      assert.isAtLeast(box.height, least, `a control is a ${least} px target`)
      assert.isAtLeast(box.width, least, `a control is a ${least} px target`)
    }
    const overflow = await page.evaluate(() => {
      const target = (selector: string) => {
        const node = document.querySelector(selector)
        return [node?.scrollWidth ?? 0, node?.clientWidth ?? 0]
      }
      return { panel: target('[data-server-clients-panel]'), root: target('[data-wb-root]') }
    })
    assert.isAtMost(overflow.panel[0] ?? 0, overflow.panel[1] ?? 0, 'the panel does not scroll sideways')
    assert.isAtMost(overflow.root[0] ?? 0, overflow.root[1] ?? 0, 'the layout does not scroll sideways')
  })

const shoot = (page: Page, name: string) =>
  Effect.gen(function* () {
    if (!screenshots) return
    const directory = yield* Path.Path.pipe(Effect.map(path => path.resolve(import.meta.dirname, '..', 'artifacts')))
    const fs = yield* FileSystem.FileSystem
    yield* fs.makeDirectory(directory, { recursive: true })
    const bytes = yield* Effect.promise(() => page.screenshot({ fullPage: true, animations: 'disabled' }))
    yield* writeScreenshotReported({ file: `${directory}/${name}`, bytes })
  })

/** Refresh by keyboard until `locator` is drawn: the history row of a closed session is written just after it closes. */
const refreshUntil = (page: Page, locator: ReturnType<Page['locator']>, what: string) =>
  Effect.gen(function* () {
    const refreshed = Effect.promise(async () => {
      await page.getByRole('button', { name: 'Refresh', exact: true }).focus()
      await page.keyboard.press('Enter')
      return locator
        .first()
        .waitFor({ timeout: 2_000 })
        .then(
          () => true,
          () => false,
        )
    })
    const seen = yield* refreshed.pipe(Effect.repeat({ until: drawn => drawn }), Effect.timeoutOption('60 seconds'))
    if (Option.isNone(seen)) return yield* Effect.die(new Error(`${what} never reached the panel`))
  })

/** A click on a control, by keyboard: focus it, press Enter. */
const pressControl = (control: ReturnType<Page['getByRole']>) =>
  Effect.promise(async () => {
    await control.focus()
    await control.press('Enter')
  })

/** The width the shell's phone layout starts at: below it the status bar lives in the sidebar drawer. */
const phoneWidth = 768

/** The chip sits in the status bar; on a phone that bar shows in the open drawer's foot. */
const openStatusRow = (page: Page, viewport: Viewport) =>
  viewport.width < phoneWidth
    ? Effect.gen(function* () {
        if ((yield* Effect.promise(() => page.locator('[data-sidebar="open"]').count())) === 0) {
          yield* Effect.promise(() => page.locator('#open-sidebar').first().click({ timeout: 15_000 }))
          yield* Effect.promise(() => page.locator('[data-sidebar="open"]').waitFor({ timeout: 15_000 }))
        }
      })
    : Effect.void

/** Closes the phone drawer by pressing the scrim beside it, so the layout behind it takes presses again. */
const closeStatusDrawer = (page: Page, viewport: Viewport) =>
  viewport.width < phoneWidth
    ? Effect.gen(function* () {
        yield* Effect.promise(() => page.mouse.click(viewport.width - 8, Math.round(viewport.height / 2)))
        yield* Effect.promise(() => page.locator('[data-sidebar="closed"]').waitFor({ timeout: 10_000 }))
      })
    : Effect.void

/** The wider screen opens a panel from its group menu; a phone has no chooser in v1, so it uses the page action. */
const openClientsPanel = (page: Page, viewport: Viewport) =>
  Effect.gen(function* () {
    if (viewport.width >= 768)
      return yield* Effect.promise(async () => {
        await page.locator('[aria-label="Group actions"]').first().focus()
        await page.keyboard.press('Enter')
        await page.locator('[data-wb-open-kind="server-clients.clients"]').focus()
        await page.keyboard.press('Enter')
      })
    // A tab registers no tool until it is paired over WebMCP, so the phone pairs it first.
    const tools = yield* pairedTools(page, viewport)
    yield* tools.call('page.layout.open', { kind: 'server-clients.clients' })
    yield* openPhonePanel(page, viewport, 'Clients')
  })

describe('web: server clients', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a remote notre shows live in the chip, the Clients panel folds its sessions into one device row, and it moves to Seen before once gone, at 1280 and 390 px',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-web-clients-' })
          const serveHome = path.join(scratch, 'serve')
          const cliHome = path.join(scratch, 'cli')
          const webToken = `web-${WallClock.randomId()}`
          const remoteToken = `remote-${WallClock.randomId()}`
          const secrets = { NOTRECODE_SECRET_WEB: webToken, NOTRECODE_SECRET_REMOTE: remoteToken }
          yield* fs.makeDirectory(serveHome, { recursive: true })
          yield* fs.makeDirectory(cliHome, { recursive: true })
          yield* stopSupervisorOnClose({ home: serveHome })
          yield* stopSupervisorOnClose({ home: cliHome })
          yield* fs.writeFileString(
            path.join(serveHome, 'config.json'),
            `${JSON.stringify(
              setupLeft({
                participant: { id: 'owner', kind: 'human' },
                server: {
                  host: '0.0.0.0',
                  port: 0,
                  tokens: [
                    { token: 'secret:WEB', participant: { id: 'owner', kind: 'human' } },
                    { token: 'secret:REMOTE', participant: { id: 'remote-cli', kind: 'human' } },
                  ],
                  // Who is connected is @admin only (rule 11): the server must serve it to this token.
                  expose: ['@default', '@ui', '@admin', '@tools'],
                },
              }),
              null,
              2,
            )}\n`,
          )
          yield* fs.writeFileString(
            path.join(cliHome, 'config.json'),
            `${JSON.stringify({ server: { tokens: [{ token: 'secret:REMOTE', participant: { id: 'remote-cli', kind: 'human' } }] } }, null, 2)}\n`,
          )

          const serve = yield* Effect.acquireRelease(startServe({ home: serveHome, env: secrets }), ({ child }) => child.kill().pipe(Effect.ignore))
          const port = serve.url.slice(serve.url.lastIndexOf(':') + 1)
          const address = yield* localAddress
          if (address === '') return yield* Effect.die(new Error('this machine has no non-loopback address, so a remote session cannot be proven'))
          const remoteUrl = `http://${address}:${port}`
          const host = yield* shell('uname -n')
          const remoteEnv = { NOTRECODE_SECRET_REMOTE: remoteToken }
          // Chromium 159's local-network check refuses the page's own loopback WebSocket; this suite drives a real server
          // on this machine, so the check is off for the browser (the app itself is unchanged).
          const { openAt, pageErrors } = yield* openSession(script, {
            browserArgs: [...webmcpBrowser, '--disable-features=LocalNetworkAccessChecks'],
            devArgs: ['--token', webToken],
          })

          for (const viewport of viewports) {
            const page = yield* openAt(viewport, '/', { serviceWorkers: 'block' })
            yield* pointAtServer(page, `ws://127.0.0.1:${port}`)
            yield* openThreads(page, viewport)
            yield* openStatusRow(page, viewport)
            // Nothing remote is connected yet: the status bar shows nothing, not an empty chip.
            yield* seeAttached(page, hiddenChip)
            assert.strictEqual(yield* Effect.promise(() => page.locator(chip).count()), 0, 'no chip while nothing remote is connected')

            // A watcher that stops, then one that stays: two sessions of one device, the shape a reconnecting browser
            // leaves behind. (One-shot HTTP calls share one keyed session that idles out later, so they would not close.)
            const earlier = yield* watchServer({ home: cliHome, url: remoteUrl, env: remoteEnv })
            yield* seeText(page, chip, '1 remote client')
            yield* earlier.kill()
            yield* earlier.exitCode
            yield* seeAttached(page, hiddenChip)
            const watcher = yield* watchServer({ home: cliHome, url: remoteUrl, env: remoteEnv })
            yield* Effect.addFinalizer(() => watcher.kill().pipe(Effect.ignore))
            yield* seeText(page, chip, '1 remote client')
            yield* assertTargets(page, viewport)

            // Keyboard only: the chip opens its list of sessions.
            yield* pressControl(page.locator('#server-clients-chip'))
            yield* seeText(page, 'ul[aria-label="Connected clients"]', 'remote-cli')
            // Owner round 33 item 20: this page renames itself on the server it visits, in place in its own row.
            const field = page.locator('input[data-rename-field]')
            yield* pressControl(page.getByRole('button', { name: /^Rename .* on this server$/u }))
            yield* Effect.promise(() => field.fill(`Desk ${viewport.name}`))
            yield* shoot(page, `server-clients-${viewport.name}-05-rename.png`)
            yield* Effect.promise(() => field.press('Enter'))
            yield* seeText(page, 'ul[aria-label="Connected clients"]', `Desk ${viewport.name}`)
            yield* assertTargets(page, viewport)
            yield* shoot(page, `server-clients-${viewport.name}-06-renamed.png`)
            yield* pressControl(page.locator('#server-clients-chip'))
            // Owner round 22 (r22-img1): the list is the kit's popover, closed by a press outside or Escape.
            if (viewport.width >= 768) yield* seePopoverContract({ page, trigger: page.locator('#server-clients-chip'), name: 'Clients' })

            yield* closeStatusDrawer(page, viewport)
            yield* openClientsPanel(page, viewport)
            yield* seeAttached(page, panel)
            const device = page.locator('[data-device-group="live"] [data-server-device]', { hasText: 'remote-cli' })
            yield* refreshUntil(page, device.filter({ hasText: /earlier session/u }), "the stopped watcher's history row")
            yield* seeText(page, '[data-device-group="live"]', `notre on ${host}`)
            yield* seeText(page, '[data-device-group="live"]', address)
            yield* seeText(page, '[data-device-group="live"]', 'live update')
            assert.strictEqual(yield* Effect.promise(() => device.count()), 1, "the CLI's sessions are one device row")
            // Keyboard: the row's disclosure lists the sessions it folds.
            yield* pressControl(device.locator('button[aria-expanded]'))
            yield* seeAttached(page, '[data-server-device] [data-server-session]:first-child')
            yield* assertTargets(page, viewport)
            yield* shoot(page, `server-clients-${viewport.name}-01-live.png`)

            // Owner-approved (2026-12-05): Disconnect on the row ends the CLI's socket from the server side; its watcher
            // dials again with the same token, so the row stays live and counts one more earlier session.
            const earlierOf = (text: string) => Number(/(\d+) earlier session/u.exec(text)?.[1] ?? 0)
            const before = earlierOf(yield* Effect.promise(() => device.innerText()))
            yield* pressControl(device.getByRole('button', { name: 'Disconnect', exact: true }))
            yield* seeText(page, '[data-client-action-notice]', 'Disconnected')
            // The closed socket is one more past session of the device, live again once the watcher redials.
            const disconnected = page
              .locator('[data-device-group="live"] [data-server-device]', { hasText: 'remote-cli' })
              .filter({ hasText: new RegExp(`${before + 1} earlier session`, 'u') })
            yield* refreshUntil(page, disconnected, 'the disconnected session')
            yield* assertTargets(page, viewport)
            yield* shoot(page, `server-clients-${viewport.name}-03-disconnected.png`)

            // The watcher stops: its session closes, the chip hides, and the device moves to "Seen before".
            yield* watcher.kill()
            yield* watcher.exitCode
            // A phone draws one panel at a time: the chip lives in the Threads panel, so look at it there.
            yield* openThreads(page, viewport)
            yield* seeAttached(page, hiddenChip)
            yield* openPhonePanel(page, viewport, 'Clients')
            yield* refreshUntil(page, page.locator('[data-device-group="recent"] [data-server-device]', { hasText: 'remote-cli' }), 'the stopped device')
            yield* seeText(page, '[data-device-group="recent"]', 'last seen')
            yield* assertTargets(page, viewport)
            yield* shoot(page, `server-clients-${viewport.name}-02-history.png`)

            // Owner-decided (2026-12-05): Revoke also ends a browser login. A client on a login's token (minted by
            // `notre web login`, traded at POST /web/login) is that login's row; its Revoke… asks in an alert dialog.
            const token = yield* loginToken({ home: serveHome, url: serve.url, env: secrets })
            const loginHome = path.join(scratch, `login-${viewport.name}`)
            yield* fs.makeDirectory(loginHome, { recursive: true })
            yield* stopSupervisorOnClose({ home: loginHome })
            yield* fs.writeFileString(
              path.join(loginHome, 'config.json'),
              `${JSON.stringify({ server: { tokens: [{ token: 'secret:REMOTE', participant: { id: 'owner', kind: 'human' } }] } }, null, 2)}\n`,
            )
            const signedIn = yield* watchServer({ home: loginHome, url: remoteUrl, env: { NOTRECODE_SECRET_REMOTE: token } })
            yield* Effect.addFinalizer(() => signedIn.kill().pipe(Effect.ignore))
            const login = page.locator('[data-device-group="live"] [data-server-device]', { has: page.locator('[data-client-revoke]') })
            yield* refreshUntil(page, login, 'the browser login session')
            yield* pressControl(login.getByRole('button', { name: 'Revoke…', exact: true }))
            yield* seeText(page, '[role="alertdialog"][data-client-revoke-confirm]', 'signs it out')
            yield* assertTargets(page, viewport)
            yield* shoot(page, `server-clients-${viewport.name}-04-revoke-login.png`)
            yield* pressControl(page.getByRole('button', { name: 'Revoke login', exact: true }))
            yield* seeText(page, '[data-client-action-notice]', 'Login revoked')
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // Boots Vite and its runtime, a real `notre serve`, Chromium and, per viewport, a remote CLI watcher that must start,
      // connect, show up, stop and close; the work is cross-process by design and the machine may be loaded.
      240_000,
    )
  })
})
