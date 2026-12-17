import { EventBus, EventTopic } from '@notrecode/events-bus'
import { claimApprovalIssuer } from '@notrecode/kernel/approval-claim'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { makeApprovalGrants } from '@notrecode/runs'
import { runKind } from '@notrecode/runs/authoring'
import { Cause, Effect, Option, Schema, Semaphore } from 'effect'
import { makeCacheWarmer } from './cache-warm.ts'
import { agentContext } from './context-contracts.ts'
import { AgentEvent, contextCompact, operations } from './contracts.ts'
import { followInterrupts } from './interrupt-notice.ts'
import { agentMode, agentPlanApprove } from './mode-contracts.ts'
import { makePreExpiryCompactor } from './pre-expiry-compaction.ts'
import { PromptPrefix } from './prompt-prefix.ts'
import { questionOperations } from './question-contracts.ts'
import { queueOperations } from './queue-contracts.ts'
import { agentStopCheck } from './seams.ts'
import { AgentLoopSettings } from './settings-contracts.ts'
import { resolveSettings } from './settings.ts'
import { makeSteering } from './steering.ts'
import { turnOperations } from './turn-summary-contracts.ts'
import { hasPending, turnBody } from './turn.ts'
import { agentsDetailDomain } from './contributions/agents-detail.ts'
import { agentsDomain } from './contributions/agents.ts'
import { approvalDomain } from './contributions/approval.ts'
import { compactionDomain } from './contributions/compaction.ts'
import { composerDomain } from './contributions/composer.ts'
import { contextDomain } from './contributions/context.ts'
import { contextReportDomain } from './contributions/context-report.ts'
import { eventsDomain } from './contributions/events.ts'
import { exposureDomain } from './contributions/exposure.ts'
import { questionsDomain } from './contributions/questions.ts'
import { queueDomain } from './contributions/queue.ts'
import { seamsDomain } from './contributions/seams.ts'
import { settingsDomain } from './contributions/settings.ts'
import type { AgentLoopSources, ContributionDomain, TurnState } from './contributions/sources.ts'
import { steeringDomain } from './contributions/steering.ts'
import { threadRouteDomain } from './contributions/thread-route.ts'
import { toolsDomain } from './contributions/tools.ts'
import { turnSummaryDomain } from './contributions/turn-summary.ts'
import { agentLoopTurnsDomain, Turns } from './contributions/turns.ts'
import { threadsDomain } from './contributions/threads.ts'
import { viewsDomain } from './contributions/views.ts'

/** Partial turn updates on the event bus: every process sharing the bus backend sees them. */
export const agentEventsTopic = EventTopic.make({ name: 'agent.events', schema: AgentEvent })

/**
 * The domain modules under `contributions/`, one coherent group of the loop's contributions each: a new contribution
 * joins its domain's file instead of the one shared tail every feature used to edit. The composed order is this list by
 * `order`, and a test proves it is the registration this plugin had before the split.
 */
export const agentLoopContributionDomains: ReadonlyArray<ContributionDomain> = [
  turnSummaryDomain,
  viewsDomain,
  questionsDomain,
  queueDomain,
  threadsDomain,
  composerDomain,
  agentLoopTurnsDomain,
  steeringDomain,
  threadRouteDomain,
  agentsDomain,
  contextDomain,
  seamsDomain,
  agentsDetailDomain,
  contextReportDomain,
  toolsDomain,
  compactionDomain,
  settingsDomain,
  exposureDomain,
  eventsDomain,
  approvalDomain,
]

/**
 * The native agent loop: the first implementation of `agent.run`. A turn is a durable `agent.turn` run whose body calls
 * `models.invoke`, runs tool calls as kernel operations and repeats; it registers the run kind, the agent operations,
 * the default `context.compact` and a guard that keeps agents from approving their own runs.
 */
export const agentLoopPlugin = (options: AgentLoopSettings = {}) =>
  definePlugin({
    id: 'agent-loop',
    version: '0.2.0',
    operations: [
      ...operations,
      agentContext,
      agentMode,
      agentPlanApprove,
      agentStopCheck,
      ...turnOperations,
      ...(options.questions?.enabled === false ? [] : questionOperations),
      ...(options.queue?.enabled === false ? [] : queueOperations),
    ],
    setup: Effect.gen(function* () {
      const decoded = yield* Schema.decodeUnknownEffect(AgentLoopSettings)(options)
      const settings = resolveSettings(decoded)
      const bus = yield* EventBus
      const forkScope = yield* Effect.scope
      /** Turns this process started and whose follow-up check has not finished, by thread. */
      const active = new Map<string, string>()
      const locks = new Map<string, Semaphore.Semaphore>()
      const lockFor = (threadId: string) => {
        const lock = locks.get(threadId) ?? Semaphore.makeUnsafe(1)
        locks.set(threadId, lock)
        return lock
      }

      const publish = (event: AgentEvent) => bus.publish(agentEventsTopic, event)
      const steering = makeSteering(publish)
      const approvals = Option.getOrUndefined(yield* claimApprovalIssuer)
      const prefixes = PromptPrefix.frozen()
      // Turns whose journal ended (their body is returning): agent.run never joins them, even before the run settles.
      const ended = new Set<string>()
      const body = turnBody({
        closeTurn: input =>
          lockFor(input.threadId).withPermit(
            Effect.gen(function* () {
              const pending = yield* hasPending({ threadId: input.threadId, seenThrough: input.seenThrough, selfId: input.selfId })

              if (!pending) ended.add(input.runId)
              return pending
            }),
          ),
        markEnded: runId => Effect.sync(() => ended.add(runId)),
        remembered: yield* makeApprovalGrants,
        // Nothing is made while warming is off: an install that never turns it on pays no fiber map.
        warmer: settings.promptCache.warmOn ? yield* makeCacheWarmer(settings.promptCache.warmConcurrency) : undefined,
        // The pre-expiry compaction runs as the turn that armed it, on the thread's own agent and model.
        compactor: settings.promptCache.preExpiryOn
          ? yield* makePreExpiryCompactor(input =>
              Effect.gen(function* () {
                const kernel = yield* Kernel
                yield* kernel.invoke(contextCompact, {
                  threadId: input.threadId,
                  agent: input.agent,
                  model: input.model,
                  force: true,
                  idempotencyKey: `${input.as.correlationId}/pre-expiry-compact`,
                })
              }).pipe(withInvocation(input.as)),
            )
          : undefined,
        settings,
        approvals,
        prefixes,
        publish,
        steering,
      })
      const turnState: TurnState = { active, ended, lockFor }

      /**
       * What the domain modules under `contributions/` read: the loop's settings and the bookkeeping this process shares.
       * The values whose import must stay here (the run kind, the turn body, the bus subscription) arrive through it,
       * so no domain adds a plugin import this file does not already have.
       */
      const sources: AgentLoopSources = {
        settings,
        turnState,
        forkScope,
        steering,
        body,
        runKind,
        subscribeEvents: after => bus.subscribe(agentEventsTopic, after === undefined ? undefined : { after }),
        busHead: bus.head,
        prefixes: settings.promptCache.enabled ? prefixes : undefined,
        modelFor: Turns.modelFor(settings),
        turnSummary: decoded.turnSummary ?? {},
        questions: { enabled: decoded.questions?.enabled !== false, options: decoded.questions ?? {} },
        queue: { enabled: decoded.queue?.enabled !== false },
      }
      yield* Effect.forkScoped(
        followInterrupts(publish).pipe(Effect.catchCause(cause => Effect.logWarning(`the stop notices stopped: ${Cause.pretty(cause)}`))),
      )

      const composed = yield* Effect.forEach(
        agentLoopContributionDomains.toSorted((left, right) => left.order - right.order),
        domain => Effect.map(domain.build(sources), contributions => [...contributions]),
      )

      return composed.flat()
    }),
  })
