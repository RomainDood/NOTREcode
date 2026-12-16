import { secretReferenceFormat } from '@notrecode/runtime-contracts/secret-reference'
import { idempotencyKeyField } from '@notrecode/kernel/idempotency-key'
import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

export const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
export const Millis = Count.annotate({ description: 'Epoch milliseconds, from the Effect Clock.' })
const Percent = Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100 }))

/** A subscription CLI (`claude`, `codex`, `opencode`, `copilot`, `vibe`) or an API key (`api`). */
export const accountKinds = ['claude', 'codex', 'opencode', 'copilot', 'vibe', 'api'] as const
export const AccountKind = Schema.Literals(accountKinds)
export type AccountKind = typeof AccountKind.Type

export const AccountId = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,62}$/)).annotate({
  description: 'The account id, as `notre accounts list` prints it.',
})
export type AccountId = typeof AccountId.Type

/** `local`, or the id of a fleet worker the account's CLI profile lives on. */
export const localHost = 'local'
const AccountHost = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/))

const SecretReference = Schema.String.check(Schema.isPattern(/^secret:[A-Za-z_][A-Za-z0-9_]*$/)).annotate({ format: secretReferenceFormat })
const Label = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/))

export const Account = Schema.Struct({
  id: AccountId,
  kind: AccountKind,
  displayName: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(120)),
  host: AccountHost,
  /** The CLI's own config home for this account (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, XDG dirs, `COPILOT_HOME`, `VIBE_HOME`). Null for API keys. */
  profileDir: Schema.NullOr(Schema.String),
  /** API-key accounts: a `secret:ALIAS` reference, resolved server-side on use. Never the key. */
  secret: Schema.NullOr(SecretReference),
  /** API-key accounts: the `models` provider prefix the key pays for (`anthropic`, `openai`, `deepseek`, …). */
  provider: Schema.NullOr(Schema.String),
  enabled: Schema.Boolean,
  /** Lower runs first under the `priority` strategy and breaks ties under the others. */
  priority: Schema.Int,
  labels: Schema.Array(Label),
  /** API-key accounts: the only `<provider>/<model>` ids routing may send to this account; absent = every model. */
  models: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * notrecode's own routing policy, not a provider toggle: when false (the default) an account whose plan window is spent
   * counts as exhausted even if the provider would bill extra usage.
   */
  allowExtraUsage: Schema.Boolean,
  /** The identity this account must be signed in as (an email, an organization or a provider login); a login reporting another identity fails. */
  expectedIdentity: Schema.optionalKey(Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(320))),
  createdAt: Millis,
})
export type Account = typeof Account.Type

export const AuthState = Schema.Literals(['authenticated', 'unauthenticated', 'unknown'])
export type AuthState = typeof AuthState.Type

/** The account a CLI reports as signed in: an email, an organization, or a provider login (a GitHub login). */
export const Identity = Schema.Struct({
  email: Schema.optionalKey(Schema.String),
  organization: Schema.optionalKey(Schema.String),
  login: Schema.optionalKey(Schema.String),
})
export type Identity = typeof Identity.Type

export const AuthStatus = Schema.Struct({
  account: AccountId,
  state: AuthState,
  /** What the CLI reported as the login method (`claude.ai`, `chatgpt`, `api-key`, …); never a credential. */
  method: Schema.NullOr(Schema.String),
  /** Who the CLI reported as signed in, when its status output names an email, an organization or a login. */
  identity: Schema.optionalKey(Identity),
  /** Why, in words, with the next step when it is not authenticated. */
  detail: Schema.String,
  /** The subscription plan the CLI's status names (`max`, `team`); absent when it names none. */
  plan: Schema.optional(Schema.String),
  checkedAt: Millis,
})
export type AuthStatus = typeof AuthStatus.Type

/**
 * The `method` of a status that found no CLI profile for the account on this machine (a Vibe account imported with no
 * `VIBE_HOME`, or whose directory is gone): nothing was probed, and the panel offers to adopt this machine's login.
 */
export const noLocalProfile = 'no-local-profile'

export const QuotaWindow = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  /** `model` windows (a weekly Opus allowance, …) never make the whole account exhausted. */
  kind: Schema.Literals(['session', 'weekly', 'monthly', 'model', 'other']),
  usedPercent: Percent,
  resetsAt: Schema.NullOr(Millis),
  windowMinutes: Schema.NullOr(Count),
  used: Schema.optionalKey(Schema.Number),
  limit: Schema.optionalKey(Schema.Number),
  currency: Schema.optionalKey(Schema.String),
})
export type QuotaWindow = typeof QuotaWindow.Type

/** Pay-as-you-go spend beyond the plan, as the provider reports it. Read-only: notrecode never toggles it. */
export const ExtraUsage = Schema.Struct({
  enabled: Schema.Boolean,
  usedPercent: Schema.NullOr(Percent),
  used: Schema.NullOr(Schema.Number),
  monthlyLimit: Schema.NullOr(Schema.Number),
  currency: Schema.NullOr(Schema.String),
})
export type ExtraUsage = typeof ExtraUsage.Type

export const Quota = Schema.Struct({
  account: AccountId,
  /** `unreported`: the signed-in CLI has no quota read. `unknown`: the plugin could not obtain a trustworthy reading. */
  state: Schema.Literals(['known', 'unreported', 'unknown']),
  windows: Schema.Array(QuotaWindow),
  extraUsage: Schema.NullOr(ExtraUsage),
  /** The subscription plan the quota reply names (`pro`, `plus`); absent when it names none. */
  plan: Schema.optional(Schema.String),
  /** The plan is spent (or a runtime reported a quota error) and routing skips the account until `exhaustedUntil`. */
  exhausted: Schema.Boolean,
  exhaustedUntil: Schema.NullOr(Millis),
  /** Least remaining percent over the plan windows; null when no amount was read. */
  remainingPercent: Schema.NullOr(Percent),
  reason: Schema.NullOr(Schema.String),
  checkedAt: Millis,
})
export type Quota = typeof Quota.Type

export const AccountView = Schema.Struct({
  account: Account,
  /** The last status check, or null before the first one. */
  auth: Schema.NullOr(AuthStatus),
  /** The last quota read, or null before the first one. */
  quota: Schema.NullOr(Quota),
})
export type AccountView = typeof AccountView.Type

export class AccountNotFound extends Schema.TaggedError<AccountNotFound>()('AccountNotFound', {
  account: Schema.String,
  hint: Schema.String,
}) {}

export class AccountExists extends Schema.TaggedError<AccountExists>()('AccountExists', {
  account: Schema.String,
  hint: Schema.String,
}) {}

export class InvalidAccount extends Schema.TaggedError<InvalidAccount>()('InvalidAccount', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** A CLI could not be run or answered in a shape we do not know. Never carries its stdout (it may hold account details). */
export class IdentityMismatch extends Schema.TaggedError<IdentityMismatch>()('IdentityMismatch', {
  account: AccountId,
  expected: Schema.String,
  actual: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

export class AccountCliFailure extends Schema.TaggedError<AccountCliFailure>()('AccountCliFailure', {
  account: Schema.String,
  kind: AccountKind,
  message: Schema.String,
  hint: Schema.String,
  /** The CLI ran out of the probe's bound instead of answering: a reading reports `unknown` rather than failing. */
  timedOut: Schema.optionalKey(Schema.Boolean),
}) {}

export class AccountStoreFailure extends Schema.TaggedError<AccountStoreFailure>()('AccountStoreFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export const Skipped = Schema.Struct({ account: AccountId, reason: Schema.String })
export type Skipped = typeof Skipped.Type

export class NoAccountAvailable extends Schema.TaggedError<NoAccountAvailable>()('NoAccountAvailable', {
  kind: AccountKind,
  skipped: Schema.Array(Skipped),
  hint: Schema.String,
}) {}

export const AccountsError = Schema.Union([
  AccountNotFound,
  AccountExists,
  InvalidAccount,
  IdentityMismatch,
  AccountCliFailure,
  AccountStoreFailure,
  NoAccountAvailable,
])

export const AccountRef = Schema.Struct({
  account: AccountId.annotate({ description: 'The account id, as `notre accounts list` prints it.' }),
})

export const accountsList = defineOperation({
  id: 'accounts.list',
  kind: 'query',
  exposure: ['ui'],
  description: 'AI accounts (subscription CLIs and API keys), with their last known auth status and quota. Reads only stored state; no CLI runs.',
  input: Schema.Struct({ kind: Schema.optionalKey(AccountKind), host: Schema.optionalKey(AccountHost), enabled: Schema.optionalKey(Schema.Boolean) }),
  output: Schema.Array(AccountView),
  error: AccountsError,
})

export const AccountsAddInput = Schema.Struct({
  id: Schema.optionalKey(AccountId).annotate({
    description:
      'The account id to create: lower-case letters, digits, "-" and "_", as `notre accounts list` prints existing ones; omitted, it is `<kind>-<n>`.',
  }),
  kind: AccountKind,
  displayName: Schema.optionalKey(Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(120))),
  host: Schema.optionalKey(AccountHost),
  profileDir: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^\//))).annotate({
    description:
      'An existing CLI profile to adopt, as an absolute path left as is (e.g. <home>/.claude); omitted makes a private 0700 directory under the profiles root.',
  }),
  secret: Schema.optionalKey(SecretReference).annotate({
    description:
      'An API-key account: the `secret:ALIAS` of its key. A copilot account: the `secret:ALIAS` of a GitHub token its CLI starts with (COPILOT_GITHUB_TOKEN), resolved on this machine at spawn instead of a `copilot login`.',
  }),
  provider: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]*$/))),
  priority: Schema.optionalKey(Schema.Int),
  labels: Schema.optionalKey(Schema.Array(Label)),
  allowExtraUsage: Schema.optionalKey(Schema.Boolean),
  expectedIdentity: Schema.optionalKey(Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(320))).annotate({
    description:
      'The identity the account must be signed in as: an email, an organization or a provider login. A login reporting another identity fails with IdentityMismatch.',
  }),
  enabled: Schema.optionalKey(Schema.Boolean),
  idempotencyKey: idempotencyKeyField,
})
export type AccountsAddInput = typeof AccountsAddInput.Type

/** The added account, whether adding it turned the agent-runtimes plugin on, and the one command to run next. */
export const AddedAccount = Schema.Struct({
  ...Account.fields,
  runtimesEnabled: Schema.optionalKey(Schema.Boolean),
  /** From the account's live sign-in status: `notre accounts login <id>` while signed out, `notre models list` once it answers. */
  next: Schema.optionalKey(Schema.String),
})

export const accountsAdd = defineOperation({
  id: 'accounts.add',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    "Adds an AI account. Subscription kinds get an isolated CLI profile directory (mode 0700), or adopt an existing one (`profileDir`); API keys store only a secret:ALIAS reference. Turns the agent-runtimes plugin on when the account's agent is not loaded (`runtimesEnabled`). Does not sign in: `next` names accounts.login while the profile is signed out. Runs only when the user asked.",
  input: AccountsAddInput,
  output: AddedAccount,
  error: AccountsError,
  idempotencyKey: input => input.idempotencyKey,
})

export const LoginInstructions = Schema.Struct({
  account: AccountId,
  host: AccountHost,
  /** The official CLI command, argv form. Empty for API keys. */
  command: Schema.Array(Schema.String),
  /** Variables that select this account's profile. Paths only, never credentials. */
  environment: Schema.Record(Schema.String, Schema.String),
  /** One copyable shell line (`CLAUDE_CONFIG_DIR='…' claude auth login`). */
  shell: Schema.String,
  /** What to do, in words. */
  instructions: Schema.String,
  /** Set when `interactive` ran the CLI: the status checked right after it exited. */
  status: Schema.NullOr(AuthStatus),
})
export type LoginInstructions = typeof LoginInstructions.Type

export const accountsLogin = defineOperation({
  id: 'accounts.login',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    "Signs an account in through its provider's official CLI, inside the account's own profile. `instructions` (default) returns the command and environment to run; `interactive` runs it attached to this process's terminal and then checks the status. notrecode never sees or stores the resulting tokens. Runs only when the user asked.",
  input: Schema.Struct({ account: AccountId, mode: Schema.optionalKey(Schema.Literals(['instructions', 'interactive'])) }),
  output: LoginInstructions,
  error: AccountsError,
})

export const accountsStatus = defineOperation({
  id: 'accounts.status',
  kind: 'query',
  exposure: ['ui'],
  description:
    "Checks whether an account is signed in by asking its official CLI (`claude auth status`, `codex login status`, `opencode auth list`), or whether an API key's secret resolves. Bounded: a CLI that does not answer within the plugin's probeTimeoutMs (default 5 s) answers `unknown` with the command to run by hand. Records the result. Never reads token files.",
  input: AccountRef,
  output: AuthStatus,
  error: AccountsError,
})

/** One model an account may run, as its official CLI spells it (`opencode-go/kimi-k2-0905`, `opencode/deepseek-v4.1-flash-free`). */
export const AccountModel = Schema.Struct({
  id: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(160)),
  /** The agent the identifier runs on, from the account's own kind, so a picker groups rows per CLI. */
  agent: Schema.Literals(['opencode', 'codex', 'claude-code']),
})
export type AccountModel = typeof AccountModel.Type

export const accountsModels = defineOperation({
  id: 'accounts.models',
  kind: 'query',
  exposure: ['ui'],
  description:
    "The models one enabled account may run: Claude Code and Codex use the model picker's catalogue for this account. OpenCode runs `models --standalone` inside that account's own profile for its Go and free identifiers. Only a person at this machine or a caller granted accounts.models may ask.",
  input: AccountRef,
  output: Schema.Array(AccountModel),
  error: AccountsError,
})

export const accountsQuota = defineOperation({
  id: 'accounts.quota',
  kind: 'query',
  exposure: ['ui'],
  description:
    'Reads and records usage windows through the official CLI where available. A signed-in Vibe CLI profile reports unreported quota; a read that fails or times out stays unknown. For a Mistral API-key account, reads API credit and Vibe & Studio from Mistral billing. Spends no tokens.',
  input: AccountRef,
  output: Quota,
  error: AccountsError,
})

export const accountsEnable = defineOperation({
  id: 'accounts.enable',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Lets routing use an account again. Does not sign in or start work. `verify: true` first checks the sign-in the way accounts.status does and refuses, with the next step, unless the account is signed in: the add-account flow adds a disabled account, then enables it only once verified. Runs only when the user asked.',
  input: Schema.Struct({
    ...AccountRef.fields,
    verify: Schema.optionalKey(Schema.Boolean).annotate({ description: 'Check the sign-in first and enable only an authenticated account.' }),
  }),
  output: Account,
  error: AccountsError,
})

export const accountsDisable = defineOperation({
  id: 'accounts.disable',
  kind: 'mutation',
  exposure: ['admin'],
  description: 'Stops routing to an account; its profile, login and quota history stay. Reverse with accounts.enable. Runs only when the user asked.',
  input: AccountRef,
  output: Account,
  error: AccountsError,
})

export const accountsRemove = defineOperation({
  id: 'accounts.remove',
  kind: 'mutation',
  description:
    'Forgets an account. Destructive: requires confirm: true. `deleteProfile: true` also deletes a profile directory notrecode created (never an adopted one), which signs that CLI profile out for good. Runs only when the user asked.',
  input: Schema.Struct({ account: AccountId, confirm: Schema.Literal(true), deleteProfile: Schema.optionalKey(Schema.Boolean) }),
  output: Schema.Struct({ account: AccountId, profileDeleted: Schema.Boolean }),
  error: AccountsError,
})

export const Refusal = Schema.Literals(['quota', 'auth'])

export const accountsMarkRefused = defineOperation({
  id: 'accounts.markRefused',
  kind: 'mutation',
  description:
    'Records that a provider refused an account, so routing skips it. `quota`: until `until` (default: the reset of its fullest plan window, else the configured cool-down). `auth`: until a status check (accounts.status) sees it signed in. Runs only when a runtime reports a refusal or the user asked.',
  input: Schema.Struct({
    account: AccountId,
    refusal: Refusal,
    message: Schema.String.check(Schema.isMaxLength(500)),
    until: Schema.optionalKey(Millis),
  }),
  output: AccountView,
  error: AccountsError,
})

/**
 * A window as a CLI names it on its turn stream (`five_hour`, `seven_day`, …): percent used when it said, the reset, and
 * whether it still admits work. The same shape as agent-runtimes' `ExternalRateLimitWindow`, so contracts stay importable
 * without the runtime.
 */
export const ObservedWindow = Schema.Struct({
  id: Schema.String,
  usedPercent: Schema.NullOr(Percent),
  resetsAt: Schema.NullOr(Millis),
  status: Schema.Literals(['allowed', 'warning', 'rejected']),
})
export type ObservedWindow = typeof ObservedWindow.Type

export const accountsObserveRateLimits = defineOperation({
  id: 'accounts.observeRateLimits',
  kind: 'mutation',
  description:
    "Records rate-limit windows an account's CLI reported on its own during a turn (Claude Code's rate_limit_event) as a fresh quota reading: merged into the last one, a rejected plan window exhausts the account until its reset, an admitted turn lifts a runtime exhaustion. Starts no process, spends no tokens. Runs only when a runtime reports a reading or the user asked.",
  input: Schema.Struct({ account: AccountId, windows: Schema.Array(ObservedWindow) }),
  output: Quota,
  error: AccountsError,
})

export const accountsRefresh = defineOperation({
  id: 'accounts.refresh',
  kind: 'query',
  exposure: ['ui'],
  description:
    'Re-reads auth status and quota through the official CLIs for enabled accounts whose reading is stale (older than the TTL, or a plan window has reset since), concurrently and at most one read per account at a time; fresh and exhausted ones run nothing. Spends no tokens. Returns the accounts with their readings.',
  input: Schema.Struct({ kind: Schema.optionalKey(AccountKind), host: Schema.optionalKey(AccountHost) }),
  output: Schema.Array(AccountView),
  error: AccountsError,
})

export const Candidate = Schema.Struct({
  account: Account,
  remainingPercent: Schema.NullOr(Percent),
  lastUsedAt: Schema.NullOr(Millis),
})
export type Candidate = typeof Candidate.Type

export const RankInput = Schema.Struct({
  strategy: Schema.String,
  kind: AccountKind,
  thread: Schema.NullOr(Schema.String),
  candidates: Schema.Array(Candidate),
})

export const accountsRank = defineOperation({
  id: 'accounts.rank',
  kind: 'query',
  description:
    'Orders usable accounts for one strategy (matched by name): priority, most-remaining, round-robin, sticky. Plugins add strategies with an impl matched on their name.',
  input: RankInput,
  output: Schema.Array(AccountId),
  error: AccountStoreFailure,
  matchKey: input => input.strategy,
})

export const SelectInput = Schema.Struct({
  kind: AccountKind,
  /** API keys: the models provider prefix. */
  provider: Schema.optionalKey(Schema.String),
  /** The `<provider>/<model>` id the call is for: an account whose `models` allow-list omits it is skipped. */
  model: Schema.optionalKey(Schema.String),
  /** Defaults to `local`: CLIs that run in this process need a local profile. */
  host: Schema.optionalKey(AccountHost),
  /** Sticky routing and round-robin bookkeeping are per thread. */
  thread: Schema.optionalKey(Schema.String),
  /** Defaults to the plugin's `strategy` option. */
  strategy: Schema.optionalKey(Schema.String),
  /** Accounts that already failed this request. */
  exclude: Schema.optionalKey(Schema.Array(AccountId)),
  /** Only accounts carrying every label. */
  labels: Schema.optionalKey(Schema.Array(Label)),
})
export type SelectInput = typeof SelectInput.Type

export const Selection = Schema.Struct({
  account: Account,
  strategy: Schema.String,
  /** The other usable accounts, in order: what a quota fallback tries next. */
  alternatives: Schema.Array(AccountId),
  skipped: Schema.Array(Skipped),
})
export type Selection = typeof Selection.Type

export const accountsSelect = defineOperation({
  id: 'accounts.select',
  kind: 'query',
  description:
    'Picks the account a turn or model call runs as: skips disabled, signed-out and exhausted accounts, then orders the rest with a strategy. Uses recorded status and quota; with probeOnSelect (default), stale readings are re-read through the CLIs first, waiting at most the configured deadline before falling back to the recorded ones.',
  input: SelectInput,
  output: Selection,
  error: AccountsError,
})

export const DetectedLogin = Schema.Struct({
  kind: Schema.Literals(['claude', 'codex', 'opencode', 'copilot', 'vibe']),
  /** The CLI's default profile directory (or what was found instead of it). */
  profileDir: Schema.String,
  /** False when what was found cannot back an account (the `gh copilot` extension). */
  adoptable: Schema.Boolean,
  /** The account already using this profile, or null. */
  account: Schema.NullOr(AccountId),
  hint: Schema.String,
})
export type DetectedLogin = typeof DetectedLogin.Type

export const Detection = Schema.Struct({
  logins: Schema.Array(DetectedLogin),
  /** Adoptable logins no account uses yet. */
  pending: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** Logins an account already uses. */
  adopted: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** No login is waiting to be adopted. */
  settled: Schema.Boolean,
})

export const accountsDetect = defineOperation({
  id: 'accounts.detect',
  kind: 'query',
  exposure: ['default'],
  description:
    "The official CLI logins already on this machine (Claude Code's ~/.claude, Codex's ~/.codex, OpenCode's data directory, the Copilot CLI's ~/.copilot, Mistral Vibe's ~/.vibe) and whether an account uses each. Checks unclaimed profiles through the CLI's status command when available; never reads tokens.",
  input: Schema.Struct({}),
  output: Detection,
  error: AccountsError,
})

export const accountsAdopt = defineOperation({
  id: 'accounts.adopt',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    "Adds an account for each detected CLI login no account uses yet (all, or `kinds`), on the CLI's own default profile: notrecode runs the official CLI as it already is, never copies or reads its tokens, and never deletes that profile. Turns the agent-runtimes plugin on when an adopted login's agent is not loaded (`runtimesEnabled`). Remove one with accounts.remove. Runs only when the user asked.",
  input: Schema.Struct({ kinds: Schema.optionalKey(Schema.Array(Schema.Literals(['claude', 'codex', 'opencode', 'copilot', 'vibe']))) }),
  output: Schema.Struct({
    adopted: Schema.Array(Account),
    skipped: Schema.Array(Schema.Struct({ profileDir: Schema.String, reason: Schema.String })),
    /** True when this call turned the agent-runtimes plugin on, so the adopted logins run turns as their CLIs' agents. */
    runtimesEnabled: Schema.Boolean,
  }),
  error: AccountsError,
})

/** Ids that share one CLI home on one host: `kept` is the oldest, `folded` the ids that become its aliases. */
export const SharedHome = Schema.Struct({
  host: Schema.String,
  profileDir: Schema.String,
  kept: AccountId,
  folded: Schema.Array(AccountId),
})

export const accountsMergeHomes = defineOperation({
  id: 'accounts.mergeHomes',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    "Folds the account ids that share one CLI home into one account, since a CLI home is one login. Lists the ids sharing a home (from before accounts.add refused a second id on a home). Without `apply: true` it changes nothing. With it, each group keeps its oldest id, which takes the others' thread pins, usage and every stored reference (runs, threads, config files); a folded id stays an alias of the kept one. Runs only when the user asked.",
  input: Schema.Struct({
    apply: Schema.optionalKey(Schema.Literal(true)).annotate({ description: 'Fold each group into its oldest id; without it, only the preview.' }),
  }),
  output: Schema.Struct({
    applied: Schema.Boolean,
    groups: Schema.Array(SharedHome),
    /** Config and profile files the fold rewrote. */
    files: Schema.Int,
  }),
  error: AccountsError,
})

/** One account a user profile declares, by reference only: an official CLI login, or a `secret:ALIAS` API key. */
export const DeclaredAccount = Schema.Struct({
  /** `claude`, `codex`, `opencode`, `copilot` (an official CLI) or `api` (an API key). */
  provider: Schema.String,
  /** The account id the declaration asks for. Kept as a plain string: a bad id is reported, not rejected at the boundary. */
  name: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(120)),
  /** The identity the account must be signed in as, carried onto the created account. */
  expectedIdentity: Schema.optionalKey(Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(320))),
  secret: Schema.optionalKey(SecretReference),
  note: Schema.optionalKey(Schema.String),
})
export type DeclaredAccount = typeof DeclaredAccount.Type

/** A declaration ai-accounts cannot turn into an account itself, with the exact command that does. */
export const ManualAccount = Schema.Struct({
  account: Schema.String,
  command: Schema.String,
  reason: Schema.String,
})
export type ManualAccount = typeof ManualAccount.Type

export const DeclareResult = Schema.Struct({
  /** Accounts this call created (or adopted), already in accounts.list. */
  created: Schema.Array(Account),
  /** Declarations the store already had. */
  present: Schema.Array(Schema.String),
  /** Declarations that need a person: an API key's models provider cannot be read from a profile, a bad id, an unknown provider. */
  manual: Schema.Array(ManualAccount),
})
export type DeclareResult = typeof DeclareResult.Type

export const accountsDeclare = defineOperation({
  id: 'accounts.declare',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    "Creates the accounts the active user profile declares, with the ids it names: a declaration matching an unused official CLI login adopts it on the CLI's own profile, and one with none gets its own profile directory (0700) to sign in to. Never reads a token. `declarations` defaults to the active profile's `accounts` block. Runs only when the user asked.",
  input: Schema.Struct({ declarations: Schema.optionalKey(Schema.Array(DeclaredAccount)) }),
  output: DeclareResult,
  error: AccountsError,
})

/**
 * Which threads each account is working for right now (DSH's "N threads working"): the thread runs still going, each
 * under the account the thread was last routed to (`accounts.select` records it per thread and kind). An account with
 * none is left out.
 */
export const accountsWorking = defineOperation({
  id: 'accounts.working',
  kind: 'query',
  exposure: ['ui'],
  description:
    'The threads each account works for now: every thread with a run still going (queued, running, waiting or parked), under the account its last turn was routed to. Read-only; spends nothing.',
  input: Schema.Struct({}),
  output: Schema.Array(Schema.Struct({ account: AccountId, threads: Schema.Array(Schema.String) })),
  error: AccountsError,
})

/** The accounts a thread's turns were last routed to, one per kind (DSH's \"In use by this thread\"). */
export const accountsThread = defineOperation({
  id: 'accounts.thread',
  kind: 'query',
  exposure: ['ui'],
  description: 'The account each kind of turn on `thread` was last routed to (accounts.select with that thread). Read-only; spends nothing.',
  input: Schema.Struct({ thread: Schema.String.annotate({ description: 'Thread id whose last routed account is read.' }) }),
  output: Schema.Struct({ accounts: Schema.Array(Schema.Struct({ kind: AccountKind, account: AccountId, pinned: Schema.Boolean })) }),
  error: AccountsError,
})

/**
 * DSH's "Use this account for this thread": the account's kind of turns on `thread` run as it under every routing
 * strategy while it is enabled, signed in and unspent (another account stands in meanwhile, and the choice holds).
 * `release` gives the choice back to routing.
 */
export const accountsUseForThread = defineOperation({
  id: 'accounts.useForThread',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Makes `account` the one its kind of turns on `thread` run as, under every routing strategy while it is usable; `release: true` with the same account lets routing choose again. Runs only when the user asked.',
  input: Schema.Struct({
    thread: Schema.String.annotate({ description: 'Thread id the account is pinned on.' }),
    account: AccountId,
    release: Schema.optionalKey(Schema.Boolean).annotate({ description: '`true` gives the choice back to routing.' }),
  }),
  output: Schema.Struct({ thread: Schema.String, kind: AccountKind, account: AccountId, pinned: Schema.Boolean }),
  error: AccountsError,
})

/** One write to the accounts store: what changed, on which account. */
export const AccountChange = Schema.Struct({
  account: Schema.String,
  change: Schema.Literals(['added', 'updated', 'removed', 'state']),
})
export type AccountChange = typeof AccountChange.Type

export const accountsWatch = defineOperation({
  id: 'accounts.watch',
  kind: 'subscription',
  exposure: ['ui'],
  description:
    'Every write to the stored accounts, as it is written (added, renamed, enabled or disabled, reordered, removed, a new auth or quota reading): what a live view follows to read `accounts.list` again. Read-only.',
  input: Schema.Struct({}),
  output: AccountChange,
})

export const accountsOperations = [
  accountsList,
  accountsWatch,
  accountsWorking,
  accountsThread,
  accountsUseForThread,
  accountsDeclare,
  accountsDetect,
  accountsAdopt,
  accountsMergeHomes,
  accountsAdd,
  accountsLogin,
  accountsStatus,
  accountsModels,
  accountsQuota,
  accountsEnable,
  accountsDisable,
  accountsRemove,
  accountsMarkRefused,
  accountsObserveRateLimits,
  accountsRefresh,
  accountsRank,
  accountsSelect,
] as const
