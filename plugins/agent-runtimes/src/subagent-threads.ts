import type { ExternalEvent } from '@notrecode/agent-runtime-contracts/events'
import type { MessagePart } from '@notrecode/threads/contracts'
import { Match, Option, Schema } from 'effect'

type SubagentActivity = Extract<ExternalEvent, { readonly _tag: 'Subagent' }>['activity']
/** A tool call's input or answer as a thread message keeps it. */
export type SubagentJson = typeof Schema.Json.Type

const Mirrored = Schema.Struct({ parent: Schema.String, threadId: Schema.String })
const decodeMirrored = Schema.decodeUnknownOption(Mirrored)
const decodeResume = Schema.decodeUnknownOption(Schema.Struct({ to: Schema.String }))
const decodeLaunch = Schema.decodeUnknownOption(
  Schema.Struct({ description: Schema.optionalKey(Schema.String), prompt: Schema.optionalKey(Schema.String), model: Schema.optionalKey(Schema.String) }),
)

/** A thread title holds one line, as long as the thread list shows. */
const titleLength = 120

/** `{ parent, threadId }` of an `agent.subagent-thread` part; undefined when it does not decode. */
const decode = (data: SubagentJson) => Option.getOrUndefined(decodeMirrored(data))

/** The agent id a `SendMessage` resumes. */
const resumedAgent = (input: SubagentJson) => Option.getOrUndefined(Option.map(decodeResume(input), value => value.to))

/** The short label a launch call gave its subagent (Claude's `description`), else its prompt's first line. */
const nameOf = (input: SubagentJson | undefined) =>
  Option.getOrNull(Option.flatMap(decodeLaunch(input), value => Option.fromNullishOr(value.description ?? value.prompt?.split('\n')[0])))

/** Its launch's name, else the first line of its task or first message (`untitled` when there is none), else `Subagent`. */
const title = (name: string | null, fallback?: string | null) => {
  const line = (name ?? '').replace(/\s+/gu, ' ').trim()
  if (line !== '') return line.length > titleLength ? `${line.slice(0, titleLength - 1)}…` : line
  const fromLine = (fallback ?? '').trim()
  return fromLine === '' || fromLine === 'untitled' ? 'Subagent' : fromLine
}

/**
 * The route a subagent's thread records (`agent-loop.modelRoute`), so its header and composer name what it runs on: the
 * turn's runtime and account, and the model its start or its launch call named, else the turn's own (a subagent that
 * names none runs on its turn's model). Null when no model is known: nothing is recorded rather than a guess.
 */
const routeOf = (input: {
  readonly agent: string
  readonly launch: SubagentJson | undefined
  readonly started: string | null
  readonly turnModel: string | null
  readonly account: string | null
}): { readonly model: string; readonly account: string | null; readonly effort: null } | null => {
  const model =
    input.started ?? Option.getOrUndefined(Option.flatMap(decodeLaunch(input.launch), value => Option.fromNullishOr(value.model))) ?? input.turnModel
  if (model === null || model === '') return null
  return { model: model.startsWith(`${input.agent}/`) ? model : `${input.agent}/${model}`, account: input.account, effort: null }
}

/**
 * What one step of a subagent says in its own thread: what it was asked, what it wrote, the tools it called and their
 * answers. Its start without a task, its end and a command it left in the background add nothing a reader needs there.
 */
const partsOf = (activity: SubagentActivity, launch: SubagentJson | undefined): ReadonlyArray<MessagePart> =>
  Match.valueTags(activity, {
    Started: started => {
      const task = started.task ?? Option.getOrUndefined(Option.flatMap(decodeLaunch(launch), value => Option.fromNullishOr(value.prompt)))
      return task === undefined || task.trim() === '' ? [] : [{ _tag: 'Text', text: task } satisfies MessagePart]
    },
    Text: text => (text.text.trim() === '' ? [] : [{ _tag: 'Text', text: text.text } satisfies MessagePart]),
    ToolCall: call => [{ _tag: 'ToolCall', callId: call.callId, tool: call.tool, input: call.input } satisfies MessagePart],
    ToolResult: result => [{ _tag: 'ToolResult', callId: result.callId, output: result.output, isError: result.isError } satisfies MessagePart],
    Ended: () => [],
    Backgrounded: () => [],
  })

export class SubagentThreads {
  static readonly decode = decode
  static readonly resumedAgent = resumedAgent
  static readonly nameOf = nameOf
  static readonly title = title
  static readonly partsOf = partsOf
  static readonly routeOf = routeOf
}
