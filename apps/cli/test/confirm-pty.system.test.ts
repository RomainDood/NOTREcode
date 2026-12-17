import * as NodeSocketServer from '@effect/platform-node/NodeSocketServer'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Option, Path, Ref, Schedule, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { runMainIn, scratch, type Scratch } from './harness.ts'
import { spawnPty } from './pty.ts'
import { cli, platform } from './shared-server.ts'

/**
 * A generated command whose opt-in is optional (`notre hosting export …`, `previewFirst`) on a terminal: it prints the
 * preview of what the confirmed call would do, asks, and writes only when the person agrees. `--yes` answers the
 * question, so it skips the prompt and previews nothing (plans/17-verification-debt.md T12).
 *
 * `hosting.export` is the one built-in that previews: every other destructive operation takes `confirm: true` as
 * required, so its command asks without a preview. Its confirmed call hands a thread to another installation, which is
 * why the test runs a real second installation: the read operations afterwards (`resources.resolve` here, `threads.list`
 * and `messages.list` there) say what was written, never the terminal's text alone.
 */

/** A port nothing listens on right now: a federated installation signs host records with a fixed address, so no `--port 0`. */
const freePort = Effect.scoped(
  Effect.gen(function* () {
    const server = yield* NodeSocketServer.makeWebSocket({ port: 0, host: '127.0.0.1' })
    const address = server.address
    if (address._tag !== 'InetAddressV4') return yield* Effect.die(new Error(`expected an IPv4 bound address, got ${address._tag}`))

    return address.port
  }),
)

const write = (where: Scratch, file: string, text: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    yield* where.writeFile(path.join(where.home, file), text)
  })

/** One `notre` command in this process on an installation, failing the test with what it printed when it fails. */
const notre = (where: Scratch, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const ran = yield* runMainIn({ args, home: where.home, project: where.project })
    if (ran.exitCode !== 0) return yield* Effect.fail(new Error(`notre ${args.join(' ')} exited ${ran.exitCode}: ${ran.stderr.trim() || ran.stdout.trim()}`))

    return ran.stdout
  })

const firstLine = (text: string) => text.trim().split('\n')[0] ?? ''

/** The identity line `notre federation id` prints before the address it publishes. */
const identityOf = (text: string) => text.split('\n').find(line => line.startsWith('did:key:')) ?? ''

/** The `config.json` B boots with: the address it signs its host records at, which is why its port is fixed, not `--port 0`. */
const federated = (port: number) =>
  JSON.stringify({
    server: { host: '127.0.0.1', port },
    plugins: { builtin: { federation: { enabled: true, config: { publicUrl: `http://127.0.0.1:${port}` } } } },
    participant: { id: 'local', kind: 'human' },
  })

/** `notre serve` on one installation, up once it printed the address peers dial, or the reason it never did. */
const upServing = (where: Scratch) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const node = globalThis.process?.execPath ?? 'node'
    const handle = yield* spawner.spawn(
      ChildProcess.make(node, [cli, 'serve', '--no-hot'], {
        cwd: where.project,
        env: { NOTRECODE_HOME: where.home, NOTRECODE_PROJECT: where.project },
        extendEnv: true,
        stdin: 'ignore',
        killSignal: 'SIGKILL',
      }),
    )
    const seen = yield* Ref.make('')
    yield* handle.stdout.pipe(
      Stream.decodeText(),
      Stream.runForEach(text => Ref.update(seen, current => current + text)),
      Effect.forkScoped,
    )
    // The address, or the exit that says there will be none: a port another test took has to cost one attempt, not the
    // ninety seconds a silent wait would spend from the test's own budget.
    const settled = yield* Effect.raceFirst(
      Ref.get(seen).pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: text => text.includes('http://') }), Effect.as('bound' as const)),
      handle.exitCode.pipe(Effect.as('exited' as const)),
    ).pipe(Effect.timeoutOption('90 seconds'))
    if (Option.isSome(settled) && settled.value === 'bound') return handle
    const text = yield* Ref.get(seen)
    yield* handle.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore)
    const why = Option.isNone(settled) ? 'it stayed silent for 90 seconds' : 'it exited first'
    return yield* Effect.fail(new Error(`notre serve never printed the address it bound: ${why}; saw: ${text.slice(-2000)}`))
  })

/**
 * B serving on the address A hands a thread to, with the port it settled on; killed with the test's scope. Two
 * installations share one batch of tests, so the port picked here can be taken between the probe and the bind: that is
 * another attempt on a fresh port, never a wait.
 */
const serving = (where: Scratch) =>
  Effect.acquireRelease(
    Effect.gen(function* () {
      const attempts = 3
      const refused = yield* Ref.make<ReadonlyArray<string>>([])
      for (let attempt = 0; attempt < attempts; attempt++) {
        const port = yield* freePort
        yield* write(where, 'config.json', federated(port))
        const up = yield* upServing(where).pipe(
          Effect.map(Option.some),
          Effect.catch(error => Ref.update(refused, seen => [...seen, error.message]).pipe(Effect.as(Option.none<ChildProcessSpawner.ChildProcessHandle>()))),
        )
        if (Option.isSome(up)) return { handle: up.value, port }
      }
      const seen = yield* Ref.get(refused)
      return yield* Effect.fail(new Error(`notre serve never came up on any of ${attempts} ports:\n${seen.join('\n')}`))
    }),
    up => up.handle.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore, Effect.timeoutOption('10 seconds')),
  )

/** The CLI in a real terminal on one installation, as a person runs it: boot text and keys both stream. */
const terminal = (where: Scratch, options: { readonly pidFile: string; readonly args: ReadonlyArray<string> }) =>
  Effect.acquireRelease(
    spawnPty({
      args: options.args,
      cwd: where.project,
      env: {
        HOME: where.home,
        NOTRECODE_HOME: where.home,
        NOTRECODE_PROJECT: where.project,
        PATH: globalThis.process?.env?.PATH ?? '/usr/bin:/bin',
      },
      pidFile: options.pidFile,
    }),
    session => session.handle.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore, Effect.timeoutOption('10 seconds')),
  )

const MessagePage = Schema.Struct({ messages: Schema.Array(Schema.Struct({ seq: Schema.Number })) })

describe('a generated command that previews before it asks', () => {
  it.live(
    'declining the preview of `notre hosting export` moves nothing; --yes asks nothing and hands the thread over once',
    () =>
      Effect.gen(function* () {
        const a = yield* scratch
        const b = yield* scratch
        const path = yield* Path.Path
        // A stays a plain CLI installation that hosts the thread; B is the address the thread moves to.
        yield* write(a, 'config.json', JSON.stringify({ plugins: { builtin: { federation: { enabled: true } } } }))
        const { port } = yield* serving(b)

        const identityA = identityOf(yield* notre(a, ['federation', 'id']))
        const identityB = identityOf(yield* notre(b, ['federation', 'id']))
        assert.match(identityA, /^did:key:z/u)
        assert.notStrictEqual(identityA, identityB, 'two installations, two keys')
        const thread = firstLine(yield* notre(a, ['threads', 'new', 'confirm pty']))
        assert.isNotEmpty(thread)
        const resource = `notre://${identityA.slice('did:key:'.length)}/thread/${thread}`
        yield* notre(a, ['op', 'run', 'messages.send', JSON.stringify({ thread: resource, parts: [{ _tag: 'Text', text: 'hello' }] })])

        const args = ['hosting', 'export', '--resource', resource, '--to.installation', identityB, '--to.url', `http://127.0.0.1:${port}`]
        assert.include(
          yield* notre(a, ['op', 'run', 'resources.resolve', JSON.stringify({ resource })]),
          '"Local"',
          'the thread starts on the installation that hosts it',
        )

        // One: the preview, then the question. The person declines.
        const declining = yield* terminal(a, { args, pidFile: path.join(a.root, 'declining.pid') })
        yield* declining.waitFor('"Preview"', 'the export printed the preview of what would leave')
        yield* declining.waitFor('hosting.export: apply the preview above?', 'the export asked before applying its preview')
        yield* declining.type('n')
        assert.isTrue(Option.isSome(yield* declining.exitWithin('60 seconds')), 'a declined preview ends the command')
        assert.include(
          yield* notre(a, ['op', 'run', 'resources.resolve', JSON.stringify({ resource })]),
          '"Local"',
          'a declined preview writes nothing: the thread is still hosted here',
        )
        assert.notInclude(yield* notre(b, ['threads', 'list']), thread, 'the target installation took nothing')
        const seenDeclined = yield* declining.text()
        assert.include(seenDeclined, 'hosting.export was not called', 'the terminal says the call did not happen')
        assert.notInclude(seenDeclined, '"Exported"', 'nothing was handed over')

        // Two: `--yes` is the answer, so the command asks nothing and hands the thread over exactly once.
        const moving = yield* terminal(a, { args: [...args, '--yes'], pidFile: path.join(a.root, 'moving.pid') })
        yield* moving.waitFor('"Exported"', 'the confirmed export answered that it handed the thread over')
        assert.isTrue(Option.isSome(yield* moving.exitWithin('60 seconds')), 'the confirmed export ends the command')
        const seenMoved = yield* moving.text()
        assert.notInclude(seenMoved, 'apply the preview above?', '--yes answers the question instead of asking it')
        assert.notInclude(seenMoved, 'Continue?', '--yes never shows the prompt')
        assert.notInclude(seenMoved, '"Preview"', '--yes skips the preview it would have replaced')
        assert.include(
          yield* notre(a, ['op', 'run', 'resources.resolve', JSON.stringify({ resource })]),
          '"Remote"',
          'the confirmed call moved the thread: the host record now names B',
        )
        const onTarget = yield* notre(b, ['threads', 'list'])
        assert.strictEqual(onTarget.split('\n').filter(line => line.includes(thread)).length, 1, 'the target stores the thread once')
        const page = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(MessagePage))(
          yield* notre(b, ['op', 'run', 'messages.list', JSON.stringify({ thread: resource })]),
        )
        assert.deepStrictEqual(
          page.messages.map(message => message.seq),
          [1],
          'the target stores each message once, in order',
        )
      }).pipe(Effect.scoped, Effect.provide(platform)),
    // Two installations and two terminals: `notre serve` boots every built-in from sources, and each of the ten commands
    // here boots its own runtime; 10 s covers one of them, not the sequence. A taken port costs a retry in seconds, so
    // what is left to wait for is the sequence itself.
    180_000,
  )
})
