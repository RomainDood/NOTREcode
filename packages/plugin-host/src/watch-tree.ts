import { Deferred, Effect, Fiber, FileSystem, Option, Path, Queue, Ref, Scope, Stream, type PlatformError } from 'effect'

/** A directory tree as the watcher sees it: every directory to watch and every file already inside it. */
interface TreeSnapshot {
  readonly directories: ReadonlyArray<string>
  readonly files: ReadonlyArray<string>
}

/** Dependency and hidden directories are never part of a source tree a person edits. */
const skippedDirectory = (relative: string) => relative.split(/[\\/]/u).some(part => part === 'node_modules' || part.startsWith('.'))

/**
 * Watches a directory, recursively when asked, by watching every directory in it non-recursively.
 *
 * Node's recursive `fs.watch` keeps watching the replaced inode after an editor's atomic save (write a temporary file and
 * rename it over the source): on Linux the next saves of that file fire nothing at all (breaker finding B7, plans/work/
 * true-hmr.md; Node 24 `lib/internal/fs/recursive_watch.js`). A non-recursive watch on the parent directory sees every
 * rename into it, whoever replaced the inode, so a save keeps firing for as long as the server runs. New directories are
 * picked up when they appear, their files reported once, and a removed directory's watchers closed.
 *
 * Events carry absolute paths. The stream's first pull installs every watcher, and `onReady` fires once they can buffer
 * events; a root that does not exist fails the stream before that.
 */
export const watchTree = (options: {
  readonly root: string
  readonly recursive?: boolean
  readonly onReady?: () => void
}): Stream.Stream<FileSystem.WatchEvent, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> =>
  Stream.callback<FileSystem.WatchEvent, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path>(queue =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = path.resolve(options.root)
      const recursive = options.recursive ?? false
      // A missing root is the caller's watcher failing, exactly as `fs.watch` fails it: before anything is installed.
      yield* fs.stat(root)
      const watchers = yield* Ref.make(new Map<string, Effect.Effect<void>>())

      /** The files and every directory under `directory`, skipping dependencies and hidden folders. */
      const scan: (directory: string) => Effect.Effect<TreeSnapshot, PlatformError.PlatformError> = directory =>
        Effect.gen(function* () {
          const entries = yield* fs.readDirectoryEntries(directory)
          const directories = entries
            .filter(entry => entry.type === 'Directory' && !skippedDirectory(path.relative(root, path.join(directory, entry.name))))
            .map(entry => path.join(directory, entry.name))
          const files = entries.filter(entry => entry.type === 'File').map(entry => path.join(directory, entry.name))
          const nested = yield* Effect.forEach(
            directories,
            child => scan(child).pipe(Effect.orElseSucceed((): TreeSnapshot => ({ directories: [], files: [] }))),
            { concurrency: 8 },
          )
          return {
            directories: [directory, ...directories, ...nested.flatMap(each => each.directories)],
            files: [...files, ...nested.flatMap(each => each.files)],
          }
        })

      const forgetWatcher = (directory: string) =>
        Ref.update(watchers, current => {
          const next = new Map(current)
          next.delete(directory)
          return next
        })

      const stopWatcher = (directory: string) =>
        Effect.gen(function* () {
          const stop = (yield* Ref.get(watchers)).get(directory)
          if (stop === undefined) return false
          yield* forgetWatcher(directory)
          yield* stop
          return true
        })

      const stopTree = (directory: string) =>
        Effect.gen(function* () {
          const prefix = `${directory}${path.sep}`
          const keys = [...(yield* Ref.get(watchers)).keys()].filter(key => key === directory || key.startsWith(prefix))
          yield* Effect.forEach(keys, key => stopWatcher(key), { concurrency: 'unbounded', discard: true })
        })

      const watchDirectory: (directory: string, awaitReady: boolean) => Effect.Effect<boolean, never, Scope.Scope> = (directory, awaitReady) =>
        Effect.gen(function* () {
          if ((yield* Ref.get(watchers)).has(directory)) return true
          const ready = yield* Deferred.make<void>()
          const run = fs.watch(directory, { recursive: false, onReady: () => Deferred.doneUnsafe(ready, Effect.void) }).pipe(
            Stream.runForEach(event => onEvent(directory, event)),
            Effect.catch(error =>
              Effect.gen(function* () {
                // A directory that vanished stops being watched; the root failing is the watcher's own failure.
                yield* forgetWatcher(directory)
                if (directory === root) yield* Queue.fail(queue, error)
              }),
            ),
          )
          const fiber = yield* Effect.forkScoped(run)
          yield* Ref.update(watchers, current => new Map(current).set(directory, Fiber.interrupt(fiber)))
          if (!awaitReady) return true
          return yield* Effect.raceFirst(Deferred.await(ready).pipe(Effect.as(true)), Fiber.join(fiber).pipe(Effect.as(false)))
        })

      const ensureTree: (directory: string, emitExisting: boolean) => Effect.Effect<void, never, Scope.Scope> = (directory, emitExisting) =>
        Effect.gen(function* () {
          if ((yield* Ref.get(watchers)).has(directory)) return
          const snapshot = yield* scan(directory).pipe(Effect.orElseSucceed((): TreeSnapshot => ({ directories: [], files: [] })))
          yield* Effect.forEach(snapshot.directories, child => watchDirectory(child, true), { concurrency: 1, discard: true })
          if (emitExisting) yield* Effect.forEach(snapshot.files, file => Queue.offer(queue, { _tag: 'Create', path: file }), { discard: true })
        })

      const onEvent: (directory: string, event: FileSystem.WatchEvent) => Effect.Effect<void, never, Scope.Scope> = (directory, event) =>
        Effect.gen(function* () {
          const absolute = path.resolve(directory, event.path)
          yield* Queue.offer(queue, { ...event, path: absolute })
          if (!recursive) return
          if (event._tag === 'Create') {
            const info = yield* fs.stat(absolute).pipe(Effect.option)
            if (Option.exists(info, each => each.type === 'Directory')) yield* ensureTree(absolute, true)
          }
          if (event._tag === 'Remove') yield* stopTree(absolute)
        })

      const initial = recursive ? yield* scan(root) : { directories: [root], files: [] }
      const started = yield* Effect.forEach(initial.directories, directory => watchDirectory(directory, true), { concurrency: 1 })
      if (started[0] === true) options.onReady?.()
    }),
  )
