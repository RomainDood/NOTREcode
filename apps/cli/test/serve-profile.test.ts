import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, type Scope } from 'effect'
import { runCliIn, scratch } from './harness.ts'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/**
 * `notre serve --profile <name>`: the installed unit and the fleet coordinator's ExecStart pass the profile after `serve`
 * (`serve install --profile`, docs/guide/fleet-coordinator-service.md), and that spelling was refused as an unknown flag,
 * so a service unit written by `notre serve install --profile` could never start.
 */
describe('notre serve --profile', () => {
  live(
    'accepts the profile after serve and refuses a name nothing declares, naming the profile command',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const refused = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['serve', '--profile', 'nope', '--port', '0'] })
        assert.isFalse(refused.success, 'an unknown profile refuses the boot')
        assert.notInclude(refused.failure?.message ?? '', 'Unrecognized flag', 'the flag is read, not refused by the parser')
        assert.include(refused.failure?.message ?? '', 'no profile is named nope', 'the profile loader names the missing profile')
        assert.include(refused.failure?.hint ?? '', 'profiles list', 'the hint names the command that lists profiles')
      }),
    30_000,
  )
})
