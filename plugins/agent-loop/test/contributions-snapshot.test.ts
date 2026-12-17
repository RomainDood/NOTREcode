import * as NodeServices from '@effect/platform-node/NodeServices'
import { EventBuses } from '@notrecode/events-bus'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { assert, describe, it } from '@effect/vitest'
import type { Contribution, EachContribution } from '@notrecode/kernel/contribution'
import { defineOperation, type AnyOperation } from '@notrecode/kernel/operation'
import { Effect, FileSystem, Layer, Path, Schema } from 'effect'
import { agentLoopPlugin, agentLoopContributionDomains } from '../src/plugin.ts'

/**
 * What the agent loop registers, as the setup effect hands it to the kernel: ordered, with the phase and the name each
 * contribution registers under. The expected list was captured on `main@origin` before `plugin.ts` was split into
 * `contributions/` (D2, lead-tools/refusal-2pct/briefs/conflicts-registry-split.md), so this test fails if the split
 * drops, adds, renames or reorders one row.
 *
 * An `each` row (a `whenLoaded` or `contributeEach` contribution) has no operation id of its own: it is built for
 * whichever operation it selects, so `build` is called with a probe operation, which those selectors ignore.
 */
const probe: AnyOperation = defineOperation({ id: 'probe', kind: 'query', input: Schema.Struct({}), output: Schema.Struct({}) })

const describeContribution = (entry: Contribution | EachContribution): string => {
  const wrapped = 'operationId' in entry
  const spec = wrapped ? entry.spec : entry.build(probe)
  const band = 'band' in spec ? spec.band : undefined
  const strength = 'strength' in spec ? spec.strength : undefined
  const keys = 'match' in spec ? spec.match?.keys : undefined
  const parts = [
    wrapped ? entry.operationId : '(when loaded)',
    spec.phase,
    spec.name,
    band === undefined ? '' : `band=${band}`,
    strength === undefined ? '' : `strength=${strength}`,
    keys === undefined ? '' : `keys=${keys.join(',')}`,
  ]

  return parts.filter(part => part !== '').join(' ')
}

const registrationsOf = <E, R>(setup: Effect.Effect<ReadonlyArray<Contribution | EachContribution>, E, R>) =>
  Effect.scoped(setup).pipe(
    Effect.map(list => list.map(describeContribution)),
    Effect.provide(Layer.mergeAll(NodeServices.layer, EventBuses.layerInProcess(), SqlitePlatform.node({ filename: ':memory:' }))),
  )

describe('the registrations of agent-loop, unchanged by the split of plugin.ts into contributions/', () => {
  it.effect('the loop registers the same contributions, in the same order', () =>
    Effect.map(registrationsOf(agentLoopPlugin().setup), registered =>
      assert.deepStrictEqual(registered, [
        'turns.summary impl messages strength=default',
        'turns.timing impl journal strength=default',
        '(when loaded) finalize expose-turn-summary',
        '(when loaded) finalize ui-agent-loop-turn-summary',
        '(when loaded) finalize ui-agent-loop-timeline',
        '(when loaded) finalize ui-agent-loop-composer',
        '(when loaded) finalize ui-agent-loop-status',
        'questions.ask impl sqlite strength=default',
        'questions.answer impl sqlite strength=default',
        'questions.proposeAnswer impl sqlite strength=default',
        'questions.withdraw impl sqlite strength=default',
        'questions.link impl sqlite strength=default',
        'questions.unlink impl sqlite strength=default',
        'questions.get impl sqlite strength=default',
        'questions.batch impl sqlite strength=default',
        'questions.list impl sqlite strength=default',
        'questions.board impl sqlite strength=default',
        '(when loaded) finalize questions-pending',
        '(when loaded) finalize ui-agent-loop-questions',
        '(when loaded) finalize expose-questions',
        'agent.queue.list impl native strength=default',
        'agent.queue.add impl native strength=default',
        'agent.queue.remove impl native strength=default',
        'agent.queue.move impl native strength=default',
        'agent.queue.send impl native strength=default',
        'agent.queue.pause impl native strength=default',
        'agent.queue.resume impl native strength=default',
        'agent.queue.transfer impl native strength=default',
        '(when loaded) finalize agent-loop-failed-turn',
        '(when loaded) finalize agent-loop-state',
        '(when loaded) finalize agent-loop-working',
        '(when loaded) finalize agent-loop-used',
        '(when loaded) finalize agent-loop-state',
        '(when loaded) finalize ui-agent-loop-commands',
        'runs.body impl agent.turn keys=agent.turn',
        'runs.forkInput impl agent.turn keys=agent.turn',
        'runs.kinds finalize agent.turn',
        'agent.run impl native strength=default',
        'agent.steer impl native strength=default',
        'agent.interrupt impl native strength=default',
        'agents.list impl configured strength=default',
        'agent.context.inject admit running-step-only',
        'agent.context.inject impl snapshot strength=default',
        '(when loaded) prepare preset-role',
        'agent.stopCheck impl stop strength=default',
        'agents.get impl configured strength=default',
        'agents.ofThread impl configured strength=default',
        'agent.context impl native strength=default',
        'agent.tools impl native strength=default',
        'context.compact impl summarize strength=default',
        'agent.mode impl thread-setting strength=default',
        'agent.plan.approve impl native strength=default',
        '(when loaded) finalize expose-agent-loop',
        '(when loaded) finalize expose-agent-loop-catalog',
        'agent.events impl live',
        'runs.approve admit humans-approve',
        'agent.threadRoute impl native strength=default',
      ]),
    ),
  )

  it.effect('every file of contributions/ is a domain the plugin composes, or one of its two shared helpers', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const fs = yield* FileSystem.FileSystem
      const directory = path.join(path.dirname(yield* path.fromFileUrl(new URL(import.meta.url))), '..', 'src', 'contributions')
      const names = (yield* fs.readDirectory(directory)).filter(name => name.endsWith('.ts')).toSorted()
      const composed = [...agentLoopContributionDomains.map(domain => domain.file), 'run-common.ts', 'sources.ts'].toSorted()

      assert.deepStrictEqual(
        names,
        composed,
        'a contribution file nobody composes would never register: add its domain to agentLoopContributionDomains in src/plugin.ts, or delete it',
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
