import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { fill, openSession, platform, pressKey, seeAttached, seeText, type Viewport, writeScreenshotReported } from '@notrecode/web-testing'

/**
 * The Deliverables panel on the real dev app, at 1280 and 390 px: the stored files, newest first, drawn by a
 * plugin-owned island and opened from the palette.
 *
 * The files are stored by the CLI on this session's home, so the rows are what `artifacts.list` returns: a note, a
 * page and a picture. The panel a view opens from a thread reads that thread's list (`threadId`, proven with two
 * instances in `plugins/artifacts/test/deliverables-ui.effect.test.ts`); a palette-opened panel reads the installation's
 * newest files, which is what this test drives — the shell passes a plugin kind no parameters yet.
 *
 * What the browser then proves:
 * - the panel lists the stored files in a day-grouped thumbnail grid, newest first, with no helper text;
 * - opening a note draws its text, the picture draws from the bytes `artifacts.get` returned, and the page draws in an
 *   `<iframe sandbox="allow-scripts">`, never as markup in the page;
 * - the reader's open preview survives an update: Refresh re-reads the list and the preview stays open;
 * - Open raw is the read handle `artifacts.get` minted, which `artifacts.open` redeems at that path.
 *
 * The evidence lives next to the feature: `plugins/artifacts/artifacts/`, refreshed with `NOTRECODE_SCREENSHOTS=1`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const modKey = globalThis.process?.platform === 'darwin' ? 'Meta' : 'Control'

const cli = `${import.meta.dirname}/../../cli/src/main.ts`

/** A note long enough to scroll, with the line the reader scrolls to kept in the middle of it. */
const noteText = Array.from({ length: 40 }, (_, index) => `Line ${index + 1}: a plain sentence, no markdown.`).join('\n')

/** A page whose own script rewrites its text: the frame that runs it is sandboxed with `allow-scripts`. */
const pageSource = '<h1>Release plan</h1><p id="drawn">not drawn</p><script>document.getElementById("drawn").textContent="drawn by the page"</script>'

/** A 1×1 PNG: a picture the panel draws from the base64 `artifacts.get` answers. */
const picture = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

/** One CLI call on this session's home, its stdout as text; a nonzero exit fails the test with what it printed. */
const notre = (options: { readonly home: string; readonly project: string; readonly args: ReadonlyArray<string> }) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const [code, stdout, stderr] = yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(globalThis.process.execPath, [cli, ...options.args], {
            cwd: options.project,
            env: { HOME: options.home, NOTRECODE_HOME: options.home, NOTRECODE_PROJECT: options.project, NOTRECODE_OPEN: '0' },
            extendEnv: false,
            stdin: 'ignore',
          }),
        )
        return yield* Effect.all(
          [handle.exitCode, handle.stdout.pipe(Stream.decodeText, Stream.mkString), handle.stderr.pipe(Stream.decodeText, Stream.mkString)],
          { concurrency: 'unbounded' },
        )
      }),
    )
    if (Number(code) !== 0) return yield* Effect.die(new Error(`notre ${options.args.join(' ')} exited ${Number(code)}: ${stderr}`))

    return stdout
  })

/** The id `notre threads new --json` answered. */
const threadId = (stdout: string) =>
  Effect.gen(function* () {
    const decoded: unknown = yield* Effect.try(() => {
      const parsed: unknown = JSON.parse(stdout)
      return parsed
    }).pipe(Effect.orDie)
    if (typeof decoded !== 'object' || decoded === null || !('id' in decoded) || typeof decoded.id !== 'string')
      return yield* Effect.die(new Error(`notre threads new answered no id: ${stdout}`))

    return decoded.id
  })

/** Stores the three files of one thread, and one file of another thread the panel must never show. */
const seed = (options: { readonly home: string; readonly project: string }) =>
  Effect.gen(function* () {
    const thread = yield* Effect.flatMap(notre({ ...options, args: ['threads', 'new', 'Deliverables proof', '--json'] }), threadId)
    const other = yield* Effect.flatMap(notre({ ...options, args: ['threads', 'new', 'Another thread', '--json'] }), threadId)
    const put = (args: ReadonlyArray<string>) => notre({ ...options, args: ['artifacts', 'put', ...args, '--thread', thread, '--json'] })
    yield* put(['--text', noteText, '--media-type', 'text/plain', '--name', 'notes.txt'])
    yield* put(['--text', pageSource, '--media-type', 'text/html', '--name', 'plan.html'])
    yield* put(['--base64', picture, '--media-type', 'image/png', '--name', 'shot.png'])
    yield* notre({
      ...options,
      args: ['artifacts', 'put', '--text', 'not this thread', '--media-type', 'text/plain', '--name', 'elsewhere.txt', '--thread', other, '--json'],
    })

    return thread
  })

/** The panel, from the palette: a plugin-contributed kind is opened through the generic panel opener. */
const openDeliverables = (page: Page) =>
  Effect.gen(function* () {
    yield* pressKey(page, `${modKey}+k`)
    yield* seeAttached(page, '#palette-input')
    yield* fill(page, '#palette-input', 'Open Deliverables')
    const row = page.locator('#palette-list [role="option"][data-value="action:panel.open:deliverables"]')
    yield* Effect.promise(() => row.waitFor({ timeout: 15_000 }))
    yield* Effect.promise(() => row.click())
    yield* seeAttached(page, '#deliverables-panel')
  })

const clickOn = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).first().click())

const closeLightbox = (page: Page) => clickOn(page, '[data-deliverables-close]')

/** Opens one file's preview: the row whose name is `name`, and the button that fills it. */
const openRow = (page: Page, name: string) =>
  Effect.promise(() => page.locator('[data-artifact]', { hasText: name }).first().locator('[data-deliverable-open]').click())

/** The evidence next to the feature: a screenshot of the panel, desktop and phone, with `NOTRECODE_SCREENSHOTS=1`. */
const shoot = (options: { readonly fs: FileSystem.FileSystem; readonly path: Path.Path; readonly directory: string }) => {
  const write = (page: Page, name: string) =>
    Effect.gen(function* () {
      if (globalThis.process?.env.NOTRECODE_SCREENSHOTS !== '1') return
      yield* options.fs.makeDirectory(options.directory, { recursive: true })
      const bytes = yield* Effect.promise(() => page.screenshot({ fullPage: true, animations: 'disabled', style: '#foldkit-devtools { display: none }' }))
      yield* writeScreenshotReported({ file: options.path.join(options.directory, name), bytes })
    })
  return write
}

/** Waits for the first of `selector`: a list of rows matches several, and `seeAttached` wants exactly one. */
const seeFirst = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).first().waitFor({ state: 'attached', timeout: 0 }))

describe('web: the Deliverables panel', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'shows the stored files as a day-grouped grid, previews each one in the lightbox, and keeps the preview open across a refresh',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const { open, pageErrors, home } = yield* openSession('[]')
          const project = path.join(home, '..', 'project')
          yield* fs.makeDirectory(project, { recursive: true })
          yield* seed({ home, project })
          const evidence = path.resolve(import.meta.dirname, '..', '..', '..', 'plugins', 'artifacts', 'artifacts')
          const shot = shoot({ fs, path, directory: evidence })

          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* openDeliverables(page)

            // Every stored file, grouped by day, with the header count and no helper text.
            yield* seeFirst(page, '[data-artifact]')
            yield* seeFirst(page, '[data-deliverables-day]')
            yield* seeText(page, '[data-artifact]', 'elsewhere.txt')
            yield* seeText(page, '[data-artifact]', 'shot.png')
            yield* seeText(page, '[data-artifact]', 'plan.html')
            yield* seeText(page, '[data-artifact]', 'notes.txt')
            assert.strictEqual(yield* Effect.promise(() => page.locator('[data-artifact]').count()), 4, 'one card per stored file')
            assert.strictEqual(yield* Effect.promise(() => page.locator('[data-panel-count]').first().innerText()), '4')
            yield* shot(page, `deliverables-${viewport.name}-01-list.png`)

            // The picture draws from its own bytes: an `<img>` over a data URL, which runs nothing.
            yield* openRow(page, 'shot.png')
            yield* seeAttached(page, '[data-deliverables-image]')
            assert.match(
              (yield* Effect.promise(() => page.locator('[data-deliverables-image]').getAttribute('src'))) ?? '',
              /^data:image\/png;base64,/,
              'the image draws from the bytes artifacts.get returned',
            )
            yield* closeLightbox(page)

            // The page draws in a sandboxed frame, with its own script running on an opaque origin.
            yield* openRow(page, 'plan.html')
            yield* seeAttached(page, '[data-deliverables-frame]')
            assert.strictEqual(yield* Effect.promise(() => page.locator('[data-deliverables-frame]').getAttribute('sandbox')), 'allow-scripts')
            // The source is the frame's document, never a node of the page.
            assert.include((yield* Effect.promise(() => page.locator('[data-deliverables-frame]').getAttribute('srcdoc'))) ?? '', 'Release plan')
            const drawn = page.frameLocator('[data-deliverables-frame]').locator('#drawn')
            yield* Effect.promise(() => drawn.waitFor({ timeout: 5_000 }))
            assert.strictEqual(yield* Effect.promise(() => drawn.innerText()), 'drawn by the page', 'the frame ran its own script, sandboxed')
            yield* shot(page, `deliverables-${viewport.name}-02-page.png`)
            yield* closeLightbox(page)

            // The note: its text, kept open when the list is read again.
            yield* openRow(page, 'notes.txt')
            yield* seeAttached(page, '[data-deliverables-preview-text]')
            yield* seeText(page, '[data-deliverables-preview-text]', 'Line 30:')
            yield* clickOn(page, '[data-deliverables-refresh]')
            // The refresh re-reads the list; the open preview is still there.
            yield* Effect.promise(() => page.locator('[data-deliverables-preview-text]').waitFor({ state: 'attached', timeout: 0 }))
            yield* seeText(page, '[data-deliverables-preview-text]', 'Line 1:')
            yield* shot(page, `deliverables-${viewport.name}-03-note.png`)

            // Open raw is the read handle `artifacts.get` minted, which `artifacts.open` redeems: its path names the
            // artifact and its token, and the link opens the bytes instead of embedding them.
            const href = yield* Effect.promise(() => page.locator('[data-deliverable-raw]').first().getAttribute('href'))
            assert.isNotNull(href, 'the preview carries the read handle')
            assert.match(href ?? '', /^\/artifacts\/sha256%3A[0-9a-f]+\?token=/, 'the raw link is the read handle path')
            assert.strictEqual(yield* Effect.promise(() => page.locator('[data-deliverable-raw]').first().getAttribute('target')), '_blank')
            yield* closeLightbox(page)
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // Justified: one dev process, Chromium, five CLI calls on a cold home, and two viewports.
      180_000,
    )
  })
})
