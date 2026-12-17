import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import type { Message } from '@notrecode/threads/contracts'
import { Context, Effect } from 'effect'
import { agentContextInject, ContextInjection } from './context-injection-contracts.ts'
import { authorId, deltaOf, Identity, partKind } from './context-injection-delta.ts'
import { postOnce } from './engine.ts'
import { escapeHarnessTags } from './harness-tags.ts'

const SnapshotRequest = Context.Reference<
  | {
      readonly threadId: string
      readonly agent: string
      readonly seed: ReadonlyArray<ContextInjection>
    }
  | undefined
>('notrecode/agent-loop/ContextInjection/SnapshotRequest', { defaultValue: () => undefined })

export const contextInjectionContributions = [
  contribute(agentContextInject).admit({
    name: 'running-step-only',
    guard: input =>
      Effect.map(SnapshotRequest, request =>
        request?.threadId === input.threadId && request.agent === input.agent
          ? Verdict.allow
          : Verdict.deny('Runtime context can only be collected by the agent loop for its active thread. Use agent.context to inspect the prompt.'),
      ),
  }),
  contribute(agentContextInject).impl({ name: 'snapshot', strength: 'default', run: () => Effect.map(SnapshotRequest, request => request?.seed ?? []) }),
]

const identityOf = (entry: typeof Identity.Type) => JSON.stringify([entry.kind, entry.key])
const label = (entry: typeof Identity.Type) => `${entry.kind} (${entry.key})`

const postContextInjection = Effect.fn('post context injection')(function* (input: {
  readonly threadId: string
  readonly agent: string
  readonly step: number
  readonly key: string
  readonly as: Invocation
  readonly after: number
  readonly messages: ReadonlyArray<Message>
  readonly injections: ReadonlyArray<ContextInjection>
}) {
  const kernel = yield* Kernel
  const current = yield* kernel
    .invoke(agentContextInject, { threadId: input.threadId, agent: input.agent, step: input.step })
    .pipe(withInvocation(input.as), Effect.provideService(SnapshotRequest, { threadId: input.threadId, agent: input.agent, seed: input.injections }))
  const recipient = input.as.participant.id
  const previous = new Map<string, ContextInjection>()
  for (const message of input.messages) {
    if (message.seq <= input.after) continue
    const delta = deltaOf(message)
    if (delta?.agent !== recipient) continue
    for (const item of delta.changed) previous.set(identityOf(item), item)
    for (const item of delta.removed) previous.delete(identityOf(item))
  }
  const next = new Map(current.map(item => [identityOf(item), item]))
  const changed = [...next].flatMap(([id, item]) => {
    const prior = previous.get(id)
    return prior?.text === item.text && prior.source === item.source ? [] : [item]
  })
  const removed = [...previous].flatMap(([id, item]) => (next.has(id) ? [] : [{ kind: item.kind, key: item.key }]))
  if (changed.length === 0 && removed.length === 0) return false
  const body = [...changed.map(item => `${label(item)}:\n${item.text}`), ...removed.map(item => `No longer supplied: ${label(item)}.`)].join('\n\n')
  yield* postOnce({
    threadId: input.threadId,
    key: input.key,
    as: { ...input.as, participant: { kind: 'service', id: authorId } },
    parts: [
      { _tag: 'Text', text: `<system-reminder>\n${escapeHarnessTags(body)}\n</system-reminder>` },
      { _tag: 'Extension', kind: partKind, data: { agent: recipient, changed, removed } },
    ],
  })

  return true
})

export class StoredContextInjection {
  static readonly post = postContextInjection
}
