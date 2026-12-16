import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Effect, FileSystem, Option, Schema, Stdio } from 'effect'
import { ConflictResolver } from './resolve-conflict.ts'

/**
 * The `jj resolve --tool` entry point: `node tooling/land-line/merge-tool.ts <base> <main> <line> <output> <path>`, the
 * `$base $left $right $output $path` jj passes. On a rebase conflict jj's first side is the destination (main) and the
 * second the rebased line. It keeps this argv and delegates the verdict to [`resolve-conflict.ts`](resolve-conflict.ts),
 * so a person's rebase, intake (`land-line.sh` → [`resolve.sh`](resolve.sh)) and the lander's git rebase agree.
 *
 * A "take main and regenerate" verdict is resolved here, not refused: the lander reads the written bytes, and it
 * regenerates generated files on a red `regen` check anyway. Only a real conflict fails the tool.
 */
class NotResolvable extends Schema.TaggedError<NotResolvable>()('NotResolvable', { message: Schema.String, hint: Schema.String }) {}

/** The path's merge primitive, as the two cases this tool shipped with: the flat stamps file and plans/docs Markdown. */
const resolverFor = (
  path: string,
): Option.Option<(sides: { readonly base: string; readonly main: string; readonly line: string }) => Option.Option<string>> => {
  if (path === ConflictResolver.stampsPath) return Option.some(ConflictResolver.mergeStamps)
  if (/^(plans|docs|research)\/.+\.md$/.test(path)) return Option.some(ConflictResolver.unionAdditions)
  return Option.none()
}

export class MergeTool {
  static readonly unionAdditions = ConflictResolver.unionAdditions
  static readonly mergeStamps = ConflictResolver.mergeStamps
  static readonly resolverFor = resolverFor
}

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const args = yield* (yield* Stdio.Stdio).args
  const [basePath, mainPath, linePath, outputPath, path] = args
  if (args.length < 5 || basePath === undefined || mainPath === undefined || linePath === undefined || outputPath === undefined || path === undefined)
    return yield* new NotResolvable({
      message: 'expected <base> <main> <line> <output> <path>',
      hint: 'Run it through land-line.sh, which passes jj resolve --tool its $base $left $right $output $path.',
    })
  const sides = { base: yield* fs.readFileString(basePath), main: yield* fs.readFileString(mainPath), line: yield* fs.readFileString(linePath) }
  const outcome = yield* ConflictResolver.decide({ sides, path, takeMainResolves: true })
  if (outcome.text !== undefined) yield* fs.writeFileString(outputPath, outcome.text)
  if (outcome.code !== 0)
    return yield* new NotResolvable({
      message: outcome.lines.join(' | '),
      hint: 'Resolve it by hand on the line, then land again: resolve-conflict.ts names the keys or the region.',
    })
})

if (import.meta.main) program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
