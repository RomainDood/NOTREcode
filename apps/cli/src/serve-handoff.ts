import { Host, titleProcess } from '@notrecode/host'
import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { bootRecovery, type NotrecodeConfig, recoveryConcurrency, RestartFailures, type RuntimeShape } from '@notrecode/runtime'
import { RecoveryReport, runsStart } from '@notrecode/runs/contracts'
import { ServeRestartFailed } from '@notrecode/runtime-contracts/serve-restart'
import { Clock, Config, Deferred, Duration, Effect, FileSystem, Option, Path, PubSub, Queue, Ref, Schedule, Schema, Scope, Stream } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import type { OutputShape } from './output.ts'
import { served } from './served.ts'
import { startSuccessor } from './serve-successor.ts'
import { serviceUnit } from './serve-unit.ts'

/**
 * A `notre serve` restart that interrupts nothing (plans/03-harness.md "Zero-downtime `notre serve` restart", VISION 7.20).
 *
 * The successor (`notre serve --restart`) boots its whole kernel, renames the home's `serve.lock` over with its pid, then
 * binds: the port is still the old server's, so it sends that pid SIGUSR2 and retries the bind until the old listener is
 * gone (`ServerHandoff` in `@notrecode/runtime`). The old server closes its listener (open WebSockets get 1001, and a page
 * reconnects to the same address with its stream cursors), hands its external CLI turns to their keepers
 * (`agent.external.handover`), lets every other run finish the step it is in (`runs.handover`) and exits; past its drain
 * cap it interrupts the rest, which releases their leases, and the successor resumes them all from the journal once the
 * old pid is gone. nginx's binary upgrade, pm2 `reload` and
 * Caddy's config swap keep the same shape (new first, old drains); SO_REUSEPORT is not used: Node answers ENOTSUP on
 * macOS, and on Linux it lets two homes share one port without a word.
 */

/** How long a handed-off server keeps finishing its runs before it interrupts them: `NOTRECODE_SERVE_DRAIN_MS`, else 15 min. */
const drainCap = Config.option(Config.Int('NOTRECODE_SERVE_DRAIN_MS')).pipe(
  Effect.orElseSucceed(() => Option.none<number>()),
  Effect.map(Option.match({ onNone: () => Duration.minutes(15), onSome: Duration.millis })),
)

/**
 * How long a handed-off server watches its successor before it trusts it: `server.probationMs` (default 30 s), with
 * `NOTRECODE_SERVE_PROBATION_MS` overriding it. A successor that dies before it binds or within it gets the port back.
 */
const probationOf = (config: NotrecodeConfig) =>
  Config.option(Config.Int('NOTRECODE_SERVE_PROBATION_MS')).pipe(
    Effect.orElseSucceed(() => Option.none<number>()),
    Effect.map(Option.match({ onNone: () => Duration.millis(config.server.probationMs ?? 30_000), onSome: Duration.millis })),
  )

/** How often a serving server reads whether the successor its lock names died before it asked for the port. */
const lockPoll = Schedule.spaced('1 second')

/**
 * While a server is handed off it starts nothing: its successor already runs the home's triggers, schedules and chat,
 * and two servers starting the same work would run it twice. One guard on `runs.start` covers every way new work
 * starts (a turn, a trigger, a chat message, a backlog dispatch); a run it already drives keeps going, children included,
 * because those start inside the run.
 */
const drainGate = (draining: Ref.Ref<boolean>) =>
  definePlugin({
    id: 'serve-drain-gate',
    version: '0.1.0',
    setup: Effect.succeed([
      whenLoaded(
        contribute(runsStart).admit({
          name: 'handed-off',
          guard: () =>
            Effect.map(Ref.get(draining), handedOff =>
              handedOff
                ? Verdict.deny('this `notre serve` handed its port to a successor and starts no new run; call the server at the same address again')
                : Verdict.allow,
            ),
        }),
      ),
    ]),
  })

/** How long a successor waits for the old listener to close once asked. */
const handoffWithin = Duration.seconds(10)

/** How often the draining server reads its leases, and a successor reads whether the old pid is gone. */
const drainPoll = Schedule.spaced('250 millis')

const DrivingRuns = Schema.Struct({ runIds: Schema.Array(Schema.String) })

/** The runs this process holds a live lease on; none when the runs plugin is off, so nothing is waited for. */
const driving = (kernel: KernelShape) =>
  kernel.invokeEncoded('runs.driving', {}).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(DrivingRuns)),
    Effect.map(answer => answer.runIds),
    Effect.orElseSucceed((): ReadonlyArray<string> => []),
  )

/**
 * Hands the external CLI turns this server follows through a keeper to the successor (`agent.external.handover`): their
 * CLIs keep running under their keepers and the successor re-attaches, so the drain does not wait for them. None when
 * the agent runtimes are off. With `warmOnly` (a plain stop, not a take-over), only a warm session's turn is marked: the
 * keeper keeps that CLI, while a turn's own keeper still stops its CLI when the server leaves.
 */
const handOver = (kernel: KernelShape, options: { readonly warmOnly?: boolean } = {}) =>
  kernel.invokeEncoded('agent.external.handover', options.warmOnly === true ? { warmOnly: true } : {}).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(DrivingRuns)),
    Effect.map(answer => new Set(answer.runIds)),
    Effect.orElseSucceed(() => new Set<string>()),
  )

const portOf = (url: string) => new URL(url).port

/** What a successor's bind does when the port is taken: ask the pid it replaced to let go, then retry for a while. */
const handoffTo = (previous: number) => ({
  ask: Effect.gen(function* () {
    const host = yield* Host
    yield* host.signal({ pid: previous, signal: 'SIGUSR2' })
  }),
  within: handoffWithin,
})

/**
 * A successor that renamed the lock and then died before it asked for the port (a crash at boot): the lock names a dead
 * pid while this server still serves. Take the lock back, so the home keeps exactly one server and `notre serve` refuses a
 * second one. Runs only while this server holds its port.
 */
const healLock = (options: { readonly home: string; readonly url: string; readonly out: OutputShape }) =>
  Effect.gen(function* () {
    const host = yield* Host
    const holder = yield* served.holder(options.home)
    // A successor that failed its boot cleanly removed the lock on its way out; one that crashed left its pid in it.
    if (Option.isSome(holder) && (holder.value === host.pid || (yield* host.isAlive(holder.value)))) return
    yield* served.reclaim(options.home)
    const who = Option.match(holder, { onNone: () => 'the next `notre serve`', onSome: pid => `the next \`notre serve\` (pid ${String(pid)})` })
    yield* options.out.status(`${who} stopped before it took ${options.url}; this server keeps serving it`)
  }).pipe(
    Effect.catchCause(cause => Effect.logWarning('serve: could not check the successor named in serve.lock', cause)),
    Effect.repeat(lockPoll),
    Effect.asVoid,
  )

/** What the probation watch saw: the successor died (when), or it lived through the whole window. */
type Probation = { readonly _tag: 'Died'; readonly pid: number } | { readonly _tag: 'Kept' }

/** Watches the successor for the probation window: `Died` as soon as its pid is gone, `Kept` once the window passed. */
const watchSuccessor = (options: { readonly successor: Option.Option<number>; readonly probation: Duration.Duration }) =>
  Effect.gen(function* () {
    const host = yield* Host
    if (Option.isNone(options.successor) || options.successor.value === host.pid) return { _tag: 'Kept' } satisfies Probation
    const pid = options.successor.value
    const died = yield* host.isAlive(pid).pipe(Effect.repeat({ schedule: drainPoll, while: alive => alive }), Effect.timeoutOption(options.probation))

    return Option.isSome(died) ? ({ _tag: 'Died', pid } satisfies Probation) : ({ _tag: 'Kept' } satisfies Probation)
  }).pipe(Effect.withSpan('serve handoff probation'))

/**
 * The successor died within probation: bind the address again, name this server in the lock and the served record,
 * start work again, and take back the runs the successor leased through the journal's lease fence (each one once its
 * dead owner's lease lapses, with a new claim epoch, so nothing it committed runs twice).
 */
const rollBack = (options: {
  readonly kernel: KernelShape
  readonly runtime: RuntimeShape
  readonly url: string
  readonly out: OutputShape
  readonly draining: Ref.Ref<boolean>
  readonly successor: number
  readonly hot: boolean
  readonly version: string | undefined
}) =>
  Effect.gen(function* () {
    const home = options.runtime.config.home
    yield* options.runtime.rebind
    yield* served.reclaim(home)
    yield* served.record({ home, url: options.url, hot: options.hot, version: options.version })
    yield* Ref.set(options.draining, false)
    titleProcess(`notre serve :${portOf(options.url)}`)
    yield* options.out.status(
      `the next \`notre serve\` (pid ${String(options.successor)}) died within its probation; ${options.url} is served by this server again`,
    )
    yield* bootRecovery({
      recover: options.kernel
        .invokeEncoded('runs.recover', { concurrency: recoveryConcurrency })
        .pipe(Effect.flatMap(Schema.decodeUnknownEffect(RecoveryReport))),
    })
  }).pipe(Effect.withSpan('serve handoff rollback'))

/** `a4f1b8f1` from a checkout's `0.0.3 (source a4f1b8f1fbec)`, else the version as recorded. */
const shortVersion = (version: string | undefined) => (version === undefined ? 'unknown' : (/\(source ([\da-f]{8})/u.exec(version)?.[1] ?? version))

const clockOf = (at: number) => {
  const date = new Date(at)
  return [date.getHours(), date.getMinutes(), date.getSeconds()].map(part => String(part).padStart(2, '0')).join(':')
}

/**
 * The line the terminal that ran the old server keeps once its successor proved itself (owner 2026-12-11: a restart left
 * only "handed … to pid …" and "stopped …", so nothing said when the server came back nor on which build).
 */
const restartedLine = (input: { readonly at: number; readonly from: string | undefined; readonly to: string | undefined; readonly pid: string }) =>
  `restarted ${clockOf(input.at)} · ${shortVersion(input.from)} → ${shortVersion(input.to)} · ${input.pid}`

/**
 * The old server's side, raced against its stop signals: on SIGUSR2 it stops starting work, lets the port go, retitles
 * itself for whoever reads a process list (golden rule 13: it names the server it handed over to), and watches its
 * successor through probation. A successor that dies in that window gets the port back from this server (`rollBack`),
 * which then serves on as before. Otherwise it returns once its runs finished or the cap passed; its caller's scope then
 * closes as on any stop, which interrupts what is left and releases its leases.
 */
const whenHandedOff = (options: {
  readonly kernel: KernelShape
  readonly runtime: RuntimeShape
  readonly url: string
  readonly out: OutputShape
  readonly draining: Ref.Ref<boolean>
  readonly hot: boolean
  readonly version: string | undefined
}) =>
  Effect.gen(function* () {
    const host = yield* Host
    const home = options.runtime.config.home
    // One subscription for the server's life: a SIGUSR2 between two takeovers is queued, never the default (exit).
    const asked = yield* Queue.unbounded<void>()
    yield* host.onSignal('SIGUSR2').pipe(
      Stream.runForEach(() => Queue.offer(asked, undefined)),
      Effect.forkScoped,
    )
    const probation = yield* probationOf(options.runtime.config)
    for (;;) {
      yield* Effect.raceFirst(Queue.take(asked), healLock({ home, url: options.url, out: options.out }))
      const successor = yield* served.holder(home)
      const next = Option.match(successor, { onNone: () => 'its successor', onSome: pid => `pid ${String(pid)}` })
      yield* Ref.set(options.draining, true)
      yield* options.runtime.release
      titleProcess(`notre serve :${portOf(options.url)} draining for ${next}`)
      yield* options.out.status(`handed ${options.url} to ${next}; watching it for ${Duration.format(probation)} before trusting it`)
      const watched = yield* watchSuccessor({ successor, probation })
      if (watched._tag === 'Died') {
        yield* rollBack({ ...options, successor: watched.pid })
        continue
      }
      const cap = yield* drainCap
      // A unit's main process until now: the unit keeps supervising the server that serves (`./serve-unit.ts`).
      if (Option.isSome(successor)) yield* serviceUnit.handMainPid(successor.value)
      // The successor proved itself: it starts the trigger supervisor, the chat listener and the relay connection now, so
      // this server stops its own. CLI turns move to it through their keepers, and every other run finishes the step it is
      // in and stops at the next one, its lease released for the successor (`runs.handover`); the drain then waits for
      // steps, not whole turns.
      yield* options.runtime.stopBackground
      const handed = yield* handOver(options.kernel)
      // The runs this server was driving when it handed over, not what a fresh read finds once they released their
      // leases at the step boundary: that read answered 0 while three turns were mid-step (2026-12-15 11:47).
      const handover = yield* options.kernel.invokeEncoded('runs.handover', {}).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(DrivingRuns)),
        Effect.orElseSucceed((): typeof DrivingRuns.Type => ({ runIds: [] })),
      )
      const own = handover.runIds.filter(id => !handed.has(id))
      const successorVersion = Option.flatMap(yield* served.recorded(home).pipe(Effect.orElseSucceed(() => Option.none())), record =>
        Option.fromNullishOr(record.version),
      )
      yield* options.out.status(
        restartedLine({ at: yield* Clock.currentTimeMillis, from: options.version, to: Option.getOrUndefined(successorVersion), pid: next }),
      )
      // A restart that serves forgets the one that failed before it.
      yield* RestartFailures.clear(home).pipe(Effect.ignore)
      yield* options.out.status(
        `${next} passed its probation${handed.size === 0 ? '' : ` and re-attaches to ${String(handed.size)} CLI turn(s)`}; finishing the current step of ${String(own.length)} run(s) before exiting (at most ${Duration.format(cap)})`,
      )
      if (own.length === 0) return
      const left = yield* driving(options.kernel).pipe(
        Effect.map(ids => ids.filter(id => !handed.has(id))),
        Effect.repeat({ schedule: drainPoll, until: ids => ids.length === 0 }),
        Effect.timeoutOption(cap),
      )
      if (Option.isNone(left)) yield* options.out.status(`drain cap reached: interrupting what this server still drives; ${next} resumes it from the journal`)
      return
    }
  }).pipe(Effect.withSpan('serve handoff drain'))

/**
 * The successor's side of probation: the trigger supervisor, the chat listener and the relay connection start once the
 * server it replaced trusts it (the same window that server watches) or is gone, so they never run in both and a rollback
 * leaves them where they were.
 */
const startBackgroundWhenTrusted = (options: { readonly runtime: RuntimeShape; readonly previous: number }) =>
  Effect.gen(function* () {
    const host = yield* Host
    const probation = yield* probationOf(options.runtime.config)
    yield* Effect.raceFirst(Effect.sleep(probation), host.isAlive(options.previous).pipe(Effect.repeat({ schedule: drainPoll, while: alive => alive })))
    yield* options.runtime.startBackground
  }).pipe(Effect.withSpan('serve takeover background'))

/**
 * A serving server's catch-up pass for the runs no project claims: one started over HTTP records no project, so the
 * project-scoped pass at boot never lists it, and a warm turn's keeper can outlive the server that drove it. After a
 * take-over it also waits for the replaced pid to leave first: that server's drives still hold their leases until then.
 */
const recoverUnclaimed = (options: { readonly kernel: KernelShape; readonly previous: number | undefined; readonly scope: Scope.Scope }) =>
  Effect.gen(function* () {
    const host = yield* Host
    if (options.previous !== undefined) yield* host.isAlive(options.previous).pipe(Effect.repeat({ schedule: drainPoll, while: alive => alive }))
    // Every run the previous server drove, whatever project it recorded: one started over HTTP records none, and a
    // project-scoped pass (the boot's) never lists it.
    const invocation = yield* CurrentInvocation
    const { project: _project, ...unscoped } = invocation.scope
    const recover = options.kernel
      .invokeEncoded('runs.recover', {})
      .pipe(withInvocation({ ...invocation, scope: unscoped }), Effect.flatMap(Schema.decodeUnknownEffect(RecoveryReport)))
    // The pass adopts a run by driving it to its end, and an external turn is minutes or hours: it runs in this server's
    // scope (bootRecovery forks it, and its lease watch re-passes a run the dead server still leased), never under a
    // timeout. A pass cut at a fixed cap released the adopted run's lease and left it `running` with no driver, which is
    // the 2026-12-12 stuck warm turn: the keeper kept the CLI and nothing ever read its answer.
    // The watch has to outlive this fiber (a pass rides an adopted run to its end), so it is forked into the server's
    // own scope rather than a scope of ours.
    yield* bootRecovery({ recover }).pipe(Effect.provideService(Scope.Scope, options.scope))
  }).pipe(Effect.withSpan('serve takeover recover'))

/**
 * `serve.restart` in the `notre serve` process (the runtime plugin defines it everywhere and answers "no server here"
 * elsewhere): start the successor on the address this server bound, once it is bound: a `--hot` core save made while this
 * server still boots (a successor itself) hands over as soon as it serves. A successor that dies while this server still
 * holds the address (before it asked for it, or rolled back) is published on `servingAgain`. Its services and scope are
 * captured once, so the effect the runtime holds needs none.
 */
const restartWith = Effect.fn('serve restart prepare')(function* (options: {
  readonly home: string
  readonly address: Deferred.Deferred<string>
  readonly ownerPipe: boolean
  readonly hot: boolean
  readonly profile?: string | undefined
  readonly draining: Ref.Ref<boolean>
  readonly servingAgain: PubSub.PubSub<void>
}) {
  const services = yield* Effect.context<FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner>()
  const host = yield* Host
  const scope = yield* Effect.scope
  /**
   * Once `pid` is gone, waits until this server serves again (it never let go, or rolled back), then records why the
   * successor stopped from what it printed since `offset`, so the Update panel says the restart failed and why (owner
   * 2026-12-14: it kept saying "restart the server to run it"). One it handed to for good never comes back here.
   */
  const watchSuccessor = Effect.fn('serve successor watch')(function* (started: { readonly pid: number; readonly log: string; readonly offset: number }) {
    yield* host.isAlive(started.pid).pipe(Effect.repeat({ schedule: drainPoll, while: alive => alive }))
    yield* Ref.get(options.draining).pipe(Effect.repeat({ schedule: drainPoll, until: handedOff => !handedOff }))
    const said = RestartFailures.describe({
      output: yield* RestartFailures.outputSince(started.log, started.offset),
      log: started.log,
      retry: 'press Retry restart in the Update panel, or run `notre serve --restart`',
    })
    yield* RestartFailures.write(options.home, { at: yield* Clock.currentTimeMillis, nextPid: started.pid, target: null, ...said, log: started.log }).pipe(
      Effect.ignore,
    )
    yield* PubSub.publish(options.servingAgain, undefined)
  })
  const unit = yield* serviceUnit.current

  return Effect.gen(function* () {
    // launchd cannot hand an agent's process over: a successor started here would leave the agent unsupervised.
    if (unit !== undefined && host.platform === 'darwin')
      return yield* new ServeRestartFailed({
        message: `this server runs under the launchd agent ${unit}, which a successor started from inside it would leave`,
        hint: 'Run `notre serve --restart` in a terminal: it restarts the agent, which drains this server and starts the next one.',
      })
    const url = yield* Deferred.await(options.address)
    const path = yield* Path.Path
    const offset = yield* RestartFailures.logSize(path.join(options.home, 'logs', 'serve.log'))
    const started = yield* startSuccessor({
      home: options.home,
      url,
      previousPid: host.pid,
      ownerPipe: options.ownerPipe,
      hot: options.hot,
      profile: options.profile,
    })
    yield* Effect.forkIn(watchSuccessor({ pid: started.nextPid, log: started.log, offset }), scope)

    return started
  }).pipe(Effect.provideContext(services), Effect.provideService(Host, host))
})

export const serveHandoff = {
  handoffTo,
  handOver,
  driving,
  whenHandedOff,
  recoverUnclaimed,
  startBackgroundWhenTrusted,
  restartWith,
  drainGate,
  restartedLine,
} as const
