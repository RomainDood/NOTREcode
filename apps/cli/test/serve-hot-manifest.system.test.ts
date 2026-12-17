import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Layer, Path, Schedule, Schema } from 'effect'
import { run, spawnLongRunning, succeeded } from '../../../verification/acceptance/test/support/processes.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * plans/17 T8: `notre serve` wires the `kernel.generations` follower (`apps/cli/src/exposed/manifest.ts`), so a hot reload
 * that adds an exposed operation rewrites the CLI command manifest — and a second `notre`, in another process on the same
 * home, lists the new command without booting a runtime to discover it.
 *
 * Two processes, because that is the claim: the server that reloads and the `notre` a person types in another terminal
 * only share the home and the project the manifest is cached for.
 */

/** The command the edit adds; the command that stays names the reload happened for the right plugin. */
const before = 'greet.say'
const added = 'greet.cheer'

/**
 * One plugin file as a person drops one into the installation's plugin directory, at the two revisions this test needs:
 * `greet.say` alone, then `greet.say` and `greet.cheer`, each exposed as a generated `notre greet <verb>` command. A
 * single-file plugin, because that is what the plugin host watches (`apps/cli/test/serve.system.test.ts`).
 */
const pluginFile = (options: { readonly cheer: boolean }): string =>
  [
    "import { contribute } from '@notrecode/kernel/contribution'",
    "import { defineOperation } from '@notrecode/kernel/operation'",
    "import { definePlugin } from '@notrecode/kernel/plugin'",
    "import { exposeTools } from '@notrecode/runtime-contracts/exposure'",
    "import { Effect, Schema } from 'effect'",
    '',
    'const say = defineOperation({',
    "  id: 'greet.say',",
    "  kind: 'query',",
    "  description: 'Says hello.',",
    '  input: Schema.Struct({}),',
    '  output: Schema.Struct({ text: Schema.String }),',
    '})',
    ...(options.cheer
      ? [
          '',
          'const cheer = defineOperation({',
          "  id: 'greet.cheer',",
          "  kind: 'query',",
          "  description: 'Cheers out loud.',",
          '  input: Schema.Struct({}),',
          '  output: Schema.Struct({ text: Schema.String }),',
          '})',
        ]
      : []),
    '',
    'export default definePlugin({',
    "  id: 'greet',",
    "  version: '1.0.0',",
    `  operations: [${options.cheer ? 'say, cheer' : 'say'}],`,
    '  setup: Effect.succeed([',
    "    contribute(say).impl({ name: 'greet', run: () => Effect.succeed({ text: 'hello' }) }),",
    ...(options.cheer ? ["    contribute(cheer).impl({ name: 'greet', run: () => Effect.succeed({ text: 'hip hip' }) }),"] : []),
    '    exposeTools({',
    "      name: 'greet',",
    '      entries: [',
    `        { _tag: 'Tool', operation: '${before}', render: { _tag: 'Text', lines: ['{text}'] } },`,
    ...(options.cheer ? [`        { _tag: 'Tool', operation: '${added}', render: { _tag: 'Text', lines: ['{text}'] } },`] : []),
    '      ],',
    '    }),',
    '  ]),',
    '})',
    '',
  ].join('\n')

/** What `notre ops exposed --json` prints: the manifest's own file, whether it is current, and the commands it yields. */
const ExposedReport = Schema.Struct({
  file: Schema.String,
  fresh: Schema.Boolean,
  commands: Schema.Array(Schema.Struct({ path: Schema.String, operation: Schema.String })),
})

/** The manifest as it sits on disk, read for the one thing this test is about: the operations it lists. */
const ManifestOnDisk = Schema.fromJsonString(Schema.Struct({ operations: Schema.Array(Schema.Struct({ operation: Schema.String })) }))

describe('notre serve rewrites the generated-command manifest on a hot reload', () => {
  it.live(
    'an exposed operation added by a plugin edit is a command the next notre lists, without a boot',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const packageDirectory = path.join(import.meta.dirname, '..')
        const entry = path.join(packageDirectory, 'src', 'main.ts')
        // Inside the package, as `serve.system.test.ts` keeps it: a plugin file's bare imports resolve through the shims
        // the host writes beside it, and this process's own checkout answers any module left unresolved.
        const home = path.join(import.meta.dirname, '..', '.runtime', `serve-hot-manifest-${WallClock.randomId()}`)
        const plugins = path.join(home, 'plugins')
        const plugin = path.join(plugins, 'greet.plugin.ts')
        yield* fs.makeDirectory(plugins, { recursive: true })
        yield* Effect.addFinalizer(() => Effect.ignore(fs.remove(home, { recursive: true })))
        // An owner token, so the bind needs no minted one, and the empty grant this plugin asks for runs where the host
        // cannot take the network away.
        yield* fs.writeFileString(
          path.join(home, 'config.json'),
          JSON.stringify({
            server: { tokens: [{ token: 'secret:T', participant: { id: 'alice', kind: 'human' } }] },
            plugins: { isolationNetwork: { allowUnenforced: true } },
          }),
        )
        yield* fs.writeFileString(plugin, pluginFile({ cheer: false }))
        const environment = { NOTRECODE_HOME: home, NOTRECODE_PROJECT: home, NOTRECODE_SECRET_T: 'token' }

        const server = yield* spawnLongRunning('node', [entry, 'serve', '--no-hot', '--port', '0'], { cwd: packageDirectory, env: environment })
        yield* Effect.addFinalizer(() => server.kill('SIGKILL').pipe(Effect.ignore))
        // The first line is the http URL, the second the ws URL: the transport is bound and the first plugin load is done.
        yield* server.waitFor(/^ws:\/\//)

        /** `notre <args>` in another process, on the same home and project: what a person types in a second terminal. */
        const notre = (args: ReadonlyArray<string>) => run('node', [entry, ...args], { cwd: packageDirectory, env: environment })
        const exposed = Effect.gen(function* () {
          const ran = yield* succeeded(yield* notre(['ops', 'exposed', '--json']), 'notre ops exposed --json')
          return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ExposedReport))(ran.stdout)
        })
        const paths = (report: typeof ExposedReport.Type) => report.commands.map(command => command.path)

        // Before the edit: the installation still has no manifest of its own, and nothing names the command the edit adds.
        const initial = yield* exposed
        assert.notInclude(paths(initial), 'greet cheer')

        /**
         * Waits for the follower's own artifact, not for time: the manifest on disk lists the operation once the reload's
         * generation reached `exposedManifest.follow`. Bounded, because a follower that never writes must fail the test
         * with the server's output instead of a hang.
         */
        const listed = yield* fs.writeFileString(plugin, pluginFile({ cheer: true })).pipe(
          Effect.andThen(
            fs.readFileString(initial.file).pipe(
              Effect.flatMap(Schema.decodeUnknownEffect(ManifestOnDisk)),
              Effect.map(manifest => manifest.operations.some(operation => operation.operation === added)),
              Effect.orElseSucceed(() => false),
              Effect.repeat({ until: found => found, schedule: Schedule.spaced('100 millis'), times: 200 }),
            ),
          ),
          Effect.timeoutOrElse({
            duration: '20 seconds',
            orElse: () =>
              fs.readFileString(initial.file).pipe(
                Effect.option,
                Effect.orElseSucceed(() => undefined),
                Effect.as(false),
              ),
          }),
        )
        if (!listed)
          assert.fail(
            `the manifest at ${initial.file} never listed ${added} after the plugin edit\nstdout:\n${(yield* server.lines).join('\n')}\nstderr:\n${yield* server.stderr}`,
          )

        // The reload is what decides the manifest: a second process reads it back as current, and lists the new command.
        const after = yield* exposed
        assert.isTrue(after.fresh, `the manifest the follower wrote is current for this installation: ${after.file}`)
        assert.include(paths(after), 'greet cheer')
        assert.include(paths(after), 'greet say')

        // And the command a person actually runs says so too.
        const help = yield* succeeded(yield* notre(['--help', '--all']), 'notre --help --all')
        assert.include(help.stdout, 'greet cheer')
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer))),
    // Two `notre` boots in separate processes per read, one `notre serve` boot, and one file-watch reload.
    120_000,
  )
})
