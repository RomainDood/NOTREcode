import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { exposeTools, type ToolChannel, toolsList } from '@notrecode/runtime-contracts/exposure'
import { Effect, Schema } from 'effect'
import { toolsCall, toolsIds } from '../src/contracts.ts'
import { mcpPlugin } from '../src/index.ts'
import { services } from './harness.ts'

/**
 * A `Tool` entry reaches every channel from its one declaration; a channel it is kept off names its reason in `omit`,
 * and each channel asks only for what it reaches (`channel` on `tools.list`/`tools.ids`). A tool omitting `tools` stays
 * off `tools.call` and the `@tools` grant, with the reason in the refusal.
 */
const all = defineOperation({ id: 'omit.all', kind: 'query', description: 'Offered on every channel.', input: Schema.Struct({}), output: Schema.String })

const restricted = [
  { omit: 'cli', reason: 'no generated command for this one' },
  { omit: 'mcp', reason: 'not an MCP or agent tool' },
  { omit: 'palette', reason: 'not a palette action' },
  { omit: 'tools', reason: 'not callable through tools.call' },
] as const satisfies ReadonlyArray<{ readonly omit: ToolChannel; readonly reason: string }>

const fixtures = restricted.map(entry => ({
  ...entry,
  operation: defineOperation({
    id: `omit.no${entry.omit[0]?.toUpperCase() ?? ''}${entry.omit.slice(1)}`,
    kind: 'query' as const,
    description: 'A restricted fixture.',
    input: Schema.Struct({}),
    output: Schema.String,
  }),
}))

const omitPlugin = definePlugin({
  id: 'omit',
  version: '1.0.0',
  operations: [all, ...fixtures.map(fixture => fixture.operation)],
  setup: Effect.succeed([
    contribute(all).impl({ name: 'fixture', run: () => Effect.succeed('all') }),
    ...fixtures.map(fixture => contribute(fixture.operation).impl({ name: 'fixture', run: () => Effect.succeed(fixture.operation.id) })),
    exposeTools({
      name: 'omit',
      entries: [
        { _tag: 'Tool', operation: all.id },
        ...fixtures.map(fixture => ({
          _tag: 'Tool' as const,
          operation: fixture.operation.id,
          omit: [{ channel: fixture.omit, reason: fixture.reason }],
        })),
      ],
    }),
  ]),
})

const operationOf = (channel: ToolChannel) =>
  Effect.gen(function* () {
    const kernel = yield* makeKernel([mcpPlugin(), omitPlugin])
    const { tools } = yield* kernel.invoke(toolsList, { channel })

    return tools.map(tool => tool.operation).filter(id => id.startsWith('omit.'))
  })

describe('a tool’s channels and the reason it omits one', () => {
  it.live('every channel lists the unrestricted tool and drops the one whose exposure omits that channel', () =>
    Effect.gen(function* () {
      for (const channel of ['cli', 'mcp', 'palette', 'tools'] as const) {
        const listed = yield* operationOf(channel)
        assert.include(listed, 'omit.all', `the unrestricted tool is listed on ${channel}`)
        for (const fixture of fixtures)
          if (fixture.omit === channel) assert.notInclude(listed, fixture.operation.id, `${fixture.operation.id} omits ${channel}`)
          else assert.include(listed, fixture.operation.id, `${fixture.operation.id} reaches ${channel}`)
      }
    }).pipe(Effect.provide(services()), Effect.scoped),
  )

  it.live('tools.ids for the @tools grant drops the tool that omits tools, and tools.call refuses it with the reason', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([mcpPlugin(), omitPlugin])
      const granted = yield* kernel.invoke(toolsIds, { channel: 'tools' })
      assert.include(granted.operations, 'omit.all')
      const noTools = fixtures.find(fixture => fixture.omit === 'tools')
      assert.isDefined(noTools)
      assert.notInclude(granted.operations, noTools?.operation.id ?? '')

      const refused = yield* Effect.result(kernel.invoke(toolsCall, { operation: noTools?.operation.id ?? '' }))
      assert.strictEqual(refused._tag, 'Failure')
      if (refused._tag === 'Failure') {
        assert.strictEqual(refused.failure._tag, 'ToolNotExposed')
        if (refused.failure._tag === 'ToolNotExposed') {
          assert.include(refused.failure.message, noTools?.operation.id ?? '')
          assert.include(refused.failure.message, 'not offered through tools.call')
          assert.include(refused.failure.message, 'not callable through tools.call')
        }
      }
    }).pipe(Effect.provide(services()), Effect.scoped),
  )
})
