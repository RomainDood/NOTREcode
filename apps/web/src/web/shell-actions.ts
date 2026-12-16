import { DockSide, DropTarget, Layouts, type Panel, type RailEdit, Rails } from '@notrecode/docklayout/tree'
import { composerAnswers, sendAnswer } from '@notrecode/web-plugin/composer-answers'
import { viewer } from '@notrecode/web-plugin/viewer'
import { GroupAction, LayoutMessage } from '@notrecode/docklayout/ui/model'
import { Mentions } from '@notrecode/runtime-contracts/mention-tokens'
import type { PageCommand, PanelPlacement } from '@notrecode/runtime-contracts/ui'
import type { UiSnapshot } from '@notrecode/ui-control'
import { Array, JsonSchema, Option, Record, Result, Schema, SchemaRepresentation, type Types } from 'effect'
import type { IslandEntry } from './effect-ui/islands.ts'
import { islands } from './effect-ui/islands.ts'
import { ShortcutsMessage } from './shell/chrome-parts.ts'
import { pageRegistry as registry } from './shell/page-registry.ts'
import { PanelActions } from './shell/panel-actions.ts'
import { PanelPlacesStore } from './shell/panel-places.ts'
import { SettingsSectionsMessage, shellSections } from './shell/settings-sections-part.ts'
import { ShellLayout, shellKinds } from './shell/shell-layout.ts'
import type { ShellMessage, ShellMessages, ShellModel } from './shell/shell-model.ts'
import { ShellRead } from './shell/shell-read.ts'
import { ThreadMark } from './shell/thread-tab-act.ts'
import { ThemeMessage } from './shell/theme-part.ts'
import { RunControlMessage } from '@notrecode/runs/web/run-control-part'
import { FollowsFocus } from '@notrecode/web-plugin/thread-launchers'
import { ThreadPanelMessage, type ThreadPanelModel } from '@notrecode/threads/web/thread-panel-part'
import { ThreadViewMessage } from '@notrecode/threads/web/thread-view-part'
import { TurnScope, turnScopeLabels } from '@notrecode/threads/web/turn-scope'
import { FindKind } from '@notrecode/threads/find-in-thread'
import { ScrubberEvents } from '@notrecode/threads/web/scrub'
import { ThreadReplayEvent } from '@notrecode/threads/web/thread-replay'
import { FrameRate, themeModes, WebTheme } from '@notrecode/web-plugin/theme'
import { MessageLines } from '@notrecode/threads/timeline'
import type { PaletteContext } from './views/palette.ts'
import { PromptRecall, RecallStep } from '@notrecode/threads/web/composer-recall'
import { QueueChange } from '@notrecode/threads/web/queue-change'
import { MentionTemplating } from '@notrecode/threads/web/mention-templates'
import { RailFolderIcons } from './shell/rail-folder-icons.ts'
import { earlierRow, WebItems, WebOverlays, WebPaths, WebWhen } from './ui-control/snapshot.ts'

/**
 * The shell's UI actions, declared once: the command palette lists them (its resting rows, the theme and profile rows
 * for a query, the approval and composer rows when they apply) and the WebMCP bridge registers each as the
 * tool `page.<name>` (`page-actions.ts` adds the layout's own). Each sends the Messages the matching click or key
 * sends, so the palette, an agent and a test drive the same update. A lazy chunk: the palette fetches it right after
 * boot, the WebMCP glue with its own chunk, so the page's entry pays for neither these Schemas nor these texts.
 */

/** Who runs an action: the palette (the user's own click) or an agent, whose kernel calls carry `correlationId`. */
export interface ActionCall {
  readonly m: ShellMessages
  readonly model: ShellModel
  /** `webmcp:page.<name>:<n>` for a WebMCP call: the decisions log and traces show the channel; `''` for a click. */
  readonly correlationId: string
}

/** What the palette lists for one action now: a row per entry, labelled, ranked by its keywords, run with `input`. */
export interface PaletteEntry<Input> {
  /** Distinguishes several rows of one action (`action:theme.choose:dark`). */
  readonly key?: string
  readonly label: string
  readonly description?: string
  readonly keywords: string
  readonly input: Input
  /** Listed only while every word of the query starts one of the row's, so the resting list stays short. */
  readonly onQuery?: boolean
  /** About what the focused thread can do now (approve, send, retry): listed first, under This thread, as Linear does. */
  readonly contextual?: boolean
  /**
   * Rows of one action that share a page sit behind one row of this label (Linear's nested pages, `Change theme…`): the
   * palette lists them on that page, and for a query that names them.
   */
  readonly page?: string
  /**
   * This row is one of the page's own ways in (`Change theme…`, `Appearance`), not one of its choices: the palette draws
   * it as a row that opens the page, and the page leaves it out.
   */
  readonly pageParent?: boolean
  /**
   * The palette previews what this row would run as the highlight moves over it (the theme quick pick: VS Code's theme
   * picker paints the editor as the arrows move). `ShellAction.preview` says what a preview of the action is.
   */
  readonly previews?: boolean
  /** The glyph in the row's plate (`clock`), an `iconMasks` name; absent: the generic command glyph. */
  readonly icon?: string
  /** The word at the row's right edge (`Command`, `Setting`); absent: `Command`. */
  readonly kind?: string
  /** The identity slot the plate takes (`backlog`, `thread`); absent: the neutral plate. */
  readonly tone?: string
}

/** The palette's view of the page when it lists actions: its context and the query typed. */
export interface PaletteQuery extends PaletteContext {
  readonly query: string
}

/** Find in thread's starting input: only the keys the caller gave, since the contract refuses an absent key holding undefined. */
interface FindOpening {
  query?: string
  kinds?: ReadonlyArray<FindKind>
}

/** What a command's `when` reads: the frame a driver reads, never the shell's model. */
type FrameCheck = (snapshot: UiSnapshot) => boolean

/** A key that runs an action with `{}`, only while the frame shows `when` (absent: always). */
interface ActionKey {
  /** The key in the shell's grammar: `Mod+K`, `Escape`, `,`. */
  readonly keys: string
  readonly when?: FrameCheck
}

export interface ShellAction {
  /** The stable id: the tool is `page.<name>`, the palette row `action:<name>`. */
  readonly name: string
  readonly title: string
  readonly description: string
  readonly input: Schema.Top
  readonly readOnly: boolean
  readonly destructive: boolean
  readonly webmcpLocal: boolean
  /** The state paths the command moves (`WebPaths`): a controller checks the next frame moved along them. */
  readonly affects: ReadonlyArray<string>
  /** What the frame must show for the command to apply. Absent means always. */
  readonly when?: FrameCheck
  /** The keys bound to it that depend on the frame; the ones that always run are `key-bindings.ts`'s. */
  readonly keys: ReadonlyArray<ActionKey>
  /**
   * Why the palette lists no row for it: it is the palette itself, the drop or × the user does in place, or a row's own
   * action. `test/shell-actions.test.ts` fails when an action neither lists a row nor says why.
   */
  readonly paletteless?: string
  /** Decodes `input`, then returns the Messages to dispatch, or why the input or the page refuses the action. */
  readonly run: (call: ActionCall & { readonly input: unknown }) => ReadonlyArray<ShellMessage> | string
  readonly palette: (query: PaletteQuery) => ReadonlyArray<PaletteEntry<Schema.Json>>
  /**
   * What moving the palette's highlight over one of this action's rows does, for the actions whose rows can show what
   * they would run: called with the row's input, and with `undefined` when the highlight leaves it or the palette
   * closes. It paints and saves nothing (`page.theme.choose` previews a theme on this page alone).
   */
  readonly preview?: (call: ActionCall & { readonly input: unknown }) => ReadonlyArray<ShellMessage> | string
  /** Rows read from a query (`PageCommand.rows`): the palette reads them while open, for a query that names them. */
  readonly rows?: QueriedRows
}

/** A command's palette rows that come from a query's answer, one per row it holds. */
export interface QueriedRows {
  /** The call this query names its rows with, or undefined while no word typed starts one of its keywords. */
  readonly read: (query: PaletteQuery) => { readonly operation: string; readonly input: JsonObject } | undefined
  /** Its rows for this query, from the answer read at this open. */
  readonly listed: (query: PaletteQuery, answer: Schema.Json | undefined) => ReadonlyArray<PaletteEntry<Schema.Json>>
}

const action = <S extends Schema.Top & Schema.ConstraintDecoder<unknown>>(options: {
  readonly name: string
  readonly title: string
  readonly description: string
  readonly input: S
  readonly readOnly?: boolean
  readonly destructive?: boolean
  readonly webmcpLocal?: boolean
  readonly affects: ReadonlyArray<string>
  readonly when?: FrameCheck | undefined
  readonly keys?: ReadonlyArray<ActionKey>
  readonly paletteless?: string
  readonly run: (call: ActionCall & { readonly input: S['Type'] }) => ReadonlyArray<ShellMessage> | string
  readonly palette?: (query: PaletteQuery) => ReadonlyArray<PaletteEntry<S['Type'] & Schema.Json>>
  readonly preview?: (call: ActionCall & { readonly input: S['Type'] | undefined }) => ReadonlyArray<ShellMessage> | string
}): ShellAction => {
  const decode = Schema.decodeUnknownResult(options.input)
  const declared: ShellAction = {
    name: options.name,
    title: options.title,
    description: options.description,
    input: options.input,
    readOnly: options.readOnly ?? false,
    destructive: options.destructive ?? false,
    webmcpLocal: options.webmcpLocal ?? false,
    affects: options.affects,
    keys: options.keys ?? [],
    run: call => Result.match(decode(call.input), { onFailure: error => error.message, onSuccess: input => options.run({ ...call, input }) }),
    palette: options.palette ?? (() => []),
  }
  const built: Types.Mutable<ShellAction> = { ...declared }
  if (options.when !== undefined) built.when = options.when
  if (options.paletteless !== undefined) built.paletteless = options.paletteless
  const preview = options.preview
  // Only the actions whose rows show what they would run carry one; no row input is the end of a preview, not a preview.
  if (preview === undefined) return built
  return {
    ...built,
    preview: (call: ActionCall & { readonly input: unknown }) =>
      call.input === undefined
        ? preview({ ...call, input: undefined })
        : Result.match(decode(call.input), { onFailure: () => [], onSuccess: input => preview({ ...call, input }) }),
  }
}

const layoutWords = 'layout layouts arrangement workspace'

/** A word typed starts one of the layout words: the palette reads the saved layouts then, not at rest. */
const namesLayouts = (query: PaletteQuery) =>
  query.query
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .some(part => part !== '' && layoutWords.split(' ').some(word => word.startsWith(part)))

const decodePresets = Schema.decodeUnknownOption(Schema.Struct({ presets: Schema.Array(Schema.Struct({ name: Schema.String })) }))

const JsonObject = Schema.Record(Schema.String, Schema.Json)
type JsonObject = typeof JsonObject.Type
const isJsonObject = Schema.is(JsonObject)

const noInput = Schema.Struct({})
const empty = {}

const dialogAnswer = Schema.Struct({ id: Schema.String, choice: Schema.String })

/**
 * Checks an answer against the question the page shows, with the dialog host's refusal codes in its words, then settles
 * it. `by` is the command's, never the input's: who answers is which command ran.
 */
const answerDialog = (call: ActionCall & { readonly input: typeof dialogAnswer.Type }, by: 'human' | 'agent'): ReadonlyArray<ShellMessage> | string => {
  const open = call.model.dialog
  if (open === null || open.id !== call.input.id)
    return `unknown-dialog: no dialog ${call.input.id} is open${open === null ? '' : `; the page shows ${open.id}`}. Read the snapshot's dialog overlay and answer the one it names.`
  if (by === 'agent' && open.request.decidedBy === 'human')
    return `authority: "${open.request.title}" is for a person to answer. Ask the user to answer it on the page, or to run page.dialog.answer.`
  if (call.input.choice !== 'cancel' && !open.request.choices.some(choice => choice.id === call.input.choice))
    return `invalid-choice: "${open.request.title}" offers no choice ${call.input.choice}. Answer with one of ${[...open.request.choices.map(choice => choice.id), 'cancel'].join(', ')}.`
  return [call.m.AnsweredDialog({ id: open.id, choice: call.input.choice, by })]
}

/** The thread tab the chrome acts on, or why there is none. */
const currentThread = (model: ShellModel): ThreadPanelModel | string =>
  model.threads[model.currentPanel] ?? 'No thread tab is open: run page.thread.new or page.thread.open first.'

/**
 * The focused page's own search field selector, when it has one on screen: a marked search field (`data-page-search`, the
 * page's primary search) in the focused panel or the open Settings dialog, else a plain search input there. Cmd+F
 * focuses that field instead of Find in thread, as Settings' and a plugin page's own search expect.
 */
const pageSearchSelector = (model: ShellModel): string | undefined => {
  if (typeof document === 'undefined') return undefined
  const focused = ShellRead.focusedUrlState(model).panel
  const scopes = [focused === '' ? '' : `[data-wb-body="${focused}"]`, '[data-settings-dialog]'].filter(scope => scope !== '')
  const visible = (element: Element) => {
    if (!(element instanceof HTMLElement) || element.closest('[hidden]') !== null) return false
    if (element instanceof HTMLInputElement && element.disabled) return false
    const style = globalThis.getComputedStyle?.(element)
    return style === undefined || (style.display !== 'none' && style.visibility !== 'hidden')
  }
  for (const scope of scopes) {
    for (const marker of ['input[data-page-search]', 'input[type="search"]']) {
      const selector = `${scope} ${marker}`
      if ([...document.querySelectorAll(selector)].some(visible)) return selector
    }
  }
  return undefined
}

/** The strip's controls answer only while this tab is paired: the strip draws no Hide or chip before that. */
const pairedOnly = (call: ActionCall, message: ShellMessage): ReadonlyArray<ShellMessage> | string =>
  call.model.webmcpRequested ? [message] : 'The tab is not paired for WebMCP: run page.webmcp… after pairing.'

const toThreadView = (call: ActionCall, messages: ReadonlyArray<ThreadViewMessage>): ReadonlyArray<ShellMessage> =>
  messages.map(message => call.m.GotThreadsMessage({ key: call.model.currentPanel, message: ThreadPanelMessage.GotThreadViewMessage({ message }) }))

/** A scrubber event for the focused thread's open replay, or why there is none. */
const replayTo = (call: ActionCall, event: typeof ScrubberEvents.Type): ReadonlyArray<ShellMessage> | string => {
  const thread = currentThread(call.model)
  if (typeof thread === 'string') return thread
  if (thread.threadView.scrub === null) return 'The focused thread is not replaying: page.thread.replay opens it.'
  return toThreadView(call, [ThreadViewMessage.Replay({ event: ThreadReplayEvent.Scrubbed({ event }) })])
}

const correlation = (call: ActionCall) => (call.correlationId === '' ? {} : { correlationId: call.correlationId })

const AttachedFile = Schema.Struct({
  name: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(256)),
  mediaType: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(128))),
  text: Schema.optionalKey(Schema.String),
  base64: Schema.optionalKey(Schema.String),
})

const bytesOf = (base64: string) => Uint8Array.from(atob(base64), character => character.charCodeAt(0))

/**
 * An image's right-click menu (`views/image-menu-component.ts`): one page command per entry. A picture onto the
 * clipboard, a download, a window on the server's screen: none moves the frame's lists.
 */
const imageVerbs = {
  copy: {
    affects: ['clipboard'],
    paletteless: 'it needs an image: a right click on the image opens its menu, whose Copy image runs it',
    title: 'Copy an image',
    description:
      "Copies the focused thread's image `uri` (a sent `artifact:` attachment, or an image a message names) onto the clipboard as a picture, as its menu's Copy image does. Nothing is sent.",
  },
  download: {
    affects: ['download'],
    paletteless: 'it needs an image: a right click on the image opens its menu, whose Download runs it',
    title: 'Download an image',
    description: "Saves the focused thread's image `uri` through the browser's download, under its own name, as its menu's Download does. Nothing is sent.",
  },
  reveal: {
    affects: ['files'],
    paletteless: 'it needs a stored image: a right click on the image opens its menu, whose Show in Finder runs it',
    title: 'Show an image in Finder',
    description:
      "Shows the focused thread's stored image `uri` (`artifact:`) in the file manager of the machine notrecode runs on (`artifacts.reveal`), as its menu's Show in Finder does. Only on that machine; runs only when the user asked.",
  },
} as const

/** The words that name the theme quick pick: a query starting one of them reads `ui.contributions` for a plugin's themes. */
const themeWords = 'theme themes appearance color colour scheme picker palette'

/**
 * Every word typed starts one of the theme words (`theme`, `appearance`, `palette`): the palette reads the plugin's
 * themes then, not at rest and not for the stray `t` a prefix is typed through.
 */
const namesThemes = (query: PaletteQuery) => {
  const typed = query.query
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter(part => part !== '')
  return typed.length > 0 && typed.every(part => part.length >= 3 && themeWords.split(' ').some(word => word.startsWith(part)))
}

/** A theme as `ui.contributions` answers it: what the quick pick's row needs to name it and say whether it moves. */
const ContributionTheme = Schema.Struct({
  _tag: Schema.Literal('Theme'),
  id: Schema.String,
  title: Schema.String,
  light: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({ decoration: Schema.optionalKey(Schema.NullOr(Schema.Struct({ animation: Schema.optionalKey(Schema.NullOr(Schema.Json)) }))) }),
    ),
  ),
  dark: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({ decoration: Schema.optionalKey(Schema.NullOr(Schema.Struct({ animation: Schema.optionalKey(Schema.NullOr(Schema.Json)) }))) }),
    ),
  ),
})
const isTheme = Schema.is(ContributionTheme)
// The answer holds every kind of contribution (panel kinds, slot items, page commands, themes): each entry is read on its
// own, so a kind this row does not name cannot hide the themes beside it.
const decodeContributions = Schema.decodeUnknownOption(Schema.Array(Schema.Unknown))

/** The rows a plugin's themes make on the quick pick's page: a theme the preset paints alone is not listed twice. */
const contributedThemeRows = (answer: Schema.Json | undefined): ReadonlyArray<PaletteEntry<Schema.Json>> =>
  Option.match(decodeContributions(answer ?? null), {
    onNone: () => [],
    onSome: entries =>
      entries.flatMap(entry => {
        if (!isTheme(entry)) return []
        const moves = entry.light?.decoration?.animation != null || entry.dark?.decoration?.animation != null
        return [
          {
            key: `theme:${entry.id}`,
            page: 'Change theme…',
            previews: true,
            label: `Theme: ${entry.title}`,
            description: moves ? 'Animated' : '',
            keywords: `appearance theme theme picker ${entry.title} ${entry.id}`,
            input: { name: entry.id },
            onQuery: true,
          } satisfies PaletteEntry<Schema.Json>,
        ]
      }),
  })

/**
 * The theme quick pick (VS Code's `Preferences: Color Theme`, Raycast's appearance page): two ways in — `Change theme…`
 * and `Appearance` — then the scheme and the built-in themes, with a plugin's themes read from `ui.contributions`. Every
 * choice previews on the page as the arrows move over it, so a person sees a theme before they keep it.
 */
const themeRows: ReadonlyArray<PaletteEntry<{ readonly mode?: (typeof themeModes)[number]; readonly name?: string }>> = [
  { key: 'pick', page: 'Change theme…', pageParent: true, label: 'Change theme…', icon: 'palette', keywords: `${themeWords} look`, input: {}, onQuery: true },
  {
    key: 'appearance',
    page: 'Change theme…',
    pageParent: true,
    label: 'Appearance',
    icon: 'palette',
    keywords: `${themeWords} look switch`,
    input: {},
    onQuery: true,
  },
  {
    key: 'light',
    page: 'Change theme…',
    previews: true,
    label: 'Theme: light',
    icon: 'sun',
    keywords: 'appearance color scheme day',
    input: { mode: 'light' },
    onQuery: true,
  },
  {
    key: 'dark',
    page: 'Change theme…',
    previews: true,
    label: 'Theme: dark',
    icon: 'moon',
    keywords: 'appearance color scheme night',
    input: { mode: 'dark' },
    onQuery: true,
  },
  {
    key: 'system',
    page: 'Change theme…',
    previews: true,
    label: 'Theme: follow the system',
    icon: 'monitor',
    keywords: 'appearance color scheme auto os',
    input: { mode: 'system' },
    onQuery: true,
  },
  {
    key: 'default',
    page: 'Change theme…',
    previews: true,
    label: 'Theme: graphite',
    icon: 'palette',
    keywords: 'appearance default palette',
    input: { name: 'default' },
    onQuery: true,
  },
  {
    key: 'warm',
    page: 'Change theme…',
    previews: true,
    label: 'Theme: warm',
    icon: 'palette',
    keywords: 'appearance palette stone',
    input: { name: 'warm' },
    onQuery: true,
  },
  {
    key: 'contrast',
    page: 'Change theme…',
    previews: true,
    label: 'Theme: high contrast',
    icon: 'palette',
    keywords: 'appearance accessibility palette',
    input: { name: 'contrast' },
    onQuery: true,
  },
]

interface ThreadTab {
  kind: string
  params: { threadId: string }
  title?: string
  to?: DropTarget
  move?: boolean
  background?: boolean
  beside?: boolean
}

/** The tab `page.thread.open` opens beside the focused one, or at `to` (a drop), where an open tab of the thread moves. */
const threadTab = (input: {
  readonly threadId: string
  readonly title?: string | undefined
  readonly to?: DropTarget | undefined
  readonly background?: boolean | undefined
  readonly beside?: boolean | undefined
}) => {
  const opened: ThreadTab = { kind: shellKinds.thread, params: { threadId: input.threadId } }
  if (input.title !== undefined) opened.title = input.title
  if (input.background === true) opened.background = true
  if (input.beside === true) opened.beside = true
  if (input.to !== undefined) {
    opened.to = input.to
    opened.move = true
  }
  return LayoutMessage.OpenedPanel(opened)
}

/** A `page.tab.*` command's input: the tab it acts on, the focused group's shown tab when left out. */
const tabInput = Schema.Struct({
  panel: Schema.optionalKey(Schema.String.annotate({ description: 'A panel id from page.state (`p1`, `p2`…); the focused tab when left out.' })),
})

/** The palette's Open another in a tab: `page.tab.layout` with `openCopy` on the focused tab. */
const openCopyRow: PaletteEntry<{ readonly action: GroupAction }> = {
  key: 'openCopy',
  label: 'Open another in a tab',
  keywords: 'duplicate copy clone new instance second tab view',
  input: { action: 'openCopy' },
  onQuery: true,
}

/** The tab a `page.tab.*` command acts on, or why there is none. */
const tabOf = (model: ShellModel, panel: string | undefined): Panel | string => {
  const found = panel === undefined ? ShellRead.focusedPanel(model.panels.layout) : model.panels.layout.panels[panel]
  if (found !== undefined) return found
  return panel === undefined
    ? 'No tab is focused: name one with `panel` (page.state lists layout.panels).'
    : `No tab ${panel} is open: page.state lists the open tabs (layout.panels).`
}

/** The Messages a `page.tab.*` command sends to the layout for its tab, or why it refuses. */
const onTab = (call: ActionCall, panel: string | undefined, messages: (tab: Panel) => ReadonlyArray<LayoutMessage> | string) => {
  const tab = tabOf(call.model, panel)
  if (typeof tab === 'string') return tab
  const sent = messages(tab)
  return typeof sent === 'string' ? sent : sent.map(message => call.m.GotPanelsMessage({ message }))
}

const folderInput = Schema.Struct({
  folder: Schema.String.annotate({ description: 'A rail folder id from page.state (`layout.docks.left.folders`, `f<n>`).' }),
})

/** The rail edit a `page.rail.*` command sends, or why it would change nothing. */
const railEdit = (call: ActionCall, edit: RailEdit): ReadonlyArray<ShellMessage> | string =>
  Rails.apply(call.model.panels.layout, edit) === call.model.panels.layout
    ? `Nothing to change: page.state lists the rail's views (layout.docks.left.group) and folders (layout.docks.left.folders).`
    : [call.m.GotPanelsMessage({ message: LayoutMessage.EditedRail({ edit }) })]

/** A `page.rail.folder.*` command on a folder the rail holds, or why there is none. */
const onRail = (call: ActionCall & { readonly input: { readonly folder: string } }, run: () => ReadonlyArray<ShellMessage> | string) =>
  Rails.sideOf(call.model.panels.layout, call.input.folder) === undefined
    ? `No rail folder ${call.input.folder}: page.state lists them (layout.docks.left.folders).`
    : run()

const ThreadId = Schema.String.check(Schema.isNonEmpty()).annotate({ description: 'A thread id (`threads.list`, or a thread tab in page.state).' })

/** The thread the chrome acts on, as an island's `threadId` param: `''` when no thread tab is open. */
const focusedThreadId = (model: ShellModel): string => model.threads[model.currentPanel]?.threadView.threadId ?? ''

/** The threads plugin's list kind: `/` focuses its search. */
const threadListKind = 'threads'

/**
 * The thread one step down (`1`) or up (`-1`) the list from the current one, in the order the list draws it, else the
 * order `threads.list` answers (a page without the list). Off the list, down starts at the top and up at the bottom.
 */
const steppedThread = (call: ActionCall, step: 1 | -1): ReadonlyArray<ShellMessage> | string => {
  const order = Array.isReadonlyArrayNonEmpty(call.model.threadOrder) ? call.model.threadOrder : call.model.threadTitles.map(thread => thread.threadId)
  if (Array.isReadonlyArrayEmpty(order)) return 'No thread to go to yet: start one with page.thread.new.'
  const at = order.indexOf(focusedThreadId(call.model))
  const target = at === -1 ? order.at(step === 1 ? 0 : -1) : order[at + step]
  if (target === undefined) return []
  const title = call.model.threadTitles.find(thread => thread.threadId === target)?.title ?? ''
  return [call.m.PaletteRan({ action: { _tag: 'SwitchThread', threadId: target, title } })]
}

/** What opening a panel reads off its kind (`PanelKind`, or a built-in island's entry): the params it declares and where it opens. */
interface PanelOpening {
  readonly id: string
  readonly title: string
  readonly params?: ReadonlyArray<string> | undefined
  readonly needs?: ReadonlyArray<string> | undefined
  readonly opensIn?: PanelPlacement | undefined
  /** The param that makes two panels of this kind distinct: an open naming it twice is one tab, not two. */
  readonly instanceKey?: string | undefined
  /** A view of one thread offered in every thread's header; without a declared `threadId` param it follows focus. */
  readonly threadLauncher?: boolean | undefined
}

/** A kind that shows one thread: it opens on the focused thread, so its palette row waits for one. */
const showsThread = (kind: Pick<PanelOpening, 'params'>): boolean => kind.params?.includes('threadId') === true

/**
 * Where a kind opens (`PanelKind.opensIn`): undeclared, the focused group; `main`, the main area's focused group even when
 * a side area has the focus; a side area's first tab, the bottom area's last tab, or a split beside the focused thread.
 */
const placement = (opensIn: PanelPlacement | undefined, model: ShellModel): DropTarget | undefined => {
  if (opensIn === 'main') {
    const main = Layouts.mainGroups(model.panels.layout)
    const group = model.panels.mainGroup !== null && main.includes(model.panels.mainGroup) ? model.panels.mainGroup : main[0]
    return group === undefined ? undefined : { _tag: 'Center', group }
  }
  if (opensIn === 'left' || opensIn === 'right') return { _tag: 'Dock', side: opensIn, index: 0 }
  if (opensIn === 'bottom') {
    const bottom = Layouts.bottomOf(model.panels.layout).group
    return { _tag: 'Bottom', index: bottom === null ? 0 : (model.panels.layout.groups[bottom]?.panels.length ?? 0) }
  }
  if (opensIn !== 'beside') return undefined
  const group = Object.values(model.panels.layout.groups).find(candidate => candidate.panels.includes(model.currentPanel))
  return group === undefined ? undefined : { _tag: 'Edge', group: group.id, edge: 'right' }
}

/** Whether a tab of this kind sits in a side area (the left or right sidebar). */
const docked = (model: ShellModel, kind: string): boolean => {
  const layout = model.panels.layout
  return Object.values(layout.groups).some(
    group => Layouts.dockOf(layout, group.id) !== undefined && group.panels.some(panel => layout.panels[panel]?.kind === kind),
  )
}

/**
 * The panel a keyless open reuses: a kind keyed by one param (`instanceKey`: Files by the path it shows) opened without
 * that param means "this view", not "one more tab of it" (VS Code's ⌘P reuses the explorer open on another file), so the
 * instance open for the same thread is focused. Undefined: none is open, and it opens as it declares.
 */
const instanceToReuse = (model: ShellModel, kind: PanelOpening, params: JsonObject): Panel | undefined => {
  const key = kind.instanceKey
  if (key === undefined) return undefined
  const shown = params[key]
  if (typeof shown === 'string' && shown !== '') return undefined
  const panels = Object.values(model.panels.layout.panels)
  const wanted = panels.filter(panel => panel.kind === kind.id && (params['threadId'] === undefined || panel.params['threadId'] === params['threadId']))
  return wanted.find(panel => panel.id === model.currentPanel) ?? wanted[0]
}

/**
 * The panel an open on the focused thread reuses for a view that follows focus (the VS Code explorer, not one more copy
 * of it): the VCS graph's rail tab already shows the focused thread, so the thread header's icon, the Changes card and an
 * agent naming that thread show it instead of adding a second VCS graph beside it. One pinned to that thread counts too.
 * A place the person picked (`chosen`, the places chevron) only reuses a panel already there: the rail tab stays in the
 * rail and the pick opens one where it asked. An open on another thread opens its own.
 */
const panelShowingFocusedThread = (model: ShellModel, kind: PanelOpening, params: JsonObject, chosen: PanelPlacement | undefined): Panel | undefined => {
  if (!FollowsFocus.kind(kind)) return undefined
  const threadId = params['threadId']
  if (typeof threadId !== 'string' || threadId === '' || threadId !== focusedThreadId(model)) return undefined
  const layout = model.panels.layout
  const showing = Object.values(layout.panels).filter(panel => panel.kind === kind.id && (panel.params['threadId'] === threadId || FollowsFocus.panel(panel)))
  const there = chosen === undefined ? showing : showing.filter(panel => PanelPlacesStore.placeOf(layout, panel.id) === chosen)
  return there.find(panel => panel.id === model.currentPanel) ?? there.find(panel => panel.params['threadId'] === threadId) ?? there[0]
}

/** An open panel shown again with `params`, named by id (a panel keyed by nothing has no other name); it keeps its title. */
const reopened = (panel: Panel, params: JsonObject): LayoutMessage => {
  const opened = { kind: panel.kind, params, panel: panel.id }
  return LayoutMessage.OpenedPanel(panel.title === undefined ? opened : { ...opened, title: panel.title })
}

/**
 * Opens a kind where this device last put it, else where it declares: a `threadId` it reads and the caller left out is the
 * focused thread's, and a place the person picked (`chosen`) is remembered for the kind (VS Code's view containers, the
 * places chevron's Reset to default place clearing it). The one path for the built-in islands, a plugin's `PanelKind` and
 * a `PageCommand` that opens one.
 */
const openPanel = (
  call: ActionCall,
  kind: PanelOpening,
  given: JsonObject,
  chosen?: PanelPlacement,
  extra: { readonly background?: boolean | undefined; readonly beside?: boolean | undefined } = {},
): ReadonlyArray<ShellMessage> | string => {
  const missing = (kind.needs ?? []).find(param => typeof given[param] !== 'string' || given[param] === '')
  if (missing !== undefined) return `${kind.title} opens on one ${missing}: pass params.${missing}, or open it from a row that names one.`
  const fill = showsThread(kind) && !Object.hasOwn(given, 'threadId')
  const threadId = focusedThreadId(call.model)
  if (fill && threadId === '') return `${kind.title} shows one thread: focus a thread tab first (page.thread.open), or pass params.threadId.`
  const params = fill ? { ...given, threadId } : given
  // The instance already open keeps its own params (the file it shows) and takes the opener's over them, so the layout
  // focuses that tab and its body mounts on what the opener added.
  const reused = instanceToReuse(call.model, kind, params)
  if (reused !== undefined)
    return [
      call.m.GotPanelsMessage({
        message: LayoutMessage.OpenedPanel({
          kind: kind.id,
          params: { ...reused.params, ...params },
          ...(extra.background === true ? { background: true } : {}),
        }),
      }),
    ]
  // A follower keeps following: it takes what else the opener names (a revision) but not the thread.
  const showing = panelShowingFocusedThread(call.model, kind, params, chosen)
  if (showing !== undefined) {
    const { threadId: _focused, ...named } = params
    if (chosen !== undefined) PanelPlacesStore.remember({ kind: kind.id, place: chosen })
    return [
      call.m.GotPanelsMessage({
        message: reopened(showing, { ...showing.params, ...(FollowsFocus.panel(showing) ? named : params) }),
      }),
    ]
  }
  // Where this device last put the kind, and where a move left it: the place the person picked wins, then the remembered
  // place, then where the kind sits now, then what the view declares. A wide view that declares the main area leaves a
  // sidebar's rail wherever it sits (shown 240 px wide it is unreadable). The places are this command's own device state,
  // so it writes them here: a pick at once, a move the next time its kind opens (where it sits is read then).
  const remembered = PanelPlacesStore.remembered(kind.id)
  const sitting = PanelPlacesStore.openPlace(call.model.panels.layout, kind.id, call.model.currentPanel)
  const enforced = kind.opensIn === 'main' && (sitting === 'left' || sitting === 'right') ? 'main' : undefined
  const place = chosen ?? remembered ?? enforced ?? sitting ?? kind.opensIn
  // Where this open actually leaves the kind: a pick, the readability move, or the place a move left it in. A kind opened
  // fresh where its view declares is not recorded, so a view's new declared place still shows.
  const landed = chosen ?? enforced ?? sitting
  if (landed !== undefined && landed !== remembered) PanelPlacesStore.remember({ kind: kind.id, place: landed })
  const flags = {
    ...(extra.background === true ? { background: true } : {}),
    ...(extra.beside === true ? { beside: true } : {}),
  }
  const to = placement(place, call.model)
  if (to === undefined) return [call.m.GotPanelsMessage({ message: LayoutMessage.OpenedPanel({ kind: kind.id, params, ...flags }) })]
  // A place the person picked moves an open instance there (VS Code's Open to the Side); a wide view (Usage) whose one tab
  // sits in a sidebar's rail moves to the main area: shown 240 px wide it is unreadable.
  const move = chosen !== undefined || (kind.opensIn === 'main' && docked(call.model, kind.id))
  return [
    call.m.GotPanelsMessage({
      message: LayoutMessage.OpenedPanel({ kind: kind.id, params, to, ...(move ? { move } : {}), ...flags }),
    }),
  ]
}

const islandOpening = (entry: IslandEntry): PanelOpening => ({ id: entry.id, title: entry.label })

/** Something a plugin owns, named for the person: a page action or a plugin's Settings section. */
interface PluginOwned {
  readonly label: string
  readonly plugin?: string | undefined
}

/**
 * Whether the plugin a view calls is off: `plugins.list` answered, and it does not name it. Nothing is off before
 * `plugins.list` has answered — a slow one must not blank the palette.
 */
const pluginOff = (entry: Pick<PluginOwned, 'plugin'>, state: { readonly enabledPlugins: ReadonlyArray<string>; readonly pluginsLoaded: boolean }): boolean =>
  entry.plugin !== undefined && state.pluginsLoaded && !state.enabledPlugins.includes(entry.plugin)

/** Why a view whose plugin is off refuses, in the same string shape the Processes opener returns: the way back, named. */
const refusal = (entry: PluginOwned): string =>
  `${entry.label} is off: turn on the ${entry.plugin} plugin in Settings › Plugins, or run notre plugins enable ${entry.plugin}.`

/**
 * One action per registered core island: its panel opens in the layout (the layout keeps the tab), its Settings section
 * opens the Settings dialog on the island's own tab. The core answers each, so no plugin switch hides one. Injected
 * `entries` because a test builds its own example, `islands` in the app.
 */
export const islandActions = (entries: ReadonlyArray<IslandEntry>): ReadonlyArray<ShellAction> =>
  entries.map(entry =>
    entry.place === 'panel'
      ? action({
          name: `island.${entry.id}`,
          affects: ['layout.panels'],
          title: `Open ${entry.label}`,
          description: `Opens the ${entry.label} panel: its own view, which splits, moves and docks like any other tab.`,
          input: noInput,
          run: call => openPanel(call, islandOpening(entry), {}),
          palette: () => [{ label: `Open ${entry.label}`, icon: entry.icon, keywords: `${entry.id} panel view`, input: empty }],
        })
      : action({
          name: `island.${entry.id}`,
          affects: [WebPaths.overlays],
          title: `Settings: ${entry.label}`,
          description: `Opens Settings on its ${entry.label} section.`,
          input: noInput,
          run: call => [
            call.m.OpenedSettings(),
            call.m.GotSettingsSectionsMessage({
              message: SettingsSectionsMessage.Opened({ value: `island:${entry.id}`, push: call.model.panels.phone }),
            }),
          ],
          palette: () => [{ label: `Settings: ${entry.label}`, icon: entry.icon, keywords: `${entry.id} settings preferences`, input: empty, onQuery: true }],
        }),
  )

/**
 * The kinds a built-in action already lists: the generic opener would add a second row for them. Each panel island has
 * its own row, and Settings its dialog (`settings.open`) and tab (`settings.tab`); `panel.open` still opens them, so
 * WebMCP and the layout keep one callable action.
 */
const supersededKinds: ReadonlySet<string> = new Set([...islands.flatMap(entry => (entry.place === 'panel' ? [entry.id] : [])), shellKinds.settings])

/**
 * The rows a plugin's own page command already lists as it opens a kind, keyed `<kind>\u0000<label>`: where a command
 * reads the same words as this fallback would, the fallback drops its row, so one view is one row and the plugin's own
 * words (`workstream`'s "Open Work") win. A command with other words ("Open all media") offers something else: the
 * fallback stays.
 */
const claimedRows = (): ReadonlySet<string> =>
  new Set(
    registry.pageCommands().flatMap(command => {
      const run = command.run
      return run._tag === 'OpenPanel' ? (command.palette ?? []).map(row => `${run.kind}\u0000${row.label}`) : []
    }),
  )

/**
 * Read the registry when listing, not when this chunk loads: plug-ins can register or unregister kinds later. A plugin's
 * kind opens as its `PanelKind` says (its params, `opensIn`, `paletteLabel`), as a built-in island does.
 */
export const panelOpenAction = action({
  name: 'panel.open',
  affects: ['layout.panels'],
  webmcpLocal: true,
  title: 'Open a panel',
  description:
    'Opens a registered panel kind (`kind`, page.state lists `kinds`) in the dock layout, with `params` when given. A kind that shows one thread opens on the focused thread unless `params.threadId` names another; a kind that is open for the same thread (or a single-instance kind), or one keyed by a param the call leaves out, is focused instead. `to` picks the place (`main`, `beside` the focused tab, `left` or `right` sidebar, `bottom` panel), moves an open instance there and is remembered for the kind on this device; left out, it opens where this device last put the kind, else where the view declares (page.panel.place.reset clears that).',
  input: Schema.Struct({
    kind: Schema.String,
    params: Schema.optionalKey(JsonObject),
    to: Schema.optionalKey(
      Schema.Literals(['main', 'left', 'right', 'beside', 'bottom']).annotate({
        description: 'Where it opens: main, beside, left, right or bottom. Default: where the view declares.',
      }),
    ),
    background: Schema.optionalKey(Schema.Boolean).annotate({
      description: 'Open in a new background tab without moving the focus off the current tab (Cmd/Ctrl-click on a link).',
    }),
    beside: Schema.optionalKey(Schema.Boolean).annotate({
      description: 'Open in a split right of the focused group (Shift-click on a link).',
    }),
  }),
  run: call => {
    const kind = registry.kind(call.input.kind)
    if (kind === undefined) return 'This panel is no longer available. Reopen the palette to choose an installed view.'
    return openPanel(call, kind, call.input.params ?? {}, call.input.to, { background: call.input.background, beside: call.input.beside })
  },
  palette: query => {
    const claimed = claimedRows()
    return registry.kinds().flatMap(kind => {
      const label = kind.paletteLabel ?? `Open ${kind.title}`
      return supersededKinds.has(kind.id) ||
        claimed.has(`${kind.id}\u0000${label}`) ||
        (showsThread(kind) && query.followedThreadId === '') ||
        (kind.needs ?? []).length > 0
        ? []
        : [
            {
              key: kind.id,
              label,
              keywords: `${kind.id} ${kind.plugin ?? ''} ${kind.keywords ?? ''} panel view`,
              input: { kind: kind.id },
              // The view declares its own glyph: a panel row keeps the identity its rail item has.
              ...(kind.icon === undefined ? {} : { icon: kind.icon }),
            },
          ]
    })
  },
})

/**
 * Reset to default place (the places chevron's last row): a kind forgets where this device last put it, so its next open
 * lands where its view declares. The picker, a key and an agent run the same command; nothing else is stored.
 */
const panelPlaceReset = action({
  name: 'panel.place.reset',
  // Reset to default place: the next open of that kind goes where its view declares again (this device's memory only).
  affects: ['layout.panels'],
  paletteless: "it needs a kind: a panel action's places chevron lists Reset to default place",
  webmcpLocal: true,
  title: 'Reset a panel to its default place',
  description:
    "Forgets where this device last put a panel kind (`kind`), so it opens where its view declares again, as the places chevron's Reset to default place does. The memory is this browser's, never the installation's configuration, and a kind with no remembered place changes nothing. Run only when the user asked.",
  input: Schema.Struct({ kind: Schema.String }),
  run: call => {
    // The places live in this browser and nothing on the page draws them: the command's effect is the write itself.
    PanelPlacesStore.forget(call.input.kind)
    return []
  },
})

/**
 * A view's declared actions (`PanelKind.actions`) as palette rows, `<View>: <Action>` for a query (VS Code lists a view's
 * title actions in its command palette): each runs the action's page command, as its button in the frame does. One the
 * frame draws dimmed (it acts on a thread and none is focused, or opens a view no plugin adds) is left out.
 */
const panelActionAction = action({
  name: 'panel.action',
  // A view's declared action runs its page command: a panel opens, a form opens in the palette, or an operation runs.
  affects: ['layout.panels', WebPaths.overlays, 'kernel'],
  title: "Run a panel's action",
  description:
    "Runs one action a panel kind declares (`kind` and `action`, its `PanelKind.actions` id) as its button in the panel's title row or sidebar bar does: the action's page command with its input.",
  input: Schema.Struct({ kind: Schema.String, action: Schema.String }),
  run: call => {
    const declared = registry.kind(call.input.kind)?.actions?.find(entry => entry.id === call.input.action)
    if (declared === undefined) return 'This panel no longer offers that action. Reopen the palette to choose one it offers now.'
    return [call.m.PressedCommand({ command: { id: declared.command, input: declared.input ?? {} } })]
  },
  palette: query => {
    const commands = registry.pageCommands()
    return registry.kinds().flatMap(kind =>
      (kind.actions ?? []).flatMap(declared =>
        PanelActions.blockedBy({ action: declared, registry, commands, threadId: query.threadId }) !== undefined
          ? []
          : [
              {
                key: `${kind.id}:${declared.id}`,
                label: `${kind.title}: ${declared.title}`,
                keywords: `${kind.id} ${kind.keywords ?? ''} ${declared.title}`,
                input: { kind: kind.id, action: declared.id },
                onQuery: true,
                ...(declared.icon === undefined ? {} : { icon: declared.icon }),
              },
            ],
      ),
    )
  },
})

/** What the rail foot's plugin buttons open (each plugin contributes its button): off, the command names the way back. */
const webmcp = { label: 'WebMCP pairing', plugin: 'webmcp' }

/**
 * A `PageCommand`'s input Schema, from the JSON Schema its plugin declared. Patterns are not applied: a regular
 * expression from plugin data could block the page; the operation behind the command validates its own input.
 */
const inputSchemaOf = (document: JsonObject) =>
  Schema.make<Schema.Codec<unknown, unknown>>(
    SchemaRepresentation.fromJsonSchemaDocument(JsonSchema.fromSchemaDraft2020_12(document), { patterns: 'ignore' }).ast,
  )

const inputField = /^\{input\.([A-Za-z_][A-Za-z0-9_]*)\}$/u

/**
 * One template value: `{threadId}`, `{input.<field>}` (absent when the input has no such field), an object whose values
 * are filled the same way (`target: { thread: '{threadId}' }`), or itself.
 */
const filledValue = (value: Schema.Json, values: { readonly threadId: string; readonly input: JsonObject }): Option.Option<Schema.Json> => {
  if (value === '{threadId}') return Option.some(values.threadId)
  if (isJsonObject(value)) return Option.some(filled(value, values))
  const field = typeof value === 'string' ? inputField.exec(value)?.[1] : undefined
  if (field === undefined) return Option.some(value)
  const given = values.input[field]
  return Object.hasOwn(values.input, field) && given !== undefined ? Option.some(given) : Option.none()
}

/** A run's input or params with its placeholders filled: what `ComposerCommand.run` does for `{threadId}`, plus the command's own input. */
const filled = (template: JsonObject, values: { readonly threadId: string; readonly input: JsonObject }): JsonObject =>
  Record.getSomes(Record.map(template, value => filledValue(value, values)))

const actsOnThread = PanelActions.actsOnThread

const runContributed = (call: ActionCall, command: PageCommand, input: JsonObject): ReadonlyArray<ShellMessage> | string => {
  const threadId = focusedThreadId(call.model)
  if (actsOnThread(command) && threadId === '') return `${command.title} acts on a thread: focus a thread tab first (page.thread.open).`
  const values = { threadId, input }
  const run = command.run
  if (run._tag === 'Operation')
    return [call.m.PaletteRan({ action: { _tag: 'Operation', operation: run.operation, input: filled(run.input, values), ...correlation(call) } })]
  if (run._tag === 'Copy')
    return [
      call.m.PaletteRan({ action: { _tag: 'Operation', operation: run.operation, input: filled(run.input, values), copy: run.field, ...correlation(call) } }),
    ]
  const kind = registry.kind(run.kind)
  if (kind === undefined) return `${command.title} opens the ${run.kind} panel, which no plugin registers now: turn its plugin on in Settings › Plugins.`
  return openPanel(call, kind, filled(run.params ?? {}, values))
}

const rowField = /^\{([A-Za-z_][A-Za-z0-9_.]*)\}$/u

/** `runWith` for one row: a string value `{field}` is that row's field (left out when the row has none). */
const rowInput = (template: JsonObject, row: Schema.Json): JsonObject =>
  Record.getSomes(
    Record.map(template, value => {
      const path = typeof value === 'string' ? rowField.exec(value)?.[1] : undefined
      if (path === undefined) return Option.some(value)
      return Option.fromUndefinedOr(MentionTemplating.fieldOf(row, path))
    }),
  )

/** Whether a `when` field holds something: a non-empty list or text, `true`, a number other than 0. */
const holds = (value: Schema.Json | undefined): boolean => {
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'string') return value !== ''
  if (typeof value === 'number') return value !== 0
  return value === true
}

const queriedRows = (command: PageCommand, rows: NonNullable<PageCommand['rows']>): QueriedRows => {
  const keywords = rows.keywords.toLowerCase().split(/[^a-z0-9]+/u)
  const wanted = (query: PaletteQuery) =>
    (query.threadId !== '' || !actsOnThread(command)) &&
    query.query
      .toLowerCase()
      .split(/[^a-z0-9]+/u)
      .some(part => part !== '' && keywords.some(word => word.startsWith(part)))
  return {
    read: query => (wanted(query) ? { operation: rows.operation, input: filled(rows.input, { threadId: query.threadId, input: {} }) } : undefined),
    listed: (query, answer) => (answer === undefined || !wanted(query) ? [] : entriesOf(rows, answer)),
  }
}

/** One row per result the `when` field keeps and the `unless` field does not drop, labelled by its first template that fills; two that run the same input are one. */
const entriesOf = (rows: NonNullable<PageCommand['rows']>, answer: Schema.Json): ReadonlyArray<PaletteEntry<Schema.Json>> => {
  const seen = new Set<string>()
  return MentionTemplating.listAt(answer, rows.list).flatMap(row => {
    if (rows.when !== undefined && !holds(MentionTemplating.fieldOf(row, rows.when))) return []
    if (rows.unless !== undefined && holds(MentionTemplating.fieldOf(row, rows.unless))) return []
    const label = MentionTemplating.filled(rows.label, { row, now: 0 })[0]
    const input = rowInput(rows.runWith, row)
    const key = JSON.stringify(input)
    if (label === undefined || seen.has(key)) return []
    seen.add(key)
    return [{ key: `row:${key}`, label, keywords: rows.keywords, input, onQuery: true }]
  })
}

/** The state a contributed command's run moves: the layout, the kernel, or the clipboard. */
const affectedBy = { OpenPanel: 'layout.panels', Operation: 'kernel', Copy: 'clipboard' } satisfies Record.ReadonlyRecord<PageCommand['run']['_tag'], string>

/**
 * A plugin's `PageCommand` as a shell action: `page.<plugin>.<name>` with its own input Schema, authority, palette rows
 * and run, so the palette lists it, a WebMCP tool exists for an `any` command, and the controller runs it as it runs the
 * shell's own: the state its run moves, and a focused thread when it acts on one. A command whose JSON Schema the page
 * cannot read is left out rather than offered with no contract.
 */
const contributedAction = (command: PageCommand): ShellAction | undefined =>
  Result.match(
    Result.try(() => inputSchemaOf(command.input)),
    {
      onFailure: () => undefined,
      onSuccess: (input): ShellAction => {
        const built = action({
          name: command.id.slice('page.'.length),
          title: command.title,
          description: command.description,
          input,
          readOnly: command.readOnly ?? false,
          destructive: command.destructive ?? false,
          webmcpLocal: command.authority === 'any',
          affects: [affectedBy[command.run._tag]],
          when: actsOnThread(command) ? WebWhen.focused : undefined,
          run: call => (isJsonObject(call.input) ? runContributed(call, command, call.input) : `${command.title} takes an object as its input.`),
          palette: query =>
            actsOnThread(command) && query.threadId === ''
              ? []
              : (command.palette ?? []).map((row, index) => ({
                  key: String(index),
                  label: row.label,
                  keywords: row.keywords ?? '',
                  input: row.input,
                  onQuery: row.onQuery ?? false,
                  contextual: actsOnThread(command),
                  ...(row.icon === undefined ? {} : { icon: row.icon }),
                  ...(row.kind === undefined ? {} : { kind: row.kind }),
                  ...(row.tone === undefined ? {} : { tone: row.tone }),
                })),
        })
        return command.rows === undefined ? built : { ...built, rows: queriedRows(command, command.rows) }
      },
    },
  )

/** One action per contributed command entry, built once: listing the page's actions reads the registry every time. */
const contributedActions = new WeakMap<PageCommand, { readonly action: ShellAction | undefined }>()

const contributedOf = (command: PageCommand): ShellAction | undefined => {
  const known = contributedActions.get(command)
  if (known !== undefined) return known.action
  const built = { action: contributedAction(command) }
  contributedActions.set(command, built)
  return built.action
}

export const shellActions: ReadonlyArray<ShellAction> = [
  action({
    name: 'thread.new',
    affects: [WebPaths.place, WebPaths.tabs],
    webmcpLocal: true,
    title: 'New thread',
    description:
      "Shows the new-thread page in the focused thread tab, or with `group` (a group id from page.state) in a new tab at the end of that group's strip, as its `+` does; the next message sent there creates the thread. `agent` (agents.list): a new tab whose thread runs that agent. `project` (projects.list): a new tab whose thread runs in that folder, as a project's `+` in the thread list does. `draft`: text written in the new-thread page's message box, unsent (the palette's Ask the agent); only without `group`, `agent` or `project`.",
    input: Schema.Struct({
      group: Schema.optionalKey(Schema.String),
      agent: Schema.optionalKey(Schema.NonEmptyString),
      project: Schema.optionalKey(Schema.NonEmptyString),
      draft: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(100_000))),
    }),
    run: call => {
      if (viewer.guest()) return 'An invitation’s guest acts only on the thread it was invited to: ask its owner to start a thread for you.'
      const group = call.input.group
      const agent = call.input.agent
      const project = call.input.project
      const draft = call.input.draft ?? ''
      if (draft !== '' && (group !== undefined || agent !== undefined || project !== undefined))
        return 'A draft goes to the new-thread page of the focused tab: run page.thread.new with draft alone, or without it.'
      if (group !== undefined && call.model.panels.layout.groups[group] === undefined) return `No group ${group}: page.state lists the groups (layout.groups).`
      // A tab of its own whose new-thread page runs the agent or in the folder: the thread panel reads its params.
      if (agent !== undefined || project !== undefined) {
        const params = Object.fromEntries(
          [
            ['threadId', ''],
            ['agent', agent],
            ['project', project],
          ].filter((entry): entry is [string, string] => entry[1] !== undefined),
        )
        const opening = { kind: shellKinds.thread, params }
        return [
          call.m.GotPanelsMessage({
            message: LayoutMessage.OpenedPanel(group === undefined ? opening : { ...opening, to: { _tag: 'Center', group } }),
          }),
        ]
      }
      if (group === undefined) return [call.m.PaletteRan({ action: { _tag: 'NewThread' } }), ...(draft === '' ? [] : [call.m.WroteDraft({ text: draft })])]
      if (call.model.panels.layout.groups[group] === undefined) return `No group ${group}: page.state lists the groups (layout.groups).`
      return [
        call.m.GotPanelsMessage({
          message: LayoutMessage.OpenedPanel({ kind: shellKinds.thread, params: { threadId: '' }, to: { _tag: 'Center', group } }),
        }),
      ]
    },
    palette: () => (viewer.guest() ? [] : [{ label: 'New thread', icon: 'pen', keywords: 'create compose conversation', input: empty }]),
  }),
  action({
    name: 'tab.new',
    affects: [WebPaths.place, WebPaths.tabs],
    paletteless: "A strip's + names its group; the palette opens the launcher as Open New tab, and New thread as its own row.",
    webmcpLocal: true,
    title: 'New tab',
    description:
      "Opens a new tab at the end of a group's strip (`group`, a group id from page.state), as its `+` does: the view a plugin offers for a new tab (the launcher of views), else the new-thread page. A sidebar's group opens its rail's add list instead (`layout.menu` `add:<side>`).",
    input: Schema.Struct({ group: Schema.String }),
    run: call => {
      const group = call.input.group
      if (call.model.panels.layout.groups[group] === undefined) return `No group ${group}: page.state lists the groups (layout.groups).`
      // A launcher squeezed into a sidebar's narrow list reads badly (owner round 12): the rail's own compact list instead.
      const side = Layouts.dockOf(call.model.panels.layout, group)
      if (side !== undefined)
        return call.model.panels.menu === `add:${side}` ? [] : [call.m.GotPanelsMessage({ message: LayoutMessage.ToggledMenu({ menu: `add:${side}` }) })]
      const launcher = registry.kinds().find(kind => kind.newTab === true)
      return [
        call.m.GotPanelsMessage({
          message:
            launcher === undefined
              ? LayoutMessage.OpenedPanel({ kind: shellKinds.thread, params: { threadId: '' }, to: { _tag: 'Center', group } })
              : LayoutMessage.OpenedPanel({ kind: launcher.id, params: {}, to: { _tag: 'Center', group } }),
        }),
      ]
    },
  }),
  action({
    name: 'picker.open',
    affects: [WebPaths.overlays],
    when: WebWhen.focused,
    webmcpLocal: true,
    title: 'Open the agent and model picker',
    description: "Opens the picker of the focused thread's agent and model; the choice itself is the user's.",
    input: noInput,
    run: call => [call.m.PaletteRan({ action: { _tag: 'ChangeModel' } })],
    palette: () => [{ label: 'Change agent or model', icon: 'bot', keywords: 'model agent picker switch', input: empty }],
  }),
  action({
    name: 'composer.popover',
    // A plugin's popover above the message box: the new-thread page's composer hangs one too.
    affects: [WebPaths.overlays],
    paletteless: "it needs a popover item: the composer's / and + rows that hang one (MCP servers) run it, and the item's own close",
    webmcpLocal: true,
    title: 'Open a popover above the message box',
    description:
      "Opens the plugin popover `item` names (a `thread.composer.popover` slot item's id, such as mcp.servers) above the focused message box, as its slash command does; the draft stays as it is. `item: ''` closes it.",
    input: Schema.Struct({ item: Schema.String }),
    run: call => [call.m.OpenedComposerPopover({ item: call.input.item })],
  }),
  action({
    name: 'picker.agent',
    affects: [WebPaths.items(WebItems.agent)],
    when: WebWhen.focused,
    paletteless: "it needs an agent: the composer's agent select, right of +, lists the agent profiles",
    title: 'Run the thread as another agent',
    description:
      "Makes the focused thread's next turns run as the agent profile `agent` names (`notre agents list`), with its instructions and policy, on the model route the thread's model picker chose; the thread keeps it. Run only when the user asked.",
    input: Schema.Struct({ agent: Schema.String.annotate({ description: "The agent profile’s handle, without the @; `''` runs the default profile." }) }),
    run: call => [call.m.PickerAgent({ agent: call.input.agent })],
  }),
  action({
    name: 'picker.applied',
    affects: [WebPaths.items(WebItems.effort)],
    when: WebWhen.focused,
    paletteless: 'the models picker runs it once it kept a pick: a row, an account chip or an effort in the picker',
    title: "Show the models picker's pick",
    description:
      "Makes the focused thread's composer run with the agent, model, account and effort the models picker kept (it writes the thread's route itself with `models.route.set`; a new thread takes it with its first message).",
    input: Schema.Struct({
      agent: Schema.String,
      model: Schema.String,
      account: Schema.String,
      accountName: Schema.String,
      effort: Schema.String,
    }),
    run: call => [call.m.PickerApplied(call.input)],
  }),
  action({
    name: 'picker.newthreads',
    affects: ['kernel'],
    paletteless: 'the models picker runs it once Use for new threads saved what new threads start on',
    title: 'Follow what new threads start on',
    description:
      'The models picker saved what threads with no pick of their own start on: the model this browser kept for new threads gives way to it, and the page reads it again.',
    input: noInput,
    run: call => [call.m.InstallationRouteSaved()],
  }),
  action({
    name: 'settings.open',
    affects: [WebPaths.overlays],
    webmcpLocal: true,
    title: 'Open settings',
    description: 'Opens the Settings dialog on its current tab and reads its sections again.',
    input: noInput,
    run: call => [call.m.OpenedSettings()],
    palette: () => [{ label: 'Open settings', icon: 'settings', keywords: 'plugins usage preferences', input: empty }],
  }),
  action({
    name: 'app.install',
    // The rail foot's launchers (`shell.rail-foot`): the browser's install prompt, the WebMCP strip.
    affects: ['install'],
    paletteless: 'the browser offers an install only now and then: the rail’s Install button shows while it does',
    title: 'Install NOTREcode as an app',
    description:
      "Asks the browser to install the page as an app, as the rail's Install button does; the person answers the browser's prompt. Run only when the user asked.",
    input: noInput,
    run: call =>
      call.model.installable ? [call.m.PressedInstall()] : "This browser offers no install right now: use its own menu's Install app or Add to Home Screen.",
  }),
  action({
    name: 'webmcp.pair',
    affects: [WebPaths.items(WebItems.webmcp)],
    title: 'Pair this tab with WebMCP',
    description:
      "Shows this tab's WebMCP pairing, as the rail's Pair WebMCP button does: an agent holding its pairing id drives the page through the page tools. Run only when the user asked.",
    input: noInput,
    run: call => (pluginOff(webmcp, call.model) ? refusal(webmcp) : [call.m.WebMcpPairRequested()]),
    palette: query =>
      pluginOff(webmcp, query) ? [] : [{ label: 'Pair WebMCP', icon: 'qr', keywords: 'agent driver browser tools pairing', input: empty, onQuery: true }],
  }),
  action({
    name: 'approval.approve',
    affects: [WebPaths.items(WebItems.approvals)],
    when: WebWhen.listed(WebItems.approvals),
    title: 'Approve the pending tool call',
    description: "Approves the tool call the focused thread's run waits on, as its Approve button does. Run only when the user asked.",
    input: noInput,
    run: call => {
      const thread = currentThread(call.model)
      if (typeof thread === 'string') return thread
      const pending = thread.runControl.pendingApproval
      if (pending === null || thread.runControl.runId === '') return "The focused thread's run waits on no approval."
      return [
        call.m.PaletteRan({
          action: {
            _tag: 'Approve',
            runId: thread.runControl.runId,
            approval: pending.key,
            request: pending.request?.digest ?? null,
            ...correlation(call),
          },
        }),
      ]
    },
    palette: query =>
      query.pendingApproval === null ? [] : [{ label: 'Approve pending tool call', icon: 'check', keywords: 'allow accept', input: empty, contextual: true }],
  }),
  action({
    name: 'approval.remember',
    affects: [WebPaths.items(WebItems.approvals)],
    when: WebWhen.listed(WebItems.approvals),
    title: 'Allow the pending tool for this thread',
    description:
      "Approves the tool call the focused thread's run waits on and lets the same tool run unasked in this thread for the rest of your turns, as its Allow for this thread button does. Run only when the user asked.",
    input: noInput,
    run: call => {
      const thread = currentThread(call.model)
      if (typeof thread === 'string') return thread
      const pending = thread.runControl.pendingApproval
      if (pending === null || thread.runControl.runId === '') return "The focused thread's run waits on no approval."
      return [
        call.m.PaletteRan({
          action: {
            _tag: 'Approve',
            runId: thread.runControl.runId,
            approval: pending.key,
            request: pending.request?.digest ?? null,
            remember: 'thread',
            ...correlation(call),
          },
        }),
      ]
    },
    palette: query =>
      query.pendingApproval === null
        ? []
        : [{ label: 'Allow pending tool for this thread', icon: 'shield', keywords: 'approve always remember', input: empty, contextual: true }],
  }),
  action({
    name: 'approval.reject',
    affects: [WebPaths.items(WebItems.approvals)],
    when: WebWhen.listed(WebItems.approvals),
    title: 'Reject the pending tool call',
    description:
      "Rejects the tool call the focused thread's run waits on, as its Reject button does; the run goes on without it. Run only when the user asked.",
    input: noInput,
    run: call => {
      const thread = currentThread(call.model)
      if (typeof thread === 'string') return thread
      const pending = thread.runControl.pendingApproval
      if (pending === null || thread.runControl.runId === '') return "The focused thread's run waits on no approval."
      return [call.m.PaletteRan({ action: { _tag: 'Reject', runId: thread.runControl.runId, approval: pending.key, ...correlation(call) } })]
    },
    palette: query =>
      query.pendingApproval === null ? [] : [{ label: 'Reject pending tool call', icon: 'close', keywords: 'deny decline', input: empty, contextual: true }],
  }),
  action({
    name: 'composer.type',
    affects: [WebPaths.composer],
    when: WebWhen.focused,
    paletteless: 'the palette has no text of its own; the message box is where typing happens',
    webmcpLocal: true,
    title: 'Type into the message box',
    description: "Writes `text` into the focused thread's message box (after what is there with `append: true`), as typing does; nothing is sent.",
    input: Schema.Struct({ text: Schema.String.check(Schema.isMaxLength(100_000)), append: Schema.optionalKey(Schema.Boolean) }),
    run: call => {
      const thread = currentThread(call.model)
      if (typeof thread === 'string') return thread
      const value = call.input.append === true ? `${thread.threadView.draft}${call.input.text}` : call.input.text
      return toThreadView(call, [ThreadViewMessage.UpdatedDraft({ value })])
    },
  }),
  action({
    name: 'composer.reuse',
    affects: [WebPaths.composer],
    when: WebWhen.focused,
    webmcpLocal: true,
    title: 'Reuse your last message',
    description:
      'Puts the last message you sent in the focused thread back into its message box, to edit and send again (DSH\'s "Reuse a message from this thread"); nothing is sent.',
    input: noInput,
    run: call => {
      const thread = currentThread(call.model)
      if (typeof thread === 'string') return thread
      const last = PromptRecall.prompts(thread.threadView.messages)[0]
      if (last === undefined) return 'This thread has no message of yours yet: type one in the message box.'
      return toThreadView(call, [ThreadViewMessage.UpdatedDraft({ value: last })])
    },
    palette: query =>
      query.threadId === ''
        ? []
        : [{ label: 'Reuse your last message', icon: 'history', keywords: 'reuse repeat previous message again edit', input: empty, onQuery: true }],
  }),
  action({
    name: 'composer.recall',
    affects: [WebPaths.composer],
    when: WebWhen.focused,
    paletteless: '↑ in the empty message box recalls; the palette lists Reuse your last message',
    webmcpLocal: true,
    title: 'Recall an earlier message',
    description:
      "Walks the focused thread's earlier messages in its message box, as ↑, ↓ and Escape do there (DSH's prompt recall): `older` from an empty box shows your last message and then the ones before it, `newer` walks forward and past the newest empties the box, `leave` empties it at once. Editing the recalled text ends the recall. Nothing is sent.",
    input: Schema.Struct({ step: RecallStep }),
    run: call => {
      const thread = currentThread(call.model)
      if (typeof thread === 'string') return thread
      const view = thread.threadView
      const next = PromptRecall.step({ draft: view.draft, recall: view.recall, step: call.input.step, prompts: PromptRecall.prompts(view.messages) })
      if (next === null) {
        if (PromptRecall.prompts(view.messages).length === 0) return 'This thread has no message of yours yet: type one in the message box.'
        return PromptRecall.showing(view.recall, view.draft)
          ? `There is no ${call.input.step === 'older' ? 'earlier' : 'later'} message to recall.`
          : 'Recall starts from an empty message box: empty it with page.composer.type { text: "" } first.'
      }
      return toThreadView(call, [ThreadViewMessage.Recalled({ step: call.input.step })])
    },
  }),
  action({
    name: 'composer.folder',
    // The new-thread page's folder chip: its `folder` row.
    affects: [WebPaths.items(WebItems.folder)],
    paletteless: "it needs a folder: the new-thread page's folder chip lists the projects and browses the server's folders",
    webmcpLocal: true,
    title: 'Choose the folder',
    description:
      "Sets the folder the new thread on the focused new-thread page will run in, as its folder chip does: `project` is a folder's path (projects.list), `''` no folder (a plain chat, whose tools ask for one). This device remembers it for its next new thread. A thread that exists never moves: page.thread.folder gives a plain chat its folder.",
    input: Schema.Struct({ project: Schema.String }),
    run: call => {
      const thread = currentThread(call.model)
      if (typeof thread === 'string') return thread
      if (thread.threadView.threadId !== '') return 'This thread already runs in its folder: run page.thread.new { project } to start one elsewhere.'
      return toThreadView(call, [ThreadViewMessage.ChoseFolder({ project: call.input.project })])
    },
  }),
  action({
    name: 'thread.folder.pick',
    affects: [WebPaths.overlays],
    when: WebWhen.focused,
    paletteless: "a refused tool's Pick a folder runs it; the folder chip itself opens the same picker",
    webmcpLocal: true,
    title: 'Open the folder picker for this thread',
    description:
      "Opens the focused thread's folder picker, as a refused tool's Pick a folder does: a plain chat started with no folder picks the folder its tools work in there (page.thread.folder sets one directly). A thread that already works in a folder only names it.",
    input: noInput,
    run: call => {
      const thread = currentThread(call.model)
      if (typeof thread === 'string') return thread
      if (thread.threadView.threadId === '') return 'The new-thread page picks its folder with its folder chip or page.composer.folder { project }.'
      return toThreadView(call, [ThreadViewMessage.AskedFolder()])
    },
  }),
  action({
    name: 'thread.folder',
    // A plain chat's folder (threads.setProject): the thread's own folder chip reads the thread again.
    affects: ['thread.folder'],
    when: WebWhen.focused,
    paletteless: "it needs a folder: a plain chat's folder chip (Pick a folder) lists the projects and browses the server's folders",
    webmcpLocal: true,
    title: 'Pick a folder for this thread',
    description:
      "Gives the focused thread, a plain chat started with no folder, the folder its file and shell tools work in (threads.setProject), as its folder chip's Pick a folder does: `project` is a folder's absolute path on the server. A thread that already works in a folder never moves. Run only when the user asked.",
    input: Schema.Struct({ project: Schema.Trimmed.check(Schema.isNonEmpty()) }),
    run: call => {
      const thread = currentThread(call.model)
      if (typeof thread === 'string') return thread
      if (thread.threadView.threadId === '') return 'The new-thread page picks its folder with page.composer.folder { project }.'
      return toThreadView(call, [ThreadViewMessage.SetFolder({ project: call.input.project })])
    },
  }),
  action({
    name: 'composer.where',
    affects: [WebPaths.items(WebItems.where)],
    webmcpLocal: true,
    title: 'Choose where the new thread works',
    description:
      "Sets where the new thread on the focused new-thread page works, as its start bar does: `folder` edits the chosen folder itself, `workspace` gives the thread its own new jj workspace or git worktree from `base` (a local or remote bookmark or branch workspaces.startOptions lists; omitted keeps the project's default). The pick is remembered for the folder. An existing workspace or worktree it lists is a folder: start there with page.composer.folder { project: <its path> }. A thread that exists never moves.",
    input: Schema.Struct({
      mode: Schema.Literals(['folder', 'workspace']),
      base: Schema.optionalKey(Schema.String.annotate({ description: 'The bookmark or branch the workspace starts from.' })),
    }),
    run: call => {
      const thread = currentThread(call.model)
      if (typeof thread === 'string') return thread
      if (thread.threadView.threadId !== '') return 'This thread already works where it started: run page.thread.new to start one elsewhere.'
      if (call.input.mode === 'workspace' && thread.threadView.start.vcs === null)
        return 'This folder is no jj or git repository, so the thread can only work in it: choose a repository with page.composer.folder first.'
      return toThreadView(call, [ThreadViewMessage.ChoseWhere({ mode: call.input.mode, base: call.input.base ?? thread.threadView.start.base })])
    },
    palette: query =>
      query.threadId === ''
        ? [
            {
              label: 'Work in the folder',
              icon: 'folder',
              keywords: 'checkout local in place where new thread',
              input: { mode: 'folder' as const },
              onQuery: true,
            },
            {
              label: 'Work in a new workspace',
              icon: 'branch',
              keywords: 'worktree workspace isolated where new thread',
              input: { mode: 'workspace' as const },
              onQuery: true,
            },
          ]
        : [],
  }),
  action({
    name: 'composer.host',
    affects: [WebPaths.items(WebItems.host), WebPaths.items(WebItems.folder)],
    paletteless: "it needs a server name: the new-thread page's Runs on chip lists the paired servers",
    webmcpLocal: true,
    title: 'Choose the machine the new thread runs on',
    description:
      "Sets the machine the new thread on the focused new-thread page runs on, as its start bar does: `''` is this server, else a paired server's name (web.servers, `notre servers add`). The folder starts again from that machine's own folder. A thread that exists never moves.",
    input: Schema.Struct({ host: Schema.String }),
    run: call => {
      const thread = currentThread(call.model)
      if (typeof thread === 'string') return thread
      if (thread.threadView.threadId !== '') return 'This thread already runs where it started: run page.thread.new to start one elsewhere.'
      return toThreadView(call, [ThreadViewMessage.ChoseHost({ host: call.input.host })])
    },
  }),
  action({
    name: 'composer.clone',
    // Clone a repository… and Add a machine…: the page's `adding` row while the form is open.
    affects: [WebPaths.items(WebItems.adding)],
    webmcpLocal: true,
    title: 'Clone a repository',
    description:
      "Opens the new-thread page's Clone a repository… form (projects.clone on its machine), prefilled with `source`. Cloning stays the person's press.",
    input: Schema.Struct({
      source: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2048)).annotate({ description: 'A clone URL or GitHub owner/repo.' })),
    }),
    run: call => {
      const thread = currentThread(call.model)
      if (typeof thread === 'string') return thread
      if (thread.threadView.threadId !== '') return 'Open a new thread first: page.thread.new.'
      return toThreadView(call, [ThreadViewMessage.OpenedAdd({ flow: 'clone', source: call.input.source ?? '', parent: '~' })])
    },
    palette: query =>
      query.threadId === ''
        ? [{ label: 'Clone a repository…', icon: 'download', keywords: 'git clone github url remote project add new', input: {}, onQuery: true }]
        : [],
  }),
  action({
    name: 'composer.machine.add',
    affects: [WebPaths.items(WebItems.adding)],
    webmcpLocal: true,
    title: 'Add a machine',
    description:
      "Opens the new-thread page's Add a machine… form (servers.check, then servers.add), listing the machines servers.suggest offers; with `url` (one of them, or any address) it fills the address and tests it. Pairing stays the person's press.",
    input: Schema.Struct({
      url: Schema.optionalKey(
        Schema.String.check(Schema.isMaxLength(4096)).annotate({ description: 'An address to fill and test, such as a servers.suggest url.' }),
      ),
    }),
    run: call => {
      const thread = currentThread(call.model)
      if (typeof thread === 'string') return thread
      if (thread.threadView.threadId !== '') return 'Open a new thread first: page.thread.new.'
      return toThreadView(call, [ThreadViewMessage.OpenedAdd({ flow: 'machine', source: call.input.url ?? '', parent: '' })])
    },
    palette: query =>
      query.threadId === ''
        ? [{ label: 'Add a machine…', icon: 'monitor', keywords: 'pair server remote host runs on notre serve', input: {}, onQuery: true }]
        : [],
  }),
  action({
    name: 'composer.send',
    affects: [WebPaths.composer, WebPaths.attachments, WebPaths.items(WebItems.runs)],
    title: 'Send the message',
    description:
      "Sends the focused thread's message box (set to `text` first when given) with its attached files, as Send or Enter does: on the new-thread page it creates the thread, during a turn it steers that turn, under an Answering chip it answers the question. Run only when the user asked.",
    input: Schema.Struct({ text: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(100_000))) }),
    run: call => {
      const thread = currentThread(call.model)
      if (typeof thread === 'string') return thread
      const draft = call.input.text ?? thread.threadView.draft
      if (draft.trim() === '' && thread.threadView.pending.length === 0) return 'The message box is empty: pass `text`, or run page.composer.type first.'
      if (sendAnswer({ panel: call.model.currentPanel, custom: draft })) return toThreadView(call, [ThreadViewMessage.UpdatedDraft({ value: '' })])
      return toThreadView(call, [
        ...(call.input.text === undefined ? [] : [ThreadViewMessage.UpdatedDraft({ value: call.input.text })]),
        ThreadViewMessage.Submitted(correlation(call)),
      ])
    },
    palette: query => (query.canSend ? [{ label: 'Send the message', icon: 'send', keywords: 'submit post reply', input: empty, contextual: true }] : []),
  }),
  action({
    name: 'composer.answering.close',
    affects: [WebPaths.items(WebItems.answering)],
    when: WebWhen.listed(WebItems.answering),
    paletteless: 'the Answering chip above the message box has its own × button',
    title: 'Write a message instead',
    description: "Closes the focused thread's Answering chip: Send writes a message, not the waiting question's answer. Run only when the user asked.",
    input: Schema.Struct({}),
    run: call => {
      const thread = currentThread(call.model)
      if (typeof thread === 'string') return thread
      const channel = composerAnswers.of(call.model.currentPanel)
      if (channel.current().as === '') return "The focused thread's message box answers no question."
      channel.publish({ ...channel.current(), dismissed: thread.runControl.question?.id ?? '' })
      return []
    },
  }),
  action({
    name: 'composer.sendnow',
    // "Send now" interrupts the running turn and sends the draft: it needs a run to interrupt and text to send.
    affects: [WebPaths.composer, WebPaths.attachments, WebPaths.items(WebItems.runs)],
    when: WebWhen.both(WebWhen.listed(WebItems.runs), snapshot => snapshot.composerLength > 0),
    paletteless: 'the message box has its own interrupt-and-send button, and ⌘/Ctrl+Enter',
    title: 'Interrupt the turn and send now',
    description:
      "Sends the focused thread's message box at once: it interrupts the running turn and posts the draft to it (⌘/Ctrl+Enter, the lightning button beside the seat). Run only when the user asked.",
    input: Schema.Struct({ text: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(100_000))) }),
    run: call => {
      const thread = currentThread(call.model)
      if (typeof thread === 'string') return thread
      if (!thread.threadView.busy || thread.runControl.runId === '') return 'The focused thread runs no turn: page.composer.send posts the draft instead.'
      const draft = call.input.text ?? thread.threadView.draft
      if (draft.trim() === '') return 'The message box is empty: pass `text`, or run page.composer.type first.'
      return toThreadView(call, [
        ...(call.input.text === undefined ? [] : [ThreadViewMessage.UpdatedDraft({ value: call.input.text })]),
        ThreadViewMessage.SubmittedNow(),
      ])
    },
  }),
  action({
    name: 'composer.queue',
    // Queueing waits for the running turn to complete: it needs a run and text to queue.
    affects: [WebPaths.composer],
    when: WebWhen.both(WebWhen.listed(WebItems.runs), snapshot => snapshot.composerLength > 0),
    title: 'Queue the message for after this turn',
    description:
      "Queues the focused thread's message box to be sent as the next turn once the running turn completes (Alt+Enter, the clock button beside the seat); it waits unposted in the dock's queue. Run only when the user asked.",
    input: Schema.Struct({ text: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(100_000))) }),
    run: call => {
      const thread = currentThread(call.model)
      if (typeof thread === 'string') return thread
      if (!thread.threadView.busy) return 'The focused thread runs no turn: page.composer.send posts the draft now.'
      const draft = call.input.text ?? thread.threadView.draft
      if (draft.trim() === '') return 'The message box is empty: pass `text`, or run page.composer.type first.'
      return toThreadView(call, [
        ...(call.input.text === undefined ? [] : [ThreadViewMessage.UpdatedDraft({ value: call.input.text })]),
        ThreadViewMessage.SubmittedQueue(),
      ])
    },
    palette: query =>
      query.canSend && query.busy
        ? [{ label: 'Queue the message for after this turn', icon: 'queue', keywords: 'queue later next turn', input: {}, contextual: true }]
        : [],
  }),
  action({
    name: 'composer.pickfiles',
    affects: [WebPaths.attachments],
    when: WebWhen.focused,
    title: 'Attach files',
    description: "Opens the browser's file chooser for the focused thread's message box, as Attach files does; the files are the user's choice.",
    input: noInput,
    run: call => {
      const thread = currentThread(call.model)
      return typeof thread === 'string' ? thread : toThreadView(call, [ThreadViewMessage.PickFiles()])
    },
    palette: query => (query.canAttach ? [{ label: 'Attach files', icon: 'attach', keywords: 'upload image file picture', input: empty, onQuery: true }] : []),
  }),
  action({
    name: 'composer.attach',
    affects: [WebPaths.attachments],
    when: WebWhen.focused,
    paletteless: 'the palette has no file contents; it lists Attach files (page.composer.pickFiles)',
    title: 'Attach files with their content',
    description:
      "Attaches files to the focused thread's message box, as dropping them does: each has a `name` and either `text` or `base64` content, and a `mediaType` (default text/plain, or application/octet-stream for base64). The same limits apply (16 files, 20 MB each). Nothing is sent.",
    input: Schema.Struct({ files: Schema.Array(AttachedFile).check(Schema.isMinLength(1), Schema.isMaxLength(16)) }),
    run: call => {
      const thread = currentThread(call.model)
      if (typeof thread === 'string') return thread
      if (thread.threadView.busy) return 'A turn is running: attach once it finishes, or interrupt it (page.run.interrupt).'
      const files: Array<File> = []
      for (const file of call.input.files) {
        if ((file.text === undefined) === (file.base64 === undefined)) return `${file.name}: give either text or base64 content.`
        const content = file.text ?? bytesOf(file.base64 ?? '')
        files.push(new File([content], file.name, { type: file.mediaType ?? (file.text === undefined ? 'application/octet-stream' : 'text/plain') }))
      }
      return toThreadView(call, [ThreadViewMessage.GotFiles({ files })])
    },
  }),
  action({
    name: 'composer.removeattachment',
    affects: [WebPaths.attachments],
    when: WebWhen.listed(WebItems.attachments),
    paletteless: 'each attached file has its own × button in the tray',
    webmcpLocal: true,
    title: 'Remove an attached file',
    description: "Removes the attached file at `index` (0 is the first in the tray) from the focused thread's message box, as its × button does.",
    input: Schema.Struct({ index: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) }),
    run: call => {
      const thread = currentThread(call.model)
      if (typeof thread === 'string') return thread
      if (call.input.index >= thread.threadView.pending.length)
        return `No attached file at index ${call.input.index}: ${thread.threadView.pending.length} attached.`
      return toThreadView(call, [ThreadViewMessage.RemovedFile({ index: call.input.index })])
    },
  }),
  action({
    name: 'timeline.tool.toggle',
    // A tool row's head: it opens on the focused thread, and the frame lists the open ones (`items.tools`).
    affects: [WebPaths.items(WebItems.tools)],
    when: WebWhen.focused,
    paletteless: 'each tool row’s head is the toggle',
    webmcpLocal: true,
    title: 'Open or close a tool call',
    description:
      "Opens the tool call `callId` to its input and result, or closes it again, as the row's head does. `commands()` lists the open rows as `items.tools`.",
    input: Schema.Struct({ callId: Schema.String.check(Schema.isNonEmpty()) }),
    run: call => {
      const thread = currentThread(call.model)
      return typeof thread === 'string' ? thread : toThreadView(call, [ThreadViewMessage.ToggledTool({ callId: call.input.callId })])
    },
  }),
  action({
    name: 'timeline.calls.toggle',
    affects: [WebPaths.items(WebItems.tools)],
    when: WebWhen.focused,
    paletteless: 'each group of tool calls has its own head',
    webmcpLocal: true,
    title: 'Open or close a group of tool calls',
    description:
      'Opens the group of consecutive tool calls ("Ran 3 commands, read 2 files") that holds the call `callId` to one line per call, or closes it with every call opened in it, as the group\'s head does.',
    input: Schema.Struct({ callId: Schema.String.check(Schema.isNonEmpty()) }),
    run: call => {
      const thread = currentThread(call.model)
      return typeof thread === 'string' ? thread : toThreadView(call, [ThreadViewMessage.ToggledCalls({ callId: call.input.callId })])
    },
  }),
  action({
    name: 'timeline.tool.reveal',
    affects: [WebPaths.items(WebItems.tools)],
    when: WebWhen.focused,
    paletteless: 'each line of an open group of tool calls is the reveal',
    webmcpLocal: true,
    title: 'Show a tool call in the thread',
    description:
      'Opens the tool call `callId` to its input and result, scrolls it into view and washes it for a moment, as a line of its group does. A call already open stays open.',
    input: Schema.Struct({ callId: Schema.String.check(Schema.isNonEmpty()) }),
    run: call => {
      const thread = currentThread(call.model)
      return typeof thread === 'string' ? thread : toThreadView(call, [ThreadViewMessage.RevealedTool({ callId: call.input.callId, root: 'thread-scroll' })])
    },
  }),
  action({
    name: 'timeline.turn.reveal',
    affects: [WebPaths.place],
    when: WebWhen.focused,
    paletteless: 'it needs a run id: the subagent link runs it',
    webmcpLocal: true,
    title: "Show a turn's footer in the thread",
    description: "Scrolls the footer of the focused thread's turn `runId` (its subagent list, say) into view and washes it.",
    input: Schema.Struct({ runId: Schema.String.check(Schema.isNonEmpty()) }),
    run: call => {
      const thread = currentThread(call.model)
      return typeof thread === 'string' ? thread : toThreadView(call, [ThreadViewMessage.RevealedTurn({ runId: call.input.runId, root: 'thread-scroll' })])
    },
  }),
  action({
    name: 'timeline.message.reveal',
    affects: [WebPaths.place],
    when: WebWhen.focused,
    paletteless: 'it needs a message id or a place: the Media viewer’s Jump to message and the breadcrumb’s parent run it',
    webmcpLocal: true,
    title: 'Show a message in the thread',
    description:
      'Scrolls the message `messageId` of the focused thread into view and washes it for a moment, as the Media viewer’s Jump to message does after page.thread.open; or, with `seq` instead, the newest message at or before that place (a sub-thread’s fork point, as the breadcrumb’s parent opens it), reading the older pages it needs.',
    input: Schema.Struct({
      messageId: Schema.optionalKey(Schema.String.check(Schema.isNonEmpty())),
      seq: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    }),
    run: call => {
      const thread = currentThread(call.model)
      if (typeof thread === 'string') return thread
      if (call.input.messageId !== undefined)
        return toThreadView(call, [ThreadViewMessage.RevealedMessage({ messageId: call.input.messageId, root: 'thread-scroll' })])
      if (call.input.seq !== undefined)
        return toThreadView(call, [ThreadViewMessage.RevealedMessage({ messageId: '', root: 'thread-scroll', seq: call.input.seq })])
      return 'Name the message: `messageId`, or `seq` for the newest message at or before that place.'
    },
  }),
  action({
    name: 'timeline.message.lines',
    // A long message's "Show all N lines": the frame lists the unfolded ones with the open tool rows (`items.tools`).
    affects: [WebPaths.items(WebItems.tools)],
    when: WebWhen.focused,
    paletteless: 'each long message has its own button',
    webmcpLocal: true,
    title: 'Show all of a long message',
    description: 'Unfolds the long message `messageId`, or folds it again, as its "Show all N lines" and "Show less" do.',
    input: Schema.Struct({ messageId: Schema.String.check(Schema.isNonEmpty()) }),
    run: call => {
      const thread = currentThread(call.model)
      return typeof thread === 'string' ? thread : toThreadView(call, [ThreadViewMessage.ToggledTool({ callId: MessageLines.key(call.input.messageId) })])
    },
  }),
  action({
    name: 'thread.image.open',
    // The gallery's open image is one `items.gallery` row: opening, stepping and closing move it.
    affects: [WebPaths.items(WebItems.gallery)],
    when: WebWhen.focused,
    paletteless: 'each sent image’s thumbnail opens it',
    webmcpLocal: true,
    title: 'Open an image in the gallery',
    description:
      "Opens the focused thread's sent image `uri` (an `artifact:` attachment) at full size in the gallery, as a press on its thumbnail does. Nothing is sent.",
    input: Schema.Struct({ uri: Schema.String.check(Schema.isNonEmpty()) }),
    run: call => {
      const thread = currentThread(call.model)
      return typeof thread === 'string' ? thread : toThreadView(call, [ThreadViewMessage.OpenedImage({ uri: call.input.uri })])
    },
  }),
  action({
    name: 'thread.image.step',
    affects: [WebPaths.items(WebItems.gallery)],
    when: WebWhen.listed(WebItems.gallery),
    paletteless: 'the gallery has its own previous and next buttons, and ← and →',
    webmcpLocal: true,
    title: 'Show the next or previous image',
    description: "Moves the open gallery to the thread's next image (`delta: 1`) or previous one (`delta: -1`), as → and ← do. Nothing is sent.",
    input: Schema.Struct({ delta: Schema.Literals([-1, 1]) }),
    run: call => {
      const thread = currentThread(call.model)
      if (typeof thread === 'string') return thread
      if (thread.threadView.gallery === '') return 'No image is open: page.thread.image.open opens one.'
      return toThreadView(call, [ThreadViewMessage.SteppedImage({ delta: call.input.delta })])
    },
  }),
  action({
    name: 'thread.image.close',
    affects: [WebPaths.items(WebItems.gallery)],
    when: WebWhen.listed(WebItems.gallery),
    paletteless: 'the gallery has its own Close button, and Escape',
    webmcpLocal: true,
    title: 'Close the image gallery',
    description: 'Closes the focused thread’s image gallery, as Close, Escape or a press outside it do.',
    input: noInput,
    run: call => {
      const thread = currentThread(call.model)
      return typeof thread === 'string' ? thread : toThreadView(call, [ThreadViewMessage.ClosedImage()])
    },
  }),
  ...(['copy', 'download', 'reveal'] as const).map(verb =>
    action({
      name: `thread.image.${verb}`,
      affects: imageVerbs[verb].affects,
      when: WebWhen.focused,
      paletteless: imageVerbs[verb].paletteless,
      // Show in Finder opens a window on the server's screen: a person's choice, never an agent's.
      webmcpLocal: verb !== 'reveal',
      title: imageVerbs[verb].title,
      description: imageVerbs[verb].description,
      input: Schema.Struct({ uri: Schema.String.check(Schema.isNonEmpty()) }),
      run: call => {
        const thread = currentThread(call.model)
        return typeof thread === 'string' ? thread : toThreadView(call, [ThreadViewMessage.ActedOnImage({ uri: call.input.uri, action: verb })])
      },
    }),
  ),
  action({
    name: 'thread.replay',
    // Replay mode: opening needs a thread; the rest move the open replay's `replay` row (its playhead and play state).
    affects: [WebPaths.items(WebItems.replay), WebPaths.composer],
    when: WebWhen.focused,
    webmcpLocal: true,
    title: 'Replay this thread',
    description:
      "Opens the focused thread's Replay mode at the marker `at` (a `threads.replay` marker id; the end when omitted), or moves an open one there: the transcript as it was there, read-only, with a scrubber in the composer's place. Nothing is sent.",
    input: Schema.Struct({ at: Schema.optionalKey(Schema.String) }),
    run: call => {
      const thread = currentThread(call.model)
      if (typeof thread === 'string') return thread
      if (thread.threadView.threadId === '') return 'The new-thread page has nothing to replay: open a thread first (page.thread.open).'
      return toThreadView(call, [ThreadViewMessage.Replay({ event: ThreadReplayEvent.Opened({ at: call.input.at ?? '' }) })])
    },
    palette: query =>
      query.threadId === ''
        ? []
        : query.replaying === true
          ? []
          : [{ label: 'Replay this thread', icon: 'play', keywords: 'replay history timeline', input: {} }],
  }),
  action({
    name: 'thread.find',
    // Find on the focused page: the page's own search when it has one, else Find in thread (its bar lives in the thread view).
    affects: ['thread.find'],
    webmcpLocal: true,
    title: 'Find in thread',
    description:
      "Opens Find in thread over the focused thread and searches its whole history, the pages above the loaded window included (Enter older, Shift+Enter newer, Escape closes, `n of N`). `query` searches at once; `kinds` narrows the scopes searched (`user` for people's messages, `agent` for answers, `tools` for tool calls and their output; default `user` and `agent`, as the bar's segmented control starts). On a page with its own search field (Settings, a plugin panel), focuses that field instead. Nothing is sent.",
    input: Schema.Struct({ query: Schema.optionalKey(Schema.String), kinds: Schema.optionalKey(Schema.Array(FindKind)) }),
    run: call => {
      const search = pageSearchSelector(call.model)
      if (search !== undefined) return [call.m.FocusedPageSearch({ selector: search })]
      const thread = currentThread(call.model)
      if (typeof thread === 'string') return thread
      if (thread.threadView.threadId === '') return []
      const opened: FindOpening = {}
      if (call.input.query !== undefined) opened.query = call.input.query
      if (call.input.kinds !== undefined) opened.kinds = call.input.kinds
      return toThreadView(call, [ThreadViewMessage.FindOpened(opened)])
    },
    palette: query =>
      query.threadId === '' ? [] : [{ label: 'Find in thread', icon: 'search', keywords: 'find search thread message history text tool output', input: {} }],
  }),
  action({
    name: 'replay.seek',
    affects: [WebPaths.items(WebItems.replay)],
    when: WebWhen.listed(WebItems.replay),
    paletteless: 'it needs a marker id: the scrubber’s rail and its ticks run it',
    webmcpLocal: true,
    title: 'Move the replay to a marker',
    description:
      "Moves the open replay's playhead to the marker `at` (a `threads.replay` marker id), as a press on the scrubber does; following someone, it leaves their playhead until Rejoin.",
    input: Schema.Struct({ at: Schema.String.check(Schema.isNonEmpty()) }),
    run: call => replayTo(call, ScrubberEvents.Sought({ at: call.input.at })),
  }),
  ...(
    [
      ['next', 1, 'Replay: next event', 'Moves the open replay to the next marker its filter shows, as `.` does.'],
      ['previous', -1, 'Replay: previous event', 'Moves the open replay to the previous marker its filter shows, as `,` does.'],
    ] as const
  ).map(([verb, by, title, description]) =>
    action({
      name: `replay.${verb}`,
      affects: [WebPaths.items(WebItems.replay)],
      when: WebWhen.listed(WebItems.replay),
      // NLE and YouTube frame-step keys: `,` and `.` step the open replay.
      keys: [{ keys: verb === 'next' ? '.' : ',', when: WebWhen.listed(WebItems.replay) }],
      webmcpLocal: true,
      title,
      description,
      input: noInput,
      run: call => replayTo(call, ScrubberEvents.Stepped({ by })),
      palette: query => (query.replaying === true ? [{ label: title, keywords: `replay step ${verb}`, input: empty }] : []),
    }),
  ),
  action({
    name: 'replay.close',
    affects: [WebPaths.items(WebItems.replay), WebPaths.composer],
    when: WebWhen.listed(WebItems.replay),
    // Escape goes back to live once no overlay is open.
    keys: [{ keys: 'Escape', when: WebWhen.both(WebWhen.listed(WebItems.replay), snapshot => snapshot.overlays.length === 0) }],
    webmcpLocal: true,
    title: 'Back to live',
    description: "Leaves the focused thread's Replay mode: the live thread and its message box come back, as Escape and Back to live do.",
    input: noInput,
    run: call => replayTo(call, ScrubberEvents.Closed()),
    palette: query => (query.replaying === true ? [{ label: 'Back to live', icon: 'play', keywords: 'replay live exit leave stop', input: empty }] : []),
  }),
  action({
    name: 'replay.play',
    affects: [WebPaths.items(WebItems.replay)],
    when: WebWhen.listed(WebItems.replay),
    paletteless: 'the scrubber has its own Play and Pause button',
    webmcpLocal: true,
    title: 'Play or pause the replay',
    description: 'Plays the open replay marker by marker at its speed (`playing: true`), or pauses it.',
    input: Schema.Struct({ playing: Schema.Boolean }),
    run: call => replayTo(call, ScrubberEvents.Played({ playing: call.input.playing })),
  }),
  action({
    name: 'replay.rejoin',
    affects: [WebPaths.items(WebItems.replay)],
    when: WebWhen.listed(WebItems.replay),
    paletteless: 'the scrubber shows its own Rejoin button while you left the presenter’s playhead',
    webmcpLocal: true,
    title: 'Rejoin the presenter',
    description: 'Following someone who replays the thread, moves this replay back to their playhead after a local seek, and follows it again.',
    input: noInput,
    run: call => replayTo(call, ScrubberEvents.Rejoined()),
  }),
  action({
    name: 'replay.filter',
    affects: [WebPaths.items(WebItems.replay)],
    when: WebWhen.listed(WebItems.replay),
    paletteless: 'the scrubber has its own Who and File pickers',
    webmcpLocal: true,
    title: 'Filter the replay',
    description:
      "Narrows the markers the replay shows and steps through to one participant (`actor`) and one file (`file`); `''` keeps everyone or every file.",
    input: Schema.Struct({ actor: Schema.String, file: Schema.String }),
    run: call => replayTo(call, ScrubberEvents.Filtered({ actor: call.input.actor, file: call.input.file })),
  }),
  action({
    name: 'replay.zoom',
    affects: [WebPaths.items(WebItems.replay)],
    when: WebWhen.listed(WebItems.replay),
    paletteless: 'the scrubber has its own −, Fit and + buttons',
    webmcpLocal: true,
    title: 'Zoom the replay',
    description: "Shows the part of the replay's rail from `from` to `to` (shares of the whole, 0 to 1); `{ from: 0, to: 1 }` fits it all.",
    input: Schema.Struct({
      from: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
      to: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
    }),
    run: call =>
      call.input.to <= call.input.from ? '`to` must be after `from`.' : replayTo(call, ScrubberEvents.Zoomed({ from: call.input.from, to: call.input.to })),
  }),
  action({
    name: 'replay.skipidle',
    affects: [WebPaths.items(WebItems.replay)],
    when: WebWhen.listed(WebItems.replay),
    paletteless: 'the scrubber has its own Skip idle switch',
    webmcpLocal: true,
    title: 'Skip idle time in the replay',
    description: "Collapses the replay's gaps longer than two minutes with nothing running into short bands (`on: true`), or draws the rail in real time.",
    input: Schema.Struct({ on: Schema.Boolean }),
    run: call => replayTo(call, ScrubberEvents.SkippedIdle({ on: call.input.on })),
  }),
  action({
    name: 'timeline.earlier',
    affects: [WebPaths.items(WebItems.timeline)],
    when: WebWhen.shows(WebItems.timeline, earlierRow),
    paletteless: 'the timeline reads older pages as the reader nears its top',
    webmcpLocal: true,
    title: 'Load earlier messages',
    description: 'Loads the messages before the ones the focused thread holds, as scrolling near its top does; nothing is sent.',
    input: noInput,
    run: call => {
      const thread = currentThread(call.model)
      return typeof thread === 'string' ? thread : toThreadView(call, [ThreadViewMessage.ShowedEarlier()])
    },
  }),
  action({
    name: 'dialog.answer',
    // The page dialog's answers: only while it shows a question; settling it closes the overlay.
    affects: [WebPaths.overlays],
    when: WebWhen.open(WebOverlays.dialog),
    paletteless: 'a question in the page dialog holds the focus: its own buttons answer it, and the palette cannot open over it',
    title: 'Answer dialog',
    description:
      'Answers the question the page dialog asks now with one of its choices, or `cancel`, as a person pressing it. Only a person runs it; an agent uses page.dialog.choose.',
    input: dialogAnswer,
    run: call => answerDialog(call, 'human'),
  }),
  action({
    name: 'dialog.choose',
    affects: [WebPaths.overlays],
    when: WebWhen.open(WebOverlays.dialog),
    paletteless: 'the agent’s way to answer the page dialog (WebMCP); a person answers with the dialog’s own buttons',
    title: 'Choose in dialog',
    description:
      'Answers the page dialog for an agent, when the question lets anyone answer it; a question only a person may settle is refused with code `authority`. Run only when the user asked.',
    input: dialogAnswer,
    webmcpLocal: true,
    run: call => answerDialog(call, 'agent'),
  }),
  action({
    name: 'thread.turns.filter',
    affects: [WebPaths.items(WebItems.turnScope), WebPaths.items(WebItems.timeline)],
    when: WebWhen.listed(WebItems.turnScope),
    title: 'Filter thread turns',
    description: 'Shows only user messages or scopes the focused thread’s turn rail to questions, errors or file edits. Choose all to reset.',
    input: Schema.Struct({ scope: TurnScope }),
    webmcpLocal: true,
    run: call => {
      const thread = currentThread(call.model)
      if (typeof thread === 'string') return thread
      const panel = call.model.currentPanel
      return [call.m.GotThreadsMessage({ key: panel, message: ThreadPanelMessage.PickedTurnScope({ panel, scope: call.input.scope }) })]
    },
    palette: query =>
      query.threadId === ''
        ? []
        : TurnScope.literals.map(scope => ({
            key: scope,
            page: 'Filter thread turns…',
            label: turnScopeLabels[scope],
            keywords: 'filter turn scope',
            input: { scope },
            onQuery: true,
          })),
  }),
  action({
    name: 'thread.width',
    affects: [WebPaths.items(WebItems.column)],
    when: WebWhen.focused,
    title: 'Set the conversation width',
    description: "Sets the focused thread's conversation column to `width` px (480 to 2400), as dragging its edge does, or back to the default with `default`.",
    input: Schema.Struct({ width: Schema.Union([Schema.Literal('default'), Schema.Int.check(Schema.isBetween({ minimum: 480, maximum: 2400 }))]) }),
    webmcpLocal: true,
    run: call => {
      const thread = currentThread(call.model)
      if (typeof thread === 'string') return thread
      const width = call.input.width === 'default' ? null : call.input.width
      return [call.m.GotThreadsMessage({ key: call.model.currentPanel, message: ThreadPanelMessage.ResizedColumn({ width }) })]
    },
    palette: query =>
      query.threadId === ''
        ? []
        : [
            {
              key: 'wide',
              page: 'Change conversation width…',
              label: 'Wider conversation',
              icon: 'expand',
              keywords: 'width column resize wide',
              input: { width: 1200 },
              onQuery: true,
            },
            {
              key: 'default',
              page: 'Change conversation width…',
              label: 'Default conversation width',
              icon: 'compact',
              keywords: 'width column resize reset',
              input: { width: 'default' as const },
              onQuery: true,
            },
          ],
  }),
  action({
    name: 'thread.queue',
    // A queued message's row: the dock's queue part reads the queue again, and an edit fills the message box.
    affects: ['thread.queue', WebPaths.composer],
    when: WebWhen.focused,
    paletteless: 'it needs a queued message’s id: each row of the queue above the composer runs it, by button, drag or Alt+↑/↓',
    title: 'Change a queued message',
    description:
      "Changes one of the focused thread's queued messages (`id` from agent.queue.list), as its row in the queue above the composer does: `Move` to `index` (0 runs first), `Remove`, `SendNow` (steer the running turn with it), `RunNext` (first in line while a turn runs, sent at once otherwise), `Edit` (taken out of the queue and put back in the message box), `Retry` (a failed one sent now), `SendAgain` (an uncertain one, sent after the person confirms it in the page dialog), `StopAndSend` with `runId` (the row's `heldBy`: that running turn refused it, so it is stopped and the message sent as the next turn) or `Transfer` to `toThreadId` (another thread: busy gets it last in its queue, idle gets it in its composer draft and nothing runs until the person sends). Run only when the user asked.",
    input: Schema.Struct({ id: Schema.String, change: QueueChange }),
    run: call => {
      const thread = currentThread(call.model)
      if (typeof thread === 'string') return thread
      if (thread.threadView.threadId === '') return 'The new-thread page has no queue yet: send a message first.'
      return [
        call.m.GotThreadsMessage({ key: call.model.currentPanel, message: ThreadPanelMessage.ChangedQueue({ id: call.input.id, change: call.input.change }) }),
      ]
    },
  }),
  action({
    name: 'thread.queue.pause',
    // The queue card reads the queue again: its header shows the pause and its button flips to resume.
    affects: ['thread.queue', WebPaths.composer],
    when: WebWhen.focused,
    paletteless: 'it needs the pause or the resume: the queue card’s header button above the composer runs it',
    title: 'Pause or resume the queue',
    description:
      "Pauses or resumes the focused thread's queue: while paused, a completed turn, the boot recovery and an add leave it alone, while Send now still sends. Run only when the user asked.",
    input: Schema.Struct({ paused: Schema.Boolean }),
    run: call => {
      const thread = currentThread(call.model)
      if (typeof thread === 'string') return thread
      if (thread.threadView.threadId === '') return 'The new-thread page has no queue yet: send a message first.'
      return [call.m.GotThreadsMessage({ key: call.model.currentPanel, message: ThreadPanelMessage.PausedQueue({ paused: call.input.paused }) })]
    },
  }),
  action({
    name: 'run.interrupt',
    affects: [WebPaths.items(WebItems.runs)],
    when: WebWhen.listed(WebItems.runs),
    title: 'Interrupt the turn',
    description: "Stops the focused thread's running turn, as Stop does. Run only when the user asked.",
    input: noInput,
    run: call => {
      const thread = currentThread(call.model)
      if (typeof thread === 'string') return thread
      if (!thread.threadView.busy || thread.runControl.runId === '') return 'The focused thread runs no turn.'
      return [call.m.PaletteRan({ action: { _tag: 'Interrupt', runId: thread.runControl.runId, ...correlation(call) } })]
    },
    palette: query =>
      query.busy && query.runId !== '' ? [{ label: 'Interrupt turn', icon: 'stop', keywords: 'stop cancel', input: empty, contextual: true }] : [],
  }),
  action({
    name: 'run.forcestop',
    affects: [WebPaths.items(WebItems.runs)],
    when: WebWhen.listed(WebItems.runs),
    title: 'Force stop the turn',
    description:
      "Takes the focused thread's turn from its drive and cancels it now, as Force stop does once a turn ran on past Stop. Run only when the user asked.",
    input: noInput,
    paletteless: "it answers only a turn that ran on past Stop, which the palette's query does not know: the composer's Stop becomes Force stop then",
    run: call => {
      const thread = currentThread(call.model)
      if (typeof thread === 'string') return thread
      const stopping = thread.threadView.stopping
      if (!thread.threadView.busy || stopping === null || !stopping.force || stopping.runId !== thread.threadView.runId)
        return 'The focused thread has no turn that ran on past Stop: page.run.interrupt stops it first.'
      return toThreadView(call, [ThreadViewMessage.ForceStop()])
    },
  }),
  action({
    name: 'run.retry',
    affects: [WebPaths.items(WebItems.runs)],
    when: WebWhen.focused,
    title: 'Retry the failed turn',
    description:
      "Runs the focused thread's failed turn again, as Retry on its failure line does: steps that finished are kept, the one that failed runs again. Spends model tokens: run only when the user asked.",
    input: noInput,
    run: call => {
      const thread = currentThread(call.model)
      if (typeof thread === 'string') return thread
      if (thread.runControl.state !== 'failed' || thread.runControl.runId === '') return "The focused thread's last turn did not fail."
      return [
        call.m.GotThreadsMessage({
          key: call.model.currentPanel,
          message: ThreadPanelMessage.GotRunControlMessage({ message: RunControlMessage.Retry() }),
        }),
      ]
    },
    palette: query => (query.runFailed ? [{ label: 'Retry failed turn', icon: 'refresh', keywords: 'again rerun error', input: empty, contextual: true }] : []),
  }),
  action({
    name: 'run.resume',
    affects: [WebPaths.items(WebItems.runs)],
    when: WebWhen.focused,
    paletteless: 'Retry now sits on the waiting turn’s own line, beside its countdown',
    title: 'Retry the waiting turn now',
    description:
      "Ends the wait of the focused thread's turn at once, as Retry now on its rate-limit line does: the model step that a rate limit, an overload or a quota stopped runs again now instead of when the countdown ends. Spends model tokens: run only when the user asked.",
    input: noInput,
    run: call => {
      const thread = currentThread(call.model)
      if (typeof thread === 'string') return thread
      if (thread.runControl.state !== 'waiting' || (thread.runControl.pendingWait?.reason?.retryNow ?? null) === null)
        return "The focused thread's turn is not waiting out a rate limit."
      return [
        call.m.GotThreadsMessage({
          key: call.model.currentPanel,
          message: ThreadPanelMessage.GotRunControlMessage({ message: RunControlMessage.RetryNow() }),
        }),
      ]
    },
  }),
  {
    ...action({
      name: 'theme.choose',
      affects: ['theme'],
      title: 'Choose the theme',
      description:
        "Paints the page light, dark or following the system, and/or with a theme by id: a built-in one (default, warm, contrast) or one a plugin contributes (`ui.contributions` lists each `Theme`: neutral, dracula, koi-pond…); `motion` lets its decoration move and `fps` caps its frame rate. Saved as the installation's web.theme. Run only when the user asked.",
      input: Schema.Struct({
        mode: Schema.optionalKey(Schema.Literals(themeModes)),
        name: Schema.optionalKey(WebTheme.fields.name),
        motion: Schema.optionalKey(Schema.Boolean),
        fps: Schema.optionalKey(
          Schema.NullOr(FrameRate).annotate({ description: 'The most frames a second a moving decoration draws (15, 24, 30, 60); `null` gives each its own.' }),
        ),
      }),
      run: call => [call.m.GotThemeMessage({ message: ThemeMessage.Chose(call.input) })],
      palette: () => themeRows,
      // The quick pick's arrow keys: painted on this page at once, saved only when Enter runs the row (`run`).
      preview: call => [call.m.GotThemeMessage({ message: call.input === undefined ? ThemeMessage.PreviewEnded() : ThemeMessage.Preview(call.input) })],
    }),
    // The plugin's own themes join the quick pick's page, read once per open for a query that names them.
    rows: {
      read: query => (namesThemes(query) ? { operation: 'ui.contributions', input: {} } : undefined),
      // The page it opens keeps the rows read for the query that found them: its field starts empty, as a nested page's does.
      listed: (_query, answer) => contributedThemeRows(answer),
    },
  },
  action({
    name: 'plugins.disable',
    affects: [WebPaths.overlays],
    paletteless: "it needs a plugin id: Settings › Plugins lists each plugin's switch, and Inspect's card names the plugin",
    title: 'Turn a plugin off from Settings',
    description:
      'Opens Settings on Plugins for one plugin, where its switch turns it off: when other plugins need it, the impact dialog says what goes with it and asks first; the page then names what changed and offers Undo. Runs only when the user asked.',
    input: Schema.Struct({ id: Schema.String.check(Schema.isNonEmpty()).annotate({ description: 'The plugin id, as `notre plugins list` prints it.' }) }),
    run: call => [
      call.m.OpenedSettings(),
      call.m.GotSettingsSectionsMessage({
        message: SettingsSectionsMessage.Opened({
          value: 'plugin:plugins',
          push: call.model.panels.phone,
          // The section's own request (`managerUrl`'s `disable`): it reads the plugin's impact, asks when others need it,
          // turns it off with Undo, and takes the request out of the URL.
          url: { 'p.plugin-manager.disable': call.input.id },
        }),
      }),
    ],
  }),
  action({
    name: 'settings.section',
    affects: [WebPaths.overlays],
    webmcpLocal: true,
    title: 'Open a Settings section',
    description:
      'Opens Settings on one section: `general`, `plugin:plugins`, one island panel’s own tab as `island:<id>`, or a plugin’s section as `plugin:<id>` (`plugin:usage`). The section ids are the ones Settings lists. `query` then searches the settings for it, as the search field does: a setting key (`backlog.readinessAdvice`) shows that one setting.',
    input: Schema.Struct({
      section: Schema.String.check(Schema.isNonEmpty()),
      query: Schema.optionalKey(Schema.String).annotate({ description: 'Search the settings for this after opening: a key shows that one setting.' }),
    }),
    // A phone pushes the section past the list, as its own palette row does: the row names the section.
    run: call => [
      call.m.OpenedSettings(),
      call.m.GotSettingsSectionsMessage({ message: SettingsSectionsMessage.Opened({ value: call.input.section, push: call.model.panels.phone }) }),
      ...(call.input.query === undefined
        ? []
        : [call.m.GotSettingsSectionsMessage({ message: SettingsSectionsMessage.Filtered({ value: call.input.query }) })]),
    ],
    // The shell's own sections (General, Plugins) and a plugin's (`SettingsSection`) are found by name, as a built-in
    // Settings island is, a plugin's while its plugin is on; never listed at rest, so the strip keeps its tabs.
    palette: query => [
      ...shellSections.map(section => ({
        key: section.value,
        label: `Settings: ${section.label}`,
        icon: 'settings',
        keywords: `${section.keywords} settings`,
        input: { section: section.value },
        onQuery: true,
      })),
      ...registry.settingsSections().flatMap(section =>
        pluginOff(section, query)
          ? []
          : [
              {
                key: `plugin:${section.id}`,
                label: `Settings: ${section.title}`,
                keywords: `${section.id} ${section.plugin ?? ''} ${section.keywords ?? ''} settings preferences`,
                input: { section: `plugin:${section.id}` },
                onQuery: true,
                // A section may declare its glyph (`SettingsSection.icon`): a plugin's own page keeps its mark.
                ...(section.icon === undefined ? {} : { icon: section.icon }),
              },
            ],
      ),
    ],
  }),
  action({
    name: 'settings.tab',
    affects: [WebPaths.overlays, WebPaths.tabs],
    webmcpLocal: true,
    title: 'Open settings as a tab',
    description:
      'Opens Settings as a tab of the main area, where it splits, moves and docks like any other tab: out of its dialog, or as a second instance when one is open already (a Settings the sidebar shows stays there, each panel keeping its own section list width).',
    input: noInput,
    run: call => [call.m.OpenedSettingsTab()],
    palette: () => [{ label: 'Open settings as a tab', icon: 'settings', keywords: 'settings panel tab dock new instance', input: empty, onQuery: true }],
  }),
  action({
    name: 'settings.expand',
    // Settings' Expand button: the dialog must be open, and the frame says whether it already fills the window.
    affects: ['settings.expanded'],
    when: WebWhen.open(WebOverlays.settings),
    paletteless: 'the Settings dialog has its own Expand button',
    webmcpLocal: true,
    title: 'Expand Settings',
    description:
      'Expands the Settings dialog to the whole window, or restores its size with `expanded: false`; with no argument it does what the dialog’s Expand button does. The frame reads the size as the `settings` row `expand`.',
    input: Schema.Struct({ expanded: Schema.optionalKey(Schema.Boolean) }),
    run: call => {
      if (!call.model.settings.isOpen) return 'Settings is not open: run page.settings.open first.'
      const expanded = call.input.expanded ?? !call.model.settingsExpanded
      return expanded === call.model.settingsExpanded ? [] : [call.m.ToggledSettingsSize()]
    },
  }),
  action({
    name: 'zen.toggle',
    affects: ['layout.zen'],
    webmcpLocal: true,
    title: 'Zen mode',
    description: 'Shows the focused thread alone, without sidebars or other panels; run it again (or Escape) to restore the layout as it was.',
    input: noInput,
    run: call => [call.m.GotPanelsMessage({ message: LayoutMessage.Pressed({ command: 'zen' }) })],
    palette: () => [{ label: 'Zen mode', icon: 'expand', keywords: 'zen focus distraction free fullscreen', input: empty, onQuery: true }],
  }),
  // Named layouts (owner round 33 #19), as VS Code's and JetBrains' layout commands are palette rows.
  {
    ...action({
      name: 'layout.preset.apply',
      // Named layouts: switching and resetting replace the arrangement; saving changes the stored layouts and the shown name.
      affects: ['layout.panels'],
      paletteless: 'its rows are the saved layouts (`Layout: <name>`), read from docklayout.presets.list once a word typed names layouts',
      webmcpLocal: true,
      title: 'Switch to a saved layout',
      description:
        'Switches to a saved layout (`docklayout.presets.list` names them; Ctrl+Alt+1…9 switches by place in name order). The arrangement shown is saved into the named layout it leaves first, so nothing is lost; with no named layout shown it is replaced.',
      input: Schema.Struct({ name: Schema.String.check(Schema.isNonEmpty()) }),
      run: call => [call.m.GotPanelsMessage({ message: LayoutMessage.ChosePreset({ name: call.input.name }) })],
    }),
    rows: {
      read: query => (namesLayouts(query) ? { operation: 'docklayout.presets.list', input: {} } : undefined),
      listed: (query, answer) =>
        namesLayouts(query)
          ? Option.match(decodePresets(answer), {
              onNone: () => [],
              onSome: listed =>
                listed.presets.map(preset => ({
                  key: `preset:${preset.name}`,
                  label: `Layout: ${preset.name}`,
                  keywords: `${layoutWords} ${preset.name}`,
                  input: { name: preset.name },
                  onQuery: true,
                })),
            })
          : [],
    },
  },
  action({
    name: 'layout.preset.save',
    affects: ['kernel'],
    paletteless: 'it needs a name: `Save layout as “…”` appears once one is typed after "save layout"',
    webmcpLocal: true,
    title: 'Save the layout under a name',
    description:
      'Saves the arrangement shown as a named layout, replacing one of the same name, and shows it (JetBrains’ Save Current Layout as New). Runs only when the user asked.',
    input: Schema.Struct({ name: Schema.String.check(Schema.isNonEmpty()) }),
    run: call => [call.m.GotPanelsMessage({ message: LayoutMessage.SavedPresetAs({ name: call.input.name }) })],
    // The name is what follows "save layout (as)" in the query: `save layout as Review`.
    palette: query => {
      const name = /^\s*save\s+layout\s+(?:as\s+)?(.+)$/iu.exec(query.query)?.[1]?.trim()
      return name === undefined || name === '' ? [] : [{ label: `Save layout as “${name}”`, keywords: `save ${layoutWords} ${name}`, input: { name } }]
    },
  }),
  action({
    name: 'layout.preset.revert',
    affects: ['layout.panels'],
    webmcpLocal: true,
    title: 'Revert the layout to saved',
    description:
      'Puts back the named layout shown as it was last saved, dropping the changes made since (switching away would have kept them). Does nothing while no named layout is shown. Runs only when the user asked.',
    input: Schema.Struct({}),
    run: call => [call.m.GotPanelsMessage({ message: LayoutMessage.RevertedPreset() })],
    palette: () => [{ label: 'Revert layout to saved', icon: 'history', keywords: `revert undo discard ${layoutWords}`, input: {}, onQuery: true }],
  }),
  action({
    name: 'layout.preset.rename',
    affects: ['kernel'],
    paletteless: "it needs a name: the layout chip's Rename… in the status bar runs it",
    webmcpLocal: true,
    title: 'Rename the layout shown',
    description: 'Renames the named layout shown. Does nothing while no named layout is shown. Runs only when the user asked.',
    input: Schema.Struct({ name: Schema.String.check(Schema.isNonEmpty()) }),
    run: call => [call.m.GotPanelsMessage({ message: LayoutMessage.RenamedPreset({ name: call.input.name }) })],
  }),
  action({
    name: 'layout.preset.remove',
    affects: ['kernel'],
    paletteless: "the layout chip's Delete in the status bar runs it, for the layout shown",
    webmcpLocal: true,
    destructive: true,
    title: 'Delete the layout shown',
    description:
      'Deletes the named layout shown; the arrangement stays on screen, unnamed. Destructive: call it only when the user asked, with `confirm: true`.',
    input: Schema.Struct({ confirm: Schema.Literal(true) }),
    run: call => [call.m.GotPanelsMessage({ message: LayoutMessage.DeletedPreset() })],
  }),
  action({
    name: 'layout.reset',
    affects: ['layout.panels'],
    webmcpLocal: true,
    destructive: true,
    title: 'Reset the layout',
    description:
      'Replaces the arrangement with the default one: every panel but the default closes. Named layouts are not touched (nothing is saved into one). Destructive: call it only when the user asked, with `confirm: true`.',
    input: Schema.Struct({ confirm: Schema.Literal(true) }),
    run: call => [call.m.GotPanelsMessage({ message: LayoutMessage.ResetLayout() })],
    palette: () => [
      { label: 'Reset layout to default', icon: 'refresh', keywords: `reset restore default ${layoutWords}`, input: { confirm: true }, onQuery: true },
    ],
  }),
  action({
    name: 'presence.follow',
    // Follow mode (M2): it moves the focused tab's thread and scroll, never the layout (D2).
    affects: [WebPaths.place, 'follow'],
    paletteless: 'it needs a participant: an avatar in the thread header, or a row of its people list, runs it',
    webmcpLocal: true,
    title: 'Follow someone',
    description:
      'The focused thread tab follows where `participant` is (a person, or `run:<id>` for an agent run, read-only): it shows the thread they are on and scrolls to the message they read, as pressing their avatar in the thread header does, and the page wears a frame in their colour with Stop. Only threads you can read; your layout never changes; Escape, Stop or your own key, wheel or press stops it.',
    input: Schema.Struct({
      participant: Schema.String.check(Schema.isNonEmpty()),
      name: Schema.optionalKey(Schema.String),
      color: Schema.optionalKey(Schema.String.annotate({ description: 'Their avatar colour (`participants.resolve`), for the frame: cobalt, green or ink.' })),
    }),
    run: call => {
      const who = { participant: call.input.participant, name: call.input.name ?? call.input.participant }
      return [call.m.Followed(call.input.color === undefined ? who : { ...who, color: call.input.color })]
    },
  }),
  action({
    name: 'presence.unfollow',
    affects: ['follow'],
    paletteless: 'the follow frame’s Stop runs it, as do Escape, a second press on the avatar and any own key, wheel or press',
    webmcpLocal: true,
    title: 'Stop following',
    description: 'Ends follow mode, as the frame’s Stop, Escape or a second press on the followed avatar does: the focused thread tab stays where it is.',
    input: noInput,
    run: call => [call.m.Unfollowed()],
  }),
  action({
    name: 'thread.open',
    affects: [WebPaths.place, WebPaths.tabs],
    paletteless: 'the palette lists threads.search hits, each running page.thread.open',
    webmcpLocal: true,
    title: 'Open a thread',
    description:
      'Shows a thread (`threads.list` / `threads.search` give ids) in the focused thread tab, in a new tab beside it with `newTab: true`, in a background one with `newTab: true` and `background: true`, or at a place in the layout with `to`, as dropping its thread list row there does: `{ _tag: "Edge", group, edge: "right" }` splits that group, `{ _tag: "Center", group }` adds a tab to it, `{ _tag: "Root", edge }` docks at the layout edge (group ids are in page.state). A thread already open in a tab moves there. The thread is not changed.',
    input: Schema.Struct({
      threadId: Schema.String,
      title: Schema.optionalKey(Schema.String),
      newTab: Schema.optionalKey(Schema.Boolean),
      background: Schema.optionalKey(Schema.Boolean).annotate({
        description: 'With `newTab`: open the tab without moving the focus off the current tab (Cmd/Ctrl-click and middle-click on a link).',
      }),
      beside: Schema.optionalKey(Schema.Boolean).annotate({
        description: 'Open in a split right of the focused group (Shift-click on a link).',
      }),
      to: Schema.optionalKey(DropTarget),
      focus: Schema.optionalKey(Schema.Boolean).annotate({
        description: "Put the caret in the opened thread's composer, as Enter on a thread row does; a phone otherwise keeps its keyboard closed.",
      }),
      preview: Schema.optionalKey(Schema.Boolean).annotate({
        description:
          "Open the thread in the focused group's preview tab (VS Code's italic tab), as a single click on a thread row does: the next preview replaces it; any other open keeps it.",
      }),
      picker: Schema.optionalKey(Schema.Boolean).annotate({
        description:
          "Then open the thread's agent and model picker in the focused thread tab, as page.picker.open does: a thread that lost its model sets a new one there. Not with `newTab` or `to`.",
      }),
    }),
    run: call =>
      call.input.newTab === true || call.input.to !== undefined || call.input.beside === true
        ? [call.m.GotPanelsMessage({ message: threadTab(call.input) })]
        : [
            call.m.PaletteRan({
              action: {
                _tag: 'SwitchThread',
                threadId: call.input.threadId,
                title: call.input.title ?? '',
                ...(call.input.focus === true ? { focus: true } : {}),
                ...(call.input.preview === true ? { preview: true } : {}),
                ...(call.input.picker === true ? { picker: true } : {}),
              },
            }),
          ],
    // The palette's thread rows are `threads.search` hits (views/palette.ts): each runs this action.
  }),
  action({
    name: 'tab.menu',
    // A tab's own menu and what it runs (`shell/tab-menu.ts`): each acts on a tab of the layout.
    affects: ['layout.menu'],
    paletteless: 'the menu is the tab’s own: a right click, Shift+F10 or the Menu key on the tab opens it',
    webmcpLocal: true,
    title: "Open a tab's menu",
    description:
      "Opens a tab's own menu (Pin tab, Edit title, the thread's entries, Close…, Layout ›), as a right click, Shift+F10 or the Menu key on the tab does; run it again to close it. page.state reports it as `layout.menu` `tab:<panel>`.",
    input: tabInput,
    run: call => onTab(call, call.input.panel, tab => [LayoutMessage.ToggledMenu({ menu: `tab:${tab.id}` })]),
  }),
  action({
    name: 'tab.pin',
    affects: ['layout.panels'],
    webmcpLocal: true,
    title: 'Pin or unpin a tab',
    description:
      'Pins a tab (`pinned: true`) or unpins it (`false`; left out, it flips): a pinned tab leads its strip, shows a pin instead of its close button, and Close other tabs / Close tabs to the right keep it. On a thread tab it pins or unpins the thread itself too (the list and its tab share the one pin).',
    input: Schema.Struct({ ...tabInput.fields, pinned: Schema.optionalKey(Schema.Boolean) }),
    run: call => {
      const tab = tabOf(call.model, call.input.panel)
      if (typeof tab === 'string') return tab
      const pinned = call.input.pinned ?? tab.pinned !== true
      const threadId = tab.kind === shellKinds.thread ? ShellLayout.threadOf(tab) : ''
      return [
        call.m.GotPanelsMessage({ message: LayoutMessage.PinnedTab({ panel: tab.id, pinned }) }),
        ...(threadId === '' ? [] : [call.m.ActedOnThread({ threadId, act: { _tag: 'Mark', mark: pinned ? 'pin' : 'unpin' } })]),
      ]
    },
    palette: () => [{ label: 'Pin or unpin the tab', icon: 'pin', keywords: 'pin tab keep sticky', input: empty, onQuery: true }],
  }),
  action({
    name: 'tab.keep',
    affects: ['layout.panels'],
    webmcpLocal: true,
    title: 'Keep a tab open',
    description:
      'Keeps a preview tab (`preview: true`, italic title) as a normal tab, as double-clicking it, typing or sending in its composer, ⌘Enter, a middle click or dragging does: the next preview opens beside it instead of replacing it. A tab that is already kept stays as it is.',
    input: tabInput,
    run: call => onTab(call, call.input.panel, tab => [LayoutMessage.KeptTab({ panel: tab.id })]),
    palette: () => [{ label: 'Keep the tab open', icon: 'pin', keywords: 'keep preview tab pin persistent', input: empty, onQuery: true }],
  }),
  action({
    name: 'tab.close',
    affects: [WebPaths.tabs, 'layout.panels'],
    webmcpLocal: true,
    title: 'Close a tab',
    description: 'Closes one tab, pinned or not, as its close button does. A thread is not archived: it only leaves the layout.',
    input: tabInput,
    run: call => onTab(call, call.input.panel, tab => [LayoutMessage.ClosedTab({ panel: tab.id })]),
    palette: () => [{ label: 'Close tab', icon: 'close', keywords: 'close tab panel', input: empty, onQuery: true }],
  }),
  action({
    name: 'tab.closeothers',
    affects: [WebPaths.tabs, 'layout.panels'],
    webmcpLocal: true,
    title: 'Close other tabs',
    description: "Closes every tab of a tab's group but that one and the pinned ones, and shows it. Threads are not archived.",
    input: tabInput,
    run: call => onTab(call, call.input.panel, tab => [LayoutMessage.ClosedTabs({ panel: tab.id, which: 'others' })]),
    palette: () => [{ label: 'Close other tabs', icon: 'close', keywords: 'close others tabs all but', input: empty, onQuery: true }],
  }),
  action({
    name: 'tab.closeright',
    affects: [WebPaths.tabs, 'layout.panels'],
    webmcpLocal: true,
    title: 'Close tabs to the right',
    description: 'Closes the tabs after a tab in its strip, except the pinned ones. Threads are not archived.',
    input: tabInput,
    run: call => onTab(call, call.input.panel, tab => [LayoutMessage.ClosedTabs({ panel: tab.id, which: 'right' })]),
    palette: () => [{ label: 'Close tabs to the right', icon: 'close', keywords: 'close right tabs after', input: empty, onQuery: true }],
  }),
  action({
    name: 'tab.rename',
    affects: ['layout.editing'],
    webmcpLocal: true,
    title: "Edit a tab's title",
    description:
      "Turns a tab's title into a field, as its menu's Edit title or Rename does: Enter renames the thread (page.thread.rename) or, for any other tab, its panel kind (page.panel.rename); Escape leaves it. To rename outright, run page.thread.rename or page.panel.rename.",
    input: tabInput,
    run: call => {
      const tab = tabOf(call.model, call.input.panel)
      if (typeof tab === 'string') return tab
      // Any other tab's title is its kind's name: shown first, its field renames the kind (page.panel.rename), in a strip
      // or a sidebar's header. Shown without the tab taking the caret: that later focus would blur the field and close it.
      if (tab.kind !== shellKinds.thread)
        return [call.m.GotPanelsMessage({ message: LayoutMessage.ShowedTab({ panel: tab.id }) }), call.m.BeganTabTitle({ panel: tab.id })]
      if ((call.model.threads[tab.id]?.threadView.threadId || ShellLayout.threadOf(tab)) === '')
        return 'The new-thread page has no title yet: send its first message, then edit the title.'
      const group = Object.values(call.model.panels.layout.groups).find(candidate => candidate.panels.includes(tab.id))
      if (group !== undefined && Layouts.dockOf(call.model.panels.layout, group.id) !== undefined)
        return 'A sidebar tab shows no title to edit: move it to the main area (page.tab.layout with toMain), or run page.thread.rename.'
      return [call.m.BeganTabTitle({ panel: tab.id })]
    },
    palette: () => [{ label: 'Edit tab title', icon: 'pencil', keywords: 'rename title tab thread', input: empty, onQuery: true }],
  }),
  action({
    name: 'tab.layout',
    affects: ['layout.panels'],
    webmcpLocal: true,
    title: "Move or split a tab's group",
    description:
      "Shows a tab, then runs one of its group's layout actions, as its menu's Layout › does: `splitRight`, `splitDown`, `float`, `dock`, `maximize`, `zen`, `toLeft` / `toRight` (into a sidebar, as the tab menu's Add to left sidebar / Add to right sidebar do), `toMain`, `openCopy` (Open another in a tab: a second instance of the tab's view, with its own state and the same params, among the main area's tabs; a thread, one tab per thread, is only shown), `close` (closes the whole group).",
    input: Schema.Struct({ ...tabInput.fields, action: GroupAction }),
    run: call =>
      onTab(call, call.input.panel, tab => {
        const group = Object.values(call.model.panels.layout.groups).find(candidate => candidate.panels.includes(tab.id))
        if (group === undefined) return `The tab ${tab.id} is in no group: page.state lists the groups (layout.groups).`
        return [LayoutMessage.ActivatedTab({ panel: tab.id }), LayoutMessage.ChoseGroupAction({ group: group.id, action: call.input.action })]
      }),
    palette: () => [openCopyRow],
  }),
  action({
    name: 'rail.organize',
    // The rail's folders and hidden views (`layout.docks.<side>`), its + and folder popovers (`layout.menu`).
    affects: [WebPaths.tabs, 'layout.panels'],
    webmcpLocal: true,
    title: 'Organize the rail',
    description:
      "Opens Organize rail in the main area: every view of the left sidebar's rail and its folders, to reorder, show or hide, group into folders, rename and reset (each edit is its own page.rail.* command).",
    input: Schema.Struct({ side: Schema.optionalKey(DockSide) }),
    run: call => [call.m.GotPanelsMessage({ message: LayoutMessage.OpenedPanel({ kind: shellKinds.railOrganize, params: {} }) })],
    palette: () => [
      { label: 'Organize rail…', icon: 'sidebar', keywords: 'sidebar rail folders reorder hide show icons customize', input: empty, onQuery: true },
    ],
  }),
  action({
    name: 'rail.add',
    affects: ['layout.menu'],
    paletteless: "the rail's own + opens it; the palette lists Organize rail… and New sidebar folder",
    webmcpLocal: true,
    title: "Open the rail's add list",
    description:
      "Opens (or closes) the rail +'s list of views, as its + does: a search, the views it can add (recent first), New folder and Organize rail. page.state reports it as `layout.menu` `add:<side>`.",
    input: Schema.Struct({ side: Schema.optionalKey(DockSide) }),
    run: call => [call.m.GotPanelsMessage({ message: LayoutMessage.ToggledMenu({ menu: `add:${call.input.side ?? 'left'}` }) })],
  }),
  action({
    name: 'rail.folder.open',
    affects: ['layout.menu'],
    paletteless: "it needs a folder id: a click on the folder's tile opens it",
    webmcpLocal: true,
    title: 'Open a rail folder',
    description:
      'Opens (or closes) a rail folder in place, as a click on its tile does: its name, its views, Ungroup. `folder` is a folder id from page.state (`layout.docks.left.folders`).',
    input: folderInput,
    run: call => onRail(call, () => [call.m.GotPanelsMessage({ message: LayoutMessage.ToggledMenu({ menu: `folder:${call.input.folder}` }) })]),
  }),
  action({
    name: 'rail.folder.create',
    affects: ['layout.docks'],
    webmcpLocal: true,
    title: 'Create a rail folder',
    description:
      "Creates a rail folder (DSH's New sidebar folder): empty at the rail's end until views are dropped in, or holding `panels` (panel ids of rail views) where the first of them was. An empty `name` names it after its first view. Run only when the user asked.",
    input: Schema.Struct({
      side: Schema.optionalKey(DockSide),
      name: Schema.optionalKey(Schema.String),
      panels: Schema.optionalKey(Schema.Array(Schema.String)),
    }),
    run: call => {
      const side = call.input.side ?? 'left'
      const name = call.input.name ?? ''
      const panels = call.input.panels
      return railEdit(call, panels === undefined ? { _tag: 'CreateFolder', side, name } : { _tag: 'CreateFolder', side, name, panels })
    },
    palette: () => [{ label: 'New sidebar folder', icon: 'folder', keywords: 'rail folder group create new', input: empty, onQuery: true }],
  }),
  action({
    name: 'rail.folder.rename',
    affects: ['layout.docks'],
    paletteless: "it needs a folder id: the folder's name field (its popover, Organize rail) renames it",
    webmcpLocal: true,
    title: 'Rename a rail folder',
    description: "Renames a rail folder, as its name field does; an empty name goes back to its first view's. Run only when the user asked.",
    input: Schema.Struct({ ...folderInput.fields, name: Schema.String.check(Schema.isMaxLength(80)) }),
    run: call => onRail(call, () => railEdit(call, { _tag: 'RenameFolder', folder: call.input.folder, name: call.input.name })),
  }),
  action({
    name: 'rail.folder.icon',
    affects: ['layout.docks'],
    paletteless: "it needs a folder id: the icon row of the folder's open popover picks it",
    webmcpLocal: true,
    title: 'Pick a rail folder\u2019s icon',
    description:
      'Gives a rail folder its own icon, as the icon row of its open popover does; without `icon` its tile previews its views again. Run only when the user asked.',
    input: Schema.Struct({
      ...folderInput.fields,
      icon: Schema.optionalKey(
        Schema.Literals(RailFolderIcons.names).annotate({ description: 'One of the icons the rail offers; left out, the preview of its views.' }),
      ),
    }),
    run: call =>
      onRail(call, () =>
        railEdit(
          call,
          call.input.icon === undefined
            ? { _tag: 'SetFolderIcon', folder: call.input.folder }
            : { _tag: 'SetFolderIcon', folder: call.input.folder, icon: call.input.icon },
        ),
      ),
  }),
  action({
    name: 'rail.folder.delete',
    affects: ['layout.docks'],
    paletteless: "it needs a folder id: the folder's Ungroup (its popover, Organize rail) runs it",
    webmcpLocal: true,
    title: 'Ungroup a rail folder',
    description: 'Removes a rail folder, as its Ungroup does; its views stay on the rail where the folder was. Run only when the user asked.',
    input: folderInput,
    run: call => onRail(call, () => railEdit(call, { _tag: 'DeleteFolder', folder: call.input.folder })),
  }),
  action({
    name: 'rail.folder.add',
    affects: ['layout.docks', 'layout.panels'],
    paletteless: 'it needs a view and a folder: a drop on a rail icon, or the folder picker in Organize rail, runs it',
    webmcpLocal: true,
    title: 'Put a view in a rail folder',
    description:
      'Puts a rail view (`panel`) into a folder, as dropping its icon on another does: `onto` a folder id, or another view (a folder of the two forms, named after that view). `index` places it among the folder’s views, as a drag inside the open folder does, and reorders a view already in it. Run only when the user asked.',
    input: Schema.Struct({
      panel: Schema.String,
      onto: Schema.String,
      index: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({ description: 'A place among the folder’s views, 0 first.' })),
    }),
    run: call => {
      const fold = { _tag: 'Fold' as const, panel: call.input.panel, onto: call.input.onto }
      return railEdit(call, call.input.index === undefined ? fold : { ...fold, index: call.input.index })
    },
  }),
  action({
    name: 'rail.folder.remove',
    affects: ['layout.docks', 'layout.panels'],
    paletteless: "it needs a view: dragging it out of its folder, or Organize rail's folder picker, runs it",
    webmcpLocal: true,
    title: 'Take a view out of its rail folder',
    description:
      'Takes a view out of its rail folder, as dragging it out does: it stands beside the folder, and a folder left with one view dissolves. Run only when the user asked.',
    input: Schema.Struct({ panel: Schema.String }),
    run: call => railEdit(call, { _tag: 'RemoveFromFolder', panel: call.input.panel }),
  }),
  action({
    name: 'rail.reorder',
    affects: ['layout.docks', 'layout.panels'],
    paletteless: 'it needs an item and a place: a drag on the rail or in Organize rail, or Alt+↑/↓ on a row, runs it',
    webmcpLocal: true,
    title: 'Move a rail item',
    description:
      "Moves a rail view or folder (`item`: a panel or folder id) to `index` among the rail's items, hidden ones counted, as a drag does; a view in a folder leaves it. Run only when the user asked.",
    input: Schema.Struct({ item: Schema.String, index: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) }),
    run: call => railEdit(call, { _tag: 'Reorder', item: call.input.item, index: call.input.index }),
  }),
  action({
    name: 'rail.section',
    affects: ['layout.docks'],
    paletteless: 'it needs an item and a section: dragging a rail icon or a foot launcher between the two runs it',
    webmcpLocal: true,
    title: 'Move a rail item between its top and its foot',
    description:
      "Moves a rail item to the rail's `top` or its `foot` (under the +), as dragging it there does: `item` a view's panel id, or a foot launcher's id as page.state lists the rail foot region's items (`core:settings`, `open-notifications`). `index` places it in that section. Run only when the user asked.",
    input: Schema.Struct({
      item: Schema.String.check(Schema.isNonEmpty()),
      section: Schema.Literals(['top', 'foot']),
      index: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    }),
    run: call => {
      const edit = { _tag: 'SetSection' as const, item: call.input.item, section: call.input.section, side: 'left' as const }
      return railEdit(call, call.input.index === undefined ? edit : { ...edit, index: call.input.index })
    },
  }),
  action({
    name: 'rail.hide',
    affects: ['layout.docks'],
    paletteless: "it needs a view: Organize rail's switch per view runs it, and a view off the strip is listed as Show <view>",
    webmcpLocal: true,
    title: 'Hide or show a rail view',
    description:
      "Hides a view from the rail (`hidden: true`) or shows it again (`false`; left out, it flips), as Organize rail's switch does. The view stays open: the phone's switcher and the palette still reach it. Run only when the user asked.",
    input: Schema.Struct({ panel: Schema.String, hidden: Schema.optionalKey(Schema.Boolean) }),
    run: call => {
      const hidden = call.model.panels.layout.docks?.left.hidden?.includes(call.input.panel) ?? false
      return railEdit(call, { _tag: 'SetHidden', panel: call.input.panel, hidden: call.input.hidden ?? !hidden })
    },
    // VS Code's View › Open View: every view removed from the strip is one palette row from coming back.
    palette: query =>
      (query.hiddenViews ?? []).map(view => ({
        key: view.panel,
        label: `Show ${view.title}`,
        keywords: `show rail strip sidebar hidden ${view.title}`,
        input: { panel: view.panel, hidden: false },
      })),
  }),
  action({
    name: 'sidebar.collapse',
    affects: ['layout.docks'],
    paletteless: "Ctrl+Alt+B (Ctrl+Alt+Shift+B on the right), a rail item's Collapse and a click on the shown rail icon run it",
    webmcpLocal: true,
    title: 'Collapse or open a sidebar',
    description:
      "Folds a sidebar's column (`collapsed: true`) or opens it again (`false`; left out, it flips), as a rail item's Collapse, its own click or Ctrl+Alt+B (Ctrl+Alt+Shift+B on the right) does: its rail icons stay, unlike page.rail.hide.",
    input: Schema.Struct({ side: DockSide, collapsed: Schema.optionalKey(Schema.Boolean) }),
    run: call => {
      const collapsed = Layouts.docksOf(call.model.panels.layout)[call.input.side].collapsed
      return (call.input.collapsed ?? !collapsed) === collapsed
        ? []
        : [call.m.GotPanelsMessage({ message: LayoutMessage.ToggledDock({ side: call.input.side }) })]
    },
  }),
  action({
    name: 'rail.reset',
    affects: ['layout.docks'],
    webmcpLocal: true,
    title: 'Reset the rail',
    description:
      "Removes every rail folder and shows every hidden view again, as Organize rail's Reset to default does; open views stay open. Run only when the user asked.",
    input: Schema.Struct({ side: Schema.optionalKey(DockSide) }),
    // A rail already at its default has nothing to reset: the press is a quiet no-op, never a refusal (owner round 31).
    run: call => {
      const edit: RailEdit = { _tag: 'Reset', side: call.input.side ?? 'left' }
      return Rails.apply(call.model.panels.layout, edit) === call.model.panels.layout ? [] : railEdit(call, edit)
    },
    palette: () => [{ label: 'Reset rail', icon: 'refresh', keywords: 'rail folders hidden default reset sidebar', input: empty, onQuery: true }],
  }),
  action({
    name: 'status.menu',
    // The status bar's items (`web.regions['statusbar.items']`) and its items menu.
    affects: [WebPaths.overlays],
    webmcpLocal: true,
    title: "Open the status bar's items menu",
    description:
      "Opens (`open: true`) or closes the status bar's items menu, as its icon at the bar's end does: one checked row per status bar item, the ones offered hidden (a host reading) unchecked. page.status.hide is what a row runs.",
    input: Schema.Struct({ open: Schema.optionalKey(Schema.Boolean) }),
    run: call => [call.m.ToggledStatusMenu({ open: call.input.open ?? !call.model.statusMenu })],
    palette: () => [
      {
        label: 'Status bar items…',
        icon: 'panel',
        keywords: 'status bar items chips add remove hide show host cpu memory disk',
        input: { open: true },
        onQuery: true,
      },
    ],
  }),
  action({
    name: 'status.move',
    affects: ['kernel'],
    paletteless: 'it needs two items: a drag between two status bar items runs it',
    webmcpLocal: true,
    title: 'Move a status bar item',
    description:
      'Moves a status bar item (`item`, its slot item id: `keep-awake.chip`; ui.contributions lists them) before another one (`before`; left out or empty, to the end), as dragging it onto that item does. Written to `web.regions`, so every open page follows. Run only when the user asked.',
    input: Schema.Struct({ item: Schema.NonEmptyString, before: Schema.optionalKey(Schema.String) }),
    run: call => [call.m.MovedStatusItem({ item: call.input.item, before: call.input.before ?? '' })],
  }),
  action({
    name: 'status.hide',
    affects: ['kernel'],
    paletteless: "it needs an item: a row of the status bar's items menu (page.status.menu, listed) runs it",
    webmcpLocal: true,
    title: 'Hide or add a status bar item',
    description:
      "Takes a status bar item off the bar (`hidden: true`) or puts it back (`false`), an item offered hidden (a host reading) included, as a row of the status bar's items menu does. Written to `web.regions`, so every open page follows. Run only when the user asked.",
    input: Schema.Struct({ item: Schema.NonEmptyString, hidden: Schema.Boolean }),
    run: call => [call.m.HidStatusItem({ item: call.input.item, hidden: call.input.hidden })],
  }),
  action({
    name: 'context.toggle',
    // The thread's context column on this device (`contextColumn`): shown or folded, and its folded cards.
    affects: ['context.column'],
    webmcpLocal: true,
    title: 'Show or fold the context column',
    description:
      "Shows the thread's context column (`open: true`) or folds it to its toggle (`false`; left out, it flips), as its fold button does: the cards plugins declare beside the conversation (where it runs, its changes, subagents, plan, checks; ui.contextCards lists them). Kept on this device.",
    input: Schema.Struct({ open: Schema.optionalKey(Schema.Boolean) }),
    run: call => [call.m.ToggledContextColumn({ open: call.input.open ?? call.model.contextColumn.open === false })],
    palette: () => [
      {
        label: 'Show or fold the context column',
        icon: 'sidebar',
        keywords: 'context column cards side panel changes subagents plan checks where machine',
        input: empty,
        onQuery: true,
      },
    ],
  }),
  action({
    name: 'context.fold',
    affects: ['context.column'],
    paletteless: "it needs a card: a context card's title folds or opens it, and Show or fold the context column (page.context.toggle) is listed",
    webmcpLocal: true,
    title: 'Fold or open a context card',
    description:
      'Folds one card of the context column to its one line (`folded: true`) or opens it (`false`), as its title does: `card` is its id (`workspace.changes`; ui.contextCards lists them). Kept on this device.',
    input: Schema.Struct({ card: Schema.NonEmptyString, folded: Schema.Boolean }),
    run: call => [call.m.FoldedContextCard({ card: call.input.card, folded: call.input.folded })],
  }),
  action({
    name: 'context.width',
    affects: ['context.column'],
    paletteless: "it needs a width: the context column's edge is dragged, nudged with the arrows or double-clicked to reset",
    webmcpLocal: true,
    title: 'Resize the context column',
    description:
      "Sets the thread context column's width in px (`width`, kept between 240 and 520; below 200 it folds to its icon strip), or back to its default (`null`), as dragging its edge does. Kept on this device.",
    input: Schema.Struct({ width: Schema.NullOr(Schema.Number) }),
    run: call => [call.m.ResizedContextColumn({ width: call.input.width })],
  }),
  action({
    name: 'thread.rename',
    affects: [WebPaths.tabs],
    paletteless: 'a thread tab’s Edit title (page.tab.rename, listed) and the thread list’s Rename run it',
    webmcpLocal: true,
    title: 'Rename a thread',
    description: "Renames a thread (`threads.rename`), as a thread tab's Edit title does; every tab and list showing it follows. Run only when the user asked.",
    input: Schema.Struct({ threadId: ThreadId, title: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(200)) }),
    run: call => [call.m.ActedOnThread({ threadId: call.input.threadId, act: { _tag: 'Rename', title: call.input.title.trim() } })],
  }),
  action({
    name: 'panel.rename',
    // The person's name for a kind (`web.panelNames`): the rail and the tabs draw it.
    affects: [WebPaths.tabs, 'kernel'],
    paletteless: 'a rail item’s or a tab’s Rename (page.tab.rename, listed) runs it',
    webmcpLocal: true,
    title: 'Rename a panel',
    description:
      "Gives a panel kind (`vcs-history`, `usage`… page.state lists the kinds) your own name, shown in the rail, the tabs and the palette (`web.panelNames`), as a rail item's or a tab's Rename does; an empty title gives back the plugin's name. Run only when the user asked.",
    input: Schema.Struct({ kind: Schema.NonEmptyString, title: Schema.String.check(Schema.isMaxLength(40)) }),
    run: call => [call.m.RenamedPanel({ kind: call.input.kind, title: call.input.title.trim() })],
  }),
  action({
    name: 'thread.mark',
    affects: ['items.threads'],
    paletteless: 'it needs a thread id: a thread tab’s Change status › and the thread list’s row menu run it',
    webmcpLocal: true,
    title: "Change a thread's status",
    description:
      "Pins or unpins a thread, marks it done or not done, unread, snoozed for an hour or until tomorrow 9:00, or awake again (`threads.mark`), as the thread list's row menu and a thread tab's menu do. Run only when the user asked.",
    input: Schema.Struct({ threadId: ThreadId, mark: ThreadMark }),
    run: call => [call.m.ActedOnThread({ threadId: call.input.threadId, act: { _tag: 'Mark', mark: call.input.mark } })],
  }),
  action({
    name: 'thread.copy',
    affects: ['clipboard'],
    webmcpLocal: true,
    title: "Copy a thread's ID or link",
    description: 'Puts a thread\'s ID (`what: "id"`) or its link on this page (`"link"`) on the clipboard, as a thread tab\'s Copy › does.',
    input: Schema.Struct({ threadId: ThreadId, what: Schema.Literals(['id', 'link']) }),
    run: call => [call.m.ActedOnThread({ threadId: call.input.threadId, act: { _tag: 'Copy', what: call.input.what } })],
    // Linear's ⌘K Copy issue ID / Copy issue URL: about the focused thread, and only when asked for.
    palette: query => {
      if (query.threadId === '') return []
      const copyRow = (what: 'id' | 'link', label: string, keywords: string) => ({
        key: what,
        label,
        keywords,
        input: { threadId: query.threadId, what },
        onQuery: true,
        contextual: true,
      })
      return [
        copyRow('id', 'Copy thread ID', 'copy id identifier clipboard'),
        copyRow('link', 'Copy thread link', 'copy link url address share deep clipboard'),
      ]
    },
  }),
  action({
    name: 'thread.mention',
    affects: [WebPaths.composer],
    when: WebWhen.focused,
    paletteless: 'it needs a thread id: a thread tab’s Mention thread runs it, and the message box completes `@thread:`',
    webmcpLocal: true,
    title: 'Mention a thread in the message box',
    description:
      "Adds `@thread:<threadId>` to the end of the focused thread's message box, as a thread tab's Mention thread does; the agent reads that thread when the message is sent. Nothing is sent.",
    input: Schema.Struct({ threadId: ThreadId }),
    run: call => {
      const thread = currentThread(call.model)
      if (typeof thread === 'string') return thread
      const draft = thread.threadView.draft
      const gap = draft === '' || /\s$/u.test(draft) ? '' : ' '
      const value = `${draft}${gap}${Mentions.token({ kind: 'thread', target: call.input.threadId })} `
      return toThreadView(call, [ThreadViewMessage.UpdatedDraft({ value })])
    },
  }),
  action({
    name: 'history.back',
    affects: [WebPaths.place, WebPaths.tabs],
    webmcpLocal: true,
    title: 'Go back',
    description: 'Goes back to the thread or view the page showed before, as the browser Back does (DSH’s ← in the sidebar head).',
    input: noInput,
    run: call => [call.m.SteppedHistory({ delta: -1 })],
    palette: () => [{ label: 'Go back', icon: 'arrowLeft', keywords: 'back previous history navigate', input: empty, onQuery: true }],
  }),
  action({
    name: 'history.forward',
    affects: [WebPaths.place, WebPaths.tabs],
    webmcpLocal: true,
    title: 'Go forward',
    description: 'Goes forward again after Go back, as the browser Forward does (DSH’s → in the sidebar head).',
    input: noInput,
    run: call => [call.m.SteppedHistory({ delta: 1 })],
    palette: () => [{ label: 'Go forward', icon: 'arrowRight', keywords: 'forward next history navigate', input: empty, onQuery: true }],
  }),
  action({
    name: 'thread.next',
    affects: [WebPaths.place, WebPaths.tabs],
    webmcpLocal: true,
    title: 'Next thread',
    description:
      'Shows the thread below the current one in the thread list, in the order the list draws it (folded sections skipped), as Alt+↓ does; from the new-thread page it shows the first. At the end of the list nothing changes.',
    input: noInput,
    run: call => steppedThread(call, 1),
    palette: () => [{ label: 'Next thread', icon: 'arrowDown', keywords: 'next thread down list switch', input: empty, onQuery: true }],
  }),
  action({
    name: 'thread.previous',
    affects: [WebPaths.place, WebPaths.tabs],
    webmcpLocal: true,
    title: 'Previous thread',
    description:
      'Shows the thread above the current one in the thread list, as Alt+↑ does; from the new-thread page it shows the last. At the top of the list nothing changes.',
    input: noInput,
    run: call => steppedThread(call, -1),
    palette: () => [{ label: 'Previous thread', icon: 'arrowLeft', keywords: 'previous thread up list switch', input: empty, onQuery: true }],
  }),
  action({
    name: 'threads.search.focus',
    // The caret goes to the list's search: on a phone its Threads view comes to the front first.
    affects: ['layout.panels'],
    webmcpLocal: true,
    title: 'Search threads',
    description: 'Shows the thread list (on a phone, its Threads view) and puts the caret in its search, as / does.',
    input: noInput,
    run: call => {
      const shown = Object.values(call.model.panels.layout.panels).find(panel => panel.kind === threadListKind)
      if (shown !== undefined) return [call.m.GotPanelsMessage({ message: LayoutMessage.ActivatedTab({ panel: shown.id }) }), call.m.FocusedThreadSearch()]
      const kind = registry.kind(threadListKind)
      if (kind === undefined) return 'The thread list is off: turn on the threads plugin in Settings › Plugins.'
      const opened = openPanel(call, kind, {})
      return typeof opened === 'string' ? opened : [...opened, call.m.FocusedThreadSearch()]
    },
    palette: () => [{ label: 'Search threads', icon: 'search', keywords: 'find thread search filter list', input: empty, onQuery: true }],
  }),
  action({
    name: 'ui.locate',
    // A plugin's UI item outlined where it lives (the plugin panel's Show): it moves no list, only the page's outline.
    affects: ['outline'],
    paletteless: 'it needs a slot and an item: the plugin panel’s Contributions › Show runs it for each UI item a plugin adds',
    webmcpLocal: true,
    readOnly: true,
    title: "Show where a plugin's UI item lives",
    description:
      "Outlines a plugin's UI item where it is drawn, as the plugin panel's Contributions › Show does: `slot` the slot it fills (`statusbar.items`, `thread.header.actions`), `item` its id (plugins.anatomy lists both). Without `item`, or when the item is not drawn, the whole slot is outlined; a slot not on screen says what to open. The outline goes at the next press or key.",
    input: Schema.Struct({ slot: Schema.String.check(Schema.isNonEmpty()), item: Schema.optionalKey(Schema.String) }),
    run: call => [
      call.input.item === undefined ? call.m.LocatedUi({ slot: call.input.slot }) : call.m.LocatedUi({ slot: call.input.slot, item: call.input.item }),
    ],
  }),
  action({
    name: 'palette.open',
    affects: [WebPaths.overlays],
    paletteless: 'the palette is open already',
    webmcpLocal: true,
    title: 'Open the command palette',
    description: 'Opens the command palette (⌘K), with `query` typed into it when given.',
    input: Schema.Struct({ query: Schema.optionalKey(Schema.String) }),
    run: call => [call.m.OpenedPalette({ from: '' }), ...(call.input.query === undefined ? [] : [call.m.PaletteTyped({ value: call.input.query })])],
  }),
  action({
    name: 'palette.forobject',
    affects: [WebPaths.overlays],
    paletteless: 'it needs a row: Mod+. on a focused thread, run, backlog card or plugin row runs it, and ⌘K there lists its first actions',
    webmcpLocal: true,
    title: 'Open the actions of one row',
    description:
      'Opens the command palette on one object a list row stands for (Raycast’s action panel, Mod+. on the focused row): `kind` is a row kind a plugin declares (`thread`, `run`, `backlog-item`, `plugin`), `id` its id. The palette lists the exposed operations whose input takes that kind, with the id filled in; a pick opens the operation’s form, so a write still goes through its own form and confirmation.',
    input: Schema.Struct({ kind: Schema.String, id: Schema.String.check(Schema.isNonEmpty()), label: Schema.optionalKey(Schema.String) }),
    run: call => {
      const kinds = registry.rowKinds()
      if (!kinds.some(kind => kind.kind === call.input.kind))
        return kinds.length === 0
          ? `No plugin declares row kinds now: turn on Threads, Runs, Backlog or the plugin manager in Settings › Plugins.`
          : `No plugin declares the row kind ${call.input.kind}: use one of ${kinds.map(kind => kind.kind).join(', ')}, or turn on the plugin that owns it in Settings › Plugins.`
      return [call.m.OpenedObjectPalette({ object: { kind: call.input.kind, id: call.input.id, label: call.input.label ?? '' } })]
    },
  }),
  action({
    name: 'palette.tool',
    affects: [WebPaths.overlays],
    paletteless: 'the palette lists each exposed operation as its own row',
    title: "Open an operation's form in the palette",
    description:
      'Opens the palette on the generated form of one exposed operation, for the user to fill in and run. To run an operation yourself, call its own tool instead.',
    input: Schema.Struct({ operation: Schema.String }),
    run: call => [call.m.OpenedPalette({ from: '' }), call.m.PaletteRan({ action: { _tag: 'OpenTool', operation: call.input.operation } })],
  }),
  action({
    name: 'palette.capture',
    affects: ['kernel'],
    // The rows that create are the scope's own (`PaletteScope.capture`, a plugin's data): the palette offers no create
    // for a tab that declares none, and the backlog tab's rows send this verb with the input its declaration built.
    paletteless: "a scope's own create row runs it, with the operation its declaration names",
    title: 'Add to a plugin from the palette',
    description:
      "Runs the operation a palette scope's capture declares (`PaletteScope.capture`) on the typed text, and keeps the palette open to confirm what it made. A plugin's tab declares its own create row, so call that row's command with its `scope`, `operation` and `input`. Runs only when the user asked.",
    input: Schema.Struct({
      scope: Schema.String.check(Schema.isNonEmpty()),
      operation: Schema.String.check(Schema.isNonEmpty()),
      input: Schema.Record(Schema.String, Schema.Json),
    }),
    run: call => [call.m.PaletteRan({ action: { _tag: 'Capture', scope: call.input.scope, operation: call.input.operation, input: call.input.input } })],
  }),
  action({
    name: 'overlays.dismiss',
    affects: [WebPaths.overlays],
    when: snapshot => snapshot.overlays.length > 0,
    // ⌘K closes the palette while it is the open overlay (it comes before the ⌘K that opens it), Escape the palette (the
    // model seat's picker answers its own Escape).
    keys: [
      { keys: 'Mod+K', when: WebWhen.open(WebOverlays.palette) },
      { keys: 'Escape', when: WebWhen.open(WebOverlays.palette) },
    ],
    paletteless: 'Escape closes the palette',
    webmcpLocal: true,
    title: 'Close the palette or picker',
    description: 'Closes the open command palette or picker, as Escape does.',
    input: noInput,
    run: call => [call.m.DismissedOverlays()],
  }),
  action({
    name: 'menu.toggle',
    affects: [WebPaths.overlays],
    // Escape closes the phone drawer, which it reaches from the button that opened it.
    keys: [{ keys: 'Escape', when: WebWhen.open(WebOverlays.drawer) }],
    paletteless: 'the app menu is a phone drawer the palette sits over',
    webmcpLocal: true,
    title: 'Show or hide the app menu',
    description:
      'Opens or closes the app menu (Settings, theme, connection) on a phone-sized page; a wide page shows them at the foot of the left rail. The sidebars themselves are layout areas (layout actions toggleLeft / toggleRight).',
    input: noInput,
    run: call => [call.m.ToggledSidebar()],
  }),
  action({
    name: 'shortcuts.open',
    affects: [WebPaths.overlays],
    webmcpLocal: true,
    title: 'Keyboard shortcuts',
    description: 'Opens the keyboard shortcuts sheet, as ? does: every key the shell answers, grouped by where it applies, with a filter.',
    input: noInput,
    run: call => [call.m.GotShortcutsMessage({ message: ShortcutsMessage.Opened() })],
    palette: () => [{ label: 'Keyboard shortcuts', icon: 'key', keywords: 'keys help sheet bindings ?', input: empty }],
  }),
  action({
    name: 'connection.retry',
    // The reconnect bar's Retry now (or Reload once the transport gave up): it moves the connection, not the frame.
    affects: ['connection'],
    paletteless: 'the connection card has its own Retry now, and shows only while the page is not connected',
    webmcpLocal: true,
    title: 'Reconnect now',
    description:
      'While the page is reconnecting, dials the server at once instead of waiting out the delay, as the reconnect bar’s Retry now does; once the connection gave up, reloads the page, as its Reload does. Nothing is sent.',
    input: noInput,
    run: call => (call.model.status === 'connected' ? 'The page is connected: there is nothing to retry.' : [call.m.RetriedConnection()]),
  }),
  action({
    name: 'connection.later',
    affects: ['connection'],
    paletteless: 'the update card has its own ×, and shows only while a reload waits',
    webmcpLocal: true,
    title: 'Reload later',
    description: 'Hides the reload card, as its × does; the page keeps its build until the person reloads.',
    input: noInput,
    run: call => (call.model.updateReady ? [call.m.DismissedUpdate()] : 'No reload is waiting: there is nothing to put off.'),
  }),
  action({
    name: 'webmcp.hide',
    // The WebMCP strip's own controls: the frame lists the strip's `hidden` and `menu` rows while a tab is paired.
    affects: [WebPaths.items(WebItems.webmcp)],
    paletteless: 'the strip has its own Hide button, and a palette row would fold a row the person is already looking at',
    webmcpLocal: true,
    title: 'Hide the WebMCP strip',
    description: 'Folds the paired WebMCP strip into a chip: this tab stays paired, and page.webmcp.show brings the row back.',
    input: noInput,
    run: call => pairedOnly(call, call.m.WebMcpHid()),
  }),
  action({
    name: 'webmcp.show',
    affects: [WebPaths.items(WebItems.webmcp)],
    paletteless: 'the chip’s own Show the pairing button brings the row back',
    webmcpLocal: true,
    title: 'Show the WebMCP strip',
    description: 'Brings the paired WebMCP strip back from its chip, as the chip’s “Show the pairing” button does.',
    input: noInput,
    run: call => pairedOnly(call, call.m.WebMcpShown()),
  }),
  action({
    name: 'webmcp.menu',
    affects: [WebPaths.items(WebItems.webmcp)],
    paletteless: 'the chip opens and closes its own menu',
    webmcpLocal: true,
    title: 'Open or close the WebMCP chip’s menu',
    description:
      'Opens or closes the menu of the hidden WebMCP strip, as its chip does: Revoke and Show the pairing live there. The frame reads the menu as the `webmcp` row `menu`.',
    input: noInput,
    run: call => pairedOnly(call, call.m.WebMcpMenuToggled()),
  }),
  action({
    name: 'webmcp.autopair.off',
    affects: [WebPaths.items(WebItems.webmcp)],
    paletteless: 'the status bar icon’s menu has its own Turn off auto-pair',
    title: 'Turn off WebMCP auto-pair',
    description:
      "Ends this tab's WebMCP pairing and sets webmcp.autoPair to false, as the status bar icon's Turn off auto-pair does. Run only when the user asked.",
    input: noInput,
    run: call => pairedOnly(call, call.m.WebMcpAutoPairOff()),
  }),
  action({
    name: 'webmcp.end',
    affects: [WebPaths.items(WebItems.webmcp)],
    paletteless: 'Revoke is the strip’s own button, one press behind the chip',
    title: 'Revoke the WebMCP pairing',
    description:
      "Ends this tab's WebMCP pairing, as the strip's Revoke button does: the page stops being a driver's tool surface. Run only when the user asked.",
    input: noInput,
    run: call => pairedOnly(call, call.m.WebMcpPairEnded({ error: '' })),
  }),
  panelPlaceReset,
  ...islandActions(islands),
]

/** The page's own actions: a contributed command never takes one of their names. */
const ownActions: ReadonlyArray<ShellAction> = [...shellActions, panelOpenAction, panelActionAction]
const ownNames: ReadonlySet<string> = new Set(ownActions.map(each => each.name))

/**
 * Every action the page offers now: the list above, the panel opener, and the page commands the enabled plugins
 * contribute (`PageCommand` in `ui.contributions`, read from the registry each call, so a plugin turned on or off adds or
 * drops its commands without a reload). The palette lists them and the WebMCP bridge registers them, so both start here.
 */
export const pageActions = (): ReadonlyArray<ShellAction> => [
  ...ownActions,
  ...registry.pageCommands().flatMap(command => {
    const built = contributedOf(command)
    return built === undefined || ownNames.has(built.name) ? [] : [built]
  }),
]

/** What the actions' chunk hands the palette, the shell and the WebMCP glue: the actions as they stand when asked. */
export type PageActions = typeof pageActions
