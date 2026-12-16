import type { PinRef } from '@notrecode/kernel/kernel-service'
import { type Migration, transaction } from '@notrecode/storage'
import { Clock, Effect, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { ApprovalRemember } from './approval.ts'
import { JournalError, RunEventBody, StaleEpoch, RunStates } from './contracts.ts'
import { CompensationState, RunState, StoppedBy } from './run-schemas.ts'

const statements = (...texts: ReadonlyArray<string>): Migration['run'] =>
  Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => Effect.forEach(texts, text => sql.unsafe(text), { discard: true }))

export const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-journal',
    run: statements(
      `CREATE TABLE runs (
        run_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        thread_id TEXT,
        input TEXT NOT NULL,
        snapshot TEXT NOT NULL,
        state TEXT NOT NULL,
        pin_identity TEXT NOT NULL,
        pin_plugins TEXT NOT NULL,
        epoch INTEGER NOT NULL DEFAULT 0,
        output TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      `CREATE INDEX runs_state ON runs (state, updated_at)`,
      `CREATE INDEX runs_thread ON runs (thread_id, updated_at)`,
      `CREATE TABLE run_activities (
        run_id TEXT NOT NULL,
        name TEXT NOT NULL,
        result TEXT NOT NULL,
        epoch INTEGER NOT NULL,
        committed_at INTEGER NOT NULL,
        PRIMARY KEY (run_id, name)
      ) WITHOUT ROWID`,
      `CREATE TABLE run_signals (
        run_id TEXT NOT NULL,
        signal_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        payload TEXT NOT NULL,
        received_at INTEGER NOT NULL,
        consumed_at INTEGER,
        PRIMARY KEY (run_id, signal_id)
      ) WITHOUT ROWID`,
      `CREATE TABLE run_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        at INTEGER NOT NULL,
        body TEXT NOT NULL
      )`,
      `CREATE INDEX run_events_run ON run_events (run_id, seq)`,
    ),
  },
  {
    id: '002-waits',
    run: statements(
      `CREATE TABLE run_waits (
        run_id TEXT NOT NULL,
        key TEXT NOT NULL,
        kind TEXT NOT NULL,
        due_at INTEGER,
        event TEXT,
        created_at INTEGER NOT NULL,
        settled_at INTEGER,
        PRIMARY KEY (run_id, key)
      ) WITHOUT ROWID`,
      `CREATE INDEX run_waits_due ON run_waits (settled_at, due_at)`,
      `CREATE INDEX run_waits_event ON run_waits (event, settled_at)`,
    ),
  },
  {
    id: '003-lease',
    run: statements(`ALTER TABLE runs ADD COLUMN owner TEXT`, `ALTER TABLE runs ADD COLUMN lease_until INTEGER`),
  },
  {
    id: '004-sagas-and-children',
    run: statements(
      `ALTER TABLE runs ADD COLUMN parent_run_id TEXT`,
      `ALTER TABLE runs ADD COLUMN compensation TEXT`,
      `ALTER TABLE runs ADD COLUMN compensation_error TEXT`,
      `CREATE INDEX runs_parent ON runs (parent_run_id, created_at)`,
      `CREATE INDEX runs_compensation ON runs (compensation)`,
      `ALTER TABLE run_activities ADD COLUMN compensable INTEGER NOT NULL DEFAULT 0`,
    ),
  },
  {
    // What each step depended on (runs.record); a retried step replaces its entry. Insertion order is step order.
    id: '005-records',
    run: statements(`CREATE TABLE run_records (
        run_id TEXT NOT NULL,
        name TEXT NOT NULL,
        at INTEGER NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY (run_id, name)
      )`),
  },
  {
    // The run's absolute deadline (start + timeout): parked runs past it are cancelled by the timer, a running one by
    // the drive racing it. Absolute and journaled, so it survives a restart and a later clock move still fires it.
    id: '006-run-timeouts',
    run: statements(
      'ALTER TABLE runs ADD COLUMN timeout_millis INTEGER',
      'ALTER TABLE runs ADD COLUMN deadline_at INTEGER',
      'CREATE INDEX runs_deadline ON runs (deadline_at) WHERE deadline_at IS NOT NULL',
    ),
  },
  {
    // The project a run acts on, recorded at start from the caller's project scope. Null for runs started before this
    // column existed: their project is their thread's, which recovery reads (chunk H of plans/thin-client.md).
    id: '007-run-project',
    run: statements('ALTER TABLE runs ADD COLUMN project TEXT', 'CREATE INDEX runs_project ON runs (project, state, updated_at)'),
  },
  {
    // How many times recovery redrove this run after a restart. In the run's own row, so the count a cap needs survives
    // every restart instead of resetting with the process that crashed.
    id: '008-redrive-cap',
    run: statements('ALTER TABLE runs ADD COLUMN redrives INTEGER NOT NULL DEFAULT 0'),
  },
  {
    // At most one live run per exclusive key (one sync pass per binding): the partial index admits a second run only
    // once the first settled, atomically, so two processes starting a pass at once cannot both win.
    id: '009-exclusive-key',
    run: statements(
      'ALTER TABLE runs ADD COLUMN exclusive_key TEXT',
      `CREATE UNIQUE INDEX runs_exclusive_live ON runs (exclusive_key) WHERE exclusive_key IS NOT NULL AND state NOT IN ('completed', 'failed', 'cancelled')`,
    ),
  },
  {
    // A parked pass (waiting, waiting for approval, paused) frees its key too: one stuck pass must not block the binding.
    // Only a run being driven, or about to be, holds it.
    id: '010-exclusive-key-driven',
    run: statements(
      'DROP INDEX runs_exclusive_live',
      `CREATE UNIQUE INDEX runs_exclusive_driven ON runs (exclusive_key) WHERE exclusive_key IS NOT NULL AND state IN ('queued', 'running')`,
    ),
  },
  {
    // A handover releases a run with no redrive spent (`handed_over`), and a redrive that got past the point it died at
    // resets the streak (`redrive_point`: the run's committed activity count at the last counted redrive).
    id: '011-redrive-progress',
    run: statements(
      'ALTER TABLE runs ADD COLUMN handed_over INTEGER NOT NULL DEFAULT 0',
      'ALTER TABLE runs ADD COLUMN redrive_point INTEGER NOT NULL DEFAULT 0',
    ),
  },
  {
    // The plugin ids a run's drives called into; null for a run that has not recorded them, which recovery treats as
    // depending on every plugin it pinned.
    id: '012-run-dependencies',
    run: statements('ALTER TABLE runs ADD COLUMN depends_on TEXT'),
  },
]

const RunRow = Schema.Struct({
  run_id: Schema.String,
  kind: Schema.String,
  thread_id: Schema.NullOr(Schema.String),
  input: Schema.fromJsonString(Schema.Json),
  snapshot: Schema.String,
  state: RunState,
  pin_identity: Schema.String,
  pin_plugins: Schema.fromJsonString(Schema.Array(Schema.String)),
  epoch: Schema.Number,
  output: Schema.NullOr(Schema.fromJsonString(Schema.Json)),
  created_at: Schema.Number,
  updated_at: Schema.Number,
  /** The process driving the run and until when; both null when no process drives it. */
  owner: Schema.NullOr(Schema.String),
  lease_until: Schema.NullOr(Schema.Number),
  parent_run_id: Schema.NullOr(Schema.String),
  compensation: Schema.NullOr(CompensationState),
  compensation_error: Schema.NullOr(Schema.String),
  timeout_millis: Schema.NullOr(Schema.Number),
  deadline_at: Schema.NullOr(Schema.Number),
  /** The project the run acts on; null for runs started before the column existed. */
  project: Schema.NullOr(Schema.String),
  /** Restart recoveries that redrove this run; `runs.get` shows it and the redrive cap is read against it. */
  redrives: Schema.Number,
  /** Set when a handover released the run at its step boundary: taking it over spends no redrive. */
  handed_over: Schema.Number,
  /** The run's committed activity count when a redrive was last counted: progress past it resets the streak. */
  redrive_point: Schema.Number,
  /** At most one queued or running run per key (`runs.start { exclusiveKey }`); null for most runs. */
  exclusive_key: Schema.NullOr(Schema.String),
  /**
   * The plugin ids whose contributions the run's drives ran (its kind's body, and every call its steps made). Null:
   * not recorded, so a removed plugin it pinned counts as one it depends on.
   */
  depends_on: Schema.NullOr(Schema.fromJsonString(Schema.Array(Schema.String))),
})
export type RunRow = typeof RunRow.Type

/**
 * Which runs one recovery pass may touch when the runtime belongs to `project`: its own runs, plus the runs from
 * before `runs.project` was recorded whose thread this project adopted (`inherited`). Unscoped (`undefined`), a pass
 * sees every run, which is what a runtime without a project does.
 */
export interface ProjectScope {
  readonly project: string
  readonly inherited: ReadonlyArray<string>
}

/** `skip` carries a `runs.skip` value for one activity; the body consumes it there, never at a boundary. */
const SignalKind = Schema.Literals(['approve', 'reject', 'cancel', 'pause', 'wake', 'skip'])
export type SignalKind = typeof SignalKind.Type
/** `reason` is absent when a rejection did not give one; approve, cancel and pause always set one. */
/** `data` is what a `wake` signal carries to the waiting body (the event payload); other kinds have none. */
const SignalPayload = Schema.Struct({
  key: Schema.NullOr(Schema.String),
  by: Schema.String,
  /** What `by` is, for a cancel or pause: who stopped the run (`StoppedBy.as`). */
  as: Schema.optionalKey(StoppedBy.fields.as),
  /** The surface that caller came in through, for a cancel or pause (`StoppedBy.via`). */
  via: Schema.optionalKey(StoppedBy.fields.via),
  reason: Schema.optionalKey(Schema.String),
  data: Schema.optionalKey(Schema.Json),
  /** An approve that reaches past its call (`runs.approve { remember }`). */
  remember: Schema.optionalKey(ApprovalRemember),
})
const SignalRow = Schema.Struct({ signal_id: Schema.String, kind: SignalKind, payload: Schema.fromJsonString(SignalPayload) })
const SignalHistoryRow = Schema.Struct({ ...SignalRow.fields, received_at: Schema.Number, consumed_at: Schema.NullOr(Schema.Number) })
export type SignalHistoryRow = typeof SignalHistoryRow.Type
const decodeSignalHistory = Schema.decodeUnknownEffect(Schema.Array(SignalHistoryRow))
export type SignalRow = typeof SignalRow.Type
const EventRow = Schema.Struct({ seq: Schema.Number, run_id: Schema.String, at: Schema.Number, body: Schema.fromJsonString(RunEventBody) })
export type EventRow = typeof EventRow.Type

const decodeRuns = Schema.decodeUnknownEffect(Schema.Array(RunRow))
const decodeActivities = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ name: Schema.String, result: Schema.String, committed_at: Schema.Number })))
const decodeSignals = Schema.decodeUnknownEffect(Schema.Array(SignalRow))
const decodeEvents = Schema.decodeUnknownEffect(Schema.Array(EventRow))
const decodeEpoch = Schema.decodeUnknownEffect(Schema.NonEmptyArray(Schema.Struct({ epoch: Schema.Number })))
const decodeRedrives = Schema.decodeUnknownEffect(Schema.NonEmptyArray(Schema.Struct({ redrives: Schema.Number })))
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Json))
const encodeBody = Schema.encodeEffect(Schema.fromJsonString(RunEventBody))
const encodePayload = Schema.encodeEffect(Schema.fromJsonString(SignalPayload))
const WaitRow = Schema.Struct({
  run_id: Schema.String,
  key: Schema.String,
  kind: Schema.String,
  due_at: Schema.NullOr(Schema.Number),
  event: Schema.NullOr(Schema.String),
})
type WaitRow = typeof WaitRow.Type
const decodeWaits = Schema.decodeUnknownEffect(Schema.Array(WaitRow))
const WaitHistoryRow = Schema.Struct({ ...WaitRow.fields, created_at: Schema.Number, settled_at: Schema.NullOr(Schema.Number) })
export type WaitHistoryRow = typeof WaitHistoryRow.Type
const decodeWaitHistory = Schema.decodeUnknownEffect(Schema.Array(WaitHistoryRow))
const decodeCount = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ count: Schema.Number })))
const decodeSize = Schema.decodeUnknownEffect(Schema.NonEmptyArray(Schema.Struct({ runs: Schema.Number, settled: Schema.NullOr(Schema.Number) })))
const decodeRecords = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ name: Schema.String, at: Schema.Number, data: Schema.fromJsonString(Schema.Json) })),
)
const decodeDue = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ due: Schema.NullOr(Schema.Number) })))
const decodeRunIds = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ run_id: Schema.String })))
const LegacyRunRow = Schema.Struct({ run_id: Schema.String, thread_id: Schema.NullOr(Schema.String), state: RunState })
const decodeLegacyRuns = Schema.decodeUnknownEffect(Schema.Array(LegacyRunRow))
const decodeDeadlines = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ run_id: Schema.String, timeout_millis: Schema.NullOr(Schema.Number) })))

export interface NewRun {
  readonly runId: string
  readonly kind: string
  readonly threadId: string | null
  readonly input: typeof Schema.Json.Type
  readonly snapshot: string
  readonly pin: PinRef
  readonly parentRunId?: string | undefined
  /** The project the run acts on, from the caller's project scope; null when it had none. */
  readonly project?: string | null | undefined
  /** Defaults to the run kind's timeout; `runs.start { timeoutMillis }` wins over it. */
  readonly timeoutMillis?: number | undefined
  /** At most one live run per key; the insert is ignored while another holds it. */
  readonly exclusiveKey?: string | undefined
  /** The plugin ids the run depends on from the start (its kind's body); null or absent when unknown. */
  readonly dependsOn?: ReadonlyArray<string> | null | undefined
}

export interface Snapshot {
  readonly runId: string
  readonly epoch: number
  readonly snapshot: string
  readonly event: Extract<RunEventBody, { readonly _tag: 'Lifecycle' }>
  readonly output?: typeof Schema.Json.Type | undefined
}

/**
 * The durable journal on the `SqlClient` in context: runs (lifecycle snapshot, pin, claim epoch), committed activities,
 * signals and an append-only event log. Every write that belongs to a drive is fenced on the claim epoch
 * (`… WHERE epoch = ? RETURNING`; no row → `StaleEpoch`), so a driver superseded by a newer claim cannot commit.
 */
export const makeJournal = Effect.fn('journal make')(function* (options: { readonly onEvent: Effect.Effect<void> }) {
  const sql = yield* SqlClient.SqlClient
  const now = Clock.currentTimeMillis

  const query =
    (operation: string) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, JournalError, R> =>
      Effect.mapError(effect, cause => new JournalError({ operation, message: String(cause) }))

  /** `project = ?`, plus the legacy run ids this project adopted; nothing at all when unscoped (every run). */
  const inScope = (scope: ProjectScope | undefined) =>
    scope === undefined
      ? sql`1 = 1`
      : scope.inherited.length === 0
        ? sql`project = ${scope.project}`
        : sql.or([sql`project = ${scope.project}`, sql.in('run_id', [...scope.inherited])])

  const stale = (runId: string, epoch: number) =>
    new StaleEpoch({
      runId,
      epoch,
      message: `run ${runId} was claimed by a newer driver; read it with \`notre runs show ${runId}\` and resume it if it is not running`,
    })

  /** A fenced write that returned no row hit a superseded epoch. */
  const fenced = (runId: string, epoch: number) => (rows: ReadonlyArray<unknown>) => (rows.length === 0 ? Effect.fail(stale(runId, epoch)) : Effect.void)

  const insertEvent = (runId: string, at: number, body: RunEventBody) =>
    Effect.flatMap(encodeBody(body), text => sql`INSERT INTO run_events (run_id, at, body) VALUES (${runId}, ${at}, ${text})`)

  /** One transaction, then a wake-up for watchers once it is visible. Only a fencing failure keeps its type. */
  const atomically = <A, E>(operation: string, effect: Effect.Effect<A, E | StaleEpoch>) =>
    transaction(effect).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.mapError(cause => (cause instanceof StaleEpoch ? cause : new JournalError({ operation, message: String(cause) }))),
      Effect.tap(() => options.onEvent),
    )

  return {
    appendProgress: (runId: string, epoch: number, event: Extract<RunEventBody, { readonly _tag: 'Progress' }>) =>
      query('appendProgress')(
        Effect.gen(function* () {
          const at = yield* now
          const text = yield* encodeBody(event)
          const rows =
            yield* sql`INSERT INTO run_events (run_id, at, body) SELECT run_id, ${at}, ${text} FROM runs WHERE run_id = ${runId} AND epoch = ${epoch} AND state = 'running' RETURNING seq`
          if (rows.length > 0) yield* options.onEvent
        }),
      ),
    /** False when the run already exists: `runs.start` is idempotent on `runId`. */
    createRun: (run: NewRun) =>
      query('createRun')(
        Effect.gen(function* () {
          const at = yield* now
          const input = yield* encodeJson(run.input)
          const timeoutMillis = run.timeoutMillis ?? null
          const deadlineAt = run.timeoutMillis === undefined ? null : at + run.timeoutMillis
          const dependsOn = run.dependsOn === undefined || run.dependsOn === null ? null : JSON.stringify(run.dependsOn)
          const rows =
            yield* sql`INSERT OR IGNORE INTO runs (run_id, kind, thread_id, input, snapshot, state, pin_identity, pin_plugins, created_at, updated_at, parent_run_id, timeout_millis, deadline_at, project, exclusive_key, depends_on)
              VALUES (${run.runId}, ${run.kind}, ${run.threadId}, ${input}, ${run.snapshot}, 'queued', ${run.pin.identity}, ${JSON.stringify(run.pin.plugins)}, ${at}, ${at}, ${run.parentRunId ?? null}, ${timeoutMillis}, ${deadlineAt}, ${run.project ?? null}, ${run.exclusiveKey ?? null}, ${dependsOn})
              RETURNING run_id`

          return rows.length > 0
        }),
      ),

    /**
     * True when `epoch` is still the run's claim and the run is being driven, checked and stamped in one conditional statement: of two writers
     * racing with the epochs they read, only the one holding the current claim gets a row back.
     */
    fence: (options: { readonly runId: string; readonly epoch: number }) =>
      query('fence')(
        Effect.flatMap(now, at =>
          Effect.map(
            sql`UPDATE runs SET updated_at = ${at} WHERE run_id = ${options.runId} AND epoch = ${options.epoch} AND state IN ('queued', 'running') RETURNING run_id`,
            rows => rows.length === 1,
          ),
        ),
      ),

    /** The driven run holding an exclusive key, if any. */
    liveExclusive: (key: string) =>
      query('liveExclusive')(
        Effect.map(Effect.flatMap(sql`SELECT run_id FROM runs WHERE exclusive_key = ${key} AND state IN ('queued', 'running')`, decodeRunIds), rows =>
          Option.fromUndefinedOr(rows[0]?.run_id),
        ),
      ),

    loadRun: (runId: string) =>
      query('loadRun')(Effect.map(Effect.flatMap(sql`SELECT * FROM runs WHERE run_id = ${runId}`, decodeRuns), rows => Option.fromUndefinedOr(rows[0]))),

    /** The run ids starting with `prefix`, for resolving the short id a list prints (`resolveIdPrefix`). */
    matchingRunIds: (prefix: string) =>
      query('matchingRunIds')(
        Effect.map(Effect.flatMap(sql`SELECT run_id FROM runs WHERE run_id >= ${prefix} AND run_id < ${prefix + '\uffff'}`, decodeRunIds), rows =>
          rows.map(row => row.run_id),
        ),
      ),

    /** The thread ids runs recorded that start with `prefix`, for the short thread id a runs list prints. */
    matchingThreadIds: (prefix: string) =>
      query('matchingThreadIds')(
        Effect.map(
          Effect.flatMap(sql`SELECT DISTINCT thread_id AS run_id FROM runs WHERE thread_id >= ${prefix} AND thread_id < ${prefix + '\uffff'}`, decodeRunIds),
          rows => rows.map(row => row.run_id),
        ),
      ),

    listRuns: (filter: {
      readonly states?: ReadonlyArray<string> | undefined
      readonly compensations?: ReadonlyArray<string> | undefined
      readonly kind?: string | undefined
      readonly threadId?: string | undefined
      /** Only runs that recorded this project. */
      readonly project?: string | undefined
      /** Recovery's project window: this project's runs plus the legacy ids it adopted; absent sees every run. */
      readonly scope?: ProjectScope | undefined
      /** Only each thread's most recently updated run of the ones kept; runs with no thread are left out. */
      readonly latestPerThread?: boolean | undefined
      readonly limit: number
    }) => {
      const where = sql.and([
        ...(filter.states === undefined ? [] : [sql.in('state', filter.states)]),
        ...(filter.compensations === undefined ? [] : [sql.in('compensation', filter.compensations)]),
        ...(filter.kind === undefined ? [] : [sql`kind = ${filter.kind}`]),
        ...(filter.threadId === undefined ? [] : [sql`thread_id = ${filter.threadId}`]),
        ...(filter.project === undefined ? [] : [sql`project = ${filter.project}`]),
        ...(filter.scope === undefined ? [] : [inScope(filter.scope)]),
        ...(filter.latestPerThread === true ? [sql`thread_id IS NOT NULL`] : []),
      ])
      return query('listRuns')(
        Effect.flatMap(
          filter.latestPerThread === true
            ? sql`SELECT * FROM (SELECT *, ROW_NUMBER() OVER (PARTITION BY thread_id ORDER BY updated_at DESC, run_id) AS thread_rank FROM runs WHERE ${where})
                WHERE thread_rank = 1 ORDER BY updated_at DESC, run_id LIMIT ${filter.limit}`
            : sql`SELECT * FROM runs WHERE ${where} ORDER BY updated_at DESC, run_id LIMIT ${filter.limit}`,
          decodeRuns,
        ),
      )
    },

    /**
     * Takes ownership of a run for one drive, leased to `owner` for `leaseMillis`. Every later drive write is fenced on
     * the returned epoch. `respectLease`: `None` while another owner's lease is live (recovery must not take it).
     */
    claim: (options: { readonly runId: string; readonly owner: string; readonly leaseMillis: number; readonly respectLease: boolean }) =>
      query('claim')(
        Effect.gen(function* () {
          const at = yield* now
          const free = options.respectLease ? sql`(lease_until IS NULL OR lease_until <= ${at} OR owner = ${options.owner})` : sql`1 = 1`
          const rows = yield* sql`UPDATE runs SET epoch = epoch + 1, updated_at = ${at}, owner = ${options.owner}, lease_until = ${at + options.leaseMillis},
              handed_over = 0
              WHERE run_id = ${options.runId} AND ${free} RETURNING epoch`

          if (rows.length === 0) return Option.none<number>()
          return Option.some((yield* decodeEpoch(rows))[0].epoch)
        }),
      ),

    /** Extends the lease of the drive holding `epoch`; false once a newer claim superseded it. */
    heartbeat: (options: { readonly runId: string; readonly epoch: number; readonly leaseMillis: number }) =>
      query('heartbeat')(
        Effect.flatMap(now, at =>
          Effect.map(
            sql`UPDATE runs SET lease_until = ${at + options.leaseMillis} WHERE run_id = ${options.runId} AND epoch = ${options.epoch} RETURNING run_id`,
            rows => rows.length > 0,
          ),
        ),
      ),

    /** The drive holding `epoch` ended (parked, finished or interrupted): any process may take the run at once. */
    releaseLease: (options: { readonly runId: string; readonly epoch: number }) =>
      query('releaseLease')(sql`UPDATE runs SET owner = NULL, lease_until = NULL WHERE run_id = ${options.runId} AND epoch = ${options.epoch}`),

    /**
     * Counts one restart recovery of this run and answers the new total, fenced on the claim epoch. The count is the
     * run's own row, so the process that redrives it next reads the number the crashed one wrote. A recovery that got
     * past the point the last one died at (the run committed an activity since) starts the streak at 1 again.
     */
    countRedrive: (options: { readonly runId: string; readonly epoch: number }) =>
      query('countRedrive')(
        Effect.gen(function* () {
          const rows = yield* sql`UPDATE runs SET
              redrives = CASE WHEN (SELECT COUNT(*) FROM run_activities WHERE run_id = ${options.runId}) > redrive_point THEN 1 ELSE redrives + 1 END,
              redrive_point = (SELECT COUNT(*) FROM run_activities WHERE run_id = ${options.runId})
              WHERE run_id = ${options.runId} AND epoch = ${options.epoch} RETURNING redrives`
          const counted = yield* decodeRedrives(rows)
          yield* fenced(options.runId, options.epoch)(counted)

          return counted[0].redrives
        }),
      ),

    /** Remembers a handover: the process that takes this run over spends no redrive on it. */
    markHandedOver: (options: { readonly runId: string }) =>
      query('markHandedOver')(sql`UPDATE runs SET handed_over = 1 WHERE run_id = ${options.runId} AND state = 'running'`),

    /**
     * Running runs nothing heard of for `before` millis or more: no run update and no progress event at or after `before`.
     * A run still driven by a hung process keeps its lease alive, so the stall watchdog settles these past the lease.
     */
    stalledRuns: (options: { readonly before: number; readonly limit: number }) =>
      query('stalledRuns')(
        Effect.flatMap(
          sql`SELECT r.run_id FROM runs r WHERE r.state = 'running' AND r.updated_at <= ${options.before}
              AND COALESCE((SELECT MAX(e.at) FROM run_events e WHERE e.run_id = r.run_id), 0) <= ${options.before}
              ORDER BY r.updated_at LIMIT ${options.limit}`,
          decodeRunIds,
        ),
      ),

    /**
     * Running runs whose driver is gone: its lease lapsed in `(since, at]`, or it released its lease without settling
     * (a process that stopped while running). A live lease is never listed.
     */
    lapsedRuns: (options: { readonly since: number; readonly at: number; readonly limit: number }) =>
      query('lapsedRuns')(
        Effect.flatMap(
          sql`SELECT * FROM runs WHERE state = 'running' AND (owner IS NULL OR lease_until IS NULL OR (lease_until > ${options.since} AND lease_until <= ${options.at})) ORDER BY run_id LIMIT ${options.limit}`,
          decodeRuns,
        ),
      ),

    /**
     * The runs `owner` drives now: rows it claimed and has not released. A parked run released its lease, and a run
     * another process took over names that owner, so neither lists here.
     */
    drivenBy: (options: { readonly owner: string }) =>
      query('drivenBy')(Effect.flatMap(sql`SELECT run_id FROM runs WHERE owner = ${options.owner} ORDER BY run_id`, decodeRunIds)),

    /** The lifecycle snapshot and its event land together or not at all. */
    saveSnapshot: (snapshot: Snapshot) =>
      atomically(
        'saveSnapshot',
        Effect.gen(function* () {
          const at = yield* now
          const output = snapshot.output === undefined ? null : yield* encodeJson(snapshot.output)
          const rows = yield* sql`UPDATE runs SET snapshot = ${snapshot.snapshot}, state = ${snapshot.event.state}, updated_at = ${at},
              output = COALESCE(${output}, output)
              WHERE run_id = ${snapshot.runId} AND epoch = ${snapshot.epoch} RETURNING run_id`
          yield* fenced(snapshot.runId, snapshot.epoch)(rows)
          yield* insertEvent(snapshot.runId, at, snapshot.event)
        }),
      ),

    repin: (options: { readonly runId: string; readonly epoch: number; readonly pin: PinRef }) =>
      query('repin')(
        Effect.flatMap(
          now,
          at => sql`UPDATE runs SET pin_identity = ${options.pin.identity}, pin_plugins = ${JSON.stringify(options.pin.plugins)}, updated_at = ${at}
              WHERE run_id = ${options.runId} AND epoch = ${options.epoch} RETURNING run_id`,
        ),
      ).pipe(Effect.flatMap(fenced(options.runId, options.epoch))),

    /** Unfenced: a superseded drive adding plugins only widens what recovery treats as a dependency. */
    recordDependencies: (options: { readonly runId: string; readonly plugins: ReadonlyArray<string> }) =>
      query('recordDependencies')(sql`UPDATE runs SET depends_on = ${JSON.stringify(options.plugins)} WHERE run_id = ${options.runId}`.pipe(Effect.asVoid)),

    findActivity: (runId: string, name: string) =>
      query('findActivity')(
        Effect.map(
          Effect.flatMap(sql`SELECT name, result, committed_at FROM run_activities WHERE run_id = ${runId} AND name = ${name}`, decodeActivities),
          rows => Option.map(Option.fromUndefinedOr(rows[0]), row => row.result),
        ),
      ),

    activities: (runId: string) =>
      query('activities')(
        Effect.flatMap(sql`SELECT name, result, committed_at FROM run_activities WHERE run_id = ${runId} ORDER BY committed_at, name`, decodeActivities),
      ),

    /** The result and its `committed` event land together, fenced on the claim epoch. */
    commitActivity: (options: {
      readonly runId: string
      readonly epoch: number
      readonly name: string
      readonly idempotencyKey: string
      readonly result: string
      /** The activity declared a `compensate` effect: a saga replay collects it. */
      readonly compensable?: boolean | undefined
      readonly status?: 'committed' | 'skipped' | undefined
      /**
       * A wait this result is the outcome of: its `run_waits` row settles in this same transaction, so a crash never
       * leaves an outcome committed under a row that still looks open.
       */
      readonly settlesWait?: string | undefined
    }) =>
      atomically(
        'commitActivity',
        Effect.gen(function* () {
          const at = yield* now
          const rows = yield* sql`INSERT INTO run_activities (run_id, name, result, epoch, committed_at, compensable)
              SELECT ${options.runId}, ${options.name}, ${options.result}, ${options.epoch}, ${at}, ${options.compensable === true ? 1 : 0}
              WHERE (SELECT epoch FROM runs WHERE run_id = ${options.runId}) = ${options.epoch} RETURNING run_id`
          yield* fenced(options.runId, options.epoch)(rows)
          yield* insertEvent(options.runId, at, {
            _tag: 'Activity',
            name: options.name,
            idempotencyKey: options.idempotencyKey,
            status: options.status ?? 'committed',
            error: null,
          })
          if (options.settlesWait !== undefined)
            yield* sql`UPDATE run_waits SET settled_at = ${at} WHERE run_id = ${options.runId} AND key = ${options.settlesWait} AND settled_at IS NULL`
        }),
      ),

    /** Informational events (activity started or failed) are not fenced: they describe what a driver attempted. */
    appendEvent: (runId: string, body: RunEventBody) =>
      query('appendEvent')(Effect.flatMap(now, at => insertEvent(runId, at, body))).pipe(Effect.andThen(options.onEvent)),

    events: (filter: { readonly runId?: string | undefined; readonly after: number; readonly limit: number }) =>
      query('events')(
        Effect.flatMap(
          filter.runId === undefined
            ? sql`SELECT seq, run_id, at, body FROM run_events WHERE seq > ${filter.after} ORDER BY seq LIMIT ${filter.limit}`
            : sql`SELECT seq, run_id, at, body FROM run_events WHERE run_id = ${filter.runId} AND seq > ${filter.after} ORDER BY seq LIMIT ${filter.limit}`,
          decodeEvents,
        ),
      ),

    latestSeq: query('latestSeq')(Effect.map(Effect.flatMap(sql`SELECT COALESCE(MAX(seq), 0) AS due FROM run_events`, decodeDue), rows => rows[0]?.due ?? 0)),

    /** At-least-once delivery collapses here: a signal id is recorded once. */
    recordSignal: (options: { readonly runId: string; readonly signalId: string; readonly kind: SignalKind; readonly payload: typeof SignalPayload.Type }) =>
      query('recordSignal')(
        Effect.gen(function* () {
          const at = yield* now
          const payload = yield* encodePayload(options.payload)
          const rows = yield* sql`INSERT OR IGNORE INTO run_signals (run_id, signal_id, kind, payload, received_at)
              VALUES (${options.runId}, ${options.signalId}, ${options.kind}, ${payload}, ${at}) RETURNING signal_id`

          return rows.length > 0
        }),
      ),

    pendingSignals: (runId: string) =>
      query('pendingSignals')(
        Effect.flatMap(
          sql`SELECT signal_id, kind, payload FROM run_signals WHERE run_id = ${runId} AND consumed_at IS NULL AND kind != 'skip' ORDER BY received_at, signal_id`,
          decodeSignals,
        ),
      ),

    /** Records a parked wait; idempotent on `(run, key)`, so a replayed suspension does not duplicate it. */
    recordWait: (wait: { readonly runId: string; readonly key: string; readonly kind: string; readonly until: number | null; readonly event: string | null }) =>
      query('recordWait')(
        Effect.flatMap(
          now,
          at => sql`INSERT OR IGNORE INTO run_waits (run_id, key, kind, due_at, event, created_at)
              VALUES (${wait.runId}, ${wait.key}, ${wait.kind}, ${wait.until}, ${wait.event}, ${at})`,
        ),
      ),

    settleWait: (runId: string, key: string) =>
      query('settleWait')(
        Effect.flatMap(now, at => sql`UPDATE run_waits SET settled_at = ${at} WHERE run_id = ${runId} AND key = ${key} AND settled_at IS NULL`),
      ),

    /** Open waits of runs still parked in `waiting` whose deadline passed. */
    dueWaits: (options: { readonly now: number; readonly limit: number }) =>
      query('dueWaits')(
        Effect.flatMap(
          sql`SELECT w.run_id, w.key, w.kind, w.due_at, w.event FROM run_waits w JOIN runs r ON r.run_id = w.run_id
              WHERE w.settled_at IS NULL AND r.state = 'waiting' AND w.due_at IS NOT NULL AND w.due_at <= ${options.now}
              ORDER BY w.due_at LIMIT ${options.limit}`,
          decodeWaits,
        ),
      ),

    /** The earliest open deadline, so the timer fiber sleeps exactly until it: an open wait or a run's timeout. */
    nextDue: query('nextDue')(
      Effect.map(
        Effect.flatMap(
          sql`SELECT MIN(due) AS due FROM (SELECT w.due_at AS due FROM run_waits w JOIN runs r ON r.run_id = w.run_id
                WHERE w.settled_at IS NULL AND r.state = 'waiting' AND w.due_at IS NOT NULL
              UNION ALL SELECT deadline_at AS due FROM runs WHERE deadline_at IS NOT NULL AND state IN ('queued', 'waiting', 'waitingApproval', 'paused'))`,
          decodeDue,
        ),
        rows => Option.fromNullishOr(rows[0]?.due),
      ),
    ),

    /** Parked runs whose timeout deadline passed, oldest deadline first. */
    dueDeadlines: (options: { readonly now: number; readonly limit: number }) =>
      query('dueDeadlines')(
        Effect.flatMap(
          sql`SELECT run_id, timeout_millis FROM runs WHERE deadline_at IS NOT NULL AND deadline_at <= ${options.now}
              AND state IN ('queued', 'waiting', 'waitingApproval', 'paused') ORDER BY deadline_at LIMIT ${options.limit}`,
          decodeDeadlines,
        ),
      ),

    /**
     * Clears a deadline before cancelling the run: the one fire that did it, across processes. False means another
     * enforcer (the drive's own race, another process's timer) already took it.
     */
    expireDeadline: (runId: string) =>
      query('expireDeadline')(
        Effect.map(sql`UPDATE runs SET deadline_at = NULL WHERE run_id = ${runId} AND deadline_at IS NOT NULL RETURNING run_id`, rows => rows.length > 0),
      ),

    /** `runs.retry` moves the deadline to now + the stored timeout; a kind without one keeps none. */
    rearmDeadline: (options: { readonly runId: string; readonly epoch: number }) =>
      query('rearmDeadline')(
        Effect.flatMap(
          now,
          at =>
            sql`UPDATE runs SET deadline_at = ${at} + timeout_millis WHERE run_id = ${options.runId} AND epoch = ${options.epoch}
              AND timeout_millis IS NOT NULL`,
        ),
      ),

    /** Runs parked on `event`, optionally one run. */
    waitingFor: (options: { readonly event: string; readonly runId?: string | undefined }) =>
      query('waitingFor')(
        Effect.flatMap(
          options.runId === undefined
            ? sql`SELECT w.run_id, w.key, w.kind, w.due_at, w.event FROM run_waits w JOIN runs r ON r.run_id = w.run_id
                  WHERE w.settled_at IS NULL AND r.state = 'waiting' AND w.event = ${options.event} ORDER BY w.created_at LIMIT 1000`
            : sql`SELECT w.run_id, w.key, w.kind, w.due_at, w.event FROM run_waits w JOIN runs r ON r.run_id = w.run_id
                  WHERE w.settled_at IS NULL AND r.state = 'waiting' AND w.event = ${options.event} AND w.run_id = ${options.runId}`,
          decodeWaits,
        ),
      ),

    /** The unconsumed `runs.skip` value for one activity, if any. */
    pendingSkip: (runId: string, activity: string) =>
      query('pendingSkip')(
        Effect.map(
          Effect.flatMap(
            sql`SELECT signal_id, kind, payload FROM run_signals WHERE run_id = ${runId} AND kind = 'skip' AND consumed_at IS NULL
                AND json_extract(payload, '$.key') = ${activity} ORDER BY received_at LIMIT 1`,
            decodeSignals,
          ),
          rows => Option.fromUndefinedOr(rows[0]),
        ),
      ),

    /** How many committed activities declared a compensation and have not been compensated yet. */
    compensableCount: (runId: string) =>
      query('compensableCount')(
        Effect.map(
          Effect.flatMap(sql`SELECT COUNT(*) AS count FROM run_activities WHERE run_id = ${runId} AND compensable = 1`, decodeCount),
          rows => rows[0]?.count ?? 0,
        ),
      ),

    /** Moves the saga state and journals it, fenced on the claim. */
    setCompensation: (options: {
      readonly runId: string
      readonly epoch: number
      readonly state: CompensationState
      readonly steps: number
      readonly error: string | null
    }) =>
      atomically(
        'setCompensation',
        Effect.gen(function* () {
          const at = yield* now
          const rows = yield* sql`UPDATE runs SET compensation = ${options.state}, compensation_error = ${options.error}, updated_at = ${at}
              WHERE run_id = ${options.runId} AND epoch = ${options.epoch} RETURNING run_id`
          yield* fenced(options.runId, options.epoch)(rows)
          yield* insertEvent(options.runId, at, { _tag: 'Compensation', state: options.state, steps: options.steps, error: options.error })
        }),
      ),

    /**
     * Runs recovery could act on that record no project: started before `runs.project` existed (or without a project
     * scope). Recovery adopts the ones whose thread belongs to its project; the rest stay parked for their own project.
     */
    legacyRuns: query('legacyRuns')(
      Effect.flatMap(
        sql`SELECT run_id, thread_id, state FROM runs WHERE project IS NULL AND (
            state IN ('queued', 'running')
            OR (state IN ('waiting', 'waitingApproval', 'paused') AND EXISTS (SELECT 1 FROM run_signals s WHERE s.run_id = runs.run_id AND s.consumed_at IS NULL AND s.kind != 'skip'))
            OR (state IN ('failed', 'cancelled') AND compensation IS NULL AND EXISTS (SELECT 1 FROM run_activities a WHERE a.run_id = runs.run_id AND a.compensable = 1))
            OR compensation IN ('pending', 'running')
            OR (state IN ${sql.in(RunStates.terminal)} AND EXISTS (SELECT 1 FROM run_signals s WHERE s.run_id = runs.run_id AND s.consumed_at IS NULL AND s.kind != 'skip'))
            OR (state = 'waiting' AND EXISTS (SELECT 1 FROM run_waits w JOIN runs c ON w.event = 'run.child:' || c.run_id WHERE w.run_id = runs.run_id AND w.kind = 'child' AND w.settled_at IS NULL AND c.state IN ${sql.in(RunStates.terminal)}))
          ) LIMIT 1000`,
        decodeLegacyRuns,
      ),
    ),

    children: (parentRunId: string) =>
      query('children')(Effect.flatMap(sql`SELECT * FROM runs WHERE parent_run_id = ${parentRunId} ORDER BY created_at, run_id LIMIT 1000`, decodeRuns)),

    /**
     * Settled runs whose saga was never decided: `failed` or `cancelled`, no compensation state, but a committed
     * activity that declared one. A crash between the settle and the first saga write leaves the run there.
     */
    undecidedSagas: (scope?: ProjectScope) =>
      query('undecidedSagas')(
        Effect.flatMap(
          sql`SELECT * FROM runs WHERE state IN ('failed', 'cancelled') AND compensation IS NULL AND ${inScope(scope)}
              AND EXISTS (SELECT 1 FROM run_activities a WHERE a.run_id = runs.run_id AND a.compensable = 1) LIMIT 1000`,
          decodeRuns,
        ),
      ),

    /** Runs settled with a signal a crash left unconsumed: nobody will ever apply it (recovery consumes those). */
    settledWithSignals: (scope?: ProjectScope) =>
      query('settledWithSignals')(
        Effect.flatMap(
          sql`SELECT run_id FROM runs WHERE state IN ${sql.in(RunStates.terminal)} AND ${inScope(scope)}
              AND EXISTS (SELECT 1 FROM run_signals s WHERE s.run_id = runs.run_id AND s.consumed_at IS NULL AND s.kind != 'skip')
              LIMIT 1000`,
          decodeRunIds,
        ),
      ),

    /** Consumes every open signal of a run: what a drive's boundary does before it acts, and recovery for a settled run. */
    consumeSignals: (runId: string) =>
      query('consumeSignals')(
        Effect.flatMap(now, at => sql`UPDATE run_signals SET consumed_at = ${at} WHERE run_id = ${runId} AND consumed_at IS NULL AND kind != 'skip'`),
      ),

    /** Open child waits of parked parents whose child already settled: a crash lost the wake, recovery redelivers it. */
    settledChildWaits: (scope?: ProjectScope) =>
      query('settledChildWaits')(
        Effect.flatMap(
          sql`SELECT w.run_id, w.key, w.kind, w.due_at, w.event FROM run_waits w
              JOIN runs c ON w.event = 'run.child:' || c.run_id
              WHERE w.kind = 'child' AND w.settled_at IS NULL AND c.state IN ${sql.in(RunStates.terminal)}
                AND w.run_id IN (SELECT run_id FROM runs WHERE state = 'waiting' AND ${inScope(scope)})
              LIMIT 1000`,
          decodeWaits,
        ),
      ),

    /**
     * Parked runs that still have an unconsumed signal: a crash between recording a signal and the drive that applies
     * it leaves the run there, and no list calls it stranded. Recovery drives these.
     */
    parkedWithSignals: (scope?: ProjectScope) =>
      query('parkedWithSignals')(
        Effect.flatMap(
          sql`SELECT * FROM runs WHERE state IN ('waiting', 'waitingApproval', 'paused') AND ${inScope(scope)}
              AND EXISTS (SELECT 1 FROM run_signals s WHERE s.run_id = runs.run_id AND s.consumed_at IS NULL AND s.kind != 'skip')
              LIMIT 1000`,
          decodeRuns,
        ),
      ),

    /** Not fenced: a record describes what a step saw, and a superseded driver's view is still what it saw. */
    putRecord: (options: { readonly runId: string; readonly name: string; readonly data: typeof Schema.Json.Type }) =>
      query('putRecord')(
        Effect.gen(function* () {
          const at = yield* now
          const data = yield* encodeJson(options.data)
          yield* sql`INSERT OR REPLACE INTO run_records (run_id, name, at, data) VALUES (${options.runId}, ${options.name}, ${at}, ${data})`
        }),
      ),

    /**
     * Seeds a fork: copies the named committed steps of `from` into the new run `to`, in order, each with its
     * `committed` event, so the new run replays them and its own replay sees the same order. Plus their records.
     */
    copySteps: (options: { readonly from: string; readonly to: string; readonly names: ReadonlyArray<string> }) =>
      atomically(
        'copySteps',
        Effect.gen(function* () {
          const at = yield* now
          for (const name of options.names) {
            yield* sql`INSERT INTO run_activities (run_id, name, result, epoch, committed_at, compensable)
                SELECT ${options.to}, name, result, 0, ${at}, compensable FROM run_activities WHERE run_id = ${options.from} AND name = ${name}`
            yield* sql`INSERT OR REPLACE INTO run_records (run_id, name, at, data)
                SELECT ${options.to}, name, at, data FROM run_records WHERE run_id = ${options.from} AND name = ${name}`
            yield* insertEvent(options.to, at, { _tag: 'Activity', name, idempotencyKey: `${options.from}/${name}`, status: 'committed', error: null })
          }
        }),
      ),

    /**
     * Settled top-level runs (no saga pending or running) last updated before `before`, oldest first, leaving out the
     * `keepLatest` most recently updated settled ones.
     */
    prunable: (options: { readonly before: number; readonly keepLatest: number; readonly limit: number }) =>
      query('prunable')(
        Effect.flatMap(
          sql`SELECT * FROM runs WHERE parent_run_id IS NULL AND state IN ${sql.in(RunStates.terminal)}
              AND (compensation IS NULL OR compensation IN ('done', 'failed')) AND updated_at < ${options.before}
              AND run_id NOT IN (SELECT run_id FROM runs WHERE parent_run_id IS NULL AND state IN ${sql.in(RunStates.terminal)}
                ORDER BY updated_at DESC, run_id DESC LIMIT ${options.keepLatest})
              ORDER BY updated_at LIMIT ${options.limit}`,
          decodeRuns,
        ),
      ),

    /** Every run row, and the settled top-level ones `runs.prune` could delete. */
    size: query('size')(
      Effect.map(
        Effect.flatMap(
          sql`SELECT COUNT(*) AS runs, SUM(CASE WHEN parent_run_id IS NULL AND state IN ${sql.in(RunStates.terminal)} THEN 1 ELSE 0 END) AS settled FROM runs`,
          decodeSize,
        ),
        ([row]) => ({ runs: row.runs, settled: row.settled ?? 0 }),
      ),
    ),

    /** Deletes one run and everything journaled for it. */
    deleteRun: (runId: string) =>
      atomically(
        'deleteRun',
        Effect.forEach(
          [
            sql`DELETE FROM run_activities WHERE run_id = ${runId}`,
            sql`DELETE FROM run_signals WHERE run_id = ${runId}`,
            sql`DELETE FROM run_events WHERE run_id = ${runId}`,
            sql`DELETE FROM run_waits WHERE run_id = ${runId}`,
            sql`DELETE FROM run_records WHERE run_id = ${runId}`,
            sql`DELETE FROM runs WHERE run_id = ${runId}`,
          ],
          statement => statement,
          { discard: true },
        ),
      ),

    records: (runId: string) =>
      query('records')(Effect.flatMap(sql`SELECT name, at, data FROM run_records WHERE run_id = ${runId} ORDER BY rowid LIMIT 10000`, decodeRecords)),

    runEvents: (runId: string) =>
      query('runEvents')(Effect.flatMap(sql`SELECT seq, run_id, at, body FROM run_events WHERE run_id = ${runId} ORDER BY seq LIMIT 10000`, decodeEvents)),

    runWaits: (runId: string) =>
      query('runWaits')(
        Effect.flatMap(
          sql`SELECT run_id, key, kind, due_at, event, created_at, settled_at FROM run_waits WHERE run_id = ${runId} ORDER BY created_at, key`,
          decodeWaitHistory,
        ),
      ),

    runSignals: (runId: string) =>
      query('runSignals')(
        Effect.flatMap(
          sql`SELECT signal_id, kind, payload, received_at, consumed_at FROM run_signals WHERE run_id = ${runId} ORDER BY received_at, signal_id`,
          decodeSignalHistory,
        ),
      ),

    /** The approval answers of one run: the recorded decision a late answer reads back. */
    answerSignals: (runId: string) =>
      query('answerSignals')(
        Effect.flatMap(
          sql`SELECT signal_id, kind, payload, received_at, consumed_at FROM run_signals WHERE run_id = ${runId} AND kind IN ('approve', 'reject') ORDER BY received_at, signal_id`,
          decodeSignalHistory,
        ),
      ),

    consumeSignal: (options: { readonly runId: string; readonly epoch: number; readonly signalId: string }) =>
      query('consumeSignal')(
        Effect.flatMap(
          now,
          at => sql`UPDATE run_signals SET consumed_at = ${at} WHERE run_id = ${options.runId} AND signal_id = ${options.signalId}
              AND (SELECT epoch FROM runs WHERE run_id = ${options.runId}) = ${options.epoch} RETURNING signal_id`,
        ),
      ).pipe(Effect.flatMap(fenced(options.runId, options.epoch))),
  }
})

export type Journal = Effect.Success<ReturnType<typeof makeJournal>>
