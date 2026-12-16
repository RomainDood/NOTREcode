import { assert, describe, it } from '@effect/vitest'
import { ContextCards } from '@notrecode/runtime-contracts/context-cards'
import { Effect } from 'effect'
import type { delegationThreadSubagents } from '../src/contracts.ts'
import { subagentsCard } from '../src/ui-metadata.ts'

type Row = (typeof delegationThreadSubagents.output.Type)['rows'][number]

/**
 * Owner 2026-12-13: the context column (Where, Changes…) had no subagents card. It lists the thread's subagents with their
 * model, account and live time, and a press opens one in its own tab: a delegation's thread, a CLI subagent's transcript.
 */
const row = (over: Partial<Row>): Row => ({
  source: 'cli',
  id: 'toolu_1',
  name: 'Split agent turns',
  task: 'Split agent turns like dshfiles',
  state: 'running',
  result: null,
  detail: null,
  current: 'Run pnpm typecheck',
  steps: [],
  model: 'claude-code/claude-opus-5-5',
  account: 'Claude Alex',
  startedAt: 1_000,
  finishedAt: null,
  threadId: null,
  callId: 'toolu_1',
  retryBlockedBy: null,
  parent: null,
  depth: 0,
  turnRunId: 'turn-1',
  openKind: 'thread',
  openThreadId: 'sub-thread-1',
  mark: 'running',
  modelName: 'claude-opus-5-5',
  since: 1_000,
  ...over,
})

describe("the context column's Subagents card", () => {
  it.effect('lists each subagent with its model and account, and opens a CLI one in its own tab', () =>
    Effect.sync(() => {
      const answer = {
        rows: [
          row({}),
          row({
            source: 'notrecode',
            id: 'run-a',
            name: 'apples',
            threadId: 'child-a',
            callId: null,
            state: 'finished',
            mark: 'passed',
            since: null,

            modelName: null,
            model: null,
            current: null,
            result: 'apples: 3',
            openKind: 'thread',
            openThreadId: 'child-a',
          }),
        ],
        count: 2,
        running: 1,
        finished: 1,
        runningText: '1 running',
        finishedText: '1 finished',
      }
      const card = ContextCards.view({ now: 0, card: subagentsCard, answer, threadId: 'parent' })
      assert.isNotNull(card)
      assert.strictEqual(card?.summary, '1 running · 1 finished')
      const [cli, delegated] = card?.rows ?? []
      assert.strictEqual(cli?.label, 'Split agent turns')
      assert.strictEqual(cli?.detail, 'claude-opus-5-5 · Claude Alex · Run pnpm typecheck')
      assert.deepStrictEqual(cli?.open, {
        command: 'page.panel.open',
        input: { kind: 'thread', params: { threadId: 'sub-thread-1' } },
      })
      assert.strictEqual(delegated?.detail, 'apples: 3')
      assert.deepInclude(delegated?.open?.input, { kind: 'thread' })
    }),
  )

  it.effect('says the finished count once nothing runs, and is hidden for a thread without subagents', () =>
    Effect.sync(() => {
      const settled = {
        rows: [row({ state: 'finished', mark: 'passed', since: null })],
        count: 1,
        running: 0,
        finished: 1,
        runningText: '',
        finishedText: '1 finished',
      }
      assert.strictEqual(ContextCards.view({ now: 0, card: subagentsCard, answer: settled, threadId: 'parent' })?.summary, '1 finished')
      assert.isNull(
        ContextCards.view({
          now: 0,
          card: subagentsCard,
          answer: { rows: [], count: 0, running: 0, finished: 0, runningText: '', finishedText: '' },
          threadId: 'parent',
        }),
      )
    }),
  )
})
