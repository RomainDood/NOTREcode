import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Menu } from '@notrecode/web-plugin/menu'
import { css } from '@notrecode/design/css'
import { RunState, runsList, runsWatch } from '@notrecode/runs/contracts'
import { runShortId, runStateMarks } from '@notrecode/runs/run-states'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, idText, truncate } from '@notrecode/web-plugin/design'
import { headerChip } from '@notrecode/web-plugin/header-chip'
import { Clock, Effect, Schema, Stream } from 'effect'
import { type KeepAwakeHolder, KeepAwakeStatus, keepAwakeRelease, keepAwakeStatus } from '../contracts.ts'

/**
 * The status-bar chip (`statusbar.items`): `Keeping awake · N` while work holds the OS sleep inhibitor, N the threads
 * and other work holding it (a turn and the wake run of its session are one thread), and nothing at all while nothing
 * holds it. A press opens Amphetamine's menu: one row per thread or piece of work, drawn as the Runs panel draws a run
 * (its state mark, the thread's title else the run's kind else its short id, its age), a press on it opening that
 * thread; then "Let this Mac sleep", which releases the hold now while the work keeps going (`keepAwake.release`).
 *
 * It never polls. One read at mount, one per open, and one per lifecycle event of the runs the page already watches
 * (`runs.watch`), so a machine with nothing in flight draws nothing and costs no timer. Each read joins the holders to
 * the running runs (`runs.list`) for their threads; an open also reads the threads' titles (`threads.list`, an optional
 * peer). An Effect UI island (`apps/web/src/web/effect-ui/island.ts`) reading through the page's own connection.
 */

/** The fields of a running run a row reads: its thread, its kind and its state. */
const HeldRun = Schema.Struct({ runId: Schema.String, kind: Schema.String, threadId: Schema.NullOr(Schema.String), state: RunState })
type HeldRun = typeof HeldRun.Type

const ThreadTitle = Schema.Struct({ id: Schema.String, title: Schema.String })
type ThreadTitle = typeof ThreadTitle.Type
const ThreadTitles = Schema.Struct({ threads: Schema.Array(ThreadTitle) })

export const KeepAwakeChipMessage = UiSchema.TaggedEnum({
  Loaded: { status: KeepAwakeStatus, runs: Schema.Array(HeldRun), titles: Schema.Array(ThreadTitle), now: Schema.Int },
  /** A read this page may not make, or a server that does not serve the plugin: the chip draws nothing. */
  Failed: {},
  /** The kit's menu asked to open (a press on the chip) or to close (the chip again, a press outside, Escape). */
  Opened: {},
  Closed: {},
  /** A row or the release was picked. */
  Picked: { value: Schema.String },
  /** An event of a run the page watches, or a release that answered: the holders are read again. */
  Refreshed: {},
})

/** The work a holder belongs to holds a run: `runs.drive` names it as its subject. */
const runOf = (holder: KeepAwakeHolder): string | null => (holder.operation === 'runs.drive' ? holder.subject : null)

const noTitles: ReadonlyArray<ThreadTitle> = []
const noRuns: ReadonlyArray<HeldRun> = []

/**
 * `keepAwake.status`, joined to the running runs for the threads their holders drive, and to the threads' titles when
 * the menu is open. The runs and the titles are best effort: without them a row is named by its run's id.
 */
export class LoadStatus extends Command.Service<LoadStatus>()('keep-awake-chip/LoadStatus', {
  args: { withTitles: Schema.Boolean },
  success: KeepAwakeChipMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      const runs = client.invoke(runsList, { states: ['running'], limit: 200 }).pipe(
        Effect.map(rows => rows.map(row => ({ runId: row.runId, kind: row.kind, threadId: row.threadId, state: row.state }))),
        Effect.orElseSucceed(() => noRuns),
      )
      const titles = client.invokeById('threads.list', { limit: 200, includeArchived: true }).pipe(
        Effect.flatMap(value => Schema.decodeUnknownEffect(ThreadTitles)(value)),
        Effect.map(page => page.threads.map(thread => ({ id: thread.id, title: thread.title }))),
        Effect.orElseSucceed(() => noTitles),
      )
      return ({ withTitles }: { readonly withTitles: boolean }) =>
        Effect.gen(function* () {
          const status = yield* client.invoke(keepAwakeStatus, {})
          const held = status.holders.some(holder => runOf(holder) !== null) ? yield* runs : noRuns
          const named = withTitles && held.some(run => run.threadId !== null) ? yield* titles : noTitles
          const now = yield* Clock.currentTimeMillis

          return KeepAwakeChipMessage.Loaded({ status, runs: [...held], titles: [...named], now })
          // A status bar reports no errors: a read nobody may make is a chip that is not there (the Portals chip's rule).
        }).pipe(Effect.orElseSucceed(() => KeepAwakeChipMessage.Failed()))
    }),
  )
}

/** `keepAwake.release`: the machine may sleep now; the chip reads the holders again either way. */
export class Release extends Command.Service<Release>()('keep-awake-chip/Release', {
  args: {},
  success: KeepAwakeChipMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () => client.invoke(keepAwakeRelease, {}).pipe(Effect.ignore, Effect.as(KeepAwakeChipMessage.Refreshed()))
    }),
  )
}

const styles = {
  // DSH's quiet status segment: 20 px, a hover fill only; the status row gives a finger its 44 px target.
  chip: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    boxSizing: 'border-box',
    height: '20px',
    paddingInline: 0.5,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    fontFamily: 'sans',
    fontSize: 'xs',
    lineHeight: 'snug',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    _hover: { color: 'fg', backgroundColor: 'bg-hover' },
  }),
  wrap: css.class({ display: 'inline-flex', alignItems: 'center' }),
  glyph: css.class({ flex: 'none', width: '16px', textAlign: 'center', fontSize: 'sm', lineHeight: 'tight' }),
  label: css.class({ flex: '1 1 auto', minWidth: 0 }),
  age: css.class({ flex: 'none', marginLeft: 'auto', paddingLeft: 1, color: 'fg-subtle', fontVariantNumeric: 'tabular-nums' }),
}

const KeepAwakeChipModel = Schema.Struct({
  /** What the last read answered; `null` before the first one and after a read this page may not make. */
  status: Schema.NullOr(KeepAwakeStatus),
  runs: Schema.Array(HeldRun),
  titles: Schema.Array(ThreadTitle),
  /** When the last read answered: the ages are measured from it. */
  now: Schema.Int,
  open: Schema.Boolean,
})
type KeepAwakeChipModel = typeof KeepAwakeChipModel.Type

/** One row of the menu: a thread, a run with no thread, or other work (a fleet command). */
interface HoldRow {
  readonly key: string
  readonly threadId: string | null
  readonly runId: string | null
  readonly state: RunState
  readonly label: string
  /** The label is the run's short id: drawn in the mono face, the whole id in its tip. */
  readonly mono: boolean
  readonly since: number
}

/** The row value of the release, which a holder's key never is. */
const releaseValue = 'keep-awake:release'

/** A holder as a row: the thread's title, else the run's kind, else its short id; other work by its operation and subject. */
const rowOf = (model: KeepAwakeChipModel, holder: KeepAwakeHolder): HoldRow => {
  const runId = runOf(holder)
  const base = { key: holder.key, threadId: null, runId, state: 'running' as const, mono: false, since: holder.since }
  if (runId === null) return { ...base, label: holder.subject === null ? holder.label : `${holder.operation} · ${holder.subject}` }
  const run = model.runs.find(candidate => candidate.runId === runId)
  if (run === undefined) return { ...base, label: runShortId(runId), mono: true }
  const title = model.titles.find(thread => thread.id === run.threadId)?.title ?? ''
  return { ...base, threadId: run.threadId, state: run.state, label: title === '' ? run.kind : title }
}

/** One row per thread (its oldest holder: a turn and its session's wake run are one thread), then the other work. */
const rowsOf = (model: KeepAwakeChipModel): ReadonlyArray<HoldRow> =>
  (model.status?.holders ?? [])
    .map(holder => rowOf(model, holder))
    .filter((row, index, rows) => row.threadId === null || rows.findIndex(other => other.threadId === row.threadId) === index)

/** Where a row leads: its thread, else the Runs panel on its run, else the Runs panel. */
const panelOf = (row: HoldRow) =>
  row.threadId !== null
    ? IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: row.threadId } })
    : IslandEvents.OpenPanel({ kind: 'runs', params: row.runId === null ? {} : { runId: row.runId } })

const KeepAwakeChipDef = Html.component({ name: 'KeepAwakeChip', model: KeepAwakeChipModel, message: KeepAwakeChipMessage, events: IslandEvents })

export const KeepAwakeChipNoDeps = KeepAwakeChipDef.make({
  // One read at mount: the chip never has another source and never starts a timer.
  init: $ => $.set({ status: null, runs: [], titles: [], now: 0, open: false }).run(LoadStatus.make({ withTitles: false })),
  update: {
    Loaded: ($, { status, runs, titles, now }) => $.evolve({ status, runs, titles, now }),
    Failed: $ => $.evolve({ status: null, open: false }),
    Opened: $ => $.evolve({ open: true }).run(LoadStatus.make({ withTitles: true })),
    Closed: $ => $.evolve({ open: false }),
    Picked: ($, { value }) => {
      const closed = $.evolve({ open: false })
      if (value === releaseValue) return closed.run(Release.make())
      const row = rowsOf($.model).find(candidate => candidate.key === value)
      return row === undefined ? closed : closed.emit(panelOf(row))
    },
    // The titles are read when the menu opens and whenever its rows have none yet: a lifecycle refresh keeps the ones it has.
    Refreshed: $ => $.run(LoadStatus.make({ withTitles: $.model.open && $.model.titles.length === 0 })),
  },
  subscriptions: () => [
    // The runs the page already watches: their lifecycle events are exactly when a hold starts or ends.
    Subscription.make(
      'runs',
      // A kernel without the runs plugin (a plugin-only generation) serves none: the chip stays silent instead of failing.
      Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(runsWatch, { fromNow: true })))).pipe(
        Stream.filter(watched => watched.event._tag === 'Lifecycle'),
        Stream.map(() => KeepAwakeChipMessage.Refreshed()),
        Stream.catchCause(() => Stream.empty),
      ),
    ),
  ],
  view: (h, model) => {
    const rows = rowsOf(model)
    // Idle: nothing is held, so the status bar carries no pill (and the menu, if open, goes with it).
    if (model.status === null || rows.length === 0) return h.span([])
    const count = rows.length
    const sleep = model.status.inhibitor === 'caffeinate' ? 'Let this Mac sleep' : 'Let this machine sleep'
    // The kit's Menu, the page's one menu contract (golden rule 15): arrows and Enter pick a row, a press outside or
    // Escape closes it, and the focus goes back to the chip.
    return h.div.class(styles.wrap).children(
      Menu(h, {
        key: 'keep-awake',
        props: {
          open: model.open,
          id: 'keep-awake-popover',
          items: [...rows.map(row => ({ value: row.key, label: row.label })), { value: releaseValue, label: sleep }],
          side: 'top',
          align: 'start',
          sideOffset: 4,
          collisionPadding: 8,
        },
        onEmit: {
          Picked: ({ value }) => KeepAwakeChipMessage.Picked({ value }),
          Highlighted: () => undefined,
          RequestedQuery: () => undefined,
          Settled: () => undefined,
          RequestedOpen: () => KeepAwakeChipMessage.Opened(),
          RequestedClose: () => KeepAwakeChipMessage.Closed(),
        },
        view: menu =>
          h.span.class(styles.wrap).children(
            menu
              .trigger({ element: h.button })
              .attr('type', 'button')
              .attr('id', 'keep-awake-chip')
              .attr('data-keep-awake', 'chip')
              .attr(
                'aria-label',
                `Keeping this machine awake: ${count === 1 ? 'one piece of work is' : `${count} pieces of work are`} holding it. Open to see what.`,
              )
              .class(styles.chip)
              .children(`Keeping awake · ${count}`),
            menu.positioner(h.div.class(headerChip.positioner)).children(
              menu
                .popup(h.div.class(headerChip.popup))
                .attr('data-keep-awake', 'popover')
                .attr('aria-label', 'Keeping this machine awake')
                .children(
                  ...rows.map(row => {
                    const mark = runStateMarks[row.state]
                    const label = h.span.class(classes(styles.label, truncate, row.mono && idText)).children(row.label)
                    return menu
                      .item({ element: h.div, value: row.key })
                      .key(row.key)
                      .attr('data-keep-awake-holder', row.key)
                      .class(headerChip.entry)
                      .children(
                        h.span
                          .attr('aria-hidden', 'true')
                          .attr('data-keep-awake-state', row.state)
                          .class(classes(styles.glyph, mark.tone))
                          .children(mark.glyph),
                        row.runId === null ? label : label.attr('data-tip', row.runId),
                        h.span
                          .class(styles.age)
                          .attr('data-tip', TextKit.timestamp({ at: row.since }))
                          .children(TextKit.age({ now: model.now, at: row.since, style: 'row' })),
                      )
                  }),
                  h.div.attr('role', 'separator').class(headerChip.separator),
                  menu.item({ element: h.div, value: releaseValue }).attr('data-keep-awake', 'release').class(headerChip.entry).children(sleep),
                ),
            ),
          ),
      }),
    )
  },
})

/** What the chip tells the shell: the one upward event an island has (`effect-ui/island.ts`). */
export const KeepAwakeChipEvents = IslandEvents

/** The chip on Effect UI: its reads and its release go through the page's connection. */
export const KeepAwakeChip = KeepAwakeChipNoDeps.pipe(Component.provide([LoadStatus.layer, Release.layer]))

export default { component: KeepAwakeChip, events: KeepAwakeChipEvents } satisfies IslandModule
