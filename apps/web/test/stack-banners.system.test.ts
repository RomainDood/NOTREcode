import { assert, describe, it } from '@effect/vitest'
import { invokeOperation } from '@notrecode/kernel-test/child'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { openSession, pairedTools, platform, seeAttached, seeText, seeVisible, type Viewport, webmcpBrowser } from '@notrecode/web-testing'

/**
 * DSH's process and subagent rows in the stack above the composer (owner round 6, r6-img4/5), on the real dev app with
 * real data: a thread that started a background process (`processes.start` with the thread named, a loop that prints a
 * line a second) and delegated one task (`agent.delegate`) whose child is held in a tool call by the scratch plugin
 * `fixtures/g2-held-tool.ts` until the test opens its gate, so the child keeps working for as long as the test looks.
 * Each row is its owning plugin's slot item of `thread.composer.dock`:
 *
 * 1. processes' row: Working, the command line, a duration that grows; unfolded, the output as it is written, Started by
 *    this thread, and Stop, which stops the process;
 * 2. delegation's line: "1 subagent ↗" (subagents round 7; owner 2026-12-16: the line expands the thread's subagents in
 *    place, active first, each row opening its own thread — never the separate Subagents page).
 *
 * Screenshots under `apps/web/artifacts/stack-banners/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'phone', width: 390, height: 844, touch: true },
  { name: 'desktop', width: 1280, height: 800 },
]

const title = 'Stack banners scratch thread'
const childTitle = 'Tab + button and tab menu'
const latest = 'Now tab-menu.ts: title field view + focus command; hide Edit title in docks.'
const processName = 'stack-banner-loop'

/** The scratch plugin that holds a tool call until a file exists: the child's call is out while the test looks. */
const fixture = `${import.meta.dirname}/fixtures/g2-held-tool.ts`

/** The child's two steps, matched by its task: one held call with its message, then its answer once released. */
const script = JSON.stringify([
  { match: 'Tab \\+ button', text: [latest], toolCalls: [{ name: 'g2_hold', params: {} }] },
  { match: 'Tab \\+ button', text: ['Done.'] },
])

const cliMain = `${import.meta.dirname}/../../cli/src/main.ts`

/** One `notre` command on the session's home that must work: anything else is the environment, not the behavior. */
const notre = (options: { readonly home: string; readonly args: ReadonlyArray<string> }) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const [code, output] = yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(globalThis.process.execPath, [cliMain, ...options.args], {
            cwd: options.home,
            env: { HOME: options.home, NOTRECODE_HOME: options.home },
            extendEnv: false,
            stdin: 'ignore',
          }),
        )
        return yield* Effect.all([handle.exitCode, Stream.merge(handle.stdout, handle.stderr).pipe(Stream.decodeText, Stream.mkString)], {
          concurrency: 'unbounded',
        })
      }),
    )
    if (Number(code) !== 0) return yield* Effect.die(new Error(`notre ${options.args.join(' ')} exited ${code}: ${output}`))
  })

const Created = Schema.Struct({ id: Schema.String })
const Delegated = Schema.Struct({ children: Schema.Array(Schema.Struct({ threadId: Schema.String, runId: Schema.String })) })
const Listed = Schema.Array(Schema.Struct({ name: Schema.String, status: Schema.String }))
const decode = <A>(schema: Schema.Codec<A, unknown>, body: string) => Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(body)

/** The dev server's door, as the page's own connection calls it. */
const door = (page: Page) =>
  Effect.gen(function* () {
    const server = yield* Effect.promise(() => page.locator('meta[name="notrecode-server"]').getAttribute('content'))
    const token = yield* Effect.promise(() => page.locator('meta[name="notrecode-token"]').getAttribute('content'))

    assert.isNotNull(server, 'the page carries its transport URL')
    assert.isNotNull(token, 'the page carries its token')
    return (operation: string, input: Schema.Json) => invokeOperation({ server, token, operation, input })
  })

/** The working thread, through the app's own operations: one running process of the thread and one held child. */
const makeFixture = (page: Page, cwd: string) =>
  Effect.gen(function* () {
    const call = yield* door(page)
    const thread = (yield* decode(Created, yield* call('threads.create', { title }))).id
    yield* call('messages.send', { thread, parts: [{ _tag: 'Text', text: title }] })
    // Nothing outlives the test: the process stops, and the supervisor with it, before the dev server goes.
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        yield* call('processes.stop', { name: processName }).pipe(Effect.ignore)
        yield* call('processes.shutdown', { confirm: true }).pipe(Effect.ignore)
      }),
    )
    yield* call('processes.start', {
      name: processName,
      command: 'i=0; while [ $i -lt 600 ]; do i=$((i+1)); echo "line $i of the loop"; sleep 1; done',
      cwd,
      thread,
    })
    const delegated = yield* decode(
      Delegated,
      yield* call('agent.delegate', { threadId: thread, tasks: [{ task: 'Tab + button and tab menu: add the + and its menu.', title: childTitle }] }),
    )
    const child = delegated.children[0]
    if (child === undefined) return yield* Effect.die(new Error('agent.delegate answered no child'))

    return { thread, child, call }
  })

/**
 * Opens the fixture's thread: on a phone from the drawer's row, as a person does; on a desktop through the page's own
 * `page.thread.open` command (the desktop list groups a thread with no project apart).
 */
const openThread = (page: Page, viewport: Viewport, thread: string) =>
  Effect.gen(function* () {
    yield* seeAttached(page, '#connection[data-status="connected"]')
    const shown = page.locator(`[data-thread-panel="${thread}"] #thread-title`, { hasText: title })
    if (viewport.touch !== true) {
      const { call } = yield* pairedTools(page, viewport)
      const opened = yield* call('page.thread.open', { threadId: thread })
      assert.isFalse(opened.isError, opened.content[0]?.text)
      yield* Effect.promise(() => shown.waitFor({ timeout: 20_000 }))
      return
    }
    // The drawer's row arrives with the list's first page; a press before it lands is pressed again.
    for (let attempt = 0; attempt < 3; attempt++) {
      yield* Effect.promise(() => page.locator('#open-sidebar').first().click())
      yield* Effect.promise(() => page.locator(`#drawer-thread-${thread}`).first().click())
      const opened = yield* Effect.promise(() =>
        shown.waitFor({ timeout: 10_000 }).then(
          () => true,
          () => false,
        ),
      )
      if (opened) return
    }
    yield* seeText(page, `[data-thread-panel="${thread}"] #thread-title`, title)
  })

const box = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).first().boundingBox())
const innerText = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).first().innerText())

/** Waits until an element's text is no longer what it was: a duration that grows, output that arrives. */
const seeChange = (page: Page, selector: string, before: string) =>
  Effect.promise(() =>
    page.waitForFunction(
      ({ selector, before }) => {
        const text = document.querySelector(selector)?.textContent ?? ''
        return text !== '' && text !== before
      },
      { selector, before },
      { timeout: 15_000 },
    ),
  )

describe("web: DSH's process and subagent rows above the composer", () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'the thread’s process row and subagent line each come from their plugin: fold, duration, output, Stop, Subagents, Open',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-stack-banners-' })
          const gate = path.join(scratch, 'released')
          const { open, paths, pageErrors, home } = yield* openSession(script, {
            env: { NOTRECODE_WEB_PLUGINS: fixture, NOTRECODE_G2_GATE: gate, NOTRECODE_G2_GATE_TIMEOUT_MS: '600000' },
            browserArgs: webmcpBrowser,
          })
          // The default agent may call the held tool: the child runs it.
          yield* notre({ home, args: ['config', 'set', 'agent-loop.agents', JSON.stringify([{ id: 'default', tools: ['g2.hold'] }])] })
          // The child is released last, so its turn ends before the dev server goes.
          yield* Effect.addFinalizer(() => fs.writeFileString(gate, 'released').pipe(Effect.ignore))
          if (globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1') yield* fs.makeDirectory(path.join(paths.artifacts, 'stack-banners'), { recursive: true })
          const setup = yield* open(viewports[1]!)
          const { thread, child, call } = yield* makeFixture(setup, scratch)
          yield* Effect.promise(() => setup.close())

          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* openThread(page, viewport, thread)
            const panel = `[data-thread-panel="${thread}"]`
            const processRow = `${panel} [data-process-row="${processName}"]`
            const subagentRow = `${panel} [data-subagent-rows] [data-subagent-link]`
            yield* seeVisible(page, processRow, 30_000)
            yield* seeVisible(page, subagentRow, 30_000)

            // Folded: the command line and a duration that grows; the subagent line counts the working child.
            assert.match(yield* innerText(page, `${processRow} [data-process-row-part="command"]`), /^i=0; while/u)
            const before = yield* innerText(page, `${processRow} [data-process-row-part="duration"]`)
            yield* seeChange(page, `${processRow} [data-process-row-part="duration"]`, before)
            assert.strictEqual((yield* innerText(page, subagentRow)).trim(), '1 subagent')

            // DSH's order: the process row, then the subagent row, each one line high.
            const processBox = yield* box(page, processRow)
            const subagentBox = yield* box(page, subagentRow)
            assert.isNotNull(processBox)
            assert.isNotNull(subagentBox)
            if (processBox === null || subagentBox === null) return
            assert.isBelow(processBox.y, subagentBox.y, 'the process row sits above the subagent row')
            const panelBox = yield* box(page, panel)
            assert.isNotNull(panelBox)
            for (const each of [processBox, subagentBox])
              assert.isAtMost(each.x + each.width, (panelBox?.x ?? 0) + (panelBox?.width ?? 0) + 1, 'a row fits its thread panel: its line is cut, never wider')

            if (viewport.touch === true) {
              // A phone: the page never pans sideways, one line per row, and every control a 44 px target.
              const overflow = yield* Effect.promise(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth))
              assert.isAtMost(overflow, 0, `the page never pans sideways (${overflow} px)`)
              assert.isAtMost(processBox.height, 48, `the folded process row is one line (${processBox.height} px)`)
              assert.isAtMost(subagentBox.height, 48, `the folded subagent row is one line (${subagentBox.height} px)`)
              for (const control of [`${processRow} [data-process-row-action="toggle"]`, `${processRow} [data-process-row-action="open"]`, subagentRow]) {
                const target = yield* box(page, control)
                assert.isAtLeast(target?.height ?? 0, 44, `${control} is a 44 px target`)
                assert.isAtLeast(target?.width ?? 0, 44, `${control} is a 44 px target`)
              }
              yield* paths.shoot(page, 'stack-banners/phone-01-folded.png')
              yield* Effect.promise(() => page.close())
              continue
            }

            yield* paths.shoot(page, 'stack-banners/desktop-01-folded.png')

            // Unfolded: the process's output as it is written.
            yield* Effect.promise(() => page.locator(`${processRow} [data-process-row-action="toggle"]`).click())
            yield* seeText(page, `${processRow} [data-process-row-part="output"]`, 'of the loop')
            const output = yield* innerText(page, `${processRow} [data-process-row-part="output"]`)
            yield* seeChange(page, `${processRow} [data-process-row-part="output"]`, output)
            yield* seeText(page, processRow, 'Started by this thread')
            yield* paths.shoot(page, 'stack-banners/desktop-02-open.png')

            // Stop stops the process: its row leaves the stack and the record says stopped.
            yield* Effect.promise(() => page.locator(`${processRow} [data-process-row-action="stop"]`).click())
            yield* Effect.promise(() => page.locator(processRow).waitFor({ state: 'detached', timeout: 20_000 }))
            const listed = yield* decode(Listed, yield* call('processes.list', { thread }))
            assert.strictEqual(listed.find(each => each.name === processName)?.status, 'stopped')

            // The subagent line expands the thread's subagents in place (no Subagents page); its row's ↗ opens the child's thread.
            yield* Effect.promise(() => page.locator(subagentRow).click())
            const inline = `${panel} [data-part="subagent-inline"]`
            const childRow = `${inline} [data-subagent="${child.runId}"]`
            yield* seeText(page, childRow, childTitle)
            yield* paths.shoot(page, 'stack-banners/desktop-03-subagents.png')
            yield* Effect.promise(() => page.locator(`${childRow} [data-part="subagent-open"]`).click())
            yield* seeText(page, `[data-thread-panel="${child.threadId}"]`, latest)
            yield* paths.shoot(page, 'stack-banners/desktop-04-child.png')
            yield* fs.writeFileString(gate, 'released')
            yield* Effect.promise(() => page.close())
          }

          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process, Chromium at two viewports, a supervised process and one held agent turn.
      240_000,
    )
  })
})
