import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { ModelRequest, ModelRoute } from '../src/contracts.ts'
import { modelsRoutes } from '../src/routes-contracts.ts'
import { scriptedModels } from '../src/scripted.ts'
import type { ModelsSettings } from '../src/settings.ts'
import { ask, collect, modelsKernel, textOf } from './harness.ts'

/**
 * The account half of a route. The real case is the owner's executor agent (read from his config, never written):
 * `opencode-go/deepseek-v4.1-flash` paid by `opencode-go-work`, then the same model paid by `opencode-go_mine`.
 */
const flash = 'go/flash'
const glm = 'go/glm'
const mathias = 'go_mathias'
const mine = 'go_mine'
const bob = 'go_bob'

/** Three accounts for the `go` provider, in the order `models.payers` reads them from the settings. */
const paying: ModelsSettings = {
  accounts: [mathias, mine, bob].map(id => ({ id, provider: 'go', apiKey: 'secret:GO_KEY' })),
}

type Outcome = 'quota' | 'rate-limited' | 'overloaded' | 'auth'

/** A provider whose answer depends on the model and account a call was pinned to, recording each call it saw. */
const byAccount = (answers: Record<string, Outcome | string>) => {
  const seen: Array<string> = []
  const plugin = scriptedModels({
    provider: 'go',
    models: ['flash', 'glm'],
    repeat: true,
    turns: [
      request => {
        const call = `${request.model}@${request.account ?? 'none'}`
        seen.push(call)
        const answer = answers[call] ?? answers[request.account ?? 'none'] ?? 'no answer scripted'
        return answer === 'quota' || answer === 'rate-limited' || answer === 'overloaded' || answer === 'auth' ? { fail: answer } : { text: [answer] }
      },
    ],
  })
  return { seen, plugin }
}

const routed = (...routes: ReadonlyArray<ModelRoute>): ModelRequest => ({ ...ask(routes[0]?.model ?? flash, 'hi'), routes })

describe('account routes', () => {
  it.effect("the owner's executor: a spent first account moves on to the same model on the next account", () =>
    Effect.gen(function* () {
      const provider = byAccount({ [mathias]: 'quota', [mine]: 'from mine' })
      const kernel = yield* modelsKernel([provider.plugin])
      const parts = yield* collect(kernel, routed({ model: flash, account: mathias }, { model: flash, account: mine }))
      assert.strictEqual(textOf(parts), 'from mine')
      assert.deepStrictEqual(provider.seen, [`${flash}@${mathias}`, `${flash}@${mine}`])
    }),
  )

  it.effect('any account: a spent first account moves to the next usable one', () =>
    Effect.gen(function* () {
      const provider = byAccount({ [mathias]: 'quota', [mine]: 'from mine' })
      const kernel = yield* modelsKernel([provider.plugin], paying)
      assert.strictEqual(textOf(yield* collect(kernel, routed({ model: flash }))), 'from mine')
      assert.deepStrictEqual(provider.seen, [`${flash}@${mathias}`, `${flash}@${mine}`])
    }),
  )

  it.effect('a transient failure keeps the thread on its account instead of switching to the next one', () =>
    Effect.gen(function* () {
      const provider = byAccount({ [mathias]: 'overloaded', [mine]: 'from mine' })
      const kernel = yield* modelsKernel([provider.plugin], paying)
      const error = yield* Effect.flip(collect(kernel, routed({ model: flash })))
      assert(error._tag === 'ModelError')
      assert.strictEqual(error.reason, 'overloaded')
      assert.deepStrictEqual(provider.seen, [`${flash}@${mathias}`], 'the other account was never asked')
    }),
  )

  it.effect('a transient failure may change the model while staying on the same account', () =>
    Effect.gen(function* () {
      const provider = byAccount({ [`${flash}@${mathias}`]: 'overloaded', [`${glm}@${mathias}`]: 'glm on mathias' })
      const kernel = yield* modelsKernel([provider.plugin], paying)
      const parts = yield* collect(kernel, routed({ model: flash, account: mathias }, { model: glm, account: mathias }))
      assert.strictEqual(textOf(parts), 'glm on mathias')
      assert.deepStrictEqual(provider.seen, [`${flash}@${mathias}`, `${glm}@${mathias}`])
    }),
  )

  it.effect('plans one account first then any other, these best first, and skips an account this install lacks', () =>
    Effect.gen(function* () {
      const kernel = yield* modelsKernel([byAccount({}).plugin], paying)
      const plan = (...routes: ReadonlyArray<ModelRoute>) =>
        Effect.map(kernel.invoke(modelsRoutes, { routes }), result => ({
          attempts: result.attempts.map(each => `${each.model}@${each.account ?? 'any'}`),
          skipped: result.skipped.map(each => `${each.account}: ${each.reason}`),
        }))
      assert.deepStrictEqual(yield* plan({ model: flash, account: { ids: [mine], rest: 'any' } }), {
        attempts: [`${flash}@${mine}`, `${flash}@${mathias}`, `${flash}@${bob}`],
        skipped: [],
      })
      assert.deepStrictEqual(yield* plan({ model: flash, account: { ids: [bob, mathias], order: 'best' } }), {
        attempts: [`${flash}@${mathias}`, `${flash}@${bob}`],
        skipped: [],
      })
      assert.deepStrictEqual(yield* plan({ model: flash, account: { ids: ['go_ghost', mine] } }), {
        attempts: [`${flash}@${mine}`],
        skipped: ['go_ghost: not on this installation'],
      })
      // Each (model, account) pair once: the second route adds nothing the first did not already try.
      assert.deepStrictEqual((yield* plan({ model: flash }, { model: flash, account: mine }, { model: glm, account: mine })).attempts, [
        `${flash}@${mathias}`,
        `${flash}@${mine}`,
        `${flash}@${bob}`,
        `${glm}@${mine}`,
      ])
    }),
  )

  it.effect('an account refused once is not asked again for a later model in the same call', () =>
    Effect.gen(function* () {
      const provider = byAccount({ [mathias]: 'quota', [`${glm}@${mine}`]: 'glm on mine' })
      const kernel = yield* modelsKernel([provider.plugin], paying)
      const parts = yield* collect(kernel, routed({ model: flash, account: mathias }, { model: glm, account: mathias }, { model: glm, account: mine }))
      assert.strictEqual(textOf(parts), 'glm on mine')
      assert.deepStrictEqual(provider.seen, [`${flash}@${mathias}`, `${glm}@${mine}`])
    }),
  )

  it.effect('a models.fallbacks chain names the account paying for its next entry after a refusal', () =>
    Effect.gen(function* () {
      const provider = byAccount({ [`${flash}@${mathias}`]: 'quota', [`${glm}@${bob}`]: 'glm on bob' })
      const kernel = yield* modelsKernel([provider.plugin], {
        ...paying,
        fallbacks: [
          [
            { model: flash, account: mathias },
            { model: glm, account: bob },
          ],
        ],
      })
      assert.strictEqual(textOf(yield* collect(kernel, ask(flash, 'hi'))), 'glm on bob')
      assert.deepStrictEqual(provider.seen, [`${flash}@${mathias}`, `${glm}@${bob}`])
    }),
  )

  it.effect('a models.fallbacks chain changes model on the same account after a transient failure', () =>
    Effect.gen(function* () {
      const provider = byAccount({ [`${flash}@${mathias}`]: 'rate-limited', [`${glm}@${mathias}`]: 'glm on mathias' })
      const kernel = yield* modelsKernel([provider.plugin], {
        ...paying,
        fallbacks: [
          [
            { model: flash, account: mathias },
            { model: glm, account: mathias },
          ],
        ],
      })
      assert.strictEqual(textOf(yield* collect(kernel, ask(flash, 'hi'))), 'glm on mathias')
      assert.deepStrictEqual(provider.seen, [`${flash}@${mathias}`, `${glm}@${mathias}`])
    }),
  )

  it.effect('the failover order is route config: spent OpenCode Go accounts move that model, and only that model, to Mistral', () =>
    Effect.gen(function* () {
      const mistralModel = 'mi/deepseek-v4-1-flash-1017'
      const mistralAccount = 'mi_mistral'
      const mistralSeen: Array<string> = []
      const mistral = scriptedModels({
        provider: 'mi',
        models: ['deepseek-v4-1-flash-1017'],
        repeat: true,
        turns: [
          request => {
            mistralSeen.push(`${request.model}@${request.account ?? 'none'}`)
            return { text: ['from mistral'] }
          },
        ],
      })
      const go = byAccount({ none: 'quota', [mathias]: 'quota', [mine]: 'quota', [bob]: 'quota' })
      const kernel = yield* modelsKernel([go.plugin, mistral], {
        accounts: [...(paying.accounts ?? []), { id: mistralAccount, provider: 'mi', apiKey: 'secret:MI_KEY' }],
        fallbacks: [
          [
            { model: flash, account: mathias },
            { model: flash, account: mine },
            { model: mistralModel, account: mistralAccount },
          ],
        ],
      })
      assert.strictEqual(textOf(yield* collect(kernel, ask(flash, 'hi'))), 'from mistral')
      assert.deepStrictEqual(go.seen, [`${flash}@${mathias}`, `${flash}@${mine}`])
      assert.deepStrictEqual(mistralSeen, [`${mistralModel}@${mistralAccount}`])

      const otherModelError = yield* Effect.flip(collect(kernel, ask(glm, 'hi')))
      assert(otherModelError._tag === 'ModelError')
      assert.deepStrictEqual(mistralSeen, [`${mistralModel}@${mistralAccount}`], 'another model keeps its own route and never goes to Mistral')
    }),
  )
})
