import type { Migration } from '@notrecode/storage'
import { Effect, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { Artifact, ArtifactStorageFailure, artifactUri } from './contracts.ts'

export const catalogMigrations: ReadonlyArray<Migration> = [
  {
    id: '001-artifacts-catalog',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          sql`CREATE TABLE artifacts (
            id TEXT PRIMARY KEY,
            media_type TEXT NOT NULL,
            size INTEGER NOT NULL,
            name TEXT,
            created_at INTEGER NOT NULL,
            created_by TEXT NOT NULL,
            thread TEXT,
            pinned INTEGER NOT NULL,
            expires_at INTEGER
          )`,
          sql`CREATE INDEX artifacts_by_created ON artifacts (created_at DESC, id DESC)`,
          sql`CREATE INDEX artifacts_by_thread ON artifacts (thread, created_at DESC)`,
          sql`CREATE INDEX artifacts_by_expiry ON artifacts (expires_at) WHERE expires_at IS NOT NULL`,
          // One HMAC key per database, so read handles survive a reload or restart until they expire.
          sql`CREATE TABLE artifact_handle_key (id INTEGER PRIMARY KEY CHECK (id = 1), key BLOB NOT NULL)`,
        ]),
      ),
    ),
  },
  {
    // Who keeps an artifact alive besides its own expiry: `run:<id>` for a run record's prompt text (`holder` on put).
    id: '002-artifact-holders',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          sql`CREATE TABLE artifact_holders (artifact_id TEXT NOT NULL, holder TEXT NOT NULL, PRIMARY KEY (artifact_id, holder)) WITHOUT ROWID`,
          sql`CREATE INDEX artifact_holders_by_holder ON artifact_holders (holder)`,
        ]),
      ),
    ),
  },
]

const Row = Schema.Struct({
  id: Schema.String,
  media_type: Schema.String,
  size: Schema.Number,
  name: Schema.NullOr(Schema.String),
  created_at: Schema.Number,
  created_by: Schema.String,
  thread: Schema.NullOr(Schema.String),
  pinned: Schema.Number,
  expires_at: Schema.NullOr(Schema.Number),
})
type Row = typeof Row.Type

const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Row))
const decodeCreatedBy = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ id: Schema.String, kind: Schema.String })))
const decodeArtifact = Schema.decodeUnknownEffect(Artifact)
const decodeTotal = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ total: Schema.NullOr(Schema.Number) })))
const decodeIds = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ artifact_id: Schema.String })))
const decodeHeld = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ count: Schema.Number, bytes: Schema.NullOr(Schema.Number) })))
const decodeKey = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ key: Schema.Uint8Array })))

const storageFailure = (cause: { readonly message: string }) =>
  new ArtifactStorageFailure({
    message: `the artifact catalog could not be read or written: ${cause.message}`,
    hint: 'check that the SQLite database file is writable and not locked by another process, then retry',
  })

const toArtifact = (row: Row) =>
  Effect.flatMap(decodeCreatedBy(row.created_by), createdBy =>
    decodeArtifact({
      id: row.id,
      uri: artifactUri(row.id),
      mediaType: row.media_type,
      size: row.size,
      name: row.name,
      createdAt: row.created_at,
      createdBy,
      thread: row.thread,
      pinned: row.pinned === 1,
      expiresAt: row.expires_at,
    }),
  )

const toArtifacts = (rows: ReadonlyArray<Row>) => Effect.forEach(rows, toArtifact)

const columns = 'id, media_type, size, name, created_at, created_by, thread, pinned, expires_at'

/** The artifact metadata in this plugin's SQLite tables; bytes live in the `ArtifactStore`. */
export const makeCatalog = (sql: SqlClient.SqlClient) => ({
  get: (id: string) =>
    sql.unsafe(`SELECT ${columns} FROM artifacts WHERE id = ?`, [id]).pipe(
      Effect.flatMap(decodeRows),
      Effect.flatMap(toArtifacts),
      Effect.map(rows => rows[0]),
      Effect.mapError(storageFailure),
    ),

  /** Content-addressed: a row another writer inserted first for the same bytes stays, and this insert does nothing. */
  insert: (artifact: Artifact) =>
    Effect.asVoid(
      sql`INSERT INTO artifacts (id, media_type, size, name, created_at, created_by, thread, pinned, expires_at)
        VALUES (${artifact.id}, ${artifact.mediaType}, ${artifact.size}, ${artifact.name}, ${artifact.createdAt},
          ${JSON.stringify(artifact.createdBy)}, ${artifact.thread}, ${artifact.pinned ? 1 : 0}, ${artifact.expiresAt})
        ON CONFLICT (id) DO NOTHING`,
    ).pipe(Effect.mapError(storageFailure)),

  /** Storing known bytes again keeps the first metadata but may pin it or push its expiry later, never sooner. */
  refresh: (options: { readonly id: string; readonly pinned: boolean; readonly expiresAt: number | null }) =>
    Effect.asVoid(
      options.pinned
        ? sql`UPDATE artifacts SET pinned = 1, expires_at = NULL WHERE id = ${options.id}`
        : sql`UPDATE artifacts SET expires_at = MAX(expires_at, ${options.expiresAt}) WHERE id = ${options.id} AND pinned = 0`,
    ).pipe(Effect.mapError(storageFailure)),

  page: (options: {
    readonly thread: string | undefined
    readonly threadIds?: ReadonlyArray<string> | undefined
    readonly kind: 'image' | 'markdown' | 'page' | 'file' | undefined
    readonly query: string | undefined
    readonly limit: number
    readonly after: { readonly createdAt: number; readonly id: string } | undefined
  }) => {
    const conditions: Array<string> = []
    const params: Array<string | number> = []
    if (options.thread !== undefined) {
      const linked = options.threadIds ?? []
      if (linked.length === 0) {
        conditions.push('thread = ?')
        params.push(options.thread)
      } else {
        conditions.push(`(thread = ? OR id IN (${linked.map(() => '?').join(', ')}))`)
        params.push(options.thread, ...linked)
      }
    }
    const name = "LOWER(COALESCE(name, ''))"
    const mediaType = 'LOWER(media_type)'
    const image = `${mediaType} IN ('image/png', 'image/jpeg', 'image/gif', 'image/webp')`
    const markdown = `(${mediaType} LIKE 'text/markdown%' OR ${mediaType} LIKE 'text/x-markdown%' OR ${name} LIKE '%.md' OR ${name} LIKE '%.markdown')`
    const page = `(${mediaType} LIKE 'text/html%' OR ${name} LIKE '%.html' OR ${name} LIKE '%.htm')`
    if (options.kind === 'image') conditions.push(image)
    if (options.kind === 'markdown') conditions.push(markdown)
    if (options.kind === 'page') conditions.push(page)
    if (options.kind === 'file') conditions.push(`NOT (${image} OR ${markdown} OR ${page})`)
    const query = options.query?.trim().toLowerCase() ?? ''
    if (query !== '') {
      conditions.push(`(INSTR(${name}, ?) > 0 OR INSTR(${mediaType}, ?) > 0)`)
      params.push(query, query)
    }
    if (options.after !== undefined) {
      conditions.push('(created_at < ? OR (created_at = ? AND id < ?))')
      params.push(options.after.createdAt, options.after.createdAt, options.after.id)
    }
    const where = conditions.length === 0 ? '' : `WHERE ${conditions.join(' AND ')}`
    return sql
      .unsafe(`SELECT ${columns} FROM artifacts ${where} ORDER BY created_at DESC, id DESC LIMIT ?`, [...params, options.limit])
      .pipe(Effect.flatMap(decodeRows), Effect.flatMap(toArtifacts), Effect.mapError(storageFailure))
  },

  /** The artifact ids starting with `prefix`, newest first: what a copied artifact id is resolved against. */
  matching: (prefix: string) =>
    sql<{ readonly artifact_id: string }>`SELECT id AS artifact_id FROM artifacts WHERE id >= ${prefix} AND id < ${`${prefix}\uffff`}
      ORDER BY created_at DESC, id DESC LIMIT 10`.pipe(
      Effect.flatMap(decodeIds),
      Effect.map(rows => rows.map(row => row.artifact_id)),
      Effect.mapError(storageFailure),
    ),

  totalBytes: () =>
    sql`SELECT SUM(size) AS total FROM artifacts`.pipe(
      Effect.flatMap(decodeTotal),
      Effect.map(rows => rows[0]?.total ?? 0),
      Effect.mapError(storageFailure),
    ),

  /** Distinct artifacts some holder starting with `prefix` keeps, and their bytes (a range on the holder index). */
  heldBy: (prefix: string) =>
    sql`SELECT COUNT(*) AS count, SUM(size) AS bytes FROM artifacts WHERE id IN (
        SELECT artifact_id FROM artifact_holders WHERE holder >= ${prefix} AND holder < ${`${prefix}\uffff`})`.pipe(
      Effect.flatMap(decodeHeld),
      Effect.map(rows => ({ artifacts: rows[0]?.count ?? 0, bytes: rows[0]?.bytes ?? 0 })),
      Effect.mapError(storageFailure),
    ),

  /** The ids among `ids` some holder keeps: what `prune` and the leftovers scan leave alone whatever their expiry. */
  heldAmong: (ids: ReadonlyArray<string>) =>
    ids.length === 0
      ? Effect.succeed<ReadonlySet<string>>(new Set())
      : sql`SELECT DISTINCT artifact_id FROM artifact_holders WHERE ${sql.in('artifact_id', ids)}`.pipe(
          Effect.flatMap(decodeIds),
          Effect.map((rows): ReadonlySet<string> => new Set(rows.map(row => row.artifact_id))),
          Effect.mapError(storageFailure),
        ),

  expired: (now: number) =>
    sql
      .unsafe(
        `SELECT ${columns} FROM artifacts WHERE pinned = 0 AND expires_at IS NOT NULL AND expires_at <= ?
          AND NOT EXISTS (SELECT 1 FROM artifact_holders h WHERE h.artifact_id = artifacts.id)`,
        [now],
      )
      .pipe(Effect.flatMap(decodeRows), Effect.flatMap(toArtifacts), Effect.mapError(storageFailure)),

  remove: (id: string) =>
    Effect.asVoid(Effect.andThen(sql`DELETE FROM artifact_holders WHERE artifact_id = ${id}`, sql`DELETE FROM artifacts WHERE id = ${id}`)).pipe(
      Effect.mapError(storageFailure),
    ),

  hold: (id: string, holder: string) =>
    Effect.asVoid(sql`INSERT OR IGNORE INTO artifact_holders (artifact_id, holder) VALUES (${id}, ${holder})`).pipe(Effect.mapError(storageFailure)),

  /** `to` holds everything `from` holds (a forked run keeps its source's recorded prompts). */
  copyHolder: (from: string, to: string) =>
    Effect.asVoid(
      sql`INSERT OR IGNORE INTO artifact_holders (artifact_id, holder) SELECT artifact_id, ${to} FROM artifact_holders WHERE holder = ${from}`,
    ).pipe(Effect.mapError(storageFailure)),

  /** Drops `holder`; returns the ids of the artifacts it held that nothing holds any more. */
  release: (holder: string) =>
    Effect.gen(function* () {
      // Read before the delete: the ids this holder kept that no other holder keeps.
      const orphans = yield* decodeIds(
        yield* sql`SELECT artifact_id FROM artifact_holders h WHERE h.holder = ${holder}
          AND NOT EXISTS (SELECT 1 FROM artifact_holders o WHERE o.artifact_id = h.artifact_id AND o.holder != ${holder})`,
      )
      yield* sql`DELETE FROM artifact_holders WHERE holder = ${holder}`

      return orphans.map(row => row.artifact_id)
    }).pipe(Effect.mapError(storageFailure)),

  /**
   * The handle-signing key, created on first use. Read first: the insert takes the write lock even when the key exists,
   * which stalls every boot behind another process's transaction.
   */
  handleKey: (fresh: Uint8Array) =>
    Effect.gen(function* () {
      const stored = yield* decodeKey(yield* sql`SELECT key FROM artifact_handle_key WHERE id = 1`)
      if (stored[0] !== undefined) return stored[0].key
      yield* sql`INSERT INTO artifact_handle_key (id, key) VALUES (1, ${fresh}) ON CONFLICT (id) DO NOTHING`
      const rows = yield* decodeKey(yield* sql`SELECT key FROM artifact_handle_key WHERE id = 1`)

      return rows[0]?.key ?? fresh
    }).pipe(Effect.mapError(storageFailure)),
})
