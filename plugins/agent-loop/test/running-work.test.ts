import { assert, describe, it } from '@effect/vitest'
import { RunningWork } from '../src/ui/running-work.ts'

const threadId = 't1'
const runId = 'run-1'

const input = {
  threadId,
  runId,
  since: 2_000,
  now: 66_000,
  surface: 'live' as const,
  processes: [
    { name: 'web', command: 'pnpm dev', status: 'running', startedAt: 1_000, terminal: false, pid: 100 },
    { name: 'done', command: 'true', status: 'exited', startedAt: 900, terminal: false, pid: 101 },
    { name: 'terminal:t1:p1', command: '/bin/sh', status: 'running', startedAt: 950, terminal: true, pid: 102 },
  ],
  hostProcesses: [
    { pid: 100, ppid: 1, name: 'node', command: 'pnpm dev', owner: { kind: 'supervised', label: 'web', thread: threadId } },
    { pid: 200, ppid: 100, name: 'vitest', command: 'node vitest run', owner: { kind: 'test', label: 'vitest', thread: threadId } },
    { pid: 201, ppid: 200, name: 'node', command: 'node vitest worker', owner: { kind: 'test', label: 'vitest', thread: threadId } },
    { pid: 300, ppid: 1, name: 'claude', command: 'claude', owner: { kind: 'harness', label: 'claude', thread: threadId } },
    { pid: 400, ppid: 1, name: 'jest', command: 'jest', owner: { kind: 'test', label: 'jest', thread: 't2' } },
    { pid: 500, ppid: 1, name: 'zsh', command: 'zsh', owner: null },
  ],
  subagents: [
    {
      id: 'r1',
      name: 'suite',
      task: 'Run the tests',
      state: 'running',
      current: 'Bash vitest',
      startedAt: 4_000,
      threadId: 'child-1',
      callId: null,
      turnRunId: runId,
    },
    {
      id: 'r2',
      name: 'cli child',
      task: 'Map the files',
      state: 'running',
      current: null,
      startedAt: 4_500,
      threadId: null,
      callId: 'call-2',
      turnRunId: runId,
    },
    {
      id: 'r3',
      name: 'finished',
      task: 'Done',
      state: 'finished',
      current: null,
      startedAt: 3_000,
      threadId: 'child-3',
      callId: null,
      turnRunId: runId,
    },
  ],
  backgroundJobs: [
    { callId: 'job-1', name: 'watch', command: 'node --watch src', mark: 'running', startedAt: 3_000, since: null },
    { callId: 'job-2', name: 'old', command: 'true', mark: 'passed', startedAt: 1_000, since: null },
  ],
  runs: [
    { runId: 'tests-1', kind: 'tests.run', state: 'running', createdAt: 5_000 },
    { runId, kind: 'agent.turn', state: 'running', createdAt: 1_000 },
    { runId: 'tests-0', kind: 'tests.run', state: 'completed', createdAt: 500 },
  ],
}

describe('what a thread waits on', () => {
  it('names the processes it owns, the CLI work, its subagents and remote test runs, each with a start and a place to open', () => {
    const items = RunningWork.of(input)
    assert.deepStrictEqual(
      items.map(item => [item.id, item.kind, item.name, item.startedAt]),
      [
        ['host:test:vitest', 'test', 'vitest', 1_000],
        ['process:web', 'process', 'web', 1_000],
        ['host:harness:claude', 'process', 'claude', 2_000],
        ['job:job-1', 'command', 'watch', 3_000],
        ['run:tests-1', 'run', 'Tests', 5_000],
      ],
    )
    assert.deepInclude(
      items.find(item => item.id === 'process:web'),
      {
        detail: 'pnpm dev',
        open: { _tag: 'Panel', kind: 'processes', params: { process: 'web' } },
      },
    )
    assert.deepInclude(
      items.find(item => item.id === 'host:test:vitest'),
      { open: { _tag: 'Panel', kind: 'host', params: {} } },
    )
    assert.deepInclude(
      items.find(item => item.id === 'job:job-1'),
      {
        detail: 'node --watch src',
        open: { _tag: 'Command', command: 'timeline.tool.reveal', input: { callId: 'job-1' } },
      },
    )
    assert.deepInclude(
      items.find(item => item.id === 'run:tests-1'),
      {
        open: { _tag: 'Panel', kind: 'runs', params: { runId: 'tests-1' } },
      },
    )
  })

  it('under a running turn, leaves the turn’s subagents to its subagent list; in the composer card and a mirrored thread lists them', () => {
    const live = RunningWork.of(input)
    assert.notInclude(
      live.map(item => item.id),
      'subagent:r1',
    )
    const composer = RunningWork.of({ ...input, surface: 'composer' })
    assert.includeMembers(
      composer.map(item => item.id),
      ['subagent:r1', 'subagent:r2'],
    )
    assert.deepInclude(
      composer.find(item => item.id === 'subagent:r1'),
      {
        detail: 'Bash vitest',
        open: { _tag: 'Panel', kind: 'thread', params: { threadId: 'child-1' } },
      },
    )
    assert.deepInclude(
      composer.find(item => item.id === 'subagent:r2'),
      {
        open: { _tag: 'Command', command: 'timeline.tool.reveal', input: { callId: 'call-2' } },
      },
    )
    const mirrored = RunningWork.of({ ...input, runId: '', surface: 'live' })
    assert.includeMembers(
      mirrored.map(item => item.id),
      ['subagent:r1', 'subagent:r2'],
    )
  })

  it('drops a host test runner the supervisor already lists, and a test runner a thread’s own process already names', () => {
    const supervised = RunningWork.of({
      ...input,
      processes: [{ name: 'vitest', command: 'pnpm exec vitest', status: 'running', startedAt: 1_000, terminal: false, pid: 100 }],
    })
    assert.deepStrictEqual(
      supervised.filter(item => item.kind === 'process' || item.kind === 'test').map(item => item.id),
      ['process:vitest', 'host:harness:claude'],
    )
  })

  it('counts each running thing in whole seconds from its own start, and falls back to the thread’s working start for a CLI child', () => {
    const items = RunningWork.of({ ...input, hostProcesses: [input.hostProcesses[3]!] })
    const claude = items.find(item => item.id === 'host:harness:claude')
    assert.isDefined(claude)
    if (claude === undefined) return
    assert.strictEqual(RunningWork.elapsed(claude, 66_000), '1m 04s')
    assert.strictEqual(RunningWork.elapsed(claude, 2_500), '0s')
  })
})
