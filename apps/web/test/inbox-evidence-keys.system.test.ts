// @vitest-environment happy-dom
import * as NodeServices from '@effect/platform-node/NodeServices'
import { chromium, type Page } from '@playwright/test'
import { makeNodeHttpServer } from '@notrecode/transport'
import { Component } from '@effect/ui'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { InboxItem } from '@notrecode/inbox/contracts'
import { Effect, FileSystem, Layer, Path, Schema } from 'effect'
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { build } from 'vite'
import scenes from '../../../plugins/inbox/ui/scenes.ts'
import { SceneIndex, type SceneIndexEntry } from '../../../tooling/ui-scenes/discovery.ts'
import { SceneKernel } from '../../../tooling/ui-scenes/kernel.ts'
import { KernelClient } from '../src/web/kernel-client.ts'
import { Decide, InboxMessage, Load, NotificationInboxNoDeps } from '@notrecode/inbox/ui/notifications'
import { Link } from '../sandbox/model.ts'
import { sandboxViteConfig } from '../sandbox/vite-config.ts'
import { writeScreenshotReported } from '@notrecode/web-testing'

/**
 * The evidence well of a Notifications row (work order G4): the block a row's body scrolls in keeps its evidence reachable
 * from the keyboard — a named region a reader tabs to, whose `End` and `Home` move the evidence and never the panel around
 * it — and it is a tab stop only while its evidence overflows, so a short row adds nothing to the tab order but the
 * decisions it carries. Nothing on a reading key decides anything: the two buttons stay the only way to answer a row.
 *
 * Two halves, because the well is two things. The first is markup, and a scene proves it: the well names the row it
 * belongs to (`aria-labelledby`), and the row's title is what that name resolves to. The second is layout and focus, and
 * only a browser answers it: the test builds the scene viewer in memory with one extra scene — the phone scene's rows,
 * the sign-in request carrying the long body a real notification can carry, and a short mention beside it — and at 390 px
 * tabs into the panel, presses `End`, and reads where the evidence and the page sit afterwards.
 *
 * The long body is declared here rather than in `plugins/inbox/ui/scenes.ts` because every shipped scene's evidence is
 * two lines at 390 px: no scene fills the 128 px well, and the plugin's declaration file belongs to its own surface.
 * `NOTRECODE_SCREENSHOTS=1` refreshes the reference pictures under `artifacts/g2-inbox-evidence/`.
 */

/** The record whose evidence fills the well at 390 px and fits it at 1280: a body a producer can really send. */
const longBody =
  'The visit came from a browser behind the office network, and it asked for the match code twice before the first answer ' +
  'arrived. The request was signed by the web-app plugin, which kept the two attempts and the address they came from. ' +
  'The second attempt carried the same code, so the panel says so rather than counting it as another visitor. Nothing is ' +
  'decided until someone reads this and picks Approve or Deny, and the request expires five minutes after it was made.'

const sceneOf = (id: string) => {
  const found = scenes.scenes.find(each => each.id === id)
  assert.isDefined(found, `scene ${id} is declared`)
  return found
}

const itemsOf = (id: string): ReadonlyArray<InboxItem> => {
  const fixture = sceneOf(id).fixtures.find(each => each.operation === 'inbox.list')
  assert.isDefined(fixture, `scene ${id} answers inbox.list`)
  return Schema.decodeUnknownSync(Schema.Struct({ items: Schema.Array(InboxItem) }))(fixture.reply.ok ? fixture.reply.output : undefined).items
}

/** The rows the browser case draws: the sign-in request's own row with a body that fills the well, and a short mention. */
const longRecord = (): ReadonlyArray<InboxItem> => {
  const rows = itemsOf('inbox-phone')
  const signIn = rows.find(row => row.id === 'inbox-web-access')
  const mention = rows.find(row => row.id === 'inbox-mention')
  assert.isDefined(signIn, 'the phone scene carries the sign-in request')
  assert.isDefined(mention, 'the phone scene carries the mention')
  return [{ ...signIn, body: longBody }, mention]
}

/** The one scene this file adds to the viewer's index: data only, so the page loads no module its own scenes do not. */
const evidenceScene = {
  id: 'inbox-evidence',
  label: 'One notification with long evidence and one short mention',
  state: 'populated' as const,
  viewport: 'phone' as const,
  fixtures: [{ operation: 'inbox.list', reply: { ok: true as const, output: { items: longRecord() } } }],
}

/** The discovered index plus that scene, under the plugin that renders it: the viewer builds from this, on disk unchanged. */
const indexWithEvidence = (index: ReadonlyArray<SceneIndexEntry>): ReadonlyArray<SceneIndexEntry> =>
  index.map(entry => (entry.scenes.plugin === 'inbox' ? { ...entry, scenes: { plugin: 'inbox', scenes: [...entry.scenes.scenes, evidenceScene] } } : entry))

/**
 * The viewer, built in memory for that index. `serve.ts` reads the repository from its own module URL, which belongs to the
 * script that runs it, not to a test module — so the root is read here (`apps/web/test` up three) and the build made here,
 * with the config the viewer's server uses. Nothing is read from or written to the checkout: the build's own output is
 * the page.
 */
const buildViewer = (index: ReadonlyArray<SceneIndexEntry>) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const root = path.resolve(import.meta.dirname, '../../..')
    const result = yield* Effect.promise(() => build(sandboxViteConfig({ root, index, cacheDir: path.join(root, 'node_modules/.cache/notrecode-sandbox') })))

    const outputs = Array.isArray(result) ? result : 'output' in result ? [result] : []
    return outputs.flatMap(output =>
      output.output.map(file => ({
        fileName: file.fileName,
        text: file.type === 'asset' ? (typeof file.source === 'string' ? file.source : new TextDecoder().decode(file.source)) : file.code,
      })),
    )
  })

/** What `serve.ts` serves, for the built files of that index: the page for `/`, the file a URL names, the page otherwise. */
const serve = (files: ReadonlyArray<{ readonly fileName: string; readonly text: string }>) =>
  Effect.gen(function* () {
    const server = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' })
    yield* server.serve(
      Effect.flatMap(HttpServerRequest.HttpServerRequest, request => {
        const path = new URL(request.url, 'http://sandbox.invalid').pathname.replace(/^\//u, '')
        const found = files.find(file => file.fileName === (path === '' ? 'index.html' : path)) ?? files.find(file => file.fileName === 'index.html')
        if (found === undefined) return Effect.succeed(HttpServerResponse.text('the viewer built no index.html', { status: 500 }))
        const type = found.fileName.endsWith('.css')
          ? 'text/css; charset=utf-8'
          : found.fileName.endsWith('.html')
            ? 'text/html; charset=utf-8'
            : 'text/javascript; charset=utf-8'
        return Effect.succeed(HttpServerResponse.text(found.text, { headers: { 'content-type': type, 'cache-control': 'no-store' } }))
      }),
    )

    return HttpServer.formatAddress(server.address)
  })

/** The well of one row, as the browser sees it: the box it scrolls inside, and the text it holds. */
const wellOf = (page: Page, item: string) =>
  Effect.promise(() =>
    page.evaluate(selector => {
      const well = document.querySelector<HTMLElement>(selector)
      if (well === null) return undefined
      return {
        clientHeight: well.clientHeight,
        scrollHeight: well.scrollHeight,
        scrollTop: well.scrollTop,
        text: well.textContent ?? '',
      }
    }, `[data-inbox-item="${item}"] [data-part="evidence"]`),
  )

/** Every element a Tab reaches from the top of the page, as the row and part it belongs to. */
const stops = (page: Page, presses: number) =>
  Effect.gen(function* () {
    yield* Effect.promise(() => page.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : undefined)))
    const seen: Array<string> = []
    for (let press = 0; press < presses; press += 1) {
      yield* Effect.promise(() => page.keyboard.press('Tab'))
      seen.push(
        yield* Effect.promise(() =>
          page.evaluate(() => {
            const active = document.activeElement
            if (!(active instanceof HTMLElement)) return 'body'
            const row = active.closest('[data-inbox-item]')?.getAttribute('data-inbox-item')
            if (row === undefined || row === null) return active.tagName.toLowerCase()
            const part = active.getAttribute('data-part') ?? active.getAttribute('data-decision') ?? active.tagName.toLowerCase()
            return `${row}:${part}`
          }),
        ),
      )
    }

    return seen
  })

/**
 * Waits until the browser has finished moving a well's evidence. `End`, `Home` and the arrows scroll smoothly, so the box
 * settles a frame or two after the key: this waits on the box's own state, never on a sleep.
 */
const settle = (page: Page, item: string, at: 'start' | 'end') =>
  Effect.promise(() =>
    page.waitForFunction(
      input => {
        const well = document.querySelector<HTMLElement>(input.selector)
        if (well === null) return false
        return input.at === 'end' ? well.scrollTop + well.clientHeight >= well.scrollHeight - 1 : well.scrollTop === 0
      },
      { selector: `[data-inbox-item="${item}"] [data-part="evidence"]`, at },
      { timeout: 5_000 },
    ),
  )

/** The stop a Shift+Tab reaches from `selector`: what the browser counts as the one before the element it matches. */
const previousStop = (page: Page, selector: string) =>
  Effect.gen(function* () {
    yield* Effect.promise(() => page.locator(selector).focus())
    yield* Effect.promise(() => page.keyboard.press('Shift+Tab'))
    return yield* Effect.promise(() =>
      page.evaluate(() => {
        const active = document.activeElement
        if (!(active instanceof HTMLElement)) return 'body'
        const row = active.closest('[data-inbox-item]')?.getAttribute('data-inbox-item')
        const part = active.getAttribute('data-part') ?? active.getAttribute('data-decision') ?? active.tagName.toLowerCase()
        return row === undefined || row === null ? part : `${row}:${part}`
      }),
    )
  })

/**
 * Writes one committed reference picture: this surface's captures live in their own directory, and the picture is the panel
 * itself — the frame is clipped to the island both widths, because the evidence is what the well does, not the viewer's
 * list of scenes beside it.
 */
const shoot = (page: Page, name: string) => {
  if (globalThis.process?.env.NOTRECODE_SCREENSHOTS !== '1') return Effect.void
  return Effect.gen(function* () {
    const path = yield* Path.Path
    const fs = yield* FileSystem.FileSystem
    const directory = path.join(path.resolve(import.meta.dirname, '..'), 'artifacts', 'g2-inbox-evidence')
    yield* fs.makeDirectory(directory, { recursive: true })
    const island = page.locator('#scene-frame [data-scene-island]')
    yield* Effect.promise(() => island.scrollIntoViewIfNeeded())
    const box = yield* Effect.promise(() => island.boundingBox())
    if (box === null) throw new Error('the page drew no island to clip the picture to')
    // `fullPage` so a clip taller than the window is the island's whole box, as the scene captures do it.
    const bytes = yield* Effect.promise(() => page.screenshot({ animations: 'disabled', clip: box, fullPage: true }))
    yield* writeScreenshotReported({ file: path.join(directory, name), bytes })
  })
}

/** The panel as the page mounts it: the real island, reading the phone scene's fake kernel as its connection. */
const inboxOn = () =>
  NotificationInboxNoDeps.pipe(
    Component.provide([
      Load.layer,
      Decide.layer,
      Layer.succeed(
        KernelClient,
        KernelClient.of(Effect.runSync(SceneKernel.make({ scene: 'inbox-phone', fixtures: sceneOf('inbox-phone').fixtures })).client),
      ),
    ]),
  )

describe('the Notifications evidence well', () => {
  it('names the well after the row it belongs to, and nothing else', () => {
    const rows = itemsOf('inbox-phone')
    const signIn = rows[0]
    assert.isDefined(signIn, 'the phone scene opens with the sign-in request')
    // `start` is `make` without the end check: this case is about the markup a row draws, not about work it started.
    const panel = HtmlScene.start(inboxOn(), {})
    panel
      .resolve(Load, InboxMessage.Loaded({ items: [...rows] }))
      // The well is a region a reader can be told they are in, and the name it reads is the row's own title.
      .expect(Locator.inside(Locator.attr('data-inbox-item', signIn.id), Locator.attr('data-part', 'evidence')))
      .toHaveAccessibleName(signIn.title)
      .expect(Locator.inside(Locator.attr('data-inbox-item', signIn.id), Locator.attr('data-part', 'evidence')))
      .toHaveAttribute('role', 'group')
  })

  it.layer(NodeServices.layer, { excludeTestServices: true })(it => {
    it.effect(
      'at 390 px a keyboard scrolls the long record evidence with End and Home, adds no stop for a short row, and decides nothing',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const root = path.resolve(import.meta.dirname, '../../..')
          const files = yield* buildViewer(indexWithEvidence(yield* SceneIndex.discover(root)))
          const url = yield* serve(files)
          const browser = yield* Effect.acquireRelease(
            Effect.promise(() => chromium.launch()),
            closed => Effect.promise(() => closed.close()),
          )
          const open = (viewport: { readonly width: number; readonly height: number }, scheme: 'light' | 'dark') =>
            Effect.promise(() =>
              browser.newPage({ viewport, reducedMotion: 'reduce', colorScheme: scheme, isMobile: viewport.width === 390, hasTouch: viewport.width === 390 }),
            )
          const page = yield* Effect.acquireRelease(open({ width: 390, height: 844 }, 'dark'), closed => Effect.promise(() => closed.close()))
          const errors: Array<string> = []
          page.on('pageerror', error => errors.push(error.message))
          yield* Effect.promise(() => page.goto(`${url}${Link.deepLink({ scene: evidenceScene.id, viewport: '390', scheme: 'dark' })}`))
          // A mounted frame whose two rows are drawn: the scene's own state, not a sleep.
          yield* Effect.promise(() => page.locator('#scene-frame[data-scene-mount="mounted"] #notification-inbox li').nth(1).waitFor({ timeout: 0 }))

          const long = yield* wellOf(page, 'inbox-web-access')
          const short = yield* wellOf(page, 'inbox-mention')
          if (long === undefined || short === undefined) throw new Error('the frame drew no evidence well')
          // The browser, not a stylesheet, says which of the two overflows: that is what makes one a scroll region.
          assert.isAbove(long.scrollHeight, long.clientHeight + 1, 'the long record fills its well at 390 px')
          assert.isAtMost(short.scrollHeight, short.clientHeight + 1, 'the short record fits its well at 390 px')

          // The tab order: the long row itself (a thread-less row holds the focus for the arrow keys), its well — the browser
          // gives a scroll region a stop only while it overflows — then its two decisions, and the short row's evidence is
          // skipped: the next stop is the short row's thread link.
          const reached = yield* stops(page, 5)
          assert.deepStrictEqual(reached, [
            'inbox-web-access:li',
            'inbox-web-access:evidence',
            'inbox-web-access:approve',
            'inbox-web-access:deny',
            'inbox-mention:title',
          ])

          // The stop it lands on is named after the row: what a screen reader says when the tab order arrives here.
          const spoken = yield* Effect.promise(() => page.locator('[data-inbox-item="inbox-web-access"] [data-part="evidence"]').ariaSnapshot())
          assert.include(spoken, 'group', 'the well is a region of its own')
          assert.include(spoken, 'Someone asks to sign in', `the well is named by its row: ${spoken}`)

          // `End` shows the last line of the evidence and leaves the panel around it where its reader left it.
          yield* Effect.promise(() => page.locator('[data-inbox-item="inbox-web-access"] [data-part="evidence"]').focus())
          const pageScroll = yield* Effect.promise(() => page.evaluate(() => ({ window: window.scrollY, panel: document.scrollingElement?.scrollTop ?? 0 })))
          yield* Effect.promise(() => page.keyboard.press('End'))
          yield* settle(page, 'inbox-web-access', 'end')
          const ended = yield* wellOf(page, 'inbox-web-access')
          if (ended === undefined) throw new Error('End unmounted the well')
          assert.isAtLeast(ended.scrollTop + ended.clientHeight, ended.scrollHeight - 1, 'End reveals the last line of the evidence')
          assert.include(ended.text, 'five minutes after it was made', 'the last line of the record is on screen')
          assert.deepStrictEqual(
            yield* Effect.promise(() => page.evaluate(() => ({ window: window.scrollY, panel: document.scrollingElement?.scrollTop ?? 0 }))),
            pageScroll,
            'End scrolls the evidence, not the app',
          )
          yield* shoot(page, 'inbox-evidence-04-phone-dark.png')
          yield* Effect.promise(() => page.keyboard.press('Home'))
          yield* settle(page, 'inbox-web-access', 'start')
          const homed = yield* wellOf(page, 'inbox-web-access')
          assert.strictEqual(homed?.scrollTop, 0, 'Home returns to the first line of the evidence')

          // No key decided anything: no notice, no refusal, both decisions still there and still pressable.
          yield* Effect.promise(() =>
            page.locator('#notification-inbox [role="status"], #notification-inbox [role="alert"]').first().waitFor({ state: 'detached', timeout: 1_000 }),
          )
          assert.strictEqual(
            yield* Effect.promise(() => page.locator('#notification-inbox [role="status"], #notification-inbox [role="alert"]').count()),
            0,
            'a reading key decided nothing',
          )
          assert.deepStrictEqual(
            yield* Effect.promise(() =>
              page.locator('#notification-inbox [data-inbox-item]').evaluateAll(rows => rows.map(row => row.getAttribute('data-inbox-item'))),
            ),
            ['inbox-web-access', 'inbox-mention'],
            'the rows are the ones the read answered',
          )
          assert.deepStrictEqual(
            yield* Effect.promise(() =>
              page.locator('[data-inbox-item="inbox-web-access"] [data-decision]').evaluateAll(nodes => nodes.map(node => node.getAttribute('data-decision'))),
            ),
            ['approve', 'deny'],
            'the decisions keep their order',
          )
          assert.strictEqual(
            yield* Effect.promise(() => page.locator('[data-inbox-item="inbox-web-access"] [data-decision][disabled]').count()),
            0,
            'no decision is left busy',
          )

          // One page per scheme, at both widths: the well the keyboard reads, in the two pictures a reference embeds.
          yield* Effect.promise(() => page.close())
          const light = yield* Effect.acquireRelease(open({ width: 390, height: 844 }, 'light'), closed => Effect.promise(() => closed.close()))
          yield* Effect.promise(() => light.goto(`${url}${Link.deepLink({ scene: evidenceScene.id, viewport: '390', scheme: 'light' })}`))
          yield* Effect.promise(() => light.locator('#scene-frame[data-scene-mount="mounted"] #notification-inbox li').nth(1).waitFor({ timeout: 0 }))
          yield* Effect.promise(() => light.locator('[data-inbox-item="inbox-web-access"] [data-part="evidence"]').focus())
          yield* Effect.promise(() => light.keyboard.press('End'))
          // The same settled last line the dark picture shows: a capture taken mid-scroll is a different picture each run.
          yield* settle(light, 'inbox-web-access', 'end')
          yield* shoot(light, 'inbox-evidence-03-phone-light.png')
          yield* Effect.promise(() => light.close())
          for (const scheme of ['light', 'dark'] as const) {
            const wide = yield* Effect.acquireRelease(open({ width: 1280, height: 800 }, scheme), closed => Effect.promise(() => closed.close()))
            yield* Effect.promise(() => wide.goto(`${url}${Link.deepLink({ scene: evidenceScene.id, viewport: '1280', scheme })}`))
            yield* Effect.promise(() => wide.locator('#scene-frame[data-scene-mount="mounted"] #notification-inbox li').nth(1).waitFor({ timeout: 0 }))
            // At a desktop width the same body fits its well, so the well is not a stop there: the picture shows the whole
            // record, and Shift+Tab from its first decision lands before the evidence rather than inside it.
            const fits = yield* wellOf(wide, 'inbox-web-access')
            if (fits === undefined) throw new Error('the desktop frame drew no evidence well')
            assert.isAtMost(fits.scrollHeight, fits.clientHeight + 1, 'the same record fits a desktop well')
            assert.notStrictEqual(
              yield* previousStop(wide, '[data-inbox-item="inbox-web-access"] [data-decision="approve"]'),
              'inbox-web-access:evidence',
              'a well that fits is not a tab stop',
            )
            yield* shoot(wide, `inbox-evidence-0${scheme === 'light' ? 1 : 2}-desktop-${scheme}.png`)
            yield* Effect.promise(() => wide.close())
          }
          assert.deepStrictEqual(errors, [], 'the page reported no error')
        }),
      // One viewer build in memory and three Chromium pages; every wait is a DOM signal, the build is the budget.
      180_000,
    )
  })
})
