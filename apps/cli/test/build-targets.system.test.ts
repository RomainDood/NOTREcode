import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, FileSystem, Option, Path, PlatformError, Schedule, Schema, Stream } from 'effect'
import * as Digest from 'effect/crypto/Digest'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

const root = new URL('../../../', import.meta.url)

/** `darwin-arm64`, `linux-x64`: the asset naming of `build.ts --targets`, from this machine's own answers. */
const hostTarget = `${globalThis.process.platform === 'linux' ? 'linux' : globalThis.process.platform}-${globalThis.process.arch === 'x64' ? 'x64' : globalThis.process.arch}`
const releaseTargets = ['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64']
const hostIsReleaseTarget = releaseTargets.includes(hostTarget)
const bunRuntimeNetworkFailure =
  /^Failed to download '(bun-[\w.-]+)': (ConnectionRefused|ConnectionReset|ConnectionTimedOut|HostUnreachable|NetworkUnreachable|DNS\w+|Timeout)\s*$/mu

/** Every emitted file, joined: the iroh import lands in whichever chunk the bundler gives it. */
const readBundle = (fs: FileSystem.FileSystem, path: Path.Path, directory: string): Effect.Effect<string, PlatformError.PlatformError> =>
  Effect.gen(function* () {
    const names = yield* fs.readDirectory(directory)
    const parts = yield* Effect.forEach(names, name => {
      const file = path.join(directory, name)
      return Effect.flatMap(fs.stat(file), info => (info.type === 'Directory' ? readBundle(fs, path, file) : fs.readFileString(file)))
    })

    return parts.join('\n')
  })

const run = (command: string, args: ReadonlyArray<string>, options: { readonly cwd: string; readonly env?: Record<string, string> }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const started = ChildProcess.make(command, [...args], { ...options, extendEnv: true, stdin: 'ignore' })
      const child = yield* spawner.spawn(started)
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
        { concurrency: 'unbounded' },
      )

      return { stdout, stderr, exitCode: Number(exitCode) }
    }),
  )

/** One row of `plugins list --json`: `status` and `diagnostics` are how an excluded built-in reports itself. */
const BuiltinRow = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  status: Schema.String,
  diagnostics: Schema.Array(Schema.String),
})

/** One `processes.*` answer: what a start, a stop and a list row carry about the process. */
const ProcessRow = Schema.Struct({ name: Schema.String, status: Schema.String })

/**
 * `true` once `pid` is gone; bounded, because a daemon that ignores `shutdown` must fail the test, not hang it. Signal 0
 * probes liveness without touching the process.
 */
const waitForExit = (pid: number) => {
  const alive = () => {
    try {
      globalThis.process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }
  return Effect.sync(alive).pipe(
    Effect.repeat({ schedule: Schedule.spaced('100 millis'), while: stillAlive => stillAlive, times: 50 }),
    Effect.map(stillAlive => !stillAlive),
  )
}

const SumsLine = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{64}  notre-(darwin-(arm64|x64)|linux-(x64|arm64))$/u, { message: 'a `shasum -a 256` line for one release asset' }),
)

/**
 * Shuts a home's supervisor down and proves it left: a read that fans out over processes (`leftovers.list`) may have
 * started one, and a daemon that outlives the test would keep a directory of the temp home alive. Safe to call on a home
 * that never had one: `shutdown` answers `{stopped: []}` without spawning.
 */
const shutdownSupervisor = (options: {
  readonly binary: string
  readonly cwd: string
  readonly home: string
  readonly env: Readonly<Record<string, string>>
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const registration = path.join(options.home, 'processes', 'supervisor.json')
    const pid = (yield* fs.exists(registration))
      ? (yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ pid: Schema.Int })))(yield* fs.readFileString(registration))).pid
      : undefined
    const shutdown = yield* run(options.binary, ['processes', 'shutdown', '--yes', '--json'], { cwd: options.cwd, env: options.env })
    assert.strictEqual(shutdown.exitCode, 0, shutdown.stderr)
    if (pid !== undefined) assert.isTrue(yield* waitForExit(pid), `the supervisor daemon (pid ${pid}) still runs after shutdown`)
    assert.isFalse(yield* fs.exists(registration))
  })

/**
 * Starts the source CLI's `notre serve` on an ephemeral port and answers the address it printed; leaving the scope kills it.
 * The built binary's `--remote` path needs a real server to reach, not a stub.
 */
const serveFromSource = (options: { readonly project: string; readonly home: string; readonly secret: string }) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const child = yield* spawner.spawn(
      ChildProcess.make('node', [path.join(options.project, 'apps/cli/src/main.ts'), 'serve', '--no-hot', '--port', '0'], {
        env: { NOTRECODE_HOME: options.home, NOTRECODE_PROJECT: options.home, NOTRECODE_SECRET_TRIAL: options.secret },
        extendEnv: true,
        stdin: 'ignore',
        killSignal: 'SIGKILL',
      }),
    )
    const printed = yield* Deferred.make<string>()
    yield* Effect.forkScoped(
      child.stdout.pipe(
        Stream.decodeText,
        Stream.splitLines,
        Stream.runForEach(line => (line.startsWith('http://') ? Deferred.succeed(printed, line).pipe(Effect.asVoid) : Effect.void)),
      ),
    )

    return { url: yield* Deferred.await(printed) }
  })

describe.skipIf(!hostIsReleaseTarget)('apps/cli/build.ts --targets: the release assets', () => {
  it.live(
    'builds the host target as `notre-<os>-<arch>`, writes SHA256SUMS that verifies, and the binary runs `--version`',
    context =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const digest = yield* Digest.Digest
          const project = yield* path.fromFileUrl(root)
          const dist = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-release-assets-' }), 'dist')
          const asset = `notre-${hostTarget}`

          const built = yield* run('node', [path.join(project, 'apps/cli/build.ts'), '--out-dir', dist, '--targets', hostTarget], {
            cwd: project,
          })
          const unavailable = built.exitCode === 0 ? null : bunRuntimeNetworkFailure.exec(built.stderr)
          if (unavailable !== null) return context.skip(`environment: Bun cannot download ${unavailable[1]} (${unavailable[2]})`)
          assert.strictEqual(built.exitCode, 0, built.stderr)

          // One asset per requested target, a real executable: the Bun runtime alone is ~60 MiB.
          assert.isTrue(yield* fs.exists(path.join(dist, asset)))
          const size = Number((yield* fs.stat(path.join(dist, asset))).size)
          assert.isAbove(size, 16 * 1024 * 1024)

          // SHA256SUMS: one line per asset, `shasum -a 256 -c` format, and the hash is over the bytes on disk.
          const sums = yield* fs.readFileString(path.join(dist, 'SHA256SUMS'))
          const lines = sums.trimEnd().split('\n')
          assert.lengthOf(lines, 1, sums)
          const line = yield* Schema.decodeUnknownEffect(SumsLine)(lines[0])
          assert.include(line, `  ${asset}`)
          const expected = yield* digest.digestHex(Digest.sha256, yield* fs.readFile(path.join(dist, asset)))
          assert.isTrue(line.startsWith(expected), `${line} starts with ${expected}`)

          // The reader's own tool: the one-liner in the README runs `shasum -a 256 -c` (Linux may only have `sha256sum`).
          for (const checker of [
            ['shasum', ['-a', '256', '-c', 'SHA256SUMS']],
            ['sha256sum', ['-c', 'SHA256SUMS']],
          ] as const) {
            const [command, args] = checker
            const checked = yield* run(command, args, { cwd: dist }).pipe(Effect.option)
            if (Option.isNone(checked)) continue
            assert.strictEqual(checked.value.exitCode, 0, checked.value.stderr)
            assert.include(checked.value.stdout, `${asset}: OK`)
          }

          // A cross-built binary for this machine boots and answers the global flag; no home is written for `--version`.
          const home = path.join(path.dirname(dist), 'home')
          const version = yield* run(path.join(dist, asset), ['--version'], { cwd: path.dirname(dist), env: { NOTRECODE_HOME: home } })
          assert.strictEqual(version.exitCode, 0, version.stderr)
          // A build made outside a Git checkout has no commit to name, so the stamp is optional here.
          assert.match(version.stdout, /^notre \d+\.\d+\.\d+(?: \(source [0-9a-f]{12}\))?\n$/u)

          // `--remote` boots the core profile, which must open SQLite through this platform's driver: a Bun binary that
          // used the Node driver died with `Failed to open database` (Bun's `node:sqlite` refuses `allowExtension`), so
          // every remote call failed before the first byte of network I/O.
          const serverHome = path.join(path.dirname(dist), 'server-home')
          yield* fs.makeDirectory(serverHome, { recursive: true })
          yield* fs.writeFileString(
            path.join(serverHome, 'config.json'),
            JSON.stringify({ server: { tokens: [{ token: 'secret:TRIAL', participant: { id: 'release-test', kind: 'human' } }] } }),
          )
          const secret = 'release-token'
          const server = yield* serveFromSource({ project, home: serverHome, secret })
          const remote = yield* run(path.join(dist, asset), ['threads', 'list', '--remote-url', server.url, '--json'], {
            cwd: path.dirname(dist),
            env: { NOTRECODE_HOME: serverHome, NOTRECODE_SECRET_TRIAL: secret },
          })
          assert.strictEqual(remote.exitCode, 0, remote.stderr)
          const listed = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ threads: Schema.Array(Schema.Unknown) })))(remote.stdout)
          assert.lengthOf(listed.threads, 0)

          // Every lazily imported workspace package must be inside the bundle: a compiled `notre` embeds its modules in
          // `$bunfs` and cannot resolve one at run time. `@notrecode/leftovers` was missing, so its setup died on
          // `import.meta.resolve` and the built-in was excluded: every live config edit of a running `notre serve` then
          // failed with "the new plugin set was not loaded", while the previous plugin set kept serving.
          const binary = path.join(dist, asset)
          const env = (home: string) => ({ NOTRECODE_HOME: home, NOTRECODE_PROJECT: home })
          const plugins = (home: string) =>
            Effect.gen(function* () {
              const result = yield* run(binary, ['plugins', 'list', '--json'], { cwd: path.dirname(dist), env: env(home) })
              assert.strictEqual(result.exitCode, 0, result.stderr)
              return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(BuiltinRow)))(result.stdout)
            })
          const allHome = path.join(path.dirname(dist), 'all-builtins')
          yield* fs.makeDirectory(allHome, { recursive: true })
          const builtins = (yield* plugins(serverHome)).filter(row => row.kind === 'builtin').map(row => row.id)
          yield* fs.writeFileString(
            path.join(allHome, 'config.json'),
            JSON.stringify({ plugins: { builtin: Object.fromEntries(builtins.map(id => [id, { enabled: true }])) } }),
          )
          // Every entry's own `load` runs when it is enabled: a module the bundle dropped shows up as a resolution failure.
          const unresolvable = (yield* plugins(allHome)).filter(row =>
            row.diagnostics.some(diagnostic => /Cannot find package '@notrecode\//u.test(diagnostic)),
          )
          assert.deepStrictEqual(
            unresolvable.map(row => row.id),
            [],
            'the bundle is missing a lazily imported workspace package',
          )
          // The built-in that failed is reachable: its operation answers instead of the command being unknown.
          const leftovers = yield* run(binary, ['leftovers', '--json'], { cwd: path.dirname(dist), env: env(allHome) })
          assert.strictEqual(leftovers.exitCode, 0, leftovers.stderr)
          yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ items: Schema.Array(Schema.Unknown), kinds: Schema.Array(Schema.Unknown) })))(
            leftovers.stdout,
          )
          // Its process kind asks `processes.list`, which starts a supervisor here: shut that one down before moving on.
          yield* shutdownSupervisor({ binary, cwd: path.dirname(dist), home: allHome, env: env(allHome) })

          // A compiled `notre` cannot spawn the supervisor's `.ts` entry, so it runs the same daemon from inside the bundle
          // (`notre __supervisor --home <home>`): start a process, list it, read its log, stop it, shut the daemon down, and
          // leave none behind.
          const processesHome = path.join(path.dirname(dist), 'processes-home')
          yield* fs.makeDirectory(processesHome, { recursive: true })
          const psEnv = env(processesHome)
          const ps = yield* run(binary, ['ps', '--json'], { cwd: path.dirname(dist), env: psEnv })
          assert.strictEqual(ps.exitCode, 0, ps.stderr)
          assert.deepStrictEqual(yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(ProcessRow)))(ps.stdout), [])
          const psText = yield* run(binary, ['ps'], { cwd: path.dirname(dist), env: psEnv })
          assert.strictEqual(psText.exitCode, 0, psText.stderr)
          assert.include(psText.stdout, 'no processes yet')
          const started = yield* run(binary, ['processes', 'start', 'probe', 'echo hello-from-the-binary; sleep 30', '--json'], {
            cwd: path.dirname(dist),
            env: psEnv,
          })
          assert.strictEqual(started.exitCode, 0, started.stderr)
          assert.strictEqual((yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ProcessRow))(started.stdout)).status, 'running')
          const listedProcesses = yield* run(binary, ['ps', '--json'], { cwd: path.dirname(dist), env: psEnv })
          assert.strictEqual(listedProcesses.exitCode, 0, listedProcesses.stderr)
          const processes = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(ProcessRow)))(listedProcesses.stdout)
          assert.deepStrictEqual(
            processes.map(process => process.name),
            ['probe'],
          )
          const logs = yield* run(binary, ['processes', 'logs', 'probe'], { cwd: path.dirname(dist), env: psEnv })
          assert.strictEqual(logs.exitCode, 0, logs.stderr)
          assert.include(logs.stdout, 'hello-from-the-binary')
          const stopped = yield* run(binary, ['processes', 'stop', 'probe', '--json'], { cwd: path.dirname(dist), env: psEnv })
          assert.strictEqual(stopped.exitCode, 0, stopped.stderr)
          assert.strictEqual((yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ProcessRow))(stopped.stdout)).status, 'stopped')

          // The daemon is this binary re-entered as `__supervisor`, and `shutdown` ends it: no daemon outlives the test.
          const supervisor = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ pid: Schema.Int })))(
            yield* fs.readFileString(path.join(processesHome, 'processes', 'supervisor.json')),
          )
          const command = yield* run('ps', ['-p', String(supervisor.pid), '-o', 'command='], { cwd: path.dirname(dist) })
          assert.include(command.stdout, '__supervisor')
          const shutdown = yield* run(binary, ['processes', 'shutdown', '--yes', '--json'], { cwd: path.dirname(dist), env: psEnv })
          assert.strictEqual(shutdown.exitCode, 0, shutdown.stderr)
          assert.isTrue(yield* waitForExit(supervisor.pid), `the supervisor daemon (pid ${supervisor.pid}) still runs after shutdown`)
          assert.isFalse(yield* fs.exists(path.join(processesHome, 'processes', 'supervisor.json')))
        }),
      ).pipe(Effect.provide(Digest.layerWebCrypto), Effect.provide(NodeServices.layer)),
    // A rolldown build plus one Bun cross-compile (~130 MiB, plus the runtime download on a cold cache): 36 s on two
    // cores (2026-12-01).
    300_000,
  )

  it.live(
    'refuses an unknown target and --no-binaries instead of shipping a partial set',
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const project = yield* path.fromFileUrl(root)
        const dist = path.join(yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({ prefix: 'notrecode-release-refuse-' }), 'dist')
        const build = (...args: ReadonlyArray<string>) => run('node', [path.join(project, 'apps/cli/build.ts'), '--out-dir', dist, ...args], { cwd: project })

        const unknown = yield* build('--targets', 'windows-x64')
        assert.strictEqual(unknown.exitCode, 1, unknown.stderr)
        assert.include(unknown.stdout + unknown.stderr, 'unknown release target: windows-x64')
        assert.include(unknown.stdout + unknown.stderr, releaseTargets.join(', '))

        const conflicting = yield* build('--targets', hostTarget, '--no-binaries')
        assert.strictEqual(conflicting.exitCode, 1, conflicting.stderr)
        assert.include(conflicting.stdout + conflicting.stderr, 'cannot be combined with --no-binaries')
      }).pipe(Effect.provide(NodeServices.layer)),
    60_000,
  )
})

describe('apps/cli/build.ts: the iroh native addon stays out of the bundle', () => {
  it.live(
    'builds the Node bundle instead of following the installed `.node` prebuild',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const project = yield* path.fromFileUrl(root)
        const dist = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-iroh-external-' }), 'dist')

        // pnpm installs the host's iroh prebuild (`@number0/iroh-linux-x64-gnu` on the release runner), so a bundler
        // that resolves `require('@number0/iroh-…')` hits its `.node` file and stops with UNLOADABLE_DEPENDENCY.
        const built = yield* run('node', [path.join(project, 'apps/cli/build.ts'), '--out-dir', dist, '--no-binaries'], { cwd: project })
        assert.strictEqual(built.exitCode, 0, built.stderr)
        assert.notInclude(built.stderr, 'UNLOADABLE_DEPENDENCY')

        // The specifier survives as a runtime import (carrier-iroh reports IrohUnavailable when it cannot load), and no
        // chunk carries the addon's loader or a platform prebuild path.
        const bundle = yield* readBundle(fs, path, dist)
        assert.include(bundle, '@number0/iroh', 'the dynamic import must stay a runtime specifier')
        assert.notInclude(bundle, '@number0/iroh-')
        assert.notMatch(bundle, /iroh\.[a-z0-9-]+\.node/u)
      }).pipe(Effect.provide(NodeServices.layer)),
    120_000,
  )
})
