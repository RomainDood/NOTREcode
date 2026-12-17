import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, FileSystem, Layer, Path, Queue, Schema, Stream } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

const main = new URL('../src/main.ts', import.meta.url)

const Created = Schema.Struct({
  requestId: Schema.String,
  matchCode: Schema.String,
  host: Schema.String,
  expiresAt: Schema.Int,
  approveCommand: Schema.String,
  otherHome: Schema.Boolean,
})
const InboxPage = Schema.fromJsonString(
  Schema.Struct({
    items: Schema.Array(Schema.Struct({ id: Schema.String, notification: Schema.NullOr(Schema.Struct({ eventId: Schema.String })) })),
  }),
)
const Approved = Schema.Struct({ _tag: Schema.Literal('Approved'), token: Schema.String, participant: Schema.Struct({ id: Schema.String }) })

/** What the served page sends: a same-origin JSON POST. */
const post = (url: string, route: string, body: Schema.Json) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient
    const response = yield* client.execute(
      HttpClientRequest.post(`${url}${route}`).pipe(HttpClientRequest.setHeader('origin', url), HttpClientRequest.bodyJsonUnsafe(body)),
    )

    return { status: response.status, body: yield* response.text }
  })

/**
 * Every process here is its own `node apps/cli/src/main.ts`: the claim is that a request the server process records is
 * visible to, and approved from, a separate CLI process on the same installation.
 */
describe('notre web requests across processes', () => {
  it.live(
    'a browser asks the running `notre serve`; another CLI process lists it and runs `notre approve <match code>`; the browser gets a session',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const script = yield* path.fromFileUrl(main)
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-web-requests-' })
        const home = path.join(root, 'home')
        const elsewhere = path.join(root, 'elsewhere')
        yield* fs.makeDirectory(home, { recursive: true })
        yield* fs.makeDirectory(elsewhere, { recursive: true })
        // HOME is the scratch root: the default `~/.notrecode` is `elsewhere`'s sibling, never the developer's own installation.
        const envOf = (installation: string) => ({
          HOME: root,
          NOTRECODE_HOME: installation,
          NOTRECODE_PROJECT: installation,
          NOTRECODE_SHARED_SERVER: 'off',
          NO_COLOR: '1',
        })

        const notre = (installation: string, args: ReadonlyArray<string>) =>
          Effect.scoped(
            Effect.gen(function* () {
              const child = yield* spawner.spawn(
                ChildProcess.make('node', [script, ...args], { env: envOf(installation), extendEnv: true, stdin: 'ignore', killSignal: 'SIGKILL' }),
              )
              const [stdout, stderr, exitCode] = yield* Effect.all(
                [Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
                { concurrency: 'unbounded' },
              )

              return { stdout, stderr, exitCode: Number(exitCode) }
            }),
          )

        const server = yield* spawner.spawn(
          ChildProcess.make('node', [script, 'serve', '--no-hot', '--port', '0'], {
            env: envOf(home),
            extendEnv: true,
            stdin: 'ignore',
            killSignal: 'SIGKILL',
          }),
        )
        const url = yield* Deferred.make<string>()
        const lines = yield* Queue.unbounded<string>()
        yield* Effect.forkScoped(
          server.stdout.pipe(
            Stream.decodeText,
            Stream.splitLines,
            Stream.runForEach(line => Effect.andThen(line.startsWith('http://') ? Deferred.succeed(url, line) : Effect.void, Queue.offer(lines, line))),
          ),
        )
        const served = yield* Deferred.await(url)

        // Nothing pending yet: the answer names the home it read and the server that records requests there.
        const empty = yield* notre(home, ['web', 'requests'])
        assert.strictEqual(empty.exitCode, 0, empty.stderr)
        assert.include(empty.stdout, 'nobody is waiting to sign in.')
        assert.include(empty.stderr, home)
        assert.include(empty.stderr, served, 'an empty list names the running server it looked at')
        // Another installation has no server: it says so and names the command for the right one.
        const wrongHome = yield* notre(elsewhere, ['web', 'requests'])
        assert.strictEqual(wrongHome.exitCode, 0, wrongHome.stderr)
        assert.include(wrongHome.stderr, elsewhere)
        assert.include(wrongHome.stderr, 'no `notre serve` is running')
        assert.include(wrongHome.stderr, 'NOTRECODE_HOME=')

        // An installation that paired a server knows it by name: its own shell runs no `notre serve`, so the empty list
        // names the flag that reads the paired one instead of leaving the reader to guess (QA remote #5).
        const link = yield* notre(home, ['web', 'login'])
        assert.strictEqual(link.exitCode, 0, link.stderr)
        const minted = /https?:\/\/\S+/u.exec(link.stdout)?.[0] ?? ''
        assert.notStrictEqual(minted, '', `notre web login prints the link to paste: ${link.stdout}`)
        const paired = yield* notre(elsewhere, ['servers', 'add', 'scratch', minted])
        assert.strictEqual(paired.exitCode, 0, paired.stderr)

        const pairedHint = yield* notre(elsewhere, ['web', 'requests'])
        assert.strictEqual(pairedHint.exitCode, 0, pairedHint.stderr)
        assert.include(pairedHint.stderr, '`notre web requests --server scratch`', 'the empty list names the paired server')
        assert.include(pairedHint.stderr, 'names: scratch', 'and the names the pairing holds')
        assert.include(pairedHint.stderr, '`notre servers list`', 'with the command that lists every pairing')

        const asked = yield* post(served, '/web/request', { name: 'Laptop' })
        assert.strictEqual(asked.status, 200, asked.body)
        const request = Schema.decodeUnknownSync(Schema.fromJsonString(Created))(asked.body)

        // The server's own log carries one line with the match code and the command that approves it.
        const announced = yield* Stream.fromQueue(lines).pipe(
          Stream.filter(line => line.includes(request.matchCode)),
          Stream.runHead,
        )
        const line = announced._tag === 'Some' ? announced.value : ''
        assert.include(line, 'sign-in request from Laptop')
        assert.include(line, `NOTRECODE_HOME=${home} notre approve ${request.matchCode}`)
        assert.strictEqual(request.approveCommand, `notre approve ${request.matchCode}`, 'the page shows the bare command')
        assert.isTrue(request.otherHome, 'and says the home differs')
        assert.notInclude(asked.body, home, 'the unauthenticated page never learns the home path')
        assert.notInclude(line, request.requestId, 'the browser’s request id never reaches the log')

        const listed = yield* notre(home, ['web', 'requests'])
        assert.strictEqual(listed.exitCode, 0, listed.stderr)
        assert.include(listed.stdout, request.matchCode)
        assert.include(listed.stdout, 'Laptop')

        // The same request, read from the installation that paired the server: `--server` reaches the server's own list,
        // which is the whole point of the hint an empty local list prints.
        const fromPaired = yield* notre(elsewhere, ['web', 'requests', '--server', 'scratch'])
        assert.strictEqual(fromPaired.exitCode, 0, fromPaired.stderr)
        assert.include(fromPaired.stdout, request.matchCode)
        assert.include(fromPaired.stdout, 'Laptop')

        const approvedRun = yield* notre(home, ['approve', request.matchCode])
        assert.strictEqual(approvedRun.exitCode, 0, approvedRun.stderr)
        assert.include(approvedRun.stdout, 'approved')

        const status = yield* post(served, '/web/request/status', { requestId: request.requestId })
        assert.strictEqual(status.status, 200)
        const session = Schema.decodeUnknownSync(Schema.fromJsonString(Approved))(status.body)
        assert.match(session.token, /^mws_/u)
        assert.strictEqual(session.participant.id, 'local', 'the browser acts as the owner who approved')

        // The long spelling stays an alias of the same command: it reaches the same request, already approved.
        const again = yield* notre(home, ['web', 'requests', 'approve', request.matchCode])
        assert.notStrictEqual(again.exitCode, 0, 'one approval yields one session')
        assert.include(again.stderr, 'already signed a browser in')

        const second = yield* post(served, '/web/request', { name: 'Studio' })
        assert.strictEqual(second.status, 200)
        const secondRequest = Schema.decodeUnknownSync(Schema.fromJsonString(Created))(second.body)
        const inbox = yield* notre(home, ['inbox', '--json'])
        assert.strictEqual(inbox.exitCode, 0, inbox.stderr)
        const row = Schema.decodeUnknownSync(InboxPage)(inbox.stdout).items[0]
        if (row === undefined || row.notification === null) return yield* Effect.die('the new sign-in request is not in the inbox')
        const deny = ['inbox', 'act', row.id, 'deny', '--event-id', row.notification.eventId]
        const denied = yield* notre(home, deny)
        assert.strictEqual(denied.exitCode, 0, denied.stderr)
        assert.include(denied.stdout, 'Action applied.')
        const stale = yield* notre(home, deny)
        assert.notStrictEqual(stale.exitCode, 0)
        assert.include(stale.stderr, 'no longer actionable')
        const deniedStatus = yield* post(served, '/web/request/status', { requestId: secondRequest.requestId })
        assert.strictEqual(deniedStatus.status, 200)
        assert.deepStrictEqual(JSON.parse(deniedStatus.body), { _tag: 'Denied' })
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer))),
    // One `notre serve` and five CLI processes from source (~1-2 s each to boot).
    60_000,
  )
})
