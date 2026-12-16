import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/**
 * The Subagents panel as data, in the shape `ui.contributions` lists (the `PanelKind` variant of `UiContribution`): the
 * palette, the layout and the TUI reach it without loading a view. Typed by the layout's own contract (`satisfies`, a
 * type-only import), so a field the contract gains or renames is a type error here instead of a panel that silently draws
 * nothing; `plugins/delegation/test/ui.effect.test.ts` pins the exact value.
 *
 * `multiple: true`: two Subagents panels are two independent views, one per coordinator thread (`threadId`), which is
 * what a second panel of one kind means (writing plugins, rule 7).
 */

/** The one thread's children: its own `./ui/children` export, loaded when a panel first draws it. */
export const subagentsPanel = {
  _tag: 'PanelKind',
  plugin: 'delegation',
  id: 'subagents',
  title: 'Subagents',
  icon: 'users',
  multiple: true,
  // One coordinator thread's children: the palette opens it on the focused thread, the launcher leaves it to threads.
  params: ['threadId'],
  source: { _tag: 'Island', module: '@notrecode/delegation/ui/children' },
} satisfies UiContribution

/**
 * The stack above the composer's one line for the working subagents ("3 subagents ↗", owner round 6, folded
 * in the subagents round 3): a jump to the list of the turn that delegated them. In `thread.composer.dock` under the
 * thread's processes (110) and above the goal (200).
 */
export const subagentRowsItem = {
  _tag: 'SlotItem',
  plugin: 'delegation',
  slot: 'thread.composer.dock',
  id: 'delegation.rows',
  rank: 120,
  title: 'Subagents',
  source: { _tag: 'Island', module: '@notrecode/delegation/ui/subagent-rows' },
} satisfies UiContribution

/**
 * The same link on the Working row's line while the delegating turn runs (subagents round 4): "Working 7s · 3 subagents
 * ↗"; the dock's own line speaks only once that turn is over.
 */
export const subagentWorkingItem = {
  ...subagentRowsItem,
  slot: 'thread.composer.working',
  id: 'delegation.working',
  rank: 100,
} satisfies UiContribution

/**
 * DSH's per-turn subagent rows (owner item 2): under a finished turn, every subagent it started — a notrecode delegation
 * or the external CLI's own `Agent` call — with its state, its task and its outcome or elapsed time; a press opens it.
 */
export const turnSubagentsItem = {
  _tag: 'SlotItem',
  plugin: 'delegation',
  slot: 'timeline.turn.footer',
  id: 'delegation.turn',
  title: 'Subagents of this turn',
  source: { _tag: 'Island', module: '@notrecode/delegation/ui/turn-subagents' },
} satisfies UiContribution

/** The same list under a running turn's Working line: a Claude Code turn waits on its `Agent` calls while they run. */
export const turnSubagentsLiveItem = {
  ...turnSubagentsItem,
  slot: 'timeline.turn.live',
  id: 'delegation.turn.live',
} satisfies UiContribution

/**
 * A working thread's subagents under its row in the thread list (`thread.row.children`), as dshfiles lists them: the
 * running turn's delegations and the CLI's own `Agent` calls, read by `delegation.running`.
 */
export const rowSubagentsItem = {
  _tag: 'SlotItem',
  plugin: 'delegation',
  slot: 'thread.row.children',
  id: 'delegation.row',
  rank: 100,
  title: 'Running subagents',
  source: { _tag: 'Island', module: '@notrecode/delegation/ui/row-subagents' },
} satisfies UiContribution

/**
 * The rest of a subagent call's timeline row, as dshfiles reads it (owner 2026-12-14): a launch's model and "Done · 1h
 * 19m", a message's recipient and "Message delivered" (`delegation.callSubagents`). Claude Code's launch tools and the
 * one it writes to a running subagent with.
 */
export const callSubagentItems = ['Agent', 'Task', 'SendMessage'].map(
  tool =>
    ({
      _tag: 'SlotItem',
      plugin: 'delegation',
      slot: `timeline.tool.meta:${tool}`,
      id: `delegation.call.${tool}`,
      title: 'Subagent call',
      source: { _tag: 'Island', module: '@notrecode/delegation/ui/call-subagent' },
    }) satisfies UiContribution,
)

/**
 * The subagents' reports in the coordinator's thread (owner 2026-12-16): each `delegation.results` part draws the
 * reporting subagents by title, outcome and one-line result (a failed one says what failed), and consecutive reports group
 * into one row (`group`) instead of a stack of identical "subagent reported back" lines.
 */
export const resultsNoticeItem = {
  _tag: 'SlotItem',
  plugin: 'delegation',
  slot: 'timeline.part:delegation.results',
  id: 'delegation.results',
  title: 'Subagent results',
  group: true,
  source: { _tag: 'Island', module: '@notrecode/delegation/ui/results-notice' },
} satisfies UiContribution

/**
 * The context column's Subagents card (owner 2026-12-13, t3code's and Claude's right-side cards): the thread's working
 * subagents and its recent settled ones, counted by state (running and finished); a press opens one in its own tab, or
 * focuses the one already open. After where the thread runs and its changes, before its review and work.
 */
export const subagentsCard = {
  _tag: 'ContextCard',
  plugin: 'delegation',
  id: 'subagents',
  title: 'Subagents',
  icon: 'users',
  rank: 250,
  query: { operation: 'delegation.threadSubagents', input: { threadId: '{threadId}' } },
  has: { field: 'rows' },
  summary: ['{runningText} · {finishedText}', '{runningText}', '{finishedText}', '{count|plural:subagent|subagents}'],
  rows: {
    list: 'rows',
    label: ['{name}'],
    // The row's value slot holds its live time, so its model and login lead the detail line.
    detail: [
      '{modelName} · {account} · {current}',
      '{modelName} · {current}',
      '{current}',
      '{modelName} · {account} · {result}',
      '{modelName} · {result}',
      '{result}',
      '{modelName} · {account}',
      '{modelName}',
    ],
    state: 'mark',
    since: 'since',
    open: {
      command: 'page.panel.open',
      input: { kind: '{openKind}', params: { threadId: '{openThreadId}' } },
    },
  },
} satisfies UiContribution

/**
 * The Subagents card's body in the context column (`context.card:<card>`, owner 2026-12-16): the same expandable rows
 * the composer's expanded list draws (`subagent-list.ts`), active ones with their live step and elapsed time, in place
 * of the card's generic rows.
 */
export const subagentsCardBody = {
  _tag: 'SlotItem',
  plugin: 'delegation',
  slot: 'context.card:delegation.subagents',
  id: 'delegation.subagents.body',
  title: 'Subagents',
  source: { _tag: 'Island', module: '@notrecode/delegation/ui/subagents-card' },
} satisfies UiContribution

/**
 * The context column's Background jobs card (owner 2026-12-14: "you said a background job started but I can't see it
 * anywhere"): the thread's commands its agent runs in the background (`Bash` with `run_in_background`, `Monitor`), each
 * with its live time while it runs and how it ended for a while after. After the subagents, as their sibling.
 */
export const backgroundJobsCard = {
  _tag: 'ContextCard',
  plugin: 'delegation',
  id: 'background-jobs',
  title: 'Background jobs',
  icon: 'terminal',
  rank: 260,
  query: { operation: 'delegation.threadBackgroundJobs', input: { threadId: '{threadId}' } },
  has: { field: 'rows' },
  summary: ['{runningText} · {count|plural:job|jobs}', '{count|plural:job|jobs}'],
  rows: {
    list: 'rows',
    label: ['{name}'],
    detail: ['{command}'],
    value: ['{outcome}'],
    state: 'mark',
    since: 'since',
  },
} satisfies UiContribution
