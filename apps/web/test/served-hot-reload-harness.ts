import { assert } from '@effect/vitest'
import { agentEvents } from '@notrecode/agent-loop/contracts'
import { connect } from '@notrecode/transport/client'
import { chromium, type Locator, type Page } from '@playwright/test'
import { Context, Deferred, Effect, FileSystem, Layer, Option, Path, Ref, Schedule, Schema, Stream } from 'effect'
import { ChildProcess } from 'effect/process'
import { Socket } from 'effect/socket'
import { platform, setupLeft, startOwnedServe } from '@notrecode/web-testing'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * True HMR, server side (plans/work/true-hmr.md S1, S2): a plugin's source edited under a running `notre serve` is live
 * within seconds in the same process. The page that is open keeps its connection and never reloads, a turn streaming
 * through the edit finishes, and the server's pid never changes. An edit whose setup fails keeps the version that serves
 * and is reported in `notre health list`; the next save that loads replaces it.
 *
 * The server runs from source (`apps/cli/src/main.ts`) with a real `vite build` of the web UI (`NOTRECODE_WEB_DIST`), a
 * scripted model and a scratch home. The turn calls a shell tool that waits on a gate file, so it is in flight while the
 * source is rewritten; the gate opens only after the new behaviour is served.
 *
 * Two kinds of plugin source: a plugin file in the home's `plugins/` (S1), and a built-in package's own source in this
 * checkout under `notre serve --hot` (S2), the launcher, whose panel description `ui.contributions` answers. The checkout
 * file is put back however the test ends; the failing edit throws only in the server that carries this test's nonce, so a
 * server another test boots meanwhile loads the launcher as usual.
 *
 * The web half (S3): under `--hot` the server rebuilds the web UI on save, and the open page swaps the edited view in
 * place, keeping its draft, its window and its socket; a view the server never imports reloads no server code.
 *
 * A core edit (S5): a kernel file saved under `--hot` runs the takeover `notre serve --restart` runs, so a server on the new
 * code takes the address over; the page reconnects without a reload and the turn finishes in the draining one.
 *
 * A swapped view keeps each panel's state (P1): the new build's instance starts from the Model the old one held, decoded
 * with its own model Schema; a Model that changed shape starts over and the panel says so.
 */

const repoRoot = `${import.meta.dirname}/../../..`
const cliEntry = `${repoRoot}/apps/cli/src/main.ts`
const webBuild = `${repoRoot}/apps/web/src/build.ts`
export const launcherMetadata = `${repoRoot}/plugins/launcher/src/ui-metadata.ts`
export const launcherPlugin = `${repoRoot}/plugins/launcher/src/plugin.ts`
export const launcherDescription = 'Choose a view to open here.'
export const threadListView = `${repoRoot}/plugins/threads/src/ui/thread-list.ts`
export const kernelEntry = `${repoRoot}/packages/kernel/src/kernel.ts`
/** The `--hot` watcher: core code a server imports only once its kernel booted, after every built-in. */
export const hotPluginsModule = `${repoRoot}/packages/runtime/src/hot-plugins.ts`
export const workflowsPlugin = `${repoRoot}/plugins/workflows/src/plugin.ts`
export const diagramsMetadata = `${repoRoot}/plugins/diagrams/src/ui-metadata.ts`
export const agentsView = `${repoRoot}/plugins/agents/src/ui/agents.ts`
/** A design token: CSS-only in intent, core code in the watcher's eyes, because every view imports its module. */
export const designTokens = `${repoRoot}/packages/design/src/tokens.ts`

const Created = Schema.Struct({ id: Schema.String })
const Started = Schema.Struct({ runId: Schema.String })
export const Said = Schema.fromJsonString(Schema.Struct({ text: Schema.String }))
const Served = Schema.fromJsonString(Schema.Struct({ pid: Schema.Int }))
export const HealthEntries = Schema.fromJsonString(
  Schema.Struct({ entries: Schema.Array(Schema.Struct({ source: Schema.String, problem: Schema.String, hint: Schema.String })) }),
)

/** One plugin file as a person keeps one in the installation's plugin directory, answering `answer`. */
export const greetPlugin = (answer: string) =>
  [
    "import { contribute } from '@notrecode/kernel/contribution'",
    "import { defineOperation } from '@notrecode/kernel/operation'",
    "import { definePlugin } from '@notrecode/kernel/plugin'",
    "import { exposeTools } from '@notrecode/mcp'",
    "import { Effect, Schema } from 'effect'",
    '',
    "const say = defineOperation({ id: 'greet.say', kind: 'query', description: 'Says hello.', input: Schema.Struct({}), output: Schema.Struct({ text: Schema.String }) })",
    '',
    'export default definePlugin({',
    "  id: 'greet',",
    "  version: '1.0.0',",
    '  operations: [say],',
    '  setup: Effect.succeed([',
    `    contribute(say).impl({ name: 'greet', run: () => Effect.succeed({ text: ${JSON.stringify(answer)} }) }),`,
    "    exposeTools({ name: 'greet', entries: [{ _tag: 'Tool', operation: 'greet.say', render: { _tag: 'Text', lines: ['{text}'] } }] }),",
    '  ]),',
    '})',
    '',
  ].join('\n')

export const seen = (locator: Locator, what: string) =>
  Effect.tryPromise(() => locator.waitFor({ state: 'visible', timeout: 90_000 })).pipe(
    Effect.catch(() =>
      Effect.flatMap(
        Effect.promise(() => locator.page().locator('body').innerText()),
        text => Effect.die(new Error(`the page never showed ${what}; it showed:\n${text.slice(0, 1_500)}`)),
      ),
    ),
  )

export const composer = (page: Page) => page.getByRole('combobox', { name: 'Message' })

const modKey = globalThis.process.platform === 'darwin' ? 'Meta' : 'Control'

/** Runs one palette row: what a person types, then the row (`row`: a selector under the list). */
export const palette = (page: Page, options: { readonly query: string; readonly row: string }) =>
  Effect.promise(async () => {
    await page.keyboard.press(`${modKey}+k`)
    await page.locator('#palette-input').fill(options.query)
    await page.locator(`#palette-list ${options.row}`).first().click({ timeout: 30_000 })
  })

/** The ids of the shown panels drawing the Agents view (a group draws its active tab only). */
export const agentsPanels = (page: Page) =>
  Effect.promise(() => page.locator('[data-wb-body]:has(#agents-panel)').evaluateAll(nodes => nodes.map(node => node.getAttribute('data-wb-body') ?? '')))

/**
 * Every `--hot` server watches this checkout and these files rewrite its sources, so two of them at once in one checkout
 * would reload each other's servers. A file holds this lock from its web build to its end: the files of one checkout run
 * one after another, while separate checkouts (the landing gate's shard hosts) run them side by side. A holder that died
 * without releasing it leaves its pid behind, and a lock whose pid is gone is free.
 */
const checkoutLock = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = `${repoRoot}/node_modules/.cache`
  const lock = `${directory}/served-hot-reload.lock`
  yield* fs.makeDirectory(directory, { recursive: true })
  const take = fs.makeDirectory(lock).pipe(
    Effect.andThen(fs.writeFileString(`${lock}/pid`, String(globalThis.process.pid))),
    Effect.as(true),
    Effect.catch(() =>
      fs.readFileString(`${lock}/pid`).pipe(
        Effect.flatMap(pid => (isAlive(Number(pid)) ? Effect.succeed(false) : fs.remove(lock, { recursive: true }).pipe(Effect.as(false)))),
        Effect.orElseSucceed(() => false),
      ),
    ),
  )
  yield* Effect.acquireRelease(take.pipe(Effect.repeat({ schedule: Schedule.spaced('500 millis'), until: taken => taken })), () =>
    fs.remove(lock, { recursive: true }).pipe(Effect.orDie),
  )
})

/** The layer's own bound: its web build, after waiting for the files of this checkout that hold the lock before it. */
export const hotLayerTimeout = '30 minutes'

/** A real `vite build` of this tree, made once per file: what every server of that file serves. */
class WebBuild extends Context.Service<WebBuild, { readonly directory: string }>()('test/served-hot-reload/WebBuild') {}

export const webBuildLayer = Layer.effect(
  WebBuild,
  Effect.gen(function* () {
    yield* checkoutLock
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-hot-web-' })
    const child = yield* ChildProcess.make(globalThis.process.execPath, [webBuild, '--out-dir', directory], {
      extendEnv: true,
      stdout: 'ignore',
      stderr: 'pipe',
    })
    const stderr = yield* child.stderr.pipe(Stream.decodeText, Stream.mkString)
    const code = yield* child.exitCode
    if (Number(code) !== 0) return yield* Effect.die(new Error(`the web build exited ${String(code)}: ${stderr.slice(-2_000)}`))

    return { directory }
  }),
).pipe(Layer.provideMerge(platform))

/** Waits on a fact another process makes true, reading it every 50 ms, for at most `within`. */
export const eventually = <E, R>(fact: Effect.Effect<boolean, E, R>, within: `${number} seconds`, what: Effect.Effect<string>) =>
  fact.pipe(
    Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: done => done }),
    Effect.timeoutOption(within),
    Effect.flatMap(
      Option.match({ onNone: () => Effect.flatMap(what, text => Effect.die(new Error(`timed out waiting for ${text}`))), onSome: () => Effect.void }),
    ),
  )

/** Whether `pid` still runs: signal 0 checks without sending anything. */
export const isAlive = (pid: number) => {
  try {
    globalThis.process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** The pid of the successor a core edit started, from the line the handing-over server prints. */
export const successorOf = (served: {
  readonly serve: { readonly stderr: Effect.Effect<string> }
  readonly failure: (what: string) => Effect.Effect<string>
}) =>
  Effect.gen(function* () {
    let successor = 0
    yield* eventually(
      Effect.map(served.serve.stderr, text => {
        successor = Number(/handed over to pid (\d+)/u.exec(text)?.[1] ?? 0)
        return successor !== 0
      }),
      '60 seconds',
      served.failure('a core edit to start a successor'),
    )

    return successor
  })

/** A checkout file this test rewrites, put back as it was however the test ends. */
export const checkoutFile = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const original = yield* Effect.acquireRelease(fs.readFileString(file), text => fs.writeFileString(file, text).pipe(Effect.orDie))

    return { original, write: (text: string) => fs.writeFileString(file, text) }
  })

/** A scratch home served from source, the owner's HTTP calls on it, and the gated turn's files. */
export const servedHome = (options: {
  readonly args: ReadonlyArray<string>
  readonly plugins?: Readonly<Record<string, string>>
  /** Serve a copy of the file's web build that the server may rebuild into (`--hot`), instead of the shared one. */
  readonly ownWebBuild?: boolean
  /** Settings this server reads from its environment (a bound, a nonce): merged over the defaults. */
  readonly environment?: Readonly<Record<string, string>>
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const web = yield* WebBuild
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-hot-serve-' })
    const home = path.join(root, 'home')
    const project = path.join(root, 'project')
    const started = path.join(root, 'started')
    const gate = path.join(root, 'gate')
    const script = path.join(root, 'turns.json')
    for (const directory of [home, project, path.join(home, 'plugins')]) yield* fs.makeDirectory(directory, { recursive: true })
    yield* fs.writeFileString(
      path.join(home, 'config.json'),
      // A shell tool runs without asking; a plugin file's empty grant runs where the host cannot take the network away.
      `${JSON.stringify(setupLeft({ approvals: { mode: 'full-access' }, plugins: { isolationNetwork: { allowUnenforced: true } } }), null, 2)}\n`,
    )
    yield* fs.writeFileString(
      script,
      JSON.stringify([
        {
          match: 'through the edit',
          text: ['Waiting for the gate.'],
          toolCalls: [{ name: 'shell_run', params: { command: `touch ${started}; while [ ! -e ${gate} ]; do sleep 0.05; done; echo gate-open` } }],
        },
        { match: 'through the edit', text: ['Finished after the edit.'] },
      ]),
    )
    for (const [name, text] of Object.entries(options.plugins ?? {})) yield* fs.writeFileString(path.join(home, 'plugins', name), text)
    const nonce = WallClock.randomId()
    const webDist = options.ownWebBuild === true ? path.join(root, 'web') : web.directory
    if (options.ownWebBuild === true) yield* fs.copy(web.directory, webDist)
    const serve = yield* startOwnedServe({
      bundle: cliEntry,
      home,
      cwd: project,
      args: options.args,
      env: {
        NOTRECODE_SHARED_SERVER: 'off',
        NOTRECODE_WEB_DIST: webDist,
        NOTRECODE_SCRIPTED_MODEL: script,
        NOTRECODE_TEST_HOT_NONCE: nonce,
        // A successor (a core edit's takeover) is trusted soon, so the old server leaves while the page is open.
        NOTRECODE_SERVE_PROBATION_MS: '2000',
        ...options.environment,
      },
    })
    yield* Effect.addFinalizer(() => serve.closeOwnerPipe)
    const token = (yield* fs.readFileString(path.join(home, 'secrets', 'SERVER_OWNER'))).trim()

    const call = (id: string, input: Schema.Json) =>
      Effect.tryPromise(async () => {
        const response = await fetch(`${serve.url}/invoke/${id}`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify(input),
        })
        const body = await response.text()
        if (response.status !== 200) throw new Error(`${id} answered ${response.status}: ${body}`)
        return body
      })
    const recordedPid = Effect.map(fs.readFileString(path.join(home, 'servers', 'served.json')), text => Schema.decodeUnknownSync(Served)(text).pid)
    const failure = (what: string) => serve.stderr.pipe(Effect.map(text => `${what}\nserver stderr:\n${text.slice(-3_000)}`))
    return { serve, home, token, call, recordedPid, failure, nonce, files: { started, gate } }
  })

declare global {
  interface Window {
    __hotMarker?: number
  }
}

/**
 * The whole claim around one `edit`: a page open and a turn in flight before it, `answered` true within seconds after
 * it, then the turn finishes, nothing was delivered twice, the pid is the same and the page kept its socket and window.
 */
export const liveThroughAnEdit = (options: {
  readonly served: Effect.Success<ReturnType<typeof servedHome>>
  readonly edit: Effect.Effect<void, unknown>
  readonly answered: Effect.Effect<boolean, unknown>
  /** A core edit: a successor takes the address over, so the pid changes and the page reconnects (without a reload). */
  readonly takeover?: boolean
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const { serve, token, call, recordedPid, failure, files } = options.served
    assert.strictEqual(yield* recordedPid, serve.pid, 'the home records the server the test started')

    // The page, open before anything moves: every socket it opens is recorded with whether it closed since.
    const browser = yield* Effect.acquireRelease(
      Effect.promise(() => chromium.launch()),
      instance => Effect.promise(() => instance.close()),
    )
    const page = yield* Effect.promise(() => browser.newPage({ viewport: { width: 1280, height: 800 } }))
    const sockets: Array<{ readonly url: string; closed: boolean }> = []
    page.on('websocket', socket => {
      const entry = { url: socket.url(), closed: false }
      sockets.push(entry)
      socket.on('close', () => (entry.closed = true))
    })
    yield* Effect.promise(() => page.goto(serve.url))
    yield* seen(composer(page), 'the composer')
    yield* Effect.promise(() => page.evaluate(() => void (globalThis.window.__hotMarker = 1)))
    let loads = 0
    page.on('load', () => (loads += 1))
    const openBeforeEdit = sockets.filter(socket => !socket.closed)
    assert.isAbove(openBeforeEdit.length, 0, 'the page holds its connection before the edit')

    // A turn in flight across the edit, followed the way a page does.
    const thread = yield* Effect.flatMap(call('threads.create', { title: 'a turn through a plugin edit' }), body =>
      Schema.decodeUnknownEffect(Schema.fromJsonString(Created))(body),
    )
    const client = yield* connect(serve.url.replace(/^http/u, 'ws'), { token }).pipe(Effect.provide(Socket.layerWebSocketConstructorGlobal))
    const cursors = yield* Ref.make<ReadonlyArray<number>>([])
    const finished = yield* Deferred.make<void>()
    yield* client.stream(agentEvents, { threadId: thread.id }).pipe(
      Stream.runForEach(output =>
        output._tag === 'Lagged'
          ? Ref.update(cursors, all => [...all, -1])
          : Ref.update(cursors, all => [...all, output.cursor]).pipe(
              Effect.andThen(output.event._tag === 'TurnFinished' ? Deferred.succeed(finished, undefined) : Effect.void),
            ),
      ),
      Effect.forkScoped,
    )
    yield* call('messages.send', { thread: thread.id, parts: [{ _tag: 'Text', text: 'Keep working through the edit.' }] })
    const run = yield* Effect.flatMap(call('agent.run', { threadId: thread.id }), body => Schema.decodeUnknownEffect(Schema.fromJsonString(Started))(body))
    yield* eventually(fs.exists(files.started), '60 seconds', failure('the turn to reach its gate'))

    // The edit: the plugin's source changes on disk, nothing else is asked of the server.
    yield* options.edit
    // A successor boots a whole server from source first; an in-process reload takes seconds.
    yield* eventually(
      options.answered.pipe(Effect.orElseSucceed(() => false)),
      options.takeover === true ? '120 seconds' : '20 seconds',
      failure('the edited behaviour to be served'),
    )

    yield* fs.writeFileString(files.gate, '')
    const done = yield* Deferred.await(finished).pipe(Effect.timeoutOption('60 seconds'))
    if (Option.isNone(done)) return yield* Effect.die(new Error(yield* failure('the turn did not finish after the edit')))
    assert.include(yield* call('runs.get', { runId: run.runId }), '"completed"', 'the run ended completed, not interrupted')
    const received = yield* Ref.get(cursors)
    assert.notInclude(received, -1, 'the follower never fell behind')
    assert.deepStrictEqual(
      received,
      [...new Set(received)].sort((a, b) => a - b),
      'nothing was delivered twice',
    )

    assert.strictEqual(loads, 0, 'the page did not reload')
    assert.strictEqual(yield* Effect.promise(() => page.evaluate(() => globalThis.window.__hotMarker)), 1, 'the window kept its state')
    if (options.takeover === true) {
      const next = yield* recordedPid
      assert.notStrictEqual(next, serve.pid, 'a successor on the new code serves the home')
      assert.isTrue(globalThis.process.kill(next, 0), 'the successor is alive')
      return
    }
    // The same process served all of it, and the page never noticed.
    assert.strictEqual(yield* recordedPid, serve.pid, 'the home still records the same server')
    assert.isTrue(globalThis.process.kill(serve.pid, 0), 'the server process is alive')
    assert.isTrue(
      openBeforeEdit.some(socket => !socket.closed),
      `the page kept a connection it held before the edit: ${JSON.stringify(sockets)}`,
    )
  })

/** Whether `ui.contributions` answers `text` now (a panel description, a block title); the page reads the same operation. */
export const contributionsSay = (call: (id: string, input: Schema.Json) => Effect.Effect<string, unknown>, text: string) =>
  Effect.map(call('ui.contributions', {}), body => body.includes(JSON.stringify(text).slice(1, -1)))

/** Appended to a launcher source: each import keeps `payload` for good, in the server carrying `nonce` only. */
export const keptPerImport = (nonce: string, payload: string) =>
  [
    '',
    `if (globalThis.process.env['NOTRECODE_TEST_HOT_NONCE'] === ${JSON.stringify(nonce)}) {`,
    '  globalThis.hotProbeKept ??= []',
    `  globalThis.hotProbeKept.push(${payload})`,
    '}',
    '',
  ].join('\n')

const occurrences = (text: string, needle: string) => text.split(needle).length - 1

/** One save of the launcher's description (`text`), waited on until the server says it reloaded. */
export const saveLauncher = (options: {
  readonly served: Effect.Success<ReturnType<typeof servedHome>>
  readonly metadata: Effect.Success<ReturnType<typeof checkoutFile>>
  readonly text: string
}) =>
  Effect.gen(function* () {
    const reloads = occurrences(yield* options.served.serve.stderr, 'hot: reloaded')
    yield* options.metadata.write(options.metadata.original.replace(launcherDescription, options.text))
    yield* eventually(
      Effect.map(options.served.serve.stderr, text => occurrences(text, 'hot: reloaded') > reloads),
      '60 seconds',
      options.served.failure(`the save "${options.text}" to reload`),
    )
  })

/** Saves the launcher (`label` and a count) until the server said `until` `times` times, at most `saves` saves. */
export const saveUntil = (options: {
  readonly served: Effect.Success<ReturnType<typeof servedHome>>
  readonly metadata: Effect.Success<ReturnType<typeof checkoutFile>>
  readonly label: string
  readonly until: string
  readonly times: number
  readonly saves: number
}) =>
  Effect.gen(function* () {
    const said = Effect.map(options.served.serve.stderr, text => occurrences(text, options.until) >= options.times)
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each save waits on the reload before the next
    for (let save = 1; save <= options.saves && !(yield* said); save += 1)
      yield* saveLauncher({ served: options.served, metadata: options.metadata, text: `Choose a view, ${options.label} ${save}.` })
    yield* eventually(said, '15 seconds', options.served.failure(`"${options.until}" ${options.times} time(s) within ${options.saves} saves`))
  })
