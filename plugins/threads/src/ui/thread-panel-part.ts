import type { Message as ThreadMessage } from '@notrecode/threads/contracts'
import { Command, Component, Mount, Subscription, UiSchema, type View } from '@effect/ui'
import type { Html } from '@effect/ui/html'
import { IslandEvents, IslandInstance } from '@notrecode/web-plugin'
import { ScrollToTurn } from '@notrecode/web-plugin/scroll-to-turn'
import { turnList } from '@notrecode/web-plugin/turn-list'
import { Effect, Layer, Match, Option, Record, Schema, Stream } from 'effect'
import { ContextShown, FitHeader } from '@notrecode/threads/header-measures'
import { classes, phoneTargets, srOnly, truncate } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import type { ContextColumnPlace } from '@notrecode/web-plugin/context-column'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { scopedId } from '@notrecode/web-plugin/id-scope'
import { TimelineRead } from '@notrecode/threads/timeline'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Pending, PickedFile } from '@notrecode/threads/web/attachments'
import { QueueChange } from '@notrecode/threads/web/queue-change'
import { PageDialog } from '@notrecode/web-plugin/dialog'
import { pageAddFlow } from '@notrecode/web-plugin/add-flow'
import { pageThreadViews } from '@notrecode/web-plugin/thread-views'
import { threadHeaderChannels } from '@notrecode/web-plugin/thread-header-channels'
import { ComposerBar } from '@notrecode/threads/web/composer-bar'
import { RunControlMessage, RunControlModel, RunControlPart } from '@notrecode/runs/web/run-control-part'
import { ThreadRegions, type ThreadRegionName } from '@notrecode/threads/web/thread-regions'
import { type FleetLink, fleetLink } from '@notrecode/web-plugin/fleet-link'
import { ThreadAccess } from '@notrecode/threads/web/thread-rights'
import { pageUrl } from '@notrecode/web-plugin/page-url'
import { TurnScope, turnUrl } from '@notrecode/threads/web/turn-scope'
import { ScrubberEvents } from '@notrecode/threads/web/scrub'
import { ThreadReplayEvent, type ThreadReplayState } from '@notrecode/threads/web/thread-replay'
import {
  openThread,
  pendingCall,
  type ThreadViewOut,
  ThreadViewMessage,
  ThreadViewModel,
  ThreadViewPart,
  type ThreadViewStep,
} from '@notrecode/threads/web/thread-view-part'

/** Loaded with the first panel that draws it, as the islands were: the page's entry carries none of them. */
const ComposerMore = Component.lazy('ComposerMore', () => import('@notrecode/threads/web/composer-more-component').then(module => module.ComposerMore))
const ColumnHandle = Component.lazy('ColumnHandle', () => import('@notrecode/web-plugin/column-handle').then(module => module.ColumnHandle))
const ProjectPicker = Component.lazy('ProjectPicker', () => import('@notrecode/threads/project-picker').then(module => module.ProjectPicker))
const StartBar = Component.lazy('StartBar', () => import('@notrecode/threads/web/start-bar-component').then(module => module.StartBar))
// The add flows load with their first open: the page's own chunk stays the picker and the start bar.
const TurnRail = Component.lazy('TurnRail', () => import('@notrecode/threads/web/turn-rail-component').then(module => module.TurnRail))
const QueueThreadPicker = Component.lazy('QueueThreadPicker', () => import('./queue-thread-picker.ts').then(module => module.QueueThreadPicker))
const Scrubber = Component.lazy('Scrubber', () => import('@notrecode/threads/web/scrubber').then(module => module.Scrubber))

/**
 * One live thread as a part of the Effect UI shell (`plans/30-effect-ui.md` §6): its view and run, composed in one Model the shell keeps per thread tab (keyed by the layout's panel id), so two tabs on two
 * threads stream, run and keep their drafts independently. The children's cross-talk (a started turn resets the run
 * control) stays inside this part; what the panel asks the shell for lands in `outbox` for one update.
 */

/** What a child asks its panel for: follow a run it started (approving a plan starts the build turn). */
const ThreadHeaderAsk = Schema.Union([Schema.TaggedStruct('FollowRun', { runId: Schema.String })])
type ThreadHeaderAsk = typeof ThreadHeaderAsk.Type

/**
 * What a thread panel asks the shell for: show the thread this panel just created (its tab follows), the palette, or
 * another panel a dock row names (the thread's processes, its subagents).
 */
export const ThreadPanelOut = Schema.Union([
  Schema.TaggedStruct('Created', { threadId: Schema.String, title: Schema.String }),
  Schema.TaggedStruct('OpenPanel', { kind: Schema.String, params: Schema.Record(Schema.String, Schema.String) }),
  // A phone edits a thread's title in its own bar (the strip's tab is not drawn there, `base.css`): the shell renames it
  // through `page.thread.rename`, the command a tab's field runs.
  Schema.TaggedStruct('RenameThread', { threadId: Schema.String, title: Schema.String }),
])
export type ThreadPanelOut = typeof ThreadPanelOut.Type

/**
 * A reading position as the first message in view and how far its top sits from the pane's top, not as a pixel offset:
 * rows at the foot that appear or grow (the back-to-bottom button, a plugin row, a finished run) move every offset
 * from the bottom of the reversed column, but not the message being read. `top` (0 at the newest message) still says
 * whether the reader left the bottom.
 */
const ReadingPlace = Schema.Struct({ top: Schema.Number, messageId: Schema.NullOr(Schema.String), offset: Schema.Number })
type ReadingPlace = typeof ReadingPlace.Type

/** How far up the reversed column the reader can be and still count as at the newest message. */
const followSlack = 40
const isFollowing = (reading: ReadingPlace | null) => (reading?.top ?? 0) > -followSlack

const readingPlace = (scroller: Element): ReadingPlace => {
  const top = Math.min(0, scroller.scrollTop)
  const paneTop = scroller.getBoundingClientRect().top
  for (const message of scroller.querySelectorAll('[data-message-id]')) {
    const box = message.getBoundingClientRect()
    if (box.bottom > paneTop) return { top, messageId: message.getAttribute('data-message-id'), offset: box.top - paneTop }
  }
  return { top, messageId: null, offset: 0 }
}

/** Puts the saved message back at its place in the pane; false while the timeline cannot show it yet. */
const restoreReading = (scroller: Element, saved: ReadingPlace) => {
  if (isFollowing(saved) || saved.messageId === null) {
    const top = isFollowing(saved) ? 0 : saved.top
    scroller.scrollTop = top
    return Math.abs(scroller.scrollTop - top) <= 1
  }
  const message = scroller.querySelector(`[data-message-id="${CSS.escape(saved.messageId)}"]`)
  if (message === null) return false
  const offset = () => message.getBoundingClientRect().top - scroller.getBoundingClientRect().top
  scroller.scrollBy({ top: offset() - saved.offset })
  return Math.abs(offset() - saved.offset) <= 1
}

export const ThreadPanelModel = Schema.Struct({
  /** What the last update asked the shell for; the next update clears it. */
  outbox: Schema.NullOr(ThreadPanelOut),
  runControl: RunControlModel,
  threadView: ThreadViewModel,
  /** Where this panel's reader was in the thread; null lets a fresh thread land on its unread line. */
  reading: Schema.NullOr(ReadingPlace),
  turnScope: TurnScope,
  /**
   * The conversation column's width in px, from its handle (DSH's width handle); `null` is the default 768 px. Each
   * panel keeps its own, and a new panel starts from the last one chosen (`localStorage`).
   */
  columnWidth: Schema.NullOr(Schema.Number),
  /** Queue changes this panel made: each one reads the dock's queue again. */
  queue: Schema.Number,
  /** A file drag is over this panel: its drop mask says where the files go. */
  dropping: Schema.Boolean,
  /** How many pinned header chips a phone's bar has room for (`@notrecode/threads/header-measures`); `null`: all, on a wide page or unmeasured. */
  headerFit: Schema.NullOr(Schema.Number),
  /** The context column is on screen beside the conversation (`@notrecode/threads/header-measures`); assumed until the first measure. */
  contextShown: Schema.Boolean,
  /**
   * The title as the bar is editing it, or `null`: a phone's bar names the thread itself and the strip's tab (where a wide
   * page edits it) is not drawn there, so the field takes the title's place. `opened` is what the bar showed when the
   * field opened, so an unchanged title renames nothing.
   */
  titleDraft: Schema.NullOr(Schema.Struct({ value: Schema.String, opened: Schema.String })),
  /** The queued message whose Move to thread… picker is open, or null. */
  queuePicking: Schema.NullOr(Schema.String),
})
export type ThreadPanelModel = typeof ThreadPanelModel.Type

/** The wrapper tags are the Foldkit panel's, so the shell's page commands build the same messages. */
export const ThreadPanelMessage = UiSchema.TaggedEnum({
  HeaderAsked: { ask: ThreadHeaderAsk },
  GotRunControlMessage: { message: RunControlMessage },
  GotThreadViewMessage: { message: ThreadViewMessage },
  /** A rail mark was pressed: scroll the timeline to that person's message. */
  PressedTurn: { elementId: Schema.String },
  PickedTurnScope: { panel: Schema.String, scope: TurnScope },
  ReadTurnScope: { scope: TurnScope },
  SavedTurnScope: {},
  /** The timeline scrolled the message into view (`ScrollToTurn`). */
  ScrolledToTurn: {},
  /** A scroll in this panel's current thread (`FollowTail`). */
  Scrolled: { threadId: Schema.String, place: ReadingPlace },
  /** The back-to-bottom button: scroll to the newest message. */
  PressedBottom: {},
  /** The "Jump to composer" skip link at the top of a thread with messages: the focus goes to the draft. */
  JumpedToComposer: {},
  /** The column's handle moved (a drag, an arrow key, `page.thread.width`): `null` resets it. */
  ResizedColumn: { width: Schema.NullOr(Schema.Number) },
  /** The width is kept for the next panel (`RememberColumn`). */
  RememberedColumn: {},
  /** A dock row opens the panel it summarises. */
  OpenedPanel: { kind: Schema.String, params: Schema.Record(Schema.String, Schema.String) },
  /** A queued message's row (or `page.thread.queue`): move, delete, steer with, run next or edit it. */
  ChangedQueue: { id: Schema.String, change: QueueChange },
  /** The queue was paused or resumed (`page.thread.queue.pause`). */
  PausedQueue: { paused: Schema.Boolean },
  /** A queued message's row asked which thread to move it to: the picker opens. */
  StartedQueuePick: { id: Schema.String },
  /** The picker closed without a pick. */
  ClosedQueuePick: {},
  /** The queue changed, or why not; `edited` is what an edit took out (its words and its files), for the composer. */
  QueueChanged: { error: Schema.String, edited: Schema.NullOr(Schema.Struct({ text: Schema.String, files: Schema.Array(Pending) })) },
  /** A file drag entered the panel, anywhere over the conversation or the composer. */
  DragEntered: {},
  /** It left without a drop, or the drag ended elsewhere. */
  DragLeft: {},
  /** Files dropped on the panel: they join the composer's tray, as picked or pasted ones do. */
  DroppedFiles: { files: Schema.Array(PickedFile) },
  /** The phone header measured how many pinned chips fit (`FitHeader`); the rest move into the thread's ⋯. */
  HeaderFitted: { pinned: Schema.NullOr(Schema.Number) },
  /** The context column came on screen or left it (`ContextShown`): the header and the dock show what it no longer does. */
  ContextMeasured: { shown: Schema.Boolean },
  /** A phone's bar title was pressed: it becomes the field that renames the thread, from the title it shows. */
  BeganTitle: { title: Schema.String },
  /** The title field's text, as it is typed. */
  TypedTitle: { value: Schema.String },
  /** Enter, or leaving the field: the thread takes the new title. */
  CommittedTitle: {},
  /** Escape: the title stays as it was. */
  CancelledTitle: {},
})

/**
 * Scrolls one of the timeline's messages into view: the rail's binding. The message's element id is the timeline's own
 * (`msg-<id>`, scoped per tab), so the command needs nothing but that id.
 */
/**
 * Runs one queued message's change (`QueueChange`) through `agent.queue.*` (`queue-change-run.ts`): the queue
 * contract and the code that calls it load with the first change, as they do with the first queue.
 */
class ChangeQueue extends Command.Service<ChangeQueue>()('ChangeQueue', {
  args: { threadId: Schema.String, id: Schema.String, change: QueueChange, busy: Schema.Boolean },
  success: ThreadPanelMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const dialogs = yield* PageDialog

      return input =>
        Effect.promise(() => import('@notrecode/threads/web/queue-change-run')).pipe(
          Effect.flatMap(({ QueueChanges }) => QueueChanges.run(client, dialogs, input)),
          Effect.map(answer => ThreadPanelMessage.QueueChanged(answer)),
        )
    }),
  )
}

/**
 * Pauses or resumes the thread's queue (`agent.queue.pause` / `agent.queue.resume`), loaded with the first change as
 * `ChangeQueue` is: a refusal answers `QueueChanged` with its words.
 */
class PauseQueue extends Command.Service<PauseQueue>()('PauseQueue', {
  args: { threadId: Schema.String, paused: Schema.Boolean },
  success: ThreadPanelMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return input =>
        Effect.promise(() => import('@notrecode/threads/web/queue-change-run')).pipe(
          Effect.flatMap(({ QueueChanges }) => QueueChanges.pause(client, input)),
          Effect.map(answer => ThreadPanelMessage.QueueChanged(answer)),
        )
    }),
  )
}

/**
 * Back to the newest message, smoothly: the column is reversed, so its bottom is scroll offset 0. The button stays until
 * the column arrives (`FollowTail` says so), so a glide the reader interrupts keeps its way back.
 */
const ScrollToBottom = Command.make('ScrollToBottom', { args: { elementId: Schema.String } }, ({ elementId }) =>
  Effect.sync(() => {
    document.getElementById(elementId)?.scrollTo({ top: 0, behavior: 'smooth' })
    return ThreadPanelMessage.ScrolledToTurn()
  }),
)

const FocusDraft = Command.make('FocusDraft', { args: { elementId: Schema.String } }, ({ elementId }) =>
  Effect.sync(() => {
    document.getElementById(elementId)?.focus()
    return ThreadPanelMessage.ScrolledToTurn()
  }),
)

/** Whether the reader is within 40 px of the newest message, reported only when it changes. */
/** The column's default width (DESIGN.md's reading measure), and the range its handle moves in. */
const defaultColumn = 768
const narrowestColumn = 480
const widestColumn = 2400
const columnKey = 'notre.thread.column-width'
const clampColumn = (width: number) => Math.round(Math.min(widestColumn, Math.max(narrowestColumn, width)))

/** The width the last panel chose: a new panel starts there. Storage a browser refuses reads as the default. */
const readColumnWidth = (): number | null => {
  try {
    const stored = Number(globalThis.localStorage?.getItem(columnKey) ?? '')
    return Number.isFinite(stored) && stored > 0 ? clampColumn(stored) : null
  } catch {
    return null
  }
}

/** Keeps the chosen width for the next panel; `null` forgets it. */
const RememberColumn = Command.make('RememberColumn', { args: { width: Schema.NullOr(Schema.Number) } }, ({ width }) =>
  Effect.sync(() => {
    try {
      if (width === null) globalThis.localStorage?.removeItem(columnKey)
      else globalThis.localStorage?.setItem(columnKey, String(width))
    } catch {
      // A browser that refuses storage keeps the width for this panel only.
    }
    return ThreadPanelMessage.RememberedColumn()
  }),
)

/** Room left above the "Since you left" line as a thread opens on it, so the last read message peeks in. */
const sincePeek = 48
/** The scroller's attribute that says whether the reader's place was read yet. */
const seenAttribute = 'data-seen'

/**
 * Discord's new-messages line, Zulip's "where you land": once the reader's place is read (`data-seen="read"`), the pane
 * scrolls its "Since you left" line to the top as soon as the timeline draws it, once per thread it shows, and keeps it
 * there while later rows draw or grow (older pages, a plugin's row at the foot). The reader scrolling, tapping or
 * pressing a key ends both the wait and the hold; no line by then, the pane stays at its newest message.
 */
const landOnSince = (scroller: Element, saved: ReadingPlace | null) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const document = scroller.ownerDocument
      let landed = saved !== null
      let held = false
      let restoring = saved !== null
      const toLine = () => {
        const line = scroller.querySelector('[data-part="since"]')
        if (line === null) return false
        scroller.scrollBy({ top: line.getBoundingClientRect().top - scroller.getBoundingClientRect().top - sincePeek })
        return true
      }
      const land = () => {
        if (restoring && saved !== null) {
          // A rebuilt timeline may not hold the anchor, or be tall enough to reach it, until its rows arrive.
          restoring = !restoreReading(scroller, saved)
          return
        }
        if (scroller.getAttribute(seenAttribute) !== 'read') return
        if (landed) {
          if (held) toLine()
          return
        }
        // The timeline may draw the line a frame after the place is read: wait for it rather than settle on its absence.
        if (!toLine()) return
        landed = true
        held = true
      }
      const release = () => {
        restoring = false
        held = false
        if (scroller.getAttribute(seenAttribute) === 'read') landed = true
      }
      const observer = new MutationObserver(land)
      observer.observe(scroller, { childList: true, subtree: true, attributes: true, attributeFilter: [seenAttribute] })
      // Rows that grow without a DOM change (a font, an image, a code block's highlight) move the line too.
      const resized = new ResizeObserver(land)
      if (scroller.firstElementChild !== null) resized.observe(scroller.firstElementChild)
      const acts = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const
      for (const act of acts) document.addEventListener(act, release, { passive: true, capture: true })
      land()
      return {
        restoring: () => restoring,
        stop: () => {
          observer.disconnect()
          resized.disconnect()
          for (const act of acts) document.removeEventListener(act, release, { capture: true })
        },
      }
    }),
    setup => Effect.sync(setup.stop),
  )

const FollowTail = Mount.makeStream(
  'FollowTail',
  { args: { scroller: Schema.String, reading: Schema.NullOr(ReadingPlace) } },
  (node: Element, { scroller, reading }) =>
    Stream.unwrap(
      Effect.gen(function* () {
        // The scroller is kept across a thread switch: a fresh thread opens at its newest message (the reversed column's
        // 0) instead of the previous thread's offset.
        const element = node.ownerDocument.getElementById(scroller)
        if (element === null) return Stream.empty
        if (reading === null) element.scrollTop = 0
        return yield* landOnSince(element, reading).pipe(
          Effect.map(setup =>
            Stream.fromEventListener<Event>(element, 'scroll', { passive: true }).pipe(
              Stream.filter(() => element.isConnected && !setup.restoring()),
              Stream.map(() => readingPlace(element)),
              Stream.changesWith((left, right) => left.top === right.top && left.messageId === right.messageId && left.offset === right.offset),
            ),
          ),
        )
      }),
    ),
)

export type ThreadPanelMessage = typeof ThreadPanelMessage.Type

/** What every thread panel's Commands need: the page's connection. */
const layer = Layer.mergeAll(ThreadViewPart.layer, RunControlPart.layer, ChangeQueue.layer.pipe(Layer.provide(PageDialog.layer)), PauseQueue.layer)

interface ThreadPanelStep {
  readonly model: ThreadPanelModel
  readonly commands: ReadonlyArray<Command.Command<ThreadPanelMessage, Layer.Success<typeof layer>>>
}

const fromRunControl = (message: RunControlMessage) => ThreadPanelMessage.GotRunControlMessage({ message })
const fromThreadView = (message: ThreadViewMessage) => ThreadPanelMessage.GotThreadViewMessage({ message })

const decodeIslandEvent = Schema.decodeUnknownOption(IslandEvents)

/** Why a drop would attach nothing here, in the mask's words; `''` when the composer takes it (`GotFiles`'s own rule). */
const dropRefusal = (model: ThreadPanelModel): string => {
  if (model.threadView.threadId !== '') {
    const reader = ThreadAccess.readerOf(model.threadView.rights)
    if (reader === 'comment') return 'Comment only: this thread takes no files'
    if (reader === 'view') return 'View only: this thread takes no files'
  }
  if (model.threadView.busy && model.threadView.threadId === '') return 'Files attach once the thread opens'
  return ''
}
const acceptsFiles = (model: ThreadPanelModel) => dropRefusal(model) === ''
const headerAsked = (ask: ThreadHeaderAsk) => ThreadPanelMessage.HeaderAsked({ ask })

const wrapped = <A, R, B>(commands: ReadonlyArray<Command.Command<A, R>>, wrap: (message: A) => B): ReadonlyArray<Command.Command<B, R>> =>
  commands.map(command => Command.map(command, wrap))

const saveTurnScope = Command.make('SaveTurnScope', { args: { panel: Schema.String, scope: TurnScope }, mode: 'queue' }, ({ panel, scope }) =>
  Effect.sync(() => {
    pageUrl.of().write(turnUrl.patch({ instance: panel, values: { turnScope: scope } }), 'push')
    return ThreadPanelMessage.SavedTurnScope()
  }),
)

const init = (): ThreadPanelStep => {
  const opened = ThreadViewPart.init()
  return {
    model: {
      outbox: null,
      runControl: RunControlPart.init(''),
      threadView: opened.model,
      reading: null,
      turnScope: 'all',
      queue: 0,
      dropping: false,
      columnWidth: readColumnWidth(),
      headerFit: null,
      contextShown: true,
      titleDraft: null,
      queuePicking: null,
    },
    commands: wrapped(opened.commands, fromThreadView),
  }
}

/** The thread view's news, as the Foldkit panel's `onOut` read it: the shell's outbox, or the run control's reset. */
const onThreadViewOut = (model: ThreadPanelModel, out: ThreadViewOut): ThreadPanelModel => {
  return Match.valueTags(out, {
    ThreadCreated: (out): ThreadPanelModel => ({ ...model, outbox: { _tag: 'Created', threadId: out.threadId, title: model.threadView.title } }),
    StartedRun: (out): ThreadPanelModel => ({ ...model, runControl: RunControlPart.init(out.runId) }),
    // A plugin's item in the timeline (a revision chip) opens its panel beside the thread.
    OpenPanel: (out): ThreadPanelModel => ({ ...model, outbox: { _tag: 'OpenPanel', kind: out.kind, params: out.params } }),
  })
}

/**
 * An approval answered sets the run going again before the call's own result arrives: the parked call is running from
 * then, so the Working signals come back while it runs instead of after.
 */
const answeredApproval = (view: ThreadPanelModel['threadView'], before: RunControlModel, after: RunControlModel): ThreadPanelModel['threadView'] => {
  const resumed = before.state === 'waitingApproval' && after.state === 'running' && after.pendingApproval === null
  if (!resumed || !Object.values(view.toolStatus).includes('approval')) return view
  return {
    ...view,
    toolStatus: Record.map(view.toolStatus, status => (status === 'approval' ? 'running' : status)),
  }
}

const threadViewStepped = (model: ThreadPanelModel, step: ThreadViewStep): ThreadPanelStep => {
  const next = { ...model, threadView: step.model, reading: model.threadView.threadId === step.model.threadId ? model.reading : null }
  return { model: step.out === undefined ? next : onThreadViewOut(next, step.out), commands: wrapped(step.commands, fromThreadView) }
}

const update = (current: ThreadPanelModel, message: ThreadPanelMessage): ThreadPanelStep => {
  const model: ThreadPanelModel = { ...current, outbox: null }
  return Match.valueTags(message, {
    // A child started a turn (approving a plan): the header follows its run.
    HeaderAsked: (message): ThreadPanelStep => ({ model: { ...model, runControl: RunControlPart.init(message.ask.runId) }, commands: [] }),
    GotRunControlMessage: (message): ThreadPanelStep => {
      const step = RunControlPart.update(model.runControl, message.message)
      const answered = answeredApproval(model.threadView, model.runControl, step.model)
      // A rate limit's countdown, or a question the run asked: the turn does no work, so the timeline draws no Working clock.
      const answerWait = RunControlPart.waitsOnAnswer(step.model)
      const waitingOut = (step.model.state === 'waiting' && step.model.pendingWait?.reason !== undefined) || answerWait
      const next = {
        ...model,
        runControl: step.model,
        threadView: answered.waitingOut === waitingOut && answered.answerWait === answerWait ? answered : { ...answered, waitingOut, answerWait },
      }
      if (message.message._tag !== 'Retried') return { model: next, commands: wrapped(step.commands, fromRunControl) }
      // The retried run is the thread's turn again: the composer offers Stop and the working line comes back.
      const resumed = threadViewStepped(next, ThreadViewPart.update(next.threadView, ThreadViewMessage.Retried({ runId: message.message.runId })))
      return { model: resumed.model, commands: [...wrapped(step.commands, fromRunControl), ...resumed.commands] }
    },
    // The rail's own scroll-to-turn, shared with the composer statistics' jump list (`@notrecode/web-plugin/scroll-to-turn`).
    PressedTurn: (message): ThreadPanelStep => ({
      model,
      commands: [Command.map(ScrollToTurn.make({ elementId: message.elementId }), () => ThreadPanelMessage.ScrolledToTurn())],
    }),
    PickedTurnScope: (message): ThreadPanelStep => ({
      model: { ...model, turnScope: message.scope },
      commands: [saveTurnScope.make({ panel: message.panel, scope: message.scope })],
    }),
    ReadTurnScope: (message): ThreadPanelStep => ({ model: model.turnScope === message.scope ? model : { ...model, turnScope: message.scope }, commands: [] }),
    ScrolledToTurn: (): ThreadPanelStep => ({ model, commands: [] }),
    SavedTurnScope: (): ThreadPanelStep => ({ model, commands: [] }),
    Scrolled: (message): ThreadPanelStep => ({
      model: message.threadId === model.threadView.threadId ? { ...model, reading: message.place } : model,
      commands: [],
    }),
    OpenedPanel: (message): ThreadPanelStep => ({
      model: { ...model, outbox: { _tag: 'OpenPanel', kind: message.kind, params: message.params } },
      commands: [],
    }),
    ChangedQueue: (message): ThreadPanelStep =>
      model.threadView.threadId === ''
        ? { model, commands: [] }
        : {
            model: { ...model, queuePicking: null },
            commands: [ChangeQueue.make({ threadId: model.threadView.threadId, id: message.id, change: message.change, busy: model.threadView.busy })],
          },
    PausedQueue: (message): ThreadPanelStep =>
      model.threadView.threadId === ''
        ? { model, commands: [] }
        : {
            model,
            commands: [PauseQueue.make({ threadId: model.threadView.threadId, paused: message.paused })],
          },
    StartedQueuePick: (message): ThreadPanelStep => ({ model: { ...model, queuePicking: message.id }, commands: [] }),
    ClosedQueuePick: (): ThreadPanelStep => ({ model: { ...model, queuePicking: null }, commands: [] }),
    // A failed change says why where a failed send does; an edit puts the words and the files back in the composer.
    QueueChanged: (message): ThreadPanelStep => {
      const next = { ...model, queue: model.queue + 1 }
      if (message.error !== '')
        return { model: { ...next, threadView: { ...next.threadView, error: `The queue did not change: ${message.error}`, errorTag: '' } }, commands: [] }
      if (message.edited === null) return { model: next, commands: [] }
      return threadViewStepped(next, ThreadViewPart.update(next.threadView, ThreadViewMessage.RestoredQueued(message.edited)))
    },
    ResizedColumn: (message): ThreadPanelStep => {
      const width = message.width === null ? null : clampColumn(message.width)
      return { model: { ...model, columnWidth: width }, commands: [RememberColumn.make({ width })] }
    },
    RememberedColumn: (): ThreadPanelStep => ({ model, commands: [] }),
    PressedBottom: (): ThreadPanelStep => ({ model, commands: [ScrollToBottom.make({ elementId: scopedId('thread-scroll') })] }),
    JumpedToComposer: (): ThreadPanelStep => ({ model, commands: [FocusDraft.make({ elementId: scopedId('message-draft') })] }),
    GotThreadViewMessage: (message): ThreadPanelStep => threadViewStepped(model, ThreadViewPart.update(model.threadView, message.message)),
    DragEntered: (): ThreadPanelStep => ({ model: model.dropping ? model : { ...model, dropping: true }, commands: [] }),
    DragLeft: (): ThreadPanelStep => ({ model: model.dropping ? { ...model, dropping: false } : model, commands: [] }),
    HeaderFitted: (message): ThreadPanelStep => ({ model: model.headerFit === message.pinned ? model : { ...model, headerFit: message.pinned }, commands: [] }),
    ContextMeasured: (message): ThreadPanelStep => ({
      model: model.contextShown === message.shown ? model : { ...model, contextShown: message.shown },
      commands: [],
    }),
    // The bar edits a thread's title where a phone reads it (`base.css` hides the strip's tab there): the draft lives in
    // this panel, and committing it asks the shell to run `page.thread.rename`, the command a tab's own field runs.
    BeganTitle: (message): ThreadPanelStep =>
      model.threadView.threadId === ''
        ? { model, commands: [] }
        : { model: { ...model, titleDraft: { value: message.title, opened: message.title } }, commands: [] },
    TypedTitle: (message): ThreadPanelStep =>
      model.titleDraft === null ? { model, commands: [] } : { model: { ...model, titleDraft: { ...model.titleDraft, value: message.value } }, commands: [] },
    CommittedTitle: (): ThreadPanelStep => {
      const draft = model.titleDraft
      if (draft === null) return { model, commands: [] }
      const title = draft.value.trim()
      const settled = { ...model, titleDraft: null }
      if (title === '' || title === draft.opened) return { model: settled, commands: [] }
      return { model: { ...settled, outbox: { _tag: 'RenameThread', threadId: model.threadView.threadId, title } }, commands: [] }
    },
    CancelledTitle: (): ThreadPanelStep => (model.titleDraft === null ? { model, commands: [] } : { model: { ...model, titleDraft: null }, commands: [] }),
    DroppedFiles: (message): ThreadPanelStep => {
      const settled = { ...model, dropping: false }
      return acceptsFiles(settled)
        ? threadViewStepped(settled, ThreadViewPart.update(settled.threadView, ThreadViewMessage.GotFiles({ files: message.files })))
        : { model: settled, commands: [] }
    },
  })
}

/** The panel's id prefixes each key, so two panels' keys stay apart in one shell instance. */
const subscriptions = <M>(
  model: ThreadPanelModel,
  wrap: (message: ThreadPanelMessage) => M,
  panel: string,
  livePanels: ReadonlyArray<string> = [panel],
): ReadonlyArray<Subscription.Subscription<M, KernelClient>> => [
  ...RunControlPart.subscriptions(model.runControl, message => wrap(fromRunControl(message)), `${panel}/`),
  ...ThreadViewPart.subscriptions(model.threadView, message => wrap(fromThreadView(message)), panel),
  ...(model.threadView.threadId === ''
    ? []
    : [
        Subscription.make(
          `${panel}/turn-scope/${model.threadView.threadId}`,
          Stream.concat(Stream.fromEffect(turnUrl.open), turnUrl.changes).pipe(
            Stream.provideService(IslandInstance, { id: panel, live: other => livePanels.includes(other) }),
            Stream.map(({ turnScope }) => wrap(ThreadPanelMessage.ReadTurnScope({ scope: turnScope }))),
          ),
        ),
      ]),
]

/**
 * The panel shown for another thread, from its current state: a fresh view of `threadId` that keeps who this page
 * is, with the thread's picked agent (else the default) and, for a handoff, the run to follow.
 */
export const showThread = (
  model: ThreadPanelModel,
  thread: {
    readonly threadId: string
    readonly title: string
    readonly choice: { readonly id: string; readonly model: string; readonly effort?: string } | undefined
    readonly runId: string
    /** The folder a new-thread tab opened in (`page.thread.new { project }`, a project's `+` in the thread list). */
    readonly project?: string
    /** A new-thread tab opened on its Clone a repository… form (the launcher's New project). */
    readonly cloning?: boolean
  },
): ThreadPanelModel => {
  const opened = openThread(model.threadView, thread.threadId, thread.title, thread.choice, thread.project)
  return {
    ...model,
    threadView: thread.cloning === true && thread.threadId === '' ? { ...opened, adding: { flow: 'clone', source: '', parent: '~' } } : opened,
    runControl: RunControlPart.init(thread.runId),
    reading: null,
    queue: 0,
    dropping: false,
    titleDraft: null,
    queuePicking: null,
    columnWidth: readColumnWidth(),
  }
}

/** A finished run says nothing; the rest show in the header. */
const runStateWords = new Map([
  ['queued', 'Starting'],
  ['running', 'Running'],
  ['waitingApproval', 'Needs approval'],
  ['paused', 'Paused'],
  ['failed', 'Failed'],
  ['cancelled', 'Stopped'],
])

const activeRunStates = ['queued', 'running', 'waitingApproval', 'waiting', 'paused']

/** Whether the panel's run is live: the palette offers what only a live run can do. */
const runActive = (model: ThreadPanelModel): boolean => activeRunStates.includes(model.runControl.state)

/** A stopped or failed turn sends nothing from the queue on its own (owner, council decision 9): the queue says so. */
const queuePausedBy = (state: ThreadPanelModel['runControl']['state']): 'stopped' | 'failed' | null =>
  state === 'cancelled' ? 'stopped' : state === 'failed' ? 'failed' : null

const runDotBase = { flex: 'none', width: '7px', height: '7px', borderRadius: 'round' } as const

const runDots = {
  idle: css.class(runDotBase, { backgroundColor: 'fg-subtle' }),
  running: css.class(runDotBase, { backgroundColor: 'accent' }),
  waitingApproval: css.class(runDotBase, { backgroundColor: 'warning' }),
  failed: css.class(runDotBase, { backgroundColor: 'danger' }),
}

const runDot = (state: string): string => {
  if (state === 'running' || state === 'queued') return runDots.running
  if (state === 'waitingApproval') return runDots.waitingApproval
  if (state === 'failed') return runDots.failed
  return runDots.idle
}

const columnBase = {
  boxSizing: 'border-box',
  width: '100%',
  maxWidth: '768px',
  marginBlock: 0,
  marginInline: 'auto',
  paddingInline: 3,
  '@container (inline-size < 768px)': { paddingInline: 2 },
} as const

/** The folder chip's seat once folded into ⋯: laid out at the card's start, unseen, the picker's anchor. */
const foldedSeat = { display: 'block', position: 'absolute', left: 0, bottom: 0, visibility: 'hidden' } as const

const styles = {
  // The panel is the box its rows measure (DESIGN.md "a pane, not the viewport"): the rail hides in a narrow pane.
  panel: css.class({ position: 'relative', display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, containerType: 'inline-size' }),
  /** Under the header: the conversation, and beside it the context column (t3code's and Claude's right-side cards). */
  stage: css.class({ display: 'flex', flex: 1, minHeight: 0 }),
  /** The conversation and its composer: the box the turn rail and the column handle sit against. */
  conversation: css.class({
    position: 'relative',
    display: 'flex',
    flex: 1,
    flexDirection: 'column',
    minWidth: 0,
    minHeight: 0,
    // The turn rail's gutter: 40 px at the pane's right edge, so a mark never sits on a bubble, a meta line or the
    // composer's own controls (a narrow pane hides the rail and keeps the width).
    paddingInlineEnd: '40px',
    '@container (inline-size < 768px)': { paddingInlineEnd: 0 },
  }),
  /**
   * The column: 320 px (the council's width, t3code's ~300), drawn while the conversation keeps its reading measure beside
   * it (a pane of 56rem and more); a narrower pane shows the strip above the composer instead. Its width is the shell's
   * decision from the device's fold (`data-context-slot`), taken on the first paint: a column that waited for its cards pushed
   * the conversation aside half a second after the thread opened. A folded one keeps its toggle in a 40 px strip, and a box
   * nothing drew in (a new thread, a hidden item) takes no room.
   */
  // A plugin's item in the slot (a project's dashboard) stacks above the cards, which keep the rest and their own scroll;
  // the folded 40 px toggle draws the shell's item alone.
  context: css.class({
    flex: 'none',
    display: 'flex',
    flexDirection: 'column',
    width: '320px',
    minHeight: 0,
    borderLeftWidth: '1px',
    borderLeftStyle: 'solid',
    borderLeftColor: 'border',
    '& [data-part="context-column"]': { flex: '1 1 0px', minHeight: 0 },
    '&[data-context-slot="folded"]': { width: '40px' },
    '&[data-context-slot="folded"] [data-ui-item]:not([data-ui-item="core:context"])': { display: 'none' },
    '&:not([data-context-slot]):not(:has([data-part="context-column"]))': { display: 'none' },
    '@container (inline-size < 56rem)': { display: 'none' },
  }),
  /**
   * The strip shows only where the column does not. It stays whole at the dock's foot, right above the card, while the
   * rows above it scroll (its region and item boxes are `contents`, so it sticks to the dock): a phone with two Working
   * rows and the plan's step scrolled it half under the card (owner round 44).
   */
  contextStrip: css.class({
    position: 'sticky',
    bottom: 0,
    zIndex: 1,
    backgroundColor: 'bg',
    '@container (inline-size >= 56rem)': { display: 'none' },
    '&:not(:has(button))': { display: 'none' },
  }),
  /** Under the composer while a question waits: one gap token between the two, so the strip does not read as its footer. */
  stripBelow: css.class({ marginTop: 1 }),
  /**
   * The drop mask while files are dragged over the panel (DSH's and Claude.ai's full-page mask, VS Code's per-editor drop
   * overlay): it covers this panel only, so with two threads side by side the one under the pointer says it takes them.
   * It never takes the pointer, so the drag keeps reaching the panel beneath.
   */
  dropMask: css.class({
    position: 'absolute',
    inset: 0,
    zIndex: 4,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 2,
    backgroundColor: 'backdrop',
    pointerEvents: 'none',
  }),
  dropCard: css.class({
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: 1,
    paddingBlock: 3,
    paddingInline: 4,
    borderWidth: '1px',
    borderStyle: 'dashed',
    borderColor: 'accent',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    boxShadow: 'raised',
    color: 'fg',
    fontSize: 'md',
    fontWeight: 'medium',
    '&[data-refused]': { borderColor: 'border-strong', color: 'fg-muted' },
  }),
  dropIcon: css.class({ width: '24px', height: '24px', color: 'accent', '[data-refused] > &': { color: 'fg-subtle' } }),
  // Where the lazy handle sits: on the column's right edge, between the header and the composer.
  // The conversation's left edge (owner round 4): a 24 px strip just outside the column, its line in the middle.
  // A phone's column is the screen: no width handle.
  columnHandle: css.class({
    position: 'absolute',
    top: '12px',
    bottom: '160px',
    zIndex: 1,
    width: '24px',
    paneCompact: { display: 'none' },
    phoneLayout: { display: 'none' },
  }),
  rail: css.class({
    position: 'absolute',
    // Against the conversation, under the header (44 px), so it never runs over the context column. An open find row
    // takes its own place above it, so the rail starts below the bar instead of over it.
    top: '20px',
    '&[data-find-open]': { top: '100px' },
    right: '6px',
    bottom: '160px',
    // Above the column handle (1), the back-to-bottom button (2) and the catch-up bar (5): a mark's card opens over
    // them all, never under the bar that sticks to the transcript's foot.
    zIndex: 6,
    // A narrow pane gives it a row of its own. Each offset is reset by name: as atoms, `inset: auto` lost to `top: 20px`
    // and the bar sat 20 px down over the first transcript row (QA 2026-12-12 #4).
    '@container (inline-size < 768px)': {
      position: 'relative',
      top: 'auto',
      right: 'auto',
      bottom: 'auto',
      flex: 'none',
      '&[data-find-open]': { top: 'auto' },
    },
    // A phone floats the rail's two arrows at the conversation's right, under the one top bar (`turn-rail-component.ts`).
    phoneLayout: { position: 'absolute', top: '60px', right: '6px', bottom: 'auto', zIndex: 6, '&[data-find-open]': { top: '60px' } },
  }),
  // DSH's header: no model, no context, no palette button (those live in the composer card); the title, the plugins'
  // actions and the run state. A phone keeps one line: its chips fold into the thread's ⋯ (`shell-layout.ts`).
  header: css.class({
    display: 'flex',
    flex: 'none',
    alignItems: 'center',
    gap: 1,
    minHeight: '44px',
    paddingBlock: 0,
    paddingInline: 2,
    // A wide header draws no title (the tab names the thread): the plugins' lead chips start the row and the rest sits
    // at its end, as DSH's does. A pane too narrow for both groups wraps the end group under the start one instead of
    // pushing it out of the pane.
    flexWrap: 'wrap',
    rowGap: 0.5,
    wide: { justifyContent: 'flex-end' },
    // A phone draws the drawer, the title and the ⋯ on one line, as DSH's phone top bar does: the chips are in the ⋯.
    // Its 44 px targets space themselves, so the gap is half (a pinned chip's gap is title width it does not get).
    // The pinned chips share what the title leaves (`title`'s 160 px floor on a thread) and drop whole from the end when it
    // runs out, the priority+ bar of GitHub's and Linear's phone headers: `header-measures.ts` (threads) measures how many
    // fit and the rest move into the thread's ⋯; the 44 px row still clips a frame drawn before that measure. A module chip's words
    // (`data-header-chip-label`, as `headerChip.label` for an island) fold to its mark.
    // The dock's phone switcher folds to this bar's end ([tab icon] [×] [More panels], `plugins/docklayout`): its room.
    // A thread's bar names the thread itself, so that switcher keeps More panels alone there and the title takes the
    // strip's room; the layout counts the room once (`--wb-panel-bar-room`), for this bar to keep.
    phoneLayout: { $raw: { paddingRight: 'var(--wb-panel-bar-room, 8px)' } },
    phone: {
      minHeight: '52px',
      paddingInline: 1,
      flexWrap: 'nowrap',
      gap: 0.5,
      '& [data-wb-slot="thread.header.actions"]': {
        display: 'flex',
        flex: '0 1 auto',
        flexWrap: 'wrap',
        alignItems: 'center',
        gap: 0.5,
        minWidth: 0,
        height: '44px',
        overflow: 'hidden',
      },
      '& [data-header-chip-label]': { position: 'absolute', width: '1px', height: '1px', overflow: 'hidden', clipPath: 'inset(50%)', whiteSpace: 'nowrap' },
      // The breadcrumb names a thread that has a family (its title opens the family list): the heading stays for screen readers.
      '&:has([data-breadcrumb="child"], [data-breadcrumb="root"]) h1': {
        position: 'absolute',
        width: '1px',
        height: '1px',
        overflow: 'hidden',
        clipPath: 'inset(50%)',
        whiteSpace: 'nowrap',
      },
    },
  }),
  // The tab names the thread on a wide screen; a phone shows one panel and no strip, so the title is drawn there only.
  title: css.class({
    flex: 1,
    minWidth: 0,
    margin: 0,
    fontSize: 'base',
    fontWeight: 'semibold',
    // On a wide screen the tab names the thread: the heading stays for screen readers only.
    wide: { position: 'absolute', width: '1px', height: '1px', overflow: 'hidden', clipPath: 'inset(50%)', whiteSpace: 'nowrap' },
    // A phone's line is the drawer button, this title and the ⋯ (each a 44 px target): the title takes the rest and
    // truncates at its end (DESIGN.md rule 7, `test/thread-header.system.test.ts`), never under 160 px on a thread: a whole
    // title. The pinned chips that do not fit beside that floor fold into the ⋯ (`FitHeader`), the priority+ bar of GitHub's
    // and Linear's phone headers. It is also the way into its own field there, so it fills the 52 px row. A new-thread page
    // has no title to read: its bar keeps the strip's room and the older floor (the layout's phone, never the window's:
    // a pane is not the viewport).
    phoneLayout: {
      flex: '1 0 96px',
      alignSelf: 'stretch',
      display: 'flex',
      alignItems: 'center',
      cursor: 'text',
    },
    // Spelled whole: nested under `phoneLayout`, the panel's selector would land before `[data-phone]`, not inside it.
    '[data-phone] [data-thread-panel]:not([data-thread-panel=""]) &': { flex: '1 0 160px' },
  }),
  /** The title while the bar edits it (a phone, `titleDraft`): the row's own field, its text selected. */
  titleField: css.class({
    boxSizing: 'border-box',
    height: '36px',
    paddingInline: 0.75,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'sm',
    backgroundColor: 'bg',
    color: 'fg',
    font: 'inherit',
    fontSize: 'base',
    fontWeight: 'semibold',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
  }),
  // The start group: its auto margin sends what follows to the row's end on a wide header, and gives way to a phone
  // title that grows (a growing item takes the free width before an auto margin does). Its zero basis keeps the row
  // from breaking on the lead's max-content size in a wide pane, and the container rule lets a narrow pane wrap.
  headerLead: css.class({
    display: 'flex',
    flex: '1 1 0px',
    marginRight: 'auto',
    alignItems: 'center',
    gap: 0.5,
    minWidth: 0,
    // A thread with no lead chip (no plan, no ports) draws no group: its items are hidden, and an empty group would
    // still take a gap in the header (the dock's own `:has` test).
    '&:not(:has(:is(button, a, p, li, [role])))': { display: 'none' },
    overflowX: 'auto',
    scrollbarWidth: 'none',
    // A phone's title would take the whole line and squeeze the group to nothing: the group keeps its controls and the
    // title truncates instead. A thread with a family draws its title in the breadcrumb (the ⌄ opens from it), so the
    // group takes the line there and the heading steps aside.
    '@container (inline-size < 768px)': { flex: 'none', '&:has([data-breadcrumb="child"], [data-breadcrumb="root"])': { flex: '1 1 0', minWidth: 0 } },
  }),
  replayButton: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    justifyContent: 'center',
    width: '28px',
    height: '28px',
    padding: 0,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'transparent',
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    '&[aria-pressed="true"]': { backgroundColor: 'bg-hover', borderColor: 'border', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    phone: { minWidth: '44px', minHeight: '44px' },
  }),
  replayNote: css.class({ margin: 0, paddingBlock: 0.75, color: 'fg-muted', fontSize: 'sm' }),
  runState: css.class({ display: 'inline-flex', flex: 'none', alignItems: 'center', gap: 0.75, color: 'fg-muted', fontSize: 'xs', whiteSpace: 'nowrap' }),
  // A phone header has no room for the words: the dot carries the state, the words stay for screen readers.
  runWords: css.class({ phone: { position: 'absolute', width: '1px', height: '1px', overflow: 'hidden', clipPath: 'inset(50%)' } }),
  scroll: css.class({
    display: 'flex',
    flex: 1,
    flexDirection: 'column-reverse',
    minHeight: 0,
    overflowY: 'auto',
    overscrollBehavior: 'contain',
    // Short content sits at the top through an auto margin, not `justify-content: flex-end`: that one sends a long
    // timeline's overflow past the bottom edge, where it cannot be scrolled to (the approval card ended under the composer).
    '& > :first-child': { marginBottom: 'auto' },
    // The empty page: the checklist shrinks and scrolls from its top, so the composer under it stays on the first screen.
    '[data-thread-empty="true"] &': { flex: '0 1 auto', flexDirection: 'column', marginTop: 'auto' },
    // The phone's context sheet is a docked tray: while it is open the timeline reserves the height the tray covers,
    // so the newest turn stays above it instead of behind it.
    // The sheet's stop (50dvh) less what already sits under the timeline (the strip, the composer and the bar, ~240 px
    // on a phone, measured at 390 × 844): the newest turn's text ends just above the tray, not behind it or far above it.
    'body:has([data-part="context-sheet"]) &': { $raw: { paddingBottom: 'max(0px, calc(50dvh - 240px))' } },
    'body:has([data-part="context-sheet"][data-tall]) &': { $raw: { paddingBottom: 'max(0px, calc(92dvh - 240px))' } },
    // A phone never pans the conversation sideways: a long unbroken line wraps.
    phoneLayout: { overflowX: 'hidden' },
  }),
  timelineColumn: css.class(columnBase, { paddingTop: 2, paddingBottom: 2, phone: { paddingTop: 2, paddingBottom: 1.5 } }),
  composerColumn: css.class(columnBase, {
    position: 'relative',
    flex: 'none',
    order: 1,
    paddingTop: 0,
    display: 'flex',
    flexDirection: 'column',
    $raw: { paddingBottom: 'max(16px, env(safe-area-inset-bottom))' },
    phone: { paddingBottom: 1.5 },
    '[data-thread-empty="true"] &': { marginBottom: 'auto', $raw: { paddingBottom: '12dvh' } },
  }),
  /** A header child's host passes the box on: the child's root is the header row's item, not the host. */
  host: css.class({ display: 'contents' }),
  // DSH's warm ink: the folder the new computer cannot open asks for another.
  chooseFolder: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.5, color: 'warning-ink', phone: { minHeight: '44px' } }),
  /**
   * DSH's meter line under the card: one row of the plugins' readings, its 28 px line and 4 px top padding held while their
   * islands load, so the composer above it never moves.
   */
  meterLine: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 2,
    minHeight: '32px',
    paddingTop: 0.5,
    paddingInline: 1,
    minWidth: 0,
    // A phone folds it behind the ⓘ beside the composer's controls (`meterToggle`), and shows it over the card once checked.
    phoneLayout: { display: 'none' },
    // Spelled whole: nested under `phoneLayout`, the panel's selector would land before `[data-phone]`, not inside it.
    '[data-phone] [data-thread-panel]:has([data-meter-toggle] > input:checked) &': {
      display: 'flex',
      flexWrap: 'wrap',
      position: 'absolute',
      left: '12px',
      right: '12px',
      bottom: 'calc(100% + 6px)',
      zIndex: 4,
      paddingBlock: 0.75,
      paddingInline: 1.25,
      borderWidth: '1px',
      borderStyle: 'solid',
      borderColor: 'border',
      borderRadius: 'lg',
      backgroundColor: 'bg-raised',
    },
  }),
  // The ⓘ under a phone's prompt: a checkbox (it needs no message) over a small round glyph, a 28 × 44 target.
  // A phone folds it into the composer's ⋯ (`page:usage`, composer-more-component): a 390 px row is 356 px wide and the
  // seat chip beside it needs 88 of them, which the toggle's 28 px took from the model's name.
  meterToggle: css.class({
    display: 'none',
  }),
  meterToggleInput: css.class({ position: 'absolute', inset: 0, margin: 0, opacity: 0, cursor: 'pointer' }),
  meterToggleGlyph: css.class({
    display: 'grid',
    placeItems: 'center',
    width: '15px',
    height: '15px',
    borderWidth: '1.2px',
    borderStyle: 'solid',
    borderColor: 'fg-muted',
    borderRadius: 'round',
    color: 'fg-muted',
    fontSize: '3xs',
    fontStyle: 'italic',
    fontWeight: 'semibold',
    lineHeight: 'none',
    opacity: 0.75,
    pointerEvents: 'none',
    'input:checked + &': { color: 'accent', borderColor: 'accent' },
    'input:focus-visible + &': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
  }),
  /** DSH's composer card: the field on top, one control row under it, one focus ring around both. */
  card: css.class({
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'xl',
    backgroundColor: 'bg-raised',
    boxShadow: 'raised',
    _focusWithin: { borderColor: 'fg-subtle', outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
    // While the run card asks a question, its choices are the field that counts: the composer steps back (flat, hairline)
    // until the person reaches for it.
    '&[data-quiet="true"]:not(:focus-within)': { borderColor: 'border', backgroundColor: 'bg', boxShadow: 'none' },
  }),
  /** A reader's line in the card's place: the card's height and inset, quiet words, no field. */
  viewOnly: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    minHeight: '44px',
    margin: 0,
    paddingInline: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'xl',
    color: 'fg-muted',
    fontSize: 'sm',
  }),
  /**
   * The card's attachment row (`thread.composer.attachments`): the files and plugins' attachments side by side, each
   * bringing its own top inset, so an empty row takes no height.
   */
  attachments: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-end', columnGap: 1, minWidth: 0, paddingInline: 1.5 }),
  /** t3code's toolbar under the composer: the folder, where it works, the machine; aligned with the card's controls. */
  // A narrow pane (a phone) keeps it one row that scrolls sideways, as the card's start group does.
  startBar: css.class({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 0.5,
    minWidth: 0,
    paddingTop: 0.5,
    paddingInline: 1,
    '@container (inline-size < 30rem)': { flexWrap: 'nowrap', overflowX: 'auto', scrollbarWidth: 'none', paddingInline: 0 },
  }),
  bar: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.5,
    minWidth: 0,
    paddingTop: 0.5,
    paddingBottom: 1,
    paddingInline: 1,
    // A phone-wide pane keeps every control inside the card's rounded edge, 4 px off the border.
    '@container (inline-size < 480px)': { paddingInline: 0.5 },
  }),
  // The start group gives way first: on a phone it scrolls sideways under the model chip, the ring and Send.
  // DSH's back-to-bottom (owner round 5): a 36 px round button floating above the stack's right edge, in line with the
  // card's edge (the column's padding), once the reader scrolls up.
  // GitHub's "Skip to content": hidden until the keyboard reaches it, then a small raised button at the panel's top.
  skipToComposer: css.class({
    position: 'absolute',
    top: '8px',
    left: '8px',
    zIndex: 3,
    minHeight: '32px',
    paddingInline: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    boxShadow: 'raised',
    color: 'fg',
    fontSize: 'sm',
    cursor: 'pointer',
    '&:not(:focus)': {
      width: '1px',
      height: '1px',
      minHeight: 0,
      padding: 0,
      borderWidth: 0,
      overflow: 'hidden',
      clipPath: 'inset(50%)',
      whiteSpace: 'nowrap',
    },
    phone: { minHeight: '44px' },
  }),
  toBottom: css.class({
    position: 'absolute',
    right: '24px',
    top: '-48px',
    zIndex: 2,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '36px',
    height: '36px',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'full',
    backgroundColor: 'bg-raised',
    boxShadow: 'raised',
    color: 'fg-muted',
    cursor: 'pointer',
    _hover: { color: 'fg', backgroundColor: 'bg-hover' },
    // A narrow pane pads its column 16 px, and the button grows to a 44 px target there.
    paneNarrow: { right: '16px', top: '-56px' },
  }),
  // The Working row and its line's items (`thread.composer.working`) as one card: the row's own card gives its frame to it.
  live: css.class({
    display: 'flex',
    alignItems: 'flex-start',
    minWidth: 0,
    '& [data-part="live-work"]': { flex: 1, minWidth: 0 },
    '&:has([data-part="working"])': {
      borderWidth: '1px',
      borderStyle: 'solid',
      borderColor: 'border-strong',
      borderRadius: 'lg',
      backgroundColor: 'bg-raised',
    },
    '& [data-part="working"]': { borderWidth: 0, borderRadius: 0, backgroundColor: 'transparent' },
    // With an item on the line, it is the line's only arrow-link: "Working 7s  Open in Runs · 3 subagents ↗".
    // Open in Runs keeps its words and drops its arrow; on a phone, where only its arrow fits, the item takes its place.
    '&:has([data-ui-item]:not([data-ui-item="agent-loop.live-work"]) button) [data-live-action="runs"] > [aria-hidden="true"]': { display: 'none' },
    phone: { '&:has([data-ui-item]:not([data-ui-item="agent-loop.live-work"]) button) [data-live-action="runs"]': { display: 'none' } },
    // The line's other items centre on the Working row's first line.
    '& > [data-ui-region] > [data-ui-item]:not([data-ui-item="agent-loop.live-work"]) > *': {
      alignSelf: 'flex-start',
      minHeight: '36px',
      display: 'inline-flex',
      alignItems: 'center',
    },
  }),
  // DSH's input dock: the plan, the goal and live work stacked above the card, flush with its edges.
  dock: css.class({
    display: 'flex',
    flexDirection: 'column',
    // Each item spans the column (the plan, the queue, reminders are rows); a pill inside keeps its own width.
    alignItems: 'stretch',
    marginBottom: 1,
    // Many rows (a running turn, reminders, a long queue, the goal) scroll inside a fifth of the window, so a short one
    // still shows the conversation above them (owner round 17, r17-img14).
    maxHeight: '20dvh',
    // A row waiting on a person (`data-dock-approval`: a subagent or a step parked on an approval) gets twice the room, so
    // its question and its answers stay readable without scrolling the stack.
    '&:has([data-dock-approval])': { maxHeight: '40dvh' },
    overflowY: 'auto',
    overscrollBehavior: 'contain',
    // An item's host is there before its island knows it has nothing to show, and a flex gap spaces empty hosts too: the
    // dock grew and shrank under the card on every load. It shows, and spaces its rows, only for what draws something.
    '& [data-ui-item]:has(:is(button, a, p, li, [role])) ~ [data-ui-item]:has(:is(button, a, p, li, [role])) > *': {
      marginTop: 0.5,
    },
    '&:not(:has(:is(button, a, p, li, [role])))': { display: 'none' },
  }),
  // A desktop pane keeps the start controls whole: the model chip at the end truncates first (QA 2026-12-12 N3).
  barStart: css.class({
    display: 'flex',
    flex: '0 0 auto',
    alignItems: 'center',
    gap: 0.5,
    minWidth: 0,
    overflowX: 'auto',
    scrollbarWidth: 'none',
    // In a pane as narrow as a phone the end group shrinks too (its model chip); this one still gives way first, all of it.
    '@container (inline-size < 30rem)': { flexShrink: 1000 },
    // A phone keeps it whole: shrunk, it slid under the end group and the ⓘ covered the +. The model chip gives way instead.
    // It still gives way, but only down to what it draws: the model chip keeps a readable name beside it (a 390 px row is
    // 356 px wide, and the seat needs 88 of them).
    phoneLayout: { flexShrink: 1, overflowX: 'auto' },
  }),
  // A pane narrower than a phone (a sidebar, a stacked half) keeps one row: the folder chip folds into ⋯ and the model
  // chip draws its short name (`paneTight`), so Send stays in the card.
  barEnd: css.class({
    display: 'flex',
    flex: '0 1 auto',
    minWidth: 0,
    alignItems: 'center',
    gap: 1,
    marginLeft: 'auto',
    // The row's controls are lazy islands: the row keeps their height while they load, so the card never grows under them.
    minHeight: '32px',
    // A phone's busy row holds Stop, Send now, Steer and the seat at 44 px each: the model chip gives way, never the seat.
    // The gaps fold a step tighter there so the running-tool chip fits beside them.
    phone: { gap: 0.25, minHeight: '44px' },
    paneTight: { gap: 0.5 },
  }),
  // The folder chip's seat (`core:folder`): a tight pane folds it into ⋯ (`composer-more-component.ts`). It stays laid
  // out at the card's start, unseen and out of the tab order, so the picker ⋯ opens still has its anchor there.
  // A phone folds it too: beside the usage ⓘ it pushed Send past the card.
  folderSeat: css.class({ display: 'contents', paneTight: foldedSeat, phoneLayout: foldedSeat }),
}

/** What the shell draws into a panel: its own chrome (sidebar toggle, model picker chip, budgets) and plugin slots. */
interface ThreadPanelInputs<M, RS = never> {
  readonly lead: () => View.Content<M, RS>
  /** The header's last control: the shell's right-panel toggle (DSH's top bar). */
  readonly trail: () => View.Content<M, RS>
  /** This thread's panel icons before the trail (`thread-launchers.ts`): each view a plugin declares `threadLauncher`. */
  readonly launchers: () => View.Content<M, RS> | null
  /** The `thread.composer.popover` item open above this card (`page.composer.popover`), or null: none, or not the focused tab. */
  readonly popover: () => View.Content<M, RS | KernelClient> | null
  readonly headerSlot: () => View.Content<M, RS> | null
  /** The plugins' chips at the bar's start (`thread.header.lead`): DSH's plan progress and ports. */
  readonly headerLead: () => View.Content<M, RS> | null
  /**
   * The context column (`column`, beside the conversation on a wide pane) or its one line above the composer (`strip`, a
   * narrow pane): the cards plugins declare, drawn by the shell, which runs what they ask (`page.context.*`, a card's command).
   */
  readonly context: (part: 'column' | 'strip') => View.Content<M, RS | KernelClient> | null
  /**
   * The column's place on this device (`context-column-state.ts`), from the device's fold alone: the panel draws the box it
   * takes on the first paint, so a card's answer never moves the conversation.
   */
  readonly contextColumn: ContextColumnPlace
  /** The column's width on this device in px (dragged by its edge, `page.context.width`), taken on the first paint too. */
  readonly contextWidth: number
  /** The first-run checklist, on the empty page only. */
  readonly onboarding: () => View.Content<M, RS> | null
  /** The threads to resume, on a phone's empty page only. */
  readonly landing: () => View.Content<M, RS> | null
  /**
   * One of the panel's regions (`thread-regions.ts`), filled with the panel's own content as core items: the shell
   * settles the slot, so a plugin reorders, extends or replaces any of the three from `ui.contributions`.
   */
  readonly region: (
    name: ThreadRegionName,
    core: Record.ReadonlyRecord<string, () => View.Content<M, RS | KernelClient> | null>,
    /** What the panel makes of an event a plugin's item in the region emitted; `undefined` hands it to the layout. */
    onItemEvent?: (item: string, event: Schema.Json) => M | undefined,
  ) => View.Content<M, RS | KernelClient>
  /** The layout's panel id: every child's facts travel on this tab's own channels. */
  readonly panel: string
  /**
   * The bar edits a thread's title on a phone, where the strip's tab (a wide page's field) is not drawn: this page's bar
   * shows the title the thread has, and pressing it turns it into the field.
   */
  readonly phone: boolean
  /** What the bar names: the thread's listed title (`threads.watch`), so a rename reaches it; `''` on a new thread. */
  readonly title: string
  readonly wrap: (message: ThreadPanelMessage) => M
}

/** The context ring beside Send and plan mode at the row's start: approving a plan starts the turn the header follows. */
const contextView = <M>(
  h: Html.H<M>,
  inputs: {
    readonly panel: string
    readonly part: 'meter' | 'plan' | 'plus'
    readonly wrap: (message: ThreadPanelMessage) => M
  },
) =>
  h.span
    .key(`context:${inputs.part}:${inputs.panel}`)
    .class(styles.host)
    .attr('data-context-island', inputs.part)
    .children(
      pageThreadViews.of().context(h, {
        key: `context:${inputs.part}:${inputs.panel}`,
        props: { panel: inputs.panel, part: inputs.part },
        onEmit: event => inputs.wrap(headerAsked({ _tag: 'FollowRun', runId: event.runId })),
      }),
    )

/** Who each replay actor is, by name: the participants the page resolved, and the agents by `agent:<id>` (`agents.list`). */
const replayNames = (view: ThreadViewModel) => ({
  ...Record.map(view.names, profile => profile.name),
  ...Record.mapKeys(view.agentNames, id => `agent:${id}`),
})

/** Replay mode's dock: the scrubber over the thread's markers, or what the mode is waiting for. */
const replayDock = <M>(
  h: Html.H<M>,
  scrub: ThreadReplayState,
  inputs: { readonly panel: string; readonly names: Record.ReadonlyRecord<string, string>; readonly toThreadView: (message: ThreadViewMessage) => M },
) => {
  if (scrub.status !== 'ready')
    return h.p
      .attrs({ id: scopedId('replay-status'), role: 'status' })
      .class(styles.replayNote)
      .children(scrub.status === 'loading' ? 'Reading the thread’s history…' : `The replay could not be read: ${scrub.reason}. Close it and try again.`)
  return h.div.key(`replay:${inputs.panel}`).children(
    Scrubber(h, {
      key: `replay:${inputs.panel}`,
      props: {
        scope: scopedId('').replace(/^--/u, ''),
        markers: scrub.markers,
        at: scrub.at,
        playing: scrub.playing,
        speed: scrub.speed,
        skipIdle: scrub.skipIdle,
        zoom: scrub.zoom,
        filter: scrub.filter,
        names: inputs.names,
        timeline: true,
        follow: scrub.follow === null ? null : { name: scrub.follow.name, detached: scrub.follow.detached },
      },
      onEmit: event => inputs.toThreadView(ThreadViewMessage.Replay({ event: ThreadReplayEvent.Scrubbed({ event }) })),
    }),
  )
}

/** Puts the caret in the bar's title field, its text selected, as soon as the bar has drawn it (the mount runs on the
 *  element's own insertion, after the render): `tab-menu.ts`'s field does the same from its mount. */
const FocusTitleField = Mount.make('FocusThreadTitle', { args: {} }, (node: Element) =>
  Effect.sync(() => {
    if (node instanceof HTMLInputElement) {
      node.focus()
      node.select()
    }
    return Component.noop
  }),
)

const headerView = <M, RS>(h: Html.H<M>, model: ThreadPanelModel, inputs: ThreadPanelInputs<M, RS>) => {
  const { threadView, runControl } = model
  const answerWait = RunControlPart.waitsOnAnswer(runControl)
  // A question wait is said once, by the run card that holds the question: the header keeps it for screen readers only.
  // A thread that mirrors a CLI subagent runs no turn of its own: the header says the subagent's state instead.
  const shownState =
    runControl.runId === '' && threadView.mirrored !== null ? (threadView.mirrored.state === 'working' ? 'running' : 'failed') : runControl.state
  const words = answerWait ? undefined : runStateWords.get(shownState)
  threadHeaderChannels.of(inputs.panel).publish({
    scope: scopedId('').replace(/^--/u, ''),
    threadId: threadView.threadId,
    runId: runControl.runId,
    runActive: runActive(model),
  })
  return h.header
    .class(classes(styles.header, phoneTargets))
    .onMount(FitHeader({}).pipe(Mount.map(pinned => inputs.wrap(ThreadPanelMessage.HeaderFitted({ pinned })))))
    .children(
      inputs.region(ThreadRegions.header, {
        'core:lead': () => inputs.lead(),
        // The start group, then everything after it at the bar's end as DSH's does.
        'core:lead-actions': () => h.div.class(styles.headerLead).attr('data-part', 'header-lead').children(inputs.headerLead()),
        'core:launchers': () => inputs.launchers(),
        'core:trail': () => inputs.trail(),
        'core:title': () => {
          if (model.titleDraft !== null)
            return h.input
              .attr('type', 'text')
              .attr('id', scopedId('thread-title'))
              .attr('aria-label', 'Edit title')
              .attr('value', model.titleDraft.value)
              .class(classes(styles.title, styles.titleField))
              .onMount(FocusTitleField({}))
              .on('input', ({ value }) => inputs.wrap(ThreadPanelMessage.TypedTitle({ value })))
              .on(
                'keydown',
                ({ key }) => {
                  if (key === 'Enter') return inputs.wrap(ThreadPanelMessage.CommittedTitle())
                  if (key === 'Escape') return inputs.wrap(ThreadPanelMessage.CancelledTitle())
                  return undefined
                },
                { preventDefault: true },
              )
              .on('blur', () => inputs.wrap(ThreadPanelMessage.CommittedTitle()))
          const heading = h.h1.attr('id', scopedId('thread-title')).class(classes(styles.title, truncate)).children(inputs.title)
          // A phone's bar names the thread itself (its strip tab is not drawn there): the title is the field's door, as
          // Notion's and Linear's titles are. The ⋯'s Edit title opens the same field from the keyboard.
          return inputs.phone && threadView.threadId !== ''
            ? heading.on('click', () => inputs.wrap(ThreadPanelMessage.BeganTitle({ title: inputs.title })))
            : heading
        },
        'core:actions': () => inputs.headerSlot(),
        'core:run-state': () =>
          h.span
            .attr('id', scopedId('run-state'))
            .class(styles.runState)
            .attr('data-state', shownState)
            .attr('data-waiting-on', answerWait ? 'answer' : undefined)
            .attr('aria-live', 'polite')
            .children(
              ...(words === undefined
                ? [h.span.class(srOnly).children(answerWait ? 'Needs your answer' : shownState)]
                : [h.span.class(runDot(shownState)), h.span.class(styles.runWords).children(words)]),
            ),
        // One home per fact (owner round 44): Replay is the thread ⋯'s entry (`tab-menu-view.ts`); the bar draws only Back
        // to live, the way out of a replay.
        'core:replay': () =>
          threadView.threadId === '' || threadView.replay || threadView.scrub === null
            ? null
            : h.button
                .attrs({ type: 'button', id: scopedId('thread-replay'), 'aria-label': 'Back to live', 'aria-pressed': 'true', 'data-tip': 'Back to live' })
                .class(styles.replayButton)
                .on('click', inputs.wrap(fromThreadView(ThreadViewMessage.Replay({ event: ThreadReplayEvent.Scrubbed({ event: ScrubberEvents.Closed() }) }))))
                .children(h.span.class(iconMasks.clock).attr('aria-hidden', 'true')),
      }),
    )
}

const view = <M, RS = never>(h: Html.H<M>, model: ThreadPanelModel, inputs: ThreadPanelInputs<M, RS>) => {
  const toThreadView = (message: ThreadViewMessage) => inputs.wrap(fromThreadView(message))
  /**
   * What a composer item asks of the panel: an attachment-row item holds something a message carries without words (Send
   * reads it); a new thread's item drafts a setting (its tools) that `CreateThread` writes before the first turn.
   */
  const itemEvent = (item: string, event: Schema.Json): M | undefined =>
    Option.getOrUndefined(
      Option.flatMap(decodeIslandEvent(event), (decoded): Option.Option<M> => {
        if (decoded._tag === 'SendableChanged')
          return Option.some(toThreadView(ThreadViewMessage.ChangedSendable({ threadId: model.threadView.threadId, item, count: decoded.count })))
        if (decoded._tag === 'ThreadSettingDrafted')
          return Option.some(toThreadView(ThreadViewMessage.DraftedSetting({ key: decoded.key, value: decoded.value })))
        return Option.none()
      }),
    )
  // The new-thread page puts the composer first, so Tab reaches the draft before the first-run card (R13-N item 4); a
  // thread puts it after the timeline it answers, as Slack's and Linear's do, behind a skip link. Both are keyed, so the
  // first send moves the column instead of drawing it again, and the field keeps its focus (`composer-editor.ts`).
  const scrub = model.threadView.scrub
  const ordered = <C, S, K>(composer: C, scroll: S, skip: K): ReadonlyArray<C | S | K> =>
    model.threadView.threadId === '' ? [composer, scroll] : [skip, scroll, composer]
  // The thread's turns, counted once for its rail and published for its own islands (the composer's statistics popover
  // lists them and jumps to one), so the two never disagree on what a turn is. The list is the rail's, newest marks only:
  // a turn older than the loaded window is reached by scrolling the timeline (`page.timeline.earlier`), as in the rail.
  const turns = turnsOf(model.threadView.messages, model.runControl.state === 'failed')
  if (model.threadView.threadId !== '') turnList.publish({ thread: model.threadView.threadId, turns })
  return (
    h.div
      .class(styles.panel)
      .attr('data-thread-panel', model.threadView.threadId)
      .attr('data-thread-empty', model.threadView.threadId === '' ? 'true' : 'false')
      .style({ '--notre-conversation-text': `${model.threadView.fontSize}px` })
      // The whole panel takes a file drop, not only the composer card: the conversation is the larger, easier target.
      .dropTarget({ accepts: ['Files'], dropEffect: 'copy' })
      .on('dragenter', () => inputs.wrap(ThreadPanelMessage.DragEntered()))
      .on('dragleave', () => inputs.wrap(ThreadPanelMessage.DragLeft()))
      .on('drop', ({ files }) => inputs.wrap(ThreadPanelMessage.DroppedFiles({ files })))
      .children(
        model.dropping && dropMask(h, dropRefusal(model)),
        headerView(h, model, inputs),
        // Keyed: the drop mask coming and going before it must not remount the conversation (and the draft) under it.
        h.div
          .key('thread-stage')
          .class(styles.stage)
          .attr('data-part', 'thread-stage')
          .children(
            h.div
              .class(styles.conversation)
              .attr('data-part', 'conversation')
              .children(
                // Find in thread docks under the header, inside the conversation: a row of its own at 1280, a full-width
                // row at 390, so it never covers a transcript row, a meta line or the header's own actions.
                ThreadViewPart.view(h, model.threadView, { part: 'find', panel: inputs.panel, wrap: toThreadView }),
                inputs.region(ThreadRegions.rail, { 'core:rail': () => railView(h, model, inputs, turns) }),
                columnHandle(h, model, inputs),
                ...ordered(
                  scrub !== null
                    ? h.div
                        .key('composer-column')
                        .class(styles.composerColumn)
                        .style(columnStyle(model))
                        .attr('data-replay-at', scrub.at)
                        .children(
                          inputs.region(ThreadRegions.replay, {
                            'core:scrubber': () => replayDock(h, scrub, { panel: inputs.panel, names: replayNames(model.threadView), toThreadView }),
                          }),
                        )
                    : h.div
                        .key('composer-column')
                        .class(styles.composerColumn)
                        .style(columnStyle(model))
                        .children(
                          h.div
                            .class(styles.dock)
                            .attr('data-part', 'composer-dock')
                            .children(
                              inputs.region(ThreadRegions.composerDock, {
                                // DSH's stack, top to bottom: what the turn does now, the triggers plugin's automations (`triggers.reminders`), then the queue on the card; the goals plugin's
                                // row sits between them (`goals.row`, rank 200).
                                // The Working line (agent-loop's Working row, then what else the turn keeps at work), keyed by the
                                // turn so a new turn's items read their own. A turn parked on a person shows its approval or
                                // question card instead (dogfood 2026-12-04 #6).
                                'core:live': () =>
                                  model.threadView.threadId === '' || !working(model.threadView) || RunControlPart.waitsOnAnswer(model.runControl)
                                    ? null
                                    : h.div
                                        .key(`working:${inputs.panel}:${model.threadView.runId}`)
                                        .class(styles.live)
                                        .attr('data-part', 'working-items')
                                        .children(inputs.region(ThreadRegions.composerWorking, {})),
                                // Queued messages: read again when this page queued or changed one, and when the turn starts or ends (the
                                // turn's end sends the first one). The part stays mounted, so a read never blanks the rows.
                                'core:queue': () => {
                                  const view = model.threadView
                                  if (view.threadId === '' || !ThreadAccess.may(view.rights, 'queue')) return null
                                  const version = `${view.queued}:${model.queue}:${view.busy ? view.runId : 'idle'}`
                                  return h.div.key(`queue:${inputs.panel}:${view.threadId}`).children(
                                    pageThreadViews.of().queue(h, {
                                      key: `queue:${inputs.panel}:${view.threadId}`,
                                      props: {
                                        threadId: view.threadId,
                                        version,
                                        busy: view.busy,
                                        paused: queuePausedBy(model.runControl.state),
                                        pending: view.queuing.map(entry => ({ text: entry.text, settled: entry.settled })),
                                      },
                                      onEmit: event => {
                                        if (event._tag === 'Change') return inputs.wrap(ThreadPanelMessage.ChangedQueue({ id: event.id, change: event.change }))
                                        if (event._tag === 'Pause') return inputs.wrap(ThreadPanelMessage.PausedQueue({ paused: event.paused }))
                                        if (event._tag === 'PickThread') return inputs.wrap(ThreadPanelMessage.StartedQueuePick({ id: event.id }))
                                        return inputs.wrap(
                                          ThreadPanelMessage.GotThreadViewMessage({
                                            message:
                                              event._tag === 'Read'
                                                ? ThreadViewMessage.ReadQueue()
                                                : ThreadViewMessage.OpenedQueuedImages({ images: event.images }),
                                          }),
                                        )
                                      },
                                    }),
                                    model.queuePicking !== null &&
                                      QueueThreadPicker(h, {
                                        key: `queue-transfer:${inputs.panel}:${model.queuePicking}`,
                                        props: { threadId: view.threadId, id: model.queuePicking },
                                        onEmit: {
                                          Chosen: ({ toThreadId }) =>
                                            inputs.wrap(
                                              ThreadPanelMessage.ChangedQueue({ id: model.queuePicking ?? '', change: { _tag: 'Transfer', toThreadId } }),
                                            ),
                                          Closed: () => inputs.wrap(ThreadPanelMessage.ClosedQueuePick()),
                                        },
                                      }),
                                  )
                                },
                                // While a question waits the strip goes under the composer, so the question card sits right on it.
                                'core:context': () =>
                                  model.threadView.threadId === '' || model.threadView.answerWait
                                    ? null
                                    : h.div.class(styles.contextStrip).children(inputs.context('strip')),
                              }),
                            ),
                          // A host that is always there: the button coming and going with every scroll must not shift the composer and
                          // the meter line after it, which remounted them and blanked the line under the card (owner round 13).
                          h.span
                            .class(styles.host)
                            .children(
                              !isFollowing(model.reading) &&
                                h.button
                                  .attr('type', 'button')
                                  .attr('id', scopedId('to-bottom'))
                                  .class(classes(styles.toBottom, phoneTargets))
                                  .attr('aria-label', 'Back to the newest message')
                                  .attr('data-tip', 'Back to the newest message')
                                  .attr('data-tip-side', 'left')
                                  .on('click', inputs.wrap(ThreadPanelMessage.PressedBottom()))
                                  .children(h.span.class(iconMasks.arrowDown).attr('aria-hidden', 'true')),
                            ),
                          inputs.region(ThreadRegions.composer, {
                            'core:notices': () =>
                              ThreadViewPart.view(h, model.threadView, {
                                part: 'notices',
                                panel: inputs.panel,
                                wrap: toThreadView,
                              }),
                            'core:reader': () =>
                              fleetLink.of().links.down(model.threadView.fleetLink)
                                ? machineOffline(h, model.threadView.fleetLink)
                                : model.threadView.threadId !== '' && !ThreadAccess.may(model.threadView.rights, 'queue')
                                  ? viewOnly(h)
                                  : null,
                            'core:composer': () =>
                              fleetLink.of().links.down(model.threadView.fleetLink) ||
                              (model.threadView.threadId !== '' && !ThreadAccess.may(model.threadView.rights, 'queue'))
                                ? null
                                : h.div
                                    .class(styles.card)
                                    .attr('id', scopedId('composer-card'))
                                    .attr('data-part', 'composer-card')
                                    .attr('data-quiet', model.threadView.answerWait ? 'true' : undefined)
                                    .children(
                                      inputs.popover(),
                                      h.div
                                        .class(styles.attachments)
                                        .attr('data-part', 'composer-attachments')
                                        .children(
                                          inputs.region(
                                            ThreadRegions.composerAttachments,
                                            {
                                              'core:files': () =>
                                                ThreadViewPart.view(h, model.threadView, { part: 'files', panel: inputs.panel, wrap: toThreadView }),
                                            },
                                            itemEvent,
                                          ),
                                        ),
                                      ThreadViewPart.view(h, model.threadView, { part: 'composer', panel: inputs.panel, wrap: toThreadView }),
                                      h.div
                                        .class(styles.bar)
                                        .attr('data-part', 'composer-bar')
                                        .children(
                                          h.div.class(classes(styles.barStart, phoneTargets)).children(
                                            inputs.region(
                                              ThreadRegions.composerStart,
                                              {
                                                'core:attach': () => contextView(h, { panel: inputs.panel, part: 'plus', wrap: inputs.wrap }),
                                                'core:plan': () => contextView(h, { panel: inputs.panel, part: 'plan', wrap: inputs.wrap }),
                                                // A tight pane folds the open thread's chip into ⋯ (`folderSeat`); a new thread picks it in the start bar.
                                                'core:folder': () =>
                                                  model.threadView.threadId === ''
                                                    ? null
                                                    : folderChip(h, model, { panel: inputs.panel, seat: styles.folderSeat, toThreadView }),
                                              },
                                              itemEvent,
                                            ),
                                          ),
                                          h.div.class(classes(styles.barEnd, phoneTargets)).children(
                                            // A phone folds the meter line under this small ⓘ beside the model chip (the start group scrolls sideways and hid it).
                                            model.threadView.threadId !== '' &&
                                              h.label
                                                .class(styles.meterToggle)
                                                .attr('data-meter-toggle', '')
                                                .attr('aria-label', 'Usage of this thread')
                                                .children(
                                                  h.input
                                                    .class(styles.meterToggleInput)
                                                    .attr('type', 'checkbox')
                                                    .attr('aria-label', 'Show usage of this thread'),
                                                  h.span.class(styles.meterToggleGlyph).attr('aria-hidden', 'true').children('i'),
                                                ),
                                            inputs.region(
                                              ThreadRegions.composerEnd,
                                              {
                                                // DSH's more actions beside the model: the thread's plugins' entries and the page's own.
                                                'core:more': () =>
                                                  ComposerMore(h, {
                                                    key: `more:${inputs.panel}`,
                                                    props: {
                                                      id: scopedId('composer-more'),
                                                      threadId: model.threadView.threadId,
                                                      folderId: scopedId('thread-folder'),
                                                    },
                                                  }),
                                                'core:context': () => contextView(h, { panel: inputs.panel, part: 'meter', wrap: inputs.wrap }),
                                                'core:send': () => h.span.class(styles.host).children(...ComposerBar.send(h, model.threadView, toThreadView)),
                                              },
                                              itemEvent,
                                            ),
                                          ),
                                        ),
                                    ),
                          }),
                          model.threadView.threadId !== '' &&
                            model.threadView.answerWait &&
                            h.div
                              .class(classes(styles.contextStrip, styles.stripBelow))
                              .attr('data-part', 'context-strip-below')
                              .children(inputs.context('strip')),
                          model.threadView.threadId === '' &&
                            h.div
                              .class(styles.startBar)
                              .attr('data-part', 'start-bar-row')
                              .children(
                                inputs.region(ThreadRegions.start, {
                                  // A tight pane folds it into the composer's ⋯, as it folds an open thread's chip.
                                  'core:project': () => folderChip(h, model, { panel: inputs.panel, seat: styles.folderSeat, toThreadView }),
                                  'core:where': () => startBar(h, model, inputs.panel, toThreadView),
                                }),
                              ),
                          // A new thread has nothing to meter yet: its region draws, its line takes no room until the thread exists.
                          model.threadView.threadId === ''
                            ? inputs.region(ThreadRegions.composerMeter, {}, itemEvent)
                            : h.div
                                .key(`meter:${inputs.panel}:${model.threadView.threadId}`)
                                .class(styles.meterLine)
                                .attr('data-part', 'meter-line')
                                .children(inputs.region(ThreadRegions.composerMeter, {}, itemEvent)),
                        ),
                  h.div
                    .key('thread-scroll')
                    .attr('id', scopedId('thread-scroll'))
                    .attr('data-part', 'thread-scroll')
                    // Whether the reader's place was read yet (`threads.seen`): a "Since you left" line can only follow it.
                    .attr('data-seen', model.threadView.seen.thread === model.threadView.threadId ? 'read' : 'reading')
                    .class(styles.scroll)
                    .children(
                      h.span
                        .key(`follow-tail:${model.threadView.threadId}`)
                        .attr('data-part', 'follow-tail')
                        .style({ display: 'contents' })
                        .onMount(
                          FollowTail({ scroller: scopedId('thread-scroll'), reading: model.reading }).pipe(
                            Mount.map(place => inputs.wrap(ThreadPanelMessage.Scrolled({ threadId: model.threadView.threadId, place }))),
                          ),
                        ),
                      h.div
                        .key('timeline-column')
                        .class(styles.timelineColumn)
                        .style(columnStyle(model))
                        .children(
                          inputs.region(ThreadRegions.body, {
                            'core:landing': () => inputs.landing(),
                            'core:onboarding': () => inputs.onboarding(),
                            'core:timeline': () =>
                              ThreadViewPart.view(h, model.threadView, {
                                part: 'timeline',
                                panel: inputs.panel,
                                wrap: toThreadView,
                                conversationOnly: model.turnScope === 'users',
                              }),
                            // The card is the run's state now (a failure and its Retry, an approval): a replay shows the thread
                            // at the scrubbed point, which the live state is not part of (owner 2026-12-11).
                            'core:run-control': () =>
                              scrub !== null
                                ? null
                                : RunControlPart.view(h, model.runControl, {
                                    call: pendingCall(model.threadView),
                                    panel: inputs.panel,
                                    mayDecide: ThreadAccess.may(model.threadView.rights, 'approve'),
                                    threadId: model.threadView.threadId,
                                    wrap: message => inputs.wrap(fromRunControl(message)),
                                  }),
                          }),
                        ),
                    ),
                  h.button
                    .key('skip-to-composer')
                    .attr('type', 'button')
                    .class(styles.skipToComposer)
                    .on('click', inputs.wrap(ThreadPanelMessage.JumpedToComposer()))
                    .children('Jump to composer'),
                ),
              ),
            // Drawn on the new-thread page too (its core item draws nothing there): a plugin's item may still fill it.
            // The place the box takes is the shell's, from state it already has: a new thread has none, an open one is
            // `folded` or `column` by this device (`page.context.toggle`), never by what its cards answered.
            h.div
              .class(styles.context)
              .attr('data-part', 'context-host')
              .attr('data-context-slot', model.threadView.threadId === '' ? undefined : inputs.contextColumn)
              .style(inputs.contextColumn === 'column' ? { width: `${String(inputs.contextWidth)}px` } : {})
              .onMount(ContextShown({}).pipe(Mount.map(shown => inputs.wrap(ThreadPanelMessage.ContextMeasured({ shown })))))
              .children(inputs.region(ThreadRegions.context, { 'core:context': () => inputs.context('column') })),
          ),
      )
  )
}

/**
 * Where the composer would be for a person who may only read the thread (an invitation's viewer): one quiet line in the
 * card's place, Google Docs' "View only" and Figma's "Can view", instead of a field whose every send the server refuses.
 */
const viewOnly = <M>(h: Html.H<M>) =>
  h.p
    .attr('id', scopedId('view-only'))
    .attr('data-part', 'view-only')
    .attr('role', 'status')
    .class(styles.viewOnly)
    .children(h.span.class(iconMasks.eye).attr('aria-hidden', 'true'), 'View only')

/**
 * Where the composer would be while the machine a paired server's thread lives on does not answer: one line that says
 * so and since when (Tailscale's last seen), in "View only"'s place. The thread above keeps what it last showed, and
 * the composer comes back by itself once the machine answers: nothing here can be sent that would only fail.
 */
const machineOffline = <M>(h: Html.H<M>, link: FleetLink) =>
  h.p
    .attr('id', scopedId('machine-offline'))
    .attr('data-part', 'machine-offline')
    .attr('role', 'status')
    .class(styles.viewOnly)
    .children(h.span.class(iconMasks.monitor).attr('aria-hidden', 'true'), fleetLink.of().links.sentence(link))

/**
 * The folder chip: on the new-thread page the start bar's lead, browsing the chosen host's folders; on an open thread a
 * quiet chip naming where it runs.
 */
const folderChip = <M>(
  h: Html.H<M>,
  model: ThreadPanelModel,
  { panel, seat, toThreadView }: { readonly panel: string; readonly seat: string; readonly toThreadView: (message: ThreadViewMessage) => M },
) =>
  h.span
    .key(`folder:${panel}:${model.threadView.threadId}:${model.threadView.start.host}:${model.threadView.folderSet}`)
    .class(seat)
    .children(
      ProjectPicker(h, {
        key: `folder:${panel}:${model.threadView.threadId}:${model.threadView.start.host}:${model.threadView.folderSet}`,
        props: {
          id: scopedId('thread-folder'),
          mode: 'choose',
          project: model.threadView.project,
          threadId: model.threadView.threadId,
          host: model.threadView.start.host,
        },
        // A new thread picks where it will run; a plain chat gets the folder it needs (`threads.setProject`).
        onEmit: event => {
          if (event._tag === 'RequestedClone') return toThreadView(ThreadViewMessage.OpenedAdd({ flow: 'clone', source: event.source, parent: event.parent }))
          if (event._tag !== 'Chose') return undefined
          return toThreadView(
            model.threadView.threadId === ''
              ? ThreadViewMessage.ChoseFolder({ project: event.project })
              : ThreadViewMessage.SetFolder({ project: event.project }),
          )
        },
      }),
      // A newly paired computer could not open the chosen folder (the add-flow council, r37 #7): pick one there.
      model.threadView.threadId === '' &&
        model.threadView.folderMissing !== '' &&
        h.button
          .attr('type', 'button')
          .attr('data-start-choose-folder', model.threadView.folderMissing)
          .attr('data-tip', `${model.threadView.folderMissing} is not on ${model.threadView.start.host}`)
          .attr('data-tip-side', 'top')
          .class(classes(buttonClasses.ghostSm, styles.chooseFolder))
          .on('click', toThreadView(ThreadViewMessage.PressedChooseFolder()))
          .children(h.span.class(iconMasks.alert).attr('aria-hidden', 'true'), 'Choose folder'),
    )

/** Where the new thread works and the machine it runs on, read again for every folder and host (`start-bar-component.ts`). */
const startBar = <M>(h: Html.H<M>, model: ThreadPanelModel, panel: string, toThreadView: (message: ThreadViewMessage) => M) => {
  const start = model.threadView.start
  // Back from Add a machine… draws the bar again with Runs on open (`hostMenuOpened`).
  const key = `start:${panel}:${start.host}:${model.threadView.project}:${model.threadView.hostMenuOpened}`
  const connecting = model.threadView.connecting
  return h.span
    .key(key)
    .class(styles.host)
    .children(
      StartBar(h, {
        key,
        props: {
          id: scopedId('thread-start'),
          project: model.threadView.project,
          host: start.host,
          mode: start.mode,
          base: start.base,
          pending: connecting === null ? null : { name: connecting.name, failed: connecting.failed },
          openHost: model.threadView.reopenHost,
        },
        onEmit: event =>
          Match.typeTags<typeof event, M>()({
            Loaded: event => toThreadView(ThreadViewMessage.LoadedStart(event)),
            ChoseWhere: event => toThreadView(ThreadViewMessage.ChoseWhere({ mode: event.mode, base: event.base })),
            ChoseFolder: event => toThreadView(ThreadViewMessage.ChoseFolder({ project: event.project })),
            ChoseHost: event => toThreadView(ThreadViewMessage.ChoseHost({ host: event.host })),
            RequestedAddMachine: () => toThreadView(ThreadViewMessage.OpenedAdd({ flow: 'machine', source: '', parent: '' })),
            AnsweredHost: () => toThreadView(ThreadViewMessage.AnsweredHostMenu()),
          })(event),
      }),
      addFlow(h, model, panel, toThreadView),
    )
}

/** Clone a repository… or Add a machine…, over the new-thread page while open; closing picks what it added. */
const addFlow = <M>(h: Html.H<M>, model: ThreadPanelModel, panel: string, toThreadView: (message: ThreadViewMessage) => M) => {
  const adding = model.threadView.adding
  if (adding === null) return null
  const addDialogs = pageAddFlow.of()
  return adding.flow === 'clone'
    ? addDialogs.clone(h, {
        key: `clone:${panel}`,
        props: {
          id: scopedId('thread-clone'),
          // The folder chip (the project picker above, `thread-folder`): the popover hangs from it.
          anchor: scopedId('thread-folder'),
          host: model.threadView.start.host,
          parent: adding.parent,
          // A repository handed in (`page.composer.clone { source }`) starts a new draft; else the dismissed one comes back.
          source: adding.source === '' ? model.threadView.cloneDraft.source : adding.source,
          destination: adding.source === '' ? model.threadView.cloneDraft.destination : '',
        },
        onEmit: event =>
          event._tag === 'WentBack'
            ? toThreadView(ThreadViewMessage.ClosedAdd({ result: '', cloneDraft: event.draft, back: true }))
            : toThreadView(ThreadViewMessage.ClosedAdd({ result: event.path, cloneDraft: { source: event.source, destination: event.destination } })),
      })
    : addDialogs.machine(h, {
        key: `machine:${panel}`,
        props: {
          id: scopedId('thread-add-machine'),
          // The Runs on chip (`start-bar-component.ts` names it `<bar id>-host`): the popover hangs from it.
          anchor: `${scopedId('thread-start')}-host`,
          // An address handed in (`page.composer.machine.add { url }`) starts a new draft; else the dismissed one comes back.
          draft: adding.source === '' ? model.threadView.machineDraft : { address: adding.source, code: '', name: '' },
          // A background pairing's refusal, shown under the fields of the draft it was sent with.
          error: model.threadView.connecting?.failed === true ? model.threadView.connecting.error : '',
        },
        onEmit: event =>
          Match.typeTags<typeof event, M>()({
            Closed: event => toThreadView(ThreadViewMessage.ClosedAdd({ result: event.name, machineDraft: event.draft })),
            WentBack: event => toThreadView(ThreadViewMessage.ClosedAdd({ result: '', machineDraft: event.draft, back: true })),
            Connecting: event => toThreadView(ThreadViewMessage.ConnectMachine({ name: event.name, url: event.url, code: event.code, draft: event.draft })),
          })(event),
      })
}

/** A width the reader chose overrides the column's default measure, for the transcript and the composer alike. */
const columnStyle = (model: ThreadPanelModel) => (model.columnWidth === null ? {} : { maxWidth: `${model.columnWidth}px` })

/** DSH's width handle (`@notrecode/web-plugin/column-handle`, lazy): a narrow pane has no room to resize, so it draws none. */
/** The panel's drop mask: what a drop does here, or why it would attach nothing. */
const dropMask = <M>(h: Html.H<M>, refusal: string) =>
  h.div
    .key('drop-mask')
    .class(styles.dropMask)
    .attr('data-part', 'drop-overlay')
    .attr('role', 'status')
    .children(
      h.div
        .class(styles.dropCard)
        .attr('data-refused', refusal === '' ? undefined : '')
        .children(
          h.span.class(classes(iconMasks.attach, styles.dropIcon)).attr('aria-hidden', 'true'),
          h.span.children(refusal === '' ? 'Drop to attach' : refusal),
        ),
    )

const columnHandle = <M, RS>(h: Html.H<M>, model: ThreadPanelModel, inputs: ThreadPanelInputs<M, RS>) => {
  const width = model.columnWidth ?? defaultColumn
  // Never left of the pane: a column as wide as the pane would put the handle under the sidebar (owner round 13).
  return h.div
    .key(`column-handle:${inputs.panel}`)
    .class(styles.columnHandle)
    .style({ left: `max(0px, calc(50% - min(${width}px, 100%) / 2 - 24px))` })
    .children(
      ColumnHandle(h, {
        key: `column-handle:${inputs.panel}`,
        props: {
          id: scopedId('column-handle'),
          width,
          min: narrowestColumn,
          max: widestColumn,
          scope: '[data-thread-panel]',
          track: null,
          anchor: 'centre',
          label: 'Conversation width',
          tip: 'Drag to resize the conversation; double-click to reset',
        },
        onEmit: event => inputs.wrap(ThreadPanelMessage.ResizedColumn({ width: event.width })),
      }),
    )
}

/** The turn works: it is busy and not only waiting on a person's approval. */
const working = (view: ThreadPanelModel['threadView']) => view.busy && view.runId !== '' && !TimelineRead.parked(view.toolStatus)

/** The newest marks the rail draws: past this many turns the earliest ones are reached by scrolling. */
const railMarks = 60

/** DSH's turn rail: a mark per message a person sent, the message's first words as its name; a press scrolls to it. */
/** The words of a message, in one line. */
const textOf = (message: ThreadMessage) =>
  message.parts
    .flatMap(part => (part._tag === 'Text' ? [part.text] : []))
    .join(' ')
    .replace(/\s+/gu, ' ')
    .trim()

/** What a turn did, in DSH's words, from the tools its answer called. */
const turnKind = (tools: ReadonlyArray<string>) => {
  if (tools.some(tool => /write|edit|patch|move|delete|remove|create/u.test(tool))) return { kind: 'Edited files', changed: true }
  if (tools.some(tool => /shell|exec|run|command/u.test(tool))) return { kind: 'Ran commands', changed: false }
  return tools.length > 0 ? { kind: 'Used tools', changed: false } : { kind: 'Answered', changed: false }
}

/**
 * The thread's turns for the rail: a message a person sent opens one, and what answered it until the next one gives it
 * its kind and its preview.
 */
const turnsOf = (messages: ReadonlyArray<ThreadMessage>, latestFailed: boolean) => {
  const turns: Array<{ elementId: string; title: string; preview: string; at: number; tools: Array<string>; failed: boolean }> = []
  for (const message of messages) {
    const text = textOf(message)
    if (message.author.kind === 'human') {
      turns.push({
        elementId: scopedId(`msg-${message.id}`),
        title: text === '' ? 'User message' : text.length > 120 ? `${text.slice(0, 120)}…` : text,
        preview: '',
        at: message.at,
        tools: [],
        failed: false,
      })
      continue
    }
    const turn = turns.at(-1)
    if (turn === undefined) continue
    for (const part of message.parts) {
      if (part._tag === 'ToolCall') turn.tools.push(part.tool)
      if (part._tag === 'ToolResult' && part.isError) turn.failed = true
    }
    if (turn.preview === '' && text !== '') turn.preview = text.length > 240 ? `${text.slice(0, 240)}…` : text
  }
  const latest = turns.at(-1)
  if (latest !== undefined && latestFailed) latest.failed = true
  return turns.slice(-railMarks).map(turn => {
    const activity = turnKind(turn.tools)
    const question = turn.tools.some(tool => tool === 'questions.ask' || tool === 'questions_ask' || tool === 'AskUserQuestion')
    return {
      elementId: turn.elementId,
      title: turn.title,
      preview: turn.preview,
      at: turn.at,
      changed: activity.changed,
      failed: turn.failed,
      question,
      kind: turn.failed ? 'Error' : question ? 'Asked a question' : activity.kind,
    }
  })
}

type RailTurn = ReturnType<typeof turnsOf>[number]

const railView = <M, RS>(h: Html.H<M>, model: ThreadPanelModel, inputs: ThreadPanelInputs<M, RS>, turns: ReadonlyArray<RailTurn>) => {
  if (turns.length === 0) return null
  return (
    h.div
      .key(`rail:${inputs.panel}`)
      .class(styles.rail)
      // An open find row takes the top of the conversation: the rail starts below it, never over the bar.
      .attr('data-find-open', model.threadView.find.open ? '' : undefined)
      .children(
        TurnRail(h, {
          key: `rail:${inputs.panel}`,
          props: { threadId: model.threadView.threadId, panel: inputs.panel, turnScope: model.turnScope, turns },
          onEmit: event =>
            inputs.wrap(
              event._tag === 'Pressed'
                ? ThreadPanelMessage.PressedTurn({ elementId: event.elementId })
                : ThreadPanelMessage.PickedTurnScope({ panel: inputs.panel, scope: event.scope }),
            ),
        }),
      )
  )
}

/** The thread panel part: what the shell root calls for each thread tab, keyed by the layout's panel id. */
export class ThreadPanelPart {
  static readonly layer = layer
  static readonly init = init
  static readonly update = update
  static readonly subscriptions = subscriptions
  static readonly view = view
}
