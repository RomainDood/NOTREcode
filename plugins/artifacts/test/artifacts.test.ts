import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { messagesList, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Clock, Effect, Exit, FileSystem } from 'effect'
import { Base64 } from 'effect/encoding'
import { SqlClient } from 'effect/sql'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { TestClock } from 'effect/testing'
import { HttpServerResponse } from 'effect/http'
import { artifactsGet, artifactsList, artifactsOpen, artifactsPrune, artifactsPut, artifactsRelease, artifactsRemove } from '../src/contracts.ts'
import { loadSharp } from '../src/image.ts'
import { sniffMediaType } from '../src/sniff.ts'
import { runsPlugin, runsStorage } from '@notrecode/runs'
import { alice, artifactsKernel, httpStub, pngBase64, pngBytes, scratch } from './harness.ts'

/** A 16-byte MP4 opening: the box size, `ftyp`, a brand, then payload bytes a range request can isolate. */
const mp4Header = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32, 0xaa, 0xbb, 0xcc, 0xdd])
/** The same ISO box with the `avif` major brand: an AVIF image shares `ftyp` with a movie. */
const avifHeader = new Uint8Array([0x00, 0x00, 0x00, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66, 0x6d, 0x69, 0x66, 0x31, 0x00, 0x00, 0x00, 0x00])
/** The same ISO box with the `heic` major brand: a HEIF still image. */
const heicHeader = new Uint8Array([0x00, 0x00, 0x00, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63, 0x6d, 0x69, 0x66, 0x31, 0x00, 0x00, 0x00, 0x00])
/** The EBML magic, then a `DocType` element whose value is `webm`. */
const webmHeader = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d, 0x00])
/** The same EBML header carrying the `matroska` DocType: the container without the WebM subset. */
const matroskaHeader = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x42, 0x82, 0x88, 0x6d, 0x61, 0x74, 0x72, 0x6f, 0x73, 0x6b, 0x61, 0x00])

const failureOf = <A, E>(exit: Exit.Exit<A, E>) => {
  if (Exit.isSuccess(exit)) return assert.fail('expected a failure')
  const error = exit.cause.reasons.find(reason => reason._tag === 'Fail')
  return error?._tag === 'Fail' ? error.error : assert.fail('expected a typed failure')
}

describe('artifacts store', () => {
  it.live('stores by content digest: the same bytes twice are one artifact and one file', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const fs = yield* FileSystem.FileSystem
      const kernel = yield* artifactsKernel({ scratch: dir })
      const first = yield* kernel.invoke(artifactsPut, { base64: pngBase64, name: 'dot.png' })
      const again = yield* kernel.invoke(artifactsPut, { base64: `data:image/png;base64,${pngBase64}` })
      assert.match(first.id, /^sha256:[0-9a-f]{64}$/)
      assert.strictEqual(first.uri, `artifact:${first.id}`)
      assert.strictEqual(again.id, first.id)
      assert.deepInclude(first, { mediaType: 'image/png', name: 'dot.png', size: 70, pinned: false, createdBy: { id: 'alice', kind: 'human' } })
      const hex = first.id.slice('sha256:'.length)
      assert.isTrue(yield* fs.exists(dir.join('artifacts', 'sha256', hex.slice(0, 2), hex)))
      const listed = yield* kernel.invoke(artifactsList, {})
      assert.deepStrictEqual(
        listed.artifacts.map(artifact => artifact.id),
        [first.id],
      )
      assert.strictEqual(listed.totalBytes, 70)
      const read = yield* kernel.invoke(artifactsGet, { id: first.id, include: 'base64' })
      assert.strictEqual(read.base64, pngBase64)
      const metadataOnly = yield* kernel.invoke(artifactsGet, { id: first.id })
      assert.isNull(metadataOnly.base64, 'bytes travel only when asked')
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('lists by kind, thread and query, and pages the filtered rows', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const kernel = yield* artifactsKernel({ scratch: dir })
      const shot = yield* kernel.invoke(artifactsPut, { base64: pngBase64, name: 'shot.png', thread: 'thread-a' })
      const note = yield* kernel.invoke(artifactsPut, { text: '# Notes', name: 'notes.md', mediaType: 'text/markdown', thread: 'thread-a' })
      const page = yield* kernel.invoke(artifactsPut, { text: '<h1>Plan</h1>', name: 'plan.html', mediaType: 'text/html', thread: 'thread-b' })
      const log = yield* kernel.invoke(artifactsPut, { text: 'trace', name: 'trace.log', thread: 'thread-b' })
      const ids = (input: { readonly thread?: string; readonly kind?: 'image' | 'markdown' | 'page' | 'file'; readonly query?: string }) =>
        Effect.map(kernel.invoke(artifactsList, input), listed => listed.artifacts.map(artifact => artifact.id).toSorted())
      assert.deepStrictEqual(yield* ids({ kind: 'image' }), [shot.id])
      assert.deepStrictEqual(yield* ids({ kind: 'markdown' }), [note.id])
      assert.deepStrictEqual(yield* ids({ kind: 'page' }), [page.id])
      assert.deepStrictEqual(yield* ids({ kind: 'file' }), [log.id])
      assert.deepStrictEqual(yield* ids({ thread: 'thread-b' }), [page.id, log.id].toSorted())
      assert.deepStrictEqual(yield* ids({ query: 'notes' }), [note.id])
      assert.deepStrictEqual(yield* ids({ query: 'HTML' }), [page.id])
      assert.deepStrictEqual(yield* ids({ thread: 'thread-b', query: 'trace' }), [log.id])
      // A cursor pages the filtered rows, never the unfiltered ones.
      const first = yield* kernel.invoke(artifactsList, { thread: 'thread-b', limit: 1 })
      assert.strictEqual(first.artifacts.length, 1)
      assert.isNotNull(first.next)
      const second = yield* kernel.invoke(artifactsList, { thread: 'thread-b', limit: 1, cursor: first.next ?? '' })
      assert.deepStrictEqual([first.artifacts[0]?.id, second.artifacts[0]?.id].toSorted(), [page.id, log.id].toSorted())
      assert.isNull(second.next)
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a thread list holds a file its message carries even when the catalog row kept no thread', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const kernel = yield* artifactsKernel({ scratch: dir })
      const thread = yield* kernel.invoke(threadsCreate, { title: 'Fix the header' })
      const page = yield* kernel.invoke(artifactsPut, { text: '<h1>Plan</h1>', mediaType: 'text/html', name: 'plan.html' })
      yield* kernel.invoke(messagesSend, {
        thread: thread.id,
        parts: [
          { _tag: 'ToolCall', callId: 'c1', tool: 'artifacts.put', input: { text: '<h1>Plan</h1>' } },
          { _tag: 'ToolResult', callId: 'c1', output: page, isError: false },
        ],
      })
      const listed = yield* kernel.invoke(artifactsList, { thread: thread.id })
      assert.deepStrictEqual(
        listed.artifacts.map(artifact => artifact.id),
        [page.id],
      )
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a thumbnail is a small WebP of a large image, the stored bytes of a small one, and the stored bytes with a reason for a non-image', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const kernel = yield* artifactsKernel({ scratch: dir })
      const sharp = yield* loadSharp
      const large = yield* Effect.promise(() =>
        sharp({ create: { width: 2048, height: 1024, channels: 3, background: '#336699' } })
          .png({ compressionLevel: 0 })
          .toBuffer(),
      )
      const photo = yield* kernel.invoke(artifactsPut, { base64: Base64.encode(large), name: 'wide.png' })
      const thumb = yield* kernel.invoke(artifactsGet, { id: photo.id, include: 'thumbnail' })
      assert.deepStrictEqual(thumb.thumbnail, { mediaType: 'image/webp', width: 256, height: 128, hint: null })
      const sent = Base64.decode(thumb.base64 ?? '')
      assert.isTrue(sent._tag === 'Success' && sent.success.byteLength * 20 < large.byteLength, 'the thumbnail is a fraction of the image')
      const again = yield* kernel.invoke(artifactsGet, { id: photo.id, include: 'thumbnail' })
      assert.deepStrictEqual([again.base64, again.thumbnail], [thumb.base64, thumb.thumbnail], 'the same id answers the same thumbnail')

      const dot = yield* kernel.invoke(artifactsPut, { base64: pngBase64, name: 'dot.png' })
      const small = yield* kernel.invoke(artifactsGet, { id: dot.id, include: 'thumbnail' })
      assert.strictEqual(small.base64, pngBase64, 'an image within the side is sent as stored')
      assert.deepStrictEqual(small.thumbnail, { mediaType: 'image/png', width: 1, height: 1, hint: null })

      const note = yield* kernel.invoke(artifactsPut, { text: 'plain words', name: 'note.txt' })
      const text = yield* kernel.invoke(artifactsGet, { id: note.id, include: 'thumbnail' })
      assert.include(text.thumbnail?.hint ?? '', 'is not an image')
      assert.isNull((yield* kernel.invoke(artifactsGet, { id: dot.id, include: 'base64' })).thumbnail)
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('an artifact id works by any unique prefix of at least 8 characters, and a short or shared one is refused with its candidates', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const kernel = yield* artifactsKernel({ scratch: dir })
      const firstId = `sha256:${'a'.repeat(64)}`
      const secondId = `sha256:${'a'.repeat(8)}${'b'.repeat(56)}`
      const at = yield* Clock.currentTimeMillis
      // Two content digests practically never share a long prefix, so both rows are seeded; artifacts.get reads no bytes here.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient
          for (const id of [firstId, secondId])
            yield* sql`INSERT INTO artifacts (id, media_type, size, name, created_at, created_by, thread, pinned, expires_at)
                VALUES (${id}, 'text/plain', 4, NULL, ${at}, ${JSON.stringify({ id: 'alice', kind: 'human' })}, NULL, 0, NULL)`
        }).pipe(Effect.provide(SqlitePlatform.node({ filename: dir.database }))),
      )

      const short = yield* Effect.flip(kernel.invoke(artifactsGet, { id: 'sha256' }))
      assert.strictEqual(short._tag, 'ArtifactIdInvalid')
      if (short._tag === 'ArtifactIdInvalid') {
        assert.strictEqual(short.reason, 'too-short')
        assert.deepStrictEqual([...short.matches], [])
        assert.include(short.hint, 'at least the first 8 characters')
      }

      const ambiguous = yield* Effect.flip(kernel.invoke(artifactsGet, { id: `sha256:${'a'.repeat(8)}` }))
      assert.strictEqual(ambiguous._tag, 'ArtifactIdInvalid')
      if (ambiguous._tag === 'ArtifactIdInvalid') {
        assert.strictEqual(ambiguous.reason, 'ambiguous')
        assert.deepStrictEqual([...ambiguous.matches].sort(), [firstId, secondId].sort(), 'the refusal names every candidate')
        assert.include(ambiguous.hint, firstId)
        assert.include(ambiguous.hint, secondId)
      }

      const prefixed = yield* kernel.invoke(artifactsGet, { id: `sha256:${'a'.repeat(9)}` })
      assert.strictEqual(prefixed.artifact.id, firstId)
      const removed = yield* kernel.invoke(artifactsRemove, { id: `sha256:${'a'.repeat(8)}b`, confirm: true })
      assert.strictEqual(removed.removed.id, secondId, 'artifacts.remove takes the same prefix')
      assert.strictEqual((yield* kernel.invoke(artifactsGet, { id: firstId })).artifact.id, firstId, 'the full id still works')

      const missing = yield* Effect.flip(kernel.invoke(artifactsGet, { id: 'sha256:deadbeef' }))
      assert.strictEqual(missing._tag, 'ArtifactNotFound')
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('the SQLite blob store serves the same operations', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const fs = yield* FileSystem.FileSystem
      const kernel = yield* artifactsKernel({ scratch: dir, artifacts: { store: 'sqlite' } })
      const stored = yield* kernel.invoke(artifactsPut, { text: '# notes\nhello', name: 'notes.md' })
      assert.strictEqual(stored.mediaType, 'text/markdown')
      const read = yield* kernel.invoke(artifactsGet, { id: stored.id, include: 'text', maxChars: 7 })
      assert.deepInclude(read, { text: '# notes', truncated: true })
      assert.isFalse(yield* fs.exists(dir.root), 'no file was written')
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a read handle opens its artifact only, and a tampered token is refused', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const kernel = yield* artifactsKernel({ scratch: dir })
      const image = yield* kernel.invoke(artifactsPut, { base64: pngBase64 })
      const other = yield* kernel.invoke(artifactsPut, { text: 'other' })
      const { handle } = yield* kernel.invoke(artifactsGet, { id: image.id })
      assert.strictEqual(handle.path, `/artifacts/${encodeURIComponent(image.id)}?token=${encodeURIComponent(handle.token)}`)
      const opened = yield* kernel.invoke(artifactsOpen, { id: image.id, token: handle.token })
      assert.strictEqual(opened.bytes.length, 70)
      const wrongArtifact = yield* Effect.exit(kernel.invoke(artifactsOpen, { id: other.id, token: handle.token }))
      assert.strictEqual(failureOf(wrongArtifact)._tag, 'ArtifactHandleInvalid')
      const tampered = `${Number(handle.token.split('.')[0]) + 1000}.${handle.token.split('.')[1]}`
      assert.strictEqual(failureOf(yield* Effect.exit(kernel.invoke(artifactsOpen, { id: image.id, token: tampered })))._tag, 'ArtifactHandleInvalid')
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('removal needs confirm and deletes the bytes', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const fs = yield* FileSystem.FileSystem
      const kernel = yield* artifactsKernel({ scratch: dir })
      const stored = yield* kernel.invoke(artifactsPut, { base64: pngBase64, pinned: true })
      const unconfirmed = yield* Effect.exit(kernel.invokeEncoded('artifacts.remove', { id: stored.id }))
      assert.isTrue(Exit.isFailure(unconfirmed))
      yield* kernel.invoke(artifactsRemove, { id: stored.id, confirm: true })
      const hex = stored.id.slice('sha256:'.length)
      assert.isFalse(yield* fs.exists(dir.join('artifacts', 'sha256', hex.slice(0, 2), hex)))
      assert.strictEqual(failureOf(yield* Effect.exit(kernel.invoke(artifactsGet, { id: stored.id })))._tag, 'ArtifactNotFound')
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('releasing a holder deletes the file only it kept and keeps the one another holder keeps', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const fs = yield* FileSystem.FileSystem
      const kernel = yield* artifactsKernel({ scratch: dir })
      const sole = yield* kernel.invoke(artifactsPut, { text: 'a page someone deleted', holder: 'space:page-1' })
      const shared = yield* kernel.invoke(artifactsPut, { text: 'kept by two pages', holder: 'space:page-1' })
      yield* kernel.invoke(artifactsPut, { text: 'kept by two pages', holder: 'space:page-2' })
      const unconfirmed = yield* Effect.exit(kernel.invokeEncoded('artifacts.release', { holder: 'space:page-1' }))
      assert.isTrue(Exit.isFailure(unconfirmed), 'releasing deletes files, so it needs confirm')
      assert.deepStrictEqual(yield* kernel.invoke(artifactsRelease, { holder: 'space:page-1', confirm: true }), {
        holder: 'space:page-1',
        removed: 1,
        freedBytes: sole.size,
      })
      const hex = sole.id.slice('sha256:'.length)
      assert.isFalse(yield* fs.exists(dir.join('artifacts', 'sha256', hex.slice(0, 2), hex)))
      assert.strictEqual(failureOf(yield* Effect.exit(kernel.invoke(artifactsGet, { id: sole.id })))._tag, 'ArtifactNotFound')
      assert.strictEqual((yield* kernel.invoke(artifactsGet, { id: shared.id })).artifact.id, shared.id)
      assert.deepStrictEqual(yield* kernel.invoke(artifactsRelease, { holder: 'space:page-1', confirm: true }), {
        holder: 'space:page-1',
        removed: 0,
        freedBytes: 0,
      })
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

describe('artifacts limits', () => {
  it.live('a file over maxBytes is refused before anything is stored, with a hint', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const kernel = yield* artifactsKernel({ scratch: dir, artifacts: { maxBytes: 10 } })
      const error = failureOf(yield* Effect.exit(kernel.invoke(artifactsPut, { text: '12345678901' })))
      assert.strictEqual(error._tag, 'ArtifactRejected')
      assert(error._tag === 'ArtifactRejected')
      assert.strictEqual(error.reason, 'too-large')
      assert.include(error.hint, 'maxBytes')
      const tooLargeBase64 = failureOf(yield* Effect.exit(kernel.invoke(artifactsPut, { base64: pngBase64 })))
      assert(tooLargeBase64._tag === 'ArtifactRejected')
      assert.strictEqual(tooLargeBase64.reason, 'too-large')
      assert.deepStrictEqual((yield* kernel.invoke(artifactsList, {})).artifacts, [])
      yield* kernel.invoke(artifactsPut, { text: '1234567890' })
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('the store total is bounded: a put past maxTotalBytes fails until room is freed', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const kernel = yield* artifactsKernel({ scratch: dir, artifacts: { maxTotalBytes: 100 } })
      const first = yield* kernel.invoke(artifactsPut, { base64: pngBase64 })
      const full = failureOf(yield* Effect.exit(kernel.invoke(artifactsPut, { text: 'x'.repeat(40) })))
      assert(full._tag === 'ArtifactRejected')
      assert.strictEqual(full.reason, 'store-full')
      assert.include(full.hint, 'artifacts.prune')
      yield* kernel.invoke(artifactsRemove, { id: first.id, confirm: true })
      yield* kernel.invoke(artifactsPut, { text: 'x'.repeat(40) })
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('exactly one source is required', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const kernel = yield* artifactsKernel({ scratch: dir })
      const both = failureOf(yield* Effect.exit(kernel.invoke(artifactsPut, { text: 'a', base64: pngBase64 })))
      assert(both._tag === 'ArtifactRejected')
      assert.strictEqual(both.reason, 'invalid-source')
      const none = failureOf(yield* Effect.exit(kernel.invoke(artifactsPut, { name: 'x' })))
      assert(none._tag === 'ArtifactRejected')
      assert.strictEqual(none.reason, 'invalid-source')
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

describe('artifacts retention', () => {
  it.effect('prune deletes unpinned artifacts past their expiry and keeps pinned ones', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const fs = yield* FileSystem.FileSystem
      const kernel = yield* artifactsKernel({ scratch: dir, artifacts: { retentionDays: 1 } })
      const screenshot = yield* kernel.invoke(artifactsPut, { base64: pngBase64, ttlSeconds: 60 })
      const attachment = yield* kernel.invoke(artifactsPut, { text: 'keep me', pinned: true })
      const retained = yield* kernel.invoke(artifactsPut, { text: 'one day' })
      assert.strictEqual(retained.expiresAt, retained.createdAt + 86_400_000)
      assert.isNull(attachment.expiresAt)
      assert.deepStrictEqual(yield* kernel.invoke(artifactsPrune, { confirm: true }), { removed: 0, freedBytes: 0 })
      yield* TestClock.adjust('61 seconds')
      assert.deepStrictEqual(yield* kernel.invoke(artifactsPrune, { confirm: true }), { removed: 1, freedBytes: 70 })
      const hex = screenshot.id.slice('sha256:'.length)
      assert.isFalse(yield* fs.exists(dir.join('artifacts', 'sha256', hex.slice(0, 2), hex)))
      yield* TestClock.adjust('1 day')
      assert.deepStrictEqual(yield* kernel.invoke(artifactsPrune, { confirm: true }), { removed: 1, freedBytes: 7 })
      assert.deepStrictEqual(
        (yield* kernel.invoke(artifactsList, {})).artifacts.map(artifact => artifact.id),
        [attachment.id],
      )
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('a handle expires after handleTtlSeconds', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const kernel = yield* artifactsKernel({ scratch: dir, artifacts: { handleTtlSeconds: 10 } })
      const stored = yield* kernel.invoke(artifactsPut, { text: 'secret plan' })
      const { handle } = yield* kernel.invoke(artifactsGet, { id: stored.id })
      yield* kernel.invoke(artifactsOpen, { id: stored.id, token: handle.token })
      yield* TestClock.adjust('11 seconds')
      assert.strictEqual(failureOf(yield* Effect.exit(kernel.invoke(artifactsOpen, { id: stored.id, token: handle.token })))._tag, 'ArtifactHandleInvalid')
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('runs.storage counts the artifacts run records hold, once each, and none of the others', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const kernel = yield* artifactsKernel({ scratch: dir, providers: [runsPlugin({ storageWarning: false })] })
      yield* kernel.invoke(artifactsPut, { text: 'prompt', holder: 'run:a' })
      yield* kernel.invoke(artifactsPut, { text: 'prompt', holder: 'run:b' })
      yield* kernel.invoke(artifactsPut, { text: 'other prompt', holder: 'run:b' })
      yield* kernel.invoke(artifactsPut, { text: 'unrelated tool output' })
      assert.deepStrictEqual(yield* kernel.invoke(runsStorage, {}), {
        runs: 0,
        settled: 0,
        heldArtifacts: 2,
        heldBytes: 'prompt'.length + 'other prompt'.length,
      })
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

describe('artifacts sources', () => {
  it.live('reads a path relative to the project and fetches a URL, refusing private hosts unless allowed', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const fs = yield* FileSystem.FileSystem
      yield* fs.writeFileString(dir.join('notes.txt'), 'from disk')
      const server = yield* httpStub(request =>
        Effect.succeed(
          request.url.includes('big')
            ? HttpServerResponse.text('y'.repeat(200), { contentType: 'text/plain' })
            : HttpServerResponse.uint8Array(pngBytes(), { contentType: 'application/octet-stream' }),
        ),
      )
      const strict = yield* artifactsKernel({ scratch: dir })
      const fromDisk = yield* strict.invoke(artifactsPut, { path: 'notes.txt' })
      assert.deepInclude(fromDisk, { name: 'notes.txt', mediaType: 'text/plain', size: 9 })
      const blocked = failureOf(yield* Effect.exit(strict.invoke(artifactsPut, { url: `${server.baseUrl}/dot.png` })))
      assert(blocked._tag === 'ArtifactRejected')
      assert.strictEqual(blocked.reason, 'blocked-url')
      assert.lengthOf(server.received, 0, 'nothing was requested')

      const open = yield* artifactsKernel({ scratch: dir, artifacts: { allowPrivateUrls: true, maxBytes: 100 } })
      const fetched = yield* open.invoke(artifactsPut, { url: `${server.baseUrl}/shots/dot.png` })
      assert.deepInclude(fetched, { name: 'dot.png', mediaType: 'image/png', size: 70 })
      const big = failureOf(yield* Effect.exit(open.invoke(artifactsPut, { url: `${server.baseUrl}/big.txt` })))
      assert(big._tag === 'ArtifactRejected')
      assert.strictEqual(big.reason, 'too-large')
      const notHttp = failureOf(yield* Effect.exit(open.invoke(artifactsPut, { url: 'file:///etc/passwd' })))
      assert(notHttp._tag === 'ArtifactRejected')
      assert.strictEqual(notHttp.reason, 'invalid-source')
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it('sniffs the bytes: a known signature wins, a declared image without one is not trusted', () => {
    const png = pngBytes()
    assert.strictEqual(sniffMediaType({ bytes: png, declared: 'text/plain' }), 'image/png')
    assert.strictEqual(sniffMediaType({ bytes: new TextEncoder().encode('hello'), declared: 'image/png', name: 'fake.png' }), 'text/plain')
    assert.strictEqual(sniffMediaType({ bytes: new TextEncoder().encode('{"a":1}'), name: 'data.json' }), 'application/json')
    // A generator prints an STL as text; its name still makes it a model, so the route downloads it instead of drawing it.
    assert.strictEqual(sniffMediaType({ bytes: new TextEncoder().encode('solid model\nfacet normal 0 -1 0\n'), name: 'boitier.stl' }), 'model/stl')
    assert.strictEqual(sniffMediaType({ bytes: new TextEncoder().encode('solid model\n'), name: 'boitier.STL' }), 'model/stl')
    assert.strictEqual(sniffMediaType({ bytes: new Uint8Array([0, 1, 2, 3]) }), 'application/octet-stream')
    assert.strictEqual(sniffMediaType({ bytes: new TextEncoder().encode('%PDF-1.7\n') }), 'application/pdf')
  })

  it('sniffs video by its container: `ftyp` at byte 4, and EBML only when its DocType says webm', () => {
    assert.strictEqual(sniffMediaType({ bytes: mp4Header }), 'video/mp4')
    assert.strictEqual(sniffMediaType({ bytes: webmHeader }), 'video/webm')
    // The same EBML magic with another DocType is Matroska, a different format.
    assert.strictEqual(sniffMediaType({ bytes: matroskaHeader }), 'application/octet-stream')
    assert.strictEqual(
      sniffMediaType({ bytes: new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]) }),
      'application/octet-stream',
      'eight bytes is too short to hold the box size and `ftyp`',
    )
    assert.strictEqual(
      sniffMediaType({ bytes: new TextEncoder().encode('hello'), declared: 'video/mp4', name: 'fake.mp4' }),
      'text/plain',
      'a declared video type without its signature is not trusted, exactly like an image',
    )
  })

  it('sniffs an ISO box by its major brand: an AVIF or a HEIC is an image, never `video/mp4`', () => {
    assert.strictEqual(sniffMediaType({ bytes: avifHeader }), 'image/avif')
    assert.strictEqual(sniffMediaType({ bytes: heicHeader }), 'image/heic')
    assert.strictEqual(
      sniffMediaType({ bytes: avifHeader, declared: 'video/mp4', name: 'photo.mp4' }),
      'image/avif',
      'the brand wins over the name and the declared type, so a phone photo is never served as a movie',
    )
    assert.strictEqual(sniffMediaType({ bytes: mp4Header }), 'video/mp4', 'an `mp42` brand is still a movie')
  })
})

describe('message attachments', () => {
  it.live('messages.send stores attachments as pinned artifacts and writes AttachmentRef parts', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const kernel = yield* artifactsKernel({ scratch: dir })
      const thread = yield* kernel.invoke(threadsCreate, { title: 'Look at this' })
      const message = yield* kernel.invoke(messagesSend, {
        thread: thread.id,
        parts: [{ _tag: 'Text', text: 'what is wrong here?' }],
        attachments: [
          { base64: `data:image/png;base64,${pngBase64}`, name: 'screen.png' },
          { text: 'stack trace', name: 'trace.log' },
        ],
      })
      const [text, image, log] = message.parts
      assert.deepStrictEqual(text, { _tag: 'Text', text: 'what is wrong here?' })
      assert(image?._tag === 'AttachmentRef' && log?._tag === 'AttachmentRef')
      assert.deepInclude(image, { mediaType: 'image/png', name: 'screen.png', size: 70 })
      assert.match(image.uri, /^artifact:sha256:/)
      assert.deepInclude(log, { mediaType: 'text/plain', name: 'trace.log' })
      const stored = yield* kernel.invoke(artifactsGet, { id: image.uri.slice('artifact:'.length) })
      assert.deepInclude(stored.artifact, { pinned: true, thread: thread.id, expiresAt: null })
      const listed = (yield* kernel.invoke(messagesList, { thread: thread.id })).messages[0]
      assert.deepStrictEqual(listed?.parts, message.parts, 'the stored message holds references, never bytes')
      const onlyImage = yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [], attachments: [{ base64: pngBase64 }] })
      assert.strictEqual(onlyImage.parts.length, 1)
      const empty = yield* Effect.exit(kernel.invokeEncoded('messages.send', { thread: thread.id, parts: [] }))
      assert.isTrue(Exit.isFailure(empty), 'a message needs a part or an attachment')
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a rejected attachment fails the send with its hint; without the artifacts plugin the hint says to enable it', () =>
    Effect.gen(function* () {
      const dir = yield* scratch
      const limited = yield* artifactsKernel({ scratch: dir, artifacts: { maxBytes: 4 } })
      const thread = yield* limited.invoke(threadsCreate, { title: 'Too big' })
      const tooBig = failureOf(yield* Effect.exit(limited.invoke(messagesSend, { thread: thread.id, parts: [], attachments: [{ text: 'hello world' }] })))
      assert(tooBig._tag === 'MessageAttachmentFailed')
      assert.include(tooBig.message, 'attachment 1')
      assert.include(tooBig.hint, 'maxBytes')
      assert.deepStrictEqual((yield* limited.invoke(messagesList, { thread: thread.id })).messages, [], 'nothing was posted')

      const bare = yield* artifactsKernel({ scratch: dir, withArtifacts: false })
      const unhandled = failureOf(yield* Effect.exit(bare.invoke(messagesSend, { thread: thread.id, parts: [], attachments: [{ text: 'x' }] })))
      assert(unhandled._tag === 'MessageAttachmentFailed')
      assert.include(unhandled.hint, 'notre plugins enable artifacts')
    }).pipe(withInvocation(alice), Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
