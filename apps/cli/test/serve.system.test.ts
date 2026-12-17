import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { defineOperation } from '@notrecode/kernel/operation'
import { connect } from '@notrecode/transport/client'
import { Deferred, Effect, FileSystem, Layer, Option, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

const greet = defineOperation({ id: 'greet.say', kind: 'query', input: Schema.Struct({}), output: Schema.String })

const greeter = (label: string) => `import { contribute } from '@notrecode/kernel/contribution'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Schema } from 'effect'
const greet = defineOperation({ id: 'greet.say', kind: 'query', input: Schema.Struct({}), output: Schema.String })
export default definePlugin({ id: 'greeter', version: '1.0.0', operations: [greet], setup: Effect.succeed([contribute(greet).impl({ name: 'hi', run: () => Effect.succeed('${label}') })]) })
`

describe('notre serve', () => {
  it.live(
    'watches plugin files by default: an edit becomes a new generation without a restart',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        // Inside the package, so the plugin file's bare imports resolve from this package's node_modules.
        const home = path.join(import.meta.dirname, '..', '.runtime', `${WallClock.randomId()}`)
        yield* Effect.addFinalizer(() => Effect.ignore(fs.remove(home, { recursive: true })))
        yield* fs.makeDirectory(path.join(home, 'plugins'), { recursive: true })
        yield* fs.writeFileString(path.join(home, 'plugins', 'greeter.plugin.ts'), greeter('v1'))
        yield* fs.writeFileString(
          path.join(home, 'config.json'),
          JSON.stringify({ server: { tokens: [{ token: 'secret:T', participant: { id: 'alice', kind: 'human' } }], expose: ['greet.say'] } }),
        )
        const child = yield* spawner.spawn(
          ChildProcess.make('node', [path.join(import.meta.dirname, '..', 'src', 'main.ts'), 'serve', '--no-hot', '--port', '0'], {
            env: { NOTRECODE_HOME: home, NOTRECODE_PROJECT: home, NOTRECODE_SECRET_T: 'token' },
            extendEnv: true,
            killSignal: 'SIGKILL',
          }),
        )
        // The second line is the ws URL: the transport is bound and the first plugin load is done.
        const wsUrl = yield* Deferred.make<string>()
        yield* Effect.forkScoped(
          child.stdout.pipe(
            Stream.decodeText,
            Stream.splitLines,
            Stream.runForEach(line => (line.startsWith('ws://') ? Deferred.succeed(wsUrl, line) : Effect.void)),
          ),
        )
        const client = yield* connect(yield* Deferred.await(wsUrl), { token: 'token' })
        assert.strictEqual(yield* client.invoke(greet, {}), 'v1')
        yield* fs.writeFileString(path.join(home, 'plugins', 'greeter.plugin.ts'), greeter('v2'))
        const first = Option.getOrThrow(yield* Stream.runHead(client.generations))
        const next = yield* client.generations.pipe(
          Stream.filter(info => info.id > first.id),
          Stream.runHead,
          Effect.timeout('10 seconds'),
        )
        assert.isTrue(Option.isSome(next), 'a new generation was announced')
        assert.strictEqual(yield* client.invoke(greet, {}), 'v2')
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor))),
    // One CLI process from source (~1 s to start) and a file-watch reload.
    30_000,
  )
})
