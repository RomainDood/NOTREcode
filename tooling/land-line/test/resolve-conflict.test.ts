import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema, Scope, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * The resolver's contract on the fixtures under `fixtures/resolve/`: the exit code the caller branches on, the bytes it
 * writes, and the keys its three-line refusal names. Every fixture is a real refusal from `landq/ledger.tsv`, cut to
 * the rows or lines that conflicted (the `expect.json` `source` names the ledger sequence and the line).
 *
 * Each case spawns the CLI because the exit code IS the contract; the shared generated-path predicate is what makes
 * `docs/reference/…` take main's side.
 */
const timeout = 60_000
const resolver = new URL('../resolve-conflict.ts', import.meta.url).pathname
const mergeTool = new URL('../merge-tool.ts', import.meta.url).pathname

const fixtures = [
  'capture-take-main',
  'generated-take-main',
  'list-heading-append',
  'plans-table-append',
  'plans-table-same-row',
  'readme-table-append',
  'stamps-merge',
  'table-delete-vs-edit',
  'typescript-no-weave',
  'vision-number-collision',
] as const

const Expect = Schema.Struct({
  path: Schema.String,
  exitCode: Schema.Int,
  rule: Schema.optionalKey(Schema.String),
  reasonIncludes: Schema.optionalKey(Schema.String),
  keys: Schema.optionalKey(Schema.Array(Schema.String)),
  source: Schema.optionalKey(Schema.String),
})
type Expect = typeof Expect.Type

const exec = (input: { readonly command: string; readonly args: ReadonlyArray<string>; readonly cwd: string; readonly env?: Record<string, string> }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const handle = yield* spawner.spawn(ChildProcess.make(input.command, [...input.args], { cwd: input.cwd, env: input.env ?? {}, extendEnv: true }))
      const [exitCode, output] = yield* Effect.all([handle.exitCode, Stream.mkString(Stream.decodeText(handle.all))], { concurrency: 'unbounded' })

      return { exitCode: Number(exitCode), output }
    }),
  )

const withFixture = <A, E>(
  name: string,
  body: (input: {
    readonly dir: string
    readonly expect: Expect
    readonly root: string
    readonly out: string
  }) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner | Scope.Scope>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* path.fromFileUrl(new URL('../../..', import.meta.url))
    const dir = path.join(yield* path.fromFileUrl(new URL('./fixtures/resolve/', import.meta.url)), name)
    const expect = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Expect))(yield* fs.readFileString(path.join(dir, 'expect.json')))
    const out = path.join(yield* fs.makeTempDirectoryScoped(), 'out')
    return yield* body({ dir, expect, root, out })
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

const resolve = (input: { readonly dir: string; readonly root: string; readonly out: string; readonly path: string; readonly env?: Record<string, string> }) =>
  Effect.map(
    exec({
      command: process.execPath,
      args: [resolver, `${input.dir}/base`, `${input.dir}/main`, `${input.dir}/line`, input.out, input.path],
      cwd: input.root,
      ...(input.env === undefined ? {} : { env: input.env }),
    }),
    result => ({ ...result, lines: result.output.trimEnd().split('\n') }),
  )

describe('the resolver fixtures', () => {
  for (const name of fixtures)
    it.effect(
      name,
      () =>
        withFixture(name, ({ dir, expect, root, out }) =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem
            const path = yield* Path.Path
            const result = yield* resolve({ dir, root, out, path: expect.path })
            assert.strictEqual(result.exitCode, expect.exitCode, result.output)
            if (expect.exitCode === 1) {
              assert.strictEqual(result.lines.length, 3, 'a refusal is three lines: path, keys, detail')
              for (const key of expect.keys ?? []) assert.ok((result.lines[1] ?? '').includes(key), result.lines[1])
              assert.isFalse(yield* fs.exists(out), 'a refusal writes nothing')
              return
            }
            const written = yield* fs.readFileString(out)
            if (expect.rule !== undefined) assert.match(result.lines[0] ?? '', new RegExp(`^(resolved|take-main) ${expect.rule} `))
            if (expect.reasonIncludes !== undefined) assert.ok((result.lines[0] ?? '').includes(expect.reasonIncludes), result.output)
            if (yield* fs.exists(path.join(dir, 'expected'))) assert.strictEqual(written, yield* fs.readFileString(path.join(dir, 'expected')))
          }),
        ),
      timeout,
    )
})

describe('the resolver', () => {
  it.effect(
    'byte-identical twice, and under another locale',
    () =>
      withFixture('plans-table-append', ({ dir, expect, root, out }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const first = yield* resolve({ dir, root, out, path: expect.path })
          const written = yield* fs.readFileString(out)
          yield* resolve({ dir, root, out, path: expect.path })
          assert.strictEqual(yield* fs.readFileString(out), written)
          yield* resolve({ dir, root, out, path: expect.path, env: { LC_ALL: 'fr_FR.UTF-8', LANG: 'fr_FR.UTF-8' } })
          assert.strictEqual(yield* fs.readFileString(out), written)
          assert.strictEqual(first.exitCode, 0)
        }),
      ),
    timeout,
  )

  it.effect(
    'adopts a weave-driver entity merge for TypeScript, and refuses without one',
    () =>
      withFixture('typescript-no-weave', ({ dir, expect, root, out }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const withoutDriver = yield* resolve({ dir, root, out, path: expect.path })
          assert.strictEqual(withoutDriver.exitCode, 1, 'no weave-driver on PATH: a real conflict')

          const bin = yield* fs.makeTempDirectoryScoped()
          const merged = 'const rows = [\n  one,\n  two,\n  three,\n]\n'
          const driver = path.join(bin, 'weave-driver')
          yield* fs.writeFileString(driver, `#!/bin/sh\ncat <<'EOF'\n${merged}EOF\n`)
          yield* fs.chmod(driver, 0o755)
          const withDriver = yield* resolve({ dir, root, out, path: expect.path, env: { PATH: `${bin}:${process.env.PATH ?? ''}` } })
          assert.strictEqual(withDriver.exitCode, 0, withDriver.output)
          assert.strictEqual(yield* fs.readFileString(out), merged)

          const weaveOff = yield* resolve({ dir, root, out, path: expect.path, env: { PATH: `${bin}:${process.env.PATH ?? ''}`, WEAVE: '0' } })
          assert.strictEqual(weaveOff.exitCode, 1, 'WEAVE=0 turns the entity merge off')
        }),
      ),
    timeout,
  )

  it.effect(
    'merge-tool.ts keeps its argv and resolves what it used to stop on',
    () =>
      withFixture('plans-table-append', ({ dir, expect, out }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const result = yield* exec({
            command: process.execPath,
            args: [mergeTool, `${dir}/base`, `${dir}/main`, `${dir}/line`, out, expect.path],
            cwd: dir,
          })
          assert.strictEqual(result.exitCode, 0, result.output)
          assert.strictEqual(yield* fs.readFileString(out), yield* fs.readFileString(path.join(dir, 'expected')))
        }),
      ),
    timeout,
  )
})
