import { GeneratedPaths } from '@notrecode/runtime-contracts/generated-paths'
import { Effect, Option, Schema } from 'effect'
import type { Jj } from './jj.ts'

/** One revision a landed-copy read asks about: its commit id (a prefix is enough) and its first description line. */
export interface LandedCopyCandidate {
  readonly commitId: string
  readonly subject: string
}

/** One file a revision changed, as jj records it: both rename endpoints and the object ids before and after. */
const ChangedFile = Schema.Struct({
  path: Schema.String,
  source: Schema.String,
  target: Schema.String,
  sourcePath: Schema.String,
})
type ChangedFile = typeof ChangedFile.Type
const ChangedFiles = Schema.fromJsonString(Schema.Array(ChangedFile))
const decodeChangedFiles = Schema.decodeUnknownOption(ChangedFiles)

const jjEscapedQuote = String.fromCharCode(92, 34)
const diffTemplate =
  String.raw`"[" ++ self.diff().files().map(|f| "{§path§:" ++ json(f.path()) ++ ",§source§:§" ++ f.source().normal_value() ++ "§,§target§:§" ++ f.target().normal_value() ++ "§,§sourcePath§:" ++ json(if(f.status() == "renamed" || f.status() == "copied", f.source().path(), "")) ++ "}").join(",") ++ "]"`.replaceAll(
    '§',
    jjEscapedQuote,
  )

const filesOf = (diff: string): ReadonlyArray<ChangedFile> => Option.match(decodeChangedFiles(diff), { onNone: () => [], onSome: files => files })

interface LogRow {
  readonly commitId: string
  readonly subject: string
  readonly diff: string
  readonly files: ReadonlyArray<ChangedFile>
}

const logRows = (output: string): ReadonlyArray<LogRow> =>
  output
    .split('\n')
    .filter(line => line.length > 0)
    .map(line => {
      const fields = line.split('\t')
      const diff = fields.at(-1) ?? ''
      return {
        commitId: fields[0] ?? '',
        subject: fields.slice(1, -1).join('\t').trim(),
        diff,
        files: filesOf(diff),
      }
    })

/** A repository-relative path as a jj fileset naming exactly that file, whatever characters it holds. */
const exactFile = (file: string) => `root-file:${JSON.stringify(file)}`

/** The paths a candidate changed in its own source, with a rename's two endpoints, ignoring generated and derived paths. */
const sourcePathsOf = (files: ReadonlyArray<ChangedFile>): ReadonlyArray<string> => {
  const paths = new Set<string>()
  for (const file of files) {
    if (!GeneratedPaths.isGeneratedPath(file.path)) paths.add(file.path)
    if (file.sourcePath !== '' && !GeneratedPaths.isGeneratedPath(file.sourcePath)) paths.add(file.sourcePath)
  }
  return [...paths]
}

/** The candidate's change on `paths`, compared per path by the blobs before and after. */
const changeOnPaths = (files: ReadonlyArray<ChangedFile>, paths: ReadonlySet<string>): string =>
  files
    .filter(file => paths.has(file.path) || (file.sourcePath !== '' && paths.has(file.sourcePath)))
    .map(file => `${file.sourcePath}>${file.path}:${file.source}>${file.target}`)
    .sort()
    .join('\n')

/**
 * The rule Land's count and the History view's Hide landed share: a revision is a copy `base` already holds when a
 * revision of `::base` carries its first description line and the same change on every source path the candidate
 * changed. A rename keeps both endpoints and a deletion its path; generated and derived paths (regenerated files,
 * evidence, captures, screenshots, size budgets) are ignored, and so are paths only the copy changed (a folded
 * regeneration or a copy-only edit). A generated-only candidate requires the whole change to match, never an empty
 * source-path set. A title alone never counts: work that only shares a title stays to land. Commit ids name content, so
 * each interdiff is read once per process.
 */
export const makeLandedCopies = (jj: Jj) => {
  const sameChange = new Map<string, boolean>()

  const interdiffEmpty = (input: { readonly cwd: string; readonly copy: string; readonly candidate: string; readonly paths: ReadonlyArray<string> }) => {
    const key = `${input.copy}>${input.candidate}\t${input.paths.join('\0')}`
    const known = sameChange.get(key)
    if (known !== undefined) return Effect.succeed(known)
    return jj
      .text(['interdiff', '--summary', '--from', input.copy, '--to', input.candidate, ...input.paths.map(exactFile)], {
        cwd: input.cwd,
        ignoreWorkingCopy: true,
      })
      .pipe(
        Effect.map(output => output.length === 0),
        Effect.orElseSucceed(() => false),
        Effect.tap(same => Effect.sync(() => sameChange.set(key, same))),
      )
  }

  /** The commit ids, as given, of the `candidates` that `base` holds as copies. */
  return Effect.fn('jj landed copies')(function* (options: {
    readonly cwd: string
    readonly base: string
    readonly candidates: ReadonlyArray<LandedCopyCandidate>
  }) {
    const candidates = options.candidates.filter(candidate => candidate.subject.trim() !== '')
    if (candidates.length === 0) return new Set<string>()
    const run = { cwd: options.cwd, ignoreWorkingCopy: true }
    const subjects = [...new Set(candidates.map(candidate => candidate.subject.trim()))]
    const onBase = `::(${options.base}) & (${subjects.map(subject => `subject(exact:${JSON.stringify(subject)})`).join(' | ')})`
    const copies = new Map<string, Array<LogRow>>()
    for (const row of logRows(
      yield* jj.text(
        ['log', '--no-graph', '-r', onBase, '-T', String.raw`commit_id ++ "\t" ++ description.first_line() ++ "\t" ++ ${diffTemplate} ++ "\n"`],
        run,
      ),
    ))
      copies.set(row.subject, [...(copies.get(row.subject) ?? []), row])
    const titled = candidates.filter(candidate => copies.has(candidate.subject.trim()))
    if (titled.length === 0) return new Set<string>()
    const candidateRows = logRows(
      yield* jj.text(
        ['log', '--no-graph', '-r', titled.map(candidate => candidate.commitId).join(' | '), '-T', String.raw`commit_id ++ "\t" ++ ${diffTemplate} ++ "\n"`],
        run,
      ),
    )
    const rowOf = (commitId: string): LogRow | undefined => candidateRows.find(row => row.commitId.startsWith(commitId))

    const landed = yield* Effect.forEach(
      titled,
      candidate =>
        Effect.gen(function* () {
          const row = rowOf(candidate.commitId)
          const candidateDiff = row?.diff ?? ''
          const candidateFiles = row?.files ?? []
          const sourcePaths = sourcePathsOf(candidateFiles)
          const sourceSet = new Set(sourcePaths)
          const matching = copies.get(candidate.subject.trim()) ?? []
          if (matching.some(copy => copy.diff === candidateDiff)) return true
          if (sourcePaths.length > 0) {
            const candidateChange = changeOnPaths(candidateFiles, sourceSet)
            if (matching.some(copy => changeOnPaths(copy.files, sourceSet) === candidateChange)) return true
          }
          const same = yield* Effect.forEach(matching, copy =>
            interdiffEmpty({ cwd: options.cwd, copy: copy.commitId, candidate: candidate.commitId, paths: sourcePaths }),
          )

          return same.includes(true)
        }),
      { concurrency: 4 },
    )

    return new Set(titled.flatMap((candidate, index) => (landed[index] === true ? [candidate.commitId] : [])))
  })
}
