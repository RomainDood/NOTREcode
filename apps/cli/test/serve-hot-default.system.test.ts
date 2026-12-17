import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, FileSystem, Option, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { ServedAddress } from '../src/served.ts'

/**
 * The source `notre serve` defaults hot, including on a fleet profile (the coordinator unit starts `notre serve ... --profile
 * fleet`), records that in served.json, and answers a `--remote-url` client while watching. `--no-hot` opts the same
 * checkout out and records `hot: false`.
 */

const entry = new URL('../src/main.ts', import.meta.url)

const decodeRecord = Schema.decodeUnknownSync(Schema.fromJsonString(ServedAddress))

const scratchHome = (profile: boolean) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-serve-hot-default-' })
    const home = path.join(root, 'home')
    const project = path.join(root, 'project')
    for (const directory of [home, project]) yield* fs.makeDirectory(directory, { recursive: true })
    yield* fs.writeFileString(
      path.join(home, 'config.json'),
      JSON.stringify({
        server: { tokens: [{ token: 'secret:T', participant: { id: 'alice', kind: 'human' } }], expose: ['threads.list'] },
      }),
    )
    if (profile) {
      yield* fs.makeDirectory(path.join(home, 'profiles'), { recursive: true })
      yield* fs.writeFileString(path.join(home, 'profiles', 'fleet.json'), JSON.stringify({ format: 'notrecode.profile', version: 1, name: 'fleet' }))
    }
    return { root, home, project }
  })

const serve = (options: { readonly home: string; readonly project: string; readonly args: ReadonlyArray<string> }) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const script = yield* path.fromFileUrl(entry)
    const env = {
      HOME: options.home,
      NOTRECODE_HOME: options.home,
      NOTRECODE_PROJECT: options.project,
      NOTRECODE_SHARED_SERVER: 'off',
      NOTRECODE_OPEN: '0',
      NOTRECODE_COMPILE_CACHE: 'off',
      NOTRECODE_SECRET_T: 'token',
    }
    const child = yield* spawner.spawn(
      ChildProcess.make(process.execPath, [script, 'serve', '--port', '0', ...options.args], {
        cwd: options.project,
        env,
        extendEnv: true,
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
        killSignal: 'SIGKILL',
      }),
    )
    yield* Effect.addFinalizer(() => child.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore))
    const printed = yield* Deferred.make<string>()
    yield* Effect.forkScoped(
      child.stdout.pipe(
        Stream.decodeText,
        Stream.splitLines,
        Stream.runForEach(line => (line.startsWith('http://') ? Deferred.succeed(printed, line.trim()).pipe(Effect.asVoid) : Effect.void)),
      ),
    )
    const url = yield* Deferred.await(printed).pipe(Effect.timeoutOption('90 seconds'))
    if (Option.isNone(url)) return yield* Effect.die(new Error(`notre serve printed no address: ${yield* child.exitCode}`))
    return { child, url: url.value, env, script }
  })

const recordOf = (home: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    return decodeRecord(yield* fs.readFileString(path.join(home, 'servers', 'served.json')))
  })

const run = (options: {
  readonly script: string
  readonly args: ReadonlyArray<string>
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
}) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const child = yield* spawner.spawn(
      ChildProcess.make(process.execPath, [options.script, ...options.args], {
        cwd: options.cwd,
        env: options.env,
        extendEnv: true,
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      }),
    )
    const [code, stdout, stderr] = yield* Effect.all(
      [child.exitCode, Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr))],
      { concurrency: 'unbounded' },
    )
    return { code: Number(code), stdout, stderr }
  })

describe('notre serve hot reload defaults', () => {
  it.live(
    'a fleet-profile source server defaults hot and answers a --remote-url caller; --no-hot opts out',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fleet = yield* scratchHome(true)
          const serving = yield* serve({ home: fleet.home, project: fleet.project, args: ['--profile', 'fleet'] })
          const record = yield* recordOf(fleet.home)
          assert.strictEqual(record.pid, Number(serving.child.pid))
          assert.isTrue(record.hot === true, 'a source checkout defaults hot, fleet profile included')
          const remote = yield* run({
            script: serving.script,
            cwd: fleet.project,
            env: serving.env,
            args: ['ops', 'run', 'threads.list', '{}', '--remote-url', serving.url, '--json'],
          })
          assert.strictEqual(remote.code, 0, `a --remote-url call reaches the hot server: ${remote.stderr}`)
          assert.include(remote.stdout, 'threads', 'the remote call answered the operation output')

          const quiet = yield* scratchHome(false)
          yield* Effect.gen(function* () {
            yield* serve({ home: quiet.home, project: quiet.project, args: ['--no-hot'] })
            const off = yield* recordOf(quiet.home)
            assert.isFalse(off.hot === true, '--no-hot records hot: false on the source checkout')
          }).pipe(Effect.scoped)
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    180_000,
  )
})
