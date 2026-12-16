import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { Account, AccountId, AccountKind, AccountRef, AccountsError, AccountView, Count, Millis } from './contracts.ts'

/**
 * The AI accounts panel's operations: renaming and ordering an account, its model curation, and the accounts routing
 * skips with their way out. Kept out of `contracts.ts`, which the status bar loads at boot, so the page pays for them
 * only when the panel opens.
 */

export const accountsUpdate = defineOperation({
  id: 'accounts.update',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    "Renames an account (`displayName`), changes whether routing may bill the provider's extra usage once its plan is spent (`allowExtraUsage`), or limits an API-key account to named models (`models`). Reverse by calling it again with the old value. Runs only when the user asked.",
  input: Schema.Struct({
    account: AccountId.annotate({ description: 'The account id, as `notre accounts list` prints it.' }),
    displayName: Schema.optionalKey(Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(120))).annotate({
      description: 'The name the account shows under.',
    }),
    allowExtraUsage: Schema.optionalKey(Schema.Boolean).annotate({
      description: "Let routing bill the provider's extra usage once the plan is spent.",
    }),
    models: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))).annotate({
      description: 'Only these `<provider>/<model>` ids; null allows every model again.',
    }),
  }),
  output: Account,
  error: AccountsError,
})

export const accountsMove = defineOperation({
  id: 'accounts.move',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Moves an account one place earlier or later among the accounts of its kind: the order routing tries them in under the priority strategy and the order the accounts panel lists them in. Reverse with the other direction. Runs only when the user asked.',
  input: Schema.Struct({
    account: AccountId,
    direction: Schema.Literals(['earlier', 'later']).annotate({ description: 'Move the account one place earlier or later among its kind.' }),
  }),
  output: Schema.Array(Account),
  error: AccountsError,
})

/** A context window choice in tokens. */
const Tokens = Schema.Int.check(Schema.isGreaterThan(0))

/** One model of an account as the AI accounts panel and a model picker draw it: the account's own settings over the catalog's. */
export const AccountModelRow = Schema.Struct({
  /** As the account's CLI or provider names it (`gpt-6-luna`, `deepseek/deepseek-chat`). */
  id: Schema.String,
  /** The reasoning efforts this account's runtime takes for the model; empty: the model takes none. */
  efforts: Schema.Array(Schema.String),
  /** This account's own effort for the model; null: Auto (the account default, else the provider's). */
  effort: Schema.NullOr(Schema.String),
  /** What Auto means here: the account's default effort when the model takes it, else null (the provider decides). */
  autoEffort: Schema.NullOr(Schema.String),
  /** The catalog's context window, when the model catalog knows it. */
  contextWindow: Schema.NullOr(Tokens),
  /** Smaller windows this account may cap the model to. */
  contextWindowChoices: Schema.Array(Tokens),
  /** This account's own cap; null: the catalog's window. */
  contextWindowOverride: Schema.NullOr(Tokens),
  /** Offered in the model picker for this account. */
  shown: Schema.Boolean,
  favorite: Schema.Boolean,
  /** Added by hand (`addModel`), not returned by the catalog. */
  custom: Schema.Boolean,
  /** Something about the row is this account's own choice rather than the provider default. */
  overridden: Schema.Boolean,
})
export type AccountModelRow = typeof AccountModelRow.Type

export const AccountModelSettings = Schema.Struct({
  account: AccountId,
  kind: AccountKind,
  /** True: the provider defaults apply and this account's customizations are kept but paused. */
  inherit: Schema.Boolean,
  /** The effort every model that takes one uses when it has none of its own; null: Auto. */
  defaultEffort: Schema.NullOr(Schema.String),
  /** The efforts `defaultEffort` may take. */
  effortChoices: Schema.Array(Schema.String),
  /** Every model in this account's order: favourites first, then the order the account chose, then the catalog's. */
  models: Schema.Array(AccountModelRow),
  shown: Count,
  available: Count,
  /** How the model list was learned, in one line a panel can show. */
  catalog: Schema.Struct({ state: Schema.Literals(['discovered', 'configured', 'unread', 'unavailable']), detail: Schema.String }),
})
export type AccountModelSettings = typeof AccountModelSettings.Type

export const accountsModelSettings = defineOperation({
  id: 'accounts.modelSettings',
  kind: 'query',
  exposure: ['ui'],
  description:
    "One account's models with its own settings over the catalog's: which are shown in the model picker, favourites, order, reasoning effort, context window cap, models added by hand, and whether the account inherits the provider defaults. A subscription account's list is its CLI's own catalog (read in its profile at most once per catalog TTL, spending no tokens); an API key's is models.list for its provider. Read-only.",
  input: AccountRef,
  output: AccountModelSettings,
  error: AccountsError,
})

const ModelName = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/))

export const AccountModelSettingsChange = Schema.Struct({
  account: AccountId,
  /** true: use the provider defaults (customizations are kept, paused); false: this account's own settings apply. */
  inherit: Schema.optionalKey(Schema.Boolean).annotate({ description: '`true`: use the provider defaults; `false`: this account’s own settings apply.' }),
  /** The account-wide effort; null: Auto. */
  defaultEffort: Schema.optionalKey(Schema.NullOr(Schema.String)).annotate({ description: 'The account-wide reasoning effort; `null`: Auto.' }),
  /** The model the per-model fields below change, as accounts.modelSettings lists it. */
  model: Schema.optionalKey(ModelName).annotate({ description: 'The model the per-model fields change, as accounts.modelSettings lists it.' }),
  shown: Schema.optionalKey(Schema.Boolean).annotate({ description: 'Show the model in the picker (`true`) or hide it (`false`).' }),
  favorite: Schema.optionalKey(Schema.Boolean).annotate({ description: 'Star the model (`true`) or unstar it (`false`).' }),
  /** One of the model's efforts; null: Auto. */
  effort: Schema.optionalKey(Schema.NullOr(Schema.String)).annotate({ description: 'One of the model’s efforts; `null`: Auto.' }),
  /** A cap in tokens below the catalog's window; null: the catalog's window. */
  contextWindow: Schema.optionalKey(Schema.NullOr(Tokens)).annotate({
    description: 'A cap in tokens below the catalog’s window; `null`: the catalog’s window.',
  }),
  /** Moves `model` one place in this account's order. */
  move: Schema.optionalKey(Schema.Literals(['up', 'down'])).annotate({ description: 'Moves `model` one place in this account’s order.' }),
  /** A model id the catalog does not return, offered for this account from now on. */
  addModel: Schema.optionalKey(ModelName).annotate({ description: 'A model id the catalog does not return, offered for this account from now on.' }),
  /** A model added by hand, removed again. */
  removeModel: Schema.optionalKey(ModelName).annotate({ description: 'A model added by hand, removed again.' }),
  /** true: show every model in the picker; false: hide them all. */
  showAll: Schema.optionalKey(Schema.Boolean).annotate({ description: '`true`: show every model in the picker; `false`: hide them all.' }),
})
export type AccountModelSettingsChange = typeof AccountModelSettingsChange.Type

export const accountsModelSettingsUpdate = defineOperation({
  id: 'accounts.modelSettings.update',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    "Changes one account's model settings and answers them as accounts.modelSettings does: show or hide a model in the picker, star it, move it, set its reasoning effort or context window cap, add or remove a model by id, show or hide all, set the account's default effort, or switch between the provider defaults and this account's own settings. A per-model change names `model`. Changing anything but a context window switches the account to its own settings. Every change is reversible by the opposite value. Runs only when the user asked.",
  input: AccountModelSettingsChange,
  output: AccountModelSettings,
  error: AccountsError,
})

export const RecoveryEntry = Schema.Struct({
  account: AccountId,
  displayName: Schema.String,
  kind: AccountKind,
  /** `exhausted`: routing skips it until `until`; `signed-out`: until a status check sees it signed in. */
  state: Schema.Literals(['exhausted', 'signed-out']),
  until: Schema.NullOr(Millis),
  reason: Schema.String,
  /** The next step, in words, with the command. */
  hint: Schema.String,
})
export type RecoveryEntry = typeof RecoveryEntry.Type

export const accountsRecovery = defineOperation({
  id: 'accounts.recovery',
  kind: 'query',
  exposure: ['ui'],
  description:
    'The enabled accounts routing skips right now and how each recovers: spent ones with the reset that frees them, signed-out ones with the sign-in to run. `account` narrows to one. Reads stored state only; no CLI runs.',
  input: Schema.Struct({ account: Schema.optionalKey(AccountId).annotate({ description: 'Only this account’s recovery row.' }) }),
  output: Schema.Array(RecoveryEntry),
  error: AccountsError,
})

export const accountsClearRefusal = defineOperation({
  id: 'accounts.clearRefusal',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    "Lifts the hold a provider's quota refusal put on an account (accounts.markRefused), for a plan topped up or reset early: routing may try it again now. A plan window the last quota read saw spent still holds until its reset. Reverse with accounts.markRefused. Runs only when the user asked.",
  input: AccountRef,
  output: AccountView,
  error: AccountsError,
})

export const accountPanelOperations = [
  accountsUpdate,
  accountsMove,
  accountsModelSettings,
  accountsModelSettingsUpdate,
  accountsRecovery,
  accountsClearRefusal,
] as const
