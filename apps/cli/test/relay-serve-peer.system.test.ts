import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeSocketServer from '@effect/platform-node/NodeSocketServer'
import { assert, describe, it } from '@effect/vitest'
import { serveRelay } from '@notrecode/relay/node'
import { Effect, FileSystem, Path, Queue, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { recordOutput } from './harness.ts'

/**
 * Two real `notre serve` processes, one loopback relay, neither with a public URL: B publishes the `relay://` address
 * `notre relay status` prints as its `plugins.builtin.federation.config.publicUrl`, A pairs with it through the documented peer path
 * (`notre devices pair --peer` here, `notre relay pair --link` there) and reaches B's federation app over the relay.
 *
 * The sibling `relay-peers.system.test.ts` runs the same pairing in this process, against a stand-in for `notre serve`;
 * this one boots the production CLI wiring on both sides, so the relay client and host paths a user gets are the ones
 * under test. The control case pins what the relay address is for: with a direct host record nothing answers, A cannot
 * read the same thread while both installations stay healthy.
 */

const entry = new URL('../src/main.ts', import.meta.url)

/** The one message B seeds: a phrase no other file, log line or relay frame carries by accident. */
const marker = 'seeded on B, read from A over one relay'

/** B is the person at the served installation, A the one reading: two participant ids only one side has. */
const ownerOfB = 'owner-b'

/** The slice of `notre threads messages --json` this test reads, decoded rather than asserted. */
const Page = Schema.Struct({
  messages: Schema.Array(
    Schema.Struct({
      thread: Schema.String,
      author: Schema.Struct({ id: Schema.String }),
      parts: Schema.Array(Schema.Struct({ _tag: Schema.String, text: Schema.optionalKey(Schema.String) })),
    }),
  ),
})

/**
 * The two settings a run can move under an installation: the port `notre serve` binds, and the address its host record
 * names. `freePort` releases the port it hands out, so another process on a busy machine can take it before the bind
 * lands; a serving attempt that loses it picks the next free one, and `writeConfig` writes the values as they stand.
 */
interface Settings {
  port: number
  publicUrl: string
}

interface Installation {
  readonly home: string
  readonly project: string
  readonly env: Record<string, string>
  readonly relayUrl: string
  readonly participant: { readonly id: string; readonly kind: string }
  readonly settings: Settings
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

/** One installation's settings: federation on, the loopback relay on, and the address its host records name. */
const configOf = (options: {
  readonly port: number
  readonly publicUrl: string
  readonly relayUrl: string
  readonly participant: { readonly id: string; readonly kind: string }
}) => ({
  server: { host: '127.0.0.1', port: options.port, tokens: [] },
  participant: options.participant,
  plugins: {
    builtin: {
      federation: { enabled: true, config: { publicUrl: options.publicUrl } },
      relay: { enabled: true, config: { url: options.relayUrl } },
    },
  },
})

/** The settings file the next `notre` process on this installation reads, written from the values as they stand. */
const writeConfig = (installation: Installation) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.writeFileString(
      path.join(installation.home, 'config.json'),
      JSON.stringify(
        configOf({
          port: installation.settings.port,
          publicUrl: installation.settings.publicUrl,
          relayUrl: installation.relayUrl,
          participant: installation.participant,
        }),
      ),
    )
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

/** How many fresh ports one `notre serve` may lose before the failure is the test's own: each loss is another process's bind. */
const serveAttempts = 3

/**
 * `notre serve` on one home: answers the address it printed and stays up until the test's scope closes.
 *
 * A child that exits before it announces is what a busy machine causes: `freePort` released the port it handed out, and
 * the bind that follows finds another process there, so `notre serve` dies on `EADDRINUSE` with no address line. Each
 * attempt writes the next free port into the settings and starts over; an attempt still dead on the last try fails the
 * test with the child's own stderr, at once, rather than waiting out the budget on an answer that never comes.
 */
const serve = (installation: Installation) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const path = yield* Path.Path
    const main = yield* path.fromFileUrl(entry)
    let lastStderr = ''
    for (let remaining = serveAttempts; remaining > 0; remaining -= 1) {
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
      const answer = yield* Effect.race(
        Queue.take(addresses).pipe(Effect.map(line => ({ _tag: 'announced' as const, line }))),
        child.exitCode.pipe(Effect.map(() => ({ _tag: 'exited' as const }))),
      )
      if (answer._tag === 'announced') return answer.line
      // The child is gone: what it wrote on stderr is the whole reason, and it has closed by now.
      lastStderr = (yield* Stream.mkString(Stream.decodeText(child.stderr))).trim()
      if (remaining > 1) {
        installation.settings.port = yield* freePort
        yield* writeConfig(installation)
      }
    }
    return yield* Effect.die(`notre serve on ${installation.home} announced no address: ${lastStderr}`)
  })

/**
 * Both installations on their own home, served by their own `notre serve`, paired through the loopback relay, with one
 * thread on B shared to A and accepted there. `publish` decides what B's host record names: the `relay://` address
 * `notre relay status` prints (behind NAT), or a direct address nothing answers (the control).
 */
const session = (options: {
  readonly root: string
  readonly relayUrl: string
  readonly publish: 'relay' | 'direct'
  /** Every command and its output, in order, when the caller records a transcript. */
  readonly transcript?: Array<string>
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const installationOf = (name: string, participant: { readonly id: string; readonly kind: string }) =>
      Effect.gen(function* () {
        const home = path.join(options.root, name, 'home')
        const project = path.join(options.root, name, 'project')
        const port = yield* freePort
        yield* fs.makeDirectory(home, { recursive: true })
        yield* fs.makeDirectory(project, { recursive: true })
        const installation: Installation = {
          home,
          project,
          env: { NOTRECODE_HOME: home, NOTRECODE_PROJECT: project },
          relayUrl: options.relayUrl,
          participant,
          settings: { port, publicUrl: `http://127.0.0.1:${yield* freePort}` },
        }
        yield* writeConfig(installation)

        return installation
      })
    /** One command on one installation, rendered into the transcript when the caller keeps one. */
    const run = (who: 'A' | 'B', installation: Installation, args: ReadonlyArray<string>, record = true) =>
      Effect.gen(function* () {
        const result = yield* notre({ installation, args })

        if (record)
          options.transcript?.push(
            `[${who}] $ notre ${args.map(arg => (arg.includes(' ') ? `'${arg}'` : arg)).join(' ')}\n${result.exitCode === 0 ? result.stdout : `${result.stdout}${result.stderr}`}`,
          )
        return result
      })

    const participantOfA = { id: 'local', kind: 'human' } as const
    const a = yield* installationOf('a', participantOfA)
    const b = yield* installationOf('b', { id: ownerOfB, kind: 'human' })

    // The address a serving installation behind NAT has to publish: `relay status` prints it before anything serves.
    const status = yield* run('B', b, ['relay', 'status', '--json'])
    assert.strictEqual(status.exitCode, 0, status.stderr)
    const peerUrl = /"peerUrl":\s*"([^"]+)"/.exec(status.stdout)?.[1] ?? assert.fail(status.stdout)
    assert.match(peerUrl, /^relay:\/\/127\.0\.0\.1:\d+\/v1\/rendezvous\/[A-Za-z0-9_-]+\/did:key:z/)
    const publishedUrl = options.publish === 'relay' ? peerUrl : `http://127.0.0.1:${yield* freePort}`
    b.settings.publicUrl = publishedUrl
    yield* writeConfig(b)

    const bAddress = yield* serve(b)
    assert.match(bAddress, /^http:\/\/127\.0\.0\.1:\d+$/, 'B serves its transport on the loopback address it printed')
    yield* serve(a)

    const pairing = yield* run('B', b, ['devices', 'pair', '--peer', '--json'])
    assert.strictEqual(pairing.exitCode, 0, pairing.stderr)
    const link = /"link":\s*"([^"]+)"/.exec(pairing.stdout)?.[1] ?? assert.fail(pairing.stdout)
    assert.match(link, /^notre-relay-pair:#relay=/)

    const paired = yield* run('A', a, ['relay', 'pair', '--link', link, '--name', 'laptop-a'])
    assert.strictEqual(paired.exitCode, 0, paired.stderr)
    assert.include(paired.stdout, peerUrl, 'A learns the relay address to federate with B at')
    const pairId = /"id":\s*"([^"]+)"/.exec(pairing.stdout)?.[1] ?? ''
    const deviceId = /"deviceId":\s*"([^"]+)"/.exec(paired.stdout)?.[1] ?? ''

    const listed = yield* run('B', b, ['devices', 'list'])
    assert.strictEqual(listed.exitCode, 0, listed.stderr)
    assert.include(listed.stdout, '  name      laptop-a\n')

    // B's own record names what it published, and nothing else: no second address a peer could fall back to.
    const identityB = yield* run('B', b, ['federation', 'id'])
    assert.strictEqual(identityB.exitCode, 0, identityB.stderr)
    const [didB, recordUrlB] = identityB.stdout.trim().split('\n')
    assert.match(didB ?? '', /^did:key:z[1-9A-HJ-NP-Za-km-z]+$/)
    assert.strictEqual(recordUrlB, publishedUrl)

    // The seeded resource: a thread on B, one message carrying a marker only B's store holds.
    const created = yield* run('B', b, ['threads', 'new', 'behind one relay'])
    assert.strictEqual(created.exitCode, 0, created.stderr)
    const threadId = created.stdout.split('\n')[0] ?? assert.fail(created.stdout)
    const sent = yield* run('B', b, ['threads', 'send', threadId, marker])
    assert.strictEqual(sent.exitCode, 0, sent.stderr)

    // A grants nothing to B; B grants A's participant a read of its thread, handed over as an invitation.
    const ensured = yield* run('A', a, ['ops', 'run', 'identities.ensure', '{"name":"local"}'])
    assert.strictEqual(ensured.exitCode, 0, ensured.stderr)
    const didOfA = /"did":\s*"([^"]+)"/.exec(ensured.stdout)?.[1] ?? assert.fail(ensured.stdout)
    const shared = yield* run('B', b, ['share', threadId, '--with', didOfA])
    assert.strictEqual(shared.exitCode, 0, shared.stderr)
    const invitation = shared.stdout.split('\n')[0] ?? assert.fail(shared.stdout)
    const accepted = yield* run('A', a, ['accept', invitation])
    assert.strictEqual(accepted.exitCode, 0, accepted.stderr)
    // The block `notre accept` prints starts with the resource id, whole; the facts below it are aligned rows, and a host
    // address longer than the row's room wraps under its own column. Read the capability it stored instead.
    const [resource] = accepted.stdout.trim().split('\n')
    assert.match(resource ?? '', /^notre:\/\/[1-9A-HJ-NP-Za-km-z]+\/thread\/[0-9a-f-]{36}$/)
    const held = yield* run('A', a, ['ops', 'run', 'capabilities.list', '{}'])
    assert.strictEqual(held.exitCode, 0, held.stderr)
    const acceptedUrl = /"host":\s*"([^"]+)"/.exec(held.stdout)?.[1] ?? assert.fail(held.stdout)
    assert.strictEqual(acceptedUrl, publishedUrl, 'the invitation A stored names the address B published')

    const secret = /sk=([A-Za-z0-9_-]+)/.exec(link)?.[1] ?? ''
    return { a, b, deviceId, didB: didB ?? '', didOfA, pairId, peerUrl, publishedUrl, resource: resource ?? '', secret, threadId, run }
  })

describe('two real notre serve processes federate through one relay', () => {
  it.live(
    'B publishes the relay address `relay status` prints, A pairs with it there and reads the thread B shared',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-relay-serve-peer-' })
        /** Every frame the loopback relay forwarded, as the relay itself can read it. */
        const frames: Array<{ readonly from: 'host' | 'client'; readonly text: string }> = []
        const relay = yield* serveRelay({ tap: frame => frames.push(frame) })
        const transcript: Array<string> = []
        const { a, b, deviceId, didB, didOfA, pairId, peerUrl, resource, secret, threadId, run } = yield* session({
          root,
          relayUrl: relay.wsUrl,
          publish: 'relay',
          transcript,
        })

        // The read itself: A's own installation has no route to B, so this exchange only happens through the relay.
        const framesBefore = frames.length
        const clientsBefore = (yield* relay.connections).client
        const read = yield* run('A', a, ['threads', 'messages', resource, '--json'])
        assert.strictEqual(read.exitCode, 0, read.stderr)
        const page = Schema.decodeUnknownSync(Schema.fromJsonString(Page))(read.stdout)
        assert.deepStrictEqual(
          page.messages.map(message => [message.thread, message.author.id, message.parts]),
          [[resource, ownerOfB, [{ _tag: 'Text', text: marker }]]],
          "A reads B's seeded message under the resource id, written by B's own participant",
        )
        assert.isAbove(frames.length, framesBefore, 'the relay carried the exchange')
        assert.isAbove((yield* relay.connections).client, clientsBefore, 'A opened a fresh relay channel to read it')
        assert.isAbove(yield* relay.rooms, 0)
        assert.notInclude(frames.map(frame => frame.text).join('\n'), marker, 'the relay forwards ciphertext only')

        // A's side stays a reader: the resource is still hosted on B and A stored no thread of its own.
        const resolved = yield* run('A', a, ['ops', 'run', 'resources.resolve', JSON.stringify({ resource })])
        assert.strictEqual(resolved.exitCode, 0, resolved.stderr)
        assert.match(resolved.stdout, /"_tag":\s*"Remote"/)
        assert.include(resolved.stdout, didB, 'A resolves the resource to B, not to a local copy')
        const local = yield* run('A', a, ['threads', 'show', threadId])
        assert.notStrictEqual(local.exitCode, 0, 'the read added no local copy of the thread')

        // Both installations are still serving and healthy on their own homes.
        for (const [who, installation] of [
          ['A', a],
          ['B', b],
        ] as const) {
          const doctor = yield* run(who, installation, ['doctor', '--json'], false)
          assert.strictEqual(doctor.exitCode, 0, doctor.stderr)
          assert.notMatch(doctor.stdout, /"worst":\s*"fail"/u, `${who} is healthy`)
        }

        yield* recordOutput({
          name: 'relay-serve-peer',
          command:
            'two notre serve processes, one loopback relay, no public URL: notre relay status (B) / notre devices pair --peer (B) / notre relay pair (A) / notre share (B) / notre accept (A) / notre threads messages (A)',
          text: transcript.join('\n').replace(/"qr": "[^"]*"/u, '"qr": "<terminal QR code of the link>"'),
          replace: [
            // The relay's own address, in each spelling the transcript carries it in.
            [relay.wsUrl.replace(/^ws:/, 'relay:'), 'relay://relay.example.com'],
            [relay.wsUrl, 'wss://relay.example.com'],
            [encodeURIComponent(relay.wsUrl), encodeURIComponent('wss://relay.example.com')],
            [/v1\/rendezvous\/([A-Za-z0-9_-]+)\//.exec(peerUrl)?.[1] ?? 'none', '<rendezvous>'],
            // One-time pairing secret: spent by the run that recorded it, and never committed either way.
            [secret, '<one-time secret>'],
            // The pairing and the device row it created are this run's own ids.
            [pairId, '<pairing>'],
            [deviceId, '<device>'],
            // Full values before the shorter forms the same ones appear as: the link carries the did percent-encoded.
            [encodeURIComponent(didB), encodeURIComponent('did:key:<B installation>')],
            [resource, 'notre://<B installation>/thread/<thread>'],
            [didOfA, 'did:key:<A participant>'],
            [didB, 'did:key:<B installation>'],
            [threadId, '<thread>'],
            [root, '<tmp>'],
            ...[...transcript.join('\n').matchAll(/"signature":"([A-Za-z0-9_-]+)"/gu)].map(match => [match[1] ?? 'none', '<signature>'] as const),
          ],
        })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Two `notre serve` processes from source and fifteen CLI processes, each booting a runtime on its own home: ~50 s
    // idle, and 112 s when the machine is shared with other checkouts' suites (measured alone at load 30, 16 cores,
    // 2026-11-30). The gates run it beside five other process-spawning files, so the budget carries that whole slack.
    300_000,
  )

  it.live(
    'with a direct host record nothing answers, the same read fails while both installations stay healthy',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-relay-serve-peer-' })
        const relay = yield* serveRelay({})
        const { a, b, publishedUrl, resource, run } = yield* session({ root, relayUrl: relay.wsUrl, publish: 'direct' })
        assert.match(publishedUrl, /^http:\/\/127\.0\.0\.1:\d+$/, 'the control publishes a direct address, not the relay')

        // The same granted read, over the address B published: nothing answers it, so A cannot reach B.
        const read = yield* run('A', a, ['threads', 'messages', resource, '--json'])
        assert.notStrictEqual(read.exitCode, 0, 'A cannot read B at a direct address nothing answers')
        assert.include(`${read.stdout}${read.stderr}`, publishedUrl, 'the failure names the address the record carried')

        // The relay is what the first case proved; the installations themselves are fine either way.
        for (const [who, installation] of [
          ['A', a],
          ['B', b],
        ] as const) {
          const doctor = yield* run(who, installation, ['doctor', '--json'])
          assert.strictEqual(doctor.exitCode, 0, doctor.stderr)
          assert.notMatch(doctor.stdout, /"worst":\s*"fail"/u, `${who} is healthy`)
          const status = yield* run(who, installation, ['relay', 'status', '--json'], false)
          assert.strictEqual(status.exitCode, 0, status.stderr)
          assert.include(status.stdout, relay.wsUrl, `${who} is still configured for the relay`)
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Its own two `notre serve` processes, the same pairing, and twelve CLI processes on their own homes: ~40 s idle, and
    // 83 s measured alone at load 30 on 16 cores (2026-11-30), beside the same five files in a gate run.
    300_000,
  )
})
