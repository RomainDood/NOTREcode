import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { TextKit, wallSeconds } from '@notrecode/runtime-contracts/text'
import { RunStates, runsWatch } from '@notrecode/runs/contracts'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { textShimmer } from '@notrecode/web-plugin/stack-card'
import { Clock, Effect, Option, Schema, Stream } from 'effect'
import { agentEvents, isAgentProgress } from '../contracts.ts'

/**
 * DSH's running tool beside the composer's model (owner round 5, r5-img8): a spinner, the tool or command the turn runs
 * now, and how long it has run. A slot item of `thread.composer.end`; it hears the thread's calls on `agent.events`
 * itself, so the thread panel hands it only the thread. A call parked on an approval or a question is not running: the
 * card under it says it waits, so no clock counts here.
 */

const Call = Schema.Struct({
  runId: Schema.String,
  callId: Schema.String,
  label: Schema.String,
  detail: Schema.String,
  startedAt: Schema.Number,
})
type Call = typeof Call.Type

export const RunningToolMessage = UiSchema.TaggedEnum({
  Placed: { threadId: Schema.String },
  Called: { call: Call },
  /** The call ended, was parked on a person, or its turn is over (`callId` `''`): the chip goes. */
  Ended: { callId: Schema.String },
  Ticked: { now: Schema.Number },
})

const Model = Schema.Struct({ threadId: Schema.String, call: Schema.NullOr(Call), now: Schema.Number })

/** The item's params as the panel hands them over. */
export class ReadThread extends Command.Service<ReadThread>()('agent-loop/running-tool/ReadThread', { args: {}, success: RunningToolMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams

      return () => Effect.succeed(RunningToolMessage.Placed({ threadId: params.threadId ?? '' }))
    }),
  )
}

/** A shell call's input, when it names a command line. */
const decodeCommand = Schema.decodeUnknownOption(Schema.Struct({ command: Schema.String }))

/**
 * A call as DSH names it beside the model: a shell call by its command's first word (`bash`, `pnpm`), another by its
 * operation's last segment; its whole command or its operation in the tip.
 */
const callOf = (input: {
  readonly runId: string
  readonly callId: string
  readonly operationId: string
  readonly input: Schema.Json
  readonly at: number
}): Call => {
  const command = Option.match(decodeCommand(input.input), { onNone: () => '', onSome: found => found.command })
  const first = command.trim().split(/\s+/u)[0] ?? ''
  return {
    runId: input.runId,
    callId: input.callId,
    label: first === '' ? (input.operationId.split('.').at(-1) ?? input.operationId) : first,
    detail: command === '' ? input.operationId : command,
    startedAt: input.at,
  }
}

const watchCalls = (threadId: string) =>
  Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(agentEvents, { threadId })))).pipe(
    Stream.filter(isAgentProgress),
    Stream.mapEffect(delivery =>
      Effect.map(Clock.currentTimeMillis, at => {
        const event = delivery.event
        if (event._tag === 'ToolCalled') {
          // A question waits on a person as an approval does.
          if (event.operationId === 'questions.ask') return RunningToolMessage.Ended({ callId: '' })
          return RunningToolMessage.Called({
            call: callOf({ runId: event.runId, callId: event.callId, operationId: event.operationId, input: event.input, at }),
          })
        }
        if (event._tag === 'ToolFinished' || event._tag === 'ApprovalNeeded') return RunningToolMessage.Ended({ callId: event.callId })
        if (event._tag === 'TurnFinished' || event._tag === 'Interrupted') return RunningToolMessage.Ended({ callId: '' })
        return null
      }),
    ),
    Stream.filter(message => message !== null),
    Stream.catch(() => Stream.empty),
  )

const ticks = wallSeconds.pipe(Stream.map(now => RunningToolMessage.Ticked({ now })))

/**
 * The run's own journal settles the chip when its lifecycle ends, cancel included: a stopped turn whose turn body never
 * reaches a step boundary publishes no TurnFinished of its own.
 */
const watchRun = (runId: string) =>
  Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(runsWatch, { runId })))).pipe(
    Stream.filter(entry => entry.event._tag === 'Lifecycle' && RunStates.isTerminal(entry.event.state)),
    Stream.map(() => RunningToolMessage.Ended({ callId: '' })),
    Stream.catch(() => Stream.empty),
  )

const styles = {
  chip: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.75,
    // It gives way inside the composer row before the row can pass the card's edge: the label cuts to its ellipsis.
    minWidth: 0,
    maxWidth: '200px',
    height: '28px',
    paddingInline: 1,
    color: 'fg-muted',
    fontSize: 'sm',
    whiteSpace: 'nowrap',
    phone: { maxWidth: '120px' },
  }),
  label: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', color: 'fg' }),
  time: css.class({ flex: 'none', fontVariantNumeric: 'tabular-nums' }),
}

const Def = Html.component({ name: 'RunningTool', model: Model, message: RunningToolMessage, events: IslandEvents })

/** The chip without its params read: a test places it with `Placed`. */
export const RunningToolNoDeps = Def.make({
  init: $ => $.set({ threadId: '', call: null, now: 0 }).run(ReadThread.make()),
  subscriptions: $ => [
    $.model.threadId === '' ? false : Subscription.make('calls', $.model.threadId, watchCalls),
    $.model.call === null ? false : Subscription.make('tick', ticks),
    $.model.call === null ? false : Subscription.make('run', $.model.call.runId, watchRun),
  ],
  update: {
    Placed: ($, { threadId }) => $.evolve({ threadId }),
    Called: ($, { call }) => $.evolve({ call, now: Math.max($.model.now, call.startedAt) }),
    Ended: ($, { callId }) => ($.model.call !== null && (callId === '' || callId === $.model.call.callId) ? $.evolve({ call: null }) : $),
    Ticked: ($, { now }) => $.evolve({ now }),
  },
  view: (h, model) => {
    const call: Call | null = model.call
    if (call === null) return h.span.attr('data-running-tool-idle', '').attr('hidden', '')
    return h.span
      .class(styles.chip)
      .attr('data-running-tool', call.callId)
      .attr('role', 'status')
      .attr('data-tip', call.detail === '' ? call.label : call.detail)
      .attr('data-tip-side', 'top')
      .children(
        h.span.class(styles.label).children(h.span.class(textShimmer).attr('data-shimmer', '').children(call.label)),
        h.span
          .class(styles.time)
          .attr('data-part', 'running-time')
          .children(TextKit.duration({ millis: Math.max(0, model.now - call.startedAt) })),
      )
  },
})

export const RunningTool = RunningToolNoDeps.pipe(Component.provide([ReadThread.layer], { local: true }))

export default { component: RunningTool, events: IslandEvents } satisfies IslandModule
