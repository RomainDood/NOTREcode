import { Deferred, Effect, FileSystem, Layer, Option, Path, PubSub, Ref, Schema, Stream } from 'effect'
import { ConfigStore, ConfigStoreFailure, type ConfigStoreShape, type ConfigTarget, type JsonObject } from '@notrecode/runtime-contracts/services'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { LegacyConfig } from './legacy-config.ts'

const JsonObjectFromString = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json))

const encode = (document: JsonObject) => `${JSON.stringify(document, null, 2)}\n`

const profilePrefix = (project: string | null) => `profile:${project ?? '~'}:`

const keyOf = (target: ConfigTarget) => {
  switch (target.scope) {
    case 'installation':
      return 'installation'
    case 'project':
      return `project:${target.project}`
    case 'thread':
      return `thread:${target.thread}`
    case 'profile':
      return `${profilePrefix(target.project)}${target.name}`
  }
}

/**
 * The directory one watcher watches for `directory`, or `none` when there is nothing to watch yet. A directory that does
 * not exist is picked up through its parent (a fresh installation's home appears later); a directory whose parent does
 * not exist either has nothing to watch, and watching a path that is not there only produces a warning: a project
 * without `.notrecode` is the normal case, and `.notrecode/profiles` sits under a parent nobody created.
 */
export const watchTargetOf = (options: {
  readonly directory: string
  readonly parent: string
  readonly exists: boolean
  readonly parentExists: boolean
}): Option.Option<string> => {
  if (options.exists) return Option.some(options.directory)
  if (options.parent === options.directory) return Option.none()
  return options.parentExists ? Option.some(options.parent) : Option.none()
}

/** One directory's watcher: the targets its edits map to, and the signal that it can buffer them. */
interface Watch {
  readonly changes: Stream.Stream<ConfigTarget>
  readonly ready: Effect.Effect<void>
}

export interface FileConfigStoreOptions {
  readonly home: string
  /** Where thread documents live (`<dataDir>/config/threads`). Default `<home>/data`. */
  readonly dataDir?: string
  /** The project whose `.notrecode/config.json` is watched for outside edits; `null` or omitted watches the installation only. */
  readonly watchProject?: string | null
}

/**
 * The default store: installation `<home>/config.json`, project `<project>/.notrecode/config.json`, thread
 * `<dataDir>/config/threads/<thread>.json`, profiles under `<home>/profiles` and `<project>/.notrecode/profiles`. Writes go
 * through a temporary file and a rename, so a reader never sees half a document; `changes` watches the installation and
 * project directories and both profile directories for edits made with any editor.
 */
const makeFileConfigStore = Effect.fn('file config store make')(function* (options: FileConfigStoreOptions) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  // audit-justified unbounded-queue: one notification per config write, at human speed; a dropped one would leave a scope unreloaded
  const written = yield* PubSub.unbounded<ConfigTarget>()
  const dataDir = options.dataDir ?? path.join(options.home, 'data')
  const profileDirectory = (project: string | null) => (project === null ? path.join(options.home, 'profiles') : path.join(project, '.notrecode', 'profiles'))
  const location = (target: ConfigTarget) => {
    switch (target.scope) {
      case 'installation':
        return path.join(options.home, 'config.json')
      case 'project':
        return path.join(target.project, '.notrecode', 'config.json')
      case 'thread':
        return path.join(dataDir, 'config', 'threads', `${target.thread.replace(/[^A-Za-z0-9_-]/g, '_')}.json`)
      case 'profile':
        return path.join(profileDirectory(target.project), `${target.name.replace(/[^a-z0-9-]/g, '_')}.json`)
    }
  }
  const failure = (file: string, verb: 'read' | 'write') => (error: { readonly message: string }) =>
    new ConfigStoreFailure({
      location: file,
      reason: verb === 'read' ? 'unreadable' : 'unwritable',
      message: `could not ${verb} ${file}: ${error.message}`,
      hint: `Check that ${file} is readable and writable and holds one JSON object; move it away to start from defaults.`,
    })
  /**
   * One directory's edits, mapped to the target they belong to. When the directory does not exist yet, its parent is
   * watched until the directory's own name appears there and the watcher then re-arms at the directory: a boot of a
   * fresh installation has no home until the first write creates it, and a file inside a directory is not an event in
   * its parent, so a directory only ever "appearing" would leave that first edit waiting for a restart.
   *
   * The parent has to exist too: a project without a `.notrecode` is the normal case, and its `.notrecode/profiles`
   * directory has a parent that is not there yet, so watching it failed and warned about a directory the user now has
   * to wonder about. A directory with nothing to watch stays unwatched and quiet.
   */
  const watchFiles = (directory: string, targetOf: (fileName: string) => Option.Option<ConfigTarget>) =>
    Effect.gen(function* () {
      const exists = yield* Effect.orElseSucceed(fs.exists(directory), () => false)
      const parent = path.dirname(directory)
      const name = path.basename(directory)
      const parentExists = yield* Effect.orElseSucceed(fs.exists(parent), () => false)
      const target = watchTargetOf({ directory, parent, exists, parentExists })
      if (Option.isNone(target)) return { changes: Stream.empty, ready: Effect.void } satisfies Watch
      // A watcher installs on the first pull and reports when it can buffer (`onReady`): reading `changes` is that
      // pull, so `armed` resolves only once something reads the store, and an edit saved after it is always seen.
      const installed = yield* Deferred.make<void>()

      /** One directory's raw events, whoever ends up watching it. */
      const events = (watching: string) =>
        fs.watch(watching, { onReady: () => Deferred.doneUnsafe(installed, Effect.void) }).pipe(
          Stream.catchTag('PlatformError', error =>
            Stream.drain(
              Stream.fromEffect(
                // A directory that is not there yet has nothing to watch, so its absence is not a fault; a watcher
                // that leaves a directory which exists costs the live edits the user expects.
                error.reason._tag === 'NotFound'
                  ? Effect.void
                  : Effect.logWarning(`stopped watching ${watching} for config edits (${error.message}); edits apply at the next \`config.set\` or restart`),
              ),
            ),
          ),
          // A watcher that ended is not one to wait for: a failed install arms the store instead of hanging boot.
          Stream.ensuring(Deferred.succeed(installed, undefined)),
        )
      /** What the edits of `watching` itself stand for: only that directory's own entries, never a nested file. */
      const targetsIn = (watching: string) =>
        events(watching).pipe(
          Stream.flatMap(event => Option.match(targetOf(path.basename(event.path)), { onNone: () => Stream.empty, onSome: target => Stream.make(target) })),
        )
      /**
       * The documents already inside the directory when its own watcher starts. One write can create the directory and
       * its `config.json`, and that file is there before the watcher on the directory could buffer, so it would never
       * be reported: publishing what is present closes that window. It runs together with the events, so a save that
       * lands between the listing and the install is still seen by one of the two.
       */
      const alreadyThere = Stream.fromEffect(
        Effect.map(
          Effect.orElseSucceed(fs.readDirectory(directory), (): ReadonlyArray<string> => []),
          entries => entries.flatMap(entry => Option.toArray(targetOf(entry))),
        ),
      ).pipe(Stream.flatMap(entries => Stream.fromIterable(entries)))
      const changes = exists
        ? targetsIn(directory)
        : events(parent).pipe(
            // The parent reports that an entry named after the directory appeared, and nothing about the files
            // inside it: that one event is the signal to watch the directory itself from here on.
            Stream.filter(event => path.basename(event.path) === name),
            Stream.take(1),
            Stream.drain,
            Stream.concat(Stream.merge(alreadyThere, targetsIn(directory))),
          )
      return { changes, ready: Deferred.await(installed) } satisfies Watch
    })
  const watchConfig = (directory: string, target: ConfigTarget) =>
    watchFiles(directory, fileName => (fileName === 'config.json' ? Option.some(target) : Option.none()))
  /** An editor's save of `<dir>/profiles/<name>.json`, so a hand-edited profile applies without a config write. */
  const watchProfiles = (directory: string, project: string | null) =>
    watchFiles(directory, fileName =>
      fileName.endsWith('.json') && !fileName.startsWith('.')
        ? Option.some<ConfigTarget>({ scope: 'profile', name: fileName.slice(0, -'.json'.length), project })
        : Option.none(),
    )
  /** The directories outside edits land in: the installation and its profiles, plus the project's when one is watched. */
  const watches =
    options.watchProject === undefined || options.watchProject === null
      ? [watchConfig(options.home, { scope: 'installation' }), watchProfiles(path.join(options.home, 'profiles'), null)]
      : [
          watchConfig(options.home, { scope: 'installation' }),
          watchProfiles(path.join(options.home, 'profiles'), null),
          watchConfig(path.join(options.watchProject, '.notrecode'), { scope: 'project', project: options.watchProject }),
          watchProfiles(path.join(options.watchProject, '.notrecode', 'profiles'), options.watchProject),
        ]
  const watched = yield* Effect.all(watches)

  const store: ConfigStoreShape = {
    location,
    read: target =>
      Effect.gen(function* () {
        const file = location(target)
        if (!(yield* fs.exists(file))) return Option.none<JsonObject>()
        const text = yield* fs.readFileString(file)

        if (text.trim() === '') return Option.some({})
        const document = yield* Schema.decodeUnknownEffect(JsonObjectFromString)(text).pipe(
          Effect.mapError(
            error =>
              new ConfigStoreFailure({
                location: file,
                reason: 'malformed',
                message: `${file}: not a JSON object (${error.message})`,
                hint: 'Fix the JSON syntax, or move the file away to start from defaults.',
              }),
          ),
        )
        if (target.scope !== 'installation') return Option.some(document)
        // A home written before fleet, compute and federation became built-in entries: moved once, the old file kept
        // beside it, so the server starts on it instead of refusing the key (owner 2026-12-14).
        const legacy = LegacyConfig.migrate(document)
        if (legacy.moved.length === 0) return Option.some(document)
        yield* fs.writeFileString(`${file}.before-builtin-entries.bak`, text)
        const temporary = `${file}.${WallClock.randomId()}.tmp`
        yield* fs.writeFileString(temporary, encode(legacy.document))
        yield* fs.rename(temporary, file)
        yield* Effect.logWarning(`moved ${legacy.moved.join(', ')} into plugins.builtin in ${file}; the previous file is ${file}.before-builtin-entries.bak`)

        return Option.some(legacy.document)
      }).pipe(Effect.catchTag('PlatformError', failure(location(target), 'read'))),
    write: (target, document) =>
      Effect.gen(function* () {
        const file = location(target)
        yield* fs.makeDirectory(path.dirname(file), { recursive: true })
        const temporary = `${file}.${WallClock.randomId()}.tmp`
        yield* fs.writeFileString(temporary, encode(document))
        yield* fs.rename(temporary, file)
        yield* PubSub.publish(written, target)
      }).pipe(Effect.mapError(failure(location(target), 'write'))),
    changes: Stream.mergeAll([Stream.fromPubSub(written), ...watched.map(watch => watch.changes)], { concurrency: 'unbounded' }),
    armed: Effect.forEach(watched, watch => watch.ready, { discard: true }),
    listProfiles: where =>
      Effect.gen(function* () {
        const directory = profileDirectory(where.project)
        if (!(yield* fs.exists(directory))) return []
        const entries = yield* fs.readDirectory(directory)

        return entries
          .filter(entry => entry.endsWith('.json'))
          .map(entry => entry.slice(0, -'.json'.length))
          .toSorted()
      }).pipe(Effect.mapError(failure(profileDirectory(where.project), 'read'))),
    remove: target =>
      Effect.gen(function* () {
        const file = location(target)
        if (yield* fs.exists(file)) yield* fs.remove(file)
        yield* PubSub.publish(written, target)
      }).pipe(Effect.mapError(failure(location(target), 'write'))),
  }
  return store
})

/** A store in memory: for tests, previews and hosts without a file system (seed it with `initial`). */
const makeMemoryConfigStore = Effect.fn('memory config store make')(function* (initial: ReadonlyArray<readonly [ConfigTarget, JsonObject]> = []) {
  const documents = yield* Ref.make(new Map(initial.map(([target, document]) => [keyOf(target), document] as const)))
  // audit-justified unbounded-queue: one notification per config write, at human speed; a dropped one would leave a scope unreloaded
  const written = yield* PubSub.unbounded<ConfigTarget>()

  const store: ConfigStoreShape = {
    location: target => `memory:${keyOf(target)}`,
    read: target => Effect.map(Ref.get(documents), map => Option.fromNullishOr(map.get(keyOf(target)))),
    write: (target, document) =>
      Effect.andThen(
        Ref.update(documents, map => new Map([...map, [keyOf(target), document]])),
        PubSub.publish(written, target),
      ),
    changes: Stream.fromPubSub(written),
    armed: Effect.void,
    listProfiles: where =>
      Effect.map(Ref.get(documents), map =>
        [...map.keys()]
          .filter(key => key.startsWith(profilePrefix(where.project)))
          .map(key => key.slice(profilePrefix(where.project).length))
          .toSorted(),
      ),
    remove: target =>
      Effect.andThen(
        Ref.update(documents, map => new Map([...map].filter(([key]) => key !== keyOf(target)))),
        PubSub.publish(written, target),
      ),
  }
  return store
})

/** The `ConfigStore` implementations shipped here, and the key a SQLite or Durable Object store files a target under (`keyOf`). */
export class ConfigStores {
  static readonly file = makeFileConfigStore
  static readonly fileLayer = (options: FileConfigStoreOptions) => Layer.effect(ConfigStore, makeFileConfigStore(options))
  static readonly memory = makeMemoryConfigStore
  static readonly memoryLayer = (initial: ReadonlyArray<readonly [ConfigTarget, JsonObject]> = []) => Layer.effect(ConfigStore, makeMemoryConfigStore(initial))
  static readonly keyOf = keyOf
  /** The key prefix every profile of the home (`null`) or a project shares. */
  static readonly profilePrefix = profilePrefix
}
