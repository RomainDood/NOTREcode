import { agentRun } from '@notrecode/agent-loop/contracts'
import { questionsAsk } from '@notrecode/agent-loop/questions'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { type Goal, goalsBlock, goalsComplete, goalsContinue, goalsGet } from '@notrecode/goals/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation, type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { KernelHandle, type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { runsGet, runsWatch, RunStates } from '@notrecode/runs/contracts'
import { type Migration, migrate } from '@notrecode/storage'
import { messagesList, messagesSend, threadsCreate, threadsGet } from '@notrecode/threads/contracts'
import { Cause, Clock, Effect, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import {
  allThreadEvents,
  operations,
  type SubscriptionEntry,
  ThreadWatchRefused,
  threadsMute,
  threadsSubscribe,
  threadsSubscriptions,
  threadsUnsubscribe,
} from './contracts.ts'
import { makeWatchStore, type WatchRecord } from './store.ts'
import { subscriptionsCommand, subscriptionsMenuItem, subscriptionsPanel } from './ui-metadata.ts'
import { defaultPreviewChars, notifyGoalExtension, notifyQuestionExtension, type NotifyTurnData, notifyTurnExtension, WatchModel } from './watch-model.ts'

export interface ThreadNotifyOptions {
  /** How much of the turn's last answer a notice quotes, in characters. Default 320. */
  readonly previewChars?: number
  /** Tell subscribers when the thread asks a question and waits for the answer. Default true. */
  readonly questions?: boolean
  /** Tell subscribers when the thread's goal completes, blocks or pauses. Default true. */
  readonly goals?: boolean
}

const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-thread-notify',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.andThen(
        sql`CREATE TABLE thread_turn_watches (
          subscriber_thread TEXT NOT NULL,
          target_thread TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          created_by TEXT NOT NULL,
          source TEXT NOT NULL,
          PRIMARY KEY (subscriber_thread, target_thread)
        )`,
        Effect.andThen(
          sql`CREATE INDEX thread_turn_watches_target ON thread_turn_watches (target_thread, created_at)`,
          Effect.andThen(
            sql`CREATE TABLE thread_turn_notices (
              run_id TEXT NOT NULL,
              subscriber_thread TEXT NOT NULL,
              target_thread TEXT NOT NULL,
              claimed_at INTEGER NOT NULL,
              message_id TEXT,
              PRIMARY KEY (run_id, subscriber_thread)
            )`,
            Effect.andThen(
              sql`CREATE INDEX thread_turn_notices_target ON thread_turn_notices (target_thread, claimed_at)`,
              sql`CREATE TABLE thread_notify_state (id INTEGER PRIMARY KEY CHECK (id = 1), cursor INTEGER NOT NULL)`,
            ),
          ),
        ),
      ),
    ),
  },
  {
    /** A muted watch keeps recording turns and stops waking its subscriber: one column, defaulting to waking. */
    id: '002-thread-notify-mute',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => sql`ALTER TABLE thread_turn_watches ADD COLUMN muted INTEGER NOT NULL DEFAULT 0`),
  },
  {
    /** Which events a watch reports (`threads.subscribe`): every one for the watches recorded before the choice existed. */
    id: '003-thread-notify-events',
    run: Effect.flatMap(
      Effect.service(SqlClient.SqlClient),
      sql => sql`ALTER TABLE thread_turn_watches ADD COLUMN events TEXT NOT NULL DEFAULT 'turn,question,goal'`,
    ),
  },
]

/** A turn's messages are read newest first, bounded: the answer this turn posted is in the last few. */
const answerScanLimit = 30

/** Notice claims older than this are pruned at boot: the table is an idempotency key, not a history. */
const noticeRetentionMillis = 30 * 24 * 3_600_000

/** What a failure says in a log line, without leaking the whole cause into one sentence. */
const failureMessage = (error: { readonly _tag: string; readonly message?: string }) =>
  `${error._tag}${error.message === undefined ? '' : `: ${error.message}`}`

/** The notice is posted and the turn woken as this installation's notifier, never as the person driving the process. */
const notifierInvocation = (subscriber: string, runId: string): Invocation => ({
  participant: { id: 'thread-notify', kind: 'automation' },
  scope: { thread: subscriber },
  correlationId: runId,
})

/**
 * The plugin's UI (`plans/work/plugin-ui.md` §7): one panel kind, drawn by its own Effect UI island, which the shell
 * loads when the panel is first opened — the Subscriptions panel (`ui/subscriptions.ts`) lists both directions and
 * mutes or stops one pair.
 */
const subscriptionsUi = contributeUi({ plugin: 'thread-notify', entries: [subscriptionsPanel, subscriptionsCommand, subscriptionsMenuItem] })

/**
 * Turns of threads an agent created or asked to watch report back to the creator: each `agent.turn` run end sends one
 * notice (status and a bounded answer) to every subscribed thread and wakes it. Delegation children are excluded by
 * their creator passing `notifyCreator: false`, because `delegation.report` already wakes the coordinator with results.
 *
 * Delivery is the typed context-injection path, not `notify.publish`: the subscriber is an agent turn, so the notice is
 * a thread message (a `Text` part plus the typed `Extension` part `thread-notify.turn`) that the agent loop reads as
 * input, followed by `agent.run` on that thread. `notify.publish` reaches a person's inbox and would never wake it.
 */
export const threadNotifyPlugin = (options: ThreadNotifyOptions = {}) =>
  definePlugin({
    id: 'thread-notify',
    version: '0.1.0',
    operations,
    setup: Effect.gen(function* () {
      const previewChars = Math.max(80, Math.min(2_000, options.previewChars ?? defaultPreviewChars))
      yield* migrate({ plugin: 'thread-notify', migrations })
      const sql = yield* SqlClient.SqlClient
      const store = makeWatchStore(sql)
      const handle = yield* KernelHandle

      yield* store
        .pruneNotices((yield* Clock.currentTimeMillis) - noticeRetentionMillis)
        .pipe(
          Effect.catchTag('ThreadNotifyStorageFailed', error =>
            Effect.logWarning(`the stale turn-end notices were not pruned: ${failureMessage(error)}; ${error.hint}`),
          ),
        )

      /** The thread a caller hears from: only an agent's own thread scope, never a person or an automation. */
      const creatorThreadOf = (invocation: Invocation) => (invocation.participant.kind === 'agent' ? invocation.scope.thread : undefined)

      /** Record the edge unless the pair would wake the two threads forever; a refusal is logged with its recovery hint. */
      const recordEdge = (input: { readonly subscriber: string; readonly target: string; readonly by: string; readonly source: 'create' | 'prompt' }) =>
        Effect.gen(function* () {
          const refusal = WatchModel.refusalOf({ ...input, edges: yield* store.edges })
          if (refusal !== undefined) {
            yield* Effect.logWarning(`no turn-end notice was recorded: ${refusal.message}`, {
              subscriber: input.subscriber,
              target: input.target,
              hint: refusal.hint,
            })
            return
          }
          yield* store.subscribe({ ...input, at: yield* Clock.currentTimeMillis })
        }).pipe(
          Effect.catchTag('ThreadNotifyStorageFailed', error =>
            Effect.logWarning(`the turn-end subscription was not recorded: ${failureMessage(error)}; ${error.hint}`),
          ),
        )

      const creatorEdge = whenLoaded(
        contribute(threadsCreate).observe({
          name: 'creator-turn-notices',
          tap: event => {
            if (event._tag !== 'Succeeded' || event.input.notifyCreator === false) return Effect.void
            return Effect.gen(function* () {
              const invocation = yield* CurrentInvocation
              const subscriber = creatorThreadOf(invocation)
              if (subscriber === undefined || subscriber === event.output.id) return
              yield* recordEdge({ subscriber, target: event.output.id, by: invocation.participant.id, source: 'create' })
            })
          },
        }),
      )

      /**
       * A prompt the caller asked to watch: the edge exists before the turn can end, so the first turn end is not missed.
       * `messages.send` is how an agent prompts another thread; `agent.delegate` reports its children itself.
       */
      const promptEdge = whenLoaded(
        contribute(messagesSend).observe({
          name: 'watched-prompt-turn-notices',
          tap: event => {
            if (event._tag !== 'Succeeded' || event.input.watch !== true) return Effect.void
            return Effect.gen(function* () {
              const invocation = yield* CurrentInvocation
              const subscriber = creatorThreadOf(invocation)
              if (subscriber === undefined || subscriber === event.output.thread) return
              yield* recordEdge({ subscriber, target: event.output.thread, by: invocation.participant.id, source: 'prompt' })
            })
          },
        }),
      )

      /**
       * The thread whose subscriptions a caller may read and mute: its own run scope, or — for a person, whose call has
       * no thread — the thread it names. A thread naming another one is refused, never silently answered for its own.
       */
      const readableThread = (invocation: Invocation, requested: string | undefined) =>
        Effect.gen(function* () {
          const scope = invocation.scope.thread
          if (scope !== undefined && requested !== undefined && requested !== scope)
            return yield* new ThreadWatchRefused({
              message: `thread ${scope} may not read or mute the subscriptions of thread ${requested}`,
              hint: 'A thread reads and mutes only its own subscriptions; a person changes another thread’s with `notre threads subscriptions --thread-id <id>`.',
            })
          const thread = scope ?? requested
          if (thread === undefined)
            return yield* new ThreadWatchRefused({
              message: 'no thread to read subscriptions for',
              hint: 'Call it inside a thread, or pass thread (the subscriber thread’s id).',
            })

          return thread
        })

      /** Each end's title, read once per entry: a thread that is gone or unreadable still lists, with its id and no title. */
      const titled = (kernel: KernelShape, records: ReadonlyArray<WatchRecord>) =>
        Effect.gen(function* () {
          const entries: Array<SubscriptionEntry> = []
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one title lookup per listed subscription
          for (const record of records) {
            const thread = yield* kernel.invoke(threadsGet, { thread: record.thread }).pipe(Effect.orElseSucceed(() => null))
            entries.push({
              thread: record.thread,
              title: thread?.title ?? null,
              muted: record.muted,
              source: record.source,
              since: record.since,
              events: [...record.events],
            })
          }

          return entries
        })

      const subscriptions = contribute(threadsSubscriptions).impl({
        name: 'thread-notify',
        run: input =>
          Effect.gen(function* () {
            const invocation = yield* CurrentInvocation
            const thread = yield* readableThread(invocation, input.thread)
            const kernel = yield* handle.ready

            return {
              thread,
              watching: yield* titled(kernel, yield* store.watchingOf(thread)),
              watchers: yield* titled(kernel, yield* store.watchersOf(thread)),
            }
          }),
      })

      const mute = contribute(threadsMute).impl({
        name: 'thread-notify',
        run: input =>
          Effect.gen(function* () {
            const invocation = yield* CurrentInvocation
            const subscriber = yield* readableThread(invocation, input.thread)
            return yield* store.mute({ subscriber, target: input.target, muted: input.muted })
          }),
      })

      /**
       * A subscription a person or an agent asks for by name: the same loop guard as the ones `threads.create` and a
       * watched prompt record, so two threads never wake each other forever. A pair already recorded gets the new events
       * and keeps its mute.
       */
      const subscribe = contribute(threadsSubscribe).impl({
        name: 'thread-notify',
        run: input =>
          Effect.gen(function* () {
            const invocation = yield* CurrentInvocation
            const subscriber = yield* readableThread(invocation, input.subscriberThreadId)
            const events = [...new Set(input.events ?? allThreadEvents)]
            const refusal = WatchModel.refusalOf({ subscriber, target: input.threadId, edges: yield* store.edges })
            const recorded = (yield* store.edges).some(edge => edge.subscriber === subscriber && edge.target === input.threadId)
            if (refusal !== undefined && !recorded) return yield* new ThreadWatchRefused({ message: refusal.message, hint: refusal.hint })
            if (recorded) {
              yield* store.setEvents({ subscriber, target: input.threadId, events })
              return { subscribed: false, events }
            }
            const subscribed = yield* store.subscribe({
              subscriber,
              target: input.threadId,
              by: invocation.participant.id,
              source: 'manual',
              at: yield* Clock.currentTimeMillis,
              events,
            })

            return { subscribed, events }
          }),
      })

      const unsubscribe = contribute(threadsUnsubscribe).impl({
        name: 'thread-notify',
        run: input =>
          Effect.gen(function* () {
            const invocation = yield* CurrentInvocation
            const subscriber = invocation.scope.thread ?? input.subscriberThreadId
            if (subscriber === undefined)
              return yield* new ThreadWatchRefused({
                message: 'threads.unsubscribe has no subscriber thread',
                hint: 'Call it inside a thread, or pass subscriberThreadId (the thread that was hearing the notices).',
              })

            return { removed: yield* store.unsubscribe({ subscriber, target: input.threadId }) }
          }),
      })

      const exposures = exposeTools({
        name: 'thread-notify',
        entries: [
          {
            _tag: 'Tool',
            operation: threadsSubscriptions.id,
            render: {
              _tag: 'Text',
              lines: [
                'watching from {thread}:',
                { each: 'watching', empty: '  nothing', lines: ['  {thread} {muted|yes:muted}{muted|no:wakes you} · {source} · since {since|time}'] },
                'watchers of {thread}:',
                { each: 'watchers', empty: '  nobody', lines: ['  {thread} {muted|yes:muted}{muted|no:wakes it} · {source} · since {since|time}'] },
              ],
            },
          },
          {
            _tag: 'Tool',
            operation: threadsMute.id,
            render: {
              _tag: 'Text',
              lines: [
                '{muted|yes:muted}{muted|no:waking} the subscription to {target}',
                { when: '{changed|no:yes}', lines: ['that thread is not watching it, so nothing changed'] },
              ],
            },
          },
          {
            _tag: 'Tool',
            operation: threadsSubscribe.id,
            render: {
              _tag: 'Text',
              lines: ['{subscribed|yes:now hears}{subscribed|no:still hears} that thread: {events|join}'],
            },
          },
          {
            _tag: 'Tool',
            operation: threadsUnsubscribe.id,
            render: { _tag: 'Text', lines: ['{removed|yes:stopped the turn-end notices for that thread}{removed|no:that thread was not watching it}'] },
          },
        ],
      })

      /** The title, status, reason and bounded answer one turn end reports; read once per target, not per subscriber. */
      const noticeOf = (kernel: KernelShape, runId: string) =>
        Effect.gen(function* () {
          const run = yield* kernel.invoke(runsGet, { runId }).pipe(Effect.catchTag('RunNotFound', () => Effect.succeed(null)))
          if (run === null || !WatchModel.isTurn(run.kind) || run.threadId === null || !RunStates.isTerminal(run.state)) return null
          const target = run.threadId
          const wakes = yield* store.wakesOf(target)
          if (wakes.length === 0) return null
          const targetThread = yield* kernel.invoke(threadsGet, { thread: target }).pipe(Effect.catchTag('ThreadNotFound', () => Effect.succeed(null)))
          if (targetThread === null || targetThread.archivedAt !== null) return null
          const answer = WatchModel.answerOf((yield* kernel.invoke(messagesList, { thread: target, order: 'desc', limit: answerScanLimit })).messages, runId)

          return { run, target, wakes, title: targetThread.title, answer }
        })

      /**
       * Post the one notice a subscriber gets for one event (`key`: a run id, a question call, a goal revision), then wake
       * its thread so the creator reads it — unless the subscription is muted, which records the turn and wakes nobody.
       */
      const deliver = (
        kernel: KernelShape,
        input: {
          readonly key: string
          readonly target: string
          readonly subscriber: string
          readonly text: string
          readonly kind: string
          readonly wake: boolean
          readonly data: Record<string, string>
        },
      ) =>
        Effect.gen(function* () {
          const claimed = yield* store.claimNotice({
            runId: input.key,
            subscriber: input.subscriber,
            target: input.target,
            at: yield* Clock.currentTimeMillis,
          })
          if (!claimed) return
          const subscriberThread = yield* kernel
            .invoke(threadsGet, { thread: input.subscriber })
            .pipe(Effect.catchTag('ThreadNotFound', () => Effect.succeed(null)))
          if (subscriberThread === null || subscriberThread.archivedAt !== null) return
          const message = yield* kernel
            .invoke(messagesSend, {
              thread: input.subscriber,
              parts: [
                { _tag: 'Text', text: input.text },
                { _tag: 'Extension', kind: input.kind, data: { ...input.data } },
              ],
            })
            .pipe(
              withInvocation(notifierInvocation(input.subscriber, input.key)),
              Effect.catchTag('ThreadArchived', () => Effect.succeed(null)),
              Effect.catchTag('ThreadNotFound', () => Effect.succeed(null)),
            )
          if (message === null) return
          yield* store.noticeSent({ runId: input.key, subscriber: input.subscriber, messageId: message.id })
          if (!input.wake) {
            yield* Effect.logDebug(`the muted subscription recorded the turn end of ${input.target} without waking ${input.subscriber}`)
            return
          }
          yield* kernel.invoke(agentRun, { threadId: input.subscriber }).pipe(
            withInvocation(notifierInvocation(input.subscriber, input.key)),
            Effect.catchTag('ThreadArchived', error => Effect.logDebug(`the notice was posted but the creator thread was archived: ${failureMessage(error)}`)),
            Effect.catchTag('ThreadNotFound', error => Effect.logDebug(`the notice was posted but the creator thread is gone: ${failureMessage(error)}`)),
            Effect.catchTag('NothingToRun', error =>
              Effect.logDebug(`the notice was posted but the creator thread has nothing to run: ${failureMessage(error)}`),
            ),
            Effect.catchTag('AgentNotFound', error =>
              Effect.logWarning(`the notice was posted but no agent turn started: ${failureMessage(error)}; ${error.hint}`),
            ),
            Effect.catchTag('AgentModelMissing', error =>
              Effect.logWarning(`the notice was posted but no agent turn started: ${failureMessage(error)}; ${error.hint}`),
            ),
            // A notice wakes only a thread that names what it runs on: one with no route keeps the notice unread for a person.
            Effect.catchTag('TurnRouteMissing', error =>
              Effect.logInfo(`the notice was posted but ${input.subscriber} has no model or agent to wake on; ${error.hint}`),
            ),
          )
        })

      const reportRun = (kernel: KernelShape, runId: string) =>
        Effect.gen(function* () {
          const notice = yield* noticeOf(kernel, runId)
          if (notice === null) return
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one notice per subscriber, in recorded order
          for (const { subscriber, muted } of notice.wakes.filter(wake => wake.events.includes('turn'))) {
            const data: NotifyTurnData = { runId, target: notice.target, subscriber, status: notice.run.state }
            yield* deliver(kernel, {
              key: runId,
              target: notice.target,
              subscriber,
              wake: !muted,
              text: WatchModel.textOf({
                title: notice.title,
                target: notice.target,
                status: notice.run.state,
                reason: notice.run.reason,
                answer: notice.answer,
                previewChars,
              }),
              kind: notifyTurnExtension,
              data,
            }).pipe(Effect.catchCause(cause => Effect.logWarning(`the turn-end notice for thread ${subscriber} failed: ${Cause.pretty(cause)}`)))
          }
        })

      /** One event of a target thread that is not a turn end (a question, a goal stop), told to each live subscriber once. */
      const reportEvent = (input: {
        /** The subscriptions that chose this event hear it; the others stay quiet. */
        readonly event: 'question' | 'goal'
        readonly key: string
        readonly target: string
        readonly kind: string
        readonly text: (title: string) => string
        readonly data: Record<string, string>
      }) =>
        Effect.gen(function* () {
          const kernel = yield* handle.ready
          const wakes = (yield* store.wakesOf(input.target)).filter(wake => wake.events.includes(input.event))
          if (wakes.length === 0) return
          const targetThread = yield* kernel.invoke(threadsGet, { thread: input.target }).pipe(Effect.catchTag('ThreadNotFound', () => Effect.succeed(null)))
          if (targetThread === null || targetThread.archivedAt !== null) return
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one notice per subscriber, in recorded order
          for (const { subscriber, muted } of wakes) {
            yield* deliver(kernel, {
              key: input.key,
              target: input.target,
              subscriber,
              wake: !muted,
              text: input.text(targetThread.title),
              kind: input.kind,
              data: { ...input.data, target: input.target, subscriber },
            })
          }
        }).pipe(Effect.catchCause(cause => Effect.logWarning(`the ${input.kind} notice for thread ${input.target} failed: ${Cause.pretty(cause)}`)))

      /**
       * A question parks the asking turn until a person answers: tell the subscribers when it is asked, not when the turn
       * finally ends. Keyed by the asking call, so a resumed turn that re-asks the same question sends nothing new.
       */
      const questionNotices = whenLoaded(
        contribute(questionsAsk).observe({
          name: 'question-notices',
          tap: event => {
            if (event._tag !== 'Started') return Effect.void
            return Effect.gen(function* () {
              const invocation = yield* CurrentInvocation
              const target = event.input.threadId ?? invocation.scope.thread
              if (target === undefined) return
              const asked = event.input.questions
              const first = asked[0]
              if (first === undefined) return
              const question = asked.map(each => each.question).join('; ')
              yield* reportEvent({
                event: 'question',
                key: `question:${invocation.correlationId}:${target}:${question}`.slice(0, 400),
                target,
                kind: notifyQuestionExtension,
                text: title =>
                  WatchModel.questionTextOf({
                    title,
                    target,
                    question,
                    choices: asked.flatMap(each => (each.options ?? []).map(option => option.label)),
                  }),
                data: { question: question.slice(0, 400) },
              })
            })
          },
        }),
      )

      /** A goal that stopped working (complete, blocked, paused), told once per goal revision. */
      const goalStopped = (goal: Goal) =>
        goal.phase === 'active'
          ? Effect.void
          : reportEvent({
              event: 'goal',
              key: `goal:${goal.id}:${goal.revision}`,
              target: goal.threadId,
              kind: notifyGoalExtension,
              text: title =>
                WatchModel.goalTextOf({
                  title,
                  target: goal.threadId,
                  objective: goal.objective,
                  phase: goal.phase,
                  detail: goal.phase === 'complete' ? goal.evidence : (goal.reason?.message ?? null),
                }),
              data: { goalId: goal.id, phase: goal.phase },
            })

      const goalNotices = [
        whenLoaded(
          contribute(goalsComplete).observe({
            name: 'goal-notices',
            tap: event => (event._tag === 'Succeeded' ? goalStopped(event.output) : Effect.void),
          }),
        ),
        whenLoaded(
          contribute(goalsBlock).observe({
            name: 'goal-notices',
            tap: event => (event._tag === 'Succeeded' && event.output.blocked ? goalStopped(event.output.goal) : Effect.void),
          }),
        ),
        whenLoaded(
          contribute(goalsContinue).observe({
            name: 'goal-notices',
            tap: event => {
              if (event._tag !== 'Succeeded' || (event.output.action !== 'blocked' && event.output.action !== 'paused')) return Effect.void
              const goalId = event.output.goalId
              return Effect.gen(function* () {
                const kernel = yield* handle.ready
                const found = yield* kernel.invoke(goalsGet, { id: goalId })
                if (found.goal !== null) yield* goalStopped(found.goal)
              }).pipe(Effect.catchCause(cause => Effect.logWarning(`the goal notice for goal ${goalId} failed: ${Cause.pretty(cause)}`)))
            },
          }),
        ),
      ]

      /**
       * The run-settle observer: one `runs.watch` subscription for the process, resumed from the stored cursor so a
       * restart catches up on turns that ended meanwhile; the claim table makes a replay (or a second process) send one.
       */
      const followSettles = Effect.gen(function* () {
        const kernel = yield* handle.ready
        const cursor = yield* store.cursor
        yield* kernel.stream(runsWatch, cursor === undefined ? { fromNow: true } : { after: cursor }).pipe(
          Stream.filter(event => event.event._tag === 'Lifecycle'),
          Stream.runForEach(event =>
            reportRun(kernel, event.runId).pipe(
              Effect.andThen(store.saveCursor(event.cursor)),
              Effect.catchCause(cause => Effect.logWarning(`a turn-end notice pass failed: ${Cause.pretty(cause)}`)),
            ),
          ),
        )
      })
      yield* Effect.forkScoped(followSettles)

      return [
        creatorEdge,
        promptEdge,
        subscriptions,
        mute,
        subscribe,
        unsubscribe,
        subscriptionsUi,
        whenLoaded(exposures),
        ...(options.questions === false ? [] : [questionNotices]),
        ...(options.goals === false ? [] : goalNotices),
      ]
    }),
  })
