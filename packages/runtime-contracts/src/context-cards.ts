import { Clock, Effect, Option, Schema } from 'effect'
import { FieldPath, fieldOf } from './status-items.ts'
import { TextKit } from './text.ts'

/**
 * A card of the thread's context column as data (`ContextCard`, golden rule 16) and the one reader that evaluates it, in
 * a module of its own: the web column, the phone's status strip and `notre ui context-cards` all draw a card from
 * `ContextCards.view`, so a thin client imports this without the rest of the UI contracts.
 *
 * t3code's and Claude's right-side cards (owner round 39): where the thread runs, its changes, its subagents, its plan,
 * its checks. A plugin declares what it knows; the column decides nothing about any of them.
 */

const JsonObject = Schema.Record(Schema.String, Schema.Json)
type JsonObject = typeof JsonObject.Type

/**
 * Templates over a JSON answer (`{run.summary}`, `{count} running`): the first whose every field fills is drawn. A path
 * may carry `|plural:one|many` (`{counts.waiting|plural:question waits|questions wait}`), which writes the number and
 * the form that agrees with it.
 */
const Templates = Schema.NonEmptyArray(Schema.NonEmptyString)

/** How a card's work is done: `answered` once every question it lists is answered. */
const SettledAs = Schema.Literals(['answered'])

const PageCommandId = Schema.String.check(Schema.isPattern(/^page(\.[a-z][a-z0-9]*){2,}$/))

/**
 * One test over the answer: the field `field` names `equals` a value, or, without `equals`, holds something (a non-empty
 * list or text, `true`, a number other than 0, an object).
 */
const Check = Schema.Struct({ field: FieldPath, equals: Schema.optionalKey(Schema.Union([Schema.String, Schema.Number, Schema.Boolean])) })
type Check = typeof Check.Type

/**
 * A card with no code of its own: `query` is read with `{threadId}` (the thread the column shows) and `{since}` (when this
 * viewer last read it, `threads.seen`; left out for a first visit) in its `input`, re-read on every `watch` event. The card
 * shows while `has` holds (default: always, once the query answers); `needs` says it needs the person now, and `reason` the
 * words the column's attention line shows. `summary` is its one line (the folded card, the phone's strip); `{count}` is
 * the number of rows. `delta` is what changed since the viewer last read the thread ("2 done since you looked"), drawn
 * beside the title: the entries of `list` (default: the answer itself; an answer that is no list is one entry) whose `at` (epoch ms) is later than
 * `{since}`, counted into `label`'s `{count}`; nothing on a first visit or with none newer. `facts` are fixed
 * label and value lines (Machine, Branch), each drawn when its value fills, with an optional `tip` (the whole value behind a
 * short one), `copy` text and `open` command (a count opening the view that lists it). `rows` lists the
 * answer's `list` (default: the answer itself), each row's `state` drawn as a mark (`running`, `failed`, `passed`…) and
 * `since` (epoch ms) as a live timer; a press runs `open`, whose string values `{field}` are the row's fields. `actions`
 * are buttons, each shown while its `when` holds, whose `{field}` input values are the answer's fields. `island` names a bundled plugin's `./ui/*` component that draws the body
 * instead of the rows. `rank` orders the cards (lowest first) after the ones that need the person. `strip: false` keeps a
 * card's line out of a phone's one-line strip (where the thread runs rarely changes); the sheet it opens still shows it.
 * `strip: 'phone'` keeps it out of a narrow pane's strip only, where the header already shows the same fact (Land).
 */
export const ContextCard = Schema.TaggedStruct('ContextCard', {
  plugin: Schema.NonEmptyString,
  id: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,39}$/u)),
  title: Schema.NonEmptyString,
  icon: Schema.optionalKey(Schema.String),
  rank: Schema.optionalKey(Schema.Number),
  query: Schema.Struct({ operation: Schema.NonEmptyString, input: Schema.optionalKey(JsonObject), watch: Schema.optionalKey(Schema.NonEmptyString) }),
  has: Schema.optionalKey(Check),
  needs: Schema.optionalKey(Schema.Struct({ ...Check.fields, reason: Templates })),
  /**
   * The quiet counter the card folds to while the thread's run card answers a question in place (`ApprovalView.question`):
   * the question is said once, on the run card, so this card leaves Needs you and does not repeat it ("1 waiting").
   */
  answeredInPlace: Schema.optionalKey(Templates),
  summary: Templates,
  /**
   * The card's work is done while this test holds, and how (`as`): the folded card and the phone's strip wear the
   * check instead of the pending ring, and the strip names the card before its line ("Questions · answered").
   */
  settled: Schema.optionalKey(Schema.Struct({ ...Check.fields, as: SettledAs })),
  delta: Schema.optionalKey(
    Schema.Struct({
      list: Schema.optionalKey(FieldPath),
      at: FieldPath,
      label: Templates,
      /** The whole anchor behind a short count ("since today 18:06, your last visit"): its tip, and a quiet line where it fits. */
      tip: Schema.optionalKey(Templates),
      /** The anchor in the fewest words ("since Sun"), for a phone's one-line strip that has no room for the tip. */
      short: Schema.optionalKey(Templates),
      /** A second count of the same baseline, said after the first ("2 new · 1 answered"): its own list, stamp and words. */
      also: Schema.optionalKey(Schema.Struct({ list: Schema.optionalKey(FieldPath), at: FieldPath, label: Templates })),
    }),
  ),
  facts: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        label: Schema.NonEmptyString,
        value: Templates,
        icon: Schema.optionalKey(Schema.String),
        /** The whole value behind a short one (a folder's path behind its name), shown on hover. */
        tip: Schema.optionalKey(Templates),
        /** What the fact's copy button puts on the clipboard (the path, never the shortened name). */
        copy: Schema.optionalKey(Templates),
        /** The press of the value: a count opens the view that lists it. */
        open: Schema.optionalKey(Schema.Struct({ command: PageCommandId, input: JsonObject })),
      }),
    ).check(Schema.isMaxLength(6)),
  ),
  rows: Schema.optionalKey(
    Schema.Struct({
      list: Schema.optionalKey(FieldPath),
      label: Templates,
      detail: Schema.optionalKey(Templates),
      value: Schema.optionalKey(Templates),
      /**
       * A thin rule with a label before the rows where `field` holds (the newest answer under "Latest answer"): it groups
       * the card's rows into sections instead of one flat list.
       */
      divider: Schema.optionalKey(Schema.Struct({ field: FieldPath, label: Templates })),
      /** Whose the row is: `id` (a participant id, `agent:coder`) picks the tile's tint and shape, `name` its initial. */
      avatar: Schema.optionalKey(Schema.Struct({ id: FieldPath, name: Templates })),
      state: Schema.optionalKey(FieldPath),
      since: Schema.optionalKey(FieldPath),
      /** The row's own timestamp: when it is later than `{since}`, the row reads as new with a dot. */
      newer: Schema.optionalKey(FieldPath),
      open: Schema.optionalKey(Schema.Struct({ command: PageCommandId, input: JsonObject })),
      /**
       * Links beside a row (a commit it was answered with): entries of the row's `list` field (one entry or a list),
       * each drawn with `label` and pressed through `command` with the entry's fields in its `input`.
       */
      links: Schema.optionalKey(Schema.Struct({ list: FieldPath, label: Templates, command: PageCommandId, input: JsonObject })),
    }),
  ),
  actions: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,31}$/u)),
        title: Schema.NonEmptyString,
        icon: Schema.optionalKey(Schema.String),
        command: PageCommandId,
        input: JsonObject,
        when: Schema.optionalKey(Check),
        /** The card's main verb (Land on Changes), drawn filled; the rest stay quiet. At most one reads as primary. */
        primary: Schema.optionalKey(Schema.Boolean),
        /** `false`: a panel action that is one plain button, with no menu of the dock's places beside it. */
        places: Schema.optionalKey(Schema.Boolean),
        /** `true`: a quiet text button with no box, for a way into a fuller view rather than a verb on this card. */
        quiet: Schema.optionalKey(Schema.Boolean),
      }),
    ).check(Schema.isMaxLength(4)),
  ),
  island: Schema.optionalKey(Schema.NonEmptyString),
  strip: Schema.optionalKey(Schema.Union([Schema.Boolean, Schema.Literal('phone')])),
})
export type ContextCard = typeof ContextCard.Type

const CardCommand = Schema.Struct({ command: Schema.String, input: JsonObject })

/** One card as the column draws it: every template filled, every test decided. */
export const ContextCardView = Schema.Struct({
  /** `plugin.id`. */
  id: Schema.String,
  plugin: Schema.String,
  title: Schema.String,
  icon: Schema.NullOr(Schema.String),
  /** Why it needs the person now; null when it does not. */
  needs: Schema.NullOr(Schema.String),
  /** The counter it folds to while the run card answers a question in place; absent when it declares none. */
  answeredInPlace: Schema.optionalKey(Schema.String),
  summary: Schema.NullOr(Schema.String),
  /** How its work is done, when its `settled` test holds; absent while it is not. */
  settled: Schema.optionalKey(SettledAs),
  delta: Schema.NullOr(Schema.String),
  /** The delta's whole anchor, when the card names one: the header's tip and the quiet line under it. */
  deltaTip: Schema.NullOr(Schema.String),
  /** The same anchor in the fewest words ("since Sun"): what a phone's strip shows after its count. */
  deltaShort: Schema.NullOr(Schema.String),
  facts: Schema.Array(
    Schema.Struct({
      label: Schema.String,
      value: Schema.String,
      icon: Schema.NullOr(Schema.String),
      tip: Schema.NullOr(Schema.String),
      copy: Schema.NullOr(Schema.String),
      open: Schema.NullOr(CardCommand),
    }),
  ),
  rows: Schema.Array(
    Schema.Struct({
      label: Schema.String,
      detail: Schema.NullOr(Schema.String),
      value: Schema.NullOr(Schema.String),
      state: Schema.NullOr(Schema.String),
      since: Schema.NullOr(Schema.Number),
      /** Changed since this viewer last read the thread: the row carries a dot, as the panel's rows do. */
      new: Schema.Boolean,
      divider: Schema.NullOr(Schema.String),
      avatar: Schema.NullOr(Schema.Struct({ id: Schema.String, name: Schema.String })),
      open: Schema.NullOr(CardCommand),
      links: Schema.Array(Schema.Struct({ label: Schema.String, ...CardCommand.fields })),
    }),
  ),
  actions: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      title: Schema.String,
      icon: Schema.NullOr(Schema.String),
      ...CardCommand.fields,
      primary: Schema.Boolean,
      places: Schema.Boolean,
      quiet: Schema.Boolean,
    }),
  ),
  island: Schema.NullOr(Schema.String),
  /** Where its line belongs in the one-line strip: always, only on a phone, or never. */
  strip: Schema.Literals(['always', 'phone', 'never']),
})
export type ContextCardView = typeof ContextCardView.Type

const isJsonObject = Schema.is(JsonObject)

const at = (value: Schema.Json | undefined, path: string): Schema.Json | undefined => path.split('.').reduce<Schema.Json | undefined>(fieldOf, value)

const holds = (value: Schema.Json | undefined): boolean => {
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'string') return value !== ''
  if (typeof value === 'number') return value !== 0
  if (value !== undefined && isJsonObject(value)) return true
  return value === true
}

const passes = (check: Check | undefined, answer: Schema.Json): boolean => {
  if (check === undefined) return true
  const value = at(answer, check.field)
  return check.equals === undefined ? holds(value) : value === check.equals
}

const textOf = (value: Schema.Json | undefined): string => (typeof value === 'string' ? value : typeof value === 'number' ? String(value) : '')

const templateToken = /\{([A-Za-z_][A-Za-z0-9_.]*)(?:\|plural:([^|{}]+)\|([^|{}]+))?\}/gu

/** The first template whose every `{field}` fills from `values`, or null. */
const filled = (templates: ReadonlyArray<string> | undefined, values: Schema.Json, count: number): string | null => {
  for (const template of templates ?? []) {
    let empty = false
    const text = template.replace(templateToken, (_, path: string, one: string | undefined, many: string | undefined) => {
      const value = path === 'count' ? String(count) : textOf(at(values, path))
      if (value === '') empty = true
      if (one === undefined || many === undefined) return value
      return `${value} ${Number(value) === 1 ? one : many}`
    })
    if (!empty && text.trim() !== '') return text
  }
  return null
}

const whole = /^\{([A-Za-z_][A-Za-z0-9_.]*)\}$/u

/** A command input whose string values `{field}`, at any depth, are fields of `values` (left out when missing), the rest kept. */
const inputOf = (template: Schema.Json, values: Schema.Json): JsonObject => {
  const filledInput: { [key: string]: Schema.Json } = {}
  if (!isJsonObject(template)) return filledInput
  for (const [key, value] of Object.entries(template)) {
    const path = typeof value === 'string' ? whole.exec(value)?.[1] : undefined
    const given = isJsonObject(value) ? inputOf(value, values) : path === undefined ? value : at(values, path)
    if (given !== undefined && given !== null) filledInput[key] = given
  }
  return filledInput
}

/** The query input a card reads with: `{threadId}` the column's thread, `{since}` when this viewer last read it. */
const input = (options: { readonly card: ContextCard; readonly threadId: string; readonly since: number | null }): JsonObject =>
  inputOf(options.card.query.input ?? {}, options.since === null ? { threadId: options.threadId } : { threadId: options.threadId, since: options.since })

/**
 * Whether a stamp is new to a reader whose last read was `since`: later than it, never on a first visit (`since` null).
 * The one rule a card's dots, its delta count and a panel that marks the same rows all read.
 */
const isNew = (options: { readonly at: unknown; readonly since: number | null }): boolean =>
  options.since !== null && typeof options.at === 'number' && options.at > options.since

/** How many entries of the delta's list changed after `since`: none on a first visit. */
const newer = (delta: { readonly list?: string | undefined; readonly at: string }, answer: Schema.Json, since: number | null): number => {
  const listed = delta.list === undefined ? answer : at(answer, delta.list)
  return (Array.isArray(listed) ? listed : listed === undefined ? [] : [listed]).filter(entry => isNew({ at: at(entry, delta.at), since })).length
}

/** The delta's words: each count that moved since the baseline ("2 new · 1 answered"), null when none did. */
const deltaOf = (options: {
  readonly card: ContextCard
  readonly values: Schema.Json
  readonly changed: number
  readonly alsoChanged: number
}): string | null => {
  const delta = options.card.delta
  if (delta === undefined) return null
  const said = [
    options.changed === 0 ? null : filled(delta.label, options.values, options.changed),
    delta.also === undefined || options.alsoChanged === 0 ? null : filled(delta.also.label, options.values, options.alsoChanged),
  ].filter(each => each !== null)
  return said.length === 0 ? null : said.join(' · ')
}

/** One card from its query's answer, or null while it has nothing to say (by default, while the answer holds nothing). */
const answeredInPlaceOf = (card: ContextCard, answer: Schema.Json, count: number): { readonly answeredInPlace?: string } => {
  const text = filled(card.answeredInPlace, answer, count)
  return text === null ? {} : { answeredInPlace: text }
}

/** How the card's work is done, while its `settled` test holds. */
const settledOf = (card: ContextCard, answer: Schema.Json) => {
  if (card.settled === undefined || !passes(card.settled, answer)) return {}
  return { settled: card.settled.as }
}

const view = (options: {
  readonly card: ContextCard
  readonly answer: Schema.Json
  readonly threadId: string
  readonly since?: number | null
  /** Milliseconds since the epoch, for the day a `since` marker names. */
  readonly now: number
}): ContextCardView | null => {
  const { card, answer } = options
  if (card.has === undefined ? !holds(answer) : !passes(card.has, answer)) return null
  const changed = card.delta === undefined ? 0 : newer(card.delta, answer, options.since ?? null)
  const alsoChanged = card.delta?.also === undefined ? 0 : newer(card.delta.also, answer, options.since ?? null)
  const rowsAt = card.rows === undefined ? [] : card.rows.list === undefined ? answer : at(answer, card.rows.list)
  const listed = Array.isArray(rowsAt) ? rowsAt : []
  const rows = card.rows === undefined ? [] : listed.flatMap(row => rowOf(card.rows, row, options.threadId, options.since ?? null))
  const count = rows.length
  // A delta label may name when this viewer last read it (`New since {sinceDay}`), the card's one day marker.
  const deltaValues =
    options.since === null || options.since === undefined
      ? answer
      : Object.assign({}, isJsonObject(answer) ? answer : {}, {
          sinceDay: TextKit.moment({ at: options.since, now: options.now }),
          sinceDayShort: TextKit.shortMoment({ at: options.since, now: options.now }),
        })
  return {
    id: `${card.plugin}.${card.id}`,
    plugin: card.plugin,
    title: card.title,
    icon: card.icon ?? null,
    needs: card.needs !== undefined && passes(card.needs, answer) ? (filled(card.needs.reason, answer, count) ?? card.title) : null,
    ...answeredInPlaceOf(card, answer, count),
    summary: filled(card.summary, answer, count),
    ...settledOf(card, answer),
    delta: deltaOf({ card, values: deltaValues, changed, alsoChanged }),
    deltaTip: card.delta?.tip === undefined || changed + alsoChanged === 0 ? null : filled(card.delta.tip, deltaValues, changed),
    deltaShort: card.delta?.short === undefined || changed + alsoChanged === 0 ? null : filled(card.delta.short, deltaValues, changed),
    facts: (card.facts ?? []).flatMap(fact => {
      const value = filled(fact.value, answer, count)
      if (value === null) return []
      const open = fact.open === undefined ? null : { command: fact.open.command, input: inputOf(fact.open.input, { threadId: options.threadId }) }
      return [{ label: fact.label, value, icon: fact.icon ?? null, tip: filled(fact.tip, answer, count), copy: filled(fact.copy, answer, count), open }]
    }),
    rows,
    actions: (card.actions ?? []).flatMap(action =>
      passes(action.when, answer)
        ? [
            {
              id: action.id,
              title: action.title,
              icon: action.icon ?? null,
              command: action.command,
              input: inputOf(action.input, Object.assign({}, isJsonObject(answer) ? answer : {}, { threadId: options.threadId })),
              primary: action.primary ?? false,
              places: action.places ?? true,
              quiet: action.quiet ?? false,
            },
          ]
        : [],
    ),
    island: card.island ?? null,
    strip: card.strip === 'phone' ? 'phone' : card.strip === false ? 'never' : 'always',
  }
}

/** The entries of a row's link field: none, one, or the list it names. */
const linkEntries = (rows: NonNullable<ContextCard['rows']>, row: Schema.Json): ReadonlyArray<Schema.Json> => {
  if (rows.links === undefined) return []
  const value = at(row, rows.links.list)
  if (Array.isArray(value)) return value
  return value === undefined ? [] : [value]
}

const rowOf = (rows: ContextCard['rows'], row: Schema.Json, threadId: string, viewerSince: number | null): ReadonlyArray<ContextCardView['rows'][number]> => {
  if (rows === undefined) return []
  const label = filled(rows.label, row, 0)
  if (label === null) return []
  const state = rows.state === undefined ? '' : textOf(at(row, rows.state))
  const since = rows.since === undefined ? undefined : at(row, rows.since)
  const newerAt = rows.newer === undefined ? undefined : at(row, rows.newer)
  const divided = rows.divider === undefined || !holds(at(row, rows.divider.field)) ? null : filled(rows.divider.label, row, 0)
  const values: Schema.Json = Object.assign({ threadId }, isJsonObject(row) ? row : {})
  const rowLinks = rows.links
  const entries = linkEntries(rows, row)
  const avatarName = rows.avatar === undefined ? null : filled(rows.avatar.name, row, 0)
  return [
    {
      label,
      detail: filled(rows.detail, row, 0),
      divider: divided,
      avatar: rows.avatar === undefined || avatarName === null ? null : { id: textOf(at(row, rows.avatar.id)), name: avatarName },
      value: filled(rows.value, row, 0),
      state: state === '' ? null : state,
      since: typeof since === 'number' ? since : null,
      new: isNew({ at: newerAt, since: viewerSince }),
      open: rows.open === undefined ? null : { command: rows.open.command, input: inputOf(rows.open.input, values) },
      links:
        rowLinks === undefined
          ? []
          : entries.flatMap(entry => {
              const text = filled(rowLinks.label, entry, 0)
              if (text === null) return []
              return [{ label: text, command: rowLinks.command, input: inputOf(rowLinks.input, Object.assign({ threadId }, isJsonObject(entry) ? entry : {})) }]
            }),
    },
  ]
}

/** What a card shows when its query runs past the read budget: it keeps its place in the column with a quiet marker. */
const unavailable = (card: ContextCard): ContextCardView => ({
  id: `${card.plugin}.${card.id}`,
  plugin: card.plugin,
  title: card.title,
  icon: card.icon ?? null,
  needs: null,
  summary: 'Could not read now',
  delta: null,
  deltaTip: null,
  deltaShort: null,
  facts: [],
  rows: [],
  actions: [],
  island: card.island ?? null,
  strip: card.strip === 'phone' ? 'phone' : card.strip === false ? 'never' : 'always',
})

/** The cards that need the person first, then by rank (default 1000), then by id: the column's order. */
const ordered = (cards: ReadonlyArray<readonly [ContextCardView, number]>): ReadonlyArray<ContextCardView> =>
  [...cards]
    .sort(([left, leftRank], [right, rightRank]) =>
      (left.needs === null) !== (right.needs === null) ? (left.needs === null ? 1 : -1) : leftRank - rightRank || left.id.localeCompare(right.id),
    )
    .map(([card]) => card)

const decodeCard = Schema.decodeUnknownOption(ContextCard)

/** The context cards among `ui.contributions`' entries, decoded; every other entry is left out. */
const of = (entries: ReadonlyArray<unknown>): ReadonlyArray<ContextCard> => entries.flatMap(entry => Option.toArray(decodeCard(entry)))

/**
 * Every card of a thread with something to say now, through `invoke` (an operation by id): `ui.contributions`, then each
 * card's query. A card whose query fails is left out: the column is never worth an error. A query that *dies* is left out
 * too — a thread without a workspace is a normal state (`workspace.root` refuses it with a recovery hint), and a decorative
 * column must never banner the screen it sits under. A card whose query runs past the budget keeps its place with the
 * quiet "Could not read now" line, so a slow query never makes the card set change from one read to the next.
 */
/** How long one card's query may take before the card says "Could not read now": a hung plugin never holds the column. */
const defaultCardTimeoutMillis = 5_000

const read = <E>(
  invoke: (operation: string, input: Schema.Json) => Effect.Effect<unknown, E>,
  options: { readonly threadId: string; readonly since: number | null; readonly timeoutMillis?: number | undefined },
): Effect.Effect<ReadonlyArray<ContextCardView>> =>
  invoke('ui.contributions', {}).pipe(
    Effect.map(answer => of(Array.isArray(answer) ? answer : [])),
    Effect.flatMap(cards => Clock.currentTimeMillis.pipe(Effect.map(now => ({ cards, now })))),
    Effect.flatMap(({ cards, now }) =>
      Effect.forEach(
        cards,
        card =>
          invoke(card.query.operation, input({ card, threadId: options.threadId, since: options.since })).pipe(
            Effect.flatMap(answer => Schema.decodeUnknownEffect(Schema.Json)(answer)),
            Effect.map(answer => view({ card, answer, threadId: options.threadId, since: options.since, now })),
            Effect.timeoutOption(options.timeoutMillis ?? defaultCardTimeoutMillis),
            Effect.map(shown => Option.match(shown, { onNone: () => unavailable(card), onSome: value => value })),
            Effect.catchCause(() => Effect.succeed(null)),
            Effect.map(shown => (shown === null ? [] : [[shown, card.rank ?? 1000] as const])),
          ),
        { concurrency: 'unbounded' },
      ),
    ),
    Effect.map(views => ordered(views.flat())),
    Effect.catchCause(() => Effect.succeed([])),
  )

/** How every client reads a `ContextCard`: its query's input, its view from the answer, and all of a thread's now. */
export class ContextCards {
  static readonly input = input
  static readonly view = view
  static readonly of = of
  static readonly read = read
  static readonly isNew = isNew
}
