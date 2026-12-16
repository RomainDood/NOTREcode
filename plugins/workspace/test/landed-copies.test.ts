import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { makeJj } from '../src/jj.ts'
import { makeLandedCopies } from '../src/landed-copies.ts'

/**
 * The landed-copy rule on real jj repositories: a same-title copy on the base is landed when its change matches the
 * candidate on every source path the candidate touched. Regenerated/derived paths and paths only the copy changed are
 * ignored; a generated-only candidate needs the whole change to match; a different edit on a source path stays to land.
 */
const timeout = 90_000

const scratch = () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-landed-copies-' })
    const jj = yield* makeJj({
      environment: { JJ_CONFIG: '/dev/null', JJ_USER: 'Notrecode Test', JJ_EMAIL: 'test@notrecode.local' },
    })
    const write = (file: string, text: string) =>
      Effect.gen(function* () {
        const full = path.join(root, file)
        yield* fs.makeDirectory(path.dirname(full), { recursive: true })
        yield* fs.writeFileString(full, text)
      })
    yield* jj.text(['git', 'init'], { cwd: root })
    yield* write('src/app.ts', 'const app = 1\n')
    yield* write('VISION.md', 'vision one\n')
    yield* write('docs/reference/commands.md', 'generated one\n')
    yield* write('apps/web/src/bundle-size.ts', 'export const webBudgets = { entryGzipBytes: 100, initialGzipBytes: 200 } as const\n')
    yield* write('apps/web/artifacts/capture-stamps/panel.app.txt', 'stamp one\n')
    yield* jj.text(['describe', '-m', 'base'], { cwd: root })
    yield* jj.text(['bookmark', 'create', 'main', '-r', '@'], { cwd: root })
    yield* jj.text(['new'], { cwd: root })
    const commitIdOf = (revset: string) => Effect.map(jj.text(['log', '--no-graph', '-r', revset, '-T', 'commit_id'], { cwd: root }), output => output.trim())
    const landed = (candidates: ReadonlyArray<{ readonly commitId: string; readonly subject: string }>) =>
      makeLandedCopies(jj)({ cwd: root, base: 'main', candidates })

    return { root, jj, write, commitIdOf, landed }
  })

describe('landed copies', () => {
  it.live(
    'the 63-chain shape: copies that folded regenerated paths and copy-only edits all hide (19 → 0)',
    () =>
      Effect.gen(function* () {
        const { root, jj, write, commitIdOf, landed } = yield* scratch()
        const candidates: Array<{ readonly commitId: string; readonly subject: string }> = []
        for (let index = 0; index < 19; index += 1) {
          const subject = `feat: app change ${String(index)}`
          const source = `const app = ${String(index + 2)}\n`
          yield* jj.text(['new', 'main', '-m', subject], { cwd: root })
          yield* write('src/app.ts', source)
          candidates.push({ commitId: yield* commitIdOf('@'), subject })
          yield* jj.text(['new', 'main', '-m', subject], { cwd: root })
          yield* write('src/app.ts', source)
          yield* write('docs/reference/commands.md', `generated copy ${String(index)}\n`)
          yield* write('apps/web/src/bundle-size.ts', `export const webBudgets = { entryGzipBytes: 100, initialGzipBytes: ${String(200 + index)} } as const\n`)
          yield* write('apps/web/artifacts/capture-stamps/panel.app.txt', `stamp copy ${String(index)}\n`)
          yield* write('VISION.md', `vision one\ncopy-only line ${String(index)}\n`)
          yield* jj.text(['bookmark', 'set', 'main', '-r', '@'], { cwd: root })
        }
        yield* jj.text(['new', 'main'], { cwd: root })

        const copies = yield* landed(candidates)
        assert.sameMembers(
          [...copies],
          candidates.map(candidate => candidate.commitId),
        )
      }).pipe(Effect.provide(NodeServices.layer)),
    timeout,
  )

  it.live(
    'a different edit on a candidate source path stays visible',
    () =>
      Effect.gen(function* () {
        const { root, jj, write, commitIdOf, landed } = yield* scratch()
        yield* jj.text(['new', 'main', '-m', 'feat: app change'], { cwd: root })
        yield* write('src/app.ts', 'const app = 2\n')
        const candidate = yield* commitIdOf('@')
        yield* jj.text(['new', 'main', '-m', 'feat: app change'], { cwd: root })
        yield* write('src/app.ts', 'const app = 3\n')
        yield* write('docs/reference/commands.md', 'generated different copy\n')
        yield* jj.text(['bookmark', 'set', 'main', '-r', '@'], { cwd: root })
        yield* jj.text(['new', 'main'], { cwd: root })

        const copies = yield* landed([{ commitId: candidate, subject: 'feat: app change' }])
        assert.deepStrictEqual([...copies], [])
      }).pipe(Effect.provide(NodeServices.layer)),
    timeout,
  )

  it.live(
    'a generated-only candidate requires the whole change to match, so a different regenerated output stays pending',
    () =>
      Effect.gen(function* () {
        const { root, jj, write, commitIdOf, landed } = yield* scratch()
        yield* jj.text(['new', 'main', '-m', 'chore: regenerate commands'], { cwd: root })
        yield* write('docs/reference/commands.md', 'generated candidate\n')
        const candidate = yield* commitIdOf('@')
        yield* jj.text(['new', 'main', '-m', 'chore: regenerate commands'], { cwd: root })
        yield* write('docs/reference/commands.md', 'generated other copy\n')
        yield* jj.text(['bookmark', 'set', 'main', '-r', '@'], { cwd: root })
        yield* jj.text(['new', 'main'], { cwd: root })

        const copies = yield* landed([{ commitId: candidate, subject: 'chore: regenerate commands' }])
        assert.deepStrictEqual([...copies], [])
      }).pipe(Effect.provide(NodeServices.layer)),
    timeout,
  )

  it.live(
    'a generated-only candidate whose whole change matches is still landed',
    () =>
      Effect.gen(function* () {
        const { root, jj, write, commitIdOf, landed } = yield* scratch()
        yield* jj.text(['new', 'main', '-m', 'chore: regenerate commands'], { cwd: root })
        yield* write('docs/reference/commands.md', 'generated same\n')
        const candidate = yield* commitIdOf('@')
        yield* jj.text(['new', 'main', '-m', 'chore: regenerate commands'], { cwd: root })
        yield* write('docs/reference/commands.md', 'generated same\n')
        yield* jj.text(['bookmark', 'set', 'main', '-r', '@'], { cwd: root })
        yield* jj.text(['new', 'main'], { cwd: root })

        const copies = yield* landed([{ commitId: candidate, subject: 'chore: regenerate commands' }])
        assert.deepStrictEqual([...copies], [candidate])
      }).pipe(Effect.provide(NodeServices.layer)),
    timeout,
  )
})
