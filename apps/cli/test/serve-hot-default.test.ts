import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, type Scope } from 'effect'
import { hotEnabled, successorHotFlags } from '../src/serve-hot.ts'
import { runCliIn, scratch } from './harness.ts'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/**
 * Hot reload is the default from a source checkout (plans/work/true-hmr.md S7): `notre serve` watches the checkout's
 * built-in plugins and web sources unless `--no-hot` asks it not to, while a bundle has no sources to watch and keeps its
 * startup lean. A successor (takeover, serve.restart) gets the explicit flag either way, so a `--no-hot` server never turns
 * hot back on across a remote or fleet restart.
 */
describe('notre serve hot reload default', () => {
  it('defaults on for a source checkout and off for a bundle, with --hot and --no-hot overriding it', () => {
    assert.isTrue(hotEnabled({ flag: undefined, source: true }), 'a source checkout defaults to hot')
    assert.isFalse(hotEnabled({ flag: undefined, source: false }), 'a bundle has no sources, so it defaults off')
    assert.isFalse(hotEnabled({ flag: false, source: true }), '--no-hot opts a source checkout out')
    assert.isTrue(hotEnabled({ flag: true, source: false }), '--hot stays explicit')
  })

  it('passes an explicit --hot or --no-hot to a successor, never the default', () => {
    assert.deepStrictEqual(successorHotFlags(true), ['--hot'])
    assert.deepStrictEqual(successorHotFlags(false), ['--no-hot'], 'a --no-hot server keeps its opt-out across a takeover')
  })

  live('serve --help names the default and the --no-hot opt-out', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const helped = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['serve', '--help'] })
      assert.isTrue(helped.success, helped.output)
      assert.include(helped.stdout, '--no-hot', 'the opt-out is named where a person reads the flags')
      assert.include(helped.stdout, 'Default on from a source checkout')
    }),
  )
})
