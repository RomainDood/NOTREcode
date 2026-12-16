import { UiSchema } from '@effect/ui'
import { BadgeCounts } from './badge-cache.ts'
import { KnownKinds } from './kind-cache.ts'
import { PendingDialog } from '@notrecode/ui-control/dialog'
import { ThreadModelRoute } from '@notrecode/agent-loop/contracts'
import { LayoutMessage, LayoutModel } from '@notrecode/docklayout/ui/model'
import { Schema } from 'effect'
import { ThreadPanelRequest } from '../empty-actions.ts'
import { PaletteCommand } from '@notrecode/web-plugin/palette-command'
import { PaletteAction, PaletteState } from '../views/palette.ts'
import { RowObject } from '../views/row-object.ts'
import {
  ConfigMessage,
  EmptyModel,
  IslandHostMessage,
  OnboardingMessage,
  OnboardingModel,
  PageLook,
  SettingsDialogMessage,
  SettingsDialogModel,
  ShortcutsMessage,
  ShortcutsModel,
} from './chrome-parts.ts'
import { ContextColumnState } from './context-column-state.ts'
import { SettingsSectionsMessage, SettingsSectionsModel } from './settings-sections-part.ts'
import { ThemeMessage, ThemeModel } from './theme-part.ts'
import { ThreadPanelMessage, ThreadPanelModel } from '@notrecode/threads/web/thread-panel-part'
import { ThreadAct } from './thread-tab-act.ts'

/**
 * The Effect UI shell root's Model (`plans/30-effect-ui.md` §6): the same composed Model as `main.ts`'s Foldkit
 * `Shell`, because the page's commands (`shell-actions.ts`), the ui-control snapshot and the WebMCP glue read thread,
 * run, review, picker and palette state from it. Every stateful child is a part whose Model sits under its field.
 */

/**
 * One region's `web.regions` entry: the item ids it hides, the ids it draws first in that order, and the items offered
 * hidden (`SlotItem.hiddenByDefault`) that a person added.
 */
export const RegionPrefs = Schema.Struct({
  hidden: Schema.optionalKey(Schema.Array(Schema.String)),
  order: Schema.optionalKey(Schema.Array(Schema.String)),
  shown: Schema.optionalKey(Schema.Array(Schema.String)),
})
export type RegionPrefs = typeof RegionPrefs.Type

/** `web.regions`: what a person set per region, by its slot name. */
export const RegionLayout = Schema.Record(Schema.String, RegionPrefs)
export type RegionLayout = typeof RegionLayout.Type

const ThreadTitle = Schema.Struct({ threadId: Schema.String, title: Schema.String })

/**
 * One entry of the history list beside Back and Forward: the address bar of a place this page showed, and what to call
 * it (the thread's title, the panel's). The arrows walk the browser's own entries; this is what the list reads, written
 * as each entry is (`shell-subscriptions.ts`).
 */
const HistoryVisit = Schema.Struct({ search: Schema.String, label: Schema.String })

/** `settings-groups.ts`' `SettingsIndex` as a Schema: each plugin's settings, and the keys that differ from the defaults. */
const SettingsIndexSchema = Schema.Struct({
  plugins: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      title: Schema.String,
      description: Schema.String,
      settings: Schema.Array(Schema.Struct({ key: Schema.String, description: Schema.String })),
    }),
  ),
  modified: Schema.Array(Schema.String),
})

/** The agent and model a thread runs with, as the picker chose them. */
export const AgentChoice = Schema.Struct({
  id: Schema.String,
  model: Schema.String,
  effort: Schema.optionalKey(Schema.String),
  route: Schema.optionalKey(Schema.NullOr(ThreadModelRoute)),
  accountName: Schema.optionalKey(Schema.String),
  /** The agent profile picked in the composer's agent select, apart from the model; `''` is the default profile. */
  role: Schema.optionalKey(Schema.String),
})
export type AgentChoice = typeof AgentChoice.Type

export const ShellModel = Schema.Struct({
  status: Schema.String,
  /** The reconnect attempt waiting out its delay (the bar counts down to `at`), or null while connected or dialing. */
  nextAttempt: Schema.NullOr(Schema.Struct({ attempt: Schema.Number, at: Schema.Number })),
  /** The clock the reconnect countdown reads, moved once a second while an attempt waits. */
  connectionNow: Schema.Number,
  /** The drop has lasted long enough to say so: a blip under two seconds draws nothing, and its return no "Back online". */
  offlineShown: Schema.Boolean,
  /** The connection came back after a drop the page showed: the card says so for a moment, then fades. */
  reconnected: Schema.Boolean,
  /** A newer build is served whose shell this page cannot swap in place (`build-skew.ts`): the bar offers the reload. */
  updateReady: Schema.Boolean,
  /** The connection dropped and came back since this page booted: a build offered after that came from a restarted server. */
  restarted: Schema.Boolean,
  /**
   * The view just removed from a rail's strip: a toast offers Undo for a few seconds (a mis-click one pixel off its icon).
   * `last`: the side it was the last view of, which folded away with it; `null` while that side keeps a view.
   */
  railUndo: Schema.NullOr(Schema.Struct({ panel: Schema.String, title: Schema.String, last: Schema.NullOr(Schema.Literals(['left', 'right'])) })),
  /**
   * Who the focused thread panel follows (M2, owner round 40), with the colour of their avatar the frame wears (`null`
   * until a profile names one). Any own input ends it. Transient: never in the URL.
   * `folded`: the tag is tucked into the status bar's chip; the page still follows.
   */
  follow: Schema.NullOr(Schema.Struct({ participant: Schema.String, name: Schema.String, color: Schema.NullOr(Schema.String), folded: Schema.Boolean })),
  webmcpRequested: Schema.Boolean,
  /**
   * Pairing on load (`webmcp.autoPair`): `unchecked` until the page asked `webmcp.page`, `pairing` while the current
   * request is that automatic one, `checked` once declined, revoked or paired by a click (no re-pair this page load),
   * `off` while the person's Turn off auto-pair writes `webmcp.autoPair: false`.
   */
  webmcpAuto: Schema.Literals(['unchecked', 'pairing', 'checked', 'off']),
  /** The tab's pairing, with the moment the server ends it (epoch ms), which the strip counts down to. */
  webmcpPairing: Schema.NullOr(Schema.Struct({ id: Schema.String, origin: Schema.String, participant: Schema.String })),
  webmcpError: Schema.String,
  /** The person folded the WebMCP strip into its chip: the pairing continues, the row is out of the way. */
  webmcpHidden: Schema.Boolean,
  /** The hidden strip's menu, which is where Revoke lives. */
  webmcpMenuOpen: Schema.Boolean,
  /** The app menu drawer on a phone. */
  sidebarOpen: Schema.Boolean,
  settingsTab: Schema.String,
  /** `web.regions`: the region items a person hid or moved first, by region. */
  regionLayout: RegionLayout,
  /** The status bar's items menu is open (`page.status.menu`). */
  statusMenu: Schema.Boolean,
  /** The thread's context column on this device: shown or folded, and its folded cards (`page.context.toggle`, `page.context.fold`). */
  contextColumn: ContextColumnState,
  /** The person's names for panel kinds (`web.panelNames`), which the registry draws everywhere a kind is named. */
  panelNames: Schema.Record(Schema.String, Schema.String),
  /** Where Settings opens (`web.settingsOpensIn`): a tab (the default) or the dialog over the page. */
  settingsOpensIn: Schema.Literals(['tab', 'overlay']),
  /** The boot address names a Settings section: it opens once `web.settingsOpensIn` says where, not before. */
  settingsRestoring: Schema.Boolean,
  /** Every plugin's settings and which differ from the defaults, read while Settings shows: what its search reads. */
  settingsIndex: SettingsIndexSchema,
  /** The agent and model each thread runs with, chosen in the picker; absent means the installation default. */
  agentChoices: Schema.Record(Schema.String, AgentChoice),
  /** What a new-thread page starts on (`new-thread-model.ts`): the model this browser picked last, in any thread; `null`: none. */
  newThreadModel: Schema.NullOr(AgentChoice),
  palette: PaletteState,
  /** The id of the control the palette was opened from: Cancel and Escape give it the focus back while it is mounted. */
  paletteFocus: Schema.String,
  /** The kernel write a palette row asked for; a subscription runs it once and reports back. */
  paletteRequest: Schema.NullOr(PaletteAction),
  /**
   * The action whose row the palette's highlight is previewing (`ShellAction.preview`, the theme quick pick), `''` for
   * none: closing the palette that way puts the page back.
   */
  palettePreview: Schema.String,
  /** The command a palette row or a key named before the actions' chunk arrived; the update runs it once the chunk is here. */
  pageRun: Schema.NullOr(PaletteCommand),
  installationRoute: Schema.NullOr(ThreadModelRoute),
  /** The `thread.composer.popover` item open above the focused composer card (`page.composer.popover`); `''`: none. */
  composerPopover: Schema.String,
  /** The composer card whose model seat has its picker open (`composerSeat.open`); `''`: none. */
  seatPopover: Schema.String,
  /** The thread the panels should show, asked for by the update; a subscription hands it to the layout once. */
  threadPanelRequest: Schema.NullOr(ThreadPanelRequest),
  /** The thread each thread tab showed when the live panels were last matched to the layout, by panel id. */
  threadSync: Schema.Record(Schema.String, Schema.String),
  /** The thread tab the shell's chrome (picker, palette, page title) acts on: the focused one, else the last focused. */
  currentPanel: Schema.String,
  /** The thread tab this device used last (stored): a reload with another kind of tab focused acts on it. */
  lastThreadPanel: Schema.String,
  /** A run the next panel showing that thread follows (a handoff's), by thread id. */
  runFollow: Schema.Record(Schema.String, Schema.String),
  /**
   * The address the page last followed (its boot URL, then each Back, Forward or pasted link): while the address bar
   * names another one, the browser stepped again and the page has not caught up, so its place is not written back.
   */
  followedUrl: Schema.String,
  /**
   * The places this page walked, newest first: what the chevron beside Back and Forward lists, in visit order. Every row
   * is one address bar entry the arrows step through, so a pick goes back to where the page was, not to a guess.
   */
  history: Schema.Array(HistoryVisit),
  /** The history list hangs open from that chevron while this is true. */
  historyMenu: Schema.Boolean,
  installable: Schema.Boolean,
  /** The enabled plugins (`plugins.list`, read again with every generation): a plugin's launcher shows only while it is on. */
  enabledPlugins: Schema.Array(Schema.String),
  /** Rail panels this device was already offered: a closed one is not put back. */
  railOffered: Schema.Array(Schema.String),
  /** The layout revision holding the tabs just offered: storage records the offer once its save lands, not before. */
  railOfferSave: Schema.NullOr(Schema.Int),
  /**
   * How many things wait in each panel kind that declares a badge (`PanelKind.badge`), by kind id, with its tone: its
   * pill. Starts from the counts this device last saw (`badge-cache.ts`), so the first paint draws them in place.
   */
  badges: BadgeCounts,
  /**
   * The panel kinds' titles and icons as this device last saw them registered (`kind-cache.ts`): a restored tab wears
   * them until the plugins' UI registered, never its raw kind id.
   */
  knownKinds: KnownKinds,
  /**
   * Whether `plugins.list` has answered: until it has, `enabledPlugins` is empty because nothing is known, not because
   * nothing is on. The launchers a menu draws from it arrive a moment after the page connects, so anything reading the
   * shell's controls (a person's eye, a script) can tell a settled menu from one still filling.
   */
  pluginsLoaded: Schema.Boolean,
  settingsExpanded: Schema.Boolean,
  /**
   * Settings opened once in this page: its dialog frame mounts on the first open and stays after it closes, so the
   * frame's focus trap hands the focus back to the control that opened it. Before that the frame is not in the page at
   * all: it is a lazy child, and its chunk loads with the first open (`test/bundle-budget.test.ts`).
   */
  settingsShown: Schema.Boolean,
  /** The question the page dialog asks now (`page-dialog.ts`), or `null`: what the snapshot lists as overlay `dialog`. */
  dialog: Schema.NullOr(PendingDialog),
  /**
   * The last question the page dialog drew: kept after it settles so the frame closes with its words in it and hands
   * the focus back to what opened it. `null` until the page asks its first question (the frame is a lazy chunk).
   */
  dialogDrawn: Schema.NullOr(PendingDialog),
  /**
   * Settings' first open is on its way: the frame mounts closed and the open follows once its chunk is in the page. The
   * place it names is already Settings, so a URL write meanwhile keeps the section instead of dropping it.
   */
  settingsOpening: Schema.Boolean,
  /** The threads whose tabs should close (they were archived): a subscription hands them to the update once. */
  closedThreads: Schema.Array(Schema.String),
  /** The titles the shell names threads by (`threads.list`, kept current with `threads.watch`). */
  threadTitles: Schema.Array(ThreadTitle),
  /** The thread ids in the order the thread list draws them (`@notrecode/web-plugin/thread-order`): what Alt+↑/↓ walk. */
  threadOrder: Schema.Array(Schema.String),
  /** The thread pins the list knows, by thread id: an open thread tab keeps the same pin (one pin concept). */
  threadPins: Schema.Record(Schema.String, Schema.Boolean),
  /** Every thread tab's live panel, keyed by the layout's panel id. */
  threads: Schema.Record(Schema.String, ThreadPanelModel),
  threadList: EmptyModel,
  config: EmptyModel,
  settings: SettingsDialogModel,
  onboarding: OnboardingModel,
  shortcuts: ShortcutsModel,
  theme: ThemeModel,
  look: PageLook,
  accounts: EmptyModel,
  harnesses: EmptyModel,
  panels: LayoutModel,
  /** The tab menu's open submenu (`status`, `copy`, `layout`), `''` for none: the menu itself is the layout's `tab:<panel>`. */
  tabSubmenu: Schema.String,
  /** A thread tab whose title is edited in place (its menu's Edit title), and the text typed so far. */
  tabTitle: Schema.NullOr(Schema.Struct({ panel: Schema.String, value: Schema.String })),
  islandHost: EmptyModel,
  settingsSections: SettingsSectionsModel,
})
export type ShellModel = typeof ShellModel.Type

/** The same tags and fields as `main.ts`'s `Shell.Message`: `shell-actions.ts` builds them by name. */
export const ShellMessage = UiSchema.TaggedEnum({
  /** The page dialog opened or settled: `dialog` is what it shows now. */
  DialogChanged: { dialog: Schema.NullOr(PendingDialog) },
  /** An answer to the open dialog; `by` is who answered, set by the command or the click, never by the request. */
  AnsweredDialog: { id: Schema.String, choice: Schema.String, by: Schema.Literals(['human', 'agent']) },
  /** The host took the answer, or said why not (the dialog closed meanwhile). */
  DialogAnswered: { error: Schema.String },
  ReceivedStatus: { status: Schema.String },
  ReceivedNextAttempt: { next: Schema.NullOr(Schema.Struct({ attempt: Schema.Number, at: Schema.Number })) },
  ConnectionTicked: { now: Schema.Number },
  /** The reconnect bar's Retry now (`page.connection.retry`): dial at once instead of waiting out the delay. */
  RetriedConnection: {},
  /** A newer build needs a reload (`build-skew.ts`): the connection bar offers it, and its button reloads. */
  ReceivedUpdate: {},
  /** The "Back online" moment ended: the card goes away. */
  SettledReconnect: {},
  /** The drop outlasted its grace: the card shows it. */
  OfflineLasted: {},
  /** The update card's Later (`page.connection.later`): the reload waits for the person. */
  DismissedUpdate: {},
  /** The rail toast's Undo: the hidden view comes back (`page.rail.hide { hidden: false }`). */
  UndidRailHide: {},
  /** The rail toast's moment for `panel` ended. */
  SettledRailUndo: { panel: Schema.String },
  /** `page.presence.follow`: the focused thread panel starts tracking where `participant` is; `color` is their avatar's. */
  Followed: { participant: Schema.String, name: Schema.String, color: Schema.optionalKey(Schema.String) },
  /** `page.presence.unfollow`, the frame's Stop, Escape, or a second press on the followed avatar. */
  Unfollowed: {},
  /** The frame's minimize control: the tag folds into the status bar's chip, and the follow goes on. */
  FoldedFollow: {},
  /** The status bar's chip: the follow's tag comes back where this browser left it. */
  RestoredFollow: {},
  /** The followed participant moved (`presence.whereabouts`): its thread, if the follower can read one, and its anchor. */
  FollowMoved: { thread: Schema.NullOr(Schema.String), panel: Schema.NullOr(Schema.String), anchor: Schema.NullOr(Schema.String) },
  /** The followed agent called a tool (owner round 40 council): its row opens in the focused tab and scrolls into view. */
  FollowToolShown: { callId: Schema.String },
  /** The followed person replays the thread: their playhead, for the focused tab's replay. */
  FollowReplayed: { participant: Schema.String, name: Schema.String, at: Schema.String },
  /** An own key, wheel or press while following: it stops, and the bar offers Resume (Figma's observation mode). */
  InterruptedFollow: {},
  WebMcpPairRequested: {},
  /** `webmcp.page` answered for this tab: pair it now (`webmcp.autoPair`), folded into its chip (`webmcp.strip`) or not. */
  WebMcpAutoChecked: { pair: Schema.Boolean, folded: Schema.Boolean },
  WebMcpPaired: { id: Schema.String, origin: Schema.String, participant: Schema.String },
  /** The person turned auto-pair off from the status bar icon's menu: the pairing ends and the setting is written. */
  WebMcpAutoPairOff: {},
  /** `webmcp.autoPair: false` was written, or `error` says why it was not. */
  WebMcpAutoPairSaved: { error: Schema.String },
  /** The strip's own controls: they move shell state so a page command, a click and a driver reach the same update. */
  WebMcpHid: {},
  WebMcpShown: {},
  WebMcpMenuToggled: {},
  WebMcpPairEnded: { error: Schema.String },
  ToggledSidebar: {},
  ClosedSidebar: {},
  OpenedSettings: {},
  ReceivedSettingsPlacement: { opensIn: Schema.Literals(['tab', 'overlay']) },
  ReceivedRegionLayout: { layout: RegionLayout },
  /** `page.status.move`: a status bar item goes before another one (`''`: last), as a drag between them does. */
  MovedStatusItem: { item: Schema.String, before: Schema.String },
  /** `page.status.hide`: a status bar item leaves the bar, or comes back (one offered hidden is added). */
  HidStatusItem: { item: Schema.String, hidden: Schema.Boolean },
  /** `page.status.menu`: the status bar's items menu opens or closes. */
  ToggledStatusMenu: { open: Schema.Boolean },
  /** `page.context.toggle`: the context column is shown or folded on this device. */
  ToggledContextColumn: { open: Schema.Boolean },
  /** `page.context.fold`: one card of the context column folds to its one line, or opens. */
  FoldedContextCard: { card: Schema.String, folded: Schema.Boolean },
  /** `page.context.width`: the context column's edge was dragged (`null`: back to its default width). */
  ResizedContextColumn: { width: Schema.NullOr(Schema.Number) },
  /** An entry of that menu: the page command it stands for, run as a palette row runs one. */
  RanStatusMenu: { command: PaletteCommand },
  ReceivedPanelNames: { names: Schema.Record(Schema.String, Schema.String) },
  /** `page.panel.rename`: the person's name for a panel kind; `''` gives back the plugin's. */
  RenamedPanel: { kind: Schema.String, title: Schema.String },
  ReceivedSettingsIndex: { index: SettingsIndexSchema },
  /** Settings leaves its dialog and becomes a panel (a tab that splits, moves and docks). */
  OpenedSettingsTab: {},
  ToggledSettingsSize: {},
  /** Close the tab showing the thread a subscription names (the archived one). */
  ClosedThreadTabs: { threads: Schema.Array(Schema.String) },
  /** The composer card whose model seat (a plugin's `thread.composer.end` item) has its picker open; `''`: none. */
  ChangedSeatPopover: { anchor: Schema.String },
  /** `page.composer.popover`: the composer popover item to hang above the focused card; `''` closes it. */
  OpenedComposerPopover: { item: Schema.String },
  /**
   * `page.picker.applied`: the models picker kept a pick (it wrote the thread's route first, a new thread takes it with
   * its first message); the thread's composer runs with it.
   */
  PickerApplied: {
    agent: Schema.String,
    model: Schema.String,
    account: Schema.String,
    accountName: Schema.String,
    effort: Schema.String,
  },
  PickerSaved: {},
  InstallationRouteSaved: {},
  ReceivedInstallationRoute: { route: Schema.NullOr(ThreadModelRoute) },
  /** `page.picker.agent`: the agent profile the focused thread runs from its next turn; its model route stays as picked. */
  PickerAgent: { agent: Schema.String },
  /** `from` is the control that opened it (`''` when a command did): where Cancel puts the focus back. */
  OpenedPalette: { from: Schema.String },
  /** `page.palette.forobject`: the palette on one row's actions alone. */
  OpenedObjectPalette: { object: RowObject },
  /** Back (-1) or Forward (1) through the page's own history: the threads and views it showed (DSH's ← →). */
  SteppedHistory: { delta: Schema.Number },
  /**
   * The page landed on a place and the address bar took it as an entry (`shell-subscriptions.ts`): it joins the history
   * list. An unnamed place (the new-thread page before anything is open) is no location and is not listed.
   */
  VisitedPlace: { thread: Schema.String, panel: Schema.String, view: Schema.String, settings: Schema.String, search: Schema.String },
  /** The chevron beside Back and Forward opens the history list, or closes it. */
  ToggledHistoryMenu: { open: Schema.Boolean },
  /** A row of that list: the page goes back to the place it names, as a link to it would. */
  PickedVisit: { search: Schema.String },
  ClosedPalette: {},
  /** ⌘K or Escape (`keys`): `from` is the focused control, so a palette ⌘K opened returns the focus to it on close. */
  /** `row`: the list row the focus was on, when a plugin's `RowKind` names it (⌘K and Mod+. open on its actions). */
  PressedShortcut: { keys: Schema.String, from: Schema.String, row: Schema.optionalKey(RowObject) },
  DismissedOverlays: {},
  PaletteTyped: { value: Schema.String },
  PaletteRan: { action: PaletteAction },
  /** Text for the message box of the thread tab the chrome acts on once what was asked before is shown (New thread's draft). */
  WroteDraft: { text: Schema.String },
  /** A palette row: the controller command it names (`ui-control/commands.ts`). */
  PaletteCommandRan: { command: PaletteCommand },
  /**
   * The palette's highlight moved onto a row that shows what it would run, or off it (`ends`): the action's `preview`
   * paints it without saving (the theme quick pick, as VS Code's is).
   */
  PalettePreviewed: { command: PaletteCommand, ends: Schema.Boolean },
  /** A control bound to a page command (the rail foot's buttons, a plugin's command item): it runs as a row's does. */
  PressedCommand: { command: PaletteCommand },
  PaletteAnswered: { state: Schema.String },
  PaletteFailed: { message: Schema.String },
  LoadedShellActions: {},
  FinishedPageRun: { error: Schema.String },
  MovedFocus: {},
  /** The browser landed on another URL (Back, Forward, a pasted link, a reload): its search. */
  ChangedUrl: { search: Schema.String },
  /** A link the page was asked to open: an internal one is a URL the page follows. */
  RequestedUrl: { external: Schema.Boolean, search: Schema.String },
  RequestedThreadPanel: { request: ThreadPanelRequest },
  SyncedThreadPanels: {},
  ReceivedThreadTitles: { threads: Schema.Array(ThreadTitle) },
  ReceivedThreadOrder: { threads: Schema.Array(Schema.String) },
  /** The thread list's loaded rows' pins: the open thread tabs follow them. */
  ReceivedThreadPins: { pins: Schema.Record(Schema.String, Schema.Boolean) },
  /** `page.threads.search.focus` opened the thread list: the caret goes to its search once the list is drawn. */
  FocusedThreadSearch: {},
  /** `page.thread.find` found a page's own search field (Settings, a plugin page): the caret goes there instead. */
  FocusedPageSearch: { selector: Schema.String },
  /** `page.ui.locate`: a plugin's UI item (`item` of `slot`) is outlined where it lives (`locate-ui.ts`). */
  LocatedUi: { slot: Schema.String, item: Schema.optionalKey(Schema.String) },
  LoadedPluginUi: { entries: Schema.Int, enabled: Schema.Array(Schema.String) },
  /** A panel kind's badge query answered: how many things wait in that view now. */
  ReceivedBadge: { kind: Schema.String, count: Schema.Int, tone: Schema.Literals(['accent', 'danger']) },
  ChangedInstall: { event: Schema.Literals(['available', 'installed']) },
  PressedInstall: {},
  AnsweredInstall: { outcome: Schema.String },
  GotThreadsMessage: { key: Schema.String, message: ThreadPanelMessage },
  /** A thread left the list (archived, here or anywhere): its tabs close, since they would only offer dead actions. */
  ThreadLeftList: { threadId: Schema.String },
  GotConfigMessage: { message: ConfigMessage },
  GotSettingsMessage: { message: SettingsDialogMessage },
  GotOnboardingMessage: { message: OnboardingMessage },
  GotShortcutsMessage: { message: ShortcutsMessage },
  GotThemeMessage: { message: ThemeMessage },
  GotPanelsMessage: { message: LayoutMessage },
  /** An entry of a tab's menu (`shell/tab-menu-view.ts`): the page command it stands for, run as a palette row runs one. */
  RanTabMenu: { panel: Schema.String, command: PaletteCommand },
  ToggledTabSubmenu: { submenu: Schema.String },
  /** The tab menu closed without a pick (Escape, a press outside): the caret goes back to its tab. */
  ClosedTabMenu: { panel: Schema.String },
  /** Edit title: the tab's title becomes a field; Enter (or leaving it) renames the thread, Escape leaves it as it was. */
  BeganTabTitle: { panel: Schema.String },
  TypedTabTitle: { value: Schema.String },
  CommittedTabTitle: {},
  CancelledTabTitle: {},
  /** A thread tab's Edit title, Change status › or Copy ›, from `page.thread.rename`, `.mark` or `.copy`. */
  ActedOnThread: { threadId: Schema.String, act: ThreadAct },
  GotIslandHostMessage: { message: IslandHostMessage },
  GotSettingsSectionsMessage: { message: SettingsSectionsMessage },
})
export type ShellMessage = typeof ShellMessage.Type
export type ShellMessages = typeof ShellMessage
