import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { checkout } from '@notrecode/cli-plugin/testing/checkout'

/**
 * The recorded session the five commands print: rewritten by `plugins/compute/test/render.test.ts` with
 * `NOTRECODE_SCREENSHOTS=1`.
 */

/** One `$ command` block of the session: the command line, then the lines its process printed. */
const block = (command: string, printed: string) => `$ ${command}\n${printed}`

/**
 * plans/17 CP4: the five `notre compute` commands against a running `notre serve` — a real server process, one HTTP/WebSocket
 * call per command, instead of the operations' render specs in-process. Each command's output must equal the block
 * `plugins/compute/artifacts/compute-session.txt` records, status lines (stderr, marked `!`) included.
 */
describe('notre compute over notre serve', () => {
  it.live(
    'providers, provision, list, show and release print the recorded session against a running server',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const entry = (yield* checkout).cliMain
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-cp4-' })
        yield* fs.writeFileString(
          path.join(home, 'config.json'),
          JSON.stringify({
            // The on-demand workers these commands drive; the local adapter is billed one dollar an hour, so the session
            // reads in dollars.
            // Machine homes go inside this home, not the shared `$TMPDIR/notrecode-compute` default, so nothing outlives the test.
            plugins: {
              builtin: {
                fleet: { enabled: true },
                compute: { enabled: true },
                'compute-local': { enabled: true, config: { costMicrosPerHour: 1_000_000, homeRoot: path.join(home, 'machines') } },
              },
            },
            // Every compute command this recorded session drives is an @admin operation (they spend or report machine
            // time), so the server it drives lists them.
            server: {
              tokens: [{ token: 'secret:T', participant: { id: 'cp4', kind: 'human' } }],
              expose: ['@default', 'compute.providers', 'compute.provision', 'compute.list', 'compute.get', 'compute.release'],
            },
          }),
        )
        const env = { NOTRECODE_HOME: home, NOTRECODE_PROJECT: home, NOTRECODE_SECRET_T: 'token' }
        const child = (args: ReadonlyArray<string>) => spawner.spawn(ChildProcess.make(process.execPath, [entry, ...args], { cwd: home, env, extendEnv: true }))
        /** One `notre` run: its stdout, then its stderr lines marked `!`, the way the render spec prints a status line. */
        const notre = (args: ReadonlyArray<string>) =>
          Effect.gen(function* () {
            const running = yield* child(args)
            const [stdout, stderr, code] = yield* Effect.all(
              [Stream.mkString(Stream.decodeText(running.stdout)), Stream.mkString(Stream.decodeText(running.stderr)), running.exitCode],
              { concurrency: 'unbounded' },
            )
            if (Number(code) !== 0) return yield* Effect.die(new Error(`notre ${args.join(' ')} exited ${code}: ${stderr}`))

            const lines = [...stdout.split('\n'), ...stderr.split('\n').map(line => `! ${line}`)]
            return lines.filter(line => line !== '' && line !== '! ').join('\n')
          })

        const serve = yield* child(['serve', '--no-hot', '--port', '0'])
        // Its log goes nowhere: drain both pipes so a full one never stops the server mid-session.
        yield* Effect.forkScoped(Stream.runDrain(serve.stderr))
        const bound = yield* Deferred.make<string>()
        yield* Effect.forkScoped(
          serve.stdout.pipe(
            Stream.decodeText(),
            Stream.splitLines,
            Stream.runForEach(line => (line.startsWith('http://') ? Deferred.succeed(bound, line) : Effect.void)),
          ),
        )
        // `--port 0` picks a port, so every command names the server it is not configured with (`server.host:server.port`).
        const url = yield* Deferred.await(bound)
        const at = (args: ReadonlyArray<string>) => notre([...args, '--remote-url', url])

        const providers = yield* at(['compute', 'providers'])
        const provisioned = yield* at([
          'compute',
          'provision',
          '--provider',
          'local',
          '--id',
          'gpu-1',
          '--labels',
          'gpu',
          '--cpu',
          '2',
          '--idle-ttl-ms',
          '600000',
        ])
        const listed = yield* at(['compute', 'list'])
        // While gpu-1's worker is up: the coordinator's own rows, and the totals summed from them on stderr.
        const workers = yield* at(['fleet', 'workers'])
        const shown = yield* at(['compute', 'show', 'gpu-1'])
        const releasedLine = yield* at(['compute', 'release', 'gpu-1', '--confirm'])

        const printed: ReadonlyArray<readonly [string, string]> = [
          ['notre compute providers', providers],
          ['notre compute provision --provider local --id gpu-1 --labels gpu --cpu 2 --idle-ttl-ms 600000', provisioned],
          ['notre compute list', listed],
          ['notre compute show gpu-1', shown],
          ['notre compute release gpu-1 --confirm', releasedLine],
        ]

        assert.include(workers, 'gpu-1')
        assert.match(workers, /^! 1 worker · 2 slots · \d+ cpus · \d+ cached blobs · `notre tests run` plans against these$/mu)

        const recorded = yield* fs.readFileString(path.resolve(import.meta.dirname, '..', 'artifacts', 'compute-session.txt'))
        assert.strictEqual(`${printed.map(([command, output]) => block(command, output)).join('\n\n')}\n`, recorded)

        // A stopped worker stays in the record and says so: `--state released` names it, `--state ready` names none. The
        // session above is the receipt; this is the failed/stopped distinction, kept out of the recorded blocks.
        const released = yield* at(['compute', 'list', '--state', 'released'])
        assert.include(released, 'gpu-1')
        assert.include(released, 'released')
        const ready = yield* at(['compute', 'list', '--state', 'ready'])
        assert.include(ready, 'no machines; `notre compute provision --provider local` starts one')
        assert.notInclude(ready, 'gpu-1')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // 120 s: one `notre serve` boots the server profile (fleet, compute, runs, sqlite, one worker per machine) and five `notre`
    // processes start, one per command.
    120_000,
  )
})
