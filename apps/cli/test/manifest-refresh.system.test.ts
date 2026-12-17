import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { runChild } from '@notrecode/kernel-test/child'
import { ConfigProvider, Deferred, Effect, FileSystem, Option, Path, Ref, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { exposedManifest } from '../src/exposed/manifest.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

const main = new URL('../src/main.ts', import.meta.url)

/** The fields a refresh compares, from a manifest on disk: for a failure that says which generation was written. */
const Stamp = Schema.fromJsonString(Schema.Struct({ format: Schema.Number, key: Schema.String, generation: Schema.String }))

/**
 * A hot-added exposed operation, as a plugin file writes one: a query marked as a tool, so `tools.list` names it and the
 * generated-command manifest carries it.
 */
const greeter = `import { contribute } from '@notrecode/kernel/contribution'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { Effect, Schema } from 'effect'
const greet = defineOperation({
  id: 'greeter.greet',
  kind: 'query',
  description: 'Greets one person by name. It reads only.',
  input: Schema.Struct({ name: Schema.String.annotate({ description: 'Who to greet.' }) }),
  output: Schema.String,
})
export default definePlugin({
  id: 'greeter',
  version: '1.0.0',
  operations: [greet],
  setup: Effect.succeed([
    contribute(greet).impl({ name: 'hi', run: input => Effect.succeed('hello ' + input.name) }),
    exposeTools({ name: 'greeter', entries: [{ _tag: 'Tool', operation: 'greeter.greet' }] })
  ])
})
`

/**
 * plans/17 T8: `notre serve` watches a plugin directory and rewrites the generated-command manifest on every generation, so
 * an operation a `*.plugin.ts` gains is a command for the *next* `notre` — another process on the same home, which boots
 * nothing to name it. The signal is the manifest file, never a timer: the test watches it and reads it through the same
 * inspection the pre-parse guard reads (`exposedManifest.inspect`: current key, and the operations on disk).
 */
describe('a hot-added operation reaches another process without a boot', () => {
  it.live(
    'notre serve writes the manifest for the new generation, and a separate notre helps and completes the command from it',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const entry = yield* path.fromFileUrl(main)
        // Inside the package, so the plugin file's bare imports resolve from this package's node_modules.
        const home = path.join(import.meta.dirname, '..', '.runtime', `manifest-${WallClock.randomFloat().toString(36).slice(2)}`)
        yield* Effect.addFinalizer(() => Effect.ignore(fs.remove(home, { recursive: true })))
        yield* fs.makeDirectory(path.join(home, 'plugins'), { recursive: true })
        yield* fs.writeFileString(
          path.join(home, 'config.json'),
          JSON.stringify({ server: { tokens: [{ token: 'secret:T', participant: { id: 'alice', kind: 'human' } }] } }),
        )
        // The CLI cache directory exists before the watch, so the manifest's own write is what wakes it.
        const cache = path.join(home, 'cache', 'cli-commands')
        yield* fs.makeDirectory(cache, { recursive: true })
        const env = { NOTRECODE_HOME: home, NOTRECODE_PROJECT: home, NOTRECODE_SHARED_SERVER: 'off', NOTRECODE_SECRET_T: 'token' }
        const asThisHome = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))))

        // What the next `notre` will read: a manifest whose key matches this installation now, listing the new operation.
        const current = Effect.gen(function* () {
          const inspected = yield* exposedManifest.inspect

          return inspected.fresh && inspected.operations.some(operation => operation.operation === 'greeter.greet')
        }).pipe(Effect.orElseSucceed(() => false))

        const ready = yield* Deferred.make<void>()
        const refreshed = yield* Deferred.make<void>()
        const events = yield* Ref.make<ReadonlyArray<string>>([])
        yield* Effect.forkScoped(
          fs.watch(cache, { onReady: () => Deferred.doneUnsafe(ready, Effect.void) }).pipe(
            Stream.tap(event => Ref.update(events, seen => [...seen, event._tag, path.basename(event.path)])),
            Stream.filter(event => path.basename(event.path).endsWith('.json')),
            Stream.runForEach(() => Effect.flatMap(asThisHome(current), done => (done ? Deferred.succeed(refreshed, void 0) : Effect.void))),
            Effect.orElseSucceed(() => undefined),
          ),
        )
        yield* Deferred.await(ready)

        const serve = yield* spawner.spawn(
          ChildProcess.make(process.execPath, [entry, 'serve', '--no-hot', '--port', '0'], { cwd: home, env, extendEnv: true, killSignal: 'SIGKILL' }),
        )
        // The ws address is printed once the first plugin load is done: from there the watched directory is live.
        const bound = yield* Deferred.make<void>()
        yield* Effect.forkScoped(
          serve.stdout.pipe(
            Stream.decodeText,
            Stream.splitLines,
            Stream.runForEach(line => (line.startsWith('ws://') ? Deferred.succeed(bound, void 0) : Effect.void)),
          ),
        )
        yield* Deferred.await(bound)

        // What a failure needs to be diagnosable: what the server said, and what the CLI cache holds.
        const said = yield* Ref.make<ReadonlyArray<string>>([])
        yield* Effect.forkScoped(
          serve.stderr.pipe(
            Stream.decodeText,
            Stream.splitLines,
            Stream.runForEach(line => Ref.update(said, lines => [...lines.slice(-40), line])),
          ),
        )

        // The operation arrives as a new file in the watched directory: one generation, one manifest write. The plugin
        // watcher publishes no readiness signal, so an edit saved in the milliseconds before it is armed is missed: save
        // the same file again, which is what a person does when nothing happened, a bounded number of times.
        const pluginFile = path.join(home, 'plugins', 'greeter.plugin.ts')
        let written = false
        for (let attempt = 1; attempt <= 3 && !written; attempt++) {
          yield* fs.writeFileString(pluginFile, attempt === 1 ? greeter : `${greeter}\n// saved again, attempt ${attempt}\n`)
          written = Option.isSome(yield* Deferred.await(refreshed).pipe(Effect.timeout('10 seconds'), Effect.option))
        }
        if (!written) {
          const cacheFiles = yield* fs.readDirectory(cache).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
          const contents = yield* Effect.forEach(cacheFiles, name =>
            fs.readFileString(path.join(cache, name)).pipe(
              Effect.map(text => {
                const stamp = Schema.decodeUnknownOption(Stamp)(text)
                const lists = text.includes('greeter.greet')
                return `${name}: ${Option.isSome(stamp) ? `generation ${stamp.value.generation} format ${stamp.value.format}` : 'undecodable'}, greeter ${String(lists)}`
              }),
              Effect.orElseSucceed(() => `${name}: unreadable`),
            ),
          )
          const history = yield* fs
            .readFileString(path.join(home, 'data', 'plugin-history', 'history.json'))
            .pipe(Effect.orElseSucceed(() => 'no plugin history on disk'))
          assert.fail(
            `notre serve wrote no current manifest for the new generation.\ncache/cli-commands: ${contents.join('; ') || 'empty'}\nwatch events: ${(yield* Ref.get(events)).join(' ')}\nplugin history: ${history}\nserve stderr:\n${(yield* Ref.get(said)).join('\n')}`,
          )
        }

        const notre = (args: ReadonlyArray<string>) =>
          runChild({ command: process.execPath, args: [entry, ...args], cwd: home, env: { ...env, NOTRECODE_BOOT_TRACE: '1' } })

        // Another process, and it boots nothing: the boot table holds no plugin row, so no runtime set up.
        const all = yield* notre(['--help', '--all'])
        assert.strictEqual(all.exitCode, 0, all.stderr)
        assert.match(all.stdout, /GENERATED \(exposed operations\):[\s\S]*\bgreeter\b/u, 'the hot-added group is in the tree')
        assert.notInclude(all.stderr, 'plugin setup', 'help booted no runtime: the manifest on disk was current')

        const helped = yield* notre(['greeter', 'greet', '--help'])
        assert.strictEqual(helped.exitCode, 0, helped.stderr)
        assert.include(helped.stdout, '--name string')
        assert.include(helped.stdout, 'Who to greet.')
        assert.notInclude(helped.stderr, 'plugin setup')

        const completed = yield* notre(['__complete', '--', 'greeter', ''])
        assert.strictEqual(completed.exitCode, 0, completed.stderr)
        // The word, then the letter this installation derives for it (`greet` → `g`): both parse.
        assert.include(
          completed.stdout.split('\n').filter(line => line.length > 0),
          'greet',
        )
        assert.notInclude(completed.stderr, 'plugin setup', 'completion read the current manifest instead of rebuilding one')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // A `notre serve` from source (~1 s), a file-watch reload, three short CLI runs (each ~1 s), and room for the saves a
    // watcher armed late needs.
    90_000,
  )
})
