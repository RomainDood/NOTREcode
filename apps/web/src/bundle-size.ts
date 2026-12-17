import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import { Console, Effect } from 'effect'
import { type BuiltChunk, type BuiltFile, buildWeb } from './build.ts'

/**
 * Gzip budgets for what a phone downloads before the page runs (README, "Bundle budgets"); a view that needs more is a
 * lazy child, not a raised number. To raise one: measure with `node apps/web/src/bundle-size.ts`, try lazy loading and
 * trimming first, then raise with the measured before/after numbers and the reason in the change description.
 */
export const webBudgets = { entryGzipBytes: 87_800, initialGzipBytes: 396_800 } as const

/** The gzip size a server sends, with the platform's `CompressionStream` (browsers and Node alike). */
const gzipBytes = (text: string) =>
  Effect.promise(() => new Response(new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer()).pipe(
    Effect.map(buffer => buffer.byteLength),
  )

export interface ChunkSize {
  readonly fileName: string
  readonly bytes: number
  readonly gzipBytes: number
  readonly isEntry: boolean
  readonly isDynamicEntry: boolean
  /** Loaded with the page: the entry or a chunk it imports statically. */
  readonly initial: boolean
  readonly modules: BuiltChunk['modules']
}

/** The entry chunks and everything they import statically: what the browser fetches before the first render. */
const initialChunks = (chunks: ReadonlyArray<BuiltChunk>): ReadonlySet<string> => {
  const byName = new Map(chunks.map(chunk => [chunk.fileName, chunk]))
  const seen = new Set<string>()
  const visit = (name: string): void => {
    if (seen.has(name)) return
    seen.add(name)
    for (const imported of byName.get(name)?.imports ?? []) visit(imported)
  }
  for (const chunk of chunks) if (chunk.isEntry) visit(chunk.fileName)
  return seen
}

/** Sizes every chunk of an in-memory web build, raw and gzipped. */
export const measureBuild = Effect.fn('web bundle measure')(function* (files: ReadonlyArray<BuiltFile>) {
  const built = files.filter((file): file is BuiltChunk => file.kind === 'chunk')
  const initial = initialChunks(built)
  const chunks = yield* Effect.forEach(built, chunk =>
    gzipBytes(chunk.text).pipe(
      Effect.map((gzip): ChunkSize => ({
        fileName: chunk.fileName,
        bytes: chunk.text.length,
        gzipBytes: gzip,
        isEntry: chunk.isEntry,
        isDynamicEntry: chunk.isDynamicEntry,
        initial: initial.has(chunk.fileName),
        modules: chunk.modules,
      })),
    ),
  )

  const sum = (selected: ReadonlyArray<ChunkSize>) => selected.reduce((total, chunk) => total + chunk.gzipBytes, 0)
  return {
    chunks,
    entryGzipBytes: sum(chunks.filter(chunk => chunk.isEntry)),
    initialGzipBytes: sum(chunks.filter(chunk => chunk.initial)),
    totalGzipBytes: sum(chunks),
  }
})

const packageOf = (id: string) =>
  /node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?((?:@[^/]+\/)?[^/]+)/u.exec(id)?.[1] ?? /(?:apps|packages|plugins)\/[^/]+/u.exec(id)?.[0] ?? id

const report = (measured: Effect.Success<ReturnType<typeof measureBuild>>) => {
  const kind = (chunk: ChunkSize) => {
    if (chunk.isEntry) return 'entry'
    if (chunk.initial) return 'initial'
    if (chunk.isDynamicEntry) return 'lazy'
    return 'shared'
  }
  const rows = measured.chunks
    .toSorted((left, right) => right.gzipBytes - left.gzipBytes)
    .map(chunk => `${kind(chunk).padEnd(8)}${String(chunk.bytes).padStart(9)} B ${String(chunk.gzipBytes).padStart(8)} B gz  ${chunk.fileName}`)
  const byPackage = new Map<string, number>()
  const modules = measured.chunks.flatMap(chunk => chunk.modules.map(module => ({ ...module, initial: chunk.initial })))
  for (const module of modules.filter(entry => entry.initial))
    byPackage.set(packageOf(module.id), (byPackage.get(packageOf(module.id)) ?? 0) + module.renderedBytes)
  const largest = modules.toSorted((left, right) => right.renderedBytes - left.renderedBytes).slice(0, 25)
  return [
    ...rows,
    `entry ${measured.entryGzipBytes} B gz (budget ${webBudgets.entryGzipBytes}) · initial ${measured.initialGzipBytes} B gz (budget ${webBudgets.initialGzipBytes}) · all ${measured.totalGzipBytes} B gz`,
    '',
    'Initial chunks by package (rendered bytes, before minification):',
    ...[...byPackage]
      .toSorted((left, right) => right[1] - left[1])
      .slice(0, 20)
      .map(([name, bytes]) => `${String(bytes).padStart(9)}  ${name}`),
    '',
    'Largest modules (rendered bytes, before minification):',
    ...largest.map(
      module =>
        `${String(module.renderedBytes).padStart(9)}  ${module.initial ? 'initial' : 'lazy   '}  ${module.id.replace(/^.*node_modules\//u, '').replace(/^.*?\/(apps|packages|plugins)\//u, '$1/')}`,
    ),
  ].join('\n')
}

if (import.meta.main)
  buildWeb({ write: false }).pipe(
    Effect.flatMap(measureBuild),
    Effect.flatMap(measured => Console.log(report(measured))),
    NodeRuntime.runMain,
  )
