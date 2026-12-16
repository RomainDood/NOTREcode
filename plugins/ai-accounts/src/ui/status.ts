import { Command, Component, Mount, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { MenuTrigger, Popover, Tooltip } from '@effect/ui-kit'
import { Menu } from '@notrecode/web-plugin/menu'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { BrandMarks } from '@notrecode/web-plugin/provider-icon'
import { FocusedThread } from '@notrecode/web-plugin/focused-thread'
import { changeSignals } from '@notrecode/web-plugin/change-signals'
import { Clock, Effect, Layer, Option, Queue, Schema, Stream } from 'effect'
import {
  AccountKind,
  accountsDisable,
  accountsEnable,
  accountsList,
  accountsRefresh,
  accountsThread,
  accountsUseForThread,
  accountsWatch,
  accountsWorking,
  ExtraUsage,
  QuotaWindow,
} from '../contracts.ts'
import { AccountNames } from '../account-names.ts'
import { QuotaSummary } from '../quota-summary.ts'
import { panelGlyphs } from './panel-styles.ts'
import { AccountParts } from './parts.ts'
import { QuotaWindowView } from './quota-window.ts'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { AccountRule, RuleWords } from './rule-words.ts'

/**
 * DSH's account chips in the status bar (`statusbar.items`), ported from `@dshfiles/ai-accounts`' `QuotaStatusLine`: one
 * segment per account in the person's order — the provider's mark, the short name, a thin meter of what is left of the
 * window that limits it, the percent and that window's reset. An account that is off goes after the live ones, so it is the first to fold into +N, dimmed, and
 * reads "off". Hovering a segment shows its card of every window with its reset day and time, and whether the focused
 * thread uses it; a press opens the account cards (every account) with each window's bar, the limit-reached state,
 * when it was read, extra usage and the Enable switch; a right click opens the chip menu. It draws the last recorded
 * quota (`accounts.list`, nothing spent) at once, and re-reads the stale ones (`accounts.refresh`, no tokens) at mount,
 * every minute and when the cards open; a focus switch to another thread reads the list again: it follows the page's focused thread (`FocusedThread`; a slot input's `threadId` wins), so a thread
 * switch keeps the chip mounted instead of drawing it again from nothing.
 */

const Chip = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  kind: AccountKind,
  /** API-key accounts: the provider the key pays for, which names the mark. */
  provider: Schema.NullOr(Schema.String),
  windows: Schema.Array(QuotaWindow),
  extra: Schema.NullOr(ExtraUsage),
  /** How many threads it works for right now (`accounts.working`). */
  working: Schema.Number,
  enabled: Schema.Boolean,
  /** Routing skips it until a reset: a plan window is spent. */
  exhausted: Schema.Boolean,
  /** The last status check found it signed out. */
  signedOut: Schema.Boolean,
  /** Why the quota reads nothing, with the next step, when it does. */
  reason: Schema.NullOr(Schema.String),
  /** When the quota was last read; `null` before the first reading. */
  checkedAt: Schema.NullOr(Schema.Number),
  /** The focused thread's turns were last routed to it (`accounts.thread`). */
  inUse: Schema.Boolean,
  /** A person chose it for the focused thread (`accounts.useForThread`). */
  chosen: Schema.Boolean,
  /** The subscription plan its CLI names (`team`, `max`, `pro`), for the card's badge; `null` when none does. */
  plan: Schema.NullOr(Schema.String),
  /** The budget rules that hold its windows, each one sentence (`Keeps 10% of Weekly until Mon 09:00`). */
  rules: Schema.Array(Schema.Struct({ words: Schema.String, exhausted: Schema.Boolean })),
})

/**
 * The status bar's chip preferences (`web.statusChips`), read and written by id: this plugin cannot depend on the
 * config plugin's contracts (config reaches the runtime, which loads this plugin).
 */
/** The cards' size a person dragged (DSH's resizable usage popover); unset, the cards keep their default. */
const CardsSize = Schema.Struct({ width: Schema.Number, height: Schema.Number })
type CardsSize = typeof CardsSize.Type
const Prefs = Schema.Struct({
  order: Schema.Array(Schema.String),
  pinned: Schema.Array(Schema.String),
  hidden: Schema.Array(Schema.String),
  shortNames: Schema.Boolean,
  size: Schema.optionalKey(CardsSize),
})
type Prefs = typeof Prefs.Type
const prefsKey = 'web.statusChips'
const defaultPrefs: Prefs = { order: [], pinned: [], hidden: [], shortNames: true }
const Configured = Schema.Struct({ settings: Schema.Array(Schema.Struct({ value: Schema.Json })) })
type Chip = typeof Chip.Type

/**
 * `ai-accounts.statusBar`: `known` draws a chip per account whose quota the bar can name, `all` draws every account.
 * Read by key like the chip preferences, since this plugin cannot depend on the config plugin's contracts (config reaches
 * the runtime, which loads this plugin).
 */
const BarMode = Schema.Literals(['known', 'all'])
type BarMode = typeof BarMode.Type
const barKey = 'ai-accounts.statusBar'
const defaultBar: BarMode = 'known'

const Message = UiSchema.TaggedEnum({
  /** `edits`: the count of the page's own preference changes when the read started (`Model.prefsEdits`). */
  Loaded: { chips: Schema.Array(Chip), now: Schema.Number, thread: Schema.String, prefs: Prefs, edits: Schema.Number, bar: Schema.optionalKey(BarMode) },
  Failed: {},
  Refreshed: {},
  /** A minute passed: the stale readings are re-read (`accounts.refresh` spends nothing on fresh ones). */
  Ticked: {},
  /** The budget rules on accounts, as sentences: read apart from the chips (budgets may be off). */
  LoadedRules: { rules: Schema.Array(AccountRule) },
  /** A press on a chip: the cards open against the bar, or close when they are open for that chip. */
  Clicked: { account: Schema.String },
  /** The cards asked to close: Escape, a press outside, focus leaving. */
  ClosedCards: {},
  /** The pointer rested on a chip (or focus reached it): its hover card shows. */
  Hovered: { account: Schema.String },
  Unhovered: { account: Schema.String },
  /** A card's Enable account switch. */
  ToggledEnabled: { account: Schema.String },
  /** The cards' provider filter (dshfiles' ToggleGroup): `all`, or one account kind. */
  PickedProvider: { provider: Schema.String },
  /** The cards' refresh: every stale reading re-read now. */
  PressedRefresh: {},
  /** The cards' settings: the AI accounts panel. */
  PressedSettings: {},
  /** "N hidden by you" unfolds or folds its list. */
  ToggledHiddenList: {},
  /** A hidden account's Show, in that list. */
  ShowedHidden: { account: Schema.String },
  /** A card's Budgets: Settings › Budgets, where its rules are configured. */
  PressedBudgets: { account: Schema.String },
  /** A right click (or the Menu key) on a chip opens the chip menu for that account. */
  OpenedChipMenu: { account: Schema.String },
  ToggledChipMenu: { open: Schema.Boolean },
  /** An entry of the chip menu (DSH's): use for this thread, pin, move, hide, show hidden, short names. */
  PickedChipAction: { value: Schema.String },
  /** The chip menu finished closing: a preference picked in it applies now, once the chip it hung from may leave. */
  SettledChipMenu: { open: Schema.Boolean },
  /** A reading of the bar's own room: how many account chips its one line takes, the rest folding into "+N". */
  Fitted: { shown: Schema.Number },
  /** The "+N" chip: its popover lists the accounts it holds, or closes. */
  ToggledOverflow: { open: Schema.Boolean },
  /** The bar the chips sit in (its element id, `''` outside one): the cards open from its left end, as DSH's do. */
  FoundBar: { id: Schema.String },
  /** The cards' corner grip was dragged to this size, or nudged by `dw` × `dh` with the arrow keys. */
  Resized: { width: Schema.Number, height: Schema.Number },
  NudgedSize: { dw: Schema.Number, dh: Schema.Number },
  /** The cards' +: the add-account dialog opens over the page and the cards close. */
  PressedAddAccount: {},
  ClosedAddAccount: { added: Schema.String },
})

/**
 * The chips from one read of the accounts: `accounts.list` (the recorded readings, nothing spent) or `accounts.refresh`
 * (the same views once every stale account was re-read through its CLI; no tokens spent), with the working counts, the
 * focused thread's accounts and the chip preferences.
 */
const readChips = Effect.fn('account chips read')(function* (refresh: boolean, edits: number) {
  const client = yield* KernelClient
  const given = (yield* IslandParams).threadId
  const focused = yield* FocusedThread
  const thread = given ?? focused.current()
  return yield* Effect.all([
    refresh ? client.invoke(accountsRefresh, {}) : client.invoke(accountsList, {}),
    // The count and the thread's account are niceties: a server that cannot say leaves them out, not the quota.
    client.invoke(accountsWorking, {}).pipe(Effect.orElseSucceed(() => [])),
    thread === '' ? Effect.succeed({ accounts: [] }) : client.invoke(accountsThread, { thread }).pipe(Effect.orElseSucceed(() => ({ accounts: [] }))),
    // Both settings in one read: `keys` answers one setting per key, in this order.
    client
      .invokeById('config.get', { keys: [prefsKey, barKey] }, { readOnly: true })
      .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Configured)), Effect.option),
    Clock.currentTimeMillis,
  ]).pipe(
    Effect.map(([views, working, routed, settings, now]) => {
      const valueOf = (index: number) => Option.flatMap(settings, found => Option.fromNullishOr(found.settings[index]?.value))
      const prefs = Option.getOrElse(Option.flatMap(valueOf(0), Schema.decodeUnknownOption(Prefs)), () => defaultPrefs)
      const bar = Option.getOrElse(Option.flatMap(valueOf(1), Schema.decodeUnknownOption(BarMode)), () => defaultBar)
      return Message.Loaded({
        now,
        thread,
        prefs,
        bar,
        edits,
        chips: views.map(view => ({
          id: view.account.id,
          name: view.account.displayName,
          kind: view.account.kind,
          provider: view.account.provider,
          windows: view.quota?.windows ?? [],
          extra: view.quota?.extraUsage ?? null,
          working: working.find(entry => entry.account === view.account.id)?.threads.length ?? 0,
          enabled: view.account.enabled,
          exhausted: view.quota?.exhausted === true,
          signedOut: view.auth?.state === 'unauthenticated',
          reason: view.quota?.reason ?? null,
          checkedAt: view.quota?.checkedAt ?? null,
          inUse: routed.accounts.some(entry => entry.account === view.account.id),
          chosen: routed.accounts.some(entry => entry.account === view.account.id && entry.pinned),
          plan: view.quota?.plan ?? view.auth?.plan ?? null,
          rules: [],
        })),
      })
    }),
    // A status bar reports no errors: a read this page may not make is chips that are not there.
    Effect.orElseSucceed(() => Message.Failed()),
  )
})

const chipReader = Effect.fn('account chips reader')(function* (refresh: boolean) {
  const context = yield* Effect.context<KernelClient | IslandParams | FocusedThread>()

  return ({ edits }: { readonly edits: number }) => readChips(refresh, edits).pipe(Effect.provide(context))
})

export class LoadAccounts extends Command.Service<LoadAccounts>()('ai-accounts-status/LoadAccounts', {
  args: { edits: Schema.Number },
  success: Message,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(chipReader(false))
}

/**
 * `accounts.refresh`: the stale readings re-read (older than the plugin's quota TTL, or a window reset since), the fresh
 * ones left alone. Nothing else refreshes a reading while no turn routes (the background sweep is off by default), so
 * without it the bar showed a 6-day-old "limit reached" (owner round 35). A page without the operation keeps the list.
 */
export class RefreshAccounts extends Command.Service<RefreshAccounts>()('ai-accounts-status/RefreshAccounts', {
  args: { edits: Schema.Number },
  success: Message,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(chipReader(true))
}

/**
 * The budget rules on accounts (`budgets.list`, by id), read on their own so the chips never wait on them. Each rule
 * becomes its sentence, keyed by the account it holds.
 */
export class LoadRules extends Command.Service<LoadRules>()('ai-accounts-status/LoadRules', { args: {}, success: Message, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        RuleWords.read().pipe(
          Effect.provideService(KernelClient, client),
          Effect.map(rules => Message.LoadedRules({ rules })),
        )
    }),
  )
}

/** The card's Enable switch: `accounts.enable` or `accounts.disable`, then the cards read again. */
export class SetEnabled extends Command.Service<SetEnabled>()('ai-accounts-status/SetEnabled', {
  args: { account: Schema.String, enabled: Schema.Boolean },
  success: Message,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ account, enabled }) =>
        client.invoke(enabled ? accountsEnable : accountsDisable, { account }).pipe(
          Effect.as(Message.Refreshed()),
          // A page that may not change accounts keeps the switch where it was: the read that follows shows the truth.
          Effect.orElseSucceed(() => Message.Refreshed()),
        )
    }),
  )
}

/** The chip preferences as `web.statusChips` stores them: the size only once the cards were dragged. */
const prefsValue = (prefs: Prefs) => {
  const value = { order: [...prefs.order], pinned: [...prefs.pinned], hidden: [...prefs.hidden], shortNames: prefs.shortNames }
  return prefs.size === undefined ? value : { ...value, size: { width: prefs.size.width, height: prefs.size.height } }
}

/** Writes the chip preferences (`config.set`, the owner's page), then the chips read them back. */
export class SavePrefs extends Command.Service<SavePrefs>()('ai-accounts-status/SavePrefs', { args: { prefs: Prefs }, success: Message }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ prefs }) =>
        client.invokeById('config.set', { key: prefsKey, value: prefsValue(prefs) }).pipe(
          Effect.as(Message.Refreshed()),
          Effect.orElseSucceed(() => Message.Refreshed()),
        )
    }),
  )
}

/** \"Use this account for this thread\" and its way back (`accounts.useForThread`). */
class UseForThread extends Command.Service<UseForThread>()('ai-accounts-status/UseForThread', {
  args: { thread: Schema.String, account: Schema.String, release: Schema.Boolean },
  success: Message,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ thread, account, release }) =>
        client.invoke(accountsUseForThread, release ? { thread, account, release } : { thread, account }).pipe(
          Effect.as(Message.Refreshed()),
          Effect.orElseSucceed(() => Message.Refreshed()),
        )
    }),
  )
}

/** A chip's element id: what the chip menu and the cards are placed against. */
const chipId = (account: string) => `account-chip-${account}`
/** The row of chips: the cards open against it, as DSH's popover opens against its strip. */
const rowId = 'account-status-row'
/** The "+N" chip: the list of the accounts it holds opens against it. */
const overflowId = 'account-overflow-chip'
/** The room a "+N" chip takes before it is drawn once: its real width refines the fit (`FitChips`). */
const overflowReserve = 34

/**
 * How many chips the bar's one line takes, each time that changes: the rest fold into its "+N" chip
 * (`QuotaSummary.chipsThatFit`, the same fit-to-width the thread header's phone bar uses in `header-measures.ts` (threads)). Without it
 * a person with 16 accounts saw the chips wrap onto three lines and the status bar grow over the work area. The measure
 * reads the row's own boxes, so the stylesheet stays the one place that lays it out.
 */
export const FitChips = Mount.makeStream('FitAccountChips', { args: {} }, (element: Element) =>
  Stream.callback<number>(queue =>
    Effect.acquireRelease(
      Effect.sync(() => {
        // A page that cannot observe, or has not laid the row out yet, folds nothing: every chip draws.
        if (typeof ResizeObserver === 'undefined') return () => undefined
        const resized = new ResizeObserver(() => measure())
        // Each box is observed once: observing reports its size at once, so observing again on every measure would loop.
        const observed = new WeakSet<Element>()
        const observe = (target: Element) => {
          if (observed.has(target)) return
          observed.add(target)
          resized.observe(target)
        }
        const measure = () => {
          observe(element)
          const row = element.querySelector('[data-part="account-status"]')
          if (row === null) return
          const room = element.getBoundingClientRect().width
          if (room <= 0) return
          const gap = Number.parseFloat(getComputedStyle(row).columnGap) || 0
          const chips: Array<{ width: number }> = []
          let overflow = 0
          for (const child of row.children) {
            const chip = child.matches('[data-account-chip]') ? child : child.querySelector('[data-account-chip]')
            if (chip !== null) {
              chips.push({ width: chip.getBoundingClientRect().width })
              observe(chip)
              continue
            }
            if (child.getAttribute('data-part') === 'account-overflow') overflow = child.getBoundingClientRect().width
          }
          Queue.offerUnsafe(queue, QuotaSummary.chipsThatFit({ chips, room, gap, overflow: overflow > 0 ? overflow : overflowReserve }))
        }
        // A chip that loads, or redraws as other words ("88%" to "9%"), changes the row's boxes.
        const changed = new MutationObserver(() => measure())
        changed.observe(element, { childList: true, subtree: true, characterData: true })
        measure()
        return () => {
          resized.disconnect()
          changed.disconnect()
        }
      }),
      stop => Effect.sync(stop),
    ),
  ).pipe(Stream.changes),
)

/** The cards' size before a person drags them: dshfiles' 340 px column, as tall as 640 px fit. */
const defaultSize: CardsSize = { width: 340, height: 640 }
/** One card column at least, three at most; the page's own height bounds the rest (`maxHeight`). */
const clampSize = (size: CardsSize): CardsSize => ({
  width: Math.round(Math.min(960, Math.max(280, size.width))),
  height: Math.round(Math.min(1600, Math.max(240, size.height))),
})
/** A card's reading older than the newest by more than this says its own "Updated …" (the plugin's quota TTL). */
const lagAllowance = 5 * 60_000
/** The arrow keys on the grip: 16 px wider or narrower, taller or shorter (the cards grow up and to the right). */
const nudges = new Map([
  ['ArrowRight', { dw: 16, dh: 0 }],
  ['ArrowLeft', { dw: -16, dh: 0 }],
  ['ArrowUp', { dw: 0, dh: 16 }],
  ['ArrowDown', { dw: 0, dh: -16 }],
])

/** The status bar the chips sit in, by its element id: the cards open from its left end instead of the chips' own. */
export const FindBar = Mount.make('AccountChipsBar', { args: {} }, (element: Element) => Effect.sync(() => element.closest('[data-statusbar]')?.id ?? ''))

/**
 * DSH's resizable usage popover: the cards open up and right from the bar's left end, so their top-right grip is the
 * corner a drag moves. The drag sizes the popup itself while it moves and reports the size once, on release, which the
 * chip preferences keep (`web.statusChips.size`).
 */
export const ResizeCards = Mount.makeStream('ResizeAccountCards', { args: {} }, (grip: Element) =>
  Stream.callback<CardsSize>(queue =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const popup = grip.closest('[data-part="account-cards"]')
        if (!(popup instanceof HTMLElement)) return () => undefined
        let from: { readonly left: number; readonly bottom: number } | null = null
        const sized = (event: PointerEvent) => clampSize({ width: event.clientX - (from?.left ?? 0), height: (from?.bottom ?? 0) - event.clientY })
        const move = (event: PointerEvent) => {
          if (from === null) return
          const size = sized(event)
          popup.style.width = `${size.width}px`
          popup.style.height = `${size.height}px`
        }
        const up = (event: PointerEvent) => {
          if (from === null) return
          Queue.offerUnsafe(queue, sized(event))
          from = null
          document.removeEventListener('pointermove', move)
          document.removeEventListener('pointerup', up)
        }
        const down = (event: Event) => {
          if (!(event instanceof PointerEvent) || event.button !== 0) return
          event.preventDefault()
          const box = popup.getBoundingClientRect()
          from = { left: box.left, bottom: box.bottom }
          document.addEventListener('pointermove', move)
          document.addEventListener('pointerup', up)
        }
        grip.addEventListener('pointerdown', down)
        return () => {
          grip.removeEventListener('pointerdown', down)
          document.removeEventListener('pointermove', move)
          document.removeEventListener('pointerup', up)
        }
      }),
      stop => Effect.sync(stop),
    ),
  ),
)

const quotaOf = (each: Chip) => ({ windows: each.windows, enabled: each.enabled, exhausted: each.exhausted, signedOut: each.signedOut })

/** Where a chip sits on the bar: 0 a reading (percent or limit), 1 on without one (sign in, unread), 2 off. */
const tierOf = (chip: Chip, now: number) => (!chip.enabled ? 2 : QuotaSummary.segment(quotaOf(chip), now).metered ? 0 : 1)

/** The chips in the order the bar shows them: pinned first; then accounts with a reading, then on without one, then off; inside each, the person's order, then routing priority. */
const orderedChips = (chips: ReadonlyArray<Chip>, prefs: Prefs, now: number) => {
  const rank = (chip: Chip) => {
    const at = prefs.order.indexOf(chip.id)
    return at === -1 ? prefs.order.length + chips.indexOf(chip) : at
  }
  return chips.toSorted(
    (a, b) =>
      Number(prefs.pinned.includes(b.id)) - Number(prefs.pinned.includes(a.id)) ||
      (prefs.pinned.includes(a.id) || prefs.pinned.includes(b.id) ? 0 : tierOf(a, now) - tierOf(b, now)) ||
      rank(a) - rank(b),
  )
}

/** The preferences once the chip menu's `value` ran on `account` (`shown`: the chips drawn, in order). */
const nextPrefs = (prefs: Prefs, value: string, account: string, shown: ReadonlyArray<string>): Prefs => {
  if (value === 'pin') return { ...prefs, pinned: [...prefs.pinned, account] }
  if (value === 'unpin') return { ...prefs, pinned: prefs.pinned.filter(id => id !== account) }
  if (value === 'hide') return { ...prefs, hidden: [...prefs.hidden, account] }
  if (value === 'show-hidden') return { ...prefs, hidden: [] }
  if (value === 'short-names') return { ...prefs, shortNames: !prefs.shortNames }
  const at = shown.indexOf(account)
  const to = value === 'left' ? at - 1 : value === 'right' ? at + 1 : -1
  if (at === -1 || to < 0 || to >= shown.length) return prefs
  const order = [...shown]
  order[at] = shown[to] ?? account
  order[to] = account
  return { ...prefs, order }
}

const money = (value: number, currency: string | null) =>
  currency === null ? value.toFixed(2) : new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(value)

/** DSH's extra usage line: "0,00 € of 200,00 €", the percent of the cap when the provider gives no amounts, or "On". */
const extraAmount = (extra: ExtraUsage) => {
  if (extra.used !== null && extra.monthlyLimit !== null) return `${money(extra.used, extra.currency)} of ${money(extra.monthlyLimit, extra.currency)}`
  return extra.usedPercent === null ? 'On' : `${Math.round(extra.usedPercent)}% of the cap used`
}

/** How much of the cap extra usage spent, for its bar (dshfiles' ExtraUsageMeter fills what was spent); null when the provider says neither. */
const extraUsed = (extra: ExtraUsage) => {
  if (extra.usedPercent !== null) return extra.usedPercent
  if (extra.used === null || extra.monthlyLimit === null || extra.monthlyLimit <= 0) return null
  return Math.min(100, (extra.used / extra.monthlyLimit) * 100)
}

/**
 * `CA` for "Claude Alex", `MV1` for "Mistral Vibe 1", `CR2` for "Claude R2", `CO` for "Codex (existing login)": the
 * chip's short name, as DSH's `badgeFromName` draws it, without the punctuation it would keep ("C(L") or a parenthesised
 * note (QA rerun 2026-12-12 N6: `CEL`), with the number a word ends in, which is what tells two logins of one provider
 * apart, and two letters for a one-word name, never one.
 */
const initials = (name: string) => {
  const words = name
    .replaceAll(/\([^)]*\)/gu, ' ')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(word => word !== '')
  const [only] = words
  if (words.length === 1 && only !== undefined && !/\p{L}\p{N}+$/u.test(only)) return only.slice(0, 2).toUpperCase()
  return words
    .slice(0, 3)
    .map(word => `${word[0]?.toUpperCase() ?? ''}${/\p{L}(\p{N}+)$/u.exec(word)?.[1] ?? ''}`)
    .join('')
}

/**
 * Each account's short name, distinct across the bar (QA 2026-12-12: `Claude R` and `Claude R2` both read `CR`): a tie
 * takes the first number no other account uses, in the list's order.
 */
const shortNamesOf = (chips: ReadonlyArray<{ readonly id: string; readonly name: string }>) => {
  const bases = chips.map(chip => initials(chip.name))
  const taken = new Set<string>()
  const names = new Map<string, string>()
  for (const [index, chip] of chips.entries()) {
    const base = bases[index] ?? ''
    let name = base
    for (let suffix = 2; taken.has(name) || (name !== base && bases.includes(name)); suffix += 1) name = `${base}${suffix}`
    taken.add(name)
    names.set(chip.id, name)
  }
  return names
}

/** "Working for 2 threads": what the chip's count stands for, said in full. */
const workingWords = (count: number) => `Working for ${TextKit.plural({ count: count, one: 'thread' })}`

/** Why an account shows no numbers: signed out, or the reason its quota read left. */
const unreadWords = (chip: Chip) => {
  // The card's title already says "Sign in again": the line under it is only the next step.
  if (chip.signedOut) return 'Run `notre accounts login` for this account.'
  return chip.reason ?? 'No quota reading yet: it appears once the account reports its usage.'
}

/** The provider tabs' order, as dshfiles' KIND_GROUPS. */
const accountKinds = ['claude', 'codex', 'copilot', 'opencode', 'vibe', 'api'] as const

/**
 * dshfiles' `byRemaining` (b:4v6p): grouped by provider, the provider with the most constrained account first, and the
 * least left first inside a group; accounts that are off or read nothing close their group.
 */
const byRemaining = (chips: ReadonlyArray<Chip>, now: number) => {
  const remaining = (chip: Chip) => {
    if (!chip.enabled) return Number.POSITIVE_INFINITY
    const window = QuotaSummary.bindingWindow(chip.windows, now)
    return window === undefined ? Number.MAX_VALUE : QuotaSummary.percentLeft(window)
  }
  const low = new Map<string, number>()
  for (const chip of chips) low.set(chip.kind, Math.min(low.get(chip.kind) ?? Number.POSITIVE_INFINITY, remaining(chip)))
  const kinds = [...low.entries()].toSorted((left, right) => left[1] - right[1]).map(([kind]) => kind)
  return kinds.flatMap(kind => chips.filter(chip => chip.kind === kind).toSorted((left, right) => remaining(left) - remaining(right)))
}

const kindNames = { claude: 'Claude', codex: 'Codex', opencode: 'OpenCode', copilot: 'GitHub Copilot', vibe: 'Mistral Vibe', api: 'API key' } as const

const toneText = QuotaWindowView.toneText
const toneFill = {
  ok: css.class({ backgroundColor: 'fg-muted' }),
  low: css.class({ backgroundColor: 'warning-ink' }),
  critical: css.class({ backgroundColor: 'danger-ink' }),
}

const floating = css.class({ margin: 0, padding: 0, border: 0, backgroundColor: 'transparent', overflow: 'visible' })

const styles = {
  wrap: css.class({ position: 'relative', display: 'inline-flex', minWidth: 0, maxWidth: '100%' }),
  // One line, never a second: the chips the bar has no room for fold into its "+N" chip (`FitChips`).
  row: css.class({ display: 'inline-flex', flexWrap: 'nowrap', minWidth: 0, alignItems: 'center', gap: 0.25, outline: 'none' }),
  // One chip and its hover card: a flex box, so the chip's line box adds nothing to the bar's 20 px.
  slot: css.class({ display: 'inline-flex' }),
  floating,
  menuPopup: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 'px',
    minWidth: '240px',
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
  menuEntry: css.class({
    display: 'flex',
    alignItems: 'center',
    minHeight: '32px',
    paddingInline: 1.25,
    borderRadius: 'md',
    fontSize: 'sm',
    cursor: 'pointer',
    userSelect: 'none',
    outline: 'none',
    '&[data-highlighted]': { backgroundColor: 'bg-hover' },
    '&[data-disabled]': { color: 'fg-subtle', cursor: 'default' },
    phone: { minHeight: '44px' },
  }),
  // One folded account in the "+N" chip's list: its mark, its name, then the words the bar could not fit.
  overflowRow: css.class({ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0, minHeight: '28px', paddingInline: 1.25, fontSize: 'xs' }),
  overflowName: css.class({ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'fg' }),
  overflowWords: css.class({ flex: 'none', fontVariantNumeric: 'tabular-nums', color: 'fg-muted' }),
  // DSH's compact segment: 20 px tall, a hover fill only, no box while healthy.
  chip: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    height: '20px',
    paddingInline: 0.5,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'xs',
    lineHeight: 'none',
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    '&[data-popup-open]': { backgroundColor: 'bg-hover' },
    // An account that is off keeps its place, dimmed, with its mark in grey.
    '&[data-off]': { color: 'fg-subtle' },
    '&[data-off] > [data-mark]': { backgroundColor: 'fg-subtle' },
    phone: { height: 'auto', minHeight: '44px' },
    touch: { height: 'auto', minHeight: '44px' },
  }),
  name: css.class({
    maxWidth: '48px',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    color: 'fg-muted',
    '[data-in-use] > &': { color: 'fg', fontWeight: 'medium' },
  }),
  longName: css.class({ maxWidth: '112px', overflow: 'hidden', textOverflow: 'ellipsis', '[data-in-use] > &': { color: 'fg', fontWeight: 'medium' } }),
  // A 24 × 3 track, the fill what is left.
  meter: css.class({
    position: 'relative',
    flex: 'none',
    width: '24px',
    height: '3px',
    borderRadius: 'full',
    backgroundColor: 'border-strong',
    overflow: 'hidden',
  }),
  fill: css.class({ position: 'absolute', insetBlock: 0, left: 0, borderRadius: 'full' }),
  reset: css.class({ color: 'fg-muted', fontWeight: 'normal' }),
  // The threads it works for now: a small count beside the quota, the words in its label.
  working: css.class({
    minWidth: '14px',
    paddingInline: 0.5,
    borderRadius: 'full',
    backgroundColor: 'accent-subtle',
    color: 'accent-ink',
    textAlign: 'center',
  }),
  // The hover card: DSH's dark tooltip, every window on its own line.
  tip: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.25,
    maxWidth: 'min(420px, calc(100vw - 16px))',
    paddingBlock: 0.75,
    paddingInline: 1.25,
    borderRadius: 'md',
    backgroundColor: 'bg-inverse',
    color: 'fg-inverse',
    fontSize: 'xs',
    lineHeight: 'snug',
    fontVariantNumeric: 'tabular-nums',
    boxShadow: 'popover',
  }),
  tipName: css.class({ fontWeight: 'semibold' }),
  // dshfiles' usage popover: 340 px wide, a header strip over a scrolling grid of cards; a dragged size replaces both.
  popover: css.class({
    position: 'relative',
    boxSizing: 'border-box',
    width: 'min(340px, calc(100vw - 16px))',
    maxHeight: 'min(640px, 75vh)',
    display: 'flex',
    flexDirection: 'column',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    color: 'fg',
    boxShadow: 'popover',
    outline: 'none',
    overflow: 'hidden',
  }),
  // DSH's corner grip: two diagonal strokes at the top-right, the corner that moves as the cards open upward.
  grip: css.class({
    position: 'absolute',
    top: 0,
    right: 0,
    zIndex: 1,
    width: '14px',
    height: '14px',
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'fg-subtle',
    cursor: 'nesw-resize',
    touchAction: 'none',
    maskRepeat: 'no-repeat',
    maskPosition: 'center',
    maskSize: 'contain',
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 14 14' stroke='black' stroke-width='1.25' stroke-linecap='round'%3E%3Cpath d='M5 2l7 7M9 2l3 3'/%3E%3C/svg%3E")`,
    _hover: { backgroundColor: 'fg' },
    '&:focus-visible': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent' },
    touch: { display: 'none' },
    phone: { display: 'none' },
  }),
  cardsHead: css.class({
    display: 'flex',
    flex: 'none',
    alignItems: 'center',
    gap: 0.5,
    paddingInline: 1,
    paddingBlock: 0.5,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
  }),
  providers: css.class({ display: 'flex', flex: 1, minWidth: 0, gap: 0.25, overflowX: 'auto' }),
  providerTab: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    justifyContent: 'center',
    minWidth: '28px',
    height: '28px',
    paddingInline: 0.75,
    borderWidth: 0,
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'xs',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    '&[aria-pressed="true"]': { backgroundColor: 'bg-active', color: 'fg', fontWeight: 'medium' },
    '&:focus-visible': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent' },
    touch: { minWidth: '44px', height: '44px' },
  }),
  // A refresh in flight: a still accent dot in its icon's place (owner 2026-12-16: no spinner anywhere).
  refreshing: css.class({ width: '7px', height: '7px', borderRadius: 'full', backgroundColor: 'accent' }),
  toolGlyph: css.class({ width: '14px', height: '14px' }),
  cardsGrid: css.class({
    display: 'grid',
    flex: 1,
    minHeight: 0,
    gridTemplateColumns: 'repeat(auto-fill, minmax(min(260px, 100%), 1fr))',
    alignContent: 'start',
    gap: 0.75,
    padding: 0.75,
    overflowY: 'auto',
    overscrollBehavior: 'contain',
  }),
  emptyCards: css.class({ gridColumn: '1 / -1', margin: 0, padding: 1, fontSize: 'xs', color: 'fg-muted' }),
  cardsFoot: css.class({
    flex: 'none',
    margin: 0,
    paddingInline: 1.5,
    paddingBlock: 0.5,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    fontSize: '3xs',
    color: 'fg-muted',
    fontVariantNumeric: 'tabular-nums',
    phone: { fontSize: '2xs' },
  }),
  hiddenFoot: css.class({
    flex: 'none',
    paddingInline: 1.5,
    paddingBlock: 0.75,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
  }),
  hiddenToggle: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.5,
    width: '100%',
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: '3xs',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { color: 'fg' },
    '& > span:first-child': { flex: 1, minWidth: 0 },
    touch: { minHeight: '44px' },
  }),
  chevron: css.class({ '[aria-expanded="true"] > &': { transform: 'rotate(180deg)' } }),
  hiddenRows: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.5,
    margin: 0,
    marginTop: 0.75,
    padding: 0,
    listStyle: 'none',
    maxHeight: '160px',
    overflowY: 'auto',
  }),
  hiddenRow: css.class({ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0, fontSize: 'xs' }),
  hiddenName: css.class({ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 'medium' }),
  addButton: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '28px',
    height: '28px',
    padding: 0,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    '&:focus-visible': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent' },
    touch: { width: '44px', height: '44px' },
  }),
  // dshfiles' AccountUsageCard: 8 px padding and radius, 6 px between rows, a spent account's card tinted.
  card: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.75,
    minWidth: 0,
    padding: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg',
    // One that is off steps back, its switch still at full strength.
    // A spent account says so with its border, badge and red window: a tinted card on top read as an alarm.
    '&[data-limit]': { borderColor: 'danger' },
    '&[data-disabled] > [data-part="account-card-body"]': { opacity: 0.5 },
    '&[data-disabled] [data-part="account-card-name"]': { color: 'fg-muted' },
  }),
  cardBody: css.class({ display: 'flex', flexDirection: 'column', gap: 0.75, minWidth: 0 }),
  cardHead: css.class({ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0 }),
  cardName: css.class({
    flex: 1,
    minWidth: 0,
    margin: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: 'xs',
    phone: { fontSize: 'sm' },
    fontWeight: 'semibold',
    color: 'fg',
  }),
  badge: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    height: '20px',
    paddingInline: 0.75,
    borderRadius: 'md',
    backgroundColor: 'danger-ink',
    color: 'bg',
    fontSize: '3xs',
    fontWeight: 'medium',
    whiteSpace: 'nowrap',
  }),
  plan: css.class({
    display: 'inline-flex',
    flexShrink: 1,
    alignItems: 'center',
    minWidth: 0,
    maxWidth: '30%',
    height: '20px',
    paddingInline: 0.75,
    borderRadius: 'md',
    backgroundColor: 'bg-active',
    color: 'fg',
    fontSize: '3xs',
    fontWeight: 'medium',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  }),
  note: css.class({ margin: 0, fontSize: '3xs', color: 'fg-muted', fontVariantNumeric: 'tabular-nums', phone: { fontSize: '2xs' } }),
  unread: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, fontSize: 'xs', color: 'fg-muted', '& > p': { margin: 0 } }),
  unreadTitle: css.class({ fontWeight: 'semibold' }),
  rulesBlock: css.class({ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 0.25 }),
  rules: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.25,
    margin: 0,
    paddingLeft: 0,
    listStyle: 'none',
    fontSize: '3xs',
    color: 'fg',
  }),
  footLink: css.class({
    flex: 'none',
    minHeight: '24px',
    paddingInline: 0,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'accent-ink',
    font: 'inherit',
    fontSize: 'xs',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    '&:focus-visible': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent' },
    touch: { minHeight: '44px' },
  }),
}

const Model = Schema.Struct({
  chips: Schema.Array(Chip),
  now: Schema.Number,
  /** The account cards are open, against the chip in `cardsFor`. */
  open: Schema.Boolean,
  cardsFor: Schema.String,
  /** The chip whose hover card shows, `''` for none. */
  tip: Schema.String,
  thread: Schema.String,
  prefs: Prefs,
  /** The chip the menu is for, `''` when it is closed. */
  menuFor: Schema.String,
  menuOpen: Schema.Boolean,
  /** Preferences picked in the menu, applied when it has closed (Hide takes away the chip the menu is anchored to). */
  pending: Schema.NullOr(Prefs),
  /** The page's own preference changes so far: a read that started before the last one keeps the page's preferences. */
  prefsEdits: Schema.Number,
  /** The add-account dialog is open. */
  adding: Schema.Boolean,
  /** The cards' provider filter: `all` or an account kind. */
  provider: Schema.String,
  /** A refresh the person asked for runs: its icon spins until the readings land. */
  refreshing: Schema.Boolean,
  /** The list of accounts hidden by the person is unfolded. */
  hiddenOpen: Schema.Boolean,
  /** The budget rules on accounts, as sentences (`LoadRules`). */
  rules: Schema.Array(AccountRule),
  /** `ai-accounts.statusBar`: `known` hides the accounts whose quota the bar cannot name, `all` draws every account. */
  bar: BarMode,
  /** How many chips the bar's one line takes (`FitChips`); `null` before its first measurement, which folds nothing. */
  fit: Schema.NullOr(Schema.Number),
  /** The "+N" chip's list of the accounts it holds is open. */
  overflowOpen: Schema.Boolean,
  /** The status bar's element id (`FoundBar`): what the cards open against, `''` for the chips' own row. */
  barId: Schema.String,
})

/** The add-account dialog the AI accounts panel opens too, loaded with the first press of +. */
export const AddAccountChild = Component.lazy('AddAccountDialog', () => import('./add-account.ts').then(module => module.AddAccountDialog))

/** A chip's provider mark, from the one brand set every page draws. */
const chipMark = <M>(h: Html.Tags<M>, each: Chip) =>
  BrandMarks.mark(h, { brand: BrandMarks.of({ kind: each.kind, provider: each.provider }) ?? 'key', size: 'sm', label: AccountNames.product(each) })

const planLabel = AccountParts.planLabel

/**
 * One account as dshfiles' quota card draws it (`usage-overview.tsx` `AccountUsageCard`, owner round 35 r35-img5): the
 * mark, the name, OFF, the plan badge and the limit-reached badge; each window's label and what is left, its bar and
 * its reset; extra usage; the budget rules that hold it, with Budgets to configure them; when it was read; and the
 * Enable account switch under a rule, at full strength while the rest of an account that is off steps back.
 */
const quotaCard = <M>(
  h: Html.Tags<M>,
  input: {
    readonly chip: Chip
    readonly now: number
    readonly onToggleEnabled: M
    readonly onBudgets: M
    /** Its own "Updated …" line: the cards say it once in their foot, and a card only when its reading lags (default on). */
    readonly updated?: boolean
  },
) => {
  const each = input.chip
  const full = each.exhausted || each.windows.some(window => QuotaSummary.isSpent(window, input.now))
  return h.article
    .key(each.id)
    .class(styles.card)
    .attr('data-account-card', each.id)
    .attr('data-limit', full && each.enabled ? '' : undefined)
    .attr('data-disabled', each.enabled ? undefined : '')
    .children(
      // The switch ends the name's line, as a list of integrations toggles each row in place: no row of its own.
      h.div.class(styles.cardHead).children(
        chipMark(h, each),
        h.p.class(styles.cardName).attr('data-part', 'account-card-name').children(each.name),
        ...(each.plan === null
          ? []
          : [
              h.span
                .class(styles.plan)
                .attr('data-part', 'account-plan')
                .attr('data-tip', `Subscription plan: ${planLabel(each.plan)}`)
                .children(planLabel(each.plan)),
            ]),
        ...(full && each.enabled ? [h.span.class(styles.badge).attr('data-part', 'account-limit').children('Limit reached')] : []),
        AccountParts.switchControl(h, {
          id: `account-enable-${each.id}`,
          label: each.enabled ? `Turn off ${each.name}` : `Turn on ${each.name}`,
          checked: each.enabled,
          onToggle: input.onToggleEnabled,
          showLabel: false,
          size: 'small',
        })
          .attr('data-account-enable', each.id)
          .attr('data-tip', each.enabled ? 'On · used for model routing' : 'Off · not used for model routing'),
      ),
      h.div
        .class(styles.cardBody)
        .attr('data-part', 'account-card-body')
        .children(
          ...(each.windows.length === 0
            ? [
                h.div
                  .class(styles.unread)
                  .attr('data-part', 'account-unread')
                  .children(h.p.class(styles.unreadTitle).children(each.signedOut ? 'Sign in again' : 'Quota unavailable'), h.p.children(unreadWords(each))),
              ]
            : each.windows.map(window => QuotaWindowView.row(h, { window, now: input.now, dense: true }))),
          ...(each.extra === null || !each.extra.enabled
            ? []
            : [QuotaWindowView.amountRow(h, { label: 'Extra usage', amount: extraAmount(each.extra), used: extraUsed(each.extra), part: 'account-extra' })]),
          ...(each.rules.length === 0
            ? []
            : [
                h.div.class(styles.rulesBlock).children(
                  h.ul
                    .class(styles.rules)
                    .attr('data-part', 'account-rules')
                    .children(
                      ...each.rules.map(rule =>
                        h.li
                          .key(rule.words)
                          .class(rule.exhausted ? toneText.critical : '')
                          .attr('data-rule', rule.exhausted ? 'exhausted' : 'ok')
                          .children(rule.words),
                      ),
                    ),
                  h.button.attr('type', 'button').attr('data-part', 'account-budgets').class(styles.footLink).on('click', input.onBudgets).children('Budgets'),
                ),
              ]),
          // What uses it now, on one muted line: two loose lines read as two facts of equal weight.
          ...((uses: ReadonlyArray<string>) =>
            uses.length === 0 ? [] : [h.p.class(styles.note).attr('data-part', 'account-uses').children(uses.join(' · '))])([
            ...(each.inUse ? ['In use by this thread'] : []),
            ...(each.working === 0 ? [] : [workingWords(each.working)]),
          ]),
          ...(input.updated === false
            ? []
            : [
                h.p
                  .class(styles.note)
                  .attr('data-part', 'account-updated')
                  .children(QuotaWindowView.updated({ checkedAt: each.checkedAt, now: input.now })),
              ]),
        ),
    )
}

/** The status bar's account card, for the pages and tests that draw one on its own. */
export class QuotaCard {
  static readonly card = quotaCard
}

/** One account's card data: what `QuotaCard.card` draws. */
export type QuotaChip = Chip

const StatusDef = Html.component({ name: 'AccountStatus', model: Model, message: Message, events: IslandEvents })

export const AccountStatusNoDeps = StatusDef.make({
  init: $ =>
    $.set({
      chips: [],
      now: 0,
      open: false,
      cardsFor: '',
      tip: '',
      thread: '',
      prefs: defaultPrefs,
      menuFor: '',
      menuOpen: false,
      pending: null,
      prefsEdits: 0,
      adding: false,
      provider: 'all',
      refreshing: false,
      hiddenOpen: false,
      rules: [],
      bar: defaultBar,
      fit: null,
      overflowOpen: false,
      barId: '',
    }).run(LoadAccounts.make({ edits: 0 }), LoadRules.make(), RefreshAccounts.make({ edits: 0 })),
  update: {
    // A read that started before the page's last change answers with the preferences that change replaced.
    Loaded: ($, { chips, now, thread, prefs, edits, bar }) =>
      $.evolve({ chips, now, thread, prefs: edits === $.model.prefsEdits ? prefs : $.model.prefs, bar: bar ?? defaultBar, refreshing: false }),
    // The bar measured its own line: the chips past that count fold into "+N".
    Fitted: ($, { shown }) => $.evolve({ fit: shown }),
    ToggledOverflow: ($, { open }) => $.evolve({ overflowOpen: open }),
    FoundBar: ($, { id }) => $.evolve({ barId: id }),
    Resized: ($, { width, height }) => {
      const prefs = { ...$.model.prefs, size: clampSize({ width, height }) }
      return $.evolve({ prefs, prefsEdits: $.model.prefsEdits + 1 }).run(SavePrefs.make({ prefs }))
    },
    NudgedSize: ($, { dw, dh }) => {
      const from = $.model.prefs.size ?? defaultSize
      const prefs = { ...$.model.prefs, size: clampSize({ width: from.width + dw, height: from.height + dh }) }
      return $.evolve({ prefs, prefsEdits: $.model.prefsEdits + 1 }).run(SavePrefs.make({ prefs }))
    },
    LoadedRules: ($, { rules }) => $.evolve({ rules }),
    OpenedChipMenu: ($, { account }) => $.evolve({ menuFor: account, menuOpen: true, open: false, tip: '' }),
    ToggledChipMenu: ($, { open }) => $.evolve({ menuOpen: open && $.model.menuFor !== '' }),
    PickedChipAction: ($, { value }) => {
      const account = $.model.menuFor
      const closed = $.evolve({ menuOpen: false })
      if (account === '') return closed
      if (value === 'use' || value === 'release')
        return $.model.thread === '' ? closed : closed.run(UseForThread.make({ thread: $.model.thread, account, release: value === 'release' }))
      const shown = orderedChips($.model.chips, $.model.prefs, $.model.now)
        .filter(chip => !$.model.prefs.hidden.includes(chip.id))
        .map(chip => chip.id)
      const prefs = nextPrefs($.model.prefs, value, account, shown)
      return $.evolve({ menuOpen: false, pending: prefs })
    },
    // Drawn as the menu settles closed, then written: the read after the write answers with the same preferences.
    SettledChipMenu: ($, { open }) =>
      open || $.model.pending === null
        ? $.evolve({})
        : $.evolve({ prefs: $.model.pending, pending: null, prefsEdits: $.model.prefsEdits + 1 }).run(SavePrefs.make({ prefs: $.model.pending })),
    Failed: $ => $.evolve({ chips: [], open: false, refreshing: false, overflowOpen: false }),
    Refreshed: $ => $.run(LoadAccounts.make({ edits: $.model.prefsEdits })),
    Ticked: $ => $.run(RefreshAccounts.make({ edits: $.model.prefsEdits })),
    Clicked: ($, { account }) =>
      $.model.open && $.model.cardsFor === account
        ? $.evolve({ open: false })
        : $.evolve({ open: true, cardsFor: account, tip: '', overflowOpen: false }).run(RefreshAccounts.make({ edits: $.model.prefsEdits }), LoadRules.make()),
    ClosedCards: $ => $.evolve({ open: false, hiddenOpen: false }),
    PressedAddAccount: $ => $.evolve({ open: false, adding: true, tip: '' }),
    ClosedAddAccount: ($, { added }) =>
      added === '' ? $.evolve({ adding: false }) : $.evolve({ adding: false }).run(LoadAccounts.make({ edits: $.model.prefsEdits })),
    Hovered: ($, { account }) => ($.model.open || $.model.menuOpen ? $.evolve({}) : $.evolve({ tip: account })),
    Unhovered: ($, { account }) => ($.model.tip === account ? $.evolve({ tip: '' }) : $.evolve({})),
    ToggledEnabled: ($, { account }) => {
      const enabled = !($.model.chips.find(chip => chip.id === account)?.enabled ?? true)
      return $.evolve({ chips: $.model.chips.map(chip => (chip.id === account ? { ...chip, enabled } : chip)) }).run(SetEnabled.make({ account, enabled }))
    },
    PickedProvider: ($, { provider }) => $.evolve({ provider }),
    PressedRefresh: $ => ($.model.refreshing ? $.evolve({}) : $.evolve({ refreshing: true }).run(RefreshAccounts.make({ edits: $.model.prefsEdits }))),
    PressedSettings: $ => $.evolve({ open: false }).emit(IslandEvents.OpenPanel({ kind: 'ai-accounts', params: {} })),
    ToggledHiddenList: $ => $.evolve({ hiddenOpen: !$.model.hiddenOpen }),
    ShowedHidden: ($, { account }) => {
      const prefs = { ...$.model.prefs, hidden: $.model.prefs.hidden.filter(id => id !== account) }
      return $.evolve({ prefs, prefsEdits: $.model.prefsEdits + 1 }).run(SavePrefs.make({ prefs }))
    },
    PressedBudgets: $ => $.evolve({ open: false }).emit(IslandEvents.RunCommand({ command: 'settings.section', input: { section: 'plugin:budgets' } })),
  },
  // A minute is the countdown's grain; the refresh re-reads only accounts whose reading outlived the plugin's quota TTL.
  subscriptions: () => [
    Subscription.make('tick', Stream.tick('60 seconds').pipe(Stream.map(() => Message.Ticked()))),
    Subscription.make('focused', Stream.unwrap(FocusedThread.use(focused => Effect.succeed(focused.switches(() => Message.Refreshed()))))),
    // A write anywhere (the AI accounts panel, the CLI, an agent, another page) shows here at once: the accounts' own
    // writes, and the two settings the bar draws from.
    Subscription.make(
      'changes',
      changeSignals({ watch: [accountsWatch.id], settings: key => key === prefsKey || key === barKey }).pipe(Stream.map(() => Message.Refreshed())),
    ),
  ],
  view: (h, model) => {
    const ordered = orderedChips(model.chips, model.prefs, model.now)
    const shown = ordered.filter(chip => !model.prefs.hidden.includes(chip.id))
    const hiddenCount = ordered.length - shown.length
    if (ordered.length === 0) return h.span([])
    // `ai-accounts.statusBar`: an account whose quota the bar cannot name (nothing read yet, a CLI that reports no
    // usage, a reading whose windows all reset since) takes none of the few chip places the one line has.
    const listed = model.bar === 'all' ? shown : shown.filter(each => QuotaSummary.hasKnownQuota(quotaOf(each), model.now))
    // The chips the bar's one line takes (`FitChips`); before its first measure nothing folds.
    const drawn = listed.slice(0, Math.min(model.fit ?? listed.length, listed.length))
    const folded = listed.slice(drawn.length)
    const mark = (each: Chip) => chipMark(h, each)
    const shortNames = shortNamesOf(model.chips)
    const tipLines = (each: Chip) => [
      h.span.class(styles.tipName).children(each.name),
      ...(each.enabled ? [] : [h.span.children('Off · not used for model routing')]),
      ...(each.windows.length === 0
        ? [h.span.children(unreadWords(each))]
        : each.windows.map(window => h.span.key(window.id).attr('data-tip-window', window.id).children(QuotaSummary.windowLine(window, model.now)))),
      ...(each.extra === null || !each.extra.enabled ? [] : [h.span.children(`Extra usage: ${extraAmount(each.extra)}`)]),
      ...(each.inUse ? [h.span.children('In use by this thread')] : []),
      ...(each.working === 0 ? [] : [h.span.children(workingWords(each.working))]),
    ]
    const chip = (each: Chip) => {
      const segment = QuotaSummary.segment(quotaOf(each), model.now)
      return Tooltip(h, {
        key: `tip-${each.id}`,
        props: {
          open: model.tip === each.id && !model.open && !model.menuOpen,
          side: 'top',
          align: 'start',
          sideOffset: 6,
          delay: 300,
          describesTrigger: true,
          collisionPadding: 8,
        },
        onEmit: {
          RequestedOpen: () => Message.Hovered({ account: each.id }),
          RequestedClose: () => Message.Unhovered({ account: each.id }),
        },
        view: tip =>
          h.span
            .key(each.id)
            .class(styles.slot)
            .children(
              // The chip is the chip menu's trigger (ui-kit's `MenuTrigger`): a press opens the cards, and the menu,
              // opened by a right click (the Menu key and Shift+F10 send one too), hangs from the chip it was opened on.
              tip
                .trigger(
                  MenuTrigger(h, {
                    element: h.button
                      .attr('type', 'button')
                      .attr('id', chipId(each.id))
                      .attr('data-account-chip', each.id)
                      .attr('data-in-use', each.inUse ? '' : undefined)
                      .attr('data-off', each.enabled ? undefined : '')
                      .attr('data-tone', segment.tone)
                      .attr('data-pinned', model.prefs.pinned.includes(each.id) ? '' : undefined)
                      .attr('aria-label', each.name)
                      .attr('aria-expanded', model.open && model.cardsFor === each.id ? 'true' : 'false')
                      .class(styles.chip)
                      .on('contextmenu', Message.OpenedChipMenu({ account: each.id }), { preventDefault: true }),
                    props: { open: model.menuOpen && model.menuFor === each.id, popupId: 'account-chip-menu' },
                    onPress: Message.Clicked({ account: each.id }),
                  }),
                )
                .children(
                  mark(each),
                  h.span
                    .class(model.prefs.shortNames ? styles.name : styles.longName)
                    .children(model.prefs.shortNames ? (shortNames.get(each.id) ?? '') : each.name),
                  // No known percentage, no meter: a mark and a word, never an empty bar that reads as a spent account.
                  ...(segment.metered
                    ? [
                        h.span
                          .class(styles.meter)
                          .attr('data-part', 'account-meter')
                          .attr('aria-hidden', 'true')
                          .children(h.span.class(styles.fill, toneFill[segment.tone]).style({ width: `${segment.fill}%` })),
                      ]
                    : []),
                  h.span.class(toneText[segment.tone]).attr('data-part', 'account-words').children(segment.words),
                  ...(segment.reset === null ? [] : [h.span.class(styles.reset).attr('data-part', 'account-reset').children(`· ${segment.reset}`)]),
                  ...(each.working === 0
                    ? []
                    : [
                        h.span
                          .class(styles.working)
                          .attr('data-part', 'account-working')
                          .attr('aria-label', workingWords(each.working))
                          .children(`${each.working}`),
                      ]),
                ),
              tip.positioner(h.div.class(styles.floating)).children(
                tip
                  .popup(h.div.class(styles.tip))
                  .attr('data-part', 'account-tip')
                  .attr('data-account-tip', each.id)
                  .children(...tipLines(each)),
              ),
            ),
      })
    }
    const target = model.chips.find(chip => chip.id === model.menuFor)
    const at = shown.findIndex(chip => chip.id === model.menuFor)
    const pinned = (chip: Chip) => model.prefs.pinned.includes(chip.id)
    const sameBand = (a?: Chip, b?: Chip) =>
      a !== undefined && b !== undefined && pinned(a) === pinned(b) && (pinned(a) || tierOf(a, model.now) === tierOf(b, model.now))
    const entries = [
      ...(target === undefined || model.thread === ''
        ? []
        : [
            target.chosen
              ? { value: 'release', label: 'Stop using it for this thread', disabled: false }
              : { value: 'use', label: 'Use this account for this thread', disabled: !target.enabled },
          ]),
      model.prefs.pinned.includes(model.menuFor) ? { value: 'unpin', label: 'Unpin from the status bar' } : { value: 'pin', label: 'Pin to the status bar' },
      { value: 'left', label: 'Move left', disabled: at <= 0 || !sameBand(shown[at], shown[at - 1]) },
      { value: 'right', label: 'Move right', disabled: at === -1 || at >= shown.length - 1 || !sameBand(shown[at], shown[at + 1]) },
      { value: 'hide', label: `Hide ${target?.name ?? 'this account'}` },
      { value: 'show-hidden', label: `Show all hidden (${hiddenCount})`, disabled: hiddenCount === 0 },
      { value: 'short-names', label: model.prefs.shortNames ? 'Hide short names' : 'Show short names' },
    ]
    const menu = Menu(h, {
      key: 'chip-menu',
      props: {
        open: model.menuOpen,
        id: 'account-chip-menu',
        triggerId: model.menuFor === '' ? null : chipId(model.menuFor),
        side: 'top',
        align: 'start',
        items: entries.map(entry => ({ value: entry.value, label: entry.label, disabled: entry.disabled === true })),
      },
      onEmit: {
        Picked: ({ value }) => Message.PickedChipAction({ value }),
        Highlighted: () => undefined,
        RequestedQuery: () => undefined,
        Settled: ({ open }) => Message.SettledChipMenu({ open }),
        RequestedOpen: () => Message.ToggledChipMenu({ open: true }),
        RequestedClose: () => Message.ToggledChipMenu({ open: false }),
      },
      view: parts =>
        h.div
          .class(styles.row)
          .attr('id', rowId)
          .attr('data-part', 'account-status')
          .children(
            ...drawn.map(chip),
            // The chips the one line has no room for: one "+N" chip names them, and its popover lists them.
            ...(folded.length === 0
              ? []
              : [
                  h.button
                    .attr('type', 'button')
                    .attr('id', overflowId)
                    .attr('data-part', 'account-overflow')
                    .attr('aria-haspopup', 'dialog')
                    .attr('aria-expanded', String(model.overflowOpen))
                    .attr('aria-label', `${folded.length} more accounts`)
                    .attr('data-tip', `${folded.length} more accounts`)
                    .attr('data-tip-side', 'top')
                    .class(styles.chip)
                    .on('click', Message.ToggledOverflow({ open: !model.overflowOpen }))
                    .children(`+${folded.length}`),
                ]),
            // Every chip hidden: one quiet button brings them back, so the bar never loses its way to them.
            ...(shown.length === 0
              ? [
                  h.button
                    .attr('type', 'button')
                    .class(styles.chip)
                    .attr('data-part', 'account-hidden')
                    .on('click', Message.PickedChipAction({ value: 'show-hidden' }))
                    .children(`${hiddenCount} hidden`),
                ]
              : []),
            parts.positioner(h.div.class(styles.floating)).children(
              parts
                .popup(h.div.class(styles.menuPopup))
                .attr('aria-label', target === undefined ? 'Account chip' : `${target.name} chip`)
                .children(
                  ...entries.map(entry =>
                    parts.item({ element: h.div, value: entry.value }).class(styles.menuEntry).attr('data-chip-action', entry.value).children(entry.label),
                  ),
                ),
            ),
          ),
    })
    // The cards (dshfiles' UsageOverview): the provider filter, grouped by provider with the least left first; the
    // accounts the person hid fold into "N hidden by you".
    const providers = accountKinds.filter(kind => model.chips.some(chip => chip.kind === kind))
    const activeProvider = model.provider !== 'all' && !providers.some(kind => kind === model.provider) ? 'all' : model.provider
    const inProvider = model.chips.filter(chip => activeProvider === 'all' || chip.kind === activeProvider)
    const shownCards = byRemaining(
      inProvider.filter(chip => !model.prefs.hidden.includes(chip.id)),
      model.now,
    )
    const hiddenCards = inProvider.filter(chip => model.prefs.hidden.includes(chip.id))
    // One "Updated …" for the cards, from the newest reading; a card whose reading lags it by more than a refresh says
    // its own (Opus, council r1: every card repeated the same line).
    const newest = Math.max(0, ...shownCards.map(each => each.checkedAt ?? 0))
    const lags = (each: Chip) => each.checkedAt !== null && newest - each.checkedAt > lagAllowance
    const providerTab = (provider: 'all' | AccountKind) =>
      h.button
        .key(provider)
        .attr('type', 'button')
        .attr('aria-pressed', String(activeProvider === provider))
        .attr('aria-label', provider === 'all' ? 'All' : kindNames[provider])
        .attr('data-tip', provider === 'all' ? undefined : kindNames[provider])
        .attr('data-account-provider', provider)
        .class(styles.providerTab)
        .on('click', Message.PickedProvider({ provider }))
        .children(
          provider === 'all'
            ? 'All'
            : BrandMarks.mark(h, { brand: BrandMarks.of({ kind: provider, provider: null }) ?? 'key', size: 'sm', label: kindNames[provider] }),
        )
    // The account cards: a popover in the top layer, against the row as DSH's opens against its strip.
    const cards = Popover(h, {
      key: 'account-cards',
      props: {
        open: model.open,
        id: 'account-cards',
        triggerId: model.cardsFor === '' ? null : chipId(model.cardsFor),
        // DSH's cards open from the bar's left end, whichever chip was pressed; outside a bar, from the chips' row.
        anchor: model.barId === '' ? rowId : model.barId,
        side: 'top',
        align: 'start',
        sideOffset: 6,
        alignOffset: model.barId === '' ? 0 : 6,
        collisionPadding: 8,
      },
      onEmit: {
        RequestedOpen: () => undefined,
        RequestedClose: () => Message.ClosedCards(),
        Settled: () => undefined,
      },
      view: popover => {
        const portal = popover.portal(h.dialog.class(styles.floating))
        return h.span.onMount(FindBar({}).pipe(Mount.map(id => Message.FoundBar({ id })))).children(
          ...(portal === undefined
            ? []
            : [
                portal.children(
                  popover.positioner(h.div.class(styles.floating)).children(
                    popover
                      .popup(h.div.class(styles.popover))
                      .attr('aria-label', 'AI account usage')
                      .attr('data-part', 'account-cards')
                      .style(
                        model.prefs.size === undefined
                          ? {}
                          : {
                              width: `min(${model.prefs.size.width}px, calc(100vw - 16px))`,
                              height: `min(${model.prefs.size.height}px, calc(100vh - 56px))`,
                              maxHeight: 'none',
                            },
                      )
                      .children(
                        h.button
                          .attr('type', 'button')
                          .attr('aria-label', 'Resize the account cards')
                          .attr('data-tip', 'Drag to resize · arrow keys')
                          .attr('data-part', 'account-cards-grip')
                          .class(styles.grip)
                          .onMount(ResizeCards({}).pipe(Mount.map(size => Message.Resized(size))))
                          .on('keydown', ({ key }) => {
                            const step = nudges.get(key)
                            return step === undefined ? undefined : Message.NudgedSize(step)
                          }),
                        h.div.class(styles.cardsHead).children(
                          h.div
                            .class(styles.providers)
                            .attr('role', 'group')
                            .attr('aria-label', 'Provider')
                            .children(providerTab('all'), ...providers.map(providerTab)),
                          h.button
                            .attr('type', 'button')
                            .attr('aria-label', model.refreshing ? 'Refreshing usage' : 'Refresh usage')
                            .attr('data-tip', 'Refresh usage')
                            .attr('data-tip-side', 'bottom')
                            .attr('data-part', 'account-refresh')
                            .attr('aria-busy', model.refreshing ? 'true' : undefined)
                            .class(styles.addButton)
                            .on('click', Message.PressedRefresh())
                            .children(
                              model.refreshing
                                ? h.span.class(styles.refreshing).attr('aria-hidden', 'true')
                                : h.span.class(panelGlyphs.refresh, styles.toolGlyph).attr('aria-hidden', 'true'),
                            ),
                          h.button
                            .attr('type', 'button')
                            .attr('aria-label', 'Add account')
                            .attr('aria-haspopup', 'dialog')
                            .attr('data-tip', 'Add account')
                            .attr('data-tip-side', 'bottom')
                            .attr('data-part', 'account-add')
                            .class(styles.addButton)
                            .on('click', Message.PressedAddAccount())
                            .children(h.span.class(panelGlyphs.plus, styles.toolGlyph).attr('aria-hidden', 'true')),
                          h.button
                            .attr('type', 'button')
                            .attr('aria-label', 'AI account settings')
                            .attr('data-tip', 'AI account settings')
                            .attr('data-tip-side', 'bottom')
                            .attr('data-part', 'account-settings')
                            .class(styles.addButton)
                            .on('click', Message.PressedSettings())
                            .children(h.span.class(panelGlyphs.settings, styles.toolGlyph).attr('aria-hidden', 'true')),
                        ),
                        h.div
                          .class(styles.cardsGrid)
                          .attr('data-part', 'account-cards-grid')
                          .children(
                            ...(shownCards.length === 0
                              ? [
                                  h.p
                                    .class(styles.emptyCards)
                                    .children(hiddenCards.length === 0 ? 'No saved account for this provider.' : 'No account to show.'),
                                ]
                              : shownCards.map(each =>
                                  quotaCard(h, {
                                    chip: {
                                      ...each,
                                      rules: model.rules
                                        .filter(rule => rule.account === each.id)
                                        .map(rule => ({ words: rule.words, exhausted: rule.exhausted })),
                                    },
                                    now: model.now,
                                    onToggleEnabled: Message.ToggledEnabled({ account: each.id }),
                                    onBudgets: Message.PressedBudgets({ account: each.id }),
                                    updated: lags(each),
                                  }),
                                )),
                          ),
                        ...(newest === 0
                          ? []
                          : [
                              h.p
                                .class(styles.cardsFoot)
                                .attr('data-part', 'account-cards-updated')
                                .children(QuotaWindowView.updated({ checkedAt: newest, now: model.now })),
                            ]),
                        ...(hiddenCards.length === 0
                          ? []
                          : [
                              h.div
                                .class(styles.hiddenFoot)
                                .attr('data-part', 'account-hidden-list')
                                .children(
                                  h.button
                                    .attr('type', 'button')
                                    .attr('aria-expanded', String(model.hiddenOpen))
                                    .class(styles.hiddenToggle)
                                    .on('click', Message.ToggledHiddenList())
                                    .children(
                                      h.span.children(`${hiddenCards.length} hidden by you`),
                                      h.span.class(panelGlyphs.chevronDown, styles.chevron).attr('aria-hidden', 'true'),
                                    ),
                                  ...(model.hiddenOpen
                                    ? [
                                        h.ul.class(styles.hiddenRows).children(
                                          ...hiddenCards.map(each =>
                                            h.li
                                              .key(each.id)
                                              .class(styles.hiddenRow)
                                              .children(
                                                chipMark(h, each),
                                                h.span.class(styles.hiddenName).children(each.name),
                                                h.button
                                                  .attr('type', 'button')
                                                  .attr('data-account-show', each.id)
                                                  .class(styles.footLink)
                                                  .on('click', Message.ShowedHidden({ account: each.id }))
                                                  .children('Show'),
                                              ),
                                          ),
                                        ),
                                      ]
                                    : []),
                                ),
                            ]),
                      ),
                  ),
                ),
              ]),
        )
      },
    })
    // The "+N" chip's list: the accounts the bar's one line had no room for, each with the words its chip carries.
    const overflowList = Popover(h, {
      key: 'account-overflow',
      props: {
        open: model.overflowOpen && folded.length > 0,
        id: 'account-overflow-list',
        triggerId: overflowId,
        anchor: overflowId,
        side: 'top',
        align: 'end',
        sideOffset: 6,
        collisionPadding: 8,
      },
      onEmit: {
        RequestedOpen: () => undefined,
        RequestedClose: () => Message.ToggledOverflow({ open: false }),
        Settled: () => undefined,
      },
      view: popover => {
        const portal = popover.portal(h.dialog.class(styles.floating))
        return h.span.children(
          ...(portal === undefined
            ? []
            : [
                portal.children(
                  popover.positioner(h.div.class(styles.floating)).children(
                    popover
                      .popup(h.div.class(styles.menuPopup))
                      .attr('aria-label', 'More accounts')
                      .attr('data-part', 'account-overflow-list')
                      .children(
                        ...folded.map(each => {
                          const segment = QuotaSummary.segment(quotaOf(each), model.now)
                          return h.div
                            .key(each.id)
                            .class(styles.overflowRow)
                            .attr('data-account-overflow-row', each.id)
                            .children(
                              chipMark(h, each),
                              h.span.class(styles.overflowName).children(each.name),
                              h.span.class(styles.overflowWords, segment.tone === 'ok' ? '' : toneText[segment.tone]).children(segment.words),
                            )
                        }),
                      ),
                  ),
                ),
              ]),
        )
      },
    })
    return h.div
      .class(styles.wrap)
      .onMount(FitChips({}).pipe(Mount.map(shown => Message.Fitted({ shown }))))
      .children(
        menu,
        cards,
        overflowList,
        model.adding &&
          AddAccountChild(h, {
            key: 'add-account',
            props: { scope: 'account-status-add' },
            onEmit: event => Message.ClosedAddAccount({ added: event.added }),
          }),
      )
  },
})

/** The chips on Effect UI: the read goes through the page's connection. */
// `local`: the reads take this instance's `IslandParams` (its focused thread), never a sibling island's.
export const AccountStatus = AccountStatusNoDeps.pipe(
  Component.provide(
    [
      LoadAccounts.layer.pipe(Layer.provide(FocusedThread.layer)),
      RefreshAccounts.layer.pipe(Layer.provide(FocusedThread.layer)),
      FocusedThread.layer,
      LoadRules.layer,
      SetEnabled.layer,
      SavePrefs.layer,
      UseForThread.layer,
    ],
    { local: true },
  ),
)

export { Message as AccountStatusMessage }

export default { component: AccountStatus, events: IslandEvents } satisfies IslandModule
