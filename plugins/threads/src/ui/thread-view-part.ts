import { Command, Component, Mount, Subscription, UiSchema } from '@effect/ui'
import { type Html, HtmlFiles } from '@effect/ui/html'
import { AgentEvent, agentEventsOperation, agentReads, type AccountRow, type AgentRow, ThreadModelRoute } from '@notrecode/web-plugin/agent-reads'
import { runsList, runsWatch, RunStates } from '@notrecode/runs/contracts'
import {
  Message as ThreadMessageSchema,
  type Message as ThreadMessage,
  MessagesEvent,
  messagesList,
  messagesSend,
  messagesWatch,
  threadsCreate,
  threadsReplay,
  threadsWatch,
  ThreadTitles,
} from '@notrecode/threads/contracts'
import { type ThreadFacts, threadsFacts } from '../facts-contracts.ts'
import { loadChunk } from '@notrecode/web-plugin/chunk-load'
import { changeSignals } from '@notrecode/web-plugin/change-signals'
import { CopiedFile, CopiedMessage } from '@notrecode/web-plugin/clipboard'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { Clock, Duration, Effect, Layer, Match, Option, Queue, Record, Schema, Stream, type Types } from 'effect'
import { classes, inlineError } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { describeError, explainError } from '@notrecode/web-plugin/errors'
import { Format } from '@notrecode/web-plugin/format'
import { scopedId } from '@notrecode/web-plugin/id-scope'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Intent } from '@notrecode/web-plugin/client'
import { HostCall } from '@notrecode/web-plugin/host-call'
import { FleetLink, fleetLink } from '@notrecode/web-plugin/fleet-link'
import { ThreadRow } from '@notrecode/threads/thread-row'
import { ThreadAccess, ThreadRights } from '@notrecode/threads/web/thread-rights'
import { pageRegistry } from '@notrecode/web-plugin/page-registry'
import { ToolViews } from '@notrecode/runtime-contracts/tool-view'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { directStreams, makeKeptStreams } from '@notrecode/web-plugin/kept-streams'
import {
  CallGroups,
  type Item,
  type SteerStatus,
  type TimelineInput,
  timelineItems,
  timelinePage,
  TimelineRead,
  windowItems,
  type ToolRow,
} from '@notrecode/threads/timeline'
import type { MarkOwner } from '@notrecode/web-plugin/find-marks'
import { FindInThread, FindKind, FindMatch } from '@notrecode/threads/find-in-thread'
import { Attachments, maxPending, Pending, PickedFile } from '@notrecode/threads/web/attachments'
import type { ComposerEvents } from '@notrecode/threads/web/composer-component'
import type { ComposerTrayEvents } from '@notrecode/threads/web/composer-tray-component'
import { composerChannels, sameComposerFactsBesidesDraft } from '@notrecode/threads/web/composer-facts'
import { composerAnswers } from '@notrecode/web-plugin/composer-answers'
import { composerFieldIn } from '@notrecode/threads/web/composer-field'
import { DraftCaret, DraftSelection, ImageDraft } from '@notrecode/threads/web/image-draft'
import { ComposerRecall, PromptRecall, RecallStep } from '@notrecode/threads/web/composer-recall'
import { Drafts } from '@notrecode/threads/web/draft-store'
import { readStart, writeStart } from '@notrecode/threads/web/start-memory'
import { AddMachineDraft, emptyMachineDraft } from '@notrecode/web-plugin/add-machine-draft'
import { CloneDraft, emptyCloneDraft } from '@notrecode/threads/web/clone-draft'
import { folderPicker } from '@notrecode/web-plugin/folder-picker'
import { RecentThread, remember } from '@notrecode/threads/web/recent-threads'
import type { TimelineEvents } from '@notrecode/threads/web/timeline-component'
import { type TimelineFacts, timelineChannels } from '@notrecode/threads/web/timeline-facts'
import { pageSettings } from '@notrecode/web-plugin/page-settings'
import { pageUrl } from '@notrecode/web-plugin/page-url'
import { replayPageSize, ThreadReplayEvent, ThreadReplays, ThreadReplayState } from '@notrecode/threads/web/thread-replay'
import { onServerMachine } from '@notrecode/web-plugin/viewer'

/** The setting a thread's model route lives in (the models picker writes it with `models.route.set`). */
const routeSetting = 'agent-loop.modelRoute'

/** Loaded with the first panel that draws it, as the islands were: the page's entry carries none of them. */
const Composer = Component.lazy('Composer', () => import('@notrecode/threads/web/composer-component').then(module => module.Composer))
const ComposerTray = Component.lazy('ComposerTray', () => import('@notrecode/threads/web/composer-tray-component').then(module => module.ComposerTray))
const ImageGallery = Component.lazy('ImageGallery', () => import('@notrecode/threads/web/image-gallery-component').then(module => module.ImageGallery))
const Timeline = Component.lazy('Timeline', () => import('@notrecode/threads/web/timeline-component').then(module => module.Timeline))
const SettingsFix = Component.lazy('SettingsFix', () => import('@notrecode/threads/web/settings-fix-component').then(module => module.SettingsFix))
const SteerGuard = Component.lazy('SteerGuard', () => import('@notrecode/threads/web/steer-guard-component').then(module => module.SteerGuard))

const ImageMenu = Component.lazy('ImageMenu', () => import('@notrecode/threads/web/image-menu-component').then(module => module.ImageMenu))

/**
 * The thread view as a part of the Effect UI shell (`plans/30-effect-ui.md` §6): the thread's messages, the
 * live step, the draft, the files, the run, the steering notes, the authors' names and the thumbnails, with
 * `messages.watch` (resumed by the transport) and live `agent.events`. The page's composer commands and the ui-control
 * snapshot read this Model; the timeline and the composer are `timeline-component.ts` and `composer-component.ts`.
 */

/** A thread started in its own workspace or on another machine (`thread-start.ts`): its own chunk, on first use. */
const startChunk = loadChunk(() => import('@notrecode/threads/web/thread-start'))
/** Settings' contract is a chunk of its own (bundle-budget.test.ts): an open thread's route read fetches it. */
/** File reading and thumbnails load with their own chunk on first use. */
const attachmentIo = loadChunk(() => import('@notrecode/threads/web/attachment-io'))

/** Putting back the files a copied message carried loads with its own chunk, fetched by the first paste of one. */
const pasteRestore = loadChunk(() => import('@notrecode/threads/web/paste-restore'))

/** An image menu's Copy, Download and Show in Finder: their own chunk, fetched with the first pick. */
const imageActions = loadChunk(() => import('@notrecode/threads/web/image-actions'))

/** What an image's right-click menu runs (`page.thread.image.copy|download|reveal`). */
const ImageAction = Schema.Literals(['copy', 'download', 'reveal'])

/**
 * Show in Finder opens a window on the server's screen: offered only while this page is served by this machine (a
 * loopback address), and for a stored file (`artifact:`); `artifacts.reveal` refuses every other caller anyway.
 */
const onThisMachine = onServerMachine(globalThis.location?.hostname ?? '')
const revealable = (uri: string) => onThisMachine && uri.startsWith('artifact:')

/** What a message names (`inline-refs.ts`): read with the first gallery opened, so the page's entry carries none of it. */
const inlineRefs = loadChunk(() => import('@notrecode/web-plugin/inline-refs'))

const NamedImage = Schema.Struct({ uri: Schema.String, name: Schema.String })

/** A picked effort the agent loop accepts; anything else (the provider's default, `''`) sends none. */
const decodeEffort = Schema.decodeUnknownOption(Schema.Literals(['low', 'medium', 'high']))

const LiveToolStatus = Schema.Literals(['running', 'approval', 'done', 'failed'])

/** A CLI subagent's work as the thread it is mirrored into shows it: at work since `since`, or failed. */
const MirroredWork = Schema.Struct({ state: Schema.Literals(['working', 'failed']), since: Schema.Number })
type MirroredWork = typeof MirroredWork.Type

/**
 * A thread that mirrors a CLI subagent has no turn of its own: `threads.facts` names its parent and the subagent's state
 * and start. A turn of the thread's own (a reply started one) is what the view follows instead.
 */
export class MirroredWorks {
  static readonly of = (facts: ThreadFacts | undefined): MirroredWork | null => {
    if (facts === undefined || facts.parent === null || facts.startedAt === null) return null
    if (facts.state === 'working') return { state: 'working', since: facts.startedAt }
    if (facts.state === 'failed') return { state: 'failed', since: facts.startedAt }
    return null
  }

  /** Since when the subagent works, while the thread runs no turn of its own; undefined otherwise. */
  static readonly workingSince = (model: { readonly runId: string; readonly busy: boolean; readonly mirrored: MirroredWork | null }): number | undefined =>
    model.runId !== '' || model.busy || model.mirrored?.state !== 'working' ? undefined : model.mirrored.since
}

const SteerMode = Schema.Literals(['next-step', 'now'])
const SteerEntry = Schema.Struct({ state: Schema.Literals(['queued', 'delivered', 'applied']), mode: SteerMode })

/** The revision of the shared composer draft a send claims (`drafts.claim`), so two presses of it post one message. */
const DraftClaim = Schema.Struct({ draftId: Schema.String, seq: Schema.Number, text: Schema.String })

/** Another person's input since this page last sent: a message they posted, or an edit of the shared draft. */
const OthersInput = Schema.Struct({ participant: Schema.String, kind: Schema.Literals(['sent', 'edited']), at: Schema.Number })

const LiveStep = Schema.Struct({
  runId: Schema.String,
  step: Schema.Number,
  text: Schema.String,
  reasoning: Schema.String,
  calls: Schema.Array(Schema.Struct({ callId: Schema.String, operationId: Schema.String, input: Schema.Json })),
})
type LiveStep = typeof LiveStep.Type

/**
 * The fields of a `participants.resolve` profile the timeline draws: the author's name, kind, initials and color, and
 * the id behind a generated name (`Guest 2`) when the viewer is the owner.
 */
const AuthorProfile = Schema.Struct({
  name: Schema.String,
  kind: Schema.Literals(['human', 'agent', 'device', 'peer', 'service']),
  initials: Schema.String,
  color: Schema.Literals(['cobalt', 'green', 'ink']),
  handle: Schema.optionalKey(Schema.NullOr(Schema.String)),
})

/**
 * The message authors on screen, by participant id (`participants.resolve`, at most 200 ids per call). A thread with
 * another person in it names them: an invitation guest is `guest:<invite>:<n>` in the transport and `Bea` (or
 * `Guest 2`) here.
 */
const Names = Schema.Record(Schema.String, AuthorProfile)
const ResolvedProfiles = Schema.Struct({ profiles: Schema.Array(Schema.Struct({ participant: Schema.String, ...AuthorProfile.fields })) })
const decodeProfiles = Schema.decodeUnknownOption(ResolvedProfiles)

const StartMode = Schema.Literals(['folder', 'workspace'])
const StartVcs = Schema.NullOr(Schema.Literals(['jj', 'git', 'multi']))

/**
 * Where the new thread works (the start bar beside the folder chip): in the folder or a new workspace from `base`, on
 * this machine (`host: ''`) or a paired server. `vcs` is what the folder's options said; `null` runs in the folder only.
 */
const Start = Schema.Struct({ mode: StartMode, base: Schema.String, host: Schema.String, vcs: StartVcs })

/** The workspace a new thread starts in: made on its first send, before its first turn runs. */
const WorkspaceSetup = Schema.Struct({ project: Schema.String, base: Schema.String })

/**
 * The add flow open over the new-thread page (owner round 21): Clone a repository… into `parent` from `source`, or Add a
 * machine…. `null` while none is.
 */
const AddFlow = Schema.Struct({ flow: Schema.Literals(['clone', 'machine']), source: Schema.String, parent: Schema.String })

/** A thread that started on a paired server: the link that opens it there, signed in. */
const Elsewhere = Schema.Struct({ host: Schema.String, threadId: Schema.String, link: Schema.String })

/**
 * Find in thread's state: the bar's fields, and the matches over the whole thread once its older pages are read. `index`
 * names the current match (newest-first stepping, `find-in-thread.ts`); `opens` bumps so the field focuses again.
 */
const FindState = Schema.Struct({
  open: Schema.Boolean,
  query: Schema.String,
  /** What the bar searches: the person's messages, the agent's, the tool calls and their output (the segmented control). */
  kinds: Schema.Array(FindKind),
  opens: Schema.Int,
  index: Schema.Int,
  matches: Schema.Array(FindMatch),
  /** The thread holds more matches than the bar lists. */
  truncated: Schema.Boolean,
  /** The thread's older pages are still being read: the count is not final yet. */
  loading: Schema.Boolean,
})
type FindState = typeof FindState.Type

export const ThreadViewModel = Schema.Struct({
  threadId: Schema.String,
  title: Schema.String,
  messages: Schema.Array(ThreadMessageSchema),
  draft: Schema.String,
  /** The last draft this draw received from the composer field itself, not from a command or another page. */
  composerTyped: Schema.Boolean,
  /** The draft awaiting an acknowledgement; new typing is not part of this send. */
  sending: Schema.NullOr(Schema.Struct({ draft: Schema.String, files: Schema.Array(Pending) })),
  /**
   * This page's queued drafts the queue card has not read back yet: drawn there as pending rows from the press, so the
   * words the composer gave up are always on screen. `settled` once `agent.queue.add` answered; the card's next read
   * (`ReadQueue`) drops them, its stored row taking their place.
   */
  queuing: Schema.Array(Schema.Struct({ text: Schema.String, files: Schema.Array(Pending), settled: Schema.Boolean })),
  /**
   * This page's last send that starts a turn, posted after the message of seq `after`: drawn as the last message until
   * the server's copy arrives, which then takes its row (`TimelineInput.sending`). Kept once posted, so that row keeps
   * its key; cleared when the send did not post.
   */
  ownSend: Schema.NullOr(Schema.Struct({ after: Schema.Number, text: Schema.String, files: Schema.Array(Pending) })),
  /**
   * The idempotency key of the message being sent: kept when a send failed before anything posted (its answer may have
   * been lost), so pressing Send again posts once; `''` once a message posted, so the next one gets its own.
   */
  sendKey: Schema.String,
  /** ↑ recall (`composer-recall.ts`): the earlier message the draft shows, while it is unedited. */
  recall: ComposerRecall,
  /** The running step from `agent.events`: a preview drawn in place until the step's message is posted. */
  live: LiveStep,
  toolStatus: Schema.Record(Schema.String, LiveToolStatus),
  /** The tool call the run is parked on, from `ApprovalNeeded`. */
  approvalCallId: Schema.String,
  /** Tool rows the reader opened. */
  expanded: Schema.Array(Schema.String),
  runId: Schema.String,
  busy: Schema.Boolean,
  error: Schema.String,
  /** The wire tag behind a failed call's `error`, while its words show: a Settings section that fixes it draws a button. */
  errorTag: Schema.String,
  /** The participant this page is signed in as, and the agent choice for this thread: set by the picker. */
  me: Schema.String,
  agent: Schema.Struct({ id: Schema.String, model: Schema.String }),
  /** The agent was picked on this page: the last run's agent and model no longer replace it. */
  agentPicked: Schema.Boolean,
  route: Schema.NullOr(ThreadModelRoute),
  accountName: Schema.String,
  /** The reasoning effort picked for this thread's turns (`low`, `medium`, `high`); `''` sends none and the provider decides. */
  effort: Schema.String,
  /** The installation's default agent, which a thread with no picker choice runs with. */
  defaultAgent: Schema.Struct({ id: Schema.String, model: Schema.String }),
  /**
   * The agent profile (role) picked in the composer's agent select on this page, apart from the model route: `''` is the
   * default profile, `null` means no pick here, so the thread's stored one (`threadAgent`) counts (`roleOf`).
   */
  role: Schema.NullOr(Schema.String),
  /** The ids `agents.list` names as profiles a person can pick (the loop's own, not a CLI runtime's). */
  profiles: Schema.Array(Schema.String),
  /** Delivery of the steering messages sent from this page, by message id. */
  steers: Schema.Record(Schema.String, SteerEntry),
  /** The agents' names by id (`agents.list`): the seat says who a queued message is for. */
  agentNames: Schema.Record(Schema.String, Schema.String),
  /** The open thread's own agent (`agents.ofThread`): who a page that names no agent (a guest's) sends and queues for. */
  threadAgent: Schema.String,
  /**
   * The thread's shared composer draft and the revision this page's editor last saw (multiplayer M9): a send claims it.
   * `draftId` is `''` while the composer is this page's own.
   */
  shared: Schema.Struct({ draftId: Schema.String, seq: Schema.Number }),
  /** The shared draft's revision this page pressed Send on went first from another page: who sent it, and when. */
  sentBy: Schema.NullOr(Schema.Struct({ participant: Schema.String, at: Schema.Number })),
  /** The newest input another person made since this page last sent: a steer after it asks first (D18). */
  others: Schema.NullOr(OthersInput),
  /** A steer held for an answer, drawn inline above the composer: Steer anyway or Queue. `now` dates the line. */
  guard: Schema.NullOr(Schema.Struct({ ...OthersInput.fields, now: Schema.Number, mode: SteerMode })),
  /** Messages this page queued for after the running turn: each one reads the dock's queue part again. */
  queued: Schema.Number,
  /** `web.toolCalls: open`: a finished turn's work starts open instead of folded (Settings, `notre config set`). */
  foldsOpen: Schema.Boolean,
  /** What Enter does while a turn runs (`web.busyEnter`). */
  busyEnter: Schema.Literals(['queue', 'steer']),
  /** How long a stopped turn may still run before Stop becomes Force stop (`web.forceStopAfter`, in milliseconds here). */
  forceStopAfterMillis: Schema.Number,
  /** The turn Stop was pressed on while it still ran; `force` once it ran past `forceStopAfterMillis`. */
  stopping: Schema.NullOr(Schema.Struct({ runId: Schema.String, force: Schema.Boolean })),
  /** The conversation's text size in pixels (`web.fontSize`): the timeline and the composer, nothing else on the page. */
  fontSize: Schema.Number,
  /** The image the gallery shows (its attachment uri); `''` while it is closed. */
  gallery: Schema.String,
  /** The pictures of the queued message opened in the gallery (its "N images"): shown after the thread's own. */
  queuedImages: Schema.Array(Schema.Struct({ uri: Schema.String, name: Schema.String })),
  /** An image's right-click menu, at the pointer; null while closed. */
  imageMenu: Schema.NullOr(Schema.Struct({ uri: Schema.String, x: Schema.Number, y: Schema.Number })),
  /**
   * Where the reader had read this thread when it opened (`threads.seen`): the "Since you left" line stays there.
   * `line` is decided at the first report: `hold` keeps the place (the thread opened on a line, or replies came while the
   * page was hidden), `follow` moves it with what the page showed, so a reply read as it arrives draws no line. `at` is
   * when the reader had last read it (null: never), kept for the panel's life: what the context column counts as new.
   */
  seen: Schema.Struct({
    thread: Schema.String,
    seq: Schema.Number,
    at: Schema.NullOr(Schema.Number),
    line: Schema.Literals(['pending', 'follow', 'hold']),
  }),
  /** The newest seq this page told the server it showed (`threads.see`). */
  reported: Schema.Number,
  /** When the page went out of view (epoch ms), null while in view: only an absence of `awayAfter` or more draws a line. */
  away: Schema.NullOr(Schema.Number),
  /** This open's first snapshot arrived: with the place read, the open decides its line on what it holds (`settleLine`). */
  snapshotted: Schema.Boolean,
  /** Who wrote what the timeline draws, by participant id: the label a message carries instead of a transport id. */
  names: Names,
  /** Authors whose name was asked for: a snapshot repeats the same ids, and one ask per author is enough. */
  askedNames: Schema.Array(Schema.String),
  /** Files picked, dropped or pasted, sent with the next message. */
  pending: Schema.Array(Pending),
  /**
   * Files being read into the composer (a paste, a drop, a pick): `GotFiles` starts one, `AddedFiles` ends it. A Send or
   * Queue pressed while one is outstanding is held (`held`) until the last read lands, so the words and the picture never
   * travel apart (QA 2026-12-11: a Queue pressed before the thumbnail was ready sent the text and left the picture in the
   * next draft).
   */
  preparing: Schema.Number,
  /** The press a file read held back: `''` when none waits, else what the person asked for. */
  held: Schema.Literals(['', 'send', 'queue', 'now']),
  draftCaret: Schema.optionalKey(Schema.NullOr(DraftCaret)),
  /**
   * What the attachment row's plugin items hold that a message carries without words (the annotations' drafts), by
   * thread and item (`IslandEvents.SendableChanged`): while this thread's count is above 0, Send works on an empty draft.
   */
  sendable: Schema.Array(Schema.Struct({ threadId: Schema.String, item: Schema.String, count: Schema.Number })),
  /**
   * Thread settings the new thread's composer items drafted (`IslandEvents.ThreadSettingDrafted`, the tools a new thread
   * starts with), by key: written on the thread when its first message creates it, before that message's turn.
   */
  drafted: Schema.Record(Schema.String, Schema.String),
  /** The workspace a new thread was created to start in, until its first turn starts; null once it is made or for none. */
  setup: Schema.NullOr(WorkspaceSetup),
  /**
   * Image thumbnails by uri: sent attachments (`artifact:`) and the images messages name once read (a workspace path or
   * an artifact); `''` while loading or when unavailable.
   */
  thumbs: Schema.Record(Schema.String, Schema.String),
  /**
   * Stored images at full size by `artifact:` uri, read when the gallery shows one or Copy or Download wants its bytes:
   * a thumbnail is a small WebP (`artifacts.get` `include: "thumbnail"`), so the timeline never carries a whole photo.
   */
  full: Schema.Record(Schema.String, Schema.String),
  /** Images messages name that could not be read, by uri: why, in the page's words. */
  unreadable: Schema.Record(Schema.String, Schema.String),
  /** The images the messages name, in order, read when the gallery opens: the gallery walks them after the attachments. */
  named: Schema.Array(NamedImage),
  /** Threads this panel showed, newest first: a reopened one draws them at once (`recent-threads.ts`). */
  recent: Schema.Array(RecentThread),
  /** Bumped by every open: each open reads a fresh `messages.watch` (a kept one already spent its snapshot). */
  opened: Schema.Number,
  /** Rows the timeline draws: the last `shown` (`timeline.ts` `windowItems`); nearing the top raises it. */
  shown: Schema.Number,
  /**
   * A jump to a message not loaded yet (`timeline.message.reveal`, Jump to message): the pages before are read until it
   * is, then its row is drawn and revealed. Null when no jump waits.
   */
  seek: Schema.NullOr(
    Schema.Struct({
      messageId: Schema.String,
      root: Schema.String,
      /** Flash the whole message once it is in view; Find in thread does not, its own marks name the match. */
      wash: Schema.Boolean,
      /**
       * A place rather than a message (a sub-thread's fork point, `threads.tree` `parent.seq`): the newest message at or
       * before it, read once its page is loaded. `messageId` is `''` until then.
       */
      seq: Schema.optionalKey(Schema.Number),
    }),
  ),
  /** The run waits out a rate limit or an outage (its run control counts down): the timeline draws no "Working" line. */
  waitingOut: Schema.Boolean,
  /**
   * The CLI subagent this thread mirrors (`threads.facts` of a thread with no turn of its own): working since `since`, or
   * failed. Null when it mirrors none, or the subagent settled.
   */
  mirrored: Schema.NullOr(MirroredWork),
  /**
   * The run waits on a question it asked (`ApprovalView.question`): nothing runs, so the composer offers no Stop and says
   * the question is answered above.
   */
  answerWait: Schema.Boolean,
  /** Who the composer answers under its Answering chip (`composerAnswers`); `''` while it writes a normal message. */
  answering: Schema.String,
  /**
   * The seq to read the page before the oldest loaded message from (`messages.list` with `order: "desc"`), from the
   * snapshot's `earlier`; null when the thread's first message is loaded, so nothing is left to ask for.
   */
  earlier: Schema.NullOr(Schema.Number),
  /** Find in thread: an open bar reads the whole thread, then matches over every message (`find-in-thread.ts`). */
  find: FindState,
  /**
   * Playback (`replay/player.ts`): the tab is a recording, not a live session. Its streams are read directly instead of
   * through `kept-streams.ts`, which exists to survive a live tab collection's restarts.
   */
  replay: Schema.Boolean,
  /** The folder the new thread will run in (the composer's folder chip, `threads.create`'s `project`); `''` is the server's own. */
  project: Schema.String,
  start: Start,
  /** The last thread this page started on a paired server, until the next send; `null` otherwise. */
  elsewhere: Schema.NullOr(Elsewhere),
  /** Bumped when this thread got its folder (`threads.setProject`): its folder chip reads the thread again. */
  folderSet: Schema.Number,
  adding: Schema.NullOr(AddFlow),
  /** What Add a machine… held when it was last dismissed: the next open restores it, a pairing clears it (owner round 37 #7). */
  machineDraft: AddMachineDraft,
  /** What Clone a repository… held when it was last dismissed; a clone clears it. */
  cloneDraft: CloneDraft,
  /**
   * A computer pairing in the background (the add-flow council, r37 #7): the Runs on chip says so while it runs, and a
   * refusal waits there with its words until the form opens again to show them under the fields.
   */
  connecting: Schema.NullOr(Schema.Struct({ name: Schema.String, failed: Schema.Boolean, error: Schema.String })),
  /** The folder the newly paired computer could not open: Choose folder sits beside the picker until a folder is chosen. */
  folderMissing: Schema.String,
  /** Back from Add a machine…: the start bar opens Runs on again (`hostMenuOpened` remounts it), until the menu answers. */
  reopenHost: Schema.Boolean,
  hostMenuOpened: Schema.Number,
  /** What this page's person may do on the thread (`thread-rights.ts`); null offers every action. */
  rights: ThreadRights,
  /** The link to the machine a paired server's thread lives on (`@notrecode/web-app/fleet-link`); null for a thread of this server. */
  fleetLink: Schema.NullOr(FleetLink),
  /**
   * Replay mode (`@notrecode/threads/web/thread-replay`): the thread as it was at a playhead, read-only, with the scrubber in the
   * composer's place; null for the live thread.
   */
  scrub: Schema.NullOr(ThreadReplayState),
})
export type ThreadViewModel = typeof ThreadViewModel.Type

const Profile = Schema.Struct({ participant: Schema.String, ...AuthorProfile.fields })

export const ThreadViewMessage = UiSchema.TaggedEnum({
  UpdatedDraft: { value: Schema.String },
  /** A keystroke from the composer field: the field already holds it, so the facts do not echo it back. */
  ComposerTyped: { value: Schema.String },
  /** A queued message taken back to edit: its words and its files return to the composer (`ImageDraft.restore`). */
  RestoredQueued: { text: Schema.String, files: Schema.Array(Pending) },
  /** The composer's Answering chip moved (`composerAnswers`): the send seat answers `as`, or sends when `''`. */
  GotAnswering: { as: Schema.String },
  /** ↑ / ↓ / Escape in the message box (`page.composer.recall`): an earlier message of the person's, or back to the empty draft. */
  Recalled: { step: RecallStep },
  /** The folder chip picked where the new thread runs (`page.composer.folder`); `''` is the server's own folder. */
  ChoseFolder: { project: Schema.String },
  /** The start bar's Works pick (`page.composer.where`): in the folder, or a new workspace from `base`. */
  ChoseWhere: { mode: StartMode, base: Schema.String },
  /** The start bar's Runs on pick (`page.composer.host`): `''` is this machine, else a paired server's name. */
  ChoseHost: { host: Schema.String },
  /** Clone a repository… or Add a machine… opened (`page.composer.clone`, `page.composer.machine.add`). */
  OpenedAdd: { flow: Schema.Literals(['clone', 'machine']), source: Schema.String, parent: Schema.String },
  /** The add flow closed: `result` is the cloned folder or the paired machine's name, `''` when dismissed; `draft` what was left typed. */
  ClosedAdd: {
    result: Schema.String,
    machineDraft: Schema.optionalKey(AddMachineDraft),
    cloneDraft: Schema.optionalKey(CloneDraft),
    /** Back to the picker the flow came from (Runs on, the folder chip), instead of closed. */
    back: Schema.optionalKey(Schema.Boolean),
  },
  /** Add a machine…'s Connect: the form closes and `servers.add` runs in the background. */
  ConnectMachine: { name: Schema.String, url: Schema.String, code: Schema.String, draft: AddMachineDraft },
  ConnectedMachine: { name: Schema.String, error: Schema.String },
  /** Whether the newly paired computer can open the folder the page had chosen. */
  CheckedFolder: { host: Schema.String, project: Schema.String, reachable: Schema.Boolean },
  /** The start bar's Runs on menu answered (a pick or a close): it no longer reopens. */
  AnsweredHostMenu: {},
  /** Choose folder, beside the picker after a new computer could not open the folder. */
  PressedChooseFolder: {},
  /** What the chosen folder can start from on the chosen host, with the pick remembered for it. */
  LoadedStart: { project: Schema.String, host: Schema.String, vcs: StartVcs, base: Schema.String, mode: StartMode },
  /** A plain chat's folder picked (its folder chip, `page.thread.folder`): `threads.setProject`. */
  SetFolder: { project: Schema.String },
  /** `threads.setProject` answered: `error` is `''` once the thread works in `project`. */
  FolderSet: { project: Schema.String, error: Schema.String },
  /** `page.thread.folder.pick` (a refused tool's Pick a folder): the thread's folder picker opens. */
  AskedFolder: {},
  /** This device's folder and machine were kept for the next new thread (`start-memory.ts`). */
  KeptStart: {},
  /** The thread started on a paired server: the page offers the link that opens it there. */
  StartedElsewhere: { host: Schema.String, threadId: Schema.String, link: Schema.String },
  /** Nearing the top of a long thread (or page.timeline.earlier): draw the rows the page already holds, or read the page before it. */
  ShowedEarlier: {},
  /**
   * One page of older messages, read with `messages.list`; `next` is the cursor of the page before it. It carries the
   * thread, open and cursor it was asked for (`threadId`, `opened`, `cursor`), so an answer that lands after the tab was
   * retargeted or reopened — or a second answer for a page already joined — is dropped instead of reshaping this view.
   */
  ReceivedEarlier: {
    threadId: Schema.String,
    opened: Schema.Number,
    cursor: Schema.Number,
    messages: Schema.Array(ThreadMessageSchema),
    next: Schema.NullOr(Schema.Number),
  },
  /**
   * `correlationId`: the WebMCP call that sent it (`webmcp:page.composer.send:<n>`), carried by the kernel calls.
   * `anyway`: the inline guard's Steer anyway, so a steer right after another person's send goes through.
   */
  Submitted: { correlationId: Schema.optionalKey(Schema.String), anyway: Schema.optionalKey(Schema.Boolean) },
  /** The shared composer draft's revision this page's editor saw (`drafts.watch`); `draftId: ''` once it is local again. */
  SharedRevision: { draftId: Schema.String, seq: Schema.Number },
  /** Another person's edit reached the shared draft (the editor whose caret moved last). */
  EditedByOther: { participant: Schema.String, at: Schema.Number },
  /** `drafts.claim` refused: another page sent this revision first, so this one sent nothing. */
  SentByOther: { participant: Schema.String, at: Schema.Number },
  /** The held steer's line is drawn, dated by the page's clock. */
  RaisedGuard: { now: Schema.Number },
  /** ⌘/Ctrl+Enter or the lightning button while a turn runs: interrupt it and send at once. */
  SubmittedNow: {},
  /** Alt+Enter or the queue button while a turn runs: send the draft as the next turn once this one completes. */
  SubmittedQueue: {},
  /** `agent.queue.add` answered: the draft waits in the dock's queue (or went at once when the turn had ended). */
  QueuedMessage: {},
  /** The queue card read the stored queue again: the drafts it now shows, or that went out at once, stop being pending. */
  ReadQueue: {},
  /** A press while the last send was still unanswered: its words wait in the queue, the send in flight keeps its ack. */
  QueuedMore: {},
  /** That press was not queued: its words and files come back to the composer, the send in flight untouched. */
  QueuedMoreFailed: { message: Schema.String, text: Schema.String, files: Schema.Array(Pending) },
  /** `web.toolCalls`, `web.busyEnter`, `web.fontSize` and `web.forceStopAfter` now, and after every settings change from any client. */
  ReceivedPreferences: {
    foldsOpen: Schema.Boolean,
    busyEnter: Schema.Literals(['queue', 'steer']),
    fontSize: Schema.Number,
    forceStopAfterMillis: Schema.Number,
  },
  ReceivedSeen: { thread: Schema.String, seq: Schema.Number, at: Schema.NullOr(Schema.Number) },
  /** The gallery: an image opened (a thumbnail, `page.thread.image.open`), the next or previous one, or closed. */
  OpenedImage: { uri: Schema.String },
  /** A queued message's "N images" (its row in the queue): the gallery opens on its first picture. */
  OpenedQueuedImages: { images: Schema.Array(Schema.Struct({ uri: Schema.String, name: Schema.String })) },
  SteppedImage: { delta: Schema.Number },
  ClosedImage: {},
  /** A right click on an image (a thumbnail, an image a message names, the gallery's): its menu opens at the pointer. */
  OpenedImageMenu: { uri: Schema.String, x: Schema.Number, y: Schema.Number },
  ClosedImageMenu: {},
  /** An image menu's entry, or `page.thread.image.copy|download|reveal`: the image `uri` copied, saved or shown in Finder. */
  ActedOnImage: { uri: Schema.String, action: ImageAction },
  /** The page went out of view at `at` (epoch ms): it reports nothing and its place stops following until it returns. */
  Left: { at: Schema.Number },
  /** The page came back into view at `at`: what arrived while it was hidden is read now. */
  Returned: { at: Schema.Number },
  Saw: { seq: Schema.Number },
  /** A `threads.see` that did not land (the server restarting, a handoff): the place keeps following, the next report catches up. */
  SeeFailed: {},
  /** The server's place for this reader, read again after a long absence: another tab or device may have read on. */
  ReceivedPlace: { thread: Schema.String, seq: Schema.Number },
  /** `posted`: the create already posted `text` as the first message. */
  CreatedThread: {
    threadId: Schema.String,
    title: Schema.String,
    text: Schema.String,
    correlationId: Schema.String,
    posted: Schema.Boolean,
    setup: Schema.optionalKey(WorkspaceSetup),
  },
  StartedRun: { runId: Schema.String },
  Steered: { runId: Schema.String, delivered: Schema.String, messageId: Schema.String, mode: SteerMode },
  ReceivedMessages: { event: MessagesEvent },
  ReceivedAgentEvent: { event: AgentEvent },
  ReceivedContext: {
    me: Schema.String,
    agentId: Schema.String,
    model: Schema.String,
    agents: Schema.Record(Schema.String, Schema.String),
    profiles: Schema.Array(Schema.String),
  },
  /** `participants.resolve` answered for the authors the timeline had no profile for. */
  ReceivedNames: { profiles: Schema.Array(Profile) },
  /**
   * The thread's most recent run, read when the view opens (a reload shows the run state it ended in). `active`: it is
   * still queued, running or parked on a person, so the thread is working (Stop, the working line) until it settles.
   */
  ReceivedLastRun: { runId: Schema.String, active: Schema.Boolean, agent: Schema.String, model: Schema.String },
  /** `changed`: read again because the route was written (`page.models.effort`, the CLI), so it wins over a pick here. */
  ReceivedModelRoute: { thread: Schema.String, route: ThreadModelRoute, accountName: Schema.String, runtime: Schema.String, changed: Schema.Boolean },
  /** `threads.access` answered for the open thread: the rights it names, null on a server without the members plugin. */
  ReceivedAccess: { thread: Schema.String, rights: ThreadRights },
  /** `web.servers` answered for the machine the open fleet thread lives on. */
  ReceivedFleetLink: { thread: Schema.String, link: Schema.NullOr(FleetLink) },
  /** `agents.ofThread` answered for the open thread: its agent's id and name (`''` when it has none). */
  ReceivedThreadAgent: { thread: Schema.String, id: Schema.String, name: Schema.String },
  /** `threads.facts` answered for the open thread: the work of the CLI subagent it mirrors, if any. */
  ReceivedMirroredWork: { thread: Schema.String, work: Schema.NullOr(MirroredWork) },
  /** `runs.watch` saw the followed run reach a terminal state: the turn is over whatever runtime ran it. */
  RunSettled: { runId: Schema.String },
  /** The failed run was retried (`runs.retry`): it works again under the same id. */
  Retried: { runId: Schema.String },
  ToggledTool: { callId: Schema.String },
  /** "Ran 3 commands" pressed: the group holding the call `callId` opens, or closes with every call open in it. */
  ToggledCalls: { callId: Schema.String },
  /** A group's line pressed: the call opens to its whole row, scrolled into view in `root` and washed for a moment. */
  RevealedTool: { callId: Schema.String, root: Schema.String },
  /** `page.timeline.message.reveal` (the Media viewer's Jump to message): the message scrolled into view and washed. */
  RevealedMessage: { messageId: Schema.String, root: Schema.String, seq: Schema.optionalKey(Schema.Number) },
  /** `page.timeline.turn.reveal` (the composer stack's subagent link): what plugins draw under a turn, scrolled into view. */
  RevealedTurn: { runId: Schema.String, root: Schema.String },
  /** Find in thread: open it over this thread, searching its whole history (`query` and `tools` as the bar would start). */
  FindOpened: { query: Schema.optionalKey(Schema.String), kinds: Schema.optionalKey(Schema.Array(FindKind)) },
  FindClosed: {},
  /** The find field's text, searched as it is typed. */
  FindTyped: { value: Schema.String },
  /** Enter (older) or Shift+Enter (newer): the next match, wrapping at both ends. */
  FindStepped: { direction: Schema.Literals(['older', 'newer']) },
  /** The find bar's segmented scope: `all` selects every kind (`user`, `agent`, `tools`), a kind toggles itself. */
  FindScoped: { kind: Schema.Literals(['all', 'user', 'agent', 'tools']) },
  /** The revealed row was drawn, or it never was (the call left the window). */
  RevealSettled: { found: Schema.Boolean },
  /** Replay mode: open, load, seek, play, follow, close (`@notrecode/threads/web/thread-replay`). */
  Replay: { event: ThreadReplayEvent },
  Interrupt: {},
  /** Force stop: the turn ran on past Stop, so it is taken from its drive and cancelled now (`agent.interrupt` `force`). */
  ForceStop: {},
  /** `agent.interrupt` answered with the run's state: `running` when the turn has not reached a step boundary yet. */
  Interrupted: { runId: Schema.String, state: Schema.String },
  /** A stopped turn still runs `forceStopAfterMillis` after Stop: Stop becomes Force stop. */
  StopOverdue: { runId: Schema.String },
  SteerFailed: { message: Schema.String },
  SendFailed: { message: Schema.String, tag: Schema.String, posted: Schema.Boolean, key: Schema.optionalKey(Schema.String) },
  Failed: { message: Schema.String, tag: Schema.optionalKey(Schema.String) },
  PickFiles: {},
  GotFiles: { files: Schema.Array(PickedFile) },
  /**
   * A message copied from this app was pasted into the composer: the words are already in the draft (the field inserts
   * them), and its files are read back into the tray as the copied message names them.
   */
  PastedCopy: { message: CopiedMessage },
  AddedFiles: {
    items: Schema.Array(Pending),
    tooLarge: Schema.Array(Schema.String),
    unreadable: Schema.Array(Schema.String),
    selection: Schema.optionalKey(DraftSelection),
    /** The files came back from a copied message rather than from a pick or a paste: a missing one has another fix. */
    restored: Schema.optionalKey(Schema.Boolean),
  },
  /** The read of picked, dropped or pasted files failed outright: the composer says why and stops waiting for it. */
  FilesFailed: { message: Schema.String },
  RemovedFile: { index: Schema.Number },
  OpenedImageRef: { imageRef: Schema.String },
  LoadedThumb: { uri: Schema.String, dataUrl: Schema.String },
  /** A stored image at full size, read for the gallery (`after: ''`) or for the Copy or Download that waited on it. */
  LoadedFull: { uri: Schema.String, dataUrl: Schema.String, after: Schema.Literals(['', 'copy', 'download']) },
  /** An image a message names was hovered or focused: read it for its preview if it is not yet. */
  PreviewedImage: { uri: Schema.String },
  /** The images the messages name, read as the gallery opens on `open`. */
  ReceivedNamedImages: { images: Schema.Array(NamedImage), open: Schema.String },
  /** The paths new messages show in place (`![](path)`) with no copy beside them: read now, since they are drawn now. */
  ReceivedEmbeds: { uris: Schema.Array(Schema.String) },
  /** An image a message names could not be read (outside the workspace, missing, too large). */
  UnreadableImage: { uri: Schema.String, reason: Schema.String },
  /** A drawn picture did not load from `src`: past its read handle's expiry it is read again, else it is unreadable. */
  BrokeImage: { uri: Schema.String, src: Schema.String },
  /** A plugin's item in the timeline (a revision chip) asked for a panel: the thread panel passes it to the shell. */
  OpenedPanel: { kind: Schema.String, params: Schema.Record(Schema.String, Schema.String) },
  /** An item of the composer's attachment row now holds `count` things a message carries without words. */
  ChangedSendable: { threadId: Schema.String, item: Schema.String, count: Schema.Number },
  /** A composer item of the new thread drafted a thread setting; `null` drops it. A thread that exists ignores it. */
  DraftedSetting: { key: Schema.String, value: Schema.NullOr(Schema.String) },
  /** `/` on an empty draft: the command list, the same one the Commands chip and ⌘K open. */
})
export type ThreadViewMessage = typeof ThreadViewMessage.Type

/** What the thread view tells the thread panel: a new turn started, or a thread was created. */
export type ThreadViewOut =
  | { readonly _tag: 'StartedRun'; readonly runId: string }
  | { readonly _tag: 'ThreadCreated'; readonly threadId: string }
  | { readonly _tag: 'OpenPanel'; readonly kind: string; readonly params: Record.ReadonlyRecord<string, string> }

const idleStep: LiveStep = { runId: '', step: 0, text: '', reasoning: '', calls: [] }

const failed = (error: unknown) => {
  const said = explainError(error)
  return Effect.succeed(ThreadViewMessage.Failed({ message: said.text, tag: said.tag }))
}

const sendFailed = (error: unknown, posted: boolean, key = '') => {
  const said = explainError(error)
  // A message that posted needs no key kept: the next send is a new one.
  return Effect.succeed(
    posted || key === ''
      ? ThreadViewMessage.SendFailed({ message: said.text, tag: said.tag, posted })
      : ThreadViewMessage.SendFailed({ message: said.text, tag: said.tag, posted, key }),
  )
}

/** Request options for a kernel call a WebMCP call asked for; none for the user's own. */
const correlated = (correlationId: string) => (correlationId === '' ? undefined : { correlationId })

class LoadContext extends Command.Service<LoadContext>()('LoadContext', { args: {}, success: ThreadViewMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        agentReads
          .of()
          .agents(client, {})
          .pipe(
            Effect.orElseSucceed(() => []),
            Effect.map(agents => {
              const agent = agents.find(candidate => candidate.isDefault) ?? agents[0]
              return ThreadViewMessage.ReceivedContext({
                me: client.participant.id,
                // A page that may not list the agents (an invited guest) names none, so the server runs the thread's own.
                agentId: agent?.id ?? '',
                model: agent?.model ?? '',
                agents: Object.fromEntries(agents.flatMap(each => (each.name === undefined || each.name === '' ? [] : [[each.id, each.name] as const]))),
                profiles: agents.flatMap(each => (each.external === true || each.harness != null ? [] : [each.id])),
              })
            }),
          )
    }),
  )
}

/** The authors the timeline draws but has no profile for: one `participants.resolve` call names them (`Bea`). */
class ResolveNames extends Command.Service<ResolveNames>()('ResolveNames', { args: { ids: Schema.Array(Schema.String) }, success: ThreadViewMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ ids }) =>
        client.invokeById('participants.resolve', { ids }).pipe(
          Effect.flatMap(answer => Effect.fromOption(decodeProfiles(answer))),
          Effect.map(profiles => ThreadViewMessage.ReceivedNames({ profiles: [...profiles.profiles] })),
          Effect.match({
            // A message never loses its author because a name could not be read: the label keeps the participant id, as a
            // caret does when its profile is missing (an older server, no participants plugin, a caller that may not read
            // profiles). This decorates a message that already arrived; it reports nothing else.
            onFailure: () => ThreadViewMessage.ReceivedNames({ profiles: [] }),
            onSuccess: message => message,
          }),
        )
    }),
  )
}

/**
 * The page before the oldest loaded message. A bounded open carries `earlier` (the snapshot's oldest seq); this reads one
 * page below it, so a thread longer than the first page is walked back one frame at a time instead of arriving whole.
 * `opened` is the open that asked (`ThreadViewModel.opened`): the answer is only this view's while that open is current.
 */
class LoadEarlier extends Command.Service<LoadEarlier>()('LoadEarlier', {
  args: { threadId: Schema.String, cursor: Schema.Number, opened: Schema.Number },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId, cursor, opened }) =>
        client.invoke(messagesList, { thread: threadId, order: 'desc', cursor, limit: timelinePage }).pipe(
          Effect.map(page => ThreadViewMessage.ReceivedEarlier({ threadId, opened, cursor, messages: [...page.messages], next: page.next })),
          Effect.catch(failed),
        )
    }),
  )
}

/**
 * Replay mode's read: the thread's markers (`threads.replay`, as this reader) and the page of messages ending at the
 * marker it opens on. A failure is the mode's own line, never the thread's error notice.
 */
class LoadReplay extends Command.Service<LoadReplay>()('LoadReplay', { args: { threadId: Schema.String, at: Schema.String }, success: ThreadViewMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId, at }) =>
        Effect.gen(function* () {
          const replay = yield* client.invoke(threadsReplay, { thread: threadId })
          const seq = (replay.markers.find(marker => marker.id === at) ?? replay.markers.at(-1))?.seq ?? replay.through
          const page = yield* client.invoke(messagesList, { thread: threadId, order: 'desc', cursor: seq + 1, limit: replayPageSize })

          return ThreadViewMessage.Replay({ event: ThreadReplayEvent.Loaded({ replay, messages: page.messages.toReversed() }) })
        }).pipe(Effect.catch(error => Effect.succeed(ThreadViewMessage.Replay({ event: ThreadReplayEvent.Failed({ reason: describeError(error) }) }))))
    }),
  )
}

/** The page of messages that ends at a playhead outside the one loaded. */
class LoadReplayPage extends Command.Service<LoadReplayPage>()('LoadReplayPage', {
  args: { threadId: Schema.String, seq: Schema.Number },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId, seq }) =>
        client.invoke(messagesList, { thread: threadId, order: 'desc', cursor: seq + 1, limit: replayPageSize }).pipe(
          Effect.map(page => ThreadViewMessage.Replay({ event: ThreadReplayEvent.Paged({ messages: page.messages.toReversed() }) })),
          Effect.catch(error => Effect.succeed(ThreadViewMessage.Replay({ event: ThreadReplayEvent.Failed({ reason: describeError(error) }) }))),
        )
    }),
  )
}

/** The playhead in the address bar (`?at=`), so a link opens the replay where its sender was; `null` clears it. */
const WriteReplayUrl = Command.make('WriteReplayUrl', { args: { at: Schema.NullOr(Schema.String) } }, ({ at }) =>
  Effect.sync(() => {
    pageUrl.of().write({ at })
    return ThreadViewMessage.Replay({ event: ThreadReplayEvent.Settled() })
  }),
)

/** A group's line or `page.timeline.tool.reveal`: the opened row scrolled into view and washed (`call-reveal.ts`, lazy). */
const RevealCall = Command.make('RevealCall', { args: { root: Schema.String, callId: Schema.String } }, input =>
  Effect.promise(() => import('@notrecode/threads/web/call-reveal')).pipe(
    Effect.flatMap(({ CallReveal }) => CallReveal.reveal(input)),
    Effect.map(found => ThreadViewMessage.RevealSettled({ found })),
  ),
)

/** `page.timeline.turn.reveal`: the turn's footer (or its live slot while it runs) scrolled into view and washed. */
const RevealTurn = Command.make('RevealTurn', { args: { root: Schema.String, runId: Schema.String } }, input =>
  Effect.promise(() => import('@notrecode/threads/web/call-reveal')).pipe(
    Effect.flatMap(({ CallReveal }) => CallReveal.revealTurn(input)),
    Effect.map(found => ThreadViewMessage.RevealSettled({ found })),
  ),
)

/** `page.timeline.message.reveal`: the message's row scrolled into view and washed, once the thread draws it. */
const RevealMessage = Command.make('RevealMessage', { args: { root: Schema.String, messageId: Schema.String, wash: Schema.Boolean } }, input =>
  Effect.promise(() => import('@notrecode/threads/web/call-reveal')).pipe(
    Effect.flatMap(({ CallReveal }) => CallReveal.revealMessage(input)),
    Effect.map(found => ThreadViewMessage.RevealSettled({ found })),
  ),
)

/**
 * What a read left out, in the composer's notice: files over the limit, and folders or files the browser could not read.
 * A restored file the store no longer holds is not a folder: its fix is to copy the message again, from the thread.
 */
const addedFilesNotice = (read: {
  readonly tooLarge: ReadonlyArray<string>
  readonly unreadable: ReadonlyArray<string>
  readonly restored?: boolean | undefined
}): string | undefined => {
  const parts = [
    ...(read.tooLarge.length === 0 ? [] : [`Too large to attach (over 20 MB): ${read.tooLarge.join(', ')}. Attach a smaller file.`]),
    ...(read.unreadable.length === 0
      ? []
      : [
          read.restored === true
            ? `Not attached: ${read.unreadable.join(', ')}. Their copy is no longer stored, so copy them from the message again.`
            : `Not attached: ${read.unreadable.join(', ')}. A folder cannot be attached: drop the files inside it.`,
        ]),
  ]
  return parts.length === 0 ? undefined : parts.join(' ')
}

/** Where the caret sits in this thread's composer: a picture added from a restore lands there too, as a pasted one does. */
const composerSelection = (threadId: string) => {
  const composer = globalThis.document?.getElementById('composer')
  const field = composer?.closest('[data-thread-panel]')?.getAttribute('data-thread-panel') === threadId && composer !== null ? composerFieldIn(composer) : null
  return field === null ? undefined : { value: field.value, start: field.selectionStart, end: field.selectionEnd }
}

/**
 * A copied message's files put back in the composer: each one is read from the artifact store, so the next message carries
 * the same picture or file rather than the Markdown that describes it. The attachments land through `AddedFiles`, exactly
 * as picked ones do (chips, `@ImageN` tokens, the tray), and a file the store no longer holds is named in the notice.
 */
class RestoreCopied extends Command.Service<RestoreCopied>()('RestoreCopied', {
  args: { files: Schema.Array(CopiedFile), threadId: Schema.String },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ files, threadId }) =>
        Effect.gen(function* () {
          const selection = composerSelection(threadId)
          const restore = yield* pasteRestore
          const restored = yield* restore.restoredFiles(client, { files })

          const read = { items: restored.items, tooLarge: [], unreadable: restored.unreadable, restored: true }
          return selection === undefined ? ThreadViewMessage.AddedFiles(read) : ThreadViewMessage.AddedFiles({ ...read, selection })
        }).pipe(Effect.catch(error => Effect.succeed(ThreadViewMessage.FilesFailed({ message: `could not bring the files back: ${describeError(error)}` }))))
    }),
  )
}

const ReadFiles = Command.make('ReadFiles', { args: { files: Schema.Array(PickedFile), threadId: Schema.String } }, ({ files, threadId }) =>
  Effect.gen(function* () {
    const selection = composerSelection(threadId)
    const io = yield* attachmentIo
    const read = yield* io.readFiles(files)

    return selection === undefined ? ThreadViewMessage.AddedFiles(read) : ThreadViewMessage.AddedFiles({ ...read, selection })
  }).pipe(Effect.catch(error => Effect.succeed(ThreadViewMessage.FilesFailed({ message: `could not read the file: ${describeError(error)}` })))),
)

/**
 * One image as a data URL: a sent attachment's thumbnail or an image a message names, read with `artifacts.get` or, for a
 * path, `fs.readImage` in the thread's workspace (nothing outside it). An http(s) image needs no read: the page draws its
 * URL. A refusal says why, for the preview.
 */
class LoadThumb extends Command.Service<LoadThumb>()('LoadThumb', { args: { uri: Schema.String, threadId: Schema.String }, success: ThreadViewMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ uri, threadId }) =>
        attachmentIo.pipe(
          Effect.flatMap(io => io.loadImage(client, { uri, threadId, size: 'thumbnail' })),
          Effect.map(dataUrl => ThreadViewMessage.LoadedThumb({ uri, dataUrl })),
          Effect.catch(error => Effect.succeed(ThreadViewMessage.UnreadableImage({ uri, reason: describeError(error) }))),
        )
    }),
  )
}

/**
 * A picture whose drawn address failed (owner 2026-12-11: "lost" images in the gallery strip). A sent picture's address
 * carries a read handle that lasts `artifacts.handleTtlSeconds` (5 minutes by default), and the page kept it for as long
 * as the thread was open: past its expiry it is read again for a fresh handle; an address still valid that fails is a
 * picture the server cannot give, said as such, so a broken picture is never read in a loop.
 */
class RefreshImage extends Command.Service<RefreshImage>()('RefreshImage', {
  args: { uri: Schema.String, src: Schema.String, threadId: Schema.String },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ uri, src, threadId }) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const io = yield* attachmentIo
          if (!io.ImageHandles.expired({ src, now })) return ThreadViewMessage.UnreadableImage({ uri, reason: 'the server did not send this picture' })
          const dataUrl = yield* io.loadImage(client, { uri, threadId, size: 'thumbnail' })

          return ThreadViewMessage.LoadedThumb({ uri, dataUrl })
        }).pipe(Effect.catch(error => Effect.succeed(ThreadViewMessage.UnreadableImage({ uri, reason: describeError(error) }))))
    }),
  )
}

/** A stored image's whole bytes, for the gallery or for the Copy or Download that asked; a failure says so. */
class LoadFull extends Command.Service<LoadFull>()('LoadFull', {
  args: { uri: Schema.String, threadId: Schema.String, after: Schema.Literals(['', 'copy', 'download']) },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ uri, threadId, after }) =>
        attachmentIo.pipe(
          Effect.flatMap(io => io.loadImage(client, { uri, threadId, size: 'full' })),
          Effect.map(dataUrl => ThreadViewMessage.LoadedFull({ uri, dataUrl, after })),
          Effect.catch(error => Effect.succeed(ThreadViewMessage.Failed({ message: `could not read the image: ${describeError(error)}` }))),
        )
    }),
  )
}

/** The images the thread's messages name, in the order they are named, once each; then the gallery opens on `open`. */
const ReadNamedImages = Command.make('ReadNamedImages', { args: { texts: Schema.Array(Schema.String), open: Schema.String } }, ({ texts, open }) =>
  inlineRefs.pipe(
    Effect.map(refs => {
      const images = new Map(texts.flatMap(text => refs.InlineRefs.imagesOf(text)).map(image => [image.uri, image.name]))
      return ThreadViewMessage.ReceivedNamedImages({ images: [...images].map(([uri, name]) => ({ uri, name })), open })
    }),
    Effect.orElseSucceed(() => ThreadViewMessage.ReceivedNamedImages({ images: [], open })),
  ),
)

/**
 * The local paths `texts` show in place (`![](path)`) that their message holds no copy of and no reason for (`skip`):
 * a person's message, or an answer posted where the copy is off. The page reads those through `fs.readImage`.
 */
const ReadEmbeds = Command.make(
  'ReadEmbeds',
  { args: { entries: Schema.Array(Schema.Struct({ text: Schema.String, skip: Schema.Array(Schema.String) })) } },
  ({ entries }) =>
    inlineRefs.pipe(
      Effect.map(refs =>
        ThreadViewMessage.ReceivedEmbeds({
          uris: entries.flatMap(entry =>
            refs.InlineRefs.embedsOf(entry.text)
              .filter(embed => embed.kind === 'image' && !httpImage.test(embed.uri) && !embed.uri.startsWith('artifact:') && !entry.skip.includes(embed.uri))
              .map(embed => embed.uri),
          ),
        }),
      ),
      Effect.orElseSucceed(() => ThreadViewMessage.ReceivedEmbeds({ uris: [] })),
    ),
)

/** Copy image: the picture itself onto the clipboard; a refusal (no permission, an unreadable image) says so. */
const CopyImage = Command.make('CopyImage', { args: { src: Schema.String } }, ({ src }) =>
  imageActions.pipe(
    Effect.flatMap(actions => actions.ImageActions.copy(src)),
    Effect.as(ThreadViewMessage.ClosedImageMenu()),
    Effect.catch(error => Effect.succeed(ThreadViewMessage.Failed({ message: describeError(error) }))),
  ),
)

const DownloadImage = Command.make('DownloadImage', { args: { src: Schema.String, name: Schema.String } }, ({ src, name }) =>
  imageActions.pipe(
    Effect.flatMap(actions => actions.ImageActions.download({ src, name })),
    Effect.as(ThreadViewMessage.ClosedImageMenu()),
    Effect.catch(error => Effect.succeed(ThreadViewMessage.Failed({ message: describeError(error) }))),
  ),
)

/** Show in Finder: `artifacts.reveal` on the server, whose refusal (a remote caller, a store with no files) is the notice. */
class RevealImage extends Command.Service<RevealImage>()('RevealImage', { args: { uri: Schema.String }, success: ThreadViewMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ uri }) =>
        imageActions.pipe(
          Effect.flatMap(actions => actions.ImageActions.reveal(client, uri)),
          Effect.as(ThreadViewMessage.ClosedImageMenu()),
          Effect.catch(error => Effect.succeed(ThreadViewMessage.Failed({ message: describeError(error) }))),
        )
    }),
  )
}

/**
 * The first message of a new thread names it. A plain thread is created with its text in the same call (`message`), so
 * a page closed right after Send never leaves a titled thread without its words (QA 2026-12-11 codex-b E); files still
 * follow the create, which their upload needs. The settings its composer drafted (the tools it starts with) are written
 * on it before the turn starts; one that cannot be written stops the turn instead of running it without them.
 */
class CreateThread extends Command.Service<CreateThread>()('CreateThread', {
  args: {
    text: Schema.String,
    title: Schema.String,
    project: Schema.String,
    start: Start,
    settings: Schema.Record(Schema.String, Schema.String),
    correlationId: Schema.String,
    /** No file waits to be attached: the text travels with the create. */
    textOnly: Schema.Boolean,
  },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ text, title, project, start, correlationId, textOnly }) => {
        const named = ThreadTitles.fromMessage(title)
        const isolated = start.mode === 'workspace' && start.vcs !== null && project !== ''
        const posted = textOnly && text !== '' && !isolated
        const setup = isolated ? { project, base: start.base } : undefined
        // No folder is a plain chat: its tools ask for one instead of using the server's own folder. A new workspace
        // is made by `SendMessage` before the first turn, so the thread switches at once.
        if (start.host === '') {
          const created: Types.Mutable<typeof threadsCreate.input.Type> = { title: named }
          if (project === '') created.folder = 'none'
          if (project !== '') created.project = project
          if (posted) created.message = text
          return client.invoke(threadsCreate, created, correlated(correlationId)).pipe(
            Effect.map(thread =>
              ThreadViewMessage.CreatedThread({
                threadId: thread.id,
                title: thread.title,
                text,
                correlationId,
                posted,
                ...(setup === undefined ? {} : { setup }),
              }),
            ),
            Effect.catch(error => sendFailed(error, false)),
          )
        }
        // Another machine: the paired server's operation, in a chunk of its own.
        return startChunk.pipe(
          Effect.flatMap(chunk =>
            chunk.ThreadStart.startThread(client, {
              title: named,
              text,
              project,
              host: start.host,
              workspace: isolated ? { base: start.base } : null,
              correlationId,
            }),
          ),
          Effect.map(started => ThreadViewMessage.StartedElsewhere({ host: start.host, threadId: started.threadId, link: started.link })),
          Effect.catch(error => sendFailed(error, false)),
        )
      }
    }),
  )
}

/** A plain chat gets the folder it needs without starting over (`threads.setProject`). */
class SetThreadFolder extends Command.Service<SetThreadFolder>()('SetThreadFolder', {
  args: { threadId: Schema.String, project: Schema.String },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId, project }) =>
        startChunk.pipe(
          Effect.flatMap(chunk => chunk.ThreadStart.setFolder(client, { threadId, project })),
          Effect.as(ThreadViewMessage.FolderSet({ project, error: '' })),
          Effect.catch(error => Effect.succeed(ThreadViewMessage.FolderSet({ project, error: describeError(error) }))),
        )
    }),
  )
}

/** The focused thread's folder picker opens where its chip sits (the focused tab keeps the plain ids). */
const OpenFolderPicker = Command.make('OpenFolderPicker', { args: {} }, () =>
  Effect.sync(() => {
    folderPicker.open('thread-folder')
    return ThreadViewMessage.KeptStart()
  }),
)

const decodePairedMachine = Schema.decodeUnknownEffect(Schema.Struct({ name: Schema.String }))
const decodeFolderListing = Schema.decodeUnknownEffect(Schema.Struct({ directory: Schema.String, home: Schema.String }))

/** Add a machine…'s Connect, run by the page so the person keeps typing while it pairs (`servers.add`). */
class PairMachine extends Command.Service<PairMachine>()('PairMachine', {
  args: { name: Schema.String, url: Schema.String, code: Schema.String },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ name, url, code }) =>
        client.invokeById('servers.add', code === '' ? { name, url } : { name, url, code }).pipe(
          Effect.flatMap(decodePairedMachine),
          Effect.map(paired => ThreadViewMessage.ConnectedMachine({ name: paired.name, error: '' })),
          Effect.catch(error => Effect.succeed(ThreadViewMessage.ConnectedMachine({ name, error: describeError(error) }))),
        )
    }),
  )
}

/** Whether `host` can open `project`: its folder listing answers that very folder (`projects.browse`, read-only). */
class CheckFolder extends Command.Service<CheckFolder>()('CheckFolder', {
  args: { host: Schema.String, project: Schema.String },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ host, project }) =>
        HostCall.call(client, { host, operation: 'projects.browse', input: { path: `${project.replace(/\/+$/u, '')}/` } }).pipe(
          Effect.flatMap(decodeFolderListing),
          Effect.map(listed => {
            const wanted = project.replace(/\/+$/u, '')
            const reachable = listed.directory === wanted || listed.directory === wanted.replace(/^~(?=\/|$)/u, listed.home)
            return ThreadViewMessage.CheckedFolder({ host, project, reachable })
          }),
          Effect.orElseSucceed(() => ThreadViewMessage.CheckedFolder({ host, project, reachable: false })),
        )
    }),
  )
}

/** The folder and machine this device picked, kept for its next new thread. */
const KeepStart = Command.make('KeepStart', { args: { project: Schema.String, host: Schema.String } }, start =>
  Effect.sync(() => {
    writeStart(start)
    return ThreadViewMessage.KeptStart()
  }),
)

/**
 * Claims the shared draft's revision before a send leaves (`drafts.claim`, its contract loaded with the first shared send):
 * `SentByOther` when another page sent it first, nothing to report otherwise. A server that cannot answer (no drafts
 * plugin, an older one) sends anyway: a missed claim costs a duplicate at worst, never a lost message.
 */
const claimFirst = (client: typeof KernelClient.Service, claim: typeof DraftClaim.Type | undefined) =>
  claim === undefined
    ? Effect.succeed(Option.none<ThreadViewMessage>())
    : Effect.promise(() => import('@notrecode/drafts/contracts')).pipe(
        Effect.flatMap(({ draftsClaim }) => client.invoke(draftsClaim, claim)),
        Effect.map(answer => (answer.claimed ? Option.none() : Option.some(ThreadViewMessage.SentByOther({ participant: answer.by, at: answer.at })))),
        Effect.orElseSucceed(() => Option.none<ThreadViewMessage>()),
      )

/** A held steer's line is dated now, so it reads "Lee sent just now". */
const RaiseGuard = Command.make('RaiseGuard', { args: {} }, () => Effect.map(Clock.currentTimeMillis, now => ThreadViewMessage.RaisedGuard({ now })))

class SendMessage extends Command.Service<SendMessage>()('SendMessage', {
  args: {
    threadId: Schema.String,
    text: Schema.String,
    agentId: Schema.String,
    model: Schema.String,
    effort: Schema.String,
    /** The thread's picked route; `keepRoute` also stores it on the thread before the turn starts. */
    route: Schema.NullOr(ThreadModelRoute),
    keepRoute: Schema.Boolean,
    files: Schema.Array(Pending),
    correlationId: Schema.String,
    /** The composer's `sendKey`; `''` makes one. */
    idempotencyKey: Schema.String,
    claim: Schema.optionalKey(DraftClaim),
    /** `threads.create` already posted the text as the thread's first message: only the turn is left to start. */
    posted: Schema.optionalKey(Schema.Boolean),
    /** The workspace this thread starts in: made before its first turn runs. */
    workspace: Schema.optionalKey(WorkspaceSetup),
    /** Thread settings the new thread's composer drafted, written on the thread before its first turn. */
    settings: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId, text, agentId, model, effort, route, keepRoute, files, correlationId, idempotencyKey: kept, claim, posted, workspace, settings }) => {
        const idempotencyKey = kept === '' ? Intent.fresh() : kept
        return Effect.gen(function* () {
          const lost = yield* claimFirst(client, claim)
          if (Option.isSome(lost)) return lost.value
          if (workspace !== undefined)
            yield* startChunk.pipe(Effect.flatMap(chunk => chunk.ThreadStart.createWorkspace(client, { threadId, ...workspace, correlationId })))
          const attached =
            files.length === 0 ? [] : yield* attachmentIo.pipe(Effect.flatMap(io => io.uploadAttachments(client, { threadId, files, correlationId })))
          const parts: typeof messagesSend.input.Type.parts = [...(text === '' ? [] : [{ _tag: 'Text' as const, text }]), ...attached]
          if (route !== null && keepRoute)
            yield* pageSettings.of().setThread({ thread: threadId, key: routeSetting, value: route }).pipe(Effect.provideService(KernelClient, client))
          if (posted !== true) yield* client.invoke(messagesSend, { thread: threadId, parts, idempotencyKey }, correlated(correlationId))
          if (settings !== undefined && Object.keys(settings).length > 0)
            yield* startChunk.pipe(Effect.flatMap(chunk => chunk.ThreadStart.settle(client, { threadId, settings, correlationId })))
          const reasoningEffort = decodeEffort(effort)
          const input = {
            threadId,
            idempotencyKey,
            ...(route === null ? {} : { route }),
            ...(agentId === '' ? {} : { agent: agentId }),
            ...(model === '' ? {} : { model }),
            ...(Option.isNone(reasoningEffort) ? {} : { reasoningEffort: reasoningEffort.value }),
          }
          return yield* agentReads
            .of()
            .run(client, input, correlated(correlationId))
            .pipe(
              Effect.map(run => ThreadViewMessage.StartedRun({ runId: run.runId })),
              Effect.catch(error => sendFailed(error, true)),
            )
        }).pipe(Effect.catch(error => sendFailed(error, false, idempotencyKey)))
      }
    }),
  )
}

/** A message sent while a turn runs joins that turn at its next model call; it never starts a second run. */
class SteerTurn extends Command.Service<SteerTurn>()('SteerTurn', {
  args: {
    runId: Schema.String,
    threadId: Schema.String,
    text: Schema.String,
    files: Schema.Array(Pending),
    mode: SteerMode,
    correlationId: Schema.String,
    claim: Schema.optionalKey(DraftClaim),
  },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ runId, threadId, text, files, mode, correlationId, claim }) =>
        claimFirst(client, claim).pipe(
          Effect.flatMap(lost =>
            Option.isSome(lost)
              ? Effect.succeed(lost.value)
              : Effect.gen(function* () {
                  const attachments =
                    files.length === 0 ? [] : yield* attachmentIo.pipe(Effect.flatMap(io => io.uploadAttachments(client, { threadId, files, correlationId })))
                  const result = yield* agentReads.of().steer(
                    client,
                    {
                      runId,
                      text,
                      mode,
                      ...(attachments.length === 0 ? {} : { attachments }),
                      ...(correlationId === '' ? {} : { idempotencyKey: correlationId }),
                    },
                    correlated(correlationId),
                  )

                  return ThreadViewMessage.Steered({
                    runId: result.runId,
                    delivered: result.delivered,
                    messageId: result.messageId ?? '',
                    mode: result.mode ?? mode,
                  })
                }),
          ),
          Effect.catch(error => Effect.succeed(ThreadViewMessage.SteerFailed({ message: describeError(error) }))),
        )
    }),
  )
}

/** One press's sender id: `getRandomValues`, which a phone on plain HTTP over the LAN has (unlike `randomUUID`). */
const senderId = () => `send-${Array.from(globalThis.crypto.getRandomValues(new Uint8Array(12)), byte => byte.toString(16).padStart(2, '0')).join('')}`

/**
 * A message for after the running turn (`agent.queue.add`): it waits in the dock's queue part, unposted, with its
 * pictures and files (stored first, as `SendMessage` stores them, `@ImageN` names kept) and one sender id per press,
 * so a press the server already stored is never stored twice.
 */
class QueueTurn extends Command.Service<QueueTurn>()('QueueTurn', {
  args: {
    threadId: Schema.String,
    text: Schema.String,
    files: Schema.Array(Pending),
    correlationId: Schema.String,
    claim: Schema.optionalKey(DraftClaim),
    /** A press while the last send is still in flight: its answer leaves that send's own ack to settle the composer. */
    whileSending: Schema.optionalKey(Schema.Boolean),
  },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId, text, files, correlationId, claim, whileSending }) =>
        Effect.gen(function* () {
          const lost = yield* claimFirst(client, claim)
          if (Option.isSome(lost)) return lost.value
          const clientId = correlationId === '' ? senderId() : correlationId
          const attachments =
            files.length === 0 ? [] : yield* attachmentIo.pipe(Effect.flatMap(io => io.uploadAttachments(client, { threadId, files, correlationId: clientId })))
          yield* agentReads.of().queue.add(client, { threadId, text, clientId, ...(attachments.length === 0 ? {} : { attachments }) }, correlated(clientId))

          return whileSending === true ? ThreadViewMessage.QueuedMore() : ThreadViewMessage.QueuedMessage()
        }).pipe(
          Effect.catch(error =>
            Effect.succeed(
              whileSending === true
                ? ThreadViewMessage.QueuedMoreFailed({ message: `Could not queue it: ${describeError(error)}`, text, files })
                : ThreadViewMessage.SteerFailed({ message: `Could not queue it: ${describeError(error)}` }),
            ),
          ),
        )
    }),
  )
}

/**
 * Every queued message steered into the running turn, top first, as dshfiles' Cmd+Enter on an empty draft does: they
 * join the turn's next step instead of each opening a turn of its own. A row already taken by the queue ends the walk.
 */
class SteerQueued extends Command.Service<SteerQueued>()('SteerQueued', {
  args: { threadId: Schema.String },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId }) =>
        Effect.gen(function* () {
          // The queue's contract loads with the queue's own changes (`queue-change-run.ts`), not with the page.
          const { QueueChanges } = yield* Effect.promise(() => import('@notrecode/threads/web/queue-change-run'))
          yield* QueueChanges.steer(client, threadId)

          return ThreadViewMessage.QueuedMessage()
        }).pipe(Effect.catch(error => Effect.succeed(ThreadViewMessage.SteerFailed({ message: `Could not steer the queue: ${describeError(error)}` }))))
    }),
  )
}

/** Tells the server the reader saw the thread up to `seq`; the model asks only while the page is in view (`away`). */
class SeeThread extends Command.Service<SeeThread>()('SeeThread', {
  args: { threadId: Schema.String, seq: Schema.Number },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId, seq }) =>
        seenContracts.pipe(
          Effect.flatMap(contracts => client.invoke(contracts.threadsSee, { thread: threadId, seq })),
          Effect.map(seen => ThreadViewMessage.Saw({ seq: seen.seq })),
          Effect.catch(() => Effect.succeed(ThreadViewMessage.SeeFailed())),
        )
    }),
  )
}

/** The server's place for this reader again, after a long absence; a failed read keeps the page's own. */
class ReadPlace extends Command.Service<ReadPlace>()('ReadPlace', {
  args: { threadId: Schema.String },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId }) =>
        seenContracts.pipe(
          Effect.flatMap(contracts => client.invoke(contracts.threadsSeen, { thread: threadId })),
          Effect.map(seen => ThreadViewMessage.ReceivedPlace({ thread: threadId, seq: seen.seq })),
          Effect.catch(() => Effect.succeed(ThreadViewMessage.ReceivedPlace({ thread: threadId, seq: 0 }))),
        )
    }),
  )
}

class InterruptTurn extends Command.Service<InterruptTurn>()('InterruptTurn', {
  args: { runId: Schema.String, force: Schema.Boolean },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ runId, force }) =>
        agentReads
          .of()
          .interrupt(client, { runId, force })
          .pipe(
            Effect.map(stopped => ThreadViewMessage.Interrupted({ runId, state: stopped.state })),
            Effect.catch(failed),
          )
    }),
  )
}

/** The turn Stop did not end yet gets its Force stop once it ran this long past the press. */
const AwaitStop = Command.make('AwaitStop', { args: { runId: Schema.String, millis: Schema.Number } }, ({ runId, millis }) =>
  Effect.as(Effect.sleep(Duration.millis(millis)), ThreadViewMessage.StopOverdue({ runId })),
)

/** What the thread view's Commands need: the page's connection. */
const layer = Layer.mergeAll(
  LoadContext.layer,
  ResolveNames.layer,
  LoadEarlier.layer,
  LoadReplay.layer,
  LoadReplayPage.layer,
  LoadThumb.layer,
  RestoreCopied.layer,
  RefreshImage.layer,
  LoadFull.layer,
  CreateThread.layer,
  SetThreadFolder.layer,
  SendMessage.layer,
  PairMachine.layer,
  CheckFolder.layer,
  SteerTurn.layer,
  QueueTurn.layer,
  SteerQueued.layer,
  SeeThread.layer,
  ReadPlace.layer,
  InterruptTurn.layer,
  RevealImage.layer,
)

type ThreadViewServices =
  | LoadContext
  | LoadReplay
  | LoadReplayPage
  | ResolveNames
  | LoadEarlier
  | LoadThumb
  | SteerQueued
  | RestoreCopied
  | RefreshImage
  | LoadFull
  | CreateThread
  | SetThreadFolder
  | SendMessage
  | PairMachine
  | CheckFolder
  | SteerTurn
  | QueueTurn
  | SeeThread
  | ReadPlace
  | InterruptTurn
  | RevealImage

export interface ThreadViewStep {
  readonly model: ThreadViewModel
  readonly commands: ReadonlyArray<Command.Command<ThreadViewMessage, ThreadViewServices>>
  readonly out?: ThreadViewOut
}

/** Author ids the timeline would draw that this page has neither resolved nor asked for, in one batch (≤200). */
const missingNames = (model: ThreadViewModel, messages: ReadonlyArray<ThreadMessage>) =>
  [
    ...new Set(messages.flatMap(message => (message.author.id in model.names || model.askedNames.includes(message.author.id) ? [] : [message.author.id]))),
  ].slice(0, 200)

/**
 * Thumbnails to fetch: image attachments of `messages` not loaded or requested yet, and the videos an answer shows from
 * its copies (their address, which the page streams from).
 */
const missingThumbs = (thumbs: ThreadViewModel['thumbs'], messages: ReadonlyArray<ThreadMessage>) => [
  ...new Set(
    messages.flatMap(message =>
      message.parts.flatMap(part => {
        if (part._tag === 'ToolResult') return TimelineRead.toolImages(part.output).flatMap(image => (image.uri in thumbs ? [] : [image.uri]))
        return part._tag === 'AttachmentRef' &&
          (Attachments.isImage(part.mediaType) || (part.named !== undefined && part.mediaType.startsWith('video/'))) &&
          !(part.uri in thumbs)
          ? [part.uri]
          : []
      }),
    ),
  ),
]

/** The paths a message names that it carries a copy of or a reason for: the page never reads those itself. */
const coveredPaths = (message: ThreadMessage): ReadonlyArray<string> => [
  ...message.parts.flatMap(part => (part._tag === 'AttachmentRef' && part.named !== undefined ? [part.named] : [])),
  ...TimelineRead.unshown(message).map(item => item.path),
]

const withThumbs = (model: ThreadViewModel, messages: ReadonlyArray<ThreadMessage>): ThreadViewStep => {
  const uris = missingThumbs(model.thumbs, messages)
  // Only a text that shows something in place (`![`) is parsed, so a long thread costs nothing more to open.
  const embeds = messages.flatMap(message => {
    const text = message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])).join('\n')
    return text.includes('![') ? [{ text, skip: coveredPaths(message) }] : []
  })
  return {
    model: { ...model, thumbs: { ...model.thumbs, ...Object.fromEntries(uris.map(uri => [uri, ''])) } },
    commands: [...uris.map(uri => LoadThumb.make({ uri, threadId: model.threadId })), ...(embeds.length === 0 ? [] : [ReadEmbeds.make({ entries: embeds })])],
  }
}

/**
 * Merges a batch by id and sorts once: a snapshot of a long thread arrives as one batch, and upserting it one message
 * at a time copied and re-sorted the whole list per message (10 000 messages froze the page for 3 s).
 */
const upsertAll = (messages: ReadonlyArray<ThreadMessage>, arrived: ReadonlyArray<ThreadMessage>): ReadonlyArray<ThreadMessage> => {
  const byId = new Map(messages.map(message => [message.id, message]))
  for (const next of arrived) byId.set(next.id, next)
  return [...byId.values()].sort((left, right) => left.seq - right.seq)
}

const steerOrder = { queued: 0, delivered: 1, applied: 2 } as const

/** Events can arrive before the steer's own answer: a state never moves back. */
const advanceSteer = (steers: ThreadViewModel['steers'], messageId: string, next: SteerStatus): ThreadViewModel['steers'] => {
  const current = steers[messageId]
  if (messageId === '' || (current !== undefined && steerOrder[current.state] >= steerOrder[next.state])) return steers
  return { ...steers, [messageId]: next }
}

const stepOf = (live: LiveStep, event: { readonly runId: string; readonly step: number }): LiveStep =>
  live.runId === event.runId && live.step === event.step ? live : { runId: event.runId, step: event.step, text: '', reasoning: '', calls: [] }

// A warm keeper may keep tasks alive, but no open call belongs to the next turn.
const idleTurn = (model: ThreadViewModel): ThreadViewModel => ({
  ...model,
  busy: false,
  stopping: null,
  approvalCallId: '',
  toolStatus: Record.filter(model.toolStatus, status => status === 'done' || status === 'failed'),
})

const onAgentEvent = (model: ThreadViewModel, event: AgentEvent): ThreadViewModel => {
  return Match.valueTags(event, {
    StepStarted: (event): ThreadViewModel => ({ ...model, live: stepOf(idleStep, event) }),
    PartialDropped: (event): ThreadViewModel => {
      const live = stepOf(model.live, event)
      return { ...model, live: { ...live, text: '', reasoning: '' } }
    },
    TextDelta: (event): ThreadViewModel => {
      const live = stepOf(model.live, event)
      return { ...model, live: { ...live, text: `${live.text}${event.delta}` } }
    },
    ToolCalled: (event): ThreadViewModel => {
      const live = stepOf(model.live, event)
      return {
        ...model,
        live: { ...live, calls: [...live.calls, { callId: event.callId, operationId: event.operationId, input: event.input }] },
        toolStatus: { ...model.toolStatus, [event.callId]: 'running' },
      }
    },
    ToolFinished: (event): ThreadViewModel => ({
      ...model,
      toolStatus: { ...model.toolStatus, [event.callId]: event.isError ? 'failed' : 'done' },
      approvalCallId: model.approvalCallId === event.callId ? '' : model.approvalCallId,
    }),
    ApprovalNeeded: (event): ThreadViewModel => ({ ...model, toolStatus: { ...model.toolStatus, [event.callId]: 'approval' }, approvalCallId: event.callId }),
    TurnFinished: (): ThreadViewModel => idleTurn(model),
    Interrupted: (): ThreadViewModel => idleTurn(model),
    SteerDelivery: (event): ThreadViewModel => ({ ...model, steers: advanceSteer(model.steers, event.messageId, { state: event.state, mode: event.mode }) }),
    ReasoningDelta: (event): ThreadViewModel => {
      const live = stepOf(model.live, event)
      return { ...model, live: { ...live, reasoning: `${live.reasoning}${event.delta}` } }
    },
    Compacted: (): ThreadViewModel => model,
    StepFinished: (): ThreadViewModel => model,
  })
}

/** A replay draws the thread as it was at the playhead: no live step, no running call, nothing posted after it. */
const itemsOf = (model: ThreadViewModel) => (model.scrub !== null && model.scrub.status === 'ready' ? replayItemsOf(model, model.scrub) : liveItemsOf(model))

const replayItemsOf = (model: ThreadViewModel, scrub: ThreadReplayState) =>
  liveItemsOf({ ...model, messages: ThreadReplays.transcript(scrub), ownSend: null, live: idleStep, toolStatus: {}, busy: false, steers: {} })

const liveItemsOf = (model: ThreadViewModel) => {
  const input: TimelineInput = {
    messages: model.messages,
    live: model.live,
    runId: model.runId,
    toolStatus: model.toolStatus,
    me: model.me,
    defaultAuthor: `agent:${model.agent.id === '' ? model.threadAgent || 'default' : model.agent.id}`,
    busy: model.busy,
    subagentSince: MirroredWorks.workingSince(model),
    waiting: model.waitingOut,
    steers: model.steers,
    names: new Map(Object.entries(model.names)),
    expanded: model.expanded,
    pinned: tool => pageRegistry.of().hasItems(`timeline.card:${tool}`),
    partViews: kind => pageRegistry.of().hasItems(`timeline.part:${kind}`),
    foldsOpen: model.foldsOpen,
    seenThrough: seenThrough(model),
  }
  // A message this page sent shows at once, marked as sending, instead of a bare "Working": a new thread waits seconds
  // for its workspace before the message lands (owner 2026-12-11). A steer joins a running turn and is drawn by its
  // own status.
  return timelineItems(model.ownSend === null ? input : { ...input, sending: model.ownSend })
}

/** A press that arrived while the composer read files waits for them, instead of sending the words alone. */
const heldFrom = (model: ThreadViewModel, held: ThreadViewModel['held']): ThreadViewStep => only({ ...model, held })

/** The message a held press replays once the composer's files are read (`held`). */
const pressHeld = (held: ThreadViewModel['held']): ThreadViewMessage =>
  held === 'queue' ? ThreadViewMessage.SubmittedQueue() : held === 'now' ? ThreadViewMessage.SubmittedNow() : ThreadViewMessage.Submitted({})

const only = (model: ThreadViewModel): ThreadViewStep => ({ model, commands: [] })

/** This thread's attachment row holds something a message carries without words: an empty draft sends it alone. */
const sendsAlone = (model: ThreadViewModel) => model.sendable.some(entry => entry.threadId === model.threadId && entry.count > 0)

/** The shared draft's revision a send of `text` claims; none while the composer is this page's own. */
const claimOf = (model: ThreadViewModel, text: string) =>
  model.shared.draftId === '' ? {} : { claim: { draftId: model.shared.draftId, seq: model.shared.seq, text } }

/**
 * A sent, queued or steered draft: the page's own input, so what others did before it counts as answered. The composer
 * empties at the press, whichever way the draft goes: the answer can take as long as the turn takes to start (a queued
 * message on a thread whose turn ended is posted and its turn started before `agent.queue.add` answers), and a field still
 * holding the words reads as a press that did nothing. A send that fails puts them back (`restoredFrom`).
 */
const sendingFrom = (model: ThreadViewModel, files: ThreadViewModel['pending'] = []): ThreadViewModel => ({
  ...model,
  sending: { draft: model.draft, files },
  draft: '',
  pending: model.pending.filter(file => !files.includes(file)),
  guard: null,
})

/** A draft pressed into the queue: it leaves the composer and shows at once as the queue card's pending row. */
const queuingFrom = (model: ThreadViewModel, text: string, files: ThreadViewModel['pending']): ThreadViewModel => ({
  ...sendingFrom(model, files),
  queuing: [...model.queuing, { text, files, settled: false }],
})

/** The queue refused the pressed draft (or another person's send took it): its pending row goes. */
const unqueued = (model: ThreadViewModel): ThreadViewModel => ({ ...model, queuing: model.queuing.filter(entry => entry.settled) })

/** A send that starts a turn (not a steer into one): the message also shows in the timeline at once (`ownSend`). */
const sendingFresh = (model: ThreadViewModel): ThreadViewModel => ({
  ...sendingFrom(model, model.pending),
  ownSend: { after: model.messages.at(-1)?.seq ?? 0, text: model.draft.trim(), files: model.pending },
})

/** A send that did not land: its words and pictures go back into the composer, before whatever was typed since. */
const restoredFrom = (model: ThreadViewModel): ThreadViewModel => {
  const sent = model.sending
  if (sent === null) return model
  return {
    ...model,
    ownSend: null,
    draft: model.draft.trim() === '' || sent.draft === '' ? `${sent.draft}${model.draft}` : `${sent.draft}\n${model.draft}`,
    pending: [...sent.files, ...model.pending.filter(file => !sent.files.includes(file))],
  }
}

/** The send was answered: the field holds only what was typed since the press; files nobody posted come back. */
const sentFrom = (model: ThreadViewModel, postedFiles = true): ThreadViewModel => {
  const sent = model.sending
  return {
    ...model,
    sending: null,
    pending: sent === null || postedFiles ? model.pending : [...sent.files, ...model.pending],
    error: '',
    others: null,
    guard: null,
    sentBy: null,
  }
}

/**
 * A steer of a shared draft right after another person sent or edited (D18: what changed since this page last sent, not
 * a timer) waits for the person's answer on an inline line: Steer anyway or Queue.
 */
const guarded = (model: ThreadViewModel, mode: typeof SteerMode.Type): ThreadViewStep | undefined =>
  model.shared.draftId === '' || model.others === null
    ? undefined
    : { model: { ...model, guard: { ...model.others, now: 0, mode } }, commands: [RaiseGuard.make()] }

/**
 * A draft with pictures or files sent to the queue while a turn runs (`SubmittedQueue`, the queue button), or a draft
 * of annotations alone: the whole message waits in the queue and is posted, pictures included, as the next turn. The
 * draft clears once the queue answered (`QueuedMessage`).
 */
const queuedWithFiles = (model: ThreadViewModel, correlationId: string): ThreadViewStep => {
  const text = model.draft.trim()
  if (model.sending !== null || model.threadId === '') return only(model)
  return {
    model: queuingFrom(model, text, model.pending),
    commands: [QueueTurn.make({ threadId: model.threadId, text, files: model.pending, correlationId, ...claimOf(model, text) })],
  }
}

/**
 * A draft of annotations alone while a turn runs: it goes to the queue, which takes the drafts with it (the annotations
 * plugin's `agent.queue.add` prepare).
 */
const annotationsAlone = (model: ThreadViewModel) => model.busy && model.draft.trim() === '' && model.pending.length === 0 && sendsAlone(model)

const steerNow = (model: ThreadViewModel, correlationId: string): ThreadViewStep => {
  if (model.busy && annotationsAlone(model)) return queuedWithFiles(model, correlationId)
  const text = model.draft.trim()
  if (model.busy && model.pending.length > 0 && model.runId !== '' && model.sending === null)
    return (
      guarded(model, 'now') ?? {
        model: sendingFrom(model, model.pending),
        commands: [
          SteerTurn.make({
            runId: model.runId,
            threadId: model.threadId,
            text,
            files: model.pending,
            mode: 'now',
            correlationId,
            ...claimOf(model, text),
          }),
        ],
      }
    )
  // An empty draft over a running turn steers the whole queue into it (dshfiles' Cmd+Enter).
  if (text === '' && model.busy && model.sending === null && model.threadId !== '') return { model, commands: [SteerQueued.make({ threadId: model.threadId })] }
  if (model.sending !== null || text === '' || !model.busy || model.runId === '') return only(model)
  return (
    guarded(model, 'now') ?? {
      model: sendingFrom(model),
      commands: [SteerTurn.make({ runId: model.runId, threadId: model.threadId, text, files: [], mode: 'now', correlationId, ...claimOf(model, text) })],
    }
  )
}

/**
 * The agent and model a send names: none while the composer only shows the listed default, so the server starts the
 * thread on the installation's route ("Use for new threads") rather than on a default agent that has no model.
 */
const askedAgent = (model: ThreadViewModel): ThreadViewModel['agent'] =>
  !model.agentPicked && model.agent.id === model.defaultAgent.id && model.agent.model === model.defaultAgent.model ? { id: '', model: '' } : model.agent

/**
 * The thread's agent profile: this page's pick, else the one stored on the thread (`agents.ofThread`) when it is a
 * profile and not the default; `''` runs the default profile.
 */
const roleOf = (model: ThreadViewModel): string => {
  if (model.role !== null) return model.role
  return model.profiles.includes(model.threadAgent) && model.threadAgent !== model.defaultAgent.id ? model.threadAgent : ''
}

/** Who a send names: the role when there is one (its turn keeps the model route), else the picked runtime or agent. */
const sentAgent = (model: ThreadViewModel): ThreadViewModel['agent'] => {
  const role = roleOf(model)
  const asked = askedAgent(model)
  return role === '' ? asked : { id: role, model: model.route === null ? '' : asked.model }
}

/**
 * A press while the last send is still unanswered: Send already emptied the field, so what it holds now (and the files
 * added since) goes to the thread's queue in order instead of being dropped. A press with nothing new does nothing.
 */
const queuedWhileSending = (model: ThreadViewModel, correlationId: string): ThreadViewStep => {
  if (model.sending === null || model.threadId === '') return only(model)
  const text = model.draft.trim()
  if (text === '' && model.pending.length === 0) return only(model)
  return {
    model: { ...model, draft: '', pending: [] },
    commands: [QueueTurn.make({ threadId: model.threadId, text, files: model.pending, correlationId, whileSending: true })],
  }
}

const submitted = (model: ThreadViewModel, correlationId: string): ThreadViewStep => {
  if (model.sending !== null) return queuedWhileSending(model, correlationId)
  if (model.busy && annotationsAlone(model)) return queuedWithFiles(model, correlationId)
  const text = model.draft.trim()
  if (model.busy && model.pending.length > 0 && model.runId !== '')
    return (
      guarded(model, 'next-step') ?? {
        model: sendingFrom(model, model.pending),
        commands: [
          SteerTurn.make({
            runId: model.runId,
            threadId: model.threadId,
            text,
            files: model.pending,
            mode: 'next-step',
            correlationId,
            ...claimOf(model, text),
          }),
        ],
      }
    )
  if ((text === '' && (model.busy || (model.pending.length === 0 && !sendsAlone(model)))) || (model.busy && model.runId === '')) return only(model)
  if (model.busy)
    return (
      guarded(model, 'next-step') ?? {
        model: sendingFrom(model),
        commands: [
          SteerTurn.make({ runId: model.runId, threadId: model.threadId, text, files: [], mode: 'next-step', correlationId, ...claimOf(model, text) }),
        ],
      }
    )
  // A new thread keeps its files pending until it exists; `CreatedThread` sends them.
  if (model.threadId === '')
    return {
      model: { ...sendingFresh(model), busy: true, elsewhere: null },
      commands: [
        CreateThread.make({
          text,
          title: text === '' ? (model.pending[0]?.name ?? 'Files') : text,
          project: model.project,
          start: model.start,
          settings: model.drafted,
          correlationId,
          textOnly: model.pending.length === 0,
        }),
      ],
    }
  return {
    // The previous run is over: a run id set again means this send's run, or another page's that won the revision. Its
    // step goes too, or the finished turn reads as running until the new one starts and its footer blinks out and back.
    model: { ...sendingFresh(model), busy: true, runId: '', live: idleStep },
    commands: [
      SendMessage.make({
        threadId: model.threadId,
        text,
        agentId: sentAgent(model).id,
        model: sentAgent(model).model,
        effort: model.effort,
        route: model.route,
        keepRoute: false,
        files: model.pending,
        correlationId,
        idempotencyKey: model.sendKey,
        ...(model.setup === null ? {} : { workspace: model.setup }),
        ...claimOf(model, text),
      }),
    ],
  }
}

/** Asks for the name of a participant the page has none for, once (a guard line or a "sent by" line names them). */
const nameOf = (model: ThreadViewModel, participant: string): ThreadViewStep =>
  participant === '' || model.replay || participant in model.names || model.askedNames.includes(participant)
    ? only(model)
    : { model: { ...model, askedNames: [...model.askedNames, participant] }, commands: [ResolveNames.make({ ids: [participant] })] }

/** Another person's message arrived live: a steer after it asks first. Snapshots are history, not news. */
const othersFrom = (model: ThreadViewModel, event: MessagesEvent): ThreadViewModel => {
  if (event._tag !== 'Delta' || model.me === '') return model
  const author = event.message.author
  return author.kind !== 'human' || author.id === model.me ? model : { ...model, others: { participant: author.id, kind: 'sent', at: event.message.at } }
}

/**
 * The server's copy of this page's send shows the pictures the person picked, by their bytes, until nothing: its
 * thumbnails would otherwise blank the pictures the sending bubble already showed while they load.
 */
const sentThumbs = (model: ThreadViewModel, arrived: ReadonlyArray<ThreadMessage>): Record<string, string> => {
  const sent = model.ownSend
  if (sent === null) return {}
  const echoes = (message: ThreadMessage) => message.seq > sent.after && message.author.kind === 'human' && (model.me === '' || message.author.id === model.me)
  const echo = arrived.find(echoes)
  if (echo === undefined || model.messages.some(echoes)) return {}
  const picked = sent.files.filter(file => Attachments.isImage(file.mediaType))
  const posted = echo.parts.flatMap(part => (part._tag === 'AttachmentRef' && Attachments.isImage(part.mediaType) ? [part] : []))
  return Object.fromEntries(
    posted.flatMap((part, index) => {
      const file = (part.imageRef === undefined ? undefined : picked.find(each => each.imageRef === part.imageRef)) ?? picked[index]
      return file === undefined ? [] : [[part.uri, file.dataUrl]]
    }),
  )
}

const receivedMessages = (model: ThreadViewModel, event: MessagesEvent): ThreadViewStep => {
  const arrived = event._tag === 'Snapshot' ? event.messages : [event.message]
  // A bounded snapshot after a reopen can start past the cached rows: keep them only when they reach its page.
  const pageStart = event._tag === 'Snapshot' ? event.earlier : undefined
  const reaches = pageStart === undefined || pageStart === null || model.messages.some(item => item.seq >= pageStart - 1)
  const kept = reaches ? model.messages : model.messages.filter(item => item.seq >= pageStart)
  // A resumed watch (a redialed socket) pages from its cursor, so its `earlier` says nothing of the pages before the
  // cached rows: while those rows stay the oldest loaded, the page before them is still theirs to read.
  const cachedOldest = kept[0]?.seq
  const keepsCursor = cachedOldest !== undefined && cachedOldest < (arrived[0]?.seq ?? Number.POSITIVE_INFINITY)
  // A resumed watch snapshots only the messages after its cursor, so merge by id instead of replacing. The notice stays:
  // a new thread's first snapshot can land after its send failed, and holds the very message that got no answer.
  const loaded = withThumbs(
    {
      ...model,
      messages: upsertAll(kept, arrived),
      earlier: event._tag === 'Snapshot' && !keepsCursor ? (event.earlier ?? null) : model.earlier,
      thumbs: { ...sentThumbs(model, arrived), ...model.thumbs },
      snapshotted: model.snapshotted || event._tag === 'Snapshot',
    },
    arrived,
  )
  // A playback has no participants service to ask, and its archive holds no answer: it keeps the participant ids
  // the recording named. Asking would generate a message the recording never witnessed, so the run would stop as a
  // divergence (`replay/player.ts`) over a label that is only decorative.
  const nameless = loaded.model.replay ? [] : missingNames(loaded.model, arrived)
  // Following: a reply drawn as it arrives moves the place at once, so no line shows while the report is on its way.
  const place = loaded.model.seen
  const follows = place.thread === loaded.model.threadId && place.line === 'follow' && loaded.model.away === null
  const newest = loaded.model.messages.at(-1)?.seq ?? 0
  const seen = reportSeen({
    ...loaded.model,
    askedNames: [...loaded.model.askedNames, ...nameless],
    seen: follows ? { ...place, seq: Math.max(place.seq, newest) } : place,
  })
  return {
    model: seen.model,
    commands: [...loaded.commands, ...(nameless.length === 0 ? [] : [ResolveNames.make({ ids: nameless })]), ...seen.commands],
  }
}

/**
 * Reports the newest message shown once this thread's place was read (reporting before would erase the "Since you left"
 * line the open is about to draw). A replay reads a recording, not the thread: it reports nothing.
 */
const reportSeen = (current: ThreadViewModel): ThreadViewStep => {
  const model = settleLine(current)
  const newest = model.messages.reduce((top, item) => Math.max(top, item.seq), 0)
  if (model.replay || model.away !== null || model.threadId === '' || model.seen.thread !== model.threadId || newest <= model.reported) return only(model)
  return { model, commands: [SeeThread.make({ threadId: model.threadId, seq: newest })] }
}

/** Messages an open reads back to reach its "Since you left" line; a place older than that opens on the oldest read. */
const lineReach = 1_000

/**
 * Zulip lands on the first unread message however far back it is: while the reader's place is older than the loaded
 * tail, the page before it is read, and once the line is loaded every row read is drawn (at most `lineReach`).
 */
const reachLine = (step: ThreadViewStep): ThreadViewStep => seekMessage(reachUnread(step))

/**
 * Telegram's and Slack's jump to an old message: while the message a jump waits for is older than the loaded pages, the
 * page before is read (one read at a time, shared with the unread line's); once it is loaded, the window grows to draw
 * its row and the row is revealed. A thread whose first message is loaded without it reveals what it can.
 */
const seekMessage = (step: ThreadViewStep): ThreadViewStep => {
  const model = step.model
  const seek = model.seek
  if (seek === null || model.messages.length === 0) return step
  if (seek.seq !== undefined && seek.messageId === '') {
    const target = seek.seq
    // The page holding the place is read first; then the newest message the timeline draws at or before it.
    if ((model.messages[0]?.seq ?? 0) > target && model.earlier !== null)
      return step.commands.some(command => command.name === 'LoadEarlier')
        ? step
        : { ...step, commands: [...step.commands, LoadEarlier.make({ threadId: model.threadId, cursor: model.earlier, opened: model.opened })] }
    const before = new Set(model.messages.filter(item => item.seq <= target).map(item => item.id))
    const drawn = rowsOf(model).findLast(item => (item._tag === 'User' || item._tag === 'Prose') && before.has(item.messageId))
    const messageId = drawn === undefined || (drawn._tag !== 'User' && drawn._tag !== 'Prose') ? undefined : drawn.messageId
    if (messageId === undefined) return { ...step, model: { ...model, seek: null } }
    return seekMessage({ ...step, model: { ...model, seek: { messageId, root: seek.root, wash: seek.wash } } })
  }
  const loaded = model.messages.some(item => item.id === seek.messageId)
  if (!loaded && model.earlier !== null)
    return step.commands.some(command => command.name === 'LoadEarlier')
      ? step
      : { ...step, commands: [...step.commands, LoadEarlier.make({ threadId: model.threadId, cursor: model.earlier, opened: model.opened })] }
  const rows = rowsOf(model)
  const at = rows.findIndex(item => (item._tag === 'User' || item._tag === 'Prose') && item.messageId === seek.messageId)
  const below = at === -1 ? 0 : rows.slice(at).filter(item => item._tag !== 'Divider' && item._tag !== 'Since').length
  return {
    ...step,
    model: { ...model, seek: null, shown: Math.max(model.shown, below) },
    commands: [...step.commands, RevealMessage.make({ root: seek.root, messageId: seek.messageId, wash: seek.wash })],
  }
}

/** The scopes the segmented control shows after one press: All selects every kind (again, back to the default two), a kind toggles. */
const scopedKinds = (current: ReadonlyArray<FindKind>, kind: 'all' | FindKind): ReadonlyArray<FindKind> => {
  if (kind === 'all') return current.length === 3 ? [...FindInThread.defaultKinds] : ['user', 'agent', 'tools']
  if (current.includes(kind)) return current.filter(each => each !== kind)
  return [...current, kind]
}

/** One match's identity across a recomputed answer: a page read above the matches must not move the bar off its match. */
const findKeyOf = (match: FindMatch): string => `${match.messageId}|${match.callId}|${String(match.occurrence)}`

/** The newest message this view holds: where a search starts, and dshfiles' "reader's place". */
const newestSeq = (model: ThreadViewModel): number => model.messages.at(-1)?.seq ?? 0

/**
 * The bar's matches over the messages this view holds now, with the current match kept when `anchor` names it (a page
 * read above the matches, a new message below) or, for a new query or toggle, the newest match at the reader's place.
 */
const locatedFind = (model: ThreadViewModel, find: FindState, anchor: FindMatch | undefined): FindState => {
  const answer = FindInThread.matches({ messages: model.messages, query: find.query, kinds: find.kinds })
  const kept = anchor === undefined ? -1 : answer.matches.findIndex(match => findKeyOf(match) === findKeyOf(anchor))
  const index = kept === -1 ? FindInThread.initialIndex({ matches: answer.matches, readerSeq: newestSeq(model) }) : kept
  return { ...find, matches: answer.matches, truncated: answer.truncated, index }
}

/** The bar's state as a page just landed: its matches recomputed, and the page before read while the thread has more. */
const findAfterLoad = (step: ThreadViewStep): ThreadViewStep => {
  const model = step.model
  if (!model.find.open) return step
  const anchor = model.find.matches[model.find.index]
  const find = locatedFind(model, { ...model.find, loading: model.earlier !== null }, anchor)
  const refreshed = anchor === undefined && find.matches.length > 0 ? findJump({ ...model, find }, find) : only({ ...model, find })
  return findRead({ ...refreshed, commands: [...step.commands, ...refreshed.commands] })
}

/** Reads the whole thread for the bar: one page before the loaded window at a time, shared with a seek's read. */
const findRead = (step: ThreadViewStep): ThreadViewStep => {
  const model = step.model
  if (!model.find.open || model.earlier === null || model.replay) return step
  if (step.commands.some(command => command.name === 'LoadEarlier')) return step
  return {
    ...step,
    model: { ...model, find: { ...model.find, loading: true } },
    commands: [...step.commands, LoadEarlier.make({ threadId: model.threadId, cursor: model.earlier, opened: model.opened })],
  }
}

/** Moves the bar to its current match: a message is scrolled to and washed, a tool call's row opened and washed. */
const findJump = (model: ThreadViewModel, find: FindState): ThreadViewStep => {
  const match = find.matches[find.index]
  if (match === undefined) return only({ ...model, find, seek: null })
  if (match.callId !== '')
    return {
      model: { ...model, find, expanded: model.expanded.includes(match.callId) ? model.expanded : [...model.expanded, match.callId] },
      commands: [RevealCall.make({ root: scopedId('thread-scroll'), callId: match.callId })],
    }
  // Only scrolled to: the find marks paint the match itself, and a wash over the whole message hid it for 1.6 s
  // (owner 2026-12-11: "it highlights the whole source text, then after a while what's needed").
  return seekMessage(only({ ...model, find, seek: { messageId: match.messageId, root: scopedId('thread-scroll'), wash: false } }))
}

const reachUnread = (step: ThreadViewStep): ThreadViewStep => {
  const model = step.model
  const seen = model.seen
  const oldest = model.messages[0]?.seq
  if (model.replay || oldest === undefined || seen.thread !== model.threadId || seen.seq === 0 || seen.line === 'follow') return step
  if (oldest > seen.seq && model.earlier !== null)
    return model.messages.length >= lineReach
      ? step
      : { ...step, commands: [...step.commands, LoadEarlier.make({ threadId: model.threadId, cursor: model.earlier, opened: model.opened })] }
  const rows = rowsOf(model).length
  return rows > model.shown ? { ...step, model: { ...model, shown: rows } } : step
}

/**
 * The open decides its line once it holds both its place and its first snapshot: replies past the place were missed, and
 * whatever arrives after is read live. Deciding later, at the first report's answer, counted a reply drawn meanwhile (a
 * busy run's next tool row) as missed.
 */
const settleLine = (model: ThreadViewModel): ThreadViewModel => {
  const seen = model.seen
  if (!model.snapshotted || seen.thread !== model.threadId || seen.line !== 'pending') return model
  // A thread this reader never read (place 0: an import, a thread shared with them) opens with nothing to mark: holding
  // place 0 drew no line and kept every later absence from drawing one.
  const missed = seen.seq > 0 && model.messages.some(item => item.seq > seen.seq && item.author.id !== model.me)
  return { ...model, seen: missed ? { ...seen, line: 'hold' } : { ...seen, seq: Math.max(seen.seq, newestSeq(model)), line: 'follow' } }
}

/** The place after a report landed: an open with replies past it holds its line, a page that reads on follows. */
const sawUpTo = (model: ThreadViewModel, seq: number): ThreadViewModel['seen'] => {
  const seen = model.seen
  if (seen.thread !== model.threadId || seen.line === 'hold') return seen
  const opensOnLine = seen.line === 'pending' && seen.seq > 0 && model.messages.some(item => item.seq > seen.seq && item.author.id !== model.me)
  return opensOnLine ? { ...seen, line: 'hold' } : { ...seen, seq: Math.max(seen.seq, seq), line: 'follow' }
}

/**
 * How long the page must be out of view before what arrived meanwhile gets a "Since you left" line (owner 2026-12-14:
 * the line showed up while the thread was in front of them). A glance at another tab, a window covering the browser for
 * a moment, is not leaving.
 */
const awayAfter = 2 * 60_000

/** Back in view after a short absence, or with the place already held: the page reads on and reports what it shows. */
const readOn = (model: ThreadViewModel): ThreadViewStep => {
  const seen = model.seen
  const follows = seen.thread === model.threadId && seen.line === 'follow'
  return reportSeen({ ...model, away: null, seen: follows ? { ...seen, seq: Math.max(seen.seq, newestSeq(model)) } : seen })
}

/**
 * Back from a long absence: the replies past the place are missed, unless another tab or device read them meanwhile.
 * The server's place is read first; the page stays away (reporting nothing) until it answers.
 */
const returned = (model: ThreadViewModel, at: number): ThreadViewStep => {
  if (model.away === null) return reportSeen(model)
  if (model.replay || at - model.away < awayAfter || model.seen.thread !== model.threadId || model.seen.line === 'hold') return readOn(model)
  return { model, commands: [ReadPlace.make({ threadId: model.threadId })] }
}

const placed = (model: ThreadViewModel, thread: string, seq: number): ThreadViewStep => {
  if (thread !== model.threadId || model.seen.thread !== model.threadId || model.away === null) return only(model)
  const place = Math.max(model.seen.seq, seq)
  const missed = model.messages.some(item => item.seq > place && item.author.id !== model.me)
  return reportSeen({
    ...model,
    away: null,
    seen: missed ? { ...model.seen, seq: place, line: 'hold' } : { ...model.seen, seq: Math.max(place, newestSeq(model)), line: 'follow' },
  })
}

/** Replay mode's step, its effects turned into this view's Commands; an edit or a tool call opens its row as a reveal does. */
const replayed = (model: ThreadViewModel, event: ThreadReplayEvent): ThreadViewStep => {
  if (model.threadId === '' || model.replay) return only(model)
  const stepped = ThreadReplays.step(model.scrub, event)
  const effected = stepped.effects.reduce<ThreadViewStep>(
    (done, effect) => {
      return Match.valueTags(effect, {
        Load: (effect): ThreadViewStep => ({ ...done, commands: [...done.commands, LoadReplay.make({ threadId: model.threadId, at: effect.at })] }),
        Page: (effect): ThreadViewStep => ({ ...done, commands: [...done.commands, LoadReplayPage.make({ threadId: model.threadId, seq: effect.seq })] }),
        Url: (effect): ThreadViewStep => ({ ...done, commands: [...done.commands, WriteReplayUrl.make({ at: effect.at })] }),
        Reveal: (effect): ThreadViewStep => {
          const revealed = update(done.model, ThreadViewMessage.RevealedTool({ callId: effect.callId, root: 'thread-scroll' }))
          return { ...done, model: revealed.model, commands: [...done.commands, ...revealed.commands] }
        },
      })
    },
    { model: { ...model, scrub: stepped.state }, commands: [] },
  )
  return event._tag === 'Loaded' ? askReplayNames(effected, event.replay.markers) : effected
}

/** The people a replay's markers name that the page has not resolved yet: Who reads names, never participant ids. */
const askReplayNames = (step: ThreadViewStep, markers: ReadonlyArray<{ readonly actor: string }>): ThreadViewStep => {
  const ids = [
    ...new Set(
      markers.flatMap(marker =>
        marker.actor.startsWith('agent:') || marker.actor.startsWith('run:') || marker.actor in step.model.names || step.model.askedNames.includes(marker.actor)
          ? []
          : [marker.actor],
      ),
    ),
  ].slice(0, 200)
  return ids.length === 0
    ? step
    : { ...step, model: { ...step.model, askedNames: [...step.model.askedNames, ...ids] }, commands: [...step.commands, ResolveNames.make({ ids })] }
}

const update = (model: ThreadViewModel, message: ThreadViewMessage): ThreadViewStep => {
  return Match.valueTags(message, {
    // The `@` stays the character the person typed, at the caret they typed it in: the completion reads this draft from
    // the field itself (`mention-composer.ts`), so a keystroke costs the page nothing but the draft it records.
    RestoredQueued: (message): ThreadViewStep => {
      const restored = ImageDraft.restore({ draft: model.draft, pending: model.pending, text: message.text, items: message.files })
      return only({ ...model, ...restored, draftCaret: { value: restored.draft, offset: restored.draft.length }, sentBy: null })
    },
    UpdatedDraft: (message): ThreadViewStep =>
      only({
        ...model,
        draft: message.value,
        composerTyped: false,
        draftCaret: null,
        pending: ImageDraft.retain({ pending: model.pending, draft: message.value }),
        // Another page's send clears the shared field too: only a new draft ends the "sent by" line.
        sentBy: message.value === '' ? model.sentBy : null,
        guard: message.value.trim() === '' ? null : model.guard,
      }),
    ComposerTyped: (message): ThreadViewStep =>
      only({
        ...model,
        draft: message.value,
        composerTyped: true,
        draftCaret: null,
        pending: ImageDraft.retain({ pending: model.pending, draft: message.value }),
        sentBy: message.value === '' ? model.sentBy : null,
        guard: message.value.trim() === '' ? null : model.guard,
      }),
    GotAnswering: (message): ThreadViewStep => only({ ...model, answering: message.as }),
    SharedRevision: (message): ThreadViewStep => only({ ...model, shared: { draftId: message.draftId, seq: message.seq } }),
    EditedByOther: (message): ThreadViewStep => {
      const others = { participant: message.participant, kind: 'edited' as const, at: message.at }
      // An edit named after the fact (its caret arrived behind it) names a line already held for it.
      const guard =
        model.guard !== null && model.guard.participant === '' && model.guard.at === message.at
          ? { ...model.guard, participant: message.participant }
          : model.guard
      return nameOf({ ...model, others, guard }, message.participant)
    },
    // A run id set since the press is the winner's run, already followed: the page stays busy with it.
    SentByOther: (message): ThreadViewStep =>
      nameOf(
        {
          ...unqueued(sentFrom(model, false)),
          ownSend: null,
          sentBy: { participant: message.participant, at: message.at },
          busy: model.busy && model.runId !== '',
        },
        message.participant,
      ),
    RaisedGuard: (message): ThreadViewStep => only(model.guard === null ? model : { ...model, guard: { ...model.guard, now: message.now } }),
    Recalled: (message): ThreadViewStep => {
      const next = PromptRecall.step({ draft: model.draft, recall: model.recall, step: message.step, prompts: PromptRecall.prompts(model.messages) })
      return only(next === null ? model : { ...model, ...next })
    },
    // Only a thread that does not exist yet picks where it runs: a thread never moves.
    ChoseFolder: (message): ThreadViewStep =>
      model.threadId === ''
        ? {
            model: { ...model, project: message.project, folderMissing: '', start: { ...model.start, vcs: null } },
            commands: [KeepStart.make({ project: message.project, host: model.start.host })],
          }
        : only(model),
    KeptStart: (): ThreadViewStep => only(model),
    AskedFolder: (): ThreadViewStep => (model.threadId === '' ? only(model) : { model, commands: [OpenFolderPicker.make()] }),
    // Only a thread with no folder takes one; `threads.setProject` refuses a thread that already works in a folder.
    SetFolder: (message): ThreadViewStep =>
      model.threadId === '' || message.project === ''
        ? only(model)
        : { model: { ...model, error: '' }, commands: [SetThreadFolder.make({ threadId: model.threadId, project: message.project })] },
    FolderSet: (message): ThreadViewStep =>
      only(message.error === '' ? { ...model, folderSet: model.folderSet + 1 } : { ...model, error: `The folder was not set: ${message.error}` }),
    ChoseWhere: (message): ThreadViewStep =>
      only(model.threadId === '' ? { ...model, start: { ...model.start, mode: message.mode, base: message.base } } : model),
    // A folder is a path on one machine: another host starts again from its own folder.
    ChoseHost: (message): ThreadViewStep =>
      model.threadId === '' && message.host !== model.start.host
        ? {
            model: { ...model, project: '', start: { mode: 'folder', base: '', host: message.host, vcs: null } },
            commands: [KeepStart.make({ project: '', host: message.host })],
          }
        : only(model),
    // Only a thread that does not exist yet picks where it runs, so only the new-thread page adds a folder or a machine.
    OpenedAdd: (message): ThreadViewStep =>
      only(model.threadId === '' ? { ...model, adding: { flow: message.flow, source: message.source, parent: message.parent } } : model),
    ConnectMachine: (message): ThreadViewStep => ({
      model: { ...model, adding: null, machineDraft: message.draft, connecting: { name: message.name, failed: false, error: '' } },
      commands: [PairMachine.make({ name: message.name, url: message.url, code: message.code })],
    }),
    // A paired computer is picked; the folder the page had chosen stays when that computer can open it (Sol, r37 #7).
    ConnectedMachine: (message): ThreadViewStep => {
      if (message.error !== '') return only({ ...model, connecting: { name: message.name, failed: true, error: message.error } })
      const paired = { ...model, connecting: null, machineDraft: emptyMachineDraft }
      if (model.threadId !== '' || model.project === '') return update(paired, ThreadViewMessage.ChoseHost({ host: message.name }))
      return {
        model: { ...paired, start: { mode: 'folder', base: '', host: message.name, vcs: null } },
        commands: [CheckFolder.make({ host: message.name, project: model.project })],
      }
    },
    CheckedFolder: (message): ThreadViewStep => {
      if (message.host !== model.start.host || message.project !== model.project) return only(model)
      if (message.reachable) return { model, commands: [KeepStart.make({ project: model.project, host: model.start.host })] }
      return {
        model: { ...model, project: '', folderMissing: message.project },
        commands: [KeepStart.make({ project: '', host: model.start.host })],
      }
    },
    AnsweredHostMenu: (): ThreadViewStep => only(model.reopenHost ? { ...model, reopenHost: false } : model),
    PressedChooseFolder: (): ThreadViewStep => ({ model, commands: [OpenFolderPicker.make()] }),
    // A cloned folder is picked on the machine it was cloned on; a paired machine is picked and starts from its own folder.
    ClosedAdd: (message): ThreadViewStep => {
      const flow = model.adding?.flow
      const closed = {
        ...model,
        adding: null,
        // The refusal was shown under the fields: closing the form puts it away.
        connecting: flow === 'machine' && model.connecting?.failed === true ? null : model.connecting,
        reopenHost: flow === 'machine' && message.back === true ? true : model.reopenHost,
        hostMenuOpened: flow === 'machine' && message.back === true ? model.hostMenuOpened + 1 : model.hostMenuOpened,
        machineDraft: flow === 'machine' ? (message.machineDraft ?? emptyMachineDraft) : model.machineDraft,
        cloneDraft: flow === 'clone' ? (message.cloneDraft ?? emptyCloneDraft) : model.cloneDraft,
      }
      if (flow === 'clone' && message.back === true) return { model: closed, commands: [OpenFolderPicker.make()] }
      if (message.result === '' || flow === undefined) return only(closed)
      return update(
        closed,
        flow === 'clone' ? ThreadViewMessage.ChoseFolder({ project: message.result }) : ThreadViewMessage.ChoseHost({ host: message.result }),
      )
    },
    // An answer for a folder or host the page has left since is dropped.
    LoadedStart: (message): ThreadViewStep =>
      only(
        model.threadId === '' && message.project === model.project && message.host === model.start.host
          ? { ...model, start: { ...model.start, vcs: message.vcs, mode: message.vcs === null ? 'folder' : message.mode, base: message.base } }
          : model,
      ),
    StartedElsewhere: (message): ThreadViewStep =>
      only({ ...sentFrom(model), ownSend: null, busy: false, elsewhere: { host: message.host, threadId: message.threadId, link: message.link } }),
    ShowedEarlier: (): ThreadViewStep => {
      // A page that already holds hidden rows draws them; once none are left, the page before it is read on demand.
      const hidden = windowItems({ items: rowsOf(model), shown: model.shown }).earlier
      if (hidden > 0 || model.earlier === null) return only({ ...model, shown: model.shown + timelinePage })
      return { model, commands: [LoadEarlier.make({ threadId: model.threadId, cursor: model.earlier, opened: model.opened })] }
    },
    SubmittedNow: (): ThreadViewStep => (model.preparing > 0 ? heldFrom(model, 'now') : steerNow(model, '')),
    Submitted: (message): ThreadViewStep => {
      if (model.preparing > 0) return heldFrom(model, 'send')
      if (message.anyway !== true) return submitted(model, message.correlationId ?? '')
      // Steer anyway: the person answered the guard, in the way they first asked.
      const answered = { ...model, others: null, guard: null }
      return model.guard?.mode === 'now' ? steerNow(answered, message.correlationId ?? '') : submitted(answered, message.correlationId ?? '')
    },
    CreatedThread: (message): ThreadViewStep => {
      // The draft this page kept for the New thread page follows the thread its first message created: the ack then
      // clears it under that thread's id, and the next New thread starts empty (QA 2026-12-11 row 5).
      Drafts.move('', message.threadId)
      const settings = model.drafted
      const setup = message.setup ?? null
      return {
        model: { ...model, threadId: message.threadId, title: message.title, drafted: {}, setup },
        commands: [
          SendMessage.make({
            threadId: message.threadId,
            text: message.text,
            agentId: sentAgent(model).id,
            model: sentAgent(model).model,
            effort: model.effort,
            route: model.route,
            keepRoute: true,
            files: model.sending?.files ?? model.pending,
            correlationId: message.correlationId,
            idempotencyKey: model.sendKey,
            posted: message.posted,
            ...(setup === null ? {} : { workspace: setup }),
            ...(Object.keys(settings).length === 0 ? {} : { settings }),
          }),
        ],
        out: { _tag: 'ThreadCreated', threadId: message.threadId },
      }
    },
    PickFiles: (): ThreadViewStep => ({ model, commands: [HtmlFiles.pick(picked => ThreadViewMessage.GotFiles({ files: picked.files }), { multiple: true })] }),
    GotFiles: (message): ThreadViewStep =>
      message.files.length === 0 || (model.busy && model.threadId === '')
        ? only(model)
        : {
            model: { ...model, preparing: model.preparing + 1 },
            commands: [ReadFiles.make({ files: message.files.slice(0, maxPending - model.pending.length), threadId: model.threadId })],
          },
    // A copied message's files come back as attachments, as a paste of the files themselves would bring them (its words
    // are already in the draft, and its quotes are the annotations' to restore). It waits like a read, so Send holds.
    PastedCopy: (message): ThreadViewStep => {
      const files = message.message.files.slice(0, maxPending - model.pending.length)
      return files.length === 0
        ? only(model)
        : { model: { ...model, preparing: model.preparing + 1 }, commands: [RestoreCopied.make({ files, threadId: model.threadId })] }
    },
    AddedFiles: (message): ThreadViewStep => {
      const read = {
        ...model,
        ...ImageDraft.add({
          draft: model.draft,
          pending: model.pending,
          items: message.items,
          ...(message.selection === undefined ? {} : { selection: message.selection }),
        }),
        error: addedFilesNotice(message) ?? model.error,
        preparing: Math.max(0, model.preparing - 1),
      }
      // A press that waited for this read goes now, with everything it read (`held`).
      return read.held === '' || read.preparing > 0 ? only(read) : update({ ...read, held: '' }, pressHeld(read.held))
    },
    FilesFailed: (message): ThreadViewStep => only({ ...model, preparing: Math.max(0, model.preparing - 1), held: '', error: message.message, errorTag: '' }),
    OpenedImageRef: (message): ThreadViewStep => {
      const index = model.pending.findIndex(file => file.imageRef === message.imageRef)
      return index < 0 ? only(model) : update(model, ThreadViewMessage.OpenedImage({ uri: pendingUri(index) }))
    },
    RemovedFile: (message): ThreadViewStep =>
      only({
        ...model,
        draft: ImageDraft.remove({ draft: model.draft, imageRef: model.pending[message.index]?.imageRef }),
        draftCaret: null,
        pending: model.pending.filter((_, at) => at !== message.index),
      }),
    DraftedSetting: (message): ThreadViewStep => {
      if (model.threadId !== '') return only(model)
      const { [message.key]: _replaced, ...others } = model.drafted
      return only({ ...model, drafted: message.value === null ? others : { ...others, [message.key]: message.value } })
    },
    ChangedSendable: (message): ThreadViewStep => {
      const others = model.sendable.filter(entry => entry.threadId !== message.threadId || entry.item !== message.item)
      return only({
        ...model,
        sendable: message.count > 0 ? [...others, { threadId: message.threadId, item: message.item, count: message.count }] : others,
      })
    },
    LoadedThumb: (message): ThreadViewStep => only({ ...model, thumbs: { ...model.thumbs, [message.uri]: message.dataUrl } }),
    LoadedFull: (message): ThreadViewStep => {
      const next = { ...model, full: { ...model.full, [message.uri]: message.dataUrl } }
      if (message.after === '') return only(next)
      return { model: next, commands: [imageAction({ action: message.after, uri: message.uri, src: message.dataUrl, model: next })] }
    },
    StartedRun: (message): ThreadViewStep => {
      // A warm turn can start and finish on the event stream before agent.run answers. Acknowledge the draft, not a second start.
      if (message.runId === model.runId) return only({ ...sentFrom(model), sendKey: '', setup: null })
      return {
        model: { ...sentFrom(model), sendKey: '', runId: message.runId, busy: true, setup: null },
        commands: [],
        out: { _tag: 'StartedRun', runId: message.runId },
      }
    },
    Steered: (message): ThreadViewStep => {
      // A runtime that cannot read a steer mid-turn queues it instead (`delivered: 'queued'`, no message id): the
      // message is saved, so it settles like `QueuedMessage` and there is no bubble to advance.
      if (message.delivered === 'queued') return only({ ...sentFrom(model), queued: model.queued + 1 })
      const steers = advanceSteer(model.steers, message.messageId, { state: 'queued', mode: message.mode })
      return message.delivered === 'new-run' && message.runId !== model.runId
        ? { model: { ...sentFrom(model), runId: message.runId, busy: true, steers }, commands: [], out: { _tag: 'StartedRun', runId: message.runId } }
        : only({ ...sentFrom(model), steers })
    },
    SteerFailed: (message): ThreadViewStep => only({ ...unqueued(restoredFrom(model)), ownSend: model.ownSend, sending: null, error: message.message }),
    SubmittedQueue: (): ThreadViewStep => {
      if (model.preparing > 0) return heldFrom(model, 'queue')
      if (model.pending.length > 0 || annotationsAlone(model)) return queuedWithFiles(model, '')
      const text = model.draft.trim()
      if (model.sending !== null || text === '' || model.threadId === '') return only(model)
      return {
        model: queuingFrom(model, text, []),
        commands: [QueueTurn.make({ threadId: model.threadId, text, files: [], correlationId: '', ...claimOf(model, text) })],
      }
    },
    QueuedMessage: (): ThreadViewStep =>
      only({ ...sentFrom(model), queued: model.queued + 1, queuing: model.queuing.map(entry => ({ ...entry, settled: true })) }),
    ReadQueue: (): ThreadViewStep =>
      model.queuing.some(entry => entry.settled) ? only({ ...model, queuing: model.queuing.filter(entry => !entry.settled) }) : only(model),
    QueuedMore: (): ThreadViewStep => only({ ...model, queued: model.queued + 1 }),
    QueuedMoreFailed: (message): ThreadViewStep =>
      only({
        ...model,
        draft: model.draft === '' ? message.text : `${model.draft}\n${message.text}`,
        pending: [...model.pending, ...message.files],
        error: message.message,
        errorTag: '',
      }),
    ReceivedPreferences: (message): ThreadViewStep =>
      only({
        ...model,
        foldsOpen: message.foldsOpen,
        busyEnter: message.busyEnter,
        fontSize: message.fontSize,
        forceStopAfterMillis: message.forceStopAfterMillis,
      }),
    // The gallery walks every image the thread holds: the ones its messages name are read as it opens, then loaded.
    OpenedQueuedImages: (message): ThreadViewStep => {
      const first = message.images[0]
      if (first === undefined) return only(model)
      const uris = message.images.map(image => image.uri).filter(uri => !(uri in model.thumbs))
      const opened = withFull({
        ...model,
        queuedImages: message.images,
        gallery: first.uri,
        thumbs: { ...model.thumbs, ...Object.fromEntries(uris.map(uri => [uri, ''])) },
      })
      return { model: opened.model, commands: [...uris.map(uri => LoadThumb.make({ uri, threadId: model.threadId })), ...opened.commands] }
    },
    OpenedImage: (message): ThreadViewStep => {
      const texts = model.messages.flatMap(item => item.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])))
      const known = imagesOf(model).some(image => image.uri === message.uri)
      const opened = withFull(known ? { ...model, gallery: message.uri } : model)
      return { model: opened.model, commands: [ReadNamedImages.make({ texts, open: message.uri }), ...opened.commands] }
    },
    ReceivedNamedImages: (message): ThreadViewStep => {
      const next = { ...model, named: message.images }
      const open = next.gallery === '' && imagesOf(next).some(image => image.uri === message.open) ? { ...next, gallery: message.open } : next
      // A path a message carries a copy of, or a reason for, is never read by the page itself.
      const covered = new Set(model.messages.flatMap(coveredPaths))
      const opened = withFull(open)
      const read = readNamed(
        opened.model,
        message.images.map(image => image.uri).filter(uri => !covered.has(uri)),
      )
      return { ...read, commands: [...read.commands, ...opened.commands] }
    },
    PreviewedImage: (message): ThreadViewStep => readNamed(model, [message.uri]),
    ReceivedEmbeds: (message): ThreadViewStep => readNamed(model, message.uris),
    UnreadableImage: (message): ThreadViewStep => only({ ...model, unreadable: { ...model.unreadable, [message.uri]: message.reason } }),
    BrokeImage: (message): ThreadViewStep => {
      // Only the address a picture is drawn from now: an older one's error arrives after its refresh already landed.
      if (model.thumbs[message.uri] !== message.src && model.full[message.uri] !== message.src) return only(model)
      const { [message.uri]: _full, ...full } = model.full
      return {
        model: { ...model, full, thumbs: { ...model.thumbs, [message.uri]: '' } },
        commands: [RefreshImage.make({ uri: message.uri, src: message.src, threadId: model.threadId })],
      }
    },
    OpenedPanel: (message): ThreadViewStep => ({ model, commands: [], out: { _tag: 'OpenPanel', kind: message.kind, params: message.params } }),
    SteppedImage: (message): ThreadViewStep => {
      const images = imagesOf(model)
      const at = images.findIndex(image => image.uri === model.gallery)
      const next = images[Math.max(0, Math.min(images.length - 1, at + message.delta))]
      return withFull(at === -1 || next === undefined ? model : { ...model, gallery: next.uri })
    },
    ClosedImage: (): ThreadViewStep => only({ ...model, gallery: '' }),
    OpenedImageMenu: (message): ThreadViewStep => only({ ...model, imageMenu: { uri: message.uri, x: message.x, y: message.y } }),
    ClosedImageMenu: (): ThreadViewStep => only({ ...model, imageMenu: null }),
    ActedOnImage: (message): ThreadViewStep => {
      const closed = { ...model, imageMenu: null }
      if (message.action === 'reveal')
        return revealable(message.uri)
          ? { model: closed, commands: [RevealImage.make({ uri: message.uri })] }
          : only({ ...closed, error: 'Show in Finder works for a stored image, on the machine NOTREcode runs on: download the image instead.' })
      const image = imagesOf(model).find(each => each.uri === message.uri) ?? httpOf(message.uri)
      if (image === undefined || image.src === '') return only({ ...closed, error: 'The image is still loading: try again in a moment.' })
      if (stored(image.uri) && !model.full[image.uri])
        return { model: closed, commands: [LoadFull.make({ uri: image.uri, threadId: model.threadId, after: message.action })] }
      return { model: closed, commands: [imageAction({ action: message.action, uri: image.uri, src: image.src, model: closed })] }
    },
    ReceivedSeen: (message): ThreadViewStep =>
      reachLine(reportSeen({ ...model, seen: { thread: message.thread, seq: message.seq, at: message.at, line: 'pending' }, reported: message.seq })),
    Left: (message): ThreadViewStep => only(model.away === null ? { ...model, away: message.at } : model),
    Returned: (message): ThreadViewStep => returned(model, message.at),
    ReceivedPlace: (message): ThreadViewStep => placed(model, message.thread, message.seq),
    Saw: (message): ThreadViewStep => only({ ...model, reported: Math.max(model.reported, message.seq), seen: sawUpTo(model, message.seq) }),
    SeeFailed: (): ThreadViewStep => only(model),
    ReceivedMessages: (message): ThreadViewStep => {
      const next =
        message.event._tag === 'Snapshot'
          ? reachLine(receivedMessages(model, message.event))
          : receivedMessages(othersFrom(model, message.event), message.event)
      return next.model.find.open
        ? only({ ...next.model, find: locatedFind(next.model, next.model.find, next.model.find.matches[next.model.find.index]) })
        : next
    },
    ReceivedNames: (message): ThreadViewStep =>
      only({
        ...model,
        // Merged: one answer names the authors it asked for, and an answer for another author arrives on its own.
        names: {
          ...model.names,
          ...Object.fromEntries(
            message.profiles.map(profile => [
              profile.participant,
              { name: profile.name, kind: profile.kind, initials: profile.initials, color: profile.color, handle: profile.handle ?? null },
            ]),
          ),
        },
      }),
    ReceivedEarlier: (message): ThreadViewStep => {
      // Only the open that asked can take the answer, and only the page it is still waiting for: a reply for a thread
      // this tab left, for an open it has since replaced, or a second answer for a page already joined draws nothing.
      if (message.threadId !== model.threadId || message.opened !== model.opened || message.cursor !== model.earlier) return only(model)
      const loaded = withThumbs({ ...model, messages: upsertAll(model.messages, message.messages), earlier: message.next, error: '' }, message.messages)
      return findAfterLoad(reachLine({ model: { ...loaded.model, shown: loaded.model.shown + timelinePage }, commands: loaded.commands }))
    },
    ReceivedAgentEvent: (message): ThreadViewStep => {
      const next = onAgentEvent(model, message.event)
      // A turn another person started (or this page's own, ahead of its answer): the page follows it, so Enter queues for
      // the agent instead of starting a second run, and Stop reaches it.
      const event = message.event
      return !model.replay && event._tag === 'StepStarted' && event.runId !== '' && event.runId !== model.runId
        ? { model: { ...next, runId: event.runId, busy: true }, commands: [], out: { _tag: 'StartedRun', runId: event.runId } }
        : only(next)
    },
    ReceivedContext: (message): ThreadViewStep =>
      only({
        ...model,
        agentNames: message.agents,
        profiles: message.profiles,
        me: message.me,
        defaultAgent: { id: message.agentId, model: message.model },
        agent: model.agent.id === '' ? { id: message.agentId, model: message.model } : model.agent,
      }),
    ReceivedModelRoute: (message): ThreadViewStep =>
      message.thread !== model.threadId || (model.agentPicked && !message.changed)
        ? only(model)
        : only({
            ...model,
            agent: { id: message.runtime || model.agent.id, model: message.route.model },
            agentPicked: true,
            route: message.route,
            accountName: message.accountName,
            effort: message.route.effort ?? '',
          }),
    ReceivedLastRun: (message): ThreadViewStep => {
      // The thread keeps the agent and model its last run recorded across a restart or a reload, unless picked here.
      const resumed = message.agent === '' || model.agentPicked ? model : { ...model, agent: { id: message.agent, model: message.model } }
      // The opening read may trail live events. Only a terminal snapshot of the same turn can advance them.
      if (model.runId !== '' && model.runId === message.runId && !message.active) return only(idleTurn({ ...resumed, live: idleStep }))
      return message.runId === '' || model.busy || model.runId !== ''
        ? only(resumed)
        : { model: { ...resumed, runId: message.runId, busy: message.active }, commands: [], out: { _tag: 'StartedRun', runId: message.runId } }
    },
    ReceivedAccess: (message): ThreadViewStep => (message.thread === model.threadId ? only({ ...model, rights: message.rights }) : only(model)),
    ReceivedFleetLink: (message): ThreadViewStep => (message.thread === model.threadId ? only({ ...model, fleetLink: message.link }) : only(model)),
    ReceivedThreadAgent: (message): ThreadViewStep =>
      message.thread === model.threadId
        ? only({
            ...model,
            threadAgent: message.id,
            agentNames: message.name === '' ? model.agentNames : { ...model.agentNames, [message.id]: message.name },
          })
        : only(model),
    ReceivedMirroredWork: (message): ThreadViewStep => (message.thread === model.threadId ? only({ ...model, mirrored: message.work }) : only(model)),
    ToggledTool: (message): ThreadViewStep =>
      only({
        ...model,
        expanded: model.expanded.includes(message.callId) ? model.expanded.filter(open => open !== message.callId) : [...model.expanded, message.callId],
      }),
    ToggledCalls: (message): ThreadViewStep => {
      const group = CallGroups.of(rowsOf(model), message.callId)
      if (group === undefined) return only(model)
      if (!group.open) return only({ ...model, expanded: [...model.expanded, group.key] })
      const closing = new Set([group.key, ...group.calls.map(call => call.callId)])
      return only({ ...model, expanded: model.expanded.filter(open => !closing.has(open)) })
    },
    RevealedTool: (message): ThreadViewStep => ({
      model: model.expanded.includes(message.callId) ? model : { ...model, expanded: [...model.expanded, message.callId] },
      commands: [RevealCall.make({ root: message.root, callId: message.callId })],
    }),
    RevealedTurn: (message): ThreadViewStep => ({ model, commands: [RevealTurn.make({ root: message.root, runId: message.runId })] }),
    RevealedMessage: (message): ThreadViewStep =>
      seekMessage(
        only({
          ...model,
          seek:
            message.seq === undefined
              ? { messageId: message.messageId, root: message.root, wash: true }
              : { messageId: '', root: message.root, wash: true, seq: message.seq },
        }),
      ),
    FindOpened: (message): ThreadViewStep => {
      // A query or scope given with the open is a new search; a bare open keeps the bar's last query and its match.
      const starting = {
        ...model.find,
        open: true,
        opens: model.find.opens + 1,
        query: message.query ?? model.find.query,
        kinds: message.kinds ?? model.find.kinds,
        loading: model.earlier !== null,
      }
      const fresh = message.query !== undefined || message.kinds !== undefined
      const anchor = fresh ? undefined : model.find.matches[model.find.index]
      return findRead(findJump(model, locatedFind(model, starting, anchor)))
    },
    FindClosed: (): ThreadViewStep => only({ ...model, find: { ...model.find, open: false, loading: false } }),
    FindTyped: (message): ThreadViewStep => {
      const find = locatedFind(model, { ...model.find, open: true, query: message.value }, undefined)
      return findRead(findJump(model, find))
    },
    FindStepped: (message): ThreadViewStep => {
      if (!model.find.open) return only(model)
      const index = FindInThread.step({ index: model.find.index, count: model.find.matches.length, direction: message.direction })
      return index < 0 ? only(model) : findJump(model, { ...model.find, index })
    },
    FindScoped: (message): ThreadViewStep => {
      const kinds = scopedKinds(model.find.kinds, message.kind)
      return findRead(findJump(model, locatedFind(model, { ...model.find, open: true, kinds }, undefined)))
    },
    RevealSettled: (): ThreadViewStep => only(model),
    Replay: (message): ThreadViewStep => replayed(model, message.event),
    Interrupt: (): ThreadViewStep => (model.runId === '' ? only(model) : { model, commands: [InterruptTurn.make({ runId: model.runId, force: false })] }),
    ForceStop: (): ThreadViewStep => (model.runId === '' ? only(model) : { model, commands: [InterruptTurn.make({ runId: model.runId, force: true })] }),
    RunSettled: (message): ThreadViewStep => (message.runId === model.runId ? only(idleTurn({ ...model, live: idleStep })) : only(model)),
    Retried: (message): ThreadViewStep => only({ ...model, runId: message.runId, busy: true, error: '' }),
    Interrupted: (message): ThreadViewStep => {
      // A turn that has not reached a step boundary still runs: it stays busy until it settles, and its Stop becomes
      // Force stop if it runs on.
      if (message.runId !== model.runId) return only({ ...model, busy: false, stopping: null })
      // A cancelled or paused turn is over here at once: its live step and the call it was running go with it, so the
      // timeline row settles to Stopped instead of keeping the call's running status until another read arrives.
      if (message.state !== 'running') return only(idleTurn({ ...model, live: idleStep }))
      if (model.stopping?.runId === message.runId) return only(model)
      return {
        model: { ...model, stopping: { runId: message.runId, force: false } },
        commands: [AwaitStop.make({ runId: message.runId, millis: model.forceStopAfterMillis })],
      }
    },
    StopOverdue: (message): ThreadViewStep =>
      model.busy && model.runId === message.runId && model.stopping?.runId === message.runId
        ? only({ ...model, stopping: { runId: message.runId, force: true } })
        : only(model),
    SendFailed: (message): ThreadViewStep =>
      only({
        ...(message.posted ? sentFrom(model) : restoredFrom(model)),
        sendKey: message.key ?? '',
        sending: null,
        busy: model.busy && model.runId !== '',
        error: message.message,
        errorTag: message.tag,
      }),
    Failed: (message): ThreadViewStep => only({ ...model, busy: false, error: message.message, errorTag: message.tag ?? '' }),
  })
}

/** A tag belongs to the words `Failed` drew: any other change of the notice drops it, so no stale fix stays beside it. */
const updateKeepingTag = (model: ThreadViewModel, message: ThreadViewMessage): ThreadViewStep => {
  const updated = update(model, message)
  // Only a composer keystroke's draw is skipped back to the composer; every other update draws facts again.
  const next =
    message._tag !== 'ComposerTyped' && updated.model.composerTyped
      ? { ...updated, model: { ...updated.model, composerTyped: false } }
      : updated
  return next.model.error === model.error || message._tag === 'Failed' || message._tag === 'SendFailed'
    ? next
    : { ...next, model: { ...next.model, errorTag: '' } }
}

/**
 * A thread tab's live streams outlive the shell's Subscription restarts (`kept-streams.ts`, plans/17 WB5): `agent.events`
 * chunks sent while a stream restarted were lost.
 */
const liveStreams = makeKeptStreams<ThreadViewMessage>({ grace: '5 seconds' })

/** A replay reads the recorded stream itself: nothing is kept across a restart the archive never recorded. */
const readStream = (
  replay: boolean,
  key: string,
  source: Stream.Stream<ThreadViewMessage, never, KernelClient>,
): Stream.Stream<ThreadViewMessage, never, KernelClient> => (replay ? directStreams.stream(key, source) : liveStreams.stream(key, source))

/**
 * `prefix` is the panel's (`subscriptions`): each panel counts its own opens, so a thread another panel showed a moment
 * ago under the same count must not hand this panel that panel's queue, whose snapshot was already read there.
 */
const watchMessages = (threadId: string, opened: number, replay: boolean, prefix = '') =>
  readStream(
    replay,
    `${prefix}messages:${threadId}:${opened}`,
    Stream.unwrap(
      KernelClient.use(client =>
        // A live open reads the newest page; a replay asks for exactly what its recording asked for, so an archive
        // recorded before paging stays replayable byte for byte.
        Effect.succeed(client.stream(messagesWatch, replay ? { thread: threadId } : { thread: threadId, tail: timelinePage })),
      ),
    ).pipe(
      Stream.map(event => ThreadViewMessage.ReceivedMessages({ event })),
      Stream.catch(error => Stream.make(ThreadViewMessage.Failed({ message: describeError(error) }))),
    ),
  )

// Kept streams are queues, not broadcasts: panels sharing a thread must each receive its terminal events.
const watchAgent = (threadId: string, replay: boolean, prefix = '') =>
  readStream(
    replay,
    `${prefix}agent:${threadId}`,
    Stream.unwrap(KernelClient.use(client => Effect.succeed(agentReads.of().events(client, { threadId })))).pipe(
      Stream.map(({ event }) => ThreadViewMessage.ReceivedAgentEvent({ event })),
      Stream.catch(error => Stream.make(ThreadViewMessage.Failed({ message: describeError(error) }))),
    ),
  )

/**
 * The thread's turns among its runs: every run but the one that waits on a CLI session's background work, whose kind
 * the external runtime names `<turn kind>.background`.
 */
export class ThreadTurns {
  static readonly latest = <Run extends { readonly runId: string; readonly kind: string }>(runs: ReadonlyArray<Run>): Run | undefined =>
    runs.find(run => !run.kind.endsWith('.background'))
}

// A reopened thread shows the state its latest turn ended in; a live turn overwrites it when it starts. A run that only
// waits on a CLI session's background work is no turn, and while it waits the thread is not working (owner 2026-12-12: "Working · Thinking" stood there with only subagents at work, as dshfiles never does).
const readLastRun = (threadId: string): Stream.Stream<ThreadViewMessage, never, KernelClient> =>
  Stream.fromEffect(
    KernelClient.use(client =>
      // The newest run is the turn nearly always: only a background wait standing on top of it is worth a longer read.
      Effect.flatMap(client.invoke(runsList, { threadId, limit: 1 }), newest =>
        ThreadTurns.latest(newest) !== undefined || newest.length === 0 ? Effect.succeed(newest) : client.invoke(runsList, { threadId, limit: 5 }),
      ),
    ).pipe(
      Effect.map(runs => {
        const turn = ThreadTurns.latest(runs)
        return ThreadViewMessage.ReceivedLastRun({
          runId: turn?.runId ?? '',
          active: turn !== undefined && !RunStates.isTerminal(turn.state),
          agent: turn?.agent?.id ?? '',
          model: turn?.agent?.model ?? '',
        })
      }),
      Effect.catch(failed),
    ),
  )

const routeNamesWithin = '10 seconds'

const readModelRoute = (thread: string, changed: boolean): Stream.Stream<ThreadViewMessage, never, KernelClient> =>
  thread === ''
    ? Stream.empty
    : Stream.unwrap(
        KernelClient.use(client =>
          Effect.gen(function* () {
            const found = yield* pageSettings.of().thread({ thread, key: routeSetting })
            const decoded = Schema.decodeUnknownOption(ThreadModelRoute)(found)
            if (Option.isNone(decoded)) return Stream.empty
            const route = decoded.value
            const prefix = route.model.split('/')[0] ?? ''
            // A paired server's thread runs there: its agents and accounts are that machine's, read through its link.
            const host = ThreadRow.hostOf(thread)
            const readAgents: Effect.Effect<ReadonlyArray<AgentRow>, unknown, KernelClient> = host === ''
              ? agentReads.of().agents(client, { includeModels: true })
              : fleetLink.of().catalog.agents(host, { includeModels: true })
            const readAccounts: Effect.Effect<ReadonlyArray<AccountRow>, unknown, KernelClient> = host === ''
              ? agentReads.of().accounts(client)
              : fleetLink.of().catalog.accounts(host)
            // Bounded: a server slow to list its agents or accounts still gets the chip its route, named by the account id.
            const [agents, accounts] = yield* Effect.all(
              [
                readAgents.pipe(
                  Effect.timeout(routeNamesWithin),
                  Effect.orElseSucceed(() => []),
                ),
                route.account === null
                  ? Effect.succeed([])
                  : readAccounts.pipe(
                      Effect.timeout(routeNamesWithin),
                      Effect.orElseSucceed(() => []),
                    ),
              ],
              { concurrency: 'unbounded' },
            )

            // The CLI whose runtime prefixes the id, else the one whose recorded catalog lists it (OpenCode's `provider/model`).
            const runtime =
              agents.find(agent => agent.external === true && agent.id === prefix)?.id ??
              agents.find(agent => agent.external === true && (agent.modelChoices ?? []).some(choice => choice.id === route.model))?.id ??
              ''
            const accountName = accounts.find(view => view.account.id === route.account)?.account.displayName ?? route.account ?? ''
            return Stream.make(ThreadViewMessage.ReceivedModelRoute({ thread, route, accountName, runtime, changed }))
          }),
        ).pipe(Effect.orElseSucceed(() => Stream.empty)),
      )

/** The thread's route, then again each time a route is written anywhere (`page.models.effort`, the CLI, another tab). */
const followModelRoute = (thread: string): Stream.Stream<ThreadViewMessage, never, KernelClient> =>
  thread === ''
    ? Stream.empty
    : Stream.concat(
        readModelRoute(thread, false),
        changeSignals({ settings: key => key === routeSetting }).pipe(Stream.switchMap(() => readModelRoute(thread, true))),
      )

/**
 * The person's rights on the thread, read by id: the members plugin owns `threads.access`, and the shell takes no
 * contract from it. Any failure (no members plugin, a refusal) leaves them unknown, which refuses nothing on the page.
 */
const readAccess = (threadId: string): Stream.Stream<ThreadViewMessage, never, KernelClient> =>
  Stream.fromEffect(
    KernelClient.use(client => client.invokeById('threads.access', { thread: threadId })).pipe(
      Effect.map(answer => ThreadViewMessage.ReceivedAccess({ thread: threadId, rights: ThreadAccess.rightsOf(answer) })),
      Effect.catch(() => Effect.succeed(ThreadViewMessage.ReceivedAccess({ thread: threadId, rights: null }))),
    ),
  )

/**
 * The work of the CLI subagent the thread mirrors, read when it opens and again whenever it or its parent changes (a
 * subagent's step posts here; its end posts in the parent). A thread with no parent reads once and follows nothing.
 */
const followMirroredWork = (threadId: string): Stream.Stream<ThreadViewMessage, never, KernelClient> =>
  Stream.unwrap(
    KernelClient.use(client =>
      Effect.gen(function* () {
        const read = client.invoke(threadsFacts, { threads: [threadId] }).pipe(Effect.map(answer => answer.facts[0]))
        const first = yield* read
        const received = (facts: ThreadFacts | undefined) => ThreadViewMessage.ReceivedMirroredWork({ thread: threadId, work: MirroredWorks.of(facts) })
        const parent = first?.parent ?? null
        if (parent === null) return Stream.make(received(first))
        const changes = client.stream(threadsWatch, {}).pipe(
          Stream.filter(event => event._tag === 'Upserted' && (event.thread.id === threadId || event.thread.id === parent)),
          Stream.mapEffect(() => read),
          Stream.map(received),
        )

        return Stream.concat(Stream.make(received(first)), changes)
      }),
    ).pipe(Effect.orElseSucceed(() => Stream.empty)),
  ).pipe(Stream.catch(() => Stream.empty))

/** Who the thread's turns run when the page names no agent; a server without the operation leaves the seat's wording. */
const readThreadAgent = (threadId: string): Stream.Stream<ThreadViewMessage, never, KernelClient> =>
  Stream.fromEffect(
    KernelClient.use(client => agentReads.of().ofThread(client, { thread: threadId })).pipe(
      Effect.map(agent => ThreadViewMessage.ReceivedThreadAgent({ thread: threadId, id: agent.id, name: agent.name ?? '' })),
      Effect.catch(() => Effect.succeed(ThreadViewMessage.ReceivedThreadAgent({ thread: threadId, id: '', name: '' }))),
    ),
  )

/**
 * An external CLI runtime publishes no `TurnFinished` on `agent.events`, so the run's own lifecycle is what ends the turn:
 * without it the composer kept Stop and Steer after the answer landed.
 */
const watchRun = (runId: string, replay: boolean, prefix: string) =>
  readStream(
    replay,
    `${prefix}run:${runId}`,
    Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(runsWatch, { runId })))).pipe(
      Stream.filter(entry => entry.event._tag === 'Lifecycle' && RunStates.isTerminal(entry.event.state)),
      Stream.map(() => ThreadViewMessage.RunSettled({ runId })),
      Stream.catch(error => Stream.make(ThreadViewMessage.Failed({ message: describeError(error) }))),
    ),
  )

/** `prefix` keeps two panels' keys apart in one shell instance (a key may appear once per instance). */
/** The reader's-place operations load with the first opened thread, not with the page. */
const seenContracts = loadChunk(() => import('@notrecode/threads/seen'))

/** Where the reader had read the thread; a server without the operation draws no "Since you left". */
const readSeen = (threadId: string): Stream.Stream<ThreadViewMessage, never, KernelClient> =>
  Stream.fromEffect(
    seenContracts.pipe(
      Effect.flatMap(contracts => KernelClient.use(client => client.invoke(contracts.threadsSeen, { thread: threadId }))),
      Effect.map(seen => ThreadViewMessage.ReceivedSeen({ thread: threadId, seq: seen.seq, at: seen.at })),
      Effect.catch(() => Effect.succeed(ThreadViewMessage.ReceivedSeen({ thread: threadId, seq: 0, at: null }))),
    ),
  )

/** The page leaving view and coming back, with when; a page that opens hidden (a background tab) starts away. */
const returns: Stream.Stream<ThreadViewMessage> = Stream.callback<ThreadViewMessage>(queue =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const onChange = () => {
        const at = WallClock.currentTimeMillis()
        Queue.offerUnsafe(queue, document.visibilityState === 'visible' ? ThreadViewMessage.Returned({ at }) : ThreadViewMessage.Left({ at }))
      }
      if (document.visibilityState !== 'visible') onChange()
      document.addEventListener('visibilitychange', onChange)
      return onChange
    }),
    onChange => Effect.sync(() => document.removeEventListener('visibilitychange', onChange)),
  ).pipe(Effect.andThen(Effect.never)),
)

/** The conversation's text size when `web.fontSize` is unset or out of its range (the setting's Schema default). */
const defaultFontSize = 14

/** `web.forceStopAfter` when unset or out of its range (the setting's Schema default, 10 seconds). */
const defaultForceStopAfterMillis = 10_000

/** The setting values as the view reads them: anything unset or unreadable keeps its default. */
type SettingValue = Schema.Json | undefined
const preferencesOf = (values: {
  readonly toolCalls: SettingValue
  readonly busyEnter: SettingValue
  readonly fontSize: SettingValue
  readonly forceStopAfter?: SettingValue
}) =>
  ThreadViewMessage.ReceivedPreferences({
    foldsOpen: values.toolCalls === 'open',
    busyEnter: values.busyEnter === 'steer' ? 'steer' : 'queue',
    fontSize:
      typeof values.fontSize === 'number' && Number.isInteger(values.fontSize) && values.fontSize >= 13 && values.fontSize <= 18
        ? values.fontSize
        : defaultFontSize,
    forceStopAfterMillis:
      typeof values.forceStopAfter === 'number' && Number.isInteger(values.forceStopAfter) && values.forceStopAfter >= 1 && values.forceStopAfter <= 600
        ? values.forceStopAfter * 1_000
        : defaultForceStopAfterMillis,
  })

/**
 * The web settings the view follows, now and after each change: `web.toolCalls` (folded or open), `web.busyEnter` (what
 * Enter does while a turn runs), `web.fontSize` (the conversation's text size) and `web.forceStopAfter` (when Stop becomes
 * Force stop). A page without the config plugin keeps the defaults.
 */
const preferences: Stream.Stream<ThreadViewMessage, never, KernelClient> = pageSettings
  .of()
  .follow(['web.toolCalls', 'web.busyEnter', 'web.fontSize', 'web.forceStopAfter'])
  .pipe(Stream.map(([toolCalls, busyEnter, fontSize, forceStopAfter]) => preferencesOf({ toolCalls, busyEnter, fontSize, forceStopAfter })))

/** The delay between two markers while a replay plays at 1x. */
const replayTickMillis = 800

/**
 * Replay mode's clocks and sources: a `?at=` in the address bar (a shared link, Back and Forward) opens it on that
 * marker, a playing replay ticks marker to marker, and a followed presenter's playhead moves this one (lazy).
 */
const replaySubscriptions = <M>(
  model: ThreadViewModel,
  wrap: (message: ThreadViewMessage) => M,
  prefix: string,
): ReadonlyArray<Subscription.Subscription<M, KernelClient>> => {
  if (model.threadId === '' || model.replay) return []
  const replay = (event: ThreadReplayEvent) => wrap(ThreadViewMessage.Replay({ event }))
  const scrub = model.scrub
  const follow = scrub?.follow ?? null
  return [
    Subscription.make(`${prefix}replayUrl`, [model.threadId, model.opened], ([threadId]) =>
      Stream.concat(Stream.make(undefined), pageUrl.of().changes).pipe(
        Stream.map(() => pageUrl.of().read()),
        Stream.filter(url => url.thread === threadId && url.at !== ''),
        Stream.map(url => replay(ThreadReplayEvent.Opened({ at: url.at }))),
      ),
    ),
    ...(scrub !== null && scrub.playing
      ? [
          Subscription.make(`${prefix}replayTick`, String(scrub.speed), speed =>
            Stream.tick(Duration.millis(Math.round(replayTickMillis / Number(speed)))).pipe(
              Stream.drop(1),
              Stream.map(() => replay(ThreadReplayEvent.Ticked())),
            ),
          ),
        ]
      : []),
    ...(follow === null
      ? []
      : [
          Subscription.make(`${prefix}replayPresenter`, [model.threadId, follow.participant, follow.name], ([threadId, participant, name]) =>
            Stream.unwrap(
              Effect.promise(() => import('@notrecode/threads/web/presenter')).pipe(Effect.map(module => module.presenterMoves({ participant, threadId }))),
            ).pipe(Stream.map(at => replay(ThreadReplayEvent.Presented({ participant, name, at })))),
          ),
        ]),
  ]
}

/** `panel` prefixes each key (the shell passes the panel id) and names the composer whose Answering chip the seat follows. */
const subscriptions = <M>(
  model: ThreadViewModel,
  wrap: (message: ThreadViewMessage) => M,
  panel = '',
): ReadonlyArray<Subscription.Subscription<M, KernelClient>> => {
  const prefix = panel === '' ? '' : `${panel}/`
  return [
    Subscription.make(`${prefix}preferences`, preferences.pipe(Stream.map(wrap))),
    // The composer decides whether a send answers the waiting question; the seat follows (`ComposerBar.send`).
    ...(model.answerWait
      ? [
          Subscription.make(
            `${prefix}answering`,
            composerAnswers.of(panel).changes.pipe(Stream.map(answer => wrap(ThreadViewMessage.GotAnswering({ as: answer.as })))),
          ),
        ]
      : []),
    ...(model.threadId === ''
      ? []
      : [
          Subscription.make(`${prefix}messages`, [model.threadId, model.opened, model.replay], ([threadId, opened, replay]) =>
            watchMessages(threadId, opened, replay, prefix).pipe(Stream.map(wrap)),
          ),
          Subscription.make(`${prefix}agent`, [model.threadId, model.replay], ([threadId, replay]) =>
            watchAgent(threadId, replay, prefix).pipe(Stream.map(wrap)),
          ),
          Subscription.make(`${prefix}lastRun`, model.threadId, threadId => readLastRun(threadId).pipe(Stream.map(wrap))),
          Subscription.make(`${prefix}modelRoute`, model.threadId, threadId => followModelRoute(threadId).pipe(Stream.map(wrap))),
          ...(model.replay
            ? []
            : [
                Subscription.make(`${prefix}seen`, model.threadId, threadId => readSeen(threadId).pipe(Stream.map(wrap))),
                Subscription.make(`${prefix}access`, model.threadId, threadId => readAccess(threadId).pipe(Stream.map(wrap))),
                Subscription.make(`${prefix}fleet`, model.threadId, threadId =>
                  fleetLink
                    .of()
                    .links.watch(threadId)
                    .pipe(Stream.map(link => wrap(ThreadViewMessage.ReceivedFleetLink({ thread: threadId, link })))),
                ),
                Subscription.make(`${prefix}threadAgent`, model.threadId, threadId => readThreadAgent(threadId).pipe(Stream.map(wrap))),
                Subscription.make(`${prefix}mirrored`, model.threadId, threadId => followMirroredWork(threadId).pipe(Stream.map(wrap))),
                Subscription.make(`${prefix}visible`, model.threadId, () => returns.pipe(Stream.map(wrap))),
              ]),
        ]),
    ...replaySubscriptions(model, wrap, prefix),
    ...(model.busy && model.runId !== ''
      ? [Subscription.make(`${prefix}run`, [model.runId, model.replay], ([runId, replay]) => watchRun(runId, replay, prefix).pipe(Stream.map(wrap)))]
      : []),
    Subscription.make(`${prefix}paste`, model.threadId, threadId =>
      Attachments.pasted(threadId).pipe(
        Stream.map(pasted =>
          pasted._tag === 'Files' ? wrap(ThreadViewMessage.GotFiles({ files: pasted.files })) : wrap(ThreadViewMessage.PastedCopy({ message: pasted.message })),
        ),
      ),
    ),
  ]
}

/** One connection stream this view reads, named by the operation whose recorded call opens it. */
interface RecordedStream {
  readonly operation: string
  readonly stream: Stream.Stream<ThreadViewMessage, never, KernelClient>
}

const emptyModel: ThreadViewModel = {
  threadId: '',
  title: '',
  messages: [],
  draft: '',
  composerTyped: false,
  sending: null,
  queuing: [],
  ownSend: null,
  sendKey: '',
  recall: null,
  live: idleStep,
  toolStatus: {},
  approvalCallId: '',
  expanded: [],
  runId: '',
  busy: false,
  error: '',
  errorTag: '',
  me: '',
  agent: { id: '', model: '' },
  agentPicked: false,
  route: null,
  accountName: '',
  effort: '',
  defaultAgent: { id: '', model: '' },
  role: null,
  profiles: [],
  steers: {},
  agentNames: {},
  threadAgent: '',
  shared: { draftId: '', seq: 0 },
  sentBy: null,
  others: null,
  guard: null,
  queued: 0,
  foldsOpen: false,
  busyEnter: 'queue',
  forceStopAfterMillis: defaultForceStopAfterMillis,
  stopping: null,
  fontSize: defaultFontSize,
  seen: { thread: '', seq: 0, at: null, line: 'pending' },
  reported: 0,
  away: null,
  snapshotted: false,
  gallery: '',
  queuedImages: [],
  imageMenu: null,
  names: {},
  askedNames: [],
  pending: [],
  preparing: 0,
  held: '',
  sendable: [],
  drafted: {},
  setup: null,
  thumbs: {},
  full: {},
  unreadable: {},
  named: [],
  recent: [],
  opened: 0,
  shown: timelinePage,
  seek: null,
  waitingOut: false,
  mirrored: null,
  answerWait: false,
  answering: '',
  earlier: null,
  find: { open: false, query: '', kinds: [...FindInThread.defaultKinds], opens: 0, index: -1, matches: [], truncated: false, loading: false },
  replay: false,
  project: '',
  start: { mode: 'folder', base: '', host: '', vcs: null },
  elsewhere: null,
  folderSet: 0,
  adding: null,
  machineDraft: emptyMachineDraft,
  cloneDraft: emptyCloneDraft,
  connecting: null,
  folderMissing: '',
  reopenHost: false,
  hostMenuOpened: 0,
  rights: null,
  fleetLink: null,
  scrub: null,
}

/** A fresh view with the New thread page's kept draft, and its open-time read of who this page is and the default agent. */
const init = (): ThreadViewStep => {
  const kept = Drafts.read('')
  // The folder and machine this device chose last, never the server's own folder.
  const remembered = readStart()
  const started = { ...emptyModel, project: remembered.project, start: { ...emptyModel.start, host: remembered.host } }
  return { model: kept === null ? started : { ...started, draft: kept.draft, pending: kept.pending }, commands: [LoadContext.make()] }
}

/** The slice the shell writes when the user picks a thread (or starts one: an empty id): a fresh view, same identity. */
export const openThread = (
  current: ThreadViewModel,
  threadId: string,
  title: string,
  choice:
    | {
        readonly id: string
        readonly model: string
        readonly effort?: string
        readonly route?: ThreadModelRoute | null
        readonly accountName?: string
        readonly role?: string
      }
    | undefined,
  project = '',
): ThreadViewModel => {
  const recent = remember({ recent: current.recent, left: { threadId: current.threadId, messages: current.messages, thumbs: current.thumbs } })
  const shown = recent.find(entry => entry.threadId === threadId)
  const kept = Drafts.read(threadId)
  // A new-thread tab that names no folder starts where this device chose last.
  const remembered = threadId === '' && project === '' ? readStart() : { project, host: '' }
  return {
    ...emptyModel,
    start: { ...emptyModel.start, host: remembered.host },
    draft: kept?.draft ?? '',
    pending: kept?.pending ?? [],
    // By thread: a reopened thread whose row items stay mounted says nothing again.
    sendable: current.sendable,
    messages: shown?.messages ?? [],
    thumbs: shown?.thumbs ?? {},
    recent,
    opened: current.opened + 1,
    me: current.me,
    agentNames: current.agentNames,
    defaultAgent: current.defaultAgent,
    profiles: current.profiles,
    role: choice?.role ?? null,
    agent: choice === undefined ? current.defaultAgent : { id: choice.id, model: choice.model },
    agentPicked: choice !== undefined,
    route: choice?.route ?? null,
    accountName: choice?.accountName ?? '',
    effort: choice?.effort ?? '',
    threadId,
    title,
    project: remembered.project,
  }
}

/**
 * The place the timeline draws its "Since you left" line at: a place that follows what the page shows draws none, also
 * while the page is away and the place stands still.
 */
const seenThrough = (model: ThreadViewModel): number => (model.seen.thread === model.threadId && model.seen.line !== 'follow' ? model.seen.seq : 0)

/** The rows one draw computed, and the Model fields they came from. */
interface RowsMemo {
  readonly inputs: ReadonlyArray<unknown>
  readonly items: ReadonlyArray<Item>
}

/** The rows `itemsOf` drew for the last draw's inputs: a keystroke in the composer redraws the view, not the rows. */
let lastRows: RowsMemo = { inputs: [], items: [] }

const rowsOf = (model: ThreadViewModel): ReadonlyArray<Item> => {
  // The registry's version: a plugin's card registered after the rows were drawn pins its tool out of the fold.
  const inputs = [
    model.messages,
    model.ownSend,
    model.runId,
    model.scrub,
    model.live,
    model.toolStatus,
    model.me,
    model.agent.id,
    model.busy,
    model.waitingOut,
    model.steers,
    model.names,
    model.expanded,
    seenThrough(model),
    pageRegistry.of().version(),
  ]
  if (inputs.length === lastRows.inputs.length && inputs.every((input, index) => input === lastRows.inputs[index])) return lastRows.items
  lastRows = { inputs, items: itemsOf(model) }
  return lastRows.items
}

/**
 * The window of the rows last drawn, by the rows' identity: `windowItems` slices a new array, and a channel that saw new
 * `items` on every draw would redraw the whole timeline for each composer keystroke (`verification/bench/web-frame`).
 */
const windows = new WeakMap<ReadonlyArray<Item>, { readonly shown: number; readonly visible: ReturnType<typeof windowItems> }>()

const windowOf = (rows: ReadonlyArray<Item>, shown: number) => {
  const known = windows.get(rows)
  if (known !== undefined && known.shown === shown) return known.visible
  const visible = windowItems({ items: rows, shown })
  windows.set(rows, { shown, visible })
  return visible
}

/** What the timeline draws for one Model: its rows, windowed. */
const timelineFactsOf = (model: ThreadViewModel): TimelineFacts => {
  const visible = windowOf(rowsOf(model), model.shown)
  // A thread's seqs are contiguous from 1 (`store.ts` allocates `MAX(seq) + 1`), so the oldest loaded seq counts the
  // messages before it. The rows the window still hides are above the drawn ones too, and are drawn from the model.
  const hidden = visible.earlier
  return {
    scope: scopedId('').replace(/^--/u, ''),
    threadId: model.threadId,
    items: visible.items,
    earlier: hidden > 0 || model.earlier !== null,
    above: (model.earlier === null ? 0 : model.earlier - 1) + hidden,
    drawn: Math.max(1, model.messages.length - hidden),
    expanded: model.expanded,
    thumbs: model.thumbs,
    unreadable: model.unreadable,
  }
}

/**
 * The thread view as a playback reads it (`replay/player.ts`): the slice a recording opens on, and the streams that
 * slice subscribes to, built by the same functions the Subscriptions use. The player pulls those streams by hand, so
 * delivery order is the recording's rather than a fiber scheduler's.
 */
export const Recording = {
  /** The opening slice of a recording: a fresh view, marked so its streams are read directly (`kept-streams.ts`). */
  open: (
    current: ThreadViewModel,
    threadId: string,
    title: string,
    choice:
      | {
          readonly id: string
          readonly model: string
          readonly effort?: string
          readonly route?: ThreadModelRoute | null
          readonly accountName?: string
          readonly role?: string
        }
      | undefined,
  ): ThreadViewModel => ({
    ...openThread(current, threadId, title, choice),
    replay: true,
  }),
  streams: (model: ThreadViewModel): ReadonlyArray<RecordedStream> => [
    { operation: messagesWatch.id, stream: model.threadId === '' ? Stream.empty : watchMessages(model.threadId, model.opened, model.replay) },
    { operation: agentEventsOperation, stream: model.threadId === '' ? Stream.empty : watchAgent(model.threadId, model.replay) },
    { operation: runsList.id, stream: model.threadId === '' ? Stream.empty : readLastRun(model.threadId) },
    { operation: 'config.get', stream: readModelRoute(model.threadId, false) },
  ],
  /** What the timeline draws at one waypoint: the replay page shows one per recorded input. */
  timeline: (model: ThreadViewModel): TimelineFacts => timelineFactsOf(model),
}

/**
 * The call the run waits on, for the approval card: its tool, a one-line summary of its arguments and its main target,
 * the line its tool's declared view draws (`{input.command}`, `{input.path}`); a redacted call fills none (D24).
 */
export const pendingCall = (
  model: ThreadViewModel,
): { readonly tool: string; readonly summary: string; readonly target: string; readonly operation: string; readonly input: typeof Schema.Json.Type } | null => {
  if (model.approvalCallId === '') return null
  const row = rowsOf(model).find(
    (item): item is ToolRow & { readonly key: string; readonly at: number } => item._tag === 'Tool' && item.callId === model.approvalCallId,
  )
  if (row === undefined) return null
  const view = pageRegistry.of().toolView(row.tool)
  return {
    tool: Format.toolLabel(row.tool),
    summary: Format.summarizeInput(row.input),
    target: view === undefined ? '' : ToolViews.summary(view, row),
    operation: row.tool,
    input: row.input,
  }
}

const fromTimeline = (event: typeof TimelineEvents.Type): ThreadViewMessage => {
  return Match.valueTags(event, {
    ToggledTool: (event): ThreadViewMessage => ThreadViewMessage.ToggledTool({ callId: event.callId }),
    ToggledCalls: (event): ThreadViewMessage => ThreadViewMessage.ToggledCalls({ callId: event.callId }),
    RevealedTool: (event): ThreadViewMessage => ThreadViewMessage.RevealedTool({ callId: event.callId, root: event.root }),
    ShowedEarlier: (): ThreadViewMessage => ThreadViewMessage.ShowedEarlier(),
    OpenedImage: (event): ThreadViewMessage => ThreadViewMessage.OpenedImage({ uri: event.uri }),
    BrokeImage: (event): ThreadViewMessage => ThreadViewMessage.BrokeImage({ uri: event.uri, src: event.src }),
    PreviewedImage: (event): ThreadViewMessage => ThreadViewMessage.PreviewedImage({ uri: event.uri }),
    OpenedPanel: (event): ThreadViewMessage => ThreadViewMessage.OpenedPanel({ kind: event.kind, params: event.params }),
    OpenedImageMenu: (event): ThreadViewMessage => ThreadViewMessage.OpenedImageMenu({ uri: event.uri, x: event.x, y: event.y }),
  })
}

/** A file still in the composer, as the gallery names it: it has no artifact uri until it is sent. */
const pendingUri = (index: number) => `pending:${index}`

const httpImage = /^https?:\/\//iu

/** An http(s) image a message names, which the gallery may not list yet: the page draws its address. */
/** A stored image: its thumbnail is a small copy, so the gallery, Copy and Download read the whole one. */
const stored = (uri: string) => uri.startsWith('artifact:')

/** The image the gallery shows, read at full size once if it is a stored one. */
const withFull = (model: ThreadViewModel): ThreadViewStep =>
  stored(model.gallery) && model.full[model.gallery] === undefined
    ? {
        model: { ...model, full: { ...model.full, [model.gallery]: '' } },
        commands: [LoadFull.make({ uri: model.gallery, threadId: model.threadId, after: '' })],
      }
    : only(model)

const imageAction = (input: { readonly action: 'copy' | 'download'; readonly uri: string; readonly src: string; readonly model: ThreadViewModel }) =>
  input.action === 'copy'
    ? CopyImage.make({ src: input.src })
    : DownloadImage.make({ src: input.src, name: imagesOf(input.model).find(image => image.uri === input.uri)?.name ?? input.uri })

const httpOf = (uri: string) => (httpImage.test(uri) ? { uri, name: uri.split('/').at(-1) ?? uri, src: uri } : undefined)

/** Reads the named images not read, being read or refused yet; an http(s) one needs no read. */
const readNamed = (model: ThreadViewModel, uris: ReadonlyArray<string>): ThreadViewStep => {
  const missing = [...new Set(uris)].filter(uri => !httpImage.test(uri) && !(uri in model.thumbs) && !(uri in model.unreadable))
  return {
    model: missing.length === 0 ? model : { ...model, thumbs: { ...model.thumbs, ...Object.fromEntries(missing.map(uri => [uri, ''])) } },
    commands: missing.map(uri => LoadThumb.make({ uri, threadId: model.threadId })),
  }
}

/**
 * Every image the gallery steps through: the thread's attachments, then the images its messages name (DSH's strip, an
 * empty frame until read), then the ones attached to the draft. A sent or drafted image keeps its number among its
 * message's images, the "Image 2" the message means, counted before the unread ones are left out.
 */
const imagesOf = (model: ThreadViewModel) => {
  const attached = model.messages.flatMap(message => {
    const images = message.parts.flatMap(part => (part._tag === 'AttachmentRef' && Attachments.isImage(part.mediaType) ? [part] : []))
    return images.flatMap((part, at) => {
      const src = model.full[part.uri] || model.thumbs[part.uri]
      return src === undefined || src === '' ? [] : [{ uri: part.uri, name: part.name ?? part.uri, src, place: { number: at + 1, of: images.length } }]
    })
  })
  // A path a message carries a copy of is that copy, already among the attachments.
  const copied = new Set(model.messages.flatMap(coveredPaths))
  const named = model.named
    .filter(image => !attached.some(sent => sent.uri === image.uri) && !copied.has(image.uri))
    .map(image => ({
      uri: image.uri,
      name: image.name,
      src: httpImage.test(image.uri) ? image.uri : model.full[image.uri] || (model.thumbs[image.uri] ?? ''),
      place: null,
    }))
  const drafted = model.pending.flatMap((file, index) => (Attachments.isImage(file.mediaType) ? [{ file, index }] : []))
  // What tools answered with (a screenshot, a picture a tool read), once each, in the order the thread holds them.
  const fromTools = [
    ...new Set(
      model.messages.flatMap(message =>
        message.parts.flatMap(part => (part._tag === 'ToolResult' ? TimelineRead.toolImages(part.output).map(image => image.uri) : [])),
      ),
    ),
  ].flatMap(uri => {
    const src = model.thumbs[uri]
    return src === undefined || src === '' || attached.some(sent => sent.uri === uri) ? [] : [{ uri, name: 'Tool image', src, place: null }]
  })
  const queued = model.queuedImages.flatMap((image, at) => {
    const src = model.full[image.uri] || model.thumbs[image.uri]
    return src === undefined || src === '' || attached.some(sent => sent.uri === image.uri)
      ? []
      : [{ uri: image.uri, name: image.name, src, place: { number: at + 1, of: model.queuedImages.length } }]
  })
  return [
    ...attached,
    ...fromTools,
    ...named,
    ...drafted.map(({ file, index }, at) => ({ uri: pendingUri(index), name: file.name, src: file.dataUrl, place: { number: at + 1, of: drafted.length } })),
    ...queued,
  ]
}

/** The gallery over the timeline, drawn only while an image is open: its chunk loads with the first one. */
const galleryView = <M>(h: Html.H<M>, model: ThreadViewModel, inputs: ThreadViewInputs<M>) => {
  if (model.gallery === '') return []
  const images = imagesOf(model)
  return [
    h.div.key(`gallery:${inputs.panel}`).children(
      ImageGallery(h, {
        key: `gallery:${inputs.panel}`,
        props: {
          images,
          index: Math.max(
            0,
            images.findIndex(image => image.uri === model.gallery),
          ),
          menu: model.imageMenu === null ? null : { ...model.imageMenu, revealable: revealable(model.imageMenu.uri) },
        },
        onEmit: event =>
          Match.typeTags<typeof event, M | undefined>()({
            Closed: () => inputs.wrap(ThreadViewMessage.ClosedImage()),
            Stepped: event => inputs.wrap(ThreadViewMessage.SteppedImage({ delta: event.delta })),
            OpenedMenu: event => inputs.wrap(ThreadViewMessage.OpenedImageMenu({ uri: event.uri, x: event.x, y: event.y })),
            ClosedMenu: () => inputs.wrap(ThreadViewMessage.ClosedImageMenu()),
            BrokeImage: event => inputs.wrap(ThreadViewMessage.BrokeImage({ uri: event.uri, src: event.src })),
            PickedMenu: event =>
              model.imageMenu === null ? undefined : inputs.wrap(ThreadViewMessage.ActedOnImage({ uri: model.imageMenu.uri, action: event.action })),
          })(event),
      }),
    ),
  ]
}

/** An image's right-click menu, while open: its chunk loads with the first right click. The gallery draws its own. */
const imageMenuView = <M>(h: Html.H<M>, model: ThreadViewModel, inputs: ThreadViewInputs<M>) => {
  const open = model.imageMenu
  if (open === null || model.gallery !== '') return []
  return [
    h.div.key(`image-menu:${inputs.panel}`).children(
      ImageMenu(h, {
        key: `image-menu:${inputs.panel}:${open.uri}:${open.x}:${open.y}`,
        props: { uri: open.uri, x: open.x, y: open.y, revealable: revealable(open.uri) },
        onEmit: event =>
          inputs.wrap(event._tag === 'Closed' ? ThreadViewMessage.ClosedImageMenu() : ThreadViewMessage.ActedOnImage({ uri: open.uri, action: event.action })),
      }),
    ),
  ]
}

const fromComposer = (event: typeof ComposerEvents.Type): ThreadViewMessage => {
  return Match.valueTags(event, {
    Typed: (event): ThreadViewMessage => ThreadViewMessage.ComposerTyped({ value: event.value }),
    Recalled: (event): ThreadViewMessage => ThreadViewMessage.Recalled({ step: event.step }),
    OpenedImage: (event): ThreadViewMessage => ThreadViewMessage.OpenedImageRef({ imageRef: event.imageRef }),
    Submitted: (): ThreadViewMessage => ThreadViewMessage.Submitted({}),
    SubmittedNow: (): ThreadViewMessage => ThreadViewMessage.SubmittedNow(),
    SubmittedQueue: (): ThreadViewMessage => ThreadViewMessage.SubmittedQueue(),
    SharedRevision: (event): ThreadViewMessage => ThreadViewMessage.SharedRevision({ draftId: event.draftId, seq: event.seq }),
    EditedByOther: (event): ThreadViewMessage => ThreadViewMessage.EditedByOther({ participant: event.participant, at: event.at }),
  })
}

const fromTray = (event: typeof ComposerTrayEvents.Type): ThreadViewMessage => {
  return Match.valueTags(event, {
    RemovedFile: (event): ThreadViewMessage => ThreadViewMessage.RemovedFile({ index: event.index }),
    OpenedPending: (event): ThreadViewMessage => ThreadViewMessage.OpenedImage({ uri: pendingUri(event.index) }),
  })
}

const noticeStyles = {
  error: css.class({ marginBottom: 1 }),
  elsewhere: css.class({ marginTop: 0, marginBottom: 1, color: 'fg-muted', fontSize: 'sm' }),
  /** No box of its own: the tray is the attachment row's item, beside a plugin's chip. */
  files: css.class({ display: 'contents' }),
}

interface ThreadViewInputs<M> {
  /** The shell draws the timeline in its scroll column; above the composer card its notices, then the card's field. */
  readonly part: 'timeline' | 'notices' | 'composer' | 'files' | 'find'
  /** The layout's panel id: the composer's and the timeline's facts channels (`composer-facts.ts`, `timeline-facts.ts`). */
  readonly panel: string
  /** The rail's "User/Agent messages": the person's messages and the agent's final answers only. */
  readonly conversationOnly?: boolean
  readonly wrap: (message: ThreadViewMessage) => M
}

/** The timeline: this draw's rows, windowed, published on the tab's channel the component reads. */
const timelineView = <M>(h: Html.H<M>, model: ThreadViewModel, inputs: ThreadViewInputs<M>) => {
  const facts = timelineFactsOf(model)
  timelineChannels.of(inputs.panel).publish(inputs.conversationOnly === true ? { ...facts, items: TimelineRead.conversation(facts.items) } : facts)
  return h.div
    .key(`timeline:${inputs.panel}`)
    .attr('data-timeline-island', '')
    .children(
      Timeline(h, { key: `timeline:${inputs.panel}`, props: { panel: inputs.panel }, onEmit: event => inputs.wrap(fromTimeline(event)) }),
      ...galleryView(h, model, inputs),
      ...imageMenuView(h, model, inputs),
    )
}

/** A participant as the page names them: the profile's name, else the id. */
const personOf = (model: ThreadViewModel, participant: string) => (participant === '' ? 'Someone' : (model.names[participant]?.name ?? participant))

/** The held steer (multiplayer M9, D18), keyed by what it holds: a new hold draws a new line. */
const guardView = <M>(h: Html.H<M>, model: ThreadViewModel, inputs: ThreadViewInputs<M>) => {
  const guard = model.guard
  if (guard === null) return []
  const person = personOf(model, guard.participant)
  return [
    SteerGuard(h, {
      key: `guard:${inputs.panel}:${person}:${guard.kind}:${String(guard.at)}:${String(guard.now)}`,
      props: { scope: scopedId('').replace(/^--/u, ''), person, kind: guard.kind, at: guard.at, now: guard.now },
      onEmit: event => inputs.wrap(event._tag === 'Anyway' ? ThreadViewMessage.Submitted({ anyway: true }) : ThreadViewMessage.SubmittedQueue()),
    }),
  ]
}

/** Above the card: the last send's error. */
const noticesView = <M>(h: Html.H<M>, model: ThreadViewModel, inputs: ThreadViewInputs<M>) => {
  const errorId = scopedId('thread-error')
  return h.div.children(
    ...guardView(h, model, inputs),
    ...(model.sentBy === null
      ? []
      : [
          h.p
            .attr('id', scopedId('thread-sent-by'))
            .attr('role', 'status')
            .class(noticeStyles.elsewhere)
            .children(`Sent by ${personOf(model, model.sentBy.participant)}`),
        ]),
    ...(model.error === ''
      ? []
      : [
          h.p
            .attr('id', errorId)
            .class(classes(inlineError, noticeStyles.error))
            .attr('role', 'alert')
            .children(model.error, model.errorTag !== '' && SettingsFix(h, { key: `fix:${model.errorTag}`, props: { need: model.errorTag } })),
        ]),
    ...(model.elsewhere === null || model.threadId !== ''
      ? []
      : [
          h.p
            .attr('id', scopedId('thread-elsewhere'))
            .attr('role', 'status')
            .class(noticeStyles.elsewhere)
            .children(
              `Started on ${model.elsewhere.host}. `,
              h.a.attr('href', model.elsewhere.link).attr('target', '_blank').attr('rel', 'noopener').children(`Open it on ${model.elsewhere.host}`),
            ),
        ]),
  )
}

/** The field's own `minHeight` (`composer-component.ts`), held while its lazy island loads so the card never grows under it. */
const composerHost = css.class({ minHeight: '44px' })

/** The card's field: the thread view's facts are published here, where this draw knows them. */
const composerView = <M>(h: Html.H<M>, model: ThreadViewModel, inputs: ThreadViewInputs<M>) => {
  const channel = composerChannels.of(inputs.panel)
  const facts = {
    scope: scopedId('').replace(/^--/u, ''),
    threadId: model.threadId,
    draft: model.draft,
    draftCaret: model.draftCaret ?? null,
    recalling: PromptRecall.showing(model.recall, model.draft),
    busy: model.busy,
    subagentWorking: MirroredWorks.workingSince(model) !== undefined,
    answerWait: model.answerWait,
    runId: model.runId,
    pending: model.pending,
    preparing: model.preparing,
    busyEnter: model.busyEnter,
  }
  // The field already holds the keystroke it reported: republishing the same draft would render the composer a
  // second time for every key. A command's draft, a send's empty draft or any other fact still goes through.
  if (!(model.composerTyped && sameComposerFactsBesidesDraft(channel.current(), facts))) channel.publish(facts)
  // DSH keeps a thread's unsent draft and files across a switch and a reload: this browser holds them (`draft-store.ts`).
  Drafts.keep(model.threadId, model.draft, model.pending)
  return h.div
    .key(`composer:${inputs.panel}`)
    .attr('data-composer-island', '')
    .class(composerHost)
    .children(Composer(h, { key: `composer:${inputs.panel}`, props: { panel: inputs.panel }, onEmit: event => inputs.wrap(fromComposer(event)) }))
}

/** The card's files, the core item of its attachment row (`thread.composer.attachments`): they read the composer's facts. */
const filesView = <M>(h: Html.H<M>, inputs: ThreadViewInputs<M>) =>
  h.div
    .key(`files:${inputs.panel}`)
    .attr('data-files-island', '')
    .class(noticeStyles.files)
    .children(ComposerTray(h, { key: `files:${inputs.panel}`, props: { panel: inputs.panel }, onEmit: event => inputs.wrap(fromTray(event)) }))

const findStyles = {
  /** The docked row under the thread's header: the bar sits at its end at 1280, across the pane at 390. */
  dock: css.class({
    display: 'flex',
    flex: 'none',
    justifyContent: 'flex-end',
    paddingInline: 1.5,
    paddingBlock: 0.5,
    phone: { paddingInline: 0, paddingBlock: 0 },
  }),
  /** DSH's find bar, docked: a quiet card, 28 px controls, one row of fields and the scope beside them. */
  bar: css.class({
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    gap: 0.5,
    width: 'min(440px, 100%)',
    padding: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    // One ring for the whole card while its field has the focus (DESIGN.md, the composer's compound field).
    '&:has(input:focus-visible)': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
    // A phone's full-width sheet under the tab bar: no gutters, the pane's own edges.
    phone: { width: '100%', borderRadius: 0, borderInlineWidth: 0, borderBlockWidth: '1px' },
  }),
  row: css.class({ display: 'flex', alignItems: 'center', gap: 0.25, minWidth: 0 }),
  icon: css.class({ flex: 'none', width: '14px', height: '14px', marginInlineStart: '6px', marginInlineEnd: '2px', backgroundColor: 'fg-subtle' }),
  input: css.class({
    flex: 1,
    minWidth: 0,
    height: '28px',
    paddingInline: 0.5,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'fg',
    fontSize: 'sm',
    outline: 'none',
    // The browser's search decorations duplicate our close button.
    '&::-webkit-search-cancel-button, &::-webkit-search-decoration': { display: 'none' },
    phone: { height: '44px', fontSize: 'field' },
  }),
  count: css.class({
    flex: 'none',
    minWidth: '56px',
    paddingInline: 0.5,
    color: 'fg-muted',
    fontSize: 'xs',
    fontVariantNumeric: 'tabular-nums',
    textAlign: 'right',
    whiteSpace: 'nowrap',
  }),
  button: css.class({ display: 'inline-flex', flex: 'none', alignItems: 'center', justifyContent: 'center', phone: { minWidth: '44px', minHeight: '44px' } }),
  flip: css.class({ transform: 'rotate(180deg)' }),
  /** DSH's All / User / Agent / Tools scope: a quiet chip per kind, the searched ones filled and bold. */
  segments: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 0.5, paddingInlineStart: '26px', phone: { paddingInlineStart: '8px' } }),
  segment: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: '22px',
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    fontSize: 'xs',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    '&[aria-pressed="true"]': { backgroundColor: 'bg-hover', borderColor: 'border-strong', color: 'fg', fontWeight: 'semibold' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    phone: { minWidth: '44px', minHeight: '44px', paddingInline: 1.5 },
  }),
  /** Closed, the bar leaves one invisible element behind so its marks are cleared once, without a redraw per keystroke. */
  cleared: css.class({ display: 'none' }),
} as const

/** The find field takes the focus and selects its text each time the bar opens (or ⌘F is pressed again). */
const FindFocus = Mount.make('ThreadFindFocus', { args: { opens: Schema.Int } }, (node: Element) =>
  Effect.sync(() => {
    if (node instanceof HTMLInputElement) {
      node.focus()
      node.select()
    }
  }).pipe(Effect.as(Component.noop)),
)

/** One owner per thread panel, so a bar's marks are the bar's own and closing it clears only them. */
const findOwners = new Map<string, MarkOwner>()
const findOwnerOf = (panel: string): MarkOwner => {
  const known = findOwners.get(panel)
  if (known !== undefined) return known
  const owner: MarkOwner = { mark: Symbol(panel) }
  findOwners.set(panel, owner)
  return owner
}

/**
 * Paints the bar's marks once the row its match names is drawn, as the thread view pages it in: the first paint often runs
 * before the row lands, and the element's key moves to mount again when more rows are drawn.
 */
const FindMarks = Mount.make(
  'ThreadFindMarks',
  { args: { root: Schema.String, query: Schema.String, messageId: Schema.String, occurrence: Schema.Int } },
  (_node: Element, args) =>
    Effect.gen(function* () {
      const { FindMarks: marks } = yield* Effect.promise(() => import('@notrecode/web-plugin/find-marks'))
      const root = document.getElementById(args.root)
      if (root === null) return Component.noop
      const owner = findOwnerOf(args.root)
      for (let attempt = 0; attempt < 40; attempt += 1) {
        if (marks.paint({ root, owner, query: args.query, messageId: args.messageId, occurrence: args.occurrence })) break
        yield* Effect.sleep(Duration.millis(50))
      }

      return Component.noop
    }),
)

/** Closed: drops this tab's marks. */
const FindCleared = Mount.make('ThreadFindCleared', { args: { root: Schema.String } }, (_node: Element, args) =>
  Effect.gen(function* () {
    const { FindMarks: marks } = yield* Effect.promise(() => import('@notrecode/web-plugin/find-marks'))
    yield* Effect.sync(() => marks.clear(findOwnerOf(args.root)))

    return Component.noop
  }),
)

/**
 * Find in thread (DSH's ThreadFindBar): a field over the timeline's top right, `n of N` counted from the newest match,
 * Enter older and Shift+Enter newer, a toggle that also searches tool calls and their output, and Escape. Every action is
 * a typed ThreadViewMessage; the thread view holds the matches over the whole thread, so this draws and reports only.
 */
const findView = <M>(h: Html.H<M>, model: ThreadViewModel, inputs: ThreadViewInputs<M>) => {
  const root = scopedId('thread-scroll')
  if (!model.find.open) return h.div.key(`find-cleared:${inputs.panel}`).class(findStyles.cleared).onMount(FindCleared({ root }))
  const find = model.find
  const count = find.matches.length
  const label = (() => {
    if (find.query.trim() === '') return ''
    if (find.loading) return 'Searching…'
    if (count === 0) return 'No results'
    return FindInThread.label({ index: find.index, count, truncated: find.truncated })
  })()
  const match = find.matches[find.index]
  const typed = (payload: { readonly value: string }) => inputs.wrap(ThreadViewMessage.FindTyped({ value: payload.value }))
  const keyed = (payload: { readonly key: string; readonly shift: boolean; readonly composing: boolean }) => {
    if (payload.key === 'Escape') return inputs.wrap(ThreadViewMessage.FindClosed())
    if (payload.key !== 'Enter' || payload.composing) return undefined
    return inputs.wrap(ThreadViewMessage.FindStepped({ direction: payload.shift ? 'newer' : 'older' }))
  }
  return h.div
    .key(`find:${inputs.panel}:${String(find.opens)}`)
    .attr('data-part', 'thread-find-dock')
    .class(findStyles.dock)
    .children(
      h.div
        .attr('role', 'search')
        .attr('aria-label', 'Find in thread')
        .attr('data-part', 'thread-find')
        .class(findStyles.bar)
        .on('keydown', payload => (payload.key === 'Escape' ? inputs.wrap(ThreadViewMessage.FindClosed()) : undefined), { preventDefault: true })
        .children(
          h.div.class(findStyles.row).children(
            h.span.class(classes(iconMasks.search, findStyles.icon)).attr('aria-hidden', 'true'),
            h.input
              .attr('type', 'search')
              .attr('data-find-input', '')
              .attr('aria-label', 'Find in thread')
              .attr('aria-describedby', scopedId('find-count'))
              .attr('aria-keyshortcuts', 'Meta+F Control+F')
              .attr('placeholder', 'Find in thread')
              .attr('autocomplete', 'off')
              .attr('spellcheck', 'false')
              .attr('enterkeyhint', 'search')
              .class(findStyles.input)
              .value(find.query)
              .onMount(FindFocus({ opens: find.opens }))
              .on('input', typed)
              .on('keydown', keyed, { preventDefault: true }),
            h.span
              .attr('id', scopedId('find-count'))
              .attr('role', 'status')
              .attr('aria-live', 'polite')
              .attr('data-find-count', '')
              .class(findStyles.count)
              .children(label),
            h.button
              .attr('type', 'button')
              .attr('data-find-step', 'older')
              .attr('aria-label', 'Find older match (Enter)')
              .attr('data-tip', 'Older match (Enter)')
              .attr('data-tip-side', 'bottom')
              .class(classes(buttonClasses.iconSm, findStyles.button))
              .disabled(count === 0)
              .on('click', inputs.wrap(ThreadViewMessage.FindStepped({ direction: 'older' })))
              .children(h.span.class(classes(iconMasks.chevronDown, findStyles.flip)).attr('aria-hidden', 'true')),
            h.button
              .attr('type', 'button')
              .attr('data-find-step', 'newer')
              .attr('aria-label', 'Find newer match (Shift+Enter)')
              .attr('data-tip', 'Newer match (Shift+Enter)')
              .attr('data-tip-side', 'bottom')
              .class(classes(buttonClasses.iconSm, findStyles.button))
              .disabled(count === 0)
              .on('click', inputs.wrap(ThreadViewMessage.FindStepped({ direction: 'newer' })))
              .children(h.span.class(iconMasks.chevronDown).attr('aria-hidden', 'true')),
            h.button
              .attr('type', 'button')
              .attr('data-find-close', '')
              .attr('aria-label', 'Close find (Esc)')
              .attr('data-tip', 'Close (Esc)')
              .attr('data-tip-side', 'bottom')
              .class(classes(buttonClasses.iconSm, findStyles.button))
              .on('click', inputs.wrap(ThreadViewMessage.FindClosed()))
              .children(h.span.class(iconMasks.close).attr('aria-hidden', 'true')),
          ),
          h.div
            .attr('role', 'group')
            .attr('aria-label', 'Search in')
            .class(findStyles.segments)
            .children(
              ...(
                [
                  ['all', 'All'],
                  ['user', 'User'],
                  ['agent', 'Agent'],
                  ['tools', 'Tools'],
                ] as const
              ).map(([kind, text]) => {
                const pressed = kind === 'all' ? find.kinds.length === 3 : find.kinds.includes(kind)
                return h.button
                  .attr('type', 'button')
                  .attr('data-find-scope', kind)
                  .attr('aria-pressed', pressed ? 'true' : 'false')
                  .class(findStyles.segment)
                  .on('click', inputs.wrap(ThreadViewMessage.FindScoped({ kind })))
                  .children(text)
              }),
            ),
          !(match === undefined || match.callId !== '') &&
            h.div
              .key(`find-marks:${inputs.panel}:${String(find.index)}:${String(model.messages.length)}:${String(model.shown)}`)
              .class(findStyles.cleared)
              .onMount(FindMarks({ root, query: find.query, messageId: match.messageId, occurrence: match.occurrence })),
        ),
    )
}

const view = <M>(h: Html.H<M>, model: ThreadViewModel, inputs: ThreadViewInputs<M>) => {
  switch (inputs.part) {
    case 'timeline':
      return timelineView(h, model, inputs)
    case 'notices':
      return noticesView(h, model, inputs)
    case 'files':
      return filesView(h, inputs)
    case 'composer':
      return composerView(h, model, inputs)
    case 'find':
      return findView(h, model, inputs)
  }
}

/** The thread view part: what the thread panel part calls for its thread. */
export class ThreadViewPart {
  static readonly layer = layer
  static readonly init = init
  static readonly update = updateKeepingTag
  static readonly sendsAlone = sendsAlone
  static readonly subscriptions = subscriptions
  static readonly view = view
  /** The timeline rows a draw shows: what a test reads to see whether a "Since you left" line is drawn. */
  static readonly rows = rowsOf
  static readonly preferencesOf = preferencesOf
  static readonly roleOf = roleOf
}
