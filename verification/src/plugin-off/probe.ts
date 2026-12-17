import { chromium, type Browser } from '@playwright/test'
import { Host, testOwnerEnv } from '@notrecode/host'
import { Deferred, Effect, FileSystem, Option, Path, Queue, Ref, Schema, type Scope, Stream } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { spawnPty } from '../../../apps/cli/test/pty.ts'
import {
  closureOf,
  dependentsFromRefusal,
  doctorFails,
  judgeCommand,
  judgeDoctor,
  judgePage,
  judgeRecovery,
  type Outcome,
  type PageReading,
  type Row,
  type RowResult,
  rowConfig,
} from './matrix.ts'

/**
 * The process half of the any-plugin-off matrix: every row boots a fresh scratch home whose `config.json` turns the row's
 * closure off, then drives the real surfaces — `notre --help`, `notre doctor --json`, `notre serve --port 0` and the page it
 * serves in Chromium, `notre mcp serve` over stdio, `notre tui` in a pty — with a sealed environment (no provider key, no
 * `~/.notrecode`, the scripted model). Nothing is mocked; nothing outlives the row's scope.
 */

/** Where the row's processes come from: the built bundle (`notre.mjs`, it carries the web UI) and the source entry the pty runs. */
export interface Binaries {
  readonly bundle: string
}

const PluginRows = Schema.fromJsonString(Schema.Array(Schema.Struct({ id: Schema.String, status: Schema.String })))
const Envelope = Schema.fromJsonString(Schema.Struct({ error: Schema.Struct({ message: Schema.String }) }))
const Tools = Schema.fromJsonString(Schema.Struct({ id: Schema.Literal(2), result: Schema.Struct({ tools: Schema.Array(Schema.Unknown) }) }))
const Login = Schema.fromJsonString(Schema.Struct({ link: Schema.String }))

interface Run {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

/** One scratch installation: its home, the `HOME` a login probe finds empty, and a project directory nobody trusted. */
interface Install {
  readonly home: string
  readonly user: string
  readonly project: string
  readonly env: Readonly<Record<string, string>>
}

const install = Effect.fn('plugin-off install')(function* (options: { readonly root: string; readonly name: string; readonly config?: unknown }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const env = yield* (yield* Host).env
  const base = path.join(options.root, options.name)
  const home = path.join(base, 'home')
  const user = path.join(base, 'user')
  const project = path.join(base, 'project')
  for (const directory of [home, user, project]) yield* fs.makeDirectory(directory, { recursive: true })
  const script = path.join(base, 'turns.json')
  yield* fs.writeFileString(script, JSON.stringify([{ text: ['Scripted reply.'] }]))
  if (options.config !== undefined) yield* fs.writeFileString(path.join(home, 'config.json'), `${JSON.stringify(options.config, null, 2)}\n`)

  const inherited = Object.fromEntries(['PATH', 'TMPDIR', 'LANG'].flatMap(name => (env[name] === undefined ? [] : [[name, env[name]]])))
  return {
    home,
    user,
    project,
    env: {
      ...inherited,
      HOME: user,
      NOTRECODE_HOME: home,
      NOTRECODE_PROJECT: project,
      NOTRECODE_SCRIPTED_MODEL: script,
      NOTRECODE_SHARED_SERVER: 'off',
      NOTRECODE_OPEN: '0',
      ...(yield* testOwnerEnv),
      NO_COLOR: '1',
      CI: '1',
    },
  } satisfies Install
})

const spawnCli = Effect.fn('plugin-off spawn cli')(function* (options: {
  readonly binaries: Binaries
  readonly install: Install
  readonly args: ReadonlyArray<string>
  readonly stdin?: Stream.Stream<Uint8Array>
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  return yield* spawner.spawn(
    ChildProcess.make((yield* Host).execPath, [options.binaries.bundle, ...options.args], {
      cwd: options.install.project,
      env: options.install.env,
      extendEnv: false,
      stdin: options.stdin === undefined ? 'ignore' : { stream: options.stdin, endOnDone: true },
      stdout: 'pipe',
      stderr: 'pipe',
      forceKillAfter: '2 seconds',
    }),
  )
})

/** One command to completion, bounded: a hang is an answer too (`exitCode` -1 and the output so far). */
const runCli = (options: { readonly binaries: Binaries; readonly install: Install; readonly args: ReadonlyArray<string> }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawnCli(options)
      const result = yield* Effect.all(
        [handle.exitCode, Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr))],
        { concurrency: 'unbounded' },
      ).pipe(Effect.timeoutOption('90 seconds'))

      return Option.match(result, {
        onNone: (): Run => ({ exitCode: -1, stdout: '', stderr: `notre ${options.args.join(' ')} did not finish in 90 s` }),
        onSome: ([exitCode, stdout, stderr]): Run => ({ exitCode: Number(exitCode), stdout, stderr }),
      })
    }),
  ).pipe(Effect.catch(error => Effect.succeed<Run>({ exitCode: -1, stdout: '', stderr: `could not start: ${error.message}` })))

/** The built-ins a fresh installation runs, as `notre plugins list --json` prints them. */
export const enabledBuiltins = Effect.fn('plugin-off enabled builtins')(function* (options: { readonly binaries: Binaries; readonly root: string }) {
  const fresh = yield* install({ root: options.root, name: 'list' })
  const run = yield* runCli({ binaries: options.binaries, install: fresh, args: ['plugins', 'list', '--json'] })
  const rows = yield* Schema.decodeUnknownEffect(PluginRows)(run.stdout).pipe(Effect.orDie)

  return rows.filter(row => row.status === 'enabled').map(row => row.id)
})

/**
 * The direct dependents of `id`, read from `notre plugins disable <id>` on a fresh installation: the refusal names them, a
 * disable that goes through has none. This is the path a person takes, so the report also says what they were told.
 */
const dependentsOf = Effect.fn('plugin-off dependents of')(function* (options: { readonly binaries: Binaries; readonly root: string; readonly id: string }) {
  const fresh = yield* install({ root: options.root, name: `deps-${options.id}` })
  const run = yield* runCli({ binaries: options.binaries, install: fresh, args: ['plugins', 'disable', options.id, '--json'] })

  if (run.exitCode === 0) return []
  const envelope = Schema.decodeUnknownOption(Envelope)(run.stderr.trim().split('\n').at(-1) ?? '')
  return Option.match(envelope, { onNone: () => [], onSome: value => dependentsFromRefusal(options.id, value.error.message) })
})

/**
 * The dependents graph, probed lazily from `ids`: each refusal's dependents are probed in turn, so the map covers the
 * whole closure of every asked id and nothing else.
 */
export const dependentsGraph = Effect.fn('plugin-off dependents graph')(function* (options: {
  readonly binaries: Binaries
  readonly root: string
  readonly ids: ReadonlyArray<string>
}) {
  const graph = new Map<string, ReadonlyArray<string>>()
  let pending = [...new Set(options.ids)]
  while (pending.length > 0) {
    const probed = yield* Effect.forEach(pending, id => Effect.map(dependentsOf({ ...options, id }), dependents => [id, dependents] as const), {
      concurrency: 4,
    })
    for (const [id, dependents] of probed) graph.set(id, dependents)
    pending = [...new Set(probed.flatMap(([, dependents]) => dependents))].filter(id => !graph.has(id))
  }

  return graph
})

/** `notre serve --port 0`, its address and, when the web sign-in serves one, an owner login link minted the way the CLI does. */
const serve = Effect.fn('plugin-off serve')(function* (options: { readonly binaries: Binaries; readonly install: Install }) {
  const path = yield* Path.Path
  const fs = yield* FileSystem.FileSystem
  const handle = yield* spawnCli({ ...options, args: ['serve', '--no-hot', '--port', '0'] })
  const stderr = yield* Ref.make('')
  yield* handle.stderr.pipe(
    Stream.decodeText,
    Stream.runForEach(text => Ref.update(stderr, current => current + text)),
    Effect.forkScoped,
  )
  const address = yield* Deferred.make<string>()
  yield* handle.stdout.pipe(
    Stream.decodeText,
    Stream.splitLines,
    Stream.runForEach(line => (line.startsWith('http://') ? Deferred.succeed(address, line.trim()).pipe(Effect.asVoid) : Effect.void)),
    Effect.forkScoped,
  )
  const bound = yield* Effect.raceFirst(
    Deferred.await(address).pipe(Effect.map(Option.some)),
    handle.exitCode.pipe(
      Effect.map(() => Option.none<string>()),
      Effect.orElseSucceed(() => Option.none<string>()),
    ),
  ).pipe(Effect.timeoutOption('90 seconds'), Effect.map(Option.flatten))
  if (Option.isNone(bound)) {
    const code = yield* handle.exitCode.pipe(Effect.timeoutOption('2 seconds'), Effect.orElseSucceed(Option.none))
    const run = { exitCode: Option.getOrElse(Option.map(code, Number), () => -1), stdout: '', stderr: yield* Ref.get(stderr) }
    return { outcome: judgeCommand(run), url: Option.none<string>(), link: Option.none<string>(), token: '' }
  }
  const token = (yield* fs.readFileString(path.join(options.install.home, 'secrets', 'SERVER_OWNER')).pipe(Effect.orElseSucceed(() => ''))).trim()
  const link = yield* HttpClient.execute(
    HttpClientRequest.post(`${bound.value}/invoke/web.login`).pipe(HttpClientRequest.bearerToken(token), HttpClientRequest.bodyText('{}', 'application/json')),
  ).pipe(
    Effect.flatMap(response => (response.status === 200 ? response.text : Effect.succeed(''))),
    Effect.map(text => Option.map(Schema.decodeUnknownOption(Login)(text), value => value.link)),
    Effect.provide(FetchHttpClient.layer),
    Effect.orElseSucceed(() => Option.none<string>()),
  )

  return { outcome: { verdict: 'ok', note: `bound ${bound.value}` } satisfies Outcome, url: bound, link, token }
})

/**
 * A live row's change: `plugins.disable` with its dependents on the running server, as the Plugins page sends it. `ok`
 * when the server answered and still binds; its refusal is judged like any command's (a hint is `guided`).
 */
const disableLive = Effect.fn('plugin-off disable live')(function* (options: { readonly url: string; readonly token: string; readonly id: string }) {
  const answer = yield* HttpClient.execute(
    HttpClientRequest.post(`${options.url}/invoke/plugins.disable`).pipe(
      HttpClientRequest.bearerToken(options.token),
      HttpClientRequest.bodyText(JSON.stringify({ id: options.id, withDependents: true }), 'application/json'),
    ),
  ).pipe(
    Effect.flatMap(response => Effect.map(response.text, text => ({ status: response.status, text }))),
    Effect.provide(FetchHttpClient.layer),
    Effect.orElseSucceed(() => ({ status: 0, text: 'the server did not answer' })),
  )

  if (answer.status === 200) return { verdict: 'ok', note: `live disable of ${options.id} answered` } satisfies Outcome
  return judgeCommand({ exitCode: 1, stdout: '', stderr: answer.text })
})

/** A terminal escape sequence (colour, cursor), built from its code so the source holds no control character. */
const ansiEscape = new RegExp(`${String.fromCodePoint(27)}\\[[0-9;?>]*[a-zA-Z]`, 'gu')

const paletteKey = (platform: string) => (platform === 'darwin' ? 'Meta+k' : 'Control+k')

/** The served page in a fresh context: page errors, whether the shell connects, and whether ⌘K opens the palette. */
const readPage = Effect.fn('plugin-off read page')(function* (options: { readonly browser: Browser; readonly target: string }) {
  const platform = (yield* Host).platform
  const context = yield* Effect.acquireRelease(
    Effect.promise(() => options.browser.newContext({ viewport: { width: 1280, height: 800 } })),
    opened => Effect.promise(() => opened.close()),
  )
  return yield* Effect.promise(async (): Promise<PageReading> => {
    const page = await context.newPage()
    const pageErrors: Array<string> = []
    page.on('pageerror', error => pageErrors.push(error.message))
    const response = await page.goto(options.target).catch(() => null)
    const settled = await Promise.race([
      page
        .locator('#connection[data-status="connected"]')
        .first()
        .waitFor({ state: 'attached', timeout: 30_000 })
        .then(() => 'connected' as const),
      page
        .locator('#login-code')
        .first()
        .waitFor({ state: 'attached', timeout: 30_000 })
        .then(() => 'sign-in' as const),
    ]).catch(() => 'neither' as const)
    let palette = false
    if (settled === 'connected') {
      await page.keyboard.press(paletteKey(platform))
      palette = await page
        .locator('#palette-input')
        .waitFor({ state: 'visible', timeout: 10_000 })
        .then(() => true)
        .catch(() => false)
    }
    const text = await page
      .locator('body')
      .innerText({ timeout: 5_000 })
      .catch(() => '')
    return {
      status: response?.status() ?? 0,
      pageErrors,
      connected: settled === 'connected',
      signIn: settled === 'sign-in',
      palette,
      text: text.slice(0, 400),
    }
  })
})

/** `notre mcp serve` over stdio: initialize, then `tools/list`; `ok` when it lists at least one tool. */
const mcpTools = (options: { readonly binaries: Binaries; readonly install: Install }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const input = yield* Queue.unbounded<Uint8Array>()
      const encoder = new TextEncoder()
      const messages = [
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'plugin-off', version: '0' } },
        },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      ]
      for (const message of messages) yield* Queue.offer(input, encoder.encode(`${JSON.stringify(message)}\n`))
      const handle = yield* spawnCli({ ...options, args: ['mcp', 'serve'], stdin: Stream.fromQueue(input) })
      const stderr = yield* Ref.make('')
      yield* handle.stderr.pipe(
        Stream.decodeText,
        Stream.runForEach(text => Ref.update(stderr, current => current + text)),
        Effect.forkScoped,
      )
      const listed = yield* handle.stdout.pipe(
        Stream.decodeText,
        Stream.splitLines,
        Stream.map(line => Schema.decodeUnknownOption(Tools)(line)),
        Stream.filter(Option.isSome),
        Stream.map(found => found.value),
        Stream.runHead,
        Effect.timeoutOption('90 seconds'),
        Effect.map(Option.flatten),
      )
      if (Option.isSome(listed))
        return listed.value.result.tools.length > 0
          ? ({ verdict: 'ok', note: `${listed.value.result.tools.length} tools` } satisfies Outcome)
          : ({ verdict: 'broken', note: 'tools/list answered no tool' } satisfies Outcome)
      const code = yield* handle.exitCode.pipe(Effect.timeoutOption('2 seconds'), Effect.orElseSucceed(Option.none))

      return judgeCommand({
        exitCode: Option.getOrElse(Option.map(code, Number), () => -1),
        stdout: '',
        stderr: (yield* Ref.get(stderr)) || 'tools/list never answered',
      })
    }),
  ).pipe(Effect.catch(error => Effect.succeed<Outcome>({ verdict: 'broken', note: `mcp serve: ${String(error)}`.slice(0, 200) })))

/** `notre tui` in a pty, in-process: `ok` once the status line reads `● idle`; an exit is judged like any refusal. */
const tuiReady = (options: { readonly install: Install }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path
      const terminal = yield* Effect.acquireRelease(
        spawnPty({
          args: ['tui', '--color', 'none'],
          cwd: options.install.project,
          env: { ...options.install.env, TERM: 'xterm-256color' },
          pidFile: path.join(options.install.home, 'tui.pid'),
        }),
        session => session.handle.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore, Effect.timeoutOption('10 seconds')),
      )
      const settled = yield* Effect.raceFirst(
        terminal.waitFor('● idle', 'tui', '60 seconds').pipe(
          Effect.as('idle' as const),
          Effect.orElseSucceed(() => 'timeout' as const),
        ),
        terminal.handle.exitCode.pipe(
          Effect.as('exited' as const),
          Effect.orElseSucceed(() => 'exited' as const),
        ),
      )
      const text = (yield* terminal.text()).replaceAll(ansiEscape, ' ')

      if (settled === 'idle') return { verdict: 'ok', note: 'status line reads ● idle' } satisfies Outcome
      if (settled === 'exited') return judgeCommand({ exitCode: 1, stdout: text, stderr: '' })
      return { verdict: 'broken', note: `never idle in 60 s: ${text.replaceAll(/\s+/gu, ' ').slice(-180)}` } satisfies Outcome
    }),
  ).pipe(Effect.catch(error => Effect.succeed<Outcome>({ verdict: 'broken', note: `tui: ${String(error)}`.slice(0, 200) })))

/** The baseline doctor's failing findings: what this host fails anyway (a missing tool, no login), never the row's fault. */
export const baselineDoctorFails = Effect.fn('plugin-off baseline doctor fails')(function* (options: { readonly binaries: Binaries; readonly root: string }) {
  const fresh = yield* install({ root: options.root, name: 'doctor-baseline' })
  const run = yield* runCli({ binaries: options.binaries, install: fresh, args: ['doctor', '--json'] })

  return doctorFails(run.stdout) ?? []
})

/** One row, every surface, in its own installation. */
export const probeRow = (options: {
  readonly binaries: Binaries
  readonly root: string
  readonly browser: Browser
  readonly row: Row
  readonly graph: ReadonlyMap<string, ReadonlyArray<string>>
  readonly baselineFails: ReadonlyArray<string>
}): Effect.Effect<RowResult, never, FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner | Scope.Scope> =>
  Effect.gen(function* () {
    const closure = options.row.raw === true ? [...options.row.off] : closureOf(options.row.off, options.graph)
    const name = options.row.id.replaceAll(/[^a-z0-9-]+/gu, '_')
    const at = yield* install({ root: options.root, name, config: rowConfig(options.row.live === true ? [] : closure) })
    const binaries = options.binaries
    // Listing processes (the page's rail, the TUI) starts a detached supervisor that keeps writing under the home: stop it
    // when the row ends, or it outlives the row and the scratch removal races it.
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        if (!(yield* fs.exists(path.join(at.home, 'processes', 'supervisor.json')).pipe(Effect.orElseSucceed(() => false)))) return
        yield* runCli({ binaries, install: at, args: ['processes', 'shutdown', '--yes'] })
      }),
    )
    const help = judgeCommand(yield* runCli({ binaries, install: at, args: ['--help'] }))
    const doctor = judgeDoctor({ run: yield* runCli({ binaries, install: at, args: ['doctor', '--json'] }), baselineFails: options.baselineFails })
    const web = yield* Effect.scoped(
      Effect.gen(function* () {
        const served = yield* serve({ binaries, install: at })
        const url = served.url
        if (Option.isNone(url)) return { serve: served.outcome, web: { verdict: 'broken', note: 'no server to load' } satisfies Outcome }
        const [target] = options.row.off
        const changed =
          options.row.live === true && target !== undefined ? yield* disableLive({ url: url.value, token: served.token, id: target }) : served.outcome
        const reading = yield* readPage({ browser: options.browser, target: Option.getOrElse(served.link, () => url.value) })

        const page = judgePage(reading)
        const linkNote = Option.isNone(served.link) ? ' (no login link: web.login is not served)' : ''
        return { serve: changed, web: { ...page, note: `${page.note}${linkNote}` } }
      }),
    )
    const mcp = yield* mcpTools({ binaries, install: at })
    const tui = yield* tuiReady({ install: at })
    // Last: it writes the config the surfaces above read.
    const [first] = options.row.off
    const recover: Outcome =
      first === undefined
        ? { verdict: 'ok', note: 'nothing to turn back on' }
        : judgeRecovery({ id: first, run: yield* runCli({ binaries, install: at, args: ['plugins', 'enable', first] }) })

    return {
      row: options.row,
      closure,
      refusals: options.row.off.map(id => ({ id, dependents: options.graph.get(id) ?? [] })),
      outcomes: { help, doctor: { verdict: doctor.verdict, note: doctor.note }, serve: web.serve, web: web.web, mcp, tui, recover },
    }
  }).pipe(
    Effect.catchCause(cause => {
      const failed: Outcome = { verdict: 'broken', note: `harness: ${String(cause)}`.slice(0, 200) }
      return Effect.succeed<RowResult>({
        row: options.row,
        closure: options.row.raw === true ? [...options.row.off] : closureOf(options.row.off, options.graph),
        refusals: [],
        outcomes: { help: failed, doctor: failed, serve: failed, web: failed, mcp: failed, tui: failed, recover: failed },
      })
    }),
  )

/** Chromium for the whole matrix: one browser, a fresh context per row. */
export const launchBrowser = Effect.acquireRelease(
  Effect.promise(() => chromium.launch()),
  browser => Effect.promise(() => browser.close()),
)
