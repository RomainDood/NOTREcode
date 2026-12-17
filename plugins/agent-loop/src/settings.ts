import type { AccountChoice } from '@notrecode/models/contracts'
import { Effect } from 'effect'
import { type AgentApprovalMode, type AgentMode, AgentModelMissing, AgentNotFound, type AgentRoute } from './contracts.ts'
import type { PresetToolPolicy } from './seams.ts'
import type { ReasoningEffort } from '@notrecode/models/contracts'
import { type AgentLoopSettings, type CompactionSettings, defaultAgentCatalog, defaultTools, type DeferredMode, type EditFormat } from './settings-contracts.ts'
import { modelRetryDefaults, type ModelRetrySettings } from './model-retry.ts'
import { PreExpiryCache } from './pre-expiry-compaction.ts'

const defaultAgentId = 'default'

/**
 * Operations the default agent gains only when a plugin loaded them: notes it can save and search, the way to land a
 * thread workspace, language-server diagnostics and symbols, long-running processes and the thread's checkpoints. A
 * kernel without those plugins offers exactly the tools-core set. Starting and stopping a process sit behind the same
 * approval as `shell.run` in the CLI's policy.
 */
export const optionalDefaultTools = [
  'memory.note',
  'memory.search',
  'workspaces.integrate',
  'code.diagnostics',
  'code.symbols',
  'code.renamePreview',
  'code.rename',
  'code.actions',
  'code.applyAction',
  'processes.start',
  'processes.list',
  'processes.logs',
  'processes.stop',
  'checkpoints.list',
  // Code mode's tool modes decide whether the model sees it; in the default `tools` mode it is removed from requests.
  'codemode.run',
  // Coordinator and wake-ups (`@notrecode/delegation`, `@notrecode/triggers`): delegate, check children, schedule your own wake.
  'agent.delegate',
  'agent.children',
  'wake.me',
  // Messages between agents (`@notrecode/agent-mail`): send one, answer one (`replyTo`), read your mailbox.
  'agents.send',
  'agents.read',
  // Vision for blind models (`@notrecode/vision`): its around removes the tool from requests to a model that reads images.
  'vision.look',
] as const

interface ResolvedDeferral {
  readonly mode: DeferredMode
  readonly catalog: ReadonlyArray<string>
  readonly maxTools: number
  readonly maxTokens: number
  readonly perToolTokens: number
}

export interface ResolvedMemory {
  readonly enabled: boolean
  readonly maxBytes: number
}

const defaultSystemPrompt = [
  'You are a coding agent working in the user workspace through tools.',
  'Read files before you change them, keep changes minimal, and verify them when you can.',
  'When the task is done, reply with a short summary of what changed and how you checked it.',
  'When you name a revision, write it as `jj:<change id>` in inline code: the user opens it from there.',
  'Show, don\'t tell: when charts, mockups, tables or diagrams would say more than prose, store a self-contained page with `artifacts.put` (`text` plus `mediaType: "text/html"` on the thread) and the user sees it as a card.',
].join(' ')

/** The brief opens after the system prompt, the way a preset's role prompt does (`AgentPresets.withPreset`). */
const withInstructions = (systemPrompt: string, instructions: string) =>
  instructions.trim() === '' ? systemPrompt : `${systemPrompt}\n\n${instructions.trim()}`

export interface ResolvedAgent {
  readonly id: string
  readonly name: string
  readonly glyph: string
  readonly tone: number | undefined
  readonly enabled: boolean
  /** The standing brief, already appended to `systemPrompt`. */
  readonly instructions: string
  readonly reasoningEffort: ReasoningEffort | undefined
  /** The preset id the agent names for threads that chose none; `preset` below is the one a turn resolved. */
  readonly presetId: string | undefined
  /** The external runtime that runs its turns; `undefined`: this loop. */
  readonly harness: string | undefined
  readonly description: string
  readonly model: string | undefined
  /** Who pays for the agent's own model; `undefined`: any usable account, best first. */
  readonly account: AccountChoice | undefined
  /** Where its turns go when its own model fails in a retryable way, in order, switched-off ones included. */
  readonly fallbacks: ReadonlyArray<AgentRoute>
  readonly systemPrompt: string
  readonly tools: ReadonlyArray<string>
  readonly approvalMode: AgentApprovalMode
  /** Model calls this agent may make in one turn; `undefined`: no cap, the loop runs until the model stops. */
  readonly maxSteps: number | undefined
  readonly isDefault: boolean
  /** The participant the agent acts as: messages it posts and tools it calls carry this id. */
  readonly participantId: string
  /** The agent was configured without `tools`, so the default allowlist (plus what a plugin loaded) applies. */
  readonly usesDefaultTools: boolean
  readonly deferral: ResolvedDeferral
  /** The agent's own edit format; `undefined` follows `editFormats` by model. */
  readonly editFormat: EditFormat | undefined
  /** The thread's preset (`agentPresets.resolve`): its id and the tool policy that narrows the agent's tools. */
  readonly preset?: { readonly id: string; readonly tools: PresetToolPolicy }
}

interface ResolvedPromptCache {
  readonly enabled: boolean
  readonly ttl: '5m' | '1h' | undefined
  /** `promptCache.warm.enabled` with caching on. */
  readonly warmOn: boolean
  /** The cache lifetime, in milliseconds, a thread on `model` is kept warm for; undefined when it is not warmed. */
  readonly warmLifetime: (model: string) => number | undefined
  /** How long after the last real request warming stops, in milliseconds. */
  readonly warmDuration: number
  readonly warmMinTokens: number
  /** Most warm pings in flight at once across every thread. */
  readonly warmConcurrency: number
  /** The provider cache lifetime (ms) for `model` from the shared `warm.lifetimes` table; undefined when no pattern names it. */
  readonly lifetime: (model: string) => number | undefined
  /** `promptCache.preExpiryCompaction.enabled` with caching on. */
  readonly preExpiryOn: boolean
  /** A root thread whose last step sent fewer prompt tokens than this is not compacted before expiry. */
  readonly preExpiryMinTokens: number
}

/** The edit tool each format drops: a patch model never sees `fs.edit`, an edit model never sees `fs.applyPatch`. */
const droppedByFormat = { patch: ['fs.edit'], edit: ['fs.applyPatch'], both: [] } satisfies Record<EditFormat, ReadonlyArray<string>>

/**
 * Default keep-warm lifetimes, the routes a ping was measured to pay for itself on
 * ([agent-loop README](../README.md)): the Anthropic API's
 * 5-minute cache (1 h with `ttl: '1h'`) and OpenCode Go's measured ~30 minutes. A model no pattern names is never warmed.
 */
const defaultCacheLifetimes = (ttl: '5m' | '1h' | undefined) => ({ 'anthropic/*': ttl === '1h' ? 3600 : 300, 'opencode-go/*': 1800 })

/** opencode and Codex give GPT models `apply_patch` only: it is the format they are trained on. */
const defaultEditFormats = { 'openai/*': 'patch' } satisfies Readonly<Record<string, EditFormat>>

const globMatches = (pattern: string, value: string) =>
  new RegExp(
    `^${pattern
      .split('*')
      .map(piece => piece.replaceAll(/[.+?^${}()|[\]\\]/g, '\\$&'))
      .join('.*')}$`,
    'u',
  ).test(value)

export interface ResolvedCompaction {
  readonly enabled: boolean
  /** Fraction of the window `model`'s prompt may fill before compaction runs: its own `thresholds` entry, else `threshold`. */
  readonly thresholdOf: (model: string) => number
  readonly keepRecentTurns: number
  readonly pruneMinChars: number
  readonly pruneHeadChars: number
  readonly pruneTailChars: number
  readonly keepLoadedSkills: boolean
  readonly model: string | undefined
  readonly windowOf: (model: string, catalogWindow: number | null) => number
}

export const participantIdOf = (agentId: string) => `agent:${agentId}`

/** Compaction settings with their defaults filled; a thread's own `compaction` goes through it too. */
const compactionOf = (compactionSettings: CompactionSettings = {}): ResolvedCompaction => {
  const contextWindow = compactionSettings.contextWindow ?? 200_000
  const threshold = compactionSettings.threshold ?? 0.8
  return {
    enabled: compactionSettings.enabled ?? true,
    thresholdOf: model => compactionSettings.thresholds?.[model] ?? threshold,
    keepRecentTurns: compactionSettings.keepRecentTurns ?? 2,
    pruneMinChars: compactionSettings.pruneMinChars ?? 8_192,
    pruneHeadChars: compactionSettings.pruneHeadChars ?? 4_096,
    pruneTailChars: compactionSettings.pruneTailChars ?? 1_024,
    keepLoadedSkills: compactionSettings.keepLoadedSkills ?? true,
    model: compactionSettings.model,
    // Precedence: what `agent-loop.compaction.contextWindows` says, then the model catalog, then the hand default.
    windowOf: (model, catalogWindow) => compactionSettings.contextWindows?.[model] ?? catalogWindow ?? contextWindow,
  }
}

export const resolveSettings = (settings: AgentLoopSettings) => {
  // No step cap unless one is configured (owner decision 2026-12-06): a turn ends when the model stops, and the budgets
  // plugin bounds what it spends. The old default of 50 model calls stopped long tasks for no reason anyone chose.
  const maxSteps = settings.maxSteps
  const configured = settings.agents ?? []
  // The native agent always exists: a call naming no agent runs it, on the route the call or its thread names.
  const definitions = configured.some(agent => agent.id === defaultAgentId) ? configured : [{ id: defaultAgentId }, ...configured]
  const agents: ReadonlyArray<ResolvedAgent> = definitions.map(definition => ({
    id: definition.id,
    name: definition.name ?? (definition.id === defaultAgentId ? 'NOTREcode' : definition.id),
    glyph: definition.glyph ?? '',
    tone: definition.tone,
    enabled: definition.enabled ?? true,
    instructions: definition.instructions ?? '',
    reasoningEffort: definition.reasoningEffort,
    presetId: definition.preset,
    harness: definition.harness,
    description: definition.description ?? (definition.id === defaultAgentId ? 'The default coding agent.' : definition.id),
    // Every agent runs only on the model it names; the installation's `defaultModel` is a person's start (`turns.ts`).
    model: definition.model,
    account: definition.account,
    fallbacks: definition.fallbacks ?? [],
    systemPrompt: withInstructions(definition.systemPrompt ?? defaultSystemPrompt, definition.instructions ?? ''),
    tools: definition.tools ?? defaultTools,
    approvalMode: definition.approvalMode ?? 'inherit',
    maxSteps: definition.maxSteps ?? maxSteps,
    isDefault: definition.id === defaultAgentId,
    participantId: participantIdOf(definition.id),
    usesDefaultTools: definition.tools === undefined,
    deferral: {
      mode: definition.deferred ?? settings.deferred ?? 'auto',
      catalog: definition.deferredTools ?? (definition.tools === undefined ? defaultAgentCatalog : []),
      maxTools: definition.deferThreshold?.tools ?? 8,
      maxTokens: definition.deferThreshold?.tokens ?? 2_000,
      perToolTokens: definition.deferThreshold?.toolTokens ?? 1_000,
    },
    editFormat: definition.editFormat,
  }))
  const byId = new Map(agents.map(agent => [agent.id, agent]))
  const compaction = compactionOf(settings.compaction)
  const memory: ResolvedMemory = {
    enabled: settings.memory?.enabled ?? true,
    maxBytes: settings.memory?.maxBytes ?? 1_200,
  }

  const agent = (id: string | undefined) => {
    const found = byId.get(id ?? defaultAgentId)
    if (found) return Effect.succeed(found)
    const known = agents.map(entry => entry.id)
    return Effect.fail(
      new AgentNotFound({
        agent: id ?? defaultAgentId,
        known,
        hint: `Use one of ${known.join(', ')} (agents.list). External agents are not agent-loop agents: \`notre plugins enable agent-runtimes\` loads claude-code, codex, copilot, opencode and vibe. To add an agent to the loop itself, configure agent-loop.agents.`,
      }),
    )
  }

  const modelFor = (agent: ResolvedAgent, requested: string | undefined) => {
    const model = requested ?? agent.model
    if (model !== undefined) return Effect.succeed(model)
    return Effect.fail(
      new AgentModelMissing({
        agent: agent.id,
        hint:
          agent.id === defaultAgentId
            ? `Run \`notre setup\` to connect a model, then pick it in the composer's model picker; a call may also pass model (\`notre models list\` shows the ids).`
            : `Pick a model for @${agent.id} in the Agents panel, or \`notre agents save --agent.handle ${agent.id} --agent.model <provider/model>\` (\`notre models list\` shows the ids); a call may also pass model.`,
      }),
    )
  }

  const interruptibleTools = new Set(settings.steering?.interruptibleTools ?? [])
  const steering = {
    interruptible: (operation: { readonly id: string; readonly kind: string }) => operation.kind === 'query' || interruptibleTools.has(operation.id),
  }

  const mode: AgentMode = settings.mode ?? 'build'
  const editFormats = Object.entries(settings.editFormats ?? defaultEditFormats)
  const editFormatFor = (agent: ResolvedAgent, model: string): EditFormat =>
    agent.editFormat ?? editFormats.find(([pattern]) => globMatches(pattern, model))?.[1] ?? 'both'
  /** Operation ids the model's edit format leaves out of the agent's tools. */
  const droppedTools = (agent: ResolvedAgent, model: string) => droppedByFormat[editFormatFor(agent, model)]
  const warm = settings.promptCache?.warm
  const cacheEnabled = settings.promptCache?.enabled ?? true
  const lifetimes = Object.entries(warm?.lifetimes ?? defaultCacheLifetimes(settings.promptCache?.ttl))
  const warmOn = cacheEnabled && warm?.enabled !== false
  /** The one per-provider lifetime table: both idle-cache strategies read it (rule 15). */
  const lifetimeOf = (model: string) => {
    const seconds = lifetimes.find(([pattern]) => globMatches(pattern, model))?.[1]
    return seconds === undefined ? undefined : seconds * 1000
  }
  const preExpiry = settings.promptCache?.preExpiryCompaction
  const promptCache: ResolvedPromptCache = {
    enabled: cacheEnabled,
    ttl: settings.promptCache?.ttl,
    warmOn,
    warmLifetime: model => (warmOn ? lifetimeOf(model) : undefined),
    warmDuration: (warm?.duration ?? 1800) * 1000,
    warmMinTokens: warm?.minTokens ?? 50_000,
    warmConcurrency: warm?.concurrency ?? 4,
    lifetime: model => (cacheEnabled ? lifetimeOf(model) : undefined),
    preExpiryOn: cacheEnabled && preExpiry?.enabled === true,
    preExpiryMinTokens: preExpiry?.minTokens ?? PreExpiryCache.minTokens,
  }

  const maxStopContinues = settings.maxStopContinues ?? 3
  const modelRetry: ModelRetrySettings = {
    maxAttempts: settings.modelRetry?.maxAttempts ?? modelRetryDefaults.maxAttempts,
    maxWaitMillis: (settings.modelRetry?.maxWaitSeconds ?? modelRetryDefaults.maxWaitMillis / 1000) * 1000,
    baseDelayMillis: (settings.modelRetry?.baseDelaySeconds ?? modelRetryDefaults.baseDelayMillis / 1000) * 1000,
    stepTimeoutMillis: (settings.modelRetry?.stepTimeoutSeconds ?? modelRetryDefaults.stepTimeoutMillis / 1000) * 1000,
    firstPartTimeoutMillis: (settings.modelRetry?.firstPartTimeoutSeconds ?? modelRetryDefaults.firstPartTimeoutMillis / 1000) * 1000,
  }
  return {
    agents,
    agent,
    defaultAgentId,
    /**
     * What a thread a person starts runs on when nothing names one ("Use for new threads"): the loop's `modelRoute`, else
     * a retired `defaultModel` option read as that route with no account or effort of its own.
     */
    startRoute: settings.modelRoute ?? (settings.defaultModel === undefined ? undefined : { model: settings.defaultModel, account: null, effort: null }),
    servesAgent: (id: string) => byId.has(id),
    modelFor,
    compaction,
    compactionOf,
    memory,
    steering,
    mode,
    editFormatFor,
    droppedTools,
    promptCache,
    toolConcurrency: settings.toolConcurrency ?? 8,
    maxToolResultChars: settings.maxToolResultChars ?? 100_000,
    maxStopContinues,
    loopGuard: {
      unknownToolCalls: settings.loopGuard?.unknownToolCalls ?? 3,
      identicalCalls: settings.loopGuard?.identicalCalls ?? 6,
    },
    modelRetry,
  }
}

export type Settings = ReturnType<typeof resolveSettings>
