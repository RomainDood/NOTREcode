import { assert, describe, it } from '@effect/vitest'
import * as NodeSocketServer from '@effect/platform-node/NodeSocketServer'
import { chromium, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { Effect, FileSystem, Option, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { platform, servedBundle, setupLeft, stopSupervisorOnClose, type Viewport } from '@notrecode/web-testing'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * Multiplayer M9 on the real app (plans/work/multiplayer.md §8.5): the shared composer's etiquette between two browsers.
 * One real `notre serve`; Sam (the owner) at 1280 px and Lee (a member invitation) at 390 px on one thread whose run parks
 * on a write. Sam sends; Lee's page follows Sam's turn, so its seat names the thread's agent as the agent directory does ("Queue for NOTREcode", `agents.ofThread`), never its id. Lee's steer right after
 * Sam's send asks inline ("Sam sent just now · Steer anyway · Queue") and Lee queues; Sam's steer right after Lee's edit
 * asks the same way. Then both press Queue on one shared revision at once, and the queue holds it once (`drafts.claim`).
 * `NOTRECODE_SCREENSHOTS=1` writes `apps/web/artifacts/multiplayer-composer/{phone-01-queue-for,phone-02-guard,desktop-01-guard,desktop-02-once,phone-03-once}.png`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const screenshots = globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1'

/**
 * The page is signed in and live. Bounded, and a miss says what the page drew instead: an unbounded wait here ran into the
 * test's own 240 s deadline on CI and named no step.
 */
const connected = (page: Page) =>
  Effect.promise(() =>
    page
      .locator('#connection[data-status="connected"]')
      .waitFor({ state: 'attached', timeout: 60_000 })
      .catch(async (cause: unknown) => {
        const status = await page
          .locator('#connection')
          .getAttribute('data-status', { timeout: 1_000 })
          .catch(() => 'no dot')
        const drew = await page
          .locator('body')
          .innerText({ timeout: 1_000 })
          .catch(() => 'unreadable')
        throw new Error(
          `waiting for a connected page: ${cause instanceof Error ? cause.message.split('\n')[0] : String(cause)} — at ${page.url()}, dot ${status}, page drew: ${drew.replaceAll('\n', ' | ').slice(0, 600)}`,
        )
      }),
  )

/**
 * A loopback port the OS hands out and takes back again: `notre serve` then binds that exact port, so the invitation link
 * (`invites.create` refuses a loopback origin) names the address `notre serve` really answers on.
 */
const tailnetHost = 'mates.tail1234.ts.net'
const browserArgs = [`--host-resolver-rules=MAP ${tailnetHost} 127.0.0.1`] as const

const reservePort: Effect.Effect<number> = Effect.scoped(
  NodeSocketServer.make({ host: '127.0.0.1', port: 0 }).pipe(Effect.map(server => (server.address._tag === 'InetAddressV4' ? server.address.port : 0))),
).pipe(Effect.orDie)

const spawn = (options: { readonly args: ReadonlyArray<string>; readonly cwd: string; readonly env: Readonly<Record<string, string>> }) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    return yield* spawner.spawn(
      ChildProcess.make(globalThis.process.execPath, options.args, {
        cwd: options.cwd,
        env: { ...options.env },
        extendEnv: false,
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      }),
    )
  })

/**
 * `notre serve` from the run's shared bundle (`served-app.ts`), which carries the page in memory. A source `notre serve`
 * reads `apps/web/dist` once, on the first request, and other system files rebuild that directory in parallel
 * (`emptyOutDir`): a read that met an emptied or half-written dist kept a page with no `index.html` or no scripts for the
 * server's whole life, and the viewer's browser drew nothing. It binds the config's port, so the invitation's origin is
 * the address it answers on; stdout carries its address, and stderr is drained so it never blocks on a pipe.
 */
const startServe = (options: { readonly bundle: string; readonly home: string; readonly outside: string; readonly env: Readonly<Record<string, string>> }) =>
  Effect.gen(function* () {
    const child = yield* spawn({
      args: [options.bundle, 'serve'],
      cwd: options.outside,
      env: {
        ...options.env,
        PATH: globalThis.process.env['PATH'] ?? '',
        HOME: options.home,
        NOTRECODE_HOME: options.home,
        NOTRECODE_PROJECT: options.outside,
        NOTRECODE_OPEN: '0',
      },
    })
    // The server's own words when it refuses to start: a config it rejects names itself here, not as a bare exit code.
    const said: Array<string> = []
    yield* child.stderr.pipe(
      Stream.decodeText,
      Stream.runForEach(text => Effect.sync(() => said.push(text))),
      Effect.forkScoped,
    )
    const line = yield* child.stdout.pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.filter(candidate => candidate.startsWith('http://')),
      Stream.runHead,
    )
    if (Option.isNone(line))
      return yield* Effect.die(new Error(`notre serve exited ${yield* child.exitCode} before printing its address: ${said.join('').slice(-1500)}`))

    return { child, url: line.value }
  })

/** One call on the server's HTTP channel, as the token names: the owner prepares the fixture without a browser. */
const call = (options: { readonly url: string; readonly token: string; readonly operation: string; readonly body: unknown }) =>
  Effect.map(
    Effect.gen(function* () {
      const response = yield* Effect.tryPromise(() =>
        fetch(`${options.url}/invoke/${options.operation}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${options.token}`, 'content-type': 'application/json' },
          body: JSON.stringify(options.body),
        }),
      )

      return { status: response.status, body: yield* Effect.tryPromise(() => response.text()) }
    }),
    answered => ({ ...answered, ok: answered.status === 200 }),
  )

/** A call that must succeed: its JSON text, decoded at the call site with that contract's own Schema. */
const callOk = (options: { readonly url: string; readonly token: string; readonly operation: string; readonly body: unknown }) =>
  Effect.gen(function* () {
    const answered = yield* call(options)
    if (!answered.ok) return yield* Effect.die(new Error(`${options.operation} answered ${answered.status}: ${answered.body}`))

    return answered.body
  })

const CreatedThread = Schema.Struct({ id: Schema.String })
const MintedLink = Schema.Struct({ link: Schema.String })

/**
 * Opens the thread the fixture names. The panel, not the header title, is the signal: a wide screen clips the title to
 * one pixel for screen readers, so its `innerText` is empty whatever the thread is.
 */
const openThread = (page: Page, viewport: Viewport, title: string, threadId: string) =>
  Effect.gen(function* () {
    if (viewport.touch === true) yield* Effect.promise(() => page.locator('[data-wb-switch]', { hasText: /^Threads$/u }).click())
    yield* Effect.promise(async () => {
      const row = page.locator('#threads li[data-thread]', { hasText: title })
      // Nothing was sent in it yet, so the list files it in the closed "Empty drafts" group: one press opens the group.
      const folded = page.locator('#threads [data-extra-group="drafts"] button[aria-expanded="false"]')
      await row.or(folded).first().waitFor({ state: 'attached', timeout: 30_000 })
      if ((await row.count()) === 0) await folded.click()
      await row.waitFor({ state: 'attached', timeout: 30_000 })
      await row.locator('button').first().click()
      await page.locator(`[data-thread-panel="${threadId}"]`).waitFor({ state: 'attached', timeout: 30_000 })
    })
  })

const Queued = Schema.Struct({ messages: Schema.Array(Schema.Struct({ text: Schema.String })) })

/** The field the shared draft fills: present once the binder put the draft's snapshot in it (`shared-composer.ts`). */
const sharedField = (page: Page) => page.locator('#message-draft[data-shared="on"]')

/** Waits until the page's message box shows `text`: the other person's typing arrived through the draft. */
const shows = (page: Page, text: string) =>
  Effect.promise(() =>
    page.waitForFunction(
      expected => {
        // The composer's editor is the field itself: it answers `value` as a textarea does (`composer-field.ts`).
        const field = document.querySelector('#message-draft')
        return field !== null && 'value' in field && field.value === expected
      },
      text,
      { timeout: 30_000 },
    ),
  )

describe('web: the shared composer’s etiquette', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'Lee queues for the agent of Sam’s turn, a steer right after the other’s send or edit asks inline, and one revision queues once',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-multiplayer-composer-' })
          const serveHome = path.join(scratch, 'serve-home')
          const outside = path.join(scratch, 'outside')
          const scriptFile = path.join(scratch, 'turns.json')
          for (const directory of [serveHome, outside]) yield* fs.makeDirectory(directory, { recursive: true })
          // Sam's turn asks for a file write: a mutation, so the run parks on an approval nobody gives and stays running.
          yield* fs.writeFileString(scriptFile, JSON.stringify([{ toolCalls: [{ name: 'fs_write', params: { path: 'notes.txt', content: 'plan\n' } }] }]))
          const ownerToken = `owner-${WallClock.randomId()}`
          const port = yield* reservePort
          yield* fs.writeFileString(
            path.join(serveHome, 'config.json'),
            `${JSON.stringify(
              setupLeft({
                participant: { id: 'owner', kind: 'human' },
                server: {
                  host: '127.0.0.1',
                  port,
                  tokens: [{ token: 'secret:OWNER', participant: { id: 'owner', kind: 'human' } }],
                  expose: ['@default', '@ui', '@admin'],
                },
                plugins: {
                  builtin: {
                    'web-auth': { config: { publicUrl: `http://${tailnetHost}:${String(port)}` } },
                    // Off in the shipped profile (fdd717fa76f6), and the shared draft binds only once presence lists both pages;
                    // a one-second heartbeat, so each page hears the other arrive and binds the shared draft within the waits.
                    presence: { enabled: true, config: { heartbeatMillis: 1_000 } },
                    drafts: { enabled: true },
                    'agent-loop': { config: { agents: [{ id: 'default', model: 'scripted/default', approvalMode: 'ask' }] } },
                  },
                },
              }),
              null,
              2,
            )}\n`,
          )
          const bundle = path.join(yield* servedBundle, 'notre.mjs')
          // The page's Processes count starts the home's detached supervisor: stopped after the server, before the removal.
          yield* stopSupervisorOnClose({ home: serveHome, cli: bundle })
          const serve = yield* Effect.acquireRelease(
            startServe({
              bundle,
              home: serveHome,
              outside,
              env: { NOTRECODE_SECRET_OWNER: ownerToken, NOTRECODE_SCRIPTED_MODEL: scriptFile },
            }),
            ({ child }) => child.kill().pipe(Effect.ignore),
          )
          const owner = (operation: string, body: typeof Schema.Json.Type) => callOk({ url: serve.url, token: ownerToken, operation, body })
          yield* owner('participants.set', { name: 'Sam' })
          const title = 'Pairing'
          const thread = Schema.decodeUnknownSync(Schema.fromJsonString(CreatedThread))(yield* owner('threads.create', { title })).id
          const invitation = Schema.decodeUnknownSync(Schema.fromJsonString(MintedLink))(
            yield* owner('invites.create', { thread, target: 'person', name: 'Lee', role: 'member' }),
          )
          const queued = Effect.map(owner('agent.queue.list', { threadId: thread }), body =>
            Schema.decodeUnknownSync(Schema.fromJsonString(Queued))(body).messages.map(message => message.text),
          )

          const browser = yield* Effect.acquireRelease(
            Effect.promise(() => chromium.launch({ args: [...browserArgs] })),
            (instance: Browser) => Effect.promise(() => instance.close()),
          )
          const pageErrors: Array<string> = []
          const shoot = (page: Page, name: string) =>
            Effect.gen(function* () {
              if (!screenshots) return
              const directory = path.resolve(import.meta.dirname, '..', 'artifacts', 'multiplayer-composer')
              yield* fs.makeDirectory(directory, { recursive: true })
              yield* Effect.promise(() => page.screenshot({ path: path.join(directory, name), animations: 'disabled' }))
            })
          const open = (viewport: Viewport, label: string) =>
            Effect.gen(function* () {
              const context: BrowserContext = yield* Effect.acquireRelease(
                Effect.promise(() =>
                  browser.newContext({
                    viewport: { width: viewport.width, height: viewport.height },
                    reducedMotion: 'reduce',
                    hasTouch: viewport.touch ?? false,
                    isMobile: viewport.touch ?? false,
                  }),
                ),
                (instance: BrowserContext) => Effect.promise(() => instance.close()),
              )
              const page = yield* Effect.acquireRelease(
                Effect.promise(() => context.newPage()),
                (current: Page) => Effect.promise(() => current.close()),
              )

              page.on('pageerror', error => pageErrors.push(`${label}: ${error.message}`))
              page.setDefaultTimeout(60_000)
              return page
            })
          const desktop = viewports[0] ?? { name: 'desktop', width: 1280, height: 800 }
          const phone = viewports[1] ?? { name: 'phone', width: 390, height: 844, touch: true }

          const sam = yield* open(desktop, 'Sam')
          const login = Schema.decodeUnknownSync(Schema.fromJsonString(MintedLink))(yield* owner('web.login', {}))
          yield* Effect.promise(() => sam.goto(login.link))
          yield* connected(sam)
          yield* openThread(sam, desktop, title, thread)
          const lee = yield* open(phone, 'Lee')
          yield* Effect.promise(() => lee.goto(invitation.link))
          yield* connected(lee)
          yield* openThread(lee, phone, title, thread)
          // Two people watch the thread: both composers bind to its shared draft.
          for (const page of [sam, lee]) yield* Effect.promise(() => sharedField(page).waitFor({ state: 'attached', timeout: 60_000 }))

          // Sam sends; the run parks on the write. Lee's page follows Sam's turn: its seat queues for the agent.
          yield* Effect.promise(() => sam.locator('#message-draft').fill('Fix the login race'))
          yield* shows(lee, 'Fix the login race')
          yield* Effect.promise(() => sam.locator('#send').click())
          yield* Effect.promise(() => sam.locator('#approve').waitFor({ state: 'visible', timeout: 30_000 }))
          yield* Effect.promise(() => lee.locator('#message-draft').fill('Also run the tests'))
          yield* shows(sam, 'Also run the tests')
          // A guest's ceiling holds no `agents.list`: the agent reads by its id, as its messages do on Lee's page.
          yield* Effect.promise(() =>
            lee
              .locator('#send[aria-label="Queue for NOTREcode (Enter)"]')
              .waitFor({ state: 'visible', timeout: 30_000 })
              .catch(async (cause: unknown) => {
                const seat = await lee
                  .locator('[data-part="composer-seat"] button')
                  .getAttribute('aria-label', { timeout: 1_000 })
                  .catch(() => 'no seat')
                throw new Error(
                  `waiting for Lee's Queue for NOTREcode: ${cause instanceof Error ? cause.message.split('\n')[0] : String(cause)} — the seat says ${seat}`,
                )
              }),
          )
          yield* shoot(lee, 'phone-01-queue-for.png')

          // Lee's steer right after Sam's send asks inline; Lee queues instead.
          yield* Effect.promise(() => lee.locator('#steer').click())
          const leeGuard = lee.locator('#steer-guard')
          yield* Effect.promise(() => leeGuard.waitFor({ state: 'visible', timeout: 30_000 }))
          assert.include(yield* Effect.promise(() => leeGuard.innerText()), 'Sam sent just now')
          for (const button of ['#steer-anyway', '#steer-queue']) {
            const box = yield* Effect.promise(() => lee.locator(button).boundingBox())
            assert.isAtLeast(box?.height ?? 0, 44, `${button} is a 44 px target on a phone`)
          }
          yield* shoot(lee, 'phone-02-guard.png')
          yield* Effect.promise(() => lee.locator('#steer-queue').click())
          yield* Effect.promise(() => leeGuard.waitFor({ state: 'detached', timeout: 30_000 }))
          // The queue card reads the queue again on the page that queued.
          yield* Effect.promise(() => lee.locator('[data-queued]', { hasText: 'Also run the tests' }).waitFor({ state: 'visible', timeout: 30_000 }))
          assert.deepStrictEqual(yield* queued, ['Also run the tests'])

          // Sam's steer right after Lee's edit of the shared draft asks the same way.
          yield* Effect.promise(() => lee.locator('#message-draft').fill('And update the changelog'))
          yield* shows(sam, 'And update the changelog')
          yield* Effect.promise(() => sam.locator('#message-draft').press('Alt+Enter'))
          const samGuard = sam.locator('#steer-guard')
          yield* Effect.promise(() => samGuard.waitFor({ state: 'visible', timeout: 30_000 }))
          assert.include(yield* Effect.promise(() => samGuard.innerText()), 'Lee changed the draft just now')
          yield* shoot(sam, 'desktop-01-guard.png')

          // Both press Queue on that one revision at once: it queues once.
          yield* Effect.promise(() => Promise.all([sam.locator('#steer-queue').click(), lee.locator('#send').click()]))
          // The page whose claim won reads the queue again; the other one sent nothing.
          yield* Effect.promise(() =>
            Promise.any(
              [sam, lee].map(page =>
                page.locator('[data-queued]', { hasText: 'And update the changelog' }).first().waitFor({ state: 'visible', timeout: 30_000 }),
              ),
            ),
          )
          yield* shoot(sam, 'desktop-02-once.png')
          yield* shoot(lee, 'phone-03-once.png')
          assert.deepStrictEqual(yield* queued, ['Also run the tests', 'And update the changelog'], 'one revision, one queued message')
          const overflow = yield* Effect.promise(() =>
            lee.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth })),
          )
          assert.strictEqual(overflow.scroll, overflow.client, 'the phone page does not scroll sideways at 390 px')
          assert.deepStrictEqual(pageErrors, [], 'no page errors on either page')
        }).pipe(Effect.scoped),
      // A whole web build, a real `notre serve`, two Chromium contexts, a shared draft and a run parked on its approval.
      240_000,
    )
  })
})
