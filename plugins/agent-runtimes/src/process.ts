import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { type InvokeError } from '@notrecode/kernel/errors'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { makeOscScanner, type TerminalNotification } from '@notrecode/inbox/osc'
import { shellEnvironment } from '@notrecode/tools-core/contracts'
import { Secrets } from '@notrecode/runtime-contracts/secrets'
import { Host } from '@notrecode/host'
import {
  Cause,
  Clock,
  Deferred,
  Duration,
  Effect,
  Exit,
  type FileSystem,
  Option,
  type Path,
  PlatformError,
  Queue,
  Record,
  Redacted,
  Ref,
  Schema,
  Stream,
} from 'effect'
import type { ExternalEvent } from '@notrecode/agent-runtime-contracts/events'
import type { ExternalImage, ExternalProtocol, McpGatewayServer } from '@notrecode/agent-runtime-contracts/protocol'
import { ExternalAgentFailure, type ExternalReasoningEffort } from '@notrecode/agent-runtime-contracts/turn'
import { KeeperClient, type Spooled } from './keeper/client.ts'
import { SessionLines } from './session-lines.ts'
import { ClaudeSessions } from './claude-session.ts'
import { KeeperTurns } from './keeper/turns.ts'
import type { KeeperRecord } from './keeper/wire.ts'
import { terminalEvents } from './protocol-commandcode.ts'
import { readableEvents } from './readable-events.ts'
import { vcsStoreDirs } from './vcs-store.ts'

/** stderr kept for the run's reason line: enough for the CLI's own error, never the whole transcript. */
const stderrLines = 20

/** How long a wake turn waits, with no new line from the CLI, before it settles without an answer. */
const wakeIdleMs = 10 * 60_000

const tail = (lines: ReadonlyArray<string>) => lines.slice(-stderrLines).join('\n')

/** A CLI this runtime started: how to stop it, and its process id on this machine. */
export interface StartedCli {
  readonly kill: Effect.Effect<void>
  readonly pid: number | null
  /** A keeper owns the CLI: it outlives this server, so no ledger may stop it at the next boot. */
  readonly kept?: boolean | undefined
}

/** Runs the CLI under a keeper (`keeper/`): a server handing its port over then detaches from the turn instead of ending it. */
export interface KeeperOptions {
  readonly home: string
  readonly runId: string
  readonly account: string | null
  /** Directories made for this CLI that the keeper removes once it ended (pictures, an instructions scope). */
  readonly cleanup: ReadonlyArray<string>
  readonly attachTimeoutMs: number
  /** The keeper a previous server left for this run: re-attach to it instead of starting a CLI. */
  readonly existing?: KeeperRecord | undefined
  /** The spool a keeper that is gone left for this run: settle the turn from it instead of starting a CLI. */
  readonly spooled?: Spooled | undefined
  /**
   * Commits that this turn's CLI may start, before the keeper is told to start it: a turn whose record holds no launch
   * never ran a CLI. Absent: the CLI starts without a record.
   */
  readonly authorize?: Effect.Effect<void, ExternalAgentFailure> | undefined
  /** Run the turn on the thread's warm session (`agent-runtimes.claudeSessions`) instead of a CLI of its own. */
  readonly session?: WarmSession | undefined
}

/**
 * A turn on a warm session: the thread it belongs to (with the account and the CLI's arguments, its identity), each
 * pending message as its own line named by its id, and the session's limits.
 */
interface WarmSession {
  readonly threadId: string
  readonly messages: ReadonlyArray<{ readonly uuid: string; readonly text: string; readonly images: ReadonlyArray<ExternalImage> }>
  readonly idleMs: number
  readonly backgroundPinMs: number
  /** Idle sessions kept warm under this home at most: over it, the least recently used idle one stops first. */
  readonly maxWarmIdle: number
  /** A wake turn: no message, it reads the session `keeperId` printed after line `after`, up to its next result. */
  readonly wake?: { readonly keeperId: string; readonly after: number; readonly armedBy?: string | undefined } | undefined
  /** The turn settled with background tasks of its CLI still running: their late output is read from line `after`. */
  readonly onBackground?:
    | ((at: { readonly keeperId: string; readonly after: number; readonly taskIds: ReadonlyArray<string> }) => Effect.Effect<void>)
    | undefined
  /** The background tasks a wake turn saw end (`task_notification`), by task id. */
  readonly onTasks?: ((taskIds: ReadonlyArray<string>) => Effect.Effect<void>) | undefined
  /**
   * Records where this turn starts in the session's lines, before its messages are written (S11): a drive that resumes
   * the run reads it from there.
   */
  readonly onStart?: ((at: WarmStart) => Effect.Effect<void>) | undefined
  /** A drive resuming this run after its server died: read the turn from where `onStart` recorded, write nothing. */
  readonly resume?: WarmStart | undefined
}

interface WarmStart {
  readonly keeperId: string
  readonly after: number
  readonly uuids: ReadonlyArray<string>
}

/**
 * Where each message a warm turn wrote is: started by the CLI (`delivered`) and answered by a result (`applied`). The
 * turn settles once every message it wrote, its own and the steers that joined it, is answered.
 */
const makeTracker = Effect.fn('claude session tracker')(function* (uuids: ReadonlyArray<string>, wake: boolean) {
  const tracked = new Map<string, { readonly delivered: Deferred.Deferred<void>; readonly applied: Deferred.Deferred<void> }>()
  /**
   * The session's background tasks still running, wherever they started, and the ones this turn saw end. A turn that
   * counted only the tasks it saw start armed no wake for an earlier turn's tasks, and the CLI's own turns for them went
   * unposted (incident 2026-12-12-warm-unposted).
   */
  const running = new Set<string>()
  const ended: Array<string> = []
  /**
   * Tasks a subagent started for itself (its own commands, `owned_by_subagent`): the subagent reads their end, so they
   * neither keep the session's turn waiting nor wake it (owner 2026-12-14: a subagent's Bash woke the parent, whose wake
   * turn then read "Working" for minutes with nothing to answer).
   */
  const subagentOwned = new Set<string>()
  /** Applies a line's effect on the running tasks; `background_tasks_changed` lists them all (claude 2.1.332, recorded). */
  const countTasks = (line: {
    readonly subtype: string
    readonly task_id?: string
    readonly tasks?: ReadonlyArray<{ readonly task_id: string }>
    readonly owned_by_subagent?: boolean
  }) => {
    if (line.subtype === 'background_tasks_changed' && line.tasks !== undefined) {
      running.clear()
      for (const task of line.tasks) if (!subagentOwned.has(task.task_id)) running.add(task.task_id)
    }
    if (line.task_id !== undefined && line.subtype === 'task_started' && line.owned_by_subagent === true) subagentOwned.add(line.task_id)
    if (line.task_id !== undefined && line.subtype === 'task_started' && line.owned_by_subagent !== true) running.add(line.task_id)
    if (line.task_id !== undefined && line.subtype === 'task_notification') running.delete(line.task_id)
  }
  /** The session's lines before this turn read any: they say which tasks already run. */
  const seed = (texts: ReadonlyArray<string>) => {
    for (const text of texts) {
      const line = SessionLines.decode(text)
      if (Option.isSome(line) && line.value.type === 'system') countTasks(line.value)
    }
  }
  /** Adds a message synchronously, so no line can settle the turn between the check and the add. */
  const expectNow = (uuid: string) => {
    const known = tracked.get(uuid)
    if (known !== undefined) return known
    const entry = { delivered: Deferred.makeUnsafe<void>(), applied: Deferred.makeUnsafe<void>() }

    tracked.set(uuid, entry)
    return entry
  }
  yield* Effect.sync(() => {
    for (const uuid of uuids) expectNow(uuid)
  })
  /** Whether a wake turn read the result of the CLI's own turn. */
  let woken = false
  /** Set once a line settled the turn: nothing it reads afterwards answers a message, so no steer may join it. */
  let closed = false
  /** Steers that joined but whose message is not posted yet: the turn does not settle while one is pending. */
  let reserving = 0
  let reserved = Deferred.makeUnsafe<void>()
  /**
   * A steer joins the turn before it posts its message: the turn then waits for that message's answer, or the steer is
   * refused (none) because the turn already settled and reads no more lines (incident 2026-12-14: a steer posted while
   * the turn settled was written to a CLI nobody followed). `expect` adds the posted message; `release` leaves it
   * unposted. Both end the reservation, once.
   */
  const reserve = Effect.sync(() => {
    if (closed) return Option.none()
    if (reserving === 0) reserved = Deferred.makeUnsafe<void>()
    reserving += 1
    let ended = false
    const end = () => {
      if (ended) return
      ended = true
      reserving -= 1
      if (reserving === 0) Deferred.doneUnsafe(reserved, Effect.void)
    }
    return Option.some({
      expect: (uuid: string) =>
        Effect.sync(() => {
          const entry = expectNow(uuid)
          end()
          return entry
        }),
      release: Effect.sync(end),
    })
  })
  /** Whether every message is answered and no steer is still posting; waits for those before it settles the turn. */
  const settles: Effect.Effect<boolean> = Effect.suspend(() => {
    if (![...tracked.values()].every(entry => Deferred.isDoneUnsafe(entry.applied))) return Effect.succeed(false)
    if (reserving > 0) return Effect.andThen(Deferred.await(reserved), settles)
    closed = true
    return Effect.succeed(true)
  })

  /** Moves the messages a line names; true once every tracked message has its result. */
  const observe = (text: string) =>
    Effect.gen(function* () {
      const line = SessionLines.decode(text)
      if (Option.isNone(line)) return false
      if (line.value.type === 'system') {
        countTasks(line.value)
        const task = line.value.task_id
        if (task !== undefined && line.value.subtype === 'task_notification' && !subagentOwned.has(task)) ended.push(task)
        return false
      }
      if (line.value.type === 'command_lifecycle') {
        const entry = tracked.get(line.value.command_uuid)
        if (entry !== undefined && line.value.state === 'started') yield* Deferred.succeed(entry.delivered, undefined)
        return false
      }
      // A wake turn ends at the result of the CLI's own next turn, which answers no message (claude 2.1.332, recorded).
      if (wake && line.value.user_message_uuids === undefined) woken = true
      for (const uuid of line.value.user_message_uuids ?? []) {
        const entry = tracked.get(uuid)
        if (entry === undefined) continue
        yield* Deferred.succeed(entry.delivered, undefined)
        yield* Deferred.succeed(entry.applied, undefined)
      }
      if (wake && !woken) return false

      return yield* settles
    })
  return {
    reserve,
    observe,
    seed,
    running: () => [...running],
    ended: () => [...ended],
    /** Whether a line reports the end of a task a subagent started for itself: never the session's own turn trigger. */
    endsSubagentTask: (text: string) => {
      const line = SessionLines.decode(text)
      return (
        Option.isSome(line) &&
        line.value.type === 'system' &&
        line.value.subtype === 'task_notification' &&
        line.value.task_id !== undefined &&
        subagentOwned.has(line.value.task_id)
      )
    },
  }
})

/** The messages a warm-session line names: the one a `command_lifecycle` moves, or the ones a result answered. */ export interface ProcessRequest<E> {
  readonly binary: string
  /** Extra arguments from the runtime settings, before the protocol's own flags. */
  readonly extraArgs: ReadonlyArray<string>
  readonly cwd: string
  /** Selects the account's CLI profile: a string sets a variable, null removes an inherited one. */
  readonly environment: Record.ReadonlyRecord<string, string | null>
  readonly protocol: ExternalProtocol
  readonly prompt: string
  readonly sessionId: string | null
  /** The model the runtime asks for; the CLI's own default when null. */
  readonly model: string | null
  /** The directory the CLI writes its report to (`protocol.report.flag`), or null when it reports nothing. */
  readonly exportDir: string | null
  /** The thread's approval mode lets tools run unasked; see `ExternalProtocolArgs.fullAccess`. */
  readonly fullAccess: boolean
  /** notrecode's MCP server for this CLI (`ExternalProtocolArgs.mcpGateway`); only a turn on this machine is handed one. */
  readonly mcpGateway?: McpGatewayServer | undefined
  /** The pictures a protocol with `images` receives; only a turn on this machine has them written to its workspace. */
  readonly images?: ReadonlyArray<ExternalImage> | undefined
  /** The projects a person added, which this CLI may reach beside its working directory (`ExternalProtocolArgs.directories`). */
  readonly directories?: ReadonlyArray<string> | undefined
  /**
   * Asks the person about one call the CLI wants to make, on the run's approval card, and answers whether it may run.
   * Absent on a full-access thread, and for a CLI with no way to ask mid-turn.
   */
  readonly askPermission?: ((request: PermissionRequest) => Effect.Effect<boolean>) | undefined
  /** The person answers the questions the CLI asks mid-turn (Codex's app-server, Claude's AskUserQuestion); absent when no questions plugin is loaded. */
  readonly askQuestion?: ((questions: ReadonlyArray<CliQuestion>) => Effect.Effect<ReadonlyArray<CliAnswer>>) | undefined
  /** With `askPermission`: the thread's mode lets file edits run unasked (`auto-edit`), so only commands ask. */
  readonly editsAllowed?: boolean
  /** The way out a turn names when its CLI died while it waited on an answer: the fresh turn on this thread and agent. */
  readonly freshTurnHint?: string | undefined
  /** The reasoning effort the turn asks for (`ExternalProtocolArgs.effort`); the CLI's own default when null or absent. */
  readonly effort?: ExternalReasoningEffort | null
  /** The brief of the agent profile the turn carries (`ExternalProtocolArgs.instructions`); nothing when null or absent. */
  readonly instructions?: string | null
  /** Registers the way to stop the CLI and its process id (null when it runs on another machine), before it can produce output. */
  readonly register: (started: StartedCli) => void
  /** Drops the registration when the process scope closes, however it ended. */
  readonly unregister: () => void
  /**
   * The events of one CLI line. `key` names that line for good under a keeper (`<seq>.<part>`): a line applied again after
   * a crash, before its acknowledgement reached the keeper, carries the same key, so its effects can be made once.
   */
  readonly onEvents: (events: ReadonlyArray<ExternalEvent>, key?: string) => Effect.Effect<void, E>
  /** Events of lines an earlier server already handled (a re-attached keeper): rebuild the turn's state, repeat no effect. */
  readonly onReplayed?: ((events: ReadonlyArray<ExternalEvent>) => Effect.Effect<void, E>) | undefined
  readonly keeper?: KeeperOptions | undefined
  /** Terminal notification escapes (OSC 9/99/777) the CLI printed; they are removed from the lines it parses. */
  readonly onNotifications?: (found: ReadonlyArray<TerminalNotification>) => Effect.Effect<void>
}

/**
 * A runtime whose shell environment cannot be read must not run the CLI with an environment nobody described. The hint
 * names the plugin that answers it, so the caller can fix the profile instead of guessing.
 */
const environmentUnresolved = (error: InvokeError) =>
  new ExternalAgentFailure({
    message: `the environment for the CLI could not be read from shell.environment (${error._tag})`,
    hint: 'Load the tools-core plugin in this runtime: it provides shell.environment, which names the environment a CLI turn starts from.',
  })

const secretPrefix = 'secret:'

/**
 * The account's profile variables, with every `secret:ALIAS` reference resolved here, at spawn: the value exists in this
 * child's environment only, never in the lease, the run's journal, a span, a thread message or a worker's copy of the
 * request (which carries the reference). A reference that cannot be resolved fails the turn instead of starting a CLI
 * with no credential.
 */
const resolveProfile = Effect.fn('profile resolve')(function* (environment: Record.ReadonlyRecord<string, string | null>) {
  const resolved: { [name: string]: string | undefined } = {}
  const secrets = yield* Effect.serviceOption(Secrets)
  for (const [name, value] of Object.entries(environment)) {
    if (value === null || !value.startsWith(secretPrefix)) {
      resolved[name] = value ?? undefined
      continue
    }
    if (Option.isNone(secrets))
      return yield* new ExternalAgentFailure({
        message: `${name} names ${value}, and no Secrets service is loaded to resolve it`,
        hint: 'Load a profile that provides Secrets (the runtime provides one at boot): a variable holding a reference cannot be passed to a CLI as it is.',
      })
    const found = yield* secrets.value.resolve(value).pipe(Effect.mapError(error => new ExternalAgentFailure({ message: error.message, hint: error.hint })))
    resolved[name] = Redacted.value(found)
  }

  return resolved
})

/** This process's environment without the unset entries a snapshot may hold. */
const inherited = (env: Record.ReadonlyRecord<string, string | undefined>) => Record.getSomes(Record.map(env, value => Option.fromUndefinedOr(value)))

/**
 * The environment a CLI child gets: the protocol's own defaults first (`ExternalProtocol.environment`), the caller's
 * terminal variables over them, the account profile over those, and the MCP gateway's last. A profile variable set to `null` **clears** the caller's copy of it (the Claude profile drops an inherited API key
 * that would bill the API instead of the subscription), so the cleared name leaves the map: the child's environment Schema
 * takes strings, and an `undefined` value fails the spawn instead of clearing the variable (an adopted Claude profile made
 * every turn a SchemaError, measured 2026-12-08).
 */
export const spawnEnvironment = (input: {
  readonly protocol?: Record.ReadonlyRecord<string, string>
  readonly environment: Record.ReadonlyRecord<string, string | null>
  readonly profile: Record.ReadonlyRecord<string, string | undefined>
  readonly terminal: Record.ReadonlyRecord<string, string | undefined> | undefined
  readonly gateway: Record.ReadonlyRecord<string, string>
}): { [name: string]: string } => {
  const layers = [input.protocol ?? {}, input.terminal ?? {}, input.profile, input.gateway]
  const cleared = new Set(Object.entries(input.environment).flatMap(([name, value]) => (value === null ? [name] : [])))
  return Object.fromEntries(
    layers.flatMap(layer => Object.entries(layer)).flatMap(([name, value]) => (value === undefined || cleared.has(name) ? [] : [[name, value] as const])),
  )
}

/** Something a CLI asks the person mid-turn that is not a call: the question, its choices and whether a typed answer fits. */
export interface CliQuestion {
  readonly question: string
  readonly header?: string
  readonly options: ReadonlyArray<{ readonly label: string; readonly description?: string; readonly preview?: string }>
  readonly multiSelect?: boolean
  readonly allowCustom: boolean
  readonly preview?: string
}

/** The person's answer: the chosen labels and a typed answer; both empty when they skipped it or nobody answered. */
export interface CliAnswer {
  readonly selected: ReadonlyArray<string>
  readonly custom: string | null
}

/** One call a CLI asks permission for mid-turn: the row's call id, tool name and what the call would do. */
export interface PermissionRequest {
  readonly callId: string
  readonly tool: string
  readonly input: Schema.Json
  /** Completes once the CLI that asked can no longer read the answer (it or its keeper ended): the ask is withdrawn. */
  readonly gone?: Effect.Effect<void> | undefined
}

/**
 * Spawns one CLI turn in the workspace and reads its newline-delimited JSON stdout. The process is spawned detached
 * (Effect's default on non-Windows), so `kill` takes the whole group down with it.
 */
export const runExternalProcess = <E>(
  spawner: ChildProcessSpawner.ChildProcessSpawner['Service'],
  request: ProcessRequest<E>,
): Effect.Effect<
  { readonly exitCode: number | null; readonly signal: string | null; readonly stderr: string; readonly unhandledLines: number; readonly events: number },
  E | ExternalAgentFailure,
  FileSystem.FileSystem | Path.Path
> =>
  Effect.scoped(
    Effect.gen(function* () {
      const images = request.images ?? []
      const stdin = request.protocol.stdin(request.prompt, images)
      // A CLI that asks on its stdin (permission, or a question), on a turn someone can answer: its stdin stays open for the answers.
      const ask = request.askPermission
      const askQuestion = request.askQuestion
      const prompt = stdin === null || (ask === undefined && askQuestion === undefined) ? undefined : request.protocol.permissionPrompt
      // A sandboxed CLI writes only inside its working directory: the store a workspace keeps beside it (a jj secondary
      // workspace, a git worktree) needs `--add-dir`, or the turn cannot take the lock that commits it (owner r119).
      const writableDirs = request.editsAllowed === true && !request.fullAccess ? yield* vcsStoreDirs(request.cwd) : []
      const args = request.protocol.args({
        prompt: request.prompt,
        sessionId: request.sessionId,
        fullAccess: request.fullAccess,
        model: request.model,
        exportDir: request.exportDir,
        mcpGateway: request.mcpGateway ?? null,
        images,
        directories: request.directories,
        effort: request.effort ?? null,
        instructions: request.instructions ?? null,
        asks: ask === undefined ? null : request.editsAllowed === true ? 'commands' : 'all',
        editsAllowed: request.editsAllowed === true,
        readInput: prompt !== undefined,
        writableDirs,
      })
      // The account's profile variables select its CLI session; the base is the calling thread's terminal environment, so
      // a shared server runs this CLI with the terminal that started the turn, not with its own allowlist alone. The lease
      // is applied last, so a credential in that terminal (or in this process's own environment) can never outrank the one
      // the account names.
      const terminal = yield* Effect.gen(function* () {
        const kernel = yield* Effect.serviceOption(Kernel)
        if (Option.isNone(kernel)) return undefined
        if (Option.isNone(yield* Effect.option(kernel.value.operation(shellEnvironment.id)))) return undefined

        return (yield* kernel.value.invoke(shellEnvironment, {}).pipe(Effect.mapError(environmentUnresolved))).env
      })
      // With no terminal environment the base is this process's own, spelled out rather than extended at spawn: a profile's
      // cleared variable (an inherited API key) must leave the child's environment, and `extendEnv` would hand it back.
      const base = terminal ?? inherited(yield* (yield* Host).env)
      const profile = yield* resolveProfile(request.environment)
      const gateway =
        request.mcpGateway == null || request.protocol.gatewayEnvironment === undefined ? {} : request.protocol.gatewayEnvironment(request.mcpGateway)
      const environment = spawnEnvironment({
        protocol: request.protocol.environment ?? {},
        environment: request.environment,
        profile,
        terminal: base,
        gateway,
      })
      const encoder = new TextEncoder()
      const answers = yield* Queue.unbounded<string, Cause.Done>()
      const turnEnded = prompt?.turnEnds()
      const stderr = yield* Ref.make<ReadonlyArray<string>>([])
      const unhandled = yield* Ref.make(0)
      const seen = yield* Ref.make(0)
      /** The event that closes this protocol's turn (`terminalEvents`), or undefined for one whose stream has no such line. */
      const closing = terminalEvents.get(request.protocol.id)
      const answered = yield* Ref.make(false)
      /** The warm session's tracker, once a kept turn made one: it knows which tasks a subagent owns. */
      let subagentTaskEnd: (text: string) => boolean = () => false
      /** The line that reports a turn's answer, for a protocol whose CLI can exit cleanly without printing one. */
      const resultLine = request.protocol.resultLine
      const sawResult = yield* Ref.make(false)
      /** Done once the CLI can no longer read its stdin: it exited, or its keeper's connection closed. */
      const cliGone = yield* Deferred.make<void>()
      /**
       * `backfill`: a warm session's line no turn read (printed between two of its turns): only what its subagents did is
       * applied, posted to their own threads as the turn reading it would have; the rest belonged to a turn already over.
       */
      const handleLine = (line: string, replay = false, key?: string, backfill = false) =>
        Effect.gen(function* () {
          if (backfill) {
            const subagents = Option.match(request.protocol.parseLine(line), {
              onNone: () => [],
              onSome: events => events.filter(event => event._tag === 'Subagent'),
            })
            if (subagents.length > 0) yield* request.onEvents(subagents, key)
            return
          }
          if (prompt !== undefined) {
            const asked = prompt.request(line)
            if (Option.isSome(asked)) {
              // An ask an earlier server acknowledged was answered by it: the CLI does not wait on it twice.
              if (replay) return
              const cut = () =>
                new ExternalAgentFailure({
                  message: `delivery uncertain: the ${request.binary} that asked about ${asked.value.tool} ended before the answer reached it, so the turn was cut short`,
                  hint:
                    request.freshTurnHint ??
                    'Read what already happened (`notre runs show <runId>`), then start the turn again in a new CLI session: agent.run with `freshSession: true` sends the last message of the thread again.',
                })
              // A question on the permission channel (Claude Code's AskUserQuestion) is a notrecode question, answered as
              // the tool's own result: the request's permission reply carries the answers map.
              const questionAsk = prompt.question === undefined ? Option.none() : prompt.question(asked.value)
              if (Option.isSome(questionAsk) && askQuestion !== undefined && prompt.answerQuestion !== undefined) {
                const decided = yield* Effect.interruptible(askQuestion(questionAsk.value.questions))
                if (yield* Deferred.isDone(cliGone)) return yield* cut()
                yield* Queue.offer(answers, prompt.answerQuestion(asked.value, decided))
                return
              }
              if (ask === undefined) {
                // Nobody answers permissions on this turn (a full-access thread or approvals off): a permission ask is
                // denied, except the questions answered above.
                yield* Queue.offer(answers, prompt.answer(asked.value, false))
                return
              }
              // The CLI waits on this answer: the person decides on the run's approval card. A keeper line is handled
              // uninterruptibly, but this wait is on a person: a server handing over leaves it unacknowledged, and its
              // successor asks on the same card.
              const allowed = yield* Effect.interruptible(
                ask({ callId: asked.value.callId, tool: asked.value.tool, input: asked.value.input, gone: Deferred.await(cliGone) }),
              )
              // The CLI died while it waited (its keeper was killed): nothing reads an answer, and a write to that
              // connection never returns, so the turn ends here instead of driving a run nobody can finish.
              if (yield* Deferred.isDone(cliGone)) return yield* cut()
              yield* Queue.offer(answers, prompt.answer(asked.value, allowed))
              return
            }
            if (turnEnded?.(line) === true) yield* Queue.end(answers)
          }
          if (resultLine?.(line) === true) yield* Ref.set(sawResult, true)
          const parsed = request.protocol.parseLine(line)
          if (parsed._tag === 'None') {
            yield* Ref.update(unhandled, count => count + 1)
            return
          }
          // A subagent's own command ending is the subagent's activity, not what starts this session's next turn.
          const events = subagentTaskEnd(line) ? parsed.value.filter(event => event._tag !== 'Trigger') : parsed.value
          const { readable, unhandled: partly } = readableEvents(events)
          if (partly) yield* Ref.update(unhandled, count => count + 1)
          if (partly && readable.length === 0) return
          yield* Ref.update(seen, count => count + 1)
          if (closing !== undefined && readable.some(event => event._tag === closing)) yield* Ref.set(answered, true)
          if (!replay) return yield* request.onEvents(readable, key)
          if (request.onReplayed !== undefined) yield* request.onReplayed(readable)
        })
      /** Text without notification escapes; a sequence split across chunks is held until it completes. */
      const withoutEscapes = (text: Stream.Stream<string, PlatformError.PlatformError>) => {
        const scanner = makeOscScanner()
        return text.pipe(
          Stream.mapEffect(chunk => {
            const result = scanner.push(chunk)
            const notify = request.onNotifications
            return result.notifications.length === 0 || notify === undefined
              ? Effect.succeed(result.text)
              : Effect.as(notify(result.notifications), result.text)
          }),
          Stream.concat(Stream.suspend(() => Stream.make(scanner.flush()))),
        )
      }
      const drain = (stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>) =>
        stream.pipe(
          Stream.decodeText(),
          withoutEscapes,
          Stream.splitLines,
          Stream.runForEach(handleLine),
          Effect.catchIf(PlatformError.isPlatformError, error =>
            Effect.logWarning('the external agent output could not be read; continuing with the exit code', { error: error.message }),
          ),
        )
      const direct = Effect.gen(function* () {
        const handle = yield* spawner
          .spawn(
            ChildProcess.make(request.binary, [...request.extraArgs, ...args], {
              cwd: request.cwd,
              // PWD too: a CLI that reads PWD instead of its own cwd (opencode does) would otherwise start in the terminal's
              // directory. No account profile names it: a profile selects a login, never a directory.
              env: { ...environment, PWD: request.cwd },
              stdin: stdin === null ? 'ignore' : 'pipe',
              stdout: 'pipe',
              stderr: 'pipe',
              extendEnv: false,
              forceKillAfter: '1 second',
            }),
          )
          .pipe(
            Effect.mapError(
              error =>
                new ExternalAgentFailure({
                  message: `could not start ${request.binary}: ${error.message}`,
                  hint: `Install it and make sure "${request.binary}" is on PATH, or point the runtime at it with { binary: "/absolute/path" }.`,
                }),
            ),
          )
        request.register({ kill: Effect.ignore(handle.kill()), pid: handle.pid })
        yield* Effect.addFinalizer(() => Effect.sync(request.unregister))
        if (stdin !== null && prompt !== undefined) {
          yield* Queue.offer(answers, stdin)
          yield* Effect.forkScoped(
            Stream.run(Stream.fromQueue(answers).pipe(Stream.map(line => encoder.encode(line))), handle.stdin).pipe(
              Effect.catchIf(PlatformError.isPlatformError, error =>
                Effect.logWarning('the external agent closed its input while it could still ask; reading what it produced', { error: error.message }),
              ),
            ),
          )
        }
        if (stdin !== null && prompt === undefined) {
          yield* Stream.run(Stream.make(encoder.encode(stdin)), handle.stdin).pipe(
            Effect.catchIf(PlatformError.isPlatformError, error =>
              Effect.logWarning('the external agent closed its input before the prompt was written; reading what it produced', {
                error: error.message,
              }),
            ),
          )
        }
        const collectStderr = handle.stderr.pipe(
          Stream.decodeText(),
          withoutEscapes,
          Stream.splitLines,
          Stream.runForEach(line => Ref.update(stderr, lines => [...lines, line].slice(-stderrLines))),
          Effect.catchIf(PlatformError.isPlatformError, error =>
            Effect.logDebug('the external agent stderr could not be drained; the exit code still decides the outcome', { error: error.message }),
          ),
        )
        const exited = handle.exitCode.pipe(
          Effect.map(exitCode => ({ exitCode: Number(exitCode), signal: null })),
          // A signal death (agent.interrupt killed the group) is an outcome, not a crash: the run decides what it means.
          Effect.catchIf(PlatformError.isPlatformError, error => Effect.succeed({ exitCode: null, signal: error.message })),
          Effect.tap(Deferred.succeed(cliGone, undefined)),
        )
        const [exit] = yield* Effect.all([exited, drain(handle.stdout), collectStderr], { concurrency: 'unbounded' })

        return exit
      })
      /**
       * The keeper path: start one for this turn (or re-attach to the one a previous server left), follow its lines in
       * order, and on leaving the scope stop the CLI unless this server handed the turn over.
       */
      /** One keeper line, from a live keeper or its spool: notifications, then each of its CLI lines under its key. */
      const scanner = makeOscScanner()
      const keptLine = (line: { readonly seq: number; readonly text: string; readonly replay: boolean }, backfill = false) =>
        Effect.gen(function* () {
          const scanned = scanner.push(`${line.text}\n`)
          const notify = request.onNotifications
          if (!line.replay && !backfill && scanned.notifications.length > 0 && notify !== undefined) yield* notify(scanned.notifications)
          const parts = scanned.text.split('\n').slice(0, -1)
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- lines are applied in stream order
          for (const [index, part] of parts.entries()) yield* handleLine(part, line.replay, `${String(line.seq)}.${String(index)}`, backfill)
        })
      /**
       * A keeper that is gone left its spool: apply what no server acknowledged (each line once, by its key) and settle on
       * the CLI's recorded end. Without one the CLI's outcome is unknown: the turn settles as delivery uncertain.
       */
      const spooled = (spool: Spooled) =>
        Effect.gen(function* () {
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- lines are applied in stream order
          for (const line of spool.lines) yield* keptLine({ ...line, replay: line.seq <= spool.acked })
          if (spool.exit === null) return { exitCode: null, signal: 'delivery uncertain: the keeper ended before its CLI did, so the turn may be cut short' }
          yield* Ref.update(stderr, lines => [...lines, ...(spool.exit?.stderr ?? '').split('\n').filter(each => each !== '')].slice(-stderrLines))

          return { exitCode: spool.exit.exitCode, signal: spool.exit.signal }
        })
      const kept = (keeper: KeeperOptions) =>
        Effect.gen(function* () {
          if (keeper.spooled !== undefined) return yield* spooled(keeper.spooled)
          const host = yield* Host
          const session = keeper.session
          const wake = session?.wake
          const tracker =
            session === undefined ? undefined : yield* makeTracker(session.resume?.uuids ?? session.messages.map(message => message.uuid), wake !== undefined)
          if (tracker !== undefined) subagentTaskEnd = tracker.endsSubagentTask
          // A warm session's keeper is the thread's, named by its identity, and outlives this turn; any other is this run's.
          const keeperId =
            session === undefined
              ? keeper.runId
              : (session.resume?.keeperId ??
                wake?.keeperId ??
                ClaudeSessions.keeperIdOf({ threadId: session.threadId, account: keeper.account, args: [...request.extraArgs, ...args] }))
          if (wake !== undefined && ClaudeSessions.liveBusy(keeperId, wake.armedBy)) {
            // A live turn of the thread already reads this session: the wake folds into it instead of attaching beside it.
            yield* Ref.set(sawResult, true)
            yield* Ref.set(answered, true)
            return { exitCode: 0, signal: null }
          }
          const fold = wake === undefined ? undefined : ClaudeSessions.wakeFold(keeperId)
          if (fold !== undefined) yield* Effect.addFinalizer(() => Effect.sync(fold.end))
          if (session !== undefined && wake === undefined) ClaudeSessions.foldWakes(keeperId)
          const warm = session === undefined ? Option.none<KeeperRecord>() : yield* KeeperClient.find({ home: keeper.home, runId: keeperId })
          // A wake turn reads a session that still runs: one that ended took its late output with it (S11 keeps it).
          if (wake !== undefined && Option.isNone(warm))
            return { exitCode: null, signal: 'delivery uncertain: the warm session ended before its background work reported' }
          /** The keeper line this turn read last: where a background task's late output starts. */
          let lastSeq = wake?.after ?? session?.resume?.after ?? 0
          const resume = session?.resume
          // Resuming a turn whose session keeper is gone too: settle it from the keeper's spool, from where it started up
          // to the result that answers its messages. A spool without that result leaves the turn uncertain.
          if (resume !== undefined && tracker !== undefined && Option.isNone(warm)) {
            const spool = yield* KeeperClient.readSpool({ home: keeper.home, runId: resume.keeperId })
            const spooledLines = Option.match(spool, { onNone: () => [], onSome: each => each.lines.filter(line => line.seq > resume.after) })
            let answeredAll = false
            // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- lines are applied in stream order
            for (const line of spooledLines) {
              yield* keptLine({ ...line, replay: false })
              lastSeq = line.seq
              answeredAll = yield* tracker.observe(line.text)
              if (answeredAll) break
            }
            if (!answeredAll) return { exitCode: null, signal: 'delivery uncertain: the warm session and its keeper ended before this turn was answered' }
            // The session is gone: its spool served the one turn it was answering.
            yield* KeeperClient.finish({ home: keeper.home, runId: resume.keeperId })
            return { exitCode: 0, signal: null }
          }
          // Claude drops a user line whose uuid it already read (claude 2.1.314, incident 2026-12-12-stuck-warm): a turn
          // started again on a live session after another drive read its answer waited for a result that never came. The
          // session's spool names the messages it already took: they are not written again, and the lines that answered
          // them settle the turn (posting only what no server acknowledged).
          const tracked = session === undefined ? [] : (session.resume?.uuids ?? session.messages.map(message => message.uuid))
          const earlier =
            session === undefined || tracker === undefined || Option.isNone(warm)
              ? Option.none<Spooled>()
              : yield* KeeperClient.readSpool({ home: keeper.home, runId: keeperId })
          const prior = Option.match(earlier, {
            onNone: () => [],
            onSome: spool => spool.lines.filter(line => line.seq <= (resume?.after ?? spool.lines.length)),
          })
          const firstTaken = prior.findIndex(line => SessionLines.uuidsNamed(line.text).some(uuid => tracked.includes(uuid)))
          // The lines this turn does not read itself: up to its wake line, or up to the first one that took its messages.
          const before = wake !== undefined ? prior.filter(line => line.seq <= wake.after) : firstTaken < 0 ? prior : prior.slice(0, firstTaken)
          tracker?.seed(before.map(line => line.text))
          const taken = new Set(firstTaken < 0 ? [] : prior.slice(firstTaken).flatMap(line => SessionLines.uuidsNamed(line.text)))
          /** The last spool line this turn already read: a live attach goes on from it, so no line falls in between. */
          let readThrough: number | null = null
          if (firstTaken >= 0 && tracker !== undefined) {
            const acked = Option.match(earlier, { onNone: () => 0, onSome: spool => spool.acked })
            // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- lines are applied in stream order
            for (const line of prior.slice(firstTaken)) {
              yield* keptLine({ ...line, replay: line.seq <= acked })
              lastSeq = line.seq
              readThrough = line.seq
              if (yield* tracker.observe(line.text)) return { exitCode: 0, signal: null }
            }
          }
          // A warm CLI already running takes this turn's lines on its stdin; a new one gets them with its launch.
          const reused = Option.exists(warm, each => each.childPid !== null)
          const unsent = session === undefined ? [] : session.messages.filter(message => !taken.has(message.uuid))
          const lines = session === undefined ? null : unsent.map(message => request.protocol.stdin(message.text, message.images, message.uuid) ?? '').join('')
          if (session !== undefined && resume === undefined && Option.isNone(warm))
            yield* ClaudeSessions.makeRoom({ home: keeper.home, cap: session.maxWarmIdle })
          if (session !== undefined) {
            ClaudeSessions.begin(keeperId)
            yield* Effect.addFinalizer(() => Clock.currentTimeMillis.pipe(Effect.map(at => ClaudeSessions.end(keeperId, at))))
            if (wake === undefined) {
              ClaudeSessions.liveBegin(keeperId, keeper.runId)
              yield* Effect.addFinalizer(() => Effect.sync(() => ClaudeSessions.liveEnd(keeperId, keeper.runId)))
            }
          }
          const record =
            keeper.existing ??
            Option.getOrUndefined(warm) ??
            (yield* KeeperClient.start(spawner, {
              home: keeper.home,
              runId: keeperId,
              session: session === undefined ? null : { idleMs: session.idleMs, backgroundPinMs: session.backgroundPinMs },
              binary: request.binary,
              args: [...request.extraArgs, ...args],
              cwd: request.cwd,
              env: { ...environment, PWD: request.cwd },
              owner: { home: keeper.home, pid: host.pid },
              attachTimeoutMs: keeper.attachTimeoutMs,
              listenTimeoutMs: keeper.attachTimeoutMs,
              cleanup: [...keeper.cleanup],
              account: keeper.account,
            }))
          // A turn on a session already running reads it from the last line a turn of this server read: what the session's
          // subagents printed in between reaches their threads (incident 2026-12-14, sub-thread 1ce3d28e).
          const unread =
            session !== undefined && reused && wake === undefined && resume === undefined && readThrough === null
              ? ClaudeSessions.lastRead({ keeperId, token: record.token })
              : undefined
          /** The last line printed before this turn: a line up to it is one no turn read. */
          let printedBefore = 0
          const readLine = (seq: number) => {
            lastSeq = seq
            if (session !== undefined) ClaudeSessions.read({ keeperId, token: record.token, seq })
          }
          KeeperTurns.hold({ keeperId, runId: keeper.runId, session: session !== undefined })
          const kill = yield* Ref.make<Effect.Effect<void>>(Effect.void)
          yield* Effect.addFinalizer(() => Effect.sync(() => KeeperTurns.release(keeperId)))
          // Leaving before the CLI ended stops it unless this server handed the turn over. It runs inside the
          // connection's own scope, before that scope closes the socket: a Kill written after it is never delivered.
          /** Set when a wake turn leaves its CLI unanswered on purpose: the warm session keeps running for the next turn. */
          let leftQuietly = false
          const stopUnlessHandedOver = Effect.suspend(() =>
            KeeperTurns.handedOver(keeperId) || leftQuietly ? Effect.void : Effect.flatten(Ref.get(kill)),
          ).pipe(
            // A keeper that died with its socket never answers the write: leaving the turn must not wait on it.
            Effect.timeout('5 seconds'),
            Effect.ignore,
          )
          const turnUuids = session?.messages.map(message => message.uuid) ?? []
          // A new session's CLI gets this turn's lines with its launch: they start at line 0.
          if (session?.onStart !== undefined && resume === undefined && wake === undefined && !reused)
            yield* session.onStart({ keeperId, after: 0, uuids: turnUuids })
          const attached = KeeperClient.attach({
            record,
            authorize: keeper.authorize ?? Effect.void,
            // The prompt goes with the launch, so a server that dies right after it cannot leave the CLI without one. A CLI
            // that asks keeps its stdin open: each answer is written through the keeper, and the turn's end closes it.
            // A warm session keeps its stdin open across turns: only the session's idle reap closes it.
            launch: lines === null ? { input: stdin, end: prompt === undefined } : { input: lines, end: false },
            after: wake?.after ?? resume?.after ?? (reused ? (readThrough ?? unread ?? null) : 0),
            // A wake turn only reads the session; it never takes write control from a live turn on the same keeper.
            control: wake === undefined,
            until: tracker?.observe,
            onConnected: controls =>
              Effect.gen(function* () {
                yield* Ref.set(kill, controls.kill)
                yield* Effect.forkScoped(Effect.andThen(controls.ended, Deferred.succeed(cliGone, undefined)))
                printedBefore = controls.printed
                if (lines !== null && reused && wake === undefined && resume === undefined) {
                  // A warm CLI's turn starts after the lines it printed so far: recorded before its messages go out.
                  if (session?.onStart !== undefined) yield* session.onStart({ keeperId, after: controls.printed, uuids: turnUuids })
                  if (lines !== '') yield* controls.write(lines)
                }
                // While this turn runs, a steer may write to its CLI and join it (plans/work/claude-runtime.md S9).
                if (session !== undefined && tracker !== undefined) {
                  ClaudeSessions.follow(keeper.runId, { threadId: session.threadId, write: controls.write, reserve: tracker.reserve })
                  yield* Effect.addFinalizer(() => Effect.sync(() => ClaudeSessions.unfollow(keeper.runId)))
                }
                if (prompt === undefined) return
                yield* Stream.fromQueue(answers).pipe(
                  Stream.runForEach(controls.write),
                  Effect.andThen(session === undefined ? controls.endInput : Effect.void),
                  Effect.forkScoped,
                )
              }),
            onAttached: attached =>
              Effect.andThen(
                Ref.set(kill, attached.kill),
                Effect.sync(() => request.register({ kill: attached.kill, pid: attached.childPid, kept: true })),
              ),
            // A warm session's lines are this turn's from `after` on: none of them was applied by another server (S11 adds that).
            onLine:
              session === undefined
                ? keptLine
                : line =>
                    Effect.suspend(() => {
                      readLine(line.seq)
                      return keptLine({ ...line, replay: false }, unread !== undefined && line.seq <= printedBefore)
                    }),
          }).pipe(
            Effect.onExit(exit => (Exit.isSuccess(exit) ? Effect.void : stopUnlessHandedOver)),
            Effect.scoped,
          )
          /**
           * A wake turn waits for the CLI's own next turn. One the CLI never starts (a report it reads without answering)
           * left the thread "Working" for as long as the session lived: after `wakeIdleMs` without a line, the wake settles
           * quietly and the session stays up.
           */
          const idleWake = Effect.gen(function* () {
            let seenAt = lastSeq
            while (true) {
              yield* Effect.sleep(Duration.millis(wakeIdleMs))
              if (lastSeq === seenAt) break
              seenAt = lastSeq
            }
            leftQuietly = true

            return { exitCode: 0, signal: null, stderr: '' }
          })
          const folded = Effect.gen(function* () {
            if (fold === undefined) return yield* Effect.never
            yield* fold.folded
            leftQuietly = true
            yield* Ref.set(sawResult, true)
            yield* Ref.set(answered, true)

            return { exitCode: 0, signal: null, stderr: '' }
          })
          const result = yield* wake === undefined ? attached : Effect.raceFirst(attached, Effect.raceFirst(idleWake, folded))
          yield* Ref.update(stderr, lines => [...lines, ...result.stderr.split('\n').filter(each => each !== '')].slice(-stderrLines))
          if (session !== undefined && tracker !== undefined && wake !== undefined && session.onTasks !== undefined) yield* session.onTasks(tracker.ended())
          // Background tasks outlive the turn on a warm CLI: their late output is read by a wake turn (S10).
          if (session !== undefined && tracker !== undefined && tracker.running().length > 0 && session.onBackground !== undefined && result.exitCode === 0)
            yield* session.onBackground({ keeperId, after: lastSeq, taskIds: tracker.running() })

          return { exitCode: result.exitCode, signal: result.signal }
        })
      const exit = request.keeper === undefined ? yield* direct : yield* kept(request.keeper)
      const unhandledLines = yield* Ref.get(unhandled)
      const events = yield* Ref.get(seen)
      // A CLI that reports its whole turn on one final line produces no answer when that line never arrives: a run that
      // exits cleanly after only frames (or after text this protocol cannot read) is a failure with the way out, not a
      // turn that completed with nothing.
      if (resultLine !== undefined && exit.signal === null && exit.exitCode === 0 && !(yield* Ref.get(sawResult)))
        return yield* new ExternalAgentFailure({
          message: `${request.binary} exited before it printed the result line of its turn, so this turn has no answer: ${unhandledLines} line(s) were not in the ${request.protocol.id} shape and ${events} were`,
          hint: 'Retry agent.run: the CLI session keeps what it did. If it keeps happening, run the same prompt in the CLI itself to see why it stops early.',
        })
      if (closing !== undefined && exit.signal === null && exit.exitCode === 0 && !(yield* Ref.get(answered)))
        return yield* new ExternalAgentFailure({
          message: `the ${request.protocol.id} stream ended without its ${closing} line, so this turn has no answer: ${unhandledLines} line(s) were not in this protocol's shape and ${events} were (${request.binary} -p <prompt> --output-format json)`,
          hint: `Check that the installed ${request.binary} supports \`-p --output-format json\` (npm i -g command-code@latest installs the release this runtime was written against), then retry agent.run.`,
        })

      return {
        exitCode: exit.exitCode,
        signal: exit.signal,
        stderr: tail(yield* Ref.get(stderr)),
        unhandledLines,
        events,
      }
    }),
  ).pipe(Effect.withSpan('agent external process', { attributes: { binary: request.binary } }))
