import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { runsStart } from '@notrecode/runs/contracts'
import { Effect } from 'effect'
import { testsRun } from '../src/contracts.ts'
import { fleetPlugin } from '../src/plugin.ts'
import { makeTestCoordinator } from '../src/testing.ts'
import { live } from './cluster.ts'

/**
 * A durable `tests.run` started from a thread records that thread on its run row, so the thread's Working row can show
 * the remote test run it waits on. The run kind's engine is doubled here: this asserts the input fleet hands
 * `runs.start`, not how runs stores it.
 */
const recorded: Array<typeof runsStart.input.Type> = []

const fakeRuns = definePlugin({
  id: 'fake-runs',
  version: '0.0.0',
  operations: [runsStart],
  setup: Effect.succeed([
    contribute(runsStart).impl({
      name: 'fake',
      strength: 'default',
      run: input =>
        Effect.sync(() => {
          recorded.push(input)
          return {
            runId: 'run-1',
            kind: input.kind,
            threadId: input.threadId ?? null,
            state: 'failed' as const,
            reason: 'the fake run settles at once',
            pendingApproval: null,
            pendingWait: null,
            createdAt: 1,
            updatedAt: 1,
          }
        }),
    }),
  ]),
})

describe('tests.run from a thread', () => {
  it.live('records the calling thread on the durable run it starts', () =>
    live(
      Effect.gen(function* () {
        const coordinator = yield* makeTestCoordinator({ leaseTtlMs: 10_000, heartbeatMs: 1_000 })
        const kernel = yield* makeKernel([fleetPlugin({ coordinator }), fakeRuns])
        const input = { files: [{ path: 'tests/a.test.mjs', historicalMs: 1 }], localSlots: 1 }
        const asThread = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect.pipe(withInvocation({ participant: { id: 'agent:tests', kind: 'agent' }, scope: { thread: 'thread-tests' }, correlationId: 'tests-run' }))

        yield* Effect.flip(kernel.invoke(testsRun, input).pipe(asThread))
        assert.strictEqual(recorded[0]?.threadId, 'thread-tests', 'the run belongs to the thread that started it')
        yield* Effect.flip(kernel.invoke(testsRun, input))
        assert.isUndefined(recorded[1]?.threadId, 'a run started outside a thread records none')
      }),
    ),
  )
})
