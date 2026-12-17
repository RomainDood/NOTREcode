import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { type AlertDialogParts, Button, Dialog } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents, IslandInstance, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, srOnly } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { markdownNodes } from '@notrecode/web-plugin/markdown'
import { prose as markdownProse } from '@notrecode/web-plugin/markdown-blocks'
import { panelClasses, panelIcons, PanelParts } from '@notrecode/web-plugin/panel'
import { SelectField } from '@notrecode/web-plugin/select-field'
import { PanelUrl } from '@notrecode/web-plugin/url-state'
import { Context, Effect, Option, Schema, Stream } from 'effect'
import { type Artifact, Artifact as ArtifactSchema, artifactsGet, artifactsList, artifactsMedia, type MediaItem } from '../contracts.ts'
import { isTextual } from '../sniff.ts'
import { deliverablesThreadParam } from '../ui-metadata.ts'
import { sandboxedPage } from './sandboxed-page.ts'

/**
 * The Deliverables panel (`VISION.md` line 118, "a view of deliverables"): the stored files of one thread, or of the
 * whole installation when the panel carries no thread, grouped by the day they were stored, newest first, as a
 * thumbnail grid. Every card shows a real preview — an image's server thumbnail, the start of a rendered Markdown note —
 * and the conversation and message it came from; pressing the card opens the lightbox (← and → walk the grid, Escape
 * closes), pressing the source opens the thread at that message (Cmd/Ctrl-click or a middle click opens a new tab).
 *
 * The layout replicates Google Photos' and Apple Photos' day-grouped library (sticky day headers, uniform cards, a
 * lightbox that steps through the filtered set), Slack's files view and Linear's attachments (the source conversation
 * and message on each item) and Figma's file browser (one real preview per file kind, compact icon cards for what has
 * no image). It reads `artifacts.list` for the stored files, `artifacts.media` for each file's source message and
 * `artifacts.get` for its preview and read handle; it writes nothing (storing a deliverable is the agent's call and
 * deleting one is the person's decision, made in the thread).
 *
 * The kind filter, the thread filter, the name filter and the open item live in the URL per panel (`PanelUrl`), so
 * two panels keep their own view and a link opens the same filtered grid.
 */

/** How many files one page asks for: enough for a dense grid of days, small enough to draw at once. */
const pageSize = 60

/** How many items `artifacts.media` reads to find each stored file's source message. */
const mediaLimit = 2000

/** How much text a lightbox preview reads: a page or a long note, not a download through the connection. */
const previewChars = 200_000

/** How much of a Markdown note the card reads for its excerpt. */
const excerptChars = 1_200

/** How often an open panel re-reads its thread, so a deliverable stored while the reader watches appears. */
const refreshEvery = '15 seconds'

/** Thumbnails read per batch: a few rows of the grid, not the whole page at once. */
const thumbBatch = 12

/** Markdown excerpts read per batch: rendering costs more than an image tag. */
const excerptBatch = 6

const KindFilter = Schema.Literals(['', 'image', 'markdown', 'page', 'file'])
type KindFilter = typeof KindFilter.Type

/** The panel's shareable state: the type filter, the thread filter, the name filter and the open lightbox item. */
export const deliverablesUrl = PanelUrl.make({
  plugin: 'artifacts',
  fields: {
    kind: KindFilter,
    thread: Schema.String,
    q: Schema.String,
    open: Schema.String,
  },
  defaults: { kind: '', thread: '', q: '', open: '' },
})

const UrlValues = Schema.Struct({
  kind: KindFilter,
  thread: Schema.String,
  q: Schema.String,
  open: Schema.String,
})

/** One page of `artifacts.list` as the panel and its poll read it. */
type Page = {
  readonly artifacts: ReadonlyArray<Artifact>
  readonly next: string | null | undefined
  readonly totalBytes: number
}

/** Where one stored file came from: the conversation and message the media index points at. */
const DeliverableSource = Schema.Struct({
  uri: Schema.String,
  thread: Schema.String,
  threadTitle: Schema.String,
  messageId: Schema.String,
  turn: Schema.Int,
  senderId: Schema.String,
  senderKind: Schema.String,
  at: Schema.Int,
})
type DeliverableSource = typeof DeliverableSource.Type

/** What a lightbox preview draws: an image, rendered Markdown, a sandboxed page, text, or no preview. */
export const ArtifactPreview = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(['image', 'markdown', 'html', 'text', 'file']),
  name: Schema.String,
  /** The artifact itself: a deep link can open it before its page of `artifacts.list` is loaded. */
  artifact: ArtifactSchema,
  /** The read handle's path: `artifacts.open` redeems it on the server, so no byte reaches the page unauthorized. */
  href: Schema.String,
  /** An image's bytes as a `data:` URL, read through `artifacts.get`: authorized, and no route the page must reach. */
  src: Schema.NullOr(Schema.String),
  text: Schema.NullOr(Schema.String),
  truncated: Schema.Boolean,
})
export type ArtifactPreview = typeof ArtifactPreview.Type

/** The image types the artifacts route serves inline (`../http-mount.ts`): no other one is an image. */
const imageTypes: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

type PreviewKind = ArtifactPreview['kind']

const baseType = (mediaType: string): string => (mediaType.split(';')[0] ?? '').trim().toLowerCase()

const kindOf = (artifact: Pick<Artifact, 'mediaType' | 'name'>): PreviewKind => {
  const type = baseType(artifact.mediaType)
  const name = (artifact.name ?? '').toLowerCase()
  if (imageTypes.has(type)) return 'image'
  if (type === 'text/markdown' || type === 'text/x-markdown' || name.endsWith('.md') || name.endsWith('.markdown')) return 'markdown'
  if (type === 'text/html' || name.endsWith('.html') || name.endsWith('.htm')) return 'html'
  return isTextual(artifact.mediaType) ? 'text' : 'file'
}

/** The four type buckets the filter offers: every image, every Markdown note, every HTML page, everything else. */
const bucketOf = (kind: PreviewKind): Exclude<KindFilter, ''> => {
  if (kind === 'image') return 'image'
  if (kind === 'markdown') return 'markdown'
  if (kind === 'html') return 'page'
  return 'file'
}

/** The source messages of the stored files, keyed by artifact URI (newest message first, as `artifacts.media` orders). */
const sourcesOf = (items: ReadonlyArray<MediaItem>) => {
  const sources: Record<string, DeliverableSource> = {}
  for (const item of items) {
    if (sources[item.uri] !== undefined) continue
    sources[item.uri] = {
      uri: item.uri,
      thread: item.thread,
      threadTitle: item.threadTitle,
      messageId: item.messageId,
      turn: item.turn,
      senderId: item.sender.id,
      senderKind: item.sender.kind,
      at: item.at,
    }
  }
  return sources
}

export const DeliverablesMessage = UiSchema.TaggedEnum({
  Loaded: {
    instance: Schema.String,
    thread: Schema.String,
    artifacts: Schema.Array(ArtifactSchema),
    sources: Schema.Record(Schema.String, DeliverableSource),
    next: Schema.NullOr(Schema.String),
    totalBytes: Schema.Int,
  },
  PageLoaded: { artifacts: Schema.Array(ArtifactSchema), next: Schema.NullOr(Schema.String), key: Schema.String },
  /** The server's answer for the current type, thread and name filters: every row matches, paged by the cursor. */
  Filtered: { artifacts: Schema.Array(ArtifactSchema), next: Schema.NullOr(Schema.String), key: Schema.String },
  Reloaded: {
    thread: Schema.String,
    artifacts: Schema.Array(ArtifactSchema),
    sources: Schema.Record(Schema.String, DeliverableSource),
    next: Schema.NullOr(Schema.String),
    totalBytes: Schema.Int,
  },
  ReadUrl: { values: UrlValues },
  PickedKind: { value: Schema.String },
  PickedThread: { value: Schema.String },
  TypedQuery: { value: Schema.String },
  Cleared: {},
  ClickedMore: {},
  Refreshed: {},
  Opened: { id: Schema.String },
  Closed: {},
  Stepped: { delta: Schema.Number },
  SourceClicked: { artifactId: Schema.String, newTab: Schema.Boolean },
  Jumped: {},
  Thumbs: { read: Schema.Record(Schema.String, Schema.String), failed: Schema.Record(Schema.String, Schema.String) },
  Excerpts: { read: Schema.Record(Schema.String, Schema.String), failed: Schema.Record(Schema.String, Schema.String) },
  LoadedPreview: { preview: ArtifactPreview },
  RetryPreview: { id: Schema.String },
  PreviewFailed: { id: Schema.String, message: Schema.String },
  Failed: { message: Schema.String },
})

/** What one `artifacts.list` read asks for: the scope (or filtered thread), the filters and the cursor. */
type ListOptions = {
  readonly thread: string
  readonly kind?: KindFilter | undefined
  readonly query?: string | undefined
  readonly cursor?: string | undefined
}

/** One page of `artifacts.list`, filters included, so a filter narrows every page and never hides an older match. */
const listPage = (client: Context.Service.Shape<typeof KernelClient>, options: ListOptions) => {
  const kind = options.kind ?? ''
  const query = options.query?.trim() ?? ''
  const base = {
    limit: pageSize,
    ...(options.thread === '' ? {} : { thread: options.thread }),
    ...(kind === '' ? {} : { kind }),
    ...(query === '' ? {} : { query }),
  }
  return client.invoke(artifactsList, options.cursor === undefined ? base : { ...base, cursor: options.cursor })
}

/** The effective thread a read uses: the panel's own scope, or the all-threads panel's thread filter. */
const effectiveThread = (model: Pick<Model, 'thread' | 'threadFilter'>): string => (model.thread === '' ? model.threadFilter : model.thread)

/** What a read covers: two reads with the same key already show the same files. */
const listKey = (options: { readonly thread: string; readonly kind: KindFilter; readonly query: string }): string =>
  `${options.thread}\n${options.kind}\n${options.query.trim().toLowerCase()}`

/** The media index slice the panel reads: the files and their source messages. */
type MediaIndex = { readonly items: ReadonlyArray<MediaItem> }

/** The media index of the panel's scope: what links each stored artifact to its source message. */
const readSources = (client: Context.Service.Shape<typeof KernelClient>, thread: string) =>
  client
    .invoke(artifactsMedia, thread === '' ? { limit: mediaLimit } : { thread, limit: mediaLimit })
    .pipe(Effect.orElseSucceed((): MediaIndex => ({ items: [] })))
    .pipe(Effect.map(page => sourcesOf(page.items)))

/** `artifacts.list` plus `artifacts.media`: the newest page of this panel's scope and its source messages. */
export class LoadDeliverables extends Command.Service<LoadDeliverables>()('deliverables-island/LoadDeliverables', {
  args: {},
  success: DeliverablesMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const params = yield* IslandParams
      const thread = params[deliverablesThreadParam] ?? ''
      const instance = Option.match(yield* Effect.serviceOption(IslandInstance), { onNone: () => 'deliverables', onSome: found => found.id })

      return () =>
        Effect.all({ page: listPage(client, { thread }), sources: readSources(client, thread) }).pipe(
          Effect.match({
            onSuccess: ({ page, sources }) =>
              DeliverablesMessage.Loaded({
                instance: instance.replace(/[^\w-]/gu, '-'),
                thread,
                artifacts: page.artifacts,
                sources,
                next: page.next,
                totalBytes: page.totalBytes,
              }),
            onFailure: error => DeliverablesMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** `artifacts.list` again with the current filters: the URL's type, thread and name filter, resolved server-side. */
export class LoadFiltered extends Command.Service<LoadFiltered>()('deliverables-island/LoadFiltered', {
  args: { thread: Schema.String, kind: KindFilter, query: Schema.String, key: Schema.String },
  success: DeliverablesMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ thread, kind, query, key }: { readonly thread: string; readonly kind: KindFilter; readonly query: string; readonly key: string }) =>
        listPage(client, { thread, kind, query }).pipe(
          Effect.match({
            onSuccess: page => DeliverablesMessage.Filtered({ artifacts: page.artifacts, next: page.next, key }),
            onFailure: error => DeliverablesMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** The next page: `artifacts.list` again with the cursor the last page returned and the same filters. */
export class LoadPage extends Command.Service<LoadPage>()('deliverables-island/LoadPage', {
  args: { thread: Schema.String, kind: KindFilter, query: Schema.String, cursor: Schema.NonEmptyString, key: Schema.String },
  success: DeliverablesMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({
        thread,
        kind,
        query,
        cursor,
        key,
      }: {
        readonly thread: string
        readonly kind: KindFilter
        readonly query: string
        readonly cursor: string
        readonly key: string
      }) =>
        listPage(client, { thread, kind, query, cursor }).pipe(
          Effect.match({
            onSuccess: page => DeliverablesMessage.PageLoaded({ artifacts: page.artifacts, next: page.next, key }),
            onFailure: error => DeliverablesMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** Image thumbnails as `data:` URLs: the small server WebP, read through `artifacts.get`. */
export class LoadThumbs extends Command.Service<LoadThumbs>()('deliverables-island/LoadThumbs', {
  args: { wanted: Schema.Array(Schema.Struct({ id: Schema.String })) },
  success: DeliverablesMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ wanted }: { readonly wanted: ReadonlyArray<{ readonly id: string }> }) =>
        Effect.forEach(
          wanted,
          want =>
            client.invoke(artifactsGet, { id: want.id, include: 'thumbnail' }).pipe(
              Effect.match({
                onSuccess: read => {
                  if (read.base64 === null) return { id: want.id, src: '', why: 'The store holds no bytes for this file.' }
                  const type = read.thumbnail?.mediaType ?? read.artifact.mediaType
                  return { id: want.id, src: `data:${type};base64,${read.base64}`, why: '' }
                },
                onFailure: error => ({ id: want.id, src: '', why: describeError(error) }),
              }),
            ),
          { concurrency: 4 },
        ).pipe(
          Effect.map(read =>
            DeliverablesMessage.Thumbs({
              read: Object.fromEntries(read.filter(entry => entry.src !== '').map(entry => [entry.id, entry.src])),
              failed: Object.fromEntries(read.filter(entry => entry.src === '').map(entry => [entry.id, entry.why])),
            }),
          ),
        )
    }),
  )
}

/** Markdown excerpts as text, for the card's rendered start and its lightbox's full read. */
export class LoadExcerpts extends Command.Service<LoadExcerpts>()('deliverables-island/LoadExcerpts', {
  args: { ids: Schema.Array(Schema.String) },
  success: DeliverablesMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ ids }: { readonly ids: ReadonlyArray<string> }) =>
        Effect.forEach(
          ids,
          id =>
            client.invoke(artifactsGet, { id, include: 'text', maxChars: excerptChars }).pipe(
              Effect.match({
                onSuccess: read => ({ id, text: read.text ?? '', why: '' }),
                onFailure: error => ({ id, text: '', why: describeError(error) }),
              }),
            ),
          { concurrency: 4 },
        ).pipe(
          Effect.map(read =>
            DeliverablesMessage.Excerpts({
              read: Object.fromEntries(read.filter(entry => entry.why === '').map(entry => [entry.id, entry.text])),
              failed: Object.fromEntries(read.filter(entry => entry.why !== '').map(entry => [entry.id, entry.why])),
            }),
          ),
        )
    }),
  )
}

/**
 * `artifacts.get`: one artifact's bytes and its read handle, for the open lightbox. A page or a note is read as text,
 * an image as base64, and a file without a preview as its bare metadata and handle.
 */
export class LoadPreview extends Command.Service<LoadPreview>()('deliverables-island/LoadPreview', {
  args: { id: Schema.String },
  success: DeliverablesMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id }: { readonly id: string }) =>
        Effect.gen(function* () {
          const read = yield* client.invoke(artifactsGet, { id, include: 'none' })
          const kind = kindOf(read.artifact)
          const name = read.artifact.name ?? read.artifact.id
          const href = read.handle.path
          if (kind === 'image') {
            const image = yield* client.invoke(artifactsGet, { id, include: 'base64' })
            return DeliverablesMessage.LoadedPreview({
              preview: {
                id: read.artifact.id,
                kind,
                name,
                artifact: read.artifact,
                href,
                src: image.base64 === null ? null : `data:${read.artifact.mediaType};base64,${image.base64}`,
                text: null,
                truncated: false,
              },
            })
          }
          if (kind === 'file')
            return DeliverablesMessage.LoadedPreview({
              preview: { id: read.artifact.id, kind, name, artifact: read.artifact, href, src: null, text: null, truncated: false },
            })
          const text = yield* client.invoke(artifactsGet, { id, include: 'text', maxChars: previewChars })

          return DeliverablesMessage.LoadedPreview({
            preview: {
              id: read.artifact.id,
              kind,
              name,
              artifact: read.artifact,
              href,
              src: null,
              text: text.text ?? '',
              truncated: text.truncated,
            },
          })
        }).pipe(
          Effect.match({
            onSuccess: message => message,
            onFailure: error => DeliverablesMessage.PreviewFailed({ id, message: describeError(error) }),
          }),
        )
    }),
  )
}

const styles = {
  page: css.class({ display: 'flex', flexDirection: 'column', minHeight: 0, height: '100%', boxSizing: 'border-box' }),
  bar: css.class({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 1,
    paddingBottom: 1.5,
    '& > *': { flexShrink: 0 },
    phone: { flexWrap: 'nowrap', overflowX: 'auto' },
  }),
  desktopOnly: css.class({ phone: { display: 'none' } }),
  phoneOnly: css.class({ display: 'none', phone: { display: 'block' } }),
  search: css.class({
    boxSizing: 'border-box',
    flex: '1 1 160px',
    minWidth: 0,
    maxWidth: '260px',
    height: '32px',
    paddingInline: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'field-edge',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    _placeholder: { color: 'fg-subtle' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-1px' },
    phone: { height: '44px', maxWidth: 'none', fontSize: 'base' },
  }),
  scroller: css.class({ flex: 1, minHeight: 0, overflowY: 'auto', overscrollBehavior: 'contain' }),
  day: css.class({ contentVisibility: 'auto', containIntrinsicSize: 'auto 420px', paddingBottom: 2 }),
  dayHead: css.class({
    position: 'sticky',
    top: 0,
    zIndex: 1,
    display: 'flex',
    alignItems: 'baseline',
    gap: 1,
    margin: 0,
    paddingBlock: 1,
    backgroundColor: 'bg',
    fontSize: 'sm',
    fontWeight: 'semibold',
    color: 'fg',
  }),
  dayCount: css.class({ fontWeight: 'normal', color: 'fg-muted', fontSize: 'xs', fontVariantNumeric: 'tabular-nums' }),
  grid: css.class({
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fill, minmax(180px, 1fr))',
    gap: 1.5,
    margin: 0,
    padding: 0,
    listStyle: 'none',
    phone: { gridTemplateColumns: 'repeat(auto-fill, minmax(136px, 1fr))', gap: 1 },
  }),
  card: css.class({
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
    overflow: 'hidden',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'bg',
    _hover: { borderColor: 'border-strong' },
  }),
  open: css.class({
    display: 'flex',
    flexDirection: 'column',
    width: '100%',
    padding: 0,
    border: 0,
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    textAlign: 'left',
    cursor: 'pointer',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
  }),
  thumb: css.class({
    position: 'relative',
    display: 'block',
    width: '100%',
    aspectRatio: '4 / 3',
    overflow: 'hidden',
    backgroundColor: 'bg-muted',
  }),
  image: css.class({ display: 'block', width: '100%', height: '100%', objectFit: 'cover', objectPosition: 'top' }),
  markdownExcerpt: css.class({
    height: '100%',
    boxSizing: 'border-box',
    padding: 1,
    overflow: 'hidden',
    fontSize: 'xs',
    lineHeight: 'tight',
    color: 'fg',
    pointerEvents: 'none',
  }),
  icon: css.class({
    display: 'grid',
    placeItems: 'center',
    width: '100%',
    height: '100%',
    color: 'fg-muted',
    '& > span': { width: '26px', height: '26px' },
  }),
  name: css.class({
    display: 'block',
    maxWidth: '100%',
    paddingInline: 1,
    paddingBlock: 0.75,
    fontSize: 'sm',
    fontWeight: 'medium',
    overflow: 'hidden',
    whiteSpace: 'nowrap',
    textOverflow: 'ellipsis',
    boxSizing: 'border-box',
  }),
  source: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.5,
    width: '100%',
    minHeight: '32px',
    minWidth: 0,
    paddingInline: 1,
    paddingBottom: 0.75,
    paddingTop: 0,
    border: 0,
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'xs',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
    phone: { minHeight: '44px', alignItems: 'center' },
  }),
  sourceText: css.class({ minWidth: 0, overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' }),
  more: css.class({ display: 'flex', justifyContent: 'center', paddingBlock: 1.5 }),
  // The lightbox: Photos' full-screen stage, dark in either scheme; Markdown and text sit on the page's own surface.
  backdrop: css.class({
    position: 'fixed',
    inset: 0,
    backgroundColor: 'bg-inverse',
    _dark: { backgroundColor: 'bg' },
    _osDark: { backgroundColor: 'bg' },
  }),
  viewport: css.class({ position: 'fixed', inset: 0, display: 'flex' }),
  popup: css.class({ position: 'relative', display: 'flex', flexDirection: 'column', flex: 1, minWidth: 0, minHeight: 0 }),
  top: css.class({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 1,
    paddingBlock: 1,
    paddingInline: 2,
    color: 'fg-inverse',
    _dark: { color: 'fg-muted' },
    _osDark: { color: 'fg-muted' },
    fontSize: 'sm',
    phone: { paddingInline: 1 },
  }),
  iconButton: css.class({
    display: 'inline-grid',
    placeItems: 'center',
    width: '36px',
    height: '36px',
    padding: 0,
    border: 0,
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg-inverse',
    _dark: { color: 'fg' },
    _osDark: { color: 'fg' },
    cursor: 'pointer',
    textDecoration: 'none',
    _hover: { opacity: 0.75 },
    _disabled: { visibility: 'hidden' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
    phone: { width: '44px', height: '44px' },
  }),
  jump: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.75,
    minHeight: '36px',
    paddingInline: 1.25,
    border: 0,
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg-inverse',
    _dark: { color: 'fg' },
    _osDark: { color: 'fg' },
    font: 'inherit',
    fontSize: 'sm',
    fontWeight: 'medium',
    cursor: 'pointer',
    _hover: { opacity: 0.75 },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
    phone: { minHeight: '44px' },
  }),
  lead: css.class({ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0, flex: 1 }),
  heading: css.class({ display: 'flex', flexDirection: 'column', minWidth: 0 }),
  titleText: css.class({
    minWidth: 0,
    fontWeight: 'medium',
    color: 'fg-inverse',
    _dark: { color: 'fg' },
    _osDark: { color: 'fg' },
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  }),
  factsText: css.class({
    minWidth: 0,
    fontSize: 'xs',
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  }),
  actions: css.class({ display: 'flex', alignItems: 'center', gap: 0.5, flexShrink: 0 }),
  stage: css.class({
    display: 'flex',
    flex: 1,
    minHeight: 0,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 2,
    paddingBlock: 2,
    paddingInline: 6,
    overflow: 'auto',
    boxSizing: 'border-box',
    phone: { flexDirection: 'column', alignItems: 'stretch', justifyContent: 'center', paddingInline: 0, paddingBlock: 1, gap: 1 },
  }),
  full: css.class({
    display: 'block',
    maxWidth: '100%',
    maxHeight: 'calc(100dvh - 120px)',
    minWidth: 'min(560px, 100%)',
    objectFit: 'contain',
    phone: { minWidth: '100%', maxHeight: 'calc(100dvh - 180px)' },
  }),
  loading: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm' }),
  sheet: css.class({
    boxSizing: 'border-box',
    width: 'min(760px, 100%)',
    maxHeight: 'calc(100dvh - 140px)',
    padding: 2,
    overflow: 'auto',
    borderRadius: 'lg',
    backgroundColor: 'bg',
    color: 'fg',
    phone: { width: '100%', maxHeight: 'calc(100dvh - 190px)', padding: 1.5 },
  }),
  previewError: css.class({
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-start',
    gap: 1,
    width: 'min(560px, 100%)',
    padding: 2,
    borderRadius: 'lg',
    backgroundColor: 'bg',
    color: 'fg',
  }),
  markdown: css.class({ fontSize: 'base', lineHeight: 'base' }),
  text: css.class({ margin: 0, fontFamily: 'mono', fontSize: 'sm', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }),
  frame: css.class({
    display: 'block',
    width: 'min(900px, 100%)',
    height: 'calc(100dvh - 170px)',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg',
    phone: { width: '100%', height: 'calc(100dvh - 190px)' },
  }),
  fileCard: css.class({
    display: 'grid',
    placeItems: 'center',
    width: 'min(480px, 80vw)',
    height: '240px',
    borderRadius: 'md',
    backgroundColor: 'bg-muted',
    color: 'fg-muted',
    fontSize: 'sm',
    textAlign: 'center',
    paddingInline: 2,
  }),
  step: css.class({
    position: 'fixed',
    top: '50%',
    transform: 'translateY(-50%)',
    display: 'grid',
    placeItems: 'center',
    width: '44px',
    height: '44px',
    border: 0,
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg-inverse',
    _dark: { color: 'fg' },
    _osDark: { color: 'fg' },
    cursor: 'pointer',
    _hover: { opacity: 0.75 },
    _disabled: { visibility: 'hidden' },
    phone: { display: 'none' },
  }),
  previous: css.class({ left: '2px' }),
  next: css.class({ right: '2px' }),
  flipped: css.class({ transform: 'scaleX(-1)' }),
  bottomSteps: css.class({ display: 'none', phone: { display: 'flex', justifyContent: 'center', gap: 2, paddingBlock: 1 } }),
}

const Model = Schema.Struct({
  instance: Schema.String,
  /** The thread the files belong to; `''` when the panel shows the whole installation. */
  thread: Schema.String,
  rows: Schema.Array(ArtifactSchema),
  sources: Schema.Record(Schema.String, DeliverableSource),
  next: Schema.NullOr(Schema.String),
  totalBytes: Schema.Int,
  loaded: Schema.Boolean,
  kind: KindFilter,
  /** The thread filter of the all-threads panel; `''` is every thread. */
  threadFilter: Schema.String,
  query: Schema.String,
  /** The filters and thread the loaded rows were read for: the key a filter change compares against. */
  listedFor: Schema.String,
  open: Schema.String,
  preview: Schema.NullOr(ArtifactPreview),
  previewError: Schema.String,
  thumbs: Schema.Record(Schema.String, Schema.String),
  thumbsFailed: Schema.Record(Schema.String, Schema.String),
  excerpts: Schema.Record(Schema.String, Schema.String),
  excerptsFailed: Schema.Record(Schema.String, Schema.String),
  askedThumbs: Schema.Array(Schema.String),
  askedExcerpts: Schema.Array(Schema.String),
  busy: Schema.Boolean,
  error: Schema.String,
})

type Model = typeof Model.Type

const DeliverablesDef = Html.component({ name: 'Deliverables', model: Model, message: DeliverablesMessage, events: IslandEvents })

const initial: Model = {
  instance: 'deliverables',
  thread: '',
  rows: [],
  sources: {},
  next: null,
  totalBytes: 0,
  loaded: false,
  kind: '',
  threadFilter: '',
  query: '',
  listedFor: '',
  open: '',
  preview: null,
  previewError: '',
  thumbs: {},
  thumbsFailed: {},
  excerpts: {},
  excerptsFailed: {},
  askedThumbs: [],
  askedExcerpts: [],
  busy: false,
  error: '',
}

/** `Today`, `Yesterday`, `Fri 4 Dec`, with the year when it is not this one. */
const dayLabel = (at: number): string => {
  const date = new Date(at)
  const today = new Date()
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1)
  const dateOf = (value: Date) => `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`
  if (dateOf(date) === dateOf(today)) return 'Today'
  if (dateOf(date) === dateOf(yesterday)) return 'Yesterday'
  const options: Intl.DateTimeFormatOptions = { weekday: 'short', day: 'numeric', month: 'short' }
  if (date.getFullYear() !== today.getFullYear()) options.year = 'numeric'
  return date.toLocaleDateString(undefined, options)
}

const dayKey = (at: number): string => {
  const date = new Date(at)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

const clock = (at: number): string => new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false })

/** Bytes as a person reads them: `9.4 kB`, the way a file manager shows a deliverable's size. */
const size = (bytes: number): string => {
  if (bytes < 1_000) return `${bytes} B`
  if (bytes < 1_000_000) return `${(bytes / 1_000).toFixed(1)} kB`
  return `${(bytes / 1_000_000).toFixed(1)} MB`
}

const sourceOf = (model: Model, row: Artifact): DeliverableSource | undefined => model.sources[row.uri]

const threadOf = (row: Artifact, source: DeliverableSource | undefined): string => source?.thread ?? row.thread ?? ''

/** What the source line says: the conversation title and the message's turn, or the bare thread id. */
const sourceLabelOf = (row: Artifact, source: DeliverableSource | undefined): string => {
  if (source !== undefined) return `${source.threadTitle === '' ? source.thread : source.threadTitle} · #${source.turn}`
  return row.thread ?? ''
}

/** The items the filters keep, in the panel's order (newest first); the grid groups them by day. */
const visibleOf = (model: Model): ReadonlyArray<Artifact> => {
  const query = model.query.trim().toLowerCase()
  return model.rows.filter(row => {
    const kind = kindOf(row)
    if (model.kind !== '' && bucketOf(kind) !== model.kind) return false
    const source = sourceOf(model, row)
    if (model.thread === '' && model.threadFilter !== '' && (source?.thread ?? row.thread ?? '') !== model.threadFilter) return false
    if (query === '') return true
    return `${row.name ?? ''} ${row.mediaType}`.toLowerCase().includes(query)
  })
}

/** Whether a type, thread or name filter is narrowing the grid. */
const hasFilters = (model: Model): boolean => model.kind !== '' || (model.thread === '' && model.threadFilter !== '') || model.query.trim() !== ''

/** The Markdown notes whose excerpt is rendered in the first batch. */
const wantedOf = (model: Model) => {
  const visible = visibleOf(model)
  const wantedThumbs = visible
    .filter(row => kindOf(row) === 'image')
    .filter(row => model.thumbs[row.id] === undefined && model.thumbsFailed[row.id] === undefined && !model.askedThumbs.includes(row.id))
    .slice(0, thumbBatch)
    .map(row => ({ id: row.id }))
  const wantedExcerpts = visible
    .filter(row => kindOf(row) === 'markdown')
    .filter(row => model.excerpts[row.id] === undefined && model.excerptsFailed[row.id] === undefined && !model.askedExcerpts.includes(row.id))
    .slice(0, excerptBatch)
    .map(row => row.id)
  return { wantedThumbs, wantedExcerpts }
}

const withPreviews = (model: Model) => {
  const { wantedThumbs, wantedExcerpts } = wantedOf(model)
  return {
    next: { ...model, askedThumbs: [...model.askedThumbs, ...wantedThumbs.map(want => want.id)], askedExcerpts: [...model.askedExcerpts, ...wantedExcerpts] },
    wantedThumbs,
    wantedExcerpts,
  }
}

const previewCommands = (wantedThumbs: ReadonlyArray<{ readonly id: string }>, wantedExcerpts: ReadonlyArray<string>) => [
  ...(wantedThumbs.length === 0 ? [] : [LoadThumbs.make({ wanted: wantedThumbs })]),
  ...(wantedExcerpts.length === 0 ? [] : [LoadExcerpts.make({ ids: wantedExcerpts })]),
]

type Day = { readonly key: string; readonly at: number; readonly rows: ReadonlyArray<Artifact> }

const daysOf = (rows: ReadonlyArray<Artifact>): ReadonlyArray<Day> => {
  const byDay = new Map<string, Array<Artifact>>()
  for (const row of rows) {
    const key = dayKey(row.createdAt)
    byDay.set(key, [...(byDay.get(key) ?? []), row])
  }
  return [...byDay].map(([key, dayRows]) => ({ key, at: dayRows[0]?.createdAt ?? 0, rows: dayRows }))
}

/** The grid's order, newest first: ← walks to the newer item, → to the older one. */
const stopsOf = (model: Model): ReadonlyArray<Artifact> => visibleOf(model)

const stepOf = (model: Model, delta: number): Artifact | undefined => {
  const stops = stopsOf(model)
  const at = stops.findIndex(row => row.id === model.open)
  return at < 0 ? undefined : stops[at + delta]
}

const modelWithRows = (model: Model, rows: ReadonlyArray<Artifact>): Model => ({ ...model, rows: [...rows] })

/** The lightbox's row: a loaded one, else the artifact the preview read carries (a deep link past page one). */
const rowOf = (model: Model, id: string): Artifact | undefined =>
  model.rows.find(row => row.id === id) ?? (model.preview !== null && model.preview.id === id ? model.preview.artifact : undefined)

/** The commands a source press emits: the thread opens (a new tab with a modifier) and the message is revealed. */
const sourceEvents = (model: Model, row: Artifact, newTab: boolean) => {
  const source = sourceOf(model, row)
  const threadId = threadOf(row, source)
  if (threadId === '') return []
  const title = source?.threadTitle ?? ''
  const opened = IslandEvents.RunCommand({
    command: 'thread.open',
    input: newTab ? { threadId, ...(title === '' ? {} : { title }), newTab: true } : { threadId, ...(title === '' ? {} : { title }) },
  })
  // A new tab opens the thread there; the reveal names the focused thread's message, so only the same tab reveals.
  return newTab || source === undefined
    ? [opened]
    : [opened, IslandEvents.RunCommand({ command: 'timeline.message.reveal', input: { messageId: source.messageId } })]
}

export const DeliverablesNoDeps = DeliverablesDef.make({
  init: $ =>
    $.set(initial).run(
      LoadDeliverables.make(),
      deliverablesUrl.load(values => DeliverablesMessage.ReadUrl({ values })),
    ),
  update: {
    Loaded: ($, { instance, thread, artifacts, sources, next, totalBytes }) => {
      const unfiltered = listKey({ thread, kind: '', query: '' })
      const base = modelWithRows(
        { ...$.model, instance, thread, sources: { ...sources }, next, totalBytes, loaded: true, busy: false, error: '', listedFor: unfiltered },
        artifacts,
      )
      const key = listKey({ thread: effectiveThread(base), kind: base.kind, query: base.query })
      const list = key === unfiltered ? [] : [LoadFiltered.make({ thread: effectiveThread(base), kind: base.kind, query: base.query, key })]
      const { next: nextModel, wantedThumbs, wantedExcerpts } = withPreviews(key === unfiltered ? base : { ...base, rows: [] })
      const openCommands = nextModel.open !== '' && nextModel.preview?.id !== nextModel.open ? [LoadPreview.make({ id: nextModel.open })] : []
      return $.set(nextModel).run(...list, ...previewCommands(wantedThumbs, wantedExcerpts), ...openCommands)
    },
    PageLoaded: ($, { artifacts, next, key }) => {
      const current = listKey({ thread: effectiveThread($.model), kind: $.model.kind, query: $.model.query })
      if (key !== current) return $.evolve({})
      const known = new Set($.model.rows.map(row => row.id))
      const base = modelWithRows({ ...$.model, next, busy: false, error: '' }, [...$.model.rows, ...artifacts.filter(row => !known.has(row.id))])
      const { next: nextModel, wantedThumbs, wantedExcerpts } = withPreviews(base)
      return $.set(nextModel).run(...previewCommands(wantedThumbs, wantedExcerpts))
    },
    Filtered: ($, { artifacts, next, key }) => {
      const current = listKey({ thread: effectiveThread($.model), kind: $.model.kind, query: $.model.query })
      if (key !== current) return $.evolve({})
      const base: Model = { ...$.model, rows: [...artifacts], next, listedFor: key, busy: false, error: '' }
      const { next: nextModel, wantedThumbs, wantedExcerpts } = withPreviews(base)
      return $.set(nextModel).run(...previewCommands(wantedThumbs, wantedExcerpts))
    },
    // An update never moves the reader: the open lightbox and its preview stay, and loaded older pages stay too.
    Reloaded: ($, { thread, artifacts, sources, next, totalBytes }) => {
      const fresh = new Set(artifacts.map(row => row.id))
      const rows = next === null ? [...artifacts] : [...artifacts, ...$.model.rows.filter(row => !fresh.has(row.id))]
      // A poll refreshes the newest page only: keep the cursor the loaded older pages already reached.
      const cursor = next === null ? null : $.model.next
      const base = modelWithRows({ ...$.model, thread, sources: { ...$.model.sources, ...sources }, next: cursor, totalBytes, busy: false, error: '' }, rows)
      const { next: nextModel, wantedThumbs, wantedExcerpts } = withPreviews(base)
      return $.set(nextModel).run(...previewCommands(wantedThumbs, wantedExcerpts))
    },
    ReadUrl: ($, { values }) => {
      const sameOpen = values.open === $.model.open
      const base: Model = {
        ...$.model,
        kind: values.kind,
        threadFilter: values.thread,
        query: values.q,
        open: values.open,
        preview: sameOpen ? $.model.preview : null,
        previewError: sameOpen ? $.model.previewError : '',
      }
      const key = listKey({ thread: effectiveThread(base), kind: base.kind, query: base.query })
      const list =
        $.model.loaded && key !== base.listedFor ? [LoadFiltered.make({ thread: effectiveThread(base), kind: base.kind, query: base.query, key })] : []
      const openCommands = $.model.loaded && values.open !== '' && !sameOpen ? [LoadPreview.make({ id: values.open })] : []
      return $.set(base).run(...list, ...openCommands)
    },
    PickedKind: ($, { value }) => {
      const kind = Schema.is(KindFilter)(value) ? value : ''
      const key = listKey({ thread: effectiveThread($.model), kind, query: $.model.query })
      const list = key === $.model.listedFor ? [] : [LoadFiltered.make({ thread: effectiveThread($.model), kind, query: $.model.query, key })]
      return $.evolve({ kind, error: '' }).run(deliverablesUrl.save({ kind }, 'push'), ...list)
    },
    PickedThread: ($, { value }) => {
      const base: Model = { ...$.model, threadFilter: value }
      const key = listKey({ thread: effectiveThread(base), kind: base.kind, query: base.query })
      const list = key === base.listedFor ? [] : [LoadFiltered.make({ thread: effectiveThread(base), kind: base.kind, query: base.query, key })]
      return $.evolve({ threadFilter: value, error: '' }).run(deliverablesUrl.save({ thread: value }, 'push'), ...list)
    },
    TypedQuery: ($, { value }) => {
      const key = listKey({ thread: effectiveThread($.model), kind: $.model.kind, query: value })
      const list = key === $.model.listedFor ? [] : [LoadFiltered.make({ thread: effectiveThread($.model), kind: $.model.kind, query: value, key })]
      return $.evolve({ query: value, error: '' }).run(deliverablesUrl.save({ q: value }, 'replace'), ...list)
    },
    Cleared: $ => {
      const base: Model = { ...$.model, kind: '', threadFilter: '', query: '' }
      const key = listKey({ thread: effectiveThread(base), kind: '', query: '' })
      const list = key === base.listedFor ? [] : [LoadFiltered.make({ thread: effectiveThread(base), kind: '', query: '', key })]
      return $.evolve({ kind: '', threadFilter: '', query: '', error: '' }).run(deliverablesUrl.save({ kind: '', thread: '', q: '' }, 'push'), ...list)
    },
    ClickedMore: $ =>
      $.model.next === null
        ? $.evolve({})
        : $.evolve({ busy: true, error: '' }).run(
            LoadPage.make({
              thread: effectiveThread($.model),
              kind: $.model.kind,
              query: $.model.query,
              cursor: $.model.next,
              key: listKey({ thread: effectiveThread($.model), kind: $.model.kind, query: $.model.query }),
            }),
          ),
    Refreshed: $ => $.evolve({ busy: true, error: '' }).run(LoadDeliverables.make()),
    Opened: ($, { id }) =>
      $.evolve({ open: id, preview: $.model.preview?.id === id ? $.model.preview : null, previewError: '', error: '' }).run(
        deliverablesUrl.save({ open: id }, 'push'),
        LoadPreview.make({ id }),
      ),
    Closed: $ => $.evolve({ open: '', preview: null, previewError: '' }).run(deliverablesUrl.save({ open: '' })),
    Stepped: ($, { delta }) => {
      const target = stepOf($.model, delta)
      return target === undefined
        ? $.evolve({})
        : $.evolve({ open: target.id, preview: null, previewError: '', error: '' }).run(
            deliverablesUrl.save({ open: target.id }),
            LoadPreview.make({ id: target.id }),
          )
    },
    SourceClicked: ($, { artifactId, newTab }) => {
      const row = $.model.rows.find(each => each.id === artifactId)
      if (row === undefined) return $.evolve({})
      const events = sourceEvents($.model, row, newTab)
      if (events.length === 0) return $.evolve({})
      const closing = $.model.open === row.id
      const next = closing ? { open: '', preview: null, previewError: '' } : {}
      return closing
        ? $.evolve(next)
            .run(deliverablesUrl.save({ open: '' }))
            .emit(...events)
        : $.evolve(next).emit(...events)
    },
    Jumped: $ => {
      const row = rowOf($.model, $.model.open)
      if (row === undefined) return $.evolve({})
      const events = sourceEvents($.model, row, false)
      if (events.length === 0) return $.evolve({})
      return $.evolve({ open: '', preview: null, previewError: '' })
        .run(deliverablesUrl.save({ open: '' }))
        .emit(...events)
    },
    Thumbs: ($, { read, failed }) => {
      const answered = new Set([...Object.keys(read), ...Object.keys(failed)])
      const base: Model = {
        ...$.model,
        thumbs: { ...$.model.thumbs, ...read },
        thumbsFailed: { ...$.model.thumbsFailed, ...failed },
        askedThumbs: $.model.askedThumbs.filter(key => !answered.has(key)),
      }
      const { next, wantedThumbs, wantedExcerpts } = withPreviews(base)
      return $.set(next).run(...previewCommands(wantedThumbs, wantedExcerpts))
    },
    Excerpts: ($, { read, failed }) => {
      const answered = new Set([...Object.keys(read), ...Object.keys(failed)])
      const base: Model = {
        ...$.model,
        excerpts: { ...$.model.excerpts, ...read },
        excerptsFailed: { ...$.model.excerptsFailed, ...failed },
        askedExcerpts: $.model.askedExcerpts.filter(key => !answered.has(key)),
      }
      const { next, wantedThumbs, wantedExcerpts } = withPreviews(base)
      return $.set(next).run(...previewCommands(wantedThumbs, wantedExcerpts))
    },
    LoadedPreview: ($, { preview }) => (preview.id === $.model.open ? $.evolve({ preview, previewError: '', error: '' }) : $.evolve({})),
    RetryPreview: ($, { id }) => $.evolve({ previewError: '', preview: null }).run(LoadPreview.make({ id })),
    PreviewFailed: ($, { id, message }) => (id === $.model.open ? $.evolve({ preview: null, previewError: message }) : $.evolve({})),
    Failed: ($, { message }) => $.evolve({ busy: false, error: message, loaded: true }),
  },
  subscriptions: ({ model }) => [
    model.loaded && model.thread !== ''
      ? Subscription.make('deliverables', [model.thread, model.kind, model.threadFilter, model.query] as const, ([thread, kind, threadFilter, query]) =>
          Stream.tick(refreshEvery).pipe(
            Stream.drop(1),
            Stream.mapEffect(
              (): Effect.Effect<Option.Option<{ readonly page: Page; readonly sources: Readonly<Record<string, DeliverableSource>> }>, never, KernelClient> =>
                KernelClient.use(client =>
                  Effect.all({
                    page: listPage(client, { thread: thread === '' ? threadFilter : thread, kind, query }),
                    sources: readSources(client, thread),
                  }).pipe(Effect.option),
                ),
            ),
            Stream.flatMap(read =>
              Option.match(read, {
                onNone: () => Stream.empty,
                onSome: ({ page, sources }) =>
                  Stream.make(
                    DeliverablesMessage.Reloaded({
                      thread,
                      artifacts: page.artifacts,
                      sources: { ...sources },
                      next: page.next ?? null,
                      totalBytes: page.totalBytes,
                    }),
                  ),
              }),
            ),
          ),
        )
      : false,
    Subscription.make('deliverablesUrl', deliverablesUrl.changes.pipe(Stream.map(values => DeliverablesMessage.ReadUrl({ values })))),
  ],
  view: (h, model) => view(h, model),
})

/** The card's preview area: the thumbnail, the rendered Markdown start, or the file kind's icon. */
const thumbView = DeliverablesDef.fragment((h, model: Model, row: Artifact) => {
  const kind = kindOf(row)
  if (kind === 'image') {
    const src = model.thumbs[row.id]
    if (src === undefined)
      return h.span.class(styles.icon).attr('data-deliverables-thumb-pending', row.id).children(h.span.class(iconMasks.image).attr('aria-hidden', 'true'))
    return h.img
      .class(styles.image)
      .attr('data-deliverables-thumb', row.id)
      .attr('src', src)
      .attr('alt', '')
      .attr('loading', 'lazy')
      .attr('decoding', 'async')
      .attr('draggable', 'false')
  }
  if (kind === 'markdown') {
    const text = model.excerpts[row.id]
    if (text === undefined || text === '')
      return h.span.class(styles.icon).attr('data-deliverables-excerpt-pending', row.id).children(h.span.class(iconMasks.file).attr('aria-hidden', 'true'))
    return h.div
      .class(classes(markdownProse, styles.markdownExcerpt))
      .attr('data-deliverables-excerpt', row.id)
      .children(...markdownNodes(h, text))
  }
  const icon = kind === 'html' ? iconMasks.chart : iconMasks.file
  return h.span.class(styles.icon).attr('data-deliverables-kind-icon', kind).children(h.span.class(icon).attr('aria-hidden', 'true'))
})

const cardView = DeliverablesDef.fragment((h, model: Model, row: Artifact) => {
  const source = sourceOf(model, row)
  const label = row.name ?? row.id
  const sourceLabel = sourceLabelOf(row, source)
  const kind = kindOf(row)
  return h.li
    .key(row.id)
    .attr('data-artifact', row.id)
    .attr('data-deliverable-kind', bucketOf(kind))
    .class(styles.card)
    .children(
      h.button
        .attr('type', 'button')
        .attr('data-deliverable-open', row.id)
        .attr('aria-label', `Preview ${label}`)
        .class(styles.open)
        .on('click', () => DeliverablesMessage.Opened({ id: row.id }))
        .children(h.span.class(styles.thumb).children(thumbView(h, model, row)), h.span.class(styles.name).children(label)),
      sourceLabel === ''
        ? []
        : h.button
            .attr('type', 'button')
            .attr('data-deliverable-source', row.id)
            .attr('data-deliverables-source-thread', threadOf(row, source))
            .attr('data-tip', sourceLabel)
            .attr(
              'aria-label',
              source === undefined ? `Open thread ${sourceLabel}` : `Open message in ${source.threadTitle === '' ? source.thread : source.threadTitle}`,
            )
            .class(styles.source)
            .on('click', event => DeliverablesMessage.SourceClicked({ artifactId: row.id, newTab: event.meta || event.ctrl }))
            .on('pointerdown', pointer => (pointer.button === 1 ? DeliverablesMessage.SourceClicked({ artifactId: row.id, newTab: true }) : undefined))
            .children(h.span.class(iconMasks.chat).attr('aria-hidden', 'true'), h.span.class(styles.sourceText).children(sourceLabel)),
    )
})

const dayView = DeliverablesDef.fragment((h, model: Model, day: Day) =>
  h.section
    .key(day.key)
    .attr('data-deliverables-day', day.key)
    .class(styles.day)
    .children(
      h.h2.class(styles.dayHead).children(dayLabel(day.at), h.span.class(styles.dayCount).children(String(day.rows.length))),
      h.ul
        .attr('data-deliverables-grid', day.key)
        .class(styles.grid)
        .children(...day.rows.map(row => cardView(h, model, row))),
    ),
)

const kindOptions = [
  { value: '', label: 'All' },
  { value: 'image', label: 'Images' },
  { value: 'markdown', label: 'Markdown' },
  { value: 'page', label: 'Pages' },
  { value: 'file', label: 'Files' },
]

/** The thread picker's choices: every conversation the loaded rows came from, through the catalog or the media index. */
const threadChoices = (model: Model): ReadonlyArray<readonly [string, string]> => {
  const threads = new Map<string, string>()
  for (const row of model.rows) {
    const source = sourceOf(model, row)
    const thread = row.thread ?? source?.thread ?? ''
    if (thread === '') continue
    threads.set(thread, source === undefined || source.threadTitle === '' ? thread : source.threadTitle)
  }
  if (model.threadFilter !== '' && !threads.has(model.threadFilter)) threads.set(model.threadFilter, model.threadFilter)
  return [...threads]
}

const filtersView = DeliverablesDef.fragment((h, model: Model) => {
  const threads = threadChoices(model)
  return h.div
    .attr('data-deliverables-filters', '')
    .class(styles.bar)
    .children(
      h.div.class(styles.desktopOnly).children(
        PanelParts.segmented(h, {
          label: 'Type',
          value: model.kind,
          options: kindOptions,
          onPick: value => DeliverablesMessage.PickedKind({ value }),
          marker: 'data-deliverables-kind-filter',
        }),
      ),
      h.div.class(styles.phoneOnly).children(
        SelectField(h, {
          key: 'deliverables-kind',
          props: {
            id: `deliverables-kind-${model.instance}`,
            label: 'Type',
            value: model.kind,
            placeholder: 'All',
            options: kindOptions,
          },
          onEmit: event => DeliverablesMessage.PickedKind({ value: event.value }),
        }),
      ),
      model.thread === '' &&
        (threads.length > 1 || model.threadFilter !== '') &&
        SelectField(h, {
          key: 'deliverables-thread',
          props: {
            id: `deliverables-thread-${model.instance}`,
            label: 'Thread',
            value: model.threadFilter,
            placeholder: 'Every thread',
            options: [{ value: '', label: 'Every thread' }, ...threads.map(([value, label]) => ({ value, label: label === '' ? value : label }))],
          },
          onEmit: event => DeliverablesMessage.PickedThread({ value: event.value }),
        }),
      h.input
        .attr('id', `deliverables-q-${model.instance}`)
        .attr('type', 'search')
        .attr('aria-label', 'Filter by name')
        .attr('placeholder', 'Filter by name')
        .attr('data-deliverables-search', '')
        .class(styles.search)
        .value(model.query)
        .on('input', ({ value }) => DeliverablesMessage.TypedQuery({ value })),
    )
})

const factsOf = (model: Model, row: Artifact): string => {
  const source = sourceOf(model, row)
  const where = `${row.mediaType} · ${size(row.size)}${row.pinned ? ' · kept' : ''} · ${dayLabel(row.createdAt)} ${clock(row.createdAt)}`
  if (source === undefined) return row.thread === null ? where : `${where} · ${row.thread}`
  const title = source.threadTitle === '' ? source.thread : source.threadTitle
  const sender = source.senderKind === 'human' ? 'person' : source.senderId
  return `${where} · ${title} · #${source.turn} · ${sender}`
}

const previewBody = DeliverablesDef.fragment((h, model: Model, preview: ArtifactPreview | null) => {
  if (preview === null && model.previewError !== '')
    return h.div
      .class(styles.previewError)
      .attr('data-deliverables-preview-error', '')
      .children(
        h.p.attr('role', 'alert').class(panelClasses.error).children(model.previewError),
        Button(h, { props: { type: 'button' }, onPress: DeliverablesMessage.RetryPreview({ id: model.open }) })
          .class(buttonClasses.secondarySm)
          .children('Retry'),
      )
  if (preview === null) return h.p.class(styles.loading).children('Reading…')
  switch (preview.kind) {
    case 'image':
      return h.img
        .attr('data-deliverables-image', '')
        .attr('src', preview.src ?? '')
        .attr('alt', preview.name)
        .class(styles.full)
    case 'markdown':
      return h.div.class(styles.sheet).children(
        h.div
          .attr('data-deliverables-markdown', '')
          .class(classes(markdownProse, styles.markdown))
          .children(...markdownNodes(h, preview.text ?? '')),
      )
    case 'html':
      return h.iframe
        .attr('data-deliverables-frame', '')
        .attr('aria-label', `${preview.name}, a stored page`)
        .attr('sandbox', 'allow-scripts')
        .attr('referrerpolicy', 'no-referrer')
        .attr('srcdoc', sandboxedPage(preview.text ?? ''))
        .class(styles.frame)
    case 'text':
      return h.div.class(styles.sheet).children(
        h.pre
          .attr('data-deliverables-preview-text', '')
          .class(styles.text)
          .children(preview.text ?? ''),
      )
    case 'file':
      return h.div.attr('data-deliverables-no-preview', '').class(styles.fileCard).children(h.span.class(iconMasks.file).attr('aria-hidden', 'true'))
  }
})

const lightboxView = DeliverablesDef.fragment((h, model: Model) => {
  const row = rowOf(model, model.open)
  const opened = model.open !== ''
  const previous = stepOf(model, -1)
  const next = stepOf(model, 1)
  const source = row === undefined ? undefined : sourceOf(model, row)
  const canJump = row !== undefined && threadOf(row, source) !== ''
  const preview = model.preview !== null && model.preview.id === model.open ? model.preview : null
  return Dialog(h, {
    key: `deliverables-lightbox-${model.instance}`,
    props: { open: opened, id: `deliverables-lightbox-${model.instance}` },
    onEmit: { RequestedOpen: () => undefined, RequestedClose: () => DeliverablesMessage.Closed(), Settled: () => undefined },
    view: (dialog: AlertDialogParts) =>
      h.div.children(
        dialog.portal(h.dialog)?.children(
          dialog.backdrop(h.div.class(styles.backdrop)),
          dialog.viewport(h.div.class(styles.viewport)).children(
            dialog
              .popup(h.div.class(styles.popup).attr('data-deliverables-lightbox', opened ? model.open : ''))
              .on(
                'keydown',
                ({ key }) =>
                  key === 'ArrowLeft'
                    ? DeliverablesMessage.Stepped({ delta: -1 })
                    : key === 'ArrowRight'
                      ? DeliverablesMessage.Stepped({ delta: 1 })
                      : undefined,
                { preventDefault: true },
              )
              .children(
                dialog.title(h.h2.class(srOnly)).children(row?.name ?? preview?.name ?? 'File'),
                opened &&
                  h.div.class(styles.top).children(
                    h.div.class(styles.lead).children(
                      dialog
                        .initialFocus(h.button)
                        .attr('type', 'button')
                        .attr('aria-label', 'Close')
                        .attr('data-deliverables-close', '')
                        .class(styles.iconButton)
                        .on('click', DeliverablesMessage.Closed())
                        .children(h.span.class(iconMasks.close).attr('aria-hidden', 'true')),
                      h.div.class(styles.heading).children(
                        h.span
                          .class(styles.titleText)
                          .attr('data-deliverables-preview-name', '')
                          .children(row?.name ?? preview?.name ?? 'Opening…'),
                        row !== undefined &&
                          preview !== null &&
                          h.span.class(styles.factsText).attr('data-deliverables-facts', '').children(factsOf(model, row)),
                      ),
                    ),
                    h.div
                      .class(styles.actions)
                      .children(
                        canJump &&
                          h.button
                            .attr('type', 'button')
                            .attr('data-deliverables-jump', '')
                            .attr('aria-label', 'Jump to message')
                            .class(styles.jump)
                            .on('click', DeliverablesMessage.Jumped())
                            .children(h.span.class(iconMasks.chat).attr('aria-hidden', 'true'), h.span.class(styles.desktopOnly).children('Jump to message')),
                        preview !== null &&
                          h.a
                            .attr('href', preview.href)
                            .attr('target', '_blank')
                            .attr('rel', 'noopener noreferrer')
                            .attr('aria-label', 'Open raw')
                            .attr('data-deliverable-raw', '')
                            .class(styles.iconButton)
                            .children(h.span.class(iconMasks.download).attr('aria-hidden', 'true')),
                      ),
                  ),
                opened && h.div.class(styles.stage).children(previewBody(h, model, preview)),
                row !== undefined && preview !== null && preview.truncated
                  ? h.p.class(styles.loading).children(`Shortened to the first ${previewChars.toLocaleString()} characters.`)
                  : [],
                h.div.class(styles.bottomSteps).children(
                  h.button
                    .attr('type', 'button')
                    .attr('aria-label', 'Previous')
                    .attr('disabled', previous === undefined ? '' : undefined)
                    .class(styles.iconButton)
                    .on('click', DeliverablesMessage.Stepped({ delta: -1 }))
                    .children(h.span.class(`${iconMasks.chevron} ${styles.flipped}`).attr('aria-hidden', 'true')),
                  h.button
                    .attr('type', 'button')
                    .attr('aria-label', 'Next')
                    .attr('disabled', next === undefined ? '' : undefined)
                    .class(styles.iconButton)
                    .on('click', DeliverablesMessage.Stepped({ delta: 1 }))
                    .children(h.span.class(iconMasks.chevron).attr('aria-hidden', 'true')),
                ),
                h.button
                  .attr('type', 'button')
                  .attr('aria-label', 'Previous')
                  .attr('data-deliverables-previous', '')
                  .attr('disabled', previous === undefined ? '' : undefined)
                  .class(`${styles.step} ${styles.previous}`)
                  .on('click', DeliverablesMessage.Stepped({ delta: -1 }))
                  .children(h.span.class(`${iconMasks.chevron} ${styles.flipped}`).attr('aria-hidden', 'true')),
                h.button
                  .attr('type', 'button')
                  .attr('aria-label', 'Next')
                  .attr('data-deliverables-next', '')
                  .attr('disabled', next === undefined ? '' : undefined)
                  .class(`${styles.step} ${styles.next}`)
                  .on('click', DeliverablesMessage.Stepped({ delta: 1 }))
                  .children(h.span.class(iconMasks.chevron).attr('aria-hidden', 'true')),
              ),
          ),
        ),
      ),
  })
})

const contentOf = DeliverablesDef.fragment((h, model: Model) => {
  if (!model.loaded) return PanelParts.loading(h, { label: 'Reading the files', rows: 3 })
  if (model.error !== '') return null
  const visible = visibleOf(model)
  if (visible.length === 0) {
    if (model.rows.length === 0 && !hasFilters(model))
      return h.div.attr('data-deliverables-empty', '').children(
        PanelParts.empty(h, {
          icon: panelIcons.box,
          title: model.thread === '' ? 'No file stored yet' : 'No file on this thread yet',
        }),
      )
    return h.div.attr('data-deliverables-empty', '').children(
      PanelParts.empty(h, {
        icon: panelIcons.box,
        title: 'Nothing matches',
        action: { label: 'Clear filters', onPress: DeliverablesMessage.Cleared() },
      }),
    )
  }
  const days = daysOf(visible)
  return h.div
    .attr('data-deliverables-scroller', '')
    .class(styles.scroller)
    .children(
      ...days.map(day => dayView(h, model, day)),
      model.next === null
        ? []
        : h.div.class(styles.more).children(
            Button(h, { props: { type: 'button', disabled: model.busy }, onPress: DeliverablesMessage.ClickedMore() })
              .attr('data-deliverables-more', '')
              .class(buttonClasses.secondarySm)
              .children('More files'),
          ),
    )
})

const view = DeliverablesDef.fragment((h, model: Model) => {
  const visible = model.loaded && model.error === '' ? visibleOf(model).length : undefined
  return h.section
    .attr('id', 'deliverables-panel')
    .attr('data-deliverables-panel', '')
    .attr('data-deliverables-thread', model.thread)
    .attr('data-deliverables-instance', model.instance)
    .attr('aria-busy', String(model.busy))
    .attr('data-panel-page', '')
    .class(`${panelClasses.pageLane} ${styles.page}`)
    .children(
      PanelParts.header(h, {
        title: 'Deliverables',
        count: visible,
        actions: [
          Button(h, { props: { type: 'button', disabled: model.busy }, onPress: DeliverablesMessage.Refreshed() })
            .attr('data-deliverables-refresh', '')
            .class(buttonClasses.secondarySm)
            .children('Refresh'),
        ],
      }),
      model.error !== '' &&
        h.div
          .attr('id', 'deliverables-error')
          .attr('data-deliverables-error', '')
          .children(
            PanelParts.error(h, {
              message: model.error,
              action: { label: 'Retry', onPress: DeliverablesMessage.Refreshed() },
            }),
          ),
      (model.rows.length > 0 || hasFilters(model)) && filtersView(h, model),
      contentOf(h, model),
      lightboxView(h, model),
    )
})

/** What the panel tells the shell: the one upward event an island has (`effect-ui/island.ts`). */
export const DeliverablesEvents = IslandEvents

/** Deliverables on Effect UI: its reads and its page run through the page's connection. */
export const Deliverables = DeliverablesNoDeps.pipe(
  Component.provide([LoadDeliverables.layer, LoadFiltered.layer, LoadPage.layer, LoadThumbs.layer, LoadExcerpts.layer, LoadPreview.layer], { local: true }),
)

export default { component: Deliverables, events: DeliverablesEvents } satisfies IslandModule
