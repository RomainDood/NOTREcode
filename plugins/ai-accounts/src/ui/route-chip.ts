import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html, HtmlSubscription } from '@effect/ui/html'
import { Menu } from '@notrecode/web-plugin/menu'
import { usageThreadRoutes } from '@notrecode/observability/usage'
import { messagesWatch, threadsModel } from '@notrecode/threads/contracts'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { describeError } from '@notrecode/web-plugin/errors'
import { headerChip } from '@notrecode/web-plugin/header-chip'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { providerIcon } from '@notrecode/web-plugin/provider-icon'
import { css } from '@notrecode/design/css'
import { Effect, Option, Schema, Stream } from 'effect'
import { accountsList, accountsThread } from '../contracts.ts'
import { TextKit } from '@notrecode/runtime-contracts/text'

/**
 * The thread header names the account, the model and the reasoning effort the thread runs on (owner rounds 8 and 11):
 * the model `threads.model` says the last answer ran on, and the account `accounts.thread` says its turns were last
 * routed to. Nothing before the first answer. It reads again when an answer lands, never on a timer.
 *
 * A press lists every account, model and effort the thread used (`usage.threadRoutes`), the one in use first, each with
 * its first and last call and its turns; a row opens the AI accounts panel on its account. The list is a menu on a wide
 * screen (Linear's and VS Code's header pickers: keyboard rows, Escape and an outside press close it) and a sheet from
 * the bottom edge on a phone, where the header keeps only the provider's mark.
 */

const Route = Schema.Struct({
  model: Schema.String,
  provider: Schema.String,
  effort: Schema.NullOr(Schema.String),
  account: Schema.NullOr(Schema.String),
  /** The routed account's id: a press opens the AI accounts panel on it (owner round 9). */
  accountId: Schema.NullOr(Schema.String),
  /** Other models the thread ran on before this one (`threads.model`'s history): the chip's "+N" (owner round 38). */
  others: Schema.Number,
})

/** One row of the list: a route the thread ran on, with the account's name resolved. */
const RouteRow = Schema.Struct({
  accountId: Schema.NullOr(Schema.String),
  account: Schema.NullOr(Schema.String),
  provider: Schema.String,
  model: Schema.String,
  effort: Schema.NullOr(Schema.String),
  firstAt: Schema.Number,
  lastAt: Schema.Number,
  turns: Schema.NullOr(Schema.Number),
  calls: Schema.Number,
  /** The turns it ran, as runs of consecutive turn numbers: "Turns 1–12". */
  turnRanges: Schema.Array(Schema.Struct({ from: Schema.Number, to: Schema.Number })),
})
type RouteRow = typeof RouteRow.Type

export const Message = UiSchema.TaggedEnum({
  Loaded: { thread: Schema.String, route: Schema.NullOr(Route) },
  Refreshed: {},
  Toggled: { open: Schema.Boolean },
  SheetToggled: { open: Schema.Boolean },
  RoutesLoaded: { rows: Schema.Array(RouteRow) },
  RoutesFailed: { message: Schema.String },
  Picked: { index: Schema.Number },
  /** The list's last row: the composer's model picker, where the thread can still switch. */
  PickedModel: {},
})

const accountNames = (client: KernelClient['Service']) =>
  client.invoke(accountsList, {}).pipe(
    Effect.map(views => new Map(views.map(view => [view.account.id, view.account.displayName] as const))),
    Effect.orElseSucceed(() => new Map<string, string>()),
  )

/** What `config.get` answers for `agent-loop.modelRoute`, read by id: the setting is the agent loop's, not this plugin's. */
const decodeRouteSetting = Schema.decodeUnknownOption(
  Schema.Struct({
    settings: Schema.Array(
      Schema.Struct({ value: Schema.Struct({ model: Schema.String, account: Schema.NullOr(Schema.String), effort: Schema.NullOr(Schema.String) }) }),
    ),
  }),
)

export class Load extends Command.Service<Load>()('ai-accounts-route/Load', { args: {}, success: Message, mode: 'switch' }) {
  /**
   * The route a thread with no answer on record runs on (its first turn, qs-2026-12-11b E): its effective
   * `agent-loop.modelRoute`, the thread's pick or the installation's default, with its account named. `null` when none.
   */
  static readonly routedOf = (input: {
    readonly answer: typeof Schema.Json.Type
    readonly accounts: ReadonlyArray<{ readonly account: { readonly id: string; readonly displayName: string } }>
  }): typeof Route.Type | null => {
    const route = Option.getOrUndefined(decodeRouteSetting(input.answer))?.settings[0]?.value
    if (route === undefined) return null
    const account = input.accounts.find(view => view.account.id === route.account)?.account
    return {
      model: route.model,
      provider: route.model.split('/')[0] ?? '',
      effort: route.effort,
      account: account?.displayName ?? route.account,
      accountId: route.account,
      others: 0,
    }
  }

  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const thread = (yield* IslandParams).threadId ?? ''

      return () =>
        thread === ''
          ? Effect.succeed(Message.Loaded({ thread, route: null }))
          : Effect.all([
              client.invoke(threadsModel, { thread }),
              // The account is a nicety: an installation without routing still names the model.
              client.invoke(accountsThread, { thread }).pipe(Effect.orElseSucceed(() => ({ accounts: [] }))),
              client.invoke(accountsList, {}).pipe(Effect.orElseSucceed(() => [])),
            ]).pipe(
              Effect.flatMap(([model, routed, accounts]) => {
                const current = model.current
                if (current === null)
                  return client.invokeById('config.get', { thread, key: 'agent-loop.modelRoute' }).pipe(
                    Effect.map(answer => Message.Loaded({ thread, route: Load.routedOf({ answer, accounts }) })),
                    Effect.orElseSucceed(() => Message.Loaded({ thread, route: null })),
                  )
                // The routed account that serves this model's provider; else the one the thread was last routed to.
                const views = routed.accounts.flatMap(entry => accounts.filter(view => view.account.id === entry.account))
                const chosen = (views.find(view => view.account.provider === current.provider) ?? views[0])?.account ?? null
                const models = new Set(model.changes.map(change => change.to.model))
                models.delete(current.model)
                return Effect.succeed(
                  Message.Loaded({
                    thread,
                    route: {
                      model: current.model,
                      provider: current.provider,
                      effort: current.effort,
                      account: chosen?.displayName ?? null,
                      accountId: chosen?.id ?? null,
                      others: models.size,
                    },
                  }),
                )
              }),
              Effect.orElseSucceed(() => Message.Loaded({ thread, route: null })),
            )
    }),
  )
}

/** The routes the thread ran on, each account named; read when the list opens, so it shows the turns just taken. */
export class LoadRoutes extends Command.Service<LoadRoutes>()('ai-accounts-route/LoadRoutes', { args: {}, success: Message, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const threadId = (yield* IslandParams).threadId ?? ''

      return () =>
        Effect.all([client.invoke(usageThreadRoutes, { threadId }), accountNames(client)]).pipe(
          Effect.match({
            onSuccess: ([read, names]) =>
              Message.RoutesLoaded({
                rows: read.routes.map(route => ({
                  accountId: route.account,
                  account: route.account === null ? null : (names.get(route.account) ?? route.account),
                  provider: route.provider,
                  model: route.model,
                  effort: route.effort,
                  firstAt: route.firstAt,
                  lastAt: route.lastAt,
                  turns: route.turns,
                  calls: route.calls,
                  turnRanges: route.turnRanges,
                })),
              }),
            onFailure: error =>
              Message.RoutesFailed({ message: `The thread's routes could not be read (${describeError(error)}). Open the list again to retry.` }),
          }),
        )
    }),
  )
}

const styles = {
  unknownMark: css.class({ color: 'fg-subtle' }),
  /** The wide chip: a phone shows the mark-only trigger and the sheet instead. */
  wide: css.class({ display: 'contents', phone: { display: 'none' } }),
  phone: css.class({ display: 'none', phone: { display: 'contents' } }),
  /** "+2": the thread ran on other models before this one; the list says which, by turn range. */
  others: css.class({ color: 'fg-subtle', fontSize: 'xs', fontVariantNumeric: 'tabular-nums' }),
  /** headerChip's card, a little wider: a row names an account, a model and an effort. */
  popup: css.class({
    display: 'flex',
    flexDirection: 'column',
    // Linear's and VS Code's pickers: a list of names and turn ranges reads in 320 px (round 44 council asked ~300).
    width: 'min(320px, calc(100vw - 16px))',
    maxHeight: '60vh',
    overflowY: 'auto',
    padding: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    color: 'fg',
    boxShadow: 'popover',
    outline: 'none',
  }),
  /** headerChip's entry with two lines: the route, then its turns and its time span. */
  row: css.class({
    boxSizing: 'border-box',
    display: 'flex',
    alignItems: 'flex-start',
    gap: 1,
    width: '100%',
    paddingInline: 1.25,
    paddingBlock: 0.75,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg',
    fontFamily: 'sans',
    fontSize: 'sm',
    textAlign: 'left',
    cursor: 'pointer',
    outline: 'none',
    '&[data-highlighted], &:focus-visible': { backgroundColor: 'bg-hover' },
    _hover: { backgroundColor: 'bg-hover' },
    phone: { minHeight: '56px', alignItems: 'center' },
  }),
  rowMark: css.class({ display: 'inline-flex', flex: 'none', paddingTop: 0.25 }),
  rowText: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, flex: '1 1 auto', minWidth: 0 }),
  rowTitle: css.class({ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  rowMeta: css.class({ color: 'fg-muted', fontSize: 'xs', fontVariantNumeric: 'tabular-nums' }),
  now: css.class({
    flex: 'none',
    paddingInline: 0.75,
    borderRadius: 'xs',
    backgroundColor: 'accent-subtle',
    color: 'accent-ink',
    fontSize: '2xs',
    fontWeight: 'medium',
  }),
  note: css.class({ paddingInline: 1.25, paddingBlock: 0.75, color: 'fg-muted', fontSize: 'sm' }),
  backdrop: css.class({ position: 'fixed', inset: 0, zIndex: 40, backgroundColor: 'backdrop' }),
  sheet: css.class({
    position: 'fixed',
    insetInline: 0,
    bottom: 0,
    zIndex: 41,
    display: 'flex',
    flexDirection: 'column',
    maxHeight: '70vh',
    overflowY: 'auto',
    paddingBottom: 1,
    $raw: { paddingBottom: 'max(8px, env(safe-area-inset-bottom))' },
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    borderTopLeftRadius: 'lg',
    borderTopRightRadius: 'lg',
    backgroundColor: 'bg-raised',
    boxShadow: 'palette',
    animation: 'enter 200ms',
    animationTimingFunction: 'drawer',
  }),
  grabber: css.class({ alignSelf: 'center', width: '36px', height: '4px', marginBlock: 1, borderRadius: 'full', backgroundColor: 'border-strong' }),
}

const Model = Schema.Struct({
  thread: Schema.String,
  route: Schema.NullOr(Route),
  open: Schema.Boolean,
  sheetOpen: Schema.Boolean,
  rows: Schema.NullOr(Schema.Array(RouteRow)),
  error: Schema.String,
})

const Def = Html.component({ name: 'RouteChip', model: Model, message: Message, events: IslandEvents })
type ChipH = Html.H<typeof Message.Type>

/** `anthropic/claude-opus-5-5` → `claude-opus-5-5`: the provider is the mark before it. */
const shortModel = (model: string) => model.slice(model.indexOf('/') + 1)

/** DSH's words: the account, the model and the effort, the parts the thread knows. */
const routeWords = (route: { readonly account: string | null; readonly model: string; readonly effort: string | null }) =>
  [route.account, shortModel(route.model), route.effort].filter(word => word !== null).join(' · ')

const timeOf = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' })
const dayOf = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' })

/** `14:02–15:40` within one day, `2 Dec 14:02 – 3 Dec 09:10` across days. */
const spanWords = (row: RouteRow) => {
  const first = new Date(row.firstAt)
  const last = new Date(row.lastAt)
  if (first.toDateString() !== last.toDateString()) return `${dayOf.format(first)} ${timeOf.format(first)} – ${dayOf.format(last)} ${timeOf.format(last)}`
  const day = first.toDateString() === new Date().toDateString() ? '' : `${dayOf.format(first)} `
  const [from, to] = [timeOf.format(first), timeOf.format(last)]
  return from === to ? `${day}${from}` : `${day}${from}–${to}`
}

/** "Turns 1–12, 30", "Turn 4": the turns a route ran, by range; calls when no turn was counted. */
const countWords = (row: RouteRow) => {
  if (row.turnRanges.length === 0)
    return row.turns === null || row.turns === 0 ? TextKit.plural({ count: row.calls, one: 'call' }) : TextKit.plural({ count: row.turns, one: 'turn' })
  const single = row.turnRanges.length === 1 && row.turnRanges[0]?.from === row.turnRanges[0]?.to
  return `${single ? 'Turn' : 'Turns'} ${row.turnRanges.map(range => (range.from === range.to ? String(range.from) : `${range.from}–${range.to}`)).join(', ')}`
}

const rowContent = (h: ChipH, row: RouteRow, index: number) => [
  h.span.class(styles.rowMark).children(providerIcon(h, { agent: '', provider: row.provider, model: row.model })),
  h.span
    .class(styles.rowText)
    .children(h.span.class(styles.rowTitle).children(routeWords(row)), h.span.class(styles.rowMeta).children(`${countWords(row)} · ${spanWords(row)}`)),
  index === 0 ? h.span.class(styles.now).children('Now') : null,
]

/** What the list holds once read: its rows, the failure that stopped the read, or the read in flight. */
const listBody = <A>(h: ChipH, model: typeof Model.Type, row: (row: RouteRow, index: number) => A) => {
  if (model.error !== '') return [h.div.class(styles.note).attr('role', 'alert').children(model.error)]
  if (model.rows === null) return [h.div.class(styles.note).attr('aria-busy', 'true').children('Reading the thread’s routes…')]
  if (model.rows.length === 0) return [h.div.class(styles.note).children('No recorded calls yet.')]
  return model.rows.map(row)
}

const listHead = (h: ChipH) => h.div.class(headerChip.head).children(h.span.class(headerChip.title).children('Models this thread used'))

export const RouteChipNoDeps = Def.make({
  init: $ => $.set({ thread: '', route: null, open: false, sheetOpen: false, rows: null, error: '' }).run(Load.make()),
  subscriptions: ({ model }) => [
    model.thread === ''
      ? false
      : Subscription.make('answers', model.thread, (threadId: string) =>
          Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(messagesWatch, { thread: threadId, tail: 1 })))).pipe(
            // The snapshot counts too: an answer that landed before the watch opened would otherwise never be read.
            Stream.filter(event =>
              event._tag === 'Delta' ? event.message.author.kind !== 'human' : event.messages.some(message => message.author.kind !== 'human'),
            ),
            Stream.map(() => Message.Refreshed()),
            Stream.catchCause(() => Stream.empty),
          ),
        ),
    // The sheet is a dialog: Escape closes it wherever the focus is, as an outside press does.
    model.sheetOpen && HtmlSubscription.onDocument('keydown', ({ key }) => (key === 'Escape' ? Message.SheetToggled({ open: false }) : undefined)),
  ],
  update: {
    Loaded: ($, { thread, route }) => $.evolve({ thread, route }),
    Refreshed: $ => $.run(Load.make()),
    // Opening reads the routes again, because a turn may have moved to another account since the last look.
    Toggled: ($, { open }) => (open ? $.evolve({ open, error: '' }).run(LoadRoutes.make()) : $.evolve({ open })),
    SheetToggled: ($, { open }) => (open ? $.evolve({ sheetOpen: open, error: '' }).run(LoadRoutes.make()) : $.evolve({ sheetOpen: open })),
    // A call recorded without an account (a scripted or local model) still ran on the thread's routed account, if any.
    RoutesLoaded: ($, { rows }) => {
      const route = $.model.route
      const [first, ...rest] = rows
      const named =
        first === undefined || first.accountId !== null || route === null ? rows : [{ ...first, accountId: route.accountId, account: route.account }, ...rest]
      return $.evolve({ rows: named, error: '' })
    },
    RoutesFailed: ($, { message }) => $.evolve({ error: message }),
    PickedModel: $ => $.evolve({ open: false, sheetOpen: false }).emit(IslandEvents.RunCommand({ command: 'picker.open', input: {} })),
    // The AI accounts panel on the row's account; a route without one opens the panel on its first account.
    Picked: ($, { index }) => {
      const account = $.model.rows?.[index]?.accountId ?? null
      return $.evolve({ open: false, sheetOpen: false }).emit(IslandEvents.OpenPanel({ kind: 'ai-accounts', params: account === null ? {} : { account } }))
    },
  },
  view: (h, model) => {
    // The new-thread page has nothing to name; a thread with no model on record says Unknown (golden rule 19).
    if (model.route === null && model.thread === '') return h.span.attr('data-route-chip', 'none').attr('hidden', '')
    const known = model.route !== null
    const route = model.route ?? { model: '', provider: '', effort: null, account: null, accountId: null, others: 0 }
    const words = known ? routeWords(route) : 'Unknown'
    const others = route.others === 0 ? '' : `, after ${route.others} other model${route.others === 1 ? '' : 's'}`
    const label = known
      ? `Runs on ${route.model}${route.account === null ? '' : ` with ${route.account}`}${route.effort === null ? '' : ` at ${route.effort} effort`}${others}`
      : 'No model on record for this thread yet'
    const othersMark =
      route.others === 0
        ? null
        : h.span.class(styles.others).attr('data-route-others', String(route.others)).attr('aria-hidden', 'true').children(`+${route.others}`)
    // No model on record: a phone's chip draws the model glyph, muted, where a maker's mark would be (a bare "?" read as help).
    const mark = known
      ? providerIcon(h, { agent: '', provider: route.provider, model: route.model })
      : h.span.class(headerChip.icon, iconMasks.model, styles.unknownMark).attr('aria-hidden', 'true')
    const rows = model.rows ?? []
    const wide = Menu(h, {
      key: 'route-menu',
      props: {
        open: model.open,
        id: 'route-menu',
        items: [...rows.map((row, index) => ({ value: String(index), label: routeWords(row) })), { value: 'pick', label: 'Change model…' }],
        side: 'bottom',
        align: 'end',
      },
      onEmit: {
        Picked: picked => (picked.value === 'pick' ? Message.PickedModel() : Message.Picked({ index: Number(picked.value) })),
        Highlighted: () => undefined,
        RequestedQuery: () => undefined,
        Settled: () => undefined,
        RequestedOpen: () => Message.Toggled({ open: true }),
        RequestedClose: () => Message.Toggled({ open: false }),
      },
      view: menu =>
        h.span.children(
          menu
            .trigger({ element: h.button })
            .attr('type', 'button')
            .attr('data-route-chip', known ? route.model : 'unknown')
            .attr('data-route-account', route.accountId ?? '')
            .attr('data-route-effort', route.effort ?? '')
            .attr('aria-label', label)
            .attr('data-tip', 'Models this thread used')
            .attr('data-tip-side', 'bottom')
            .class(headerChip.chip)
            .children(known && mark, h.span.children(words), othersMark, h.span.class(headerChip.chevron).attr('aria-hidden', 'true')),
          menu.positioner(h.div.class(headerChip.positioner)).children(
            menu
              .popup(h.div.class(styles.popup))
              .attr('aria-label', 'Models this thread used')
              .attr('data-route-list', '')
              .children(
                listHead(h),
                h.div.class(headerChip.separator),
                ...listBody(h, model, (row, index) =>
                  menu
                    .item({ element: h.div.key(String(index)), value: String(index) })
                    .attr('data-route-row', String(index))
                    .attr('data-current', String(index === 0))
                    .class(styles.row)
                    .children(...rowContent(h, row, index)),
                ),
                h.div.class(headerChip.separator),
                menu.item({ element: h.div, value: 'pick' }).attr('data-route-pick', '').class(headerChip.entry).children('Change model…'),
              ),
          ),
        ),
    })
    const phone = h.span.class(styles.phone).children(
      h.button
        .attr('type', 'button')
        .attr('data-route-sheet-trigger', '')
        .attr('aria-label', `${label}. Models this thread used`)
        .attr('aria-expanded', String(model.sheetOpen))
        .class(headerChip.chip)
        .on('click', Message.SheetToggled({ open: !model.sheetOpen }))
        .children(mark, othersMark),
      model.sheetOpen &&
        h.div.children(
          h.div
            .class(styles.backdrop)
            .attr('aria-hidden', 'true')
            .on('click', Message.SheetToggled({ open: false })),
          h.div
            .class(styles.sheet)
            .attr('role', 'dialog')
            .attr('aria-modal', 'true')
            .attr('aria-label', 'Models this thread used')
            .attr('data-route-sheet', '')
            .children(
              h.span.class(styles.grabber).attr('aria-hidden', 'true'),
              listHead(h),
              h.div.class(headerChip.separator),
              ...listBody(h, model, (row, index) =>
                h.button
                  .key(String(index))
                  .attr('type', 'button')
                  .attr('data-route-sheet-row', String(index))
                  .attr('data-current', String(index === 0))
                  .class(styles.row)
                  .on('click', Message.Picked({ index }))
                  .children(...rowContent(h, row, index)),
              ),
              h.div.class(headerChip.separator),
              h.button.attr('type', 'button').attr('data-route-sheet-pick', '').class(styles.row).on('click', Message.PickedModel()).children('Change model…'),
            ),
        ),
    )
    return h.span.children(h.span.class(styles.wide).children(wide), phone)
  },
})

/** The chip on Effect UI: its reads take this instance's thread (`local`), never a sibling island's. */
export const RouteChip = RouteChipNoDeps.pipe(Component.provide([Load.layer, LoadRoutes.layer], { local: true }))

export default { component: RouteChip, events: IslandEvents } satisfies IslandModule
