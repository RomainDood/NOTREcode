import { Command, Component, Mount, Subscription, UiSchema } from '@effect/ui'
import { Html, HtmlCommand } from '@effect/ui/html'
import { Button, MenuTrigger } from '@effect/ui-kit'
import { Menu } from '@notrecode/web-plugin/menu'
import { iconMasks, isMask } from '@notrecode/web-plugin/icons'
import { pageMenuItems } from '@notrecode/web-plugin/menu-items'
import { pagePathOpeners } from '@notrecode/web-plugin/path-openers'
import { type DiffFile, type DiffLine } from '../contracts.ts'
import { ThreadDiff, reviewsMarkViewed, reviewsThreadDiff } from '../thread-diff.ts'
import { diffColors } from './diff-colors.ts'
import { Effect, Queue, Record, Schema, Stream } from 'effect'
import { classes, inlineError, settingsNote, settingsPanel, truncate } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { ThreadId, islandParams } from '@notrecode/web-plugin/island-params'
import { describeError } from '@notrecode/web-plugin/errors'
import { KernelClient } from '@notrecode/web-plugin/client'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { panelClasses, panelIcons, PanelParts } from '@notrecode/web-plugin/panel'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { fsReadImage, fsReadText } from '@notrecode/tools-core/contracts'
import { Highlight } from '@notrecode/web-plugin/highlight'
import { PanelUrl } from '@notrecode/web-plugin/url-state'

/**
 * The Review panel (`plans/work/ui-parity.md`, redesigned in r54 after GitHub's "Files changed", Graphite, Linear's
 * reviews and VS Code's SCM view): one thread's whole change set — `reviews.threadDiff` against the base its workspace
 * branched from — as a filterable file tree (names only, folders compacted, a status letter and GitHub's five-square
 * diffstat per file) beside every file stacked in one scroll lane. Each file has a sticky head (fold, path, counts,
 * open, its plugins' menu, Viewed), quiet line tints with word-level highlights, and expanders over the unchanged lines
 * between hunks, read from the workspace on demand (`fs.readText`). Viewed folds a file and moves on to the next one.
 *
 * Keys, scoped to the panel (the section handles the keydown of anything focused inside it): `j`/`k` the next and
 * previous file, `n`/`p` the next and previous hunk (on into the next file), `v` Viewed, `/` the filter. A key moves the
 * pane's own scroll lane (`RevealHunk`), never the window and never the focus. The panel's presentation (filter, folds,
 * layout, expanded lines, current file) is its own model, so two Review panels never share it (Writing plugins rule 7).
 *
 * A changed line is a button that opens the line comment input (`data-comment-hook`). A comment is an annotation draft on
 * the file's line (`annotations.add`, called by id so the annotations plugin stays optional): the same draft list the
 * Files panel's comments and the timeline's annotations join, sent with the person's next message.
 */

/** One line's tokens as the Files viewer's highlighter coloured them (`@notrecode/web-plugin/highlight`, golden rule 15). */
const Tokens = Schema.Array(Schema.Struct({ text: Schema.String, tone: Schema.NullOr(Schema.Literals(Highlight.tones)) }))
type Tokens = typeof Tokens.Type

/** One file's coloured lines by side and number: `o12` is the old side's line 12, `n12` the new side's. */
const FileTones = Schema.Record(Schema.String, Tokens)

/** The side a comment anchors on: `old` for a deleted line, `new` for anything else. */
const Side = Schema.Literals(['new', 'old'])
type Side = typeof Side.Type

/** The comment input the model holds open: one line of one file, so two lines never share an editor. */
const Editor = Schema.Struct({ file: Schema.String, line: Schema.Int, side: Side })
type Editor = typeof Editor.Type

/** A comment waiting on a line of the change set: an annotation draft that names a file (`annotations.list`). */
const LineComment = Schema.Struct({ id: Schema.String, path: Schema.String, startLine: Schema.Int, side: Side, comment: Schema.String })
type LineComment = typeof LineComment.Type

const DraftsAnswer = Schema.Struct({ annotations: Schema.Array(LineComment) })
const ReviewsConfig = Schema.Struct({ settings: Schema.Array(Schema.Struct({ key: Schema.String, value: Schema.Unknown })) })

/** This panel's shareable state: the file tree's filter (`p.reviews.<panel>.q`), so a link opens the same files. */
export const reviewUrl = PanelUrl.make({ plugin: 'reviews', fields: { q: Schema.String }, defaults: { q: '' } })

export const ReviewMessage = UiSchema.TaggedEnum({
  /** The change set and the comments waiting on it; `comments` is null without the annotations plugin: no comment input. */
  Loaded: {
    diff: ThreadDiff,
    comments: Schema.NullOr(Schema.Array(LineComment)),
    /** `reviews.markViewedOnScroll`, read with the change set; absent reads as off. */
    markViewedOnScroll: Schema.optionalKey(Schema.Boolean),
  },
  /** The panel was opened without its `threadId` param: its one note is the hint that names it. */
  Refused: { hint: Schema.String },
  /** A tree row pressed: that file opens (a viewed one too) and the lane scrolls to its head. */
  SelectedFile: { path: Schema.String },
  ToggledLayout: { layout: Schema.Literals(['unified', 'split']) },
  /** `n` moves forward, `p` (or `N`) backward; past a file's last hunk, on into the next open file. */
  MovedHunk: { delta: Schema.Int },
  /** `j` the next file the filter keeps, `k` the previous one. */
  MovedFile: { delta: Schema.Int },
  /** A file head's chevron: its body folds or opens. */
  ToggledFold: { path: Schema.String },
  FilteredFiles: { query: Schema.String },
  /** This panel's URL state, as it opened or as Back and Forward left it. */
  ReadUrl: { q: Schema.String },
  /** `/`: the filter takes the focus. */
  FocusedFilter: {},
  Focused: {},
  /** A narrow pane's Files button: the tree shows above the files, or hides. */
  ToggledTree: {},
  /** A folder row of the tree: its files fold away, or show again. */
  ToggledDir: { path: Schema.String },
  /** An expander over unchanged lines: they show, read from the workspace once per file. `gap` is the hunk it precedes. */
  ExpandedGap: { path: Schema.String, gap: Schema.Int },
  ContextLoaded: { path: Schema.String, lines: Schema.Array(Schema.String) },
  ContextFailed: { path: Schema.String, message: Schema.String },
  /** Files' lines coloured, by path then side and number: merged over what each file had, so a read of its unchanged lines adds to it. */
  Toned: { tones: Schema.Record(Schema.String, FileTones) },
  OpenedEditor: { file: Schema.String, line: Schema.Int, side: Side },
  ClosedEditor: {},
  DraftedComment: { body: Schema.String },
  SubmittedComment: {},
  Commented: {},
  Failed: { message: Schema.String },
  /** The Viewed checkbox (or `v`) flipped one file's mark: drawn at once, written by `MarkViewed`. */
  ToggledViewed: { path: Schema.String },
  MarkedViewed: {},
  /** The mark was not written: the files go back to what they were, and the reason shows. */
  ViewedFailed: { message: Schema.String, paths: Schema.Array(Schema.String), viewed: Schema.Boolean },
  /** A file's end scrolled above the top of its lane: read through, so the setting may mark it viewed. */
  ScrolledPast: { path: Schema.String },
  /** A changed image of the thread workspace: a data URL the panel draws as it is. */
  ImageLoaded: { path: Schema.String, src: Schema.String, bytes: Schema.Int },
  /** The image could not be read (too large, gone since the diff): the file keeps its binary note and says why. */
  ImageFailed: { path: Schema.String, message: Schema.String },
  /** A file's ⋯ pressed, or its tree row right-clicked: the plugins' entries for that file open, or close. */
  ToggledFileMenu: { path: Schema.String },
  ClosedFileMenu: {},
  /** A plugin's file entry picked (`MenuItem` on `file`): the page runs its command (no `page.`), filled for the file. */
  PickedFileEntry: { command: Schema.String, input: Schema.Record(Schema.String, Schema.Json) },
  /** The file head's open pressed: the page runs the opener a plugin declares for the file (`PathOpener`), at its line. */
  OpenedFile: { command: Schema.String, input: Schema.Record(Schema.String, Schema.Json) },
})

/** The parameters this panel reads: the thread whose change set it shows, and optionally one revision of it. */
const ThreadParams = Schema.Struct({ threadId: ThreadId, revision: Schema.optionalKey(Schema.String) })

/** `reviews.threadDiff` and the person's comments on its lines (annotation drafts naming a file). */
export class LoadThreadDiff extends Command.Service<LoadThreadDiff>()('review-island/LoadThreadDiff', {
  args: {},
  success: ReviewMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      // The panel's params are fixed when its host builds this layer: the panel is refused here, not retried later.
      const params = yield* IslandParams

      return () =>
        islandParams(ThreadParams).pipe(
          Effect.provideService(IslandParams, params),
          Effect.flatMap(({ threadId, revision }) =>
            Effect.all(
              [
                client.invoke(reviewsThreadDiff, revision === undefined || revision === '' ? { threadId } : { threadId, revision }),
                client.invokeById('annotations.list', { threadId }).pipe(
                  Effect.flatMap(Schema.decodeUnknownEffect(DraftsAnswer)),
                  Effect.map(answer => answer.annotations.filter(draft => draft.path !== '')),
                  Effect.orElseSucceed(() => null),
                ),
                // The panel's own setting; out of reach (no config plugin, a guest) reads as off.
                client.invokeById('config.get', { plugin: 'reviews' }, { readOnly: true }).pipe(
                  Effect.flatMap(Schema.decodeUnknownEffect(ReviewsConfig)),
                  Effect.map(read => read.settings.some(setting => setting.key === 'reviews.markViewedOnScroll' && setting.value === true)),
                  Effect.orElseSucceed(() => false),
                ),
              ],
              { concurrency: 'unbounded' },
            ).pipe(
              Effect.match({
                onSuccess: ([diff, comments, markViewedOnScroll]) => ReviewMessage.Loaded({ diff, comments, markViewedOnScroll }),
                onFailure: error => ReviewMessage.Failed({ message: describeError(error) }),
              }),
            ),
          ),
          Effect.catchTag('notrecode/web/IslandParamsInvalid', error => Effect.succeed(ReviewMessage.Refused({ hint: error.hint }))),
        )
    }),
  )
}

/** A line comment: an annotation draft quoting the line (`annotations.add`), sent with the person's next message. */
export class Comment extends Command.Service<Comment>()('review-island/Comment', {
  args: {
    threadId: Schema.String,
    file: Schema.String,
    line: Schema.Int,
    side: Side,
    text: Schema.String,
    body: Schema.String,
  },
  success: ReviewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return (input: {
        readonly threadId: string
        readonly file: string
        readonly line: number
        readonly side: Side
        readonly text: string
        readonly body: string
      }) =>
        client
          .invokeById('annotations.add', {
            threadId: input.threadId,
            text: input.text,
            comment: input.body,
            path: input.file,
            startLine: input.line,
            side: input.side,
          })
          .pipe(Effect.match({ onSuccess: () => ReviewMessage.Commented(), onFailure: error => ReviewMessage.Failed({ message: describeError(error) }) }))
    }),
  )
}

/**
 * `fs.readImage` in the thread's workspace: the changed image as the agent left it, drawn instead of a binary placeholder
 * as GitHub's image diff and DSH's image-preview do. The read is the tools plugin's, so it refuses what it always refuses
 * (paths outside the workspace, other types, files over its size limit).
 */
export class LoadImage extends Command.Service<LoadImage>()('review-island/LoadImage', {
  args: { threadId: Schema.String, path: Schema.String },
  success: ReviewMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return (input: { readonly threadId: string; readonly path: string }) =>
        client.invoke(fsReadImage, { path: input.path, thread: input.threadId }).pipe(
          Effect.match({
            onSuccess: image => ReviewMessage.ImageLoaded({ path: input.path, src: `data:${image.mediaType};base64,${image.base64}`, bytes: image.bytes }),
            onFailure: error => ReviewMessage.ImageFailed({ path: input.path, message: describeError(error) }),
          }),
        )
    }),
  )
}

/** A file to mark: its path and the version of its change the reviewer saw. */
const ViewedTarget = Schema.Struct({ path: Schema.String, fingerprint: Schema.String })

/** `reviews.markViewed`: the Viewed mark of files at the version shown; the panel drew the flip already. */
export class MarkViewed extends Command.Service<MarkViewed>()('review-island/MarkViewed', {
  args: { threadId: Schema.String, files: Schema.Array(ViewedTarget), viewed: Schema.Boolean },
  success: ReviewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return (input: { readonly threadId: string; readonly files: ReadonlyArray<typeof ViewedTarget.Type>; readonly viewed: boolean }) =>
        client.invoke(reviewsMarkViewed, { threadId: input.threadId, files: input.files, viewed: input.viewed }).pipe(
          Effect.match({
            onSuccess: () => ReviewMessage.MarkedViewed(),
            onFailure: error => ReviewMessage.ViewedFailed({ message: describeError(error), paths: input.files.map(file => file.path), viewed: !input.viewed }),
          }),
        )
    }),
  )
}

/** `fs.readText` in the thread's workspace: the file as it is now, whose unchanged lines an expander shows. */
export class LoadContext extends Command.Service<LoadContext>()('review-island/LoadContext', {
  args: { threadId: Schema.String, path: Schema.String },
  success: ReviewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return (input: { readonly threadId: string; readonly path: string }) =>
        client.invoke(fsReadText, { path: input.path, thread: input.threadId }).pipe(
          Effect.match({
            onSuccess: read => ReviewMessage.ContextLoaded({ path: input.path, lines: read.text.split('\n') }),
            onFailure: error => ReviewMessage.ContextFailed({ path: input.path, message: describeError(error) }),
          }),
        )
    }),
  )
}

/** A tree row: VS Code's SCM row, 28 px (44 on a phone), its selection carried by the fill. */
const treeRowBase = {
  display: 'flex',
  alignItems: 'center',
  gap: 0.75,
  width: '100%',
  minWidth: 0,
  minHeight: '28px',
  paddingInline: 0.75,
  border: 0,
  borderRadius: 'sm',
  backgroundColor: 'transparent',
  color: 'fg',
  fontFamily: 'sans',
  fontSize: 'sm',
  textAlign: 'left',
  cursor: 'pointer',
  phone: { minHeight: '44px' },
  _hover: { backgroundColor: 'bg-hover' },
  _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
} as const

/** One text of one file to colour and the key of each of its lines (`o12`, `n12`): a side of its hunks, or its whole new text. */
const ToneSource = Schema.Struct({ path: Schema.String, keys: Schema.Array(Schema.String), text: Schema.String })
type ToneSource = typeof ToneSource.Type

/** One source's lines as `[key, tokens]`, nothing for a line the highlighter left plain. */
const tonedLines = (source: ToneSource) =>
  Highlight.lines({ code: source.text, language: source.path }).pipe(
    Effect.map(lines =>
      source.keys.flatMap((key, at) => {
        const tokens = lines?.[at]
        return tokens === undefined ? [] : [[key, tokens] as const]
      }),
    ),
  )

/**
 * The change set coloured by the highlighter the Files viewer draws with, a side at a time, so a deleted line reads in
 * its old file's grammar and an added one in its new file's. A language it has no grammar for stays plain, like Files.
 */
export class HighlightDiff extends Command.Service<HighlightDiff>()('review-island/HighlightDiff', {
  args: { sources: Schema.Array(ToneSource) },
  success: ReviewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed((input: { readonly sources: ReadonlyArray<ToneSource> }) =>
      Effect.forEach(input.sources, source => tonedLines(source).pipe(Effect.map(lines => ({ path: source.path, lines })))).pipe(
        Effect.map(read => {
          const tones = new Map<string, Record.ReadonlyRecord<string, Tokens>>()
          for (const each of read) tones.set(each.path, { ...tones.get(each.path), ...Object.fromEntries(each.lines) })
          return ReviewMessage.Toned({ tones: Object.fromEntries(tones) })
        }),
      ),
    ),
  )
}

/** One unified diff line: old number, new number, sign, text (GitHub's unified table). A button, so a line takes a comment. */
const lineBase = {
  display: 'grid',
  gridTemplateColumns: '44px 44px 16px minmax(0, 1fr)',
  alignItems: 'start',
  width: '100%',
  minWidth: 0,
  minHeight: '20px',
  padding: 0,
  border: 0,
  backgroundColor: 'transparent',
  color: 'fg',
  font: 'inherit',
  textAlign: 'left',
  cursor: 'pointer',
  '@container review-pane (max-width: 520px)': { gridTemplateColumns: '34px 34px 12px minmax(0, 1fr)' },
  // A diff line is the tap target that opens its comment input: on a phone it keeps the 44 px every control there
  // owes (AGENTS.md writing-plugins rule 5), where a compact 20 px row would make a line a missed thumb.
  phone: { minHeight: '44px' },
} as const

/** One side of a split row: its number, sign and text. */
const cellBase = {
  display: 'grid',
  gridTemplateColumns: '44px 16px minmax(0, 1fr)',
  alignItems: 'start',
  width: '100%',
  minWidth: 0,
  minHeight: '20px',
  padding: 0,
  border: 0,
  backgroundColor: 'transparent',
  color: 'fg',
  font: 'inherit',
  textAlign: 'left',
} as const

const numBase = { paddingInline: 0.75, color: 'fg-muted', textAlign: 'right', userSelect: 'none', fontVariantNumeric: 'tabular-nums' } as const

const viewedBase = {
  display: 'inline-flex',
  flex: 'none',
  alignItems: 'center',
  gap: 0.75,
  minHeight: '28px',
  paddingInline: 0.75,
  borderWidth: '1px',
  borderStyle: 'solid',
  borderColor: 'border',
  borderRadius: 'sm',
  color: 'fg-muted',
  fontFamily: 'sans',
  fontSize: 'xs',
  cursor: 'pointer',
  phone: { minHeight: '44px' },
  _hover: { backgroundColor: 'bg-hover' },
} as const

/**
 * The summary bar's height: it sticks at the top of the lane, and each file's head and the tree stick right under it
 * (GitHub's Files changed: the review bar, then the file you are in).
 */
const summaryHeight = '44px'

const fileHeadBase = {
  position: 'sticky',
  top: summaryHeight,
  zIndex: 2,
  display: 'flex',
  alignItems: 'center',
  gap: 1,
  minWidth: 0,
  minHeight: '40px',
  paddingInline: 1,
  backgroundColor: 'bg-sidebar',
  borderRadius: 'md',
  phone: { minHeight: '48px', gap: 0.5, paddingInline: 0.5 },
} as const

const hunkHeadBase = {
  margin: 0,
  minHeight: '24px',
  paddingBlock: 0.5,
  paddingInline: 1.25,
  color: 'fg-muted',
  fontFamily: 'mono',
  fontSize: 'xs',
  overflowWrap: 'anywhere',
} as const

/**
 * The panel reads its own width, never the window's: a dock pane is 360 px wide inside a 1280 px window. The section is a
 * query container, and every `@container review-pane` rule answers the pane the review is docked in. The tints are
 * GitHub's quiet ones: a tenth of the tone over the line, a third over the words that changed.
 */
const styles = {
  panel: css.class({ containerType: 'inline-size', containerName: 'review-pane', minWidth: 0 }),
  summary: css.class({
    position: 'sticky',
    top: 0,
    zIndex: 3,
    display: 'flex',
    flexWrap: 'nowrap',
    alignItems: 'center',
    gap: 1.5,
    height: summaryHeight,
    paddingInline: 1,
    overflow: 'hidden',
    whiteSpace: 'nowrap',
    backgroundColor: 'bg',
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    color: 'fg-muted',
    fontSize: 'sm',
    fontVariantNumeric: 'tabular-nums',
  }),
  summaryEnd: css.class({ display: 'flex', alignItems: 'center', gap: 1, marginLeft: 'auto' }),
  count: css.class({ color: 'fg', fontWeight: 'medium', '@container review-pane (max-width: 720px)': { display: 'none' } }),
  treeToggle: css.class({
    display: 'none',
    alignItems: 'center',
    gap: 0.75,
    minHeight: '32px',
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'bg',
    color: 'fg',
    fontSize: 'sm',
    cursor: 'pointer',
    phone: { minHeight: '44px' },
    '@container review-pane (max-width: 720px)': { display: 'inline-flex' },
  }),
  progress: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.75 }),
  track: css.class({ position: 'relative', width: '64px', height: '4px', borderRadius: 'full', backgroundColor: 'border', overflow: 'hidden' }),
  trackFill: css.class({ position: 'absolute', insetBlock: 0, left: 0, borderRadius: 'full', backgroundColor: 'success' }),
  // The diff's two inks come from `diffColors` (one home with the header's diff chip); these add only the type.
  added: css.class({ fontFamily: 'mono', fontSize: 'xs' }),
  removed: css.class({ fontFamily: 'mono', fontSize: 'xs' }),
  /** A summary detail that gives way first when the pane narrows, so the bar keeps one line. */
  aside: css.class({ color: 'fg-subtle', fontSize: 'xs', '@container review-pane (max-width: 720px)': { display: 'none' } }),
  subtle: css.class({ color: 'fg-subtle', fontSize: 'xs' }),
  blocks: css.class({ display: 'inline-flex', flex: 'none', gap: 'px' }),
  blockAdd: css.class({ width: '7px', height: '7px', borderRadius: 'xs', backgroundColor: 'success' }),
  blockDel: css.class({ width: '7px', height: '7px', borderRadius: 'xs', backgroundColor: 'danger' }),
  blockNone: css.class({ width: '7px', height: '7px', borderRadius: 'xs', backgroundColor: 'border-strong' }),
  layouts: css.class({ display: 'flex', flex: 'none', gap: 0.5, phone: { display: 'none' } }),
  layout: css.class({
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr)',
    gap: 2,
    alignItems: 'start',
    minWidth: 0,
    '@container review-pane (min-width: 721px)': { gridTemplateColumns: 'minmax(200px, 260px) minmax(0, 1fr)' },
  }),
  side: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    minWidth: 0,
    '@container review-pane (min-width: 721px)': { position: 'sticky', top: summaryHeight, maxHeight: `calc(100vh - ${summaryHeight})`, overflowY: 'auto' },
  }),
  sideClosed: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    minWidth: 0,
    '@container review-pane (min-width: 721px)': { position: 'sticky', top: summaryHeight, maxHeight: `calc(100vh - ${summaryHeight})`, overflowY: 'auto' },
    '@container review-pane (max-width: 720px)': { display: 'none' },
  }),
  filter: css.class({
    boxSizing: 'border-box',
    width: '100%',
    minHeight: '28px',
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'bg',
    color: 'fg',
    fontFamily: 'sans',
    fontSize: 'sm',
    phone: { minHeight: '44px', fontSize: 'md' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-1px' },
  }),
  tree: css.class({ display: 'flex', flexDirection: 'column', margin: 0, padding: 0, minWidth: 0, listStyle: 'none' }),
  // GitHub's tree: each level one step in, with a 1 px guide down its side.
  treeIn: css.class({
    display: 'flex',
    flexDirection: 'column',
    margin: 0,
    marginLeft: 1.5,
    padding: 0,
    paddingLeft: 0.75,
    minWidth: 0,
    listStyle: 'none',
    borderLeftWidth: '1px',
    borderLeftStyle: 'solid',
    borderLeftColor: 'border',
  }),
  folder: css.class({ display: 'flex', flexDirection: 'column', minWidth: 0 }),
  folderRow: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.75,
    width: '100%',
    minHeight: '28px',
    paddingInline: 0.5,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    fontFamily: 'sans',
    fontSize: 'sm',
    textAlign: 'left',
    cursor: 'pointer',
    phone: { minHeight: '44px' },
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
  }),
  icon: css.class({ flex: 'none', width: '14px', height: '14px', color: 'fg-subtle' }),
  treeItem: css.class({ display: 'flex', minWidth: 0 }),
  treeRow: css.class(treeRowBase),
  treeRowOn: css.class(treeRowBase, { backgroundColor: 'bg-muted' }),
  name: css.class({ flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  nameViewed: css.class({ flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'fg-subtle' }),
  status: css.class({ flex: 'none', width: '12px', fontFamily: 'mono', fontSize: 'xs', fontWeight: 'semibold', textAlign: 'center' }),
  statusAdded: css.class({ color: 'success-ink' }),
  statusModified: css.class({ color: 'warning-ink' }),
  statusDeleted: css.class({ color: 'danger-ink' }),
  statusRenamed: css.class({ color: 'accent-ink' }),
  check: css.class({ flex: 'none', width: '12px', height: '12px', color: 'success-ink' }),
  files: css.class({ display: 'flex', flexDirection: 'column', gap: 1.5, minWidth: 0 }),
  fileBox: css.class({
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
  }),
  fileHead: css.class(fileHeadBase, {
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    borderBottomLeftRadius: 0,
    borderBottomRightRadius: 0,
  }),
  fileHeadFolded: css.class(fileHeadBase),
  fold: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    justifyContent: 'center',
    width: '24px',
    height: '24px',
    padding: 0,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-subtle',
    cursor: 'pointer',
    phone: { width: '44px', height: '44px' },
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
  }),
  foldIcon: css.class({
    width: '14px',
    height: '14px',
    transition: 'transform 120ms ease-out',
    '[aria-expanded="false"] > &': { transform: 'rotate(-90deg)' },
  }),
  // The directory gives way first: a narrow head cuts it, never the file's name.
  headPath: css.class({ display: 'flex', flex: '1 1 auto', minWidth: 0, fontFamily: 'mono', fontSize: 'xs', whiteSpace: 'nowrap' }),
  headDir: css.class({ flex: '0 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', color: 'fg-muted' }),
  headName: css.class({ flex: 'none', color: 'fg', fontWeight: 'semibold' }),
  headCounts: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    gap: 0.75,
  }),
  viewed: css.class(viewedBase),
  viewedOn: css.class(viewedBase, { backgroundColor: 'bg-muted', color: 'fg' }),
  more: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    justifyContent: 'center',
    width: '24px',
    height: '24px',
    padding: 0,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-subtle',
    cursor: 'pointer',
    phone: { width: '44px', height: '44px' },
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
  }),
  menuPositioner: css.class({
    margin: 0,
    padding: 0,
    border: 0,
    backgroundColor: 'transparent',
    overflow: 'visible',
    zIndex: 30,
    '&:not([style*="--anchor-width"])': { opacity: 0, pointerEvents: 'none' },
  }),
  menuPopup: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 'px',
    minWidth: '200px',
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
    gap: 1.25,
    minHeight: '32px',
    paddingInline: 1.25,
    borderRadius: 'md',
    fontFamily: 'sans',
    fontSize: 'sm',
    cursor: 'pointer',
    userSelect: 'none',
    outline: 'none',
    '&[data-highlighted]': { backgroundColor: 'bg-hover' },
    phone: { minHeight: '44px' },
  }),
  menuLabel: css.class({ flex: 1, minWidth: 0 }),
  fileBody: css.class({
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
    fontFamily: 'mono',
    fontSize: 'xs',
    lineHeight: 'code',
    phone: { fontSize: 'sm' },
  }),
  hunk: css.class({ display: 'flex', flexDirection: 'column', minWidth: 0 }),
  hunkHead: css.class(hunkHeadBase, { backgroundColor: 'accent-subtle' }),
  hunkHeadOn: css.class(hunkHeadBase, { color: 'accent-ink', fontWeight: 'medium', backgroundColor: 'accent-subtle' }),
  expand: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.75,
    width: '100%',
    minHeight: '26px',
    paddingInline: 1.25,
    border: 0,
    color: 'accent-ink',
    fontFamily: 'mono',
    fontSize: 'xs',
    textAlign: 'left',
    cursor: 'pointer',
    phone: { minHeight: '44px' },
    backgroundColor: 'bg-muted',
    _hover: { backgroundColor: 'accent-subtle' },
  }),
  row: css.class({ display: 'flex', flexDirection: 'column', minWidth: 0 }),
  line: css.class(lineBase, { _hover: { backgroundColor: 'bg-hover' } }),
  lineStatic: css.class(lineBase, { cursor: 'default' }),
  lineAdd: css.class(lineBase, { $raw: { backgroundColor: 'color-mix(in srgb, var(--notre-color-success) 10%, transparent)' } }),
  lineDel: css.class(lineBase, { $raw: { backgroundColor: 'color-mix(in srgb, var(--notre-color-danger) 10%, transparent)' } }),
  lineOn: css.class(lineBase, {
    backgroundColor: 'accent-subtle',
  }),
  splitRow: css.class({ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)', minWidth: 0 }),
  cell: css.class(cellBase),
  cellAdd: css.class(cellBase, { cursor: 'pointer', $raw: { backgroundColor: 'color-mix(in srgb, var(--notre-color-success) 10%, transparent)' } }),
  cellDel: css.class(cellBase, { cursor: 'pointer', $raw: { backgroundColor: 'color-mix(in srgb, var(--notre-color-danger) 10%, transparent)' } }),
  cellContext: css.class(cellBase, { cursor: 'pointer', _hover: { backgroundColor: 'bg-hover' } }),
  cellEmpty: css.class(cellBase, { backgroundColor: 'bg-muted' }),
  num: css.class(numBase),
  numAdd: css.class(numBase, { backgroundColor: 'success-subtle' }),
  numDel: css.class(numBase, { backgroundColor: 'danger-subtle' }),
  sign: css.class({ color: 'fg-subtle', textAlign: 'center', userSelect: 'none' }),
  // A wrapped line hangs two columns in, so its continuation never reads as a new line.
  text: css.class({ minWidth: 0, paddingRight: 1, paddingLeft: 2, textIndent: '-16px', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }),
  wordAdd: css.class({ borderRadius: 'xs', $raw: { backgroundColor: 'color-mix(in srgb, var(--notre-color-success) 32%, transparent)' } }),
  wordDel: css.class({ borderRadius: 'xs', $raw: { backgroundColor: 'color-mix(in srgb, var(--notre-color-danger) 32%, transparent)' } }),
  note: css.class({ margin: 0, paddingBlock: 1, paddingInline: 1.25, color: 'fg-muted', fontFamily: 'sans', fontSize: 'sm' }),
  editor: css.class({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 1,
    marginBlock: 0.5,
    marginInline: 1,
    paddingBlock: 0.75,
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    fontFamily: 'sans',
  }),
  input: css.class({
    flex: '1 1 160px',
    minWidth: 0,
    minHeight: '32px',
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'sm',
    backgroundColor: 'bg',
    color: 'fg',
    fontFamily: 'sans',
    fontSize: 'sm',
    phone: { minHeight: '44px' },
  }),
  editorActions: css.class({ display: 'flex', flex: 'none', alignItems: 'center', gap: 1 }),
  comment: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.25,
    marginBlock: 0.5,
    marginInline: 1,
    paddingBlock: 0.75,
    paddingInline: 1,
    backgroundColor: 'bg-raised',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    fontFamily: 'sans',
    fontSize: 'xs',
  }),
  commentHead: css.class({ color: 'fg-muted', fontVariantNumeric: 'tabular-nums' }),
  commentBody: css.class({ margin: 0, color: 'fg', fontSize: 'sm', overflowWrap: 'anywhere' }),
  imageFrame: css.class({ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 0.5, minWidth: 0, margin: 0, padding: 1.25 }),
  image: css.class({
    display: 'block',
    maxWidth: '100%',
    maxHeight: '70vh',
    height: 'auto',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'bg-muted',
    backgroundImage: 'repeating-conic-gradient(var(--notre-color-bg-hover) 0% 25%, transparent 0% 50%)',
    backgroundSize: '16px 16px',
  }),
  imageMeta: css.class({ color: 'fg-subtle', fontFamily: 'mono', fontSize: 'xs', fontVariantNumeric: 'tabular-nums' }),
}

/** The letter a reviewer scans by, per file status (VS Code's SCM decorations). */
const letter = { added: 'A', modified: 'M', deleted: 'D', renamed: 'R' } satisfies Record.ReadonlyRecord<DiffFile['status'], string>
const statusStyle = {
  added: styles.statusAdded,
  modified: styles.statusModified,
  deleted: styles.statusDeleted,
  renamed: styles.statusRenamed,
} satisfies Record.ReadonlyRecord<DiffFile['status'], string>
const lineStyle = { context: styles.line, add: styles.lineAdd, delete: styles.lineDel } satisfies Record.ReadonlyRecord<DiffLine['kind'], string>
const cellStyle = { context: styles.cellContext, add: styles.cellAdd, delete: styles.cellDel } satisfies Record.ReadonlyRecord<DiffLine['kind'], string>
const numStyle = { context: styles.num, add: styles.numAdd, delete: styles.numDel } satisfies Record.ReadonlyRecord<DiffLine['kind'], string>
const wordStyle = { context: styles.wordAdd, add: styles.wordAdd, delete: styles.wordDel } satisfies Record.ReadonlyRecord<DiffLine['kind'], string>
const sign = { context: ' ', add: '+', delete: '−' } satisfies Record.ReadonlyRecord<DiffLine['kind'], string>

const Image = Schema.Struct({ src: Schema.String, bytes: Schema.Int, error: Schema.String })
const Context = Schema.Struct({ lines: Schema.Array(Schema.String), error: Schema.String })

const ReviewModel = Schema.Struct({
  threadId: Schema.String,
  diff: Schema.NullOr(ThreadDiff),
  /** The file the keys act on; `''` until the first read lands. */
  file: Schema.String,
  layout: Schema.Literals(['unified', 'split']),
  /** The hunk `n`/`p` are on, inside the current file. */
  hunk: Schema.Int,
  /** How many times a key or a tree row moved the place: the reveal follows it, so a reload never scrolls a lane. */
  reveal: Schema.Int,
  /** What the last move reveals: a file's head (`j`/`k`, a tree row) or a hunk's (`n`/`p`). */
  revealTo: Schema.Literals(['file', 'hunk']),
  editing: Schema.NullOr(Editor),
  draft: Schema.String,
  note: Schema.String,
  error: Schema.String,
  busy: Schema.Boolean,
  /** The changed images read so far, by path; `src` is `''` while the read is out. */
  images: Schema.Record(Schema.String, Image),
  /** The file whose menu is open; `''` for none. */
  menu: Schema.String,
  /** The person's comments on the change set's lines; null without the annotations plugin (no comment input then). */
  comments: Schema.NullOr(Schema.Array(LineComment)),
  /** The tree's filter, matched against each path. */
  filter: Schema.String,
  /** Files folded or opened by hand, by path; any other file is open unless it is viewed. */
  fold: Schema.Record(Schema.String, Schema.Boolean),
  /** A narrow pane's tree, shown over the files. */
  treeOpen: Schema.Boolean,
  /** The tree's folded folders, by path. */
  dirs: Schema.Array(Schema.String),
  /** The expanded runs of unchanged lines, `<path>\u0000<hunk>`. */
  gaps: Schema.Array(Schema.String),
  /** The files read for their unchanged lines, by path. */
  context: Schema.Record(Schema.String, Context),
  /** Each file's coloured lines, by path; a line whose text no longer matches its tokens draws plain. */
  tones: Schema.Record(Schema.String, FileTones),
  /** `reviews.markViewedOnScroll`: a file whose end scrolls past the top is marked viewed (GitHub's "viewed" by reading). */
  markViewedOnScroll: Schema.Boolean,
})

type ReviewModel = typeof ReviewModel.Type
type FileRow = ThreadDiff['files'][number]
type HunkRow = FileRow['hunks'][number]
type LineRow = typeof DiffLine.Type
type CommentRow = LineComment

const ReviewDef = Html.component({ name: 'Review', model: ReviewModel, message: ReviewMessage, events: IslandEvents })

/** The filter, which `/` focuses. */
export const FilterField = Html.ref('ReviewFilter', 'input')

/** A directory of the file tree: its subdirectories by name, and the files that sit directly in it. */
interface Folder {
  readonly folders: Map<string, Folder>
  readonly files: Array<FileRow>
}

const emptyFolder = (): Folder => ({ folders: new Map(), files: [] })

/** The tree of one change set, built from the files' paths: `src/lib/app.ts` sits two folders down. */
const folderOf = (files: ReadonlyArray<FileRow>): Folder => {
  const root = emptyFolder()
  for (const file of files) {
    let folder = root
    for (const part of file.path.split('/').slice(0, -1)) {
      const known = folder.folders.get(part)
      if (known !== undefined) {
        folder = known
        continue
      }
      const next = emptyFolder()
      folder.folders.set(part, next)
      folder = next
    }
    folder.files.push(file)
  }
  return root
}

/** A folder holding one folder and no file reads as one row, `plugins/agent-loop/src` (GitHub's file tree). */
const compacted = (name: string, folder: Folder): readonly [string, Folder] => {
  const only = folder.files.length === 0 && folder.folders.size === 1 ? [...folder.folders.entries()][0] : undefined
  return only === undefined ? [name, folder] : compacted(`${name}/${only[0]}`, only[1])
}

const byName = (folder: Folder): ReadonlyArray<readonly [string, Folder]> =>
  [...folder.folders.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([name, child]) => compacted(name, child))

const filesByName = (folder: Folder): ReadonlyArray<FileRow> => [...folder.files].sort((left, right) => left.path.localeCompare(right.path))

/** The files in the order the tree draws them: each folder's folders first, by name, then its files. */
const treeOrder = (folder: Folder): ReadonlyArray<FileRow> => [...byName(folder).flatMap(([, child]) => treeOrder(child)), ...filesByName(folder)]

const nameOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1)
const dirOf = (path: string): string => path.slice(0, path.lastIndexOf('/') + 1)

/** A file's path as a reviewer reads it: a rename names both revisions. */
const pathText = (file: FileRow): string => (file.status === 'renamed' && file.oldPath !== null ? `${file.oldPath} → ${file.path}` : file.path)

/** The files the filter keeps, in tree order: what the tree, the list and `j`/`k` walk. */
const shownFiles = (diff: ThreadDiff, filter: string): ReadonlyArray<FileRow> => {
  const query = filter.trim().toLowerCase()
  return treeOrder(folderOf(query === '' ? diff.files : diff.files.filter(file => pathText(file).toLowerCase().includes(query))))
}

/** A file shows its lines unless it was folded by hand, or is viewed and was not opened by hand. */
const isOpen = (model: ReviewModel, file: FileRow): boolean => model.fold[file.path] ?? !file.viewed

/** The first unviewed file after `path` in tree order, wrapping; `path` itself when every other file is viewed. */
const nextUnviewed = (files: ReadonlyArray<FileRow>, path: string): string => {
  const ordered = treeOrder(folderOf(files))
  const at = ordered.findIndex(file => file.path === path)
  const after = [...ordered.slice(at + 1), ...ordered.slice(0, Math.max(at, 0))]
  return after.find(file => !file.viewed)?.path ?? path
}

/** The change set with the marks of `paths` set to `viewed`. */
const withViewed = (diff: ThreadDiff, paths: ReadonlyArray<string>, viewed: boolean): ThreadDiff => ({
  ...diff,
  files: diff.files.map(file => (paths.includes(file.path) ? { ...file, viewed } : file)),
})

/**
 * GitHub's diffstat: five squares, green for the share added and red for the share deleted, grey when no line changed.
 * A side with any line keeps at least one square.
 */
const blocksOf = (added: number, deleted: number): ReadonlyArray<'add' | 'del' | 'none'> => {
  const total = added + deleted
  if (total === 0) return ['none', 'none', 'none', 'none', 'none']
  const green = added === 0 ? 0 : deleted === 0 ? 5 : Math.min(4, Math.max(1, Math.round((added / total) * 5)))
  return Array.from({ length: 5 }, (_, index) => (index < green ? 'add' : 'del'))
}

/** The part of a line that changed against its pair, as character offsets. */
interface Range {
  readonly start: number
  readonly end: number
}

const wordChar = /[\p{L}\p{N}_$]/u

/**
 * The words that changed between a deleted line and the added line paired with it: the common prefix and suffix
 * stripped, widened to whole words (GitHub's and VS Code's inline highlight). Null when the whole line changed: its tint
 * already says so.
 */
const changedRanges = (from: string, to: string): readonly [Range, Range] | null => {
  const max = Math.min(from.length, to.length)
  let start = 0
  while (start < max && from[start] === to[start]) start++
  let tail = 0
  while (tail < max - start && from[from.length - 1 - tail] === to[to.length - 1 - tail]) tail++
  if (start === 0 && tail === 0) return null
  while (start > 0 && wordChar.test(from[start - 1] ?? '')) start--
  const widen = (text: string, end: number) => {
    let at = end
    while (at < text.length && wordChar.test(text[at] ?? '')) at++
    return at
  }
  const fromEnd = widen(from, from.length - tail)
  const toEnd = widen(to, to.length - tail)
  if (fromEnd <= start && toEnd <= start) return null
  return [
    { start, end: Math.max(start, fromEnd) },
    { start, end: Math.max(start, toEnd) },
  ]
}

/** Each run of deleted lines followed by added lines, paired line by line: the changed words of each paired line by index. */
const wordRanges = (hunk: HunkRow): ReadonlyMap<number, Range> => {
  const ranges = new Map<number, Range>()
  const lines = hunk.lines
  let index = 0
  while (index < lines.length) {
    if (lines[index]?.kind !== 'delete') {
      index++
      continue
    }
    const deleted: Array<number> = []
    while (lines[index]?.kind === 'delete') deleted.push(index++)
    const added: Array<number> = []
    while (lines[index]?.kind === 'add') added.push(index++)
    for (let pair = 0; pair < Math.min(deleted.length, added.length); pair++) {
      const from = deleted[pair] ?? 0
      const to = added[pair] ?? 0
      const changed = changedRanges(lines[from]?.text ?? '', lines[to]?.text ?? '')
      if (changed === null) continue
      ranges.set(from, changed[0])
      ranges.set(to, changed[1])
    }
  }
  return ranges
}

/** One split row: the old side and the new side, each with its index in the hunk (GitHub's split view pairs runs). */
interface SplitRow {
  readonly old: { readonly line: LineRow; readonly index: number } | null
  readonly new: { readonly line: LineRow; readonly index: number } | null
}

const splitRows = (hunk: HunkRow): ReadonlyArray<SplitRow> => {
  const rows: Array<SplitRow> = []
  const lines = hunk.lines
  let index = 0
  while (index < lines.length) {
    const line = lines[index]
    if (line === undefined) break
    if (line.kind === 'context') {
      rows.push({ old: { line, index }, new: { line, index } })
      index++
      continue
    }
    const deleted: Array<{ line: LineRow; index: number }> = []
    while (lines[index]?.kind === 'delete') deleted.push({ line: lines[index] ?? line, index: index++ })
    const added: Array<{ line: LineRow; index: number }> = []
    while (lines[index]?.kind === 'add') added.push({ line: lines[index] ?? line, index: index++ })
    for (let pair = 0; pair < Math.max(deleted.length, added.length); pair++) rows.push({ old: deleted[pair] ?? null, new: added[pair] ?? null })
  }
  return rows
}

/** The lines a file holds now, once read: a trailing newline adds no line. */
const totalOf = (context: ReviewModel['context'][string] | undefined): number | null =>
  context === undefined || context.error !== '' ? null : context.lines.length - (context.lines.at(-1) === '' ? 1 : 0)

/**
 * The unchanged lines before hunk `index` (after the last one for `index === hunks.length`, known once the file is
 * read), as new-file line numbers, with the offset that gives each its old number. Null when there are none.
 */
const gapOf = (file: FileRow, index: number, total: number | null) => {
  if (file.status === 'deleted' || file.status === 'added' || file.binary) return null
  const hunk = file.hunks[index]
  const previous = file.hunks[index - 1]
  const from = previous === undefined ? 1 : previous.newStart + previous.newLines
  const to = hunk === undefined ? (total ?? 0) : hunk.newStart - 1
  const offset =
    hunk !== undefined
      ? hunk.oldStart - hunk.newStart
      : previous === undefined
        ? 0
        : previous.oldStart + previous.oldLines - (previous.newStart + previous.newLines)
  return to >= from ? { from, to, offset } : null
}

const gapKey = (path: string, gap: number) => `${path}\u0000${String(gap)}`

/** The side a comment on this line anchors on: a deleted line is `old`, anything else `new`. */
const sideOf = (line: LineRow): Side => (line.kind === 'delete' ? 'old' : 'new')

/** The line number a comment on this row carries: the old number for a deleted line, the new one otherwise. */
const numberOf = (line: LineRow): number => (sideOf(line) === 'old' ? (line.oldLine ?? 0) : (line.newLine ?? 0))

/** The comments of one file that anchor nowhere in its current hunks: they stay readable, under the file they name. */
const strandedComments = (comments: ReadonlyArray<CommentRow>, file: FileRow): ReadonlyArray<CommentRow> =>
  comments.filter(
    comment =>
      comment.path === file.path &&
      !file.hunks.some(hunk => hunk.lines.some(line => (comment.side === 'new' ? line.newLine === comment.startLine : line.oldLine === comment.startLine))),
  )

const commentsOn = (comments: ReadonlyArray<CommentRow>, file: FileRow, line: LineRow): ReadonlyArray<CommentRow> =>
  comments.filter(comment => comment.path === file.path && comment.side === sideOf(line) && comment.startLine === numberOf(line))

/** The words of the line a comment is on, which its quote carries to the agent. */
const lineTextOf = (diff: ThreadDiff | null, editing: Editor): string => {
  const file = diff?.files.find(candidate => candidate.path === editing.file)
  const line = file?.hunks.flatMap(hunk => hunk.lines).find(candidate => sideOf(candidate) === editing.side && numberOf(candidate) === editing.line)
  const text = line?.text ?? ''
  return text.trim() === '' ? `${editing.file}:${String(editing.line)}` : text
}

const isEditing = (model: ReviewModel, file: FileRow, line: LineRow): boolean =>
  model.editing !== null && model.editing.file === file.path && model.editing.line === numberOf(line) && model.editing.side === sideOf(line)

/** The file types `fs.readImage` draws, by extension. */
const imagePath = /\.(png|jpe?g|webp|gif)$/i

/** A file whose new version is an image the workspace still holds: added, modified or renamed, never deleted. */
const isDrawnImage = (file: FileRow): boolean => file.binary && file.status !== 'deleted' && imagePath.test(file.path)

/** The images of a change set not read yet: each starts a read, and holds an empty entry until it answers. */
const imageReads = (input: { readonly threadId: string; readonly diff: ThreadDiff; readonly held: ReviewModel['images'] }) => {
  const missing = input.diff.files.filter(file => file.hunks.length === 0 && isDrawnImage(file) && input.held[file.path] === undefined)
  return {
    images: { ...input.held, ...Object.fromEntries(missing.map(file => [file.path, { src: '', bytes: 0, error: '' }])) },
    reads: missing.map(file => LoadImage.make({ threadId: input.threadId, path: file.path })),
  }
}

/** One comment under its line: who wrote it, and whether it reached the agent yet. */
const commentView = ReviewDef.fragment((h, comment: CommentRow) =>
  h.div
    .attr('data-comment', comment.id)
    .class(styles.comment)
    .children(h.span.class(styles.commentHead).children('Pending'), h.p.class(styles.commentBody).children(comment.comment)),
)

/** The one-line input a clicked line opens: Comment (or Enter) posts it, Escape closes it without a write. */
const editorView = ReviewDef.fragment((h, model: ReviewModel) =>
  h.form
    .attr('data-review-editor', '')
    .class(styles.editor)
    .on('submit', () => ReviewMessage.SubmittedComment())
    .on('keydown', ({ key }) => (key === 'Escape' ? ReviewMessage.ClosedEditor() : undefined), { preventDefault: true })
    .children(
      h.input
        .attr('id', 'review-line-comment')
        .attr('type', 'text')
        .attr('aria-label', 'Comment on this line')
        .attr('autocomplete', 'off')
        .class(styles.input)
        .value(model.draft)
        .on('input', ({ value }) => ReviewMessage.DraftedComment({ body: value })),
      h.div.class(styles.editorActions).children(
        Button(h, { props: { type: 'button', disabled: model.busy || model.draft.trim() === '' }, onPress: ReviewMessage.SubmittedComment() })
          .attr('id', 'review-line-comment-add')
          .class(buttonClasses.primarySm)
          .children('Comment'),
        Button(h, { props: { type: 'button' }, onPress: ReviewMessage.ClosedEditor() })
          .attr('id', 'review-line-comment-cancel')
          .class(buttonClasses.ghostSm)
          .children('Cancel'),
      ),
    ),
)

/** The comment input and the comments of one line, drawn under it; nothing at all for a line with neither. */
const lineFoot = ReviewDef.fragment((h, model: ReviewModel, file: FileRow, line: LineRow) => {
  const comments = commentsOn(model.comments ?? [], file, line)
  const editing = isEditing(model, file, line)
  if (!editing && comments.length === 0) return []
  return [editing ? editorView(h, model) : null, ...comments.map(comment => commentView(h, comment))]
})

/** A line's key in its file's tones: a deleted line by its old number, any other by its new one. */
const toneKey = (line: LineRow) => (line.kind === 'delete' ? `o${line.oldLine}` : `n${line.newLine}`)

/** Each side of a file's hunks as one text to colour: the old side for deleted lines, the new side for the rest. */
const toneSources = (file: FileRow): ReadonlyArray<ToneSource> => {
  const lines = file.hunks.flatMap(hunk => hunk.lines)
  const old = lines.filter(line => line.kind !== 'add')
  const next = lines.filter(line => line.kind !== 'delete')
  return [
    { path: file.path, keys: old.map(line => `o${line.oldLine}`), text: old.map(line => line.text).join('\n') },
    { path: file.path, keys: next.map(line => `n${line.newLine}`), text: next.map(line => line.text).join('\n') },
  ]
}

/** The change set's text the highlighter knows the language of, in one command: a file it has no grammar for stays plain. */
const highlightRead = (diff: ThreadDiff) =>
  HighlightDiff.make({
    sources: diff.files.filter(file => file.hunks.length > 0 && Highlight.languageOf(file.path) !== undefined).flatMap(toneSources),
  })

/**
 * A line's text in the highlighter's colours, the words that changed against its pair marked over them (GitHub's diff:
 * syntax colours under a quiet tint). Tokens that no longer spell the line are dropped for its plain text.
 */
const textParts = (h: Html.H<typeof ReviewMessage.Type>, line: Pick<LineRow, 'kind' | 'text'>, range: Range | undefined, tokens: Tokens | undefined) => {
  if (line.text === '') return [' ']
  const coloured = tokens !== undefined && tokens.map(token => token.text).join('') === line.text ? tokens : [{ text: line.text, tone: null }]
  const marked = range !== undefined && range.end > range.start
  const pieces = Highlight.splitPieces({ tokens: coloured, ranges: marked ? [{ start: range.start, end: range.end, index: 0 }] : [] })
  const draw = (piece: (typeof pieces)[number]) =>
    piece.tone === null ? piece.text : h.span.attr('data-tone', piece.tone).class(Highlight.toneClasses[piece.tone]).children(piece.text)
  if (!marked) return pieces.map(draw)
  const first = pieces.findIndex(piece => piece.match !== null)
  const after = pieces.findLastIndex(piece => piece.match !== null) + 1
  return [
    ...pieces.slice(0, first).map(draw),
    h.span
      .attr('data-word', line.kind)
      .class(wordStyle[line.kind])
      .children(...pieces.slice(first, after).map(draw)),
    ...pieces.slice(after).map(draw),
  ]
}

/** The attributes every commentable line carries: what it anchors on, and the hook the annotations' comments plug into. */
const commentable = (input: { readonly file: FileRow; readonly line: LineRow; readonly editing: boolean }) => ({
  type: 'button',
  'data-line': String(numberOf(input.line)),
  'data-side': sideOf(input.line),
  'data-kind': input.line.kind,
  'data-editing': String(input.editing),
  'data-comment-hook': '',
  'aria-label': `Comment on ${sideOf(input.line)} line ${numberOf(input.line)} of ${input.file.path}`,
})

/** One unified line: both numbers, its sign and its text; a press opens its comment input. */
const lineButton = ReviewDef.fragment((h, model: ReviewModel, file: FileRow, line: LineRow, range: Range | undefined) => {
  const editing = isEditing(model, file, line)
  return h.button
    .attrs(commentable({ file, line, editing }))
    .class(editing ? styles.lineOn : lineStyle[line.kind])
    .on('click', () => ReviewMessage.OpenedEditor({ file: file.path, line: numberOf(line), side: sideOf(line) }))
    .children(
      h.span.class(numStyle[line.kind]).children(line.oldLine === null ? '' : String(line.oldLine)),
      h.span.class(numStyle[line.kind]).children(line.newLine === null ? '' : String(line.newLine)),
      h.span.class(styles.sign).children(sign[line.kind]),
      h.span
        .attr('data-line-text', '')
        .class(styles.text)
        .children(...textParts(h, line, range, model.tones[file.path]?.[toneKey(line)])),
    )
})

/** One side of a split row: the line's number on that side; the side a comment anchors on is a button. */
const splitCell = ReviewDef.fragment((h, model: ReviewModel, file: FileRow, entry: SplitRow['old'], side: Side, ranges: ReadonlyMap<number, Range>) => {
  if (entry === null) return h.div.attr('data-aside-empty', side).class(styles.cellEmpty)
  const line = entry.line
  const number = side === 'old' ? line.oldLine : line.newLine
  const children = [
    h.span.class(numStyle[line.kind]).children(number === null ? '' : String(number)),
    h.span.class(styles.sign).children(sign[line.kind]),
    h.span.class(styles.text).children(...textParts(h, line, ranges.get(entry.index), model.tones[file.path]?.[toneKey(line)])),
  ]
  if (sideOf(line) !== side)
    return h.div
      .attr('data-aside', side)
      .class(styles.cell)
      .children(...children)
  const editing = isEditing(model, file, line)
  return h.button
    .attrs(commentable({ file, line, editing }))
    .class(editing ? styles.lineOn : cellStyle[line.kind])
    .on('click', () => ReviewMessage.OpenedEditor({ file: file.path, line: numberOf(line), side }))
    .children(...children)
})

/** A hunk's rows: one line each when unified; when split, its runs paired old beside new. */
const hunkRows = ReviewDef.fragment((h, model: ReviewModel, file: FileRow, hunk: HunkRow) => {
  const ranges = wordRanges(hunk)
  if (model.layout === 'unified')
    return hunk.lines.map((line, index) =>
      h.div.class(styles.row).children(lineButton(h, model, file, line, ranges.get(index)), ...lineFoot(h, model, file, line)),
    )
  return splitRows(hunk).map(row =>
    h.div
      .class(styles.row)
      .children(
        h.div.class(styles.splitRow).children(splitCell(h, model, file, row.old, 'old', ranges), splitCell(h, model, file, row.new, 'new', ranges)),
        ...(row.old !== null && row.old.line.kind === 'delete' ? lineFoot(h, model, file, row.old.line) : []),
        ...(row.new === null ? [] : lineFoot(h, model, file, row.new.line)),
      ),
  )
})

/** One hunk: its header (marked while `n`/`p` are on it) and its rows. */
const hunkView = ReviewDef.fragment((h, model: ReviewModel, file: FileRow, hunk: HunkRow, index: number) => {
  const active = model.file === file.path && index === model.hunk
  return h.div
    .attr('data-hunk', String(index))
    .attr('data-active', String(active))
    .class(styles.hunk)
    .children(
      h.p
        .attr('data-hunk-head', '')
        .class(active ? styles.hunkHeadOn : styles.hunkHead)
        .children(hunk.header),
      ...hunkRows(h, model, file, hunk),
    )
})

/** The unchanged lines before hunk `index`: GitHub's expander row, then, once pressed and read, the lines themselves. */
const gapView = ReviewDef.fragment((h, model: ReviewModel, file: FileRow, index: number) => {
  const read = model.context[file.path]
  const gap = gapOf(file, index, totalOf(read))
  if (gap === null) return []
  const open = model.gaps.includes(gapKey(file.path, index))
  if (open && read !== undefined && read.error !== '')
    return [h.p.attr('data-review-gap-note', String(index)).class(styles.note).children('Unchanged lines not read: ', read.error)]
  if (open && read !== undefined)
    return read.lines.slice(gap.from - 1, gap.to).map((text, at) =>
      h.div
        .attr('data-review-gap-line', String(gap.from + at))
        .class(styles.lineStatic)
        .children(
          h.span.class(styles.num).children(String(gap.from + at + gap.offset)),
          h.span.class(styles.num).children(String(gap.from + at)),
          h.span.class(styles.sign).children(' '),
          h.span.class(styles.text).children(...textParts(h, { kind: 'context', text }, undefined, model.tones[file.path]?.[`n${gap.from + at}`])),
        ),
    )
  const count = gap.to - gap.from + 1
  return [
    h.button
      .attr('type', 'button')
      .attr('data-review-expand', String(index))
      .attr('aria-label', `Show ${TextKit.plural({ count, one: 'unchanged line' })} of ${file.path}`)
      .class(styles.expand)
      .on('click', () => ReviewMessage.ExpandedGap({ path: file.path, gap: index }))
      .children(
        h.span.class(classes(styles.icon, iconMasks.dots)).attr('aria-hidden', 'true'),
        open ? 'Reading…' : `Show ${TextKit.plural({ count, one: 'unchanged line' })}`,
      ),
  ]
})

/** A changed image as the workspace holds it, with its size; a failed read keeps the file's place and says why. */
const imageView = ReviewDef.fragment((h, model: ReviewModel, file: FileRow) => {
  const image = model.images[file.path]
  if (image !== undefined && image.error !== '') return h.p.attr('data-review-image-note', '').class(styles.note).children('Image not drawn: ', image.error)
  if (image === undefined || image.src === '') return h.p.attr('data-review-image-note', '').class(styles.note).children('Reading the image…')
  return h.figure
    .class(styles.imageFrame)
    .children(
      h.img.attr('data-review-image', file.path).attr('src', image.src).attr('alt', file.path).class(styles.image),
      h.figcaption.attr('data-review-image-size', '').class(styles.imageMeta).children(TextKit.bytes(image.bytes)),
    )
})

/** An open file's lines: every hunk with the expanders between them, or its image, or why there is no line. */
const bodyView = ReviewDef.fragment((h, model: ReviewModel, diff: ThreadDiff, file: FileRow) => {
  if (file.hunks.length === 0)
    return h.div.class(styles.fileBody).children(
      isDrawnImage(file)
        ? imageView(h, model, file)
        : h.p
            .attr('data-review-no-hunks', '')
            .class(styles.note)
            .children(file.binary ? 'Binary file: no line to comment on.' : 'No line change in this file.'),
      ...strandedComments(model.comments ?? [], file).map(comment => commentView(h, comment)),
    )
  return h.div
    .attr('data-review-hunks', file.path)
    .attr('role', 'group')
    .attr('aria-label', `Changes in ${file.path}`)
    .attr('tabindex', '0')
    .class(styles.fileBody)
    .children(
      ...file.hunks.flatMap((hunk, index) => [...gapView(h, model, file, index), hunkView(h, model, file, hunk, index)]),
      ...gapView(h, model, file, file.hunks.length),
      ...strandedComments(model.comments ?? [], file).map(comment => commentView(h, comment)),
    )
})

/** GitHub's five squares: how much of the file's change is added and how much deleted. */
const blocksView = (h: Html.H<typeof ReviewMessage.Type>, file: { readonly additions: number; readonly deletions: number }) =>
  h.span
    .class(styles.blocks)
    .attr('aria-hidden', 'true')
    .attr('data-blocks', '')
    .children(
      ...blocksOf(file.additions, file.deletions).map(block =>
        h.span.class(block === 'add' ? styles.blockAdd : block === 'del' ? styles.blockDel : styles.blockNone),
      ),
    )

/** The line the head opens a file at: the first added line of the hunk `n` is on, else where that hunk starts. */
const openLineOf = (file: FileRow, hunk: number): number => {
  const shown = file.hunks[hunk] ?? file.hunks[0]
  if (shown === undefined) return 1
  return shown.lines.find(line => line.kind === 'add')?.newLine ?? Math.max(1, shown.newStart)
}

/**
 * The head's open, VS Code's Open File on a diff editor: the file as the workspace holds it, through the opener a plugin
 * declares for its path (`PathOpener`). A deleted file has nothing to open, and nothing is drawn while no plugin opens a path.
 */
const openButton = ReviewDef.fragment((h, model: ReviewModel, file: FileRow) => {
  if (file.status === 'deleted') return []
  const line = openLineOf(file, model.file === file.path ? model.hunk : 0)
  const opening = pagePathOpeners.opening({ path: file.path, line, threadId: model.threadId })
  if (opening === undefined) return []
  return [
    h.button
      .attr('type', 'button')
      .attr('data-review-open', file.path)
      .attr('data-tip', opening.title)
      .attr('aria-label', `${opening.title}: ${file.path}:${String(line)}`)
      .class(styles.more)
      .on('click', () => ReviewMessage.OpenedFile({ command: opening.command.replace(/^page\./u, ''), input: opening.input }))
      .children(h.span.class(classes(styles.icon, iconMasks.file)).attr('aria-hidden', 'true')),
  ]
})

/**
 * The head's ⋯ and its menu: the entries plugins add to a file (`MenuItem` on `file`, VS Code's
 * `scm/resourceState/context`), filled with its path and the thread. Nothing is drawn while no plugin adds one.
 */
const fileMenu = ReviewDef.fragment((h, model: ReviewModel, file: FileRow) => {
  const entries = pageMenuItems.entries({ menu: 'file', facts: { path: file.path, threadId: model.threadId } })
  if (entries.length === 0) return []
  const open = model.menu === file.path
  const trigger = `review-file-menu-${file.fingerprint}`
  const button = MenuTrigger(h, {
    element: h.button
      .attr('type', 'button')
      .attr('id', trigger)
      .class(styles.more)
      .attr('data-file-menu', file.path)
      .attr('aria-label', `More actions for ${file.path}`),
    props: { open, popupId: 'review-file-menu' },
    onPress: ReviewMessage.ToggledFileMenu({ path: file.path }),
  }).children(h.span.class(classes(styles.icon, iconMasks.dots)).attr('aria-hidden', 'true'))
  if (!open) return [button]
  const picked = ({ value }: { readonly value: string }) => {
    const entry = entries.find(each => each.value === value)
    return entry === undefined ? undefined : ReviewMessage.PickedFileEntry(pageMenuItems.runArgs(entry))
  }
  return [
    button,
    Menu(h, {
      key: 'file-menu',
      props: {
        open: true,
        id: 'review-file-menu',
        triggerId: trigger,
        items: entries.map(entry => ({ value: entry.value, label: entry.label })),
        side: 'bottom',
        align: 'end',
      },
      onEmit: {
        Picked: picked,
        Highlighted: () => undefined,
        RequestedQuery: () => undefined,
        Settled: () => undefined,
        RequestedOpen: () => undefined,
        RequestedClose: () => ReviewMessage.ClosedFileMenu(),
      },
      view: menu =>
        menu.positioner(h.div.class(styles.menuPositioner)).children(
          menu
            .popup(h.div.class(styles.menuPopup))
            .attr('aria-label', `Actions for ${file.path}`)
            .children(
              ...entries.map(entry =>
                menu
                  .item({ element: h.div, value: entry.value })
                  .class(styles.menuEntry)
                  .attr('data-file-menu-item', entry.value)
                  .children(
                    h.span.class(iconMasks[entry.icon !== undefined && isMask(entry.icon) ? entry.icon : 'command']).attr('aria-hidden', 'true'),
                    h.span.class(classes(styles.menuLabel, truncate)).children(entry.label),
                  ),
              ),
            ),
        ),
    }),
  ]
})

/** One file of the list: its sticky head (fold, status, path, counts, open, menu, Viewed) over its lines while it is open. */
const fileView = ReviewDef.fragment((h, model: ReviewModel, diff: ThreadDiff, file: FileRow) => {
  const open = isOpen(model, file)
  return h.section
    .key(file.path)
    .attr('data-review-file', file.path)
    .attr('data-current', String(model.file === file.path))
    .attr('data-viewed', String(file.viewed))
    .attr('data-open', String(open))
    .attr('aria-label', file.path)
    .class(styles.fileBox)
    .children(
      h.div
        .attr('data-review-file-head', file.path)
        .class(open ? styles.fileHead : styles.fileHeadFolded)
        .children(
          h.button
            .attr('type', 'button')
            .attr('data-review-fold', file.path)
            .attr('aria-expanded', String(open))
            .attr('aria-label', `${open ? 'Fold' : 'Open'} ${file.path}`)
            .class(styles.fold)
            .on('click', () => ReviewMessage.ToggledFold({ path: file.path }))
            .children(h.span.class(classes(styles.foldIcon, iconMasks.chevronDown)).attr('aria-hidden', 'true')),
          h.span
            .attr('data-file-status', letter[file.status])
            .attr('aria-label', file.status)
            .class(classes(styles.status, statusStyle[file.status]))
            .children(letter[file.status]),
          // GitHub's order: the change's size beside the fold, then the path it is about.
          h.span
            .class(styles.headCounts)
            .children(
              ...(file.additions + file.deletions === 0
                ? []
                : [
                    h.span.class(classes(diffColors.added, styles.added)).children(`+${file.additions}`),
                    h.span.class(classes(diffColors.removed, styles.removed)).children(`−${file.deletions}`),
                    blocksView(h, file),
                  ]),
            ),
          h.span
            .attr('data-tip', pathText(file))
            .attr('data-tip-when', 'cut')
            .class(styles.headPath)
            .children(
              ...(file.status === 'renamed' && file.oldPath !== null
                ? [h.span.attr('data-file-old', '').class(styles.headDir).children(`${file.oldPath}\u00a0→\u00a0`)]
                : []),
              h.span.class(styles.headDir).children(dirOf(file.path)),
              h.span.class(styles.headName).children(nameOf(file.path)),
            ),
          ...openButton(h, model, file),
          ...fileMenu(h, model, file),
          h.label.class(file.viewed ? styles.viewedOn : styles.viewed).children(
            h.input
              .attr('type', 'checkbox')
              .attr('data-review-viewed', file.path)
              .attr('aria-keyshortcuts', 'v')
              .checked(file.viewed)
              .on('click', () => ReviewMessage.ToggledViewed({ path: file.path })),
            'Viewed',
          ),
        ),
      open && bodyView(h, model, diff, file),
    )
})

/** One file in the tree: its name, its five squares and its status letter (a check once viewed); right-click opens its menu. */
const treeRow = ReviewDef.fragment((h, model: ReviewModel, file: FileRow) =>
  h.li
    .key(file.path)
    .class(styles.treeItem)
    .children(
      h.button
        .attr('type', 'button')
        .attr('data-file', file.path)
        .attr('data-selected', String(model.file === file.path))
        .attr('data-binary', String(file.binary))
        .attr('data-viewed', String(file.viewed))
        .attr('data-tip', pathText(file))
        .attr('data-tip-when', 'cut')
        .attr('aria-current', model.file === file.path ? 'true' : 'false')
        .class(model.file === file.path ? styles.treeRowOn : styles.treeRow)
        .on('click', () => ReviewMessage.SelectedFile({ path: file.path }))
        .on(
          'contextmenu',
          () =>
            pageMenuItems.entries({ menu: 'file', facts: { path: file.path, threadId: model.threadId } }).length === 0
              ? undefined
              : ReviewMessage.ToggledFileMenu({ path: file.path }),
          { preventDefault: true },
        )
        .children(
          h.span.class(classes(styles.icon, iconMasks.file)).attr('aria-hidden', 'true'),
          h.span.class(file.viewed ? styles.nameViewed : styles.name).children(nameOf(file.path)),
          file.viewed
            ? h.span.attr('aria-label', 'viewed').class(classes(styles.check, iconMasks.check)).attr('data-file-status', 'viewed')
            : h.span
                .attr('data-file-status', letter[file.status])
                .attr('aria-label', file.status)
                .class(classes(styles.status, statusStyle[file.status]))
                .children(letter[file.status]),
        ),
    ),
)

/** A folder's list holds the lists of its folders, so its own type is named here: an inferred one would be circular. */
type FolderList = Html.Element<typeof ReviewMessage.Type, never, Html.EventsOf<'ul'>, HTMLUListElement, 'ul'>

/** One level of the tree: its folders (one-child chains read as one row) first, then the files that sit in it. */
const folderView = ReviewDef.fragment((h, model: ReviewModel, folder: Folder, prefix: string): FolderList =>
  h.ul.class(prefix === '' ? styles.tree : styles.treeIn).children(
    ...byName(folder).map(([name, child]) => {
      const path = prefix === '' ? name : `${prefix}/${name}`
      const open = !model.dirs.includes(path)
      return h.li
        .key(path)
        .attr('data-dir', path)
        .class(styles.folder)
        .children(
          h.button
            .attr('type', 'button')
            .attr('data-dir-toggle', path)
            .attr('aria-expanded', String(open))
            .class(styles.folderRow)
            .on('click', () => ReviewMessage.ToggledDir({ path }))
            .children(
              h.span.class(classes(styles.foldIcon, iconMasks.chevronDown)).attr('aria-hidden', 'true'),
              h.span.class(classes(styles.icon, iconMasks.folder)).attr('aria-hidden', 'true'),
              h.span.class(styles.name).children(name),
            ),
          open && folderView(h, model, child, path),
        )
    }),
    ...filesByName(folder).map(file => treeRow(h, model, file)),
  ),
)

/** GitHub's toolbar: the file count, the review's progress, the totals, then Unified and Split. */
const summaryView = ReviewDef.fragment((h, model: ReviewModel, diff: ThreadDiff) => {
  const viewed = diff.files.filter(file => file.viewed).length
  const files = TextKit.plural({ count: diff.stats.files, one: 'file' })
  return h.div
    .attr('id', 'review-header')
    .attr('data-review-stats', '')
    .class(styles.summary)
    .children(
      h.button
        .attr('type', 'button')
        .attr('data-review-tree-toggle', '')
        .attr('aria-expanded', String(model.treeOpen))
        .class(styles.treeToggle)
        .on('click', () => ReviewMessage.ToggledTree())
        .children(h.span.class(classes(styles.icon, iconMasks.folder)).attr('aria-hidden', 'true'), files),
      h.span.class(styles.count).children(files),
      ...(diff.files.length === 0
        ? []
        : [
            h.span.class(styles.progress).children(
              h.span.attr('data-review-progress', '').children(`${viewed} of ${diff.files.length} viewed`),
              h.span
                .class(styles.track)
                .attr('aria-hidden', 'true')
                .children(h.span.class(styles.trackFill).style({ width: `${Math.round((viewed / diff.files.length) * 100)}%` })),
            ),
          ]),
      h.span
        .class(styles.progress)
        .attr(
          'data-tip',
          diff.revision !== undefined
            ? `Revision ${diff.revision.slice(0, 12)} against its parent`
            : diff.base === ''
              ? 'No base revision'
              : `Against ${diff.base.slice(0, 12)}`,
        )
        .children(
          h.span.class(classes(diffColors.added, styles.added)).children(`+${diff.stats.additions}`),
          h.span.class(classes(diffColors.removed, styles.removed)).children(`−${diff.stats.deletions}`),
          blocksView(h, { additions: diff.stats.additions, deletions: diff.stats.deletions }),
        ),
      ...(diff.stats.binary === 0 ? [] : [h.span.class(styles.aside).children(`${diff.stats.binary} binary`)]),
      h.span
        .class(styles.aside)
        .children(diff.revision !== undefined ? `revision ${diff.revision.slice(0, 12)}` : diff.base === '' ? 'no base' : `base ${diff.base.slice(0, 12)}`),
      ...(diff.repos.length === 0
        ? []
        : [h.span.class(styles.aside).children(TextKit.plural({ count: diff.repos.length, one: 'repository', many: 'repositories' }))]),
      h.div.class(styles.summaryEnd).children(
        h.div
          .attr('data-review-layout-toggle', '')
          .class(styles.layouts)
          .children(
            Button(h, { props: { type: 'button' }, onPress: ReviewMessage.ToggledLayout({ layout: 'unified' }) })
              .attr('data-review-layout', 'unified')
              .attr('aria-pressed', String(model.layout === 'unified'))
              .class(model.layout === 'unified' ? buttonClasses.secondarySm : buttonClasses.ghostSm)
              .children('Unified'),
            Button(h, { props: { type: 'button' }, onPress: ReviewMessage.ToggledLayout({ layout: 'split' }) })
              .attr('data-review-layout', 'split')
              .attr('aria-pressed', String(model.layout === 'split'))
              .class(model.layout === 'split' ? buttonClasses.secondarySm : buttonClasses.ghostSm)
              .children('Split'),
          ),
      ),
    )
})

/**
 * The lane a pane scrolls in: the nearest ancestor that scrolls vertically. A reveal moves that one element's
 * `scrollTop`, so a key in a docked pane never scrolls the window and the Review pane beside it keeps its place.
 */
const laneOf = (from: Element): HTMLElement | null => {
  for (let node = from.parentElement; node !== null; node = node.parentElement) {
    if (!(node instanceof HTMLElement)) continue
    const overflowY = getComputedStyle(node).overflowY
    if ((overflowY === 'auto' || overflowY === 'scroll') && node.scrollHeight > node.clientHeight + 1) return node
  }
  return null
}

/** A revealed head keeps this much room from the lane's edge. */
const revealMargin = 8

/**
 * Brings the place a key moved to into the lane: a file's head to the top (GitHub's jump to a file), or a hunk's header
 * by the smallest scroll that shows it under its file's sticky head. No motion, no focus move.
 */
const reveal = (element: Element, args: { readonly file: string; readonly hunk: number; readonly to: 'file' | 'hunk' }): void => {
  const box = [...element.querySelectorAll('[data-review-file]')].find(node => node.getAttribute('data-review-file') === args.file)
  if (box === undefined) return
  const lane = laneOf(element)
  if (lane === null) return
  const laneBox = lane.getBoundingClientRect()
  if (args.to === 'file') {
    lane.scrollTop += box.getBoundingClientRect().top - laneBox.top - revealMargin
    return
  }
  const header = box.querySelector(`[data-hunk="${args.hunk}"] [data-hunk-head]`)
  if (header === null) return
  const head = box.querySelector('[data-review-file-head]')?.getBoundingClientRect().height ?? 0
  const target = header.getBoundingClientRect()
  const top = laneBox.top + head + revealMargin
  const delta = target.top < top ? target.top - top : target.bottom > laneBox.bottom - revealMargin ? target.bottom - laneBox.bottom + revealMargin : 0
  if (delta !== 0) lane.scrollTop += delta
}

/**
 * Reveals the place once a key or a tree row moved it: the panel's `reveal` counter grows only then, so loading the change
 * set or a comment that reloads it never jumps the reviewer's place. It reads the layout and never focuses anything.
 */
export const RevealHunk = Mount.make(
  'ReviewRevealHunk',
  { args: { file: Schema.String, hunk: Schema.Int, to: Schema.Literals(['file', 'hunk']), reveal: Schema.Int } },
  (element: Element, args, changes) =>
    Effect.gen(function* () {
      let moved = args.reveal
      yield* Stream.runForEach(changes, next =>
        Effect.sync(() => {
          if (next.reveal <= moved) return
          moved = next.reveal
          reveal(element, next)
        }),
      )
    }).pipe(Effect.as(Component.noop)),
)

/** The panel's own keys: `j`/`k` files, `n`/`p` (and `N`) hunks, `v` Viewed, `/` the filter. */
const panelKey = (input: { readonly key: string; readonly shift: boolean; readonly current: string }) => {
  if (input.key === 'v' && input.current !== '') return ReviewMessage.ToggledViewed({ path: input.current })
  if (input.key === 'j' || input.key === 'k') return ReviewMessage.MovedFile({ delta: input.key === 'j' ? 1 : -1 })
  if (input.key === 'n') return ReviewMessage.MovedHunk({ delta: input.shift ? -1 : 1 })
  if (input.key === 'N' || input.key === 'p') return ReviewMessage.MovedHunk({ delta: -1 })
  if (input.key === '/') return ReviewMessage.FocusedFilter()
  return undefined
}

/** The panel's one line for a state without a diff: no thread, or a workspace the change set cannot be read from. */
const noteView = ReviewDef.fragment((h, id: string, text: string) => h.p.attr('data-review-note', id).class(settingsNote).children(text))

/** The model moved to one file's head: the keys act on it and the lane scrolls to it. */
const atFile = (model: ReviewModel, path: string) => ({ file: path, hunk: 0, revealTo: 'file' as const, reveal: model.reveal + 1 })

/** The next hunk `delta` away: inside the current file, else the nearest open file with lines that way, wrapping. */
const hunkMove = (model: ReviewModel, diff: ThreadDiff, delta: number) => {
  const files = shownFiles(diff, model.filter)
  const at = files.findIndex(file => file.path === model.file)
  const current = files[at]
  const next = model.hunk + delta
  if (current !== undefined && isOpen(model, current) && next >= 0 && next < current.hunks.length)
    return { hunk: next, revealTo: 'hunk' as const, reveal: model.reveal + 1 }
  for (let step = 1; step <= files.length; step++) {
    const candidate = files[(((Math.max(at, 0) + delta * step) % files.length) + files.length) % files.length]
    if (candidate === undefined || !isOpen(model, candidate) || candidate.hunks.length === 0) continue
    return { file: candidate.path, hunk: delta > 0 ? 0 : candidate.hunks.length - 1, revealTo: 'hunk' as const, reveal: model.reveal + 1 }
  }
  return {}
}

const focusFilter = HtmlCommand.focus(FilterField, () => ReviewMessage.Focused())

/**
 * Files whose end left through the top of their lane, as the reader scrolls down past them. A file leaving through the
 * bottom (scrolling back up) is not read through. Without an observer (a test's DOM) nothing is reported.
 */
const scrolledPast = Stream.callback<string>(queue =>
  Effect.gen(function* () {
    if (!('IntersectionObserver' in globalThis && 'MutationObserver' in globalThis && 'document' in globalThis)) return
    const observer = yield* Effect.acquireRelease(
      Effect.sync(
        () =>
          new IntersectionObserver(entries => {
            for (const entry of entries) {
              const path = entry.target.getAttribute('data-review-file')
              if (entry.isIntersecting || path === null) continue
              const lane = laneOf(entry.target)
              const top = lane === null ? 0 : lane.getBoundingClientRect().top
              if (entry.boundingClientRect.bottom <= top + 1) Queue.offerUnsafe(queue, path)
            }
          }),
      ),
      each => Effect.sync(() => each.disconnect()),
    )
    const watched = new Set<Element>()
    const scan = () => {
      for (const node of document.querySelectorAll('[data-review-file]')) {
        if (watched.has(node)) continue
        watched.add(node)
        observer.observe(node)
      }
    }
    scan()
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const mutations = new MutationObserver(scan)
        mutations.observe(document.body, { childList: true, subtree: true })
        return mutations
      }),
      mutations => Effect.sync(() => mutations.disconnect()),
    )
  }).pipe(Effect.andThen(Effect.never)),
).pipe(Stream.map(path => ReviewMessage.ScrolledPast({ path })))

export const ReviewNoDeps = ReviewDef.make({
  init: $ =>
    $.set({
      threadId: '',
      diff: null,
      file: '',
      layout: 'unified',
      hunk: 0,
      reveal: 0,
      revealTo: 'file',
      editing: null,
      draft: '',
      note: '',
      error: '',
      busy: false,
      images: {},
      menu: '',
      filter: '',
      fold: {},
      treeOpen: false,
      dirs: [],
      gaps: [],
      context: {},
      comments: null,
      tones: {},
      markViewedOnScroll: false,
    }).run(
      LoadThreadDiff.make(),
      reviewUrl.load(values => ReviewMessage.ReadUrl(values)),
    ),
  update: {
    Loaded: ($, { diff, comments, markViewedOnScroll }) => {
      const file = diff.files.some(known => known.path === $.model.file)
        ? $.model.file
        : ((shownFiles(diff, '').find(known => !known.viewed) ?? shownFiles(diff, '')[0])?.path ?? '')
      const { images, reads } = imageReads({ threadId: diff.threadId, diff, held: $.model.images })
      return $.evolve({
        threadId: diff.threadId,
        diff,
        comments: comments === null ? null : [...comments],
        file,
        editing: null,
        draft: '',
        note: '',
        error: '',
        busy: false,
        images,
        markViewedOnScroll: markViewedOnScroll ?? $.model.markViewedOnScroll,
      }).run(...reads, highlightRead(diff))
    },
    Refused: ($, { hint }) => $.evolve({ diff: null, note: hint, error: '', busy: false }),
    SelectedFile: ($, { path }) => $.evolve({ ...atFile($.model, path), fold: { ...$.model.fold, [path]: true }, treeOpen: false }),
    MovedFile: ($, { delta }) => {
      const files = $.model.diff === null ? [] : shownFiles($.model.diff, $.model.filter)
      if (files.length === 0) return $
      const at = files.findIndex(file => file.path === $.model.file)
      const next = files[at === -1 ? (delta > 0 ? 0 : files.length - 1) : (((at + delta) % files.length) + files.length) % files.length]
      return next === undefined ? $ : $.evolve(atFile($.model, next.path))
    },
    MovedHunk: ($, { delta }) => ($.model.diff === null ? $ : $.evolve(hunkMove($.model, $.model.diff, delta))),
    ToggledFold: ($, { path }) => {
      const file = $.model.diff?.files.find(known => known.path === path)
      return file === undefined ? $ : $.evolve({ fold: { ...$.model.fold, [path]: !isOpen($.model, file) } })
    },
    FilteredFiles: ($, { query }) => $.evolve({ filter: query }).run(reviewUrl.save({ q: query })),
    ReadUrl: ($, { q }) => $.evolve({ filter: q }),
    FocusedFilter: $ => $.evolve({ treeOpen: true }).run(focusFilter),
    Focused: $ => $,
    ToggledTree: $ => $.evolve({ treeOpen: !$.model.treeOpen }),
    ToggledDir: ($, { path }) => $.evolve({ dirs: $.model.dirs.includes(path) ? $.model.dirs.filter(dir => dir !== path) : [...$.model.dirs, path] }),
    ExpandedGap: ($, { path, gap }) => {
      const key = gapKey(path, gap)
      const gaps = $.model.gaps.includes(key) ? $.model.gaps : [...$.model.gaps, key]
      if ($.model.context[path] !== undefined) return $.evolve({ gaps })
      return $.evolve({ gaps }).run(LoadContext.make({ threadId: $.model.threadId, path }))
    },
    // The whole new file coloured at once: its unchanged lines, and its added lines read in the file's full grammar state.
    ContextLoaded: ($, { path, lines }) => {
      const read = $.evolve({ context: { ...$.model.context, [path]: { lines, error: '' } } })
      if (Highlight.languageOf(path) === undefined) return read
      return read.run(HighlightDiff.make({ sources: [{ path, keys: lines.map((_, at) => `n${at + 1}`), text: lines.join('\n') }] }))
    },
    Toned: ($, { tones }) =>
      $.evolve({
        tones: { ...$.model.tones, ...Record.map(tones, (lines, path) => ({ ...$.model.tones[path], ...lines })) },
      }),
    ContextFailed: ($, { path, message }) => $.evolve({ context: { ...$.model.context, [path]: { lines: [], error: message } } }),
    ToggledLayout: ($, { layout }) => $.evolve({ layout }),
    // Without the annotations plugin a line has nowhere to keep a comment: no input opens.
    OpenedEditor: ($, { file, line, side }) => ($.model.comments === null ? $.evolve({}) : $.evolve({ editing: { file, line, side }, draft: '', error: '' })),
    ClosedEditor: $ => $.evolve({ editing: null, draft: '' }),
    ToggledFileMenu: ($, { path }) => $.evolve({ menu: $.model.menu === path ? '' : path }),
    ClosedFileMenu: $ => $.evolve({ menu: '' }),
    PickedFileEntry: ($, { command, input }) => $.evolve({ menu: '' }).emit(IslandEvents.RunCommand({ command, input })),
    OpenedFile: ($, { command, input }) => $.evolve({}).emit(IslandEvents.RunCommand({ command, input })),
    DraftedComment: ($, { body }) => $.evolve({ draft: body }),
    SubmittedComment: $ => {
      const editing = $.model.editing
      const body = $.model.draft.trim()
      // Enter and the button both reach this message, and a write already in flight owns the line until it answers.
      if (editing === null || body === '' || $.model.busy) return $.evolve({})
      const text = lineTextOf($.model.diff, editing)
      const comment = Comment.make({ threadId: $.model.threadId, file: editing.file, line: editing.line, side: editing.side, text, body })
      return $.evolve({ busy: true, error: '' }).run(comment)
    },
    Commented: $ => $.evolve({ busy: false, editing: null, draft: '' }).run(LoadThreadDiff.make()),
    Failed: ($, { message }) => $.evolve({ busy: false, error: message }),
    ToggledViewed: ($, { path }) => {
      const diff = $.model.diff
      const file = diff?.files.find(known => known.path === path)
      if (diff === null || file === undefined) return $.evolve({})
      const viewed = !file.viewed
      const next = withViewed(diff, [path], viewed)
      // A hand fold gives way to the mark: viewed folds the file, unviewed opens it (GitHub).
      const fold = Record.remove($.model.fold, path)
      const mark = MarkViewed.make({ threadId: $.model.threadId, files: [{ path, fingerprint: file.fingerprint }], viewed })
      if (!viewed || path !== $.model.file) return $.evolve({ diff: next, fold, error: '' }).run(mark)
      // Marking the current file viewed moves on to the next one left to read, as GitHub collapses it and scrolls on.
      const shown = nextUnviewed(next.files, path)
      if (shown === path) return $.evolve({ diff: next, fold, error: '' }).run(mark)
      return $.evolve({ diff: next, fold, error: '', ...atFile($.model, shown), editing: null, draft: '' }).run(mark)
    },
    MarkedViewed: $ => $.evolve({}),
    // Read through, so viewed; it stays open where it is, so folding it never pulls the lines being read upward.
    ScrolledPast: ($, { path }) => {
      const diff = $.model.diff
      const file = diff?.files.find(known => known.path === path)
      if (!$.model.markViewedOnScroll || diff === null || file === undefined || file.viewed) return $.evolve({})
      const mark = MarkViewed.make({ threadId: $.model.threadId, files: [{ path, fingerprint: file.fingerprint }], viewed: true })
      return $.evolve({ diff: withViewed(diff, [path], true), fold: { ...$.model.fold, [path]: true } }).run(mark)
    },
    ImageLoaded: ($, { path, src, bytes }) => $.evolve({ images: { ...$.model.images, [path]: { src, bytes, error: '' } } }),
    ImageFailed: ($, { path, message }) => $.evolve({ images: { ...$.model.images, [path]: { src: '', bytes: 0, error: message } } }),
    ViewedFailed: ($, { message, paths, viewed }) => {
      const diff = $.model.diff
      if (diff === null) return $.evolve({ error: message })
      return $.evolve({ error: message, diff: withViewed(diff, paths, viewed) })
    },
  },
  subscriptions: ({ model }) => [
    Subscription.make('reviewUrl', reviewUrl.changes.pipe(Stream.map(values => ReviewMessage.ReadUrl(values)))),
    model.markViewedOnScroll ? Subscription.make('scrolledPast', model.threadId, () => scrolledPast) : false,
  ],
  view: (h, model) => {
    const key = { 'data-review-panel': '' }
    const diff = model.diff
    if (diff === null)
      return h.section
        .attrs(key)
        .class(settingsPanel)
        .children(
          model.error !== ''
            ? h.p.attr('data-review-error', '').attr('role', 'alert').class(inlineError).children(model.error)
            : model.note === ''
              ? []
              : noteView(h, 'no-thread', model.note),
        )
    // A thread without a workspace has no change set at all: the panel's empty state, its note in plain words.
    if (diff.source === 'none')
      return h.section
        .attrs(key)
        .class(panelClasses.page)
        .children(
          PanelParts.empty(h, {
            icon: panelIcons.branch,
            title: 'No workspace yet',
            text: (diff.note ?? 'This thread has no change set yet.').replaceAll('`', ''),
            marker: 'data-review-empty',
          }),
        )
    const files = shownFiles(diff, model.filter)
    const shownSet = new Set(files.map(file => file.path))
    return (
      h.section
        .attrs(key)
        .attr('aria-busy', String(model.busy))
        .attr('data-review-current', model.file)
        // The keys are the panel's, never the page's: the section takes the keydown of anything focused inside it.
        .on('keydown', ({ key, shift, editable }) => (editable ? undefined : panelKey({ key, shift, current: model.file })), { preventDefault: true })
        .class(classes(settingsPanel, styles.panel))
        .children(
          model.error === ''
            ? h.p.attr('data-review-error', '')
            : h.p.attr('data-review-error', '').attr('role', 'alert').class(inlineError).children(model.error),
          summaryView(h, model, diff),
          ...(diff.truncated ? [h.p.attr('data-review-truncated', '').class(styles.subtle).children('A large change: only its first files are listed.')] : []),
          h.div
            .attr('data-review-body', '')
            .class(styles.layout)
            .children(
              h.div
                .attr('data-review-side', '')
                .attr('data-open', String(model.treeOpen))
                .class(model.treeOpen ? styles.side : styles.sideClosed)
                .children(
                  h.input
                    .attr('type', 'search')
                    .attr('data-page-search', '')
                    .attr('data-review-filter', '')
                    .attr('placeholder', 'Filter files')
                    .attr('aria-label', 'Filter changed files')
                    .attr('aria-keyshortcuts', '/')
                    .attr('autocomplete', 'off')
                    .ref(FilterField)
                    .class(styles.filter)
                    .value(model.filter)
                    .on('input', ({ value }) => ReviewMessage.FilteredFiles({ query: value }))
                    .on('keydown', ({ key }) => (key === 'Escape' ? ReviewMessage.FilteredFiles({ query: '' }) : undefined)),
                  h.nav
                    .attr('data-review-tree', '')
                    .attr('aria-label', 'Changed files')
                    .children(
                      files.length === 0
                        ? noteView(h, 'no-match', diff.files.length === 0 ? 'No changed file.' : 'No file matches.')
                        : folderView(h, model, folderOf(diff.files.filter(file => shownSet.has(file.path))), ''),
                    ),
                ),
              h.div
                .attr('data-review-files', '')
                .class(styles.files)
                .onMount(RevealHunk({ file: model.file, hunk: model.hunk, to: model.revealTo, reveal: model.reveal }).pipe(Mount.map(() => Component.noop)))
                .children(
                  ...(files.length === 0
                    ? [noteView(h, 'no-file', diff.files.length === 0 ? 'No changed file.' : 'No file matches the filter.')]
                    : files.map(file => fileView(h, model, diff, file))),
                ),
            ),
        )
    )
  },
})

/** What the panel tells the shell: the one upward event an island has. */
export const ReviewEvents = IslandEvents

/** Review on Effect UI: its Commands read and write through the page's connection, provided by the island. */
export const Review = ReviewNoDeps.pipe(
  Component.provide([LoadThreadDiff.layer, Comment.layer, MarkViewed.layer, LoadImage.layer, LoadContext.layer, HighlightDiff.layer], { local: true }),
)

export default { component: Review, events: ReviewEvents } satisfies IslandModule
