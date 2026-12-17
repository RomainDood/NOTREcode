import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeSocketServer from '@effect/platform-node/NodeSocketServer'
import { assert, describe, it } from '@effect/vitest'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Config, Deferred, Duration, Effect, FileSystem, Option, Path, Stream } from 'effect'

/**
 * plans/17 AM4: `notre agents send --via peer` reaches a second installation, recorded from the CLI. Two `notre serve`
 * processes on two scratch homes, paired over the loopback federation path (`notre peers discover --accept`); a mail the
 * first sends to the agent the second shares lands in the second's own mailbox, and both ends are recorded to
 * `plugins/agent-mail/artifacts/send-via-peer.txt` (`NOTRECODE_SCREENSHOTS=1`).
 *
 * Nothing is mocked: every step is the real `notre` CLI as a process against a scratch home, and "the peer received it" is
 * the peer installation's `agents.read` answering the mail out of its own database.
 */

const entry = new URL('../../../apps/cli/src/main.ts', import.meta.url)
const artifacts = new URL('../artifacts/send-via-peer.txt', import.meta.url)

interface Installation {
  readonly home: string
  readonly project: string
  readonly env: Record<string, string>
}

interface Spawned {
  readonly stdout: string
  readonly stderr: string
  readonly exitCode: number
}

/**
 * A port nothing listens on right now: federation signs host records naming the address peers reach this installation
 * at, so a served installation cannot bind 0 (federation needs a fixed, reachable address). Two of them are
 * taken in one scope, so the pair is distinct; a run of this file never fights another over a hardcoded port.
 */
const freePort = Effect.map(NodeSocketServer.makeWebSocket({ port: 0, host: '127.0.0.1' }), server => {
  const address = server.address
  if (address._tag !== 'InetAddressV4') throw new Error(`expected an IPv4 bound address, got ${address._tag}`)
  return address.port
})

/** One `notre` command as a user runs it: a real process on an installation's home, its whole output captured. */
const notre = (options: { readonly installation: Installation; readonly args: ReadonlyArray<string> }) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const path = yield* Path.Path
    const main = yield* path.fromFileUrl(entry)
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(
          ChildProcess.make(process.execPath, [main, ...options.args], {
            cwd: options.installation.project,
            env: options.installation.env,
            extendEnv: true,
            stdin: 'ignore',
            killSignal: 'SIGKILL',
          }),
        )
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
          { concurrency: 'unbounded' },
        )

        return { stdout, stderr, exitCode: Number(exitCode) } satisfies Spawned
      }),
    )
  })

/** `notre serve` on one home: answers the address it bound, and stops with the test's scope. */
const serve = (installation: Installation) =>
  Effect.acquireRelease(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const path = yield* Path.Path
      const main = yield* path.fromFileUrl(entry)
      const bound = yield* Deferred.make<string>()
      const child = yield* spawner.spawn(
        ChildProcess.make(process.execPath, [main, 'serve', '--no-hot'], {
          cwd: installation.project,
          env: installation.env,
          extendEnv: true,
          stdin: 'ignore',
          killSignal: 'SIGTERM',
        }),
      )
      yield* child.stdout.pipe(
        Stream.decodeText,
        Stream.splitLines,
        Stream.runForEach(line => (/^http:\/\/127\.0\.0\.1:\d+$/u.test(line) ? Deferred.succeed(bound, line).pipe(Effect.asVoid) : Effect.void)),
        Effect.ignore,
        Effect.forkScoped,
      )
      const address = yield* Deferred.await(bound).pipe(Effect.timeoutOption(Duration.seconds(60)))
      if (Option.isNone(address)) return yield* Effect.die('notre serve never printed the address it bound')

      return { url: address.value, child }
    }),
    // Only the process this test started, and only its own pid: a shared working copy never loses someone else's server.
    ({ child }) => Effect.ignore(child.kill({ killSignal: 'SIGTERM' })),
  ).pipe(Effect.map(served => served.url))

const configOf = (port: number, participant: { readonly id: string; readonly kind: string }) => ({
  server: { host: '127.0.0.1', port, tokens: [] },
  plugins: { builtin: { federation: { enabled: true, config: { publicUrl: `http://127.0.0.1:${port}` } } } },
  participant,
})

/** Every runtime value the recording would otherwise carry from this run: the keys, the ports, the mail ids. */
const scrub = (options: { readonly text: string; readonly replace: ReadonlyArray<readonly [string, string]> }) =>
  options.replace.reduce((current, [from, to]) => (from.length === 0 ? current : current.split(from).join(to)), options.text)

/**
 * A recording that still names a temp path, a key or a random id is not evidence: it cannot be compared with the next
 * run. The test fails instead of writing a file somebody has to re-read to see what it leaked.
 */
const unscrubbed = (text: string): string | undefined => {
  const residue: ReadonlyArray<readonly [string, RegExp]> = [
    ['a UUID', /(?<![0-9a-f])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-/iu],
    ['a did', /did:key:/u],
    ['a loopback port', /127\.0\.0\.1:\d/u],
    ['a temp path', /\/(?:tmp|var\/folders)\//u],
  ]
  return residue.find(([, pattern]) => pattern.test(text))?.[0]
}

describe('notre agents send --via peer against a second installation', () => {
  it.live(
    'a mail to the agent a peer installation shares lands in that installation’s own mailbox, and both ends are recorded',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-mail-peer-' })
        const [portA, portB] = yield* Effect.scoped(Effect.all([freePort, freePort]))
        const installationOf = (name: string, port: number, participant: { readonly id: string; readonly kind: string }) =>
          Effect.gen(function* () {
            const home = path.join(root, name, 'home')
            const project = path.join(root, name, 'project')
            yield* fs.makeDirectory(home, { recursive: true })
            yield* fs.makeDirectory(project, { recursive: true })
            yield* fs.writeFileString(path.join(home, 'config.json'), JSON.stringify(configOf(port, participant)))

            return { home, project, env: { NOTRECODE_HOME: home, NOTRECODE_PROJECT: project } } satisfies Installation
          })

        // A is the person sending; B hosts the shared agent and speaks as it, so B's own mailbox is the one read back.
        const a = yield* installationOf('a', portA, { id: 'local', kind: 'human' })
        const b = yield* installationOf('b', portB, { id: 'agent:default', kind: 'agent' })
        const urlA = yield* serve(a)
        const urlB = yield* serve(b)

        const run = (installation: Installation, args: ReadonlyArray<string>) =>
          Effect.gen(function* () {
            const result = yield* notre({ installation, args })

            assert.strictEqual(result.exitCode, 0, `notre ${args.join(' ')}: ${result.stderr}`)
            return result.stdout
          })

        // A's installation key hosts the mailbox thread the mail is written from; its participant key is the did B
        // shares the agent with, and the key A signs its peer calls with.
        const installationOfA = (yield* run(a, ['federation', 'id'])).trim().split('\n')[0] ?? ''
        assert.match(installationOfA, /^did:key:/u, 'A has an installation key')
        const ensured = yield* run(a, ['op', 'run', 'identities.ensure', '{"name":"local"}'])
        const participantOfA = /"did":\s*"([^"]+)"/u.exec(ensured)?.[1] ?? assert.fail(`identities.ensure printed no did: ${ensured}`)

        const shared = yield* run(b, ['agents', 'share', 'default', '--with', participantOfA, '--scope', 'invoke'])
        const agentResource =
          /notre:\/\/[1-9A-HJ-NP-Za-km-z]+\/agent\/default/u.exec(shared)?.[0] ?? assert.fail(`federation.agents.share printed no resource: ${shared}`)
        yield* run(a, ['peers', 'discover', urlB, '--accept'])

        // `wake: false` keeps the peer from starting a turn: this proof is the delivery, not the answer (the answer over
        // the reply address is plugins/federation/test/agent-mail.test.ts).
        const sent = yield* run(a, ['agents', 'send', agentResource, '--body', 'hi', '--via', 'peer', '--wake', 'false'])
        const mailOnA = new RegExp(`^message (\\S+) to ${agentResource}: delivered$`, 'mu').exec(sent)?.[1] ?? assert.fail(sent)
        // A's mailbox thread: the thread the mail was written from, and where its answer would land.
        const mailboxOnA = /^thread ([0-9a-f-]{36})$/mu.exec(sent)?.[1] ?? assert.fail(`agents.send printed no thread: ${sent}`)

        // The peer's own mailbox, in the peer's own database: the mail A sent is there, addressed to its agent.
        const received = yield* run(b, ['agents', 'read', '--box', 'all'])
        const mailOnB =
          /^([0-9a-f-]{36})\tdelivered\t\S+ → agent:default\thi$/mu.exec(received)?.[1] ?? assert.fail(`the peer mailbox does not hold the mail:\n${received}`)

        const recording = [
          '# Two installations on loopback, each its own `notre serve`: A mails the agent B shares with it.',
          '',
          `$ notre agents send ${agentResource} --body hi --via peer --wake false          (A)`,
          sent.trimEnd(),
          '',
          '$ notre agents read --box all          (B, the installation that hosts the agent)',
          received.trimEnd(),
          '',
        ].join('\n')
        const text = scrub({
          text: recording,
          // Full dids first: a bare key is a substring of the did that names the same identity.
          replace: [
            [installationOfA, '<A installation>'],
            [participantOfA, '<A participant>'],
            [agentResource, 'notre://<B installation>/agent/default'],
            [urlA, 'http://127.0.0.1:<A port>'],
            [urlB, 'http://127.0.0.1:<B port>'],
            [mailOnA, '<mail on A>'],
            [mailboxOnA, '<mailbox thread on A>'],
            [mailOnB, '<mail in B’s mailbox>'],
            [root, '<tmp>'],
          ],
        })
        const leaked = unscrubbed(text)
        assert.isUndefined(leaked, `the recording still names ${leaked}`)

        const screenshots = Option.getOrUndefined(yield* Config.option(Config.String('NOTRECODE_SCREENSHOTS')).pipe(Effect.orElseSucceed(() => Option.none())))
        if (screenshots !== '1') return
        const file = yield* path.fromFileUrl(artifacts)
        yield* fs.makeDirectory(path.dirname(file), { recursive: true })
        yield* fs.writeFileString(file, text)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Two `notre serve` processes and six CLI processes booting a runtime from source on their own home (~45 s).
    120_000,
  )
})
