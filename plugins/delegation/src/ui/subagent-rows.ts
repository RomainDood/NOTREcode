import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { TextKit, wallSeconds } from '@notrecode/runtime-contracts/text'
import { RunStates, runsGet } from '@notrecode/runs/contracts'
import { messagesWatch } from '@notrecode/threads/contracts'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, inlineError, phoneTargets } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { stackCard, stackIcons, stackRow } from '@notrecode/web-plugin/stack-card'
import { Clock, Effect, Queue, Schema, Stream } from 'effect'
import { delegationActivity, delegationThreadSubagents, delegationTurnChildren, ThreadSubagent } from '../contracts.ts'
import { SubagentList } from './subagent-list.ts'

/**
 * The composer stack's word on the thread's working subagents (owner round 6, r6-img4/5, folded to a link in the
 * subagents round 3, onto the Working line in round 4, a plain link with no count of its own in round 7): "3 subagents ↗". Each child's task, state, outcome,
 * time and Stop live in the list of the turn that delegated it (`turn-subagents.ts`); this only says some still work and
 * jumps to that list (`page.timeline.turn.reveal`), so the stack never repeats the list.
 *
 * Two places, one module. While the delegating turn runs, on the Working row's line (`thread.composer.working`, whose
 * `runId` is that turn): "Working 7s · 3 subagents ↗". Once the turn is over and a child
 * still works, its own line in `thread.composer.dock`, under the processes; a child waiting on a person marks it
 * (`data-dock-approval`), which lifts the stack's height cap. The dock's line says nothing while the delegating turn
 * still runs (`runs.get`): the Working line says it.
 *
 * Its counts are `delegation.turnChildren` for the turn (on the dock, the newest working child's turn from
 * `delegation.activity`), read when it mounts, whenever the coordinator's thread gains a message and every 2 s while one
 * works.
 */

/**
 * What the line says: the turn, how many subagents it started and how many still work. `covered`: the dock's line while
 * that turn still runs, which the Working line already says.
 */
const Link = Schema.Struct({
  runId: Schema.NullOr(Schema.String),
  total: Schema.Number,
  running: Schema.Number,
  waiting: Schema.Boolean,
  covered: Schema.Boolean,
})
type Link = typeof Link.Type

const none: Link = { runId: null, total: 0, running: 0, waiting: false, covered: false }

export const SubagentRowsMessage = UiSchema.TaggedEnum({
  /** `inline`: drawn on the Working line of the turn it counts, not as the dock's own line. */
  Loaded: {
    threadId: Schema.String,
    link: Link,
    inline: Schema.Boolean,
    rows: Schema.Array(ThreadSubagent),
    finished: Schema.Number,
    now: Schema.Number,
  },
  Failed: { message: Schema.String },
  Refresh: {},
  Ticked: { now: Schema.Number },
  /** The line pressed: on the Working line the turn's list scrolls into view; the dock's line expands in place. */
  Pressed: {},
  /** The expanded list's Show more. */
  ShownMore: {},
  /** A subagent's ↗: its thread in a tab. */
  OpenedThread: { threadId: Schema.String },
  /** A CLI subagent's ↗: the call that started it, revealed in the thread. */
  RevealedCall: { callId: Schema.String },
  /** The turn's list came into the timeline's view, or left it: the line hides while the list says it all. */
  ListSeen: { shown: Schema.Boolean },
})

export class LoadSubagentRows extends Command.Service<LoadSubagentRows>()('subagent-rows/Load', { args: {}, success: SubagentRowsMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const params = yield* IslandParams

      const threadId = params.threadId ?? ''
      // On the Working line: the running turn the slot names.
      const turn = params['runId'] ?? ''
      const counted = (runId: string, waiting: boolean, covered: boolean) =>
        client
          .invoke(delegationTurnChildren, { threadId, runId })
          .pipe(
            Effect.map(children => ({ runId, total: children.length, running: children.filter(child => child.state === 'running').length, waiting, covered })),
          )
      const stillRuns = (runId: string) =>
        client.invoke(runsGet, { runId }).pipe(
          Effect.map(run => !RunStates.isResting(run.state)),
          Effect.orElseSucceed(() => false),
        )
      const docked = Effect.gen(function* () {
        const working = yield* client.invoke(delegationActivity, { threadId })
        if (working.length === 0) return none
        const newest = working.toSorted((a, b) => b.startedAt - a.startedAt)[0]
        const runId = newest?.parentRunId ?? null
        const waiting = working.some(child => child.state === 'waitingApproval')
        if (runId === null) return { runId, total: working.length, running: working.length, waiting, covered: false }
        return yield* counted(runId, waiting, yield* stillRuns(runId))
      })
      const read = turn === '' ? docked : counted(turn, false, false)
      const listed = (threadId: string) =>
        client.invoke(delegationThreadSubagents, { threadId }).pipe(
          Effect.map(answer => ({ rows: answer.rows, finished: answer.finished })),
          Effect.orElseSucceed((): ListedSubagents => ({ rows: [], finished: 0 })),
        )
      const load = Effect.gen(function* () {
        const link = yield* read
        const list = yield* listed(threadId)
        const now = yield* Clock.currentTimeMillis

        return { link, ...list, now }
      })
      return () =>
        threadId === ''
          ? Effect.succeed(SubagentRowsMessage.Loaded({ threadId, link: none, inline: turn !== '', rows: [], finished: 0, now: 0 }))
          : load.pipe(
              Effect.match({
                onSuccess: ({ link, rows, finished, now }) => SubagentRowsMessage.Loaded({ threadId, link, inline: turn !== '', rows, finished, now }),
                onFailure: error => SubagentRowsMessage.Failed({ message: `The thread's subagents could not be read: ${describeError(error)}` }),
              }),
            )
    }),
  )
}

/** The coordinator's own messages: a delegation and a child's report each end in one, so the line reads again. */
const watchThread = (threadId: string) =>
  Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(messagesWatch, { thread: threadId, tail: 1 })))).pipe(
    Stream.map(() => SubagentRowsMessage.Refresh()),
    Stream.catchCause(() => Stream.empty),
  )

/**
 * Whether the list of turn `runId` (`[data-turn-subagents-run]`, drawn by `turn-subagents.ts` in the timeline) is on
 * screen: an observer on every list of that turn, looked for again whenever the page's nodes change, as the timeline
 * draws, swaps or drops it. Until the first answer the line waits, so it never flashes on above a list already in view; a page with no observer
 * (a test's DOM) answers "not in view" at once.
 */
const listInView = (runId: string) =>
  Stream.callback<boolean>(queue =>
    Effect.gen(function* () {
      if (typeof IntersectionObserver === 'undefined' || typeof document === 'undefined' || typeof CSS === 'undefined') return Queue.offerUnsafe(queue, false)
      const shown = new Set<Element>()
      const watched = new Set<Element>()
      const report = () => Queue.offerUnsafe(queue, shown.size > 0)
      const observer = yield* Effect.acquireRelease(
        Effect.sync(
          () =>
            new IntersectionObserver(entries => {
              for (const entry of entries) {
                if (entry.isIntersecting) shown.add(entry.target)
                else shown.delete(entry.target)
              }
              report()
            }),
        ),
        each => Effect.sync(() => each.disconnect()),
      )
      const scan = () => {
        for (const node of watched) {
          if (node.isConnected) continue
          observer.unobserve(node)
          watched.delete(node)
          if (shown.delete(node)) report()
        }
        for (const node of document.querySelectorAll(`[data-turn-subagents-run="${CSS.escape(runId)}"]`)) {
          if (watched.has(node)) continue
          watched.add(node)
          observer.observe(node)
        }
        // No list drawn: not in view. A drawn one answers through the observer, which reports each node it starts on.
        if (watched.size === 0) report()
      }
      scan()
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const mutations = new MutationObserver(scan)
          mutations.observe(document.body, { childList: true, subtree: true })
          return mutations
        }),
        mutations => Effect.sync(() => mutations.disconnect()),
      )
    }).pipe(Effect.andThen(Effect.never)),
  ).pipe(
    Stream.changes,
    Stream.map(shown => SubagentRowsMessage.ListSeen({ shown })),
  )

const polls = Stream.tick('2 seconds').pipe(Stream.map(() => SubagentRowsMessage.Refresh()))
const ticks = wallSeconds.pipe(Stream.map(now => SubagentRowsMessage.Ticked({ now })))

/** How many rows the expanded list shows before "Show more": the active ones and the newest settled ones. */
const recentShown = 5

/** A thread's listed subagents: its rows and how many settled recently, the failed read's fallback shape too. */
type ListedSubagents = Pick<typeof delegationThreadSubagents.output.Type, 'rows' | 'finished'>

/**
 * "3 subagents": a plain way to the turn's list, which alone says which run (subagents round 7: a second running count
 * and spinner competed with it).
 */
export const linkLabel = (link: Link): string => TextKit.plural({ count: link.total, one: 'subagent' })

const styles = {
  link: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    width: '100%',
    minHeight: '36px',
    paddingInline: 1,
    border: 0,
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
    '&[aria-expanded="true"] > [data-part="subagent-chevron"]': { transform: 'rotate(90deg)' },
    phone: { minHeight: '44px' },
  }),
  words: css.class({ flex: 1, minWidth: 0, color: 'fg-muted' }),
  // On the Working line: after its clock, quiet, the words kept on a phone (they are the line's subject).
  inline: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    minHeight: '28px',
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
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    touch: { minHeight: '44px' },
    phone: { minHeight: '44px' },
    // The line's one separator, drawn, not said: its text and its name stay "3 subagents".
    '&::before': { content: '"·"', marginRight: 0.5, color: 'fg-subtle' },
  }),
  icon: css.class({ width: '12px', height: '12px', color: 'fg-subtle', transitionProperty: 'transform', transitionDuration: 'fast' }),
  listBody: css.class({
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
    paddingBlock: 0.25,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
  }),
  showMore: css.class({
    display: 'flex',
    alignItems: 'center',
    alignSelf: 'flex-start',
    minHeight: '28px',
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
    touch: { minHeight: '44px' },
    phone: { minHeight: '44px' },
  }),
}

const Model = Schema.Struct({
  threadId: Schema.String,
  link: Link,
  error: Schema.String,
  inline: Schema.Boolean,
  /** The turn's own list is on screen: it says everything this line would. Null until the page first answered. */
  listShown: Schema.NullOr(Schema.Boolean),
  /** The thread's subagents (active first, then recent settled ones): the dock's expanded list draws them. */
  rows: Schema.Array(ThreadSubagent),
  finished: Schema.Number,
  /** The dock's line expanded its list in place. */
  open: Schema.Boolean,
  /** Show every row, not only the first `recentShown`. */
  shownMore: Schema.Boolean,
  now: Schema.Number,
})

const Def = Html.component({ name: 'SubagentRows', model: Model, message: SubagentRowsMessage, events: IslandEvents })

export const SubagentRowsNoDeps = Def.make({
  init: $ =>
    $.set({ threadId: '', link: none, error: '', inline: false, listShown: null, rows: [], finished: 0, open: false, shownMore: false, now: 0 }).run(
      LoadSubagentRows.make(),
    ),
  update: {
    Loaded: ($, { threadId, link, inline, rows, finished, now }) =>
      $.evolve({
        threadId,
        link,
        inline,
        rows: [...rows],
        finished,
        now,
        error: '',
        listShown: link.runId === $.model.link.runId ? $.model.listShown : null,
      }),
    Failed: ($, { message }) => $.evolve({ error: message }),
    Refresh: $ => $.run(LoadSubagentRows.make()),
    Ticked: ($, { now }) => $.evolve({ now }),
    ShownMore: $ => $.evolve({ shownMore: true }),
    OpenedThread: ($, { threadId }) => $.emit(IslandEvents.OpenPanel({ kind: 'thread', params: { threadId } })),
    RevealedCall: ($, { callId }) => $.emit(IslandEvents.RunCommand({ command: 'timeline.tool.reveal', input: { callId } })),
    ListSeen: ($, { shown }) => $.evolve({ listShown: shown }),
    // On the Working line the turn's list is already in the thread, so the link scrolls to it; the dock's own line has
    // no list in the thread to jump to, so it opens that same list in place (owner 2026-12-16: never a separate page).
    Pressed: $ =>
      $.model.inline && $.model.link.runId !== null
        ? $.emit(IslandEvents.RunCommand({ command: 'timeline.turn.reveal', input: { runId: $.model.link.runId } }))
        : $.evolve({ open: !$.model.open }),
  },
  subscriptions: ({ model }) => {
    const working = model.link.running > 0
    const runId = model.link.runId
    return [
      model.threadId === '' ? false : Subscription.make('thread', model.threadId, watchThread),
      working ? Subscription.make('poll', polls) : false,
      working && runId !== null ? Subscription.make('list', runId, listInView) : false,
      model.open && model.rows.some(row => row.mark === 'running') ? Subscription.make('tick', 'clock', () => ticks) : false,
    ]
  },
  view: (h, model) => {
    const working = model.link.running > 0 && !model.link.covered && (model.link.runId === null || model.listShown === false)
    if (!working && model.error === '') return h.div.attr('data-subagent-rows', '0').attr('hidden', '')
    if (model.inline)
      return h.span
        .attr('data-subagent-rows', String(model.link.running))
        .style({ display: 'contents' })
        .children(
          working &&
            h.button
              .attr('type', 'button')
              .class(styles.inline)
              .attr('data-subagent-link', model.link.runId ?? '')
              .attr('aria-label', `${linkLabel(model.link)}: show them in the thread`)
              .on('click', SubagentRowsMessage.Pressed())
              .children(h.span.children(linkLabel(model.link)), h.span.class(classes(stackIcons.external, styles.icon)).attr('aria-hidden', 'true')),
          model.error !== '' && h.span.class(inlineError).attr('role', 'alert').attr('data-subagent-rows-error', '').children(model.error),
        )
    const visible = model.shownMore ? model.rows : model.rows.slice(0, recentShown)
    const remaining = model.rows.length - visible.length
    const rowPress = (row: ThreadSubagent) =>
      row.threadId !== null
        ? SubagentRowsMessage.OpenedThread({ threadId: row.threadId })
        : row.callId !== null
          ? SubagentRowsMessage.RevealedCall({ callId: row.callId })
          : undefined
    return h.div
      .attr('data-subagent-rows', String(model.link.running))
      .attr('data-subagent-rows-open', model.open ? 'true' : undefined)
      .children(
        working &&
          h.div
            .class(classes(stackCard, stackRow.card))
            .attr('data-dock-approval', model.link.waiting ? '' : undefined)
            .children(
              h.button
                .attr('type', 'button')
                .class(classes(styles.link, phoneTargets))
                .attr('data-subagent-link', model.link.runId ?? '')
                .attr('aria-expanded', model.open ? 'true' : 'false')
                .attr('aria-label', `${linkLabel(model.link)}: ${model.open ? 'fold the list' : 'show them here'}`)
                .on('click', SubagentRowsMessage.Pressed())
                .children(
                  h.span.class(styles.words).children(linkLabel(model.link)),
                  h.span.class(classes(stackIcons.chevron, styles.icon)).attr('data-part', 'subagent-chevron').attr('aria-hidden', 'true'),
                ),
              model.open &&
                h.div
                  .class(styles.listBody)
                  .attr('data-part', 'subagent-inline')
                  .children(
                    visible.length > 0 && SubagentList(h, { rows: visible, now: model.now, onOpen: rowPress, label: 'Subagents of this thread' }),
                    remaining > 0 &&
                      h.button
                        .attr('type', 'button')
                        .class(styles.showMore)
                        .attr('data-part', 'subagent-show-more')
                        .attr('data-remaining', String(remaining))
                        .on('click', SubagentRowsMessage.ShownMore())
                        .children(`Show more`),
                  ),
            ),
        model.error !== '' && h.p.class(inlineError).attr('role', 'alert').attr('data-subagent-rows-error', '').children(model.error),
      )
  },
})

/** The line on Effect UI: its reads take this instance's thread (`local`). */
export const SubagentRows = SubagentRowsNoDeps.pipe(Component.provide([LoadSubagentRows.layer], { local: true }))

export default { component: SubagentRows, events: IslandEvents } satisfies IslandModule
