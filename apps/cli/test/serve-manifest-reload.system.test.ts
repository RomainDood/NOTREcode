import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { runChild } from '@notrecode/kernel-test/child'
import { connect } from '@notrecode/transport/client'
import { Deferred, Effect, FileSystem, Layer, Option, Path, Ref, Schedule, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * plans/17 T8: `notre serve` wires the `kernel.generations` follower (`apps/cli/src/exposed/manifest.ts`), so a hot reload
 * that adds an exposed operation rewrites the generated-command manifest. The claim is the manifest's, not the reload's:
 * the signal is the generation the served kernel announces to a client, and what that generation buys is a command
 * `notre --help --all` in *another* process lists without booting a runtime to discover it.
 */

/** The command the edit adds, and the one that stays: together they say the reload landed in the right plugin. */
const kept = 'greet say'
const added = 'greet cheer'

/** What `notre ops exposed --json` prints: the manifest's own file, whether it is current, and the commands it yields. */
const ExposedReport = Schema.Struct({
  file: Schema.String,
  fresh: Schema.Boolean,
  commands: Schema.Array(Schema.Struct({ path: Schema.String })),
})

/** The manifest on disk, decoded for the one list this test is about: the exposed operations it carries. */
const ManifestOnDisk = Schema.fromJsonString(Schema.Struct({ operations: Schema.Array(Schema.Struct({ operation: Schema.String })) }))

describe('a hot reload under notre serve rewrites the generated command manifest', () => {
  it.live(
    'the generation a client is told about adds the command another notre lists, without a boot',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const packageDirectory = path.join(import.meta.dirname, '..')
        const entry = path.join(packageDirectory, 'src', 'main.ts')
        // Inside the package, as `serve.system.test.ts` keeps it: a plugin file resolves its bare imports from the shims
        // the host writes beside it, and anything left over from this checkout's own `node_modules`.
        const home = path.join(import.meta.dirname, '..', '.runtime', `serve-manifest-reload-${WallClock.randomId()}`)
        const plugins = path.join(home, 'plugins')
        const plugin = path.join(plugins, 'greet.plugin.ts')
        const fixtures = path.join(import.meta.dirname, 'fixtures', 'manifest-reload')
        yield* fs.makeDirectory(plugins, { recursive: true })
        yield* Effect.addFinalizer(() => Effect.ignore(fs.remove(home, { recursive: true })))
        // The token this test's client binds with, as `secret:T`, and its value in this process's environment.
        yield* fs.writeFileString(
          path.join(home, 'config.json'),
          JSON.stringify({ server: { tokens: [{ token: 'secret:T', participant: { id: 'alice', kind: 'human' } }] } }),
        )
        yield* fs.writeFileString(plugin, yield* fs.readFileString(path.join(fixtures, 'one-command.plugin.txt')))
        const env = { NOTRECODE_HOME: home, NOTRECODE_PROJECT: home, NOTRECODE_SHARED_SERVER: 'off', NOTRECODE_SECRET_T: 'token' }

        const server = yield* spawner.spawn(
          ChildProcess.make(process.execPath, [entry, 'serve', '--no-hot', '--port', '0'], { cwd: home, env, extendEnv: true, killSignal: 'SIGKILL' }),
        )
        yield* Effect.addFinalizer(() => Effect.sync(() => globalThis.process.kill(Number(server.pid), 'SIGKILL')).pipe(Effect.ignore))
        // Every line the server wrote, kept for a failure that has to say why nothing happened.
        const said = yield* Ref.make<ReadonlyArray<string>>([])
        const remember = (line: string) => Ref.update(said, lines => [...lines.slice(-60), line])
        const collect = (stream: Stream.Stream<Uint8Array, unknown>) =>
          stream.pipe(
            Stream.decodeText,
            Stream.splitLines,
            Stream.runForEach(remember),
            Effect.orElseSucceed(() => undefined),
          )
        /** What never arrived, with everything the server said, instead of a bare timeout. */
        const diagnostic = (what: string) => Effect.flatMap(Ref.get(said), lines => Effect.die(new Error(`${what}\n${lines.join('\n')}`)))
        const arrived =
          <A>(what: string) =>
          (option: Option.Option<A>) =>
            Option.match(option, { onNone: () => diagnostic(what), onSome: Effect.succeed })

        // The second line is the ws URL: the transport is bound and the first plugin load is done, so the watched
        // directory is live and a client can subscribe to the generations that follow.
        const wsUrl = yield* Deferred.make<string>()
        yield* Effect.forkScoped(collect(server.stderr))
        yield* Effect.forkScoped(
          server.stdout.pipe(
            Stream.decodeText,
            Stream.splitLines,
            Stream.tap(line => Effect.andThen(remember(line), line.startsWith('ws://') ? Deferred.succeed(wsUrl, line) : Effect.void)),
            Stream.runDrain,
            Effect.orElseSucceed(() => undefined),
          ),
        )
        const url = yield* Deferred.await(wsUrl).pipe(Effect.timeoutOption('20 seconds'), Effect.flatMap(arrived('notre serve printed no ws URL')))

        /** `notre <args>` in another process, on the same home and project: what a person types in a second terminal. */
        const notre = (args: ReadonlyArray<string>, extra: Readonly<Record<string, string>> = {}) =>
          runChild({ command: process.execPath, args: [entry, ...args], cwd: home, env: { ...env, ...extra } })
        const exposed = Effect.gen(function* () {
          const ran = yield* notre(['ops', 'exposed', '--json'])
          assert.strictEqual(ran.exitCode, 0, ran.stderr)
          return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ExposedReport))(ran.stdout)
        })
        const paths = (report: typeof ExposedReport.Type) => report.commands.map(command => command.path)

        // Before the edit: nothing names the command the edit adds, whatever this fresh installation's manifest holds.
        const initial = yield* exposed
        assert.notInclude(paths(initial), added)

        // The reload, as the kernel announces it: a client on the served transport follows `kernel.generations` and waits
        // for the generation after the one it joined on — no timer, and that generation is the reload's own signal.
        const client = yield* connect(url, { token: 'token' })
        const joined = yield* Stream.runHead(client.generations).pipe(
          Effect.timeoutOption('20 seconds'),
          Effect.map(Option.flatten),
          Effect.flatMap(arrived('the served kernel announced no current generation')),
        )
        const reloaded = yield* Deferred.make<{ readonly id: number; readonly changes: { readonly changed: ReadonlyArray<string> } }>()
        yield* Effect.forkScoped(
          client.generations.pipe(
            Stream.filter(info => info.id > joined.id),
            Stream.runForEach(info => Deferred.succeed(reloaded, info).pipe(Effect.asVoid)),
          ),
        )

        yield* fs.writeFileString(plugin, yield* fs.readFileString(path.join(fixtures, 'two-commands.plugin.txt')))
        const generation = yield* Deferred.await(reloaded).pipe(
          Effect.timeoutOption('30 seconds'),
          Effect.flatMap(arrived('notre serve announced no generation after the plugin edit')),
        )
        assert.include(generation.changes.changed, 'greet', 'the generation the reload announced is the edited plugin')

        // The follower's artifact, for the one list this test is about: the manifest names the operation once
        // `exposedManifest.follow` has written the new generation. Bounded, because a follower that never writes must fail
        // this test with the server's output instead of hanging it; the generation above already said the reload happened.
        const listed = yield* fs.readFileString(initial.file).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(ManifestOnDisk)),
          Effect.map(manifest => manifest.operations.some(operation => operation.operation === 'greet.cheer')),
          Effect.orElseSucceed(() => false),
          Effect.repeat({ until: found => found, schedule: Schedule.spaced('50 millis'), times: 200 }),
        )
        if (!listed) yield* diagnostic(`the manifest at ${initial.file} never listed greet.cheer after the edit`)

        // A second process reads it back as current, and lists the command the reload added.
        const after = yield* exposed
        assert.isTrue(after.fresh, `the manifest the follower wrote is current for this installation: ${after.file}`)
        assert.include(paths(after), added)
        assert.include(paths(after), kept)

        // And the command a person runs lists it too — from the manifest, not from a runtime this invocation boots: the
        // boot table `NOTRECODE_BOOT_TRACE=1` prints has its own pre-runtime row and no plugin setup row.
        const help = yield* notre(['--help', '--all'], { NOTRECODE_BOOT_TRACE: '1' })
        assert.strictEqual(help.exitCode, 0, help.stderr)
        assert.include(help.stdout, added)
        assert.include(help.stdout, kept)
        assert.include(help.stderr, 'pre-runtime', 'the trace is on, so a boot would have printed its phases')
        assert.notInclude(help.stderr, 'plugin setup', 'help booted no runtime: the manifest on disk was current')
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor))),
    // A `notre serve` from source (~1 s), one file-watch reload, and three short CLI runs in separate processes (each ~1 s).
    120_000,
  )
})
