// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { Question } from '../src/question-contracts.ts'
import { AnswerQuestion, QuestionCardMessage, QuestionCardNoDeps, ReadQuestion } from '../src/ui/question-card.ts'

/**
 * A half-typed answer survives a page refresh: the card keeps its draft in this browser's localStorage, per question, and
 * clears it once the answer is sent or the question is settled.
 */

const question = (over: Partial<Question> = {}): Question => ({
  id: 'q-1',
  askedBy: 'agent:coder',
  recipient: 'person:alice',
  threadId: 't-1',
  question: 'Ship it today?',
  options: [{ label: 'Yes' }, { label: 'No' }],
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

const loaded = (value: Question) =>
  Effect.map(HtmlScene.make(QuestionCardNoDeps, {}), s =>
    s.expectHas(ReadQuestion.make()).resolve(ReadQuestion, QuestionCardMessage.Loaded({ questions: [value] })),
  )

describe('the question card draft', () => {
  it.effect('a half-typed answer and choice come back after the page refreshes', () =>
    Effect.gen(function* () {
      globalThis.localStorage.clear()
      const first = yield* loaded(question())
      first
        .click(Locator.attr('data-question-choice', 'Yes'))
        .type(Locator.attr('aria-label', 'Your answer'), 'next week')
        .expect(Locator.attr('data-question-choice', 'Yes'))
        .toHaveAttribute('aria-pressed', 'true')

      const refreshed = yield* loaded(question())
      refreshed
        .expect(Locator.attr('data-question-choice', 'Yes'))
        .toHaveAttribute('aria-pressed', 'true')
        .click(Locator.attr('data-question-submit', 'q-1'))
        .expectHas(AnswerQuestion.make({ id: 'q-1', draft: { selected: ['Yes'], custom: 'next week' } }))
        .resolve(
          AnswerQuestion,
          QuestionCardMessage.Loaded({
            questions: [question({ status: 'answered', answer: { selected: ['Yes'], custom: 'next week', by: 'person:alice', at: 1_796_490_060_000 } })],
          }),
        )
      assert.isNull(globalThis.localStorage.getItem('notrecode.question-card.draft.q-1'), 'sending the answer clears the saved draft')
    }),
  )

  it.effect('a settled question leaves no saved draft behind', () =>
    Effect.gen(function* () {
      globalThis.localStorage.setItem('notrecode.question-card.draft.q-1', JSON.stringify({ selected: ['Yes'], custom: 'old' }))
      const settled = yield* loaded(question({ status: 'answered', answer: { selected: ['Yes'], custom: null, by: 'person:alice', at: 1_796_490_060_000 } }))
      settled.expect(Locator.attr('data-answer')).toHaveText('Answered: Yes')
      assert.isNull(globalThis.localStorage.getItem('notrecode.question-card.draft.q-1'), 'a settled question drops its draft')
    }),
  )
})
