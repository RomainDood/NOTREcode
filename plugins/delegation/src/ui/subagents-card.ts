import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { TextKit, wallSeconds } from '@notrecode/runtime-contracts/text'
import { messagesWatch } from '@notrecode/threads/contracts'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, inlineError } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { Clock, Effect, Schema, Stream } from 'effect'
import { delegationThreadSubagents, ThreadSubagent } from '../contracts.ts'
import { SubagentList } from './subagent-list.ts'

/**
 * The Subagents card's body in the thread's context column (`context.card:delegation.subagents`, owner 2026-12-16):
 * the same rows the composer's expanded list draws (`subagent-list.ts`) — each active subagent with its live step,
 * model and elapsed time, and its own ↗ to open it — plus the finished count from `delegation.threadSubagents`. The
 * card's header carries the running and finished counts; the body lists what runs now, or the finished count alone
 * once nothing runs. Re-read when the coordinator's thread gains a message, every 2 s while one runs (every 15 s
 * otherwise) and on a live wall-second tick while one runs.
 */

const empty: typeof delegationThreadSubagents.output.Type = {
  rows: [],
  count: 0,
  running: 0,
  finished: 0,
  runningText: '',
  finishedText: '',
}

export const SubagentsCardMessage = UiSchema.TaggedEnum({
  Loaded: { rows: Schema.Array(ThreadSubagent), finished: Schema.Number, now: Schema.Number },
  Failed: { message: Schema.String },
  Refresh: {},
  Ticked: { now: Schema.Number },
  OpenedThread: { threadId: Schema.String },
  RevealedCall: { callId: Schema.String },
})

export class LoadCard extends Command.Service<LoadCard>()('subagents-card/Load', { args: {}, success: SubagentsCardMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const params = yield* IslandParams
      const threadId = params.threadId ?? ''

      return () =>
        threadId === ''
          ? Effect.succeed(SubagentsCardMessage.Loaded({ rows: [], finished: 0, now: 0 }))
          : Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis
              const answer = yield* client.invoke(delegationThreadSubagents, { threadId }).pipe(Effect.orElseSucceed(() => empty))

              return SubagentsCardMessage.Loaded({ rows: answer.rows, finished: answer.finished, now })
            }).pipe(
              Effect.match({
                onSuccess: value => value,
                onFailure: error => SubagentsCardMessage.Failed({ message: `The thread's subagents could not be read: ${describeError(error)}` }),
              }),
            )
    }),
  )
}

const watchThread = (threadId: string) =>
  Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(messagesWatch, { thread: threadId, tail: 1 })))).pipe(
    Stream.map(() => SubagentsCardMessage.Refresh()),
    Stream.catchCause(() => Stream.empty),
  )

const fastPolls = Stream.tick('2 seconds').pipe(Stream.map(() => SubagentsCardMessage.Refresh()))
const slowPolls = Stream.tick('15 seconds').pipe(Stream.map(() => SubagentsCardMessage.Refresh()))
const ticks = wallSeconds.pipe(Stream.map(now => SubagentsCardMessage.Ticked({ now })))

const styles = {
  card: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0 }),
  finished: css.class({ margin: 0, paddingInline: 1, color: 'fg-subtle', fontSize: 'xs', fontVariantNumeric: 'tabular-nums' }),
}

const Model = Schema.Struct({
  threadId: Schema.String,
  rows: Schema.Array(ThreadSubagent),
  finished: Schema.Number,
  now: Schema.Number,
  error: Schema.String,
})

const Def = Html.component({ name: 'SubagentsCard', model: Model, message: SubagentsCardMessage, events: IslandEvents })

export const SubagentsCardNoDeps = Def.make({
  init: $ => $.set({ threadId: '', rows: [], finished: 0, now: 0, error: '' }).run(LoadCard.make()),
  update: {
    Loaded: ($, { rows, finished, now }) => $.evolve({ rows: [...rows], finished, now, error: '' }),
    Failed: ($, { message }) => $.evolve({ error: message }),
    Refresh: $ => $.run(LoadCard.make()),
    Ticked: ($, { now }) => $.evolve({ now }),
    OpenedThread: ($, { threadId }) => $.emit(IslandEvents.OpenPanel({ kind: 'thread', params: { threadId } })),
    RevealedCall: ($, { callId }) => $.emit(IslandEvents.RunCommand({ command: 'timeline.tool.reveal', input: { callId } })),
  },
  subscriptions: ({ model }) => {
    const running = model.rows.some(row => row.mark === 'running')
    return [
      model.threadId === '' ? false : Subscription.make('thread', model.threadId, watchThread),
      running ? Subscription.make('poll', 'fast', () => fastPolls) : Subscription.make('poll', 'slow', () => slowPolls),
      running ? Subscription.make('tick', 'clock', () => ticks) : false,
    ]
  },
  view: (h, model) => {
    const active = model.rows.filter(row => row.mark === 'running')
    const onOpen = (row: ThreadSubagent) =>
      row.threadId !== null
        ? SubagentsCardMessage.OpenedThread({ threadId: row.threadId })
        : row.callId !== null
          ? SubagentsCardMessage.RevealedCall({ callId: row.callId })
          : undefined
    return h.div
      .class(styles.card)
      .attr('data-part', 'subagents-card')
      .attr('data-subagents-active', String(active.length))
      .attr('data-subagents-finished', String(model.finished))
      .children(
        model.error !== '' && h.p.class(inlineError).attr('role', 'alert').children(model.error),
        active.length > 0 && SubagentList(h, { rows: active, now: model.now, onOpen, label: 'Active subagents' }),
        active.length === 0 &&
          model.finished > 0 &&
          h.p
            .class(classes(styles.finished))
            .attr('data-part', 'subagents-finished-count')
            .children(`${TextKit.plural({ count: model.finished, one: 'subagent' })} finished`),
      )
  },
})

/** Subagents card on Effect UI: its read takes this instance's thread (`local`). */
export const SubagentsCard = SubagentsCardNoDeps.pipe(Component.provide([LoadCard.layer], { local: true }))

export default { component: SubagentsCard, events: IslandEvents } satisfies IslandModule
