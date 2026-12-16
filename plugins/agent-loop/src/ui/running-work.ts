import { TextKit } from '@notrecode/runtime-contracts/text'
import { Option, Schema } from 'effect'

/**
 * What the thread works on long enough to wait for, as the Working row and its turn live view name it: running processes
 * the thread owns (a supervised process of the processes plugin, or one host-monitor attributes to the thread, like a
 * `vitest` child of its CLI), the CLI's background commands, its running subagents and the thread's remote test runs.
 * One row each, with the name, how long it has been running and where a press opens it. Read from the operations that
 * already own those facts; nothing here starts, stops or reads a process tree itself.
 */

const ProcessRow = Schema.Struct({
  name: Schema.String,
  command: Schema.String,
  status: Schema.String,
  startedAt: Schema.Number,
  terminal: Schema.Boolean,
  pid: Schema.NullOr(Schema.Int),
})
const Processes = Schema.Array(ProcessRow)

const HostProcess = Schema.Struct({
  pid: Schema.Int,
  ppid: Schema.Int,
  name: Schema.String,
  command: Schema.String,
  owner: Schema.NullOr(Schema.Struct({ kind: Schema.String, label: Schema.String, thread: Schema.NullOr(Schema.String) })),
})
const HostProcesses = Schema.Struct({ processes: Schema.Array(HostProcess) })

const SubagentRow = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  task: Schema.String,
  state: Schema.String,
  current: Schema.NullOr(Schema.String),
  startedAt: Schema.Number,
  threadId: Schema.NullOr(Schema.String),
  callId: Schema.NullOr(Schema.String),
  turnRunId: Schema.optionalKey(Schema.String),
})
const Subagents = Schema.Struct({ rows: Schema.Array(SubagentRow) })

const BackgroundRow = Schema.Struct({
  callId: Schema.String,
  name: Schema.String,
  command: Schema.String,
  mark: Schema.String,
  startedAt: Schema.Number,
  since: Schema.NullOr(Schema.Number),
})
const BackgroundJobs = Schema.Struct({ rows: Schema.Array(BackgroundRow) })

const RunRow = Schema.Struct({
  runId: Schema.String,
  kind: Schema.String,
  state: Schema.String,
  createdAt: Schema.Number,
})
const Runs = Schema.Array(RunRow)

const WorkOpen = Schema.Union([
  Schema.TaggedStruct('Panel', { kind: Schema.String, params: Schema.Record(Schema.String, Schema.String) }),
  Schema.TaggedStruct('Command', { command: Schema.String, input: Schema.Record(Schema.String, Schema.String) }),
])

const WorkItem = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(['process', 'command', 'subagent', 'test', 'run']),
  name: Schema.String,
  detail: Schema.String,
  startedAt: Schema.Number,
  open: WorkOpen,
})

type Process = (typeof ProcessRow)['Type']
type HostRow = (typeof HostProcess)['Type']
type Subagent = (typeof SubagentRow)['Type']
type Background = (typeof BackgroundRow)['Type']
type Run = (typeof RunRow)['Type']
type Item = (typeof WorkItem)['Type']
type Open = (typeof WorkOpen)['Type']

interface Input {
  readonly threadId: string
  readonly runId: string
  readonly since: number
  readonly now: number
  /** `live` is the timeline's turn live view, where the delegation plugin already lists the running turn's subagents. */
  readonly surface: 'composer' | 'live'
  readonly processes: ReadonlyArray<Process>
  readonly hostProcesses: ReadonlyArray<HostRow>
  readonly subagents: ReadonlyArray<Subagent>
  readonly backgroundJobs: ReadonlyArray<Background>
  readonly runs: ReadonlyArray<Run>
}

const oneLine = (text: string, max: number): string => TextKit.clip({ text: text.replace(/\s+/gu, ' ').trim(), max })

const runName = (kind: string): string => {
  if (kind === 'tests.run') return 'Tests'
  const name = kind.replace(/[._-]+/gu, ' ').trim()
  return name === '' ? kind : name.charAt(0).toUpperCase() + name.slice(1)
}

const of = (input: Input): ReadonlyArray<Item> => {
  const items: Array<Item> = []
  const knownPids = new Set<number>()
  const runningByPid = new Map<number, Process>()
  for (const row of input.processes) {
    if (row.pid === null) continue
    knownPids.add(row.pid)
  }
  const running = input.processes.filter(row => row.status === 'running' && !row.terminal)
  for (const row of running) if (row.pid !== null) runningByPid.set(row.pid, row)

  for (const row of running)
    items.push({
      id: `process:${row.name}`,
      kind: 'process',
      name: row.name,
      detail: oneLine(row.command, 200),
      startedAt: row.startedAt,
      open: { _tag: 'Panel', kind: 'processes', params: { process: row.name } },
    })

  // Host processes host-monitor attributes to this thread: a test runner a CLI spawned (`vitest`), a harness CLI, a
  // child of one of those. Grouped by owner, since one runner forks several workers. Supervised processes are already
  // in the list above from the supervisor's own records, which carry their start time.
  const parentOf = new Map(input.hostProcesses.map(row => [row.pid, row.ppid] as const))
  const startedOf = (row: HostRow): number => {
    let pid = row.ppid
    for (let step = 0; step < 16 && pid !== 0 && pid !== row.pid; step += 1) {
      const supervised = runningByPid.get(pid)
      if (supervised !== undefined) return supervised.startedAt
      const next = parentOf.get(pid)
      if (next === undefined || next === pid) break
      pid = next
    }
    return input.since > 0 ? input.since : input.now
  }
  const groups = new Map<string, { readonly kind: string; readonly label: string; readonly rows: Array<HostRow> }>()
  for (const row of input.hostProcesses) {
    const owner = row.owner
    if (owner === null || owner.thread !== input.threadId) continue
    if (owner.kind === 'supervised' || owner.kind === 'server' || owner.kind === 'supervisor') continue
    if (owner.kind === 'worker' || owner.kind === 'notre' || owner.kind === 'child') continue
    if (knownPids.has(row.pid)) continue
    const key = `${owner.kind}:${owner.label}`
    const found = groups.get(key)
    if (found === undefined) groups.set(key, { kind: owner.kind, label: owner.label, rows: [row] })
    else found.rows.push(row)
  }
  for (const group of groups.values()) {
    if (group.kind === 'test' && running.some(row => row.name.toLowerCase() === group.label.toLowerCase())) continue
    const first = group.rows[0]
    if (first === undefined) continue
    items.push({
      id: `host:${group.kind}:${group.label}`,
      kind: group.kind === 'test' ? 'test' : 'process',
      name: group.label,
      detail: oneLine(first.command, 200),
      startedAt: Math.min(...group.rows.map(startedOf)),
      open: { _tag: 'Panel', kind: 'host', params: {} },
    })
  }

  for (const row of input.backgroundJobs) {
    if (row.mark !== 'running') continue
    items.push({
      id: `job:${row.callId}`,
      kind: 'command',
      name: row.name,
      detail: row.command === '' || row.command === row.name ? '' : oneLine(row.command, 200),
      startedAt: row.since ?? row.startedAt,
      open: { _tag: 'Command', command: 'timeline.tool.reveal', input: { callId: row.callId } },
    })
  }

  for (const row of input.subagents) {
    if (row.state !== 'running') continue
    if (input.surface === 'live' && input.runId !== '' && row.turnRunId === input.runId) continue
    const open: Open =
      row.threadId !== null
        ? { _tag: 'Panel', kind: 'thread', params: { threadId: row.threadId } }
        : row.callId !== null
          ? { _tag: 'Command', command: 'timeline.tool.reveal', input: { callId: row.callId } }
          : { _tag: 'Panel', kind: 'subagents', params: { threadId: input.threadId } }
    items.push({
      id: `subagent:${row.id}`,
      kind: 'subagent',
      name: row.name,
      detail: oneLine(row.current ?? row.task, 200),
      startedAt: row.startedAt,
      open,
    })
  }

  for (const row of input.runs) {
    if (row.runId === input.runId) continue
    if (row.state === 'completed' || row.state === 'failed' || row.state === 'cancelled') continue
    if (row.kind === 'agent.turn' || row.kind.startsWith('agent.external.')) continue
    const name = runName(row.kind)
    items.push({
      id: `run:${row.runId}`,
      kind: 'run',
      name,
      detail: '',
      startedAt: row.createdAt,
      open: { _tag: 'Panel', kind: 'runs', params: { runId: row.runId } },
    })
  }

  return items.toSorted((left, right) => left.startedAt - right.startedAt || left.id.localeCompare(right.id))
}

export class RunningWork {
  static readonly Item = WorkItem
  static readonly decodeProcesses = Schema.decodeUnknownOption(Processes)
  static readonly decodeHostProcesses = Schema.decodeUnknownOption(HostProcesses)
  static readonly decodeSubagents = Schema.decodeUnknownOption(Subagents)
  static readonly decodeBackgroundJobs = Schema.decodeUnknownOption(BackgroundJobs)
  static readonly decodeRuns = Schema.decodeUnknownOption(Runs)

  static readonly of = of

  /** How long one running thing has run, at the page's last tick: the same whole seconds as every other timer. */
  static readonly elapsed = (item: Pick<Item, 'startedAt'>, now: number): string => TextKit.elapsed({ since: item.startedAt, now })

  /** The decoded form of one read, or `null` when the plugin is off or answered another shape. */
  static readonly decoded = <A>(decoded: Option.Option<A>): A | null => Option.getOrNull(decoded)
}
