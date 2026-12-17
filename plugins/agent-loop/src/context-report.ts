import { Kernel } from '@notrecode/kernel/kernel-service'
import { modelsLimits } from '@notrecode/models'
import { usageReport } from '@notrecode/runtime-contracts/usage'
import type { Message } from '@notrecode/threads/contracts'
import { Effect } from 'effect'
import type { Prompt } from './context.ts'
import type { ContextPart, ContextReport, ContextSection } from './context-contracts.ts'
import { Conversation, prunedResult } from './history.ts'
import { PromptPrefix } from './prompt-prefix.ts'
import { registered } from './registry.ts'
import type { ResolvedCompaction } from './settings.ts'

const tokensOf = (text: string) => Math.ceil(text.length / 4)
const percentOf = (part: number, whole: number) => (whole === 0 ? 0 : Math.round((part / whole) * 1_000) / 10)

/** Attachment references in the history the prompt keeps: what the user attached, counted apart from the rest. */
const attachmentTokens = (messages: ReadonlyArray<Message>, prompt: Prompt) => {
  const after = prompt.history.summary?.throughSeq ?? 0
  return messages
    .filter(message => message.seq > after)
    .flatMap(message => message.parts)
    .reduce((total, part) => (part._tag === 'AttachmentRef' ? total + tokensOf(JSON.stringify(part)) : total), 0)
}

/** The newest step whose request did not extend the one before it: a stamp without `prefix` is unknown, never a break. */
const cacheBreakOf = (messages: ReadonlyArray<Message>): ContextReport['cacheBreak'] => {
  for (const message of messages.toReversed()) {
    const step = Conversation.stepOf(message)
    if (step?.cacheBreak === undefined) continue
    return { runId: step.runId, step: step.step, seq: message.seq, section: step.cacheBreak }
  }
  return null
}

/** The thread's recorded calls, when a usage plugin records them: the provider's own cache numbers, not an estimate. */
const cacheOf = (threadId: string) =>
  Effect.gen(function* () {
    if (!(yield* registered(usageReport.id))) return null
    const kernel = yield* Kernel
    const report = yield* kernel.invoke(usageReport, { groupBy: 'thread', thread: threadId })

    const group = report.groups.find(each => each.key === threadId)
    // A call that failed before the provider answered is recorded with no tokens: its hit rate is unknown, not 0%.
    if (group === undefined || group.calls === 0 || group.inputTokens === 0) return null
    return {
      calls: group.calls,
      inputTokens: group.inputTokens,
      cachedTokens: group.cachedTokens,
      cacheWriteTokens: group.cacheWriteTokens,
      hitPercent: percentOf(group.cachedTokens, group.inputTokens),
    }
  }).pipe(Effect.catchCause(cause => Effect.as(Effect.logWarning('usage.report failed; agent.context reports no cache numbers', cause), null)))

/**
 * Where a prompt's tokens go. Sections are estimated like the prompt is (4 characters per token); `prefix` marks the
 * frozen part (system prompt and tools) a provider cache serves; `cache` is what the provider actually reported.
 */
export const contextReport = Effect.fn('context report')(function* (input: {
  readonly threadId: string
  readonly prompt: Prompt
  readonly messages: ReadonlyArray<Message>
  readonly compaction: ResolvedCompaction
}) {
  const { prompt, compaction } = input
  const kernel = yield* Kernel
  const limits = yield* kernel.invoke(modelsLimits, { model: prompt.model })
  const window = compaction.windowOf(prompt.model, limits?.contextWindow ?? null)
  const compactAt = Math.floor(window * compaction.thresholdOf(prompt.model))
  const attachments = attachmentTokens(input.messages, prompt)
  const historyTokens = tokensOf(JSON.stringify(prompt.messages))
  const toolTokens = prompt.tools.length === 0 ? 0 : tokensOf(JSON.stringify(prompt.tools))
  const sized: ReadonlyArray<readonly [ContextSection, number, boolean]> = [
    ['system', tokensOf(prompt.systemParts.agent), true],
    ['instructions', tokensOf(prompt.systemParts.instructions.join('\n\n---\n\n')), true],
    ['memory', tokensOf(prompt.systemParts.memory ?? ''), true],
    ['mode', tokensOf(prompt.systemParts.mode ?? ''), true],
    ['threads', tokensOf(prompt.lineage ?? ''), false],
    ['tools', toolTokens, true],
    ['history', Math.max(0, historyTokens - attachments), false],
    ['attachments', attachments, false],
  ]
  const breakdown = sized.map(([section, tokens, prefix]): ContextPart => ({ section, tokens, percent: percentOf(tokens, window), prefix }))

  const history = prompt.history
  const { head } = Conversation.split(history.entries, compaction.keepRecentTurns)
  const prunable = Conversation.largeResults(head, compaction.pruneMinChars).filter(id => !history.pruned.has(id))
  const prunableIds = new Set(prunable)
  const keep = { headChars: compaction.pruneHeadChars, tailChars: compaction.pruneTailChars }
  const pruneTokens = head.reduce(
    (total, entry) =>
      entry._tag === 'Self'
        ? entry.message.parts.reduce(
            (sum, part) =>
              part._tag === 'ToolResult' && prunableIds.has(part.callId)
                ? sum + tokensOf(JSON.stringify(part.output)) - tokensOf(JSON.stringify(prunedResult(part.output, keep)))
                : sum,
            total,
          )
        : total,
    0,
  )
  const summarizeTokens = tokensOf(JSON.stringify(Conversation.toModelMessages({ entries: head, summary: undefined, pruned: history.pruned })))

  const { history: _history, systemParts: _parts, lineage: _lineage, drift: _drift, ...context } = prompt
  const report: ContextReport = {
    ...context,
    breakdown,
    window: { size: window, used: prompt.estimatedTokens, percent: percentOf(prompt.estimatedTokens, window), compactAt },
    prefix: {
      tokens: tokensOf(prompt.system) + toolTokens,
      hash: PromptPrefix.hash(`${prompt.system}\u0000${JSON.stringify(prompt.tools)}`),
      ancestors: prompt.ancestors,
    },
    cache: yield* cacheOf(input.threadId),
    cacheBreak: cacheBreakOf(input.messages),
    compaction: {
      enabled: compaction.enabled,
      wouldRun: compaction.enabled && prompt.estimatedTokens > compactAt,
      prune: { results: prunable.length, tokens: Math.max(0, pruneTokens) },
      summarize: {
        messages: head.length,
        throughSeq: head.length === 0 ? null : head.reduce((max, entry) => Math.max(max, entry.seq), 0),
        tokens: head.length === 0 ? 0 : summarizeTokens,
      },
    },
  }

  return report
})
