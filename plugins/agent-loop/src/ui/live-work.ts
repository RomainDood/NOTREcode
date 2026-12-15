import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { TextKit, wallSeconds } from '@notrecode/runtime-contracts/text'
import { ToolViews } from '@notrecode/runtime-contracts/tool-view'
import { runsGet, runsWatch } from '@notrecode/runs/contracts'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, phoneTargets, srOnly } from '@notrecode/web-plugin/design'
import { stackCard, stackIcons, stackReadable, stackRow, stackText, textShimmer } from '@notrecode/web-plugin/stack-card'
import { Clock, Effect, Option, Schema, Stream } from 'effect'
import { agentEvents, isAgentProgress } from '../contracts.ts'

/**
 * DSH's Working row above the composer, the top of its stack: while a turn runs, what it does now (the running tool call
 * or command, from `agent.events`), how long it has run, and Open in Runs; it unfolds into the steps so far. The first
 * item of the Working line (`thread.composer.working`), which the thread panel draws only while the turn works (not
 * parked on a person), with the turn as its `runId` param; the line's other items (subagents) follow it. Drawn only
 * once the turn has made a tool call: before the first one the card holds no row, and the composer's own spinner and
 * Stop already say the turn runs.
 */

const StepStatus = Schema.Literals(['running', 'approval', 'done', 'failed'])

/** One tool call of the running turn, timed by this page's clock when its event arrived. */
const Step = Schema.Struct({
  callId: Schema.String,
  tool: Schema.String,
  detail: Schema.String,
  startedAt: Schema.Number,
  endedAt: Schema.NullOr(Schema.Number),
  status: StepStatus,
})
type Step = typeof Step.Type

export const LiveWorkMessage = UiSchema.TaggedEnum({
  /** The slot item's params: the thread and the turn that works now. */
  Placed: { threadId: Schema.String, runId: Schema.String },
  /** The running turn's start (`runs.get`), the clock its duration is measured from. */
  TurnStarted: { runId: Schema.String, startedAt: Schema.Number },
  Called: { runId: Schema.String, callId: Schema.String, tool: Schema.String, detail: Schema.String, at: Schema.Number },
  Finished: { runId: Schema.String, callId: Schema.String, failed: Schema.Boolean, at: Schema.Number },
  Parked: { runId: Schema.String, callId: Schema.String },
  /** Once a second while the turn runs: the durations move. */
  Ticked: { now: Schema.Number },
  ToggledWorking: {},
  PressedRuns: {},
})

const LiveWorkModel = Schema.Struct({
  threadId: Schema.String,
  /** The turn the panel placed this row for; `''` until the params are read. */
  runId: Schema.String,
  /** The page's last tick: the durations are measured from it, so the view reads no clock. */
  now: Schema.Number,
  /** The running turn as this page saw it: its start and the tool calls so far. */
  turn: Schema.Struct({ runId: Schema.String, startedAt: Schema.Number, steps: Schema.Array(Step) }),
  /** The Working row is unfolded into its steps. */
  working: Schema.Boolean,
})
type LiveWorkModel = typeof LiveWorkModel.Type

/** The item's params as the panel hands them over. */
export class ReadPlace extends Command.Service<ReadPlace>()('agent-loop/live-work/ReadPlace', { args: {}, success: LiveWorkMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams

      return () => Effect.succeed(LiveWorkMessage.Placed({ threadId: params.threadId ?? '', runId: params.runId ?? '' }))
    }),
  )
}

/** A shell call's input: its command line is what DSH shows. */
const ShellInput = Schema.Union([Schema.Struct({ command: Schema.NonEmptyString }), Schema.Struct({ cmd: Schema.NonEmptyString })])
const decodeShell = Schema.decodeUnknownOption(ShellInput)

const toolLabel = (operationId: string) => ToolViews.label(undefined, operationId)

/** A lone field's value, else `key value` pairs: the one line the timeline's generic row also shows for a call. */
const argumentsLine = (input: Schema.Json): string => {
  const scalar = (value: Schema.Json) => (typeof value === 'string' ? value : JSON.stringify(value))
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return scalar(input)
  const entries = Object.entries(input)
  if (entries.length === 1) return scalar(entries[0]?.[1] ?? null)
  return entries.map(([key, value]) => `${key} ${scalar(value)}`).join(' · ')
}

/** A shell call's own command line; any other call reads as its tool and its arguments in one line. */
const detailOf = (operationId: string, input: Schema.Json): string =>
  Option.match(decodeShell(input), {
    onSome: shell => ('command' in shell ? shell.command : shell.cmd),
    onNone: () => `${toolLabel(operationId)} ${TextKit.clip({ text: argumentsLine(input), max: 160 })}`.trim(),
  })

/**
 * The running turn's start (`runs.get`; the page's clock when the run cannot be read): its duration is measured from it,
 * also after a reload.
 */
const readTurn = ([runId]: readonly [string]) =>
  Stream.fromEffect(
    KernelClient.use(client => client.invoke(runsGet, { runId })).pipe(
      Effect.map(run => run.createdAt),
      Effect.catch(() => Clock.currentTimeMillis),
      Effect.map(startedAt => LiveWorkMessage.TurnStarted({ runId, startedAt })),
    ),
  )

/** The thread's tool calls as `agent.events` reports them, each stamped with this page's clock. */
const watchCalls = ([threadId]: readonly [string]) =>
  Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(agentEvents, { threadId })))).pipe(
    Stream.filter(isAgentProgress),
    Stream.mapEffect(delivery =>
      Effect.map(Clock.currentTimeMillis, at => {
        const event = delivery.event
        const runId = event.runId
        if (event._tag === 'ToolCalled')
          return LiveWorkMessage.Called({ runId, callId: event.callId, tool: event.operationId, detail: detailOf(event.operationId, event.input), at })
        if (event._tag === 'ToolFinished') return LiveWorkMessage.Finished({ runId, callId: event.callId, failed: event.isError, at })
        if (event._tag === 'ApprovalNeeded') return LiveWorkMessage.Parked({ runId, callId: event.callId })
        return null
      }),
    ),
    Stream.filter(message => message !== null),
    Stream.catch(() => Stream.empty),
  )

/**
 * The calls the running turn made before this card was there to hear them, from its run journal (`runs.watch`, oldest
 * first, then live): a page opened, reloaded or reconnected mid-call showed "Thinking" for as long as that call ran
 * (owner 2026-12-11: minutes of a long shell command). A call already seen live changes nothing (`Called` keeps the
 * first), so the live events still bring each call's detail.
 */
const readJournal = ([runId]: readonly [string]) =>
  Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(runsWatch, { runId })))).pipe(
    Stream.map(entry => {
      const event = entry.event
      if (event._tag !== 'Progress') return null
      if (event.phase === 'started')
        return LiveWorkMessage.Called({ runId, callId: event.key, tool: event.label ?? '', detail: toolLabel(event.label ?? ''), at: entry.at })
      return LiveWorkMessage.Finished({ runId, callId: event.key, failed: event.phase === 'failed', at: entry.at })
    }),
    Stream.filter(message => message !== null),
    Stream.catch(() => Stream.empty),
  )

const ticks = wallSeconds.pipe(Stream.map(now => LiveWorkMessage.Ticked({ now })))

/** The call the turn is in now, else the last one it made; none before its first call. */
const currentStep = (steps: ReadonlyArray<Step>): Step | undefined =>
  steps.findLast(step => step.status === 'running' || step.status === 'approval') ?? steps.at(-1)

/** A call's steps with one of them changed: a step from another run or an unknown call changes nothing. */
const withStep = (steps: ReadonlyArray<Step>, callId: string, change: (step: Step) => Step) => steps.map(step => (step.callId === callId ? change(step) : step))

const working = {
  steps: css.class({
    display: 'flex',
    flexDirection: 'column',
    margin: 0,
    paddingTop: 0,
    paddingBottom: 1,
    paddingLeft: 5,
    paddingRight: 1,
    listStyle: 'none',
  }),
  step: css.class({ display: 'flex', alignItems: 'center', gap: 1, minHeight: '28px', fontSize: 'xs', color: 'fg-muted' }),
  stepTool: css.class({ flex: 'none', color: 'fg' }),
}

const stepMarks = {
  running: css.class({
    flex: 'none',
    width: '6px',
    height: '6px',
    borderRadius: 'round',
    backgroundColor: 'accent',
    animation: 'pulse 1.4s ease-in-out infinite',
  }),
  approval: css.class({ flex: 'none', width: '6px', height: '6px', borderRadius: 'round', backgroundColor: 'warning' }),
  done: css.class({ flex: 'none', width: '6px', height: '6px', borderRadius: 'round', backgroundColor: 'success' }),
  failed: css.class({ flex: 'none', width: '6px', height: '6px', borderRadius: 'round', backgroundColor: 'danger' }),
} satisfies Record<Step['status'], string>

const LiveWorkDef = Html.component({ name: 'LiveWork', model: LiveWorkModel, message: LiveWorkMessage, events: IslandEvents })

/** How long a step ran, or has run: a running step counts to the page's last tick. */
const stepTime = (step: Step, now: number) => TextKit.duration({ millis: (step.endedAt ?? now) - step.startedAt })

/** The Working row without its params read: a test places it with `Placed`. */
export const LiveWorkNoDeps = LiveWorkDef.make({
  init: $ => $.set({ threadId: '', runId: '', now: 0, turn: { runId: '', startedAt: 0, steps: [] }, working: false }).run(ReadPlace.make()),
  subscriptions: $ => {
    const running = $.model.runId !== ''
    return [
      $.model.threadId === '' ? false : Subscription.make('calls', [$.model.threadId] as const, watchCalls),
      running ? Subscription.make('turn', [$.model.runId] as const, readTurn) : false,
      running ? Subscription.make('journal', [$.model.runId] as const, readJournal) : false,
      running ? Subscription.make('tick', ticks) : false,
    ]
  },
  update: {
    Placed: ($, { threadId, runId }) => $.evolve({ threadId, runId }),
    TurnStarted: ($, { runId, startedAt }) =>
      $.evolve({
        turn: runId === $.model.turn.runId ? { ...$.model.turn, startedAt } : { runId, startedAt, steps: [] },
        now: Math.max($.model.now, startedAt),
      }),
    Called: ($, step) => {
      const turn = step.runId === $.model.turn.runId ? $.model.turn : { runId: step.runId, startedAt: step.at, steps: [] }
      const known = turn.steps.find(each => each.callId === step.callId)
      // A call the journal named first carries its tool only: the live event's detail (the command, the file) fills it.
      if (known !== undefined)
        return known.detail === toolLabel(known.tool) && step.detail !== known.detail
          ? $.evolve({ turn: { ...turn, steps: withStep(turn.steps, step.callId, each => ({ ...each, detail: step.detail })) } })
          : $
      const next: Step = { callId: step.callId, tool: step.tool, detail: step.detail, startedAt: step.at, endedAt: null, status: 'running' }
      // A turn of hundreds of calls keeps its last 200 in the fold: the timeline holds them all.
      return $.evolve({ turn: { ...turn, steps: [...turn.steps, next].slice(-200) }, now: Math.max($.model.now, step.at) })
    },
    Finished: ($, { runId, callId, failed, at }) =>
      runId === $.model.turn.runId
        ? $.evolve({
            turn: { ...$.model.turn, steps: withStep($.model.turn.steps, callId, step => ({ ...step, endedAt: at, status: failed ? 'failed' : 'done' })) },
          })
        : $,
    Parked: ($, { runId, callId }) =>
      runId === $.model.turn.runId
        ? $.evolve({ turn: { ...$.model.turn, steps: withStep($.model.turn.steps, callId, step => ({ ...step, status: 'approval' })) } })
        : $,
    Ticked: ($, { now }) => $.evolve({ now }),
    ToggledWorking: $ => $.evolve({ working: !$.model.working }),
    PressedRuns: $ => $.emit(IslandEvents.OpenPanel({ kind: 'runs', params: {} })),
  },
  view: (h, model) => {
    const turn = model.turn.runId === model.runId ? model.turn : undefined
    // A card with no tool call yet holds only a spinner and its word: the composer's own seat says the turn runs.
    return h.div.attr('data-part', 'live-work').children(model.runId !== '' && (turn?.steps.length ?? 0) > 0 && workingView(h, model))
  },
})

/**
 * DSH's Working row: the fold, a spinner, what the turn does now (mono, cut to one line, whole on hover), how long the
 * turn has worked, and Open in Runs. Unfolded, the calls so far, each with its mark and time.
 */
const workingView = (h: Html.H<typeof LiveWorkMessage.Type>, model: LiveWorkModel) => {
  const turn = model.turn.runId === model.runId ? model.turn : undefined
  const steps = turn?.steps ?? []
  const current = currentStep(steps)
  // The turn's time, never the running call's.
  const since = turn?.startedAt ?? 0
  const duration = since > 0 && model.now > 0 ? TextKit.elapsed({ since, now: model.now }) : ''
  return h.div
    .key('working')
    .class(classes(stackCard, stackRow.card))
    .attr('data-part', 'working')
    .attr('data-run', model.runId)
    .attr('data-dock-approval', current?.status === 'approval' ? '' : undefined)
    .children(
      h.div.class(classes(stackRow.line, phoneTargets)).children(
        h.button
          .attr('type', 'button')
          .class(stackRow.toggle)
          .attr('data-part', 'working-toggle')
          .attr('aria-expanded', model.working ? 'true' : 'false')
          .attr('aria-label', model.working ? 'Fold the steps' : `Show the steps so far (${steps.length})`)
          .attr('data-tip', model.working ? 'Fold the steps' : 'Show the steps so far')
          .on('click', LiveWorkMessage.ToggledWorking())
          .children(h.span.class(stackIcons.chevron).attr('aria-hidden', 'true')),
        h.span.class(stackRow.word).attr('role', 'status').children(h.span.class(textShimmer).attr('data-shimmer', '').children('Working')),
        h.span
          .class(classes(stackRow.detail, stackText))
          .attr('data-part', 'working-detail')
          .attrs(stackReadable(current?.detail ?? ''))
          .children(current?.detail ?? ''),
        h.span.class(stackRow.duration).attr('data-part', 'working-duration').children(duration),
        h.button
          .attr('type', 'button')
          .class(stackRow.open)
          .attr('data-live-action', 'runs')
          .attr('aria-label', 'Open in Runs')
          .on('click', LiveWorkMessage.PressedRuns())
          .children(h.span.class(stackRow.openWords).children('Open in Runs'), h.span.class(stackIcons.external).attr('aria-hidden', 'true')),
      ),
      model.working &&
        h.ol
          .class(working.steps)
          .attr('data-part', 'working-steps')
          .children(
            ...steps.map(step =>
              h.li
                .key(step.callId)
                .class(working.step)
                .attr('data-step', step.callId)
                .attr('data-status', step.status)
                .children(
                  h.span.class(stepMarks[step.status]).attr('aria-hidden', 'true'),
                  h.span.class(srOnly).children(step.status),
                  h.span.class(working.stepTool).children(toolLabel(step.tool)),
                  h.span.class(classes(stackRow.detail, stackText)).attrs(stackReadable(step.detail)).children(step.detail),
                  h.span.class(stackRow.duration).children(stepTime(step, model.now)),
                ),
            ),
          ),
    )
}

export const LiveWork = LiveWorkNoDeps.pipe(Component.provide([ReadPlace.layer], { local: true }))

export default { component: LiveWork, events: IslandEvents } satisfies IslandModule
