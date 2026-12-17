import { Effect, FileSystem, Option, Path, Record, Ref, Schema } from 'effect'
import { LkgData } from './data.ts'
import { type Captured, capture, shellQuote } from './process.ts'
import { untilReadyLine } from './ready-line.ts'
import type { GateCheck, MigrationRef } from './store.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

interface GateInput {
  /** The candidate's dist directory (bundle, chunks, maybe the Bun binary). */
  readonly dist: string
  /** Scratch space for the gate's homes; removed by the caller. */
  readonly workdir: string
  readonly node: string
  /** The installation's database: read through a read-only snapshot, never opened for writing. */
  readonly liveHome: string
  readonly liveDatabase: string
  /** The Bun binary inside `dist`, checked like the bundle when present. */
  readonly bun: Option.Option<string>
  readonly checkout: Option.Option<string>
  readonly tests: ReadonlyArray<string>
}

export interface GateResult {
  readonly ok: boolean
  readonly version: string
  readonly checks: ReadonlyArray<GateCheck>
  /** What the candidate applies to a fresh home: recorded in the manifest so the launcher can compare later. */
  readonly migrations: ReadonlyArray<MigrationRef>
  /** Every command the gate ran with its output. */
  readonly log: string
}

const Operations = Schema.fromJsonString(Schema.Array(Schema.Struct({ id: Schema.String })))
const Status = Schema.fromJsonString(Schema.Struct({ sqlite: Schema.String }))
const ThreadPage = Schema.fromJsonString(Schema.Struct({ threads: Schema.Array(Schema.Unknown) }))
const ConfigObject = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json))

/** Keys that point the runtime at the live data; the gate's copy must stay on its own. */
const dataLocationKeys = new Set(['dataDir', 'sqlite'])

/**
 * Builds the home the candidate runs on: the live `config.json` minus its data location (so a candidate that cannot
 * decode the user's config is refused) and a `VACUUM INTO` snapshot of the live database.
 */
const prepareDataHome = Effect.fn('data home prepare')(function* (options: { readonly input: GateInput; readonly home: string }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  yield* fs.makeDirectory(path.join(options.home, 'data'), { recursive: true })
  const config = path.join(options.input.liveHome, 'config.json')
  if (yield* fs.exists(config)) {
    const text = yield* fs.readFileString(config)
    const decoded = Schema.decodeUnknownOption(ConfigObject)(text)
    const kept = Option.map(decoded, value => Record.filter(value, (_, key) => !dataLocationKeys.has(key)))
    yield* fs.writeFileString(path.join(options.home, 'config.json'), Option.match(kept, { onNone: () => text, onSome: value => JSON.stringify(value) }))
  }
  const database = path.join(options.home, 'data', 'notrecode.sqlite')
  if (yield* fs.exists(options.input.liveDatabase)) yield* LkgData.snapshotDatabase({ from: options.input.liveDatabase, to: database })

  return database
})

/**
 * The health gate. Each check runs the candidate as a separate process on its own home, never on the live one, and the
 * first failure stops the gate:
 *
 * 1. `boots` — `--version` exits 0 and names a version. The entry answers it alone, so this proves only the entry file.
 * 2. `ops` — `ops --json` lists the registry, `threads.create` included: the first check that loads the CLI chunks, so
 *    a build whose chunks are missing or fail to evaluate stops here.
 * 3. `storage` — `status --json` and `threads list --json` on a snapshot of the live data and config.
 * 3b. `serve` — `serve --port 0` on a home of its own prints its URL (then the gate stops it). The server path loads
 *    code no short command does: a Bun binary once crashed on `serve` alone while 1–3 passed.
 * 4. `migrations` — the candidate's migrations, applied to a fresh home, cover every migration in the live data for the
 *    plugins it has: migrations are forward-only, so a build older than the data is refused.
 * 5. `tests` — the configured vitest files, from the checkout (only when `gateTests` names some).
 *
 * 1–3b run for the bundle and again for the Bun binary when the build has one.
 */
export const runGate = Effect.fn('lkg gate')(function* (input: GateInput) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const checks = yield* Ref.make<ReadonlyArray<GateCheck>>([])
  const log = yield* Ref.make('')
  const project = path.join(input.workdir, 'project')
  const dataHome = path.join(input.workdir, 'data-home')
  const freshHome = path.join(input.workdir, 'fresh-home')
  const serveHome = path.join(input.workdir, 'serve-home')
  yield* fs.makeDirectory(project, { recursive: true })
  yield* fs.makeDirectory(freshHome, { recursive: true })
  yield* fs.makeDirectory(serveHome, { recursive: true })
  // `serve` refuses to start without a token; this one is random and lives only as long as the probe.
  yield* fs.writeFileString(
    path.join(serveHome, 'config.json'),
    JSON.stringify({ server: { host: '127.0.0.1', tokens: [{ token: 'secret:LKG_GATE', participant: { id: 'lkg-gate', kind: 'human' } }] } }),
  )
  const gateToken = WallClock.randomId()
  const database = yield* prepareDataHome({ input, home: dataHome })
  const data = yield* LkgData.readMigrations(database)

  const record = (check: GateCheck) =>
    Effect.as(
      Ref.update(checks, all => [...all, check]),
      check.ok,
    )
  const exec = (options: { readonly command: string; readonly args: ReadonlyArray<string>; readonly home: string }) =>
    Effect.tap(
      capture({
        command: options.command,
        args: options.args,
        cwd: project,
        // The candidate must not believe it is the launcher's build, and must not find the live store.
        env: { NOTRECODE_HOME: options.home, NOTRECODE_PROJECT: project, NOTRECODE_LKG_ID: '', NOTRECODE_LKG_ROOT: '', NO_COLOR: '1' },
      }),
      (result: Captured) =>
        Ref.update(log, text => `${text}$ ${shellQuote([options.command, ...options.args])}\n${result.stdout}${result.stderr}[exit ${result.exitCode}]\n\n`),
    )
  /** The line that says what went wrong: the CLI's `error:` line, an uncaught `…Error: …`, else the last line printed. */
  const failure = (result: Captured) => {
    const lines = result.stderr.trim().split('\n')
    const line = lines.find(text => text.startsWith('error:')) ?? lines.find(text => /^\w*Error\b/.test(text)) ?? lines.at(-1) ?? ''
    return line.slice(0, 300) || `exit ${result.exitCode}`
  }

  const runtimeChecks = (runtime: { readonly name: 'node' | 'bun'; readonly command: string; readonly args: ReadonlyArray<string> }) =>
    Effect.gen(function* () {
      const run = (args: ReadonlyArray<string>, home: string) => exec({ command: runtime.command, args: [...runtime.args, ...args], home })
      const booted = yield* run(['--version'], freshHome)
      const version = /^notre (\S+)/m.exec(booted.stdout)?.[1]
      const ok = yield* record({
        name: 'boots',
        runtime: runtime.name,
        ok: booted.exitCode === 0 && version !== undefined,
        detail: version === undefined ? failure(booted) : `notre ${version}`,
      })
      if (!ok || version === undefined) return Option.none<string>()

      const listed = yield* run(['ops', '--json'], freshHome)
      const operations = Option.getOrElse(Schema.decodeUnknownOption(Operations)(listed.stdout), () => [])
      const registered = listed.exitCode === 0 && operations.some(operation => operation.id === 'threads.create')
      if (
        !(yield* record({
          name: 'ops',
          runtime: runtime.name,
          ok: registered,
          detail: registered ? `${operations.length} operations` : failure(listed),
        }))
      )
        return Option.none<string>()

      const status = yield* run(['status', '--json'], dataHome)
      const opened = Option.getOrUndefined(Schema.decodeUnknownOption(Status)(status.stdout))?.sqlite
      const threads = opened === database ? yield* run(['threads', 'list', '--json'], dataHome) : status
      const stored = opened === database && threads.exitCode === 0 && Option.isSome(Schema.decodeUnknownOption(ThreadPage)(threads.stdout))
      if (
        !(yield* record({
          name: 'storage',
          runtime: runtime.name,
          ok: stored,
          detail: stored ? `status and threads list on a snapshot of the live data (${data.length} migrations)` : failure(threads),
        }))
      )
        return Option.none<string>()

      const serveArgs = [...runtime.args, 'serve', '--no-hot', '--port', '0']
      const served = yield* untilReadyLine({
        command: runtime.command,
        args: serveArgs,
        cwd: project,
        env: {
          NOTRECODE_HOME: serveHome,
          NOTRECODE_PROJECT: project,
          NOTRECODE_LKG_ID: '',
          NOTRECODE_LKG_ROOT: '',
          NO_COLOR: '1',
          NOTRECODE_SECRET_LKG_GATE: gateToken,
        },
        ready: /^https?:\/\//u,
      })
      yield* Ref.update(
        log,
        text => `${text}$ ${shellQuote([runtime.command, ...serveArgs])}\n${Option.getOrElse(served.ready, () => '')}\n${served.stderr}\n\n`,
      )
      if (
        !(yield* record({
          name: 'serve',
          runtime: runtime.name,
          ok: Option.isSome(served.ready),
          detail: Option.match(served.ready, {
            onSome: () => 'serve --port 0 printed its URL',
            onNone: () => failure({ exitCode: -1, stdout: '', stderr: served.stderr }),
          }),
        }))
      )
        return Option.none<string>()

      return Option.some(version)
    })

  const passed = yield* runtimeChecks({ name: 'node', command: input.node, args: [path.join(input.dist, 'notre.mjs')] })
  const finish = (migrations: ReadonlyArray<MigrationRef>) =>
    Effect.gen(function* () {
      const all = yield* Ref.get(checks)

      return {
        ok: all.length > 0 && all.every(check => check.ok),
        version: Option.getOrElse(passed, () => 'unknown'),
        checks: all,
        migrations,
        log: yield* Ref.get(log),
      } satisfies GateResult
    })
  if (Option.isNone(passed)) return yield* finish([])

  if (Option.isSome(input.bun)) {
    const binary = yield* runtimeChecks({ name: 'bun', command: path.join(input.dist, input.bun.value), args: [] })
    if (Option.isNone(binary)) return yield* finish([])
  }

  const fresh = yield* exec({ command: input.node, args: [path.join(input.dist, 'notre.mjs'), 'plugins', 'list', '--json'], home: freshHome })
  const known = fresh.exitCode === 0 ? yield* LkgData.readMigrations(path.join(freshHome, 'data', 'notrecode.sqlite')) : []
  const newer = LkgData.migrationsNewerThan({ data, known })
  const compatible = fresh.exitCode === 0 && known.length > 0 && newer.length === 0
  const migrationsDetail =
    fresh.exitCode !== 0
      ? failure(fresh)
      : newer.length > 0
        ? `older than the data: ${newer.map(row => `${row.plugin}/${row.id}`).join(', ')} unknown to this build`
        : `knows ${known.length} migrations; the data has none newer`
  if (!(yield* record({ name: 'migrations', runtime: 'node', ok: compatible, detail: migrationsDetail }))) return yield* finish(known)

  if (input.tests.length > 0) {
    if (Option.isNone(input.checkout)) {
      yield* record({ name: 'tests', runtime: 'source', ok: false, detail: 'gateTests need a checkout: pass --source <checkout>' })
      return yield* finish(known)
    }
    const tested = yield* capture({ command: 'pnpm', args: ['exec', 'vitest', 'run', ...input.tests], cwd: input.checkout.value, timeout: '10 minutes' })
    yield* Ref.update(log, text => `${text}$ pnpm exec vitest run ${shellQuote(input.tests)}\n${tested.stdout}${tested.stderr}[exit ${tested.exitCode}]\n\n`)
    yield* record({ name: 'tests', runtime: 'source', ok: tested.exitCode === 0, detail: tested.exitCode === 0 ? input.tests.join(', ') : failure(tested) })
  }
  return yield* finish(known)
})
