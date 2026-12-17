/* oxlint-disable antislop/no-export-bag -- one harness module: the parsers, the ownership rule, the totals and the report are imported together by the test and the CLI, and this order's Own list allows no second file. */
import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { connect } from '@notrecode/transport/client'
import { Clock, Console, Deferred, Effect, FileSystem, Option, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Host, testOwnerEnv } from '@notrecode/host'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * Memory this harness attributes to one scratch `notre serve` and the processes it started, read from `/proc` before and
 * after one scripted turn. It exists because a large unrelated `MainThread` row, or the sum of every `notre` on the
 * machine, says nothing about this service: only a process the harness spawned, identified by pid *and* start time, and
 * the descendants reachable from it count.
 *
 * Read-only: `stat`, `status` and `smaps_rollup` under the pids it selects. No `environ`, no `cmdline`, and no process
 * another user owns. Two numbers are kept apart on purpose: the resident set of every process double counts the pages
 * they share, while PSS splits each shared page among its mappers, so summed PSS is the closest thing to "how much memory
 * these processes cost" and a PSS the kernel withheld stays unknown instead of becoming zero.
 */

/** A measurement that could not be made: the run stops and says which sample failed and what to check. */
class ScratchMemoryFailure extends Schema.TaggedError<ScratchMemoryFailure>()('ScratchMemoryFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** A process as `/proc/<pid>/stat` names it: `startTime` is the identity a reused pid does not keep. */
export interface ProcStat {
  readonly pid: number
  readonly ppid: number
  readonly startTime: number
  readonly name: string
}

/** What makes two reads of one pid the same process: a pid is reused, the pair is not. */
export interface ProcessIdentity {
  readonly pid: number
  readonly startTime: number
}

/** One selected process: its identity and lineage, plus the two memory readings `null` keeps apart from zero. */
export interface ProcessMemory {
  readonly stat: ProcStat
  readonly rssBytes: number | null
  readonly pssBytes: number | null
}

/** The fields `/proc/<pid>/smaps_rollup` reports; a line the kernel withheld is `null`, never `0`. */
export interface SmapsRollup {
  readonly rssBytes: number | null
  readonly pssBytes: number | null
  readonly pssAnonBytes: number | null
  readonly pssFileBytes: number | null
}

/** What `/proc/<pid>/status` answers for the two things the harness needs beyond the stat row. */
export interface ProcStatus {
  readonly name: string
  readonly ppid: number
  readonly rssBytes: number | null
}

/** One phase's numbers: a resident sum that double counts shared pages, a PSS sum that does not, and what was hidden. */
export interface Totals {
  readonly processes: number
  readonly rssBytes: number
  readonly pssBytes: number
  /** Pids whose RSS or PSS could not be read: excluded from the sum, never counted as zero. */
  readonly rssUnknown: ReadonlyArray<number>
  readonly pssUnknown: ReadonlyArray<number>
  /** Every field of every process was readable. */
  readonly complete: boolean
}

interface Phase {
  readonly label: string
  readonly totals: Totals
  readonly pids: ReadonlyArray<number>
}

export interface ReportInput {
  readonly host: string
  readonly kernel: string
  readonly root: ProcessIdentity
  readonly phases: ReadonlyArray<Phase>
  /** What the run did, one line each: the turn's run id, the config it booted, and what it could not measure. */
  readonly notes?: ReadonlyArray<string>
}

const numeric = /^\d+$/u

/**
 * One `/proc/<pid>/stat` row. The kernel prints `comm` in parentheses and the process may have put anything in it,
 * spaces and parentheses included, so the row splits at its last `)`. Field 22 of the row (index 18 of what follows the
 * state) is the start time; a row too short to hold it is refused rather than reported with a made-up identity.
 */
export const parseStat = (text: string): ProcStat | undefined => {
  const open = text.indexOf('(')
  const close = text.lastIndexOf(')')
  if (open < 1 || close < open) return undefined
  const pid = Number(text.slice(0, open).trim())
  if (!Number.isInteger(pid)) return undefined
  const rest = text
    .slice(close + 1)
    .trim()
    .split(/\s+/u)
  // rest[0] is field 3 (state) and rest[1] field 4 (ppid); field 22 lands at index 19.
  const ppid = Number(rest[1])
  const startTime = Number(rest[19])
  if (rest.length < 20 || !Number.isInteger(ppid) || !Number.isInteger(startTime)) return undefined
  return { pid, ppid, startTime, name: text.slice(open + 1, close) }
}

/** The `Name:`, `PPid:` and `VmRSS:` lines of `/proc/<pid>/status`; a missing `VmRSS` is unknown, not empty. */
export const parseStatus = (text: string): ProcStatus | undefined => {
  const field = (name: string) => {
    const line = text.split('\n').find(candidate => candidate.startsWith(`${name}:`))
    return line === undefined ? undefined : line.slice(name.length + 1).trim()
  }
  const name = field('Name')
  const ppid = Number(field('PPid'))
  if (name === undefined || !Number.isInteger(ppid)) return undefined
  const rssKb = field('VmRSS')
  return { name, ppid, rssBytes: rssKb === undefined ? null : kilobytes(rssKb) }
}

/** `4096 kB` to bytes; `null` for a line the kernel printed without a number this harness can trust. */
const kilobytes = (value: string): number | null => {
  const match = /^(\d+)\s*kB$/u.exec(value)
  return match === null ? null : Number(match[1]) * 1024
}

/**
 * The rolled-up page smaps of one process. A `/proc/<pid>/smaps_rollup` this user may not read arrives either as nothing
 * or as the rows that leak no mapping (`Rss:` alone); both leave PSS unknown, because zero would claim the process holds
 * no shared memory, which is what a large unrelated row makes a reader believe.
 */
export const parseSmapsRollup = (text: string): SmapsRollup => {
  const field = (name: string) => {
    const line = text.split('\n').find(candidate => candidate.startsWith(`${name}:`))
    return line === undefined ? null : kilobytes(line.slice(name.length + 1).trim())
  }
  return { rssBytes: field('Rss'), pssBytes: field('Pss'), pssAnonBytes: field('Pss_Anon'), pssFileBytes: field('Pss_File') }
}

/**
 * The processes to attribute: the one whose pid *and* start time the harness recorded, then every row whose parent is
 * already in the set and which started after that parent. Names are never consulted — a second `notre serve` on the
 * machine is not this service — and a row that started before the process now holding its parent's pid is a child of the
 * pid's previous owner, not of this one.
 */
export const selectOwned = (root: ProcessIdentity, rows: ReadonlyArray<ProcStat>): ReadonlyArray<ProcStat> => {
  const selected = new Map<number, ProcStat>()
  const first = rows.find(row => row.pid === root.pid && row.startTime === root.startTime)
  if (first === undefined) return []
  selected.set(root.pid, first)
  let changed = true
  while (changed) {
    changed = false
    for (const row of rows) {
      if (selected.has(row.pid)) continue
      const parent = selected.get(row.ppid)
      if (parent === undefined || row.startTime < parent.startTime) continue
      selected.set(row.pid, row)
      changed = true
    }
  }
  return [...selected.values()].sort((left, right) => left.pid - right.pid)
}

/** One phase's numbers, with the pids whose reading was withheld kept apart from the sums. */
export const totalsOf = (rows: ReadonlyArray<ProcessMemory>): Totals => {
  const rssUnknown = rows.filter(row => row.rssBytes === null).map(row => row.stat.pid)
  const pssUnknown = rows.filter(row => row.pssBytes === null).map(row => row.stat.pid)
  return {
    processes: rows.length,
    rssBytes: rows.reduce((sum, row) => sum + (row.rssBytes ?? 0), 0),
    pssBytes: rows.reduce((sum, row) => sum + (row.pssBytes ?? 0), 0),
    rssUnknown,
    pssUnknown,
    complete: rssUnknown.length === 0 && pssUnknown.length === 0,
  }
}

/** Bytes as `123.4 MiB`, so a report reads as memory rather than as a digit count. */
const mib = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(1)} MiB`

/** The report: one column per phase, the two memory numbers labelled, and every unknown named with its pid. */
export const renderReport = (input: ReportInput): string => {
  const lines = [
    '# scratch server memory',
    '',
    `host    ${input.host}`,
    `kernel  ${input.kernel}`,
    `root    pid ${input.root.pid} start ${input.root.startTime}`,
    '',
    '| phase | processes | resident (RSS, double counts shared pages) | PSS (shared pages divided among mappers) | unreadable |',
    '| ----- | --------- | ----------------------------------------- | ---------------------------------------- | ---------- |',
    ...input.phases.map(phase => {
      const unknown = [...new Set([...phase.totals.rssUnknown, ...phase.totals.pssUnknown])]
      return `| ${phase.label} | ${phase.totals.processes} | ${mib(phase.totals.rssBytes)} | ${mib(phase.totals.pssBytes)} | ${
        unknown.length === 0 ? 'none' : unknown.map(pid => `pid ${pid}`).join(', ')
      } |`
    }),
    '',
    ...input.phases.map(phase => {
      const unknown = [...phase.totals.rssUnknown.map(pid => `pid ${pid} RSS unknown`), ...phase.totals.pssUnknown.map(pid => `pid ${pid} PSS unknown`)]
      return `${phase.label}: pids ${phase.pids.length === 0 ? 'none' : phase.pids.join(', ')}${unknown.length === 0 ? '' : ` — ${unknown.join('; ')}`}`
    }),
    ...(input.notes ?? []).map(note => `- ${note}`),
    '',
    'Limits: PSS is a snapshot, not a peak. Resident is what the kernel holds for the process now, so a page it can drop',
    'is still counted. A process whose smaps_rollup this user may not read counts in the process total and in RSS when',
    'status shows it, and stays unknown in PSS: an unknown is never added as zero. Children that a plugin spawns and',
    'that exit between two samples are invisible, and so is memory a child mapped and unmapped inside one phase.',
    '',
  ]
  return lines.join('\n')
}

/** Where one sample reads: the process the harness recorded, and the proc mount every file below is joined under. */
export interface SampleOptions {
  readonly root: ProcessIdentity
  readonly procRoot: string
}

const procRoot = '/proc'

/** One process's stat row, or `undefined` once it is gone (a read of a vanished pid fails instead of inventing one). */
const readStat = (procRoot: string, pid: number) =>
  Effect.flatMap(FileSystem.FileSystem, fs =>
    fs.readFileString(`${procRoot}/${pid}/stat`).pipe(
      Effect.map(parseStat),
      Effect.orElseSucceed((): ProcStat | undefined => undefined),
    ),
  )

/**
 * Every process this user owns, from the `/proc` listing: a pid whose directory another user owns is never opened, and
 * only the stat rows of the harness's own processes are read. `/proc/self/status` names the uid the filter compares.
 */
const ownedRows = Effect.fn('scratch memory listing')(function* (procRoot: string) {
  const fs = yield* FileSystem.FileSystem
  const self = yield* fs.readFileString(`${procRoot}/self/status`)
  const uidLine = self.split('\n').find(line => line.startsWith('Uid:'))
  const uid = uidLine === undefined ? null : Number(uidLine.slice('Uid:'.length).trim().split(/\s+/u)[0])
  const entries = yield* fs.readDirectory(procRoot).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
  const pids = entries.filter(entry => numeric.test(entry)).map(Number)
  const rows: Array<ProcStat> = []
  for (const pid of pids) {
    const owner = yield* fs.stat(`${procRoot}/${pid}`).pipe(
      Effect.map(info => Option.getOrNull(info.uid)),
      Effect.orElseSucceed(() => null),
    )
    if (uid === null || owner !== uid) continue
    const row = yield* readStat(procRoot, pid)
    if (row !== undefined) rows.push(row)
  }

  return rows
})

/** One selected process's readings: `status` for RSS as a fallback, `smaps_rollup` for the number that splits shared pages. */
const readMemory = Effect.fn('memory read')(function* (procRoot: string, stat: ProcStat): Effect.fn.Return<ProcessMemory, never, FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem
  const status = yield* fs.readFileString(`${procRoot}/${stat.pid}/status`).pipe(
    Effect.map(parseStatus),
    Effect.orElseSucceed(() => undefined),
  )
  const rollup = yield* fs.readFileString(`${procRoot}/${stat.pid}/smaps_rollup`).pipe(
    Effect.map(parseSmapsRollup),
    Effect.orElseSucceed(() => parseSmapsRollup('')),
  )

  const rssBytes = rollup.rssBytes ?? status?.rssBytes ?? null
  return { stat, rssBytes, pssBytes: rollup.pssBytes }
})

/** Every process the harness owns right now: a fresh listing, so a process that exited is not reported from an old read. */
export const sample = Effect.fn('scratch memory sample')(function* ({ root, procRoot }: SampleOptions) {
  const rows = yield* ownedRows(procRoot)
  const selected = selectOwned(root, rows)
  const memories = yield* Effect.forEach(selected, row => readMemory(procRoot, row))

  return { memories, totals: totalsOf(memories), pids: selected.map(row => row.pid) }
})

/** The kernel and host banner: two static strings from `/proc/sys`, never a process's data. */
const banner = (procRoot: string, name: string) =>
  Effect.flatMap(FileSystem.FileSystem, fs =>
    fs.readFileString(`${procRoot}/sys/kernel/${name}`).pipe(
      Effect.map(text => text.trim()),
      Effect.orElseSucceed(() => 'unknown'),
    ),
  )

const repoRoot = Effect.gen(function* () {
  const path = yield* Path.Path

  return path.resolve(path.dirname(yield* path.fromFileUrl(new URL(import.meta.url))), '..', '..')
})

/** What the served page and a scripted turn need exposed: `@default` reads plus the operations a client runs turns with. */
const scratchConfig = {
  server: { tokens: [{ token: 'secret:SCRATCH_MEMORY', participant: { id: 'owner', kind: 'human' } }], expose: ['@default', '@ui'] },
} as const

const scriptedTurns = [{ text: ['The scripted model answered one turn without a provider.'], usage: { inputTokens: 11, outputTokens: 12 } }]

const run = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const host = yield* Host
  const root = yield* repoRoot
  const directory = yield* fs.makeTempDirectory({ prefix: 'notrecode-scratch-memory-' })
  const home = path.join(directory, 'home')
  const project = path.join(directory, 'project')
  const user = path.join(directory, 'user')
  const script = path.join(directory, 'turns.json')
  const log = path.join(directory, 'serve.log')
  yield* Effect.addFinalizer(() => fs.remove(directory, { recursive: true }).pipe(Effect.ignore))
  for (const made of [home, project, user]) yield* fs.makeDirectory(made, { recursive: true })
  yield* fs.writeFileString(path.join(home, 'config.json'), JSON.stringify(scratchConfig))
  yield* fs.writeFileString(script, JSON.stringify(scriptedTurns))
  yield* fs.writeFileString(log, '')
  const token = `scratch-${yield* Clock.currentTimeMillis}-${WallClock.randomFloat().toString(36).slice(2)}`
  const env = yield* host.env
  const inherited = Object.fromEntries(
    ['PATH', 'TMPDIR', 'LANG', 'TERM'].flatMap(name => {
      const value = env[name]
      return value === undefined ? [] : [[name, value] as const]
    }),
  )
  const handle = yield* spawner.spawn(
    // `exec` makes node the group leader, so one signal reaches the server and everything it started.
    ChildProcess.make(
      '/bin/sh',
      [
        '-c',
        'exec "$@" >"$NOTRECODE_MEMORY_LOG" 2>&1',
        'sh',
        host.execPath,
        path.join(root, 'apps', 'cli', 'src', 'main.ts'),
        'serve',
        '--no-hot',
        '--port',
        '0',
      ],
      {
        cwd: project,
        env: {
          ...inherited,
          ...(yield* testOwnerEnv),
          HOME: user,
          NOTRECODE_HOME: home,
          NOTRECODE_PROJECT: project,
          NOTRECODE_SCRIPTED_MODEL: script,
          NOTRECODE_SECRET_SCRATCH_MEMORY: token,
          NOTRECODE_OPEN: '0',
          NOTRECODE_MEMORY_LOG: log,
          NO_COLOR: '1',
        },
        extendEnv: false,
        stdin: 'ignore',
        stdout: 'ignore',
        stderr: 'ignore',
        detached: true,
      },
    ),
  )
  const pid = Number(handle.pid)
  // The identity is read once, right after the spawn: every later sample compares against this start time.
  const identity = yield* Effect.gen(function* () {
    const row = yield* readStat(procRoot, pid)

    if (row === undefined) return undefined
    return { pid: row.pid, startTime: row.startTime }
  })
  if (identity === undefined)
    return yield* new ScratchMemoryFailure({
      message: `pid ${pid} vanished before its identity could be read.`,
      hint: `The server this recipe spawned exited early: run the same serve command by hand in ${project} and read its stderr.`,
    })
  /** The ws URL the server prints on its second line: the transport is bound and the first plugin load is done. */
  const ws = yield* Effect.gen(function* () {
    const ready = yield* Deferred.make<string>()
    yield* fs.watch(log).pipe(
      Stream.runForEach(() =>
        fs.readFileString(log).pipe(
          Effect.map(text => text.split('\n').find(line => line.startsWith('ws://'))),
          Effect.flatMap(line => (line === undefined ? Effect.void : Deferred.succeed(ready, line).pipe(Effect.asVoid))),
          Effect.ignore,
        ),
      ),
      Effect.ignore,
      Effect.forkScoped,
    )
    return yield* Effect.raceFirst(
      Deferred.await(ready).pipe(Effect.map(Option.some)),
      handle.exitCode.pipe(
        Effect.map(() => Option.none<string>()),
        Effect.orElseSucceed(() => Option.none<string>()),
      ),
    ).pipe(Effect.timeoutOption('90 seconds'), Effect.map(Option.flatten))
  })
  if (Option.isNone(ws)) {
    const text = yield* fs.readFileString(log).pipe(Effect.orElseSucceed(() => ''))
    yield* host.signalGroup({ pid, signal: 'SIGKILL' }).pipe(Effect.ignore)
    return yield* new ScratchMemoryFailure({
      message: `The scratch server printed no ws:// line. Its log:\n${text.trim().split('\n').slice(-15).join('\n')}`,
      hint: 'Read the log lines above: the serve command failed or bound nothing; fix that and rerun the recipe.',
    })
  }
  const readyPhase = yield* sample({ root: identity, procRoot })
  const runId = yield* Effect.scoped(
    Effect.gen(function* () {
      const client = yield* connect(ws.value, { token })
      const created = yield* client.invokeById('threads.create', { title: 'scratch memory turn' })
      const thread = yield* Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.String }))(created)
      yield* client.invokeById('messages.send', { thread: thread.id, parts: [{ _tag: 'Text', text: 'Answer in one line.' }] })
      const started = yield* client.invokeById('agent.run', { threadId: thread.id, wait: true })
      const run = yield* Schema.decodeUnknownEffect(Schema.Struct({ runId: Schema.String }))(started)

      return `${run.runId} (thread ${thread.id})`
    }),
  ).pipe(Effect.provide(NodeSocket.layerWebSocketConstructor))
  const turnPhase = yield* sample({ root: identity, procRoot })
  // Teardown of the process this recipe spawned, and of nothing else: its group id is its pid.
  yield* host.signalGroup({ pid, signal: 'SIGKILL' }).pipe(Effect.ignore)
  yield* handle.exitCode.pipe(Effect.ignore)
  const gone = yield* Effect.gen(function* () {
    const still = yield* sample({ root: identity, procRoot })

    return still.pids.length === 0
  })
  const afterPhase = yield* sample({ root: identity, procRoot })
  const report = renderReport({
    host: yield* banner(procRoot, 'hostname'),
    kernel: yield* banner(procRoot, 'osrelease'),
    root: identity,
    phases: [
      { label: 'ready', totals: readyPhase.totals, pids: readyPhase.pids },
      { label: 'after-turn', totals: turnPhase.totals, pids: turnPhase.pids },
      { label: 'after-teardown', totals: afterPhase.totals, pids: afterPhase.pids },
    ],
    notes: [
      `turn: ${runId}`,
      `teardown: ${gone ? 'every selected process is gone' : `still selected ${afterPhase.pids.join(', ')}`}`,
      'the live service on this host was never read or signalled: only the pid this run spawned',
    ],
  })
  yield* Console.log(report)
})

if (import.meta.main) Effect.scoped(run).pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
