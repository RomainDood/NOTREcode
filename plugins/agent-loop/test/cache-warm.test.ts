import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { human as asHuman } from '@notrecode/kernel-test/invocation'
import { withInvocation } from '@notrecode/kernel/invocation'
import type { ModelRequest } from '@notrecode/models/contracts'
import { messagesSend, threadsCreate, threadsLink } from '@notrecode/threads/contracts'
import { Deferred, Effect, type Scope } from 'effect'
import { nextPing } from '../src/cache-warm.ts'
import { agentRun } from '../src/index.ts'
import type { AgentLoopSettings } from '../src/settings-contracts.ts'
import { resolveSettings } from '../src/settings.ts'
import { scratch, session } from './harness.ts'

const model = 'scripted/default'
const usage = { inputTokens: 60_000, outputTokens: 10 }

const live = <A, E>(name: string, test: () => Effect.Effect<A, E, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => Effect.scoped(Effect.provide(test(), NodeServices.layer)), timeout)

/** One turn, then whatever the warmer sends: the first request with purpose `cache-warm` completes `pinged`. */
const turnThenIdle = (agentLoop: AgentLoopSettings) =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    const requests: Array<ModelRequest> = []
    const pinged = Deferred.makeUnsafe<ModelRequest>()
    const record = (request: ModelRequest) => {
      requests.push(request)
      if (request.purpose === 'cache-warm') Deferred.doneUnsafe(pinged, Effect.succeed(request))
      return { text: ['ok'], usage }
    }
    yield* session(
      { home: dirs.home, workspace: dirs.workspace, agentLoop: { defaultModel: model, ...agentLoop }, turns: [record, record, record] },
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const thread = yield* kernel.invoke(threadsCreate, { title: 'idle' })
        yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'hello' }] })
        assert.strictEqual((yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })).state, 'completed')
        yield* Deferred.await(pinged)
      }),
    )

    return { pinged, requests }
  })

describe('prompt cache keep-warm', () => {
  it('pings at 90% of the lifetime until the window since the last real request ends', () => {
    assert.strictEqual(nextPing({ armed: 0, sent: 0, lifetime: 300_000, duration: 1_800_000 }), 270_000)
    assert.strictEqual(nextPing({ armed: 0, sent: 1_350_000, lifetime: 300_000, duration: 1_800_000 }), 1_620_000)
    assert.isUndefined(nextPing({ armed: 0, sent: 1_620_000, lifetime: 300_000, duration: 1_800_000 }))
  })

  live('an idle thread resends its last request with a one-token answer before the cache expires', () =>
    Effect.gen(function* () {
      const { pinged, requests } = yield* turnThenIdle({
        promptCache: { warm: { enabled: true, lifetimes: { 'scripted/*': 1 }, duration: 30, minTokens: 0 } },
      })
      assert.isTrue(Deferred.isDoneUnsafe(pinged), 'the idle thread was pinged')
      const [turn, ping] = requests
      assert.isDefined(turn)
      assert.isDefined(ping)
      assert.strictEqual(ping.purpose, 'cache-warm')
      assert.strictEqual(ping.maxOutputTokens, 1)
      const bytes = (request: ModelRequest) =>
        JSON.stringify({ tools: request.tools, system: request.system, messages: request.messages, cache: request.cache })
      assert.strictEqual(bytes(ping), bytes(turn), 'the ping sends the exact prefix the turn cached')
    }),
  )

  live('a delegated thread is kept warm the same way as a root thread', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const requests: Array<ModelRequest> = []
      const pinged = Deferred.makeUnsafe<ModelRequest>()
      const record = (request: ModelRequest) => {
        requests.push(request)
        if (request.purpose === 'cache-warm') Deferred.doneUnsafe(pinged, Effect.succeed(request))
        return { text: ['ok'], usage }
      }
      let childId = ''
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: {
            defaultModel: model,
            promptCache: { warm: { enabled: true, lifetimes: { 'scripted/*': 1 }, duration: 30, minTokens: 0, concurrency: 1 } },
          },
          turns: [record, record, record],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const human = (thread: string) => withInvocation(asHuman('local', { scope: { thread }, correlationId: `lineage-${thread}` }))
          const parent = yield* kernel.invoke(threadsCreate, { title: 'parent' })
          const child = yield* kernel.invoke(threadsCreate, { title: 'executor child' }).pipe(human(parent.id))
          yield* kernel.invoke(threadsLink, { threadId: child.id, parentId: parent.id, kind: 'delegation' }).pipe(human(parent.id))
          childId = child.id
          yield* kernel.invoke(messagesSend, { thread: child.id, parts: [{ _tag: 'Text', text: 'hello' }] })
          assert.strictEqual((yield* kernel.invoke(agentRun, { threadId: child.id, wait: true })).state, 'completed')
          yield* Deferred.await(pinged)
        }),
      )
      const ping = requests.find(request => request.purpose === 'cache-warm')
      assert.isDefined(ping, 'the delegated thread was pinged')
      assert.strictEqual(ping.cache?.key, childId, 'the ping keeps the delegated thread as its cache and conversation key')
    }),
  )

  it('is on by default on the measured routes only, and never warms a model no pattern names', () => {
    const lifetime = (settings: AgentLoopSettings, of: string) => resolveSettings(settings).promptCache.warmLifetime(of)
    assert.strictEqual(lifetime({}, 'anthropic/claude-opus-5-5'), 300_000)
    assert.strictEqual(lifetime({ promptCache: { ttl: '1h' } }, 'anthropic/claude-opus-5-5'), 3_600_000)
    assert.strictEqual(lifetime({}, 'opencode-go/deepseek-v4.1-flash'), 1_800_000)
    assert.isUndefined(lifetime({}, 'deepseek/deepseek-flash'))
    assert.isUndefined(lifetime({}, 'openai/gpt-6.2-sol'))
    assert.isUndefined(lifetime({ promptCache: { warm: { enabled: false } } }, 'anthropic/claude-opus-5-5'))
    assert.isUndefined(lifetime({ promptCache: { enabled: false } }, 'anthropic/claude-opus-5-5'))
    assert.strictEqual(lifetime({ promptCache: { warm: { lifetimes: { 'scripted/*': 1 } } } }, model), 1_000, 'a custom table replaces the default')
    assert.isUndefined(lifetime({ promptCache: { warm: { enabled: false, lifetimes: { 'scripted/*': 1 } } } }, model))
    assert.strictEqual(lifetime({ promptCache: { warm: { enabled: true } } }, 'anthropic/claude-opus-5-5'), 300_000)
    assert.strictEqual(resolveSettings({}).promptCache.warmConcurrency, 4)
    assert.strictEqual(resolveSettings({ promptCache: { warm: { concurrency: 2 } } }).promptCache.warmConcurrency, 2)
  })
})
