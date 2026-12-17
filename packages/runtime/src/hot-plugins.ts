import { Host } from '@notrecode/host'
import { importClosure, makeModuleGraph, watchTree, type ModuleGraph } from '@notrecode/plugin-host'
import { hotSinceVariable } from '@notrecode/runtime-contracts/serve-restart'
import { Clock, Config, Deferred, Effect, FileSystem, Option, Path, Record, Ref, Schema, Scope, Semaphore, Stream } from 'effect'
import * as Digest from 'effect/crypto/Digest'
import { reloadBuiltinLoad } from './builtin.ts'
import { distributedBuiltinIds, distributionEntryFiles } from './distribution-entries.ts'
import { type PluginPackageName, pluginLoaders, reloadPlugin } from './plugin-loaders.gen.ts'

/**
 * `notre serve --hot` (plans/work/true-hmr.md S2): a built-in plugin's server source edited in a checkout reloads in the
 * running process, make-before-break like a plugin file (architecture rule 6).
 *
 * A built-in's code comes from `loadPlugin(<package>)`, a native `import()` Node caches for the life of the process. Here
 * every built-in package's `src/` is watched; a save imports that package's entry afresh through Vite's module runner,
 * with every bare import left to Node (`externalPackages`), so the new module shares the server's kernel, Effect and other
 * packages and re-reads only the package's own files. Each plugin it makes is stamped `<version>+hot.<content hash>`, so a
 * generation names the code it runs and a durable run pinned on the old one keeps it. Then the configuration is applied
 * again (`apply`): every built-in is re-resolved, now through the fresh module, and the kernel swaps with `strict`, so an
 * edit whose setup fails keeps the generation that serves and is reported in `notre health list` with the file to fix.
 *
 * Only a checkout has sources to watch: a package whose entry is not a `.ts` file (a bundle) is skipped, and a bundle
 * with none answers nothing.
 */

export interface HotBuiltinsOptions {
  /** Re-resolves every built-in and swaps the kernel with `strict`; fails when the next generation was not built. */
  readonly apply: Effect.Effect<unknown, { readonly message: string }>
  /** Where Vite keeps each package's transform cache; never inside a source directory. */
  readonly cacheDir: string
  /** Called once per save with what happened, for the server's own output. */
  readonly report: (line: string) => Effect.Effect<void>
  /** Records a kept-out edit (and its recovery) where `notre health list` shows it; the runtime passes `health.report`'s. */
  readonly reportHealth: (input: {
    readonly source: string
    readonly problem: string
    readonly hint: string
    readonly error?: string
    readonly status?: 'recovered'
  }) => Effect.Effect<void>
  /**
   * A save that no plugin reload can serve: the kernel, the runtime, the CLI or another core package's source, or the
   * lockfile (a dependency bump). `notre serve` passes its make-before-break takeover (`serve.restart`): a successor on the
   * new code takes the port over, the open pages reconnect, and a successor that dies hands it back. Absent: reported only.
   */
  readonly onCoreEdit?: ((file: string) => Effect.Effect<string, { readonly message: string }>) | undefined
  /** Emits when a successor `onCoreEdit` started died and this server serves on: it watches core saves again. */
  readonly servingAgain?: Stream.Stream<void> | undefined
  /**
   * How many megabytes this server's JS heap may hold over its baseline, through `heapWindow` settled reloads in a row,
   * before it hands the address to a fresh one on the same code (`onCoreEdit`). The heap is what a reload can leak: post-GC
   * heap stays flat across saves on the real path (research/hmr-memory-2026-12-08.md §4) while RSS swings by
   * hundreds of MB with no trend. The baseline is the lowest heap of the `heapWindow` reloads after the first one (which
   * builds the module graph and its transform cache), and the lowest of the last `heapWindow` is what counts, so one
   * reload caught before a GC never trips it. Default 64; 0 turns it off. `NOTRECODE_HOT_MEMORY_BOUND_MB` overrides it.
   */
  readonly memoryBoundMb?: number | undefined
  /** The RSS (MB) past which a reload hands the server over whatever its heap does. Default 2048; 0 turns it off. `NOTRECODE_HOT_RSS_CEILING_MB` overrides it. */
  readonly rssCeilingMb?: number | undefined
}

/** How many settled reloads in a row the heap must stay past its bound: one sample caught before a GC never counts. */
const heapWindow = 3

const megabytes = (bytes: number) => Math.round(bytes / 1_048_576)

/** A non-negative number of megabytes from the option, else the variable, else `fallback`. */
const megabytesSetting = Effect.fn('hot megabytes setting read')(function* (option: number | undefined, variable: string, fallback: number) {
  const configured = option ?? Option.getOrUndefined(yield* Config.option(Config.Number(variable)).pipe(Effect.orElseSucceed(() => Option.none<number>())))

  return configured !== undefined && Number.isFinite(configured) && configured >= 0 ? configured : fallback
})

/**
 * A built-in package `--hot` reloads: one the runtime loads through `loadPlugin` (`loader`, its root module), or one that
 * carries its own built-in entry (`entry`, its `./builtin` module, whose `load` imports the plugin by relative path, so
 * the fresh entry reaches the fresh plugin through the same module graph).
 */
type HotPackage = {
  readonly name: string
  /** The module imported afresh on a save. */
  readonly entry: string
  readonly root: string
  readonly source: string
} & ({ readonly kind: 'loader'; readonly loader: PluginPackageName } | { readonly kind: 'entry' })

/* oxlint-disable antislop/no-unknown-parameters, antislop/no-unknown-returns, antislop/no-known-value-widening, antislop/no-unsafe-dictionary-type --
   this block is the boundary of a module imported at runtime by path: its exports have no static type. Each value is
   narrowed by the guards here before it is used, and anything they do not recognise is passed through untouched. */

/** A built-in entry as a package declares it: its id and the load the runtime calls (`builtin.ts`). */
const isBuiltinEntry = (value: unknown): value is { readonly id: string; readonly load: (config: never) => Promise<unknown> } =>
  typeof value === 'object' && value !== null && 'id' in value && typeof value.id === 'string' && 'load' in value && typeof value.load === 'function'

const isPluginLike = (value: unknown): value is { readonly id: string; readonly version: string } =>
  typeof value === 'object' &&
  value !== null &&
  'id' in value &&
  typeof value.id === 'string' &&
  'version' in value &&
  typeof value.version === 'string' &&
  'setup' in value &&
  Effect.isEffect(value.setup)

/** A plugin, a list of plugins or a promise of either, each plugin stamped; anything else as it is. */
const stampResult = (value: unknown, stamp: string): unknown => {
  if (isPluginLike(value)) return { ...value, version: `${value.version}+hot.${stamp}` }
  if (Array.isArray(value)) return value.map(each => stampResult(each, stamp))
  if (value instanceof Promise) return value.then(each => stampResult(each, stamp))
  return value
}

/** An arrow function: callable, and no `prototype` of its own, so neither a class nor a constructor. */
const isArrow = (value: unknown): value is (...args: ReadonlyArray<unknown>) => unknown => typeof value === 'function' && !Object.hasOwn(value, 'prototype')

/**
 * The module with each plugin it exports, and each plugin its factories make, stamped with the package's content hash.
 * Only arrow functions are wrapped (they have no `prototype`): a class or a `function` keeps its identity, so `new` and
 * `instanceof` on what the module exports still work.
 */
const stampModule = (module: Record.ReadonlyRecord<string, unknown>, stamp: string): Record.ReadonlyRecord<string, unknown> =>
  Record.map(module, value => (isArrow(value) ? (...args: ReadonlyArray<unknown>) => stampResult(value(...args), stamp) : stampResult(value, stamp)))

/* oxlint-enable antislop/no-unknown-parameters, antislop/no-unknown-returns, antislop/no-known-value-widening, antislop/no-unsafe-dictionary-type */

const isSourceFile = (file: string) => /\.(?:ts|tsx|mts)$/u.test(file) && !/\.test\.tsx?$/u.test(file) && !file.split('/').some(part => part.startsWith('.'))

/** Every built-in package this process imports from a checkout: its entry is a `.ts` file under a package with a `src/`. */
const hotPackages = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const found: Array<HotPackage> = []
  const resolveLoader = (specifier: string) =>
    Effect.try(() => import.meta.resolve(specifier)).pipe(
      Effect.option,
      Effect.flatMap(resolved =>
        Option.isNone(resolved) || !resolved.value.startsWith('file:')
          ? Effect.succeed(Option.none<string>())
          : path.fromFileUrl(new URL(resolved.value)).pipe(Effect.option),
      ),
    )
  const loaders = yield* Effect.forEach(
    Object.keys(pluginLoaders).filter((key): key is PluginPackageName => key in pluginLoaders),
    name => Effect.map(resolveLoader(name), file => ({ name, file, kind: { kind: 'loader' as const, loader: name } })),
  )
  // A built-in package's entry file comes from the plugin index; a bundle has no checkout to index and watches nothing.
  const indexed = yield* distributionEntryFiles({ home: undefined, ids: distributedBuiltinIds }).pipe(
    Effect.orElseSucceed((): ReadonlyArray<{ readonly package: string; readonly entryPath: string }> => []),
  )
  const entries = indexed.map(row => ({ name: row.package, file: Option.some(row.entryPath), kind: { kind: 'entry' as const } }))
  // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- once per boot, ~100 cheap stats; order is the tables'
  for (const { name, file: entry, kind } of [...loaders, ...entries]) {
    if (Option.isNone(entry) || !entry.value.endsWith('.ts')) continue
    let root = path.dirname(entry.value)
    while (!(yield* fs.exists(path.join(root, 'package.json'))) && path.dirname(root) !== root) root = path.dirname(root)
    const source = path.join(root, 'src')
    // A package both tables name is reloaded through `loadPlugin`, the path its other built-ins take too.
    if (found.some(each => each.root === root)) continue
    if (yield* fs.exists(source)) found.push({ name, entry: entry.value, root, source, ...kind })
  }

  return found
})

/**
 * What a save may touch that only a new process can serve: every package's `src/` that is not a built-in plugin's, the
 * CLI's, and the lockfile beside them. Watched from the checkout this module runs from.
 */
const coreSources = Effect.fn('hot core sources list')(function* (packages: ReadonlyArray<HotPackage>) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* path.fromFileUrl(new URL('../../..', import.meta.url))
  const pluginRoots = new Set(packages.map(hot => hot.root))
  const names = yield* fs.readDirectory(path.join(root, 'packages')).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
  const candidates = [...names.map(name => path.join(root, 'packages', name)), path.join(root, 'apps', 'cli')].filter(each => !pluginRoots.has(each))
  const sources = yield* Effect.filter(
    candidates.map(each => path.join(each, 'src')),
    directory => fs.exists(directory).pipe(Effect.orElseSucceed(() => false)),
  )
  const watched: Array<{ readonly directory: string; readonly recursive: boolean; readonly matches: (file: string) => boolean }> = sources.map(directory => ({
    directory,
    recursive: true,
    matches: file => isSourceFile(path.relative(directory, file)),
  }))
  if (yield* fs.exists(path.join(root, 'pnpm-lock.yaml')).pipe(Effect.orElseSucceed(() => false)))
    watched.push({ directory: root, recursive: false, matches: file => path.basename(file) === 'pnpm-lock.yaml' })

  return { root, watched }
})

/** What a handover started from: when, and every core file then (unknown to a successor its predecessor left none for). */
type Baseline = { readonly since: number; readonly paths: ReadonlyArray<string> | undefined }

/** The core files a handing-over server saw, left in the home for its successor. */
const HandedOverPaths = Schema.fromJsonString(Schema.Struct({ paths: Schema.Array(Schema.String) }))

export const watchHotBuiltins = (options: HotBuiltinsOptions) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const digest = yield* Digest.Digest
    const packages = yield* hotPackages
    if (packages.length === 0) return yield* options.report('hot: no built-in plugin sources to watch (a bundle has none); edits need notre serve --restart')
    const graphs = yield* Ref.make(new Map<string, ModuleGraph>())
    /** The packages whose last save was kept out, with the problem their health entry is keyed on. */
    const failing = yield* Ref.make(new Map<string, string>())
    const scope = yield* Effect.scope

    const graphOf = (hot: HotPackage) =>
      Effect.gen(function* () {
        const known = (yield* Ref.get(graphs)).get(hot.name)
        if (known !== undefined) return known
        const graph = yield* Scope.provide(
          makeModuleGraph({ root: hot.root, cacheDir: path.join(options.cacheDir, hot.name.replace(/[@/]/gu, '_')), externalPackages: true }),
          scope,
        )
        yield* Ref.update(graphs, all => new Map(all).set(hot.name, graph))

        return graph
      })

    /**
     * The package's server code: its entry and every file it imports by relative path, with their content address. A
     * view under `src/ui/` the server never imports is the web build's to rebuild (`apps/cli/src/hot-web.ts`), not a
     * reason for a new generation.
     */
    const closureOf = (hot: HotPackage) =>
      importClosure({
        entry: hot.entry,
        read: file => fs.readFileString(file),
        hash: text => digest.digestHex(Digest.sha256, new TextEncoder().encode(text)),
      })

    /** The files of `hot` a save touched, for the hint: the ones a person fixes. */
    const filesOf = (hot: HotPackage, files: ReadonlyArray<string>) => {
      const own = files.filter(file => file.startsWith(`${path.relative(path.dirname(path.dirname(hot.root)), hot.root)}${path.sep}`))
      return own.length === 0 ? files : own
    }

    /** One package kept out: its own health entry (`hot:<package>`), so another package's next save never answers it. */
    const kept = (hot: HotPackage, files: ReadonlyArray<string>, reason: string) =>
      Effect.gen(function* () {
        const problem = `the edit to ${hot.name} was not loaded and the previous version keeps serving: ${reason}`
        yield* options.report(`hot: ${problem}`)
        const previous = (yield* Ref.get(failing)).get(hot.name)
        // A new problem replaces the old entry: the old one is answered, so health lists what is wrong now only.
        if (previous !== undefined && previous !== problem)
          yield* options.reportHealth({ source: `hot:${hot.name}`, problem: previous, hint: 'A later save changed the problem.', status: 'recovered' })
        yield* Ref.update(failing, all => new Map(all).set(hot.name, problem))
        yield* options.reportHealth({
          source: `hot:${hot.name}`,
          problem,
          hint: `Fix ${filesOf(hot, files).join(', ')} and save it again: the next save that loads replaces the version serving now.`,
          error: reason,
        })
      })

    /** A package that loaded: its health entry, if a save of it was kept out before, is answered. */
    const loaded = (hot: HotPackage) =>
      Effect.gen(function* () {
        const problem = (yield* Ref.get(failing)).get(hot.name)
        if (problem === undefined) return
        yield* Ref.update(failing, all => new Map([...all].filter(([each]) => each !== hot.name)))
        yield* options.reportHealth({ source: `hot:${hot.name}`, problem, hint: 'A later save loaded.', status: 'recovered' })
      })

    const restoreLoader = (name: PluginPackageName, previous: ReturnType<typeof reloadPlugin>) => () => void reloadPlugin(name, previous)
    const restoreEntry = (id: string, previous: ReturnType<typeof reloadBuiltinLoad>) => () => void reloadBuiltinLoad(id, previous)

    /** The package's entry imported afresh and stamped; a module that does not even evaluate fails here, before any swap. */
    const prepare = (hot: HotPackage) =>
      Effect.gen(function* () {
        const graph = yield* graphOf(hot)
        yield* graph.invalidate
        const stamp = (yield* closureOf(hot)).hash.slice(0, 12)
        const module = yield* graph.import(hot.entry)
        if (hot.kind === 'loader') {
          const fresh = stampModule(module, stamp)
          // SAFETY: the module is this package's own entry, imported from the same file `loadPlugin` names; only its plugins'
          // versions differ, which no caller reads through the module's type.
          return {
            hot,
            stamp,
            install: () =>
              restoreLoader(
                hot.loader,
                reloadPlugin(hot.loader, () => Promise.resolve(fresh as never)),
              ),
          }
        }
        // A package may carry several entries (processes and its supervisor): each reloads under its own id.
        const declared = Object.values(module).filter(isBuiltinEntry)
        if (declared.length === 0) return yield* Effect.fail(`${hot.entry} exports no built-in entry (an object with an id and a load)`)

        const install = () => {
          const restores = declared.map(entry => {
            const load = (config: never) => Promise.resolve(stampResult(entry.load(config), stamp))
            // SAFETY: the stamped load answers what the entry's own load answers, plugins with a longer version.
            return restoreEntry(entry.id, reloadBuiltinLoad(entry.id, load as never))
          })
          return () => restores.forEach(restore => restore())
        }
        return { hot, stamp, install }
      }).pipe(Effect.mapError(error => (error instanceof Error ? error.message : String(error))))

    type Prepared = Effect.Success<ReturnType<typeof prepare>>

    const host = yield* Host
    const memoryBoundMb = yield* megabytesSetting(options.memoryBoundMb, 'NOTRECODE_HOT_MEMORY_BOUND_MB', 64)
    const rssCeilingMb = yield* megabytesSetting(options.rssCeilingMb, 'NOTRECODE_HOT_RSS_CEILING_MB', 2048)
    /** The heap after each settled reload but the first, the last `heapWindow` of them; and the baseline (`memoryBoundMb`). */
    const heapSamples = yield* Ref.make<{ readonly reloads: number; readonly recent: ReadonlyArray<number>; readonly baseline: number | undefined }>({
      reloads: 0,
      recent: [],
      baseline: undefined,
    })
    const memoryHandedOver = yield* Ref.make(false)

    /** Why this server should hand over now, or nothing: its RSS past the ceiling, or its heap held past its bound. */
    const memoryVerdict = Effect.gen(function* () {
      const usage = yield* host.memory
      if (rssCeilingMb > 0 && megabytes(usage.rss) >= rssCeilingMb)
        return Option.some(`this server grew to ${megabytes(usage.rss)} MB of RSS (ceiling ${rssCeilingMb} MB)`)
      if (memoryBoundMb === 0) return Option.none<string>()
      const samples = yield* Ref.updateAndGet(heapSamples, previous => {
        const reloads = previous.reloads + 1
        // The first reload builds the module graph and its transform cache: not a leak.
        if (reloads === 1) return { ...previous, reloads }
        const recent = [...previous.recent, usage.heapUsed].slice(-heapWindow)
        const full = recent.length === heapWindow
        return { reloads, recent, baseline: previous.baseline ?? (full ? Math.min(...recent) : undefined) }
      })

      if (samples.baseline === undefined || samples.recent.length < heapWindow) return Option.none<string>()
      const grewMb = megabytes(Math.min(...samples.recent) - samples.baseline)
      if (grewMb < memoryBoundMb) return Option.none<string>()
      return Option.some(
        `this server's heap grew ${grewMb} MB over its ${megabytes(samples.baseline)} MB baseline and stayed there for ${heapWindow} reloads (bound +${memoryBoundMb} MB)`,
      )
    })

    /**
     * Hands the address to a fresh server on the same code once this one leaks past its bound. Node never unloads an ES
     * module, so what a reload leaves stays; a successor starts clean and the open pages reconnect (the S5 handoff),
     * keeping what they show.
     */
    const checkMemory = Effect.gen(function* () {
      if (options.onCoreEdit === undefined) return
      if (yield* Ref.get(memoryHandedOver)) return
      const verdict = yield* memoryVerdict
      if (Option.isNone(verdict)) return
      yield* Ref.set(memoryHandedOver, true)
      yield* options.report(`hot: ${verdict.value}; handing it over to a fresh one on the same code`)
      const outcome = yield* Effect.result(options.onCoreEdit('the memory bound'))
      if (outcome._tag === 'Success') return yield* options.report(`hot: ${outcome.success}`)
      yield* Ref.set(memoryHandedOver, false)
      yield* options.report(`hot: the server was not handed over (${outcome.failure.message}); it keeps serving the code it booted with`)
    })

    /** Serves `ready` in one generation, or fails with the apply's reason and leaves `loadPlugin` as it was. */
    const swap = (ready: ReadonlyArray<Prepared>) =>
      Effect.gen(function* () {
        const restores = ready.map(each => each.install())
        const applied = yield* Effect.result(options.apply)
        if (applied._tag === 'Success') return true
        // The generation that serves still runs the modules it was built from; the next apply (a config edit) must too.
        for (const restore of restores) restore()
        return yield* Effect.fail(applied.failure.message)
      })

    /**
     * One save's packages: those that import are swapped together (one generation); when that generation is rejected,
     * each is tried alone, so a good edit is served even when another package saved with it is broken, and only the
     * broken ones are kept out, each under its own health entry.
     */
    const reload = (changed: ReadonlyArray<HotPackage>, files: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        const started = yield* Clock.currentTimeMillis
        const attempts = yield* Effect.forEach(changed, hot => Effect.result(prepare(hot)))
        const ready: Array<Prepared> = []
        for (const [index, attempt] of attempts.entries()) {
          const hot = changed[index]
          if (hot === undefined) continue
          if (attempt._tag === 'Success') ready.push(attempt.success)
          else yield* kept(hot, files, attempt.failure)
        }
        if (ready.length === 0) return
        const together = yield* Effect.result(swap(ready))
        const served: Array<Prepared> = []
        if (together._tag === 'Success') served.push(...ready)
        else if (ready.length === 1 && ready[0] !== undefined) yield* kept(ready[0].hot, files, together.failure)
        else
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each try swaps the kernel; one at a time
          for (const each of ready) {
            const alone = yield* Effect.result(swap([each]))
            if (alone._tag === 'Success') served.push(each)
            else yield* kept(each.hot, files, alone.failure)
          }
        if (served.length === 0) return
        const took = (yield* Clock.currentTimeMillis) - started
        yield* options.report(`hot: reloaded ${served.map(each => `${each.hot.name}@hot.${each.stamp}`).join(', ')} in ${took} ms, no restart`)
        yield* Effect.forEach(served, each => loaded(each.hot), { discard: true })
        yield* checkMemory
      })

    /** One reload at a time: a save the watcher hears and one a successor replays never swap the kernel together. */
    const reloading = yield* Semaphore.make(1)
    /**
     * The saves of one batch: only a package whose server code changed reloads; a file it does not import (a view, a
     * fixture) leaves it be.
     */
    const serveSaves = (batch: ReadonlyArray<{ readonly hot: HotPackage; readonly file: string }>) =>
      Effect.gen(function* () {
        const touched = [...new Set(batch.map(event => event.hot))]
        const changed = yield* Effect.filter(touched, hot =>
          closureOf(hot).pipe(
            Effect.map(closure => {
              const graph = new Set(closure.files.map(file => path.join(path.dirname(hot.entry), file)))
              return batch.some(event => event.hot === hot && graph.has(event.file))
            }),
            // An entry that cannot be read is an edit in progress: the import reports it.
            Effect.orElseSucceed(() => true),
          ),
        )
        if (changed.length === 0) return
        yield* reload(changed, [
          ...new Set(batch.filter(event => changed.includes(event.hot)).map(event => path.relative(path.dirname(path.dirname(event.hot.root)), event.file))),
        ])
      }).pipe(reloading.withPermit)
    /** Every built-in source file saved at or after `since`. */
    const builtinsSavedSince = Effect.fn('hot builtin changes')(function* (since: number) {
      const saved = yield* Effect.forEach(
        packages,
        hot =>
          fs.readDirectory(hot.source, { recursive: true }).pipe(
            Effect.orElseSucceed((): ReadonlyArray<string> => []),
            Effect.flatMap(names =>
              Effect.filter(
                names.filter(isSourceFile).map(name => path.join(hot.source, name)),
                file =>
                  fs.stat(file).pipe(
                    Effect.map(info => Option.exists(info.mtime, mtime => mtime.getTime() >= since)),
                    Effect.orElseSucceed(() => false),
                  ),
                { concurrency: 16 },
              ),
            ),
            Effect.map(files => files.map(file => ({ hot, file }))),
          ),
        { concurrency: 8 },
      )

      return saved.flat()
    })

    const cores = yield* coreSources(packages)
    // Every watcher is installed before this returns, so a save made once the server answers is never missed.
    const ready = yield* Deferred.make<void>()
    let installed = 0
    const onReady = () => {
      installed += 1
      if (installed === packages.length + cores.watched.length) Deferred.doneUnsafe(ready, Effect.void)
    }
    /** Every core file there is now. */
    const listCore = Effect.map(
      Effect.forEach(cores.watched, core =>
        fs.readDirectory(core.directory, { recursive: core.recursive }).pipe(
          Effect.map(names => names.map(name => path.join(core.directory, name)).filter(core.matches)),
          Effect.orElseSucceed((): ReadonlyArray<string> => []),
        ),
      ),
      lists => lists.flat(),
    )
    /** Where a handing-over server leaves the core files it saw, for its successor to compare against (`HandedOverPaths`). */
    const handedOverPaths = path.join(options.cacheDir, 'core-paths.json')
    /** Set once a core edit handed the server over: this process drains now, and its successor watches the next save. */
    const handedOver = yield* Ref.make(false)
    /** What the last handover started from: when, and every core file then. */
    const baseline = yield* Ref.make<Baseline | undefined>(undefined)
    const handOver = (file: string) =>
      Effect.gen(function* () {
        if (options.onCoreEdit === undefined) return yield* options.report(`hot: ${file} is core code; it applies after notre serve --restart`)
        if (yield* Ref.getAndSet(handedOver, true)) return
        const since = yield* Clock.currentTimeMillis
        const paths = yield* listCore
        yield* Ref.set(baseline, { since, paths })
        yield* fs
          .makeDirectory(options.cacheDir, { recursive: true })
          .pipe(Effect.andThen(fs.writeFileString(handedOverPaths, Schema.encodeSync(HandedOverPaths)({ paths }))), Effect.ignore)
        yield* options.report(`hot: ${file} is core code; handing this server over to one on the new code`)
        const outcome = yield* Effect.result(options.onCoreEdit(file))
        if (outcome._tag === 'Success') return yield* options.report(`hot: ${outcome.success}`)
        yield* Ref.set(handedOver, false)
        yield* options.report(`hot: the server was not handed over (${outcome.failure.message}); it keeps serving the code it booted with`)
      })
    /**
     * The first core file changed since `from`: one of its paths gone, or one saved at or after its time. A save a
     * handing-over server ignored and its successor was not yet watching (or a successor that died never served) is still
     * served, by one more takeover.
     */
    const changedSince = Effect.fn('hot core changes')(function* (from: Baseline) {
      const listed = yield* listCore
      const present = new Set(listed)
      const gone = from.paths?.find(file => !present.has(file))
      if (gone !== undefined) return Option.some(gone)
      const saved = yield* Effect.filter(
        listed,
        file =>
          fs.stat(file).pipe(
            Effect.map(info => Option.exists(info.mtime, mtime => mtime.getTime() >= from.since)),
            Effect.orElseSucceed(() => false),
          ),
        { concurrency: 16 },
      )

      return Option.fromNullishOr(saved[0])
    })
    const replay = (from: Baseline) =>
      changedSince(from).pipe(Effect.flatMap(Option.match({ onNone: () => Effect.void, onSome: file => handOver(path.relative(cores.root, file)) })))
    // A successor that died (or was rolled back) leaves this server serving: it watches core saves again, serves the ones it
    // ignored meanwhile, and its memory bound holds again (the next reload past it hands over once more).
    if (options.servingAgain !== undefined)
      yield* options.servingAgain.pipe(
        Stream.runForEach(() =>
          Effect.gen(function* () {
            const from = yield* Ref.get(baseline)
            yield* Ref.set(handedOver, false)
            yield* Ref.set(memoryHandedOver, false)
            yield* options.report('hot: the next server did not take over; this one serves on and hands over on the next core save')
            if (from !== undefined) yield* replay(from)
          }),
        ),
        Effect.forkScoped,
      )
    yield* Stream.mergeAll(
      cores.watched.map(core =>
        watchTree({ root: core.directory, recursive: core.recursive, onReady }).pipe(
          Stream.map(event => (path.isAbsolute(event.path) ? event.path : path.join(core.directory, event.path))),
          Stream.filter(core.matches),
          Stream.catch(error =>
            Stream.fromEffect(options.report(`hot: ${core.directory} is not watched (${error.message}); its edits need notre serve --restart`)).pipe(
              Stream.tap(() => Effect.sync(onReady)),
              Stream.drain,
            ),
          ),
        ),
      ),
      { concurrency: 'unbounded' },
    ).pipe(
      Stream.groupedWithin(1_000, '300 millis'),
      Stream.runForEach(batch => handOver(path.relative(cores.root, batch[0] ?? cores.root))),
      Effect.forkScoped,
    )
    yield* Stream.mergeAll(
      packages.map(hot =>
        watchTree({ root: hot.source, recursive: true, onReady }).pipe(
          Stream.map(event => ({ hot, file: path.isAbsolute(event.path) ? event.path : path.join(hot.source, event.path) })),
          Stream.filter(event => isSourceFile(path.relative(hot.source, event.file))),
          // A package whose directory cannot be watched is left out and said so; the others keep reloading.
          Stream.catch(error =>
            Stream.fromEffect(options.report(`hot: ${hot.name} is not watched (${error.message}); its edits need notre serve --restart`)).pipe(
              Stream.tap(() => Effect.sync(onReady)),
              Stream.drain,
            ),
          ),
        ),
      ),
      { concurrency: 'unbounded' },
    ).pipe(
      // One editor save fires several events, and a formatter rewrites several files: one reload for all of them.
      Stream.groupedWithin(1_000, '100 millis'),
      Stream.runForEach(serveSaves),
      Effect.forkScoped,
    )
    yield* Deferred.await(ready).pipe(Effect.timeoutOption('30 seconds'))
    yield* options.report(`hot: watching the sources of ${packages.length} built-in plugin packages and ${cores.watched.length} core places`)
    // A takeover's successor: a save made since it started may have reached neither server (R4, B5). A core save hands
    // over once more (that server imports every built-in afresh); a built-in saved after this one imported it reloads here.
    const since = yield* Config.option(Config.Int(hotSinceVariable)).pipe(Effect.orElseSucceed(() => Option.none<number>()))
    if (Option.isSome(since)) {
      const left = yield* fs.readFileString(handedOverPaths).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(HandedOverPaths)),
        Effect.map(record => record.paths),
        Effect.option,
      )
      yield* Effect.gen(function* () {
        yield* replay({ since: since.value, paths: Option.getOrUndefined(left) })
        if (yield* Ref.get(handedOver)) return
        yield* Effect.flatMap(builtinsSavedSince(since.value), serveSaves)
      }).pipe(Effect.forkScoped)
    }
  }).pipe(Effect.provide(Digest.layerWebCrypto))
