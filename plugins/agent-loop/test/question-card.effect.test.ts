import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import type { Question } from '../src/question-contracts.ts'
import { questionTimelineCard } from '../src/ui-metadata.ts'
import { QuestionAnswer } from '../src/ui/question-answer.ts'
import questionCardIsland, {
  AnswerQuestion,
  AnswerQuestions,
  QuestionCard,
  QuestionCardMessage,
  QuestionCardNoDeps,
  ReadQuestion,
} from '../src/ui/question-card.ts'

/**
 * The card under a `questions.ask` tool row (`timeline.card:questions.ask`): it reads its question by call id and answers
 * it with the composer the Questions panel draws (`QuestionAnswer.form`), so the timeline and the panel answer alike.
 */

const question = (over: Partial<Question> = {}): Question => ({
  id: 'q-1',
  askedBy: 'agent:coder',
  recipient: 'person:alice',
  threadId: 't-1',
  question: 'Ship it today?',
  options: [
    { label: 'Yes', preview: '<p>Today: ship the card</p>' },
    { label: 'No', description: 'wait for review', preview: '<p>Review first</p>' },
  ],
  multiSelect: false,
  allowCustom: true,
  preview: null,
  status: 'open',
  answer: null,
  links: [],
  createdAt: 1_796_490_000_000,
  expiresAt: 1_796_491_800_000,
  ...over,
})

const answered = question({ status: 'answered', answer: { selected: ['Yes'], custom: null, by: 'person:alice', at: 1_796_490_060_000 } })

const loaded = (value: Question) =>
  Effect.map(HtmlScene.make(QuestionCardNoDeps, {}), s =>
    s.expectHas(ReadQuestion.make()).resolve(ReadQuestion, QuestionCardMessage.Loaded({ questions: [value] })),
  )

const loadedMany = (values: ReadonlyArray<Question>) =>
  Effect.map(HtmlScene.make(QuestionCardNoDeps, {}), s =>
    s.expectHas(ReadQuestion.make()).resolve(ReadQuestion, QuestionCardMessage.Loaded({ questions: [...values] })),
  )

describe('the question card', () => {
  it.effect('is declared as an island under the questions.ask row', () =>
    Effect.sync(() => {
      assert.deepStrictEqual(questionTimelineCard.source, { _tag: 'Island', module: '@notrecode/agent-loop/ui/question-card' })
      assert.strictEqual(questionTimelineCard.slot, 'timeline.card:questions.ask')
      assert.strictEqual(questionCardIsland.component, QuestionCard)
      assert.strictEqual(questionCardIsland.events, IslandEvents)
    }),
  )

  it.effect('scene: reading, then the question, a choice and Answer through questions.answer', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(QuestionCardNoDeps, {})
      s.expect(Locator.attr('data-question', 'loading'))
        .toExist()
        .expectHas(ReadQuestion.make())
        .resolve(ReadQuestion, QuestionCardMessage.Loaded({ questions: [question()] }))
        .expect(Locator.attr('data-question', 'open'))
        .toExist()
        .expect(Locator.attr('data-question-submit', 'q-1'))
        .toHaveAttribute('disabled', '')
        .expect(Locator.attr('data-question-choice', 'Yes'))
        .toHaveAttribute('aria-pressed', 'false')
        // A choice's own preview draws in a sandboxed frame with no network, themed with the page's tokens.
        .expect(Locator.attr('data-choice-preview'))
        .toHaveCount(2)
        .expect(Locator.inside(Locator.attr('data-question-answer', 'q-1'), Locator.attr('aria-label', 'Preview: Yes')))
        .toHaveAttribute('sandbox', 'allow-scripts')
        .expect(Locator.attr('aria-label', 'Preview: Yes'))
        .toHaveAttribute('srcdoc', /default-src 'none'.*--notre-color-bg:/su)
        .click(Locator.attr('data-question-choice', 'Yes'))
        .expect(Locator.attr('data-question-choice', 'Yes'))
        .toHaveAttribute('aria-pressed', 'true')
        .expect(Locator.attr('data-question-submit', 'q-1'))
        .toHaveAttribute('disabled', false)
        .click(Locator.attr('data-question-submit', 'q-1'))
        .expectHas(AnswerQuestion.make({ id: 'q-1', draft: { selected: ['Yes'], custom: '' } }))
        .expect(Locator.attr('data-question-submit', 'q-1'))
        .toHaveText('Sending…')
        .resolve(AnswerQuestion, QuestionCardMessage.Loaded({ questions: [answered] }))
        .expect(Locator.attr('data-answer'))
        .toHaveText('Answered: Yes')
        .expect(Locator.attr('data-question-answer'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: Skip sends nothing chosen; a failed answer says why and keeps the card answerable', () =>
    Effect.gen(function* () {
      const s = yield* loaded(question())
      s.click(Locator.attr('data-question-skip', 'q-1'))
        .expectHas(AnswerQuestion.make({ id: 'q-1', draft: { selected: [], custom: '' } }))
        .resolve(AnswerQuestion, QuestionCardMessage.Failed({ error: 'The question was already answered. Reload the thread.' }))
        .expect(Locator.attr('role', 'alert'))
        .toHaveText('The question was already answered. Reload the thread.')
        .expect(Locator.attr('data-question-skip', 'q-1'))
        .toHaveAttribute('disabled', false)
    }),
  )

  it.effect("scene: the agent's proposed reply is confirmed in one press with its message id", () =>
    Effect.gen(function* () {
      const s = yield* loaded(
        question({ proposal: { messageId: 'm-42', selected: ['No'], custom: 'after the review', by: 'agent:coder', at: 1_796_490_030_000 } }),
      )
      s.expect(Locator.attr('data-question-use-reply', 'm-42'))
        .toHaveText('Use this reply')
        .click(Locator.attr('data-question-use-reply', 'm-42'))
        .expectHas(AnswerQuestion.make({ id: 'q-1', draft: { selected: [], custom: '' }, fromMessageId: 'm-42' }))
        .resolve(
          AnswerQuestion,
          QuestionCardMessage.Loaded({
            questions: [question({ status: 'answered', answer: { selected: ['No'], custom: 'after the review', by: 'person:alice', at: 1_796_490_060_000 } })],
          }),
        )
        .expect(Locator.attr('data-answer'))
        .toHaveText(/Answered: No/)
    }),
  )

  it.effect('two cards on one timeline keep their own drafts: a choice in one never presses the other', () =>
    Effect.gen(function* () {
      const first = yield* loaded(question())
      const second = yield* loaded(question({ id: 'q-2', question: 'Tag the release?' }))
      first.click(Locator.attr('data-question-choice', 'Yes')).expect(Locator.attr('data-question-choice', 'Yes')).toHaveAttribute('aria-pressed', 'true')
      second
        .expect(Locator.attr('data-question-choice', 'Yes'))
        .toHaveAttribute('aria-pressed', 'false')
        .expect(Locator.attr('data-question-submit', 'q-2'))
        .toHaveAttribute('disabled', '')
      second
        .type(Locator.attr('aria-label', 'Your answer'), 'next week')
        .click(Locator.attr('data-question-submit', 'q-2'))
        .expectHas(AnswerQuestion.make({ id: 'q-2', draft: { selected: [], custom: 'next week' } }))
      assert.deepStrictEqual(first.pending, [], 'the first card sent nothing')
      second.resolve(AnswerQuestion, QuestionCardMessage.Failed({ error: 'The question was already answered. Reload the thread.' }))
      first.expect(Locator.attr('role', 'alert')).toBeAbsent()
    }),
  )

  it.effect('scene: a batch of questions is one form with a pager, and Submit answers every question in one go', () =>
    Effect.gen(function* () {
      const first = question({
        id: 'q-1',
        header: 'Database',
        question: 'Which database?',
        options: [{ label: 'SQLite' }, { label: 'Postgres' }],
        allowCustom: false,
      })
      const second = question({
        id: 'q-2',
        header: 'Runtime',
        question: 'Which runtimes?',
        options: [{ label: 'Node' }, { label: 'Bun' }],
        multiSelect: true,
        allowCustom: false,
        batch: { id: 'q-1', index: 1, total: 2 },
      })
      const s = yield* loadedMany([first, second])
      s.expect(Locator.attr('data-question-batch'))
        .toExist()
        .expect(Locator.attr('data-question-progress'))
        .toHaveText('1 / 2')
        .expect(Locator.attr('data-question-header'))
        .toHaveText('Database')
        .expect(Locator.attr('data-question-next', 'q-1'))
        .toHaveAttribute('disabled', '')
        .expect(Locator.attr('data-question-submit'))
        .toBeAbsent()
        .click(Locator.attr('data-question-choice', 'SQLite'))
        .expect(Locator.attr('data-question-next', 'q-1'))
        .toHaveAttribute('disabled', false)
        .click(Locator.attr('data-question-next', 'q-1'))
        .expect(Locator.attr('data-question-progress'))
        .toHaveText('2 / 2')
        .expect(Locator.attr('data-question-header'))
        .toHaveText('Runtime')
        .expect(Locator.attr('data-question-submit', 'q-2'))
        .toHaveAttribute('disabled', '')
        .click(Locator.attr('data-question-choice', 'Node'))
        .click(Locator.attr('data-question-choice', 'Bun'))
        .expect(Locator.attr('data-question-submit', 'q-2'))
        .toHaveAttribute('disabled', false)
        .click(Locator.attr('data-question-submit', 'q-2'))
        .expectHas(
          AnswerQuestions.make({
            entries: [
              { id: 'q-1', draft: { selected: ['SQLite'], custom: '' }, skip: false },
              { id: 'q-2', draft: { selected: ['Node', 'Bun'], custom: '' }, skip: false },
            ],
          }),
        )
        .resolve(
          AnswerQuestions,
          QuestionCardMessage.Loaded({
            questions: [
              { ...first, status: 'answered', answer: { selected: ['SQLite'], custom: null, by: 'person:alice', at: 1_796_490_060_000 } },
              { ...second, status: 'answered', answer: { selected: ['Node', 'Bun'], custom: null, by: 'person:alice', at: 1_796_490_060_000 } },
            ],
          }),
        )
        .expect(Locator.attr('data-question-answer'))
        .toBeAbsent()
        .expect(Locator.attr('data-answer'))
        .toExist()
        .expect(Locator.attr('data-question-settled', 'q-1'))
        .toHaveText('Database — Answered: SQLite')
        .expect(Locator.attr('data-question-settled', 'q-2'))
        .toHaveText('Runtime — Answered: Node, Bun')
    }),
  )

  it.effect('scene: Skip marks the current batch question skipped and Submit sends the skips with the answers', () =>
    Effect.gen(function* () {
      const first = question({ id: 'q-1', question: 'Ship today?', options: [{ label: 'Yes' }], allowCustom: false })
      const second = question({
        id: 'q-2',
        question: 'Tag the release?',
        options: [{ label: 'Yes' }],
        batch: { id: 'q-1', index: 1, total: 2 },
      })
      const s = yield* loadedMany([first, second])
      s.expect(Locator.attr('data-question-progress'))
        .toHaveText('1 / 2')
        .click(Locator.attr('data-question-skip', 'q-1'))
        .expect(Locator.attr('data-question-progress'))
        .toHaveText('2 / 2')
        .type(Locator.attr('aria-label', 'Your answer'), 'next week')
        .click(Locator.attr('data-question-submit', 'q-2'))
        .expectHas(
          AnswerQuestions.make({
            entries: [
              { id: 'q-1', draft: { selected: [], custom: '' }, skip: true },
              { id: 'q-2', draft: { selected: [], custom: 'next week' }, skip: false },
            ],
          }),
        )
        .resolve(
          AnswerQuestions,
          QuestionCardMessage.Loaded({
            questions: [
              { ...first, status: 'skipped', answer: { selected: [], custom: null, by: 'person:alice', at: 1_796_490_060_000 } },
              {
                ...second,
                status: 'answered',
                answer: { selected: [], custom: 'next week', by: 'person:alice', at: 1_796_490_060_000 },
              },
            ],
          }),
        )
        .expect(Locator.attr('data-question-settled', 'q-1'))
        .toHaveText('Ship today? — Skipped')
        .expect(Locator.attr('data-question-settled', 'q-2'))
        .toHaveText('Tag the release? — Answered: “next week”')
    }),
  )

  it.effect('the composer sends what questions.answer takes: an empty typed answer is left out, a multi-select adds', () =>
    Effect.sync(() => {
      assert.deepStrictEqual(QuestionAnswer.inputOf({ id: 'q-1', draft: { selected: ['Yes'], custom: '  ' } }), { id: 'q-1', selected: ['Yes'] })
      assert.deepStrictEqual(QuestionAnswer.inputOf({ id: 'q-1', draft: { selected: [], custom: ' soon ' } }), { id: 'q-1', selected: [], custom: 'soon' })
      assert.deepStrictEqual(QuestionAnswer.toggled({ selected: ['a'], multiSelect: false, label: 'b' }), ['b'])
      assert.deepStrictEqual(QuestionAnswer.toggled({ selected: ['a'], multiSelect: true, label: 'b' }), ['a', 'b'])
      assert.deepStrictEqual(QuestionAnswer.toggled({ selected: ['a', 'b'], multiSelect: true, label: 'a' }), ['b'])
      assert.strictEqual(QuestionAnswer.wordsOf({ selected: ['No'], custom: 'after the review' }), 'No, “after the review”')
    }),
  )
})
