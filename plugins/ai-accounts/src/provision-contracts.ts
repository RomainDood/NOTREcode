import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { AccountId } from './contracts.ts'
import { CredentialKind, CredentialTransfer } from './provision-policy.ts'

/**
 * Provisioning: putting one AI account onto another machine this installation has enrolled, end to end encrypted, with
 * one owner approval, and recorded so the owner can see and revoke it. This file is the contract; the credential policy
 * (`provision-policy.ts`) decides what may travel and how, and nothing here ever carries a credential: a receipt names
 * an account, a target, a destination alias and a state, never a key, a token or a secret value.
 *
 * The lifecycle is `proposed → approved → sent → received`, with `revoked` and `expired` from any state that has not
 * delivered yet. One approval binds the plan's digest, so what the owner read is what is sent.
 */

const Millis = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** `prv_` and 16 characters of Crockford base32, like a drop id: short enough to read out, never a credential. */
const ProvisionReceiptId = Schema.String.check(Schema.isPattern(/^prv_[0-9a-hjkmnp-tv-z]{16}$/)).annotate({
  description: 'The provisioning receipt id (`prv_…`), as accounts.provision.plan prints it.',
})
type ProvisionReceiptId = typeof ProvisionReceiptId.Type

/** A secret alias on the target machine (`secret:ALIAS` without the scheme). */
const SecretAlias = Schema.String.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/))
type SecretAlias = typeof SecretAlias.Type

/** The enrolled machine a credential goes to: one this installation paired, named by the id `devices.list` prints. */
const ProvisionTarget = Schema.Struct({
  kind: Schema.Literal('device').annotate({ description: 'The kind of target; `device` is the only kind today.' }),
  deviceId: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(200)).annotate({
    description: 'The enrolled device id, as `notre devices list` prints it.',
  }),
})
type ProvisionTarget = typeof ProvisionTarget.Type

/**
 * Where the credential lands on the target. A copy lands in the target's secret store under an alias, so its CLI reads
 * `secret:ALIAS` and the value never sits in a file we wrote. A relay lands nowhere: the target's own CLI writes its
 * own login, which notrecode never reads or moves.
 */
export const ProvisionDestination = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('secret-store'), alias: SecretAlias }),
  Schema.Struct({ kind: Schema.Literal('cli-login') }),
])
export type ProvisionDestination = typeof ProvisionDestination.Type

/**
 * The sealed envelope one delivery carries: the same HPKE-shaped base mode drop uses (an ephemeral X25519 key per
 * envelope, HKDF-SHA-256 over the shared secret, AES-256-GCM), with a header of its own as additional data, so an
 * envelope cannot be moved to another receipt, machine, alias or lifetime. It holds no field a person or a log can read.
 */
export const SealedProvision = Schema.Struct({
  v: Schema.Literal(1),
  /** base64url canonical JSON of `ProvisionEnvelopeHeader`: the additional data the ciphertext is bound to. */
  header: Schema.String,
  ephemeral: Schema.String,
  salt: Schema.String,
  nonce: Schema.String,
  ciphertext: Schema.String,
})
export type SealedProvision = typeof SealedProvision.Type

/**
 * What a sealed envelope is bound to, in a fixed field order: the receipt, the account and provider, how it travels,
 * the machine, the alias it lands under, the approval digest and the lifetime. The receiving machine reads it back out of
 * the envelope to record what arrived; every field is authenticated by the AEAD.
 */
export const ProvisionEnvelopeHeader = Schema.Struct({
  v: Schema.Literal(1),
  receipt: ProvisionReceiptId,
  account: Schema.String,
  provider: Schema.String,
  credentialKind: CredentialKind,
  transfer: CredentialTransfer,
  target: ProvisionTarget,
  alias: SecretAlias,
  digest: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
  expiresAt: Millis,
})
export type ProvisionEnvelopeHeader = typeof ProvisionEnvelopeHeader.Type

/**
 * One delivery: the envelope sealed to the receiving machine's key, named by the receipt it belongs to. This is what a
 * transport carries and what `accounts.provision.receive` opens on the other side; it never names a credential value.
 */
export const ProvisionDelivery = Schema.Struct({
  receipt: ProvisionReceiptId,
  sealed: SealedProvision,
})
export type ProvisionDelivery = typeof ProvisionDelivery.Type

const provisionStates = ['proposed', 'approved', 'sent', 'received', 'revoked', 'expired'] as const
export const ProvisionState = Schema.Literals(provisionStates)
export type ProvisionState = typeof ProvisionState.Type

/** One provisioning act, from the plan that proposed it to the state it is in. Never a credential. */
export const ProvisionReceipt = Schema.Struct({
  receipt: ProvisionReceiptId,
  account: AccountId,
  /** The policy row's provider (`mistral`, `claude`, …) that decided this transfer. */
  provider: Schema.String,
  credentialKind: CredentialKind,
  transfer: CredentialTransfer,
  target: ProvisionTarget,
  /** The device's name, for a person reading the receipt; never an address or a token. */
  targetLabel: Schema.String,
  destination: ProvisionDestination,
  state: ProvisionState,
  /** SHA-256 of the plan's canonical fields: an approval names it, so an approved plan cannot change under the owner. */
  digest: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
  /** The policy row's reason, in the owner's words. */
  note: Schema.String,
  createdAt: Millis,
  expiresAt: Millis,
  approvedAt: Schema.NullOr(Millis),
  /** The participant who approved it; `null` until then. */
  approvedBy: Schema.NullOr(Schema.String),
  sentAt: Schema.NullOr(Millis),
  receivedAt: Schema.NullOr(Millis),
  revokedAt: Schema.NullOr(Millis),
  revokedReason: Schema.NullOr(Schema.String),
})
export type ProvisionReceipt = typeof ProvisionReceipt.Type

/**
 * Why a provisioning step was refused. Every reason is a decision, never an accident: `policy` (the credential policy
 * forbids it), `destination` (a copy must name a secret-store alias, a relay must not), `not-enrolled` (the target is
 * not a confirmed device of this installation), `not-approved` (no approval, or the approval names another plan),
 * `not-owner`, `agent-refused`, `not-local` (the credential lives on a worker, not here), `no-secret`, `unknown-account`,
 * `unknown-receipt`, `already-delivered` (a received credential cannot be recalled), `expired`, `transport` (no delivery
 * path is loaded, so nothing left the machine), `invalid` (an envelope that does not open here) and `storage`.
 */
const provisionFailureReasons = [
  'policy',
  'destination',
  'not-enrolled',
  'not-approved',
  'not-owner',
  'agent-refused',
  'not-local',
  'no-secret',
  'unknown-account',
  'unknown-receipt',
  'already-delivered',
  'expired',
  'transport',
  'invalid',
  'storage',
] as const
const ProvisionFailureReason = Schema.Literals(provisionFailureReasons)
type ProvisionFailureReason = typeof ProvisionFailureReason.Type

export class ProvisionFailure extends Schema.TaggedError<ProvisionFailure>()('ProvisionFailure', {
  reason: ProvisionFailureReason,
  message: Schema.String,
  hint: Schema.String,
}) {}

/** The plan's own lifetime: long enough to switch to the other screen and approve it, never a day. */
export const defaultProvisionTtlSeconds = 900
export const minProvisionTtlSeconds = 60
export const maxProvisionTtlSeconds = 3_600

export const accountsProvisionPlan = defineOperation({
  id: 'accounts.provision.plan',
  kind: 'mutation',
  description:
    'Plans putting one AI account on another enrolled machine: which credential travels, how the credential policy allows it (a pasted API key is copied into the target secret store; a subscription CLI login is never copied, the target signs in again), where it lands, and for how long the plan waits. Nothing leaves this machine; `accounts.provision.approve` is the one approval. Runs only when the user asked.',
  input: Schema.Struct({
    account: AccountId,
    /** `copy` moves the credential itself, `relay` makes the target sign in with its own CLI. Both are named, never defaulted. */
    transfer: CredentialTransfer,
    target: ProvisionTarget,
    destination: ProvisionDestination,
    /** Defaults to 900; clamped to 60 – 3600. */
    ttlSeconds: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: minProvisionTtlSeconds, maximum: maxProvisionTtlSeconds }))),
  }),
  output: ProvisionReceipt,
  error: ProvisionFailure,
})
export type ProvisionPlanInput = typeof accountsProvisionPlan.input.Type

export const accountsProvisionApprove = defineOperation({
  id: 'accounts.provision.approve',
  kind: 'mutation',
  description:
    "The installation owner's one approval of a provisioning plan, bound to the digest the plan answered: a plan whose account, target, destination or lifetime changed is not what the owner read and is refused. An agent, and a paired device calling with its own grant, are refused. Runs only when the user asked.",
  input: Schema.Struct({
    receipt: ProvisionReceiptId,
    digest: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)).annotate({
      description: 'The plan’s SHA-256 digest, as accounts.provision.plan answered it.',
    }),
  }),
  output: ProvisionReceipt,
  error: ProvisionFailure,
})

export const accountsProvisionSend = defineOperation({
  id: 'accounts.provision.send',
  kind: 'mutation',
  description:
    'Releases one approved provisioning for delivery to its target, re-checking the credential policy, the approval and the target’s enrollment first. Without a provisioning transport loaded it refuses `transport` and nothing leaves this machine; the approval stays valid until the plan expires. Runs only when the user asked.',
  input: Schema.Struct({ receipt: ProvisionReceiptId }),
  output: ProvisionReceipt,
  error: ProvisionFailure,
})

export const accountsProvisionReceive = defineOperation({
  id: 'accounts.provision.receive',
  kind: 'mutation',
  description:
    "The target machine's side of a provisioning: opens the sealed delivery a transport carried here, writes the credential to this machine's secret store under the alias the plan named, records the arrival and answers only the receipt — never a secret value. A delivery that was sealed for another machine, or that is past its lifetime, is refused and nothing is written. Called by a provisioning transport (`ProvisionTransport`) on the machine the delivery is for, so it runs only when the user started that provisioning.",
  input: Schema.Struct({
    receipt: ProvisionReceiptId,
    /** The envelope the transport carried: absent, nothing has arrived on this machine yet. */
    delivery: Schema.optionalKey(ProvisionDelivery),
  }),
  output: ProvisionReceipt,
  error: ProvisionFailure,
})

export const accountsProvisionRevoke = defineOperation({
  id: 'accounts.provision.revoke',
  kind: 'mutation',
  description:
    'Withdraws a provisioning. A planned or approved one never leaves this machine; a sent one is dropped and its approval stops counting. Destructive: requires confirm: true. A credential already received somewhere cannot be recalled — remove it on that machine instead. Runs only when the user asked.',
  input: Schema.Struct({
    receipt: ProvisionReceiptId,
    confirm: Schema.Literal(true),
    reason: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))).annotate({ description: 'Why it is withdrawn, shown in the receipt.' }),
  }),
  output: ProvisionReceipt,
  error: ProvisionFailure,
})

/** What the owner sees: every provisioning act with its state, newest first. Never a credential or a secret value. */
const ProvisionReceipts = Schema.Struct({ receipts: Schema.Array(ProvisionReceipt) })
type ProvisionReceipts = typeof ProvisionReceipts.Type

export const accountsProvisionList = defineOperation({
  id: 'accounts.provision.list',
  kind: 'query',
  description:
    'The provisioning receipts: which account was planned for which machine, how it would travel, where it would land, what state it reached and who approved it. Owner only — a receipt names accounts and machines. Never a credential or a secret value.',
  input: Schema.Struct({
    state: Schema.optionalKey(ProvisionState).annotate({ description: 'Only receipts in this state.' }),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))).annotate({ description: 'How many receipts; default 20.' }),
  }),
  output: ProvisionReceipts,
  error: ProvisionFailure,
})

export const provisionOperations = [
  accountsProvisionPlan,
  accountsProvisionApprove,
  accountsProvisionSend,
  accountsProvisionReceive,
  accountsProvisionRevoke,
  accountsProvisionList,
] as const
