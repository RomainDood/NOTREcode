import { defineOperation } from '@notrecode/kernel/operation'
import { ThreadNotFound, ThreadsInvalidCursor, ThreadsStorageFailure } from '@notrecode/threads/contracts'
import { FsFailure, PathOutsideWorkspace } from '@notrecode/tools-core/contracts'
import { Schema } from 'effect'

const Millis = Schema.Int
const Bytes = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** The URI scheme message parts and model requests use to point at a stored artifact: `artifact:sha256:<hex>`. */
export const artifactScheme = 'artifact:'

/** `sha256:<64 hex>`: the digest of the bytes, so the same content always has the same id. */
export const ArtifactId = Schema.String.check(Schema.isPattern(/^sha256:[0-9a-f]{64}$/))
export type ArtifactId = typeof ArtifactId.Type

export const artifactUri = (id: string): string => `${artifactScheme}${id}`
/** The artifact id inside an `artifact:` URI, or `undefined` for any other URI. */
export const artifactIdOf = (uri: string): string | undefined => {
  if (!uri.startsWith(artifactScheme)) return undefined
  const id = uri.slice(artifactScheme.length)
  return Schema.is(ArtifactId)(id) ? id : undefined
}

export const Artifact = Schema.Struct({
  id: ArtifactId,
  /** `artifact:<id>`: what an `AttachmentRef` part stores. */
  uri: Schema.String,
  /** Sniffed from the bytes when they carry a known signature, else the declared type, else from the name. */
  mediaType: Schema.String,
  size: Bytes,
  name: Schema.NullOr(Schema.String),
  createdAt: Millis,
  createdBy: Schema.Struct({ id: Schema.String, kind: Schema.String }),
  /** The thread the artifact was attached to or produced in, when known. */
  thread: Schema.NullOr(Schema.String),
  /** Pinned artifacts (message attachments) never expire; `artifacts.remove` deletes them. */
  pinned: Schema.Boolean,
  /** When `artifacts.prune` may delete it; null while pinned. */
  expiresAt: Schema.NullOr(Millis),
})
export type Artifact = typeof Artifact.Type

/** A short-lived capability to read one artifact's bytes without sending them through the caller (`GET <path>`). */
export const ReadHandle = Schema.Struct({
  token: Schema.String,
  /** Path on the server that serves the bytes: `/artifacts/<id>?token=<token>`. */
  path: Schema.String,
  expiresAt: Millis,
})
export type ReadHandle = typeof ReadHandle.Type

export class ArtifactNotFound extends Schema.TaggedError<ArtifactNotFound>()('ArtifactNotFound', {
  id: Schema.String,
  hint: Schema.String,
}) {}

export class ArtifactRejected extends Schema.TaggedError<ArtifactRejected>()('ArtifactRejected', {
  reason: Schema.Literals(['too-large', 'store-full', 'invalid-source', 'unreadable', 'fetch-failed', 'blocked-url', 'blocked-path']),
  message: Schema.String,
  hint: Schema.String,
}) {}

export class ArtifactStorageFailure extends Schema.TaggedError<ArtifactStorageFailure>()('ArtifactStorageFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export class ArtifactHandleInvalid extends Schema.TaggedError<ArtifactHandleInvalid>()('ArtifactHandleInvalid', {
  hint: Schema.String,
}) {}

/** Show in Finder cannot run: the caller is not this machine's own user, the store keeps no file, or no file manager answered. */
export class ArtifactRevealRefused extends Schema.TaggedError<ArtifactRevealRefused>()('ArtifactRevealRefused', {
  reason: Schema.Literals(['remote-caller', 'no-local-file', 'no-file-manager']),
  message: Schema.String,
  hint: Schema.String,
}) {}

/**
 * The id cannot name one artifact: shorter than the prefix `artifacts.list` prints, or a prefix several artifacts
 * share. `artifacts.get` and `artifacts.remove` accept the first 8+ characters of an artifact id.
 */
export class ArtifactIdInvalid extends Schema.TaggedError<ArtifactIdInvalid>()('ArtifactIdInvalid', {
  /** What the caller passed, trimmed. */
  id: Schema.String,
  reason: Schema.Literals(['too-short', 'ambiguous']),
  /** The artifacts the prefix matches, newest first; empty when the prefix is too short to look one up. */
  matches: Schema.Array(Schema.String),
  message: Schema.String,
  hint: Schema.String,
}) {}

const ArtifactAddress = Schema.String.annotate({
  description: 'The full artifact id, or any unique prefix of at least 8 characters that `notre artifacts list` prints.',
})

/** Exactly one source: a file path on the server, an http(s) URL the server fetches, base64 (or a data: URL), or text. */
export const ArtifactPutInput = Schema.Struct({
  path: Schema.optionalKey(Schema.NonEmptyString),
  url: Schema.optionalKey(Schema.NonEmptyString),
  base64: Schema.optionalKey(Schema.NonEmptyString),
  text: Schema.optionalKey(Schema.String),
  name: Schema.optionalKey(Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(255))),
  /** Used when the bytes carry no known signature. */
  mediaType: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[\w.+-]+\/[\w.+-]+$/))),
  thread: Schema.optionalKey(Schema.String),
  /** Keep until removed. Default false: the artifact expires after the configured retention. */
  pinned: Schema.optionalKey(Schema.Boolean),
  /**
   * Keep the artifact while this holder holds it (`run:<runId>`: a run record's prompt text), instead of its own
   * retention: it is deleted once its last holder is released (the run pruned) unless pinned or kept by its own expiry.
   */
  holder: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-z]+:.+$/))),
  /** Expire after this many seconds instead of the configured retention. */
  ttlSeconds: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 315_360_000 }))),
})
export type ArtifactPutInput = typeof ArtifactPutInput.Type

export const artifactsPut = defineOperation({
  id: 'artifacts.put',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Store a file as a content-addressed artifact from exactly one of `path` (read on the server; refused for remote callers, and limited to the workspace for agents), `url` (fetched by the server; public addresses only), `base64` or `text`; returns its id and `artifact:` URI. Storing the same bytes again returns the same artifact. To show the user instead of telling them — charts, mockups, tables, diagrams — store `text` with `mediaType: "text/html"` (self-contained: inline every style, script and image as data:, no network) and `thread`: the web timeline draws it as a sandboxed card whose CSS can read the page theme as `--notre-color-bg`, `--notre-color-bg-raised`, `--notre-color-bg-muted`, `--notre-color-fg`, `--notre-color-fg-muted`, `--notre-color-border`, `--notre-color-border-strong`, `--notre-color-accent`, `--notre-color-accent-subtle`, `--notre-color-success`, `--notre-color-warning`, `--notre-color-danger`, `--notre-font-sans` and `--notre-font-mono`; leave the page background to the theme. `"text/vnd.mermaid"` draws a diagram instead. Runs only when the user asked, to show the user a page or diagram that explains the work, or to keep a file a tool produced (a screenshot).',
  input: ArtifactPutInput,
  output: Artifact,
  error: Schema.Union([ArtifactRejected, ArtifactStorageFailure]),
})

export const artifactsGet = defineOperation({
  id: 'artifacts.get',
  kind: 'query',
  exposure: ['default', 'guest'],
  description:
    'Metadata of one artifact and a short-lived read handle. The bytes are included only when asked: `include: "text"` (UTF-8, `maxChars` characters from `offset`), `include: "base64"`, or `include: "thumbnail"` (an image at most 256 px a side as WebP, base64; `thumbnail` says what was sent).',
  input: Schema.Struct({
    id: ArtifactAddress,
    include: Schema.optionalKey(Schema.Literals(['none', 'text', 'base64', 'thumbnail'])),
    maxChars: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_000_000 }))),
    offset: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
      description: 'With `include: "text"`: the character to start at, to read on past a clipped text. Default 0.',
    }),
  }),
  output: Schema.Struct({
    artifact: Artifact,
    handle: ReadHandle,
    text: Schema.NullOr(Schema.String),
    /** True when text follows past `offset + maxChars`. */
    truncated: Schema.Boolean,
    base64: Schema.NullOr(Schema.String),
    /**
     * With `include: "thumbnail"`: the media type and pixel size of the bytes in `base64`. When the server cannot resize
     * (no image library on this platform, or bytes it cannot decode) `base64` is the original and `hint` says why.
     */
    thumbnail: Schema.NullOr(
      Schema.Struct({
        mediaType: Schema.String,
        width: Schema.NullOr(Schema.Int),
        height: Schema.NullOr(Schema.Int),
        hint: Schema.NullOr(Schema.String),
      }),
    ),
  }),
  error: Schema.Union([ArtifactNotFound, ArtifactIdInvalid, ArtifactStorageFailure]),
})

export const artifactsMaterialize = defineOperation({
  id: 'artifacts.materialize',
  kind: 'mutation',
  description:
    'Writes the bytes of one stored artifact into the calling thread workspace under `.notrecode/uploads/<hash>-<name>` (with its own `.gitignore`) and returns the workspace-relative path so shell and file tools reach the same file. The path is resolved by the tools-core workspace resolver. Off by default for model calls (`artifacts.materializeUploads`); an explicit call materializes on demand.',
  input: Schema.Struct({ artifactId: ArtifactId, name: Schema.optionalKey(Schema.String) }),
  output: Schema.Struct({ path: Schema.String, bytes: Bytes }),
  error: Schema.Union([ArtifactNotFound, ArtifactStorageFailure, PathOutsideWorkspace, FsFailure]),
})

export const artifactsList = defineOperation({
  id: 'artifacts.list',
  kind: 'query',
  exposure: ['default'],
  description:
    "One page of stored artifacts, newest first; `thread` narrows to one thread, `kind` to images, Markdown notes, HTML pages or other files, and `query` to names or media types containing the text. `cursor` is the previous page's `next`.",
  input: Schema.Struct({
    thread: Schema.optionalKey(Schema.String),
    kind: Schema.optionalKey(Schema.Literals(['image', 'markdown', 'page', 'file'])).annotate({
      description: 'Keep only files of this kind: image, markdown, page (HTML) or file (everything else).',
    }),
    query: Schema.optionalKey(Schema.String).annotate({ description: 'Keep only files whose name or media type contains this text, case-insensitive.' }),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
    cursor: Schema.optionalKey(Schema.String),
  }),
  output: Schema.Struct({
    artifacts: Schema.Array(Artifact),
    next: Schema.NullOr(Schema.String),
    totalBytes: Bytes,
  }),
  error: ArtifactStorageFailure,
})

export const artifactsRemove = defineOperation({
  id: 'artifacts.remove',
  kind: 'mutation',
  description:
    'Delete one artifact and its bytes; messages that point at it then show it as missing. Cannot be undone: requires `confirm: true` and runs only when the user asked.',
  input: Schema.Struct({ id: ArtifactAddress, confirm: Schema.Literal(true) }),
  output: Schema.Struct({ removed: Artifact }),
  error: Schema.Union([ArtifactNotFound, ArtifactIdInvalid, ArtifactStorageFailure]),
})

export const artifactsPrune = defineOperation({
  id: 'artifacts.prune',
  kind: 'mutation',
  description:
    'Delete every unpinned artifact past its expiry (message attachments are pinned and stay). Also runs when the plugin starts. Cannot be undone: requires `confirm: true` and runs only when the user asked.',
  input: Schema.Struct({ confirm: Schema.Literal(true) }),
  output: Schema.Struct({ removed: Schema.Int, freedBytes: Bytes }),
  error: ArtifactStorageFailure,
})

/** What `artifacts.put { holder }` accepts: `run:<runId>`, `space:<pageId>`. */
export const Holder = Schema.String.check(Schema.isPattern(/^[a-z]+:.+$/))

export const artifactsRelease = defineOperation({
  id: 'artifacts.release',
  kind: 'mutation',
  description:
    'Drop every hold one holder keeps and delete the files nothing else holds (`space:<pageId>` when a page is deleted, `run:<runId>` when a run is pruned). A file another holder keeps, a pinned one, or one still inside its own retention stays. Cannot be undone: requires `confirm: true` and runs only when the user asked.',
  input: Schema.Struct({
    holder: Holder.annotate({ description: 'The holder whose holds to drop, as `artifacts.list` prints it: `space:<pageId>` or `run:<runId>`.' }),
    confirm: Schema.Literal(true),
  }),
  output: Schema.Struct({ holder: Schema.String, removed: Schema.Int, freedBytes: Bytes }),
  error: ArtifactStorageFailure,
})

export const artifactsReveal = defineOperation({
  id: 'artifacts.reveal',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    "Show one artifact's file in the file manager of the machine notrecode runs on (Finder on macOS, its folder on Linux, Explorer on Windows). Only the installation's own user may run it, and only with the filesystem store; it opens a window on the server's screen and changes nothing. Runs only when the user asked.",
  input: Schema.Struct({ id: ArtifactAddress }),
  output: Schema.Struct({ id: ArtifactId, path: Schema.String }),
  error: Schema.Union([ArtifactNotFound, ArtifactIdInvalid, ArtifactRevealRefused, ArtifactStorageFailure]),
})

/** Redeems a read handle: what the HTTP route (`GET /artifacts/<id>?token=`) calls. Callers use `artifacts.get` instead. */
export const artifactsOpen = defineOperation({
  id: 'artifacts.open',
  kind: 'query',
  description: 'Read the bytes a read handle from artifacts.get grants, while it is valid.',
  input: Schema.Struct({ id: Schema.String, token: Schema.String }),
  output: Schema.Struct({ artifact: Artifact, bytes: Schema.Uint8Array }),
  error: Schema.Union([ArtifactNotFound, ArtifactHandleInvalid, ArtifactStorageFailure]),
})

/** What a media item is: a picture, a picture that looks like a screen capture, a page or diagram card, or any other file. */
export const MediaKind = Schema.Literals(['image', 'screenshot', 'card', 'file'])
export type MediaKind = typeof MediaKind.Type

/** Who sent it, as a filter: the people in the thread, or the agents and automations working in it. */
export const MediaSender = Schema.Literals(['person', 'agent'])
export type MediaSender = typeof MediaSender.Type

/**
 * One picture, card or file a message carries or names: an attachment, a file a tool stored (an `artifacts.put` result
 * in the message), or an image the text only names (a Markdown link, a code span, a bare path or URL).
 */
export const MediaItem = Schema.Struct({
  /** `<messageId>:<n>`: stable while the message is, so a link can name the open item. */
  id: Schema.String,
  thread: Schema.String,
  threadTitle: Schema.String,
  messageId: Schema.String,
  seq: Schema.Int,
  /** The turn the message belongs to: the number of person messages up to it, from 1 (0 before the first). */
  turn: Schema.Int,
  at: Millis,
  sender: Schema.Struct({ id: Schema.String, kind: Schema.String }),
  kind: MediaKind,
  source: Schema.Literals(['attachment', 'stored', 'named']),
  /** `artifact:sha256:…`, a workspace path, or an http(s) URL. */
  uri: Schema.String,
  name: Schema.String,
  mediaType: Schema.NullOr(Schema.String),
  /** Pixel size read from the image header, when the store holds the bytes; null for a path or URL. */
  width: Schema.NullOr(Schema.Int),
  height: Schema.NullOr(Schema.Int),
  /** A short-lived read handle path for a stored file, the URL itself for an http(s) image; null for a workspace path. */
  src: Schema.NullOr(Schema.String),
  /** A message carrying exactly two images, or images named before/after: which side this one is. */
  pair: Schema.NullOr(Schema.Literals(['before', 'after'])),
})
export type MediaItem = typeof MediaItem.Type

export const MediaInput = Schema.Struct({
  thread: Schema.optionalKey(Schema.String).annotate({ description: 'One thread id, as `notre threads list` prints it; omit for every thread.' }),
  kinds: Schema.optionalKey(Schema.Array(MediaKind)).annotate({ description: 'Keep only these kinds: image, screenshot, card, file. Omit for all.' }),
  sender: Schema.optionalKey(MediaSender).annotate({ description: 'Keep only what people (`person`) or agents (`agent`) sent. Omit for both.' }),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2000 }))).annotate({
    description: 'How many items one page holds. Default 500.',
  }),
  cursor: Schema.optionalKey(Schema.String).annotate({ description: 'The `next` of the previous page; omit for the newest page.' }),
})
export type MediaInput = typeof MediaInput.Type

export const artifactsMedia = defineOperation({
  id: 'artifacts.media',
  kind: 'query',
  exposure: ['default'],
  description:
    "Every picture, page card and file one thread's messages carry or name, or every thread's with no `thread`, newest first: attachments, files a tool stored (an `artifacts.put` result), and images the text only names (a Markdown link, a code span, a path or URL). Each says who sent it, the turn and the time, and carries a read handle path for stored files. Messages are read through `messages.list`, so the caller sees only threads it may read, with its redaction applied.",
  input: MediaInput,
  output: Schema.Struct({
    items: Schema.Array(MediaItem),
    next: Schema.NullOr(Schema.String),
    /** How many threads were read: every thread the caller may read, up to the bound, or the one asked for. */
    threads: Schema.Int,
  }),
  error: Schema.Union([ThreadNotFound, ThreadsStorageFailure, ThreadsInvalidCursor, ArtifactStorageFailure]),
})

export const operations = [
  artifactsPut,
  artifactsGet,
  artifactsMaterialize,
  artifactsList,
  artifactsRemove,
  artifactsPrune,
  artifactsRelease,
  artifactsReveal,
  artifactsOpen,
  artifactsMedia,
] as const
