import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, FileSystem, Path, Queue, Stream } from 'effect'
import { watchTree } from '../src/watch-tree.ts'

/**
 * Breaker finding B7 (plans/work/true-hmr.md): Node's recursive `fs.watch` keeps the replaced inode after an editor's
 * atomic save and stops reporting that path on Linux. The tree watcher watches each directory non-recursively instead,
 * so a rename into a watched directory is an event on that directory however often the file is replaced, and a new
 * directory is watched when it appears.
 */
describe('watchTree', () => {
  it.live(
    'keeps reporting a file after repeated atomic rename-saves and watches a directory created later',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-watch-tree-' })
          const directory = path.join(root, 'src', 'ui')
          const file = path.join(directory, 'm.ts')
          yield* fs.makeDirectory(directory, { recursive: true })
          yield* fs.writeFileString(file, 'const first = 1\n')
          const events = yield* Queue.unbounded<FileSystem.WatchEvent>()
          const ready = yield* Deferred.make<void>()
          yield* Stream.runForEach(watchTree({ root, recursive: true, onReady: () => Deferred.doneUnsafe(ready, Effect.void) }), event =>
            Queue.offer(events, event),
          ).pipe(Effect.forkScoped)
          yield* Deferred.await(ready)

          const matching = (predicate: (event: FileSystem.WatchEvent) => boolean): Effect.Effect<FileSystem.WatchEvent> =>
            Effect.gen(function* () {
              const event = yield* Queue.take(events)
              if (predicate(event)) return event
              return yield* matching(predicate)
            })
          const at = (target: string) => (event: FileSystem.WatchEvent) => event.path === target
          const save = (text: string) =>
            Effect.gen(function* () {
              const temporary = `${file}.tmp`
              yield* fs.writeFileString(temporary, text)
              yield* fs.rename(temporary, file)
            })

          yield* save('const second = 2\n')
          yield* matching(at(file)).pipe(Effect.timeout('10 seconds'))
          yield* save('const third = 3\n')
          yield* matching(at(file)).pipe(Effect.timeout('10 seconds'))

          const added = path.join(root, 'src', 'new')
          const addedFile = path.join(added, 'n.ts')
          yield* fs.makeDirectory(added, { recursive: true })
          yield* fs.writeFileString(addedFile, 'const added = 4\n')
          const event = yield* matching(at(addedFile)).pipe(Effect.timeout('10 seconds'))
          assert.strictEqual(event.path, addedFile)
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    20_000,
  )
})
