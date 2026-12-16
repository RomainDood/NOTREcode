import { Command, Component, Mount, Subscription, UiSchema } from '@effect/ui'
import { Html, HtmlCommand } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { Menu } from '@notrecode/web-plugin/menu'
import { css } from '@notrecode/design/css'
import { IslandEvents, IslandInstance, type IslandModule, IslandParams, PluginUrl } from '@notrecode/web-plugin'
import { FocusedThread } from '@notrecode/web-plugin/focused-thread'
import { ReachEdge } from '@notrecode/web-plugin/reach-edge'
import { PanelUrl } from '@notrecode/web-plugin/url-state'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, idText, inlineError, phoneTargets, settingsNote, srOnly, truncate } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { SelectField } from '@notrecode/web-plugin/select-field'
import { toasts } from '@notrecode/web-plugin/toast'
import { headerChip } from '@notrecode/web-plugin/header-chip'
import { Clock, Effect, Layer, Match, Option, Schema, Stream } from 'effect'
import { projectsList } from '@notrecode/threads/projects'
import { workspaceRoot } from '@notrecode/tools-core/contracts'
import { workspacesList } from '../contracts.ts'
import {
  VcsCheckout,
  VcsFileChange,
  VcsKind,
  VcsLandmark,
  VcsRevision,
  vcsAbandon,
  vcsBookmarkSet,
  vcsDescribe,
  vcsDiff,
  vcsDuplicate,
  vcsEdit,
  vcsFetch,
  vcsLog,
  vcsNew,
  vcsPush,
  vcsRebase,
  vcsRevert,
  vcsShow,
  vcsTagSet,
  vcsUndo,
} from '../vcs-contracts.ts'
import { patchView } from './patch-view.ts'
import { dragTypes, RevisionRow } from './revision-rows.ts'
import { Rewrite, RewriteConfirm, type RewritePreview } from './rewrite-confirm.ts'
import { TextKit } from '@notrecode/runtime-contracts/text'

/**
 * The VCS graph (owner round 4, item 11; named for no one tool in round 12): DSH's Jujutsu page for a git or jj
 * repository, read the way VisualJJ reads one (visualjj.com/docs/configuration: every change an ancestor of the trunk is
 * done, so it is hidden from the work-in-progress tree): `vcs.log` leaves the landed revisions out until the toolbar's
 * Show landed is on. A header row with the repository picker, a quiet `git` / `jj` badge, Fetch, Push, Undo (jj) and
 * Refresh (on a phone: the picker, Refresh and ⋯);
 * one target picker over the landmarks (Current, the remote trunk, the trunk, Default) that selects their revision; then one row per revision — its lane graph, its workspaces (chips filled in their
 * lane colour) and bookmarks, an italic "(empty)" when it changes nothing, its description, its age and its change id
 * with the unique prefix bold. Selecting a row reads its whole description and its files.
 *
 * A thin view: the revisions, their lanes and the landmarks come from `vcs.log`, a row's details from `vcs.show`, and
 * every button is an operation (`vcs.fetch`, `vcs.push`, `vcs.undo`). The panel's own state is which repository, the
 * selection, the search text, the revset typed in Filter, Show landed and the empty revisions, per panel instance.
 *
 * Which repository (owner 2026-12-04): the one picked in the picker, which sticks until "Follow focused thread" clears
 * it; else the panel's own thread (`threadId`); else the page's focused thread (`FocusedThread`), followed as it
 * changes; else the project the server was started with (`runtime.info`'s `project`, set only by an explicit
 * `--project`), labelled "Server project"; with none, nothing, never a guess. The pick, the search and Show landed are the
 * panel's URL state (`p.vcs-history.<panel>.root`, `.q`, `.landed`), so a reload, a phone redraw and Back keep them and
 * two panels keep their own.
 */

/** The panel's link parameters: the thread and the revision a link opens it on. */
const urlParams = PluginUrl.declare({ threadId: Schema.String, revision: Schema.String })

/**
 * This panel's shareable state: its picked repository (`''`: none), its search over the revisions and whether the landed
 * ones are shown (`'show'`: the trunk's ancestors listed; `''`: hidden, the default).
 */
export const vcsUrl = PanelUrl.make({
  plugin: 'vcs-history',
  fields: { root: Schema.String, q: Schema.String, landed: Schema.String },
  defaults: { root: '', q: '', landed: '' },
})

/** The picker's value that clears a pick: roots are absolute paths, so it names none. */
const followValue = 'follow'

/** The panel this island is drawn as; `''` outside a layout. */
const instanceId = Effect.map(Effect.serviceOption(IslandInstance), Option.match({ onNone: () => '', onSome: instance => instance.id }))

const Log = Schema.Struct({
  root: Schema.String,
  vcs: VcsKind,
  revset: Schema.String,
  revisions: Schema.Array(VcsRevision),
  truncated: Schema.Boolean,
  landedHidden: Schema.optionalKey(Schema.Int),
  landmarks: Schema.Array(VcsLandmark),
  checkout: VcsCheckout,
})
type Log = typeof Log.Type

/**
 * How many landed revisions the view leaves out, as the panel says it (`''`: none, or Show landed is on): `vcs.log`
 * counts one past the page, which reads as the page and a `+`.
 */
const landedHiddenLabel = (model: VcsHistoryModel): string => {
  const count = model.showLanded || model.revset.trim() !== '' ? 0 : (model.log?.landedHidden ?? 0)
  if (count === 0) return ''
  return count > model.limit ? `${model.limit}+` : String(count)
}

const Detail = Schema.Struct({ changeId: Schema.String, description: Schema.String, files: Schema.Array(VcsFileChange) })
type Detail = typeof Detail.Type

/** A repository the picker offers: this installation's own root first, then each thread workspace. */
const RootOption = Schema.Struct({ root: Schema.String, label: Schema.String })
type RootOption = typeof RootOption.Type

/** A refusal or failure in the page's words, and the one next step when the operation named one. */
const Problem = Schema.Struct({ message: Schema.String, hint: Schema.String })
type Problem = typeof Problem.Type

const Hinted = Schema.Struct({ hint: Schema.String })
const problemOf = (error: unknown): Problem => ({
  message: describeError(error),
  hint: Option.match(Schema.decodeUnknownOption(Hinted)(error), { onNone: () => '', onSome: hinted => hinted.hint }),
})

const Write = Schema.Literals(['fetch', 'push', 'undo'])
type Write = typeof Write.Type

export const VcsHistoryMessage = UiSchema.TaggedEnum({
  Loaded: { log: Log, now: Schema.Number },
  LoadFailed: { problem: Problem },
  RootsLoaded: { roots: Schema.Array(RootOption), serverProject: Schema.NullOr(Schema.String) },
  ClickedRefresh: {},
  /** A pick in the repository picker: a root, or `follow` to follow the thread again. */
  PickedRoot: { root: Schema.String },
  /** Back or Forward changed the address bar: this panel's pick there (`''` for none), its search and whether it shows the landed revisions. */
  PickedByUrl: { root: Schema.String, q: Schema.String, landed: Schema.String },
  /** The page's focused thread now (`''` for none). */
  FollowedThread: { threadId: Schema.String },
  /** The target picker: its menu opened or closed, and the landmark picked from it. */
  ToggledTarget: { open: Schema.Boolean },
  ToggledActions: { open: Schema.Boolean },
  PickedLandmark: { id: Schema.String },
  ClickedRow: { changeId: Schema.String },
  FocusedRow: { commitId: Schema.String },
  MoveRowFocus: { commitId: Schema.String, direction: Schema.Literals(['up', 'down']) },
  Shown: { detail: Detail },
  ShowFailed: { changeId: Schema.String, problem: Problem },
  Scrolled: {},
  ClickedWrite: { write: Write },
  CancelledPush: {},
  Wrote: { write: Write, output: Schema.String },
  WriteFailed: { problem: Problem },
  ToggledSearch: {},
  TypedSearch: { query: Schema.String },
  ClearedSearch: {},
  ToggledFilter: {},
  TypedRevset: { revset: Schema.String },
  AppliedRevset: {},
  /**
   * What the panel opened with: the revision a revision chip's click asked for (`''` for none), its own thread
   * (`IslandParams['threadId']`), its pick, its search and whether it shows the landed revisions in the address bar, and
   * the page's focused thread, each `''` for none.
   */
  Opened: { revision: Schema.String, thread: Schema.String, pick: Schema.String, query: Schema.String, landed: Schema.String, focused: Schema.String },
  /** Hide or show the revisions that change nothing (owner round 8: hidden by default, the current one kept). */
  ToggledEmpty: {},
  /**
   * Show or hide the revisions the trunk already holds (hidden by default, VisualJJ's work-in-progress view): the view
   * reads again with the other `hideLanded`, and the choice is this panel's URL state.
   */
  ToggledLanded: {},
  /** The list's end came into view: read more revisions when the view was cut short. */
  ReachedEnd: {},
  /** DSH's lazy diff: a file row opens its patch (`path`), the Patch fold the revision's (`''`), read when opened. */
  ToggledPatch: { path: Schema.String },
  Patched: { changeId: Schema.String, path: Schema.String, patch: Schema.String, truncated: Schema.Boolean },
  PatchFailed: { changeId: Schema.String, path: Schema.String, problem: Problem },
  ToggledTree: {},
  /** DSH's right-click menu on a row, at the pointer. */
  OpenedRowMenu: { changeId: Schema.String, x: Schema.Number, y: Schema.Number },
  ClosedRowMenu: {},
  PickedRowAction: { action: Schema.String },
  /** The inline Describe…, Set bookmark… (git: Set branch…) and Set tag… forms under a row. */
  TypedDraft: { text: Schema.String },
  SubmittedDraft: {},
  CancelledDraft: {},
  /** Rebase branch onto…: the next row pressed is the destination; Cancel or Escape leaves. */
  CancelledPick: {},
  /** The inline confirm card under a row (owner round 11): the verb runs the pending rewrite, Cancel or Escape drops it. */
  ConfirmedRewrite: {},
  CancelledRewrite: {},
  Focused: {},
  Rewrote: { output: Schema.String },
  RewriteFailed: { problem: Problem },
  Copied: { id: Schema.String, copied: Schema.Boolean },
  /** A bookmark, a tag or a revision dragged over a row, and dropped on it. */
  DragEntered: { changeId: Schema.String },
  DragLeft: { changeId: Schema.String },
  Dropped: { changeId: Schema.String, data: Schema.Record(Schema.String, Schema.String) },
})

/** A patch the panel read: which revision and file (`''` for the whole revision), and its text once it answered. */
const Patch = Schema.Struct({
  changeId: Schema.String,
  path: Schema.String,
  patch: Schema.NullOr(Schema.String),
  truncated: Schema.Boolean,
  problem: Schema.NullOr(Problem),
})
type Patch = typeof Patch.Type

/** How many more revisions each scroll to the end reads, and the most one view lists (`vcs.log`'s own cap). */
const pageSize = 200
const mostRevisions = 1_000

/**
 * The revision graph of one repository: `root` when it names one, else the workspace of `thread`. An empty `revset`
 * reads the current view.
 */
export class LoadLog extends Command.Service<LoadLog>()('vcs-history/LoadLog', {
  args: { root: Schema.String, thread: Schema.String, revset: Schema.String, hideEmpty: Schema.Boolean, hideLanded: Schema.Boolean, limit: Schema.Number },
  success: VcsHistoryMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return (args: {
        readonly root: string
        readonly thread: string
        readonly revset: string
        readonly hideEmpty: boolean
        readonly hideLanded: boolean
        readonly limit: number
      }) => {
        const input = {
          ...(args.root === '' ? { thread: args.thread } : { root: args.root }),
          hideEmpty: args.hideEmpty,
          hideLanded: args.hideLanded,
          limit: args.limit,
        }
        return client.invoke(vcsLog, args.revset.trim() === '' ? input : { ...input, revset: args.revset.trim() }).pipe(
          Effect.flatMap(log => Effect.map(Clock.currentTimeMillis, now => VcsHistoryMessage.Loaded({ log, now }))),
          Effect.catch(error => Effect.succeed(VcsHistoryMessage.LoadFailed({ problem: problemOf(error) }))),
        )
      }
    }),
  )
}

/** What the panel opens on: its revision and thread params, this panel's pick and search in the address bar, the focused thread. */
export class ReadOpening extends Command.Service<ReadOpening>()('vcs-history/ReadOpening', { args: {}, success: VcsHistoryMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams
      const focused = yield* FocusedThread
      const instance = yield* instanceId

      const opened = vcsUrl.read.pipe(Effect.provideService(IslandInstance, IslandInstance.of({ id: instance })))
      return () =>
        Effect.map(opened, url =>
          VcsHistoryMessage.Opened({
            revision: params['revision'] ?? '',
            thread: params['threadId'] ?? '',
            pick: url.root,
            query: url.q,
            landed: url.landed,
            focused: focused.current(),
          }),
        )
    }),
  )
}

/**
 * The repositories the picker offers: the server's own project (`--project`), the project folders threads run in, newest
 * use first, then the thread workspaces this installation recorded, each once. Any list may be missing (no project, no
 * threads plugin, no workspaces): the picker then offers what the others have, and always the repository the log read.
 */
export class LoadRoots extends Command.Service<LoadRoots>()('vcs-history/LoadRoots', { args: {}, success: VcsHistoryMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      const projects = client.invoke(projectsList, {}).pipe(
        Effect.map(listed => listed.projects.map(project => ({ root: project.path, label: project.name }))),
        Effect.orElseSucceed(() => []),
      )
      const workspaces = client.invoke(workspacesList, {}).pipe(
        Effect.map(listed => listed.map(workspace => ({ root: workspace.path, label: workspace.name }))),
        Effect.orElseSucceed(() => []),
      )
      const installation = client.invoke(workspaceRoot, {}).pipe(
        Effect.map(answer => [{ root: answer.root, label: answer.root.split('/').at(-1) ?? answer.root }]),
        Effect.orElseSucceed(() => []),
      )
      // Read by id: the runtime's contract module is not a page's to load for one field.
      const serverProject = client.invokeById('runtime.info', {}).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(ServerInfo)),
        Effect.map(info => info.project),
        Effect.orElseSucceed(() => null),
      )
      return () =>
        Effect.map(Effect.all([installation, projects, workspaces, serverProject]), ([own, used, recorded, project]) => {
          const roots = [...own, ...used, ...recorded]
          return VcsHistoryMessage.RootsLoaded({
            roots: roots.filter((option, index) => roots.findIndex(each => each.root === option.root) === index),
            serverProject: project,
          })
        })
    }),
  )
}

/** The one field of `runtime.info` the panel reads: the project the server was started with, `null` for none. */
const ServerInfo = Schema.Struct({ project: Schema.NullOr(Schema.String) })

/** One revision's whole description and files. */
export class ShowRevision extends Command.Service<ShowRevision>()('vcs-history/ShowRevision', {
  args: { root: Schema.String, changeId: Schema.String },
  success: VcsHistoryMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ root, changeId }: { readonly root: string; readonly changeId: string }) =>
        client.invoke(vcsShow, { root, revision: changeId }).pipe(
          Effect.map(shown => VcsHistoryMessage.Shown({ detail: { changeId, description: shown.description, files: shown.files } })),
          Effect.catch(error => Effect.succeed(VcsHistoryMessage.ShowFailed({ changeId, problem: problemOf(error) }))),
        )
    }),
  )
}

/** One revision's patch, or one file's (`path`), as `vcs.diff` reads it: only when a person opens it. */
export class ReadPatch extends Command.Service<ReadPatch>()('vcs-history/ReadPatch', {
  args: { root: Schema.String, changeId: Schema.String, path: Schema.String },
  success: VcsHistoryMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ root, changeId, path }: { readonly root: string; readonly changeId: string; readonly path: string }) =>
        client.invoke(vcsDiff, path === '' ? { root, revision: changeId } : { root, revision: changeId, path }).pipe(
          Effect.map(diff => VcsHistoryMessage.Patched({ changeId, path, patch: diff.patch, truncated: diff.truncated })),
          Effect.catch(error => Effect.succeed(VcsHistoryMessage.PatchFailed({ changeId, path, problem: problemOf(error) }))),
        )
    }),
  )
}

/** A menu pick or a drop, run as its `vcs.*` write; the answer is what jj printed, or why it refused. */
export class RunRewrite extends Command.Service<RunRewrite>()('vcs-history/RunRewrite', {
  args: { root: Schema.String, rewrite: Rewrite },
  success: VcsHistoryMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      const run = (root: string, rewrite: Rewrite) =>
        Match.valueTags(rewrite, {
          Describe: describe => client.invoke(vcsDescribe, { root, revision: describe.revision, message: describe.message }),
          Edit: edit => client.invoke(vcsEdit, { root, revision: edit.revision }),
          New: created => client.invoke(vcsNew, { root, revision: created.revision }),
          Duplicate: duplicate => client.invoke(vcsDuplicate, { root, revision: duplicate.revision }),
          Revert: revert => client.invoke(vcsRevert, { root, revision: revert.revision }),
          Abandon: abandon => client.invoke(vcsAbandon, { root, revision: abandon.revision, confirm: true }),
          Rebase: rebase => client.invoke(vcsRebase, { root, revision: rebase.revision, onto: rebase.onto, what: rebase.what }),
          Bookmark: bookmark => client.invoke(vcsBookmarkSet, { root, name: bookmark.name, revision: bookmark.revision }),
          Tag: tag => client.invoke(vcsTagSet, { root, name: tag.name, revision: tag.revision }),
        })
      return ({ root, rewrite }: { readonly root: string; readonly rewrite: Rewrite }) =>
        run(root, rewrite).pipe(
          Effect.map(written => VcsHistoryMessage.Rewrote({ output: written.output })),
          Effect.catch(error => Effect.succeed(VcsHistoryMessage.RewriteFailed({ problem: problemOf(error) }))),
        )
    }),
  )
}

/** Copy revision ID: the change id onto the clipboard, when the browser allows it. */
export class CopyId extends Command.Service<CopyId>()('vcs-history/CopyId', { args: { id: Schema.String }, success: VcsHistoryMessage }) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ id }: { readonly id: string }) => {
      // oxlint-disable-next-line notrecode/no-secure-context-api -- guarded: a page without a secure context answers not copied
      const clipboard = globalThis.navigator?.clipboard
      if (clipboard === undefined) return Effect.succeed(VcsHistoryMessage.Copied({ id, copied: false }))
      return Effect.promise(() =>
        clipboard.writeText(id).then(
          () => true,
          () => false,
        ),
      ).pipe(Effect.map(copied => VcsHistoryMessage.Copied({ id, copied })))
    }),
  )
}

/** Fetch, Push or Undo, on the repository the log read: each a write the person asked for by pressing its button. */
export class RunWrite extends Command.Service<RunWrite>()('vcs-history/RunWrite', { args: { write: Write, root: Schema.String }, success: VcsHistoryMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      const invoke = (write: Write, root: string) => {
        if (write === 'fetch') return client.invoke(vcsFetch, { root })
        if (write === 'push') return client.invoke(vcsPush, { root, confirm: true })
        return client.invoke(vcsUndo, { root })
      }
      return ({ write, root }: { readonly write: Write; readonly root: string }) =>
        invoke(write, root).pipe(
          Effect.map(written => VcsHistoryMessage.Wrote({ write, output: written.output })),
          Effect.catch(error => Effect.succeed(VcsHistoryMessage.WriteFailed({ problem: problemOf(error) }))),
        )
    }),
  )
}

const mask = {
  display: 'inline-block',
  flex: 'none',
  width: '14px',
  height: '14px',
  backgroundColor: 'currentColor',
  maskRepeat: 'no-repeat',
  maskSize: 'contain',
  maskPosition: 'center',
} as const

/** The toolbar's and the chips' glyphs (Lucide shapes, as DSH draws them). */
const glyphs = {
  refresh: css.class(mask, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M21 12a9 9 0 1 1-9-9c2.5 0 4.8 1 6.5 2.7L21 8'/%3E%3Cpath d='M21 3v5h-5'/%3E%3C/svg%3E")`,
  }),
  eyeOff: css.class(mask, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M10.7 5.1A10.7 10.7 0 0 1 22 12a13 13 0 0 1-1.7 2.7'/%3E%3Cpath d='M14.1 14.2a3 3 0 0 1-4.2-4.2'/%3E%3Cpath d='M17.5 17.5A10.7 10.7 0 0 1 2 12a13.2 13.2 0 0 1 4.5-5.5'/%3E%3Cpath d='m2 2 20 20'/%3E%3C/svg%3E")`,
  }),
  eye: css.class(mask, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7Z'/%3E%3Ccircle cx='12' cy='12' r='3'/%3E%3C/svg%3E")`,
  }),
  locate: css.class(mask, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M2 12h3M19 12h3M12 2v3M12 19v3'/%3E%3Ccircle cx='12' cy='12' r='7'/%3E%3C/svg%3E")`,
  }),
  filter: css.class(mask, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M3 6h18M7 12h10M10 18h4'/%3E%3C/svg%3E")`,
  }),
  search: css.class(mask, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='11' cy='11' r='8'/%3E%3Cpath d='m21 21-4.3-4.3'/%3E%3C/svg%3E")`,
  }),
}

const styles = {
  panel: css.class({ containerType: 'inline-size', display: 'flex', flexDirection: 'column', minHeight: 0, height: '100%', color: 'fg' }),
  head: css.class({ paddingInline: 1.5, paddingBlock: 1, phone: { paddingBlock: 0.5 } }),
  toolbar: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.5,
    flexWrap: 'wrap',
    '& button[data-vcs-action], & [data-select-field]': { borderRadius: 'sm' },
    phone: { '& button[data-vcs-action], & [data-select-field]': { minWidth: '44px', minHeight: '44px' } },
  }),
  scope: css.class({ display: 'flex', alignItems: 'center', gap: 0.5, flex: '1 1 144px', minWidth: 0 }),
  actions: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.5,
    flexWrap: 'wrap',
    paneTight: { '& button[data-vcs-action]': { paddingInline: 0.75 } },
    phone: { gap: 0 },
  }),
  writeAction: css.class({ phone: { display: 'none' } }),
  /** DSH's phone header: the picker, Refresh and ⋯; the tool badge and Show landed wait for a wider pane. */
  wideOnly: css.class({ phone: { display: 'none' } }),
  /** ⋯ on every width: the empty revisions' toggle lives there; on a phone the writes and Show landed join it. */
  actionOverflow: css.class({ display: 'inline-flex' }),
  /** A ⋯ entry the toolbar already shows on a wider pane (the writes, Show landed). */
  phoneEntry: css.class({ display: 'none', phone: { display: 'flex' } }),
  /** The check of a ⋯ entry that is a setting: a fixed column, so the labels line up checked or not. */
  check: css.class({ display: 'inline-flex', justifyContent: 'center', width: '14px', flex: 'none', color: 'fg-muted' }),
  checkLabel: css.class({ flex: '1 1 auto', minWidth: 0 }),
  square: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '28px',
    height: '28px',
    padding: 0,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
    _disabled: { opacity: 0.5, cursor: 'not-allowed' },
    '&[aria-pressed="true"]': { backgroundColor: 'bg-active' },
    phone: { width: '44px', height: '44px' },
    touch: { width: '44px', height: '44px' },
  }),
  lead: css.class({ display: 'inline-flex', alignItems: 'center', paddingInline: 0.5, color: 'fg-muted' }),
  /**
   * Show landed: the words on the toolbar, so the control says what it does (an eye alone would not), and its pressed face
   * is the eye buttons' filled one, so a glance says which view the graph draws.
   */
  landed: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    flex: 'none',
    height: '28px',
    paddingInline: 0.75,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    fontFamily: 'sans',
    fontSize: '2xs',
    fontWeight: 'medium',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
    _disabled: { opacity: 0.5, cursor: 'not-allowed' },
    '&[aria-pressed="true"]': { backgroundColor: 'bg-active', color: 'fg' },
  }),
  /** Which tool reads the repository: a quiet mono tag beside the picker, like a revision row's badges. */
  kind: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    flex: 'none',
    height: '20px',
    paddingInline: 0.75,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'xs',
    fontFamily: 'mono',
    fontSize: '3xs',
    fontWeight: 'medium',
    color: 'fg-muted',
  }),
  sentinel: css.class({ height: '1px' }),
  /**
   * The hidden state said where the landed revisions would be: under the last row, "N landed hidden · Show", so the
   * graph never reads as the whole history while part of it is left out.
   */
  landedRow: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.5,
    minHeight: '28px',
    paddingInline: 1.5,
    color: 'fg-muted',
    fontSize: 'xs',
  }),
  /** The phone's header says the same as a count beside ⋯, since the toolbar's toggle waits for a wider pane there. */
  landedChip: css.class({
    display: 'none',
    alignItems: 'center',
    flex: 'none',
    height: '24px',
    paddingInline: 0.75,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    fontFamily: 'sans',
    fontSize: '2xs',
    fontWeight: 'medium',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
    phone: { display: 'inline-flex' },
  }),
  picker: css.class({ flex: '1 1 auto', minWidth: 0 }),
  chips: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.25,
    paddingInline: 1,
    paddingBlock: 0.25,
    '& button': { borderRadius: 'sm' },
    phone: { '& button': { minHeight: '44px', minWidth: '44px' } },
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    minWidth: 0,
  }),
  chipsEnd: css.class({ marginLeft: 'auto', display: 'flex', flex: 'none', gap: 0.25 }),
  /** The target picker's trigger: a quiet ghost button, as wide as the landmark it names. */
  target: css.class({ gap: 0.75, minWidth: 0, maxWidth: '100%', color: 'fg-muted', _hover: { color: 'fg' }, '&[data-popup-open]': { color: 'fg' } }),
  chevron: css.class({ flex: 'none', fontSize: 'xs', color: 'fg-subtle' }),
  field: css.class({
    flex: '1 1 auto',
    minWidth: 0,
    height: '28px',
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'bg',
    color: 'fg',
    fontSize: 'sm',
    phone: { height: '44px', fontSize: 'base' },
  }),
  fieldRow: css.class({ display: 'flex', gap: 0.75, paddingInline: 1.5, paddingBlock: 0.75, borderBottom: '1px solid var(--notre-color-border)' }),
  empty: css.class({ display: 'flex', alignItems: 'center', gap: 1, padding: 1.5, color: 'fg-muted', fontSize: 'sm' }),
  card: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    padding: 1.5,
    borderBlock: '1px solid var(--notre-color-border)',
    fontSize: 'xs',
    '&[data-tone="danger"]': { borderBlockColor: 'danger' },
  }),
  cardHead: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', columnGap: 0.75, rowGap: 0.25, margin: 0 }),
  cardTitle: css.class({ fontWeight: 'semibold' }),
  cardWord: css.class({ color: 'fg-muted' }),
  cardRef: css.class({ fontFamily: 'mono', overflowWrap: 'anywhere' }),
  cardList: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.25,
    maxHeight: '128px',
    overflowY: 'auto',
    margin: 0,
    paddingLeft: 2.5,
    listStyle: 'none',
  }),
  cardItem: css.class({ display: 'flex', gap: 1, minWidth: 0 }),
  cardItemText: css.class({ flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  cardItemId: css.class({ flex: 'none', color: 'fg-muted' }),
  cardSummary: css.class({ margin: 0, color: 'fg-muted' }),
  cardNote: css.class({
    margin: 0,
    padding: 1,
    borderRadius: 'xs',
    backgroundColor: 'bg',
    fontFamily: 'mono',
    fontSize: '3xs',
    lineHeight: 'snug',
    whiteSpace: 'pre-wrap',
  }),
  cardActions: css.class({ display: 'flex', justifyContent: 'flex-end', gap: 0.5, flexWrap: 'wrap' }),
  status: css.class({
    margin: 0,
    paddingInline: 1.5,
    paddingBottom: 0.75,
    color: 'fg-muted',
    fontSize: 'sm',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  }),
  hint: css.class({ margin: 0, paddingInline: 1.5, fontFamily: 'mono', fontSize: 'xs', color: 'fg-muted', overflowWrap: 'anywhere' }),
  list: css.class({ flex: '1 1 auto', minHeight: 0, overflowY: 'auto', margin: 0, padding: 0, listStyle: 'none' }),
  item: css.class({ display: 'flex', flexDirection: 'column' }),
  row: css.class({
    display: 'flex',
    alignItems: 'stretch',
    gap: 0.5,
    width: '100%',
    minHeight: '28px',
    paddingLeft: 0,
    paddingRight: 1.5,
    paddingBlock: 0,
    border: 0,
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
    '&[aria-selected="true"]': { backgroundColor: 'bg-active' },
    '[data-drop-over="true"] > &': {
      backgroundColor: 'accent-subtle',
      outlineWidth: '1px',
      outlineStyle: 'solid',
      outlineColor: 'accent',
      outlineOffset: '-1px',
    },
    '[data-confirming="true"] > &': { outlineWidth: '1px', outlineStyle: 'solid', outlineColor: 'border-strong', outlineOffset: '-1px' },
    phone: { minHeight: '44px' },
    touch: { minHeight: '44px' },
  }),
  body: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.75,
    flex: '1 1 auto',
    minWidth: 0,
    paddingBlock: 0.5,
    borderBottom: '1px solid var(--notre-color-border)',
  }),
  age: css.class({
    flex: 'none',
    width: '32px',
    marginLeft: 'auto',
    textAlign: 'right',
    color: 'fg-subtle',
    fontSize: '3xs',
    fontVariantNumeric: 'tabular-nums',
  }),
  detail: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    paddingBlock: 1,
    paddingInline: 2,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    backgroundColor: 'bg-raised',
  }),
  description: css.class({ margin: 0, fontFamily: 'mono', fontSize: 'sm', lineHeight: 'code', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }),
  meta: css.class({ margin: 0, color: 'fg-muted', fontSize: 'xs', fontFamily: 'mono', overflowWrap: 'anywhere' }),
  files: css.class({ margin: 0, padding: 0, listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 0.25 }),
  fileItem: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5 }),
  file: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    width: '100%',
    minHeight: '26px',
    paddingInline: 0.5,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
    phone: { minHeight: '44px' },
    touch: { minHeight: '44px' },
  }),
  fileName: css.class({ fontWeight: 'medium', overflowWrap: 'anywhere' }),
  fileFolder: css.class({ color: 'fg-muted', fontSize: 'xs', overflowWrap: 'anywhere' }),
  folder: css.class({ paddingInline: 0.5, paddingTop: 0.5, color: 'fg-muted', fontFamily: 'mono', fontSize: 'xs' }),
  counts: css.class({ marginLeft: 'auto', flex: 'none', fontFamily: 'mono', fontSize: 'xs', fontVariantNumeric: 'tabular-nums' }),
  added: css.class({ color: 'success-ink' }),
  removed: css.class({ color: 'danger-ink' }),
  detailActions: css.class({ display: 'flex', gap: 0.5, flexWrap: 'wrap' }),
  filesHead: css.class({ display: 'flex', alignItems: 'center', gap: 0.75, fontSize: 'sm' }),
  filesTitle: css.class({ fontWeight: 'medium' }),
  segmented: css.class({ display: 'inline-flex', gap: 0.25, '& > [aria-pressed="true"]': { backgroundColor: 'bg-active' } }),
  fold: css.class({ fontSize: 'sm' }),
  menuEntry: css.class({ '&[aria-disabled="true"]': { opacity: 0.45, cursor: 'default' } }),
  draft: css.class({ display: 'flex', flexDirection: 'column', gap: 0.75, paddingBlock: 1, paddingInline: 2, backgroundColor: 'bg-raised' }),
  textarea: css.class({
    minHeight: '88px',
    paddingInline: 1,
    paddingBlock: 0.75,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg',
    color: 'fg',
    fontFamily: 'mono',
    fontSize: 'sm',
    resize: 'vertical',
    phone: { fontSize: 'base' },
  }),
  pick: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    marginInline: 1.5,
    marginBlock: 0.5,
    paddingBlock: 0.5,
    paddingInline: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'accent',
    borderRadius: 'md',
    fontSize: 'sm',
  }),
  foldSummary: css.class({ cursor: 'pointer', color: 'fg-muted', paddingBlock: 0.5, phone: { minHeight: '44px', display: 'flex', alignItems: 'center' } }),
  fileStatus: css.class({
    flex: 'none',
    width: '1.5ch',
    color: 'fg-muted',
    '&[data-status="added"]': { color: 'success-ink' },
    '&[data-status="deleted"]': { color: 'danger-ink' },
  }),
}

/** A file's status as the one letter jj and git print. */
const statusLetter = { added: 'A', modified: 'M', deleted: 'D', renamed: 'R', copied: 'C' } satisfies Record<VcsFileChange['status'], string>

/** The text search a person typed, over what a row shows and its ids. */
const matches = (revision: VcsRevision, query: string): boolean => {
  const needle = query.trim().toLowerCase()
  if (needle === '') return true
  return [
    revision.description,
    revision.changeId,
    revision.commitId,
    revision.author,
    ...revision.bookmarks.map(ref => ref.name),
    ...revision.workspaces.flatMap(workspace => [workspace.name, workspace.label]),
  ]
    .join('\n')
    .toLowerCase()
    .includes(needle)
}

const VcsHistoryModel = Schema.Struct({
  /** The repository the picker named; null reads the panel's own thread, else the focused thread's. */
  root: Schema.NullOr(Schema.String),
  /** The panel's own thread (`threadId`), `''` for one that follows the focused thread. */
  ownThread: Schema.String,
  /** The page's focused thread, `''` for none. */
  followed: Schema.String,
  /** The project the server was started with (an explicit `--project`): read when no thread names a repository. */
  serverProject: Schema.NullOr(Schema.String),
  /** `Opened` came: nothing is read before the panel knows its pick and its thread. */
  opened: Schema.Boolean,
  log: Schema.NullOr(Log),
  /** When the log was read: every row's age is measured from it, so a redraw never changes one. */
  now: Schema.Number,
  roots: Schema.Array(RootOption),
  loading: Schema.Boolean,
  problem: Schema.NullOr(Problem),
  selected: Schema.NullOr(Schema.String),
  cursor: Schema.String,
  detail: Schema.NullOr(Detail),
  detailProblem: Schema.NullOr(Problem),
  searching: Schema.Boolean,
  query: Schema.String,
  filtering: Schema.Boolean,
  revset: Schema.String,
  /** Push asked for its confirmation: nothing is sent until the person confirms. */
  confirmingPush: Schema.Boolean,
  writing: Schema.NullOr(Write),
  notice: Schema.String,
  /** The revision the panel was opened on, until a log that holds it selects it; `''` once done or for none. */
  focus: Schema.String,
  hideEmpty: Schema.Boolean,
  /** The trunk's landed revisions are shown, not the default: VisualJJ's work-in-progress view hides everything the trunk holds. */
  showLanded: Schema.Boolean,
  /** How many revisions the view reads: grows a page at a time as the list's end comes into view. */
  limit: Schema.Number,
  /** The patches open under the selected revision, each read once when opened. */
  patches: Schema.Array(Patch),
  /** Changed files as a folder tree instead of a flat list. */
  tree: Schema.Boolean,
  rowMenu: Schema.NullOr(Schema.Struct({ changeId: Schema.String, x: Schema.Number, y: Schema.Number })),
  draft: Schema.NullOr(Schema.Struct({ kind: Schema.Literals(['describe', 'bookmark', 'tag']), changeId: Schema.String, text: Schema.String })),
  /** Rebase branch onto…: the revision whose branch moves, until a destination row is pressed. */
  picking: Schema.NullOr(Schema.String),
  rewriting: Schema.Boolean,
  /** A rewrite that moves history, shown as a card under its row until the person confirms or cancels it. */
  pending: Schema.NullOr(Rewrite),
  /** The row a drag is over, drawn as the drop's destination. */
  dropOver: Schema.NullOr(Schema.String),
  /** The landmark picker's menu is open, and the landmark last picked from it (`''` for none). */
  targetOpen: Schema.Boolean,
  actionsOpen: Schema.Boolean,
  target: Schema.String,
})
type VcsHistoryModel = typeof VcsHistoryModel.Type

/** One mount value for every draw: a fresh one each render would observe again. `ReachEdge` reads ahead of the end. */
const reachEnd = ReachEdge({ edge: 'end' }).pipe(Mount.map(() => VcsHistoryMessage.ReachedEnd()))

const VcsHistoryDef = Html.component({ name: 'VcsHistory', model: VcsHistoryModel, message: VcsHistoryMessage, events: IslandEvents })

const rowRef = (commitId: string) => Html.ref(`VcsRow-${commitId}`, 'button')
const searchRef = Html.ref('VcsSearch', 'input')
const searchButtonRef = Html.ref('VcsSearchButton', 'button')
const visibleRevisions = (model: VcsHistoryModel) => (model.log?.revisions ?? []).filter(revision => matches(revision, model.query))
/** The confirm card's verb: focused when the card opens, so Enter confirms and Escape cancels. */
const confirmRef = Html.ref('VcsConfirmRewrite', 'button')

const escapeCancels = ({ key }: { readonly key: string }) => (key === 'Escape' ? VcsHistoryMessage.CancelledRewrite() : undefined)

/** DSH's inline confirm (r11-img8): what will happen in words, the revisions it takes along, then Cancel and the verb. */
const confirmCard = VcsHistoryDef.fragment((h, model: VcsHistoryModel, preview: RewritePreview) => {
  const ref = (named: RewritePreview['from']) => (named === null ? null : h.code.class(styles.cardRef).children(`${named.id} · ${named.description}`))
  return h.section
    .attr('role', 'group')
    .attr('aria-label', `Confirm: ${preview.summary}`)
    .attr('data-vcs-confirm-rewrite', preview.kind)
    .attr('data-tone', preview.tone)
    .class(styles.card)
    .on('keydown', escapeCancels)
    .children(
      h.p
        .class(styles.cardHead)
        .children(
          h.strong.class(styles.cardTitle).children(preview.title),
          !(preview.from === null || preview.onto === null) && h.span.class(styles.cardWord).children('from'),
          ref(preview.from),
          preview.onto !== null && h.span.class(styles.cardWord).children('onto'),
          ref(preview.onto),
        ),
      preview.revisions.length !== 0 &&
        h.ol
          .attr('aria-label', 'Revisions that move')
          .attr('data-vcs-moving', String(preview.revisions.length + preview.more))
          .class(styles.cardList)
          .children(
            ...preview.revisions.map(revision =>
              h.li
                .key(revision.id)
                .class(styles.cardItem)
                .children(
                  h.span.class(styles.cardItemText).children(revision.description),
                  h.code.class(classes(styles.cardItemId, idText)).children(revision.id),
                ),
            ),
            preview.more !== 0 && h.li.key('more').class(styles.cardWord).children(`and ${preview.more} more`),
          ),
      h.p.attr('role', 'status').class(styles.cardSummary).children(preview.summary),
      h.pre.class(styles.cardNote).children(preview.note),
      h.div.class(styles.cardActions).children(
        Button(h, { props: { type: 'button' }, onPress: VcsHistoryMessage.CancelledRewrite() })
          .attr('data-vcs-action', 'cancel-rewrite')
          .class(buttonClasses.secondarySm)
          .children('Cancel'),
        Button(h, { props: { type: 'button', disabled: model.rewriting }, onPress: VcsHistoryMessage.ConfirmedRewrite() })
          .ref(confirmRef)
          .attr('data-vcs-action', 'confirm-rewrite')
          .class(preview.tone === 'danger' ? buttonClasses.danger : buttonClasses.primarySm)
          .children(preview.verb),
      ),
    )
})

/** The card under this row, when the pending rewrite anchors here. */
const pendingCard = VcsHistoryDef.fragment((h, model: VcsHistoryModel, changeId: string) => {
  const pending = model.pending
  if (pending === null || RewriteConfirm.anchor(pending) !== changeId) return null
  const preview = RewriteConfirm.preview(model.log?.revisions ?? [], pending, model.log?.vcs ?? 'jj')
  return !(preview === null || typeof preview === 'string') && confirmCard(h, model, preview)
})

/** The revisions around one: what the panel reads when the revision it was opened on is not in the current view. */
const aroundRevset = (vcs: VcsKind, revision: string) => (vcs === 'jj' ? `ancestors(${revision}, 8) | descendants(${revision}, 8)` : revision)

const focusedOn = (revision: VcsRevision, focus: string) => revision.changeId.startsWith(focus) || revision.commitId.startsWith(focus)

/** A file's place in the tree view: its folder, and the name the row shows. */
const splitPath = (path: string) => {
  const shown = path.split(' => ').at(-1) ?? path
  const slash = shown.lastIndexOf('/')
  return { folder: slash === -1 ? '' : shown.slice(0, slash), name: shown.slice(slash + 1) }
}

const patchOf = (model: VcsHistoryModel, changeId: string, path: string) => model.patches.find(patch => patch.changeId === changeId && patch.path === path)

const openPatch = VcsHistoryDef.fragment((h, _model: VcsHistoryModel, patch: Patch, label: string) => {
  if (patch.problem !== null) return h.p.attr('role', 'alert').class(inlineError).children(patch.problem.message)
  if (patch.patch === null) return h.p.attr('aria-busy', 'true').class(settingsNote).children('Reading the patch…')
  return patchView(h, { patch: patch.patch, truncated: patch.truncated, label })
})

const fileRow = VcsHistoryDef.fragment((h, model: VcsHistoryModel, changeId: string, file: VcsFileChange) => {
  const where = splitPath(file.path)
  const open = patchOf(model, changeId, file.path)
  return h.li
    .key(file.path)
    .attr('data-vcs-file', file.path)
    .class(styles.fileItem)
    .children(
      h.button
        .attr('type', 'button')
        .attr('aria-expanded', String(open !== undefined))
        .attr('data-tip', file.path)
        .attr('data-tip-side', 'bottom')
        .class(styles.file)
        .on('click', () => VcsHistoryMessage.ToggledPatch({ path: file.path }))
        .children(
          h.span.attr('data-status', file.status).class(styles.fileStatus).children(statusLetter[file.status]),
          h.span.class(styles.fileName).children(where.name),
          !(model.tree || where.folder === '') && h.span.class(styles.fileFolder).children(where.folder),
          file.additions !== null &&
            h.span
              .attr('data-vcs-counts', `+${file.additions} -${file.deletions ?? 0}`)
              .class(styles.counts)
              .children(h.span.class(styles.added).children(`+${file.additions}`), ' ', h.span.class(styles.removed).children(`-${file.deletions ?? 0}`)),
        ),
      open !== undefined && openPatch(h, model, open, `Patch of ${file.path}`),
    )
})

/** The tree view: each folder once, then its files, in the order the revision lists them. */
const treeRows = VcsHistoryDef.fragment((h, model: VcsHistoryModel, changeId: string, files: ReadonlyArray<VcsFileChange>) => {
  const folders = [...new Set(files.map(file => splitPath(file.path).folder))].toSorted()
  return folders.flatMap(folder => [
    h.li
      .key(`folder:${folder}`)
      .attr('data-vcs-folder', folder)
      .class(styles.folder)
      .children(folder === '' ? '(root)' : `${folder}/`),
    ...files.filter(file => splitPath(file.path).folder === folder).map(file => fileRow(h, model, changeId, file)),
  ])
})

const detailView = VcsHistoryDef.fragment((h, model: VcsHistoryModel, revision: VcsRevision) => {
  const detail = model.detail?.changeId === revision.changeId ? model.detail : null
  const problem = model.detailProblem
  const whole = patchOf(model, revision.changeId, '')
  const files = detail?.files ?? []
  const totals = files.every(file => file.additions !== null)
    ? { additions: files.reduce((sum, file) => sum + (file.additions ?? 0), 0), deletions: files.reduce((sum, file) => sum + (file.deletions ?? 0), 0) }
    : null
  return h.div
    .attr('data-vcs-detail', revision.changeId)
    .attr('aria-busy', String(detail === null && problem === null))
    .class(styles.detail)
    .children(
      problem === null ? [] : h.p.attr('role', 'alert').class(inlineError).children(problem.message),
      detail === null
        ? h.p.class(settingsNote).children(problem === null ? 'Reading the revision…' : problem.hint)
        : [
            h.pre
              .attr('data-vcs-description', '')
              .class(styles.description)
              .children(detail.description === '' ? 'No description' : detail.description),
            h.p
              .class(styles.meta)
              .children(
                `${revision.author === '' ? 'no author' : revision.author} · Changed ${TextKit.age({ now: model.now, at: revision.timestamp, style: 'detail' })} · `,
                h.span.class(idText).children(revision.commitId.slice(0, 12)),
              ),
            h.div.class(styles.detailActions).children(
              Button(h, { props: { type: 'button' }, onPress: VcsHistoryMessage.ToggledPatch({ path: '' }) })
                .attr('data-vcs-action', 'full-diff')
                .attr('aria-pressed', String(whole !== undefined))
                .class(buttonClasses.secondarySm)
                .children('Full diff'),
            ),
            h.div.class(styles.filesHead).children(
              h.span.class(styles.filesTitle).children('Changed files'),
              h.span.attr('data-vcs-file-count', String(files.length)).class(styles.fileFolder).children(String(files.length)),
              h.span
                .attr('role', 'group')
                .attr('aria-label', 'File view')
                .class(styles.segmented)
                .children(
                  Button(h, { props: { type: 'button' }, onPress: model.tree ? VcsHistoryMessage.ToggledTree() : undefined })
                    .attr('data-vcs-files-view', 'flat')
                    .attr('aria-pressed', String(!model.tree))
                    .class(buttonClasses.ghostSm)
                    .children('Flat'),
                  Button(h, { props: { type: 'button' }, onPress: model.tree ? undefined : VcsHistoryMessage.ToggledTree() })
                    .attr('data-vcs-files-view', 'tree')
                    .attr('aria-pressed', String(model.tree))
                    .class(buttonClasses.ghostSm)
                    .children('Tree'),
                ),
              totals !== null &&
                h.span
                  .class(styles.counts)
                  .children(h.span.class(styles.added).children(`+${totals.additions}`), ' ', h.span.class(styles.removed).children(`-${totals.deletions}`)),
            ),
            files.length === 0
              ? h.p.attr('data-vcs-files', '0').class(settingsNote).children('No files changed')
              : h.ul
                  .attr('data-vcs-files', String(files.length))
                  .class(styles.files)
                  .children(...(model.tree ? treeRows(h, model, revision.changeId, files) : files.map(file => fileRow(h, model, revision.changeId, file)))),
            h.details
              .attr('data-vcs-patch-fold', '')
              .attr('open', whole === undefined ? undefined : '')
              .class(styles.fold)
              .children(
                h.summary
                  .class(styles.foldSummary)
                  .on('click', () => VcsHistoryMessage.ToggledPatch({ path: '' }), { preventDefault: true })
                  .children('Patch'),
                whole !== undefined && openPatch(h, model, whole, `Patch of ${revision.shortId}`),
              ),
          ],
    )
})

const rowView = VcsHistoryDef.fragment((h, model: VcsHistoryModel, revision: VcsRevision, tabbable: boolean) => {
  const movable = model.log?.vcs === 'jj' && !revision.immutable
  const selected = model.selected === revision.changeId
  return h.li
    .key(revision.commitId)
    .attr('data-vcs-revision', revision.changeId)
    .attr('data-drop-over', model.dropOver === revision.changeId ? 'true' : undefined)
    .attr('data-confirming', model.pending !== null && RewriteConfirm.anchor(model.pending) === revision.changeId ? 'true' : undefined)
    .class(styles.item)
    .dropTarget({ accepts: [dragTypes.bookmark, dragTypes.tag, dragTypes.revision], dropEffect: 'move' })
    .on('dragenter', () => VcsHistoryMessage.DragEntered({ changeId: revision.changeId }))
    .on('dragleave', () => VcsHistoryMessage.DragLeft({ changeId: revision.changeId }))
    .on('drop', ({ data }) => VcsHistoryMessage.Dropped({ changeId: revision.changeId, data }))
    .children(
      h.button
        .ref(rowRef(revision.commitId))
        .attr('type', 'button')
        .attr('tabindex', tabbable ? '0' : '-1')
        .attr('role', 'option')
        .attr('aria-selected', String(selected))
        .attr('data-empty', String(revision.empty))
        .attr('data-working-copy', String(revision.workingCopy))
        .attr('data-tip', revision.description === '' ? revision.shortId : `${revision.shortId} ${revision.description}`)
        .attr('data-vcs-picking', model.picking === null ? undefined : String(model.picking === revision.changeId))
        .class(styles.row)
        .on('focus', () => VcsHistoryMessage.FocusedRow({ commitId: revision.commitId }))
        .on(
          'keydown',
          ({ key }) =>
            key === 'ArrowUp' || key === 'ArrowDown'
              ? VcsHistoryMessage.MoveRowFocus({ commitId: revision.commitId, direction: key === 'ArrowUp' ? 'up' : 'down' })
              : undefined,
          { preventDefault: true },
        )
        .on('click', () => VcsHistoryMessage.ClickedRow({ changeId: revision.changeId }))
        // DSH's right-click menu, opened at the pointer.
        .on('contextmenu', ({ x, y }) => VcsHistoryMessage.OpenedRowMenu({ changeId: revision.changeId, x, y }), { preventDefault: true })
        // A mutable revision drags onto another row: its whole branch moves there (`vcs.rebase` branch).
        .draggable({ [dragTypes.revision]: revision.changeId }, { effectAllowed: movable ? 'move' : 'none' })
        .attr('draggable', movable ? 'true' : 'false')
        .children(
          // With the landed revisions left out, a lane into one would trail off into nothing: the lanes end at the last row.
          RevisionRow.graph(h, revision, { stubs: model.showLanded || model.revset.trim() !== '' }),
          h.span.class(styles.body).children(
            // Local bookmarks (git: branches) and tags drag onto another row on either tool.
            RevisionRow.badges(h, revision, { draggable: model.log !== null, noun: refNoun(model.log?.vcs ?? 'jj') }),
            RevisionRow.summary(h, revision),
            h.span
              .attr('data-age', '')
              .attr('data-tip', TextKit.timestamp({ at: revision.timestamp }))
              .class(styles.age)
              .children(TextKit.age({ now: model.now, at: revision.timestamp, style: 'row' })),
            RevisionRow.changeId(h, revision),
          ),
        ),
      model.draft?.changeId === revision.changeId && draftForm(h, model, model.draft),
      pendingCard(h, model, revision.changeId),
      selected ? detailView(h, model, revision) : [],
    )
})

/** jj's bookmark is git's branch: the word every label and tooltip uses for a ref. */
const refNoun = (vcs: VcsKind) => (vcs === 'git' ? 'branch' : 'bookmark')

/** Describe…, Set bookmark… (Set branch…) and Set tag… under their row: the text, Save and Cancel; Escape cancels. */
const draftForm = VcsHistoryDef.fragment((h, model: VcsHistoryModel, draft: NonNullable<VcsHistoryModel['draft']>) => {
  const describe = draft.kind === 'describe'
  const noun = draft.kind === 'tag' ? 'tag' : refNoun(model.log?.vcs ?? 'jj')
  const Noun = `${noun.slice(0, 1).toUpperCase()}${noun.slice(1)}`
  const typed = ({ value }: { readonly value: string }) => VcsHistoryMessage.TypedDraft({ text: value })
  const escape = ({ key }: { readonly key: string }) => (key === 'Escape' ? VcsHistoryMessage.CancelledDraft() : undefined)
  const field = describe
    ? h.textarea
        .attr('rows', '4')
        .attr('aria-label', 'Description')
        .attr('autofocus', '')
        .class(styles.textarea)
        .value(draft.text)
        .on('input', typed)
        .on('keydown', escape)
    : h.input
        .attr('type', 'text')
        .attr('aria-label', `${Noun} name`)
        .attr('placeholder', `${Noun} name`)
        .attr('autofocus', '')
        .class(styles.field)
        .value(draft.text)
        .on('input', typed)
        .on('keydown', escape)
  return h.form
    .attr('data-vcs-draft', draft.kind)
    .class(styles.draft)
    .on('submit', () => VcsHistoryMessage.SubmittedDraft())
    .children(
      field,
      h.span.class(styles.detailActions).children(
        Button(h, { props: { type: 'submit', disabled: model.rewriting } })
          .attr('data-vcs-action', 'save-draft')
          .class(buttonClasses.primarySm)
          .children(describe ? 'Save description' : `Set ${noun}`),
        Button(h, { props: { type: 'button' }, onPress: VcsHistoryMessage.CancelledDraft() })
          .attr('data-vcs-action', 'cancel-draft')
          .class(buttonClasses.secondarySm)
          .children('Cancel'),
      ),
    )
})

interface MenuEntry {
  readonly value: string
  readonly label: string
  readonly disabled: boolean
}

/**
 * DSH's row menu. On jj, a write an immutable revision cannot take stays listed, dimmed. On git, only what git can do
 * is listed (VS Code's Git Graph and GitHub Desktop offer branch, tag and revert on a commit): jj's rewrites are left
 * out, not dimmed, and the uncommitted row offers its diff only.
 */
const rowMenuEntries = (log: Log, revision: VcsRevision): ReadonlyArray<ReadonlyArray<MenuEntry>> => {
  const entry = (value: string, label: string, disabled = false): MenuEntry => ({ value, label, disabled })
  if (log.vcs === 'git') {
    if (revision.changeId === uncommittedId) return [[entry('full-diff', 'Show full diff')]]
    return [
      [entry('full-diff', 'Show full diff'), entry('focus', 'Focus history leading here')],
      [entry('bookmark', 'Set branch…'), entry('tag', 'Set tag…'), entry('revert', 'Revert onto HEAD')],
      [entry('copy', 'Copy commit ID')],
    ]
  }
  const mutable = !revision.immutable
  return [
    [entry('full-diff', 'Show full diff'), entry('focus', 'Focus history leading here')],
    [
      entry('describe', 'Describe…', !mutable),
      entry('edit', 'Edit this change', !mutable),
      entry('new', 'New change here'),
      entry('duplicate', 'Duplicate'),
      entry('revert', 'Revert onto @'),
      entry('rebase', 'Rebase branch onto…', !mutable),
      entry('bookmark', 'Set bookmark…'),
      entry('tag', 'Set tag…'),
    ],
    [entry('copy', 'Copy revision ID'), entry('abandon', 'Abandon…', !mutable)],
  ]
}

/** The row menu's entries as data: what a right click on a revision offers, per tool. */
export class VcsRowMenu {
  static readonly entries = rowMenuEntries
}

const rowMenu = VcsHistoryDef.fragment((h, model: VcsHistoryModel) => {
  const open = model.rowMenu
  const log = model.log
  const revision = open === null ? undefined : log?.revisions.find(each => each.changeId === open.changeId)
  const groups = log === null || revision === undefined ? [] : rowMenuEntries(log, revision)
  return Menu(h, {
    key: 'vcs-row-menu',
    props: {
      open: groups.length > 0,
      items: groups.flat().map(entry => ({ value: entry.value, label: entry.label, disabled: entry.disabled })),
      anchor: { x: open?.x ?? 0, y: open?.y ?? 0, width: 0, height: 0 },
      side: 'bottom',
      align: 'start',
    },
    onEmit: {
      Picked: ({ value }) => VcsHistoryMessage.PickedRowAction({ action: value }),
      Highlighted: () => undefined,
      RequestedQuery: () => undefined,
      Settled: () => undefined,
      RequestedOpen: () => undefined,
      RequestedClose: () => VcsHistoryMessage.ClosedRowMenu(),
    },
    view: menu =>
      menu.positioner(h.div.class(headerChip.positioner)).children(
        menu
          .popup(h.div.class(headerChip.popup))
          .attr('data-vcs-row-menu', revision?.changeId ?? '')
          .attr('aria-label', revision === undefined ? 'Revision actions' : `Actions for ${revision.shortId}`)
          .children(
            ...groups.flatMap((group, index) => [
              index === 0 ? null : h.div.class(headerChip.separator),
              ...group.map(entry =>
                menu
                  .item({ element: h.div, value: entry.value })
                  .class(headerChip.entry, styles.menuEntry)
                  .attr('data-vcs-menu-item', entry.value)
                  .attr('aria-disabled', entry.disabled ? 'true' : undefined)
                  .children(entry.label),
              ),
            ]),
          ),
      ),
  })
})

const writeLabel = { fetch: 'Fetch', push: 'Push', undo: 'Undo' } satisfies Record<Write, string>
const writesFor = (vcs: VcsKind | undefined): ReadonlyArray<Write> => (vcs === 'git' ? ['fetch', 'push'] : ['fetch', 'push', 'undo'])
const isWrite = Schema.is(Write)

/**
 * ⋯: on every width the empty revisions' setting, a checked entry (owner round 8: hidden by default, the current one
 * kept); on a phone also the writes and Show landed, which the toolbar shows on a wider pane.
 */
const emptyToggleValue = 'empty'
const landedToggleValue = 'landed'

interface ActionItem {
  readonly value: string
  readonly label: string
  readonly disabled: boolean
  /** Only on a phone: the toolbar shows it on a wider pane. */
  readonly phone: boolean
  /** A setting's state, drawn as a check; `null` for an action. */
  readonly checked: boolean | null
}

const actionsMenu = VcsHistoryDef.fragment((h, model: VcsHistoryModel) => {
  const writes = writesFor(model.log?.vcs)
  const disabled = model.writing !== null || model.log === null
  const hidden = landedHiddenLabel(model)
  const landedLabel = model.showLanded ? 'Hide landed revisions' : `Show landed revisions${hidden === '' ? '' : ` (${hidden} hidden)`}`
  const items: ReadonlyArray<ActionItem> = [
    ...writes.map(value => ({ value, label: writeLabel[value], disabled, phone: true, checked: null })),
    { value: landedToggleValue, label: landedLabel, disabled: model.revset.trim() !== '', phone: true, checked: null },
    { value: emptyToggleValue, label: 'Hide empty revisions', disabled: false, phone: false, checked: model.hideEmpty },
  ]
  return Menu(h, {
    key: 'vcs-actions',
    props: { open: model.actionsOpen, items, side: 'bottom', align: 'end' },
    onEmit: {
      Picked: ({ value }) => {
        if (isWrite(value)) return VcsHistoryMessage.ClickedWrite({ write: value })
        if (value === emptyToggleValue) return VcsHistoryMessage.ToggledEmpty()
        return value === landedToggleValue ? VcsHistoryMessage.ToggledLanded() : undefined
      },
      Highlighted: () => undefined,
      RequestedQuery: () => undefined,
      Settled: () => undefined,
      RequestedOpen: () => VcsHistoryMessage.ToggledActions({ open: true }),
      RequestedClose: () => VcsHistoryMessage.ToggledActions({ open: false }),
    },
    view: menu =>
      h.span.class(styles.actionOverflow).children(
        menu
          .trigger({ element: h.button })
          .attr('type', 'button')
          .attr('data-vcs-action', 'more')
          .attr('aria-label', 'More repository actions')
          .attr('data-tip', 'More')
          .attr('data-tip-side', 'bottom')
          .class(styles.square)
          .children(h.span.attr('aria-hidden', 'true').children('⋯')),
        menu.positioner(h.div.class(headerChip.positioner)).children(
          menu
            .popup(h.div.class(headerChip.popup))
            .attr('aria-label', 'Repository actions')
            .children(
              ...items.map(item => {
                const entry = `${headerChip.entry} ${styles.menuEntry} ${item.phone ? styles.phoneEntry : ''}`
                if (item.checked === null)
                  return menu.item({ element: h.div, value: item.value }).attr('data-vcs-menu-action', item.value).class(entry).children(item.label)
                const indicator = menu.checkboxItemIndicator({ element: h.span.class(styles.check), value: item.value })
                return menu
                  .checkboxItem({ element: h.div, value: item.value, checked: item.checked })
                  .attr('data-vcs-menu-action', item.value)
                  .class(entry)
                  .children(
                    h.span.class(styles.checkLabel).children(item.label),
                    indicator === undefined ? h.span.class(styles.check) : indicator.children('✓'),
                  )
              }),
            ),
        ),
      ),
  })
})

/** The landed toggle's tooltip: what pressing it does now, or why a Filter revset leaves it off. */
const landedTip = (model: VcsHistoryModel): string => {
  if (model.revset.trim() !== '') return 'A Filter revset names the view: clear it to hide the landed revisions again'
  return model.showLanded ? 'Hide the revisions main already holds' : 'Show the revisions main already holds'
}

/** The phone header's count of the landed revisions left out; pressing it shows them. Nothing when none are. */
const landedChip = VcsHistoryDef.fragment((h, model: VcsHistoryModel) => {
  const hidden = landedHiddenLabel(model)
  if (hidden === '') return null
  return Button(h, { props: { type: 'button' }, onPress: VcsHistoryMessage.ToggledLanded() })
    .attr('data-vcs-action', 'landed-count')
    .attr('aria-label', `${hidden} landed revisions hidden: show them`)
    .attr('data-tip', 'Show the revisions main already holds')
    .attr('data-tip-side', 'bottom')
    .class(styles.landedChip)
    .children(`${hidden} hidden`)
})

/** Under the last row while the landed revisions are left out: how many, and the way back to them. */
const landedRow = VcsHistoryDef.fragment((h, model: VcsHistoryModel) => {
  const hidden = landedHiddenLabel(model)
  if (hidden === '') return null
  return h.li
    .key('landed-hidden')
    .attr('data-vcs-landed-hidden', hidden)
    .class(styles.landedRow)
    .children(
      h.span.children(`${hidden} landed hidden ·`),
      Button(h, { props: { type: 'button' }, onPress: VcsHistoryMessage.ToggledLanded() })
        .attr('data-vcs-action', 'show-landed')
        .attr('aria-label', 'Show landed revisions')
        .class(buttonClasses.ghostSm)
        .children('Show'),
    )
})

/** What the tool badge says on hover: the system, and which checkout of the repository the graph reads. */
const checkoutTip = (log: Log): string => {
  const system = log.vcs === 'git' ? 'git' : 'Jujutsu'
  if (log.checkout.kind === 'root') return `A ${system} repository`
  const what = log.checkout.kind === 'workspace' ? 'workspace' : 'worktree'
  return `${system} ${what} ${log.checkout.name} of ${log.checkout.repository}`
}

const toolbar = VcsHistoryDef.fragment((h, model: VcsHistoryModel) => {
  const log = model.log
  const root = log?.root ?? ''
  const checkout = log?.checkout
  // The repository's name, and the workspace or worktree the folder is when it is not the repository's own.
  const rootLabel =
    checkout === undefined || checkout.kind === 'root'
      ? (root.split('/').at(-1) ?? root)
      : `${checkout.repository.split('/').at(-1) ?? checkout.repository} · ${checkout.name}`
  // Unpicked, the trigger names the thread's repository; the first entry clears a pick (VS Code's "follow" toggles).
  const picked = model.root
  const follow = model.ownThread === '' ? 'Focused thread' : 'This thread'
  const pickedLabel = (pick: string) =>
    pick === root ? rootLabel : (model.roots.find(option => option.root === pick)?.label ?? pick.split('/').at(-1) ?? pick)
  const options = [
    {
      value: followValue,
      label: picked === null && root !== '' ? `${onServerProject(model) ? 'Server project' : follow} · ${rootLabel}` : `Follow ${follow.toLowerCase()}`,
    },
    ...(picked === null ? [] : [{ value: picked, label: pickedLabel(picked) }]),
    ...model.roots.filter(option => option.root !== picked).map(option => ({ value: option.root, label: option.label })),
  ]
  const busy = model.writing !== null || log === null
  const writeButton = (write: Write) =>
    Button(h, { props: { type: 'button', disabled: busy }, onPress: VcsHistoryMessage.ClickedWrite({ write }) })
      .attr('data-vcs-action', write)
      .attr('data-tip', writeLabel[write])
      .attr('data-tip-side', 'bottom')
      .attr('aria-busy', String(model.writing === write))
      .class(buttonClasses.ghostSm, styles.writeAction)
      .children(writeLabel[write])
  return h.div.class(styles.toolbar).children(
    h.div.class(styles.scope).children(
      h.span
        .class(styles.picker)
        .attr('data-vcs-source', picked !== null ? 'pick' : onServerProject(model) ? 'server-project' : 'thread')
        .children(
          SelectField(h, {
            key: 'root',
            props: {
              id: 'vcs-history-root',
              label: 'Repository',
              value: picked ?? followValue,
              wide: true,
              disabled: options.length < 2,
              placeholder: model.loading ? 'Reading…' : 'No repository',
              options,
            },
            onEmit: ({ value }) => VcsHistoryMessage.PickedRoot({ root: value }),
          }),
        ),
      log !== null &&
        h.span
          .attr('data-vcs-kind', log.vcs)
          .attr('data-vcs-checkout', log.checkout.kind)
          .attr('data-tip', checkoutTip(log))
          .attr('data-tip-side', 'bottom')
          .class(styles.kind, styles.wideOnly)
          .children(log.vcs),
    ),
    h.div.class(styles.actions).children(
      ...writesFor(log?.vcs).map(writeButton),
      Button(h, { props: { type: 'button', disabled: model.loading }, onPress: VcsHistoryMessage.ClickedRefresh() })
        .attr('data-vcs-action', 'refresh')
        .attr('aria-label', 'Refresh')
        .attr('data-tip', 'Refresh')
        .attr('data-tip-side', 'bottom')
        .attr('aria-busy', String(model.loading))
        .class(styles.square)
        .children(h.span.class(glyphs.refresh).attr('aria-hidden', 'true')),
      Button(h, { props: { type: 'button', disabled: model.revset.trim() !== '' }, onPress: VcsHistoryMessage.ToggledLanded() })
        .attr('data-vcs-action', 'landed')
        .attr('aria-pressed', String(model.showLanded))
        .attr('aria-label', model.showLanded ? 'Hide landed revisions' : 'Show landed revisions')
        .attr('data-tip', landedTip(model))
        .attr('data-tip-side', 'bottom')
        .class(styles.landed, styles.wideOnly)
        .children(model.showLanded ? 'Hide landed' : 'Show landed'),
      landedChip(h, model),
      actionsMenu(h, model),
    ),
  )
})

/**
 * The landmarks as one quiet target picker (owner round 13: four chips and a dead Compare read as noise): the locate
 * glyph and the landmark the selection is on, else Current, opening a menu of Current, the remote trunk, the trunk and
 * Default; one the view does not hold is listed, dimmed.
 */
const targetPicker = VcsHistoryDef.fragment((h, model: VcsHistoryModel) => {
  const landmarks = model.log?.landmarks ?? []
  // Two landmarks on one revision (main and main@origin) name the one picked, else the first.
  const onSelected = landmarks.filter(landmark => landmark.changeId !== null && landmark.changeId === model.selected)
  const on = onSelected.find(landmark => landmark.id === model.target) ?? onSelected[0]
  return Menu(h, {
    key: 'vcs-target',
    props: {
      open: model.targetOpen,
      items: landmarks.map(landmark => ({ value: landmark.id, label: landmark.label, disabled: landmark.changeId === null })),
      side: 'bottom',
      align: 'start',
    },
    onEmit: {
      Picked: ({ value }) => VcsHistoryMessage.PickedLandmark({ id: value }),
      Highlighted: () => undefined,
      RequestedQuery: () => undefined,
      Settled: () => undefined,
      RequestedOpen: () => VcsHistoryMessage.ToggledTarget({ open: true }),
      RequestedClose: () => VcsHistoryMessage.ToggledTarget({ open: false }),
    },
    view: menu =>
      h.span.children(
        menu
          .trigger({ element: h.button })
          .attr('type', 'button')
          .attr('data-vcs-target', on?.id ?? '')
          .attr('aria-label', `Go to a landmark: ${on?.label ?? 'Current'}`)
          .attr('data-tip', 'Go to Current, the trunk or Default')
          .attr('data-tip-side', 'bottom')
          .attr('disabled', landmarks.length === 0 ? '' : undefined)
          .class(buttonClasses.ghostSm, styles.target)
          .children(
            h.span.class(glyphs.locate).attr('aria-hidden', 'true'),
            h.span.class(truncate).children(on?.label ?? 'Current'),
            h.span.class(styles.chevron).attr('aria-hidden', 'true').children('▾'),
          ),
        menu.positioner(h.div.class(headerChip.positioner)).children(
          menu
            .popup(h.div.class(headerChip.popup))
            .attr('aria-label', 'Landmarks')
            .children(
              ...landmarks.map(landmark =>
                menu
                  .item({ element: h.div, value: landmark.id })
                  .class(headerChip.entry, styles.menuEntry)
                  .attr('data-vcs-landmark', landmark.id)
                  .attr('aria-disabled', landmark.changeId === null ? 'true' : undefined)
                  .attr('data-tip', landmark.changeId === null ? `${landmark.label} is not in this view` : undefined)
                  .children(landmark.label),
              ),
            ),
        ),
      ),
  })
})

const chipsRow = VcsHistoryDef.fragment((h, model: VcsHistoryModel) =>
  h.div
    .attr('role', 'toolbar')
    .attr('aria-label', 'Landmarks')
    .class(styles.chips)
    .children(
      targetPicker(h, model),
      h.span.class(styles.chipsEnd).children(
        Button(h, { props: { type: 'button' }, onPress: VcsHistoryMessage.ToggledFilter() })
          .attr('data-vcs-action', 'filter')
          .attr('aria-pressed', String(model.filtering))
          .attr('data-tip', 'Filter by revset')
          .attr('data-tip-side', 'bottom')
          .class(buttonClasses.ghostSm)
          .children(h.span.class(glyphs.filter).attr('aria-hidden', 'true'), 'Filter'),
        Button(h, { props: { type: 'button' }, onPress: VcsHistoryMessage.ToggledSearch() })
          .ref(searchButtonRef)
          .attr('data-vcs-action', 'search')
          .attr('aria-pressed', String(model.searching))
          .attr('aria-label', 'Search')
          .attr('data-tip', 'Search descriptions, ids and bookmarks')
          .attr('data-tip-side', 'bottom')
          .class(buttonClasses.iconSm)
          .children(h.span.class(glyphs.search).attr('aria-hidden', 'true')),
      ),
    ),
)

const fields = VcsHistoryDef.fragment((h, model: VcsHistoryModel) => [
  model.filtering
    ? h.form
        .class(styles.fieldRow)
        .on('submit', () => VcsHistoryMessage.AppliedRevset())
        .children(
          h.input
            .attr('id', 'vcs-history-revset')
            .attr('type', 'text')
            .attr('aria-label', model.log?.vcs === 'git' ? 'Revisions' : 'Revset')
            .attr('placeholder', model.log?.revset ?? '')
            .class(styles.field)
            .value(model.revset)
            .on('input', ({ value }) => VcsHistoryMessage.TypedRevset({ revset: value })),
          Button(h, { props: { type: 'submit' } })
            .class(buttonClasses.secondarySm)
            .children('Apply'),
        )
    : null,
  model.searching
    ? h.div.class(styles.fieldRow).children(
        h.input
          .ref(searchRef)
          .attr('id', 'vcs-history-search')
          .attr('type', 'search')
          .attr('aria-label', 'Search revisions')
          .attr('placeholder', 'Search descriptions, ids, bookmarks')
          .class(styles.field)
          .value(model.query)
          .on('input', ({ value }) => VcsHistoryMessage.TypedSearch({ query: value }))
          .on('keydown', ({ key }) => (key === 'Escape' ? VcsHistoryMessage.ToggledSearch() : undefined), { preventDefault: true }),
      )
    : null,
])

/** Git's uncommitted changes: the top row `vcs.log` lists when the working tree is dirty. */
const uncommittedId = '@'

type Step = Component.Step<VcsHistoryModel, typeof VcsHistoryMessage.Type, IslandEvents, any, any>

/** The repository the panel reads: its pick, else its own thread's, else the focused thread's; null for none. */
const targetOf = (model: VcsHistoryModel): { readonly root: string; readonly thread: string } | null => {
  if (model.root !== null) return { root: model.root, thread: '' }
  const thread = model.ownThread === '' ? model.followed : model.ownThread
  if (thread !== '') return { root: '', thread }
  return model.serverProject === null ? null : { root: model.serverProject, thread: '' }
}

/** Following, with no thread to follow: the panel reads the server's own project. */
const onServerProject = (model: VcsHistoryModel) => model.root === null && model.ownThread === '' && model.followed === '' && model.serverProject !== null

/** Reads the log the Model names (its repository, revset, empties and page size); with no repository, shows none. */
const reading = (step: Step): Step => {
  const model = step.model
  const target = targetOf(model)
  if (target === null) return step.evolve({ loading: false, log: null, problem: null, selected: null, detail: null })
  return step.evolve({ loading: true }).run(
    LoadLog.make({
      root: target.root,
      thread: target.thread,
      revset: model.revset,
      hideEmpty: model.hideEmpty,
      hideLanded: !model.showLanded,
      limit: model.limit,
    }),
  )
}

/** Another repository: the selection, the notice and the page size were the previous one's. */
const moved = { selected: null, detail: null, detailProblem: null, patches: [], notice: '', limit: pageSize }

/**
 * What a drop on a row means (DSH's drag and drop): a local bookmark or a tag moves there, a revision moves there with
 * its whole branch (`jj rebase -b`, as Rebase branch onto… does). A drop that changes nothing (onto itself, a bookmark already there) does nothing.
 */
const droppedChange = (log: Log, onto: string, data: Readonly<Record<string, string>>): Rewrite | null => {
  const target = log.revisions.find(revision => revision.changeId === onto)
  // Git's uncommitted changes have no commit for a ref to point at.
  if (target === undefined || (log.vcs === 'git' && onto === uncommittedId)) return null
  const bookmark = data[dragTypes.bookmark] ?? ''
  if (bookmark !== '')
    return target.bookmarks.some(ref => ref.remote === null && ref.name === bookmark) ? null : { _tag: 'Bookmark', name: bookmark, revision: onto }
  const tag = data[dragTypes.tag] ?? ''
  if (tag !== '') return target.tags.includes(tag) ? null : { _tag: 'Tag', name: tag, revision: onto }
  const moved = data[dragTypes.revision] ?? ''
  return moved === '' || moved === onto ? null : { _tag: 'Rebase', revision: moved, onto, what: 'branch' }
}

/** Runs one rewrite, once at a time: a second pick while jj works waits for its answer. */
const rewrite = (step: Step, root: string, change: Rewrite): Step =>
  step.model.rewriting ? step : step.evolve({ rewriting: true, notice: '', problem: null }).run(RunRewrite.make({ root, rewrite: change }))

/**
 * A rewrite that moves history waits under its row as DSH's inline confirm, its verb focused so Enter confirms and
 * Escape cancels; one that moves nothing runs at once; one that would do nothing useful says why instead.
 */
const ask = (step: Step, root: string, change: Rewrite): Step => {
  const preview = RewriteConfirm.preview(step.model.log?.revisions ?? [], change, step.model.log?.vcs ?? 'jj')
  if (typeof preview === 'string') return step.evolve({ notice: preview, pending: null })
  if (preview === null) return rewrite(step, root, change)
  return step.evolve({ pending: change, notice: '', problem: null }).run(HtmlCommand.focus(confirmRef, () => VcsHistoryMessage.Focused()))
}

/** What a pick in the row menu does: a read, a form under the row, a pick of the destination, or a write. */
const rowAction = (step: Step, root: string, revision: VcsRevision, action: string): Step => {
  const changeId = revision.changeId
  switch (action) {
    case 'full-diff':
      return step
        .evolve({ selected: changeId, detail: null, detailProblem: null, patches: [{ changeId, path: '', patch: null, truncated: false, problem: null }] })
        .run(ShowRevision.make({ root, changeId }), ReadPatch.make({ root, changeId, path: '' }))
    case 'focus': {
      // jj's ancestors revset; git lists a commit's ancestors when named alone.
      const revset = step.model.log?.vcs === 'git' ? changeId : `::${changeId}`
      return reading(step.evolve({ revset, filtering: true }))
    }
    case 'describe': {
      const whole = step.model.detail?.changeId === changeId ? step.model.detail.description : revision.description
      return step.evolve({ draft: { kind: 'describe', changeId, text: whole } })
    }
    case 'bookmark':
      return step.evolve({ draft: { kind: 'bookmark', changeId, text: '' } })
    case 'tag':
      return step.evolve({ draft: { kind: 'tag', changeId, text: '' } })
    case 'rebase':
      return step.evolve({ picking: changeId, notice: '' })
    case 'copy':
      return step.run(CopyId.make({ id: changeId }))
    case 'abandon':
      return ask(step, root, { _tag: 'Abandon', revision: changeId })
    case 'edit':
      return rewrite(step, root, { _tag: 'Edit', revision: changeId })
    case 'new':
      return rewrite(step, root, { _tag: 'New', revision: changeId })
    case 'duplicate':
      return rewrite(step, root, { _tag: 'Duplicate', revision: changeId })
    case 'revert':
      return rewrite(step, root, { _tag: 'Revert', revision: changeId })
    default:
      return step
  }
}

/**
 * Selects the revision the panel was opened on, reads it and scrolls to it. One the current view leaves out reads the
 * revisions around it instead (the Filter shows that revset); a revision that view still lacks says so.
 */
const focusOn = (step: Step, focus: string): Step => {
  const model = step.model
  const log = model.log
  if (log === null) return step
  const found = log.revisions.find(revision => focusedOn(revision, focus))
  if (found !== undefined)
    return step.evolve({ focus: '', selected: found.changeId, detail: null, detailProblem: null, query: '' }).run(
      ...(model.query === '' ? [] : [vcsUrl.save({ q: '' })]),
      ShowRevision.make({ root: log.root, changeId: found.changeId }),
      HtmlCommand.scrollIntoView(rowRef(found.commitId), () => VcsHistoryMessage.Scrolled(), { block: 'center' }),
    )
  const around = aroundRevset(log.vcs, focus)
  if (model.revset === around) return step.evolve({ focus: '', notice: `Revision ${focus} is not in this repository` })
  return reading(step.evolve({ revset: around, filtering: true }))
}

export const VcsHistoryNoDeps = VcsHistoryDef.make({
  init: $ =>
    $.set({
      root: null,
      ownThread: '',
      followed: '',
      serverProject: null,
      opened: false,
      log: null,
      now: 0,
      roots: [],
      loading: true,
      problem: null,
      selected: null,
      cursor: '',
      detail: null,
      detailProblem: null,
      searching: false,
      query: '',
      filtering: false,
      revset: '',
      confirmingPush: false,
      writing: null,
      notice: '',
      focus: '',
      hideEmpty: true,
      showLanded: false,
      limit: pageSize,
      patches: [],
      tree: false,
      rowMenu: null,
      draft: null,
      picking: null,
      rewriting: false,
      pending: null,
      dropOver: null,
      targetOpen: false,
      actionsOpen: false,
      target: '',
    }).run(ReadOpening.make(), LoadRoots.make()),
  update: {
    Loaded: ($, { log, now }) => {
      const selected = log.revisions.some(revision => revision.changeId === $.model.selected) ? $.model.selected : null
      // The tab keeps the kind's own title (VCS graph): the header's badge names the tool. A layout saved while this panel
      // named its tab "Jujutsu" (before owner round 12) still holds that title: the first read hands the kind's back.
      const evolved = $.evolve({ log, now, loading: false, problem: null, selected, detail: selected === null ? null : $.model.detail })
      const next = $.model.log === null ? evolved.emit(IslandEvents.TitleChanged({ title: '' })) : evolved
      return $.model.focus === '' ? next : focusOn(next, $.model.focus)
    },
    Opened: ($, { revision, thread, pick, query, landed, focused }) =>
      reading(
        $.evolve({
          opened: true,
          focus: revision,
          ownThread: thread,
          root: pick === '' ? null : pick,
          followed: focused,
          query,
          searching: query !== '',
          showLanded: landed === 'show',
        }),
      ),
    FollowedThread: ($, { threadId }) => {
      if (threadId === $.model.followed) return $.evolve({})
      const next = $.evolve({ followed: threadId })
      // A pick or the panel's own thread holds it: only a panel that follows reads the newly focused thread.
      if (!$.model.opened || $.model.root !== null || $.model.ownThread !== '') return next
      return reading(next.evolve(moved))
    },
    LoadFailed: ($, { problem }) => $.evolve({ loading: false, problem }),
    RootsLoaded: ($, { roots, serverProject }) => {
      const next = $.evolve({ roots, serverProject })
      // The server's project is the last fallback: it changes what the panel reads only when nothing else named one.
      return $.model.opened && targetOf($.model) === null && serverProject !== null ? reading(next) : next
    },
    ClickedRefresh: $ => reading($.evolve({})),
    PickedRoot: ($, { root }) => {
      const picked = root === followValue ? null : root
      if (picked === $.model.root) return $.evolve({})
      // A history entry, so Back returns to the last pick.
      return reading($.evolve({ ...moved, root: picked }).run(vcsUrl.save({ root: picked ?? '' }, 'push')))
    },
    PickedByUrl: ($, { root, q, landed }) => {
      const picked = root === '' ? null : root
      const showLanded = landed === 'show'
      const landedChanged = showLanded !== $.model.showLanded
      const searched = $.evolve({ query: q, searching: q !== '' || $.model.searching, showLanded })
      if (!$.model.opened) return searched
      if (picked !== $.model.root) return reading(searched.evolve({ ...moved, root: picked }))
      return landedChanged ? reading(searched) : searched
    },
    ClickedRow: ($, { changeId }) => {
      const root = $.model.log?.root
      const picking = $.model.picking
      if (picking !== null && root !== undefined)
        return picking === changeId
          ? $.evolve({ picking: null, notice: 'A branch cannot be rebased onto itself: pick another revision.' })
          : ask($.evolve({ picking: null }), root, { _tag: 'Rebase', revision: picking, onto: changeId, what: 'branch' })
      if ($.model.selected === changeId || root === undefined) return $.evolve({ selected: null, detail: null, detailProblem: null, patches: [] })
      return $.evolve({ selected: changeId, detail: null, detailProblem: null, patches: [] }).run(ShowRevision.make({ root, changeId }))
    },
    FocusedRow: ($, { commitId }) => $.evolve({ cursor: commitId }),
    MoveRowFocus: ($, { commitId, direction }) => {
      const revisions = visibleRevisions($.model)
      const index = revisions.findIndex(revision => revision.commitId === commitId)
      const next = index === -1 ? undefined : revisions[index + (direction === 'up' ? -1 : 1)]
      return next === undefined ? $.evolve({}) : $.run(HtmlCommand.focus(rowRef(next.commitId), () => VcsHistoryMessage.Focused()))
    },
    ToggledTarget: ($, { open }) => $.evolve({ targetOpen: open }),
    ToggledActions: ($, { open }) => $.evolve({ actionsOpen: open }),
    PickedLandmark: ($, { id }) => {
      const root = $.model.log?.root
      const changeId = $.model.log?.landmarks.find(landmark => landmark.id === id)?.changeId ?? null
      const revision = $.model.log?.revisions.find(row => row.changeId === changeId)
      if (root === undefined || changeId === null || revision === undefined) return $.evolve({ targetOpen: false })
      return $.evolve({ targetOpen: false, target: id, selected: changeId, cursor: revision.commitId, detail: null, detailProblem: null, query: '' }).run(
        ...($.model.query === '' ? [] : [vcsUrl.save({ q: '' })]),
        ShowRevision.make({ root, changeId }),
        HtmlCommand.scrollIntoView(rowRef(revision.commitId), () => VcsHistoryMessage.Scrolled(), { block: 'nearest' }),
      )
    },
    Shown: ($, { detail }) => ($.model.selected === detail.changeId ? $.evolve({ detail, detailProblem: null }) : $.evolve({})),
    ShowFailed: ($, { changeId, problem }) => ($.model.selected === changeId ? $.evolve({ detailProblem: problem }) : $.evolve({})),
    Scrolled: $ => $.evolve({}),
    ClickedWrite: ($, { write }) => {
      const root = $.model.log?.root
      if (root === undefined || $.model.writing !== null) return $.evolve({ actionsOpen: false })
      // Push reaches everyone with access to the remote: it asks once before anything leaves the machine.
      if (write === 'push' && !$.model.confirmingPush) return $.evolve({ actionsOpen: false, confirmingPush: true, notice: '' })
      return $.evolve({ actionsOpen: false, writing: write, confirmingPush: false, notice: '', problem: null }).run(RunWrite.make({ write, root }))
    },
    CancelledPush: $ => $.evolve({ confirmingPush: false }),
    Wrote: ($, { write, output }) => reading($.evolve({ writing: null, notice: output === '' ? `${writeLabel[write]} done` : output })),
    WriteFailed: ($, { problem }) => $.evolve({ writing: null, problem }),
    ToggledSearch: $ =>
      $.evolve({ searching: !$.model.searching, query: '' }).run(
        vcsUrl.save({ q: '' }),
        $.model.searching
          ? HtmlCommand.focus(searchButtonRef, () => VcsHistoryMessage.Focused())
          : HtmlCommand.focus(searchRef, () => VcsHistoryMessage.Focused()),
      ),
    TypedSearch: ($, { query }) => $.evolve({ query }).run(vcsUrl.save({ q: query })),
    ClearedSearch: $ =>
      $.evolve({ query: '' }).run(
        vcsUrl.save({ q: '' }),
        HtmlCommand.focus(searchRef, () => VcsHistoryMessage.Focused()),
      ),
    ToggledFilter: $ => $.evolve({ filtering: !$.model.filtering }),
    TypedRevset: ($, { revset }) => $.evolve({ revset }),
    ToggledPatch: ($, { path }) => {
      const root = $.model.log?.root
      const changeId = $.model.selected
      if (root === undefined || changeId === null) return $.evolve({})
      const open = $.model.patches.some(patch => patch.changeId === changeId && patch.path === path)
      if (open) return $.evolve({ patches: $.model.patches.filter(patch => !(patch.changeId === changeId && patch.path === path)) })
      return $.evolve({ patches: [...$.model.patches, { changeId, path, patch: null, truncated: false, problem: null }] }).run(
        ReadPatch.make({ root, changeId, path }),
      )
    },
    Patched: ($, { changeId, path, patch, truncated }) =>
      $.evolve({ patches: $.model.patches.map(open => (open.changeId === changeId && open.path === path ? { ...open, patch, truncated } : open)) }),
    PatchFailed: ($, { changeId, path, problem }) =>
      $.evolve({ patches: $.model.patches.map(open => (open.changeId === changeId && open.path === path ? { ...open, problem } : open)) }),
    ToggledTree: $ => $.evolve({ tree: !$.model.tree }),
    OpenedRowMenu: ($, { changeId, x, y }) => $.evolve({ rowMenu: { changeId, x, y } }),
    ClosedRowMenu: $ => $.evolve({ rowMenu: null }),
    PickedRowAction: ($, { action }) => {
      const changeId = $.model.rowMenu?.changeId
      const log = $.model.log
      const closed = $.evolve({ rowMenu: null })
      const revision = log?.revisions.find(each => each.changeId === changeId)
      if (log === null || revision === undefined) return closed
      return rowAction(closed, log.root, revision, action)
    },
    TypedDraft: ($, { text }) => ($.model.draft === null ? $.evolve({}) : $.evolve({ draft: { ...$.model.draft, text } })),
    CancelledDraft: $ => $.evolve({ draft: null }),
    SubmittedDraft: $ => {
      const draft = $.model.draft
      const root = $.model.log?.root
      if (draft === null || root === undefined) return $.evolve({})
      const name = draft.text.trim()
      const noun = draft.kind === 'tag' ? 'tag' : refNoun($.model.log?.vcs ?? 'jj')
      if (draft.kind !== 'describe' && name === '') return $.evolve({ notice: `Name the ${noun} first.` })
      const step = $.evolve({ draft: null })
      if (draft.kind === 'describe') return rewrite(step, root, { _tag: 'Describe', revision: draft.changeId, message: draft.text })
      return ask(step, root, draft.kind === 'tag' ? { _tag: 'Tag', name, revision: draft.changeId } : { _tag: 'Bookmark', name, revision: draft.changeId })
    },
    CancelledPick: $ => $.evolve({ picking: null }),
    DragEntered: ($, { changeId }) => $.evolve({ dropOver: changeId }),
    DragLeft: ($, { changeId }) => ($.model.dropOver === changeId ? $.evolve({ dropOver: null }) : $.evolve({})),
    Dropped: ($, { changeId, data }) => {
      const log = $.model.log
      const step = $.evolve({ dropOver: null })
      if (log === null) return step
      const change = droppedChange(log, changeId, data)
      return change === null ? step : ask(step, log.root, change)
    },
    ConfirmedRewrite: $ => {
      const pending = $.model.pending
      const root = $.model.log?.root
      if (pending === null || root === undefined) return $.evolve({})
      return rewrite($.evolve({ pending: null }), root, pending)
    },
    CancelledRewrite: $ => $.evolve({ pending: null }),
    Focused: $ => $.evolve({}),
    Rewrote: ($, { output }) => reading($.evolve({ rewriting: false, notice: output === '' ? 'Done' : output })),
    RewriteFailed: ($, { problem }) => $.evolve({ rewriting: false, problem }),
    Copied: ($, { id, copied }) => {
      if (copied) {
        toasts.show({ message: `Copied ${id}` })
        return $.evolve({ notice: '' })
      }
      return $.evolve({ problem: { message: 'The browser refused the clipboard here.', hint: id } })
    },
    ToggledEmpty: $ => {
      return reading($.evolve({ hideEmpty: !$.model.hideEmpty }))
    },
    ToggledLanded: $ => {
      const showLanded = !$.model.showLanded
      // The choice is this panel's URL state: written before the read it asks for, which waits out the one it replaces.
      return reading($.evolve({ showLanded }).run(vcsUrl.save({ landed: showLanded ? 'show' : '' })))
    },
    ReachedEnd: $ => {
      const log = $.model.log
      if (log === null || !log.truncated || $.model.loading || $.model.limit >= mostRevisions) return $.evolve({})
      return reading($.evolve({ limit: Math.min(mostRevisions, $.model.limit + pageSize) }))
    },
    AppliedRevset: $ => reading($.evolve({ selected: null, detail: null })),
  },
  view: (h, model) => {
    const log = model.log
    const problem = model.problem
    const revisions = visibleRevisions(model)
    const cursor = revisions.find(revision => revision.commitId === model.cursor)?.commitId ?? revisions[0]?.commitId
    return h.section
      .attr('id', 'vcs-history-panel')
      .attr('data-vcs', log?.vcs ?? '')
      .attr('data-vcs-root', log?.root ?? '')
      .attr('aria-busy', String(model.loading))
      .class(`${styles.panel} ${phoneTargets}`)
      .children(
        h.div.class(styles.head).children(
          // The tab names the panel: the heading is for screen readers only (owner round 8).
          h.h1.attr('data-vcs-title', '').class(srOnly).children('VCS'),
          toolbar(h, model),
        ),
        model.confirmingPush
          ? h.div
              .attr('role', 'alertdialog')
              .attr('aria-label', 'Push to the remote')
              .attr('data-vcs-confirm', 'push')
              .class(styles.card)
              .on('keydown', ({ key }) => (key === 'Escape' ? VcsHistoryMessage.CancelledPush() : undefined))
              .children(
                h.p.class(styles.cardHead).children(h.strong.class(styles.cardTitle).children(log?.vcs === 'git' ? 'Push branch' : 'Push bookmarks')),
                h.p
                  .class(styles.cardSummary)
                  .children(
                    log?.vcs === 'git'
                      ? 'Push the current branch to its upstream? Everyone with access to the remote sees it.'
                      : 'Push the tracked bookmarks that moved? Everyone with access to the remote sees them.',
                  ),
                h.div.class(styles.cardActions).children(
                  Button(h, { props: { type: 'button' }, onPress: VcsHistoryMessage.CancelledPush() })
                    .attr('data-vcs-action', 'cancel-push')
                    .class(buttonClasses.secondarySm)
                    .children('Cancel'),
                  Button(h, { props: { type: 'button' }, onPress: VcsHistoryMessage.ClickedWrite({ write: 'push' }) })
                    .attr('data-vcs-action', 'confirm-push')
                    .attr('autofocus', '')
                    .class(buttonClasses.primarySm)
                    .children('Push'),
                ),
              )
          : [],
        problem === null
          ? []
          : [
              h.p.attr('role', 'alert').attr('data-vcs-problem', '').class(`${inlineError} ${styles.status}`).children(problem.message),
              problem.hint === '' ? false : h.p.attr('data-vcs-hint', '').class(styles.hint).children(problem.hint),
            ],
        model.notice === '' ? [] : h.p.attr('role', 'status').attr('data-vcs-notice', '').class(styles.status).children(model.notice),
        chipsRow(h, model),
        fields(h, model),
        model.picking !== null &&
          h.div
            .attr('role', 'status')
            .attr('data-vcs-pick', model.picking)
            .class(styles.pick)
            .on('keydown', ({ key }) => (key === 'Escape' ? VcsHistoryMessage.CancelledPick() : undefined))
            .children(
              h.span.children(`Press the revision to rebase ${model.picking.slice(0, 8)}'s branch onto.`),
              Button(h, { props: { type: 'button' }, onPress: VcsHistoryMessage.CancelledPick() })
                .attr('data-vcs-action', 'cancel-pick')
                .class(buttonClasses.secondarySm)
                .children('Cancel'),
            ),
        rowMenu(h, model),
        log === null
          ? model.loading
            ? h.p.class(styles.status).children('Reading the history…')
            : targetOf(model) === null && model.opened
              ? h.p.attr('data-vcs-empty', 'no-thread').class(styles.status).children('No thread focused: open a thread or pick a repository')
              : null
          : h.ul
              .attr('role', 'listbox')
              .attr('aria-label', 'Revisions')
              .attr('data-vcs-rows', String(revisions.length))
              .class(styles.list)
              .children(
                ...revisions.map(revision => rowView(h, model, revision, revision.commitId === cursor)),
                revisions.length === 0
                  ? h.li.class(styles.empty).children(
                      model.query === '' ? 'No revisions in this view' : 'No revision matches the search',
                      model.query !== '' &&
                        Button(h, { props: { type: 'button' }, onPress: VcsHistoryMessage.ClearedSearch() })
                          .class(buttonClasses.ghostSm)
                          .children('Clear search'),
                    )
                  : [],
                // The list's end asks for the next page two screens ahead; keyed by the rows drawn, each page observes afresh.
                // At the cap it says how to narrow the view.
                log.truncated && model.limit < mostRevisions
                  ? h.li.key(`more:${revisions.length}`).attr('data-vcs-more', '').class(styles.sentinel).onMount(reachEnd)
                  : log.truncated
                    ? h.li.class(`${styles.status} ${truncate}`).children('Older revisions are not listed: narrow the view with Filter')
                    : [],
                landedRow(h, model),
              ),
      )
  },
  subscriptions: () => [
    Subscription.make(
      'vcsFocusedThread',
      Stream.unwrap(FocusedThread.use(focused => Effect.succeed(focused.changes))).pipe(Stream.map(threadId => VcsHistoryMessage.FollowedThread({ threadId }))),
    ),
    // Back and Forward: this panel's pick and search are what the address bar names now.
    Subscription.make('vcsPickUrl', vcsUrl.changes.pipe(Stream.map(values => VcsHistoryMessage.PickedByUrl(values)))),
  ],
})

export const VcsHistoryEvents = IslandEvents

/** The VCS graph on Effect UI: its Commands read and write through the page's own connection. */
export const VcsHistory = VcsHistoryNoDeps.pipe(
  Component.provide(
    [
      LoadLog.layer,
      LoadRoots.layer,
      ReadOpening.layer.pipe(Layer.provide(FocusedThread.layer)),
      ShowRevision.layer,
      ReadPatch.layer,
      RunWrite.layer,
      RunRewrite.layer,
      CopyId.layer,
      FocusedThread.layer,
    ],
    {
      local: true,
    },
  ),
)

export default {
  component: VcsHistory,
  events: VcsHistoryEvents,
  // The thread as this plugin's URL parameter (`p.vcs-history.threadId`): a link opens on that thread's workspace.
  // `revision`: the revision a link opens the panel on, selected once the log holds it.
  urlParams,
} satisfies IslandModule
