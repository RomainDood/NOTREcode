import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeSocketServer from '@effect/platform-node/NodeSocketServer'
import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, FileSystem, Path, Queue, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { recordOutput } from './harness.ts'

const entry = new URL('../src/main.ts', import.meta.url)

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

/** A port nothing listens on right now: federation signs host records naming it, so it cannot be 0. */
const freePort = Effect.scoped(
  Effect.gen(function* () {
    const server = yield* NodeSocketServer.makeWebSocket({ port: 0, host: '127.0.0.1' })
    const address = server.address
    if (address._tag !== 'InetAddressV4') return yield* Effect.die(new Error(`expected an IPv4 bound address, got ${address._tag}`))

    return address.port
  }),
)

/** One `notre` command as a user runs it: a real process on an installation's home, its whole output captured. */
const notre = (options: { readonly args: ReadonlyArray<string>; readonly cwd: string; readonly env: Record<string, string> }) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const path = yield* Path.Path
    const main = yield* path.fromFileUrl(entry)
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(
          ChildProcess.make(process.execPath, [main, ...options.args], {
            cwd: options.cwd,
            env: options.env,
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

/** `notre serve` on one home: answers the address it printed and stays up until the test's scope closes. */
const serve = (installation: Installation) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const path = yield* Path.Path
    const main = yield* path.fromFileUrl(entry)
    const child = yield* spawner.spawn(
      ChildProcess.make(process.execPath, [main, 'serve', '--no-hot'], {
        cwd: installation.project,
        env: installation.env,
        extendEnv: true,
        stdin: 'ignore',
        killSignal: 'SIGKILL',
      }),
    )
    const addresses = yield* Queue.unbounded<string>()
    yield* Effect.forkScoped(
      child.stdout.pipe(
        Stream.decodeText,
        Stream.splitLines,
        Stream.runForEach(line => (line.startsWith('http://') ? Queue.offer(addresses, line) : Effect.void)),
      ),
    )
    return yield* Queue.take(addresses)
  })

/**
 * Follows B's run journal until the turn a mail woke reaches a terminal state, then stops: the mail's `read` state and
 * the run's end are one moment, so the recording never depends on which of the two the test happened to see.
 */
const waitForTurn = (installation: Installation) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const path = yield* Path.Path
    const main = yield* path.fromFileUrl(entry)
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(
          ChildProcess.make(process.execPath, [main, 'runs', 'watch', '--json'], {
            cwd: installation.project,
            env: installation.env,
            extendEnv: true,
            stdin: 'ignore',
            killSignal: 'SIGKILL',
          }),
        )
        const ended = yield* Deferred.make<void>()
        yield* Effect.forkScoped(
          child.stdout.pipe(
            Stream.decodeText,
            Stream.splitLines,
            Stream.runForEach(line =>
              /"_tag":"Lifecycle","state":"(?:completed|failed|cancelled)"/u.test(line) ? Deferred.succeed(ended, undefined) : Effect.void,
            ),
          ),
        )
        yield* Deferred.await(ended)
        yield* Effect.ignore(child.kill({ killSignal: 'SIGKILL' }))
      }),
    )
  })

const configOf = (port: number, participant: { readonly id: string; readonly kind: string }) => ({
  server: { host: '127.0.0.1', port, tokens: [] },
  plugins: { builtin: { federation: { enabled: true, config: { publicUrl: `http://127.0.0.1:${port}` } } } },
  participant,
})

/** Every did, bare key and signature the recording would otherwise carry from this run. */
const scrubsOf = (input: {
  readonly participantOfA: string
  readonly installationOfA: string
  readonly share: string
  readonly urlA: string
  readonly urlB: string
  readonly root: string
}): ReadonlyArray<readonly [string, string]> => {
  const key = (did: string) => did.slice('did:key:'.length)
  const issuer = /"issuer":"(did:key:[^"]+)"/u.exec(input.share)?.[1] ?? ''
  const agentDid = /the agent acts as (did:key:[^\s;]+)/u.exec(input.share)?.[1] ?? ''
  const shared = /"resource":"notre:\/\/([1-9A-HJ-NP-Za-km-z]+)\/agent\//u.exec(input.share)?.[1] ?? ''
  const signatures = [...input.share.matchAll(/"signature":"([A-Za-z0-9_-]+)"/gu)].map(match => match[1] ?? '')
  return [
    // Full dids first: a bare key is a substring of the did that names the same installation.
    [input.participantOfA, '<A participant>'],
    [input.installationOfA, '<A installation>'],
    [issuer, '<B installation>'],
    [agentDid, '<B agent>'],
    [key(input.participantOfA), '<A participant>'],
    [key(input.installationOfA), '<A installation>'],
    [shared, '<B installation>'],
    [input.urlA, 'http://127.0.0.1:<A port>'],
    [input.urlB, 'http://127.0.0.1:<B port>'],
    [input.root, '<tmp>'],
    ...signatures.map(signature => [signature, '<signature>'] as const),
  ]
}

describe('notre agents send --via peer between two served installations', () => {
  it.live(
    'a mail to a peer’s shared agent travels through the peer route, its agent reads it, and its answer comes back as `answered` on the sender',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-mail-peer-' })
        const installationOf = (name: string, port: number, participant: { readonly id: string; readonly kind: string }) =>
          Effect.gen(function* () {
            const home = path.join(root, name, 'home')
            const project = path.join(root, name, 'project')
            yield* fs.makeDirectory(home, { recursive: true })
            yield* fs.makeDirectory(project, { recursive: true })
            yield* fs.writeFileString(path.join(home, 'config.json'), JSON.stringify(configOf(port, participant)))

            return { home, project, env: { NOTRECODE_HOME: home, NOTRECODE_PROJECT: project } } satisfies Installation
          })

        // A is the person sending; B hosts the shared agent and answers as it (`participant:agent:default` is the key
        // `federation.agents.share` names, so B's CLI speaks as that agent — a scripted model cannot echo a mail id into `replyTo`).
        const a = yield* installationOf('a', yield* freePort, { id: 'local', kind: 'human' })
        const b = yield* installationOf('b', yield* freePort, { id: 'agent:default', kind: 'agent' })
        const script = path.join(root, 'turns.json')
        yield* fs.writeFileString(script, JSON.stringify([{ text: ['noted on B'] }]))
        const envB = { ...b.env, NOTRECODE_SCRIPTED_MODEL: script }

        const urlA = yield* serve(a)
        const urlB = yield* serve(b)

        const transcript: Array<string> = []
        const run = (who: 'A' | 'B', args: ReadonlyArray<string>, options: { readonly status?: (text: string) => string } = {}) =>
          Effect.gen(function* () {
            const where = who === 'A' ? a : b
            const result = yield* notre({ args, cwd: where.project, env: who === 'A' ? a.env : envB })

            const status = result.exitCode === 0 && options.status !== undefined ? options.status(result.stderr) : ''
            const rendered = result.exitCode === 0 ? `${result.stdout}${status}` : `${result.stdout}${result.stderr}`
            transcript.push(`[${who}] $ notre ${args.map(arg => (arg.includes(' ') ? `'${arg}'` : arg)).join(' ')}\n${rendered}`)
            return result
          })

        /** The command's own status lines, without a log line a concurrent runtime may have written. */
        const statusLines = (text: string) =>
          text
            .split('\n')
            .filter(line => /^(?:shared |on the peer: )/u.test(line))
            .map(line => `${line}\n`)
            .join('')

        // A's installation key hosts the mailbox thread the answer is pushed into; its participant key is the did B
        // shares the agent with and the key A signs its peer calls with.
        const installed = yield* run('A', ['federation', 'id'])
        assert.strictEqual(installed.exitCode, 0, installed.stderr)
        const installationOfA = installed.stdout.trim().split('\n')[0] ?? assert.fail(installed.stdout)

        const ensured = yield* run('A', ['op', 'run', 'identities.ensure', '{"name":"local"}'])
        assert.strictEqual(ensured.exitCode, 0, ensured.stderr)
        const participantOfA = /"did":\s*"([^"]+)"/u.exec(ensured.stdout)?.[1] ?? assert.fail(ensured.stdout)

        const shared = yield* run('B', ['agents', 'share', 'default', '--with', participantOfA, '--scope', 'invoke'], { status: statusLines })
        assert.strictEqual(shared.exitCode, 0, shared.stderr)
        const agentResource = /notre:\/\/[1-9A-HJ-NP-Za-km-z]+\/agent\/default/u.exec(shared.stdout)?.[0] ?? assert.fail(shared.stdout)

        const discovered = yield* run('A', ['peers', 'discover', urlB, '--accept'])
        assert.strictEqual(discovered.exitCode, 0, discovered.stderr)
        assert.include(discovered.stdout, agentResource, 'A accepted the grant on the agent B shared with it')

        const sent = yield* run('A', ['agents', 'send', agentResource, '--body', 'What is 2+2?', '--via', 'peer'])
        assert.strictEqual(sent.exitCode, 0, sent.stderr)
        const mailId = new RegExp(`^message (\\S+) to ${agentResource}: delivered$`, 'mu').exec(sent.stdout)?.[1] ?? assert.fail(sent.stdout)

        // The peer's own mailbox, in its own installation: its agent read the mail on its turn before answering.
        yield* waitForTurn(b)
        const received = yield* run('B', ['agents', 'read', '--box', 'all'])
        assert.strictEqual(received.exitCode, 0, received.stderr)
        const peerMailId = /^([0-9a-f-]{36})\t\S+\t[^\t]*→ agent:default\tWhat is 2\+2\?$/mu.exec(received.stdout)?.[1] ?? assert.fail(received.stdout)
        assert.include(received.stdout, 'What is 2+2?', 'the peer installation received the question')

        // The answer travels back over the reply address the peer route attached to the mail.
        const answered = yield* run('B', ['agents', 'send', '--reply-to', peerMailId, '--body', '4, from B'])
        assert.strictEqual(answered.exitCode, 0, answered.stderr)
        assert.match(answered.stdout, /^message \S+ to notre:\/\/\S+\/thread\/[0-9a-f-]{36}: delivered$/mu)

        // Both ends, after the push landed: the peer answered, and the sender's mail says so.
        const peerInbox = yield* run('B', ['agents', 'read', '--box', 'all'])
        assert.strictEqual(peerInbox.exitCode, 0, peerInbox.stderr)
        assert.match(peerInbox.stdout, new RegExp(`^${peerMailId}\\tanswered\\t`, 'mu'))

        const shown = yield* run('A', ['agents', 'mail', mailId])
        assert.strictEqual(shown.exitCode, 0, shown.stderr)
        assert.match(shown.stdout, new RegExp(`^message ${mailId} from local to ${agentResource}: answered$`, 'mu'), shown.stdout)
        const answerId = /answered \S+ by ([0-9a-f-]{36})/u.exec(shown.stdout)?.[1] ?? assert.fail(shown.stdout)

        const answer = yield* run('A', ['agents', 'mail', answerId])
        assert.strictEqual(answer.exitCode, 0, answer.stderr)
        assert.match(answer.stdout, /\n4, from B$/mu, 'the answer pushed back over federation is the one the peer agent sent')
        assert.match(answer.stdout, / from did:key:/u, 'it comes from the peer agent’s own key, not a synthesized copy')

        yield* recordOutput({
          name: 'agent-mail-peer-session',
          command:
            'notre agents share (B) / notre peers discover (A) / notre agents send --via peer (A) / notre agents send --reply-to (B) / notre agents mail (A)',
          text: transcript.join('\n'),
          replace: scrubsOf({ participantOfA, installationOfA, share: `${shared.stdout}${shared.stderr}`, urlA, urlB, root }),
        })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Two `notre serve` processes and ten CLI processes from source, each booting a runtime on its own home (~45 s).
    120_000,
  )
})
