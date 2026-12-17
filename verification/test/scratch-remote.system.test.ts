import * as NodeServices from '@effect/platform-node/NodeServices'
import { describe, expect, it } from '@effect/vitest'
import { Host } from '@notrecode/host'
import { Effect, FileSystem, Option, Path, Schedule, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * `shot --url` against a real `notre serve` in a temp home: the remote installation is another machine's server, so the
 * capture must authenticate with its token, serve the repo's web app against that transport (a `notre serve` serves no
 * page), shoot desktop and phone, and leave nothing behind here. The token never reaches the output.
 */

const token = 'remote-shot-token-7c1e'
const config = {
  server: {
    host: '127.0.0.1',
    port: 0,
    tokens: [{ token: 'secret:REMOTE_SHOT', participant: { id: 'remote-verifier', kind: 'human' } }],
    expose: ['@default', '@ui'],
  },
  plugins: { load: 'off' },
}

const repoRoot = Effect.map(Path.Path, path => path.resolve(import.meta.dirname, '..', '..'))

/** The `http://…` line `notre serve` prints once bound, read from its stdout. */
const startServe = (options: { readonly home: string; readonly user: string }) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const host = yield* Host
    const root = yield* repoRoot
    const handle = yield* spawner.spawn(
      ChildProcess.make(host.execPath, [path.join(root, 'apps', 'cli', 'src', 'main.ts'), 'serve', '--no-hot', '--port', '0'], {
        cwd: options.home,
        env: { HOME: options.user, NOTRECODE_HOME: options.home, NOTRECODE_SECRET_REMOTE_SHOT: token, NOTRECODE_OPEN: '0', NO_COLOR: '1', CI: '1' },
        extendEnv: true,
        stdin: 'ignore',
        stderr: 'ignore',
        detached: true,
      }),
    )
    const url = yield* handle.stdout.pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.filter(line => /^http:\/\/\S+$/u.test(line)),
      Stream.runHead,
      Effect.map(Option.getOrUndefined),
      Effect.timeoutOption('120 seconds'),
      Effect.map(Option.flatten),
    )
    if (url === undefined) {
      yield* host.signalGroup({ pid: Number(handle.pid), signal: 'SIGKILL' }).pipe(Effect.ignore)
      return yield* Effect.die('`notre serve` never printed its address')
    }

    return { url, pid: Number(handle.pid) }
  })

const stopServe = (pid: number) =>
  Effect.gen(function* () {
    const host = yield* Host
    yield* host.signalGroup({ pid, signal: 'SIGTERM' }).pipe(Effect.ignore)
    const stopped = yield* host
      .isGroupAlive(pid)
      .pipe(
        Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: running => !running }),
        Effect.timeoutOption('20 seconds'),
        Effect.map(Option.isSome),
      )
    if (!stopped) yield* host.signalGroup({ pid, signal: 'SIGKILL' }).pipe(Effect.ignore)
    yield* host
      .isGroupAlive(pid)
      .pipe(Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: running => !running }), Effect.timeoutOption('10 seconds'))

    return stopped
  })

/** `notre serve` prints its address before the Node server answers; wait on `/health` rather than a fixed sleep. */
const waitHealthy = (url: string) =>
  Effect.tryPromise(() => fetch(`${url}/health`)).pipe(
    Effect.flatMap(response => (response.status === 200 ? Effect.void : Effect.fail(new Error(`HTTP ${response.status}`)))),
    Effect.retry({ times: 150, schedule: Schedule.spaced('200 millis') }),
    Effect.mapError(error => new Error(`the serve at ${url} never answered /health: ${String(error)}`)),
  )

const runScratch = (options: { readonly cwd: string; readonly env: Record<string, string>; readonly args: ReadonlyArray<string> }) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const host = yield* Host
    const root = yield* repoRoot
    const handle = yield* spawner.spawn(
      ChildProcess.make(host.execPath, [path.join(root, 'verification', 'src', 'scratch', 'main.ts'), ...options.args], {
        cwd: options.cwd,
        env: options.env,
        extendEnv: true,
        stdin: 'ignore',
      }),
    )
    const [code, stdout, stderr] = yield* Effect.all(
      [handle.exitCode, Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr))],
      { concurrency: 'unbounded' },
    )

    return { code: Number(code), stdout, stderr }
  })

/** A temp installation home with the token's secret in the environment's name, and its project and evidence dirs. */
const install = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const dir = yield* fs.realPath(yield* fs.makeTempDirectory({ prefix: 'notrecode-remote-shot-' }))
  yield* Effect.addFinalizer(() => fs.remove(dir, { recursive: true }).pipe(Effect.ignore))
  const home = path.join(dir, 'home')
  const user = path.join(dir, 'user')
  const project = path.join(dir, 'project')
  const evidence = path.join(dir, 'evidence')
  for (const directory of [home, user, project, evidence]) yield* fs.makeDirectory(directory, { recursive: true })
  yield* fs.writeFileString(path.join(home, 'config.json'), `${JSON.stringify(config, null, 2)}\n`)

  return { dir, home, user, project, evidence }
})

describe('shot --url against a real notre serve', () => {
  it.live(
    'captures the remote installation at both viewports with its token, and leaves no process behind',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const host = yield* Host
        const { home, user, project, evidence } = yield* install

        const serve = yield* Effect.acquireRelease(startServe({ home, user }), started => stopServe(started.pid).pipe(Effect.asVoid))
        yield* waitHealthy(serve.url)

        // The thread the capture must find: created on the remote installation, as a person's client would.
        const created = yield* Effect.tryPromise({
          try: () =>
            fetch(`${serve.url}/invoke/threads.create`, {
              method: 'POST',
              headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
              body: JSON.stringify({ title: 'remote verification thread' }),
            }).then(response => response.json()),
          catch: error => new Error(`threads.create failed: ${String(error)}`),
        })
        const thread = yield* Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.String, title: Schema.String }))(created)

        const shot = yield* runScratch({
          cwd: project,
          env: { NOTRECODE_SECRET_REMOTE_SHOT: token },
          args: [
            'shot',
            '--url',
            serve.url,
            '--token',
            'secret:REMOTE_SHOT',
            '--name',
            'remote',
            '--at',
            '/',
            '--expect',
            thread.title,
            '--phone-tap',
            'Threads',
            '--evidence',
            evidence,
          ],
        })
        expect(shot.stderr).not.toContain(token)
        expect(shot.stdout).not.toContain(token)
        expect(shot.code, shot.stderr).toBe(0)

        const desktop = path.join(evidence, 'remote-desktop.webp')
        const phone = path.join(evidence, 'remote-phone.webp')
        expect(shot.stdout).toContain(desktop)
        expect(shot.stdout).toContain(phone)
        const sizes = yield* Effect.all([fs.stat(desktop), fs.stat(phone)])
        for (const size of sizes) expect(size.size).toBeGreaterThan(5_000)
        expect(yield* fs.exists(path.join(evidence, 'remote-desktop-failed.png'))).toBe(false)

        // The teardown: the serve process group is gone, and nothing on this machine names the temp home.
        yield* stopServe(serve.pid)
        const listing = yield* Effect.scoped(
          Effect.gen(function* () {
            const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
            const handle = yield* spawner.spawn(ChildProcess.make('ps', ['-axo', 'pid=,command='], { stdin: 'ignore' }))
            return yield* Stream.mkString(Stream.decodeText(handle.stdout))
          }),
        )
        const belonging = listing
          .split('\n')
          .filter(line => line.includes(home) && !line.includes('ps -axo') && !line.includes('main.ts shot'))
          .filter(line => !line.includes(host.execPath) || !line.includes('main.ts shot'))
        expect(belonging).toEqual([])
        expect(
          yield* host
            .isAlive(serve.pid)
            .pipe(Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: alive => !alive }), Effect.timeoutOption('10 seconds')),
        ).toEqual(Option.some(false))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Justified: a real CLI boot, a Vite cold start and two Chromium captures on a loaded machine.
    300_000,
  )

  it.live(
    'smoke --url proves the remote installation and archives the thread it made, starting nothing here',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const host = yield* Host
        const { home, user, project, evidence } = yield* install
        const serve = yield* Effect.acquireRelease(startServe({ home, user }), started => stopServe(started.pid).pipe(Effect.asVoid))
        yield* waitHealthy(serve.url)

        const smoke = yield* runScratch({
          cwd: project,
          env: { NOTRECODE_SECRET_REMOTE_SHOT: token },
          args: ['smoke', '--url', serve.url, '--token', 'secret:REMOTE_SHOT', '--evidence', evidence],
        })
        expect(smoke.stderr).not.toContain(token)
        expect(smoke.stdout).not.toContain(token)
        expect(smoke.code, smoke.stderr).toBe(0)
        expect(smoke.stdout).toContain('runtime.info as')
        expect(smoke.stdout).toContain('threads.create made "verify-notrecode remote smoke"')
        expect(smoke.stdout).toContain('threads.get reads the created thread back')
        expect(smoke.stdout).toContain('threads.archive put it away')

        for (const name of ['remote-desktop.webp', 'remote-phone.webp']) {
          const file = path.join(evidence, name)
          expect(yield* fs.exists(file)).toBe(true)
          expect((yield* fs.stat(file)).size).toBeGreaterThan(5_000)
        }
        expect(yield* fs.readFileString(path.join(evidence, 'smoke.txt'))).toContain('✓ web: the remote thread shows')

        // The thread it made is archived again, so the remote installation is left as it was found.
        const listed = yield* Effect.tryPromise({
          try: () =>
            fetch(`${serve.url}/invoke/threads.list`, {
              method: 'POST',
              headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
              body: '{}',
            }).then(response => response.json()),
          catch: error => new Error(`threads.list failed: ${String(error)}`),
        })
        expect(Schema.is(Schema.Struct({ threads: Schema.Array(Schema.Struct({ title: Schema.String })) }))(listed)).toBe(true)
        if (Schema.is(Schema.Struct({ threads: Schema.Array(Schema.Struct({ title: Schema.String })) }))(listed)) expect(listed.threads).toEqual([])

        yield* stopServe(serve.pid)
        expect(
          yield* host
            .isAlive(serve.pid)
            .pipe(Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: alive => !alive }), Effect.timeoutOption('10 seconds')),
        ).toEqual(Option.some(false))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Justified: a real CLI boot, a Vite cold start, two Chromium captures and three HTTP calls.
    300_000,
  )
})
