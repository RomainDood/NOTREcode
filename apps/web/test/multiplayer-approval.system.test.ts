import { assert, describe, it } from '@effect/vitest'
import * as NodeSocketServer from '@effect/platform-node/NodeSocketServer'
import { chromium, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { Effect, FileSystem, Option, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { platform, servedBundle, setupLeft, stopSupervisorOnClose, type Viewport } from '@notrecode/web-testing'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * Multiplayer M5 on the real app (research/multiplayer-web-2026-12-06.md): the phone approval from an invitation to
 * everyone's receipt. One real `notre serve`, the owner's page at 1280 px and a member invitation's page (named Bea, allowed
 * to approve) at 390 px on one thread whose run parks on a write. Bea approves on her phone; both pages then read
 * "Approved by Bea" where the buttons were, and the owner never pressed anything.
 * The second case is D22 and M6: a link's viewer reads the parked call redacted while the owner reads it bound to its
 * directory and approves it.
 * `NOTRECODE_SCREENSHOTS=1` writes `apps/web/artifacts/multiplayer-approval-{phone-01-asked,phone-02-approved,desktop-02-receipt,phone-03-viewer-redacted,desktop-03-bound}.png`,
 * and M10's `apps/web/artifacts/multiplayer-inbox-{desktop-01-needs-action,phone-01-needs-action,phone-02-cleared}.png`: Sam at 1280 and
 * Lee at 390 (shared with approve) find the ask in Needs action, Carol (read only) never does, and Sam's answer clears it.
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
const InboxKinds = Schema.Struct({ items: Schema.Array(Schema.Struct({ kind: Schema.String })) })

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

/**
 * One real `notre serve` whose owner turn parks on a file write, one invitation minted with `invite`, and a Chromium to open
 * pages in. Every page and the server end with the test's scope.
 */
/** What `invites.create` is asked for besides the thread. */
interface InviteAsk {
  readonly target: 'person' | 'anyone'
  readonly role?: 'viewer' | 'commenter' | 'member'
  readonly approve?: boolean
  readonly name?: string
}

const multiplayerSession = (invite: InviteAsk) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-multiplayer-approval-' })
    const serveHome = path.join(scratch, 'serve-home')
    const outside = path.join(scratch, 'outside')
    const scriptFile = path.join(scratch, 'turns.json')
    for (const directory of [serveHome, outside]) yield* fs.makeDirectory(directory, { recursive: true })
    // The owner's turn asks for a file write: a mutation, so the run parks on an approval.
    yield* fs.writeFileString(
      scriptFile,
      JSON.stringify([{ toolCalls: [{ name: 'fs_write', params: { path: 'notes.txt', content: 'token=sk-live-123\n' } }] }, { text: ['Written.'] }]),
    )
    const ownerToken = `owner-${WallClock.randomId()}`
    // Two people the owner shares the thread with by name (M10): Lee may approve, Carol only reads.
    const people = { lee: `lee-${WallClock.randomId()}`, carol: `carol-${WallClock.randomId()}` }
    const port = yield* reservePort
    const publicUrl = `http://${tailnetHost}:${String(port)}`
    yield* fs.writeFileString(
      path.join(serveHome, 'config.json'),
      `${JSON.stringify(
        setupLeft({
          participant: { id: 'owner', kind: 'human' },
          server: {
            host: '127.0.0.1',
            port,
            tokens: [
              { token: 'secret:OWNER', participant: { id: 'owner', kind: 'human' } },
              { token: 'secret:LEE', participant: { id: 'lee', kind: 'human' } },
              { token: 'secret:CAROL', participant: { id: 'carol', kind: 'human' } },
            ],
            expose: ['@default', '@ui', '@admin'],
          },
          plugins: {
            builtin: {
              'web-auth': { config: { publicUrl } },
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
        env: {
          NOTRECODE_SECRET_OWNER: ownerToken,
          NOTRECODE_SECRET_LEE: people.lee,
          NOTRECODE_SECRET_CAROL: people.carol,
          NOTRECODE_SCRIPTED_MODEL: scriptFile,
        },
      }),
      ({ child }) => child.kill().pipe(Effect.ignore),
    )
    const browser = yield* Effect.acquireRelease(
      Effect.promise(() => chromium.launch({ args: [...browserArgs] })),
      (instance: Browser) => Effect.promise(() => instance.close()),
    )
    const pageErrors: Array<string> = []
    /** Every websocket frame and HTTP body each page received, raw: what reached that person's browser. */
    const traffic = new Map<Page, Array<string>>()
    const shoot = (page: Page, name: string) =>
      Effect.gen(function* () {
        if (!screenshots) return
        const directory = path.resolve(import.meta.dirname, '..', 'artifacts')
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
        const received: Array<string> = []
        traffic.set(page, received)
        page.on('websocket', socket =>
          socket.on('framereceived', frame => received.push(typeof frame.payload === 'string' ? frame.payload : frame.payload.toString('utf8'))),
        )
        page.on('response', response => {
          response.text().then(
            body => received.push(body),
            () => undefined,
          )
        })
        page.setDefaultTimeout(60_000)
        return page
      })

    const title = 'Pairing'
    const thread = Schema.decodeUnknownSync(Schema.fromJsonString(CreatedThread))(
      yield* callOk({ url: serve.url, token: ownerToken, operation: 'threads.create', body: { title } }),
    )
    const invitation = Schema.decodeUnknownSync(Schema.fromJsonString(MintedLink))(
      yield* callOk({ url: serve.url, token: ownerToken, operation: 'invites.create', body: { thread: thread.id, ...invite } }),
    )
    const desktop = viewports[0] ?? { name: 'desktop', width: 1280, height: 800 }
    const phone = viewports[1] ?? { name: 'phone', width: 390, height: 844, touch: true }

    /** The owner's page at 1280 px, its turn sent and parked on the write. */
    const ownerParked = Effect.gen(function* () {
      const owner = yield* open(desktop, 'owner desktop')
      const ownerLink = Schema.decodeUnknownSync(Schema.fromJsonString(MintedLink))(
        yield* callOk({ url: serve.url, token: ownerToken, operation: 'web.login', body: {} }),
      )
      yield* Effect.promise(() => owner.goto(ownerLink.link))
      yield* connected(owner)
      yield* openThread(owner, desktop, title, thread.id)
      yield* Effect.promise(() => owner.fill('#message-draft', 'Write the notes'))
      yield* Effect.promise(() => owner.locator('#send').click())
      yield* Effect.promise(() => owner.locator('#approve').waitFor({ state: 'visible', timeout: 30_000 }))

      return owner
    })

    /** The guest's page at 390 px, opened from the invitation on the thread. */
    const guestOnPhone = (label: string) =>
      Effect.gen(function* () {
        const guest = yield* open(phone, label)
        yield* Effect.promise(() => guest.goto(invitation.link))
        yield* connected(guest)
        yield* openThread(guest, phone, title, thread.id)

        return guest
      })

    const receipt = (page: Page, name: string) =>
      Effect.promise(() =>
        page
          .locator('#run-decided', { hasText: `Approved by ${name}` })
          .waitFor({ state: 'visible', timeout: 30_000 })
          .catch(async (cause: unknown) => {
            const drew = await page
              .locator('#run-control')
              .innerText({ timeout: 1_000 })
              .catch(() => 'no run control')
            throw new Error(`waiting for the receipt: ${cause instanceof Error ? cause.message.split('\n')[0] : String(cause)} — drew ${drew}`)
          }),
      )

    const noSidewaysScroll = (page: Page) =>
      Effect.gen(function* () {
        const overflow = yield* Effect.promise(() =>
          page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth })),
        )
        assert.strictEqual(overflow.scroll, overflow.client, 'the phone page does not scroll sideways at 390 px')
      })

    const receivedBy = (page: Page) => (traffic.get(page) ?? []).join('\n')

    /** The owner shares the thread with one person by name, with these rights. */
    const share = (person: keyof typeof people, rights: ReadonlyArray<string>) =>
      callOk({ url: serve.url, token: ownerToken, operation: 'threads.share', body: { thread: thread.id, with: person, rights } })

    /** A person's own page, signed in with a login link minted by their token. */
    const personOn = (person: keyof typeof people, viewport: Viewport) =>
      Effect.gen(function* () {
        const page = yield* open(viewport, `${person} ${viewport.name}`)
        const link = Schema.decodeUnknownSync(Schema.fromJsonString(MintedLink))(
          yield* callOk({ url: serve.url, token: people[person], operation: 'web.login', body: {} }),
        )
        yield* Effect.promise(() => page.goto(link.link))
        yield* connected(page)

        return page
      })

    /** Which kinds a person's Needs action tab lists, read over HTTP as that person. */
    const needsActionOf = (person: keyof typeof people | 'owner') =>
      Effect.map(
        callOk({ url: serve.url, token: person === 'owner' ? ownerToken : people[person], operation: 'inbox.list', body: { view: 'needs-action' } }),
        body => Schema.decodeUnknownSync(Schema.fromJsonString(InboxKinds))(body).items.map(item => item.kind),
      )

    return { outside, shoot, pageErrors, ownerParked, guestOnPhone, receipt, noSidewaysScroll, receivedBy, share, personOn, needsActionOf }
  })

describe('web: multiplayer approval receipt', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a member guest approves on a phone and everyone reads Approved by her name',
      () =>
        Effect.gen(function* () {
          const session = yield* multiplayerSession({ role: 'member', approve: true, target: 'person', name: 'Bea' })
          const owner = yield* session.ownerParked

          // Bea opens her invitation on a phone and lands on the thread with the call waiting for her.
          const bea = yield* session.guestOnPhone('bea phone')
          const approve = bea.locator('#approve')
          yield* Effect.promise(() => approve.waitFor({ state: 'visible', timeout: 30_000 }))
          const box = yield* Effect.promise(() => approve.boundingBox())
          assert.isAtLeast(box?.height ?? 0, 44, 'Approve is a 44 px target on a phone')
          yield* session.shoot(bea, 'multiplayer-approval-phone-01-asked.png')

          // She approves: her page and the owner's read who answered, in place of the buttons.
          yield* Effect.promise(() => approve.click())
          for (const page of [bea, owner]) {
            yield* session.receipt(page, 'Bea')
            assert.strictEqual(yield* Effect.promise(() => page.locator('#approve, #reject').count()), 0, 'the buttons are gone for everyone')
          }
          assert.notInclude(yield* Effect.promise(() => owner.locator('#run-decided').innerText()), 'guest:', 'the receipt names Bea, never her id')
          yield* session.shoot(bea, 'multiplayer-approval-phone-02-approved.png')
          yield* session.shoot(owner, 'multiplayer-approval-desktop-02-receipt.png')
          yield* session.noSidewaysScroll(bea)
          assert.deepStrictEqual(session.pageErrors, [], 'no page errors on any page')
        }).pipe(Effect.scoped),
      // A whole web build, a real `notre serve`, two Chromium contexts and a scripted turn parking on its approval.
      240_000,
    )

    // M10 (plans/work/multiplayer.md §8.7): an approval reaches only the people who may decide it, in their bell's Needs
    // action tab, and leaves it for all of them once anyone answers.
    it.effect(
      'Needs action reaches the people who may approve, never a reader, and clears for everyone once the owner answers',
      () =>
        Effect.gen(function* () {
          const session = yield* multiplayerSession({ target: 'anyone' })
          yield* session.share('lee', ['read', 'queue', 'approve'])
          yield* session.share('carol', ['read'])
          const owner = yield* session.ownerParked

          // Sam's bell at 1280: the ask waits in Needs action (read already, since Sam has the thread open).
          yield* Effect.promise(() => owner.locator('[data-rail-foot] #open-notifications').click())
          yield* Effect.promise(() => owner.locator('[data-inbox-popover] [data-inbox-filter="needs-action"]').click())
          yield* Effect.promise(() =>
            owner.locator('[data-inbox-popover] [data-inbox-row]', { hasText: 'Approval needed' }).waitFor({ state: 'visible', timeout: 30_000 }),
          )
          yield* session.shoot(owner, 'multiplayer-inbox-desktop-01-needs-action.png')
          yield* Effect.promise(() => owner.keyboard.press('Escape'))

          // Lee at 390, shared with approve: the same ask in his sheet's Needs action tab.
          const lee = yield* session.personOn('lee', viewports[1] ?? { name: 'phone', width: 390, height: 844, touch: true })
          yield* Effect.promise(() => lee.locator('button', { hasText: /^Menu$/u }).click())
          // Lee is not in the thread: the ask is unread and the pill wears the danger tone.
          yield* Effect.promise(() => lee.locator('[data-badge="open-notifications"][data-tone="danger"]:visible').waitFor({ timeout: 30_000 }))
          yield* Effect.promise(() => lee.locator('#open-notifications:visible').click())
          const sheet = lee.locator('[data-inbox-popover][role="dialog"]')
          yield* Effect.promise(() => sheet.locator('[data-inbox-filter="needs-action"]').click())
          yield* Effect.promise(() => sheet.locator('[data-inbox-row]', { hasText: 'Approval needed' }).waitFor({ state: 'visible', timeout: 30_000 }))
          const tab = yield* Effect.promise(() => sheet.locator('[data-inbox-filter="needs-action"]').boundingBox())
          assert.isAtLeast(tab?.height ?? 0, 44, 'a tab is a 44 px target on a phone')
          yield* session.shoot(lee, 'multiplayer-inbox-phone-01-needs-action.png')
          // Carol only reads the thread: she is never asked.
          assert.deepStrictEqual(yield* session.needsActionOf('carol'), [])
          assert.deepStrictEqual(yield* session.needsActionOf('lee'), ['needsApproval'])

          // Sam approves: the ask leaves Lee's open sheet live, and nobody's Needs action holds it.
          yield* Effect.promise(() => owner.locator('#approve').click())
          yield* session.receipt(owner, '')
          yield* Effect.promise(() => sheet.locator('text=Nothing needs you.').waitFor({ state: 'visible', timeout: 30_000 }))
          yield* session.shoot(lee, 'multiplayer-inbox-phone-02-cleared.png')
          for (const person of ['owner', 'lee', 'carol'] as const) assert.deepStrictEqual(yield* session.needsActionOf(person), [], person)
          yield* session.noSidewaysScroll(lee)
          assert.deepStrictEqual(session.pageErrors, [], 'no page errors on any page')
        }).pipe(Effect.scoped),
      // A whole web build, a real `notre serve`, two Chromium contexts and a scripted turn parking on its approval.
      240_000,
    )

    // D22, D24 and M6 (plans/work/multiplayer.md): a link's viewer (D17's default) reads the call redacted, and the
    // server never sends the arguments to the viewer's browser at all; the owner reads them with the agent and directory,
    // and approves the request the card showed.
    it.effect(
      'a viewer reads the arguments redacted, never receives them on the wire, while the owner reads them and approves',
      () =>
        Effect.gen(function* () {
          const session = yield* multiplayerSession({ target: 'anyone' })
          const owner = yield* session.ownerParked
          assert.include(yield* Effect.promise(() => owner.locator('#approval-preview').innerText()), 'sk-live-123', 'the owner reads the change')
          // The folder reads short on the card (its last two names); the whole path stays in its tooltip.
          assert.include(
            (yield* Effect.promise(() => owner.locator('#approval-where').getAttribute('data-tip'))) ?? '',
            session.outside,
            'the card names the working directory',
          )
          assert.strictEqual(yield* Effect.promise(() => owner.locator('#approval-target').innerText()), 'notes.txt', 'and the file the write targets')

          const viewer = yield* session.guestOnPhone('viewer phone')
          yield* Effect.promise(() => viewer.locator('#approval-waiting').waitFor({ state: 'visible', timeout: 30_000 }))
          assert.strictEqual(yield* Effect.promise(() => viewer.locator('#approval-args').innerText()), '[redacted:arguments]')
          assert.include(yield* Effect.promise(() => viewer.locator('#approval-args-hidden').innerText()), 'Arguments hidden')
          assert.notInclude(yield* Effect.promise(() => viewer.locator('#run-control').innerText()), 'sk-live-123', 'never on the viewer card')
          assert.strictEqual(yield* Effect.promise(() => viewer.locator('#approve, #reject').count()), 0, 'a viewer has no answers')
          assert.strictEqual(yield* Effect.promise(() => viewer.locator('#approval-target').count()), 0, 'nor the file it targets')
          yield* session.shoot(viewer, 'multiplayer-approval-phone-03-viewer-redacted.png')
          yield* session.shoot(owner, 'multiplayer-approval-desktop-03-bound.png')

          yield* Effect.promise(() => owner.locator('#approve').click())
          yield* session.receipt(viewer, '')
          yield* session.receipt(owner, '')
          // D24: every frame and body that reached the viewer's browser, before and after the decision; the owner's page,
          // captured the same way, proves the capture sees the arguments when they are sent.
          assert.include(session.receivedBy(owner), 'sk-live-123', 'the owner’s socket carries the arguments')
          assert.notInclude(session.receivedBy(viewer), 'sk-live-123', 'nothing the viewer’s browser received carries them')
          assert.include(session.receivedBy(viewer), '[redacted:arguments]', 'the viewer receives the call, redacted')
          yield* session.noSidewaysScroll(viewer)
          assert.deepStrictEqual(session.pageErrors, [], 'no page errors on any page')
        }).pipe(Effect.scoped),
      240_000,
    )
  })
})
