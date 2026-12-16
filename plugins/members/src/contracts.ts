import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/**
 * Organizations, projects, members, roles, invitations and per-thread sharing. Schema only: other plugins and clients
 * import this entry without loading the store or the guards.
 */

/**
 * What a participant may do on one thread. `comment` adds and resolves people-only comments (`comments.add`,
 * `comments.resolve`); `queue` sends messages; `steer` runs, steers and stops agents; `manage` renames, archives and shares.
 */
export const Right = Schema.Literals(['read', 'comment', 'queue', 'steer', 'approve', 'manage'])
export type Right = typeof Right.Type
export const rights: ReadonlyArray<Right> = ['read', 'comment', 'queue', 'steer', 'approve', 'manage']

export const builtinRoles = ['owner', 'admin', 'member', 'commenter', 'viewer'] as const
export type BuiltinRole = (typeof builtinRoles)[number]

export const RoleName = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,39}$/))
export const OrgId = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9._-]{0,63}$/))
/** An operation id or a `prefix.*` / `*` pattern. */
export const OperationPattern = Schema.String.check(Schema.isPattern(/^(\*|[a-z][A-Za-z0-9-]*(\.[a-z][A-Za-z0-9-]*)*(\.\*)?)$/))

/** Where a member's identity comes from; the id is always the participant id the kernel sees for that caller. */
export const MemberSource = Schema.Literals(['local', 'token', 'device', 'peer', 'agent'])
export type MemberSource = typeof MemberSource.Type

export const Visibility = Schema.Literals(['shared', 'private'])
export type Visibility = typeof Visibility.Type

const Millis = Schema.Int

export const Org = Schema.Struct({
  id: OrgId,
  name: Schema.String,
  /** Threads whose project no organization claims belong to the default organization (the oldest). */
  isDefault: Schema.Boolean,
  createdBy: Schema.String,
  createdAt: Millis,
})
export type Org = typeof Org.Type

export const Membership = Schema.Struct({
  org: OrgId,
  participant: Schema.String,
  name: Schema.NullOr(Schema.String),
  source: MemberSource,
  role: RoleName,
  /** `null`: the whole organization; a project id: this role applies in that project and overrides the organization role there. */
  project: Schema.NullOr(Schema.String),
  /** Who this member reports to in the organization (organization-wide rows only); `null`: nobody. */
  reportsTo: Schema.NullOr(Schema.String),
  addedBy: Schema.String,
  addedAt: Millis,
})
export type Membership = typeof Membership.Type

export const Role = Schema.Struct({
  name: RoleName,
  builtin: Schema.Boolean,
  /** Operation ids or `prefix.*` patterns a member with this role may call on shared threads of the organization. */
  operations: Schema.Array(OperationPattern),
})
export type Role = typeof Role.Type

export const OrgProject = Schema.Struct({ org: OrgId, project: Schema.String })
export type OrgProject = typeof OrgProject.Type

export const Invitation = Schema.Struct({
  id: Schema.String,
  org: OrgId,
  role: RoleName,
  project: Schema.NullOr(Schema.String),
  createdBy: Schema.String,
  createdAt: Millis,
  expiresAt: Millis,
  acceptedBy: Schema.NullOr(Schema.String),
  acceptedAt: Schema.NullOr(Millis),
  revokedAt: Schema.NullOr(Millis),
})
export type Invitation = typeof Invitation.Type

/**
 * How a person gets into an organization: with an invitation code an admin mints (`invite`), by a request an admin
 * answers (`request`, the default), or freely (`open`, admitted by the policy with nobody deciding).
 */
export const JoinPolicy = Schema.Literals(['invite', 'request', 'open'])
export type JoinPolicy = typeof JoinPolicy.Type

/** Who hires agents into an organization: `open` (any owner or admin, at once, the default) or `approval` (an admin's hire waits for an owner). */
export const HiringPolicy = Schema.Literals(['open', 'approval'])
export type HiringPolicy = typeof HiringPolicy.Type

/** Where a request to join an organization stands. `open` joins land `allowed` with no person deciding them. */
export const RequestState = Schema.Literals(['pending', 'allowed', 'refused', 'withdrawn'])
export type RequestState = typeof RequestState.Type

/**
 * One request about an organization, filed by the participant it names. Asking twice answers the same pending
 * request, so an admin never sees the same person twice.
 */
export const MembershipRequest = Schema.Struct({
  id: Schema.String,
  org: OrgId,
  /** The participant that asked, as its signed call named it: a local person, a paired device or a peer's did. */
  participant: Schema.String,
  /** The installation the ask came from, when it reached this one as a peer; `null` for a local caller. */
  installation: Schema.NullOr(Schema.String),
  /** `join`: the participant asked to become a member; `hire`: an owner or admin asked to add an agent. */
  kind: Schema.Literals(['join', 'hire']),
  note: Schema.NullOr(Schema.String),
  /** `hire`: the role the agent gets once approved; `null` for a join. */
  role: Schema.NullOr(RoleName),
  /** `hire`: the owner or admin who asked; `null` for a join. */
  requestedBy: Schema.NullOr(Schema.String),
  state: RequestState,
  createdAt: Millis,
  /** Who decided it: an owner or admin of the organization, `policy` for an `open` join, `null` while pending. */
  decidedBy: Schema.NullOr(Schema.String),
  decidedAt: Schema.NullOr(Millis),
})
export type MembershipRequest = typeof MembershipRequest.Type

export const ThreadGrant = Schema.Struct({
  participant: Schema.String,
  rights: Schema.Array(Right),
  grantedBy: Schema.String,
  at: Millis,
  /** When the grant stops standing (ms epoch). Absent or `null`: it stands until it is removed. */
  until: Schema.optionalKey(Schema.NullOr(Millis)),
})
export type ThreadGrant = typeof ThreadGrant.Type

/**
 * Who must approve an agent's workspace change in a turn someone other than the thread's sharer started (multiplayer
 * D48). The sharer (the thread's creator, or the installation owner) keeps full access, as locally. `everyone` (default,
 * D39: approval required for everyone but the owner): every other person's turn asks; `by-role`: a turn asks unless its
 * person holds `approve` on the thread, since they could approve it themselves; `nobody`: every turn runs as the
 * sharer's would.
 */
export const ApprovalPolicy = Schema.Literals(['everyone', 'by-role', 'nobody'])
export type ApprovalPolicy = typeof ApprovalPolicy.Type
export const defaultApprovalPolicy: ApprovalPolicy = 'everyone'

export const ThreadAccess = Schema.Struct({
  thread: Schema.String,
  org: Schema.NullOr(OrgId),
  visibility: Visibility,
  /** Who must approve an agent's change in a turn another person started. */
  approvals: ApprovalPolicy,
  createdBy: Schema.NullOr(Schema.String),
  grants: Schema.Array(ThreadGrant),
  /** What the caller may do on this thread now. */
  rights: Schema.Array(Right),
  /** False while no organization exists: everyone may do everything, as before membership existed. */
  enforced: Schema.Boolean,
})
export type ThreadAccess = typeof ThreadAccess.Type

/** One refusal type with its recovery path. */
export class MembersFailure extends Schema.TaggedError<MembersFailure>()('MembersFailure', {
  reason: Schema.Literals(['storage', 'not-found', 'forbidden', 'last-owner', 'conflict', 'expired', 'invalid']),
  message: Schema.String,
  hint: Schema.String,
}) {}

const org = OrgId.annotate({ description: 'The organization id (see orgs.list).' })

export const orgsCreate = defineOperation({
  id: 'orgs.create',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Creates an organization and makes the caller its owner. The first one turns membership on: from then on threads, messages, agents and runs are refused to non-members. Only an installation owner or an owner of an existing organization may create one. Runs only when the user asked.',
  input: Schema.Struct({ id: OrgId, name: Schema.optionalKey(Schema.String) }),
  output: Org,
  error: MembersFailure,
})

export const orgsList = defineOperation({
  id: 'orgs.list',
  kind: 'query',
  exposure: ['default'],
  description: 'Organizations the caller belongs to (all of them for an installation owner), with whether membership is enforced.',
  input: Schema.Struct({}),
  output: Schema.Struct({ enforced: Schema.Boolean, orgs: Schema.Array(Org) }),
  error: MembersFailure,
})

export const orgsGet = defineOperation({
  id: 'orgs.get',
  kind: 'query',
  exposure: ['default'],
  description: "One organization: its members, projects and roles. Only the organization's members see it.",
  input: Schema.Struct({ org }),
  output: Schema.Struct({ org: Org, members: Schema.Array(Membership), projects: Schema.Array(Schema.String), roles: Schema.Array(Role) }),
  error: MembersFailure,
})

export const orgsRemove = defineOperation({
  id: 'orgs.remove',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Removes an organization with its memberships, roles, projects and invitations. Owners only. Removing the last one turns membership off. Runs only when the user asked; needs `confirm: true`.',
  input: Schema.Struct({ org, confirm: Schema.Literal(true) }),
  output: Schema.Struct({ org: OrgId, removed: Schema.Boolean, enforced: Schema.Boolean }),
  error: MembersFailure,
})

export const orgsProjectsAdd = defineOperation({
  id: 'orgs.projects.add',
  kind: 'mutation',
  exposure: ['default'],
  description:
    "Puts a project (the `project` of its threads) under an organization: its threads follow that organization's members and roles. A project belongs to one organization. Owners and admins only. Runs only when the user asked.",
  input: Schema.Struct({ org, project: Schema.NonEmptyString }),
  output: OrgProject,
  error: MembersFailure,
})

export const orgsProjectsRemove = defineOperation({
  id: 'orgs.projects.remove',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Takes a project out of an organization; its threads fall back to the default organization. Reversible with orgs.projects.add. Owners and admins only. Runs only when the user asked.',
  input: Schema.Struct({ org, project: Schema.NonEmptyString }),
  output: Schema.Struct({ org: OrgId, project: Schema.String, removed: Schema.Boolean }),
  error: MembersFailure,
})

export const orgsRolesList = defineOperation({
  id: 'orgs.roles.list',
  kind: 'query',
  exposure: ['default'],
  description: 'The roles of an organization: owner, admin, member, commenter, viewer and its custom roles, each with the operations it allows.',
  input: Schema.Struct({ org }),
  output: Schema.Array(Role),
  error: MembersFailure,
})

export const orgsRolesSet = defineOperation({
  id: 'orgs.roles.set',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Defines or replaces a custom role as a set of operation patterns (`messages.list`, `runs.*`, `*`). The built-in roles cannot be changed. Owners and admins only. Runs only when the user asked.',
  input: Schema.Struct({ org, name: RoleName, operations: Schema.Array(OperationPattern).check(Schema.isMinLength(1)) }),
  output: Role,
  error: MembersFailure,
})

export const orgsRolesRemove = defineOperation({
  id: 'orgs.roles.remove',
  kind: 'mutation',
  exposure: ['default'],
  description: 'Removes a custom role no member holds. Reversible with orgs.roles.set. Owners and admins only. Runs only when the user asked.',
  input: Schema.Struct({ org, name: RoleName }),
  output: Schema.Struct({ org: OrgId, name: Schema.String, removed: Schema.Boolean }),
  error: MembersFailure,
})

export const membersList = defineOperation({
  id: 'members.list',
  kind: 'query',
  exposure: ['default'],
  description: 'Members of an organization (and their project roles), visible to its members.',
  input: Schema.Struct({ org, project: Schema.optionalKey(Schema.String) }),
  output: Schema.Array(Membership),
  error: MembersFailure,
})

const participant = Schema.NonEmptyString.annotate({
  description: 'The participant id the member calls as: the configured participant, a server token participant, a paired device did or a peer did.',
})

export const membersAdd = defineOperation({
  id: 'members.add',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Adds a participant (local person, server token, paired device, peer, agent) to an organization with a role, for the whole organization or one project. Owners and admins only; only an owner grants `owner`. Runs only when the user asked.',
  input: Schema.Struct({
    org,
    participant,
    role: RoleName,
    project: Schema.optionalKey(Schema.String),
    name: Schema.optionalKey(Schema.String),
    source: Schema.optionalKey(MemberSource),
  }),
  output: Membership,
  error: MembersFailure,
})

export const membersUpdate = defineOperation({
  id: 'members.update',
  kind: 'mutation',
  exposure: ['default'],
  description:
    "Changes a member's role. `reportsTo` sets who the member reports to (an organization-wide member of the same organization; a line that would close a cycle is refused). The last owner cannot be demoted; only an owner grants or takes `owner`. Live subscriptions the new role no longer allows end at once. Owners and admins only. Runs only when the user asked.",
  input: Schema.Struct({
    org,
    participant,
    role: RoleName,
    project: Schema.optionalKey(Schema.String),
    reportsTo: Schema.optionalKey(Schema.NullOr(Schema.NonEmptyString)).annotate({
      description: 'Who the member reports to: another organization-wide member of the same organization. `null` clears the line; absent keeps it.',
    }),
  }),
  output: Membership,
  error: MembersFailure,
})

export const membersRemove = defineOperation({
  id: 'members.remove',
  kind: 'mutation',
  exposure: ['default'],
  description:
    "Removes a member from an organization (or from one project). Their live subscriptions to the organization's threads end at once. The sole owner cannot be removed. Owners and admins, or the member themself. Runs only when the user asked; needs `confirm: true`.",
  input: Schema.Struct({ org, participant, project: Schema.optionalKey(Schema.String), confirm: Schema.Literal(true) }),
  output: Schema.Struct({ org: OrgId, participant: Schema.String, removed: Schema.Boolean }),
  error: MembersFailure,
})

export const membersInvite = defineOperation({
  id: 'members.invite',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Mints a single-use invitation code for a role in an organization (or one project). Whoever accepts it with members.accept becomes a member as the participant they call as. The code is shown once and stored hashed. Owners and admins only. Runs only when the user asked.',
  input: Schema.Struct({
    org,
    role: RoleName,
    project: Schema.optionalKey(Schema.String),
    ttlMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 60_000, maximum: 31_536_000_000 }))),
  }),
  output: Schema.Struct({ invitation: Invitation, code: Schema.String }),
  error: MembersFailure,
})

export const membersInvitations = defineOperation({
  id: 'members.invitations',
  kind: 'query',
  exposure: ['default'],
  description: 'Invitations of an organization, newest first, with who accepted them (never their codes). Owners and admins only.',
  input: Schema.Struct({ org }),
  output: Schema.Array(Invitation),
  error: MembersFailure,
})

export const membersUninvite = defineOperation({
  id: 'members.uninvite',
  kind: 'mutation',
  exposure: ['default'],
  description: 'Revokes an invitation that was not accepted yet. Owners and admins only. Runs only when the user asked.',
  input: Schema.Struct({ id: Schema.NonEmptyString }),
  output: Invitation,
  error: MembersFailure,
})

export const membersAccept = defineOperation({
  id: 'members.accept',
  kind: 'mutation',
  exposure: ['default'],
  description: 'Accepts an invitation code: the caller becomes a member with the invited role. Runs only when the user asked.',
  input: Schema.Struct({ code: Schema.NonEmptyString, name: Schema.optionalKey(Schema.String) }),
  output: Membership,
  error: MembersFailure,
})

export const membersMe = defineOperation({
  id: 'members.me',
  kind: 'query',
  exposure: ['default'],
  description:
    'Who the caller is to membership: the participant, the subject rights are decided for (an agent acts for the person it runs on behalf of), whether it owns the installation, and its memberships.',
  input: Schema.Struct({}),
  output: Schema.Struct({
    participant: Schema.String,
    subject: Schema.String,
    installationOwner: Schema.Boolean,
    enforced: Schema.Boolean,
    memberships: Schema.Array(Membership),
  }),
  error: MembersFailure,
})

export const Candidate = Schema.Struct({ participant: Schema.String, source: MemberSource, name: Schema.NullOr(Schema.String) })
export type Candidate = typeof Candidate.Type

export const membersCandidates = defineOperation({
  id: 'members.candidates',
  kind: 'query',
  exposure: ['default'],
  description:
    'Identities this installation knows that could become members: the local participant, server token participants, paired devices and federation peers, with whether each is a member already. Owners and admins only.',
  input: Schema.Struct({ org: Schema.optionalKey(OrgId) }),
  output: Schema.Array(Schema.Struct({ ...Candidate.fields, member: Schema.Boolean })),
  error: MembersFailure,
})

const joinPolicy = JoinPolicy.annotate({
  description: '`invite` needs an invitation code, `request` waits for an owner or admin to answer, `open` admits at once.',
})

export const orgsJoinPolicyGet = defineOperation({
  id: 'orgs.joinPolicy.get',
  kind: 'query',
  exposure: ['default'],
  description:
    'How one organization lets people in: `invite` (an invitation code), `request` (an owner or admin answers, the default) or `open` (admitted at once). Its members read it.',
  input: Schema.Struct({ org }),
  output: Schema.Struct({ org: OrgId, policy: JoinPolicy }),
  error: MembersFailure,
})

export const orgsJoinPolicySet = defineOperation({
  id: 'orgs.joinPolicy.set',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Sets how an organization lets people in. `open` lets anyone who asks in with no decision, so it is an owner or admin call. Runs only when the user asked.',
  input: Schema.Struct({ org, policy: joinPolicy }),
  output: Schema.Struct({ org: OrgId, policy: JoinPolicy }),
  error: MembersFailure,
})

const hiringPolicy = HiringPolicy.annotate({
  description: '`open`: owners and admins hire at once; `approval`: an admin’s hire waits for an owner.',
})

export const orgsHiringGet = defineOperation({
  id: 'orgs.hiring.get',
  kind: 'query',
  exposure: ['default'],
  description:
    'Who hires agents into one organization: `open` (any owner or admin, at once, the default) or `approval` (an admin’s hire waits for an owner). Its members read it.',
  input: Schema.Struct({ org }),
  output: Schema.Struct({ org: OrgId, policy: HiringPolicy }),
  error: MembersFailure,
})

export const orgsHiringSet = defineOperation({
  id: 'orgs.hiring.set',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Sets who hires agents into an organization. `approval` makes every agent an admin hires wait for an owner’s members.decide. Owners only. Runs only when the user asked.',
  input: Schema.Struct({ org, policy: hiringPolicy }),
  output: Schema.Struct({ org: OrgId, policy: HiringPolicy }),
  error: MembersFailure,
})

const requestNote = Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(1_000)).annotate({
  description: 'One line for whoever decides: `notre members requests` prints it beside the request.',
})

export const membersRequest = defineOperation({
  id: 'members.request',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Asks to join an organization as the caller: `request` (the default policy) files a signed request an owner or admin answers, `open` admits at once, `invite` refuses and names the invitation instead. Asking twice answers the same pending request, and a member asks for nothing. Reachable from a paired device and from a peer installation over the federation allowlist, which is how a teammate joins a team. Runs only when the user asked.',
  input: Schema.Struct({
    org,
    note: Schema.optionalKey(requestNote),
    kind: Schema.optionalKey(Schema.Literal('join')).annotate({
      description: 'What the request asks for: `join` (the only kind today, and the default) asks to become a member of the organization.',
    }),
  }),
  output: MembershipRequest,
  error: MembersFailure,
})

export const membersRequests = defineOperation({
  id: 'members.requests',
  kind: 'query',
  exposure: ['default'],
  description:
    'Requests, newest first: to join an organization, or to hire an agent into one. Owners and admins see every request of the organizations they run (a hire waits for an owner); anyone else sees only the requests they filed themselves.',
  input: Schema.Struct({ org: Schema.optionalKey(org) }),
  output: Schema.Array(MembershipRequest),
  error: MembersFailure,
})

export const membersDecide = defineOperation({
  id: 'members.decide',
  kind: 'mutation',
  exposure: ['admin'],
  approval: true,
  description:
    'Answers one pending request to join an organization or to hire an agent into it: `allow` makes the asker a member (role `member`, or the role the request named) — or adds the hired agent with the role the hire named — and `allow: false` refuses it. Only an owner or admin of that organization decides, also when the request reached them from a peer. A hire request is answered by an owner only. Runs only when the person asked; it needs `confirm: true`.',
  input: Schema.Struct({
    request: Schema.NonEmptyString.annotate({ description: 'The request id, as members.requests lists it.' }),
    allow: Schema.Boolean.annotate({ description: '`true` makes the asker a member, `false` refuses the request for good.' }),
    confirm: Schema.Literal(true),
  }),
  output: Schema.Struct({ request: MembershipRequest, membership: Schema.NullOr(Membership) }),
  error: MembersFailure,
})

export const membersWithdraw = defineOperation({
  id: 'members.withdraw',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Withdraws a request to join: the asker cancels their own, an owner or admin of the organization withdraws one nobody should decide. A withdrawn request is never decided, and asking again files a new one. Runs only when the user asked.',
  input: Schema.Struct({ request: Schema.NonEmptyString.annotate({ description: 'The request id, as members.requests lists it.' }) }),
  output: MembershipRequest,
  error: MembersFailure,
})

export const membersHire = defineOperation({
  id: 'members.hire',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Hires an agent participant into an organization with a role: an owner, or any admin while hiring is `open`, adds it at once; under `approval` an admin’s hire is a pending request an owner answers with members.decide. Hiring the same agent twice answers the same pending request. Owners and admins only. Runs only when the user asked.',
  input: Schema.Struct({
    org,
    participant,
    role: RoleName.annotate({
      description: 'The role the hired agent holds: an existing role of the organization, as `notre orgs get <org>` lists them; only an owner grants `owner`.',
    }),
    note: Schema.optionalKey(requestNote),
  }),
  output: MembershipRequest,
  error: MembersFailure,
})

const thread = Schema.NonEmptyString.annotate({ description: 'The thread id.' })

export const threadsAccess = defineOperation({
  id: 'threads.access',
  kind: 'query',
  exposure: ['default', 'guest'],
  description: "Who may do what on a thread: shared or private, its explicit grants, and the caller's own rights. Readers of the thread only.",
  input: Schema.Struct({ thread }),
  output: ThreadAccess,
  error: MembersFailure,
})

export const threadsShare = defineOperation({
  id: 'threads.share',
  kind: 'mutation',
  exposure: ['default'],
  description:
    "Without `with`: makes a thread shared, so every member of its organization gets what their role allows. With `with`: grants one participant explicit rights on it (default read and queue), also a non-member. With `until`: the share and the capability behind it stop standing at that instant, at most seven days ahead. The thread's creator, holders of `manage`, owners and admins. Runs only when the user asked.",
  input: Schema.Struct({
    thread,
    with: Schema.optionalKey(Schema.NonEmptyString),
    rights: Schema.optionalKey(Schema.Array(Right).check(Schema.isMinLength(1))),
    until: Schema.optionalKey(Millis.annotate({ description: 'When the share stops standing, in ms since the epoch; at most seven days ahead.' })),
  }),
  output: ThreadAccess,
  error: MembersFailure,
})

export const threadsUnshare = defineOperation({
  id: 'threads.unshare',
  kind: 'mutation',
  exposure: ['default'],
  description:
    "Without `with`: makes a thread private: only its creator, owners, admins and explicit grants keep access, and other members' live subscriptions end. With `with`: removes that participant's grant. Same callers as threads.share. Runs only when the user asked.",
  input: Schema.Struct({ thread, with: Schema.optionalKey(Schema.NonEmptyString) }),
  output: ThreadAccess,
  error: MembersFailure,
})

export const threadsApprovalsSet = defineOperation({
  id: 'threads.approvals.set',
  kind: 'mutation',
  exposure: ['default'],
  description:
    "Sets who must approve an agent's workspace change (a file edit, a command) in a turn someone other than the thread's sharer started: `everyone` (the default: every other person's turn asks), `by-role` (it asks unless that person may approve on the thread) or `nobody`. The sharer's own turns never ask for this. A person who manages the thread decides, never an agent. Runs only when the user asked.",
  input: Schema.Struct({
    thread,
    policy: ApprovalPolicy.annotate({
      description: 'everyone: every other person’s turn asks; by-role: a turn asks unless its person holds approve; nobody: nobody’s turn asks.',
    }),
  }),
  output: ThreadAccess,
  error: MembersFailure,
})

/** What a pending request asks for. `steer` asks for `queue` and `steer` on one thread, for a number of minutes. */
export const ShareRequestKind = Schema.Literals(['steer'])
export type ShareRequestKind = typeof ShareRequestKind.Type

/** The minutes a request lasts when it does not say, and the longest anyone may ask for: a week, as a share may last. */
export const requestMinutes = { default: 60, max: 7 * 24 * 60 } as const

export const ShareRequest = Schema.Struct({
  id: Schema.String,
  thread: Schema.String,
  kind: ShareRequestKind,
  /** How long the rights asked for should last, in minutes. */
  minutes: Schema.Int,
  note: Schema.NullOr(Schema.String),
  createdBy: Schema.String,
  createdAt: Millis,
  status: Schema.Literals(['pending', 'allowed', 'denied']),
  decidedBy: Schema.NullOr(Schema.String),
  decidedAt: Schema.NullOr(Millis),
  /** The deadline the share the decision issued carries, once allowed. */
  until: Schema.NullOr(Millis),
})
export type ShareRequest = typeof ShareRequest.Type

export const threadsRequest = defineOperation({
  id: 'threads.request',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Asks the managers of one thread for time-boxed rights on it: `steer` asks for read, queue and steer for `minutes` (default 60, at most a week). The ask waits until the thread’s creator or a holder of `manage` decides it with threads.decide. A caller that already holds the rights is refused. Runs only when the user asked.',
  input: Schema.Struct({
    thread,
    kind: Schema.optionalKey(ShareRequestKind.annotate({ description: 'What to ask for; `steer` is the only kind today.' })),
    minutes: Schema.optionalKey(
      Schema.Int.check(Schema.isGreaterThan(0)).annotate({ description: 'How long the asked-for rights last; default 60, at most a week.' }),
    ),
    note: Schema.optionalKey(Schema.String).annotate({ description: 'Why the caller asks, shown to the decider.' }),
  }),
  output: ShareRequest,
  error: MembersFailure,
})

export const threadsRequests = defineOperation({
  id: 'threads.requests',
  kind: 'query',
  exposure: ['default'],
  description:
    'Requests waiting for a decision: on one thread or across every thread the caller manages, plus the ones it asked for itself. Decision makers are a thread’s creator and the holders of `manage` on it.',
  input: Schema.Struct({ thread: Schema.optionalKey(thread) }),
  output: Schema.Struct({ requests: Schema.Array(ShareRequest) }),
  error: MembersFailure,
})

export const threadsDecide = defineOperation({
  id: 'threads.decide',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Answers one request: `allow` issues the time-boxed share the request asked for (threads.share with an `until`), `allow: false` denies it. The thread’s creator, holders of `manage`, owners and admins decide; a request is decided once. Runs only when the user asked.',
  input: Schema.Struct({
    request: Schema.NonEmptyString.annotate({ description: 'The share request id, as `notre threads requests` prints it.' }),
    allow: Schema.Boolean.annotate({ description: '`true` issues the time-boxed share; `false` denies the request.' }),
    minutes: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0)).annotate({ description: 'Overrides the minutes asked for.' })),
  }),
  output: ShareRequest,
  error: MembersFailure,
})

export const operations = [
  orgsCreate,
  orgsList,
  orgsGet,
  orgsRemove,
  orgsProjectsAdd,
  orgsProjectsRemove,
  orgsRolesList,
  orgsRolesSet,
  orgsRolesRemove,
  membersList,
  membersAdd,
  membersUpdate,
  membersRemove,
  membersInvite,
  membersInvitations,
  membersUninvite,
  membersAccept,
  membersMe,
  membersCandidates,
  orgsJoinPolicyGet,
  orgsJoinPolicySet,
  orgsHiringGet,
  orgsHiringSet,
  membersRequest,
  membersRequests,
  membersDecide,
  membersWithdraw,
  membersHire,
  threadsAccess,
  threadsShare,
  threadsUnshare,
  threadsApprovalsSet,
  threadsRequest,
  threadsRequests,
  threadsDecide,
] as const
