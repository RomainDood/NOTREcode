import { type InvokeError, type WireError } from '@notrecode/kernel/errors'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { type Message, messagesList, type ThreadNotFound, type ThreadsStorageFailure, threadsGet } from '@notrecode/threads/contracts'
import { projectsList } from '@notrecode/threads/projects'
import { type FsFailure, fsRead, workspaceRoot } from '@notrecode/tools-core/contracts'
import { Clock, Effect, Option, Predicate } from 'effect'
import { SqlClient } from 'effect/sql'
import { agentsList } from './contracts.ts'
import { type Mention, Mentions } from '@notrecode/runtime-contracts/mention-tokens'
import { registered } from './registry.ts'
import { TextKit } from '@notrecode/runtime-contracts/text'

/**
 * How much of a mention reaches the prompt. A mention is a reference, not a way to load the workspace: past these limits
 * the block names what it left out, so a person mentions less or reads the rest with a tool.
 */
const mentionLimits = {
  /** Mentions resolved per message; the rest are named as ignored. */
  tokens: 8,
  /** Lines of a mentioned file. */
  fileLines: 200,
  /** Messages summarized for a mentioned thread. */
  threadMessages: 3,
} as const

/** A failure's recovery text: most domain errors carry a `hint`; anything else names what to do instead of loading it. */
const failureText = (error: unknown): string =>
  Predicate.hasProperty(error, 'hint') && typeof error.hint === 'string' ? error.hint : 'Retry the message, or read it with a tool instead.'

/** The newest messages of a thread, oldest first, as one line each. */
const threadSummary = (messages: ReadonlyArray<Message>) =>
  messages.flatMap(message => {
    const text = message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])).join(' ')
    const line = text.replaceAll(/\s+/gu, ' ').trim()
    return line === '' ? [] : [`${message.author.kind === 'agent' ? `[${message.author.id}]` : 'person'}: ${line.slice(0, 200)}`]
  })

/** A file mention: its numbered lines (`fs.read`), or why only the path travels. */
const fileBlock = Effect.fn('file block')(function* (target: string) {
  const kernel = yield* Kernel
  const token = Mentions.token({ kind: 'file', target })
  if (!(yield* registered(fsRead.id))) return `${token} — this installation has no file tools; the path is the reference.`
  return yield* kernel.invoke(fsRead, { path: target, limit: mentionLimits.fileLines }).pipe(
    Effect.map(read => `${token} (numbered lines)\n\`\`\`\n${read.content}\n\`\`\`${read.note === null ? '' : `\n${read.note}`}`),
    Effect.catchTag('FileNotFound', error => Effect.succeed(`${token} — not found. ${error.hint}`)),
    Effect.catchTag('NotAFile', error => Effect.succeed(`${token} — a directory, not a file. ${error.hint}`)),
    Effect.catchTag('BinaryFile', error => Effect.succeed(`${token} — binary, not read. ${error.hint}`)),
    Effect.catchTag('FileTooLarge', error => Effect.succeed(`${token} — too large to read (${error.bytes} bytes). ${error.hint}`)),
    Effect.catchTag('PathOutsideWorkspace', error => Effect.succeed(`${token} — outside the workspace at ${error.root}. ${error.hint}`)),
  )
})

/** A thread mention: the link a client opens, the title, and the tail of the conversation. */
const threadBlock = Effect.fn('thread block')(function* (target: string) {
  const kernel = yield* Kernel
  const token = Mentions.token({ kind: 'thread', target })
  if (!(yield* registered(threadsGet.id))) return `${token} — this installation has no threads plugin.`
  const thread = yield* kernel.invoke(threadsGet, { thread: target }).pipe(Effect.catchTag('ThreadNotFound', () => Effect.succeed(undefined)))
  if (thread === undefined) return `${token} — no thread with this id; list them with threads.list.`
  const page = yield* kernel.invoke(messagesList, { thread: target, order: 'desc', limit: mentionLimits.threadMessages })

  const tail = threadSummary(page.messages.toReversed())
  const head = `${token} "${thread.title}" (?thread=${target}${thread.project === null ? '' : `, project ${thread.project}`})`
  return tail.length === 0 ? head : `${head}\n${tail.join('\n')}`
})

/** An agent mention: who it is, and the operation that hands it work. */
const agentBlock = Effect.fn('agent block')(function* (target: string) {
  const kernel = yield* Kernel
  const token = Mentions.token({ kind: 'agent', target })
  const agents = yield* kernel.invoke(agentsList, {}).pipe(Effect.orElseSucceed(() => []))

  const agent = agents.find(candidate => candidate.id === target)
  if (agent === undefined) return `${token} — no agent with this id; list them with agents.list.`
  if (agent.enabled === false) return `${token} — this agent is turned off, so mentions do not reach it; turn it on in the Agents panel (agents.enable).`
  const model = agent.model === null ? '' : ` (model ${agent.model})`
  return `${token} "${agent.description}"${model} — not a participant of this thread. To hand it work, call agent.delegate with agent: "${agent.id}".`
})

/** A project mention: its name, its folder and how many open threads run there. */
const projectBlock = Effect.fn('project block')(function* (target: string) {
  const kernel = yield* Kernel
  const token = Mentions.token({ kind: 'project', target })
  if (!(yield* registered(projectsList.id))) return `${token} — this installation lists no projects; the folder is the reference.`
  const projects = yield* kernel.invoke(projectsList, {})

  const project = projects.projects.find(candidate => candidate.path === target)
  if (project === undefined) return `${token} — no project with this folder; list them with projects.list.`
  return `${token} "${project.name}" — the project folder ${project.path}, ${TextKit.plural({ count: project.threads, one: 'open thread' })}.`
})

/**
 * Every failure a mention reader can raise: the file tools' own, the thread's, the agent list's, and the kernel's.
 * Naming them keeps the resolution's error honest instead of erasing it to `unknown`.
 */
type MentionFailure = FsFailure | ThreadNotFound | ThreadsStorageFailure | WireError | InvokeError

/** The kinds the loop resolves; a skill or a backlog item is its own plugin's, through `agent.context.inject`. */
type LoopMention = Mention & { readonly kind: 'file' | 'thread' | 'agent' | 'project' }
const isLoopMention = (mention: Mention): mention is LoopMention =>
  mention.kind === 'file' || mention.kind === 'thread' || mention.kind === 'agent' || mention.kind === 'project'

const readerOf = (mention: LoopMention) => {
  switch (mention.kind) {
    case 'file':
      return fileBlock(mention.target)
    case 'thread':
      return threadBlock(mention.target)
    case 'agent':
      return agentBlock(mention.target)
    case 'project':
      return projectBlock(mention.target)
  }
}

/** A block, or one line saying why it could not be resolved: a mention never fails the turn that holds it. */
const blockOf = (mention: LoopMention): Effect.Effect<string, never, Kernel> => {
  const block: Effect.Effect<string, MentionFailure, Kernel> = readerOf(mention)
  return block.pipe(Effect.catch(error => Effect.succeed(`${Mentions.token(mention)} — could not be resolved. ${failureText(error)}`)))
}

/**
 * The mentions' blocks and the note on the ones left out. One effect, so the thread's invocation scope wraps the whole
 * resolution instead of each kind's differently-typed effect.
 */
const blocksOf = Effect.fn('blocks of')(function* (input: { readonly kept: ReadonlyArray<LoopMention>; readonly ignored: number }) {
  const blocks = yield* Effect.forEach(input.kept, mention => blockOf(mention), { concurrency: 1 })

  const note =
    input.ignored === 0 ? [] : [`${TextKit.plural({ count: input.ignored, one: 'more mention' })} ignored: ${mentionLimits.tokens} at most per message.`]
  return [`Referenced mentions (@file, @thread, @agent, @project in this message):`, ...blocks, ...note].join('\n\n')
})

/**
 * The prompt block a mentioned text resolves to, or `''` when it mentions nothing. The loop puts it at the end of the
 * message that mentions them, so the mention stays where the person typed it and its resolution rides with it.
 */
const mentionsBlock = Effect.fn('mentions block')(function* (input: { readonly threadId: string; readonly text: string }) {
  const mentions = Mentions.parse(input.text).filter(isLoopMention)
  if (mentions.length === 0) return ''
  const kept = mentions.slice(0, mentionLimits.tokens)
  const ignored = mentions.length - kept.length
  if (!(yield* registered(workspaceRoot.id)))
    return ['Referenced mentions:', ...kept.map(mention => `${Mentions.token(mention)} — this installation has no workspace.`)].join('\n')
  const invocation = yield* CurrentInvocation
  // Mentioned files resolve against the thread's workspace, as its own tools do, even when the caller is project-scoped.
  const inThread = withInvocation({ ...invocation, scope: { ...invocation.scope, thread: input.threadId } })
  return yield* blocksOf({ kept, ignored }).pipe(inThread)
})

/**
 * One mention block per stored message, resolved once and reused on every later step: a file edited while the thread
 * runs must not move the bytes of the message that mentioned it, or the prefix a provider cached busts. Persisted in
 * `prompt_mention_snapshots` so a serve restart resolves the same bytes as before; the in-process map is an LRU read
 * cache in front of it.
 */
const snapshotCapacity = 4_096
const snapshots = new Map<string, string>()

const keptSnapshot = (messageId: string, block: string) => {
  snapshots.delete(messageId)
  snapshots.set(messageId, block)
  if (snapshots.size <= snapshotCapacity) return
  const oldest = snapshots.keys().next()
  if (!oldest.done) snapshots.delete(oldest.value)
}

export const mentionsForMessage = Effect.fn('mentions for message')(function* (input: {
  readonly threadId: string
  readonly messageId: string
  readonly text: string
}) {
  const known = snapshots.get(input.messageId)
  if (known !== undefined) {
    keptSnapshot(input.messageId, known)
    return known
  }
  const sql = Option.getOrUndefined(yield* Effect.serviceOption(SqlClient.SqlClient))
  if (sql !== undefined) {
    const stored = yield* sql<{ readonly block: string }>`SELECT block FROM prompt_mention_snapshots WHERE message_id = ${input.messageId}`.pipe(
      Effect.orElseSucceed(() => []),
    )
    const saved = stored[0]?.block
    if (saved !== undefined) {
      keptSnapshot(input.messageId, saved)
      return saved
    }
  }
  const block = yield* mentionsBlock({ threadId: input.threadId, text: input.text })
  keptSnapshot(input.messageId, block)
  if (sql !== undefined)
    yield* sql`INSERT INTO prompt_mention_snapshots (message_id, block, created_at) VALUES (${input.messageId}, ${block}, ${yield* Clock.currentTimeMillis})
      ON CONFLICT(message_id) DO NOTHING`.pipe(Effect.ignore)

  return block
})
