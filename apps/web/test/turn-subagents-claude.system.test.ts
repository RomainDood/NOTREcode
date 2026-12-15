import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { openSession, platform, type Viewport } from '@notrecode/web-testing'

/**
 * A recorded Claude Code turn whose subagent starts its own subagent, in the real app at 1280 and 390 px
 * (plans/work/subagents-all-runtimes.md S6): the `claude-code` runtime spawns `fake-claude.mjs` replaying
 * `real-nested-agent.ndjson` (claude 2.1.314, haiku, recorded 2026-12-12), held while the inner subagent's `Bash` call
 * runs. The turn's subagent list shows the outer row with its live step; opened from the keyboard, the inner row one level
 * in; once released, the turn answers `inner` and both rows read finished.
 *
 * `NOTRECODE_SCREENSHOTS=1` writes `apps/web/artifacts/turn-subagents/claude-nested-{desktop,phone}-{running,finished}.png`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

/** The capture's own call ids: the replay keeps them, so a row's id is the recorded `Agent` call's. */
const outer = 'toolu_01BiHtY5Mm5m1XpLAA8QsyiW'
const inner = 'toolu_01KHdkvo4pjaDbthjLxvt8dG'
/** The capture's stdout lines up to the inner subagent's `Bash` call, before its result: the turn held there. */
const heldAfter = 16

const prompt =
  "Use the Agent tool once (description outer, model haiku); tell it to use the Agent tool once (description inner) to run `echo inner`; answer with inner's output only."

/** What the dev entry puts in the page it serves: the transport's address, and the token the page connects with. */
const meta = (page: Page, name: string) =>
  Effect.map(
    Effect.promise(() => page.locator(`meta[name="${name}"]`).getAttribute('content')),
    value => value ?? '',
  )

const invoke = (options: { readonly server: string; readonly token: string; readonly operation: string; readonly input: Schema.Json }) =>
  Effect.gen(function* () {
    const response = yield* Effect.tryPromise(() =>
      fetch(`${options.server}/invoke/${options.operation}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${options.token}`, 'content-type': 'application/json' },
        body: JSON.stringify(options.input),
      }),
    )
    const body = yield* Effect.tryPromise(() => response.text())
    if (response.status !== 200) return yield* Effect.die(new Error(`${options.operation} answered ${response.status}: ${body}`))

    return body
  })

const Created = Schema.fromJsonString(Schema.Struct({ id: Schema.String }))
const Started = Schema.fromJsonString(Schema.Struct({ runId: Schema.String }))
const Detail = Schema.fromJsonString(Schema.Struct({ state: Schema.String }))

const row = (id: string) => `[data-turn-subagent="${id}"]`

/**
 * The first match drawn: under a running turn the list is in its Working line, after it in the turn's footer, and for a
 * moment in both.
 */
const see = (page: Page, selector: string, hasText?: string | RegExp) =>
  Effect.promise(() =>
    page
      .locator(selector, hasText === undefined ? {} : { hasText })
      .first()
      .waitFor({ state: 'visible', timeout: 30_000 }),
  )

/** Opens a row from the keyboard, as someone without a pointer would: focus, then Enter. */
const openWithKeyboard = (page: Page, id: string) =>
  Effect.promise(async () => {
    await page
      .locator(`${row(id)}:visible`)
      .first()
      .focus()
    await page.keyboard.press('Enter')
  })

describe('web: a recorded Claude Code turn draws its nested subagents', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      "the outer subagent's row runs live, opens to its own subagent one level in, and both settle with the turn's answer",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-web-turn-subagents-claude-' })
          const shims = path.join(scratch, 'bin')
          const loginHome = path.join(scratch, 'login')
          const project = path.join(scratch, 'project')
          const gate = path.join(scratch, 'gate')
          for (const directory of [shims, path.join(loginHome, '.claude'), project]) yield* fs.makeDirectory(directory, { recursive: true })
          const fixtures = path.join(import.meta.dirname, '..', '..', '..', 'plugins', 'agent-runtimes', 'test', 'fixtures', 'claude-live')
          const replay = [
            `FAKE_CLAUDE_CAPTURE='${path.join(fixtures, 'real-nested-agent.ndjson')}'`,
            `FAKE_CLAUDE_HOLD_AFTER=${heldAfter},10000`,
            `FAKE_CLAUDE_GATE='${gate}'`,
          ].join(' ')
          // A version probe answers as the recorded CLI; every other start replays the capture.
          yield* fs.writeFileString(
            path.join(shims, 'claude'),
            `#!/bin/sh\n[ "$1" = "--version" ] && { echo '2.1.314 (Claude Code)'; exit 0; }\n[ "$1" = "auth" ] && { echo '{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"max"}'; exit 0; }\nexec env ${replay} '${process.execPath}' '${path.join(fixtures, 'fake-claude.mjs')}' "$@"\n`,
          )
          yield* fs.chmod(path.join(shims, 'claude'), 0o755)
          yield* fs.makeDirectory(path.join(import.meta.dirname, '..', 'artifacts', 'turn-subagents'), { recursive: true })

          const { paths, open, pageErrors } = yield* openSession('[]', {
            devArgs: ['--project', project],
            env: {
              HOME: loginHome,
              CLAUDE_CONFIG_DIR: path.join(loginHome, '.claude'),
              PATH: `${shims}:${process.env.PATH ?? ''}`,
              NOTRECODE_WEB_ENABLE: 'agent-runtimes',
              // An external CLI turn is owner-only (`runs/granted-kind`): the page speaks as the installation owner.
              NOTRECODE_WEB_OWNER: '1',
            },
          })
          const first = yield* open(viewports[0] ?? { name: 'desktop', width: 1280, height: 800 })
          const server = yield* meta(first, 'notrecode-server')
          const token = yield* meta(first, 'notrecode-token')
          const call = (operation: string, input: Schema.Json) => invoke({ server, token, operation, input })
          const thread = (yield* Schema.decodeUnknownEffect(Created)(yield* call('threads.create', { title: 'Nested subagents' }))).id
          yield* call('messages.send', { thread, parts: [{ _tag: 'Text', text: prompt }] })
          const started = yield* Schema.decodeUnknownEffect(Started)(yield* call('agent.run', { threadId: thread, agent: 'claude-code' }))

          const pages: Array<Page> = [first]
          for (const viewport of viewports.slice(1)) pages.push(yield* open(viewport))
          for (const [index, viewport] of viewports.entries()) {
            const page = pages[index]
            if (page === undefined) continue
            yield* Effect.promise(() => page.goto(`${page.url().split('?')[0] ?? ''}?thread=${encodeURIComponent(thread)}`))
            // Held on the inner subagent's Bash call: the outer row runs, with the live step of the subagent under it.
            yield* see(page, `${row(outer)}[data-state="running"]`)
            assert.strictEqual(yield* Effect.promise(() => page.locator(row(inner)).count()), 0, 'the nested row waits for its parent to open')
            yield* see(page, `${row(outer)} [data-part="nested"]`, '1 subagent')
            yield* openWithKeyboard(page, outer)
            yield* see(page, `${row(inner)}[data-depth="1"][data-state="running"]`)
            yield* see(page, `${row(inner)} [data-part="outcome"]`, 'echo inner')
            // A running subagent's ring stands still and its outcome shimmers.
            const glyphAnimation = (media: 'reduce' | 'no-preference') =>
              Effect.promise(async () => {
                await page.emulateMedia({ reducedMotion: media })
                return page.evaluate(
                  id => getComputedStyle(document.querySelector(`[data-turn-subagent="${id}"] [data-part="glyph"]`) ?? document.body).animationName,
                  outer,
                )
              })
            assert.strictEqual(yield* glyphAnimation('reduce'), 'none', 'a reduced-motion ring does not turn')
            assert.strictEqual(yield* glyphAnimation('no-preference'), 'none', 'the running ring stands still')
            yield* Effect.promise(() => page.emulateMedia({ reducedMotion: 'reduce' }))
            const shimmer = yield* Effect.promise(() => page.locator(`${row(outer)} [data-part="outcome"] [data-shimmer]`).count())
            assert.isAtLeast(shimmer, 1, "a running subagent's outcome has a shimmer span")
            yield* paths.shoot(page, `turn-subagents/claude-nested-${viewport.name}-running.png`)
          }

          yield* fs.writeFileString(gate, 'release\n')
          for (const [index, viewport] of viewports.entries()) {
            const page = pages[index]
            if (page === undefined) continue
            // Every subagent succeeded: the turn's footer starts folded to its one line, and opens on Enter.
            const summary = '[data-turn-subagents-run] [data-part="summary"][aria-label="1 subagent · 1 succeeded"]'
            yield* see(page, summary)
            yield* Effect.promise(async () => {
              await page.locator(`${summary}:visible`).first().focus()
              await page.keyboard.press('Enter')
            })
            yield* see(page, `${row(outer)}[data-state="finished"]`)
            yield* openWithKeyboard(page, outer)
            yield* see(page, `${row(inner)}[data-depth="1"][data-state="finished"]`)
            // Each answer is the subagent's report alone, without the frame Claude Code wraps it in for the model.
            yield* see(page, `${row(outer)} [data-part="outcome"]`, /^inner$/u)
            yield* see(page, `${row(inner)} [data-part="outcome"]`, /^The command `echo inner` printed exactly `inner`\.$/u)
            yield* paths.shoot(page, `turn-subagents/claude-nested-${viewport.name}-finished.png`)
          }

          const detail = yield* Schema.decodeUnknownEffect(Detail)(yield* call('runs.get', { runId: started.runId }))
          assert.strictEqual(detail.state, 'completed', 'the replayed turn ran to completion')
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Boots the dev server and Chromium with two pages, and one replayed CLI held on a gate: the boot is the budget.
      180_000,
    )
  })
})
