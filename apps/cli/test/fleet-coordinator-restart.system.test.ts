import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeSocketServer from '@effect/platform-node/NodeSocketServer'
import { assert, describe, it } from '@effect/vitest'
import { ChildProcess } from 'effect/process'
import { ChildProcessSpawner } from 'effect/process'
import { Effect, FileSystem, Option, Path, Ref, Schedule, Schema, Stream } from 'effect'

/**
 * The persistent coordinator lane, proved without a service manager: a coordinator (`notre serve`) and a worker
 * (`notre worker join`) as real OS processes on disposable homes, and the two claims the systemd unit and the launchd agent
 * rest on ([docs/guide/fleet-coordinator-service.md](../../../docs/guide/fleet-coordinator-service.md)).
 *
 * 1. **A restart preserves the attempt.** One submitted landing is one queue row with one attempt. The coordinator is
 *    stopped (SIGTERM — the clean drain `systemctl --user restart` performs) and started again on the same home and the
 *    same two ports: the row is that same row with that same attempt, and the worker reclaims its lease with the
 *    credential it kept, because the coordinator remembers the rejoin tokens it handed out
 *    (`<home>/data/fleet/rejoin-tokens.json`) and the worker keeps its own
 *    (`<home>/workers/<id>/join-credential.json`).
 * 2. **A drain is intentional, so nothing relaunches it.** `fleet.drain` disconnects the worker, which exits 0 with the
 *    command that brings the machine back and drops the spent credential. A unit with `Restart=on-failure` (systemd) or
 *    `KeepAlive`/`SuccessfulExit` false (launchd) therefore leaves it stopped, and this fixture does what such a
 *    supervisor does on a clean exit: nothing.
 *
 * The red this was written against: a worker whose home does not outlive its process (the `$TMPDIR` fallback of
 * `homeFor`) cannot rejoin, and a fixture that restarts on a clean exit undoes the drain. 240 s bounds a hang, and every
 * wait is a signal — a printed line, a fleet status, a dead process — never a fixed sleep.
 */

const identity = {
  GIT_AUTHOR_NAME: 'Notrecode Test',
  GIT_AUTHOR_EMAIL: 'test@notrecode.local',
  GIT_COMMITTER_NAME: 'Notrecode Test',
  GIT_COMMITTER_EMAIL: 'test@notrecode.local',
  JJ_USER: 'Notrecode Test',
  JJ_EMAIL: 'test@notrecode.local',
}

/** The CLI entry this worktree runs, so the coordinator and the worker are the binary a service file would exec. */
const cliMain = (path: Path.Path) => path.join(import.meta.dirname, '..', 'src', 'main.ts')

/** Where `notre worker join` keeps the credential a reboot rejoins with: `NOTRECODE_HOME/workers/<id>` (`homeFor`). */
const joinCredentialOf = (path: Path.Path, home: string) => path.join(home, 'workers', 'w1', 'join-credential.json')

/**
 * One child whose streams are collected into one text a test can read at any time, shelled into the caller's scope: the
 * scope ends it, so no coordinator or worker outlives the test that started it.
 */
const startProcess = (input: { readonly args: ReadonlyArray<string>; readonly env: Readonly<Record<string, string>>; readonly cwd: string }) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const text = yield* Ref.make('')
    const handle = yield* spawner.spawn(
      ChildProcess.make(globalThis.process.execPath, [cliMain(path), ...input.args], {
        env: { ...identity, ...input.env },
        extendEnv: true,
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
        cwd: input.cwd,
      }),
    )
    const collect = <E>(stream: Stream.Stream<Uint8Array, E>) =>
      stream.pipe(
        Stream.decodeText(),
        Stream.runForEach(chunk => Ref.update(text, current => current + chunk)),
        Effect.ignore,
      )
    yield* Effect.forkScoped(Effect.all([collect(handle.stdout), collect(handle.stderr)], { concurrency: 'unbounded' }))

    return {
      /** Everything it wrote so far. */
      output: Ref.get(text),
      /** Ends it the way a service manager stops a unit: `SIGTERM`, then the code it exited with. */
      stop: Effect.gen(function* () {
        yield* Effect.ignore(handle.kill({ killSignal: 'SIGTERM' }))

        return Number(yield* handle.exitCode)
      }),
      /** The code it exited with, waiting for it to end on its own. */
      exitCode: handle.exitCode.pipe(Effect.map(code => Number(code))),
    }
  })

/** One `notre` command run to completion as its own process: the submitting terminal, and every read this test makes. */
const runCli = (input: { readonly home: string; readonly project: string; readonly args: ReadonlyArray<string> }) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const [code, stdout, stderr] = yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(globalThis.process.execPath, [cliMain(path), ...input.args], {
            env: { HOME: input.home, NOTRECODE_HOME: input.home, NOTRECODE_PROJECT: input.project, ...identity },
            extendEnv: true,
            stdin: 'ignore',
            stdout: 'pipe',
            stderr: 'pipe',
          }),
        )
        return yield* Effect.all(
          [handle.exitCode, handle.stdout.pipe(Stream.decodeText, Stream.mkString), handle.stderr.pipe(Stream.decodeText, Stream.mkString)],
          { concurrency: 3 },
        )
      }),
    )

    return { code: Number(code), stdout, stderr, output: `${stdout}${stderr}` }
  })

/** One `git` command in the scratch project; a non-zero exit is a fixture that cannot be trusted, so it dies. */
const git = (input: { readonly args: ReadonlyArray<string>; readonly cwd: string }) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const [code, stdout] = yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make('git', [...input.args], { cwd: input.cwd, env: identity, extendEnv: true, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' }),
        )
        return yield* Effect.all([handle.exitCode, handle.stdout.pipe(Stream.decodeText, Stream.mkString)], { concurrency: 2 })
      }),
    )
    if (Number(code) !== 0) return yield* Effect.die(new Error(`git ${input.args.join(' ')} exited ${code}`))

    return stdout.trim()
  })

/**
 * The first JSON value in a command's output: `--json` prints the operation's own value and a command may add one human
 * line after it (the enrollment's "bound to …, spent by its first join"). Read by bracket depth, so a `}` inside a string
 * never ends it early.
 */
const firstJson = (text: string): Option.Option<unknown> => {
  const start = text.search(/[[{]/u)
  if (start < 0) return Option.none()
  const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = start; index < text.length; index++) {
    const char = text[index]
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') {
      inString = true
      continue
    }
    if (char === '[' || char === '{') depth += 1
    if (char !== ']' && char !== '}') continue
    depth -= 1
    if (depth === 0) return decode(text.slice(start, index + 1))
  }
  return Option.none()
}

/** `fleet.workers --json`: one row per live session, and whether the coordinator has stopped placing work on it. */
const workerRow = Schema.Struct({ id: Schema.String, draining: Schema.Boolean })
type WorkerRow = typeof workerRow.Type
const decodeWorkers = Schema.decodeUnknownOption(Schema.Array(workerRow))

/** `integrations.list --json`: the queue's rows, with the attempt count a restart must not add to. */
const entryRow = Schema.Struct({ id: Schema.String, status: Schema.String, attempts: Schema.Number, runId: Schema.NullOr(Schema.String) })
type EntryRow = typeof entryRow.Type
const decodeEntries = Schema.decodeUnknownOption(Schema.Array(entryRow))

/** `fleet.enroll --json`: the address a worker dials, and the token it spends on its first join. */
const Enrollment = Schema.Struct({ url: Schema.String, token: Schema.String })
const decodeEnrollment = Schema.decodeUnknownOption(Enrollment)

/** The enrollment one `notre fleet enroll --json` answered, refusing anything else rather than guessing. */
const enrollmentOf = (ran: { readonly stdout: string }) => {
  const decoded = Option.flatMap(firstJson(ran.stdout), decodeEnrollment)
  if (Option.isNone(decoded)) assert.fail(`notre fleet enroll --json printed no enrollment: ${ran.stdout}`)
  return decoded.value
}

/** The live sessions one `notre fleet workers --json` answered, and none while the command itself still fails. */
const workersOf = (ran: { readonly stdout: string }): ReadonlyArray<WorkerRow> =>
  Option.getOrElse(Option.flatMap(firstJson(ran.stdout), decodeWorkers), (): ReadonlyArray<WorkerRow> => [])

/** The queue rows one `notre integrations list --json` answered, and none while the command itself still fails. */
const entriesOf = (ran: { readonly stdout: string }): ReadonlyArray<EntryRow> =>
  Option.getOrElse(Option.flatMap(firstJson(ran.stdout), decodeEntries), (): ReadonlyArray<EntryRow> => [])

/** Repeats a probe until it answers, failing with what the test was waiting for instead of a bare timeout. */
const waitUntil = <E, R>(label: string, probe: Effect.Effect<boolean, E, R>) =>
  probe.pipe(
    Effect.repeat({ until: (ready: boolean) => ready, schedule: Schedule.spaced('200 millis') }),
    Effect.timeoutOption('30 seconds'),
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.sync(() => assert.fail(`waited 30 s for ${label}`)),
        onSome: () => Effect.void,
      }),
    ),
  )

/** A port nothing listens on: bound once here, then released so the coordinator can take it. */
const freePort = Effect.scoped(
  Effect.gen(function* () {
    const server = yield* NodeSocketServer.makeWebSocket({ port: 0, host: '127.0.0.1' })

    const address = server.address
    return address._tag === 'InetAddressV4' || address._tag === 'InetAddressV6' ? address.port : 0
  }),
)

describe('the persistent fleet coordinator lane', () => {
  // 240 s: two coordinators, two workers and a jj workspace, each a real OS process; nothing here asserts speed.
  it.live(
    'a hosted lease survives a coordinator restart as one attempt, and a drained worker stays down',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fleet-lane-' }))
        const home = path.join(root, 'home')
        const project = path.join(root, 'project')
        const dirs = { home, project }
        const fleetPort = yield* freePort
        const cli = (args: ReadonlyArray<string>) => runCli({ ...dirs, args })

        // Trusted (a scratch home has nobody to answer a trust question), the coordinator hosted by `notre serve` because
        // `fleet.enabled` says so, and the integration queue on: the row this test restarts under.
        yield* fs.makeDirectory(home, { recursive: true })
        yield* fs.writeFileString(
          path.join(home, 'config.json'),
          JSON.stringify({
            trust: { default: 'trusted' },
            // An ephemeral bind would move the coordinator on every restart while the worker keeps dialling the address
            // it was given, so the listen port is pinned here — what a service file's `plugins.builtin.fleet.config.listen.port` does.
            plugins: {
              builtin: {
                fleet: {
                  enabled: true,
                  config: { minFreeDiskMb: 256, leaseTtlMs: 4_000, heartbeatMs: 1_000, listen: { host: '127.0.0.1', port: fleetPort } },
                },
                'integration-queue': { enabled: true },
              },
            },
          }),
        )

        // One commit on `main` and no remote at all: the base this queue lands on is local, and nothing can push.
        yield* fs.makeDirectory(project, { recursive: true })
        yield* git({ args: ['init', '-q', '-b', 'main', '.'], cwd: project })
        yield* fs.writeFileString(path.join(project, 'README.md'), 'base\n')
        yield* git({ args: ['add', '.'], cwd: project })
        yield* git({ args: ['commit', '-qm', 'base'], cwd: project })

        const serveEnv = { HOME: home, NOTRECODE_HOME: home, NOTRECODE_PROJECT: project }
        /** The coordinator as the unit runs it: `serve`, this home, bound to a port a restart can take again. */
        const startCoordinator = (port: number) =>
          startProcess({ args: ['serve', '--no-hot', '--host', '127.0.0.1', '--port', String(port)], env: serveEnv, cwd: project })
        const awaitAddress = (coordinator: { readonly output: Effect.Effect<string> }) =>
          Effect.gen(function* () {
            yield* waitUntil('`notre serve` to print the address it bound', coordinator.output.pipe(Effect.map(text => /^ws:\/\//mu.test(text))))
            const text = yield* coordinator.output

            const line = text.split('\n').find(candidate => candidate.startsWith('ws://')) ?? ''
            return Number(line.slice(line.lastIndexOf(':') + 1))
          })
        const workers = cli(['fleet', 'workers', '--json']).pipe(Effect.map(ran => workersOf(ran)))

        // ── The lane comes up: a coordinator, then a worker that joins with the token a person issued. ──
        const first = yield* startCoordinator(0)
        const servePort = yield* awaitAddress(first)
        assert.isAbove(servePort, 0, 'the first coordinator bound an ephemeral port, which this test then pins')

        const enrolled = yield* cli(['fleet', 'enroll', '--worker-id', 'w1', '--json'])
        assert.strictEqual(enrolled.code, 0, `notre fleet enroll failed: ${enrolled.output}`)
        const enrollment = enrollmentOf(enrolled)
        assert.include(enrollment.url, `:${fleetPort}`, 'the coordinator answers on the port the config pins')

        const firstWorker = yield* startProcess({
          args: ['worker', 'join', enrollment.url, '--id', 'w1', '--token', enrollment.token],
          env: serveEnv,
          cwd: project,
        })
        yield* waitUntil('the worker to appear in `notre fleet workers`', workers.pipe(Effect.map(rows => rows.length === 1)))

        // The credential the machine keeps: owner-only, bound to this coordinator's origin and this worker id.
        const credential = joinCredentialOf(path, home)
        yield* waitUntil('the worker to record its join credential', fs.exists(credential))
        const credentialBefore = yield* fs.readFileString(credential)
        assert.include(credentialBefore, enrollment.url, 'the record names the coordinator it belongs to')
        assert.include(credentialBefore, '"workerId":"w1"', 'and the worker id it was issued for')

        // ── One queue row, submitted by its own short-lived client and landed by the coordinator. ──
        const created = yield* cli(['threads', 'new', 'persistent lane'])
        assert.strictEqual(created.code, 0, `notre threads new failed: ${created.output}`)
        const thread = created.stdout.trim().split('\n')[0] ?? ''
        assert.isNotEmpty(thread, `notre threads new printed nothing: ${created.output}`)
        const workspace = yield* cli(['workspaces', 'create', thread])
        assert.strictEqual(workspace.code, 0, `notre workspaces create failed: ${workspace.output}`)
        const workspacePath = workspace.stdout.trim().split('\n')[0] ?? ''
        yield* fs.writeFileString(path.join(workspacePath, 'lane.txt'), 'persistent lane\n')
        const snapshotted = yield* cli(['workspaces', 'snapshot', thread, '--message', 'persistent lane'])
        assert.strictEqual(snapshotted.code, 0, `notre workspaces snapshot failed: ${snapshotted.output}`)

        const queued = yield* cli(['integrations', 'enqueue', thread])
        assert.strictEqual(queued.code, 0, `notre integrations enqueue failed: ${queued.output}`)

        const entries = cli(['integrations', 'list', '--json']).pipe(Effect.map(ran => entriesOf(ran)))
        yield* waitUntil(
          'the queue to settle its one entry',
          entries.pipe(Effect.map(rows => rows.length === 1 && rows[0]?.status !== 'queued' && rows[0]?.status !== 'running')),
        )
        const settled = (yield* entries)[0]
        if (settled === undefined) return yield* Effect.die(new Error('the queue lost the entry it just landed'))
        assert.strictEqual(settled.attempts, 1, `one submission is one attempt, whatever it settled as: ${settled.status}`)
        assert.isNotNull(settled.runId, 'the entry owns the durable run that worked it')
        // Nothing was published anywhere: the base moved locally, and there is no remote to push it to.
        assert.strictEqual(yield* git({ args: ['remote'], cwd: project }), '', 'the project has no remote at all')

        // ── The restart a unit performs: same home, same serve port, same coordinator port. ──
        assert.strictEqual(yield* first.stop, 0, '`notre serve` drains and exits 0, which is why Restart=on-failure is enough')
        const second = yield* startCoordinator(servePort)
        assert.strictEqual(yield* awaitAddress(second), servePort, 'the restarted coordinator took the port it had before')

        // The worker comes back on the credential it kept: no enrollment token is minted or passed anywhere here.
        yield* waitUntil(
          'the worker to reclaim its lease on the restarted coordinator',
          workers.pipe(Effect.map(rows => rows.length === 1 && rows[0]?.id === 'w1' && rows[0]?.draining === false)),
        )
        // The coordinator hands a fresh rejoin token to every `Welcome`, so the record's token changes; what does not is
        // the machine's standing — the same home, the same worker id, the same coordinator, and no token minted for it.
        const credentialAfter = yield* fs.readFileString(credential)
        assert.include(credentialAfter, enrollment.url, 'the credential is still bound to the same coordinator')
        assert.include(credentialAfter, '"workerId":"w1"', 'and to the same worker id')
        assert.include(
          yield* firstWorker.output,
          'rejoined',
          `the worker presented the rejoin token it kept instead of a new enrollment: ${yield* firstWorker.output}`,
        )

        const afterRestart = yield* entries
        assert.strictEqual(afterRestart.length, 1, 'the queue still holds exactly the row it was given')
        assert.strictEqual(afterRestart[0]?.id, settled.id, 'the same row, not one the recovery enqueued again')
        assert.strictEqual(afterRestart[0]?.attempts, 1, 'the restart spent no second attempt on it')
        assert.strictEqual(afterRestart[0]?.runId, settled.runId, 'and the one durable run that worked it still owns it')
        assert.strictEqual(afterRestart[0]?.status, settled.status, 'nothing re-claimed a settled entry')

        // ── A worker restart is the persisted join, and a drain is the one exit a supervisor must not undo. ──
        // A killed worker is the failure a unit restarts (`Restart=on-failure`), so this one is signalled, not drained:
        // its socket close ends the session at once, and the machine then rejoins with no token at all.
        yield* firstWorker.stop
        yield* waitUntil('the killed worker to leave the fleet', workers.pipe(Effect.map(rows => rows.length === 0)))
        const relaunched = yield* startProcess({ args: ['worker', 'join', enrollment.url, '--id', 'w1'], env: serveEnv, cwd: project })
        yield* waitUntil(
          'the worker to come back with the credential it kept, and no token',
          workers.pipe(Effect.map(rows => rows.length === 1 && rows[0]?.id === 'w1')),
        )
        assert.include(yield* relaunched.output, 'joined', `a home with a credential joins without a token: ${yield* relaunched.output}`)

        const drained = yield* cli(['fleet', 'drain', 'w1', '--confirm'])
        assert.strictEqual(drained.code, 0, `notre fleet drain failed: ${drained.output}`)
        assert.include(drained.output, 'drained w1', 'the coordinator says what it drained')
        assert.include(drained.output, 'notre fleet enroll', 'and names the command that brings the machine back')

        assert.strictEqual(yield* relaunched.exitCode, 0, 'a drained worker exits cleanly — the exit `Restart=on-failure` leaves alone')
        assert.isFalse(yield* fs.exists(credential), 'the drain spends the credential the machine joined with')
        yield* waitUntil('the drained worker to leave the fleet', workers.pipe(Effect.map(rows => rows.length === 0)))

        // Two claims, both about a supervisor: the fixture relaunches nothing, because `Restart=on-failure` and
        // `KeepAlive`/`SuccessfulExit` false leave a zero exit alone; and a supervisor that relaunched anyway (`Restart=always`)
        // would find the machine out, because the drain revoked the token and dropped the credential. The second is what
        // makes the first safe, so it is asserted rather than assumed.
        const afterDrain = yield* cli(['worker', 'join', enrollment.url, '--id', 'w1'])
        assert.isAbove(afterDrain.code, 0, `a drained machine has nothing left to rejoin with: ${afterDrain.output}`)
        assert.include(afterDrain.output, 'holds no join credential', 'and the refusal names the token it needs instead')
        assert.include(afterDrain.output, 'notre fleet enroll', 'with the one command that mints it')
        assert.strictEqual((yield* workers).length, 0, 'a reluctant restart stays out of the fleet until a person enrolls it again')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    { timeout: 240_000 },
  )
})
