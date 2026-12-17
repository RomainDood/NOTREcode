import type { Message } from '@notrecode/threads/contracts'
import { Schema } from 'effect'

/**
 * The part the loop's context reminder carries beside its `<system-reminder>` text, as a person reads it. Kinds stay
 * strings: this module is what a view loads, so it does not import the loop's contracts (the page loads those at boot).
 */
const ContextDelta = Schema.Struct({
  agent: Schema.String,
  changed: Schema.Array(Schema.Struct({ kind: Schema.String, key: Schema.String, text: Schema.String })),
  removed: Schema.Array(Schema.Struct({ kind: Schema.String, key: Schema.String })),
})
type ContextDelta = typeof ContextDelta.Type

/** One entry in a person's words: what changed, without the plugin's bookkeeping. */
const labelOf = (entry: { readonly kind: string; readonly key: string }): string => {
  if (entry.kind === 'skill-loaded') return `skill ${entry.key}`
  if (entry.kind === 'child-settled') return `subagent ${entry.key}`
  if (entry.kind === 'file-changed' || entry.kind === 'mention') return entry.key
  if (entry.kind === 'host-resumed') return 'host resumed after sleep'
  if (entry.kind === 'instructions') return entry.key === 'agent' ? 'agent instructions' : `instructions ${entry.key}`
  return entry.kind
}

/** The labels of a delta, once each, in order. */
const labelsOf = (delta: ContextDelta): ReadonlyArray<string> => [...new Set([...delta.changed, ...delta.removed].map(labelOf))]

/**
 * How a person reads the loop's context reminder: one quiet "Context updated · skill release-notes" line, never its
 * raw reminder text. The web timeline (`ui/context-row`) and the terminal draw it from the part.
 */
export class ContextReminder {
  static readonly partKind = 'agent-loop.context-injection'
  static readonly Delta = ContextDelta
  static readonly labelOf = labelOf
  /**
   * The quiet line a message stands for when it is the reminder (it carries the part), `undefined` for any other message;
   * `Context updated` alone when the part's data is not a delta.
   */
  static readonly lineFor = (parts: Message['parts']): string | undefined => {
    const part = parts.find(each => each._tag === 'Extension' && each.kind === ContextReminder.partKind)
    if (part?._tag !== 'Extension') return undefined
    const delta = Schema.decodeUnknownOption(ContextDelta)(part.data)
    const labels = delta._tag === 'Some' ? labelsOf(delta.value) : []
    return labels.length === 0 ? 'Context updated' : `Context updated · ${labels.join(', ')}`
  }
}
