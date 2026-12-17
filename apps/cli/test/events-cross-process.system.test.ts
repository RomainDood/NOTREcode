import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { messagesSend, messagesWatch, threadsCreate } from '@notrecode/threads/contracts'
import { connect } from '@notrecode/transport/client'
import { Deferred, Effect, FileSystem, Layer, Path, Queue, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

const main = new URL('../src/main.ts', import.meta.url)

/**
 * plans/17 EB1: `notre serve` and another `notre` are separate OS processes on one home, and the runtime's default event
 * backend (`sqlite` on a file home) carries each one's posts to the other's live watch. Neither side polls: the serve
 * client's watch is `messages.watch` alone, and `notre threads tail` runs with a one-hour `--poll-ms`.
 */
describe('event bus across notre processes', () => {
  it.live(
    'a message posted by a second notre reaches a notre serve watch live, and a serve post reaches a notre tail',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const entry = yield* path.fromFileUrl(main)
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-eb1-' })
        yield* fs.writeFileString(
          path.join(home, 'config.json'),
          JSON.stringify({
            events: { pollIntervalMs: 20 },
            server: {
              tokens: [{ token: 'secret:T', participant: { id: 'alice', kind: 'human' } }],
              expose: ['threads.create', 'messages.send', 'messages.watch'],
            },
          }),
        )
        const env = { NOTRECODE_HOME: home, NOTRECODE_PROJECT: home, NOTRECODE_SECRET_T: 'token' }
        const notre = (args: ReadonlyArray<string>) =>
          spawner.spawn(ChildProcess.make(process.execPath, [entry, ...args], { env, extendEnv: true, killSignal: 'SIGKILL' }))
        const lines = (child: ChildProcessSpawner.ChildProcessHandle, onLine: (line: string) => Effect.Effect<unknown>) =>
          Effect.forkScoped(child.stdout.pipe(Stream.decodeText, Stream.splitLines, Stream.runForEach(onLine)))

        const serve = yield* notre(['serve', '--no-hot', '--port', '0'])
        const wsUrl = yield* Deferred.make<string>()
        yield* lines(serve, line => (line.startsWith('ws://') ? Deferred.succeed(wsUrl, line) : Effect.void))
        const client = yield* connect(yield* Deferred.await(wsUrl), { token: 'token' })
        const thread = yield* client.invoke(threadsCreate, { title: 'eb1' })

        const watched = yield* Queue.unbounded<string>()
        yield* Effect.forkScoped(
          client
            .stream(messagesWatch, { thread: thread.id })
            .pipe(
              Stream.runForEach(event =>
                Queue.offer(
                  watched,
                  event._tag === 'Snapshot' ? 'snapshot' : event.message.parts.map(part => (part._tag === 'Text' ? part.text : '')).join(''),
                ),
              ),
            ),
        )
        assert.strictEqual(yield* Queue.take(watched), 'snapshot')
        const send = yield* notre(['threads', 'send', thread.id, 'from the second notre'])
        assert.strictEqual(Number(yield* send.exitCode), 0)
        assert.strictEqual(yield* Queue.take(watched), 'from the second notre')

        const tailed = yield* Queue.unbounded<string>()
        const tail = yield* notre(['threads', 'tail', thread.id, '--poll-ms', '3600000'])
        yield* lines(tail, line => Queue.offer(tailed, line))
        // The snapshot line proves the tail subscribed (it subscribes before it reads the snapshot).
        assert.include(yield* Queue.take(tailed), 'from the second notre')
        yield* client.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'from notre serve' }] })
        assert.include(yield* Queue.take(tailed), 'from notre serve')
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor))),
    // Three CLI processes from source (~1 s each to start) on one SQLite home.
    30_000,
  )
})
