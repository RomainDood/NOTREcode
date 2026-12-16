import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html, HtmlCommand } from '@effect/ui/html'
import { Menu } from '@notrecode/web-plugin/menu'
import { agentEvents, isAgentProgress } from '@notrecode/agent-loop/contracts'
import { ContextCardView } from '@notrecode/runtime-contracts/context-cards'
import { TextKit, wallSeconds } from '@notrecode/runtime-contracts/text'
import { uiContextCards } from '@notrecode/runtime-contracts/ui'
import { copyText } from '@notrecode/web-plugin/clipboard'
import { headerChip } from '@notrecode/web-plugin/header-chip'
import { hoverCard } from '@notrecode/web-plugin/hover-card'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { Link } from '@notrecode/web-plugin/link'
import { BrandMarks } from '@notrecode/web-plugin/provider-icon'
import { Identity, Meta } from '@notrecode/web-plugin/identity'
import { Duration, Effect, Predicate, Schema, Stream } from 'effect'
import { ColumnHandle } from '@notrecode/web-plugin/column-handle'
import { classes, phoneTargets, popupHeight, srOnly, truncate } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { makePanelChannels } from '@notrecode/web-plugin/panel-channel'
import { describeError } from '../errors.ts'
import { KernelClient } from '../kernel-client.ts'
import { isNotExposed } from '@notrecode/web-plugin/client'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { Ui } from '@notrecode/web-plugin/parts'
import { slotItems } from '@notrecode/web-plugin/slot-items'

/**
 * The thread's context column (owner round 39): t3code's and Claude's right-side cards beside the conversation. Every card
 * is a plugin's `ContextCard`, evaluated by `ui.contextCards`; this view draws them and decides nothing about any of them.
 *
 * Two parts per thread tab: `column`, the 320 px column on a wide pane (it reads the cards and publishes them on the tab's
 * channel), and `strip`, the one line above the composer on a narrow one (GPT Sol's and DeepSeek Flash's round 2: a 44 px
 * button with the branch and the top signal, opening a sheet with every card, instead of tabs). The cards that need you
 * come first (`needs`), the order is frozen while the panel stays open (Flash: a card that jumps kills muscle memory), and
 * each card's fold and the column's own are the page's state (`page.context.fold`, `page.context.toggle`), run as commands.
 * The column's frame is its first render, from that state alone: its cards, loading or empty, never move the thread.
 */

const Cards = Schema.Array(ContextCardView)
type Cards = typeof Cards.Type

/** The newest cards of each thread tab: the column reads, the strip draws the same. */
const cardChannels = makePanelChannels<Cards | null>({ empty: null, same: (left, right) => left === right })

const ContextColumnProps = Schema.Struct({
  /** The layout's panel id: the channel the column publishes its cards on. */
  panel: Schema.String,
  part: Schema.Literals(['column', 'strip']),
  threadId: Schema.String,
  /** When this viewer last read the thread (`threads.seen` at open): what each card counts as new. */
  since: Schema.NullOr(Schema.Number),
  /** The column shown (`true`), folded (`false`), or as the pane's width says (`null`). */
  open: Schema.NullOr(Schema.Boolean),
  /** The cards folded to their one line, by id. */
  folded: Schema.Array(Schema.String),
  /** Its width on this device in px (`page.context.width`): what its edge's handle carries. */
  width: Schema.Number,
  /** A phone's page: its header folds Land into the ⋯, so the strip keeps the lines a narrow pane's header shows. */
  phone: Schema.Boolean,
  /** The thread's run card answers a question in place: a card that declares `answeredInPlace` folds to that counter. */
  answering: Schema.Boolean,
})

export const ContextColumnMessage = UiSchema.TaggedEnum({
  Loaded: { threadId: Schema.String, cards: Cards },
  /** The read failed or ran past `readBudget`: before any card answered, the column says why and offers Retry. */
  LoadFailed: { threadId: Schema.String, message: Schema.String },
  PressedRetry: {},
  Received: { cards: Cards },
  Refresh: {},
  /** The run card started or stopped answering a question in place (the `answering` prop). */
  AnsweringChanged: { answering: Schema.Boolean },
  Ticked: { now: Schema.Number },
  PressedToggle: { open: Schema.Boolean },
  PressedFold: { card: Schema.String, folded: Schema.Boolean },
  PressedRow: {
    command: Schema.String,
    input: Schema.Record(Schema.String, Schema.Json),
    intent: Schema.optionalKey(Schema.Literals(['current', 'newTab', 'split'])),
  },
  OpenedSheet: { open: Schema.Boolean },
  /** The sheet's second stop: a phone's context sheet is a 50% fold until the person asks for more. */
  ToggledSheet: {},
  PressedKey: { key: Schema.String },
  Focused: {},
  /** A fact's copy button: its whole value (a folder's path) onto the clipboard. */
  PressedCopy: { label: Schema.String, text: Schema.String },
  Copied: { label: Schema.String, copied: Schema.Boolean },
  /** A panel action's chevron: the menu of places the dock has opens under it, or closes (`''`). */
  PressedPlace: { action: Schema.String },
  /** A place picked in that menu: the action's command runs with `to` set. */
  PickedPlace: { command: Schema.String, input: Schema.Record(Schema.String, Schema.Json) },
  /** The folded strip: the pointer or the focus rests on a card's icon (its card floats beside it), or left (`''`). */
  Peeked: { card: Schema.String },
  /** The folded strip: a card's icon pressed pins the column open with that card unfolded. */
  PressedStripIcon: { card: Schema.String },
  /** The column's edge dragged (`null`: its default width). */
  Resized: { width: Schema.NullOr(Schema.Number) },
})
type ContextColumnMessage = typeof ContextColumnMessage.Type

/** What the column asks the page for: one of its commands (`page.*`), as the palette runs it. */
export const ContextColumnEvents = UiSchema.TaggedEnum({ Ran: { command: Schema.String, input: Schema.Record(Schema.String, Schema.Json) } })

const ContextColumnModel = Schema.Struct({
  cards: Cards,
  /** Whether a read answered yet: before it the column draws its frame with its cards loading, never nothing at all. */
  loaded: Schema.Boolean,
  /** A read is out: another ask waits for it (`stale`) instead of cutting it, so a busy run cannot starve the column. */
  reading: Schema.Boolean,
  stale: Schema.Boolean,
  /** Why the last read failed, `''` when it answered: drawn only while no card was ever drawn, also while a queued read runs. */
  failure: Schema.String,
  /** Card ids in the order first seen: a card that needs you later is marked, never moved, until the panel opens again. */
  order: Schema.Array(Schema.String),
  now: Schema.Number,
  sheet: Schema.Boolean,
  /** The sheet dragged to its second stop (92%): the conversation stays visible at the first (60%). */
  sheetTall: Schema.Boolean,
  /** The panel action whose places menu is open (`<card>:<action>`), `''` for none. */
  placing: Schema.String,
  /** The fact whose value was just copied, so its button says so. */
  copied: Schema.String,
  /** The run card was answering a question in place: once it stops, the folded card's count is read again. */
  answeredInPlace: Schema.Boolean,
  /** The folded strip's card that floats beside it (VS Code's activity bar peek), `''` for none. */
  peek: Schema.String,
})
type ContextColumnModel = typeof ContextColumnModel.Type

/** The sheet takes the focus as it opens (its Close), and gives it back to the strip as it closes (Sol, round 2). */
export const StripButton = Html.ref('ContextColumnStrip', 'button')
export const SheetCloseButton = Html.ref('ContextColumnSheetClose', 'button')

/** How long one read of the cards may take before the column says so instead of loading on (a card that hangs, a busy server). */
const readBudget = Duration.seconds(15)

export class LoadCards extends Command.Service<LoadCards>()('context-column/LoadCards', {
  args: { threadId: Schema.String, since: Schema.NullOr(Schema.Number) },
  success: ContextColumnMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId, since }) =>
        client.invoke(uiContextCards, since === null ? { threadId } : { threadId, since }).pipe(
          Effect.timeout(readBudget),
          Effect.map(cards => ContextColumnMessage.Loaded({ threadId, cards })),
          Effect.catch(error =>
            Effect.succeed(
              // A server without the layout's read draws no column: it is never worth an error line beside the thread.
              Predicate.isTagged(error, 'ResolutionError') || isNotExposed(error)
                ? ContextColumnMessage.Loaded({ threadId, cards: [] })
                : ContextColumnMessage.LoadFailed({
                    threadId,
                    message: Predicate.isTagged(error, 'TimeoutError')
                      ? `the server did not answer within ${Duration.format(readBudget)}`
                      : describeError(error),
                  }),
            ),
          ),
        )
    }),
  )
}

/** A tool call that ended or a turn that finished may change any card: read again, at most every half second. */
const changes = (threadId: string) =>
  Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(agentEvents, { threadId })))).pipe(
    Stream.filter(delivery => isAgentProgress(delivery) && (delivery.event._tag === 'ToolFinished' || delivery.event._tag === 'TurnFinished')),
    Stream.debounce('500 millis'),
    Stream.map(() => ContextColumnMessage.Refresh()),
    Stream.catch(() => Stream.empty),
  )

/** What another plugin changed without a tool call (a subagent's run, a check another page ran): every 30 s. */
const every30s = Stream.tick('30 seconds').pipe(
  Stream.drop(1),
  Stream.map(() => ContextColumnMessage.Refresh()),
)

/** Escape closes the open sheet wherever the focus is: it may still be on the strip, before the sheet takes it a frame later. */
const escapes = Stream.suspend(() =>
  Stream.fromEventListener<KeyboardEvent>(globalThis.document, 'keydown').pipe(
    // Escape in the places menu closes the menu (the kit's own shortcut), never the sheet under it as well.
    Stream.filter(event => event.key === 'Escape' && !(event.target instanceof Element && event.target.closest('[role="menu"]') !== null)),
    Stream.map(event => {
      event.preventDefault()
      return ContextColumnMessage.PressedKey({ key: event.key })
    }),
  ),
)

const ticks = wallSeconds.pipe(Stream.map(now => ContextColumnMessage.Ticked({ now })))

/** The new order: the ids already shown keep their place, new ones join in the answer's order (needs first). */
const orderOf = (order: ReadonlyArray<string>, cards: Cards): ReadonlyArray<string> => {
  const ids = new Set(cards.map(card => card.id))
  const kept = order.filter(id => ids.has(id))
  return [...kept, ...cards.map(card => card.id).filter(id => !kept.includes(id))]
}

/**
 * The cards in their order. While the run card answers a question in place, a card that declares `answeredInPlace` says
 * only that counter: the question is said once, on the run card, so it leaves Needs you and draws no rows.
 */
const ordered = (model: ContextColumnModel, answering: boolean): Cards =>
  model.order.flatMap(id =>
    model.cards
      .filter(card => card.id === id)
      .map(card => (answering && card.answeredInPlace !== undefined ? { ...card, needs: null, summary: card.answeredInPlace, rows: [] } : card)),
  )

/** The cards a person folded, and those the run card speaks for while it answers a question in place. */
const foldedOf = (model: ContextColumnModel, props: Props): ReadonlyArray<string> =>
  props.answering ? [...props.folded, ...model.cards.flatMap(card => (card.answeredInPlace === undefined ? [] : [card.id]))] : props.folded

/** The clipboard write behind a fact's copy: typed, so a test or a replay reads what it copied. */
export const CopyFact = Command.make('ContextColumnCopyFact', { args: { label: Schema.String, text: Schema.String } }, ({ label, text }) =>
  Effect.map(copyText(text), copied => ContextColumnMessage.Copied({ label, copied })),
)

/**
 * The places a panel opened from a card can go (VS Code's Open to the Side, JetBrains' Move to): the dock's five. A plain
 * press opens it where its view declares (`opensIn`), or focuses it where it already is.
 */
const places = [
  { to: 'main', label: 'Main area', icon: 'tab' },
  { to: 'beside', label: 'Split right', icon: 'panel' },
  { to: 'left', label: 'Left sidebar', icon: 'sidebar' },
  { to: 'right', label: 'Right sidebar', icon: 'sidebar' },
  { to: 'bottom', label: 'Bottom panel', icon: 'terminal' },
] as const

const opensPanel = (command: string) => command === 'page.panel.open'

const commandName = (command: string) => command.replace(/^page\./u, '')

/** A card's icon by its name, when the page knows one; an unknown name draws none. */
const iconOf = (name: string | null): string | undefined => (name === null ? undefined : Object.entries(iconMasks).find(([key]) => key === name)?.[1])

const markTone = (state: string | null): 'running' | 'done' | 'failed' | 'waiting' | 'idle' => {
  if (state === null) return 'idle'
  if (['running', 'in_progress', 'queued', 'started'].includes(state)) return 'running'
  if (['passed', 'completed', 'done', 'succeeded'].includes(state)) return 'done'
  if (['failed', 'error', 'timed-out', 'cancelled'].includes(state)) return 'failed'
  if (['waitingApproval', 'waiting', 'blocked'].includes(state)) return 'waiting'
  return 'idle'
}

const markBase = { flex: 'none', width: '8px', height: '8px', borderRadius: 'round' } as const
const marks = {
  // DESIGN's state marks: a still accent dot is working, a diamond waits on you.
  running: css.class(markBase, { backgroundColor: 'accent' }),
  // DESIGN's check for done: the answered glyph, never a dot.
  done: classes(iconMasks.check, css.class({ color: 'success' })),
  failed: css.class(markBase, { backgroundColor: 'danger' }),
  waiting: css.class(markBase, { width: '7px', height: '7px', borderRadius: 'px', backgroundColor: 'warning', transform: 'rotate(45deg)' }),
  idle: css.class(markBase, { borderWidth: '1px', borderStyle: 'solid', borderColor: 'border-strong' }),
}

const iconBox = { flex: 'none', width: '14px', height: '14px', color: 'fg-subtle' } as const

/** The cards' scroll, on a wide pane and in a phone's sheet. */
const columnBase = {
  display: 'flex',
  flexDirection: 'column',
  gap: 1.5,
  boxSizing: 'border-box',
  width: '100%',
  overflowY: 'auto',
  overscrollBehavior: 'contain',
  paddingTop: 1,
  paddingBottom: 2,
  paddingInline: 1.5,
} as const

const styles = {
  column: css.class(columnBase, { position: 'relative', height: '100%' }),
  failed: css.class({ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 0.5 }),
  head: css.class({ display: 'flex', alignItems: 'center', gap: 1, minHeight: '28px', color: 'fg-muted', fontSize: 'xs', fontWeight: 'medium' }),
  headTitle: css.class({ flex: 1, minWidth: 0 }),
  iconButton: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flex: 'none',
    width: '24px',
    height: '24px',
    padding: 0,
    border: 'none',
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-subtle',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    '&:focus-visible': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent' },
  }),
  // A section of the column, not a box (DESIGN.md principle 15): a hairline between two sections, as Linear's issue
  // sidebar and Zed's panels divide theirs, so the controls inside are the only bordered things.
  card: css.class({
    display: 'flex',
    flexDirection: 'column',
    containerType: 'inline-size',
    paddingBlock: 0.5,
    '& + &': { paddingTop: 1.5, borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
  }),
  cardHead: css.class({
    display: 'flex',
    flexWrap: 'nowrap',
    alignItems: 'center',
    columnGap: 1,
    rowGap: 0.25,
    width: '100%',
    minHeight: '28px',
    paddingBlock: 0.5,
    paddingInline: 1,
    border: 'none',
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    fontSize: 'xs',
    fontWeight: 'medium',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    '&:focus-visible': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent', outlineOffset: '-2px' },
  }),
  chevron: css.class(iconBox, { transition: 'transform 120ms ease-out', '[aria-expanded="false"] > &': { transform: 'rotate(-90deg)' } }),
  icon: css.class(iconBox),
  cardTitle: css.class({ flex: 'none', color: 'fg' }),
  cardSummary: css.class({ flex: 1, minWidth: 0, color: 'fg-muted', fontSize: 'xs', fontWeight: 'normal' }),
  settled: css.class({ width: '12px', height: '12px', marginRight: 0.5, verticalAlign: '-2px' }),
  /** A card that needs the person says so in its own header, once: the count is its only accent. */
  // Never cut: a narrow pane moves the day marker under it instead ("3 question…" hid the one number that mattered).
  // The count in ink, one emphasis: the new dot is the header's only colour, as in the Questions panel.
  cardNeeds: css.class({ flex: 'none', color: 'fg', fontSize: 'xs', fontWeight: 'medium', whiteSpace: 'nowrap' }),
  delta: css.class({ flex: 'none', color: 'fg-subtle', fontSize: 'xs', fontWeight: 'normal', whiteSpace: 'nowrap' }),
  /**
   * The title, what it needs and what is new, as one line that never wraps ("Questions · 3 waiting · 1 new"): a wrapped
   * header left a "·" dangling at a line's end.
   */
  headLine: css.class({ display: 'flex', alignItems: 'baseline', flex: '1 1 auto', minWidth: 0, whiteSpace: 'nowrap', overflow: 'hidden' }),
  /**
   * The delta's whole anchor ("since today 18:06, your last visit"), quiet under the header, drawn only where it fits
   * whole: a card narrower than its words drops it (the header's tip still has it) rather than cut or wrap it.
   */
  anchor: css.class({
    margin: 0,
    // On the questions' text edge (past the rows' mark and avatar columns), on a desk card and a sheet's only card alike.
    paddingInlineStart: '56px',
    paddingInlineEnd: '8px',
    paddingBottom: 0.5,
    color: 'fg-subtle',
    fontSize: '2xs',
    whiteSpace: 'nowrap',
    '@container (inline-size < 16rem)': { display: 'none' },
  }),
  body: css.class({ display: 'flex', flexDirection: 'column', paddingBottom: 1 }),
  // Linear's property row: a muted label column, the value in the page's text, its copy on hover.
  fact: css.class({
    display: 'grid',
    gridTemplateColumns: '72px minmax(0, 1fr) auto',
    alignItems: 'center',
    gap: 1,
    minHeight: '28px',
    paddingInline: 1,
    fontSize: 'sm',
    phone: { minHeight: '44px' },
  }),
  factLabel: css.class({ color: 'fg-muted', fontSize: 'xs' }),
  factValue: css.class({ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0, color: 'fg' }),
  factOpen: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.75,
    minWidth: 0,
    minHeight: '24px',
    paddingInline: 0.5,
    border: 'none',
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    textAlign: 'left',
    cursor: 'pointer',
    phone: { minHeight: '44px' },
    _hover: { backgroundColor: 'bg-hover' },
    '&:focus-visible': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent' },
  }),
  copy: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '24px',
    height: '24px',
    padding: 0,
    border: 'none',
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-subtle',
    cursor: 'pointer',
    opacity: 0,
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _groupHover: { opacity: 1 },
    '&:focus-visible': { opacity: 1 },
    touch: { opacity: 1 },
    phone: { width: '44px', height: '44px', opacity: 1 },
  }),
  rule: css.class({ height: '1px', marginBlock: 0.5, marginInline: 1, backgroundColor: 'border' }),
  rows: css.class({ display: 'flex', flexDirection: 'column', margin: 0, padding: 0, listStyle: 'none' }),
  row: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    width: '100%',
    minHeight: '28px',
    paddingInline: 1,
    border: 'none',
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg',
    fontSize: 'xs',
    textAlign: 'left',
    '&:is(button)': { cursor: 'pointer', _hover: { backgroundColor: 'bg-hover' } },
    '&:focus-visible': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent', outlineOffset: '-2px' },
  }),
  rowText: css.class({ display: 'flex', flexDirection: 'column', flex: 1, minWidth: 0 }),
  /** The 6 px mark on a row that changed since this viewer last looked: the panel draws the same dot. */
  rowNew: css.class({
    flex: 'none',
    width: '6px',
    height: '6px',
    borderRadius: 'full',
    backgroundColor: 'accent',
    '&[data-new="false"]': { visibility: 'hidden' },
  }),
  // A settled row's answer is the content, in the body colour, and the question above an answer steps back; other details stay quiet.
  rowLabel: css.class({ '[data-state="done"] &': { color: 'fg-muted' } }),
  /** A question wraps to a second line before it is cut: two lines, then an ellipsis, the whole in the tip. */
  rowClamp: css.class({ display: '-webkit-box', overflow: 'hidden', overflowWrap: 'anywhere', $raw: { WebkitLineClamp: '2', WebkitBoxOrient: 'vertical' } }),
  // Under "Latest answer" the quoted answer is the strongest line: the body ink, one step larger than the question above it.
  // The answer under a quote rule: a quiet 1 px hairline and 8 px to the words.
  rowDetail: css.class({
    color: 'fg-subtle',
    // The rows' own type scale: the answer differs by ink and its rule, not by size, so the card keeps one rhythm.
    '[data-state="done"] &': {
      color: 'fg',
      marginBlock: 0.25,
      paddingInlineStart: '8px',
      borderInlineStartWidth: '1px',
      borderInlineStartStyle: 'solid',
      borderInlineStartColor: 'border',
    },
  }),
  markCell: css.class({ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flex: 'none', width: '12px' }),
  /** The work a row points at (the commit it was answered with), under its words: an id reads as a link and is one. */
  // Under the row's words, aligned with them past the dot's gutter: one more meta line, not a second control row.
  rowLinks: css.class({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'baseline',
    margin: 0,
    paddingInlineStart: '28px',
    paddingInlineEnd: '8px',
    // Past the identity tile too, when the row has one: the meta line keeps the row's text edge.
    '&[data-avatar]': { paddingInlineStart: '56px' },
    listStyle: 'none',
    color: 'fg-subtle',
    fontSize: 'xs',
  }),
  // A revision it names is a link: the link colour, underlined on hover, and a press opens the graph on it.
  rowLink: css.class({
    padding: 0,
    border: 'none',
    backgroundColor: 'transparent',
    color: 'accent',
    font: 'inherit',
    fontSize: 'xs',
    fontVariantNumeric: 'tabular-nums',
    textDecorationLine: 'none',
    textUnderlineOffset: '2px',
    cursor: 'pointer',
    _hover: { textDecorationLine: 'underline' },
    '&:focus-visible': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent', outlineOffset: '2px' },
    // The 44 px target reaches over its neighbours without spacing the line: it sits tight under the answer.
    phone: { minHeight: '44px', minWidth: '44px', marginTop: '-1.5', marginBottom: '-1.5' },
  }),
  // A narrow right column (`40m`, `2d`): the words keep the width and show whole in their tip when cut.
  rowValue: css.class({ flex: 'none', minWidth: '24px', textAlign: 'right', color: 'fg-muted', fontVariantNumeric: 'tabular-nums' }),
  // A row's own actions (Run now, Cancel), quiet buttons beside its words; under the row when it itself opens a view.
  rowActions: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.5, flex: 'none' }),
  rowActionsUnder: css.class({ alignItems: 'center', gap: 0.5, marginTop: 0.25 }),
  rowAction: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    minHeight: '24px',
    paddingInline: 0.75,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'xs',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    '&:focus-visible': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent' },
  }),
  rowValueInline: css.class({ fontVariantNumeric: 'tabular-nums' }),
  /** Who and when under a row's words ("coder · 40m"), as the panel's meta line: the name in ink, the rest quiet. */
  rowMeta: css.class({ display: 'flex', alignItems: 'baseline', minWidth: 0, color: 'fg-subtle', fontVariantNumeric: 'tabular-nums' }),
  rowMetaName: css.class({ color: 'fg', fontWeight: 'medium' }),
  // The transcript's decision row in the panel: the question muted, "✓ You answered · now", then the answer.
  decisionRow: css.class({ alignItems: 'flex-start', paddingBlock: 0.5 }),
  decisionMarkCell: css.class({ height: '16px' }),
  decisionAsked: css.class({ color: 'fg-muted' }),
  decisionLine: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.5,
    minWidth: 0,
    marginTop: 0.25,
    color: 'fg-subtle',
    fontVariantNumeric: 'tabular-nums',
  }),
  decisionCheck: css.class({ width: '12px', height: '12px' }),
  decisionAnswer: css.class({ marginTop: 0.25, color: 'fg', fontWeight: 'medium', overflowWrap: 'anywhere' }),
  /** A thin rule with a label, before the rows a card groups apart (the newest answer). */
  divider: css.class({ display: 'flex', alignItems: 'center', gap: 1, marginTop: 1.5, marginBottom: 0.25, paddingInline: 1 }),
  dividerLabel: css.class({ flex: 'none', color: 'fg-subtle', fontSize: '2xs' }),
  dividerLine: css.class({ flex: 1, height: '1px', backgroundColor: 'border' }),
  more: css.class({ paddingInline: 1, color: 'fg-subtle', fontSize: 'xs' }),
  // The card's footer, apart from its properties: small bordered buttons, a panel's place menu a segment of its button.
  actions: css.class({
    display: 'flex',
    flexWrap: 'wrap',
    gap: 0.75,
    marginTop: 0.5,
    paddingTop: 1,
    paddingInline: 1,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    // Only a way into a fuller view (Open in Questions): the card's footer row, its hairline as far from the rows above as
    // the button is from it and from the card's edge below.
    '&[data-quiet]': { marginTop: 1 },
  }),
  actionGroup: css.class({ position: 'relative', display: 'inline-flex', alignItems: 'stretch' }),
  action: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.75,
    minHeight: '26px',
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg',
    fontSize: 'xs',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    '&:focus-visible': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent' },
    // The card's main verb (GitHub's Merge, Linear's primary button): the page's ink as the fill.
    '&[data-primary]': { backgroundColor: 'fg', borderColor: 'fg', color: 'bg', _hover: { backgroundColor: 'fg', opacity: 0.88 } },
    '&:has(+ button)': { borderTopRightRadius: 0, borderBottomRightRadius: 0 },
    // A way into a fuller view (Open in Questions): text in the muted ink, no box, the page's ink on hover.
    '&[data-quiet]': { borderColor: 'transparent', paddingInline: 0.5, color: 'fg-muted', _hover: { backgroundColor: 'bg-hover', color: 'fg' } },
  }),
  placeSegment: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '22px',
    padding: 0,
    borderWidth: '1px',
    borderLeftWidth: 0,
    borderStyle: 'solid',
    borderColor: 'border',
    borderTopRightRadius: 'sm',
    borderBottomRightRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-subtle',
    cursor: 'pointer',
    phone: { width: '36px' },
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    '&:focus-visible': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent' },
  }),
  /** The places menu's card, in the top layer: no card or column clips it. */
  placeMenu: css.class({
    display: 'flex',
    flexDirection: 'column',
    minWidth: '168px',
    padding: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    boxShadow: 'popover',
    outline: 'none',
  }),
  placeEntry: css.class({
    boxSizing: 'border-box',
    cursor: 'pointer',
    outline: 'none',
    '&[data-highlighted]': { backgroundColor: 'bg-hover' },
    phone: { minHeight: '44px' },
  }),
  folded: css.class({
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: 1,
    paddingTop: 1,
  }),
  // The folded strip's cards, under its toggle: one 28 px icon each, a dot on the one that needs you or failed.
  stripRule: css.class({ width: '16px', height: '1px', backgroundColor: 'border', marginBlock: 0.5 }),
  stripSlot: css.class({ position: 'relative', display: 'flex', justifyContent: 'center', width: '100%' }),
  stripIcon: css.class({
    position: 'relative',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '32px',
    height: '32px',
    padding: 0,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    '&[aria-expanded="true"]': { backgroundColor: 'bg-active', color: 'fg' },
    '&:focus-visible': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent' },
  }),
  stripGlyph: css.class(iconBox, { width: '18px', height: '18px', color: 'inherit' }),
  stripFlag: css.class({
    position: 'absolute',
    top: '4px',
    right: '4px',
    width: '6px',
    height: '6px',
    borderRadius: 'round',
    backgroundColor: 'warning',
    '&[data-flag="failed"]': { backgroundColor: 'danger' },
  }),
  // The card floating beside the strip: over the conversation, never moving it; it fades in after a short rest so a
  // pointer passing over the strip shows nothing.
  peek: css.class({
    position: 'absolute',
    top: 0,
    // Flush with the strip: a gap between the icon and the float would close it on the way across.
    right: '100%',
    zIndex: 20,
    animation: 'enter 120ms ease-out 200ms both',
  }),
  // The edge the column is dragged by: a 12 px strip along its left border, inside the scroll so nothing clips it.
  edge: css.class({
    position: 'absolute',
    top: 0,
    bottom: 0,
    left: 0,
    width: '12px',
    zIndex: 2,
    overflow: 'hidden',
    '& [data-part="column-line"]': { left: 0 },
  }),
  badge: css.class({
    minWidth: '16px',
    paddingInline: 0.5,
    borderRadius: 'sm',
    backgroundColor: 'warning',
    color: 'bg',
    fontSize: 'xs',
    textAlign: 'center',
  }),
  // A phone hides the strip while it only says Where (machine, folder, Open in editor): the folder is in the composer's ⋯,
  // and an editor would open on the server's screen. Another card (a plan, a question) still shows it.
  stripRow: css.class({ phoneLayout: { '&:has(> [data-tip="Where"])': { display: 'none' } } }),
  strip: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    width: '100%',
    minHeight: '44px',
    paddingInline: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    color: 'fg',
    fontSize: 'sm',
    textAlign: 'left',
    cursor: 'pointer',
    '&:focus-visible': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent' },
  }),
  stripLine: css.class({ display: 'flex', flex: 1, minWidth: 0, whiteSpace: 'nowrap' }),
  stripText: css.class({ flex: '0 1 auto', minWidth: 0 }),
  stripAnchor: css.class({ flex: '0 1000 auto', minWidth: 0, color: 'fg-muted' }),
  stripRest: css.class({ flex: '0 100 auto', minWidth: 0 }),
  // The sheet's scroll: room under the last card so its action is never cut, and a fade at the bottom edge that says the
  // list scrolls on while it does.
  sheetFooter: css.class({
    display: 'flex',
    flexWrap: 'wrap',
    gap: 0.75,
    flex: 'none',
    paddingBlock: 1,
    paddingInline: 2,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
  }),
  // No `height: 100%`: it shrinks to the room the sheet leaves above its pinned footer and scrolls there, so the last row
  // ends above the footer instead of under it.
  sheetColumn: css.class(columnBase, {
    flex: '1 1 auto',
    minHeight: 0,
    // No bottom padding: the last card's own 4 px and its link's 44 px press (which hangs 12 px under the line) end the list
    // on the footer's rule.
    paddingBottom: 0,
    // The cards' 12 px apart as their own margin, not the column's gap, so no gap sits before the fade.
    gap: 0,
    '& > [data-context-card] + [data-context-card]': { marginTop: 1.5 },
    // The sheet is the container: its cards drop their own box, so there is one edge, not two.
    '& > [data-context-card]': { borderWidth: 0, borderRadius: 0, backgroundColor: 'transparent' },
    // Stuck over the cards' bottom edge while the list scrolls on; at the end its margin takes back its own height, so it
    // lies over the last card's padding and adds no empty band above the footer.
    '&::after': {
      content: '""',
      position: 'sticky',
      bottom: 0,
      flex: 'none',
      height: '12px',
      marginTop: '-1.5',
      pointerEvents: 'none',
      backgroundImage: 'linear-gradient(to bottom, transparent, var(--notre-color-bg))',
    },
  }),
  scrim: css.class({ position: 'fixed', inset: 0, zIndex: 40, backgroundColor: 'backdrop' }),
  sheet: css.class({
    position: 'fixed',
    right: 0,
    bottom: 0,
    left: 0,
    zIndex: 41,
    display: 'flex',
    flexDirection: 'column',
    boxSizing: 'border-box',
    // The first stop leaves the newest turn in view and a three-question card whole, its latest answer's meta line
    // included (at 50% the fade sat on it); the grabber takes it to 92% when the person wants the whole list.
    maxHeight: '60dvh',
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    borderTopLeftRadius: 'lg',
    borderTopRightRadius: 'lg',
    backgroundColor: 'bg',
    boxShadow: 'raised',
    overscrollBehavior: 'contain',
    $raw: { paddingBottom: 'max(12px, env(safe-area-inset-bottom))' },
  }),
  sheetTall: css.class({ maxHeight: '92dvh' }),
  /** The sheet's drag handle: a 44 px target holding a 36 × 4 px pill, pressed (or dragged up) for the second stop. */
  grabber: css.class({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '100%',
    minHeight: '44px',
    padding: 0,
    border: 'none',
    backgroundColor: 'transparent',
    cursor: 'grab',
    touchAction: 'none',
    '&:focus-visible': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent', outlineOffset: '-2px' },
  }),
  grabberBar: css.class({ width: '36px', height: '4px', borderRadius: 'full', backgroundColor: 'border-strong' }),
  sheetHead: css.class({ display: 'flex', alignItems: 'center', gap: 1, minHeight: '44px', paddingInline: 2, fontSize: 'sm', fontWeight: 'semibold' }),
  /** One card names itself: the close button sits in the grabber's row, so no empty title row sits above the card. */
  sheetHeadFloat: css.class({ position: 'absolute', top: 0, right: 0 }),
}

const ContextColumnDef = Html.component({
  name: 'ContextColumn',
  props: ContextColumnProps,
  model: ContextColumnModel,
  message: ContextColumnMessage,
  events: ContextColumnEvents,
})

type H = Html.H<ContextColumnMessage>
type Props = typeof ContextColumnProps.Type

const timerOf = (since: number | null, now: number) => (since === null || now === 0 || now < since ? null : TextKit.elapsed({ since, now }))

/** The one `·` of a meta line, inline: the same spacing as between the line's own items. */
const sepOf = (h: H) => () => h.span.class(Meta.sep).attr('aria-hidden', 'true').children('·')

/** Whose a row is: the shared identity tile (the Questions panel draws the same one), its name for a screen reader. */
const avatarView = (h: H, avatar: { readonly id: string; readonly name: string }) => {
  const identity = Identity.of(avatar.id === '' ? avatar.name : avatar.id)
  return h.span
    .class(identity.className)
    .attr('data-part', 'context-row-avatar')
    .attr('data-agent', identity.agent ? 'true' : undefined)
    .children(h.span.attr('aria-hidden', 'true').children(avatar.name.slice(0, 1)), h.span.class(srOnly).children(avatar.name))
}

/** One row of a card: its mark, its words, a live timer or its value, and a press when the card names one. */
const rowView = (h: H, row: Cards[number]['rows'][number], now: number) => {
  const tone = markTone(row.state)
  const linked = row.links.length > 0
  const value = timerOf(row.since, now) ?? row.value ?? ''
  // A row with an avatar reads as the panel's: who and when on a meta line under its words, no right-hand column.
  // A settled row with its answer is the transcript's decision row: the asker's mark and the question, muted, then
  // "✓ You answered · now" on one line and the answer whole on its own line below, as the transcript draws it.
  const decision = tone === 'done' && row.detail !== null && row.avatar !== null
  const withMeta = row.avatar !== null || decision
  const metaUnder = linked || withMeta
  const valuePieces = () =>
    Meta.join(
      value
        .split(' · ')
        .map((piece, index) =>
          index === 0 && row.avatar !== null && piece === row.avatar.name ? h.span.class(styles.rowMetaName).children(piece) : h.span.children(piece),
        ),
      sepOf(h),
    )
  // One fixed 12 px column before the words: a row's state glyph when it has one, else the dot that only means new. A row
  // with an avatar has one leading marker, the avatar: its state is said in words, never a second glyph beside it.
  const askerBrand = row.avatar === null ? null : BrandMarks.of({ agent: row.avatar.name })
  const answer = row.detail ?? ''
  // The transcript's order: who answered, then the rest of the value (its age).
  const [who = '', ...after] = value === '' || linked ? [] : value.split(' · ')
  const open = row.open
  const rowActions = row.actions ?? []
  const actionsInline = open === null && !decision && rowActions.length !== 0
  const actionButtons = () =>
    rowActions.map(action => {
      const icon = iconOf(action.icon)
      return h.button
        .attr('type', 'button')
        .class(classes(styles.rowAction, phoneTargets))
        .attr('data-context-row-action', action.id)
        .attr('data-quiet', action.quiet ? '' : undefined)
        .on('click', ContextColumnMessage.PressedRow({ command: action.command, input: action.input }))
        .children(...(icon === undefined ? [] : [h.span.class(classes(styles.icon, icon)).attr('aria-hidden', 'true')]), action.title)
    })
  const decisionChildren = () => [
    h.span
      .class(classes(styles.markCell, styles.decisionMarkCell))
      .attr('aria-hidden', 'true')
      .children(askerBrand !== null && BrandMarks.mark(h, { brand: askerBrand, size: 'sm' }).attr('data-part', 'context-row-asker')),
    h.span.class(srOnly).children(row.state ?? ''),
    h.span.class(styles.rowText).children(
      h.span.class(classes(styles.decisionAsked, styles.rowClamp)).attr('data-tip', row.label).attr('data-tip-when', 'cut').children(row.label),
      h.span
        .class(styles.decisionLine)
        .attr('data-part', 'context-row-decision')
        .children(
          h.span.class(classes(marks.done, styles.decisionCheck)).attr('aria-hidden', 'true').attr('data-part', 'context-row-mark'),
          ...Meta.join(
            [who, ...after].filter(piece => piece !== '').map(piece => h.span.children(piece)),
            sepOf(h),
          ),
        ),
      h.span.class(styles.decisionAnswer).attr('data-part', 'context-row-answer').children(answer),
    ),
  ]
  const children = decision
    ? decisionChildren()
    : [
        h.span
          .class(styles.markCell)
          .attr('aria-hidden', 'true')
          .children(
            row.state === null || row.avatar !== null
              ? h.span
                  .class(styles.rowNew)
                  .attr('data-new', row.new ? 'true' : 'false')
                  .attr('data-part', 'context-row-new')
              : h.span.class(marks[tone]).attr('data-part', 'context-row-mark'),
          ),
        ...(row.state === null ? [] : [h.span.class(srOnly).children(row.state)]),
        row.avatar === null ? null : avatarView(h, row.avatar),
        h.span.class(styles.rowText).children(
          // One line each, cut with an ellipsis and whole in the tip, so the value column stays one straight edge.
          h.span
            .class(row.detail === null ? styles.rowClamp : classes(styles.rowLabel, styles.rowClamp))
            .attr('data-tip', row.label)
            .attr('data-tip-when', 'cut')
            .children(row.label),
          row.detail !== null &&
            h.span.class(classes(styles.rowDetail, truncate)).attr('data-tip', row.detail).attr('data-tip-when', 'cut').children(row.detail),
          !(!withMeta || linked || value === '') &&
            h.span
              .class(styles.rowMeta)
              .attr('data-part', 'context-row-meta')
              .children(...valuePieces()),
        ),
        // A row with work under it says its value on that line ("5m · commit 373bd54b"), so it reads as one more meta line.
        metaUnder
          ? null
          : h.span
              .class(styles.rowValue)
              .attr('data-part', 'context-row-value')
              .children(timerOf(row.since, now) ?? row.value ?? ''),
        actionsInline && h.span.class(styles.rowActions).children(...actionButtons()),
      ]
  return h.li.attr('data-state', tone).children(
    row.divider !== null &&
      h.div
        .class(styles.divider)
        .attr('data-part', 'context-row-divider')
        .children(h.span.class(styles.dividerLabel).children(row.divider), h.span.class(styles.dividerLine).attr('aria-hidden', 'true')),
    open === null
      ? h.div.class(classes(styles.row, decision && styles.decisionRow)).children(...children)
      : Link.on(
          h.button
            .attr('type', 'button')
            .class(classes(styles.row, phoneTargets, decision && styles.decisionRow))
            .attr('data-part', 'context-row')
            .attr('data-context-row-open', '')
            .attr('data-list-row', ''),
          { as: 'button', activate: intent => ContextColumnMessage.PressedRow({ command: open.command, input: open.input, intent }) },
        ).children(...children),
    // The work a row names, under its words and outside its press: a commit id reads as a link and is one.
    row.links.length !== 0 &&
      h.ul
        .class(styles.rowLinks)
        .attr('data-avatar', row.avatar === null ? undefined : '')
        .children(
          ...Meta.join(
            [
              value === ''
                ? null
                : h.li
                    .class(styles.rowValueInline)
                    .attr('data-part', 'context-row-value')
                    .children(...valuePieces()),
              ...row.links.map((link, index) =>
                h.li.key(`${link.command}:${link.label}:${String(index)}`).children(
                  Link.on(h.button.attr('type', 'button').class(styles.rowLink).attr('data-part', 'context-row-link'), {
                    as: 'button',
                    activate: intent => ContextColumnMessage.PressedRow({ command: link.command, input: link.input, intent }),
                  }).children(link.label),
                ),
              ),
            ],
            () => h.li.class(Meta.sep).attr('aria-hidden', 'true').children('·'),
          ),
        ),
  )
}

/** A card's rows beyond this many fold into "N more": a 50-step plan stays a card, not a page. */
const rowsShown = 8

const cardView = (
  h: H,
  card: Cards[number],
  options: {
    readonly threadId: string
    readonly folded: boolean
    readonly now: number
    readonly id: string
    readonly placing: string
    readonly copied: string
    readonly phone: boolean
    readonly pinned: string
    readonly single: boolean
  },
) => {
  const icon = iconOf(card.icon)
  // An open card's facts or island say what its summary would; a card that lists rows, or draws nothing else, says it in the header.
  const bodySaysIt = card.facts.length > 0 || card.island !== null
  const summary = card.needs ?? (options.folded || card.rows.length > 0 || !bodySaysIt ? (card.summary ?? '') : '')
  const headWords = [
    icon === undefined ? null : h.span.class(classes(styles.icon, icon)).attr('aria-hidden', 'true'),
    h.span.class(styles.headLine).children(
      ...Meta.join(
        [
          h.span.class(styles.cardTitle).children(card.title),
          card.needs === null && summary === ''
            ? null
            : h.span
                .class(card.needs === null ? classes(styles.cardSummary, truncate) : styles.cardNeeds)
                .attr('data-part', 'context-card-summary')
                .attr('data-tip', card.needs ?? card.summary ?? undefined)
                .attr('data-tip-when', 'cut')
                // The count that needs the person is the card's one accent; its other line takes the quiet spot. A card
                // that declares its work done (`settled`) leads it with the answered check, as the strip does.
                .children(
                  card.needs === null &&
                    card.settled !== undefined &&
                    h.span.class(classes(marks.done, styles.settled)).attr('data-part', 'context-card-settled').attr('aria-hidden', 'true'),
                  summary,
                ),
          card.delta === null
            ? null
            : h.span
                .class(styles.delta)
                .attr('data-part', 'context-card-delta')
                .attr('data-tip', card.deltaTip ?? undefined)
                .children(card.delta),
        ],
        sepOf(h),
      ),
    ),
  ]
  // "since today 18:06, your last visit": the anchor of "new", quiet under the header, only while the card is open.
  const anchor = card.deltaTip === null ? null : h.p.class(styles.anchor).attr('data-part', 'context-card-anchor').children(card.deltaTip)
  // The only card of a phone's sheet is the sheet: the grabber folds it, so its head draws no second chevron.
  if (options.single)
    return h.section
      .key(card.id)
      .attr('id', `${options.id}-${card.id.replace(/[^a-z0-9-]/giu, '-')}`)
      .class(styles.card)
      .attr('data-context-card', card.id)
      .attr('aria-label', card.title)
      .children(
        h.div
          .class(classes(styles.cardHead, phoneTargets))
          .attr('data-part', 'context-card-head')
          .children(...headWords),
        anchor,
        bodyView(h, card, options),
      )
  return h.section
    .key(card.id)
    .attr('id', `${options.id}-${card.id.replace(/[^a-z0-9-]/giu, '-')}`)
    .class(styles.card)
    .attr('data-context-card', card.id)
    .attr('aria-label', card.title)
    .children(
      h.button
        .attr('type', 'button')
        .class(classes(styles.cardHead, phoneTargets))
        .attr('aria-expanded', options.folded ? 'false' : 'true')
        .attr('data-part', 'context-card-head')
        .on('click', ContextColumnMessage.PressedFold({ card: card.id, folded: !options.folded }))
        .children(h.span.class(classes(styles.chevron, iconMasks.chevronDown)).attr('aria-hidden', 'true'), ...headWords),
      !options.folded && anchor,
      !options.folded && bodyView(h, card, options),
    )
}

/** One property row: its label, its value (a press when it opens a view, the whole value on hover) and its copy. */
const factView = (h: H, fact: Cards[number]['facts'][number], copied: string) => {
  const icon = iconOf(fact.icon)
  const value = [icon === undefined ? null : h.span.class(classes(styles.icon, icon)).attr('aria-hidden', 'true'), h.span.class(truncate).children(fact.value)]
  const tip = fact.tip ?? fact.value
  const openFact = fact.open
  return h.div
    .class(classes('group', styles.fact))
    .attr('data-context-fact', fact.label)
    .children(
      h.span.class(styles.factLabel).children(fact.label),
      openFact === null
        ? h.span
            .class(styles.factValue)
            .attr('data-context-fact-value', fact.label)
            .attr('data-tip', tip)
            .attr('data-tip-when', fact.tip === null ? 'cut' : undefined)
            .children(...value)
        : Link.on(
            h.button
              .attr('type', 'button')
              .class(styles.factOpen)
              .attr('data-context-fact-value', fact.label)
              .attr('data-tip', tip)
              .attr('data-tip-when', fact.tip === null ? 'cut' : undefined),
            { as: 'button', activate: intent => ContextColumnMessage.PressedRow({ command: openFact.command, input: openFact.input, intent }) },
          ).children(...value),
      fact.copy === null
        ? h.span
        : h.button
            .attr('type', 'button')
            .class(styles.copy)
            .attr('data-context-copy', fact.label)
            .attr('aria-label', copied === fact.label ? `${fact.label} copied` : `Copy ${fact.label.toLowerCase()} path`)
            .attr('data-tip', copied === fact.label ? 'Copied' : 'Copy path')
            .on('click', ContextColumnMessage.PressedCopy({ label: fact.label, text: fact.copy }))
            .children(h.span.class(classes(styles.icon, copied === fact.label ? iconMasks.check : iconMasks.copy)).attr('aria-hidden', 'true')),
    )
}

/** The places menu's last row: the kind forgets this device's place, so it opens where its view declares next time. */
const resetPlace = 'reset'

/** One action: a quiet button; one that opens a panel has a chevron with the dock's places (VS Code's Open to the Side). */
const actionView = (
  h: H,
  card: Cards[number],
  action: Cards[number]['actions'][number],
  options: { readonly scope: string; readonly placing: string; readonly phone: boolean },
) => {
  const { placing, phone } = options
  const icon = iconOf(action.icon)
  const key = `${card.id}:${action.id}`
  const button = Link.on(
    h.button
      .attr('type', 'button')
      .class(classes(styles.action, phoneTargets))
      .attr('data-context-action', action.id)
      .attr('data-primary', action.primary ? '' : undefined)
      .attr('data-quiet', action.quiet ? '' : undefined),
    { as: 'button', activate: intent => ContextColumnMessage.PressedRow({ command: action.command, input: action.input, intent }) },
  ).children(icon !== undefined && h.span.class(classes(styles.icon, icon)).attr('aria-hidden', 'true'), action.title)
  if (!opensPanel(action.command) || !action.places) return button
  const kind = typeof action.input['kind'] === 'string' ? action.input['kind'] : ''
  const open = placing === key
  const triggerId = `${options.scope}-${card.id.replace(/[^a-z0-9-]/giu, '-')}-place-${action.id}`
  const picked = ({ value }: { readonly value: string }) =>
    value === resetPlace
      ? ContextColumnMessage.PickedPlace({ command: 'panel.place.reset', input: { kind } })
      : ContextColumnMessage.PickedPlace({ command: action.command, input: { ...action.input, to: value } })
  // The kit's menu, as the thread row's ⋯ and the start bar's Runs on: a popover in the top layer, so no card or column
  // clips it, placed against the chevron and flipped or shifted to stay inside the window; it takes the focus, closes on
  // Escape or a press outside, and gives the focus back to the chevron.
  const menu = open
    ? Menu(h, {
        key: `place:${triggerId}`,
        props: {
          open: true,
          id: `${triggerId}-menu`,
          triggerId,
          anchor: triggerId,
          items: [
            ...places.map(place => ({ value: place.to, label: place.label })),
            ...(kind === '' ? [] : [{ value: resetPlace, label: 'Reset to default place' }]),
          ],
          // A phone's sheet has no room under its last card: the places open above the chevron there.
          side: phone ? 'top' : 'bottom',
          align: 'end',
          sideOffset: 4,
          collisionPadding: 8,
          collisionAvoidance: { side: 'flip', align: 'shift', fallbackAxisSide: 'none' },
        },
        onEmit: {
          Picked: picked,
          Highlighted: () => undefined,
          RequestedQuery: () => undefined,
          Settled: () => undefined,
          RequestedOpen: () => undefined,
          // The chevron's own click closes it: a press on the chevron is not one outside.
          RequestedClose: ({ reason }) => (reason === 'trigger-press' ? undefined : ContextColumnMessage.PressedPlace({ action: '' })),
        },
        view: menu =>
          menu.positioner(h.div.class(headerChip.positioner)).children(
            menu
              .popup(h.div.class(classes(styles.placeMenu, popupHeight)))
              .attr('data-context-place-menu', phone ? 'above' : 'below')
              .attr('aria-label', `Open ${action.title} in`)
              .children(
                ...places.map(place =>
                  menu
                    .item({ element: h.div, value: place.to })
                    .class(classes(styles.row, styles.placeEntry))
                    .attr('data-context-place-item', place.to)
                    .children(h.span.class(classes(styles.icon, iconOf(place.icon) ?? '')).attr('aria-hidden', 'true'), place.label),
                ),
                // A view whose place this device already remembers gets the way back (VS Code's Reset Location).
                ...(kind === ''
                  ? []
                  : [
                      menu.separator(h.div.class(styles.rule)),
                      menu
                        .item({ element: h.div, value: resetPlace })
                        .class(classes(styles.row, styles.placeEntry))
                        .attr('data-context-place-reset', '')
                        .children(h.span.class(classes(styles.icon, iconMasks.refresh)).attr('aria-hidden', 'true'), 'Reset to default place'),
                    ]),
              ),
          ),
      })
    : null
  const segment = h.button
    .attr('type', 'button')
    .attr('id', triggerId)
    .class(classes(styles.placeSegment, phoneTargets))
    .attr('data-context-place', action.id)
    .attr('aria-haspopup', 'menu')
    .attr('aria-expanded', open ? 'true' : 'false')
    .attr('aria-label', `Open ${action.title} in…`)
    .attr('data-tip', `Open ${action.title} in…`)
    .attr('aria-controls', open ? `${triggerId}-menu` : undefined)
    .on('click', ContextColumnMessage.PressedPlace({ action: open ? '' : key }))
    .children(h.span.class(classes(styles.icon, iconMasks.chevronDown)).attr('aria-hidden', 'true'))
  return h.span.class(styles.actionGroup).children(button, segment, menu)
}

const bodyView = (
  h: H,
  card: Cards[number],
  options: {
    readonly threadId: string
    readonly id: string
    readonly now: number
    readonly placing: string
    readonly copied: string
    readonly phone: boolean
    readonly pinned: string
  },
) => {
  const shown = card.rows.slice(0, rowsShown)
  // A card whose body a plugin contributes (`context.card:<card>`) draws that body in place of its facts and rows.
  const contributed = slotItems(h, {
    slot: `context.card:${card.id}`,
    params: { threadId: options.threadId, card: card.id },
    key: `context-card:${card.id}`,
    onEmit: event => {
      if (event._tag === 'OpenPanel') return ContextColumnMessage.PressedRow({ command: 'page.panel.open', input: { kind: event.kind, params: event.params } })
      if (event._tag === 'RunCommand') return ContextColumnMessage.PressedRow({ command: event.command, input: event.input })
      return undefined
    },
  })
  return h.div
    .class(styles.body)
    .attr('data-part', 'context-card-body')
    .children(
      ...(contributed.length > 0
        ? [
            h.div
              .key('contributed')
              .attr('data-part', 'context-card-contributed')
              .children(...contributed),
          ]
        : [
            ...card.facts.map(fact => factView(h, fact, options.copied)),
            card.facts.length > 0 && shown.length > 0 && h.div.class(styles.rule).attr('aria-hidden', 'true'),
            shown.length !== 0 &&
              h.ul
                .class(styles.rows)
                .attr('data-list', '')
                .children(...shown.map(row => rowView(h, row, options.now))),
            card.rows.length > rowsShown && h.span.class(styles.more).children(`${card.rows.length - rowsShown} more`),
          ]),
      // A card whose actions the phone sheet pins in its footer does not draw them a second time.
      !(card.actions.length === 0 || options.pinned === card.id) &&
        h.div
          .class(styles.actions)
          .attr('data-quiet', card.actions.every(action => action.quiet) ? '' : undefined)
          .children(...card.actions.map(action => actionView(h, card, action, { scope: options.id, placing: options.placing, phone: options.phone }))),
    )
}

/**
 * The one line a phone shows above the composer: what needs you first, then the first card's line. The first need's
 * short anchor ("since Sun") follows its count, apart, so the line can cut the anchor before the count.
 */
const stripText = (cards: Cards, phone: boolean) => {
  // A need or a summary that starts with a count ("3 wait", "1 running") names no subject: the strip, with no header,
  // adds its card's name. What is new rides with its need ("Questions · 3 wait · 2 new"), as the card's header says it.
  const named = (card: Cards[number], text: string) => (/^\d/u.test(text) ? `${card.title} · ${text}` : text)
  const needing = cards
    .filter(card => card.needs !== null)
    .map(card => {
      const need = named(card, card.needs ?? '')
      return card.delta === null ? need : `${need} · ${card.delta}`
    })
  const inStrip = (card: Cards[number]) => card.strip === 'always' || (card.strip === 'phone' && phone)
  // A settled card's summary ("answered") names no subject: it gets its card's name, as a need does.
  const lines = cards
    .filter(card => card.needs === null && inStrip(card) && card.summary !== null)
    .map(card => ({
      text: card.settled === undefined ? named(card, card.summary ?? '') : `${card.title} · ${card.summary ?? ''}`,
      settled: card.settled !== undefined,
    }))
  const said = [...needing.map(text => ({ text, settled: false })), ...lines].slice(0, 2)
  const settled = said.some(line => line.settled)
  // Nothing left to say beyond what the header shows: the strip names the cards its sheet opens.
  if (said.length === 0) {
    const titles = cards
      .filter(card => card.summary !== null)
      .map(card => card.title)
      .slice(0, 3)
      .join(' · ')
    return { whole: titles, text: titles, anchor: null, rest: '', settled }
  }
  const whole = said.map(line => line.text).join(' · ')
  const first = cards.find(card => card.needs !== null)
  const anchor = first?.deltaShort ?? null
  if (anchor === null || first === undefined) return { whole, text: whole, anchor, rest: '', settled }
  // With its anchor the count needs the room: "3 waiting · 1 new since Sun", the card's name kept for its accessible name.
  const own = first.delta === null ? (first.needs ?? '') : `${first.needs ?? ''} · ${first.delta}`
  return {
    whole,
    text: own,
    anchor,
    rest: said
      .slice(1)
      .map(line => line.text)
      .join(' · '),
    settled,
  }
}

const cardsView = (
  h: H,
  model: ContextColumnModel,
  options: {
    readonly threadId: string
    readonly id: string
    readonly folded: ReadonlyArray<string>
    readonly phone: boolean
    readonly answering: boolean
    readonly pinned?: string
    readonly single?: boolean
  },
) => {
  const cards = ordered(model, options.answering)
  return cards.map(card =>
    cardView(h, card, {
      threadId: options.threadId,
      folded: options.folded.includes(card.id),
      now: model.now,
      id: options.id,
      placing: model.placing,
      copied: model.copied,
      phone: options.phone,
      pinned: options.pinned ?? '',
      single: options.single ?? false,
    }),
  )
}

/**
 * The cards' place while the read is out: the frame is the first paint, so the conversation beside it never moves when they
 * land (`Ui.skeletonStack`, the page's one loading look).
 */
const loadingView = (h: H) =>
  h.div
    .attr('data-part', 'context-loading')
    .attr('aria-busy', 'true')
    .attr('aria-label', 'Loading the thread context')
    .class(Ui.skeletonStack)
    .children(...Ui.skeletonWidths.map(width => h.div.class(classes(Ui.skeletonBar, width))))

/** A read that failed before any card answered: why, and Retry, in the frame the skeleton held. */
const failedView = (h: H, failure: string) =>
  h.div
    .attr('data-part', 'context-failed')
    .attr('role', 'status')
    .class(styles.failed)
    .children(
      h.p.class(Ui.stateText).children(`Could not read the thread context: ${failure}`),
      h.button
        .attr('type', 'button')
        .attr('data-part', 'context-retry')
        .class(buttonClasses.ghostSm)
        .on('click', ContextColumnMessage.PressedRetry())
        .children('Retry'),
    )

/** A thread no card has anything to say about keeps the frame its measure already took, and says why it is empty. */
const emptyView = (h: H) => h.p.class(Ui.stateText).attr('data-part', 'context-empty').children('Nothing to show for this thread yet.')

/**
 * One card's icon in the folded strip (VS Code's activity bar, Linear's collapsed rail): the card's own icon, a dot when it
 * needs you or failed, its title and summary as its name. Resting on it floats the card itself beside the strip, over the
 * conversation and never moving it; pressing pins the column open on that card.
 */
const stripIconView = (
  h: H,
  model: ContextColumnModel,
  card: Cards[number],
  options: { readonly threadId: string; readonly id: string; readonly phone: boolean },
) => {
  const icon = iconOf(card.icon) ?? iconMasks.sidebar
  const failed = card.rows.some(row => markTone(row.state) === 'failed')
  const flag = card.needs !== null ? 'needs' : failed ? 'failed' : undefined
  const name = [card.title, card.needs ?? card.summary ?? ''].filter(each => each !== '').join(': ')
  const peeking = model.peek === card.id
  return h.div
    .key(`strip:${card.id}`)
    .class(styles.stripSlot)
    .attr('data-part', 'context-strip-slot')
    .on('mouseleave', ContextColumnMessage.Peeked({ card: '' }))
    .children(
      h.button
        .attr('type', 'button')
        .class(styles.stripIcon)
        .attr('data-part', 'context-strip-icon')
        .attr('data-card', card.id)
        .attr('data-flag', flag)
        .attr('aria-label', name)
        .attr('aria-expanded', peeking ? 'true' : 'false')
        .on('mouseenter', ContextColumnMessage.Peeked({ card: card.id }))
        .on('focus', ContextColumnMessage.Peeked({ card: card.id }))
        .on('click', ContextColumnMessage.PressedStripIcon({ card: card.id }))
        .children(
          h.span.class(classes(styles.stripGlyph, icon)).attr('aria-hidden', 'true'),
          flag !== undefined && h.span.class(styles.stripFlag).attr('data-flag', flag).attr('aria-hidden', 'true'),
        ),
      peeking &&
        h.div
          .class(classes(hoverCard.popup, styles.peek))
          .attr('data-part', 'context-peek')
          .attr('role', 'dialog')
          .attr('aria-label', card.title)
          .children(
            cardView(h, card, {
              threadId: options.threadId,
              folded: false,
              now: model.now,
              id: options.id,
              placing: model.placing,
              copied: model.copied,
              phone: options.phone,
              pinned: '',
              single: true,
            }),
          ),
    )
}

/**
 * The column, drawn from the device's fold and never from its cards: the frame takes its 320 px (or its 40 px toggle) on the
 * first paint, its cards fill it as they answer, and an empty thread keeps it. A column that waited for `ui.contextCards`
 * pushed the conversation aside half a second after the thread opened.
 */
const columnView = (h: H, model: ContextColumnModel, props: Props) => {
  const id = `context-${props.panel}`
  const cards = ordered(model, props.answering)
  const needing = cards.filter(card => card.needs !== null).length
  if (props.open === false)
    return h.aside
      .attr('data-part', 'context-column')
      .attr('data-folded', '')
      .attr('aria-label', 'Thread context')
      .class(styles.folded)
      .children(
        h.button
          .attr('type', 'button')
          .class(styles.iconButton)
          .attr('data-part', 'context-open')
          .attr('aria-label', needing === 0 ? 'Show the context column' : `Show the context column (${String(needing)} need you)`)
          .attr('data-tip', 'Show the context column')
          .attr('data-tip-side', 'left')
          .on('click', ContextColumnMessage.PressedToggle({ open: true }))
          .children(h.span.class(classes(styles.icon, iconMasks.sidebar)).attr('aria-hidden', 'true')),
        needing !== 0 && h.span.class(styles.badge).attr('data-part', 'context-badge').children(String(needing)),
        model.loaded && cards.length > 0 && h.span.class(styles.stripRule).attr('aria-hidden', 'true'),
        ...(model.loaded ? cards.map(card => stripIconView(h, model, card, { threadId: props.threadId, id, phone: props.phone })) : []),
      )
  return h.aside
    .attr('data-part', 'context-column')
    .attr('data-loading', model.loaded ? undefined : '')
    .attr('data-empty', model.loaded && cards.length === 0 ? '' : undefined)
    .attr('aria-label', 'Thread context')
    .class(styles.column)
    .children(
      // Its left edge (VS Code's secondary side bar): dragged, nudged or double-clicked back to the default width.
      h.div
        .class(styles.edge)
        .attr('data-part', 'context-edge')
        .children(
          ColumnHandle(h, {
            key: `context-handle:${props.panel}`,
            props: {
              id: `${id}-handle`,
              width: props.width,
              min: 240,
              max: 520,
              // The stage, not the column: its right edge is the column's, and its width is how far the column may grow.
              scope: '[data-part="thread-stage"]',
              track: null,
              anchor: 'end',
              label: 'Context column width',
              tip: 'Drag to widen or narrow the context column; double-click to reset',
            },
            onEmit: event => ContextColumnMessage.Resized({ width: event.width }),
          }),
        ),
      h.div.class(styles.head).children(
        h.span.class(styles.headTitle).children('Context'),
        h.button
          .attr('type', 'button')
          .class(styles.iconButton)
          .attr('data-part', 'context-fold')
          .attr('aria-label', 'Fold the context column')
          .attr('data-tip', 'Fold the context column')
          .attr('data-tip-side', 'left')
          .on('click', ContextColumnMessage.PressedToggle({ open: false }))
          .children(h.span.class(classes(styles.icon, iconMasks.sidebar)).attr('aria-hidden', 'true')),
      ),
      ...(model.loaded
        ? cards.length === 0
          ? [emptyView(h)]
          : cardsView(h, model, { threadId: props.threadId, id, folded: foldedOf(model, props), phone: props.phone, answering: props.answering })
        : [model.failure === '' ? loadingView(h) : failedView(h, model.failure)]),
    )
}

const stripView = (h: H, model: ContextColumnModel, props: Props) => {
  // While the run card asks in place it sits right above the strip: "1 waiting" there would only repeat it.
  const cards = ordered(model, props.answering).filter(card => !(props.answering && card.answeredInPlace !== undefined))
  if (cards.length === 0) return h.div.attr('data-part', 'context-strip').attr('data-empty', '')
  const needs = cards.some(card => card.needs !== null)
  const strip = stripText(cards, props.phone)
  const text = strip.whole
  // "since Sun 19:54, your last visit": what the strip's "new" counts from, in its name and its tip, as the card says it.
  const anchor = cards.find(card => card.needs !== null && card.deltaTip !== null)?.deltaTip ?? null
  const named = anchor === null ? text : `${text}, ${anchor}`
  const pinned = cards[0]
  const mark = needs ? 'waiting' : strip.settled ? 'done' : 'idle'
  return h.div
    .class(styles.stripRow)
    .attr('data-part', 'context-strip')
    .children(
      h.button
        .attr('type', 'button')
        .class(styles.strip)
        .attr('aria-haspopup', 'dialog')
        .attr('aria-expanded', model.sheet ? 'true' : 'false')
        .attr('aria-label', `Thread context: ${named}`)
        .attr('data-tip', named)
        .attr('data-context-strip', props.panel)
        .ref(StripButton)
        .on('click', ContextColumnMessage.OpenedSheet({ open: true }))
        .children(
          // A card that declares its work done (`settled`, the Questions card once every one is answered) gives the strip the
          // answered check, not the hollow pending ring.
          h.span.class(marks[mark]).attr('data-part', 'context-strip-mark').attr('data-mark', mark).attr('aria-hidden', 'true'),
          // One line: the short anchor gives way first ("since S…"), then what follows it, the count last.
          h.span
            .class(styles.stripLine)
            .children(
              h.span.class(classes(styles.stripText, truncate)).attr('data-part', 'context-strip-text').children(strip.text),
              strip.anchor !== null &&
                h.span.class(classes(styles.stripAnchor, truncate)).attr('data-part', 'context-strip-anchor').children(`\u00a0${strip.anchor}`),
              strip.rest !== '' && h.span.class(classes(styles.stripRest, truncate)).children(`\u00a0· ${strip.rest}`),
            ),
          h.span.class(classes(styles.icon, iconMasks.chevronDown)).style({ transform: 'rotate(180deg)' }).attr('aria-hidden', 'true'),
        ),
      model.sheet &&
        h.div.children(
          h.div
            .class(styles.scrim)
            .attr('aria-hidden', 'true')
            .on('click', ContextColumnMessage.OpenedSheet({ open: false })),
          h.div
            .class(classes(styles.sheet, model.sheetTall && styles.sheetTall))
            .attr('role', 'dialog')
            .attr('aria-modal', 'true')
            .attr('aria-label', 'Thread context')
            .attr('data-part', 'context-sheet')
            .attr('data-context-sheet', props.panel)
            .attr('data-tall', model.sheetTall ? 'true' : undefined)
            .on('keydown', ({ key }: { readonly key: string }) => (key === 'Escape' ? ContextColumnMessage.PressedKey({ key }) : undefined))
            .children(
              h.button
                .attr('type', 'button')
                .class(styles.grabber)
                .attr('data-part', 'context-sheet-grabber')
                .attr('aria-label', model.sheetTall ? 'Collapse the context sheet' : 'Expand the context sheet')
                .on('click', ContextColumnMessage.ToggledSheet())
                .children(h.span.class(styles.grabberBar).attr('aria-hidden', 'true')),
              h.div.class(classes(styles.sheetHead, cards.length === 1 && styles.sheetHeadFloat)).children(
                // One card: the sheet is that card and its own header names it, so the sheet adds no second title.
                cards.length !== 1 && h.span.class(styles.headTitle).attr('data-part', 'context-sheet-title').children('Context'),
                h.button
                  .attr('type', 'button')
                  .class(classes(styles.iconButton, phoneTargets))
                  .attr('data-part', 'context-sheet-close')
                  .attr('aria-label', 'Close')
                  .ref(SheetCloseButton)
                  .on('click', ContextColumnMessage.OpenedSheet({ open: false }))
                  .children(h.span.class(classes(styles.icon, iconMasks.close)).attr('aria-hidden', 'true')),
              ),
              h.div
                .class(styles.sheetColumn)
                .attr('data-part', 'context-sheet-cards')
                .children(
                  ...cardsView(h, model, {
                    threadId: props.threadId,
                    id: `context-sheet-${props.panel}`,
                    folded: foldedOf(model, props),
                    phone: props.phone,
                    answering: props.answering,
                    pinned: pinned?.id ?? '',
                    single: cards.length === 1,
                  }),
                ),
              // The first card's actions (what the strip named) sit in the sheet's footer: never cut by the first stop.
              !(pinned === undefined || pinned.actions.length === 0) &&
                h.div
                  .class(styles.sheetFooter)
                  .attr('data-part', 'context-sheet-footer')
                  .children(
                    ...pinned.actions.map(action =>
                      actionView(h, pinned, action, { scope: `context-sheet-${props.panel}-footer`, placing: model.placing, phone: true }),
                    ),
                  ),
            ),
        ),
    )
}

const focusSheet = (open: boolean) => HtmlCommand.focus(open ? SheetCloseButton : StripButton, () => ContextColumnMessage.Focused())

const withCards = (model: ContextColumnModel, cards: Cards): ContextColumnModel => ({
  ...model,
  cards,
  loaded: true,
  failure: '',
  order: orderOf(model.order, cards),
})

type Update = Component.Update<ContextColumnModel, ContextColumnMessage, typeof ContextColumnEvents.Type, Props>

/** One read at a time: an ask while one is out marks it stale, and the answer starts the next read. */
const read = ($: Update, model: ContextColumnModel) =>
  model.reading
    ? $.set({ ...model, stale: true })
    : $.set({ ...model, reading: true, stale: false }).run(LoadCards.make({ threadId: $.props.threadId, since: $.props.since }))

const settled = ($: Update, model: ContextColumnModel) => (model.stale ? read($, { ...model, reading: false }) : $.set({ ...model, reading: false }))

export const ContextColumnNoDeps = ContextColumnDef.make({
  init: $ => {
    const empty = {
      cards: [],
      loaded: false,
      reading: false,
      stale: false,
      failure: '',
      order: [],
      now: 0,
      sheet: false,
      sheetTall: false,
      placing: '',
      copied: '',
      answeredInPlace: false,
      peek: '',
    }
    if ($.props.part === 'strip') {
      const known = cardChannels.of($.props.panel).current()
      return $.set(known === null ? empty : withCards(empty, known))
    }
    return $.set(empty)
  },
  subscriptions: $ => {
    const timed = $.model.cards.some(card => card.rows.some(row => row.since !== null))
    return [
      // The first read, and again once the viewer's last read arrives (`threads.seen`): what each card counts as new.
      $.props.part === 'column'
        ? Subscription.make('read', [$.props.threadId, $.props.since] as const, () => Stream.make(ContextColumnMessage.Refresh()))
        : false,
      $.props.part === 'column' ? Subscription.make('changes', $.props.threadId, changes) : false,
      $.props.part === 'column' ? Subscription.make('every', every30s) : false,
      $.props.part === 'column'
        ? Subscription.make('answering', $.props.answering, answering => Stream.make(ContextColumnMessage.AnsweringChanged({ answering })))
        : false,
      $.props.part === 'strip'
        ? Subscription.make(
            'cards',
            cardChannels.of($.props.panel).changes.pipe(
              Stream.filter(cards => cards !== null),
              Stream.map(cards => ContextColumnMessage.Received({ cards })),
            ),
          )
        : false,
      timed ? Subscription.make('tick', ticks) : false,
      // The places menu closes itself on Escape (the kit's menu); this one is the sheet's.
      $.model.sheet || $.model.peek !== '' ? Subscription.make('escape', escapes) : false,
    ]
  },
  update: {
    Loaded: ($, { threadId, cards }) => {
      // An answer for the thread the column showed before: the current one is read now.
      if (threadId !== $.props.threadId) return settled($, { ...$.model, stale: true })
      cardChannels.of($.props.panel).publish(cards)
      return settled($, withCards($.model, cards))
    },
    LoadFailed: ($, { threadId, message }) => settled($, { ...$.model, stale: $.model.stale || threadId !== $.props.threadId, failure: message }),
    PressedRetry: $ => read($, { ...$.model, failure: '' }),
    Received: ($, { cards }) => $.set(withCards($.model, cards)),
    Refresh: $ => read($, $.model),
    // Codex-ask12: the card stopped answering in place because the question was answered; the folded card still held
    // "1 waiting" from its last read until the next tool call or the 30 s tick.
    AnsweringChanged: ($, { answering }) => {
      if (answering) return $.evolve({ answeredInPlace: true })
      if (!$.model.answeredInPlace) return $.evolve({})
      return read($, { ...$.model, answeredInPlace: false })
    },
    Ticked: ($, { now }) => $.evolve({ now }),
    PressedToggle: ($, { open }) => $.emit(ContextColumnEvents.Ran({ command: 'context.toggle', input: { open } })),
    PressedFold: ($, { card, folded }) => $.emit(ContextColumnEvents.Ran({ command: 'context.fold', input: { card, folded } })),
    // A row's or an action's command: the sheet makes way for what it opens.
    PressedRow: ($, { command, input, intent }) => {
      const mapped = Link.command({ command: commandName(command), input }, intent ?? 'current')
      return $.evolve({ sheet: false, placing: '' }).emit(ContextColumnEvents.Ran(mapped))
    },
    PickedPlace: ($, { command, input }) => $.evolve({ sheet: false, placing: '' }).emit(ContextColumnEvents.Ran({ command: commandName(command), input })),
    PressedPlace: ($, { action }) => $.evolve({ placing: action }),
    PressedCopy: ($, { label, text }) => $.run(CopyFact.make({ label, text })),
    Copied: ($, { label, copied }) => $.evolve({ copied: copied ? label : '' }),
    OpenedSheet: ($, { open }) => $.evolve({ sheet: open, sheetTall: false }).run(focusSheet(open)),
    ToggledSheet: $ => $.evolve({ sheetTall: !$.model.sheetTall }),
    PressedKey: $ => {
      if ($.model.peek !== '') return $.evolve({ peek: '' })
      return $.model.placing !== '' ? $.evolve({ placing: '' }) : $.evolve({ sheet: false }).run(focusSheet(false))
    },
    Peeked: ($, { card }) => $.evolve({ peek: card }),
    // Pinned open on the card pressed: unfolded, then the column shown.
    PressedStripIcon: ($, { card }) =>
      $.evolve({ peek: '' })
        .emit(ContextColumnEvents.Ran({ command: 'context.fold', input: { card, folded: false } }))
        .emit(ContextColumnEvents.Ran({ command: 'context.toggle', input: { open: true } })),
    Resized: ($, { width }) => $.emit(ContextColumnEvents.Ran({ command: 'context.width', input: { width } })),
    Focused: $ => $,
  },
  view: (h, model) => (h.props.part === 'strip' ? stripView(h, model, h.props) : columnView(h, model, h.props)),
})

/** The context column on Effect UI: its reads go through the page's connection, provided by the panel at mount. */
export const ContextColumn = ContextColumnNoDeps.pipe(Component.provide(LoadCards.layer))
