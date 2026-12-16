import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { Audit } from '../rules.ts'

/**
 * Golden rule 3: an operation a plugin defines is exposed on every channel from its one `Tool` entry, or kept off the
 * channels with a declared reason (`Internal` or `View`, plus a per-channel `omit` reason). This guard fails on an
 * operation nobody classifies, on a `Tool` entry for a stream or subscription (tools are unary calls), and on a reason
 * that is missing. It reads the source tree, so it runs without booting a plugin and fails before the fix it guards.
 */

const skip = (name: string) => name === 'node_modules' || name === 'dist' || name === 'coverage' || name === '.turbo' || name.startsWith('.')
const source = (entry: string) => entry.endsWith('.ts') && !entry.endsWith('.d.ts')

interface Candidate {
  readonly root: string
  readonly entry: string
  readonly file: string
}

const sourceFiles = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const repo = path.resolve(import.meta.dirname, '..', '..', '..')
  const walk = (root: string, directory: string, relative: string): Effect.Effect<ReadonlyArray<Candidate>, unknown, FileSystem.FileSystem> =>
    Effect.gen(function* () {
      const names = yield* fs.readDirectory(directory)
      const found: Array<Candidate> = []
      for (const name of names) {
        if (skip(name)) continue
        const file = path.join(directory, name)
        const entry = relative === '' ? name : `${relative}/${name}`
        const info = yield* fs.stat(file)
        if (info.type === 'Directory') found.push(...(yield* walk(root, file, entry)))
        else if (source(entry)) found.push({ root, entry, file })
      }

      return found
    })
  const candidates: Array<Candidate> = []
  for (const root of ['plugins', 'packages', 'apps']) {
    const directory = path.join(repo, root)
    if (!(yield* fs.exists(directory))) continue
    for (const child of yield* fs.readDirectory(directory)) {
      if (skip(child)) continue
      const sourceDirectory = path.join(directory, child, 'src')
      if (yield* fs.exists(sourceDirectory)) candidates.push(...(yield* walk(root, sourceDirectory, `${child}/src`)))
    }
  }
  const read = yield* Effect.forEach(
    candidates,
    candidate => Effect.map(fs.readFileString(candidate.file), text => ({ path: `${candidate.root}/${candidate.entry}`, text })),
    { concurrency: 16 },
  )

  return read.filter(
    file => file.text.includes('defineOperation(') || file.text.includes("'Tool'") || file.text.includes("'Internal'") || file.text.includes("'View'"),
  )
})

describe('every operation reaches every channel or declares why not', () => {
  it.effect(
    'no operation is unclassified, no stream or subscription is a Tool, and every restriction has a reason',
    () =>
      Effect.gen(function* () {
        const files = yield* sourceFiles
        assert.isAbove(files.length, 50, 'the guard read the plugin sources')
        const reports = files.map(file => ({ path: file.path, report: Audit.analyzeFile(file) }))
        const operations = reports.flatMap(({ path, report }) => report.operations.map(operation => ({ operation, path })))
        const byConstName = new Map<string, { readonly id: string; readonly kind: string | undefined }>()
        for (const { operation } of operations)
          if (operation.constName !== undefined && operation.id !== '<dynamic>')
            byConstName.set(operation.constName, { id: operation.id, kind: operation.kind })

        // An operation id kept in a named string constant another module imports (`decisionCallersId`).
        const stringConsts = new Map<string, string>()
        for (const file of files)
          for (const match of file.text.matchAll(/(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*'([^']+)'/g))
            if (match[1] !== undefined && match[2] !== undefined) stringConsts.set(match[1], match[2])
        const entries = reports.flatMap(({ path, report }) => report.exposureEntries.map(entry => ({ entry, path })))
        const idOf = (entry: (typeof entries)[number]['entry']) =>
          entry.id ?? (entry.constName === undefined ? undefined : (byConstName.get(entry.constName)?.id ?? stringConsts.get(entry.constName)))

        const classified = new Set<string>()
        for (const { entry } of entries) {
          const id = idOf(entry)
          if (id !== undefined) classified.add(id)
        }
        // An exposure list built by mapping over the plugin's own operations: the exposeTools call names the const.
        const exposedNames = new Set(reports.flatMap(({ report }) => report.exposedNames))
        for (const { operation } of operations) if (operation.constName !== undefined && exposedNames.has(operation.constName)) classified.add(operation.id)

        const unclassified = operations.filter(({ operation }) => !classified.has(operation.id) && !operation.id.includes('${') && operation.id !== '<dynamic>')
        assert.deepStrictEqual(
          unclassified.map(({ operation, path }) => `${operation.id} (${path}:${operation.line})`),
          [],
          'every operation is a Tool, an Internal or a View with its reason, or a Resource read/watch',
        )

        const nonUnary = entries
          .filter(({ entry }) => entry.tag === 'Tool')
          .flatMap(({ entry, path }) => {
            const id = idOf(entry)
            const operation = operations.find(each => each.operation.id === id)
            const kind = operation?.operation.kind
            return id !== undefined && kind !== undefined && kind !== 'query' && kind !== 'mutation' ? [`${id} (${path}: ${kind})`] : []
          })
        assert.deepStrictEqual(nonUnary, [], 'a stream or subscription is a stream, never a Tool: mark it Internal with its reason')

        const reasonFindings = reports.flatMap(({ path, report }) =>
          report.findings
            .filter(
              finding =>
                (finding.rule === 'internal-reason' || finding.rule === 'omit-reason' || finding.rule === 'omit-channel') && finding.severity === 'error',
            )
            .map(finding => `${path}:${finding.line} ${finding.rule}: ${finding.message}`),
        )
        assert.deepStrictEqual(reasonFindings, [], 'every Internal, View or omitted channel carries the reason a reader can act on')
      }).pipe(Effect.provide(NodeServices.layer)),
    60_000,
  )
})
