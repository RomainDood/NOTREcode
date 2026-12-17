import { Host } from '@notrecode/host'
import { serveRestart } from '@notrecode/runtime-contracts/serve-restart'
import { RestartFailures } from '@notrecode/runtime'
import { Clock, Duration, Effect, Option, Path, Schedule } from 'effect'
import type { BrowserOpener } from '../browser-open.ts'
import { diskConfig } from '../disk-config.ts'
import { cliErrors } from '../errors.ts'
import { loginLinkFor, loginLinkLine } from '../login-link.ts'
import { Output } from '../output.ts'
import { projectPath } from '../project.ts'
import { ServerCalls, thinServerTarget } from '../remote.ts'
import { served, type LiveServer } from '../served.ts'
import { startSuccessor } from '../serve-successor.ts'
import { serviceUnit } from '../serve-unit.ts'
import { buildKey } from '../shared-server/build-id.ts'
import { ServerHttp } from '../server-call.ts'
import { CliSettings } from '../settings.ts'

/**
 * How long `notre serve` waits for the next server to serve: `server.restartReadyMs`, 2 minutes by default. A host
 * that booted the successor on a loaded machine can take longer, and the wait is a setting rather than a fixed number.
 */
const readyWithin = Effect.gen(function* () {
  const disk = yield* diskConfig({ project: yield* projectPath })

  return Duration.millis(disk.config.server.restartReadyMs)
}).pipe(Effect.catchCause(() => Effect.succeed(Duration.minutes(2))))

/**
 * Where the next server is: serving (the home's record names its pid and answers `/health`), gone, or still booting. A
 * launchd agent's restart names no pid beforehand: any server but the previous one is the next.
 */
const nextServer = Effect.fn('serve replace ready')(function* (options: {
  readonly home: string
  readonly previousPid: number
  readonly nextPid: number | undefined
}) {
  const live = yield* served.liveServer(options.home)

  const next = options.nextPid
  if (Option.isSome(live) && (next === undefined ? live.value.pid !== options.previousPid : live.value.pid === next)) return live.value
  if (next === undefined) return 'booting' as const
  return (yield* (yield* Host).isAlive(next)) ? ('booting' as const) : ('gone' as const)
})

/**
 * The next server of a home a service unit serves, started so the unit keeps supervising it (`../serve-unit.ts`):
 * systemd's by the running server itself (`serve.restart`, inside the unit's cgroup, with the unit's own entry), launchd's
 * by restarting the agent.
 */
const startUnderUnit = Effect.fn('serve replace unit')(function* (options: { readonly live: LiveServer; readonly unit: string; readonly home: string }) {
  const host = yield* Host
  const path = yield* Path.Path
  if (host.platform === 'darwin') {
    const run = yield* serviceUnit.kickstart(options.unit).pipe(Effect.mapError(cliErrors.renderError))
    if (run.exitCode !== 0)
      return yield* cliErrors.failure(
        `launchctl kickstart -k answered ${String(run.exitCode)} for ${options.unit}: ${run.stderr.trim()}`,
        `Read why with \`launchctl print gui/$(id -u)/${options.unit}\`, fix what it reports, then run \`notre serve --restart\`.`,
      )
    return { previousPid: options.live.pid, nextPid: undefined, url: options.live.url, log: path.join(options.home, 'logs', 'serve.log') }
  }
  const target = yield* thinServerTarget({ url: options.live.url })
  if (Option.isNone(target))
    return yield* cliErrors.failure(
      `could not resolve credentials for the \`notre serve\` ${options.unit} runs at ${options.live.url}`,
      `Check this home's server.tokens, or restart the unit with \`systemctl --user restart ${options.unit}\`.`,
    )
  return yield* ServerCalls.rendered(target.value, serveRestart, {})
})

const serverVersion = Effect.fn('serve restart version')(function* (server: LiveServer) {
  if (server.version !== undefined) return server.version
  const found = yield* served.versionOf(
    Effect.gen(function* () {
      const target = yield* thinServerTarget({ url: server.url })
      if (Option.isNone(target)) return undefined
      return yield* ServerHttp.post(target.value, 'installation.version', {})
    }),
  )

  return Option.getOrNull(found)
})

/**
 * `notre serve` meeting another build (or `--restart`): start a successor on this CLI's build that takes the port over while
 * the running one finishes its turns, wait until it serves, then print the version change and a one-use link and exit.
 */
export const replaceServe = Effect.fn('serve replace command')(function* (options: {
  readonly live: LiveServer
  readonly open: boolean
  readonly opener: BrowserOpener
  /** The test owner pipe this command holds: the successor inherits it, so the test that started this owns that one too. */
  readonly ownerPipe: boolean
  readonly hot: boolean
  /** The user profile the next server boots with (`--profile` on this command or the running server's environment). */
  readonly profile: string | undefined
}) {
  const out = yield* Output
  const settings = yield* CliSettings
  const home = yield* served.home
  const previousVersion = yield* serverVersion(options.live)
  const unit = options.live.unit
  const path = yield* Path.Path
  // What the next server prints lands after this point of the log: read alone if it stops before it serves.
  const logOffset = yield* RestartFailures.logSize(path.join(home, 'logs', 'serve.log'))
  const started =
    unit === undefined
      ? yield* startSuccessor({
          home,
          url: options.live.url,
          previousPid: options.live.pid,
          hot: options.hot,
          profile: options.profile,
          ownerPipe: options.ownerPipe,
        }).pipe(Effect.mapError(cliErrors.renderError))
      : yield* startUnderUnit({ live: options.live, unit, home })
  const nextLabel =
    started.nextPid === undefined ? `the next \`notre serve\` ${unit ?? ''}`.trim() : `the next \`notre serve\` (pid ${String(started.nextPid)})`
  const within = yield* readyWithin
  const ready = yield* nextServer({ home, previousPid: started.previousPid, nextPid: started.nextPid }).pipe(
    Effect.repeat({ schedule: Schedule.spaced('250 millis'), while: state => state === 'booting' }),
    Effect.timeoutOption(within),
    Effect.map(Option.getOrUndefined),
  )
  // A unit that ran this command supervises the server that serves rather than ending with this process
  // (`../serve-unit.ts`): the successor once it serves (the old server hands it the same main pid after probation, so the
  // order of the two never matters), else the server this command found, which keeps serving.
  yield* serviceUnit.adoptServer({ pid: ready !== undefined && ready !== 'booting' && ready !== 'gone' ? ready.pid : started.previousPid, unit })
  // The running server takes its port back from a successor that died, so the person learns it at once, not in 2 minutes.
  // Its own error and hint, inline and recorded for the Update panel: "read the log" hid why (owner 2026-12-14).
  if (ready === 'gone') {
    const said = RestartFailures.describe({
      output: yield* RestartFailures.outputSince(started.log, logOffset),
      log: started.log,
      retry: 'run `notre serve --restart`',
    })
    yield* RestartFailures.write(home, { at: yield* Clock.currentTimeMillis, nextPid: started.nextPid ?? null, target: null, ...said, log: started.log }).pipe(
      Effect.ignore,
    )
    return yield* cliErrors.failure(
      `${nextLabel} stopped before it served ${started.url}: ${said.error}; pid ${String(started.previousPid)} keeps serving`,
      said.hint,
    )
  }
  if (ready === undefined || ready === 'booting')
    return yield* cliErrors.failure(
      `${nextLabel} did not serve ${started.url} within ${Duration.format(within)}; pid ${String(started.previousPid)} keeps serving`,
      `Read why in ${started.log}, fix what it reports, or raise server.restartReadyMs (\`notre config set server.restartReadyMs 300000\`), then run \`notre serve --restart\`.`,
    )
  yield* RestartFailures.clear(home).pipe(Effect.ignore)
  const nextVersion = yield* serverVersion(ready)
  const link = yield* loginLinkFor(home)
  if (settings.json) {
    yield* out.line(JSON.stringify({ previousPid: started.previousPid, nextPid: ready.pid, url: started.url, log: started.log, previousVersion, nextVersion }))
  } else {
    yield* out.line(`took ${started.url} over: pid ${String(ready.pid)} serves it now${unit === undefined ? '' : `, under ${unit}`}`)
    yield* out.line(`version: ${previousVersion ?? 'unknown'} → ${nextVersion ?? 'unknown'}`)
    yield* out.line(`pid ${String(started.previousPid)} finishes the turns it drives, then exits; its log is ${started.log}`)
    if (Option.isSome(link)) yield* out.line(loginLinkLine(link.value))
    else yield* out.status(`web UI: ${started.url} — sign in with: notre web login`)
  }
  if (unit !== undefined && ready.build !== (yield* buildKey))
    yield* out.status(
      `${unit} runs the build it was installed with, not this CLI's: run \`notre serve install --now\` from this CLI to serve this build under it`,
    )
  if (options.open)
    yield* options.opener({ url: Option.match(link, { onNone: () => started.url, onSome: each => each.link }), asked: true }).pipe(Effect.asVoid)
})
