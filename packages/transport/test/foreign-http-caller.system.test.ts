import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, FileSystem, Path, Ref, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * A caller in another language reaches notrecode operations over HTTP (VISION 2.20). `notre serve` binds the real product
 * on a scratch installation; a Python fixture (`fixtures/foreign/client.py`, standard library only, run as
 * `python3 -I`) reads the describe document over HTTP, rebuilds each contract fingerprint from the served JSON Schemas,
 * calls a read-only operation, is refused a write with no token, and refuses a call whose contract drifted before it
 * sends it. It prints one JSON report, decoded here.
 */

/** On any `$PATH` entry first, then the usual install locations: a Linux box has `/usr/bin/python3`. */
const executable = (name: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const delimiter = globalThis.process.platform === 'win32' ? ';' : ':'
    const directories = (globalThis.process.env.PATH ?? '').split(delimiter).filter(directory => directory !== '')
    const candidates = [
      ...directories.map(directory => path.join(directory, name)),
      path.join('/usr/bin', name),
      path.join('/usr/local/bin', name),
      path.join('/opt/homebrew/bin', name),
    ]
    for (const candidate of candidates) if (yield* fs.exists(candidate)) return candidate

    return undefined
  })

const python = await Effect.runPromise(executable('python3').pipe(Effect.provide(NodeServices.layer)))

const Contract = Schema.Struct({
  served: Schema.String,
  derived: Schema.String,
  agrees: Schema.Boolean,
  kind: Schema.String,
})

const ErrorBody = Schema.Struct({
  _tag: Schema.String,
  reason: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
})

const Report = Schema.Struct({
  contracts: Schema.Struct({ 'threads.list': Contract, 'threads.create': Contract }),
  described: Schema.Struct({ id: Schema.String, properties: Schema.Array(Schema.String) }),
  read: Schema.Struct({ threads: Schema.Number, next: Schema.NullOr(Schema.String) }),
  refused: Schema.Struct({
    refused: Schema.Boolean,
    status: Schema.optionalKey(Schema.Number),
    error: Schema.optionalKey(ErrorBody),
  }),
  drift: Schema.Struct({
    refused: Schema.Boolean,
    expected: Schema.optionalKey(Schema.String),
    served: Schema.optionalKey(Schema.String),
    message: Schema.optionalKey(Schema.String),
  }),
  after: Schema.Struct({ threads: Schema.Number }),
})

const decodeReport = Schema.decodeUnknownSync(Report)

const token = 'foreign-token'
const stale = '0123456789abcdef'

/** A scratch installation that exposes only what this test calls, with one static token for the Python caller. */
const installation = () =>
  JSON.stringify({
    server: {
      tokens: [{ token: 'secret:FOREIGN', participant: { id: 'py-foreign', kind: 'human' } }],
      expose: ['operations.contracts', 'threads.list', 'threads.create'],
    },
  })

const repo = (path: Path.Path) => path.join(import.meta.dirname, '..', '..', '..')

describe.skipIf(python === undefined)('a caller in another language over HTTP', () => {
  it.live(
    'a Python client reads the describe document, calls threads.list and refuses a drifted write before sending it',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-foreign-' }))
        yield* fs.writeFileString(path.join(home, 'config.json'), installation())

        const server = yield* spawner.spawn(
          ChildProcess.make('node', [path.join(repo(path), 'apps', 'cli', 'src', 'main.ts'), 'serve', '--no-hot', '--port', '0'], {
            env: { NOTRECODE_HOME: home, NOTRECODE_PROJECT: home, NOTRECODE_SECRET_FOREIGN: token },
            extendEnv: true,
            killSignal: 'SIGKILL',
          }),
        )
        // The first line is the address; `--port 0` means the port is known only once it is bound.
        const address = yield* Deferred.make<string>()
        const trace = yield* Ref.make('')
        yield* Effect.forkScoped(
          server.stderr.pipe(
            Stream.decodeText,
            Stream.splitLines,
            Stream.runForEach(line => Ref.update(trace, seen => `${seen}${line}\n`)),
          ),
        )
        yield* Effect.forkScoped(
          server.stdout.pipe(
            Stream.decodeText,
            Stream.splitLines,
            Stream.runForEach(line => (line.startsWith('http://') ? Deferred.succeed(address, line).pipe(Effect.asVoid) : Effect.void)),
          ),
        )
        const baseUrl = yield* Deferred.await(address).pipe(Effect.timeout('45 seconds'))

        const client = yield* spawner.spawn(
          ChildProcess.make(
            python ?? 'python3',
            ['-I', path.join(import.meta.dirname, 'fixtures', 'foreign', 'client.py'), '--base-url', baseUrl, '--expect', `threads.create=${stale}`],
            { env: { NOTRECODE_FOREIGN_TOKEN: token }, extendEnv: true, killSignal: 'SIGKILL' },
          ),
        )
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [Stream.mkString(Stream.decodeText(client.stdout)), Stream.mkString(Stream.decodeText(client.stderr)), client.exitCode],
          { concurrency: 'unbounded' },
        )
        if (exitCode !== 0) return yield* Effect.die(new Error(`the Python caller failed: ${stderr}${yield* Ref.get(trace)}`))

        const report = decodeReport(JSON.parse(stdout.trim().split('\n').at(-1) ?? 'null'))

        // Its own copy of the compatibility key, rebuilt from the served schemas, is the one the server published.
        for (const contract of [report.contracts['threads.list'], report.contracts['threads.create']]) {
          assert.isTrue(contract.agrees, `a fingerprint rebuilt in Python is the served one (${contract.served})`)
          assert.match(contract.derived, /^[0-9a-f]{16}$/u)
        }
        assert.strictEqual(report.contracts['threads.list'].kind, 'query')

        // The describe document `notre ops describe` prints, over HTTP: the fields the caller needs to build an input.
        assert.strictEqual(report.described.id, 'threads.list')
        for (const property of ['cursor', 'includeArchived', 'limit', 'project']) {
          assert.include(report.described.properties, property)
        }

        // A read-only operation, with the token the installation was configured with.
        assert.strictEqual(report.read.threads, 0)
        assert.isNull(report.read.next)

        // A write with no token: the server refuses it, and says how to fix the call.
        assert.isTrue(report.refused.refused)
        assert.strictEqual(report.refused.status, 401)
        assert.strictEqual(report.refused.error?._tag, 'Unauthenticated')
        assert.match(report.refused.error?.reason ?? '', /Authorization: Bearer/u)

        // The same write from a caller whose remembered contract drifted: refused, naming both fingerprints.
        assert.isTrue(report.drift.refused, 'a drifted contract is refused instead of sent')
        assert.strictEqual(report.drift.expected, stale)
        assert.strictEqual(report.drift.served, report.contracts['threads.create'].served)
        assert.match(report.drift.message ?? '', new RegExp(`${stale}.*${report.contracts['threads.create'].served}`, 'u'))
        assert.match(report.drift.message ?? '', /the call was not sent/u)

        // Nothing reached the server in either case, so the list is where it started.
        assert.strictEqual(report.after.threads, 0)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // One CLI process from source (its plugins load first) and a Python start.
    60_000,
  )
})
