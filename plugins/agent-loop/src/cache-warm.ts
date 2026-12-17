import type { Invocation } from '@notrecode/kernel/invocation'
import type { Kernel } from '@notrecode/kernel/kernel-service'
import type { ModelRequest } from '@notrecode/models/contracts'
import { Clock, Duration, Effect, FiberMap, Semaphore } from 'effect'
import { callModel } from './engine.ts'

/**
 * Keep-warm pings for idle threads (`promptCache.warm`), adapted from opencode's warming plugin
 * (`packages/core/src/plugin/warming.ts`, anomalyco/opencode@8fbc3def1, MIT): after a thread's last real request, resend
 * that request with a one-token answer at 90% of the provider's cache lifetime, until `duration` has passed since that
 * request. The provider refreshes a cache entry on every read, so the user's next message reads the prefix instead of
 * writing all of it again. A ping that wrote more than it read rebuilt the cache instead of keeping it, so warming stops
 * there; providers that report no cache usage never count as a miss. Measured in plugins/agent-loop/README.md.
 */
export interface CacheWarmer {
  /** After a model step answered on a thread: ping `request` again before its cache expires. */
  readonly arm: (input: {
    readonly threadId: string
    readonly request: ModelRequest
    readonly as: Invocation
    readonly lifetime: number
    readonly duration: number
  }) => Effect.Effect<void, never, Kernel>
  /** A new step is starting: the thread's own request refreshes the cache, so its pings stop. */
  readonly disarm: (threadId: string) => Effect.Effect<void>
}

/** When the next ping is due after one sent at `sent`, or undefined once the window that started at `armed` is over. */
export const nextPing = (input: { readonly armed: number; readonly sent: number; readonly lifetime: number; readonly duration: number }) => {
  const due = input.sent + input.lifetime * 0.9
  return due < input.armed + input.duration ? due : undefined
}

/** Pings run in the plugin's scope, at most `concurrency` in flight across all threads. */
export const makeCacheWarmer = Effect.fn('make cache warmer')(function* (concurrency: number) {
  const loops = yield* FiberMap.make<string>()
  const gates = Semaphore.makeUnsafe(Math.max(1, concurrency))

  const warm = (input: Parameters<CacheWarmer['arm']>[0]) =>
    Effect.gen(function* () {
      const armed = yield* Clock.currentTimeMillis
      let sent = armed
      const ping: ModelRequest = { ...input.request, maxOutputTokens: 1, purpose: 'cache-warm' }
      while (true) {
        const due = nextPing({ armed, sent, lifetime: input.lifetime, duration: input.duration })
        if (due === undefined) return
        yield* Effect.sleep(Duration.millis(Math.max(0, due - (yield* Clock.currentTimeMillis))))
        sent = yield* Clock.currentTimeMillis
        const answer = yield* gates
          .withPermits(1)(callModel({ request: ping, as: input.as }))
          .pipe(
            Effect.catchCause(cause => Effect.as(Effect.logWarning('cache warm ping failed', { threadId: input.threadId, cause }), undefined)),
            Effect.withSpan('cache warm ping', { attributes: { threadId: input.threadId, model: input.request.model } }),
          )
        const usage = answer?.finish?.usage
        if (answer === undefined || (usage !== undefined && usage.cacheWriteTokens > usage.cachedTokens)) return
      }
    })
  const warmer: CacheWarmer = {
    arm: input => FiberMap.run(loops, input.threadId, warm(input)).pipe(Effect.asVoid),
    disarm: threadId => FiberMap.remove(loops, threadId),
  }
  return warmer
})
