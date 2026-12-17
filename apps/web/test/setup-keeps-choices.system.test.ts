import { assert, describe, it } from '@effect/vitest'
import { openSession, platform, seeAttached, seeText, type Viewport } from '@notrecode/web-testing'
import { Effect, FileSystem, Schema } from 'effect'

/**
 * Issue #38, on a scratch instance: what the setup page's theme and project screens were given is what the app opens on.
 * Themes picked faster than they save end on the last one, and the folder survives a reload and the end of setup.
 */
const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const picks = ['koi-pond', 'koi-mosaic', 'snow-pines', 'moss'] as const

const Saved = Schema.fromJsonString(
  Schema.Struct({
    plugins: Schema.Struct({ builtin: Schema.Struct({ web: Schema.Struct({ config: Schema.Struct({ theme: Schema.Struct({ name: Schema.String }) }) }) }) }),
  }),
)

describe('setup hands its choices to the app', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'the last theme picked and the folder picked are the ones the app opens on',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const project = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-setup-choices-' }))
          const name = project.split('/').at(-1) ?? ''
          // A fresh device: it chose no folder yet, so what the app shows can only come from setup.
          const { openAt, pageErrors, home } = yield* openSession('[]', { devArgs: ['--project', project], lastFolder: '' })
          const page = yield* openAt(desktop, '/?setup=project')
          yield* Effect.promise(() => page.locator('#setup-project').click())
          yield* Effect.promise(() => page.getByRole('option').filter({ hasText: name }).first().click())
          yield* seeText(page, '#setup-project', name)
          yield* Effect.promise(() => page.reload())
          yield* seeText(page, '#setup-project', name)

          yield* Effect.promise(() => page.locator('[data-setup-segment="theme"]').click())
          for (const pick of picks) yield* seeAttached(page, `#setup-theme-cards [data-theme-name="${pick}"]`)
          // One task, so every pick lands before the first save answers.
          yield* Effect.promise(() =>
            page.evaluate(names => {
              for (const each of names) document.querySelector<HTMLElement>(`#setup-theme-cards [data-theme-name="${each}"]`)?.click()
            }, picks),
          )
          // Leaving at once, the saves still under way: the page goes only after the last one.
          yield* Effect.promise(() => page.locator('[data-setup-segment="done"]').click())
          yield* Effect.promise(() => page.getByRole('button', { name: 'Open NOTREcode' }).click())
          // Setup waits up to 15 s for each write the server does not answer, hence the longer wait.
          // `commit`: setup let go of the page. The app's own first load, compiled on demand here, has the next wait.
          yield* Effect.promise(() => page.waitForURL(url => !url.search.includes('setup'), { waitUntil: 'commit', timeout: 45_000 }))
          yield* seeAttached(page, '#connection[data-status="connected"]')
          yield* seeText(page, '[data-project-chip]', name)

          const saved = yield* Schema.decodeUnknownEffect(Saved)(yield* fs.readFileString(`${home}/config.json`))
          assert.strictEqual(saved.plugins.builtin.web.config.theme.name, picks.at(-1), 'the last theme picked is the one saved')
          assert.strictEqual(yield* Effect.promise(() => page.evaluate(() => document.documentElement.dataset['theme'])), picks.at(-1))
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }),
      // Justified: one dev process, Chromium and three page loads.
      120_000,
    )
  })
})
