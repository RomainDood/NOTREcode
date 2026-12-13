// @vitest-environment happy-dom
import * as NodeServices from '@effect/platform-node/NodeServices'
import { chromium } from '@playwright/test'
import { Component } from '@effect/ui'
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { InboxActions, inboxList, InboxItem } from '@notrecode/inbox/contracts'
import { Console, Effect, Exit, Layer, Option, Schema, Stream } from 'effect'
import { ChildProcess } from 'effect/process'
import scenes from '../../../plugins/inbox/ui/scenes.ts'
import { SceneKernel } from '../../../tooling/ui-scenes/kernel.ts'
import { Link } from '../sandbox/model.ts'
import { KernelClient } from '../src/web/kernel-client.ts'
import { NavigateListRows } from '@notrecode/web-plugin/list-keys'
import { Decide, InboxMessage, Load, NotificationInboxNoDeps } from '@notrecode/inbox/ui/notifications'

/**
 * The Notifications panel as a person meets it: one head per row that names what the row asks of them, the evidence in a
 * well of its own, and the decisions the row already carries — the primary one first, Deny keeping its own label. A
 * failed row says `Failed`, never `Needs you`, though it still needs them. Loading, a failed read and an empty inbox are
 * exclusive: a read that broke never claims there is nothing.
 *
 * The last test measures the phone (`apps/web/DESIGN.md`, "Phone" 2 and 4: 44 px targets, no horizontal page overflow,
 * long text scrolling inside its own block). It runs the scene viewer (`pnpm run sandbox`) in a child process, because the
 * viewer is built in Node — a happy-dom test's `URL` resolves against the page, so only the real script can say where
 * the repository is — and opens `?scene=inbox-phone&viewport=390`, which draws the same island at 390 px. What wraps,
 * and where the two decisions sit, is then the browser's answer rather than a stylesheet's promise.
 */

/** The scene a read uses, as the declaration holds it. */
const fixtureScene = (id: string) => {
  const found = scenes.scenes.find(each => each.id === id)
  assert.isDefined(found, `scene ${id} is declared`)
  return found
}

const kernelFor = (id: string) => Effect.runSync(SceneKernel.make({ scene: id, fixtures: fixtureScene(id).fixtures }))

/** The panel as the page mounts it: the real island, reading a scene's fake kernel as its connection. */
const inboxOn = (scene: string) =>
  NotificationInboxNoDeps.pipe(Component.provide([Load.layer, Decide.layer, Layer.succeed(KernelClient, KernelClient.of(kernelFor(scene).client))]))

const listInput: typeof inboxList.input.Type = { limit: 50 }

/** The rows a scene shows, decoded through the operation's own Schema: a drifted fixture fails here, not in a capture. */
const rowsOf = (scene: string): ReadonlyArray<InboxItem> =>
  Schema.decodeUnknownSync(Schema.Struct({ items: Schema.Array(InboxItem) }))(Effect.runSync(kernelFor(scene).client.invoke(inboxList, listInput))).items

/** The failure a faked call ended with, whatever kind of failure it is: the kernel resolves it, the scene refuses it. */
const failureOf = <A, E>(effect: Effect.Effect<A, E>): E => Option.getOrThrow(Exit.findErrorOption(Effect.runSync(Effect.exit(effect))))

/** The scene's fixed clock, so one moment compares against the ages the fixtures were written for. */
const now = 1_766_000_000_000

/**
 * `pnpm run sandbox` in a child process, until it prints its address. The viewer builds itself in Node, where the
 * repository is a file path; this file's own `URL` belongs to the page, so the script is the only honest builder here.
 */
const startViewer = () =>
  Effect.gen(function* () {
    const child = yield* ChildProcess.make(globalThis.process.execPath, ['apps/web/sandbox/main.ts'], {
      cwd: `${import.meta.dirname}/../../..`,
      extendEnv: true,
    })
    yield* child.stderr.pipe(Stream.decodeText, Stream.runForEach(Console.error), Effect.forkScoped)
    const line = yield* child.stdout.pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.filter(candidate => candidate.startsWith('ui scenes viewer: ')),
      Stream.runHead,
    )
    if (Option.isNone(line)) return yield* Effect.die(new Error(`the scene viewer exited with ${yield* child.exitCode} before printing its address`))

    return line.value.slice('ui scenes viewer: '.length)
  })

const request = Locator.attr('data-inbox-item', 'inbox-web-access')
const failed = Locator.attr('data-inbox-item', 'inbox-run-failed')

describe('the Notifications panel', () => {
  it.effect('gives the sign-in request one two-line head, one Needs you word, and the decisions it carries', () =>
    Effect.gen(function* () {
      const rows = rowsOf('inbox-populated')
      const signIn = rows[0]
      assert.isDefined(signIn, 'the populated scene opens with the sign-in request')
      const panel = yield* HtmlScene.make(inboxOn('inbox-populated'), {})
      panel
        .resolve(Load, InboxMessage.Loaded({ items: [...rows] }))
        .expectMount(NavigateListRows({ row: '[data-inbox-row-focus]' }))
        // One head per row: the title is drawn there, and nowhere again.
        .expect(Locator.attr('data-part', 'head'))
        .toHaveCount(rows.length)
        .expect(Locator.inside(request, Locator.attr('data-part', 'title')))
        .toHaveText(signIn.title)
        .expect(Locator.text(signIn.title))
        .toHaveCount(1)
        // What the row asks of the person holding it is one word, in the head.
        .expect(Locator.inside(request, Locator.attr('data-part', 'state')))
        .toHaveText('Needs you')
        .expect(Locator.text('Needs you'))
        .toHaveCount(1)
        // The decisions the row declares, and only those: one primary, and Deny wearing its own label.
        .expect(Locator.inside(request, Locator.attr('data-decision')))
        .toHaveCount(2)
        .expect(Locator.inside(request, Locator.attr('data-decision-style', 'primary')))
        .toHaveCount(1)
        .expect(Locator.inside(request, Locator.attr('data-decision', 'approve')))
        .toHaveText('Approve')
        .expect(Locator.inside(request, Locator.attr('data-decision', 'approve')))
        .toHaveAttribute('data-decision-style', 'primary')
        .expect(Locator.inside(request, Locator.attr('data-decision', 'deny')))
        .toHaveText('Deny')
        .expect(Locator.inside(request, Locator.attr('data-decision', 'deny')))
        .toHaveAttribute('data-decision-style', 'danger')
    }),
  )

  it.effect('calls a failed row Failed, keeps the command that decides it, and offers no button it does not carry', () =>
    Effect.gen(function* () {
      const rows = rowsOf('inbox-populated')
      const panel = yield* HtmlScene.make(inboxOn('inbox-populated'), {})
      panel
        .resolve(Load, InboxMessage.Loaded({ items: [...rows] }))
        .expectMount(NavigateListRows({ row: '[data-inbox-row-focus]' }))
        // `needsYou` is true for a failure too; the row still says which, so the word never collapses into "Needs you".
        .expect(Locator.inside(failed, Locator.attr('data-part', 'state')))
        .toHaveText('Failed')
        .expect(Locator.inside(failed, Locator.attr('data-decision')))
        .toHaveCount(0)
        // A row with no button keeps the command in its evidence: there, the command is how a person decides it.
        .expect(Locator.inside(failed, Locator.attr('data-part', 'evidence')))
        .toHaveText(/notre runs retry run-scene-1/u)
    }),
  )

  it.effect('one press queues one decision, and the row speaks without the CLI fallback its button replaces', () =>
    Effect.gen(function* () {
      const rows = rowsOf('inbox-populated')
      const signIn = rows[0]
      assert.isDefined(signIn, 'the populated scene opens with the sign-in request')
      const call = InboxActions.call(signIn, 'approve', now)
      assert.isDefined(call, 'the sign-in request offers Approve as one press')
      const panel = yield* HtmlScene.make(inboxOn('inbox-populated'), {})
      panel
        .resolve(Load, InboxMessage.Loaded({ items: [...rows] }))
        .expectMount(NavigateListRows({ row: '[data-inbox-row-focus]' }))
        .click(Locator.inside(request, Locator.attr('data-decision', 'approve')))
        // One press, one invocation: the decision is not drawn twice beside itself.
        .expectExact(Decide.make({ ...call, notice: 'Approved.' }))
        .resolve(Decide, InboxMessage.Decided({ notice: 'Approved.' }))
        // Deciding reads the inbox again: the row it decided is gone from the next answer.
        .resolve(Load, InboxMessage.Loaded({ items: rows.slice(1) }))
        .expectMount(NavigateListRows({ row: '[data-inbox-row-focus]' }))
        .expect(HtmlLocator.role('status'))
        .toHaveText('Approved.')
    }),
  )

  it.effect('a failed read is an alert with Retry, and never claims the inbox is empty', () =>
    Effect.gen(function* () {
      const failure = failureOf(kernelFor('inbox-error').client.invoke(inboxList, listInput))
      const panel = yield* HtmlScene.make(inboxOn('inbox-error'), {})
      panel
        .resolve(Load, InboxMessage.LoadFailed({ message: SceneKernel.textOf(failure) }))
        .expect(HtmlLocator.role('alert'))
        .toHaveText(/database is locked/u)
        .expect(Locator.attr('data-part', 'retry'))
        .toHaveText('Retry')
        // Loading, empty and failed are exclusive: nothing else describes the inbox while the read is broken.
        .expect(Locator.attr('id', 'inbox-empty'))
        .toBeAbsent()
        .expect(Locator.attr('data-inbox-item'))
        .toHaveCount(0)
        .expect(Locator.attr('data-part', 'loading'))
        .toBeAbsent()
    }),
  )

  it.effect('an empty inbox says so once, and a read still in flight says that instead', () =>
    Effect.gen(function* () {
      const empty = yield* HtmlScene.make(inboxOn('inbox-empty'), {})
      empty
        .resolve(Load, InboxMessage.Loaded({ items: [] }))
        .expect(Locator.attr('id', 'inbox-empty'))
        // The shared empty state: its title, then the one line under it.
        .toHaveText(/^No unread notifications\./u)
        .expect(Locator.attr('data-inbox-item'))
        .toHaveCount(0)
        .expect(HtmlLocator.role('alert'))
        .toBeAbsent()
      // Never answered: what the panel has to show is that it is waiting, not that there is nothing. `start` is the
      // cursor without the end check, because the read this panel waits on is the whole point of the state.
      const loading = HtmlScene.start(inboxOn('inbox-loading'), {})
      loading
        // The shared loading state: skeleton rows in a status named for screen readers.
        .expect(Locator.attr('aria-label', 'Loading…'))
        .toExist()
        .expect(Locator.attr('id', 'inbox-empty'))
        .toBeAbsent()
        .expect(HtmlLocator.role('alert'))
        .toBeAbsent()
    }),
  )

  it.layer(NodeServices.layer, { excludeTestServices: true })(it => {
    it.effect(
      'at 390 px the evidence wraps inside its own well and both decisions stay inside the row',
      () =>
        Effect.gen(function* () {
          const viewer = yield* startViewer()
          const browser = yield* Effect.acquireRelease(
            Effect.promise(() => chromium.launch()),
            closed => Effect.promise(() => closed.close()),
          )
          const page = yield* Effect.promise(() =>
            browser.newPage({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce', colorScheme: 'dark', hasTouch: true, isMobile: true }),
          )
          yield* Effect.promise(() => page.goto(`${viewer}${Link.deepLink({ scene: 'inbox-phone', viewport: '390', scheme: 'dark' })}`))
          // A mounted frame whose rows are drawn: the phone scene's own state, not a sleep.
          yield* Effect.promise(() => page.locator('#scene-frame[data-scene-mount="mounted"] #notification-inbox li').first().waitFor({ timeout: 0 }))
          const measured = yield* Effect.promise(() =>
            page.evaluate(() => {
              const box = (element: Element) => {
                const rect = element.getBoundingClientRect()
                return { left: rect.left, right: rect.right, width: rect.width, height: rect.height }
              }
              return {
                viewport: document.documentElement.clientWidth,
                overflow: document.documentElement.scrollWidth,
                rows: [...document.querySelectorAll('#notification-inbox li[data-inbox-item]')].map(row => {
                  const evidence = row.querySelector('[data-part="evidence"]')
                  return {
                    id: row.getAttribute('data-inbox-item') ?? '',
                    row: box(row),
                    evidence:
                      evidence === null
                        ? null
                        : { ...box(evidence), wraps: evidence.scrollWidth <= evidence.clientWidth + 1, scrolls: evidence.scrollHeight > evidence.clientHeight },
                    decisions: [...row.querySelectorAll('[data-decision]')].map(decision => box(decision)),
                  }
                }),
              }
            }),
          )
          // The island is a phone's whole page: nothing a row draws may push the page sideways.
          assert.strictEqual(measured.viewport, 390)
          assert.isAtMost(measured.overflow, measured.viewport, 'the panel fits the phone')
          assert.strictEqual(measured.rows.length, 5, 'the phone scene draws the populated rows')
          for (const row of measured.rows) {
            const evidence = row.evidence
            if (evidence === null) throw new Error(`${row.id} keeps its evidence in a well of its own`)
            assert.isTrue(evidence.wraps, `${row.id} wraps its evidence instead of running out of the row`)
            assert.isAtMost(evidence.height, 128 + 1, `${row.id} bounds its evidence well`)
            assert.isAtLeast(evidence.left, row.row.left - 0.5, `${row.id} keeps its evidence inside the row`)
            assert.isAtMost(evidence.right, row.row.right + 0.5, `${row.id} keeps its evidence inside the row`)
          }
          const decisions = measured.rows.flatMap(row => row.decisions.map(decision => ({ id: row.id, decision, row: row.row })))
          assert.strictEqual(decisions.length, 2, 'the sign-in request is the one row with decisions')
          for (const found of decisions) {
            assert.isAtLeast(found.decision.left, found.row.left - 0.5, `${found.id} keeps its decisions inside the row`)
            assert.isAtMost(found.decision.right, found.row.right + 0.5, `${found.id} keeps its decisions inside the row`)
            assert.isAtLeast(found.decision.width, 44, `${found.id} gives its decision a 44 px target`)
            assert.isAtLeast(found.decision.height, 44, `${found.id} gives its decision a 44 px target`)
          }
        }),
      // One viewer build in a child process and one Chromium; every wait is a DOM signal, the build is the budget.
      180_000,
    )
  })
})
