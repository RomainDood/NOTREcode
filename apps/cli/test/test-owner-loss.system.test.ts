import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Host, testOwnerVariable } from '@notrecode/host'
import { Effect, FileSystem, Option, Path, Schedule, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * A `notre serve` or a web dev server a test spawned stops once the test run that owns it is gone, even when that run was
 * killed and none of its finalizers ran. A killed lander run left both reparented to init for days, ~6 GB in swap
 * (2026-12-10): a scoped spawn only kills its child when the scope closes, and a SIGKILLed vitest closes nothing.
 *
 * The run's pid reaches every child through `NOTRECODE_TEST_OWNER_PID` (`tooling/test-leaks/global.ts`). Here a stand-in
 * owner process takes that role, so this test can kill "the run" outright and watch the server it started exit.
 */

const repoRoot = Effect.map(Path.Path, path => path.resolve(import.meta.dirname, '..', '..', '..'))

/** A process that does nothing until it is killed: the run that owns the servers below. */
const startOwner = Effect.gen(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  return yield* spawner.spawn(
    ChildProcess.make(globalThis.process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)'], {
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'ignore',
      killSignal: 'SIGKILL',
    }),
  )
})

/** Starts a server owned by `owner`, waits for the line it prints once bound, and answers its pid. */
const startOwned = (options: {
  readonly args: ReadonlyArray<string>
  readonly home: string
  readonly owner: number
  readonly ready: (line: string) => boolean
}) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const root = yield* repoRoot
    const child = yield* spawner.spawn(
      ChildProcess.make(globalThis.process.execPath, options.args, {
        cwd: root,
        env: {
          HOME: options.home,
          NOTRECODE_HOME: options.home,
          NOTRECODE_OPEN: '0',
          NOTRECODE_WEB_SETUP_OPENS: 'never',
          // Its own prebundle cache, inside the scratch directory: a shared one is moved away under a parallel dev server.
          NOTRECODE_WEB_VITE_CACHE_DIR: `${options.home}-vite-cache`,
          [testOwnerVariable]: String(options.owner),
        },
        extendEnv: true,
        stdin: 'ignore',
        // The test's own backstop: the scope still kills a server this fix failed to stop, so a red run leaks nothing.
        killSignal: 'SIGKILL',
      }),
    )
    yield* child.stderr.pipe(Stream.runDrain, Effect.forkScoped)
    const line = yield* child.stdout.pipe(Stream.decodeText, Stream.splitLines, Stream.filter(options.ready), Stream.runHead)
    if (Option.isNone(line)) return yield* Effect.die(new Error(`${options.args.join(' ')} exited ${yield* child.exitCode} before it was ready`))

    return child
  })

/** Kills the owner outright and waits, on the server's own exit, for it to follow. */
const ownerKilledThenServerExits = (options: {
  readonly args: (root: string, home: string) => ReadonlyArray<string>
  readonly ready: (line: string) => boolean
  /** `notre serve` boots lean with every plugin off; the dev entry writes its own config and refuses a home that has one. */
  readonly pluginsOff: boolean
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const host = yield* Host
    const root = yield* repoRoot
    const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-test-owner-loss-' })
    const home = path.join(scratch, 'home')
    yield* fs.makeDirectory(home, { recursive: true })
    if (options.pluginsOff) yield* fs.writeFileString(path.join(home, 'config.json'), `${JSON.stringify({ plugins: { load: 'off' } })}\n`)
    const owner = yield* startOwner
    const server = yield* startOwned({ args: options.args(root, home), home, owner: Number(owner.pid), ready: options.ready })
    assert.isTrue(yield* host.isAlive(Number(server.pid)), 'the server serves while its owner lives')
    yield* owner.kill({ killSignal: 'SIGKILL' }).pipe(Effect.orDie)
    const exited = yield* server.exitCode.pipe(Effect.orDie, Effect.timeoutOption('60 seconds'))
    assert.isTrue(Option.isSome(exited), 'the server exits once the test run that owns it is gone')
    const gone = yield* host
      .isAlive(Number(server.pid))
      .pipe(Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: alive => !alive }), Effect.timeoutOption('10 seconds'))
    assert.isTrue(Option.isSome(gone), 'and no pid of it survives')
  }).pipe(Effect.scoped)

describe('a server a test spawned dies with the test run that owns it', () => {
  it.layer(NodeServices.layer, { excludeTestServices: true })(it => {
    // Booting `notre serve` from source on a cold, loaded machine takes up to ~40 s; the exit itself follows within 1 s.
    it.effect(
      'notre serve',
      () =>
        ownerKilledThenServerExits({
          args: (root, _home) => [`${root}/apps/cli/src/main.ts`, 'serve', '--no-hot', '--port', '0'],
          ready: line => line.startsWith('http://'),
          pluginsOff: true,
        }),
      120_000,
    )
    // The web dev entry boots a runtime and Vite: the same cold-machine budget.
    it.effect(
      'the web dev server',
      () =>
        ownerKilledThenServerExits({
          args: (root, home) => [`${root}/apps/web/src/dev.ts`, '--port', '0', '--server-port', '0', '--home', home],
          ready: line => line.startsWith('READY '),
          pluginsOff: false,
        }),
      120_000,
    )
  })
})
