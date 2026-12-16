import { Schema } from 'effect'
import type { Account } from './contracts.ts'

/**
 * The credential policy for provisioning: which kinds of credential may travel from this installation to another
 * enrolled machine, per provider, and how. It is data with a Schema, and it denies by default: a provider or a kind no
 * row names may not be sent at all, so a new CLI or models provider is refused until someone writes the row and says why.
 *
 * `copy` moves an explicit API key or an owner-specific per-device token. `relay` sends no credential: the target
 * signs in independently through the provider's CLI. Rotating login state must not be shared between machines.
 */

/** What a machine could hold: a pasted API key, a minted token, or a CLI's own OAuth login. */
const credentialKinds = ['api-key', 'cli-oauth-login', 'cli-long-lived-token'] as const
export const CredentialKind = Schema.Literals(credentialKinds)
export type CredentialKind = typeof CredentialKind.Type

/** How a credential may reach another machine. Absent from the policy means neither. */
const credentialTransfers = ['copy', 'relay'] as const
export const CredentialTransfer = Schema.Literals(credentialTransfers).annotate({
  description: '`copy` moves the credential itself; `relay` makes the target sign in with its own CLI. Both are named, never defaulted.',
})
export type CredentialTransfer = typeof CredentialTransfer.Type

/** `refuse` is the decision for a pair the policy does not name: deny by default, never a fallback to `copy`. */
const CredentialDecision = Schema.Literals([...credentialTransfers, 'refuse'])
type CredentialDecision = typeof CredentialDecision.Type

/** One row of the policy: this provider's credential of this kind may travel this one way, for this reason. */
const ProvisionPolicyRow = Schema.Struct({
  /** A lowercase provider id: a subscription CLI's account kind (`claude`, `codex`, `vibe`, …) or a `models` prefix (`anthropic`, `deepseek`, …). */
  provider: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,63}$/)),
  credentialKind: CredentialKind,
  transfer: CredentialTransfer,
  /** Why, in the user's words: the receipt records it and a refusal repeats it. */
  note: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(240)),
})
type ProvisionPolicyRow = typeof ProvisionPolicyRow.Type

export const ProvisionPolicy = Schema.Array(ProvisionPolicyRow)
export type ProvisionPolicy = typeof ProvisionPolicy.Type

/**
 * The policy this build ships. Explicit API keys and named owner-specific per-device tokens may be copied. CLI
 * logins are relayed so each machine signs in independently and does not share rotating refresh state.
 */
export const provisionPolicy: ProvisionPolicy = Schema.decodeUnknownSync(ProvisionPolicy)([
  {
    provider: 'anthropic',
    credentialKind: 'api-key',
    transfer: 'copy',
    note: 'an Anthropic API key the person pasted is theirs to copy to another machine of theirs',
  },
  {
    provider: 'openai',
    credentialKind: 'api-key',
    transfer: 'copy',
    note: 'an OpenAI API key the person pasted is theirs to copy to another machine of theirs',
  },
  {
    provider: 'deepseek',
    credentialKind: 'api-key',
    transfer: 'copy',
    note: 'a DeepSeek API key the person pasted is theirs to copy to another machine of theirs',
  },
  {
    provider: 'openrouter',
    credentialKind: 'api-key',
    transfer: 'copy',
    note: 'an OpenRouter API key the person pasted is theirs to copy to another machine of theirs',
  },
  {
    provider: 'opencode-go',
    credentialKind: 'api-key',
    transfer: 'copy',
    note: 'an OpenCode Go API key the person pasted is theirs to copy to another machine of theirs',
  },
  {
    provider: 'opencode-zen',
    credentialKind: 'api-key',
    transfer: 'copy',
    note: 'an OpenCode Zen API key the person pasted is theirs to copy to another machine of theirs',
  },
  {
    provider: 'mistral',
    credentialKind: 'api-key',
    transfer: 'copy',
    note: 'an explicit Mistral API key the person pasted may be copied to another machine of theirs',
  },
  {
    provider: 'claude',
    credentialKind: 'cli-long-lived-token',
    transfer: 'copy',
    note: 'an owner-specific Claude token minted for one device may be copied to that device',
  },
  {
    provider: 'copilot',
    credentialKind: 'cli-long-lived-token',
    transfer: 'copy',
    note: 'an owner-specific Copilot token minted for one device may be copied to that device',
  },
  {
    provider: 'claude',
    credentialKind: 'cli-oauth-login',
    transfer: 'relay',
    note: "Claude Code's login is used through the official CLI only; it may rotate, so the target signs in independently",
  },
  {
    provider: 'codex',
    credentialKind: 'cli-oauth-login',
    transfer: 'relay',
    note: "Codex's login is used through the official CLI only; it may rotate, so the target signs in independently",
  },
  {
    provider: 'opencode',
    credentialKind: 'cli-oauth-login',
    transfer: 'relay',
    note: "OpenCode's login is used through the official CLI only; it may rotate, so the target signs in independently",
  },
  {
    provider: 'copilot',
    credentialKind: 'cli-oauth-login',
    transfer: 'relay',
    note: "Copilot's login is used through the official CLI only; it may rotate, so the target signs in independently",
  },
  {
    provider: 'vibe',
    credentialKind: 'cli-oauth-login',
    transfer: 'relay',
    note: "Mistral Vibe's login is used through the official CLI only; it may rotate, so the target signs in independently",
  },
])

/** Which credential an account holds, and the provider a policy row names it by. */
export const credentialOf = (account: Account): { readonly provider: string; readonly credentialKind: CredentialKind } =>
  account.kind === 'api' ? { provider: account.provider ?? 'api', credentialKind: 'api-key' } : { provider: account.kind, credentialKind: 'cli-oauth-login' }

/** The policy's decision for one pair: what may happen to that credential, and why in the user's words. */
export interface ProvisionRule {
  readonly decision: CredentialDecision
  readonly note: string
}

/** The policy's decision for one pair: the row that allows it, or `refuse` because nothing does. */
export const provisionRule = (policy: ProvisionPolicy, provider: string, credentialKind: CredentialKind): ProvisionRule => {
  const row = policy.find(each => each.provider === provider && each.credentialKind === credentialKind)
  if (row !== undefined) return { decision: row.transfer, note: row.note }
  return {
    decision: 'refuse',
    note: `the credential policy names no ${credentialKind} for ${provider}, so it may not be sent to another machine`,
  }
}
