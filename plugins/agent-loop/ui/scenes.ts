import { defineScenes } from '../../../tooling/ui-scenes/contracts.ts'
import type { Question } from '../src/question-contracts.ts'
import type { ToolTiming, TurnSummary } from '../src/turn-summary-contracts.ts'

/**
 * The agent loop's timeline islands: the question card under a `questions.ask` row (`src/ui/question-card.ts`) still
 * reading, refused, waiting with choice previews and a proposed reply, and answered; the line under a finished turn
 * (`src/ui/turn-footer.ts`) and the timing beside a tool row (`src/ui/tool-meta.ts`), on a desktop and on a phone.
 */

const at = 1_796_490_000_000

const base: Question = {
  id: 'q-1',
  askedBy: 'agent:coder',
  recipient: 'person:alice',
  threadId: 't-1',
  question: 'Ship the composer behind a flag today, or wait for the review?',
  options: [
    { label: 'Ship behind a flag', description: 'off for everyone until the review lands', preview: '<p>Settings → Labs → New composer</p>' },
    { label: 'Wait for the review', description: 'about two days' },
  ],
  multiSelect: false,
  allowCustom: true,
  preview: null,
  status: 'open',
  answer: null,
  links: [],
  createdAt: at,
  expiresAt: at + 1_800_000,
}

const open: Question = {
  ...base,
  proposal: { messageId: 'm-42', selected: ['Wait for the review'], custom: 'the review first, then ship', by: 'agent:coder', at: at + 30_000 },
}

const answered: Question = {
  ...base,
  id: 'q-2',
  status: 'answered',
  answer: { selected: ['Ship behind a flag'], custom: null, by: 'person:alice', at: at + 60_000 },
}

const turn: TurnSummary = {
  runId: 'r-1',
  threadId: 't-1',
  state: 'completed',
  startedAt: at,
  durationMs: 41_000,
  activeMs: 41_000,
  waitingMs: 0,
  line: 'ran 3 commands (1 failed) · edited 2 files · 41s',
  source: 'counts',
  counts: { commands: 3, failedCommands: 1, edited: ['src/a.ts', 'src/b.ts'], read: [], searches: 0, otherCalls: 0, failedCalls: 1 },
}

const timing: ToolTiming = { callId: 'c-1', runId: 'r-1', tool: 'shell_run', step: 1, startedAt: at, endedAt: at + 1_200, durationMs: 1_200, isError: false }

const question = (output: Question) => ({ operation: 'questions.batch', reply: { ok: true as const, output: [output] } })
const summary = (turns: ReadonlyArray<TurnSummary>) => ({ operation: 'turns.summary', reply: { ok: true as const, output: { turns } } })
const timings = (calls: ReadonlyArray<ToolTiming>) => ({ operation: 'turns.timing', reply: { ok: true as const, output: { calls } } })

export default defineScenes({
  plugin: 'agent-loop',
  scenes: [
    { id: 'agent-loop-question-card-loading', label: 'The question is still being read', state: 'loading', viewport: 'desktop', fixtures: [] },
    {
      id: 'agent-loop-question-card-error',
      label: 'The question could not be read',
      state: 'error',
      viewport: 'desktop',
      fixtures: [{ operation: 'questions.batch', reply: { ok: false, error: 'QuestionNotFound: no question for this call' } }],
    },
    {
      id: 'agent-loop-question-card-populated',
      label: 'A question waiting with a choice preview and the agent’s proposed reply',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [question(open), summary([turn]), timings([timing])],
    },
    {
      id: 'agent-loop-question-card-answered',
      label: 'An answered question, its turn line and its tool timing',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [question(answered), summary([]), timings([])],
    },
    {
      id: 'agent-loop-question-card-phone',
      label: 'The waiting question on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: [question(open), summary([turn]), timings([timing])],
    },
  ],
})
