import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation, type Participant } from '@notrecode/kernel/invocation'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { type Migration, migrate, transaction } from '@notrecode/storage'
import { Clock, Effect, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import {
  type HiringPolicy,
  type JoinPolicy,
  type Membership,
  type MembershipRequest,
  MembersFailure,
  type MemberSource,
  membersDecide,
  membersHire,
  membersRequest,
  membersRequests,
  membersWithdraw,
  type Org,
  threadsDecide,
  threadsRequest,
  threadsRequests,
  orgsHiringGet,
  orgsHiringSet,
  orgsJoinPolicyGet,
  orgsJoinPolicySet,
} from './contracts.ts'
import { Policy, type Snapshot } from './policy.ts'
import type { MembersStore } from './store.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * Asking to join an organization, for every organization and every side: a person files a request, an owner or admin
 * answers it, and the organization's join policy decides which of the two happens. It is the request→decide shape
 * `pairing.decide` already had, on the membership itself, so a team (an organization whose members are federated
 * participants) joins through the same calls as any other organization, without an invite code of its own.
 *
 * The tables live here rather than in the membership store: nothing else reads them, and an installation that never
 * asks about joining never creates one.
 */

const migrations: ReadonlyArray<Migration> = [
  {
    id: '002-members-requests',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.all(
        [
          sql`CREATE TABLE IF NOT EXISTS members_requests (id TEXT PRIMARY KEY, org TEXT NOT NULL, participant TEXT NOT NULL,
            installation TEXT, kind TEXT NOT NULL, note TEXT, state TEXT NOT NULL, created_at INTEGER NOT NULL,
            decided_by TEXT, decided_at INTEGER)`,
          // One pending request per asker and kind: a second ask answers the first instead of queueing another.
          sql`CREATE UNIQUE INDEX IF NOT EXISTS members_requests_pending ON members_requests (org, participant, kind) WHERE state = 'pending'`,
          sql`CREATE TABLE IF NOT EXISTS members_join_policy (org TEXT PRIMARY KEY, policy TEXT NOT NULL) WITHOUT ROWID`,
        ],
        { discard: true },
      ),
    ),
  },
  {
    // The role a hire grants and who asked for it; a join leaves both NULL.
    id: '006-members-hire-requests',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.all([sql`ALTER TABLE members_requests ADD COLUMN role TEXT`, sql`ALTER TABLE members_requests ADD COLUMN requested_by TEXT`], { discard: true }),
    ),
  },
]

const RequestRow = Schema.Struct({
  id: Schema.String,
  org: Schema.String,
  participant: Schema.String,
  installation: Schema.NullOr(Schema.String),
  kind: Schema.Literals(['join', 'hire']),
  note: Schema.NullOr(Schema.String),
  state: Schema.String,
  created_at: Schema.Number,
  decided_by: Schema.NullOr(Schema.String),
  decided_at: Schema.NullOr(Schema.Number),
  role: Schema.NullOr(Schema.String),
  requested_by: Schema.NullOr(Schema.String),
})

const PolicyRow = Schema.Struct({ org: Schema.String, policy: Schema.Literals(['invite', 'request', 'open']) })

const columns = 'id, org, participant, installation, kind, note, state, created_at, decided_by, decided_at, role, requested_by'
const ordered = `${columns} FROM members_requests`
const oldest = 'ORDER BY created_at DESC, id'

const rowsOf = <S extends Schema.Decoder<unknown>>(schema: S) => Schema.decodeUnknownEffect(Schema.Array(schema))

const failed = (what: string) => (cause: unknown) =>
  new MembersFailure({
    reason: 'storage',
    message: `membership could not ${what}: ${cause instanceof Error ? cause.message : String(cause)}`,
    hint: 'Check that the SQLite database under NOTRECODE_HOME is writable and not locked by another process, then retry; nothing was changed.',
  })

/** A row an older build wrote, named by a state this contract knows; anything else waits for a decision. */
const stateOf = (value: string): MembershipRequest['state'] => {
  switch (value) {
    case 'pending':
    case 'allowed':
    case 'refused':
    case 'withdrawn':
      return value
    default:
      return 'pending'
  }
}

const toRequest = (row: typeof RequestRow.Type): MembershipRequest => ({
  id: row.id,
  org: row.org,
  participant: row.participant,
  installation: row.installation,
  kind: row.kind,
  note: row.note,
  role: row.role,
  requestedBy: row.requested_by,
  state: stateOf(row.state),
  createdAt: row.created_at,
  decidedBy: row.decided_by,
  decidedAt: row.decided_at,
})

/**
 * Creates this plugin's tables once, then moves what an older build kept in `team_requests`: a join request per team,
 * before an organization carried them. A legacy table without an `org` column names no organization, so its rows stay
 * where they are instead of being filed under a guess.
 */
const made = (sql: SqlClient.SqlClient) =>
  Effect.cached(
    Effect.gen(function* () {
      yield* migrate({ plugin: 'members', migrations }).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.mapError(failed('create the request tables')),
      )
      const legacy = yield* sql<{ readonly name: string }>`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'team_requests'`
      if (legacy.length === 0) return
      const found = new Set((yield* sql<{ readonly name: string }>`PRAGMA table_info(team_requests)`).map(column => column.name))
      if (!['id', 'org', 'participant', 'state', 'created_at'].every(name => found.has(name))) return
      const rows = yield* sql.unsafe<{
        readonly id: string
        readonly org: string
        readonly participant: string
        readonly installation: string | null
        readonly note: string | null
        readonly state: string
        readonly created_at: number
      }>(
        `SELECT id, org, participant, ${found.has('installation') ? 'installation' : 'NULL AS installation'}, ${found.has('note') ? 'note' : 'NULL AS note'},
          state, created_at FROM team_requests`,
      )
      for (const row of rows) {
        yield* sql.unsafe(`INSERT INTO members_requests (${columns}) VALUES (?, ?, ?, ?, 'join', ?, ?, ?, NULL, NULL, NULL, NULL) ON CONFLICT DO NOTHING`, [
          row.id,
          row.org,
          row.participant,
          row.installation,
          row.note,
          stateOf(row.state),
          row.created_at,
        ])
        yield* sql.unsafe('DELETE FROM team_requests WHERE id = ?', [row.id])
      }
    }).pipe(Effect.mapError((error): MembersFailure => (error instanceof MembersFailure ? error : failed('move the old team requests')(error)))),
  )

/** What the request operations need from the membership plugin: its store, who owns the installation, and its writer. */
export interface RequestsOptions {
  readonly sql: SqlClient.SqlClient
  readonly store: MembersStore
  readonly installationOwners: ReadonlySet<string>
  /** Serialized with every other membership write, and publishes `members.changes` once it ran. */
  readonly write: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  /** Refuses a membership write unless a person makes it in their own name (the plugin's `requireHuman`). */
  readonly requireHuman: (refusal: { readonly participant: Participant; readonly action: string; readonly hint: string }) => Effect.Effect<void, MembersFailure>
}

/** The contributions of the join-request family; the plugin spreads them into its own. */
export const requestsContributions = Effect.fn('requests contributions')(function* (options: RequestsOptions) {
  const sql = options.sql
  const ready = yield* made(sql)
  const run = <A, E>(what: string, effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
    Effect.flatMap(ready, () => effect.pipe(transaction, Effect.provideService(SqlClient.SqlClient, sql), Effect.mapError(failed(what))))
  const read = <A, E>(what: string, effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
    Effect.flatMap(ready, () => effect.pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.mapError(failed(what))))

  const failure = (reason: MembersFailure['reason'], message: string, hint: string) => new MembersFailure({ reason, message, hint })

  const byId = (id: string) =>
    read(
      'read the request',
      sql.unsafe(`SELECT ${ordered} WHERE id = ?`, [id]).pipe(
        Effect.flatMap(rowsOf(RequestRow)),
        Effect.map(rows => rows.map(toRequest).at(0)),
      ),
    )
  const pending = (ask: { readonly org: string; readonly participant: string; readonly kind: 'join' | 'hire' }) =>
    read(
      'read the pending request',
      sql.unsafe(`SELECT ${ordered} WHERE org = ? AND participant = ? AND kind = ? AND state = 'pending'`, [ask.org, ask.participant, ask.kind]).pipe(
        Effect.flatMap(rowsOf(RequestRow)),
        Effect.map(rows => rows.map(toRequest).at(0)),
      ),
    )
  const listOf = (org: string | undefined) =>
    read(
      'list the requests',
      (org === undefined ? sql.unsafe(`SELECT ${ordered} ${oldest}`) : sql.unsafe(`SELECT ${ordered} WHERE org = ? ${oldest}`, [org])).pipe(
        Effect.flatMap(rowsOf(RequestRow)),
        Effect.map(rows => rows.map(toRequest)),
      ),
    )
  const insert = (request: MembershipRequest) =>
    run(
      'store the request',
      sql.unsafe(`INSERT INTO members_requests (${columns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`, [
        request.id,
        request.org,
        request.participant,
        request.installation,
        request.kind,
        request.note,
        request.state,
        request.createdAt,
        request.decidedBy,
        request.decidedAt,
        request.role,
        request.requestedBy,
      ]),
    )
  /** Answers one pending request unless something else answered it first: no row back means it was not pending. */
  const answer = (change: { readonly id: string; readonly state: 'allowed' | 'refused' | 'withdrawn'; readonly by: string; readonly at: number }) =>
    run(
      'answer the request',
      sql
        .unsafe(`UPDATE members_requests SET state = ?, decided_by = ?, decided_at = ? WHERE id = ? AND state = 'pending' RETURNING ${columns}`, [
          change.state,
          change.by,
          change.at,
          change.id,
        ])
        .pipe(
          Effect.flatMap(rowsOf(RequestRow)),
          Effect.map(rows => rows.map(toRequest).at(0)),
        ),
    )
  const policyOf = (org: string) =>
    read(
      'read the join policy',
      sql`SELECT org, policy FROM members_join_policy WHERE org = ${org}`.pipe(
        Effect.flatMap(rowsOf(PolicyRow)),
        Effect.map(rows => rows.map(row => row.policy).at(0)),
      ),
    )
  const setPolicy = (change: { readonly org: string; readonly policy: JoinPolicy }) =>
    run(
      'store the join policy',
      sql`INSERT INTO members_join_policy (org, policy) VALUES (${change.org}, ${change.policy}) ON CONFLICT (org) DO UPDATE SET policy = excluded.policy`,
    )

  const caller = Effect.map(CurrentInvocation, invocation => ({ participant: invocation.participant, subject: Policy.subjectOf(invocation.participant) }))
  const snapshot = options.store.snapshot
  const orgOf = (known: Snapshot, id: string): Effect.Effect<Org, MembersFailure> => {
    const found = known.orgs.find(org => org.id === id)
    return found === undefined
      ? Effect.fail(
          failure(
            'not-found',
            `no organization ${id}`,
            'List the organizations you belong to with `notre orgs list`, or create one with `notre orgs create <id>`.',
          ),
        )
      : Effect.succeed(found)
  }
  const isAdmin = (known: Snapshot, org: string, subject: string) =>
    options.installationOwners.has(subject) || Policy.isAdminRole(Policy.roleIn({ snapshot: known, org, subject }))
  const isOwner = (known: Snapshot, org: string, subject: string) =>
    options.installationOwners.has(subject) || Policy.roleIn({ snapshot: known, org, subject }) === 'owner'
  const requireAdmin = (known: Snapshot, org: string, subject: string, fromPeer: boolean) =>
    isAdmin(known, org, subject)
      ? Effect.void
      : Effect.fail(
          failure(
            'forbidden',
            `${subject} is not an owner or admin of ${org}`,
            fromPeer
              ? `Only an owner or admin of ${org} answers this request, also when it reaches them from another installation: ask one to run it there (notre members requests ${org}).`
              : `Ask an owner or admin of ${org} to decide it; \`notre members requests ${org}\` lists what waits.`,
          ),
        )
  const requireMember = (known: Snapshot, org: string, subject: string) =>
    options.installationOwners.has(subject) || known.memberships.some(row => row.org === org && row.participant === subject)
      ? Effect.void
      : Effect.fail(
          failure('forbidden', `${subject} is not a member of ${org}`, `Ask an owner or admin of ${org} for an invitation (notre members invite ${org}).`),
        )

  const sourceOf = (request: MembershipRequest): MemberSource =>
    request.installation !== null ? 'peer' : options.installationOwners.has(request.participant) ? 'local' : 'token'
  const joinMembership = (request: MembershipRequest, addedBy: string, at: number): Membership => ({
    org: request.org,
    participant: request.participant,
    name: null,
    source: sourceOf(request),
    role: 'member',
    project: null,
    reportsTo: null,
    addedBy,
    addedAt: at,
  })
  const hireMembership = (request: MembershipRequest, addedBy: string, at: number): Membership => ({
    org: request.org,
    participant: request.participant,
    name: null,
    source: 'agent',
    role: request.role ?? 'member',
    project: null,
    reportsTo: null,
    addedBy,
    addedAt: at,
  })
  /** A joining member holds no owner row, so the store's one refusal (the sole owner) cannot happen here. */
  const admit = (membership: Membership) => Effect.map(options.store.putMembership(membership), () => membership)

  return [
    contribute(orgsJoinPolicyGet).impl({
      name: 'sqlite',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          const who = yield* caller
          const known = yield* snapshot
          const org = yield* orgOf(known, input.org)
          yield* requireMember(known, org.id, who.subject.id)

          return { org: org.id, policy: (yield* policyOf(org.id)) ?? 'request' }
        }),
    }),
    contribute(orgsJoinPolicySet).impl({
      name: 'sqlite',
      strength: 'default',
      run: input =>
        options.write(
          Effect.gen(function* () {
            const who = yield* caller
            yield* options.requireHuman({
              participant: who.participant,
              action: `set how people join ${input.org}`,
              hint: `Ask the person to run \`notre orgs join-policy set ${input.org} ${input.policy}\` themselves.`,
            })
            const known = yield* snapshot
            const org = yield* orgOf(known, input.org)
            yield* requireAdmin(known, org.id, who.subject.id, who.participant.installation !== undefined)
            yield* setPolicy({ org: org.id, policy: input.policy })

            return { org: org.id, policy: input.policy }
          }),
        ),
    }),
    contribute(membersRequest).impl({
      name: 'sqlite',
      strength: 'default',
      run: input =>
        options.write(
          Effect.gen(function* () {
            const who = yield* caller
            const subject = who.subject.id
            const known = yield* snapshot
            const org = yield* orgOf(known, input.org)
            const membership = known.memberships.find(row => row.org === org.id && row.participant === subject && row.project === null)
            if (membership !== undefined)
              return yield* failure(
                'conflict',
                `${subject} is already ${membership.role} in ${org.id}`,
                `Nothing to ask for: \`notre orgs get ${org.id}\` shows the organization and its members.`,
              )
            const policy = (yield* policyOf(org.id)) ?? 'request'
            if (policy === 'invite')
              return yield* failure(
                'forbidden',
                `${org.id} admits members by invitation code only`,
                `Ask an owner or admin of ${org.id} for an invitation (notre members invite ${org.id}), then accept it with \`notre members accept <code>\`.`,
              )
            const waiting = yield* pending({ org: org.id, participant: subject, kind: 'join' })
            // Asking twice is one request: the second ask answers the one already waiting.
            if (waiting !== undefined) return waiting
            const at = yield* Clock.currentTimeMillis
            const request: MembershipRequest = {
              id: WallClock.randomId(),
              org: org.id,
              participant: subject,
              installation: who.participant.installation ?? null,
              kind: input.kind ?? 'join',
              note: input.note ?? null,
              role: null,
              requestedBy: null,
              state: policy === 'open' ? 'allowed' : 'pending',
              createdAt: at,
              decidedBy: policy === 'open' ? 'policy' : null,
              decidedAt: policy === 'open' ? at : null,
            }
            yield* insert(request)
            const stored = (yield* pending({ org: org.id, participant: subject, kind: 'join' })) ?? request
            if (policy !== 'open') return stored
            yield* admit(joinMembership(request, 'policy', at))

            return stored
          }),
        ),
    }),
    contribute(membersRequests).impl({
      name: 'sqlite',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          const who = yield* caller
          const known = yield* snapshot
          if (input.org !== undefined) {
            const org = yield* orgOf(known, input.org)
            const admin = isAdmin(known, org.id, who.subject.id)
            return (yield* listOf(org.id)).filter(row => admin || row.participant === who.subject.id || row.requestedBy === who.subject.id)
          }

          return (yield* listOf(undefined)).filter(
            row => row.participant === who.subject.id || row.requestedBy === who.subject.id || isAdmin(known, row.org, who.subject.id),
          )
        }),
    }),
    contribute(membersDecide).impl({
      name: 'sqlite',
      strength: 'default',
      run: input =>
        options.write(
          Effect.gen(function* () {
            const who = yield* caller
            const known = yield* snapshot
            const request = yield* byId(input.request)
            if (request === undefined)
              return yield* failure(
                'not-found',
                `no request ${input.request}`,
                'List what waits with `notre members requests <org>`; a request decided or withdrawn is answered once and never again.',
              )
            const org = yield* orgOf(known, request.org)
            yield* options.requireHuman({
              participant: who.participant,
              action: `answer a request to join ${org.id}`,
              hint: `Ask the person to run \`notre members decide ${request.id} --allow --yes\` themselves (drop --allow to refuse it).`,
            })
            yield* requireAdmin(known, org.id, who.subject.id, who.participant.installation !== undefined)
            if (request.kind === 'hire' && !isOwner(known, org.id, who.subject.id))
              return yield* failure(
                'forbidden',
                `only an owner of ${org.id} approves hiring an agent; ${who.subject.id} is not one`,
                `Ask an owner of ${org.id} to run \`notre members decide ${request.id} --allow --yes\`.`,
              )
            const at = yield* Clock.currentTimeMillis
            const answered = yield* answer({ id: request.id, state: input.allow ? 'allowed' : 'refused', by: who.subject.id, at })
            if (answered === undefined)
              return yield* failure(
                'conflict',
                `request ${request.id} is already ${request.state}`,
                `List what still waits with \`notre members requests ${org.id}\`; asking again files a new request.`,
              )

            if (!input.allow) return { request: answered, membership: null }
            return {
              request: answered,
              membership: yield* admit(answered.kind === 'hire' ? hireMembership(answered, who.subject.id, at) : joinMembership(answered, who.subject.id, at)),
            }
          }),
        ),
    }),
    contribute(membersWithdraw).impl({
      name: 'sqlite',
      strength: 'default',
      run: input =>
        options.write(
          Effect.gen(function* () {
            const who = yield* caller
            const known = yield* snapshot
            const request = yield* byId(input.request)
            if (request === undefined)
              return yield* failure('not-found', `no request ${input.request}`, 'List your own requests with `notre members requests`.')
            if (request.participant !== who.subject.id && !options.installationOwners.has(who.subject.id)) {
              const org = yield* orgOf(known, request.org)
              if (!isAdmin(known, org.id, who.subject.id))
                return yield* failure(
                  'forbidden',
                  `${who.subject.id} did not file request ${request.id} and is not an owner or admin of ${request.org}`,
                  'Only the person who asked, or an owner or admin of the organization, withdraws a request.',
                )
            }
            const at = yield* Clock.currentTimeMillis
            const answered = yield* answer({ id: request.id, state: 'withdrawn', by: who.subject.id, at })
            if (answered === undefined)
              return yield* failure(
                'conflict',
                `request ${request.id} is already ${request.state}`,
                'List your requests with `notre members requests`; a decided request stands, and asking again files a new one.',
              )

            return answered
          }),
        ),
    }),
    contribute(orgsHiringGet).impl({
      name: 'sqlite',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          const who = yield* caller
          const known = yield* snapshot
          const org = yield* orgOf(known, input.org)
          yield* requireMember(known, org.id, who.subject.id)

          return { org: org.id, policy: (yield* options.store.hiringOf(org.id)) ?? 'open' }
        }),
    }),
    contribute(orgsHiringSet).impl({
      name: 'sqlite',
      strength: 'default',
      run: input =>
        options.write(
          Effect.gen(function* () {
            const who = yield* caller
            yield* options.requireHuman({
              participant: who.participant,
              action: `set who hires agents into ${input.org}`,
              hint: `Ask the person to run \`notre orgs hiring set ${input.org} ${input.policy}\` themselves.`,
            })
            const known = yield* snapshot
            const org = yield* orgOf(known, input.org)
            if (!isOwner(known, org.id, who.subject.id))
              return yield* failure(
                'forbidden',
                `only an owner of ${org.id} sets who hires agents; ${who.subject.id} is not one`,
                `Ask an owner of ${org.id} to run \`notre orgs hiring set ${org.id} ${input.policy}\`.`,
              )
            yield* options.store.setHiring({ org: org.id, policy: input.policy })

            return { org: org.id, policy: input.policy }
          }),
        ),
    }),
    contribute(membersHire).impl({
      name: 'sqlite',
      strength: 'default',
      run: input =>
        options.write(
          Effect.gen(function* () {
            const who = yield* caller
            yield* options.requireHuman({
              participant: who.participant,
              action: `hire ${input.participant} into ${input.org}`,
              hint: `Ask the person to run \`notre members hire ${input.org} ${input.participant} --role ${input.role}\` themselves.`,
            })
            const known = yield* snapshot
            const org = yield* orgOf(known, input.org)
            yield* requireAdmin(known, org.id, who.subject.id, who.participant.installation !== undefined)
            if (input.role === 'owner')
              return yield* failure(
                'invalid',
                'an agent is hired as admin, member, commenter, viewer or a custom role, never owner',
                `Hire it as admin (notre members hire ${org.id} ${input.participant} --role admin); an owner may promote it later with notre members update.`,
              )
            if (!Policy.isBuiltinRole(input.role) && !known.roles.some(role => role.org === org.id && role.name === input.role))
              return yield* failure(
                'invalid',
                `${org.id} has no role ${input.role}`,
                `Use admin, member or viewer, or define it first: notre orgs roles set ${org.id} ${input.role} --operations 'messages.*'.`,
              )
            const member = known.memberships.find(row => row.org === org.id && row.participant === input.participant && row.project === null)
            if (member !== undefined)
              return yield* failure(
                'conflict',
                `${input.participant} is already ${member.role} in ${org.id}`,
                `Change its role instead: notre members update ${org.id} ${input.participant} --role ${input.role}.`,
              )
            const waiting = yield* pending({ org: org.id, participant: input.participant, kind: 'hire' })
            if (waiting !== undefined) return waiting
            const hiring: HiringPolicy = (yield* options.store.hiringOf(org.id)) ?? 'open'
            const direct = hiring === 'open' || isOwner(known, org.id, who.subject.id)
            const at = yield* Clock.currentTimeMillis
            const request: MembershipRequest = {
              id: WallClock.randomId(),
              org: org.id,
              participant: input.participant,
              installation: null,
              kind: 'hire',
              note: input.note ?? null,
              role: input.role,
              requestedBy: who.subject.id,
              state: direct ? 'allowed' : 'pending',
              createdAt: at,
              decidedBy: direct ? (hiring === 'open' ? 'policy' : who.subject.id) : null,
              decidedAt: direct ? at : null,
            }
            yield* insert(request)
            if (!direct) return (yield* pending({ org: org.id, participant: input.participant, kind: 'hire' })) ?? request
            yield* admit(hireMembership(request, who.subject.id, at))

            return request
          }),
        ),
    }),
  ]
})

/** One declaration of the join-request family: agent tools, MCP tools, generated `notre orgs …` / `notre members …` commands and palette actions. */
export const requestsExposures = exposeTools({
  name: 'members-requests',
  entries: [
    {
      _tag: 'Tool',
      operation: orgsJoinPolicyGet.id,
      cli: { positional: ['org'], capabilities: [] },
      render: { _tag: 'Text', lines: ['{org} admits members: {policy}'] },
    },
    {
      _tag: 'Tool',
      operation: orgsJoinPolicySet.id,
      cli: { positional: ['org', 'policy'], capabilities: [] },
      render: {
        _tag: 'Text',
        lines: [
          '{org} admits members: {policy}',
          {
            status: '{policy|map:invite=an invitation code is required,request=an owner or admin answers each ask,open=anyone who asks joins at once}',
          },
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: membersRequest.id,
      cli: { positional: ['org'], flags: { note: 'note' }, capabilities: [] },
      render: {
        _tag: 'Text',
        lines: [
          '{org}: {state|map:pending=your request is waiting,allowed=you are a member now,refused=the organization refused it,withdrawn=you withdrew it}',
          { status: 'next: `notre members requests {org}` lists what waits; `notre members withdraw {id}` cancels yours.' },
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: membersRequests.id,
      cli: { positional: ['org'], capabilities: [] },
      render: {
        _tag: 'Text',
        lines: [
          {
            each: '',
            lines: ['{id}\t{kind}\t{participant}\t{state}\t{createdAt|time}[[ — {note}]]'],
            empty: 'no request waits: a person asks with `notre members request <org>`.',
          },
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: membersDecide.id,
      destructive: true,
      cli: { positional: ['request'], flags: { allow: 'allow' }, capabilities: [] },
      render: { _tag: 'Text', lines: ['request {request.id}: {request.state}[[ — {membership.participant} is now {membership.role} in {request.org}]]'] },
    },
    {
      _tag: 'Tool',
      operation: membersWithdraw.id,
      destructive: true,
      cli: { positional: ['request'], capabilities: [] },
      render: { _tag: 'Text', lines: ['request {id}: {state}'] },
    },
    {
      _tag: 'Tool',
      operation: orgsHiringGet.id,
      cli: { positional: ['org'], capabilities: [] },
      render: { _tag: 'Text', lines: ['{org} hires agents: {policy}'] },
    },
    {
      _tag: 'Tool',
      operation: orgsHiringSet.id,
      cli: { positional: ['org', 'policy'], capabilities: [] },
      render: {
        _tag: 'Text',
        lines: ['{org} hires agents: {policy}', { status: '{policy|map:open=owners and admins hire at once,approval=an admin’s hire waits for an owner}' }],
      },
    },
    {
      _tag: 'Tool',
      operation: membersHire.id,
      cli: { positional: ['org', 'participant'], flags: { note: 'note' }, capabilities: [] },
      render: {
        _tag: 'Text',
        lines: [
          '{participant} → {org} as {role}: {state|map:pending=waits for an owner,allowed=hired}',
          { status: '[[next: an owner runs `notre members decide {id} --allow --yes`]]' },
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: threadsRequest.id,
      cli: { positional: ['thread'], capabilities: [] },
      render: { _tag: 'Text', lines: ['{id}\t{status}\t{thread}\t{minutes} min'] },
    },
    {
      _tag: 'Tool',
      operation: threadsRequests.id,
      cli: { capabilities: [] },
      render: {
        _tag: 'Text',
        lines: [{ each: 'requests', lines: ['{id}\t{status}\t{thread}\t{createdBy}\t{minutes} min'], empty: 'no share request waits.' }],
      },
    },
    {
      _tag: 'Tool',
      operation: threadsDecide.id,
      cli: { positional: ['request'], flags: { allow: 'allow' }, capabilities: [] },
      render: { _tag: 'Text', lines: ['{id}\t{status}\t{thread}'] },
    },
  ],
})
