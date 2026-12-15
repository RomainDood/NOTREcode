import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { TextKit, wallSeconds } from '@notrecode/runtime-contracts/text'
import { runsRetry } from '@notrecode/runs/contracts'
import { messagesWatch } from '@notrecode/threads/contracts'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { askPerson } from '@notrecode/web-plugin/ask-person'
import { KernelClient } from '@notrecode/web-plugin/client'
import { PageDialog } from '@notrecode/web-plugin/dialog'
import { classes, inlineError, truncate } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { copyText } from '@notrecode/web-plugin/clipboard'
import { toasts } from '@notrecode/web-plugin/toast'
import { providerIcon } from '@notrecode/web-plugin/provider-icon'
import { stackIcons, textShimmer } from '@notrecode/web-plugin/stack-card'
import { Clock, Effect, Layer, Schema, Stream } from 'effect'
import { delegationTurnChildren, TurnChild } from '../contracts.ts'
import { SubagentLabels } from './subagent-labels.ts'

/**
 * DSH's per-turn subagent rows (`@dshfiles/chat` run fold, MIT), each one line as dshfiles' Live work dock draws it
 * (`subagent-preview-dock.tsx`, owner 2026-12-11): under a turn, every subagent that turn started, a notrecode delegation
 * or the external CLI's own `Agent` call alike. A header that folds the list ("3 subagents · 1 failed · 1 running · 1
 * succeeded", failures first), then per row a glyph by state, its name, what it does now or came to, its model in a
 * fixed column, how long it ran, and its own ↗ to the delegation's thread or the CLI's call. Rows in more than one state
 * group under a quiet heading each (Claude Code's agents list): Failed, Running, then Succeeded, each group in the order
 * it started. A running row has an accent bar and a live whole-second timer on the page's wall-second tick, a failed one
 * a red bar and a verdict ("Failed · the model rejected the request"). A press opens a row in place (a chevron down, up
 * once open): its whole task, its closing message (a failure's raw error, muted), Open thread or Show its call, Stop and
 * Retry. A slot item of `timeline.turn.footer`; a turn that started none draws nothing.
 * A Claude Code subagent has no thread: its opened row lists its own steps (what it wrote, each tool it called), as
 * Claude Code folds a subagent's transcript under its `Agent` call, followed live with the rest of the list.
 *
 * Also under a running turn's Working line (`timeline.turn.live`), where a Claude Code turn waits on its `Agent` calls,
 * while one still runs or failed; once all succeeded the line drops it, and the footer starts folded to its summary.
 * Every value is `delegation.turnChildren` for the slot's thread and run, read at mount, on each new message of the
 * thread, and every 3 s while one runs.
 */

export const TurnSubagentsMessage = UiSchema.TaggedEnum({
  /** `ended`: the turn that started them is over (its footer), so a child still running outlived it. */
  Loaded: { threadId: Schema.String, runId: Schema.String, rows: Schema.Array(TurnChild), now: Schema.Number, ended: Schema.Boolean },
  Failed: { message: Schema.String },
  Refresh: {},
  Ticked: { now: Schema.Number },
  /** A row's Open thread or Show its call. */
  Pressed: { id: Schema.String },
  /** A row pressed: its closing message opens in place, or closes. */
  RowToggled: { id: Schema.String },
  /** The header pressed: the list folds to it, or opens. */
  Toggled: {},
  /** An opened running row's Stop subagent: asked first in the page dialog, stopping a child is a person's decision. */
  PressedStop: { id: Schema.String },
  ConfirmedStop: { id: Schema.String },
  Kept: { id: Schema.String },
  Stopped: {},
  StopFailed: { id: Schema.String, message: Schema.String },
  /** An opened failed row's Retry: `runs.retry` at once, the press is the person's explicit ask. */
  PressedRetry: { id: Schema.String },
  Retried: { id: Schema.String },
  RetryFailed: { id: Schema.String, message: Schema.String },
  /** A failed CLI subagent's Copy failure details: what it was asked, its last steps and its error, for the turn. */
  PressedCopy: { id: Schema.String },
  PressedCall: { id: Schema.String },
  Copied: { ok: Schema.Boolean },
})

export class LoadTurnSubagents extends Command.Service<LoadTurnSubagents>()('turn-subagents/Load', {
  args: {},
  success: TurnSubagentsMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const params = yield* IslandParams

      const threadId = params.threadId ?? ''
      const runId = params['runId'] ?? ''
      // The running turn's line (`timeline.turn.live`) says `turn: running`; its footer says nothing, the turn is over.
      const ended = params['turn'] !== 'running'
      return () =>
        threadId === '' || runId === ''
          ? Effect.succeed(TurnSubagentsMessage.Loaded({ threadId, runId, rows: [], now: 0, ended }))
          : Effect.all([client.invoke(delegationTurnChildren, { threadId, runId }), Clock.currentTimeMillis]).pipe(
              Effect.match({
                onSuccess: ([rows, now]) => TurnSubagentsMessage.Loaded({ threadId, runId, rows, now, ended }),
                onFailure: error => TurnSubagentsMessage.Failed({ message: `This turn's subagents could not be read: ${describeError(error)}` }),
              }),
            )
    }),
  )
}

/** The interrupt's answer, decoded here so this island holds no contract of the agent loop (an optional plugin). */
const Interrupted = Schema.Struct({ runId: Schema.String, state: Schema.String })
const decodeInterrupted = Schema.decodeUnknownEffect(Interrupted)

export class AskStopTurnSubagent extends Command.Service<AskStopTurnSubagent>()('turn-subagents/AskStop', {
  args: { id: Schema.String, name: Schema.String },
  success: TurnSubagentsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const dialogs = yield* PageDialog

      return ({ id, name }: { readonly id: string; readonly name: string }) =>
        askPerson<typeof TurnSubagentsMessage.Type>(dialogs, {
          plugin: 'delegation',
          title: `Stop “${name}”?`,
          body: 'It ends cancelled at its next step, and its thread keeps what it wrote.',
          confirmLabel: 'Stop subagent',
          tone: 'danger',
          yes: TurnSubagentsMessage.ConfirmedStop({ id }),
          no: TurnSubagentsMessage.Kept({ id }),
          busy: message => TurnSubagentsMessage.StopFailed({ id, message }),
        })
    }),
  )
}

/**
 * `agent.interrupt` on one child's run, by operation id: the agent loop is an optional plugin of a kernel that runs
 * delegation, and a kernel without it answers the call as unexposed, which the row's error names.
 */
export class StopTurnSubagent extends Command.Service<StopTurnSubagent>()('turn-subagents/Stop', {
  args: { id: Schema.String },
  success: TurnSubagentsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id }: { readonly id: string }) =>
        client.invokeById('agent.interrupt', { runId: id, reason: "Stopped from its turn's subagent list." }).pipe(
          Effect.flatMap(value => decodeInterrupted(value)),
          Effect.match({
            onSuccess: () => TurnSubagentsMessage.Stopped(),
            onFailure: error => TurnSubagentsMessage.StopFailed({ id, message: `The subagent could not be stopped: ${describeError(error)}` }),
          }),
        )
    }),
  )
}

/** `runs.retry` on one failed child's run: its committed steps are kept, the failed one runs again. */
export class RetryTurnSubagent extends Command.Service<RetryTurnSubagent>()('turn-subagents/Retry', {
  args: { id: Schema.String },
  success: TurnSubagentsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id }: { readonly id: string }) =>
        client.invoke(runsRetry, { runId: id }).pipe(
          Effect.match({
            onSuccess: () => TurnSubagentsMessage.Retried({ id }),
            onFailure: error => TurnSubagentsMessage.RetryFailed({ id, message: `The subagent could not be retried: ${describeError(error)}` }),
          }),
        )
    }),
  )
}

/**
 * What a failed subagent hands the person to paste back into the turn (every seat's "draft a follow-up" idea, kept to
 * the copy): its task, its last steps and how it failed, as plain text.
 */
const failureDetails = (row: TurnChild) =>
  [
    `Subagent: ${row.name}`,
    `Asked: ${row.task}`,
    ...(row.steps.length === 0 ? [] : ['Last steps:', ...row.steps.slice(-5).map(step => `- ${step.text}`)]),
    `Failed: ${row.detail ?? row.result ?? 'it ended without a closing message'}`,
  ].join('\n')

export class CopyFailure extends Command.Service<CopyFailure>()('turn-subagents/CopyFailure', {
  args: { text: Schema.String },
  success: TurnSubagentsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ text }: { readonly text: string }) => Effect.map(copyText(text), ok => TurnSubagentsMessage.Copied({ ok }))),
  )
}

/** The thread's new messages: a CLI turn posts its `Agent` calls and their answers, a report ends a delegation. */
const watchThread = (threadId: string) =>
  Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(messagesWatch, { thread: threadId, tail: 1 })))).pipe(
    Stream.map(() => TurnSubagentsMessage.Refresh()),
    Stream.catchCause(() => Stream.empty),
  )

const ticks = wallSeconds.pipe(Stream.map(now => TurnSubagentsMessage.Ticked({ now })))
const polls = Stream.tick('3 seconds').pipe(Stream.map(() => TurnSubagentsMessage.Refresh()))

const countWord = { failed: 'failed', running: 'running', finished: 'succeeded' } as const
const groupWord = { failed: 'Failed', running: 'Running', finished: 'Succeeded' } as const
const stateOrder = ['failed', 'running', 'finished'] as const

/** The turn's own subagents: a row whose parent is not in the list (it was cut) counts as the turn's own. */
const turnOwn = (rows: ReadonlyArray<TurnChild>) => rows.filter(row => row.parent === null || !rows.some(each => each.id === row.parent))

const childrenOf = (rows: ReadonlyArray<TurnChild>, id: string) => rows.filter(row => row.parent === id)

/** A subagent somewhere under this row failed: its chevron says so, its own state stays its own. */
const nestedFailed = (rows: ReadonlyArray<TurnChild>, id: string): boolean =>
  childrenOf(rows, id).some(child => child.state === 'failed' || nestedFailed(rows, child.id))

/** Claude Code's agents list: what needs a look first, each group in the order it started; nested rows stay under their parent. */
const groupsOf = (rows: ReadonlyArray<TurnChild>) =>
  stateOrder.flatMap(state => {
    const members = turnOwn(rows).filter(row => row.state === state)
    return members.length === 0 ? [] : [{ state, rows: members }]
  })

/** What needs a look first: `1 failed`, then `1 running`, then `2 succeeded`; a state nobody is in says nothing. */
const countsOf = (rows: ReadonlyArray<TurnChild>): ReadonlyArray<{ readonly state: TurnChild['state']; readonly text: string }> =>
  stateOrder.flatMap(state => {
    const count = turnOwn(rows).filter(row => row.state === state).length
    return count === 0 ? [] : [{ state, text: `${count} ${countWord[state]}` }]
  })

/** What the list reads from its rows: the summary and each row's duration. */
export class TurnSubagentRows {
  /** DSH's run-fold summary: the turn's own total with its noun, then the failed, the running and the succeeded counts. */
  static readonly summary = (rows: ReadonlyArray<TurnChild>): string =>
    [TextKit.plural({ count: turnOwn(rows).length, one: 'subagent' }), ...countsOf(rows).map(count => count.text)].join(' · ')

  /** How long it ran, running or settled, in one format: `<1s`, `42s`, `1m 09s`. */
  static readonly duration = (row: TurnChild, now: number): string => TurnSubagentRows.span(row.startedAt, row.finishedAt ?? now)

  /** The whole list's time, first start to last end (now while one runs): the header's right edge. */
  static readonly total = (rows: ReadonlyArray<TurnChild>, now: number): string =>
    TurnSubagentRows.span(Math.min(...rows.map(row => row.startedAt)), Math.max(...rows.map(row => row.finishedAt ?? now)))

  private static readonly span = (from: number, to: number): string => (to - from < 1_000 ? '<1s' : TextKit.elapsed({ since: 0, now: to - from }))
}

const styles = {
  // An opened row's own subagents and its detail hang from one guide under its glyph (VS Code's indent guide), so the
  // detail after the children reads as the parent's.
  nest: css.class({
    $raw: {
      backgroundImage: 'linear-gradient(var(--notre-color-border), var(--notre-color-border))',
      backgroundRepeat: 'no-repeat',
      backgroundSize: '1px 100%',
    },
    '&[data-depth="0"]': { $raw: { backgroundPosition: '19px 0' } },
    '&[data-depth="1"]': { $raw: { backgroundPosition: '45px 0' } },
    '&[data-depth="2"]': { $raw: { backgroundPosition: '71px 0' } },
    '&[data-depth="3"]': { $raw: { backgroundPosition: '97px 0' } },
    // Under its children, the parent's task is a quiet footnote to them, not another row's title.
    '& > [data-part="body"] > [data-part="task"]': { color: 'fg-muted', fontWeight: 'normal' },
  }),
  // A quiet card (GitHub Actions' job list, Linear's sub-issues): its border keeps the turn's stats line below apart.
  card: css.class({
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
    marginBlock: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    overflow: 'hidden',
  }),
  head: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    width: '100%',
    minHeight: '32px',
    paddingInline: 1.5,
    border: 0,
    // No band of its own: the header is the list's quiet first line, lighter than its rows.
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'sm',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    _active: { backgroundColor: 'bg-active' },
    _focusVisible: { outline: 'none', backgroundColor: 'bg-active', $raw: { boxShadow: 'inset 2px 0 0 var(--notre-color-fg-muted)' } },
    // Down to open in place, up to fold: a right arrow would promise a page.
    '& > [data-part="chevron"]': { width: '14px', height: '14px', color: 'fg-subtle', transitionProperty: 'transform', transitionDuration: 'fast' },
    '&[aria-expanded="true"] > [data-part="chevron"]': { transform: 'rotate(180deg)' },
    touch: { minHeight: '44px' },
    phone: { minHeight: '44px' },
  }),
  total: css.class({ color: 'fg', fontWeight: 'medium', whiteSpace: 'nowrap' }),
  counts: css.class({
    display: 'flex',
    gap: 1,
    minWidth: 0,
    color: 'fg-subtle',
    fontVariantNumeric: 'tabular-nums',
    '& > [data-state="failed"]': { color: 'danger-ink' },
    '& > *::before': { content: '"·"', marginRight: 1, color: 'fg-subtle' },
  }),
  // The list's whole time on the header's right edge, on the rows' duration column.
  // A phone has no room beside the counts, and a status word is never cut for it: each row keeps its own time there.
  elapsed: css.class({
    marginLeft: 'auto',
    color: 'fg-subtle',
    fontSize: 'xs',
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
    phone: { display: 'none' },
  }),
  list: css.class({ display: 'flex', flexDirection: 'column', margin: 0, padding: 0, listStyle: 'none', minWidth: 0 }),
  // A group's quiet heading (Claude Code's agents list): the state in words, over the rows in it.
  groupHeading: css.class({
    margin: 0,
    paddingInline: 1.5,
    paddingTop: 1,
    paddingBottom: 0.5,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    color: 'fg-subtle',
    fontSize: 'xs',
    fontWeight: 'medium',
    '&[data-state="failed"]': { color: 'danger-ink' },
  }),
  // Under its heading, a group's first row needs no rule of its own.
  groupRows: css.class({ '& > li:first-child > [data-part="line"]': { borderTopWidth: 0 } }),
  // dshfiles' Live work row (subagent-preview-dock.tsx), one 32 px line per subagent: the row's press target, then its own ↗.
  line: css.class({
    display: 'flex',
    alignItems: 'stretch',
    minWidth: 0,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    // No fills: the glyph and the outcome's colour say the state. The row you watch and the one that failed keep a bar on
    // their left edge, so they stand out where they started instead of moving.
    '&[data-state="running"]': { $raw: { boxShadow: 'inset 2px 0 0 var(--notre-color-accent)' } },
    '&[data-state="failed"]': { $raw: { boxShadow: 'inset 2px 0 0 var(--notre-color-danger)' } },
    // A subagent's own subagent, one step in per level, its rule starting there too (GitHub's sub-issues, dshfiles'
    // SubagentHeaderLineage): its glyph under its parent's name, the glyph's track and the gap.
    '&[data-depth="1"]': { $raw: { marginLeft: '26px' } },
    '&[data-depth="2"]': { $raw: { marginLeft: '52px' } },
    '&[data-depth="3"]': { $raw: { marginLeft: '78px' } },
  }),
  // Its name and what it does or came to on one line, then fixed model and clock columns, so every model starts on one x.
  row: css.class({
    display: 'grid',
    flex: 1,
    // The model takes what its name needs (right-aligned, so models still end on one x): the rest goes to the name.
    gridTemplateColumns: '14px minmax(0, 1fr) fit-content(14rem) 3.5rem 14px',
    gridTemplateAreas: '"glyph title model time chevron"',
    alignItems: 'center',
    columnGap: 1.5,
    minWidth: 0,
    minHeight: '32px',
    paddingLeft: 1.5,
    paddingRight: 0.5,
    border: 0,
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    _active: { backgroundColor: 'bg-active' },
    // A keyboard's place is a tint and an ink rule on the row's edge (the accent rule means running), not a box inside the list.
    _focusVisible: { outline: 'none', backgroundColor: 'bg-active', $raw: { boxShadow: 'inset 2px 0 0 var(--notre-color-fg-muted)' } },
    // Part of the row's one target: it draws the state, it takes no press of its own.
    '& > [data-part="chevron"]': {
      gridArea: 'chevron',
      justifySelf: 'end',
      pointerEvents: 'none',
      width: '14px',
      height: '14px',
      color: 'fg-subtle',
      transitionProperty: 'transform',
      transitionDuration: 'fast',
    },
    '&[aria-expanded="true"] > [data-part="chevron"]': { transform: 'rotate(180deg)' },
    // A subagent somewhere under it failed: its own glyph keeps its state, the way in says where to look.
    '& > [data-part="chevron"][data-tone="danger"]': { color: 'danger-ink' },
    touch: { minHeight: '44px' },
    // A phone gives the name the first line (with how many subagents it started) and puts the model, the clock and the
    // outcome on the second (dshfiles' narrow pane); the chevron sits between both, level with the row's ↗.
    phone: {
      gridTemplateColumns: '14px auto auto minmax(0, 1fr) auto 14px',
      gridTemplateAreas: '"glyph title title title nested chevron" ". model time outcome outcome chevron"',
      rowGap: 0.25,
      paddingBlock: 1,
      minHeight: '54px',
      '& > [data-part="chevron"]': { alignSelf: 'center' },
    },
  }),
  glyph: css.class({ gridArea: 'glyph', width: '14px', height: '14px' }),
  finished: css.class({ color: 'success-ink' }),
  failed: css.class({ color: 'danger-ink' }),
  // A still accent ring: the row's outcome shimmers while it runs.
  running: css.class({
    gridArea: 'glyph',
    justifySelf: 'center',
    width: '12px',
    height: '12px',
    borderWidth: '2px',
    borderStyle: 'solid',
    borderColor: 'accent-subtle',
    borderTopColor: 'accent',
    borderRadius: 'full',
  }),
  heading: css.class({ gridArea: 'title', display: 'flex', alignItems: 'baseline', gap: 1.5, minWidth: 0, phone: { display: 'contents' } }),
  // The name gives way before the outcome is cut below a word.
  name: css.class({ flex: '0 1 auto', minWidth: 0, maxWidth: '60%', color: 'fg', fontWeight: 'medium', phone: { gridArea: 'title', maxWidth: '100%' } }),
  model: css.class({
    gridArea: 'model',
    justifySelf: 'end',
    phone: { justifySelf: 'start' },
    display: 'flex',
    alignItems: 'center',
    gap: 0.75,
    minWidth: 0,
    // Wider than its column (a long model and login), it is cut here, never spilled over the outcome beside it.
    maxWidth: '100%',
    overflow: 'hidden',
    color: 'fg-muted',
    fontSize: 'xs',
    '&:empty': { visibility: 'hidden' },
  }),
  modelName: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  preview: css.class({ display: 'flex', alignItems: 'center', gap: 2, minWidth: 0, marginLeft: 'auto', color: 'fg-muted', fontSize: 'xs' }),
  previewItem: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.5, minWidth: 0 }),
  // Its own ↗ beside the row (dshfiles' action column): the thread a delegation ran in, or the CLI's call in this thread.
  go: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    justifyContent: 'center',
    width: '32px',
    border: 0,
    backgroundColor: 'transparent',
    color: 'fg-subtle',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
    touch: { width: '44px' },
  }),
  // The whole task, first in the opened row: the line above only had room for the name.
  task: css.class({
    alignSelf: 'stretch',
    margin: 0,
    color: 'fg',
    fontSize: 'sm',
    fontWeight: 'medium',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  }),
  // The quiet label over each part of an opened row.
  partLabel: css.class({ margin: 0, color: 'fg-subtle', fontSize: 'xs', fontWeight: 'medium', '&:not(:first-child)': { marginTop: 0.5 } }),
  // What it does now or came to, after its name, muted; a failure's verdict is red.
  outcome: css.class({
    flex: '1 1 4rem',
    minWidth: '4rem',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: 'fg-muted',
    '&:empty': { display: 'none' },
    phone: { gridArea: 'outcome', fontSize: 'xs', minWidth: 0 },
    '&[data-state="failed"]': { color: 'danger-ink' },
  }),
  // How many subagents it started itself, beside its name (GitHub's sub-issue count): never cut by the outcome.
  nested: css.class({
    flex: 'none',
    color: 'fg-subtle',
    fontSize: 'xs',
    whiteSpace: 'nowrap',
    fontVariantNumeric: 'tabular-nums',
    phone: { gridArea: 'nested' },
  }),
  body: css.class({
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-start',
    gap: 1,
    paddingBlock: 1,
    paddingRight: 1.5,
    // Under the name: the row's inset, the glyph's track and the gap.
    $raw: { paddingLeft: '38px' },
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    // The header already says how it failed in words; the raw error is a muted detail for whoever debugs it.
    // The error is why it failed: readable, in a quiet danger box, never a muted afterthought (owner 2026-12-12).
    '&[data-state="failed"] > [data-part="detail"]': {
      color: 'fg',
      fontFamily: 'mono',
      fontSize: 'xs',
      padding: 1,
      borderRadius: 'sm',
      backgroundColor: 'danger-subtle',
    },
    // In with its row.
    '&[data-depth="1"]': { $raw: { marginLeft: '26px' } },
    '&[data-depth="2"]': { $raw: { marginLeft: '52px' } },
    '&[data-depth="3"]': { $raw: { marginLeft: '78px' } },
  }),
  // The task and the closing message as written, whole: their own line breaks, wrapped, never cut or scrolled.
  text: css.class({
    alignSelf: 'stretch',
    margin: 0,
    color: 'fg',
    fontSize: 'sm',
    lineHeight: 'normal',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  }),
  open: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    minHeight: '28px',
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'xs',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    _active: { backgroundColor: 'bg-active' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    touch: { minHeight: '44px' },
    phone: { minHeight: '44px' },
  }),
  actions: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1 }),
  // The opened failed row's one primary verb (DESIGN: the inverse fill, not the accent).
  primary: css.class({
    '&:not([disabled])': { borderColor: 'fg', backgroundColor: 'fg', color: 'bg' },
    hoverable: { '&:not([disabled]):hover': { backgroundColor: 'fg', opacity: 0.9 } },
    '&[disabled]': { borderColor: 'border', backgroundColor: 'transparent', color: 'fg-subtle', cursor: 'not-allowed' },
  }),
  openIcon: css.class({ width: '12px', height: '12px', color: 'fg-subtle' }),
  time: css.class({
    gridArea: 'time',
    justifySelf: 'end',
    phone: { justifySelf: 'start' },
    color: 'fg-subtle',
    fontSize: 'xs',
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
  }),
  // A Retry the run cannot take: why, in the muted words under it.
  reason: css.class({ flexBasis: '100%', margin: 0, color: 'fg-muted', fontSize: 'xs' }),
  // A CLI subagent's own steps (Claude Code's subagent transcript, folded under its Agent call): one quiet line each, its
  // newest last, a running call with the same turning ring as its row. Long ones scroll inside, newest in view.
  steps: css.class({
    alignSelf: 'stretch',
    display: 'flex',
    flexDirection: 'column-reverse',
    maxHeight: '240px',
    overflowY: 'auto',
    margin: 0,
    padding: 0,
    listStyle: 'none',
  }),
  step: css.class({
    display: 'grid',
    gridTemplateColumns: '12px minmax(0, 1fr)',
    alignItems: 'start',
    columnGap: 1,
    paddingBlock: 0.5,
    color: 'fg-muted',
    fontSize: 'xs',
    '&[data-kind="text"]': { color: 'fg' },
    '&[data-state="failed"]': { color: 'danger-ink' },
  }),
  stepGlyph: css.class({ width: '12px', height: '12px', $raw: { marginTop: '2px' } }),
  stepRunning: css.class({
    $raw: { marginTop: '2px' },
    width: '12px',
    height: '12px',
    borderWidth: '2px',
    borderStyle: 'solid',
    borderColor: 'accent-subtle',
    borderTopColor: 'accent',
    borderRadius: 'full',
  }),
  stepText: css.class({ minWidth: 0, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }),
  stepTool: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontFamily: 'mono' }),
}

const Model = Schema.Struct({
  rows: Schema.Array(TurnChild),
  now: Schema.Number,
  error: Schema.String,
  threadId: Schema.String,
  /** The turn that started them: its card names it, so the composer's link can tell when the list is in view. */
  runId: Schema.String,
  /** The turn that started them is over. */
  ended: Schema.Boolean,
  /**
   * The list folded to its header: this instance's own, so two turns fold apart. `null` until the person presses the
   * header: then a list whose subagents all succeeded starts folded to its one line, any other open.
   */
  folded: Schema.NullOr(Schema.Boolean),
  /** The rows opened in place, by id. */
  open: Schema.Array(Schema.String),
  /** The rows whose Stop was asked or pressed and has not answered. */
  stopping: Schema.Array(Schema.String),
  /** The rows whose Retry was pressed and has not answered. */
  retrying: Schema.Array(Schema.String),
})
type Model = typeof Model.Type

const Def = Html.component({ name: 'TurnSubagents', model: Model, message: TurnSubagentsMessage, events: IslandEvents })

/** Every subagent of the turn succeeded: nothing left to watch or decide. */
const allSucceeded = (rows: ReadonlyArray<TurnChild>) => rows.length > 0 && rows.every(row => row.state === 'finished')

/** Whether the list shows only its header: the person's press, else folded once every subagent succeeded. */
const foldedOf = (model: Model) => model.folded ?? allSucceeded(model.rows)

/**
 * Under a running turn's Working line the list is for what still runs or failed (owner 2026-12-11: a "2 subagents · 2
 * succeeded" card stayed there for the rest of a long turn); the turn's footer keeps the record once it ends.
 */
const settledWhileLive = (model: Model) => !model.ended && allSucceeded(model.rows)

const glyphOf = Def.fragment((h, row: TurnChild) => {
  if (row.state === 'running') return h.span.class(styles.running).attr('data-part', 'glyph').attr('aria-hidden', 'true')
  return h.span
    .class(classes(row.state === 'failed' ? iconMasks.alert : iconMasks.circleCheck, styles.glyph, row.state === 'failed' ? styles.failed : styles.finished))
    .attr('data-part', 'glyph')
    .attr('aria-hidden', 'true')
})

/** A running row says what it does now (`Running · shell.run sleep 30`), and that it outlived its turn once that ended. */
const outcomeOf = (row: TurnChild, ended: boolean): string => {
  if (row.state === 'running') return [ended ? 'Still running after the turn' : 'Running', row.current].filter(part => part !== null).join(' · ')
  return row.result ?? (row.state === 'failed' ? 'Failed' : 'done')
}

/** What an opened row reads: its whole closing message (a failure's error), else its one-line outcome. */
const closingOf = (row: TurnChild): string =>
  row.detail ?? row.result ?? (row.state === 'running' ? 'Still running: its answer shows here once it reports.' : 'It ended without a closing message.')

/**
 * A failed row's next step, only one that works (owner 2026-12-12: a disabled Retry with a note was a dead end): Retry
 * for a subagent notrecode runs; Copy failure details for one its CLI ran, to hand back to the turn.
 */
const retryView = Def.fragment((h, model: Model, row: TurnChild) => {
  if (row.retryBlockedBy === null)
    return h.button
      .attr('type', 'button')
      .class(classes(styles.open, styles.primary))
      .attr('data-part', 'retry')
      .disabled(model.retrying.includes(row.id))
      .on('click', TurnSubagentsMessage.PressedRetry({ id: row.id }))
      .children(model.retrying.includes(row.id) ? 'Retrying…' : 'Retry')
  if (row.source === 'cli')
    return h.button
      .attr('type', 'button')
      .class(styles.open)
      .attr('data-part', 'copy-failure')
      .attr('data-tip', 'Its task, last steps and error, to paste back into the turn')
      .on('click', TurnSubagentsMessage.PressedCopy({ id: row.id }))
      .children('Copy failure details')
  // A notrecode child that cannot be retried says what to do instead, with no button that does nothing.
  return h.p.class(styles.reason).attr('data-part', 'retry-reason').children(row.retryBlockedBy)
})

/** A labelled part of an opened row (Asked, Steps, Why it failed): small and muted, so the words under it lead. */
const partLabel = (h: Html.H<typeof TurnSubagentsMessage.Type>, label: string) => h.p.class(styles.partLabel).children(label)

/** A CLI subagent's transcript in its opened row, newest step last (the list is drawn reversed so it stays scrolled there). */
const stepsView = Def.fragment((h, row: TurnChild) =>
  h.ol
    .class(styles.steps)
    .attr('data-part', 'steps')
    .attr('aria-label', `${row.name}'s steps`)
    .children(
      ...row.steps.toReversed().map((step, index) =>
        h.li
          .key(`${row.steps.length - index}`)
          .class(styles.step)
          .attr('data-kind', step.kind)
          .attr('data-state', step.state)
          .children(
            step.kind === 'text'
              ? h.span.attr('aria-hidden', 'true')
              : step.state === 'running'
                ? h.span.class(styles.stepRunning).attr('aria-hidden', 'true')
                : h.span
                    .class(
                      classes(
                        step.state === 'failed' ? iconMasks.alert : iconMasks.circleCheck,
                        styles.stepGlyph,
                        step.state === 'failed' ? styles.failed : styles.finished,
                      ),
                    )
                    .attr('aria-hidden', 'true'),
            h.span
              .class(step.kind === 'text' ? styles.stepText : styles.stepTool)
              .attr('data-tip', step.kind === 'tool' ? step.text : undefined)
              .attr('data-tip-when', step.kind === 'tool' ? 'cut' : undefined)
              .children(step.text),
          ),
      ),
    ),
)

/** The model it runs on, as the model picker names it: the maker's mark, then the name without its provider. */
const modelView = Def.fragment((h, row: TurnChild) =>
  h.span
    .class(styles.model)
    .attr('data-part', 'model')
    .children(
      ...(row.model === null
        ? []
        : [
            providerIcon(h, { agent: '', provider: row.model.split('/')[0] ?? '', model: row.model }),
            h.span.class(styles.modelName).children(row.model.split('/').at(-1) ?? row.model),
          ]),
      // The login its turn ran as, after the model (owner 2026-12-12): which subscription pays for it.
      ...(row.account === undefined ? [] : [h.span.class(styles.modelName).attr('data-part', 'account').children(`· ${row.account}`)]),
    ),
)

/** How many running subagents a folded header names before "+N". */
const previewed = 3

/** A folded header's running subagents: model mark, model and time each, the rest counted. */
const runningPreview = Def.fragment((h, model: Model) => {
  const running = turnOwn(model.rows).filter(row => row.state === 'running')
  if (running.length === 0) return null
  const rest = running.length - previewed
  return h.span
    .class(classes(styles.preview, truncate))
    .attr('data-part', 'preview')
    .children(
      ...running.slice(0, previewed).map(row =>
        h.span
          .key(row.id)
          .class(styles.previewItem)
          .attr('data-preview', row.id)
          .children(
            row.model !== null && providerIcon(h, { agent: '', provider: '', model: row.model }),
            row.model !== null && h.span.class(styles.modelName).children(SubagentLabels.shortModel(row.model)),
            h.span.class(styles.time).children(SubagentLabels.elapsed(row, model.now)),
          ),
      ),
      rest > 0 && h.span.attr('data-part', 'preview-more').children(`+${String(rest)}`),
    )
})

/** An opened row's detail: its whole task, its steps, its closing message and its actions. */
const bodyView = Def.fragment((h, model: Model, row: TurnChild, childCount: number) => {
  const goLabel = row.threadId === null ? 'Show its call' : 'Open in a tab'
  return h.div
    .attr('id', `turn-subagent-body-${row.id}`)
    .class(styles.body)
    .attr('data-part', 'body')
    .attr('data-state', row.state)
    .attr('data-depth', String(row.depth))
    .children(
      // What it was asked, then how far it got, then how it ended (Temporal's input, GitHub Actions' steps, the error
      // last), each under its own quiet label, so a failure reads in order without guessing.
      partLabel(h, 'Asked'),
      h.p.class(styles.task).attr('data-part', 'task').children(row.task),
      // A CLI subagent has no thread to open: its steps read here, followed live while it runs.
      row.steps.length !== 0 && partLabel(h, `Steps · ${String(row.steps.length)}`),
      row.steps.length !== 0 && stepsView(h, row),
      // The whole closing message, nothing cut: the row above only had room for its first line. A one-line answer the
      // outcome line already reads whole is not said twice, and a running one whose work reads above (its steps, or its
      // own subagents' rows) needs no word that it runs.
      ...(closingOf(row) === row.result || ((row.steps.length > 0 || childCount > 0) && row.state === 'running' && row.detail === null)
        ? []
        : [
            partLabel(h, row.state === 'failed' ? 'Why it failed' : row.state === 'running' ? 'Latest' : 'Answer'),
            h.p.class(styles.text).attr('data-part', 'detail').children(closingOf(row)),
          ]),
      !(row.source === 'cli' && row.state !== 'failed') &&
        h.div.class(styles.actions).children(
          row.state === 'failed' && retryView(h, model, row),
          // A delegation's thread opens beside its Stop and Retry; a CLI's call is the row's own ↗ alone.
          row.source !== 'cli' &&
            h.button
              .attr('type', 'button')
              .class(styles.open)
              .attr('data-part', 'open')
              .on('click', TurnSubagentsMessage.Pressed({ id: row.id }))
              .children(goLabel, h.span.class(classes(stackIcons.external, styles.openIcon)).attr('aria-hidden', 'true')),
          // A notrecode child that still works can be stopped here; a CLI's own subagent belongs to its CLI.
          row.state === 'running' &&
            row.source === 'notrecode' &&
            h.button
              .attr('type', 'button')
              .class(styles.open)
              .attr('data-part', 'stop')
              .disabled(model.stopping.includes(row.id))
              .on('click', TurnSubagentsMessage.PressedStop({ id: row.id }))
              .children('Stop subagent'),
        ),
    )
})

/** A row's element type, named because a row draws its own subagents with itself. */
type RowItem = Html.Element<typeof TurnSubagentsMessage.Type, never, Html.EventsOf<'li'>, HTMLLIElement, 'li'>

const rowView = Def.fragment((h, model: Model, row: TurnChild): RowItem => {
  const outcome = outcomeOf(row, model.ended)
  const duration = TurnSubagentRows.duration(row, model.now)
  const open = model.open.includes(row.id)
  const bodyId = `turn-subagent-body-${row.id}`
  const goLabel = row.threadId === null ? 'Show its call' : 'Open in a tab'
  const children = childrenOf(model.rows, row.id)
  const nested = children.length === 0 ? null : TextKit.plural({ count: children.length, one: 'subagent' })
  return h.li.key(row.id).children(
    h.div
      .class(styles.line)
      .attr('data-state', row.state)
      .attr('data-depth', String(row.depth))
      .children(
        h.button
          .attr('type', 'button')
          .class(styles.row)
          .attr('data-turn-subagent', row.id)
          .attr('data-state', row.state)
          .attr('data-source', row.source)
          .attr('data-depth', String(row.depth))
          .attr('aria-expanded', open ? 'true' : 'false')
          .attr('aria-controls', bodyId)
          .attr('aria-label', [`${row.name}: ${row.task}`, outcome, nested, duration].filter(part => part !== null).join(', '))
          .on('click', TurnSubagentsMessage.RowToggled({ id: row.id }))
          .children(
            glyphOf(h, row),
            h.span
              .class(styles.heading)
              .attr('data-part', 'heading')
              .children(
                h.span.class(classes(styles.name, truncate)).attr('data-part', 'name').children(row.name),
                nested !== null && h.span.class(styles.nested).attr('data-part', 'nested').children(nested),
                h.span
                  .class(styles.outcome)
                  .attr('data-part', 'outcome')
                  .attr('data-state', row.state)
                  .children(row.state === 'running' ? h.span.class(textShimmer).attr('data-shimmer', '').children(outcome) : outcome),
              ),
            modelView(h, row),
            h.span.class(styles.time).attr('data-part', 'duration').children(duration),
            h.span
              .class(iconMasks.chevronDown)
              .attr('data-part', 'chevron')
              .attr('data-tone', nestedFailed(model.rows, row.id) ? 'danger' : undefined)
              .attr('aria-hidden', 'true'),
          ),
        h.button
          .attr('type', 'button')
          .class(styles.go)
          .attr('data-part', 'go')
          .attr('data-turn-subagent-go', row.id)
          .attr('aria-label', `${goLabel}: ${row.name}`)
          .attr('data-tip', goLabel)
          .on('click', TurnSubagentsMessage.Pressed({ id: row.id }))
          .children(h.span.class(classes(row.threadId === null ? iconMasks.target : stackIcons.external, styles.openIcon)).attr('aria-hidden', 'true')),
        // The call that started it, in this thread (the ↗ opens its own thread instead): a target, not a second arrow.
        row.threadId !== null &&
          row.callId !== null &&
          h.button
            .attr('type', 'button')
            .class(styles.go)
            .attr('data-part', 'call')
            .attr('data-turn-subagent-call', row.id)
            .attr('aria-label', `Show the call that started it: ${row.name}`)
            .attr('data-tip', 'Show the call that started it')
            .on('click', TurnSubagentsMessage.PressedCall({ id: row.id }))
            .children(h.span.class(classes(iconMasks.target, styles.openIcon)).attr('aria-hidden', 'true')),
      ),
    // Its own subagents right under it, one level in (GitHub's sub-issues), then its own detail, both on one guide.
    !open
      ? h.div.attr('id', bodyId).attr('hidden', '')
      : children.length === 0
        ? bodyView(h, model, row, 0)
        : h.div
            .class(styles.nest)
            .attr('data-part', 'nest')
            .attr('data-depth', String(row.depth))
            .children(
              h.ul
                .class(styles.list)
                .attr('data-part', 'children')
                .attr('aria-label', `${row.name}'s subagents`)
                .children(...children.map(child => rowView(h, model, child))),
              bodyView(h, model, row, children.length),
            ),
  )
})

/** One state is already named by the header's counts: the rows alone. Several: a heading over each group. */
const listView = Def.fragment((h, model: Model, listId: string) => {
  const groups = groupsOf(model.rows)
  if (groups.length < 2)
    return h.ul
      .attr('id', listId)
      .class(styles.list)
      .children(...turnOwn(model.rows).map(row => rowView(h, model, row)))
  return h.ul
    .attr('id', listId)
    .class(styles.list)
    .children(
      ...groups.map(group =>
        h.li
          .key(group.state)
          .attr('data-part', 'group')
          .attr('data-state', group.state)
          .children(
            h.p.class(styles.groupHeading).attr('id', `${listId}-${group.state}`).attr('data-state', group.state).children(groupWord[group.state]),
            h.ul
              .class(classes(styles.list, styles.groupRows))
              .attr('aria-labelledby', `${listId}-${group.state}`)
              .children(...group.rows.map(row => rowView(h, model, row))),
          ),
      ),
    )
})

export const TurnSubagentsNoDeps = Def.make({
  init: $ =>
    $.set({ rows: [], now: 0, ended: false, error: '', threadId: '', runId: '', folded: null, open: [], stopping: [], retrying: [] }).run(
      LoadTurnSubagents.make(),
    ),
  update: {
    Loaded: ($, { threadId, runId, rows, now, ended }) => $.evolve({ threadId, runId, rows, ended, now: Math.max($.model.now, now), error: '' }),
    Failed: ($, { message }) => $.evolve({ error: message }),
    Refresh: $ => $.run(LoadTurnSubagents.make()),
    Ticked: ($, { now }) => $.evolve({ now }),
    Toggled: $ => $.evolve({ folded: !foldedOf($.model) }),
    // A row the person opened keeps its list open: the list never folds away under a row being read.
    RowToggled: ($, { id }) =>
      $.evolve({
        open: $.model.open.includes(id) ? $.model.open.filter(each => each !== id) : [...$.model.open, id],
        folded: $.model.folded ?? false,
      }),
    PressedStop: ($, { id }) => {
      const row = $.model.rows.find(each => each.id === id)
      if (row === undefined || $.model.stopping.includes(id)) return $
      return $.evolve({ stopping: [...$.model.stopping, id], error: '' }).run(AskStopTurnSubagent.make({ id, name: row.name }))
    },
    ConfirmedStop: ($, { id }) => $.run(StopTurnSubagent.make({ id })),
    Kept: ($, { id }) => $.evolve({ stopping: $.model.stopping.filter(each => each !== id) }),
    Stopped: $ => $.run(LoadTurnSubagents.make()),
    StopFailed: ($, { id, message }) => $.evolve({ error: message, stopping: $.model.stopping.filter(each => each !== id) }),
    PressedRetry: ($, { id }) => {
      const row = $.model.rows.find(each => each.id === id)
      if (row === undefined || row.state !== 'failed' || row.retryBlockedBy !== null || $.model.retrying.includes(id)) return $
      return $.evolve({ retrying: [...$.model.retrying, id], error: '' }).run(RetryTurnSubagent.make({ id }))
    },
    Retried: ($, { id }) => $.evolve({ retrying: $.model.retrying.filter(each => each !== id) }).run(LoadTurnSubagents.make()),
    RetryFailed: ($, { id, message }) => $.evolve({ error: message, retrying: $.model.retrying.filter(each => each !== id) }),
    PressedCopy: ($, { id }) => {
      const row = $.model.rows.find(each => each.id === id)
      return row === undefined ? $ : $.run(CopyFailure.make({ text: failureDetails(row) }))
    },
    Copied: ($, { ok }) => {
      toasts.show({ message: ok ? 'Copied the failure details.' : 'The failure details could not be copied.' })
      return $
    },
    Pressed: ($, { id }) => {
      const row = $.model.rows.find(each => each.id === id)
      if (row === undefined) return $
      // Its thread in a tab, or the one already open on it (owner 2026-12-14): as any other thread opens.
      const panel = SubagentLabels.panelOf(row)
      if (panel !== null) return $.emit(IslandEvents.OpenPanel(panel))
      // A row with no thread of its own: the thread opens the call, and the closed fold that holds it, then scrolls to it.
      if (row.callId === null) return $
      return $.emit(IslandEvents.RunCommand({ command: 'timeline.tool.reveal', input: { callId: row.callId } }))
    },
    PressedCall: ($, { id }) => {
      const row = $.model.rows.find(each => each.id === id)
      if (row === undefined || row.callId === null) return $
      return $.emit(IslandEvents.RunCommand({ command: 'timeline.tool.reveal', input: { callId: row.callId } }))
    },
  },
  subscriptions: ({ model }) => {
    const running = model.rows.some(row => row.state === 'running')
    return [
      model.threadId === '' ? false : Subscription.make('thread', model.threadId, watchThread),
      running ? Subscription.make('tick', ticks) : false,
      running ? Subscription.make('poll', polls) : false,
    ]
  },
  view: (h, model) => {
    if ((model.rows.length === 0 || settledWhileLive(model)) && model.error === '')
      return h.div.attr('data-turn-subagents', String(model.rows.length)).attr('hidden', '')
    const folded = foldedOf(model)
    const listId = `turn-subagents-${model.rows[0]?.id ?? 'none'}`
    return h.div
      .class(styles.card)
      .attr('data-turn-subagents', String(model.rows.length))
      .attr('data-turn-subagents-run', model.runId === '' ? undefined : model.runId)
      .children(
        model.rows.length !== 0 &&
          h.button
            .attr('type', 'button')
            .class(styles.head)
            .attr('data-part', 'summary')
            .attr('aria-expanded', folded ? 'false' : 'true')
            .attr('aria-controls', listId)
            .attr('aria-label', TurnSubagentRows.summary(model.rows))
            .on('click', TurnSubagentsMessage.Toggled())
            .children(
              h.span.class(iconMasks.chevronDown).attr('data-part', 'chevron').attr('aria-hidden', 'true'),
              h.span
                .class(styles.total)
                .attr('data-part', 'count')
                .children(TextKit.plural({ count: turnOwn(model.rows).length, one: 'subagent' })),
              h.span
                .class(classes(styles.counts, truncate))
                .children(...countsOf(model.rows).map(count => h.span.key(count.state).attr('data-state', count.state).children(count.text))),
              // Folded, the running ones still read (owner 2026-12-13): the first few, each with its model and time, then +N.
              folded && runningPreview(h, model),
              // One row shows its own time: the header says it only for several.
              !folded &&
                !(turnOwn(model.rows).length < 2) &&
                h.span.class(styles.elapsed).attr('data-part', 'elapsed').children(TurnSubagentRows.total(model.rows, model.now)),
            ),
        folded ? h.ul.attr('id', listId).attr('hidden', '') : listView(h, model, listId),
        model.error !== '' && h.p.class(inlineError).attr('role', 'alert').children(model.error),
      )
  },
})

/** Each footer reads its own turn from its slot's params (`local`): a shared layer would read the first footer's. */
export const TurnSubagents = TurnSubagentsNoDeps.pipe(
  Component.provide(
    [
      LoadTurnSubagents.layer,
      StopTurnSubagent.layer,
      RetryTurnSubagent.layer,
      CopyFailure.layer,
      AskStopTurnSubagent.layer.pipe(Layer.provide(PageDialog.layer)),
    ],
    { local: true },
  ),
)

export default { component: TurnSubagents, events: IslandEvents } satisfies IslandModule
