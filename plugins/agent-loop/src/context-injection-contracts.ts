import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

export const ContextInjection = Schema.Struct({
  /** `mention`: what a plugin resolved for a `@<kind>:` token in the thread (a backlog item), keyed by the token. */
  /** `host-resumed`: the host slept and came back (keep-awake's sleep watch), keyed by the resumption time. */
  kind: Schema.Literals(['time', 'child-settled', 'file-changed', 'notification', 'skill-loaded', 'memory', 'instructions', 'mention', 'host-resumed']),
  /** Stable per kind and subject; the last contribution for a kind and key wins. */
  key: Schema.String,
  text: Schema.String,
  source: Schema.String,
})
export type ContextInjection = typeof ContextInjection.Type

/** Internal, unexposed read. Only the running loop can ask for the snapshot of its own thread. */
export const agentContextInject = defineOperation({
  id: 'agent.context.inject',
  kind: 'query',
  description: 'Collect this model step’s current runtime context. Plugin finalizers may append typed contributions. Only the agent loop can invoke it.',
  input: Schema.Struct({ threadId: Schema.String, agent: Schema.String, step: Schema.Int }),
  output: Schema.Array(ContextInjection),
})
