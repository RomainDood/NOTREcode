import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/**
 * The Questions panel (`plugins/agent-loop/README.md`): every question of a thread, or the
 * person's across threads, with the asks the workstream contributes, grouped Open / Answered / History. It is its own
 * panel kind, not a lens inside Work, because the list must work with the workstream off; the Work card and Work rows
 * link into it instead of copying it. `multiple: true`: two Questions panels are two views with their own filters in
 * the URL (writing plugins, rule 7). `thread` and `item` are what the thread's Questions card opens it with.
 */
export const questionsPanel = {
  _tag: 'PanelKind',
  plugin: 'agent-loop',
  id: 'questions.questions',
  title: 'Questions',
  description: 'Everything asked and answered in a thread, or your own questions across threads, with the work that resolved them.',
  icon: 'chat',
  multiple: true,
  params: ['thread', 'item'],
  instanceKey: 'thread',
  keywords: 'questions asks answers proposals open answered withdrawn',
  source: { _tag: 'Island', module: '@notrecode/agent-loop/ui/questions' },
} satisfies UiContribution

/**
 * The thread context column's Questions card, before Work (rank 340): open questions first, then the newest answer, and
 * a line the person presses to open the panel on that row. Withdrawn and older answers fold into one action whose count
 * the counts carry, so the card stays short.
 */
export const questionsCard = {
  _tag: 'ContextCard',
  plugin: 'agent-loop',
  id: 'questions',
  title: 'Questions',
  icon: 'chat',
  rank: 340,
  query: { operation: 'questions.board', input: { threadId: '{threadId}' } },
  has: { field: 'rows' },
  // "Questions · 3 waiting · 1 new": one line that never wraps; the anchor of "new" rides in the tip and a quiet line.
  needs: { field: 'counts.needsYou', reason: ['{counts.needsYou} waiting'] },
  answeredInPlace: ['{counts.needsYou} waiting'],
  summary: ['{settled}', '{counts.answered} answered of {counts.total}'],
  // Every question answered: the strip and the folded card wear the answered check (golden rule 16, not a "✓" in the words).
  settled: { field: 'settled', equals: 'answered', as: 'answered' },
  // What changed since this viewer last read the thread, dated: the card's one marker for a person coming back.
  // Coming back, what others answered while you were away counts too ("2 new · 1 answered"); your own answers never do.
  delta: {
    list: 'card',
    at: 'cardNewAt',
    label: ['{count} new'],
    tip: ['since {sinceDay}, your last visit'],
    short: ['since {sinceDayShort}'],
    also: { list: 'rows', at: 'othersAnsweredAt', label: ['{count} answered'] },
  },
  rows: {
    list: 'card',
    label: ['{text}'],
    detail: ['{cardDetail}'],
    value: ['{cardValue}'],
    // The answer under "Latest answer" carries the answered glyph instead of a dot.
    state: 'cardMark',
    // The answered row sits under a thin rule, apart from what still waits.
    divider: { field: 'latestAnswer', label: ['Latest answer'] },
    // The panel's row grammar: whose it is as a tile, the words, then the age.
    avatar: { id: 'cardWho', name: ['{cardWhoName}'] },
    // A row that changed since this viewer last looked carries the panel's one dot.
    newer: 'cardNewAt',
    links: {
      list: 'link',
      label: ['{kind} {label}', '{kind} {value}'],
      command: 'page.panel.open',
      input: { kind: 'vcs-history', params: { threadId: '{threadId}', revision: '{value}' } },
    },
    open: { command: 'page.panel.open', input: { kind: 'questions.questions', params: { thread: '{threadId}', item: '{id}' } } },
  },
  actions: [
    {
      id: 'open-questions',
      title: 'See all questions',
      icon: 'panel',
      command: 'page.panel.open',
      input: { kind: 'questions.questions', params: { thread: '{threadId}' } },
      // One quiet text button: the dock's places menu beside it read as an unlabelled caret, and a box beside the rows
      // read as a second card.
      places: false,
      quiet: true,
    },
  ],
} satisfies UiContribution

/**
 * The question's timeline row is a bare "Ask": the card under it carries the question, so the row does not say it twice
 * (flat-UI council, round 1).
 */
export const askToolView = {
  _tag: 'ToolView',
  plugin: 'agent-loop',
  id: 'agent-loop.view.questions.ask',
  tool: 'questions.ask',
  label: 'Ask',
} satisfies UiContribution

/**
 * The card under a `questions.ask` row: the question and the composer the Questions panel draws (`src/ui/question-card.ts`).
 * Claude Code's own AskUserQuestion row reads and carries the same bare Ask row and card, so its timeline has one row.
 */
export const questionTimelineCard = {
  _tag: 'SlotItem',
  plugin: 'agent-loop',
  slot: 'timeline.card:questions.ask',
  id: 'questions.card',
  title: 'Question',
  source: { _tag: 'Island', module: '@notrecode/agent-loop/ui/question-card' },
} satisfies UiContribution

export const askUserQuestionView = {
  _tag: 'ToolView',
  plugin: 'agent-loop',
  id: 'agent-loop.view.ask-user-question',
  tool: 'AskUserQuestion',
  label: 'Ask',
} satisfies UiContribution

export const askUserQuestionTimelineCard = {
  _tag: 'SlotItem',
  plugin: 'agent-loop',
  slot: 'timeline.card:AskUserQuestion',
  id: 'questions.card.ask-user-question',
  title: 'Question',
  source: { _tag: 'Island', module: '@notrecode/agent-loop/ui/question-card' },
} satisfies UiContribution

/** The reminder the loop posts when its runtime context changed: one quiet "Context updated" row, not its raw text. */
export const contextUpdatedRow = {
  _tag: 'SlotItem',
  plugin: 'agent-loop',
  slot: 'timeline.part:agent-loop.context-injection',
  id: 'agent-loop.context-updated',
  title: 'Context updated',
  source: { _tag: 'Island', module: '@notrecode/agent-loop/ui/context-row' },
} satisfies UiContribution

/**
 * The open thread's share of the context window, and of its input the provider cache served, on a terminal status line.
 * Whole percents: a decimal costs two columns nobody acts on, and at 80 columns the chip dropped from the line. A window
 * share that rounds to 0% draws nothing, so an idle fresh thread shows no number to act on.
 */
export const contextStatusItem = {
  _tag: 'StatusItem',
  plugin: 'agent-loop',
  id: 'context',
  title: 'Context',
  query: { operation: 'agent.context', input: { threadId: '{threadId}' }, field: 'window.percent' },
  label: ['ctx {window.percent}% · cache {cache.hitPercent}%', 'ctx {window.percent}%'],
} satisfies UiContribution

/** The line under each finished agent turn (`turnSummary.footer`). */
export const turnFooter = {
  _tag: 'SlotItem',
  plugin: 'agent-loop',
  slot: 'timeline.turn.footer',
  id: 'turn-summary.footer',
  title: 'Turn summary',
  source: { _tag: 'Island', module: '@notrecode/agent-loop/ui/turn-footer' },
} satisfies UiContribution

/** How long each tool call took, beside its row (`turnSummary.toolTiming`). */
export const toolTimingMeta = {
  _tag: 'SlotItem',
  plugin: 'agent-loop',
  slot: 'timeline.tool.meta',
  id: 'turn-summary.tool-meta',
  title: 'Tool timing',
  source: { _tag: 'Island', module: '@notrecode/agent-loop/ui/tool-meta' },
} satisfies UiContribution

/**
 * DSH's Working row, the top of the stack above the composer: what the running turn does now, its time and its steps.
 * First on the Working line (`thread.composer.working`), which the thread panel draws only while a turn works, with
 * that turn as `runId`; what else the turn keeps at work (the delegation plugin's subagents, rank 100) follows it.
 */
export const liveWorkItem = {
  _tag: 'SlotItem',
  plugin: 'agent-loop',
  slot: 'thread.composer.working',
  id: 'agent-loop.live-work',
  rank: 50,
  title: 'Working',
  source: { _tag: 'Island', module: '@notrecode/agent-loop/ui/live-work' },
} satisfies UiContribution

/**
 * What the thread waits on, under its Working row (the turn's live view, `timeline.turn.live`): the running processes
 * the thread owns, a host-attributed test runner or harness, background commands, running subagents and remote test
 * runs, each with its clock and a press that opens it. The same island as the composer's Working row (`live-work.ts`),
 * which branches on the slot's params: the timeline's `turn: running` picks the live list.
 */
export const turnWorkItem = {
  _tag: 'SlotItem',
  plugin: 'agent-loop',
  slot: 'timeline.turn.live',
  id: 'agent-loop.turn-work',
  rank: 50,
  title: 'Running work',
  source: { _tag: 'Island', module: '@notrecode/agent-loop/ui/live-work' },
} satisfies UiContribution

/** The tool the turn runs now, beside the composer's model (DSH's order: more, the model, this, the context ring, Send). */
export const runningToolItem = {
  _tag: 'SlotItem',
  plugin: 'agent-loop',
  slot: 'thread.composer.end',
  id: 'agent-loop.running-tool',
  rank: 300,
  title: 'Running tool',
  source: { _tag: 'Island', module: '@notrecode/agent-loop/ui/running-tool' },
} satisfies UiContribution
