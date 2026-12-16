import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { messagesWatch } from '@notrecode/threads/contracts'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, inlineError, phoneTargets, truncate } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { providerIcon } from '@notrecode/web-plugin/provider-icon'
import { Clock, Effect, Schema, Stream } from 'effect'
import { delegationRunning, TurnChild } from '../contracts.ts'
import { SubagentLabels } from './subagent-labels.ts'

/**
 * A working thread's subagents under its row in the thread list (`thread.row.children`), as dshfiles lists them under an
 * active thread (owner 2026-12-11): one line each, a glyph by state, the name, the model's mark and name; the running
 * ones first, each newest first, one page shown, "Show N more" for the next page, "Show all N running" for every active
 * one at once, and "Show less" to fold back to the first page. A delegated child opens its own thread; a CLI subagent
 * (Claude Code's own `Agent` call) opens the parent thread, where its call is a row.
 *
 * It reads `delegation.running` for its row only while the thread works (`working` param), again whenever the thread
 * gains a message and every 2 s while a child runs; an idle row draws nothing and reads nothing.
 */

/** How many children one page of a row's list shows. */
const pageSize = 3

export const RowSubagentsMessage = UiSchema.TaggedEnum({
  Loaded: { threadId: Schema.String, working: Schema.Boolean, rows: Schema.Array(TurnChild), now: Schema.Number },
  Tick: { now: Schema.Number },
  Failed: { message: Schema.String },
  Refresh: {},
  /** One more page of children, or the first page again. */
  More: {},
  Less: {},
  /** Every running child, leaving the settled ones on their pages. */
  Active: {},
  Pressed: { id: Schema.String },
})

export class LoadRowSubagents extends Command.Service<LoadRowSubagents>()('row-subagents/Load', { args: {}, success: RowSubagentsMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const params = yield* IslandParams

      const threadId = params.threadId ?? ''
      // A thread whose own turn is idle while its subagents work still lists them (owner 2026-12-14).
      const working = params['working'] === 'true' || Number(params['subagents'] ?? '0') > 0
      return () =>
        Effect.flatMap(Clock.currentTimeMillis, now =>
          threadId === '' || !working
            ? Effect.succeed(RowSubagentsMessage.Loaded({ threadId, working, rows: [], now }))
            : client.invoke(delegationRunning, { threads: [threadId] }).pipe(
                Effect.match({
                  onSuccess: answer => RowSubagentsMessage.Loaded({ threadId, working, rows: answer[0]?.children ?? [], now }),
                  onFailure: error => RowSubagentsMessage.Failed({ message: `Its subagents could not be read: ${describeError(error)}` }),
                }),
              ),
        )
    }),
  )
}

/** The thread's own messages: a delegation, a CLI `Agent` call and a child's report each end in one, so the rows read again. */
const watchThread = (threadId: string) =>
  Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(messagesWatch, { thread: threadId, tail: 1 })))).pipe(
    Stream.map(() => RowSubagentsMessage.Refresh()),
    Stream.catchCause(() => Stream.empty),
  )

const polls = Stream.tick('2 seconds').pipe(Stream.map(() => RowSubagentsMessage.Refresh()))
const ticks = Stream.tick('1 second').pipe(Stream.mapEffect(() => Effect.map(Clock.currentTimeMillis, now => RowSubagentsMessage.Tick({ now }))))

/** Running first, newest first: the rows a person checks on sit at the top, and a page is the N most recent. */
const ordered = (rows: ReadonlyArray<TurnChild>) =>
  rows.toSorted((a, b) => Number(b.state === 'running') - Number(a.state === 'running') || b.startedAt - a.startedAt)

const styles = {
  list: css.class({ display: 'flex', flexDirection: 'column', margin: 0, padding: 0, paddingLeft: 4, listStyle: 'none' }),
  row: css.class({
    display: 'grid',
    gridTemplateColumns: '14px minmax(0, 1fr)',
    columnGap: 1,
    alignItems: 'center',
    width: '100%',
    paddingBlock: 0.5,
    paddingInline: 1,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
  }),
  glyph: css.class({ gridRow: 'span 2', alignSelf: 'start', marginTop: 0.5, width: '12px', height: '12px' }),
  // A still accent dot while the subagent runs (owner 2026-12-16: no spinner anywhere).
  running: css.class({
    gridRow: 'span 2',
    alignSelf: 'start',
    justifySelf: 'center',
    marginTop: 0.5,
    width: '7px',
    height: '7px',
    borderRadius: 'full',
    backgroundColor: 'accent',
  }),
  done: css.class({ color: 'success-ink' }),
  failed: css.class({ color: 'danger-ink' }),
  model: css.class({ display: 'flex', alignItems: 'center', gap: 0.5, minWidth: 0, color: 'fg-muted', fontSize: 'xs' }),
  time: css.class({ flex: 'none', marginLeft: 'auto', fontVariantNumeric: 'tabular-nums' }),
  more: css.class({
    alignSelf: 'flex-start',
    marginLeft: 1,
    paddingBlock: 0.25,
    paddingInline: 1,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'xs',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
  }),
}

const glyphOf = <M>(h: Html.H<M>, row: TurnChild) => {
  if (row.state === 'running') return h.span.class(styles.running).attr('aria-hidden', 'true')
  return h.span
    .class(classes(styles.glyph, row.state === 'failed' ? styles.failed : styles.done))
    .attr('aria-hidden', 'true')
    .children(row.state === 'failed' ? '×' : '✓')
}

const Model = Schema.Struct({
  threadId: Schema.String,
  /** A turn of the thread works now: only then the rows read and refresh. */
  working: Schema.Boolean,
  rows: Schema.Array(TurnChild),
  /** How many rows the list shows: one page at first, more with `More`, every running one with `Active`. */
  shown: Schema.Number,
  error: Schema.String,
  /** The clock a running row's duration counts to, ticking each second while one runs. */
  now: Schema.Number,
})

const Def = Html.component({ name: 'RowSubagents', model: Model, message: RowSubagentsMessage, events: IslandEvents })

export const RowSubagentsNoDeps = Def.make({
  init: $ => $.set({ threadId: '', working: false, rows: [], shown: pageSize, error: '', now: 0 }).run(LoadRowSubagents.make()),
  update: {
    Loaded: ($, { threadId, working, rows, now }) => $.evolve({ threadId, working, rows: [...rows], error: '', now }),
    Failed: ($, { message }) => $.evolve({ error: message }),
    Refresh: $ => $.run(LoadRowSubagents.make()),
    More: $ => $.evolve({ shown: $.model.shown + pageSize }),
    Less: $ => $.evolve({ shown: pageSize }),
    Active: $ => $.evolve({ shown: ordered($.model.rows).filter(row => row.state === 'running').length }),
    Tick: ($, { now }) => $.evolve({ now }),
    Pressed: ($, { id }) => {
      const row = $.model.rows.find(each => each.id === id)
      if (row === undefined) return $.evolve({})
      // Its own thread in a tab, or the one already open on it (owner 2026-12-14: as any other thread); a row with no thread
      // of its own opens the parent thread.
      const panel = SubagentLabels.panelOf(row) ?? { kind: 'thread', params: { threadId: $.model.threadId } }
      return $.emit(IslandEvents.OpenPanel(panel))
    },
  },
  subscriptions: ({ model }) => [
    // A row mounted idle learned of a subagent a minute late, once the list drew it again (owner 2026-12-14): the list now
    // mounts it again as soon as the thread works or has a subagent, and it then follows every message of the thread.
    model.working && model.threadId !== '' ? Subscription.make('thread', model.threadId, watchThread) : false,
    model.rows.some(row => row.state === 'running') ? Subscription.make('poll', polls) : false,
    model.rows.some(row => row.state === 'running') ? Subscription.make('tick', ticks) : false,
  ],
  view: (h, model) => {
    if (model.rows.length === 0 && model.error === '') return h.div.attr('data-row-subagents', '0').attr('hidden', '')
    const rows = ordered(model.rows)
    const shown = rows.slice(0, model.shown)
    const running = rows.filter(row => row.state === 'running').length
    const hidden = rows.length - shown.length
    const hiddenRunning = running - shown.filter(row => row.state === 'running').length
    const pager = (kind: string, label: string, message: typeof RowSubagentsMessage.Type) =>
      h.button.attr('type', 'button').class(classes(styles.more, phoneTargets)).attr('data-row-subagents-toggle', kind).on('click', message).children(label)
    return h.div.attr('data-row-subagents', String(rows.length)).children(
      h.ul
        .class(styles.list)
        .attr('aria-label', TextKit.plural({ count: rows.length, one: 'subagent' }))
        .children(
          ...shown.map(row =>
            h.li.key(row.id).children(
              h.button
                .attr('type', 'button')
                .class(classes(styles.row, phoneTargets))
                .attr('data-row-subagent', row.id)
                .attr('data-state', row.state)
                .attr(
                  'aria-label',
                  `${row.name}, ${row.state}${row.model === null ? '' : `, ${SubagentLabels.shortModel(row.model)}`}, ${SubagentLabels.elapsed(row, model.now)}: open it in a tab`,
                )
                .on('click', RowSubagentsMessage.Pressed({ id: row.id }))
                .children(
                  glyphOf(h, row),
                  h.span.class(truncate).children(row.name),
                  h.span
                    .class(styles.model)
                    .children(
                      row.model !== null && providerIcon(h, { agent: '', provider: '', model: row.model }),
                      row.model !== null && h.span.class(truncate).attr('data-part', 'model').children(SubagentLabels.shortModel(row.model)),
                      h.span.class(styles.time).attr('data-part', 'duration').children(SubagentLabels.elapsed(row, model.now)),
                    ),
                ),
            ),
          ),
        ),
      ...(hidden > 0 ? [pager('more', `Show ${String(Math.min(pageSize, hidden))} more`, RowSubagentsMessage.More())] : []),
      ...(hiddenRunning > 0 ? [pager('active', `Show all ${String(running)} running`, RowSubagentsMessage.Active())] : []),
      ...(model.shown > pageSize ? [pager('less', 'Show less', RowSubagentsMessage.Less())] : []),
      model.error !== '' && h.p.class(inlineError).attr('role', 'alert').children(model.error),
    )
  },
})

/** The rows on Effect UI: their reads take this instance's thread (`local`). */
export const RowSubagents = RowSubagentsNoDeps.pipe(Component.provide([LoadRowSubagents.layer], { local: true }))

export default { component: RowSubagents, events: IslandEvents } satisfies IslandModule
