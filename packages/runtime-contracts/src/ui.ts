import { contribute } from '@notrecode/kernel/contribution'
import { defineOperation } from '@notrecode/kernel/operation'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { Effect, Schema } from 'effect'
import { ContextCard as ContextCardEntry, ContextCardView } from './context-cards.ts'
import { approvalButtons, approvalFactNames, approvalFacts } from './approval-buttons.ts'
import { DraftSuggestion as DraftSuggestionEntry } from './draft-suggestions.ts'
import { SettingsCategory } from './settings-category.ts'
import { countOf, FieldPath, fieldOf, StatusItem as StatusItemEntry, StatusItemText } from './status-items.ts'

/**
 * The UI plugins contribute, as data any client reads: the named slots and panel kinds (`ui.contributions`), where a
 * contribution's code loads from (`ui.module`), and how the timeline draws a tool's row (`ToolView`). A contracts-only
 * module, so a plugin declares its UI without depending on the layout that draws it.
 */

/**
 * A named slot plugins put UI in. The page's own are in `slotCatalog`; `<area>.<part>` names and `timeline.card:<type>`
 * (one slot per timeline card type) are open, so a plugin can declare a slot of its own and others can fill it.
 * `markdown.inline:<scheme>` draws a `<scheme>:<value>` token a message writes (`jj:kxqpmzvw`) inside its line: the item
 * gets `{ threadId, value, scheme }`, and a token no item claims stays text. `markdown.inline:code` is offered every inline
 * code span no scheme names (`a8c03454`), its text as `value`: an item says which spans it draws with a `matches` clause,
 * and a span no item claims stays code. `markdown.code:<language>` draws a closed fenced block
 * of that language (`mermaid`) in place of its code: the item gets `{ threadId, language, text }`, and a block no item
 * claims stays code. `timeline.part:<kind>` draws a message's `Extension`
 * part of that kind in place of the message's text: the item gets `{ threadId, messageId, at, data }`, `data` the part's
 * JSON as text.
 */
export const SlotName = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]*(\.[a-z][a-zA-Z0-9-]*)+(:[A-Za-z0-9._-]+)?$/))
export type SlotName = typeof SlotName.Type

/** One place a plugin can put UI: its name, the params each item gets as `IslandParams`, and where it draws. */
interface SlotCatalogEntry {
  readonly name: string
  readonly params: ReadonlyArray<string>
  readonly what: string
}

/**
 * Every slot the page draws, as one list a plugin author reads instead of the shell's source. A `:<…>` name is a family
 * (`timeline.card:checks.run`). `apps/web/test/slot-catalog.test.ts` fails when the page draws, or a first-party plugin
 * fills, a slot missing here.
 */
export const slotCatalog: ReadonlyArray<SlotCatalogEntry> = [
  { name: 'shell.drawer', params: [], what: "The phone's menu drawer." },
  { name: 'shell.scrim', params: [], what: 'The dimmed layer behind the open drawer.' },
  { name: 'shell.notices', params: [], what: 'Banners across the top of the page (connection, WebMCP, undo).' },
  { name: 'shell.empty-main', params: [], what: 'What the main area shows with no panel open.' },
  { name: 'shell.rail-foot', params: ['compact'], what: "The left rail's foot: one 30 px square each; the phone menu's rows. Takes Command items." },
  {
    name: 'shell.rail-projects',
    params: ['compact'],
    what: "Under the left rail's + after a hairline: one place per project or space (a layout plugin's project tiles); the phone menu's rows.",
  },
  { name: 'shell.phone-lead', params: [], what: "The phone top bar's start." },
  { name: 'shell.threads', params: ['threadId'], what: "The sidebar: the thread list, then the plugins' sections." },
  { name: 'shell.phone-landing', params: [], what: "The phone's landing page." },
  { name: 'shell.overlays', params: [], what: 'Settings, the palette, the shortcuts sheet, menus and the page dialog.' },
  { name: 'shell.statusbar', params: [], what: "The status row's container." },
  { name: 'sidebar.sections', params: [], what: 'Sections under the thread list.' },
  {
    name: 'threads.list-head',
    params: ['project'],
    what: "Over the thread list's search: a head for the list's project (`''` for every project); one drawn for a project replaces the picker.",
  },
  { name: 'threads.list-foot', params: ['project'], what: "Under the thread list's rows, for the list's project (`''` for every project)." },
  { name: 'statusbar.items', params: ['threadId'], what: "The status row's chips (accounts, keep-awake, portals); the row wraps." },
  { name: 'palette.actions', params: [], what: "The palette's plugin actions." },
  { name: 'settings.sections', params: [], what: 'One Settings page each (contribute a SettingsSection, not a SlotItem).' },
  { name: 'thread.header', params: ['threadId'], what: "A thread panel's top bar." },
  {
    name: 'thread.header.lead',
    params: ['threadId', 'context'],
    what: "The top bar's start group (ports); `context` (for `when` only): where the context column stands.",
  },
  {
    name: 'thread.header.actions',
    params: ['threadId', 'context'],
    what: "The top bar's end group; menu-placed items, those past five and a phone's unpinned ones fold into the ⋯. `context` (for `when` only, never an item's params): column, folded or strip.",
  },
  { name: 'thread.body', params: ['threadId'], what: "A thread panel's body, around the timeline." },
  {
    name: 'thread.composer',
    params: ['threadId', 'reader', 'firstRun'],
    what: 'The composer card; `reader` is `comment` or `view` for a person who may not send, whose line (`core:reader`) an item may replace. `firstRun` (for `when` only, a new thread): `done` once the first-run card handed over, else `open`.',
  },
  { name: 'thread.composer.attachments', params: ['threadId'], what: "The composer card's attachment row, above the draft." },
  {
    name: 'thread.composer.binder',
    params: ['threadId'],
    what: "Inside the composer's form, after its field: an item that binds the field (a shared draft) and reports through the field's events.",
  },
  { name: 'thread.composer.start', params: ['threadId'], what: "The composer card's control row, before the model chip." },
  {
    name: 'thread.composer.end',
    params: ['threadId', 'anchor'],
    what: "The composer card's control row, the model chip, the context ring and Send; `anchor` is the card's id.",
  },
  {
    name: 'thread.composer.dock',
    params: ['threadId', 'context'],
    what: 'The stack above the composer card: live work, the goal, reminders, plan steps; `context` is for `when` only.',
  },
  { name: 'thread.composer.working', params: ['threadId', 'runId'], what: "The running turn's Working line." },
  {
    name: 'thread.composer.meter',
    params: ['threadId', 'anchor'],
    what: 'The meter line under the composer card: what the thread ran and cost; `anchor` is the card a popover opens above.',
  },
  {
    name: 'thread.composer.popover',
    params: ['threadId', 'popover', 'anchor'],
    what: 'The popover above the focused composer card; draws only the item `page.composer.popover` names. `anchor` is the card it hangs from.',
  },
  { name: 'thread.start', params: ['threadId'], what: "A new thread's start bar under the composer: folder, workspace, machine." },
  { name: 'thread.rail', params: ['threadId'], what: "The turn rail on the thread panel's right edge." },
  { name: 'thread.replay', params: ['threadId'], what: "Replay mode's dock in the composer's place: the scrubber over the thread's markers." },
  { name: 'thread.context', params: ['threadId'], what: "The context column beside a thread's conversation: the cards plugins declare (ContextCard)." },
  { name: 'thread.row.badges', params: ['threadId', 'inPanel', 'selected'], what: "Beside a thread row's title in the thread list (inline)." },
  {
    name: 'thread.row.children',
    params: ['threadId', 'working'],
    what: 'Under a thread row in the thread list: what its running turn started (its subagents).',
  },
  { name: 'timeline.card:<tool>', params: ['threadId', 'callId', 'input', 'output', 'isError'], what: 'Under every timeline row of that tool.' },
  {
    name: 'timeline.tool.body:<tool>',
    params: ['threadId', 'callId', 'tool', 'input', 'output', 'isError'],
    what: "An opened tool row's body, instead of its JSON.",
  },
  { name: 'timeline.tool.meta', params: ['threadId', 'callId', 'tool', 'at', 'status'], what: "A tool row's end, beside its status." },
  {
    name: 'timeline.tool.meta:<tool>',
    params: ['threadId', 'callId', 'tool', 'at', 'status', 'place'],
    what: "That tool's rows' meta, beside its title, in place of `timeline.tool.meta`; `place` is `line` inside a group's line.",
  },
  { name: 'timeline.part:<kind>', params: ['threadId', 'messageId', 'at', 'data'], what: "A message's Extension part of that kind, in place of its text." },
  {
    name: 'context.card:<card>',
    params: ['threadId', 'card'],
    what: "The body of one context card (`<plugin>.<id>`), drawn in place of its facts and rows; `card` is the card's id.",
  },
  {
    name: 'timeline.message.meta',
    params: ['threadId', 'messageId', 'at', 'excerpt'],
    what: "Beside a message's Copy; an item marked `data-meta-pinned` keeps the row's actions visible without hover.",
  },
  { name: 'timeline.turn.footer', params: ['threadId', 'runId'], what: 'Under a finished turn.' },
  { name: 'timeline.turn.live', params: ['threadId', 'runId', 'turn'], what: "Under a running turn's Working line." },
  { name: 'timeline.rail.meta', params: ['threadId', 'at'], what: "A turn rail mark's card, beside the turn's kind." },
  {
    name: 'markdown.inline:<scheme>',
    params: ['threadId', 'value', 'scheme'],
    what: 'A `<scheme>:<value>` token inside a message line (inline); `markdown.inline:code` is any other inline code span, its text the value.',
  },
  {
    name: 'markdown.code:<language>',
    params: ['threadId', 'language', 'text'],
    what: 'A closed fenced code block of that language, in place of its code; the bar keeps its actions and Copy.',
  },
  {
    name: 'setting.control:<kind>',
    params: ['setting', 'label', 'value', 'kind', 'id', 'invalid', 'requires', 'optional'],
    what: "A settings field of that kind: its `x-kind` word, else its JSON Schema `format` (`secret-ref`), else its shape (`string`, `list`). The first item in its declared order draws; a kind nobody draws falls back to the control for the field's shape.",
  },
]

export { settingControls } from './setting-controls.ts'

/** A panel param's name, as its body reads it from `IslandParams` and a link or `page.panel.open` passes it: `threadId`. */
export const PanelParam = Schema.String.check(Schema.isPattern(/^[a-z][a-zA-Z0-9]{0,39}$/))

const IslandSource = Schema.TaggedStruct('Island', {
  module: Schema.NonEmptyString,
  /**
   * A plugin the page does not bundle (one installed or kept in its own repository) ships the island prebuilt in its
   * `ui/` folder (`ui/panel.js`, built with `@notrecode/web/island-build`): the page reads it through `ui.module` and
   * lends it its own `effect`, `@effect/ui`, `@notrecode/web-plugin` and `@notrecode/design` instances.
   */
  path: Schema.optionalKey(Schema.NonEmptyString),
  /** The stylesheet built beside it (`ui/panel.css`): its atoms, added to the page when the island first loads. */
  style: Schema.optionalKey(Schema.NonEmptyString),
})

/**
 * Where a contribution's code comes from. `Module`: a prebuilt ES module in the plugin's own folder, read with `ui.module`
 * and imported in the page (trusted plugins); its default export answers `{ component, events }`, an Effect UI component
 * (docs/guide/plugin-author.md §4b). `Frame`: a page from the plugin's folder in a sandboxed iframe that talks only
 * through `postMessage` kernel calls filtered by the plugin's grants (isolated plugins). `Island`: a plugin's Effect UI
 * component, loaded when drawn from its `./ui/*` package export (bundled) or its prebuilt `path`.
 */
const sources = [
  Schema.TaggedStruct('Module', { path: Schema.NonEmptyString }),
  IslandSource,
  Schema.TaggedStruct('Frame', {
    path: Schema.NonEmptyString,
    /**
     * The view state a frame keeps in the address bar, each panel under its own names (`{ view: ['table', 'graph'] }`):
     * each field's allowed words, the first its default, which a link leaves out. The page sends the values with
     * `notre.init` and keeps the ones a `notre.url` asks for only when these words allow them.
     */
    url: Schema.optionalKey(Schema.Record(PanelParam, Schema.NonEmptyArray(Schema.NonEmptyString))),
  }),
] as const
export const UiSource = Schema.Union(sources)
export type UiSource = typeof UiSource.Type

/**
 * A slot item with no code of its own: the page draws it as one of its own controls (a 30 px rail button, a row of the
 * phone's menu) from the item's `title` and `icon`, and a press runs the page command (`page.*`, as a palette row runs
 * one). It loads nothing, so it draws on the first frame, and the TUI, the palette and an agent read what it does from
 * the data. Its `id` is the control's element id (`open-board`), so pick one that is unique on the page.
 */
const CommandSource = Schema.TaggedStruct('Command', {
  command: Schema.String.check(Schema.isPattern(/^page\.[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)*$/)),
  input: Schema.Record(Schema.String, Schema.Json),
})
export type SlotCommand = typeof CommandSource.Type

const Ordering = {
  before: Schema.optionalKey(Schema.Array(Schema.String)),
  after: Schema.optionalKey(Schema.Array(Schema.String)),
  rank: Schema.optionalKey(Schema.Number),
  /** The id of another item in the same slot this item stands in for. */
  replace: Schema.optional(Schema.NonEmptyString),
}

/**
 * Where a panel opens when the palette or `page.panel.open` opens it: `main`, a tab in the focused main group (the
 * default); `left` / `right`, the first tab of that side area; `beside`, a split to the right of the focused thread's
 * group, so the thread stays in view; `bottom`, a tab of the area under the stage (VS Code's Panel: a terminal, logs).
 */
export const PanelPlacement = Schema.Literals(['main', 'left', 'right', 'beside', 'bottom'])
export type PanelPlacement = typeof PanelPlacement.Type

const JsonObject = Schema.Record(Schema.String, Schema.Json)

/**
 * The count a panel kind shows on its rail item and its tab (DSH's Inbox pill): how many things wait in that view. The
 * page calls the query `operation` with `input` (default `{}`) and reads `field`, a dotted path into the answer (default:
 * the answer itself); a whole number is the count and a list counts its rows. It reads the count again on every event of
 * the `watch` subscription (called with `{}`), or every 30 s while the page is visible when the kind names none. Zero
 * draws nothing. `tone`: `accent` (default) for things to look at, `danger` for failures.
 */
export const PanelBadge = Schema.Struct({
  operation: Schema.NonEmptyString,
  input: Schema.optionalKey(JsonObject),
  field: Schema.optionalKey(FieldPath),
  watch: Schema.optionalKey(Schema.NonEmptyString),
  tone: Schema.optionalKey(Schema.Literals(['accent', 'danger'])),
})
export type PanelBadge = typeof PanelBadge.Type

/** A pattern that compiles as a JavaScript regular expression (with the `u` flag, as `slotWhenHolds` runs it). */
const RegexSource = Schema.NonEmptyString.check(
  Schema.makeFilter(source => {
    try {
      new RegExp(source, 'u')
      return undefined
    } catch {
      return `${source} is no regular expression`
    }
  }),
)

/**
 * One `SlotItem.when` clause: the slot param `param` `equals` a text, is `not` it, starts with `prefix` (a thread id's
 * kind, `dsh:`), or `matches` a regular expression (a code span shaped like a revision, on `markdown.inline:code`); a
 * missing param reads as ''.
 */
const SlotWhen = Schema.Struct({
  param: Schema.NonEmptyString,
  equals: Schema.optionalKey(Schema.String),
  not: Schema.optionalKey(Schema.String),
  prefix: Schema.optionalKey(Schema.NonEmptyString),
  matches: Schema.optionalKey(RegexSource),
}).check(
  Schema.makeFilter(clause =>
    [clause.equals, clause.not, clause.prefix, clause.matches].filter(value => value !== undefined).length === 1
      ? undefined
      : `a when clause on ${clause.param} names exactly one of equals, not, prefix or matches`,
  ),
)

/** How the page reads a `PanelBadge`'s count from its query's answer. */
export class PanelBadges {
  static readonly countOf = countOf
}

/** The text a `Copy` page command's `field` names in its query's answer, or undefined when the answer has no text there. */
const copiedTextOf = (answer: Schema.Json, field: string): string | undefined => {
  const value = field.split('.').reduce<Schema.Json | undefined>(fieldOf, answer)
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** How the page reads what a `Copy` page command puts on the clipboard. */
export class PageCommandRuns {
  static readonly copiedTextOf = copiedTextOf
}

/** The command id segment a plugin owns: its id with the characters a command id cannot hold dropped (`side-chat` → `sidechat`). */
const pageCommandSegment = (plugin: string) => plugin.toLowerCase().replace(/[^a-z0-9]/gu, '')

/**
 * Templates over one row of a `MentionSource`'s answer: `{title}`, `b:{id}`, `{updatedAt|ago}`. A template whose field is
 * missing or empty is dropped. Formats: `ago` (a time in ms → `3h`), `tail` (a path's last two folders), `words`
 * (`in-progress` → `In progress`).
 */
const MentionTemplates = Schema.Array(Schema.String)

/**
 * How a picked `@<kind>:<target>` reads once it is in a message (DSH's inline references): an icon and a label in the
 * accent colour, a card on hover with what the reference is, and what a click does. Templates fill over the row `read`
 * answers; `{target}` is the token's own target and `{target|name}` its last path segment. A kind whose source declares
 * no `chip` stays plain text.
 */
const MentionChip = Schema.Struct({
  /**
   * The query that reads one target (`{target}` in `input`): the row is the answer, or with `match` the row of the list
   * at `list` whose `match` field is the target. Without it the token names itself; a read that fails or finds no row
   * draws the reference as gone.
   */
  read: Schema.optionalKey(
    Schema.Struct({
      operation: Schema.NonEmptyString,
      input: JsonObject,
      list: Schema.optionalKey(FieldPath),
      match: Schema.optionalKey(FieldPath),
    }),
  ),
  /** The first template that fills is the label (default: the target). */
  label: Schema.optionalKey(MentionTemplates),
  /** Drawn before the label instead of the icon (`/` for a skill, as DSH writes one). */
  prefix: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2))),
  /** The hover card's lines under the label: every template that fills. */
  card: Schema.optionalKey(MentionTemplates),
  /** The row field holding an identity tone (an agent's), drawn as the label's colour on its own wash. */
  tone: Schema.optionalKey(FieldPath),
  /** The page command a click runs (`{target}` in its input: `page.thread.open`); without one a click pins the card. */
  open: Schema.optionalKey(Schema.Struct({ command: Schema.NonEmptyString, input: JsonObject })),
  /**
   * The hover card's buttons, each a page command (`{target}` in its input). `macLabel` is its words on macOS (Show in
   * Finder); `local` offers it only while the page is on the server's own machine, where the window it opens appears.
   */
  actions: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        label: Schema.NonEmptyString,
        macLabel: Schema.optionalKey(Schema.NonEmptyString),
        command: Schema.NonEmptyString,
        input: JsonObject,
        local: Schema.optionalKey(Schema.Boolean),
      }),
    ),
  ),
})

/**
 * What a page command does: call an operation, open a panel, or copy a text an operation answers (`Copy`: the query's
 * `field`, a dotted path into its answer, goes onto the page's clipboard, as DSH's Copy URL does). A string value
 * `{threadId}` in `input` or `params` is the focused thread's id and `{input.<field>}` is that field of the command's own
 * input (left out when the input has none), as `ComposerCommand.run` substitutes `{threadId}`.
 */
const PageCommandRun = Schema.Union([
  Schema.TaggedStruct('Operation', { operation: Schema.NonEmptyString, input: JsonObject }),
  Schema.TaggedStruct('OpenPanel', { kind: Schema.NonEmptyString, params: Schema.optionalKey(JsonObject) }),
  Schema.TaggedStruct('Copy', {
    operation: Schema.NonEmptyString,
    input: JsonObject,
    field: FieldPath,
  }),
])

/** An `iconMasks` name (the page's glyph set) or a tone the page cannot draw: both fall back to neutral. */
const DisplayName = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]*$/))

/** One palette row a page command offers: its words and the input it runs the command with. */
const PageCommandRow = Schema.Struct({
  label: Schema.NonEmptyString,
  keywords: Schema.optionalKey(Schema.String),
  input: JsonObject,
  /** `true`: listed only while the query's words start the row's, so the resting palette stays short. */
  onQuery: Schema.optionalKey(Schema.Boolean),
  /** The glyph in the row's plate (`clock`): the page's mask, or none when it does not know the name. */
  icon: Schema.optionalKey(DisplayName),
  /** The word at the row's right edge (`Command`, `Setting`); absent: `Command`. */
  kind: Schema.optionalKey(Schema.NonEmptyString),
  /**
   * The identity slot the row's plate takes (`backlog`, `thread`, `message`, `file`): the page's tone table names the
   * tokens, and a tone it does not know draws the neutral plate. A command about one kind of thing wears that kind's
   * plate (council 2026-12-14: "Add to backlog" was grey on desktop while the same row was tinted on a phone).
   */
  tone: Schema.optionalKey(DisplayName),
})

/**
 * Palette rows a page command reads from a query, one per row its answer holds (a budget holding runs, a workspace, an
 * account), as a `MentionSource` lists its rows. The palette calls `operation` with `input` (`{threadId}`: the focused
 * thread) only while it is open and a word typed starts one of `keywords`, once per open, never at rest. It reads the
 * rows at `list` (default: the answer itself), keeps those whose `when` field holds something (a non-empty list or text,
 * `true`, a number other than 0) and whose `unless` field holds nothing (a switch still off), labels each with the first `label` template that fills (`Resume runs held by {id}`)
 * and runs the command with `runWith`, whose string values `{field}` are that row's fields. A row is listed while every
 * word typed starts one of its label's or the keywords'.
 */
const PageCommandRows = Schema.Struct({
  operation: Schema.NonEmptyString,
  input: JsonObject,
  list: Schema.optionalKey(FieldPath),
  when: Schema.optionalKey(FieldPath),
  unless: Schema.optionalKey(FieldPath),
  keywords: Schema.NonEmptyString,
  label: Schema.NonEmptyArray(Schema.String),
  runWith: JsonObject,
})

/**
 * One query a `PaletteScope` lists rows from: the page calls `operation` with `input` (a string value `{query}` is what was
 * typed, `{limit}` the rows wanted as a number, `{threadId}` the focused thread) and reads the rows at `list` (default:
 * the answer itself). `target` names the field a pick opens (default: a row that is itself text, a path); the first
 * `label` template that fills is the row's line (default: the target), every `detail` that fills its muted second line.
 */
const PaletteScopeRows = Schema.Struct({
  operation: Schema.NonEmptyString,
  input: JsonObject,
  list: Schema.optionalKey(FieldPath),
  target: Schema.optionalKey(FieldPath),
  label: Schema.optionalKey(Schema.NonEmptyArray(Schema.String)),
  /**
   * The row's source, as the first segment of its muted line: the first template that fills (a thread's project, else the
   * machine it ran on). A `detail` line of an age alone (`now`) says nothing about where the row is (council 2026-12-14).
   */
  source: Schema.optionalKey(MentionTemplates),
  detail: Schema.optionalKey(MentionTemplates),
  /**
   * The field that says a row's object sits in its kind's archived state (a thread's `archivedAt`): when its template
   * fills, the row's ⌘K page lists the actions that apply to an archived object and leaves out the ones that undo a state
   * it is not in (council 2026-12-14: Archive and Unarchive were both offered on every thread).
   */
  archived: Schema.optionalKey(Schema.String),
})

/** A list of rows that need no query, under its own heading: what a scope shows before anything is typed. */
const PaletteScopeRecent = Schema.Struct({ ...PaletteScopeRows.fields, title: Schema.NonEmptyString })

/**
 * What a scope's tab can create (`PaletteScope.capture`), as data: a typed text becomes one item of the plugin's own
 * domain, with the quick add's columns beside it. The page knows no plugin, so a scope without `capture` offers no create
 * row and no quick add.
 */
const PaletteScopeCapture = Schema.Struct({
  /** The operation the typed title becomes: `input` plus `text` (what was typed) and, from a column row, `status`. */
  operation: Schema.NonEmptyString,
  input: JsonObject,
  /** The answer's items at a path (default: the answer itself). */
  list: Schema.optionalKey(FieldPath),
  /** The row that turns the typed text into an item, beside the scope's rows: its first template that fills is the label. */
  label: Schema.NonEmptyArray(Schema.String),
  /** The row under Actions that opens the quick add, and the quick-add page's title. */
  title: Schema.NonEmptyString,
  /** The quick add's columns, one row each, the first the default: `value` is the `status` its row sends. */
  statuses: Schema.NonEmptyArray(Schema.Struct({ value: Schema.String, label: Schema.NonEmptyString })),
  /** What the quick-add page says while its title is empty. */
  hint: Schema.NonEmptyString,
  /**
   * One made item's row, under the scope's title: its first template that fills over the item is the label, every `detail`
   * template that fills the line beside it. The row opens the scope's `open` on the item's `search.target` field.
   */
  made: Schema.Struct({ label: Schema.NonEmptyArray(Schema.String), detail: Schema.optionalKey(MentionTemplates) }),
})

/** A letter a typed `<prefix>:` narrows the palette with; `>` is the palette's own (commands only). */
const PaletteScopePrefix = Schema.String.check(Schema.isPattern(/^[a-z]$/))

/**
 * A tab of the command palette (DSH's Everything / Threads / Messages / Files / Backlog): its rows come from the
 * plugin's own queries, so the tab is there only while the plugin is on. `search` reads the rows for a typed query;
 * `recent` lists rows under its title before anything is typed (Recent threads), in the Everything tab too. `facts`
 * reads more fields for every row at once (`{targets}` in `input` is the list of their targets) and puts the row of its
 * answer whose `match` field is the target under the row's `facts`; the first `state` template that fills is the word
 * the row's mark draws (`working`, `waiting`, `failed`, `done`, `idle`). A pick runs the page command `open`, whose
 * string values `{target}` are the row's target. `prefix` (`t` for `t:`) opens the tab from the query. `needsThread`:
 * listed only while a thread tab is focused, as a file search that reads that thread's workspace. `capture` lets the tab
 * create: a typed text becomes an item of the plugin's own domain, and its title row opens a quick add over its columns.
 */
export const PaletteScope = Schema.TaggedStruct('PaletteScope', {
  plugin: Schema.NonEmptyString,
  id: Schema.NonEmptyString,
  title: Schema.NonEmptyString,
  prefix: Schema.optionalKey(PaletteScopePrefix),
  /** Where its tab sits after Everything, and its rows in Everything, lowest first. */
  rank: Schema.Number,
  icon: Schema.optionalKey(Schema.String),
  /** What its rows are, as the palette's right-hand word (`Thread`, `Message`); absent: its `title`. */
  kind: Schema.optionalKey(Schema.NonEmptyString),
  /**
   * The identity slot its rows' glyph plates take (`thread`, `message`, `backlog`, `file`): the page's tone table names the
   * tokens, and a tone it does not know draws the neutral plate. Never an agent's identity.
   */
  tone: Schema.optionalKey(DisplayName),
  /**
   * The `RowKind.kind` its rows stand for: that kind's curated `rowActions` are the row's ⌘K actions, with the row's
   * `target` as the object id. Absent: the row has no actions page (a file path).
   */
  rowKind: Schema.optionalKey(Schema.NonEmptyString),
  search: PaletteScopeRows,
  recent: Schema.optionalKey(PaletteScopeRecent),
  facts: Schema.optionalKey(Schema.Struct({ operation: Schema.NonEmptyString, input: JsonObject, list: Schema.optionalKey(FieldPath), match: FieldPath })),
  state: Schema.optionalKey(MentionTemplates),
  open: Schema.Struct({ command: CommandSource.fields.command, input: JsonObject }),
  needsThread: Schema.optionalKey(Schema.Boolean),
  capture: Schema.optionalKey(PaletteScopeCapture),
})

/**
 * A row the palette lists when a query matches nothing (Raycast's `Use "…" with…`): the label's templates fill with `{query}`,
 * and a pick runs `command` with `input` (its strings' `{query}` is what was typed). `when`: `noMatches` for a row that uses
 * the query, `path` for one that opens it as a path, also only while `pattern` matches it. The page draws whatever arrives,
 * ordered by `rank`; the plugin that is off takes its fallbacks with it.
 */
export const PaletteFallback = Schema.TaggedStruct('PaletteFallback', {
  plugin: Schema.NonEmptyString,
  id: Schema.NonEmptyString,
  rank: Schema.Number,
  when: Schema.Literals(['noMatches', 'path']),
  /** A regular expression the query must match for a `path` row (a path, a URL, a known file extension). */
  pattern: Schema.optionalKey(Schema.String),
  /** The first template that fills is the row's line (`Draft new thread`, `Open {query}`). */
  label: Schema.NonEmptyArray(Schema.String),
  icon: Schema.optionalKey(DisplayName),
  /** The plate's identity slot, from what picking the row acts on (`thread`, `file`); absent: neutral. */
  tone: Schema.optionalKey(DisplayName),
  keywords: Schema.optionalKey(Schema.String),
  /**
   * The row acts inside a thread (the file search, a path opened in its Files panel): the palette leaves it out while no
   * thread is focused, so a person never runs a fallback whose surface is not on offer.
   */
  needsThread: Schema.optionalKey(Schema.Boolean),
  command: CommandSource.fields.command,
  input: JsonObject,
})
export type PaletteFallback = typeof PaletteFallback.Type

const ThemeColor = Schema.String.check(Schema.isPattern(/^#[0-9a-f]{6}$/iu))

/**
 * One scheme of a theme: an opaque colour per dshfiles role (`plugin-ui/src/theme/theme-definition.ts` `ROLE_GUIDE`, so a
 * dshfiles theme ports as is; `@notrecode/design/theme` places them on the semantic colors and fits text to AA), and an
 * optional decoration drawn behind the conversation: `module` is a bundled plugin's `./theme/*` export whose `decorate`
 * mounts the picture `name` names. `animation` says it animates and draws at most `fps` frames a second (its budget: the
 * frame rate the person picks beside Motion caps it further); the page lets it move unless the person turned Motion off
 * or the system asks for reduced motion, and the decoration draws its still picture otherwise
 * (`docs/guide/animated-themes.md`).
 */
const ThemeAnimation = Schema.Struct({
  fps: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 120 })),
  /** Its scene keeps moving (fish swim, dunes drift), not only shimmering in place: the theme picker marks it Animated. */
  continuous: Schema.Boolean,
})

const ThemeSchemeColors = Schema.Struct({
  colors: Schema.Struct({
    bg: ThemeColor,
    panel: ThemeColor,
    raised: ThemeColor,
    selected: ThemeColor,
    line: ThemeColor,
    border: ThemeColor,
    borderStrong: ThemeColor,
    strong: ThemeColor,
    faint: ThemeColor,
    muted: ThemeColor,
    text: ThemeColor,
    accent: ThemeColor,
    onAccent: ThemeColor,
    success: ThemeColor,
    warning: ThemeColor,
    danger: ThemeColor,
    info: ThemeColor,
  }),
  decoration: Schema.optionalKey(Schema.Struct({ module: Schema.NonEmptyString, name: Schema.NonEmptyString, animation: Schema.optionalKey(ThemeAnimation) })),
})

/**
 * A theme the web UI offers in Settings › Appearance (dshfiles' gallery): its id is the `web.theme` name that picks it
 * and the `data-theme` the page paints. A scheme it leaves out keeps the default palette there. `provenance` names where
 * its colours and pictures come from and under which licence.
 */
const ThemeEntry = Schema.TaggedStruct('Theme', {
  plugin: Schema.NonEmptyString,
  id: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,47}$/u)),
  title: Schema.NonEmptyString,
  description: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
  provenance: Schema.Struct({ source: Schema.NonEmptyString, license: Schema.NonEmptyString }),
  light: Schema.optionalKey(ThemeSchemeColors),
  dark: Schema.optionalKey(ThemeSchemeColors),
}).check(Schema.makeFilter(theme => (theme.light === undefined && theme.dark === undefined ? 'a theme paints light, dark or both' : undefined)))

/**
 * One action a panel's view offers as a whole (VS Code's view title actions, JetBrains' tool window toolbar): the page
 * command it runs with `input`, its title (the button's name and tip) and an icon the page knows. Where the panel sits
 * picks the bar: the view's own title row in the main area and on a phone, the sidebar's title bar in a sidebar. The bar
 * draws the `primary` ones as icon buttons, in this order, as many as it holds (two in a sidebar), and folds the rest
 * into its ⋯ menu; one whose command cannot run now stays drawn, dimmed, its tip saying why.
 */
const PanelAction = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,31}$/u)),
  title: Schema.NonEmptyString,
  icon: Schema.optionalKey(Schema.String),
  command: Schema.String.check(Schema.isPattern(/^page(\.[a-z][a-z0-9]*){2,}$/)),
  input: Schema.optionalKey(JsonObject),
  primary: Schema.optionalKey(Schema.Boolean),
})
export type PanelAction = typeof PanelAction.Type

/**
 * The context menus a plugin adds entries to, each with the facts its input templates may name: a tab's (also the
 * thread's ⋯ in its header; `{threadId}` is empty on a tab that is not a thread), a thread list row's, a message's ⋯
 * (`{text}` its first 500 characters, `{title}` its first line cut to 120), and a changed or produced file's row.
 */
export const menuFacts = {
  tab: ['panel', 'threadId'],
  'thread.row': ['threadId'],
  message: ['threadId', 'messageId', 'text', 'title'],
  file: ['path', 'threadId'],
} as const satisfies Record<string, ReadonlyArray<string>>
export type MenuName = keyof typeof menuFacts

/** The `{name}` templates in a JSON value's strings, at any depth. */
const templateNames = (value: Schema.Json): ReadonlyArray<string> => {
  if (typeof value === 'string') return [...value.matchAll(/\{([A-Za-z]+)\}/gu)].flatMap(match => (match[1] === undefined ? [] : [match[1]]))
  if (Array.isArray(value)) return value.flatMap(templateNames)
  return value !== null && typeof value === 'object' ? Object.values(value).flatMap(templateNames) : []
}

/**
 * One entry a plugin adds to a context menu (VS Code's `menus`, opencode's `MenuItem`): its words, an icon the page knows,
 * and the page command it runs with `input`, whose `{fact}` templates the menu fills from what it is open on. The menu
 * sorts the entries by `group` (`open`, `copy`, `move`, then `plugin`, the default), `rank` and id, after its own; an
 * entry whose template names a fact the menu has empty right now (a tab that is not a thread) is left out.
 */
const MenuItem = Schema.TaggedStruct('MenuItem', {
  plugin: Schema.NonEmptyString,
  id: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,39}$/u)),
  menu: Schema.Literals(['tab', 'thread.row', 'message', 'file']),
  title: Schema.NonEmptyString,
  icon: Schema.optionalKey(Schema.String),
  group: Schema.optionalKey(Schema.Literals(['open', 'copy', 'move', 'plugin'])),
  rank: Schema.optionalKey(Schema.Number),
  command: CommandSource.fields.command,
  input: JsonObject,
}).check(
  Schema.makeFilter(item => {
    const known: ReadonlyArray<string> = menuFacts[item.menu]
    const unknown = templateNames(item.input).filter(name => !known.includes(name))
    return unknown.length === 0 ? undefined : `the ${item.menu} menu has no {${unknown.join('}, {')}}; it fills ${known.map(name => `{${name}}`).join(', ')}`
  }),
)

/** A UI contribution as data: what `ui.contributions` lists, so the TUI and the palette can reflect it too. */
/** The facts a `PathOpener`'s input templates may name. */
const pathOpenerFacts: ReadonlyArray<string> = ['path', 'line', 'threadId', 'revision']

/**
 * What opens a workspace file an answer links to (`[the file](src/a.ts:42)`; opencode's `LinkHandler`, matched by data
 * instead of a function): the page command it runs with `input`, whose `{path}`, `{line}` (a number, left out when the
 * link names none), `{threadId}` and `{revision}` (the commit an answer was written against, left out for a live link)
 * the page fills. Of the openers whose `extensions` (without the dot; none: any file)
 * claim the path, the highest `priority` (default 0) runs; with none the path stays code, as before any opener.
 */
const PathOpener = Schema.TaggedStruct('PathOpener', {
  plugin: Schema.NonEmptyString,
  id: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,39}$/u)),
  title: Schema.NonEmptyString,
  command: CommandSource.fields.command,
  input: JsonObject,
  extensions: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isPattern(/^[A-Za-z0-9]{1,16}$/u)))),
  priority: Schema.optionalKey(Schema.Number),
}).check(
  Schema.makeFilter(opener => {
    const unknown = templateNames(opener.input).filter(name => !pathOpenerFacts.includes(name))
    return unknown.length === 0 ? undefined : `a path opener fills {path}, {line}, {threadId} and {revision}, not {${unknown.join('}, {')}}`
  }),
)

/** The facts a `CodeBlockAction`'s input templates may name. */
const codeBlockFacts: ReadonlyArray<string> = ['text', 'language', 'threadId']

/**
 * A button in the bar of a fenced code block, before its Copy (opencode's `CodeBlockAction`, a page command instead of a
 * function): "Run in terminal" for `sh`. It shows on the blocks whose language (lowercase, as the fence names it) is one
 * of `languages`, once the closing fence arrives, so it never acts on half a block; `{text}`, `{language}` and
 * `{threadId}` in `input` are filled from the block, and an action naming a thread is left out where the text is in none.
 * Buttons sort by `rank` (default 0), then plugin and id.
 */
const CodeBlockAction = Schema.TaggedStruct('CodeBlockAction', {
  plugin: Schema.NonEmptyString,
  id: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,39}$/u)),
  title: Schema.NonEmptyString,
  icon: Schema.optionalKey(Schema.String),
  languages: Schema.NonEmptyArray(Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9+-]{0,31}$/u))),
  command: CommandSource.fields.command,
  input: JsonObject,
  rank: Schema.optionalKey(Schema.Number),
}).check(
  Schema.makeFilter(action => {
    const unknown = templateNames(action.input).filter(name => !codeBlockFacts.includes(name))
    return unknown.length === 0 ? undefined : `a code block action fills {text}, {language} and {threadId}, not {${unknown.join('}, {')}}`
  }),
)

/**
 * One answer an `ApprovalView` offers in place of Approve and Reject: its words, and the page command (`page.*`) or
 * operation id it runs with `input`, whose `$runId` and `$threadId` are filled from the waiting run. `primary` draws it
 * as the card's main button (one at most), `quiet` as a plain secondary one. `cli` is the `notre` line a terminal prints
 * for it, filled the same way: a page command has no terminal spelling of its own.
 */
const ApprovalAction = Schema.Struct({
  label: Schema.NonEmptyString,
  command: Schema.String.check(Schema.isPattern(/^[a-z][a-zA-Z0-9]*(\.[a-z][a-zA-Z0-9]*)+$/u)),
  input: JsonObject,
  primary: Schema.optionalKey(Schema.Boolean),
  quiet: Schema.optionalKey(Schema.Boolean),
  cli: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^notre /u))),
  /** What the press does next, in the person's words: the button's tooltip and its accessible description. */
  hint: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(120))),
  /**
   * The label when the card answers the question in place (`question`): the action then draws as a secondary link
   * beside the choices instead of the card's main button.
   */
  formLabel: Schema.optionalKey(Schema.NonEmptyString),
})

/**
 * How a run waiting on one tool's approval is answered when the answer is not a yes or a no (a question the agent
 * asks): the waiting card, the TUI's card and the inbox row draw these `actions` in place of Approve, Allow for this
 * thread and Reject (`decide: false`). The plugin that parks the run on `tool` declares it; a tool nobody declares keeps
 * the approval buttons. `question: true` says the wait is a question asked with `questions.ask` on the run's thread: the
 * card reads it (`questions.list`) and answers it in place (`questions.answer`), every surface says "Needs your answer"
 * instead of "Needs approval", and the inbox keeps the question's own row instead of a second one for the run.
 */
const ApprovalView = Schema.TaggedStruct('ApprovalView', {
  plugin: Schema.NonEmptyString,
  id: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9.-]{0,63}$/u)),
  tool: Schema.NonEmptyString,
  decide: Schema.Literal(false),
  question: Schema.optionalKey(Schema.Literal(true)),
  actions: Schema.NonEmptyArray(ApprovalAction).check(Schema.isMaxLength(3)),
}).check(
  Schema.makeFilter(view => {
    const unknown = view.actions
      .flatMap(action => [...approvalFactNames(action.input), ...approvalFactNames(action.cli ?? '')])
      .filter(name => !approvalFacts.includes(name))
    return unknown.length === 0 ? undefined : `an approval view fills $runId and $threadId, not $${[...new Set(unknown)].join(', $')}`
  }),
  Schema.makeFilter(view =>
    view.actions.filter(action => action.primary === true).length > 1 ? 'an approval view has one primary action at most' : undefined,
  ),
  Schema.makeFilter(view =>
    view.actions.some(action => action.primary === true && action.quiet === true) ? 'an approval action is primary or quiet, not both' : undefined,
  ),
)
export type ApprovalView = typeof ApprovalView.Type

export class ApprovalViews {
  static readonly buttons = approvalButtons

  /** The approval views among `entries` (`ui.contributions`). */
  static readonly of = (entries: ReadonlyArray<UiContribution>): ReadonlyArray<ApprovalView> =>
    entries.flatMap(entry => (entry._tag === 'ApprovalView' ? [entry] : []))
}

const InputField = Schema.String.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/))

/**
 * A `ToolView`'s approval reading, as data over the call's top-level input fields. `target` names the first field
 * present (`path`: relative to the project or cut to its last two folders; `first-line`: a command's first line;
 * `patch-files`: the files an `*** Add/Update/Delete File:` patch touches). `lines` reads one field as the change
 * (`added`: every line `+`; `edits`: `{old,new}` pairs as `-`/`+`; `patch`: a patch's signed lines; `command`: `$` and
 * its first line). `risk` is the first phrase whose condition holds.
 */
export const ToolApproval = Schema.Struct({
  verb: Schema.NonEmptyString,
  /** What the verb acts on in general ("a file", "a command"), for a reader who may not see the target. */
  noun: Schema.String,
  target: Schema.optionalKey(Schema.Array(Schema.Struct({ field: InputField, read: Schema.Literals(['text', 'path', 'first-line', 'patch-files']) }))),
  lines: Schema.optionalKey(Schema.Struct({ field: InputField, read: Schema.Literals(['added', 'edits', 'patch', 'command']) })),
  risk: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        when: Schema.Literals(['always', 'outside-project', 'destructive-command', 'patch-deletes', 'patch-outside']),
        field: Schema.optionalKey(InputField),
        text: Schema.NonEmptyString,
      }),
    ),
  ),
})
export type ToolApproval = typeof ToolApproval.Type

export const UiContribution = Schema.Union([
  ThemeEntry,
  MenuItem,
  PathOpener,
  CodeBlockAction,
  ApprovalView,
  StatusItemEntry,
  ContextCardEntry,
  DraftSuggestionEntry,
  Schema.TaggedStruct('PanelKind', {
    plugin: Schema.NonEmptyString,
    id: Schema.NonEmptyString,
    title: Schema.NonEmptyString,
    /** One line saying what the view shows, where a list of views offers it (the new tab's launcher). */
    description: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(160))),
    icon: Schema.optionalKey(Schema.String),
    /**
     * Old panel ids this kind took over: a saved layout tab, a link or a palette call naming one opens this kind. The
     * alias is not listed as a panel of its own (it is never in the new-tab launcher or the palette).
     */
    aliases: Schema.optionalKey(Schema.Array(Schema.NonEmptyString.check(Schema.isPattern(/^[a-z0-9][a-z0-9.-]*$/u)))),
    /** `false`: one instance at most; opening it again focuses the open one. Default true. */
    multiple: Schema.optionalKey(Schema.Boolean),
    /**
     * `true`: the shell offers the panel a tab in the left sidebar's rail once per device; the person can close or move
     * it like any tab. Default false.
     */
    rail: Schema.optionalKey(Schema.Boolean),
    /**
     * `true`: a view of one thread offered as an icon at the end of every thread's header (VS Code's editor title
     * actions), opening it on that thread (`params.threadId`). Default false.
     */
    threadLauncher: Schema.optionalKey(Schema.Boolean),
    /**
     * The params the body reads (`IslandParams`): `['threadId']` for a view of one thread. Opening the kind from the
     * palette or `page.panel.open` fills a declared `threadId` the caller left out from the focused thread (its palette
     * row is listed only while a thread is focused); other params are the caller's (`page.panel.open { kind, params }`).
     */
    params: Schema.optionalKey(Schema.Array(PanelParam)),
    /**
     * The params the view cannot open without (one plugin's page needs `plugin`): the palette, the new tab's launcher and
     * the rail `+` never offer it bare, and `page.panel.open` without one refuses, naming it. It opens from a link or a row
     * that names the value. `threadId` needs no entry here: a kind that reads it is filled from the focused thread.
     */
    needs: Schema.optionalKey(Schema.Array(PanelParam)),
    /**
     * The param that makes two panels of this kind distinct: opening one whose value is open focuses it. Default: the
     * first of `params`. A panel whose value is empty or missing always opens a new tab.
     */
    instanceKey: Schema.optionalKey(PanelParam),
    /**
     * `true`: opening an instance that is already open merges the opener's params over its own and counts the reopen in
     * its `reopened` param, so its body mounts again even when nothing else changed (a browser told to load an address,
     * or to reload the one it shows). Default: an open naming params replaces the open panel's, one naming none focuses it.
     */
    retargets: Schema.optionalKey(Schema.Boolean),
    opensIn: Schema.optionalKey(PanelPlacement),
    /** The palette row's words, when they are not `Open <title>`. */
    paletteLabel: Schema.optionalKey(Schema.NonEmptyString),
    /** Other words a person may search for it by (`jj git commits` for a VCS graph): the palette and the launcher match them. */
    keywords: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(160))),
    /** `true`: a tab strip's `+` opens this view in the strip's group (a launcher of views); without one, `+` is New thread. */
    newTab: Schema.optionalKey(Schema.Boolean),
    /** How many things wait in this view, drawn as a pill on its rail item, its tab and its launcher row. */
    badge: Schema.optionalKey(PanelBadge),
    /** What the view offers as a whole, drawn by the frame on its title row, or its sidebar's bar in a sidebar; at most eight. */
    actions: Schema.optionalKey(Schema.Array(PanelAction).check(Schema.isMaxLength(8))),
    /**
     * How the shell draws this panel as a page: `page` (default) centres its content in a 1200 px column, `lane` in an
     * 880 px one, and `false` fills the pane (a terminal, a browser). Every page carries the shared width handle on its
     * left edge — drag it, nudge it with the arrows, press Home or double-click for the default — and two panels of one
     * kind keep their own widths. A page whose view brings its own column keeps that column's width instead.
     */
    pageColumn: Schema.optionalKey(Schema.Union([Schema.Literals(['page', 'lane']), Schema.Literal(false)])),
    source: UiSource,
  }).check(
    Schema.makeFilter(kind =>
      kind.instanceKey === undefined || (kind.params ?? []).includes(kind.instanceKey)
        ? undefined
        : `instanceKey ${kind.instanceKey} is not one of the panel's params; declare it in params`,
    ),
    Schema.makeFilter(kind => {
      const missing = (kind.needs ?? []).filter(param => !(kind.params ?? []).includes(param))
      return missing.length === 0 ? undefined : `needs ${missing.join(', ')} is not one of the panel's params; declare it in params`
    }),
  ),
  Schema.TaggedStruct('SlotItem', {
    plugin: Schema.NonEmptyString,
    slot: SlotName,
    id: Schema.NonEmptyString,
    title: Schema.optionalKey(Schema.String),
    icon: Schema.optionalKey(Schema.String),
    ...Ordering,
    /**
     * When the item draws, as data the shell reads from the slot's params before it loads the item's code
     * (`slotWhenHolds`): every clause holds. Default: always. An item that has nothing to say for some params says so
     * here instead of loading to draw nothing.
     */
    when: Schema.optionalKey(Schema.NonEmptyArray(SlotWhen)),
    /**
     * Stays drawn in its bar when the slot folds the rest into a menu (a phone's thread header): for a small item whose
     * being drawn is its work, such as the watching chip that renews this page's watch. Default false.
     */
    pinned: Schema.optionalKey(Schema.Boolean),
    /**
     * Operation ids the item's body reads: the page leaves the item out while one is not served by an enabled plugin, so
     * a slot never draws a control whose list is gone (golden rule 1: the field then falls back to its generic control).
     * Nothing served is known yet: the item does not draw either, so a first frame shows a working control, never an
     * empty picker.
     */
    requires: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
    /**
     * The `setting.control:<kind>` a settings field draws instead while this item's `requires` is not served: a
     * `SettingControl`'s declared fallback (`x-fallback` on a field overrides it). Other slots ignore it; the field then
     * draws that kind's control, and only with none declared the control for its shape.
     */
    fallback: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]*$/))),
    /**
     * Where a budgeted slot (the thread header) draws the item. `bar` (default): in the bar while the slot's budget lasts,
     * then in its menu. `menu`: always in the slot's menu (the thread's ⋯), on every width, taking none of the budget: for
     * an action a person reaches for now and then (open in an editor, run a script), as VS Code's editor title keeps its
     * `navigation` group in the bar and the rest in its `…`. An item that only matters while it has news (changes to
     * review, revisions to land, someone else watching) stays `bar` and draws nothing without it.
     */
    placement: Schema.optionalKey(Schema.Literals(['bar', 'menu'])),
    /**
     * Draws once for a run of consecutive same-kind `timeline.part:<kind>` parts instead of once per part: its
     * `parts` param carries each part's `{ messageId, at, data }` (data as its JSON text), the first part's `data` and
     * `at` staying as before. A kind that groups merges reports that arrived one message at a time into one row.
     */
    group: Schema.optionalKey(Schema.Boolean),
    /**
     * Offered, not drawn, until a person adds it (the status bar's items menu writes `web.regions` › `shown`): for an item
     * that spends machine time while it draws, such as a host reading polled every few seconds. Default false.
     */
    hiddenByDefault: Schema.optionalKey(Schema.Boolean),
    source: Schema.Union([...sources, CommandSource]),
  }),
  /**
   * The control a settings form draws for a field of `kind`, in place of the control for its shape: the shell's IdPicker
   * is the default for `model`, `account` and `secret`, contributed like any plugin's, and a plugin replaces it or adds a
   * kind of its own (`theme`, `cron`). A field's kind is its `x-kind` word, else its JSON Schema `format` (`secret-ref`),
   * else its shape (`string`); the first item in the slot's declared order draws. The page draws the `source` with the
   * field's `setting`, `label` and `value` (as JSON text) and the other slot params as `IslandParams`, and the control
   * reports a pick with `IslandEvents.SettingChanged`. A field whose kind no item draws falls back to the control for its
   * shape.
   */
  Schema.TaggedStruct('SettingControl', {
    plugin: Schema.NonEmptyString,
    id: Schema.NonEmptyString,
    /** The field kind this control draws: an `x-kind` word, a JSON Schema `format`, or a shape (`string`, `list`). */
    kind: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]*$/)),
    title: Schema.optionalKey(Schema.String),
    ...Ordering,
    /**
     * Operation ids this control's list comes from: the page leaves the control out while one is not served, so the field
     * falls back to another control instead of an empty picker (golden rule 1).
     */
    requires: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
    /**
     * The control a field of this kind draws while this one cannot (an operation in `requires` is not served): another
     * `setting.control:<kind>`, so a picker can name the plain field it degrades to (`cron-picker` → `cron-text`). A
     * field's own `x-fallback` annotation overrides it; with neither, the field draws the control for its shape.
     */
    fallback: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]*$/))),
    source: UiSource,
  }),
  /**
   * One page of Settings (DSH's settings shell): listed only while its plugin is on, under `group` (`harness`: about
   * notrecode itself, `plugins`: one plugin's feature) and the heading `category` names, found by its `title`, `keywords`
   * and `description` and by its plugin's settings. The page draws the `source` (an island with no props) and, under
   * the plugin's first section, that plugin's settings as a form from their Schema; a plugin with settings and no
   * section gets that form as a section of its own.
   */
  Schema.TaggedStruct('SettingsSection', {
    plugin: Schema.NonEmptyString,
    id: Schema.NonEmptyString,
    title: Schema.NonEmptyString,
    group: Schema.Literals(['harness', 'plugins']),
    category: Schema.optionalKey(SettingsCategory),
    icon: Schema.optionalKey(Schema.String),
    keywords: Schema.optionalKey(Schema.String),
    description: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(160))),
    /** Order inside its heading, lowest first; ties keep `ui.contributions` order. */
    rank: Schema.optionalKey(Schema.Number),
    /**
     * A panel kind the row opens in the layout instead of drawing a section in Settings (DSH's Agent directory ↗); such a
     * row ends with ↗ and needs no `source`.
     */
    opens: Schema.optionalKey(Schema.NonEmptyString),
    /** What draws the section; omitted for a row that only `opens` a panel. */
    source: Schema.optionalKey(UiSource),
    /**
     * Setting keys the `source` draws as its own control (`sessions.sources` as a toggle list): the form under it leaves
     * them out, so one setting is never drawn twice. The settings search still finds and edits them.
     */
    draws: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
    /**
     * What this section repairs, as the tags an error or an empty state carries (`AgentModelMissing`): a failure or an
     * empty list naming one draws a button that opens this section (`page.settings.section`), so no view hard-wires
     * which plugin's page fixes what.
     */
    fixes: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  }),
  /**
   * How the timeline draws one tool's row, as data so the row draws with no chunk: its label and icon, the one line
   * that sums up the call (`summary`) and the one that sums up its answer (`result`). Each is a list of templates over
   * the call, `{input.path}` or `exit {output.exitCode}` (a path's `.length` counts a list); the first whose every
   * field is there is drawn. The plugin that owns the tool contributes it, core tools included (PRINCIPLES 11); a tool
   * nobody describes gets the generic row. What the opened row shows is the `timeline.tool.body:<tool>` slot. A tool whose
   * own card draws the row (DSH's plan card carries its header) declares `row: 'hidden'`: the timeline then draws only the
   * card, and the plugin's `timeline.card:<tool>` is the row.
   */
  Schema.TaggedStruct('ToolView', {
    plugin: Schema.NonEmptyString,
    id: Schema.NonEmptyString,
    /** The operation id the call names (`fs.read`, `shell.run`). */
    tool: Schema.NonEmptyString,
    label: Schema.NonEmptyString,
    icon: Schema.optionalKey(Schema.String),
    summary: Schema.optionalKey(Schema.Array(Schema.String)),
    result: Schema.optionalKey(Schema.Array(Schema.String)),
    /**
     * `summary`: the call's summary is the row's title and its label is left out (dshfiles' subagent row reads its task,
     * "Refusal slice X1", not "Subagent · Refusal slice X1"); the label still names it to a screen reader.
     */
    title: Schema.optionalKey(Schema.Literal('summary')),
    /**
     * `meta`: how the call ended is said by the tool's own meta (`timeline.tool.meta:<tool>`, a subagent's "Done · 1h 19m"
     * or "Turn failed"), so the row drops its own Failed and Stopped words; its glyph still shows the state.
     */
    outcome: Schema.optionalKey(Schema.Literal('meta')),
    /**
     * `hidden`: the tool's own `timeline.card:<tool>` draws the row (a card that carries its header), so the timeline
     * draws no generic row and only the card. Any other value is the usual tool row.
     */
    row: Schema.optionalKey(Schema.Literals(['hidden'])),
    /**
     * How a run of consecutive calls names this tool's share (DSH's process groups): `Ran` 2 `commands`, `read` 1
     * `file`. Tools with the same three words count together; a tool without one counts as a tool called. `counted:
     * false` names the share without a number (`coordinated subagents`): its calls are no count of what they act on.
     */
    activity: Schema.optionalKey(
      Schema.Struct({
        verb: Schema.NonEmptyString,
        one: Schema.NonEmptyString,
        many: Schema.NonEmptyString,
        counted: Schema.optionalKey(Schema.Literal(false)),
      }),
    ),
    /**
     * What the approval card reads first for a call of this tool, as Claude Code's and Codex's prompts lead: the action
     * and what it acts on ("Write notes.txt"), one quiet risk phrase, and the lines that will change. A tool with none
     * gets the generic reading (its label, its arguments as key-values, `Network` when it names a `url`).
     */
    approval: Schema.optionalKey(ToolApproval),
  }),
  /**
   * A page a plugin draws in place of the shell for one address (`?replay=<file>`, `?setup`, `#pair`): the page resolves
   * it before the shell mounts, so the shell names no plugin's boot mode. `beforeConnect`: drawn before the page has a
   * connection (a login, a pairing), so the server lists it in the page's boot data rather than `ui.contributions`.
   */
  Schema.TaggedStruct('PageRoute', {
    plugin: Schema.NonEmptyString,
    id: Schema.NonEmptyString,
    title: Schema.NonEmptyString,
    on: Schema.Union([
      Schema.TaggedStruct('Query', { param: PanelParam }),
      Schema.TaggedStruct('Hash', { hash: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,39}$/u)) }),
    ]),
    beforeConnect: Schema.optionalKey(Schema.Boolean),
    source: IslandSource,
  }),
  /**
   * A list of rows a plugin's UI adds to the page's `UiSnapshot` (golden rule 12): a driver addresses its rows by
   * `items.<list>`, and a page command names that path in its `affects`. The plugin's web module fills the rows from the
   * page's state; the declaration lets an agent and a test know the list and its owner while it is empty. `title` says
   * what one row stands for (`Pending approval`).
   */
  Schema.TaggedStruct('ListProvider', {
    plugin: Schema.NonEmptyString,
    id: Schema.NonEmptyString,
    list: Schema.String.check(Schema.isPattern(/^[a-z][a-zA-Z0-9]*(\.[a-z][a-zA-Z0-9]*)*$/u)),
    title: Schema.NonEmptyString,
  }),
  /**
   * A command the composer's `/` and `+` menus offer (DSH's slash commands): `/<slash>` with its title and a line on what
   * it does, under its `section` (`thread`: about this thread, beside it; `commands`; `mcp`: MCP servers). It runs a page
   * command (`page.*`, as the palette runs one) or an operation whose input names the focused thread as `{threadId}`.
   * The REPL and the TUI run the operation (`run`, or `terminal` where `run` is a page command): words typed after the
   * name are that operation's `notre` flags and arguments over the declared input, and `opens` names the answer's field
   * holding the thread the terminal moves to (a fork, a handoff, a rewound conversation).
   */
  Schema.TaggedStruct('ComposerCommand', {
    plugin: Schema.NonEmptyString,
    id: Schema.NonEmptyString,
    slash: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,39}$/)),
    title: Schema.NonEmptyString,
    description: Schema.optionalKey(Schema.String),
    /** An icon name the page knows (`iconMasks`: `plan`, `chat`, `archive`…); a generic mark otherwise. */
    icon: Schema.optionalKey(Schema.String),
    section: Schema.Literals(['thread', 'commands', 'mcp']),
    run: Schema.Union([
      Schema.TaggedStruct('Page', { command: Schema.NonEmptyString, input: Schema.Record(Schema.String, Schema.Json) }),
      Schema.TaggedStruct('Operation', { operation: Schema.NonEmptyString, input: Schema.Record(Schema.String, Schema.Json) }),
    ]),
    /** The operation a terminal runs where `run` is a page command (`/rewind` opens a panel on the page). */
    terminal: Schema.optionalKey(Schema.TaggedStruct('Operation', { operation: Schema.NonEmptyString, input: Schema.Record(Schema.String, Schema.Json) })),
    /** The answer's dotted field holding the thread a terminal moves to once the operation answered (`id`, `handoff.threadId`). */
    opens: Schema.optionalKey(FieldPath),
    /** `true`: offered only once the thread exists (an operation on it); a new thread's menu leaves it out. */
    needsThread: Schema.optionalKey(Schema.Boolean),
    /** `true`: also offered in the composer's ⋯ menu beside the model (DSH's more actions), under its `title`. */
    more: Schema.optionalKey(Schema.Boolean),
  }),
  /**
   * A typed page command a plugin adds beside the shell's own (golden rule 12): `page.<plugin>.<name>`, with the input
   * it takes as JSON Schema (`pageCommandInput`), who may run it, its palette rows and what it does. The palette lists
   * its rows, a WebMCP tool of the same name exists when `authority` is `any`, and a replay or a test runs it by id;
   * none of them knows the plugin. `human`: a person decides it (an agent is refused), as for the shell's own sends.
   */
  /**
   * What the composer's `@` offers for one mention kind (DSH's reference sources): the page calls the query `operation`
   * with `input` (a string value `{query}` is what was typed after the `@`, `{threadId}` the focused thread, `{limit}` the
   * rows wanted, as a number), reads the rows at `list` (a dotted path; default: the answer itself) and draws each with
   * the templates. A pick inserts `@<kind>:<target>`, which the plugin that owns the kind resolves for the agent
   * (`agent.context.inject`). `layout: 'paths'`: the rows are paths, drawn as a file under its folder, and a folder is
   * stepped into. Listed only while the plugin is on.
   */
  Schema.TaggedStruct('MentionSource', {
    plugin: Schema.NonEmptyString,
    id: Schema.NonEmptyString,
    kind: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,23}$/)),
    /** A one-letter prefix that narrows the list to this kind (`@t:` for threads). */
    alias: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-z]$/))),
    /**
     * `true`: `<alias>:<target>` written in a message without its `@` (`b:k3f9`, as an agent's brief names an item) reads
     * as this kind's chip once its read finds the target; one it does not find stays the text it was written as.
     */
    bareRefs: Schema.optionalKey(Schema.Boolean),
    /** The section head its rows sit under; two sources with one title share it (`Threads and files`). */
    title: Schema.NonEmptyString,
    icon: Schema.optionalKey(Schema.String),
    /** The row field naming the row's own icon (an agent's glyph), drawn when the page knows that name; else the label's initial. */
    iconField: Schema.optionalKey(FieldPath),
    /** Where its rows sit in a bare `@` list, lowest first. */
    rank: Schema.Number,
    /** How many rows a bare `@` shows (default 6); a typed prefix always shows 6. */
    bare: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 24 }))),
    operation: Schema.NonEmptyString,
    input: JsonObject,
    list: Schema.optionalKey(FieldPath),
    layout: Schema.optionalKey(Schema.Literals(['rows', 'paths'])),
    /** The field a token names; required for `rows`, a `paths` row is its own target. */
    target: Schema.optionalKey(FieldPath),
    /** The first template that fills is the row's label (default: the target). */
    label: Schema.optionalKey(MentionTemplates),
    /** Every template that fills, joined by ` · `: the muted rest of the line. */
    detail: Schema.optionalKey(MentionTemplates),
    /** The first that fills, drawn muted after the label (`b:k3f9`). */
    handle: Schema.optionalKey(MentionTemplates),
    /** The words a typed query is ranked against (default: the label). */
    search: Schema.optionalKey(MentionTemplates),
    /** `true`: offered only in a thread that exists (a file needs its workspace). No source offers the focused thread itself. */
    needsThread: Schema.optionalKey(Schema.Boolean),
    /** Rows where any `field` holds its `equals` are left out (an agent turned off, or one this machine cannot run). */
    skip: Schema.optionalKey(Schema.Array(Schema.Struct({ field: FieldPath, equals: Schema.Json }))),
    chip: Schema.optionalKey(MentionChip),
  }).check(
    Schema.makeFilter(source =>
      source.layout === 'paths' || source.target !== undefined
        ? undefined
        : `mention source ${source.id} lists rows: name the field its token targets in target`,
    ),
    Schema.makeFilter(source =>
      source.bareRefs !== true || source.alias !== undefined ? undefined : `mention source ${source.id} reads bare refs: give it the alias they start with`,
    ),
  ),
  PaletteScope,
  PaletteFallback,
  /**
   * One kind of object a list row stands for (a thread, a run, a backlog item), as Raycast's action panel knows the
   * selected item: with such a row focused, Mod+. (or ⌘K's first group) lists the kind's `rowActions` whose input takes
   * one of `fields` as a required text, with the row's id filled in. The row carries its id in `attribute` (after
   * `prefix`, when the attribute holds more), so no view writes code for it.
   */
  Schema.TaggedStruct('RowKind', {
    plugin: Schema.NonEmptyString,
    id: Schema.NonEmptyString,
    kind: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,23}$/)),
    title: Schema.NonEmptyString,
    attribute: Schema.String.check(Schema.isPattern(/^(id|data-[a-z][a-z0-9-]*)$/)),
    prefix: Schema.optionalKey(Schema.String),
    /** The `data-part` inside the row that names it for the palette's heading (`row-title`); default: its first line. */
    labelPart: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]*$/))),
    fields: Schema.NonEmptyArray(Schema.String.check(Schema.isPattern(/^[a-z][a-zA-Z0-9]{0,39}$/))),
    /** The plate's glyph (`chat`), as the object's actions page draws its header; absent: none. */
    icon: Schema.optionalKey(DisplayName),
    /** The plate's identity slot (`thread`, `backlog`); absent: neutral. */
    tone: Schema.optionalKey(DisplayName),
    /**
     * The operations a row of this kind offers, in order (the first two answer Enter and Mod+Enter): a curated list,
     * at most eight, as Raycast's action panel and Linear's context menu keep to what one acts on every day.
     */
    rowActions: Schema.Array(Schema.NonEmptyString).check(Schema.isMaxLength(8)),
  }),
  Schema.TaggedStruct('PageCommand', {
    plugin: Schema.NonEmptyString,
    id: Schema.String.check(Schema.isPattern(/^page(\.[a-z][a-z0-9]*){2,}$/)),
    title: Schema.NonEmptyString,
    description: Schema.NonEmptyString,
    /** The JSON Schema (draft 2020-12) of the command's input object. */
    input: JsonObject,
    authority: Schema.Literals(['human', 'any']),
    readOnly: Schema.optionalKey(Schema.Boolean),
    destructive: Schema.optionalKey(Schema.Boolean),
    /** `true`: it acts on the focused thread; its rows are listed and it runs only while a thread tab is focused. */
    needsThread: Schema.optionalKey(Schema.Boolean),
    /**
     * Default keys that run it with `{}` (opencode's `Command.bind`), in the shell's grammar: a chord holding `Mod` or
     * `Alt` (`Mod+Shift+D`, `Alt+1`), or a go-to sequence (`G B`: G, then B). The shell answers them after its own and
     * lists them on its shortcut sheet; a key the page keeps, or that two plugins claim, is dropped and the sheet says so.
     */
    keys: Schema.optionalKey(
      Schema.Array(Schema.String.check(Schema.isPattern(/^(?:(?:Mod\+(?:Alt\+)?(?:Shift\+)?|Alt\+(?:Shift\+)?)[A-Z0-9]|G [A-Z])$/u))).check(
        Schema.isMaxLength(2),
      ),
    ),
    run: PageCommandRun,
    palette: Schema.optionalKey(Schema.Array(PageCommandRow)),
    rows: Schema.optionalKey(PageCommandRows),
  }).check(
    Schema.makeFilter(command =>
      command.id.startsWith(`page.${pageCommandSegment(command.plugin)}.`)
        ? undefined
        : `a page command of ${command.plugin} is named page.${pageCommandSegment(command.plugin)}.<name>`,
    ),
  ),
])
export type UiContribution = typeof UiContribution.Type
export type ToolView = Extract<UiContribution, { readonly _tag: 'ToolView' }>
export type ListProvider = Extract<UiContribution, { readonly _tag: 'ListProvider' }>
export type ComposerCommand = Extract<UiContribution, { readonly _tag: 'ComposerCommand' }>
export type PageCommand = Extract<UiContribution, { readonly _tag: 'PageCommand' }>
export type SettingsSection = Extract<UiContribution, { readonly _tag: 'SettingsSection' }>
export type MentionSource = Extract<UiContribution, { readonly _tag: 'MentionSource' }>
export type RowKind = Extract<UiContribution, { readonly _tag: 'RowKind' }>
export type ThemeContribution = Extract<UiContribution, { readonly _tag: 'Theme' }>
export type MenuItem = Extract<UiContribution, { readonly _tag: 'MenuItem' }>
export type PathOpener = Extract<UiContribution, { readonly _tag: 'PathOpener' }>
export type CodeBlockAction = Extract<UiContribution, { readonly _tag: 'CodeBlockAction' }>
export type StatusItem = Extract<UiContribution, { readonly _tag: 'StatusItem' }>
export type ContextCard = Extract<UiContribution, { readonly _tag: 'ContextCard' }>
export type PaletteScope = typeof PaletteScope.Type
export type MentionChip = typeof MentionChip.Type

export const uiContributions = defineOperation({
  id: 'ui.contributions',
  kind: 'query',
  exposure: ['ui', 'guest'],
  description:
    "The UI plugins contribute: panel kinds (dockable views, with the params they open on and where they open), slot items (named places such as thread.header.actions or statusbar.items) with their order constraints and where their code loads from, tool row views, Settings pages, the composer's `/` commands, its `@` mention sources, the row kinds a list's focused row stands for, typed page commands (`page.<plugin>.<name>`), context menu entries that run one, what opens a file path an answer links to, and themes (colours per scheme and an optional decoration). Plugins add entries with `contributeUi`. Read-only.",
  input: Schema.Struct({ slot: Schema.optionalKey(SlotName) }),
  output: Schema.Array(UiContribution),
})

export const uiOperations = defineOperation({
  id: 'ui.operations',
  kind: 'query',
  exposure: ['ui', 'guest'],
  description:
    'The operation ids the current generation serves, so a page whose credential cannot read `plugins.list` (an invited guest) still decides which slot items draw. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Struct({ operations: Schema.Array(Schema.String) }),
})

export const uiStatusItems = defineOperation({
  id: 'ui.statusItems',
  kind: 'query',
  exposure: ['ui'],
  description:
    "The plugins' status items (`StatusItem` in `ui.contributions`) that have a text now, in declared order: each item's query read and its label filled, the words the web status bar draws. The TUI status line and `notre status` show these. `threadId`: the open thread an item's `{threadId}` reads; without one, thread items draw nothing. `probe` sends each item's live-check input instead (`notre status --probe`), which may ask other machines. `includeHidden` also reads the items a bar offers off (`hiddenByDefault`): `notre status` lists them, a status line does not, and a hidden item costs no read by default. `timeoutMillis` (default 2000) is how long one item may take before it draws as unknown (`<title> ?`). Read-only.",
  input: Schema.Struct({
    threadId: Schema.optionalKey(Schema.String),
    probe: Schema.optionalKey(Schema.Boolean),
    includeHidden: Schema.optionalKey(Schema.Boolean),
    timeoutMillis: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  }),
  output: Schema.Array(StatusItemText),
})

export const uiContextCards = defineOperation({
  id: 'ui.contextCards',
  kind: 'query',
  exposure: ['ui'],
  description:
    "The cards of a thread's context column (`ContextCard` in `ui.contributions`) that have something to say now: each card's query read for the thread, the ones that need you first (with why), then by rank, each with its one-line summary, what changed since you last read the thread, its rows and its actions. The web column, the phone's status strip and the TUI show these. `timeoutMillis` (default 5000) is how long one card's query may take before the card is left out, so one slow plugin never holds the column. Read-only.",
  input: Schema.Struct({
    threadId: Schema.NonEmptyString.annotate({ description: 'Thread id, as `notre threads list` prints it.' }),
    since: Schema.optionalKey(
      Schema.Number.annotate({ description: 'Epoch ms the viewer last read the thread (`threads.seen` `at`): what each card counts as new. Omit for none.' }),
    ),
    timeoutMillis: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  }),
  output: Schema.Array(ContextCardView),
})

/**
 * Adds a plugin's UI entries to `ui.contributions` (a finalize contribution, like `exposeTools`). Guarded by
 * `whenLoaded`, so a kernel without the UI host (`ui-host`) skips the declaration and still loads the plugin.
 */
export const contributeUi = (options: {
  readonly plugin: string
  readonly entries: ReadonlyArray<UiContribution>
  /** A second contribution of one plugin names its part, so `before` / `after` naming `ui-<plugin>` stay unambiguous. */
  readonly part?: string
}) =>
  whenLoaded(
    contribute(uiContributions).finalize({
      name: options.part === undefined ? `ui-${options.plugin}` : `ui-${options.plugin}-${options.part}`,
      map: (entries, input) =>
        Effect.succeed([...entries, ...options.entries.filter(entry => input.slot === undefined || (entry._tag === 'SlotItem' && entry.slot === input.slot))]),
    }),
  )

export class UiModuleUnavailable extends Schema.TaggedError<UiModuleUnavailable>()('UiModuleUnavailable', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export const uiModule = defineOperation({
  id: 'ui.module',
  kind: 'query',
  exposure: ['ui', 'guest'],
  description:
    "Read one prebuilt UI file (ES module, CSS or a sandboxed frame's HTML) from a plugin's own folder, with its SHA-256, so a client loads plugin UI over the same channel as every other call (also through the relay). Only files under the plugin's `ui/` directory are served. Read-only.",
  input: Schema.Struct({ plugin: Schema.NonEmptyString, path: Schema.NonEmptyString }),
  output: Schema.Struct({ source: Schema.String, sha256: Schema.String, contentType: Schema.Literals(['text/javascript', 'text/css', 'text/html']) }),
  error: UiModuleUnavailable,
})
