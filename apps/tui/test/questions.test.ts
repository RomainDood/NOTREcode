import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, expect, it } from '@effect/vitest'
import { localConnection } from '@notrecode/sdk'
import { Effect, Fiber } from 'effect'
import * as Terminal from 'effect/Terminal'
import { runTui } from '../src/runtime.ts'
import { makeFrames, makeTestTerminal, scratchHome, type Seen } from './harness.ts'

/**
 * The question card: an agent asks through `questions.ask` (the questions plugin ships with the agent loop), the call
 * waits, and the TUI shows it under the timeline. Digits pick an option, Enter sends, Esc opens the palette; typed text
 * in the composer answers as the custom answer. Frames are plain-text screen snapshots.
 */

const snapshot = (name: string, seen: Seen) =>
  Effect.promise(() => expect(seen.text).toMatchFileSnapshot(`./__screens__/flow-${name}-${seen.model.width}x${seen.model.height}.txt`))

const asked = (seen: Seen) => seen.model.question !== null

describe('the agent question card', () => {
  it.layer(NodeServices.layer)(it => {
    it.effect(
      'asks, takes a digit and Enter, then Esc opens the palette and text answers',
      () =>
        Effect.gen(function* () {
          const home = yield* scratchHome({
            plugins: {
              builtin: {
                // Off so the status bar has no inbox badge racing the snapshots; the card loads on its own.
                inbox: { enabled: false },
                'agent-loop': { config: { agents: [{ id: 'default', tools: ['questions.ask'] }] } },
              },
            },
          })
          const connection = localConnection({
            home,
            project: null,
            capabilities: ['models', 'agent-loop'],
            scripted: [
              {
                toolCalls: [
                  {
                    name: 'questions_ask',
                    params: {
                      questions: [
                        {
                          question: 'Which database should the queue use?',
                          options: [{ label: 'SQLite', description: 'the file already on disk' }, { label: 'Postgres' }],
                        },
                      ],
                    },
                  },
                ],
              },
              {
                toolCalls: [
                  {
                    name: 'questions_ask',
                    params: { questions: [{ question: 'Keep the default timeout?', options: [{ label: 'Keep 30 min' }, { label: 'Make it 10 min' }] }] },
                  },
                ],
              },
              { text: ['Both answered.'] },
            ],
          })
          yield* Effect.addFinalizer(() => connection.close)

          const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
          const frames = yield* makeFrames
          const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
            Effect.provideService(Terminal.Terminal, term.terminal),
            Effect.forkScoped,
          )
          yield* frames.until(seen => seen.model.connection === 'ready' && seen.text.includes('no threads yet'))

          yield* term.type('Ask me one thing')
          yield* term.press('return')
          const card = yield* frames.until(asked)
          assert.include(card.text, 'Agent asks')
          assert.include(card.text, '[1] SQLite')
          assert.include(card.text, '[2] Postgres')
          assert.strictEqual(card.model.focus, 'card', 'the card takes the keys when the question arrives')
          yield* snapshot('question', card)

          // A digit picks the option; Enter sends the selected label to questions.answer.
          yield* term.type('1')
          const picked = yield* frames.until(seen => seen.model.questionPick.includes('SQLite'))
          assert.include(picked.text, '● [1] SQLite')
          yield* term.press('return')
          const firstAnswer = yield* frames.until(seen => seen.model.question === null && seen.model.run !== null)
          assert.notInclude(firstAnswer.text, 'Agent asks')

          // The agent asks its next question; Esc dismisses the card to the palette, Esc again brings it back.
          const second = yield* frames.until(seen => asked(seen) && seen.text.includes('Keep the default timeout?'))
          assert.include(second.text, '○ [1] Keep 30 min')
          yield* term.press('escape')
          const palette = yield* frames.until(seen => seen.model.overlay._tag === 'Palette')
          yield* snapshot('question-palette', palette)
          yield* term.press('escape')
          yield* frames.until(seen => seen.model.overlay._tag === 'None' && asked(seen))

          // Tab moves to the composer: the typed text answers as the custom answer.
          yield* term.press('tab')
          yield* frames.until(seen => seen.model.focus === 'composer')
          yield* term.type('Keep it')
          yield* term.press('return')
          const done = yield* frames.until(seen => seen.model.question === null && seen.text.includes('Both answered.'))
          assert.notInclude(done.text, 'Agent asks')

          yield* term.press('ctrl+q')
          yield* Fiber.join(tui)
        }).pipe(Effect.scoped),
      // Boots a runtime with SQLite and the agent loop and runs three scripted calls: about 2 s here, more when loaded.
      30_000,
    )
  })
})
