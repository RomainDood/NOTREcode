import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { inboxWatch } from '@notrecode/inbox/contracts'
import { threadsWatch } from '@notrecode/threads/contracts'
import { connect } from '@notrecode/transport/client'
import { Deferred, Effect, FileSystem, Layer, Option, Path, Queue, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

const main = new URL('../src/main.ts', import.meta.url)

/**
 * plans/17 R2: two OS processes on one home. `notre serve` subscribes to `threads.watch` and `inbox.watch` as a token
 * participant and never polls them; a second `notre` creates a thread and mentions that participant. Both watches wake on
 * the sqlite event bus, so a write from one process carries to the other's live subscription.
 *
 * The second side is two `notre` invocations: no single command creates a thread and writes an inbox row. The CLI write
 * that writes one is the mention tap `messages.send` observes (plugins/inbox/src/plugin.ts).
 */
describe('threads.watch and inbox.watch across notre processes', () => {
  it.live(
    'a thread and a mention written by a second notre wake both watches on a notre serve on the same home',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const entry = yield* path.fromFileUrl(main)
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-e15-' })
        yield* fs.writeFileString(
          path.join(home, 'config.json'),
          JSON.stringify({
            events: { pollIntervalMs: 20 },
            // A mention resolves against the participants a thread already knows; this names the watcher up front.
            plugins: { builtin: { inbox: { config: { directory: [{ id: 'alice', kind: 'human' }] } } } },
            server: {
              tokens: [{ token: 'secret:T', participant: { id: 'alice', kind: 'human' } }],
              expose: ['threads.get', 'threads.watch', 'inbox.watch'],
            },
          }),
        )
        const env = { NOTRECODE_HOME: home, NOTRECODE_PROJECT: home, NOTRECODE_SECRET_T: 'token' }
        const notre = (args: ReadonlyArray<string>) =>
          spawner.spawn(ChildProcess.make(process.execPath, [entry, ...args], { env, extendEnv: true, killSignal: 'SIGKILL' }))
        const lines = (child: ChildProcessSpawner.ChildProcessHandle, onLine: (line: string) => Effect.Effect<unknown>) =>
          Effect.forkScoped(child.stdout.pipe(Stream.decodeText, Stream.splitLines, Stream.runForEach(onLine)))
        /** Takes the next line some write should have produced; a hang fails with what never woke, not a silent wait. */
        const next = (queue: Queue.Queue<string>, what: string) =>
          Queue.take(queue).pipe(
            Effect.timeoutOption('15 seconds'),
            Effect.map(options =>
              Option.getOrElse(options, () => {
                assert.fail(`${what} did not wake within 15 s of the write from the second notre`)
              }),
            ),
          )

        const serve = yield* notre(['serve', '--no-hot', '--port', '0'])
        const wsUrl = yield* Deferred.make<string>()
        yield* lines(serve, line => (line.startsWith('ws://') ? Deferred.succeed(wsUrl, line) : Effect.void))
        const url = yield* Deferred.await(wsUrl).pipe(
          Effect.timeoutOption('15 seconds'),
          Effect.map(options =>
            Option.getOrElse(options, () => {
              assert.fail('`notre serve` did not print its ws:// line within 15 s')
            }),
          ),
        )
        const client = yield* connect(url, { token: 'token' })

        const threads = yield* Queue.unbounded<string>()
        yield* Effect.forkScoped(
          client
            .stream(threadsWatch, {})
            .pipe(
              Stream.runForEach(event =>
                Queue.offer(threads, event._tag === 'Snapshot' ? 'snapshot' : event._tag === 'Upserted' ? event.thread.id : `removed:${event.thread}`),
              ),
            ),
        )
        assert.strictEqual(yield* next(threads, 'the threads.watch snapshot'), 'snapshot')

        const inbox = yield* Queue.unbounded<string>()
        yield* Effect.forkScoped(
          client
            .stream(inboxWatch, { status: 'all' })
            .pipe(
              Stream.runForEach(event =>
                Queue.offer(
                  inbox,
                  event._tag === 'Snapshot' ? 'snapshot' : event._tag === 'Upserted' ? `${event.item.kind}:${event.item.title}` : `removed:${event.id}`,
                ),
              ),
            ),
        )
        assert.strictEqual(yield* next(inbox, 'the inbox.watch snapshot'), 'snapshot')

        const printed = yield* Queue.unbounded<string>()
        const created = yield* notre(['threads', 'new', 'across two processes'])
        yield* lines(created, line => Queue.offer(printed, line))
        const id = yield* next(printed, '`threads new` printed the thread id')
        assert.strictEqual(Number(yield* created.exitCode), 0)
        assert.strictEqual(yield* next(threads, 'threads.watch'), id)

        const sent = yield* notre(['threads', 'send', id, '@alice look at the seam'])
        assert.strictEqual(Number(yield* sent.exitCode), 0)
        assert.strictEqual(yield* next(inbox, 'inbox.watch'), 'mentioned:Mentioned in across two processes')
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor))),
    // Three CLI processes from source (~1 s each to start) on one SQLite home, plus the bus poll.
    40_000,
  )
})
