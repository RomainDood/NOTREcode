import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { instructionsResolve } from '@notrecode/instructions/contracts'
import type { ModelMessage } from '@notrecode/models/contracts'
import { type Message, messagesList, PromptRead } from '@notrecode/threads/contracts'
import { workspaceRoot } from '@notrecode/tools-core/contracts'
import { Effect, Option } from 'effect'
import type { AgentContext } from './context-contracts.ts'
import type { AgentMode } from './contracts.ts'
import { DeferredTools } from './deferred.ts'
import { Conversation, type ThreadHistory } from './history.ts'
import { activeGoalTools } from './goal-tools.ts'
import { memoryForPrompt } from './memory.ts'
import { type FrozenPrefixes, PromptPrefix } from './prompt-prefix.ts'
import { registered } from './registry.ts'
import { mentionsForMessage } from './mentions.ts'
import type { ResolvedAgent, ResolvedMemory } from './settings.ts'

/** Every message of a thread, oldest first. */
export const threadMessages = Effect.fn('thread messages')(function* (threadId: string) {
  const kernel = yield* Kernel
  const all: Array<Message> = []
  let cursor: number | undefined
  while (true) {
    const page = yield* kernel.invoke(messagesList, cursor === undefined ? { thread: threadId, limit: 500 } : { thread: threadId, limit: 500, cursor })
    all.push(...page.messages)
    if (page.next === null) return all
    cursor = page.next
  }
})

/**
 * The instruction files for the thread's workspace. Both operations are optional: without a workspace or instructions
 * plugin the agent runs on its own system prompt. The root is asked for in the thread's scope: a turn assembles its
 * prompt under the run's caller (often scoped to the project only), and `agent.context` under whoever asks, yet both
 * must read the AGENTS.md the thread's tools see.
 */
const instructionsFor = Effect.fn('instructions for')(function* (threadId: string, model: string) {
  const kernel = yield* Kernel
  if (!(yield* registered(workspaceRoot.id)) || !(yield* registered(instructionsResolve.id))) return []
  const invocation = yield* CurrentInvocation
  // Thread-scoped like the root, so contributions to instructions.resolve (attached references) know the thread.
  const inThread = withInvocation({ ...invocation, scope: { ...invocation.scope, thread: threadId } })
  // A plain chat has no folder (the threads plugin refuses its root): no instruction files, never the server's own.
  const root = yield* kernel.invoke(workspaceRoot, {}).pipe(inThread, Effect.option)
  if (Option.isNone(root)) return []
  const resolved = yield* kernel.invoke(instructionsResolve, { cwd: root.value.root, model }).pipe(inThread)

  return resolved.documents.map(document => ({ path: document.path, content: document.content }))
})

/** The system prompt's pieces, in order: what `agent.context` breaks down and what the frozen prefix is made of. */
interface SystemParts {
  readonly agent: string
  readonly instructions: ReadonlyArray<string>
  readonly memory: string | undefined
  readonly mode: string | undefined
}

/** How one instruction file reads in the system prompt. */
const formatInstruction = (document: { readonly path: string; readonly content: string }) => `Instructions from ${document.path}:\n\n${document.content.trim()}`

/**
 * What moved since the frozen system prompt was minted: delivered to the model as appended reminders, never by
 * rewriting the bytes a provider cache serves. Absent when cache freezing is off.
 */
interface SystemDrift {
  /** The live agent prompt, when it differs from the frozen one. */
  readonly agent: string | undefined
  /** Live instruction files whose content differs from the frozen copy (new files included). */
  readonly instructions: ReadonlyArray<{ readonly path: string; readonly content: string }>
  /** The live memory digest when its text differs from the frozen one; `text` is undefined when nothing is in scope. */
  readonly memory: { readonly text: string | undefined } | undefined
}

const separator = '\n\n---\n\n'

/**
 * The system message: the agent's own prompt, the instruction files, the bounded memory digest, then the mode block.
 * Memory sits after the rules so a note can never push them out of the prompt prefix. Nothing per-child goes here: a
 * child sends every byte of this message, so it stays the prefix a provider cache can serve (see `lineageMessage`).
 */
const systemPromptOf = (parts: SystemParts) =>
  [parts.agent, ...parts.instructions, ...(parts.memory === undefined ? [] : [parts.memory]), ...(parts.mode === undefined ? [] : [parts.mode])].join(separator)

export interface Prompt extends AgentContext {
  readonly history: ThreadHistory
  readonly systemParts: SystemParts
  /** What moved since the frozen system prompt was minted, for the reminders the turn appends. */
  readonly drift: SystemDrift | undefined
  /** Why the thread exists: the block naming its ancestors, sent after the cached prefix. */
  readonly lineage: string | undefined
  /** How many ancestors `lineage` names: 0 for a root or without the threads plugin. */
  readonly ancestors: number
}

/**
 * The history entries with each person's \`@\` mentions resolved on the message that wrote them (\`mentions.ts\`): the token
 * stays where the person typed it and its snapshot rides with that message, never a reminder or another agent's turn.
 */
const withMentions = Effect.fn('with mentions')(function* (input: { readonly entries: ThreadHistory['entries']; readonly threadId: string }) {
  const resolved = yield* Effect.forEach(input.entries, entry =>
    entry._tag !== 'User' || !entry.person
      ? Effect.succeed(entry)
      : Effect.map(mentionsForMessage({ threadId: input.threadId, messageId: entry.id, text: entry.text }), block =>
          block === '' ? entry : { ...entry, text: `${entry.text}\n\n${block}` },
        ),
  )

  return resolved
})

/** What a model call on this thread would send, built fresh from the thread each step around the frozen prefix. */
export const assemblePrompt = Effect.fn('assemble prompt')(function* (input: {
  readonly threadId: string
  readonly agent: ResolvedAgent
  readonly model: string
  readonly messages?: ReadonlyArray<Message>
  readonly memory: ResolvedMemory
  /** The thread's project; `undefined` lets `memory.digest` default it from the invocation scope. */
  readonly project?: string | undefined
  /** The preset id an `own`-memory turn reads its `role:<id>` notes for; absent for a shared preset. */
  readonly role?: string | undefined
  /** Default `build`. `plan` offers queries only and adds the plan-mode block. */
  readonly mode?: AgentMode
  /** Operation ids the model's edit format leaves out. */
  readonly dropTools?: ReadonlyArray<string>
  /** Reuses the thread's memory digest across steps; omitted reads it each time. */
  readonly frozen?: FrozenPrefixes | undefined
  /** Within a model step, share the live digest with the injection collector. */
  readonly readMemory?: ReturnType<typeof memoryForPrompt>
  /**
   * The history goes into a model's prompt (a turn), not to whoever asked (`agent.context`): read as `PromptRead`, so the
   * model gets the thread as stored even when the person who started the turn reads its calls redacted (multiplayer D24).
   */
  readonly forModel?: boolean
}) {
  const messages = input.messages ?? (yield* threadMessages(input.threadId).pipe(Effect.provideService(PromptRead, input.forModel === true)))
  const liveInstructions = yield* instructionsFor(input.threadId, input.model)
  const readMemory =
    input.readMemory ?? memoryForPrompt({ threadId: input.threadId, project: input.project, role: input.role, maxBytes: input.memory.maxBytes })
  const liveMemory = !input.memory.enabled ? undefined : yield* readMemory
  const mode = input.mode ?? 'build'
  const dropped = new Set(input.dropTools ?? [])
  const { toolset } = yield* DeferredTools.resolve(
    input.agent,
    messages,
    operation => !dropped.has(operation.id) && (mode === 'build' || operation.kind === 'query'),
    yield* activeGoalTools(input.threadId),
  )
  const history = Conversation.of(messages, input.agent.participantId)
  const lineage = yield* PromptPrefix.lineage(input.threadId)
  const live = { agent: input.agent.systemPrompt, instructions: liveInstructions, memory: liveMemory }
  const frozen =
    input.frozen === undefined
      ? undefined
      : yield* input.frozen.system({ threadId: input.threadId, agentId: input.agent.id, role: input.role, mode, current: live })
  const frozenMemory = frozen?.memory ?? undefined
  const promptMemory = frozen === undefined ? liveMemory : frozenMemory
  const systemParts: SystemParts = {
    agent: frozen?.agent ?? live.agent,
    instructions: (frozen?.instructions ?? liveInstructions).map(formatInstruction),
    memory: promptMemory?.text,
    mode: PromptPrefix.modeBlock(frozen?.mode ?? mode),
  }
  const system = systemPromptOf(systemParts)
  const drift: SystemDrift | undefined =
    frozen === undefined
      ? undefined
      : {
          agent: live.agent === frozen.agent ? undefined : live.agent,
          instructions: liveInstructions.filter(document => frozen.instructions.find(each => each.path === document.path)?.content !== document.content),
          memory: (live.memory?.text ?? undefined) === frozenMemory?.text ? undefined : { text: live.memory?.text },
        }
  const entries = yield* withMentions({ entries: history.entries, threadId: input.threadId })
  const modelMessages = Conversation.toModelMessages({ ...history, entries }, { known: name => toolset.operationOf.has(name) })

  const lineageMessage = PromptPrefix.threadsBlock(lineage)
  // The lineage rides as its own user turn, so a child sends the agent prompt and tool schemas byte-identical to its
  // coordinator and pays only these lines uncached. It sits above the thread's first user turn and never moves: a new
  // user message appends below it, so the prefix a provider cached stays identical from one turn to the next.
  const promptMessages: ReadonlyArray<ModelMessage> =
    lineageMessage === undefined
      ? modelMessages
      : (() => {
          const first = modelMessages.findIndex(message => message.role === 'user')
          const lineageTurn: ModelMessage = { role: 'user', content: lineageMessage }
          return first === -1 ? [lineageTurn, ...modelMessages] : [...modelMessages.slice(0, first), lineageTurn, ...modelMessages.slice(first)]
        })()
  const prompt: Prompt = {
    agent: input.agent.id,
    model: input.model,
    system,
    messages: promptMessages,
    tools: toolset.specs,
    estimatedTokens: Conversation.estimateTokens({ system, messages: promptMessages, tools: toolset.specs }),
    through: history.through,
    instructions: (frozen?.instructions ?? liveInstructions).map(document => document.path),
    memory: promptMemory === undefined ? null : { notes: promptMemory.notes, bytes: promptMemory.bytes, truncated: promptMemory.truncated },
    mode,
    history,
    systemParts,
    drift,
    lineage: lineageMessage,
    ancestors: lineage.length,
  }
  return { prompt, toolset, messages }
})
