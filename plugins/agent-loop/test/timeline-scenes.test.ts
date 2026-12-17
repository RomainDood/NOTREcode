import { assert, describe, it } from '@effect/vitest'
import { Schema } from 'effect'
import { SceneIndex } from '../../../tooling/ui-scenes/discovery.ts'
import { Question } from '../src/question-contracts.ts'
import { turnsSummary, turnsTiming } from '../src/turn-summary-contracts.ts'
import scenes from '../ui/scenes.ts'

/** The agent loop's timeline scenes (`plugins/agent-loop/ui/scenes.ts`) answer each operation through its Schema. */
describe('the agent loop timeline scenes', () => {
  it('declares the entry states plus a phone viewport, each named for the plugin', () => {
    assert.deepStrictEqual(SceneIndex.ids([{ file: 'plugins/agent-loop/ui/scenes.ts', scenes }]), [
      'agent-loop-question-card-answered',
      'agent-loop-question-card-error',
      'agent-loop-question-card-loading',
      'agent-loop-question-card-phone',
      'agent-loop-question-card-populated',
    ])
  })

  it('every answer decodes as the operation it stands in for', () => {
    const outputs = scenes.scenes.flatMap(scene =>
      scene.fixtures.flatMap(fixture => (fixture.reply.ok ? [{ operation: fixture.operation, output: fixture.reply.output }] : [])),
    )
    const decoders = new Map(
      Object.entries({
        'questions.batch': Schema.decodeUnknownSync(Schema.Array(Question)),
        'turns.summary': Schema.decodeUnknownSync(turnsSummary.output),
        'turns.timing': Schema.decodeUnknownSync(turnsTiming.output),
      }),
    )
    assert.isAbove(outputs.length, 0)
    for (const each of outputs) {
      const decode = decoders.get(each.operation)
      assert.isDefined(decode, `no decoder for ${each.operation}`)
      decode?.(each.output)
    }
  })
})
