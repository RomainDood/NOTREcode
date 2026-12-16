import type { Exposure } from '@notrecode/runtime-contracts/exposure'
import {
  goalsBlock,
  goalsComplete,
  goalsContinue,
  goalsCreate,
  goalsExtend,
  goalsGet,
  goalsList,
  goalsPause,
  goalsProgress,
  goalsResume,
  goalsUpdate,
  goalsWatch,
} from './contracts.ts'

const goalLine = '{id|head:8}\t{phase}\t{rounds}/{maxRounds}\t{objective|firstLine|head:60}[[\t({reason.code}: {reason.message|head:80})]]'

/** One goal in full (at `at`, a dotted path ending in `.`, or the output): what `notre goals show`, the TUI and the palette print. */
const detail = (at = '') => [
  `goal {${at}id} · {${at}phase} · round {${at}rounds}/{${at}maxRounds}[[ · idle {${at}idleRounds|unless:0}]][[ · block reports {${at}blockReports|unless:0}]]`,
  `thread {${at}threadId} · trigger {${at}triggerId}[[ · budget {${at}budgetId}]]`,
  `{${at}objective}`,
  `[[{${at}reason.code}: {${at}reason.message}]]`,
  `[[evidence: {${at}evidence}]]`,
]
const goalDetail = detail()

const threadArgument = [{ field: 'threadId', env: 'NOTRE_THREAD_ID' }]

/**
 * Every goal operation offered as a tool (agents, MCP, `notre goals …`, the web palette) with how it prints. A run that
 * changes the goal prints the goal; `goals.get` adds the history. Starting a round boots the agent loop, so the commands
 * that may start one keep the full profile; the reads boot the core one.
 */
export const goalExposures: ReadonlyArray<Exposure> = [
  {
    _tag: 'Tool',
    operation: goalsGet.id,
    cli: { path: ['goals', 'show'], aliases: [['goals', 'get']], positional: threadArgument, capabilities: [] },
    render: {
      _tag: 'Text',
      lines: [
        { when: '{goal|missing:none}', lines: ['no goal on this thread; `notre goals create <thread> --objective "…"` starts one.'] },
        { when: '{goal.id}', lines: detail('goal.') },
        { when: '{events|count|unless:0}', lines: ['', { each: 'events', lines: ['{at|time}\t{kind}\t{by}\t{detail|firstLine|head:100}'] }] },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: goalsList.id,
    cli: { capabilities: [], flags: { threadId: 'thread' } },
    render: {
      _tag: 'Text',
      lines: [
        {
          each: '',
          lines: [goalLine],
          // An empty scope is where a person learns what starts a goal on the thread they filtered to: the route takes it.
          empty: 'no goals yet; `notre goals create {@input.threadId|default:<thread>} --objective "…"` starts one.',
        },
      ],
    },
  },
  {
    _tag: 'Tool',
    operation: goalsCreate.id,
    cli: { positional: threadArgument, flags: { maxRounds: { name: 'max-rounds', aliases: ['rounds'] } } },
    render: { _tag: 'Text', lines: goalDetail },
  },
  { _tag: 'Tool', operation: goalsUpdate.id, cli: { positional: ['id'], capabilities: [] }, render: { _tag: 'Text', lines: goalDetail } },
  // A paused goal is one command from continuing, so it says which; a complete one is finished and names nothing to run.
  {
    _tag: 'Tool',
    operation: goalsPause.id,
    cli: { positional: ['id'], capabilities: [] },
    render: { _tag: 'Text', lines: [...goalDetail, { status: 'next: `notre goals resume {id}` continues it' }] },
  },
  { _tag: 'Tool', operation: goalsResume.id, cli: { positional: ['id'] }, render: { _tag: 'Text', lines: goalDetail } },
  { _tag: 'Tool', operation: goalsComplete.id, cli: { positional: ['id'], capabilities: [] }, render: { _tag: 'Text', lines: goalDetail } },
  {
    _tag: 'Tool',
    operation: goalsBlock.id,
    cli: { positional: ['id'], capabilities: [] },
    render: { _tag: 'Text', lines: [{ status: '{note}' }, ...detail('goal.')] },
  },
  { _tag: 'Tool', operation: goalsExtend.id, cli: { positional: ['id'] }, render: { _tag: 'Text', lines: goalDetail } },
  {
    _tag: 'Internal',
    operation: goalsWatch.id,
    reason: 'subscription: the goals panel and row follow one goal’s rounds, pauses and evidence live; goals.get and goals.list are the exposed reads',
  },
  { _tag: 'Internal', operation: goalsContinue.id, reason: 'the goal trigger’s action; a person resumes or extends a goal instead' },
  { _tag: 'Internal', operation: goalsProgress.id, reason: 'a seam other plugins finalize to add progress signals (a diff, a test run)' },
]
