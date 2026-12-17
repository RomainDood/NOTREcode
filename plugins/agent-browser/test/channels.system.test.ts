import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Deferred, Duration, Effect, FileSystem, Option, Path, Schedule, Schema, Stream } from 'effect'
import { createServer } from 'vite'

/**
 * The claim these tests make: `agent-browser` is a runtime built-in that stays off until the installation asks for it,
 * and once it is on, its eight operations are one declaration that reaches the CLI (`notre browser navigate`), the agent
 * and MCP tool lists and the palette — and a thread that is archived takes its browser, its Chromium and its profile
 * with it.
 *
 * Nothing is mocked: every step runs the real `notre` CLI as a process against a scratch installation; the browser lives in
 * that installation's `notre serve` process (a one-shot command closes its browser when it exits, so the live lifecycle is
 * proven over `--remote`); the fixture page is served by Vite on an ephemeral port; and "the browser is gone" is `ps`
 * finding no process on that profile and the profile directory no longer existing. Chromium is not sandboxed by these
 * tests: the OS sandbox, egress and portal grants are the plan's other chunks.
 */

const repoRoot = new URL('../../../', import.meta.url)
const profileMarker = 'notrecode-browser-'

interface Spawned {
  readonly stdout: string
  readonly stderr: string
  readonly exitCode: number
}

/** A fresh installation home, a project directory and the directory a thread's browser profiles are made in. */
const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-agent-browser-' })
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  const profileRoot = path.join(root, 'profiles')
  yield* fs.makeDirectory(project, { recursive: true })
  yield* fs.makeDirectory(profileRoot, { recursive: true })

  const writeJson = (file: string, value: Schema.Json) =>
    Effect.andThen(fs.makeDirectory(path.dirname(file), { recursive: true }), fs.writeFileString(file, JSON.stringify(value)))
  return { home, project, profileRoot, installationFile: path.join(home, 'config.json'), writeJson }
})

/** `node apps/cli/src/main.ts …` as a real process, in the scratch installation and the scratch project. */
const notre = (options: {
  readonly args: ReadonlyArray<string>
  readonly home: string
  readonly cwd: string
  readonly onStdoutLine?: (line: string) => Effect.Effect<void>
}) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const path = yield* Path.Path
    const root = yield* path.fromFileUrl(repoRoot)
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(
          ChildProcess.make('node', [path.join(root, 'apps/cli/src/main.ts'), ...options.args], {
            cwd: options.cwd,
            env: { NOTRECODE_HOME: options.home },
            extendEnv: true,
            stdin: 'ignore',
          }),
        )
        let stdout = ''
        const reading = Stream.decodeText(child.stdout).pipe(
          Stream.splitLines,
          Stream.runForEach(line =>
            Effect.gen(function* () {
              stdout += `${line}\n`
              if (options.onStdoutLine !== undefined) yield* options.onStdoutLine(line)
            }),
          ),
        )
        const [, stderr, exitCode] = yield* Effect.all([reading, Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode], {
          concurrency: 'unbounded',
        })

        return { stdout, stderr, exitCode: Number(exitCode) } satisfies Spawned
      }),
    )
  })

/** The `notre serve` process a live browser needs: it answers with the address it bound before the first call arrives. */
const serve = (options: { readonly home: string; readonly cwd: string }) =>
  Effect.acquireRelease(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const path = yield* Path.Path
      const root = yield* path.fromFileUrl(repoRoot)
      const bound = yield* Deferred.make<string>()
      const child = yield* spawner.spawn(
        ChildProcess.make('node', [path.join(root, 'apps/cli/src/main.ts'), 'serve', '--no-hot', '--port', '0'], {
          cwd: options.cwd,
          env: { NOTRECODE_HOME: options.home },
          extendEnv: true,
          stdin: 'ignore',
        }),
      )
      yield* Stream.decodeText(child.stdout).pipe(
        Stream.splitLines,
        Stream.runForEach(line => (/^http:\/\/127\.0\.0\.1:\d+$/u.test(line) ? Deferred.succeed(bound, line).pipe(Effect.asVoid) : Effect.void)),
        Effect.ignore,
        Effect.forkScoped,
      )
      const address = yield* Deferred.await(bound).pipe(Effect.timeoutOption(Duration.seconds(60)))
      if (Option.isNone(address)) return yield* Effect.die('notre serve never printed the address it bound')

      return { address: address.value, child }
    }),
    ({ child }) => Effect.ignore(child.kill({ killSignal: 'SIGTERM' })),
  )

/**
 * Real-clock wait for a claim a forked observer owns (10 ms apart, 5 s cap): the tap runs off the call that ran it, so
 * the assertion has to wait for the effect rather than for a sleep. A claim that never holds is an assertion failure
 * that names it, not a timeout.
 */
const eventually = <A, E, R>(read: Effect.Effect<A, E, R>, done: (value: A) => boolean, claim: string) =>
  read.pipe(
    Effect.repeat({ until: done, schedule: Schedule.spaced(Duration.millis(10)) }),
    Effect.timeoutOption(Duration.seconds(5)),
    Effect.flatMap(result => (Option.isSome(result) ? Effect.succeed(result.value) : Effect.sync(() => assert.fail(claim)))),
  )

const profilesIn = (profileRoot: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    return (yield* fs.readDirectory(profileRoot)).filter(name => name.startsWith(profileMarker))
  })

/** Every live process whose command line names this profile: the sidecar, and the Chromium it started. */
const processesOn = (profileDir: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    // `-ww`: with `COLUMNS` set, `ps` cuts the arguments to the terminal width, and the profile directory sits at the
    // end of the sidecar's command line.
    const handle = yield* spawner.spawn(ChildProcess.make('ps', ['-ww', '-A', '-o', 'pid=,args=']))
    const [code, out] = yield* Effect.all([handle.exitCode, Stream.mkString(Stream.decodeText(handle.stdout))], { concurrency: 'unbounded' })
    if (Number(code) !== 0) return yield* Effect.die(`ps exited ${code}`)

    return out.split('\n').filter(line => line.includes(profileDir))
  })

const fixtureServer = Effect.acquireRelease(
  Effect.promise(async () => {
    const server = await createServer({
      root: `${import.meta.dirname}/fixture`,
      configFile: false,
      logLevel: 'silent',
      server: { host: '127.0.0.1', port: 0 },
    })
    await server.listen()
    const url = server.resolvedUrls?.local[0]
    if (url === undefined) throw new Error('the fixture server did not report a URL')
    return { server, url }
  }),
  ({ server }) => Effect.promise(() => server.close()),
)

const threadIdOf = (created: Spawned) => {
  const parsed: unknown = JSON.parse(created.stdout)
  if (typeof parsed !== 'object' || parsed === null || !('id' in parsed) || typeof parsed.id !== 'string')
    throw new Error(`notre threads new printed no thread id: ${created.stdout}`)
  return parsed.id
}

describe('the thread browser as a runtime built-in', () => {
  it.live(
    'is off by default, and `notre plugins enable agent-browser` puts its eight operations on every channel',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const run = (args: ReadonlyArray<string>) => notre({ args, home: dirs.home, cwd: dirs.project })
        // The installation names its profile root, so the assertions below look at a directory this test owns.
        yield* dirs.writeJson(dirs.installationFile, {
          plugins: { builtin: { 'agent-browser': { config: { profileRoot: dirs.profileRoot } } } },
        })

        const off = yield* run(['browser', 'navigate', 'thread-1', 'http://127.0.0.1:1/'])
        assert.notStrictEqual(off.exitCode, 0, 'off: the command is refused')
        assert.include(off.stderr, 'the agent-browser plugin is built in and disabled', 'the refusal names the plugin and that it is off')
        assert.include(off.stderr, 'notre plugins enable agent-browser', 'the refusal names the one command that turns it on')

        const enabled = yield* run(['plugins', 'enable', 'agent-browser'])
        assert.strictEqual(enabled.exitCode, 0, `notre plugins enable agent-browser: ${enabled.stderr}`)
        assert.include(enabled.stdout, 'plugins.builtin.agent-browser.enabled = true', 'it shows what changed')

        const help = yield* run(['browser', '--help'])
        assert.strictEqual(help.exitCode, 0, `notre browser --help: ${help.stderr}`)
        for (const verb of ['navigate', 'snapshot', 'click', 'fill', 'screenshot', 'console', 'network', 'close'])
          assert.include(help.stdout, verb, `notre browser ${verb} is a generated command`)
        assert.include(help.stdout, 'Exposed operations under browser.*', 'the group is generated from the operations, not hand-written')
      }).pipe(Effect.provide(NodeServices.layer)),
    // Three real CLI processes on one scratch home, the first of them booting the runtime: over 2 s on a loaded machine.
    60_000,
  )

  it.live(
    'navigates and snapshots a real page through the generated commands, and archiving the thread leaves no browser',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fixture = yield* fixtureServer
          const dirs = yield* scratch
          const origin = new URL(fixture.url).origin
          yield* dirs.writeJson(dirs.installationFile, {
            plugins: { builtin: { 'agent-browser': { enabled: true, config: { profileRoot: dirs.profileRoot } } } },
            // A one-shot command closes its browser when it exits: the live lifecycle is the server's, over --remote.
            server: { expose: ['@default', '@ui', 'browser.navigate', 'browser.snapshot', 'threads.archive'] },
          })
          const run = (args: ReadonlyArray<string>) => notre({ args, home: dirs.home, cwd: dirs.project })
          const server = yield* serve({ home: dirs.home, cwd: dirs.project })
          const remote = (args: ReadonlyArray<string>) => run([...args, '--remote-url', server.address])

          const thread = threadIdOf(yield* run(['threads', 'new', 'Read the fixture page', '--json']))
          const opened = yield* remote(['browser', 'navigate', thread, `${origin}/`])
          assert.strictEqual(opened.exitCode, 0, `notre browser navigate: ${opened.stderr}`)
          assert.include(opened.stdout, `opened ${thread}`, 'the generated command answered from browser.navigate')

          const snapshot = yield* remote(['browser', 'snapshot', thread])
          assert.strictEqual(snapshot.exitCode, 0, `notre browser snapshot: ${snapshot.stderr}`)
          assert.include(snapshot.stdout, `${origin}/`, 'the snapshot reads the page the fixture server serves')
          assert.include(snapshot.stdout, 'Say hello', `the snapshot names the page's button: ${snapshot.stdout}`)

          const openedProfiles = yield* eventually(
            profilesIn(dirs.profileRoot),
            names => names.length === 1,
            'the thread browser never made a profile this installation owns',
          )
          const [profileName] = openedProfiles
          assert.isDefined(profileName, 'the thread browser runs in one profile this installation made')
          if (profileName === undefined) return yield* Effect.die('no profile directory')
          const profileDir = `${dirs.profileRoot}/${profileName}`
          assert.isAbove((yield* processesOn(profileDir)).length, 0, 'a process this machine started serves the page')

          const archived = yield* remote(['threads', 'archive', thread])
          assert.strictEqual(archived.exitCode, 0, `notre threads archive: ${archived.stderr}`)
          yield* eventually(
            profilesIn(dirs.profileRoot),
            names => names.length === 0,
            'archiving the thread did not close its browser: the profile is still there',
          )
          assert.isEmpty(yield* profilesIn(dirs.profileRoot), 'archiving the thread removed its profile')
          assert.isEmpty(yield* processesOn(profileDir), 'archiving the thread left no process on that profile')
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    // Two real CLI processes per call plus a server boot, a real Chromium start and a page load: the sidecar test's budget.
    180_000,
  )
})
