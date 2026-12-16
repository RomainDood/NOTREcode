import { Command, Component, Subscription, UiSchema, type View } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button, Combobox, Popover } from '@effect/ui-kit'
import { Menu, type MenuParts } from '@notrecode/web-plugin/menu'
import { AgentInfo, agentsList } from '@notrecode/agent-loop/contracts'
import { agentPresetsList } from '@notrecode/agent-presets/contracts'
import { agentPresetsCreate, agentPresetsDisable, agentPresetsEnable, agentPresetsRemove, agentPresetsUpdate, ToolPolicy } from '@notrecode/agent-presets'
import { css } from '@notrecode/design/css'
import { accountsList } from '@notrecode/ai-accounts/contracts'
import { AccountChoice, type AccountSet, ModelRoute, modelsList } from '@notrecode/models/contracts'
import { modelsRoutes, RoutePlan } from '@notrecode/models/routes-contracts'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { transient } from '@notrecode/web-plugin/transient'
import { askPerson } from '@notrecode/web-plugin/ask-person'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { changeSignals } from '@notrecode/web-plugin/change-signals'
import { classes, inlineError, phoneTargets, truncate } from '@notrecode/web-plugin/design'
import { PageDialog } from '@notrecode/web-plugin/dialog'
import { describeError } from '@notrecode/web-plugin/errors'
import { headerChip } from '@notrecode/web-plugin/header-chip'
import { Link } from '@notrecode/web-plugin/link'
import { SelectField } from '@notrecode/web-plugin/select-field'
import { Clock, Effect, Layer, Schema, Stream, type Types } from 'effect'
import {
  AgentGlyph,
  agentGlyphNames,
  type AgentDraft,
  AgentEvent,
  agentLimits,
  agentsEnable,
  agentsEvents,
  agentsRemove,
  agentsSave,
  agentsThreads,
  AgentThread,
  builtInHandle,
} from '../contracts.ts'
import { AgentTones, chromeMasks } from '@notrecode/web-plugin/agent-glyphs'
import { agentTile } from '@notrecode/web-plugin/agent-tile'
import { TextKit } from '@notrecode/runtime-contracts/text'

/**
 * The Agents panel, ported from `@dshfiles/agents` (`agents-panel.tsx`, `agent-list.tsx`, `agent-editor-form.tsx`,
 * `agent-editor-machine.ts`, `agent-tone.tsx`; MIT) onto Effect UI. A list of saved agents (glyph tile, name, `@handle`,
 * an on/off switch, a row menu, model · effort · description) beside the editor of the selected one: its header (glyph,
 * name, `@handle · N threads · used X ago`, the switch, Start thread, a menu) and three tabs: Settings, Threads (the
 * threads it ran in) and Events (its history). Settings is one column of label | controls rows at a reading width
 * (Linear's settings pages): name and handle, look, description, instructions, its models as an ordered list of routes
 * (Cursor's per-mode model list: the first runs, the next take over when it is rate-limited or down, each switchable and
 * paid by any or one account), then reasoning and tools side by side.
 *
 * Every read is `agents.list`, `models.list`, `accounts.list`, `agentPresets.list`, `agents.threads` or `agents.events`; every change is
 * `agents.save`, `agents.enable` or `agents.remove`, so a person here and an agent or `notre agents …` change the same
 * agents. Start thread asks the shell for a new thread tab with the agent picked (`OpenPanel { kind: 'thread' }`).
 */

const efforts = ['low', 'medium', 'high'] as const

/** A name as a mentionable handle (DSH's `Agents.handleFrom`), or `agent` when nothing usable is left. */
const handleFrom = (name: string): string => {
  const slug = name
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/gu, '-')
    .replaceAll(/^-+|-+$/gu, '')
    .slice(0, 32)
  return /^[a-z][a-z0-9-]{0,31}$/u.test(slug) ? slug : 'agent'
}

/** `3/60`, `1,204/8,000`: what a field holds against its bound. */
const counter = (length: number, max: number): string => `${length.toLocaleString('en-US')}/${max.toLocaleString('en-US')}`

/** The editor's fields as text, as the form holds them; `''` is a select's default. */
/** One model the agent runs on, in order: the first is its own model, the rest its fallbacks. `account: null` is any. */
const Route = Schema.Struct({ model: Schema.String, account: Schema.NullOr(AccountChoice), enabled: Schema.Boolean })
type Route = typeof Route.Type

const Draft = Schema.Struct({
  handle: Schema.String,
  name: Schema.String,
  glyph: AgentGlyph,
  tone: Schema.NullOr(Schema.Number),
  description: Schema.String,
  instructions: Schema.String,
  /** Empty: no model yet; the editor asks to pick one. */
  routes: Schema.Array(Route),
  reasoningEffort: Schema.String,
  preset: Schema.String,
  /** `''`: notrecode's own loop; else the external runtime that runs it. */
  harness: Schema.String,
  enabled: Schema.Boolean,
})
type Draft = typeof Draft.Type

const emptyDraft: Draft = {
  handle: '',
  name: '',
  glyph: '',
  tone: null,
  description: '',
  instructions: '',
  routes: [],
  reasoningEffort: '',
  preset: '',
  harness: '',
  enabled: true,
}

/** The glyph picker's choices: the name's first letter, then every icon. */
const glyphChoices: ReadonlyArray<AgentGlyph> = ['', ...agentGlyphNames]

/** A stored glyph the directory draws; anything else (a hand-edited file) falls back to the name's first letter. */
const glyphOf = (glyph: string | undefined): AgentGlyph => agentGlyphNames.find(name => name === glyph) ?? ''

/** What the loop answers for an agent, as the form's fields: the model it runs on first, then its fallbacks. */
const draftOf = (agent: AgentInfo): Draft => ({
  handle: agent.id,
  name: agent.name ?? agent.id,
  glyph: glyphOf(agent.glyph),
  tone: agent.tone ?? null,
  description: agent.description,
  instructions: agent.instructions ?? '',
  routes:
    agent.model !== null
      ? [
          { model: agent.model, account: agent.account ?? null, enabled: true },
          ...(agent.fallbacks ?? []).map(route => ({ model: route.model, account: route.account ?? null, enabled: route.enabled !== false })),
        ]
      : [],
  reasoningEffort: agent.reasoningEffort ?? '',
  preset: agent.preset ?? '',
  harness: agent.harness ?? '',
  enabled: agent.enabled ?? true,
})

const effortOf = (value: string): (typeof efforts)[number] | null => efforts.find(effort => effort === value) ?? null

/** A fallback as the directory stores it: an account or `enabled: false` only when the row says so. */
const fallbackOf = (route: Route) => {
  const paid = route.account === null ? { model: route.model } : { model: route.model, account: route.account }
  return route.enabled ? paid : { ...paid, enabled: false }
}

/**
 * The form as the `agents.save` input: `''` is `null` (follow the default), and a new handle comes from the name when left
 * empty. The first route is the agent's model and the account paying for it; the rest are its fallbacks, in order.
 */
const saveInputOf = (draft: Draft, creating: boolean): AgentDraft => ({
  handle: creating && draft.handle.trim() === '' ? handleFrom(draft.name) : draft.handle.trim(),
  name: draft.name.trim(),
  glyph: draft.glyph,
  tone: draft.tone,
  description: draft.description.trim(),
  instructions: draft.instructions,
  model: draft.routes[0]?.model ?? null,
  account: draft.routes[0]?.account ?? null,
  fallbacks: draft.routes.slice(1).map(fallbackOf),
  reasoningEffort: effortOf(draft.reasoningEffort),
  preset: draft.preset === '' ? null : draft.preset,
  harness: draft.harness === '' ? null : draft.harness,
  enabled: draft.enabled,
})

/** A model under the account that pays for it, as the fallback menu offers it; `value` is `account|model`. */
interface FallbackRow {
  readonly value: string
  readonly model: string
  readonly account: string
}

interface FallbackGroup {
  readonly key: string
  readonly title: string
  readonly rows: ReadonlyArray<FallbackRow>
}

const routeValue = (account: string, model: string) => `${account}|${model}`

/** The one account a route pins, or `''`: what the fallback menu compares with its `account|model` rows. */
const pinOf = (choice: AccountChoice | null) => (typeof choice === 'string' ? choice : '')

/** A route's accounts as the popover edits them: the checked ids, their order and what follows them. */
interface AccountPick {
  readonly ids: ReadonlyArray<string>
  readonly order: 'listed' | 'best'
  readonly rest: 'stop' | 'any'
}

const pickOf = (choice: AccountChoice | null): AccountPick =>
  choice === null
    ? { ids: [], order: 'listed', rest: 'stop' }
    : typeof choice === 'string'
      ? { ids: [choice], order: 'listed', rest: 'stop' }
      : { ids: choice.ids, order: choice.order ?? 'listed', rest: choice.rest ?? 'stop' }

/** The stored form of a pick: nothing checked is any account, one account alone is its id, the defaults are left out. */
const choiceOf = (pick: AccountPick): AccountChoice | null => {
  const [first, ...others] = pick.ids
  if (first === undefined) return null
  if (others.length === 0 && pick.rest === 'stop') return first
  const ids: AccountSet['ids'] = [first, ...others]
  const best = pick.order === 'best' && others.length > 0
  if (best && pick.rest === 'any') return { ids, order: 'best', rest: 'any' }
  if (best) return { ids, order: 'best' }
  return pick.rest === 'any' ? { ids, rest: 'any' } : { ids }
}

/** What a route's account chip reads: "Any account", "Mathias only", "Mathias → Alex", "Mathias or Alex, then any". */
const accountLabel = (choice: AccountChoice | null, nameOf: (id: string) => string): string => {
  const pick = pickOf(choice)
  if (pick.ids.length === 0) return 'Any account'
  const names = pick.ids.map(nameOf)
  const listed = names.join(pick.order === 'best' ? ' or ' : ' → ')
  if (pick.rest === 'any') return `${listed}, then any`
  return names.length === 1 ? `${listed} only` : listed
}

/**
 * The words that tell a provider's accounts apart: "OpenCode Go Mathias" and "OpenCode Go Alex" read "Mathias" and
 * "Alex" on a chip that sits beside their model already (Linear's short team keys). One account keeps its full name.
 */
const distinctNames = (accounts: ReadonlyArray<{ readonly id: string; readonly name: string }>) => {
  const words = accounts.map(account => account.name.split(/\s+/u))
  const shortest = Math.min(...words.map(each => each.length))
  let shared = 0
  while (accounts.length > 1 && shared < shortest - 1 && words.every(each => each[shared] === words[0]?.[shared])) shared += 1
  return new Map(accounts.map((account, index) => [account.id, (words[index] ?? []).slice(shared).join(' ')]))
}

/** One edit the account popover makes. */
const AccountEdit = Schema.Literals(['any', 'toggle', 'order', 'rest', 'up', 'down'])
type AccountEdit = typeof AccountEdit.Type

const editedChoice = (choice: AccountChoice | null, edit: AccountEdit, account: string): AccountChoice | null => {
  const pick = pickOf(choice)
  switch (edit) {
    case 'any':
      return null
    case 'toggle':
      return choiceOf({ ...pick, ids: pick.ids.includes(account) ? pick.ids.filter(id => id !== account) : [...pick.ids, account] })
    case 'order':
      return choiceOf({ ...pick, order: pick.order === 'best' ? 'listed' : 'best' })
    case 'rest':
      return choiceOf({ ...pick, rest: pick.rest === 'any' ? 'stop' : 'any' })
    case 'up':
    case 'down': {
      const at = pick.ids.indexOf(account)
      const to = at + (edit === 'up' ? -1 : 1)
      if (at < 0 || to < 0 || to >= pick.ids.length) return choice
      const rest = pick.ids.filter(id => id !== account)
      return choiceOf({ ...pick, ids: [...rest.slice(0, to), account, ...rest.slice(to)] })
    }
  }
}

/** The switched-on routes as `models.routes` plans them. */
const plannedRoutes = (draft: Draft): ReadonlyArray<ModelRoute> =>
  draft.routes.flatMap(route => (route.enabled ? [route.account === null ? { model: route.model } : { model: route.model, account: route.account }] : []))

/**
 * The fallback menu (owner round 51): every model each enabled account can call, one group per account in the main
 * picker's order (providers as `models.list` lists them, then each provider's accounts in their own order), so OpenCode
 * Go Mathias and OpenCode Go Alex each offer the plan and the same model can be a route twice. A provider no account
 * pays for (a local server, a key in the environment) is its own group. Every search word must land in the account name
 * or the model id; a model already routed through that account is left out.
 */
const fallbackGroups = (input: {
  readonly models: ReadonlyArray<ModelChoice>
  readonly accounts: ReadonlyArray<PayingAccount>
  readonly routes: ReadonlyArray<Route>
  readonly query: string
}): ReadonlyArray<FallbackGroup> => {
  const terms = input.query
    .trim()
    .toLowerCase()
    .split(/\s+/u)
    .filter(term => term !== '')
  const providers = [...new Set(input.models.map(model => model.provider))]
  const routed = new Set(input.routes.map(route => routeValue(pinOf(route.account), route.model)))
  return providers.flatMap(provider => {
    const models = input.models.filter(model => model.provider === provider)
    const payers = input.accounts.filter(account => account.provider === provider)
    const owners = payers.length === 0 ? [{ id: '', name: provider }] : payers
    return owners.flatMap(owner => {
      const rows = models
        .map(model => ({ value: routeValue(owner.id, model.id), model: model.id, account: owner.id }))
        .filter(row => !routed.has(row.value) && terms.every(term => `${owner.name} ${row.model}`.toLowerCase().includes(term)))
      return rows.length === 0 ? [] : [{ key: `${provider}:${owner.id}`, title: owner.name, rows }]
    })
  })
}

/** The editor's pure parts a test reads: the form of an agent, its save input and the fallback menu's groups. */
export class AgentsForm {
  static readonly draftOf = draftOf
  static readonly saveInputOf = saveInputOf
  static readonly fallbackGroups = fallbackGroups
  static readonly accountLabel = accountLabel
  static readonly distinctNames = distinctNames
  static readonly editedChoice = editedChoice
}

/** Why the form cannot be saved yet, field by field; empty when it can. */
interface FormProblems {
  name?: string
  handle?: string
}

const problemsOf = (draft: Draft, creating: boolean): FormProblems => {
  const problems: FormProblems = {}
  if (draft.name.trim() === '') problems.name = 'Name the agent: it is what lists and the @ menu show.'
  if (!/^[a-z][a-z0-9-]{0,31}$/u.test(saveInputOf(draft, creating).handle))
    problems.handle = 'A handle starts with a letter and holds a–z, 0–9 and dashes, 32 at most.'
  return problems
}

const Usage = Schema.Struct({ total: Schema.Number, lastUsedAt: Schema.NullOr(Schema.Number), threads: Schema.Array(AgentThread) })
const Preset = Schema.Struct({ id: Schema.String, name: Schema.String })
/** An API-key account and the provider prefix it pays for: a route on that provider may pin it. */
const PayingAccount = Schema.Struct({ id: Schema.String, name: Schema.String, provider: Schema.String })
type PayingAccount = typeof PayingAccount.Type
/** A model an account can call now, with the provider whose accounts pay for it. */
const ModelChoice = Schema.Struct({ id: Schema.String, provider: Schema.String })
type ModelChoice = typeof ModelChoice.Type
const Tab = Schema.Literals(['settings', 'threads', 'events', 'presets'])
type Tab = typeof Tab.Type

/** One tool preset as the Tool presets tab lists it: where it came from, whether it is a choice, and its policy. */
/** The picker's presets and the Tool presets tab's rows, read together: a failed read (its plugin is off) is empty. */
type PresetRead = { readonly presets: ReadonlyArray<typeof Preset.Type>; readonly presetRows: ReadonlyArray<PresetRow> }

const PresetRow = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  description: Schema.String,
  instructions: Schema.String,
  /** `builtin` until a person edits it, which writes a home copy that then shadows it. */
  source: Schema.Literals(['home', 'project', 'config', 'builtin']),
  shadows: Schema.Array(Schema.String),
  active: Schema.Literals(['active', 'disabled']),
  tools: ToolPolicy,
})
type PresetRow = typeof PresetRow.Type

/** What the Tool presets editor changes: name, description and the tool allow/deny lists, one per line. */
const PresetDraft = Schema.Struct({ name: Schema.String, description: Schema.String, allow: Schema.String, deny: Schema.String })
type PresetDraft = typeof PresetDraft.Type

const emptyPresetDraft: PresetDraft = { name: '', description: '', allow: '', deny: '' }

/** The lines of a textarea as tool patterns: one per line, blanks and repeats dropped. */
const patternsOf = (text: string): ReadonlyArray<string> => [
  ...new Set(
    text
      .split('\n')
      .map(line => line.trim())
      .filter(line => line !== ''),
  ),
]

const presetDraftOf = (preset: PresetRow): PresetDraft => {
  const tools = preset.tools === 'inherit' ? {} : preset.tools
  return {
    name: preset.name,
    description: preset.description,
    allow: (tools.allow ?? []).join('\n'),
    deny: (tools.deny ?? []).join('\n'),
  }
}

/** The tool policy a draft names: both lists empty means the preset inherits the agent's tools unchanged. */
const presetPolicyOf = (draft: PresetDraft, current: ToolPolicy): ToolPolicy => {
  const allow = patternsOf(draft.allow)
  const deny = patternsOf(draft.deny)
  const rules = current === 'inherit' ? [] : (current.rules ?? [])
  if (allow.length === 0 && deny.length === 0 && rules.length === 0) return 'inherit'
  const policy: Types.Mutable<ToolPolicy> = {}
  if (allow.length > 0) policy.allow = allow
  if (deny.length > 0) policy.deny = deny
  if (rules.length > 0) policy.rules = rules
  return policy
}

/** A new preset's id from its name; a taken or reserved one gets a numeric suffix. */
const presetIdOf = (name: string, taken: ReadonlyArray<string>): string => {
  const base =
    name
      .toLowerCase()
      .replaceAll(/[^a-z0-9]+/gu, '-')
      .replace(/^-+|-+$/gu, '')
      .slice(0, 56)
      .replace(/-+$/u, '') || 'preset'
  const reserved = base === 'none' || base === 'inherit'
  if (!reserved && !taken.includes(base)) return base
  let n = 2
  while (taken.includes(`${base}-${String(n)}`) || reserved) n += 1
  return `${base}-${String(n)}`
}

export const AgentsMessage = UiSchema.TaggedEnum({
  Loaded: {
    agents: Schema.Array(AgentInfo),
    models: Schema.Array(ModelChoice),
    accounts: Schema.Array(PayingAccount),
    presets: Schema.Array(Preset),
    presetRows: Schema.Array(PresetRow),
    now: Schema.Number,
  },
  LoadFailed: { message: Schema.String },
  ClickedRetry: {},
  /** An account, a model or an agent setting was written anywhere: the directory reads again (a dirty editor keeps its edits). */
  StoreChanged: {},
  ClickedAgent: { handle: Schema.String },
  ClickedNew: {},
  ClickedBack: {},
  DiscardConfirmed: { handle: Schema.String, creating: Schema.Boolean },
  KeptEditing: {},
  TypedName: { value: Schema.String },
  TypedHandle: { value: Schema.String },
  PickedGlyph: { glyph: AgentGlyph },
  PickedTone: { tone: Schema.NullOr(Schema.Number) },
  TypedDescription: { value: Schema.String },
  TypedInstructions: { value: Schema.String },
  AddedRoute: { model: Schema.String, account: Schema.String },
  TypedRouteQuery: { value: Schema.String },
  MovedRoute: { index: Schema.Number, delta: Schema.Number },
  ToggledRoute: { index: Schema.Number },
  RemovedRoute: { index: Schema.Number },
  EditedRouteAccount: { index: Schema.Number, edit: AccountEdit, account: Schema.String },
  RoutesPlanned: { plan: Schema.NullOr(RoutePlan) },
  ToggledPlan: {},
  PickedEffort: { value: Schema.String },
  PickedPreset: { value: Schema.String },
  PickedHarness: { value: Schema.String },
  ClickedHarnesses: {},
  ClickedSave: {},
  ClickedDiscard: {},
  Saved: { handle: Schema.String, created: Schema.Boolean },
  ToggledEnabled: { handle: Schema.String, enabled: Schema.Boolean },
  EnabledSet: { handle: Schema.String, enabled: Schema.Boolean },
  ClickedTab: { tab: Tab },
  UsageLoaded: { handle: Schema.String, usage: Usage },
  EventsLoaded: { handle: Schema.String, events: Schema.Array(AgentEvent) },
  ClickedStart: { handle: Schema.String },
  ClickedThread: { threadId: Schema.String, intent: Schema.optionalKey(Schema.Literals(['current', 'newTab', 'split'])) },
  ToggledMenu: { menu: Schema.String, open: Schema.Boolean },
  PickedMenu: { handle: Schema.String, action: Schema.String },
  RemoveConfirmed: { handle: Schema.String },
  CancelledRemove: {},
  ClickedPreset: { id: Schema.String },
  ClickedNewPreset: {},
  ClickedPresetBack: {},
  ClickedDuplicatePreset: { id: Schema.String },
  TypedPresetName: { value: Schema.String },
  TypedPresetDescription: { value: Schema.String },
  TypedPresetAllow: { value: Schema.String },
  TypedPresetDeny: { value: Schema.String },
  ClickedSavePreset: {},
  ClickedResetPreset: { id: Schema.String },
  ClickedDeletePreset: { id: Schema.String },
  ClickedDisablePreset: { id: Schema.String },
  ClickedEnablePreset: { id: Schema.String },
  FinishedPreset: { notice: Schema.String },
  Removed: { handle: Schema.String },
  Failed: { message: Schema.String },
})
type AgentsMessage = typeof AgentsMessage.Type

/**
 * The agents, the models that can be called, the API-key accounts and the presets in one read; a catalog, accounts or
 * presets read that fails (its plugin is off) leaves its list empty.
 */
export class LoadDirectory extends Command.Service<LoadDirectory>()('agents-panel/LoadDirectory', { args: {}, success: AgentsMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        Effect.all(
          [
            client.invoke(agentsList, {}),
            client.invoke(modelsList, {}).pipe(
              Effect.map(models => models.flatMap(model => (model.available ? [{ id: model.id, provider: model.provider }] : []))),
              Effect.orElseSucceed((): ReadonlyArray<ModelChoice> => []),
            ),
            client.invoke(accountsList, { enabled: true }).pipe(
              Effect.map(views =>
                views.flatMap(view =>
                  view.account.provider === null ? [] : [{ id: view.account.id, name: view.account.displayName, provider: view.account.provider }],
                ),
              ),
              Effect.orElseSucceed((): ReadonlyArray<typeof PayingAccount.Type> => []),
            ),
            client.invoke(agentPresetsList, {}).pipe(
              Effect.map(list => ({
                presets: list.presets.filter(preset => preset.active !== 'disabled').map(preset => ({ id: preset.id, name: preset.name })),
                presetRows: list.presets.map(preset => ({
                  id: preset.id,
                  name: preset.name,
                  description: preset.description,
                  instructions: preset.instructions,
                  source: preset.source,
                  shadows: preset.shadows,
                  active: preset.active,
                  tools: preset.tools ?? 'inherit',
                })),
              })),
              Effect.orElseSucceed((): PresetRead => ({ presets: [], presetRows: [] })),
            ),
            Clock.currentTimeMillis,
          ],
          { concurrency: 'unbounded' },
        ).pipe(
          Effect.match({
            onSuccess: ([agents, models, accounts, presets, now]) =>
              AgentsMessage.Loaded({ agents, models, accounts, presets: presets.presets, presetRows: presets.presetRows, now }),
            onFailure: error => AgentsMessage.LoadFailed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** The form as `agents.save` takes it: a new agent with `create: true`, so a handle someone took meanwhile is refused. */
export class SaveAgent extends Command.Service<SaveAgent>()('agents-panel/SaveAgent', {
  args: { draft: Draft, creating: Schema.Boolean },
  success: AgentsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ draft, creating }) => {
        const agent = saveInputOf(draft, creating)
        return client.invoke(agentsSave, creating ? { agent, create: true } : { agent }).pipe(
          Effect.match({
            onSuccess: saved => AgentsMessage.Saved({ handle: saved.handle, created: saved.created }),
            onFailure: error => AgentsMessage.Failed({ message: `${describeError(error)} Your edits are still here: save again.` }),
          }),
        )
      }
    }),
  )
}

export class SetEnabled extends Command.Service<SetEnabled>()('agents-panel/SetEnabled', {
  args: { handle: Schema.String, enabled: Schema.Boolean },
  success: AgentsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ handle, enabled }) =>
        client.invoke(agentsEnable, { handle, enabled }).pipe(
          Effect.match({
            onSuccess: set => AgentsMessage.EnabledSet({ handle: set.handle, enabled: set.enabled }),
            onFailure: error => AgentsMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** The selected agent's threads: the header's count and last use, and the Threads tab. */
export class LoadUsage extends Command.Service<LoadUsage>()('agents-panel/LoadUsage', {
  args: { handle: Schema.String },
  success: AgentsMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ handle }) =>
        client.invoke(agentsThreads, { handle }).pipe(
          Effect.match({
            onSuccess: usage => AgentsMessage.UsageLoaded({ handle, usage: { total: usage.total, lastUsedAt: usage.lastUsedAt, threads: usage.threads } }),
            onFailure: error => AgentsMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

export class LoadEvents extends Command.Service<LoadEvents>()('agents-panel/LoadEvents', {
  args: { handle: Schema.String },
  success: AgentsMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ handle }) =>
        client.invoke(agentsEvents, { handle }).pipe(
          Effect.match({
            onSuccess: read => AgentsMessage.EventsLoaded({ handle, events: read.events }),
            onFailure: error => AgentsMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** Removing asks a person first, in the page dialog, naming what goes and what stays. */
export class AskRemove extends Command.Service<AskRemove>()('agents-panel/AskRemove', {
  args: { handle: Schema.String, threads: Schema.Number },
  success: AgentsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const dialogs = yield* PageDialog

      return ({ handle, threads }) =>
        askPerson<AgentsMessage>(dialogs, {
          plugin: 'agents',
          title: `Remove @${handle}?`,
          body: `Its settings and its list of ${TextKit.plural({ count: threads, one: 'thread' })} are deleted. The threads themselves stay, and mentions of @${handle} stop reaching it.`,
          confirmLabel: 'Remove agent',
          tone: 'danger',
          yes: AgentsMessage.RemoveConfirmed({ handle }),
          no: AgentsMessage.CancelledRemove(),
          busy: message => AgentsMessage.Failed({ message }),
        })
    }),
  )
}

/** Leaving an editor with unsaved edits asks first (DSH's `confirmLeave`), so a stray click never drops a brief. */
export class AskDiscard extends Command.Service<AskDiscard>()('agents-panel/AskDiscard', {
  args: { current: Schema.String, handle: Schema.String, creating: Schema.Boolean },
  success: AgentsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const dialogs = yield* PageDialog

      return ({ current, handle, creating }) =>
        askPerson<AgentsMessage>(dialogs, {
          plugin: 'agents',
          title: 'Discard unsaved changes?',
          body: `${current === '' ? 'This new agent was not saved.' : `Your edits to @${current} were not saved.`} Keep editing to save them first.`,
          confirmLabel: 'Discard',
          tone: 'danger',
          yes: AgentsMessage.DiscardConfirmed({ handle, creating }),
          no: AgentsMessage.KeptEditing(),
          busy: message => AgentsMessage.Failed({ message }),
        })
    }),
  )
}

export class RemoveAgent extends Command.Service<RemoveAgent>()('agents-panel/RemoveAgent', { args: { handle: Schema.String }, success: AgentsMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ handle }) =>
        client.invoke(agentsRemove, { handle, confirm: true }).pipe(
          Effect.match({
            onSuccess: removed => AgentsMessage.Removed({ handle: removed.handle }),
            onFailure: error => AgentsMessage.Failed({ message: `${describeError(error)} Try Remove again.` }),
          }),
        )
    }),
  )
}

/**
 * What the switched-on routes would try right now (`models.routes`): the calls in order and the accounts skipped with
 * why. A server without the models plugin answers nothing, and the line stays away.
 */
export class PlanRoutes extends Command.Service<PlanRoutes>()('agents-panel/PlanRoutes', {
  args: { routes: Schema.Array(ModelRoute) },
  success: AgentsMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ routes }) =>
        client
          .invoke(modelsRoutes, { routes })
          .pipe(Effect.match({ onSuccess: plan => AgentsMessage.RoutesPlanned({ plan }), onFailure: () => AgentsMessage.RoutesPlanned({ plan: null }) }))
    }),
  )
}

/** Writes a tool preset through `agentPresets.create` (a new one) or `agentPresets.update` (an edit, which shadows a built-in). */
export class SavePreset extends Command.Service<SavePreset>()('agents-panel/SavePreset', {
  args: { id: Schema.String, creating: Schema.Boolean, draft: PresetDraft, tools: ToolPolicy, instructions: Schema.String },
  success: AgentsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({
        id,
        creating,
        draft,
        tools,
        instructions,
      }: {
        readonly id: string
        readonly creating: boolean
        readonly draft: PresetDraft
        readonly tools: ToolPolicy
        readonly instructions: string
      }) =>
        (creating
          ? client.invoke(agentPresetsCreate, { preset: { id, name: draft.name.trim(), description: draft.description, instructions, tools } })
          : client.invoke(agentPresetsUpdate, { id, name: draft.name.trim(), description: draft.description, tools })
        ).pipe(
          Effect.map(entry => AgentsMessage.FinishedPreset({ notice: creating ? `Created ${entry.name}.` : `Saved ${entry.name}.` })),
          Effect.catch(error => Effect.succeed(AgentsMessage.Failed({ message: `${describeError(error)} Your edits are still here: save again.` }))),
        )
    }),
  )
}

/** Deletes a person's copy, so the built-in it shadowed shows again: that is the tab's Reset. */
export class ResetPreset extends Command.Service<ResetPreset>()('agents-panel/ResetPreset', { args: { id: Schema.String }, success: AgentsMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id }: { readonly id: string }) =>
        client.invoke(agentPresetsRemove, { id, confirm: true }).pipe(
          Effect.map(removal =>
            AgentsMessage.FinishedPreset({
              notice: removal.now === null ? `Removed ${removal.id}.` : `Reset ${removal.id} to the ${removal.now} version.`,
            }),
          ),
          Effect.catch(error => Effect.succeed(AgentsMessage.Failed({ message: describeError(error) }))),
        )
    }),
  )
}

/** Hides or shows a preset through `agentPresets.disable|enable`, which write the exported `agentPresets.disabled` setting. */
export class SetPresetActive extends Command.Service<SetPresetActive>()('agents-panel/SetPresetActive', {
  args: { id: Schema.String, active: Schema.Boolean },
  success: AgentsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id, active }: { readonly id: string; readonly active: boolean }) =>
        (active ? client.invoke(agentPresetsEnable, { id }) : client.invoke(agentPresetsDisable, { id, confirm: true })).pipe(
          Effect.map(visibility =>
            AgentsMessage.FinishedPreset({ notice: visibility.active === 'disabled' ? `${visibility.id} is hidden.` : `${visibility.id} is a choice again.` }),
          ),
          Effect.catch(error => Effect.succeed(AgentsMessage.Failed({ message: describeError(error) }))),
        )
    }),
  )
}

const AgentsModel = Schema.Struct({
  agents: Schema.Array(AgentInfo),
  /** The CLI agents this machine can run (`agent-runtimes`): listed read-only, since their CLI owns model and tools. */
  cli: Schema.Array(AgentInfo),
  /** `false` until the first read answered: the list says "reading", not "no agents". */
  loaded: Schema.Boolean,
  loadError: Schema.String,
  models: Schema.Array(ModelChoice),
  accounts: Schema.Array(PayingAccount),
  presets: Schema.Array(Preset),
  presetRows: Schema.Array(PresetRow),
  now: Schema.Number,
  /** The agent the editor shows; `''` with `creating` false is the welcome. */
  selected: Schema.String,
  creating: Schema.Boolean,
  draft: Draft,
  /** The draft as last read or saved: the form is dirty when it differs. */
  base: Draft,
  tab: Tab,
  usage: Schema.NullOr(Usage),
  events: Schema.NullOr(Schema.Array(AgentEvent)),
  /** The tool preset the Tool presets tab edits; `''` with `presetCreating` false is the list. */
  presetSelected: Schema.String,
  presetCreating: Schema.Boolean,
  presetDraft: PresetDraft,
  presetBase: PresetDraft,
  /** The open menu: a handle for its row menu, `header` for the editor's. */
  menu: Schema.String,
  /** What the fallback menu's search box holds. */
  routeQuery: Schema.String,
  /** What the draft's routes would try now; `null` before the first read or with no route. */
  plan: Schema.NullOr(RoutePlan),
  /** The "Likely next" line is open on every planned call. */
  planOpen: Schema.Boolean,
  /** A save was refused by the form: every problem shows under its field. */
  revealed: Schema.Boolean,
  /** A save in flight: a view swap interrupts its Command, so a swapped instance starts idle. */
  busy: transient(Schema.Boolean),
  notice: Schema.String,
  error: Schema.String,
})
type AgentsModel = typeof AgentsModel.Type

const AgentsDef = Html.component({ name: 'Agents', model: AgentsModel, message: AgentsMessage, events: IslandEvents })

const isDirty = (model: AgentsModel): boolean => model.creating || JSON.stringify(model.draft) !== JSON.stringify(model.base)

const agentOf = (model: AgentsModel, handle: string): AgentInfo | undefined => model.agents.find(agent => agent.id === handle)

/** One step of the editor: show `handle` (or a new draft), or ask first when edits would be lost. */
const openEditor = (model: AgentsModel, target: { readonly handle: string; readonly creating: boolean; readonly draft?: Draft }): AgentsModel => {
  const agent = agentOf(model, target.handle)
  // A new agent starts on the default agent's model, so it names one from its first save (owner round 51).
  const seeded = model.agents.find(entry => entry.isDefault)?.model ?? null
  const fresh = seeded === null ? emptyDraft : { ...emptyDraft, routes: [{ model: seeded, account: null, enabled: true }] }
  const draft = target.draft ?? (agent === undefined ? fresh : draftOf(agent))
  return {
    ...model,
    selected: target.creating ? '' : target.handle,
    creating: target.creating,
    draft,
    base: draft,
    tab: 'settings',
    usage: null,
    events: null,
    menu: '',
    revealed: false,
    notice: '',
    error: '',
  }
}

/** A row's second line: the model and effort it runs, its description, or that mentions ignore it. */
const rowLine = (agent: AgentInfo): string =>
  agent.enabled === false
    ? 'Off · mentions ignore it'
    : [agent.model ?? 'Pick a model', agent.reasoningEffort ?? '', agent.description].filter(part => part !== '').join(' · ')

const styles = {
  root: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 2,
    boxSizing: 'border-box',
    height: '100%',
    minHeight: 0,
    padding: 3,
    color: 'fg',
    fontFamily: 'sans',
    phone: { padding: 1.5 },
    paneNarrow: { padding: 1.5 },
  }),
  pageHead: css.class({ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 2, flexWrap: 'wrap' }),
  titleRow: css.class({ display: 'flex', alignItems: 'baseline', gap: 1, margin: 0 }),
  title: css.class({ margin: 0, fontSize: 'xl', fontWeight: 'semibold', lineHeight: 'snug' }),
  count: css.class({ color: 'fg-muted', fontSize: 'sm', fontVariantNumeric: 'tabular-nums' }),
  body: css.class({
    display: 'grid',
    gridTemplateColumns: '256px minmax(0, 1fr)',
    gap: 2,
    flex: '1',
    minHeight: 0,
    phone: { gridTemplateColumns: 'minmax(0, 1fr)' },
    // A sidebar or a stacked half is as narrow as a phone: the list, then the agent, one at a time (owner round 13).
    paneCompact: { gridTemplateColumns: 'minmax(0, 1fr)' },
  }),
  listPane: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    minWidth: 0,
    minHeight: 0,
    overflowY: 'auto',
    phone: { '[data-agents-view="detail"] &': { display: 'none' } },
    paneCompact: { '[data-agents-view="detail"] &': { display: 'none' } },
  }),
  list: css.class({
    margin: 0,
    padding: 0,
    listStyle: 'none',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    overflow: 'hidden',
  }),
  row: css.class({
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    paddingBlock: 1,
    paddingInline: 1.25,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    '&:last-child': { borderBottomWidth: 0 },
    _hover: { backgroundColor: 'bg-hover' },
    '&[data-selected="true"]': { backgroundColor: 'bg-active' },
  }),
  rowMain: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.25,
    flex: '1',
    minWidth: 0,
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'inherit',
    font: 'inherit',
    textAlign: 'left',
    cursor: 'pointer',
    phone: { minHeight: '44px' },
  }),
  rowHead: css.class({ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0, fontSize: 'md' }),
  rowName: css.class({
    flex: '0 1 auto',
    minWidth: 0,
    fontWeight: 'medium',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    '[data-enabled="false"] &': { color: 'fg-muted' },
  }),
  handle: css.class({
    flex: '1 1 0',
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: 'fg-muted',
    fontFamily: 'mono',
    fontSize: 'xs',
  }),
  rowLine: css.class({ color: 'fg-muted', fontSize: 'xs' }),
  // A CLI agent's row reads, never opens: no pointer over it.
  harnesses: css.class({ display: 'flex', marginTop: 1, paddingTop: 1, borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' }),
  harnessesButton: css.class({ flex: 1, minWidth: 0, justifyContent: 'flex-start', gap: 1.25 }),
  harnessesLabel: css.class({ flex: 'none', color: 'fg' }),
  switchTarget: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    gap: 0.75,
    minHeight: '28px',
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'xs',
    cursor: 'pointer',
    phone: { minHeight: '44px', minWidth: '44px' },
    touch: { minHeight: '44px', minWidth: '44px' },
  }),
  track: css.class({
    position: 'relative',
    flex: 'none',
    width: '32px',
    height: '18px',
    borderRadius: 'full',
    backgroundColor: 'border-strong',
    transitionProperty: 'background-color',
    transitionDuration: 'fast',
    transitionTimingFunction: 'out',
    '&::after': {
      content: '""',
      position: 'absolute',
      top: '2px',
      left: '2px',
      width: '14px',
      height: '14px',
      borderRadius: 'round',
      backgroundColor: 'bg-raised',
      boxShadow: 'control',
      transitionProperty: 'transform',
      transitionDuration: 'fast',
      transitionTimingFunction: 'out',
    },
    '[aria-checked="true"] > &': { backgroundColor: 'control-on', '&::after': { transform: 'translateX(14px)' } },
  }),
  more: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    justifyContent: 'center',
    width: '28px',
    height: '28px',
    padding: 0,
    borderWidth: 0,
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    fontSize: 'md',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    phone: { width: '44px', height: '44px' },
    touch: { width: '44px', height: '44px' },
  }),
  detail: css.class({
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    gap: 1.5,
    minWidth: 0,
    minHeight: 0,
    overflowY: 'auto',
    phone: { '[data-agents-view="list"] &': { display: 'none' } },
    paneCompact: { '[data-agents-view="list"] &': { display: 'none' } },
  }),
  back: css.class({ display: 'none', alignSelf: 'flex-start', phone: { display: 'inline-flex' }, paneCompact: { display: 'inline-flex' } }),
  editorHead: css.class({ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 1.5, flexWrap: 'wrap' }),
  editorTitle: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0 }),
  editorName: css.class({ display: 'flex', alignItems: 'center', gap: 1, margin: 0, fontSize: 'md', fontWeight: 'semibold' }),
  facts: css.class({ margin: 0, color: 'fg-muted', fontSize: 'xs', fontVariantNumeric: 'tabular-nums' }),
  headActions: css.class({ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }),
  tabs: css.class({
    display: 'inline-flex',
    alignSelf: 'flex-start',
    gap: 0.25,
    padding: 0.25,
    borderRadius: 'md',
    backgroundColor: 'bg-muted',
  }),
  tab: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    minHeight: '28px',
    paddingInline: 1.25,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'sm',
    cursor: 'pointer',
    '&[aria-selected="true"]': { backgroundColor: 'bg-raised', color: 'fg', boxShadow: 'control' },
    phone: { minHeight: '44px' },
  }),
  tabCount: css.class({ color: 'fg-muted', fontSize: 'xs', fontVariantNumeric: 'tabular-nums' }),
  field: css.class({ display: 'flex', flexDirection: 'column', gap: 0.75, minWidth: 0 }),
  /** The settings form: one column of label | controls rows, at a reading width (Linear's settings pages). */
  form: css.class({ display: 'flex', flexDirection: 'column', gap: 1.5, maxWidth: '720px', paddingTop: 0.5 }),
  formRow: css.class({
    display: 'grid',
    gridTemplateColumns: '104px minmax(0, 1fr)',
    alignItems: 'start',
    gap: 1.5,
    phone: { gridTemplateColumns: 'minmax(0, 1fr)', gap: 0.5 },
    paneNarrow: { gridTemplateColumns: 'minmax(0, 1fr)', gap: 0.5 },
  }),
  formLabel: css.class({ paddingTop: 0.75, color: 'fg-muted', fontSize: 'sm', phone: { paddingTop: 0 }, paneNarrow: { paddingTop: 0 } }),
  formControls: css.class({ display: 'flex', flexDirection: 'column', gap: 0.75, minWidth: 0 }),
  inline: css.class({ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0, phone: { flexWrap: 'wrap' } }),
  grow: css.class({ flex: '1', minWidth: 0 }),
  handleInput: css.class({ flex: 'none', width: '160px', phone: { width: '100%' } }),
  meta: css.class({ display: 'flex', justifyContent: 'flex-end' }),
  look: css.class({ display: 'flex', alignItems: 'center', gap: 2, flexWrap: 'wrap', minHeight: '32px' }),
  quiet: css.class({ margin: 0, paddingBlock: 0.75, color: 'fg-muted', fontSize: 'sm' }),
  routes: css.class({
    margin: 0,
    padding: 0,
    listStyle: 'none',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
  }),
  route: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.75,
    minHeight: '36px',
    paddingInline: 1,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    '&:last-child': { borderBottomWidth: 0 },
    '&[data-route-enabled="false"]': { color: 'fg-muted' },
    phone: { flexWrap: 'wrap', paddingBlock: 0.5 },
  }),
  routeOrder: css.class({ flex: 'none', width: '16px', color: 'fg-subtle', fontSize: 'xs', fontVariantNumeric: 'tabular-nums', textAlign: 'center' }),
  routeModel: css.class({ flex: '1', minWidth: 0, fontFamily: 'mono', fontSize: 'sm' }),
  routeAccount: css.class({ flex: '0 1 auto', minWidth: 0, maxWidth: '260px', phone: { flexBasis: '100%', maxWidth: '100%', order: 1 } }),
  routeTag: css.class({ flex: 'none', color: 'fg-muted', fontSize: 'xs', paddingInline: 0.75 }),
  // The account chip reads like the form's selects (OpenRouter's provider chip, Cursor's model row): a quiet bordered
  // trigger naming who pays, a chevron, and a warning tint only when a named account cannot pay now.
  accountChip: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    boxSizing: 'border-box',
    maxWidth: '100%',
    height: '28px',
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: { outline: '2px solid', outlineColor: 'focus', outlineOffset: '1px' },
    '&[data-route-warning="true"]': { borderColor: 'warning', color: 'fg' },
    phone: { height: '44px', maxWidth: '100%' },
  }),
  chevron: css.class({ flex: 'none', color: 'fg-muted', fontSize: 'xs' }),
  floating: css.class({ margin: 0, padding: 0, border: 0, backgroundColor: 'transparent', overflow: 'visible' }),
  accountPopover: css.class({
    boxSizing: 'border-box',
    width: 'min(340px, calc(100vw - 24px))',
    display: 'flex',
    flexDirection: 'column',
    paddingBlock: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    color: 'fg',
    boxShadow: 'popover',
  }),
  accountRow: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    boxSizing: 'border-box',
    width: '100%',
    minHeight: '32px',
    paddingInline: 1.25,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    textAlign: 'start',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: { outline: 'none', backgroundColor: 'bg-hover' },
    '&:disabled': { color: 'fg-muted', cursor: 'default', _hover: { backgroundColor: 'transparent' } },
    phone: { minHeight: '44px' },
  }),
  accountLine: css.class({ display: 'flex', alignItems: 'center', gap: 0.25, paddingRight: 0.5 }),
  check: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    justifyContent: 'center',
    width: '14px',
    height: '14px',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'sm',
    color: 'fg-inverse',
    fontSize: '2xs',
    lineHeight: 'none',
    '&[data-checked="true"]': { backgroundColor: 'accent', borderColor: 'accent' },
    '&[data-shape="radio"]': { borderRadius: 'full' },
  }),
  accountName: css.class({ flex: '1', minWidth: 0 }),
  // DSH's picker rows: the account's name, and under it what it has left or why it is skipped.
  accountText: css.class({ display: 'flex', flexDirection: 'column', flex: '1', minWidth: 0, paddingBlock: 0.5 }),
  accountWhy: css.class({ color: 'fg-muted', fontSize: 'xs', '&[data-warning="true"]': { color: 'warning-ink' } }),
  nextTag: css.class({ flex: 'none', paddingInline: 0.5, borderRadius: 'xs', backgroundColor: 'bg-muted', color: 'fg-muted', fontSize: '2xs' }),
  accountRank: css.class({ flex: 'none', width: '14px', color: 'fg-subtle', fontSize: 'xs', fontVariantNumeric: 'tabular-nums', textAlign: 'end' }),
  popoverRule: css.class({ marginBlock: 0.5, borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' }),
  planLine: css.class({
    display: 'flex',
    alignItems: 'baseline',
    gap: 0.75,
    flexWrap: 'wrap',
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'xs',
    textAlign: 'start',
    cursor: 'pointer',
    _hover: { color: 'fg' },
    _focusVisible: { outline: '2px solid', outlineColor: 'focus', outlineOffset: '2px', borderRadius: 'sm' },
    phone: { minHeight: '44px' },
  }),
  planList: css.class({ margin: 0, paddingLeft: 2.5, color: 'fg-muted', fontSize: 'xs', display: 'flex', flexDirection: 'column', gap: 0.25 }),
  iconButton: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    justifyContent: 'center',
    width: '24px',
    height: '24px',
    padding: 0,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    '&:disabled': { opacity: 0.35, cursor: 'default', _hover: { backgroundColor: 'transparent' } },
    phone: { width: '44px', height: '44px' },
    touch: { width: '44px', height: '44px' },
  }),
  modelMenu: css.class({ display: 'flex', flexDirection: 'column', width: '320px', maxHeight: 'min(360px, 60vh)', phone: { width: 'calc(100vw - 24px)' } }),
  routeSearch: css.class({
    boxSizing: 'border-box',
    flex: 'none',
    width: '100%',
    height: '32px',
    marginBottom: 0.5,
    paddingInline: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    outline: 'none',
    _focusVisible: { borderColor: 'focus' },
    phone: { height: '44px', fontSize: 'lg' },
  }),
  routeList: css.class({ display: 'flex', flexDirection: 'column', minHeight: 0, overflowY: 'auto' }),
  // An account's heading reads apart from its models: a rule above every group but the first, the name in medium weight.
  routeHeading: css.class({
    marginTop: 0.5,
    paddingInline: 1.25,
    paddingTop: 1,
    paddingBottom: 0.5,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    color: 'fg-muted',
    fontSize: 'xs',
    fontWeight: 'semibold',
    '&:first-child': { marginTop: 0, paddingTop: 0.5, borderTopWidth: 0 },
  }),
  aside: css.class({ color: 'fg-muted', fontSize: 'xs', fontWeight: 'normal', fontVariantNumeric: 'tabular-nums' }),
  input: css.class({
    boxSizing: 'border-box',
    width: '100%',
    minHeight: '32px',
    paddingBlock: 0.75,
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'field-edge',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    color: 'fg',
    fontFamily: 'sans',
    fontSize: 'sm',
    '&[readonly]': { backgroundColor: 'bg-muted', color: 'fg-muted', borderColor: 'border' },
    '&[aria-invalid="true"]': { borderColor: 'danger' },
    phone: { minHeight: '44px', fontSize: 'base' },
  }),
  mono: css.class({ fontFamily: 'mono' }),
  glyphRow: css.class({ display: 'flex', alignItems: 'center', gap: 0.25, flexWrap: 'wrap' }),
  glyphChoice: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '28px',
    height: '28px',
    padding: 0,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'transparent',
    borderRadius: 'md',
    backgroundColor: 'transparent',
    fontSize: 'base',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    '&[aria-checked="true"]': { backgroundColor: 'bg-active', borderColor: 'selected-edge' },
    phone: { width: '44px', height: '44px' },
  }),
  swatches: css.class({ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }),
  swatch: css.class({
    width: '16px',
    height: '16px',
    padding: 0,
    borderWidth: 0,
    borderRadius: 'round',
    cursor: 'pointer',
    outlineOffset: '2px',
    '&[aria-checked="true"]': { outlineWidth: '2px', outlineStyle: 'dashed', outlineColor: 'fg' },
    // A 44 px target around the same small dot: the transparent border is the touch area.
    phone: {
      width: '44px',
      height: '44px',
      borderWidth: '14px',
      borderStyle: 'solid',
      borderColor: 'transparent',
      backgroundClip: 'content-box',
      outlineOffset: '-12px',
    },
  }),
  textarea: css.class({
    boxSizing: 'border-box',
    width: '100%',
    minHeight: '128px',
    maxHeight: '50vh',
    paddingBlock: 1,
    paddingInline: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'field-edge',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    color: 'fg',
    fontFamily: 'mono',
    fontSize: 'sm',
    lineHeight: 'base',
    resize: 'vertical',
    phone: { minHeight: '128px', fontSize: 'base' },
  }),
  saveBar: css.class({
    position: 'sticky',
    bottom: 0,
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    paddingBlock: 1,
    paddingInline: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    boxShadow: 'popover',
  }),
  saveText: css.class({ flex: '1', minWidth: 0, color: 'fg-muted', fontSize: 'xs' }),
  empty: css.class({
    margin: 0,
    paddingBlock: 3,
    paddingInline: 2,
    borderWidth: '1px',
    borderStyle: 'dashed',
    borderColor: 'border',
    borderRadius: 'lg',
    color: 'fg-muted',
    fontSize: 'sm',
    textAlign: 'center',
  }),
  itemRow: css.class({
    display: 'flex',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: 1,
    width: '100%',
    paddingBlock: 1,
    paddingInline: 1.25,
    borderWidth: 0,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    '&:last-child': { borderBottomWidth: 0 },
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    phone: { minHeight: '44px' },
  }),
  eventKind: css.class({ fontWeight: 'medium' }),
  /** One tool preset row: the whole left side opens it, Hide/Reset stay on the right (VS Code's extension list). */
  presetItem: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    paddingRight: 0.75,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    '&:last-child': { borderBottomWidth: 0 },
    '&[data-preset-active="disabled"]': { color: 'fg-muted' },
  }),
  presetOpen: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.25,
    flex: '1',
    minWidth: 0,
    minHeight: '44px',
    paddingBlock: 0.75,
    paddingInline: 1.25,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'inherit',
    font: 'inherit',
    textAlign: 'start',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
  }),
  presetTitleRow: css.class({ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0, fontSize: 'sm', fontWeight: 'medium', flexWrap: 'wrap' }),
  presetRowName: css.class({ flex: 'none', maxWidth: '50%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  /** Two wrapping lines, never cut mid-word: a long description reads instead of ellipsizing. */
  presetDescription: css.class({ color: 'fg-muted', fontSize: 'xs', lineHeight: 'snug', display: 'flow-root' }),
  /** The preset's name beside its description, as the agent form puts its name beside its handle. */
  presetName: css.class({ flex: '0 0 220px', phone: { flex: '1 1 auto' }, paneNarrow: { flex: '1 1 auto' } }),
  /** The preset's origin as a quiet chip: a small radius, DSH's scale, never a pill. */
  presetState: css.class({
    flex: 'none',
    paddingInline: 0.75,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'xs',
    color: 'fg-muted',
    fontSize: 'xs',
  }),
  notice: css.class({
    margin: 0,
    paddingBlock: 0.75,
    paddingInline: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    fontSize: 'xs',
  }),
}

/** The six swatches, solid. */
const toneSwatches = [
  css.class({ backgroundColor: 'agent-1' }),
  css.class({ backgroundColor: 'agent-2' }),
  css.class({ backgroundColor: 'agent-3' }),
  css.class({ backgroundColor: 'agent-4' }),
  css.class({ backgroundColor: 'agent-5' }),
  css.class({ backgroundColor: 'agent-6' }),
]

const toneNames = ['Azure', 'Olive', 'Copper', 'Violet', 'Magenta', 'Teal']

/** An agent's glyph on its colour tile; decoration, so the name beside it is the label. */
const glyphTile = AgentsDef.fragment((h, glyph: AgentGlyph, name: string, slot: number, large: boolean) => agentTile(h, { glyph, name, tone: slot, large }))

/** A control's outlined icon, decoration beside its words. */
const chromeIcon = AgentsDef.fragment((h, name: keyof typeof chromeMasks) => h.span.attr('aria-hidden', 'true').class(chromeMasks[name]))

const switchControl = AgentsDef.fragment((h, handle: string, enabled: boolean, label: string, word: boolean) =>
  h.button
    .attr('type', 'button')
    .attr('role', 'switch')
    .attr('aria-checked', String(enabled))
    .attr('aria-label', label)
    .attr('data-agent-enable', handle)
    .class(styles.switchTarget)
    .on('click', AgentsMessage.ToggledEnabled({ handle, enabled: !enabled }))
    .children(h.span.class(styles.track).attr('aria-hidden', 'true'), word ? (enabled ? 'On' : 'Off') : []),
)

/** An agent's menu: Start thread, Turn on/off (the header's), Duplicate, Remove. The built-in cannot be removed. */
const agentMenu = AgentsDef.fragment((h, model: AgentsModel, agent: AgentInfo, menuId: string, header: boolean) => {
  const builtIn = agent.id === builtInHandle
  const items = [
    ...(header ? [{ value: 'toggle', label: agent.enabled === false ? 'Turn on' : 'Turn off' }] : [{ value: 'start', label: 'Start thread…' }]),
    { value: 'duplicate', label: 'Duplicate' },
    { value: 'remove', label: builtIn ? 'Built in, cannot be removed' : 'Remove…', disabled: builtIn },
  ]
  return Menu(h, {
    key: `agent-menu-${menuId}`,
    props: { open: model.menu === menuId, id: `agent-menu-${menuId}`, items, side: 'bottom', align: 'end' },
    onEmit: {
      Picked: ({ value }) => AgentsMessage.PickedMenu({ handle: agent.id, action: value }),
      Highlighted: () => undefined,
      RequestedQuery: () => undefined,
      Settled: () => undefined,
      RequestedOpen: () => AgentsMessage.ToggledMenu({ menu: menuId, open: true }),
      RequestedClose: () => AgentsMessage.ToggledMenu({ menu: menuId, open: false }),
    },
    view: (menu: MenuParts) =>
      h.span.children(
        menu
          .trigger({ element: h.button })
          .attr('type', 'button')
          .attr('aria-label', header ? 'More actions' : `Actions for ${agent.name ?? agent.id}`)
          .attr('data-agent-menu', menuId)
          .class(styles.more)
          .children(chromeIcon(h, 'dots')),
        menu
          .positioner(h.div.class(headerChip.positioner))
          .children(
            menu
              .popup(h.div.class(headerChip.popup))
              .children(
                ...items.map((item, index) => [
                  ...(item.value === 'remove' && index > 0 ? [h.div.class(headerChip.separator)] : []),
                  menu.item({ element: h.div, value: item.value }).class(headerChip.entry).attr('data-agent-menu-action', item.value).children(item.label),
                ]),
              ),
          ),
      ),
  })
})

const listRow = AgentsDef.fragment((h, model: AgentsModel, agent: AgentInfo) => {
  const name = agent.name ?? agent.id
  const enabled = agent.enabled !== false
  return h.li
    .key(agent.id)
    .attr('data-agent-row', agent.id)
    .attr('data-selected', String(model.selected === agent.id))
    .attr('data-enabled', String(enabled))
    .class(styles.row)
    .children(
      h.button
        .attr('type', 'button')
        .attr('aria-current', model.selected === agent.id ? 'true' : 'false')
        .class(styles.rowMain)
        .on('click', AgentsMessage.ClickedAgent({ handle: agent.id }))
        .children(
          h.span
            .class(styles.rowHead)
            .children(
              glyphTile(h, glyphOf(agent.glyph), name, AgentTones.of({ handle: agent.id, tone: agent.tone ?? null }), false),
              h.span.class(styles.rowName).children(name),
              h.span.class(styles.handle).children(`@${agent.id}`),
            ),
          h.span.attr('data-agent-line', agent.id).class(classes(styles.rowLine, truncate)).children(rowLine(agent)),
        ),
      switchControl(h, agent.id, enabled, `${enabled ? 'Turn off' : 'Turn on'} @${agent.id}`, false),
      agentMenu(h, model, agent, agent.id, false),
    )
})

/**
 * The harnesses (owner round 51: "Why are harnesses showing as Agents?"): a CLI runtime is what a profile runs on, not
 * a profile, so the list ends with one quiet row naming the installed ones and opening Settings › Harnesses, where
 * each shows its version and its signed-in accounts.
 */
const harnessesRow = AgentsDef.fragment((h, model: AgentsModel) =>
  model.cli.length === 0
    ? []
    : h.li
        .key('harnesses')
        .class(styles.harnesses)
        .children(
          h.button
            .attr('type', 'button')
            .attr('data-agent-action', 'harnesses')
            .class(classes(buttonClasses.ghostSm, styles.harnessesButton))
            .on('click', AgentsMessage.ClickedHarnesses())
            .children(
              h.span.class(styles.harnessesLabel).children('Harnesses'),
              h.span
                .class(classes(styles.quiet, truncate))
                .attr('data-agent-harnesses', String(model.cli.length))
                .children(model.cli.map(harness => harness.name ?? harness.id).join(', ')),
            ),
        ),
)

const problemLine = AgentsDef.fragment(
  (h, field: string, problem: string | undefined, revealed: boolean) =>
    // A fragment's result is content or null, never `false`: the `&&` chain falls back to null.
    (problem !== undefined &&
      revealed &&
      h.p.attr('id', `agent-${field}-problem`).attr('data-agent-problem', field).attr('role', 'alert').class(inlineError).children(problem)) ||
    null,
)

/** One settings line (Linear's settings rows): its label on the left, the controls on the right; stacked on a phone. */
const formRow = AgentsDef.fragment((h, label: View.Content<AgentsMessage>, ...controls: ReadonlyArray<View.Content<AgentsMessage> | null>) =>
  h.div
    .class(styles.formRow)
    .children(
      h.div.class(styles.formLabel).children(label),
      h.div.class(styles.formControls).children(...controls.flatMap(control => (control === null ? [] : [control]))),
    ),
)

const counterLine = AgentsDef.fragment((h, forId: string, length: number, max: number) =>
  h.span.attr('data-agent-counter', forId).class(styles.aside).children(counter(length, max)),
)

/** Name and handle on one line, the tile's look on the next, then the one-line description. */
const identityRows = AgentsDef.fragment((h, model: AgentsModel) => {
  const draft = model.draft
  const problems = problemsOf(draft, model.creating)
  const locked = !model.creating
  const slot = AgentTones.of({ handle: saveInputOf(draft, model.creating).handle, tone: draft.tone })
  const handleInput = h.input
    .attr('id', 'agent-handle')
    .attr('data-agent-field', 'handle')
    .attr('aria-label', 'Handle')
    .attr('maxlength', '32')
    .attr('autocomplete', 'off')
    .attr('autocapitalize', 'none')
    .attr('spellcheck', 'false')
    .attr('placeholder', handleFrom(draft.name === '' ? 'agent' : draft.name))
    .attr('aria-invalid', String(problems.handle !== undefined && model.revealed))
    .class(classes(styles.input, styles.mono, styles.handleInput))
    .value(locked ? `@${draft.handle}` : draft.handle)
    .on('input', ({ value }) => AgentsMessage.TypedHandle({ value }))
  return [
    formRow(
      h,
      h.label.attr('for', 'agent-name').children('Name'),
      h.div.class(styles.inline).children(
        h.input
          .attr('id', 'agent-name')
          .attr('data-agent-field', 'name')
          .attr('maxlength', String(agentLimits.name))
          .attr('autocomplete', 'off')
          .attr('placeholder', 'Code reviewer')
          .attr('aria-invalid', String(problems.name !== undefined && model.revealed))
          .class(classes(styles.input, styles.grow))
          .value(draft.name)
          .on('input', ({ value }) => AgentsMessage.TypedName({ value })),
        locked
          ? handleInput.attr('readonly', '').attr('data-tip', 'Mentions point at the handle, so it stays fixed').attr('data-agent-locked', '')
          : handleInput,
      ),
      problemLine(h, 'name', problems.name, model.revealed),
      problemLine(h, 'handle', problems.handle, model.revealed),
      h.div.class(styles.meta).children(counterLine(h, 'agent-name', draft.name.length, agentLimits.name)),
    ),
    formRow(
      h,
      h.span.attr('id', 'agent-look-label').children('Look'),
      h.div.class(styles.look).children(
        h.div
          .attr('role', 'radiogroup')
          .attr('aria-labelledby', 'agent-look-label')
          .attr('aria-label', 'Glyph')
          .class(styles.glyphRow)
          .children(
            ...glyphChoices.map(glyph =>
              h.button
                .key(`glyph-${glyph}`)
                .attr('type', 'button')
                .attr('role', 'radio')
                .attr('aria-checked', String(draft.glyph === glyph))
                .attr('aria-label', glyph === '' ? 'First letter' : glyph)
                .attr('data-tip', glyph === '' ? 'First letter' : glyph)
                .attr('data-agent-glyph-choice', glyph === '' ? 'letter' : glyph)
                .class(styles.glyphChoice)
                .on('click', AgentsMessage.PickedGlyph({ glyph }))
                .children(glyphTile(h, glyph, draft.name === '' ? 'A' : draft.name, slot, false)),
            ),
          ),
        h.div
          .attr('role', 'radiogroup')
          .attr('aria-label', 'Colour')
          .class(styles.swatches)
          .children(
            ...toneSwatches.map((swatch, index) =>
              h.button
                .key(`tone-${String(index)}`)
                .attr('type', 'button')
                .attr('role', 'radio')
                .attr('aria-checked', String(slot === index))
                .attr('aria-label', `${toneNames[index] ?? ''}${draft.tone === null && slot === index ? ' (default)' : ''}`)
                .attr('data-agent-tone', String(index))
                .attr('data-tip', toneNames[index] ?? '')
                .class(classes(styles.swatch, swatch))
                .on('click', AgentsMessage.PickedTone({ tone: draft.tone === null || draft.tone !== index ? index : null })),
            ),
          ),
      ),
    ),
    formRow(
      h,
      h.label.attr('for', 'agent-description').children('Description'),
      h.input
        .attr('id', 'agent-description')
        .attr('data-agent-field', 'description')
        .attr('maxlength', String(agentLimits.description))
        .attr('placeholder', 'What you would ask it for')
        .class(styles.input)
        .value(draft.description)
        .on('input', ({ value }) => AgentsMessage.TypedDescription({ value })),
    ),
  ]
})

const briefRow = AgentsDef.fragment((h, model: AgentsModel) =>
  formRow(
    h,
    h.label.attr('for', 'agent-instructions').children('Instructions'),
    h.textarea
      .attr('id', 'agent-instructions')
      .attr('data-agent-field', 'instructions')
      .attr('maxlength', String(agentLimits.instructions))
      .attr('rows', '6')
      .attr('placeholder', 'Role, constraints, the shape of a good answer')
      .class(styles.textarea)
      .value(model.draft.instructions)
      .on('input', ({ value }) => AgentsMessage.TypedInstructions({ value })),
    h.div.class(styles.meta).children(counterLine(h, 'agent-instructions', model.draft.instructions.length, agentLimits.instructions)),
  ),
)

/** A small square button (↑, ↓, ×) on a route row. */
const routeButton = AgentsDef.fragment(
  (h, attr: string, index: number | string, label: string, icon: keyof typeof chromeMasks, message: AgentsMessage, disabled: boolean) =>
    h.button
      .attr('type', 'button')
      .attr(attr, String(index))
      .attr('aria-label', label)
      .attr('data-tip', label)
      .attr('disabled', disabled ? '' : undefined)
      .class(styles.iconButton)
      .on('click', message)
      .children(chromeIcon(h, icon)),
)

/** An account's name, or its id with a note when this installation does not have it. */
const accountNameOf = (model: AgentsModel) => (id: string) => model.accounts.find(account => account.id === id)?.name ?? `${id} (not here)`

/** `spent until 14:20`, `signed out`: a skip's short reason and, when known, the time it comes back. */
const whyText = (skip: { readonly reason: string; readonly until: number | null }) =>
  skip.until === null ? skip.reason : `${skip.reason} until ${new Date(skip.until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`

/** Why the plan skips `account` on route `index`, or `''`. */
const skipOf = (model: AgentsModel, index: number, account: string) => {
  const skip = model.plan?.skipped.find(entry => entry.account === account && plannedIndex(model, entry.route) === index)
  return skip === undefined ? '' : whyText(skip)
}

/** The call the plan makes for `account` on route `index`, if it makes one. */
const attemptOf = (model: AgentsModel, index: number, account: string) =>
  model.plan?.attempts.find(attempt => attempt.account === account && plannedIndex(model, attempt.route) === index)

/** The account route `index` tries first right now, or `''`. */
const nextOf = (model: AgentsModel, index: number) => model.plan?.attempts.find(attempt => plannedIndex(model, attempt.route) === index)?.account ?? ''

/** The draft index of the `planned`-th switched-on route: the plan numbers only the routes it was given. */
const plannedIndex = (model: AgentsModel, planned: number) => {
  const indexes = model.draft.routes.flatMap((route, index) => (route.enabled ? [index] : []))
  return indexes[planned] ?? -1
}

/**
 * Who pays for one route (owner, 2026-12-07: "any account for this model, or these accounts in any order, in this order,
 * or this one first then the rest"). The chip names the choice; its popover is OpenRouter's provider order and Portkey's
 * load-balanced targets as one checklist: Any account, or the accounts checked, numbered and movable while "Keep this
 * order" is on (else best first, by quota left), and "Then any other" to go on with the rest.
 */
const accountChip = AgentsDef.fragment((h, model: AgentsModel, route: Route, index: number, accounts: ReadonlyArray<PayingAccount>) => {
  const menuId = `route-account-${String(index)}`
  const pick = pickOf(route.account)
  const short = distinctNames(accounts)
  const label = accountLabel(route.account, id => short.get(id) ?? accountNameOf(model)(id))
  const warned = pick.ids.some(id => skipOf(model, index, id) !== '')
  const edit = (change: AccountEdit, account = '') => AgentsMessage.EditedRouteAccount({ index, edit: change, account })
  const check = (checked: boolean, shape: 'box' | 'radio') =>
    h.span
      .attr('aria-hidden', 'true')
      .attr('data-checked', String(checked))
      .attr('data-shape', shape)
      .class(styles.check)
      .children(checked ? '✓' : '')
  const ordered = pick.order === 'listed' && pick.ids.length > 1
  const toggle = (options: {
    readonly id: string
    readonly on: boolean
    readonly label: string
    readonly disabled: boolean
    readonly message: AgentsMessage
  }) =>
    h.button
      .attr('type', 'button')
      .attr('role', 'switch')
      .attr('aria-checked', String(options.on))
      .attr('data-route-account-toggle', options.id)
      .attr('disabled', options.disabled ? '' : undefined)
      .class(styles.accountRow)
      .on('click', options.message)
      .children(h.span.class(styles.accountName).children(options.label), h.span.class(styles.track).attr('aria-hidden', 'true'))
  return h.span
    .attr('data-route-account', String(index))
    .class(styles.routeAccount)
    .children(
      Popover(h, {
        key: menuId,
        props: { open: model.menu === menuId, id: menuId, triggerId: `${menuId}-chip`, side: 'bottom', align: 'start', sideOffset: 4, collisionPadding: 8 },
        onEmit: {
          RequestedOpen: () => AgentsMessage.ToggledMenu({ menu: menuId, open: true }),
          RequestedClose: () => AgentsMessage.ToggledMenu({ menu: menuId, open: false }),
          Settled: () => undefined,
        },
        view: popover => {
          const portal = popover.portal(h.dialog.class(styles.floating))
          return h.span.children(
            popover.trigger({
              element: h.button
                .attr('id', `${menuId}-chip`)
                .attr('type', 'button')
                .attr('aria-label', `Who pays for ${route.model}: ${label}`)
                .attr('data-route-account-chip', String(index))
                .attr('data-route-warning', String(warned))
                .class(styles.accountChip)
                .children(h.span.class(truncate).children(label), h.span.class(styles.chevron).attr('aria-hidden', 'true').children('▾')),
            }),
            ...(portal === undefined
              ? []
              : [
                  portal.children(
                    popover.positioner(h.div.class(styles.floating)).children(
                      popover
                        .popup(h.div)
                        .attr('aria-label', `Accounts paying for ${route.model}`)
                        .attr('data-route-account-popover', String(index))
                        .class(styles.accountPopover)
                        .children(
                          h.button
                            .attr('type', 'button')
                            .attr('role', 'menuitemradio')
                            .attr('aria-checked', String(pick.ids.length === 0))
                            .attr('data-route-account-any', String(index))
                            .class(styles.accountRow)
                            .on('click', edit('any'))
                            .children(check(pick.ids.length === 0, 'radio'), h.span.class(styles.accountName).children('Any account')),
                          h.div.class(styles.popoverRule).attr('aria-hidden', 'true'),
                          ...accounts.map(account => {
                            const at = pick.ids.indexOf(account.id)
                            const checked = at >= 0
                            const why = skipOf(model, index, account.id)
                            const left = attemptOf(model, index, account.id)?.left ?? null
                            const detail = why !== '' ? why : left === null ? '' : `${String(Math.round(left))}% left`
                            return h.div
                              .key(account.id)
                              .class(styles.accountLine)
                              .children(
                                h.button
                                  .attr('type', 'button')
                                  .attr('role', 'menuitemcheckbox')
                                  .attr('aria-checked', String(checked))
                                  .attr('data-route-account-option', account.id)
                                  .class(styles.accountRow)
                                  .on('click', edit('toggle', account.id))
                                  .children(
                                    check(checked, 'box'),
                                    h.span.class(styles.accountText).children(
                                      h.span.class(truncate).children(account.name),
                                      detail === ''
                                        ? []
                                        : h.span
                                            .attr('data-warning', String(why !== ''))
                                            .class(styles.accountWhy)
                                            .children(detail),
                                    ),
                                    nextOf(model, index) === account.id
                                      ? h.span.attr('data-route-account-next', '').class(styles.nextTag).children('next')
                                      : [],
                                    ordered && checked ? h.span.class(styles.accountRank).children(String(at + 1)) : [],
                                  ),
                                ordered && checked
                                  ? [
                                      routeButton(h, 'data-route-account-up', account.id, `Move ${account.name} up`, 'up', edit('up', account.id), at === 0),
                                      routeButton(
                                        h,
                                        'data-route-account-down',
                                        account.id,
                                        `Move ${account.name} down`,
                                        'down',
                                        edit('down', account.id),
                                        at === pick.ids.length - 1,
                                      ),
                                    ]
                                  : [],
                              )
                          }),
                          h.div.class(styles.popoverRule).attr('aria-hidden', 'true'),
                          toggle({ id: 'order', on: pick.order === 'listed', label: 'Keep this order', disabled: pick.ids.length < 2, message: edit('order') }),
                          toggle({
                            id: 'rest',
                            on: pick.rest === 'any',
                            label: 'Then any other account',
                            disabled: pick.ids.length === 0,
                            message: edit('rest'),
                          }),
                        ),
                    ),
                  ),
                ]),
          )
        },
      }),
    )
})

/** `deepseek-v4.1-flash` for `opencode-go/deepseek-v4.1-flash`: the route list already names the provider. */
const shortModel = (id: string) => id.slice(id.indexOf('/') + 1)

/**
 * "Likely next" (council round 2: a preview, since quotas move): the call the routes start with right now and the
 * accounts they skip, opening on every planned call in order. Read from `models.routes`, never computed here.
 */
const planLine = AgentsDef.fragment((h, model: AgentsModel) => {
  const plan = model.plan
  const first = plan?.attempts[0]
  if (plan === null) return null
  const nameOf = accountNameOf(model)
  const via = (attempt: { readonly model: string; readonly account: string | null }) =>
    attempt.account === null ? shortModel(attempt.model) : `${shortModel(attempt.model)} via ${nameOf(attempt.account)}`
  const skipped = [...new Map(plan.skipped.map(skip => [skip.account, skip])).values()]
  const summary = first === undefined ? 'Nothing can run now' : `Likely next: ${via(first)}`
  const note = skipped
    .slice(0, 2)
    .map(skip => `${nameOf(skip.account)} ${whyText(skip)}`)
    .join(' · ')
  return h.div.attr('data-agent-plan', '').children(
    h.button
      .attr('type', 'button')
      .attr('aria-expanded', String(model.planOpen))
      .attr('data-agent-plan-toggle', '')
      .class(styles.planLine)
      .on('click', AgentsMessage.ToggledPlan())
      .children(h.span.children(summary), note === '' ? [] : h.span.children(`· ${note}`)),
    model.planOpen &&
      h.ol
        .attr('data-agent-plan-list', '')
        .class(styles.planList)
        .children(
          ...plan.attempts.map(attempt => h.li.children(via(attempt))),
          ...skipped.map(skip => h.li.attr('data-agent-plan-skip', skip.account).children(`${nameOf(skip.account)}: ${whyText(skip)}`)),
        ),
  )
})

/**
 * The models it runs on, in order (Cursor's per-mode model list, VS Code's ordered setting rows): the first is its own
 * model, the next ones take over when the one before is rate-limited or down. A fallback can be switched off without
 * losing its place; a provider with several API-key accounts lets each row pick who pays.
 */
const routesRow = AgentsDef.fragment((h, model: AgentsModel) => {
  const routes = model.draft.routes
  const providerOf = (id: string) => id.split('/')[0] ?? ''
  const groups = fallbackGroups({ models: model.models, accounts: model.accounts, routes, query: model.routeQuery })
  const offered = groups.flatMap(group => group.rows)
  const items = offered.map(row => ({ value: row.value, label: row.model }))
  const add = Combobox(h, {
    key: 'agent-add-model',
    props: {
      open: model.menu === 'add-model',
      inputValue: model.routeQuery,
      items,
      filteredItems: items,
      value: null,
      inputInPopup: true,
      autoHighlight: true,
      id: 'agent-add-model',
      side: 'bottom',
      align: 'start',
      sideOffset: 4,
    },
    onEmit: {
      Picked: ({ value }) => {
        const row = offered.find(each => each.value === value)
        return row === undefined ? undefined : AgentsMessage.AddedRoute({ model: row.model, account: row.account })
      },
      RequestedInputValue: ({ inputValue, reason }) => (reason === 'input-change' ? AgentsMessage.TypedRouteQuery({ value: inputValue }) : undefined),
      RequestedOpen: () => AgentsMessage.ToggledMenu({ menu: 'add-model', open: true }),
      RequestedClose: ({ reason }) => (reason === 'none' ? undefined : AgentsMessage.ToggledMenu({ menu: 'add-model', open: false })),
      Highlighted: () => undefined,
      Settled: () => undefined,
    },
    view: combobox =>
      h.span.children(
        combobox
          .trigger(h.button)
          .attr('type', 'button')
          .attr('data-agent-action', 'add-model')
          .class(buttonClasses.ghostSm)
          .children(chromeIcon(h, 'plus'), routes.length === 0 ? 'Pick a model' : 'Add a fallback'),
        combobox.positioner(h.div.class(headerChip.positioner)).children(
          combobox
            .popup(h.div.class(classes(headerChip.popup, styles.modelMenu)))
            .attr('data-agent-add-menu', '')
            .children(
              combobox
                .input(h.input)
                .attr('id', 'agent-add-model-search')
                .attr('aria-label', 'Search models and accounts')
                .attr('placeholder', 'Search models…')
                .attr('autocomplete', 'off')
                .attr('spellcheck', 'false')
                .attr('data-agent-add-search', '')
                .class(styles.routeSearch),
              combobox.list(h.div.class(styles.routeList)).children(
                ...groups.flatMap(group => [
                  h.div.class(styles.routeHeading).attr('aria-hidden', 'true').attr('data-agent-add-group', group.key).children(group.title),
                  ...group.rows.map(row =>
                    combobox
                      .item({ element: h.div, value: row.value })
                      .class(headerChip.entry)
                      .attr('data-agent-add-option', row.value)
                      .attr('aria-label', `${row.model}, ${group.title}`)
                      // The heading names the account and so the provider: the row keeps the model's own name.
                      .children(h.span.class(truncate).children(row.model.slice(row.model.indexOf('/') + 1))),
                  ),
                ]),
              ),
              offered.length === 0 && h.p.class(styles.quiet).attr('data-agent-add-empty', '').children('No model matches.'),
            ),
        ),
      ),
  })
  return formRow(
    h,
    h.span.attr('id', 'agent-models-label').children('Models'),
    routes.length === 0
      ? null
      : h.ol
          .attr('aria-labelledby', 'agent-models-label')
          .attr('data-agent-routes', '')
          .class(styles.routes)
          .children(
            ...routes.map((route, index) => {
              const accounts = model.accounts.filter(account => account.provider === providerOf(route.model))
              const primary = index === 0
              return h.li
                .key(`route-${JSON.stringify(route.account)}|${route.model}`)
                .attr('data-agent-route', String(index))
                .attr('data-route-model', route.model)
                .attr('data-route-enabled', String(route.enabled))
                .class(styles.route)
                .children(
                  h.span.class(styles.routeOrder).children(String(index + 1)),
                  // With an account chip naming the provider's accounts, the row keeps the model's own name; the tip has the id.
                  h.span
                    .class(classes(styles.routeModel, truncate))
                    .attr('data-tip', route.model)
                    .attr('data-tip-when', accounts.length === 0 ? 'cut' : undefined)
                    .children(accounts.length === 0 ? route.model : shortModel(route.model)),
                  accounts.length === 0 ? [] : accountChip(h, model, route, index, accounts),
                  primary
                    ? h.span.attr('data-route-primary', '').class(styles.routeTag).children('Primary')
                    : h.button
                        .attr('type', 'button')
                        .attr('role', 'switch')
                        .attr('aria-checked', String(route.enabled))
                        .attr('aria-label', `Use ${route.model} as a fallback`)
                        .attr('data-route-switch', String(index))
                        .class(styles.switchTarget)
                        .on('click', AgentsMessage.ToggledRoute({ index }))
                        .children(h.span.class(styles.track).attr('aria-hidden', 'true')),
                  routeButton(h, 'data-route-up', index, `Move ${route.model} up`, 'up', AgentsMessage.MovedRoute({ index, delta: -1 }), index === 0),
                  routeButton(
                    h,
                    'data-route-down',
                    index,
                    `Move ${route.model} down`,
                    'down',
                    AgentsMessage.MovedRoute({ index, delta: 1 }),
                    index === routes.length - 1,
                  ),
                  routeButton(h, 'data-route-remove', index, `Remove ${route.model}`, 'close', AgentsMessage.RemovedRoute({ index }), false),
                )
            }),
          ),
    planLine(h, model),
    add,
  )
})

/** The harness that runs it: notrecode's own loop, or an installed CLI runtime (Settings › Harnesses lists them). */
const harnessRow = AgentsDef.fragment((h, model: AgentsModel) => {
  const draft = model.draft
  return formRow(
    h,
    h.span.children('Harness'),
    SelectField(h, {
      key: 'agent-harness',
      props: {
        id: 'agent-harness',
        label: 'Harness',
        value: draft.harness,
        placeholder: 'NOTREcode',
        options: [
          { value: '', label: 'NOTREcode' },
          ...model.cli.map(harness => ({ value: harness.id, label: harness.name ?? harness.id })),
          ...(draft.harness === '' || model.cli.some(harness => harness.id === draft.harness)
            ? []
            : [{ value: draft.harness, label: `${draft.harness} (not installed)` }]),
        ],
        wide: true,
      },
      onEmit: ({ value }) => AgentsMessage.PickedHarness({ value }),
    }),
  )
})

/** Its reasoning effort and its policy (the agent preset that limits its tools), side by side. */
const runRow = AgentsDef.fragment((h, model: AgentsModel) => {
  const draft = model.draft
  const presetOptions = [
    { value: '', label: 'All tools' },
    ...model.presets.map(preset => ({ value: preset.id, label: preset.name })),
    ...(draft.preset === '' || model.presets.some(preset => preset.id === draft.preset) ? [] : [{ value: draft.preset, label: `${draft.preset} (not found)` }]),
  ]
  return formRow(
    h,
    h.span.children('Runs with'),
    h.div.class(styles.inline).children(
      h.span.class(styles.grow).children(
        SelectField(h, {
          key: 'agent-effort',
          props: {
            id: 'agent-effort',
            label: 'Reasoning',
            value: draft.reasoningEffort,
            placeholder: 'Default reasoning',
            options: [{ value: '', label: 'Default reasoning' }, ...efforts.map(effort => ({ value: effort, label: `${effort} reasoning` }))],
            wide: true,
          },
          onEmit: ({ value }) => AgentsMessage.PickedEffort({ value }),
        }),
      ),
      h.span.class(styles.grow).children(
        SelectField(h, {
          key: 'agent-preset',
          props: { id: 'agent-preset', label: 'Policy', value: draft.preset, placeholder: 'All tools', options: presetOptions, wide: true },
          onEmit: ({ value }) => AgentsMessage.PickedPreset({ value }),
        }),
      ),
    ),
  )
})

const saveBar = AgentsDef.fragment((h, model: AgentsModel) => {
  const handle = saveInputOf(model.draft, model.creating).handle
  const count = Object.keys(problemsOf(model.draft, model.creating)).length
  const text =
    count > 0 && model.revealed
      ? count === 1
        ? 'Fix 1 field to save'
        : `Fix ${String(count)} fields to save`
      : model.creating
        ? `Creates @${handle}`
        : 'Unsaved changes'
  return h.div
    .attr('role', 'region')
    .attr('aria-label', 'Save changes')
    .attr('data-agent-save-bar', '')
    .class(styles.saveBar)
    .children(
      h.span.class(classes(styles.saveText, truncate)).children(text),
      Button(h, { props: { type: 'button', disabled: model.busy }, onPress: AgentsMessage.ClickedDiscard() })
        .attr('data-agent-action', 'discard')
        .class(buttonClasses.ghostSm)
        .children(model.creating ? 'Cancel' : 'Discard'),
      Button(h, { props: { type: 'button', disabled: model.busy }, onPress: AgentsMessage.ClickedSave() })
        .attr('data-agent-action', 'save')
        .attr('aria-busy', String(model.busy))
        .class(buttonClasses.primarySm)
        .children(model.creating ? 'Create agent' : 'Save'),
    )
})

const threadsView = AgentsDef.fragment((h, model: AgentsModel, agent: AgentInfo) => {
  if (model.usage === null) return h.p.attr('aria-busy', 'true').class(styles.empty).children('Reading the threads…')
  if (model.usage.threads.length === 0)
    return h.div
      .class(styles.empty)
      .attr('data-agent-threads-empty', '')
      .children(
        h.p.children(`No threads yet. Threads @${agent.id} starts are listed here and stay after a restart.`),
        Button(h, { props: { type: 'button' }, onPress: AgentsMessage.ClickedStart({ handle: agent.id }) })
          .class(buttonClasses.secondarySm)
          .children('Start thread'),
      )
  return h.div
    .attr('role', 'list')
    .attr('aria-label', 'Threads started')
    .class(styles.list)
    .children(
      ...model.usage.threads.map(thread =>
        Link.on(
          h.button.key(thread.threadId).attr('type', 'button').attr('role', 'listitem').attr('data-agent-thread', thread.threadId).class(styles.itemRow),
          { as: 'button', activate: intent => AgentsMessage.ClickedThread({ threadId: thread.threadId, intent }) },
        ).children(
          h.span.class(truncate).children(thread.title === '' ? 'Untitled thread' : thread.title),
          h.span
            .class(styles.facts)
            .attr('data-tip', TextKit.timestamp({ at: thread.lastRunAt }))
            .children(TextKit.age({ now: model.now, at: thread.lastRunAt, style: 'row' })),
        ),
      ),
    )
})

const eventWords = {
  created: 'Created',
  edited: 'Edited',
  enabled: 'Turned on',
  disabled: 'Turned off',
  removed: 'Removed',
  thread: 'Started a thread',
} satisfies Record<AgentEvent['kind'], string>

const eventsView = AgentsDef.fragment((h, model: AgentsModel, agent: AgentInfo) => {
  if (model.events === null) return h.p.attr('aria-busy', 'true').class(styles.empty).children('Reading the history…')
  if (model.events.length === 0)
    return h.p
      .attr('data-agent-events-empty', '')
      .class(styles.empty)
      .children(`No history yet: saving @${agent.id}, turning it on or off and its threads are listed here.`)
  return h.ul
    .attr('aria-label', 'Events')
    .class(styles.list)
    .children(
      ...model.events.map(event =>
        h.li
          .key(String(event.id))
          .attr('data-agent-event', event.kind)
          .class(styles.itemRow)
          .children(
            h.span.class(truncate).children(h.span.class(styles.eventKind).children(eventWords[event.kind]), event.detail === '' ? '' : ` · ${event.detail}`),
            h.span
              .class(styles.facts)
              .attr('data-tip', TextKit.timestamp({ at: event.at }))
              .children(TextKit.age({ now: model.now, at: event.at, style: 'row' })),
          ),
      ),
    )
})

const presetStateChips = {
  builtin: 'Built in',
  home: 'Edited',
  project: 'Project',
  config: 'Config',
} satisfies Record<PresetRow['source'], string>

/** What a preset allows and never has, as counts: the full patterns are the editor's job, not a row's. */
const presetFilterOf = (preset: PresetRow): string => {
  const tools = preset.tools === 'inherit' ? null : preset.tools
  if (tools === null) return 'All tools'
  const allows = (tools.allow ?? []).length
  const denies = (tools.deny ?? []).length
  const rules = (tools.rules ?? []).length
  const parts = [
    ...(allows === 0 ? [] : [`${TextKit.plural({ count: allows, one: 'tool', many: 'tools' })} kept`]),
    ...(denies === 0 ? [] : [`${TextKit.plural({ count: denies, one: 'tool', many: 'tools' })} never`]),
    ...(rules === 0 ? [] : [`${TextKit.plural({ count: rules, one: 'refused call', many: 'refused calls' })}`]),
  ]
  return parts.length === 0 ? 'All tools' : parts.join(' · ')
}

/**
 * One tool preset in the list, on the row grid the agents use: name, description and state on the left, the operations
 * that shape it on the right. No tool pattern is drawn: patterns are long, the counts say how narrow a preset is, and
 * the editor is where they are read.
 */
const presetRowView = AgentsDef.fragment((h, model: AgentsModel, preset: PresetRow) => {
  const hidden = preset.active === 'disabled'
  const edited = preset.source !== 'builtin'
  return h.li
    .key(preset.id)
    .attr('data-preset', preset.id)
    .attr('data-preset-active', preset.active)
    .class(styles.presetItem)
    .children(
      h.button
        .attr('type', 'button')
        .attr('data-preset-open', preset.id)
        .class(styles.presetOpen)
        .on('click', AgentsMessage.ClickedPreset({ id: preset.id }))
        .children(
          h.span.class(styles.presetTitleRow).children(
            h.span.class(styles.presetRowName).children(preset.name),
            h.span
              .attr('data-preset-badge', edited ? 'edited' : 'builtin')
              .class(styles.presetState)
              .children(hidden ? 'Hidden' : presetStateChips[preset.source]),
            h.span.class(styles.facts).children(presetFilterOf(preset)),
          ),
          h.span.class(styles.presetDescription).children(preset.description),
        ),
      h.div.class(styles.headActions).children(
        hidden
          ? Button(h, { props: { type: 'button', disabled: model.busy }, onPress: AgentsMessage.ClickedEnablePreset({ id: preset.id }) })
              .attr('data-preset-action', `enable-${preset.id}`)
              .class(buttonClasses.secondarySm)
              .children('Enable')
          : Button(h, { props: { type: 'button', disabled: model.busy }, onPress: AgentsMessage.ClickedDisablePreset({ id: preset.id }) })
              .attr('data-preset-action', `disable-${preset.id}`)
              .attr('data-tip', 'Hide it from every choice without deleting it')
              .class(buttonClasses.ghostSm)
              .children('Hide'),
        edited &&
          Button(h, { props: { type: 'button', disabled: model.busy }, onPress: AgentsMessage.ClickedResetPreset({ id: preset.id }) })
            .attr('data-preset-action', `reset-${preset.id}`)
            .class(buttonClasses.ghostSm)
            .children('Reset'),
      ),
    )
})

/** The Tool presets tab: the list of presets, or the editor of one (a new one, an edit of a built-in that writes a copy). */
const presetsView = AgentsDef.fragment((h, model: AgentsModel) => {
  if (model.presetSelected === '' && !model.presetCreating)
    return h.div.class(styles.field).children(
      h.div.class(styles.editorHead).children(
        h.div
          .class(styles.editorTitle)
          .children(
            h.h2.attr('data-agent-presets-title', '').class(styles.editorName).children('Tool presets'),
            h.p.class(styles.facts).children('Built-ins are defaults: editing one writes your copy, and Reset brings it back.'),
          ),
        Button(h, { props: { type: 'button', disabled: model.busy }, onPress: AgentsMessage.ClickedNewPreset() })
          .attr('data-preset-action', 'new')
          .class(buttonClasses.primarySm)
          .children(chromeIcon(h, 'plus'), 'New preset'),
      ),
      model.presetRows.length === 0
        ? h.p.attr('data-preset-empty', '').class(styles.empty).children('No preset yet. All agents run with every tool.')
        : h.ul
            .attr('aria-label', 'Tool presets')
            .attr('data-preset-list', '')
            .class(styles.routes)
            .children(...model.presetRows.map(preset => presetRowView(h, model, preset))),
    )
  const base = model.presetRows.find(preset => preset.id === model.presetSelected)
  if (!model.presetCreating && base === undefined)
    return h.p.class(styles.empty).children(`The preset ${model.presetSelected} was removed, perhaps from another window or by an agent tool.`)
  const draft = model.presetDraft
  const dirty = draft.name !== model.presetBase.name || presetDraftOfLike(draft) !== presetDraftOfLike(model.presetBase)
  const editing = model.presetCreating ? undefined : base
  // Reset and Delete act on a person's copy: the built-in it shadows is the default, and Reset brings it back.
  const copied = editing !== undefined && (editing.source === 'home' || editing.source === 'project')
  const where =
    editing === undefined
      ? 'A new preset'
      : editing.source === 'builtin'
        ? 'Editing it writes your copy; the built-in stays the default'
        : `Saved in ${editing.source}`
  return h.div.class(styles.field).children(
    Button(h, { props: { type: 'button' }, onPress: AgentsMessage.ClickedPresetBack() })
      .attr('data-agent-back', '')
      .attr('data-preset-back', '')
      .class(buttonClasses.ghostSm)
      .children(chromeIcon(h, 'back'), 'All presets'),
    h.div.class(styles.editorHead).children(
      h.div.class(styles.editorTitle).children(
        h.h2
          .attr('data-agent-title', '')
          .class(styles.editorName)
          .children(
            model.presetCreating
              ? draft.name.trim() === ''
                ? 'New preset'
                : draft.name
              : `${base?.name ?? ''}${base?.source === 'builtin' ? '' : ' (edited)'}`,
          ),
        h.p.attr('data-agent-facts', '').class(styles.facts).children(where),
      ),
      h.div.class(styles.headActions).children(
        editing !== undefined &&
          Button(h, { props: { type: 'button' }, onPress: AgentsMessage.ClickedDuplicatePreset({ id: editing.id }) })
            .attr('data-preset-action', 'duplicate')
            .class(buttonClasses.secondarySm)
            .children('Duplicate'),
        copied &&
          Button(h, { props: { type: 'button', disabled: model.busy }, onPress: AgentsMessage.ClickedResetPreset({ id: editing.id }) })
            .attr('data-preset-action', 'reset')
            .attr('data-tip', 'Delete this copy: the built-in comes back')
            .class(buttonClasses.ghostSm)
            .children('Reset'),
      ),
    ),
    h.div.class(styles.form).children(
      formRow(
        h,
        h.label.attr('for', 'preset-name').children('Name'),
        h.div.class(styles.inline).children(
          h.input
            .attr('id', 'preset-name')
            .attr('data-agent-field', 'preset-name')
            .attr('maxlength', String(agentLimits.name))
            .attr('placeholder', 'Reviewer')
            .attr('aria-invalid', String(draft.name.trim() === ''))
            .class(classes(styles.input, styles.presetName))
            .value(draft.name)
            .on('input', ({ value }) => AgentsMessage.TypedPresetName({ value })),
          h.input
            .attr('id', 'preset-description')
            .attr('data-agent-field', 'preset-description')
            .attr('aria-label', 'Description')
            .attr('placeholder', 'What it does')
            .class(classes(styles.input, styles.grow))
            .value(draft.description)
            .on('input', ({ value }) => AgentsMessage.TypedPresetDescription({ value })),
        ),
      ),
      formRow(
        h,
        h.label.attr('for', 'preset-allow').children('Keeps'),
        h.textarea
          .attr('id', 'preset-allow')
          .attr('data-agent-field', 'preset-allow')
          .attr('rows', '5')
          .attr('placeholder', 'fs.read\nfs.grep\ncode.*')
          .class(styles.textarea)
          .value(draft.allow)
          .on('input', ({ value }) => AgentsMessage.TypedPresetAllow({ value })),
      ),
      formRow(
        h,
        h.label.attr('for', 'preset-deny').children('Never'),
        h.textarea
          .attr('id', 'preset-deny')
          .attr('data-agent-field', 'preset-deny')
          .attr('rows', '5')
          .attr('placeholder', 'fs.*\nshell.*')
          .class(styles.textarea)
          .value(draft.deny)
          .on('input', ({ value }) => AgentsMessage.TypedPresetDeny({ value })),
      ),
    ),
    h.div.class(styles.headActions).children(
      Button(h, { props: { type: 'button', disabled: model.busy || draft.name.trim() === '' || !dirty }, onPress: AgentsMessage.ClickedSavePreset() })
        .attr('data-preset-action', 'save')
        .class(buttonClasses.primarySm)
        .children(model.presetCreating ? 'Create preset' : 'Save'),
      copied &&
        Button(h, { props: { type: 'button', disabled: model.busy }, onPress: AgentsMessage.ClickedDeletePreset({ id: editing.id }) })
          .attr('data-preset-action', 'delete')
          .class(buttonClasses.ghostSm)
          .children('Delete'),
    ),
  )
})

/** A draft compared field by field, so Save is off while nothing changed. */
const presetDraftOfLike = (draft: PresetDraft) => `${draft.name}\u0000${draft.description}\u0000${draft.allow}\u0000${draft.deny}`

const tabButton = AgentsDef.fragment((h, model: AgentsModel, tab: Tab, label: string, count: number | null) =>
  h.button
    .attr('type', 'button')
    .attr('role', 'tab')
    .attr('aria-selected', String(model.tab === tab))
    .attr('data-agent-tab', tab)
    .class(styles.tab)
    .on('click', AgentsMessage.ClickedTab({ tab }))
    .children(label, count === null ? [] : h.span.class(styles.tabCount).children(String(count))),
)

/** The panel below the header and the tab strip: the preset list's own view, or the agent's tab. */
const agentEditorTabs = AgentsDef.fragment((h, model: AgentsModel, agent: AgentInfo | undefined) => {
  if (agent === undefined && model.creating) return agentSettingsPanel(h, model)
  if (agent === undefined || model.tab === 'presets') return presetsView(h, model)
  switch (model.tab) {
    case 'threads':
      return h.div
        .attr('role', 'tabpanel')
        .attr('data-agent-panel', 'threads')
        .children(threadsView(h, model, agent))
    case 'events':
      return h.div
        .attr('role', 'tabpanel')
        .attr('data-agent-panel', 'events')
        .children(eventsView(h, model, agent))
    case 'settings':
      return agentSettingsPanel(h, model)
  }
})

/** The agent editor's form: what the agent is, its brief, its routes, its harness, its policy and the save bar. */
const agentSettingsPanel = AgentsDef.fragment((h, model: AgentsModel) =>
  h.div
    .attr('role', 'tabpanel')
    .attr('data-agent-panel', 'settings')
    .class(styles.form)
    .children(
      ...identityRows(h, model),
      briefRow(h, model),
      routesRow(h, model),
      harnessRow(h, model),
      runRow(h, model),
      isDirty(model) ? saveBar(h, model) : [],
    ),
)

const editorView = AgentsDef.fragment((h, model: AgentsModel) => {
  // The panel is in its Tool presets view: the same header, the preset list or editor below it.
  if (model.presetCreating || model.presetSelected !== '') return h.div.class(styles.field).children(presetsView(h, model))
  const agent = model.creating ? undefined : agentOf(model, model.selected)
  if (!model.creating && agent === undefined)
    return h.p.class(styles.empty).children(`@${model.selected} was removed, perhaps from another window or by an agent tool.`)
  const name = model.creating ? (model.draft.name.trim() === '' ? 'New agent' : model.draft.name) : (agent?.name ?? model.selected)
  const handle = saveInputOf(model.draft, model.creating).handle
  const usage = model.usage
  const facts = model.creating
    ? `@${handle} · not saved yet`
    : `@${model.selected} · ${TextKit.plural({ count: usage?.total ?? 0, one: 'thread' })}${usage?.lastUsedAt === null || usage?.lastUsedAt === undefined ? '' : ` · used ${TextKit.age({ now: model.now, at: usage.lastUsedAt, style: 'detail' })}`}`
  return h.div.class(styles.field).children(
    Button(h, { props: { type: 'button' }, onPress: AgentsMessage.ClickedBack() })
      .attr('data-agent-back', '')
      .class(classes(buttonClasses.ghostSm, styles.back))
      .children(chromeIcon(h, 'back'), 'All agents'),
    h.div.class(styles.editorHead).children(
      h.div.class(styles.editorTitle).children(
        h.h2
          .attr('data-agent-title', '')
          .class(styles.editorName)
          .children(glyphTile(h, model.draft.glyph, name, AgentTones.of({ handle, tone: model.draft.tone }), true), h.span.class(truncate).children(name)),
        h.p.attr('data-agent-facts', '').class(styles.facts).children(facts),
      ),
      agent === undefined
        ? []
        : h.div.class(styles.headActions).children(
            switchControl(h, agent.id, agent.enabled !== false, 'Enabled', true),
            Button(h, { props: { type: 'button' }, onPress: AgentsMessage.ClickedStart({ handle: agent.id }) })
              .attr('data-agent-action', 'start')
              .class(buttonClasses.secondarySm)
              .children(chromeIcon(h, 'start'), 'Start thread'),
            agentMenu(h, model, agent, 'header', true),
          ),
    ),
    agent === undefined && !model.creating
      ? []
      : h.div
          .attr('role', 'tablist')
          .attr('aria-label', 'Agent views')
          .class(styles.tabs)
          .children(
            tabButton(h, model, 'settings', 'Settings', null),
            tabButton(h, model, 'threads', 'Threads', usage?.total ?? null),
            tabButton(h, model, 'events', 'Events', null),
            tabButton(h, model, 'presets', 'Tool presets', model.presetRows.length === 0 ? null : model.presetRows.length),
          ),
    // The agent editor's tabs need an agent; the panel's own view (the preset list) needs none.
    agentEditorTabs(h, model, agent),
  )
})

const welcome = AgentsDef.fragment((h, model: AgentsModel) =>
  h.p
    .attr('data-agents-welcome', '')
    .class(styles.empty)
    .children(
      model.agents.length <= 1
        ? 'Only the built-in @default so far. An agent is a name, a brief and a model: use New agent for work you repeat, then mention its @handle where a thread starts.'
        : 'Pick an agent to edit it, or use New agent to start one.',
    ),
)

const listPane = AgentsDef.fragment((h, model: AgentsModel) => {
  if (model.loadError !== '')
    return h.div
      .attr('role', 'alert')
      .class(styles.empty)
      .children(
        h.p.children(`The agents did not load: ${model.loadError}`),
        Button(h, { props: { type: 'button' }, onPress: AgentsMessage.ClickedRetry() })
          .class(buttonClasses.secondarySm)
          .children('Retry'),
      )
  if (!model.loaded) return h.p.attr('aria-busy', 'true').class(styles.empty).children('Reading the agents…')
  return h.ul
    .attr('aria-label', 'Agents')
    .attr('data-agents-list', '')
    .class(styles.list)
    .children(...model.agents.map(agent => listRow(h, model, agent)), harnessesRow(h, model))
})

/** The routes with the one at `index` moved by `delta`; the one that becomes first runs, so it is switched on. */
const moved = (routes: ReadonlyArray<Route>, index: number, delta: number): ReadonlyArray<Route> => {
  const target = index + delta
  const route = routes[index]
  if (route === undefined || target < 0 || target >= routes.length) return routes
  const rest = routes.filter((_, at) => at !== index)
  const next = [...rest.slice(0, target), route, ...rest.slice(target)]
  return next.map((entry, at) => (at === 0 ? { ...entry, enabled: true } : entry))
}

/** The form, one field changed; a new agent's handle follows its name until the person types one. */
const edit = (model: AgentsModel, patch: Partial<Draft>): AgentsModel => ({ ...model, draft: { ...model.draft, ...patch }, notice: '' })

/** The read of what `model`'s routes try now: none for a draft without one, or one a CLI harness runs. */
const replan = (model: AgentsModel) => {
  const routes = plannedRoutes(model.draft)
  return routes.length === 0 || model.draft.harness !== '' ? [] : [PlanRoutes.make({ routes })]
}

/** Opens `handle` (or a new draft), asking first when the editor holds unsaved edits. */
const navigate = ($: { readonly model: AgentsModel }, target: { readonly handle: string; readonly creating: boolean }) =>
  isDirty($.model) && !(target.creating === false && target.handle === $.model.selected)
    ? { ask: AskDiscard.make({ current: $.model.creating ? '' : $.model.selected, handle: target.handle, creating: target.creating }) }
    : { open: openEditor($.model, target) }

export const AgentsNoDeps = AgentsDef.make({
  init: $ =>
    $.set({
      agents: [],
      cli: [],
      loaded: false,
      loadError: '',
      models: [],
      accounts: [],
      presets: [],
      now: 0,
      selected: '',
      creating: false,
      draft: emptyDraft,
      base: emptyDraft,
      tab: 'settings',
      usage: null,
      events: null,
      presetRows: [],
      presetSelected: '',
      presetCreating: false,
      presetDraft: emptyPresetDraft,
      presetBase: emptyPresetDraft,
      menu: '',
      routeQuery: '',
      plan: null,
      planOpen: false,
      revealed: false,
      busy: false,
      notice: '',
      error: '',
    }).run(LoadDirectory.make({})),
  update: {
    Loaded: ($, { agents, models, accounts, presets, presetRows, now }) => {
      const current = $.model.selected === '' ? undefined : agents.find(agent => agent.id === $.model.selected)
      // A fresh read refreshes a clean editor; one holding edits keeps them.
      const fresh = current !== undefined && !isDirty($.model) ? draftOf(current) : undefined
      // The same for the tool preset editor, which lives on the same tab strip.
      const edited = $.model.presetCreating ? undefined : $.model.presetRows.find(row => row.id === $.model.presetSelected)
      const freshPreset = edited === undefined || $.model.presetCreating ? undefined : presetDraftOf(edited)
      const keepingPreset =
        freshPreset !== undefined && presetDraftOfLike($.model.presetDraft) !== presetDraftOfLike($.model.presetBase) ? undefined : freshPreset
      const read = $.evolve({
        // The composer's `@` lists the same agents (`available` not false); only the loop's own ones are edited here.
        agents: agents.filter(agent => agent.external !== true && agent.available !== false),
        cli: agents.filter(agent => agent.external === true && agent.available !== false),
        models: [...models],
        accounts: [...accounts],
        presets: [...presets],
        presetRows: [...presetRows],
        now,
        loaded: true,
        loadError: '',
        busy: false,
      })
      const withFreshPreset = keepingPreset === undefined ? read : read.evolve({ presetDraft: keepingPreset, presetBase: keepingPreset })
      return fresh === undefined ? withFreshPreset : withFreshPreset.evolve({ draft: fresh, base: fresh })
    },
    LoadFailed: ($, { message }) => $.evolve({ loadError: message, busy: false }),
    ClickedRetry: $ => $.evolve({ loadError: '' }).run(LoadDirectory.make({})),
    StoreChanged: $ => $.run(LoadDirectory.make({})),
    ClickedAgent: ($, { handle }) => {
      const next = navigate($, { handle, creating: false })
      return next.ask === undefined ? $.set({ ...next.open, plan: null }).run(LoadUsage.make({ handle }), ...replan(next.open)) : $.run(next.ask)
    },
    ClickedNew: $ => {
      const next = navigate($, { handle: '', creating: true })
      return next.ask === undefined ? $.set({ ...next.open, plan: null }).run(...replan(next.open)) : $.run(next.ask)
    },
    ClickedBack: $ => $.evolve({ selected: '', creating: false, draft: emptyDraft, base: emptyDraft, menu: '', revealed: false }),
    ClickedPresetBack: $ => $.evolve({ presetSelected: '', presetCreating: false }),
    DiscardConfirmed: ($, { handle, creating }) => {
      const opened = { ...openEditor($.model, { handle, creating }), plan: null }
      return creating || handle === '' ? $.set(opened).run(...replan(opened)) : $.set(opened).run(LoadUsage.make({ handle }), ...replan(opened))
    },
    KeptEditing: $ => $,
    TypedName: ($, { value }) => $.set(edit($.model, { name: value })),
    TypedHandle: ($, { value }) => ($.model.creating ? $.set(edit($.model, { handle: value.toLowerCase() })) : $),
    PickedGlyph: ($, { glyph }) => $.set(edit($.model, { glyph })),
    PickedTone: ($, { tone }) => $.set(edit($.model, { tone })),
    TypedDescription: ($, { value }) => $.set(edit($.model, { description: value })),
    TypedInstructions: ($, { value }) => $.set(edit($.model, { instructions: value })),
    AddedRoute: ($, { model, account }) => {
      if ($.model.draft.routes.some(route => route.model === model && pinOf(route.account) === account)) return $.evolve({ menu: '', routeQuery: '' })
      const next = {
        ...edit($.model, { routes: [...$.model.draft.routes, { model, account: account === '' ? null : account, enabled: true }] }),
        menu: '',
        routeQuery: '',
      }
      return $.set(next).run(...replan(next))
    },
    TypedRouteQuery: ($, { value }) => $.evolve({ routeQuery: value }),
    MovedRoute: ($, { index, delta }) => {
      const next = edit($.model, { routes: moved($.model.draft.routes, index, delta) })
      return $.set(next).run(...replan(next))
    },
    ToggledRoute: ($, { index }) => {
      const next = edit($.model, { routes: $.model.draft.routes.map((route, at) => (at === index ? { ...route, enabled: !route.enabled } : route)) })
      return $.set(next).run(...replan(next))
    },
    RemovedRoute: ($, { index }) => {
      const next = edit($.model, { routes: $.model.draft.routes.filter((_, at) => at !== index) })
      return $.set(next).run(...replan(next))
    },
    EditedRouteAccount: ($, { index, edit: change, account }) => {
      const next = edit($.model, {
        routes: $.model.draft.routes.map((route, at) => (at === index ? { ...route, account: editedChoice(route.account, change, account) } : route)),
      })
      return $.set(next).run(...replan(next))
    },
    RoutesPlanned: ($, { plan }) => $.evolve({ plan }),
    ToggledPlan: $ => $.evolve({ planOpen: !$.model.planOpen }),
    PickedEffort: ($, { value }) => $.set(edit($.model, { reasoningEffort: value })),
    PickedPreset: ($, { value }) => $.set(edit($.model, { preset: value })),
    PickedHarness: ($, { value }) => $.set(edit($.model, { harness: value })),
    ClickedHarnesses: $ => $.emit(IslandEvents.RunCommand({ command: 'settings.section', input: { section: 'plugin:ai-accounts.harnesses' } })),
    ClickedSave: $ =>
      Object.keys(problemsOf($.model.draft, $.model.creating)).length > 0
        ? $.evolve({ revealed: true })
        : $.evolve({ busy: true, error: '', notice: '' }).run(SaveAgent.make({ draft: $.model.draft, creating: $.model.creating })),
    ClickedDiscard: $ =>
      $.model.creating
        ? $.evolve({ creating: false, draft: emptyDraft, base: emptyDraft, revealed: false })
        : $.evolve({ draft: $.model.base, revealed: false }),
    Saved: ($, { handle, created }) =>
      $.evolve({
        busy: false,
        creating: false,
        selected: handle,
        base: { ...$.model.draft, handle },
        draft: { ...$.model.draft, handle },
        revealed: false,
        notice: created ? `Created @${handle}. Mention it where a thread starts, or start one from here.` : 'Saved. Threads started from now on run with it.',
      })
        .run(LoadDirectory.make({}))
        .run(LoadUsage.make({ handle })),
    ToggledEnabled: ($, { handle, enabled }) => $.evolve({ busy: true, menu: '' }).run(SetEnabled.make({ handle, enabled })),
    EnabledSet: ($, { handle, enabled }) => {
      const set = $.evolve({ busy: false, notice: enabled ? `@${handle} is on.` : `@${handle} is off: mentions ignore it.` })
      const shown = $.model.selected === handle ? set.evolve({ draft: { ...$.model.draft, enabled }, base: { ...$.model.base, enabled } }) : set
      return shown.run(LoadDirectory.make({}))
    },
    ClickedTab: ($, { tab }) => {
      const handle = $.model.selected
      if (handle === '') return $.evolve({ tab })
      if (tab === 'threads') return $.evolve({ tab }).run(LoadUsage.make({ handle }))
      if (tab === 'events') return $.evolve({ tab, events: null }).run(LoadEvents.make({ handle }))
      return $.evolve({ tab })
    },
    UsageLoaded: ($, { handle, usage }) => (handle === $.model.selected ? $.evolve({ usage }) : $),
    EventsLoaded: ($, { handle, events }) => (handle === $.model.selected ? $.evolve({ events: [...events] }) : $),
    ClickedStart: ($, { handle }) => $.evolve({ menu: '' }).emit(IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: '', agent: handle } })),
    ClickedThread: ($, { threadId, intent }) =>
      $.emit(
        IslandEvents.OpenPanel(
          intent === 'newTab'
            ? { kind: 'thread', params: { threadId }, background: true }
            : intent === 'split'
              ? { kind: 'thread', params: { threadId }, beside: true }
              : { kind: 'thread', params: { threadId } },
        ),
      ),
    ToggledMenu: ($, { menu, open }) => $.evolve({ menu: open ? menu : '', routeQuery: '' }),
    PickedMenu: ($, { handle, action }) => {
      const agent = agentOf($.model, handle)
      const closed = $.evolve({ menu: '' })
      if (agent === undefined) return closed
      if (action === 'start') return closed.emit(IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: '', agent: handle } }))
      if (action === 'toggle') return closed.evolve({ busy: true }).run(SetEnabled.make({ handle, enabled: agent.enabled === false }))
      if (action === 'remove')
        return handle === builtInHandle
          ? closed
          : closed.run(AskRemove.make({ handle, threads: $.model.selected === handle ? ($.model.usage?.total ?? 0) : 0 }))
      if (action === 'duplicate') {
        const source = draftOf(agent)
        const copy = { ...source, handle: `${handle}-copy`.slice(0, 32), name: `${source.name} copy`.slice(0, agentLimits.name) }
        const next = navigate($, { handle: '', creating: true })
        return next.ask === undefined ? closed.set(openEditor($.model, { handle: '', creating: true, draft: copy })) : closed.run(next.ask)
      }
      return closed
    },
    RemoveConfirmed: ($, { handle }) => $.evolve({ busy: true }).run(RemoveAgent.make({ handle })),
    CancelledRemove: $ => $,
    // Tool presets: the same write path as `notre presets …`, so the web, the CLI and agents shape one list.
    ClickedPreset: ($, { id }) => {
      const preset = $.model.presetRows.find(row => row.id === id)
      if (preset === undefined) return $.evolve({ presetSelected: '', presetCreating: false })
      const draft = presetDraftOf(preset)
      return $.evolve({ presetSelected: id, presetCreating: false, presetDraft: draft, presetBase: draft, notice: '', error: '' })
    },
    ClickedNewPreset: $ => $.evolve({ presetSelected: '', presetCreating: true, presetDraft: emptyPresetDraft, presetBase: emptyPresetDraft, notice: '' }),
    ClickedDuplicatePreset: ($, { id }) => {
      const preset = $.model.presetRows.find(row => row.id === id)
      if (preset === undefined) return $
      const draft = presetDraftOf(preset)
      return $.evolve({
        presetSelected: '',
        presetCreating: true,
        presetDraft: { ...draft, name: `${preset.name} copy`.slice(0, 60) },
        presetBase: emptyPresetDraft,
      })
    },
    TypedPresetName: ($, { value }) => $.evolve({ presetDraft: { ...$.model.presetDraft, name: value } }),
    TypedPresetDescription: ($, { value }) => $.evolve({ presetDraft: { ...$.model.presetDraft, description: value } }),
    TypedPresetAllow: ($, { value }) => $.evolve({ presetDraft: { ...$.model.presetDraft, allow: value } }),
    TypedPresetDeny: ($, { value }) => $.evolve({ presetDraft: { ...$.model.presetDraft, deny: value } }),
    ClickedSavePreset: $ => {
      const draft = $.model.presetDraft
      if (draft.name.trim() === '') return $
      const editing = $.model.presetRows.find(row => row.id === $.model.presetSelected)
      const id = $.model.presetCreating
        ? presetIdOf(
            draft.name,
            $.model.presetRows.map(row => row.id),
          )
        : $.model.presetSelected
      return $.evolve({ busy: true, error: '', notice: '' }).run(
        SavePreset.make({
          id,
          creating: $.model.presetCreating,
          draft,
          tools: presetPolicyOf(draft, editing?.tools ?? 'inherit'),
          instructions: editing?.instructions ?? '',
        }),
      )
    },
    ClickedResetPreset: ($, { id }) => $.evolve({ busy: true, error: '', notice: '' }).run(ResetPreset.make({ id })),
    ClickedDeletePreset: ($, { id }) => $.evolve({ busy: true, error: '', notice: '' }).run(ResetPreset.make({ id })),
    ClickedDisablePreset: ($, { id }) => $.evolve({ busy: true, error: '', notice: '' }).run(SetPresetActive.make({ id, active: false })),
    ClickedEnablePreset: ($, { id }) => $.evolve({ busy: true, error: '', notice: '' }).run(SetPresetActive.make({ id, active: true })),
    FinishedPreset: ($, { notice }) => {
      // After a create the editor is on a preset the list did not know: the answer is the list, which now shows it; an
      // edit, a reset or a hide stays on the preset, and the read that follows fills its draft again.
      const store = $.model
      const reloaded = $.evolve({
        busy: false,
        notice,
        error: '',
        presetSelected: store.presetCreating ? '' : store.presetSelected,
        presetCreating: false,
      })
      return reloaded.run(LoadDirectory.make({}))
    },
    Removed: ($, { handle }) => {
      const removed = $.evolve({ busy: false, notice: `Removed @${handle}. Its threads stay; mentions of @${handle} no longer reach it.` })
      const shown = $.model.selected === handle ? removed.evolve({ selected: '', draft: emptyDraft, base: emptyDraft }) : removed
      return shown.run(LoadDirectory.make({}))
    },
    Failed: ($, { message }) => $.evolve({ busy: false, error: message, notice: '' }),
  },
  // A route's account turned off, a preset hidden or the default model changed elsewhere shows here at once.
  subscriptions: () => [
    Subscription.make(
      'changes',
      changeSignals({
        watch: ['accounts.watch'],
        settings: key => key.startsWith('agent-presets.') || key.startsWith('agent-loop.') || key.startsWith('models.'),
      }).pipe(Stream.map(() => AgentsMessage.StoreChanged())),
    ),
  ],
  view: (h, model) => {
    const detail = model.creating || model.selected !== ''
    return h.section
      .attr('id', 'agents-panel')
      .attr('data-agents-view', detail ? 'detail' : 'list')
      .attr('aria-busy', String(model.busy))
      .class(classes(styles.root, phoneTargets))
      .children(
        h.header.class(styles.pageHead).children(
          h.h1
            .class(styles.titleRow)
            .children(
              h.span.class(styles.title).children('Agents'),
              model.loaded ? h.span.attr('data-agents-count', '').class(styles.count).children(String(model.agents.length)) : [],
            ),
          Button(h, { props: { type: 'button' }, onPress: AgentsMessage.ClickedNew() })
            .attr('data-agent-action', 'new')
            .class(buttonClasses.primarySm)
            .children(chromeIcon(h, 'plus'), 'New agent'),
        ),
        h.div.class(styles.body).children(
          h.div.attr('role', 'region').attr('aria-label', 'Agent list').class(styles.listPane).children(listPane(h, model)),
          h.div
            .attr('role', 'region')
            .attr('aria-label', 'Agent detail')
            .class(styles.detail)
            .children(
              model.error === ''
                ? []
                : h.p.attr('role', 'alert').attr('data-agents-error', '').class(classes(styles.notice, inlineError)).children(model.error),
              model.notice === '' ? [] : h.p.attr('role', 'status').attr('data-agents-notice', '').class(styles.notice).children(model.notice),
              detail ? editorView(h, model) : welcome(h, model),
            ),
        ),
      )
  },
})

/** The panel on Effect UI: every read and write goes through the page's own connection. */
export const Agents = AgentsNoDeps.pipe(
  Component.provide([
    LoadDirectory.layer,
    PlanRoutes.layer,
    SaveAgent.layer,
    SetEnabled.layer,
    LoadUsage.layer,
    LoadEvents.layer,
    RemoveAgent.layer,
    SavePreset.layer,
    ResetPreset.layer,
    SetPresetActive.layer,
    AskRemove.layer.pipe(Layer.provide(PageDialog.layer)),
    AskDiscard.layer.pipe(Layer.provide(PageDialog.layer)),
  ]),
)

export default { component: Agents, events: IslandEvents } satisfies IslandModule
