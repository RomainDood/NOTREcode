import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { describeError } from '@notrecode/web-plugin/errors'
import { Effect, Option, Result, Schema } from 'effect'
import { Question, questionsAnswer, questionsBatch } from '../question-contracts.ts'
import { QuestionAnswer } from './question-answer.ts'

/**
 * The ask-the-user card under a `questions.ask` tool row (`timeline.card:questions.ask`): the questions the call asked
 * (one, or a batch drawn as one form with a pager), their previews in sandboxed frames, and the composer the Questions
 * panel's open row draws (`QuestionAnswer.form`), so a question answers the same way in the timeline and in the panel.
 * The slot passes `{ threadId, callId }`.
 */

const Draft = Schema.Struct({ selected: Schema.Array(Schema.String), custom: Schema.String })
type Draft = typeof Draft.Type
const EMPTY_DRAFT: Draft = { selected: [], custom: '' }

/** The browser key a half-typed answer is kept under, so a page refresh on the same question restores it. */
const draftKey = (questionId: string) => `notrecode.question-card.draft.${questionId}`
const decodeDraft = Schema.decodeUnknownOption(Schema.fromJsonString(Draft))
const savedDraft = (questionId: string): Draft | undefined => {
  const raw = globalThis.localStorage?.getItem(draftKey(questionId))
  return raw == null ? undefined : Option.getOrUndefined(decodeDraft(raw))
}
const saveDraft = (questionId: string, draft: Draft) => {
  globalThis.localStorage?.setItem(draftKey(questionId), JSON.stringify(draft))
}
const skipKey = (questionId: string) => `notrecode.question-card.skipped.${questionId}`
const savedSkip = (questionId: string): boolean => globalThis.localStorage?.getItem(skipKey(questionId)) === 'true'
const saveSkip = (questionId: string, skipped: boolean) => {
  if (skipped) globalThis.localStorage?.setItem(skipKey(questionId), 'true')
  else globalThis.localStorage?.removeItem(skipKey(questionId))
}
const forgetDraft = (questionId: string) => {
  globalThis.localStorage?.removeItem(draftKey(questionId))
  globalThis.localStorage?.removeItem(skipKey(questionId))
}

export const QuestionCardMessage = UiSchema.TaggedEnum({
  Loaded: { questions: Schema.Array(Question) },
  Reloaded: { questions: Schema.Array(Question), error: Schema.NullOr(Schema.String) },
  Failed: { error: Schema.String },
  Toggled: { id: Schema.String, label: Schema.String },
  Typed: { id: Schema.String, text: Schema.String },
  Stepped: { index: Schema.Number },
  SkippedQuestion: { id: Schema.String },
  Submitted: {},
  Skipped: {},
  UseReply: { id: Schema.String, messageId: Schema.String },
})

/** The questions the slot's `questions.ask` call asked, in the order it asked them, read once at mount. */
export class ReadQuestion extends Command.Service<ReadQuestion>()('question-card/Read', { args: {}, success: QuestionCardMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams
      const client = yield* KernelClient

      return () =>
        client.invoke(questionsBatch, { threadId: params['threadId'] ?? '', callId: params['callId'] ?? '' }).pipe(
          Effect.match({
            onSuccess: questions => QuestionCardMessage.Loaded({ questions }),
            onFailure: error => QuestionCardMessage.Failed({ error: describeError(error) }),
          }),
        )
    }),
  )
}

/**
 * `questions.answer` for one question: the draft, a skip (nothing chosen), or the agent's proposed reply confirmed by
 * its message id. The questions as they stand after the answer comes back, so the card settles on what the kernel stored.
 */
export class AnswerQuestion extends Command.Service<AnswerQuestion>()('question-card/Answer', {
  args: { id: Schema.String, draft: Draft, fromMessageId: Schema.optionalKey(Schema.String) },
  success: QuestionCardMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return input =>
        client
          .invoke(
            questionsAnswer,
            input.fromMessageId === undefined
              ? QuestionAnswer.inputOf({ id: input.id, draft: input.draft })
              : { id: input.id, fromMessageId: input.fromMessageId },
          )
          .pipe(
            Effect.match({
              onSuccess: question => QuestionCardMessage.Loaded({ questions: [question] }),
              onFailure: error => QuestionCardMessage.Failed({ error: describeError(error) }),
            }),
          )
    }),
  )
}

/**
 * `questions.answer` for one form carrying a whole batch: every open question is answered or skipped, oldest asked first,
 * and the reloaded batch comes back settled. Nothing is posted into the thread: the wait returns the answers to the call.
 */
export class AnswerQuestions extends Command.Service<AnswerQuestions>()('question-card/AnswerBatch', {
  args: {
    entries: Schema.Array(Schema.Struct({ id: Schema.String, draft: Draft, skip: Schema.Boolean })),
  },
  success: QuestionCardMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const params = yield* IslandParams

      return input =>
        Effect.gen(function* () {
          const outcomes = yield* Effect.forEach(input.entries, entry =>
            client
              .invoke(
                questionsAnswer,
                entry.skip || !QuestionAnswer.ready(entry.draft) ? { id: entry.id } : QuestionAnswer.inputOf({ id: entry.id, draft: entry.draft }),
              )
              .pipe(Effect.result),
          )
          const answered = outcomes.flatMap(outcome => (Result.isSuccess(outcome) ? [outcome.success] : []))
          const failure = outcomes.find(outcome => Result.isFailure(outcome))
          // A partial submit (one entry already answered elsewhere) still reloads the whole batch, so the form settles on
          // what the store holds instead of leaving the person with stale open rows.
          const reloaded = yield* client
            .invoke(questionsBatch, { threadId: params['threadId'] ?? '', callId: params['callId'] ?? '' })
            .pipe(Effect.orElseSucceed(() => answered))
          const questions = reloaded.length > 0 ? reloaded : answered
          if (failure !== undefined && Result.isFailure(failure)) return QuestionCardMessage.Reloaded({ questions, error: describeError(failure.failure) })
          return QuestionCardMessage.Loaded({ questions })
        })
    }),
  )
}

// One surface (DESIGN.md principle 15): the card is the only box; its choices are plain rows inside its padding.
const styles = {
  card: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    marginTop: 0.5,
    marginBottom: 1,
    padding: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    color: 'fg',
    overflow: 'hidden',
  }),
  head: css.class({ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 1, minWidth: 0 }),
  header: css.class({ fontSize: 'xs', fontWeight: 'medium', color: 'fg-muted', minWidth: 0, overflowWrap: 'anywhere' }),
  progress: css.class({ flex: 'none', fontSize: 'xs', color: 'fg-muted', fontVariantNumeric: 'tabular-nums' }),
  prompt: css.class({ margin: 0, fontWeight: 'medium', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }),
  settled: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm', overflowWrap: 'anywhere' }),
  settledList: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5 }),
  skipped: css.class({ margin: 0, color: 'fg-muted', fontSize: 'xs' }),
  footer: css.class({ display: 'flex', alignItems: 'center', gap: 1, minHeight: '32px', phone: { minHeight: '44px' } }),
  pager: css.class({ display: 'flex', alignItems: 'center', gap: 1, marginInlineEnd: 'auto' }),
  alert: css.class({ margin: 0, color: 'danger', fontSize: 'sm' }),
  action: css.class({
    minHeight: '32px',
    minWidth: '28px',
    paddingInline: 1.5,
    borderRadius: 'sm',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'xs',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    '&[disabled]': { opacity: 0.5, cursor: 'default' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent' },
    phone: { minHeight: '44px', minWidth: '44px', fontSize: 'sm' },
  }),
  primary: css.class({
    minHeight: '32px',
    minWidth: '28px',
    paddingInline: 1.5,
    borderRadius: 'sm',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'accent',
    backgroundColor: 'accent',
    color: 'accent-fg',
    font: 'inherit',
    fontSize: 'xs',
    cursor: 'pointer',
    _hover: { opacity: 0.9 },
    '&[disabled]': { borderColor: 'border', backgroundColor: 'bg-muted', color: 'fg-subtle', cursor: 'default', _hover: { opacity: 1 } },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent' },
    phone: { minHeight: '44px', minWidth: '44px', fontSize: 'sm' },
  }),
}

/** What a settled question reads as: its answer in words, or why none came; null while it waits. */
const settledText = (question: Question): string | null => {
  if (question.status === 'open') return null
  if (question.status === 'withdrawn') return 'Withdrawn without an answer'
  if (question.status === 'skipped') return 'Skipped'
  if (question.status === 'expired') return 'Expired without an answer'
  return `Answered: ${question.answer === null ? '' : QuestionAnswer.wordsOf(question.answer)}`
}

const labelOf = (question: Question) => (question.header === undefined || question.header === '' ? question.question : question.header)

const mergedQuestions = (existing: ReadonlyArray<Question>, incoming: ReadonlyArray<Question>): ReadonlyArray<Question> => {
  if (existing.length === 0) return incoming
  const byId = new Map(incoming.map(question => [question.id, question]))
  const known = new Set(existing.map(question => question.id))
  return [...existing.map(question => byId.get(question.id) ?? question), ...incoming.filter(question => !known.has(question.id))]
}

const draftOf = (model: { readonly drafts: Readonly<Record<string, Draft>> }, id: string): Draft => model.drafts[id] ?? EMPTY_DRAFT

const resolvedOf = (model: { readonly drafts: Readonly<Record<string, Draft>>; readonly skipped: Readonly<Record<string, boolean>> }, question: Question) =>
  model.skipped[question.id] === true || QuestionAnswer.ready(draftOf(model, question.id))

const QuestionCardModel = Schema.Struct({
  questions: Schema.Array(Question),
  drafts: Schema.Record(Schema.String, Draft),
  skipped: Schema.Record(Schema.String, Schema.Boolean),
  index: Schema.Number,
  busy: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
})

const Def = Html.component({ name: 'QuestionCard', model: QuestionCardModel, message: QuestionCardMessage, events: IslandEvents })

export const QuestionCardNoDeps = Def.make({
  init: $ => $.set({ questions: [], drafts: {}, skipped: {}, index: 0, busy: false, error: null }).run(ReadQuestion.make()),
  update: {
    Loaded: ($, { questions: incoming }) => {
      const questions = mergedQuestions($.model.questions, incoming)
      const drafts: Record<string, Draft> = {}
      const skipped: Record<string, boolean> = {}
      for (const question of questions) {
        if (question.status !== 'open') {
          forgetDraft(question.id)
          continue
        }
        drafts[question.id] = savedDraft(question.id) ?? $.model.drafts[question.id] ?? EMPTY_DRAFT
        skipped[question.id] = $.model.skipped[question.id] ?? savedSkip(question.id)
      }
      const openCount = questions.filter(question => question.status === 'open').length
      const index = Math.min($.model.index, Math.max(0, openCount - 1))
      return $.evolve({ questions, drafts, skipped, index, busy: false, error: null })
    },
    Reloaded: ($, { questions: incoming, error }) => {
      const questions = mergedQuestions($.model.questions, incoming)
      const drafts: Record<string, Draft> = {}
      const skipped: Record<string, boolean> = {}
      for (const question of questions) {
        if (question.status !== 'open') {
          forgetDraft(question.id)
          continue
        }
        drafts[question.id] = savedDraft(question.id) ?? $.model.drafts[question.id] ?? EMPTY_DRAFT
        skipped[question.id] = $.model.skipped[question.id] ?? savedSkip(question.id)
      }
      const openCount = questions.filter(question => question.status === 'open').length
      const index = Math.min($.model.index, Math.max(0, openCount - 1))
      return $.evolve({ questions, drafts, skipped, index, busy: false, error })
    },
    Failed: ($, { error }) => $.evolve({ busy: false, error }),
    Toggled: ($, { id, label }) => {
      const question = $.model.questions.find(each => each.id === id)
      if (question === undefined) return $
      const draft = {
        ...draftOf($.model, id),
        selected: QuestionAnswer.toggled({ selected: draftOf($.model, id).selected, multiSelect: question.multiSelect, label }),
      }
      saveDraft(id, draft)
      saveSkip(id, false)
      return $.evolve({ drafts: { ...$.model.drafts, [id]: draft }, skipped: { ...$.model.skipped, [id]: false } })
    },
    Typed: ($, { id, text }) => {
      const draft = { ...draftOf($.model, id), custom: text }
      saveDraft(id, draft)
      saveSkip(id, false)
      return $.evolve({ drafts: { ...$.model.drafts, [id]: draft }, skipped: { ...$.model.skipped, [id]: false } })
    },
    Stepped: ($, { index }) => {
      const open = $.model.questions.filter(question => question.status === 'open')
      const next = Math.min(Math.max(0, index), Math.max(0, open.length - 1))
      return $.evolve({ index: next })
    },
    SkippedQuestion: ($, { id }) => {
      if ($.model.busy) return $
      const open = $.model.questions.filter(question => question.status === 'open')
      const position = open.findIndex(question => question.id === id)
      if (position === -1) return $
      const next = Math.min(position + 1, open.length - 1)
      saveSkip(id, true)
      return $.evolve({ skipped: { ...$.model.skipped, [id]: true }, index: next })
    },
    Submitted: $ => {
      if ($.model.busy) return $
      const open = $.model.questions.filter(question => question.status === 'open')
      if (open.length === 0) return $
      if ($.model.questions.length === 1) {
        const question = open[0]
        if (question === undefined) return $
        const draft = draftOf($.model, question.id)
        if (!QuestionAnswer.ready(draft)) return $
        forgetDraft(question.id)
        return $.evolve({ busy: true, error: null }).run(AnswerQuestion.make({ id: question.id, draft }))
      }
      if (!open.every(question => resolvedOf($.model, question))) return $
      // Drafts are cleared once the reloaded rows settle: a failed submit keeps the half-typed answers for a retry.
      const entries = open.map(question => ({
        id: question.id,
        draft: draftOf($.model, question.id),
        skip: $.model.skipped[question.id] === true,
      }))
      return $.evolve({ busy: true, error: null }).run(AnswerQuestions.make({ entries }))
    },
    Skipped: $ => {
      if ($.model.busy) return $
      const open = $.model.questions.filter(question => question.status === 'open')
      if (open.length === 0) return $
      if ($.model.questions.length === 1) {
        const question = open[0]
        if (question === undefined) return $
        forgetDraft(question.id)
        return $.evolve({ busy: true, error: null }).run(AnswerQuestion.make({ id: question.id, draft: EMPTY_DRAFT }))
      }
      return $.evolve({ busy: true, error: null }).run(
        AnswerQuestions.make({ entries: open.map(question => ({ id: question.id, draft: EMPTY_DRAFT, skip: true })) }),
      )
    },
    UseReply: ($, { id, messageId }) => {
      if ($.model.busy) return $
      const question = $.model.questions.find(each => each.id === id)
      if (question === undefined) return $
      forgetDraft(id)
      return $.evolve({ busy: true, error: null }).run(AnswerQuestion.make({ id, draft: EMPTY_DRAFT, fromMessageId: messageId }))
    },
  },
  view: (h, model) => {
    const alert = model.error === null ? [] : [h.p.attr('role', 'alert').class(styles.alert).children(model.error)]
    const questions = model.questions
    if (questions.length === 0)
      return h.section
        .attr('data-question', 'loading')
        .class(styles.card)
        .children(...(model.error === null ? [h.p.class(styles.prompt).children('Question…')] : alert))
    const open = questions.filter(question => question.status === 'open')
    const settled = questions.filter(question => question.status !== 'open')
    const settledLine = (question: Question) =>
      h.p
        .key(`settled:${question.id}`)
        .attr('data-question-settled', question.id)
        .class(styles.settled)
        .children(`${labelOf(question)} — ${settledText(question) ?? ''}`)
    const settledView = (list: ReadonlyArray<Question>) =>
      list.length === 0
        ? []
        : [
            h.div
              .key('settled')
              .attr('data-answer', '')
              .class(styles.settledList)
              .children(...list.map(settledLine)),
          ]
    if (open.length === 0) {
      const status = questions.every(question => question.status === questions[0]?.status) ? (questions[0]?.status ?? 'withdrawn') : 'settled'
      if (questions.length === 1)
        return h.section
          .attr('data-question', status)
          .attr('aria-label', 'Question from the agent')
          .class(styles.card)
          .children(
            ...(questions[0]?.header === undefined ? [] : [h.div.class(styles.head).children(h.span.class(styles.header).children(questions[0].header))]),
            h.p.class(styles.prompt).children(questions[0]?.question ?? ''),
            ...(questions[0]?.preview == null ? [] : [QuestionAnswer.preview(h, { html: questions[0].preview, label: 'Preview', choice: false })]),
            h.p
              .attr('data-answer', '')
              .class(styles.settled)
              .children(settledText(questions[0] as Question) ?? ''),
            ...alert,
          )
      return h.section
        .attr('data-question', status)
        .attr('aria-label', 'Questions from the agent')
        .class(styles.card)
        .children(...settledView(questions), ...alert)
    }
    if (questions.length === 1) {
      const question = questions[0] as Question
      const draft = draftOf(model, question.id)
      return h.section
        .attr('data-question', 'open')
        .attr('aria-label', 'Question from the agent')
        .class(styles.card)
        .children(
          ...(question.header === undefined ? [] : [h.div.class(styles.head).children(h.span.class(styles.header).children(question.header))]),
          h.p.class(styles.prompt).children(question.question),
          ...(question.preview === null ? [] : [QuestionAnswer.preview(h, { html: question.preview, label: 'Preview', choice: false })]),
          QuestionAnswer.form(h, {
            id: question.id,
            options: question.options.map(option => ({ label: option.label, description: option.description ?? null, preview: option.preview ?? null })),
            multiSelect: question.multiSelect,
            allowCustom: question.allowCustom,
            draft,
            proposal: question.proposal === undefined ? null : { messageId: question.proposal.messageId, text: QuestionAnswer.wordsOf(question.proposal) },
            busy: model.busy,
            onChoice: label => QuestionCardMessage.Toggled({ id: question.id, label }),
            onTyped: text => QuestionCardMessage.Typed({ id: question.id, text }),
            onUseReply: messageId => QuestionCardMessage.UseReply({ id: question.id, messageId }),
            answer: QuestionCardMessage.Submitted(),
            skip: QuestionCardMessage.Skipped(),
          }),
          ...alert,
        )
    }
    const position = Math.min(model.index, open.length - 1)
    const active = open[position] as Question
    const draft = draftOf(model, active.id)
    const isLast = position === open.length - 1
    const skipped = model.skipped[active.id] === true
    const canAdvance = resolvedOf(model, active)
    const allResolved = open.every(question => resolvedOf(model, question))
    return h.section
      .attr('data-question', 'open')
      .attr('data-question-batch', String(questions.length))
      .attr('aria-label', 'Questions from the agent')
      .class(styles.card)
      .children(
        ...settledView(settled),
        h.div.class(styles.head).children(
          h.span
            .class(styles.header)
            .attr('data-question-header', '')
            .children(active.header ?? ''),
          h.span
            .class(styles.progress)
            .attr('data-question-progress', '')
            .children(`${position + 1} / ${open.length}`),
        ),
        h.p.class(styles.prompt).children(active.question),
        ...(active.preview === null ? [] : [QuestionAnswer.preview(h, { html: active.preview, label: 'Preview', choice: false })]),
        ...(skipped ? [h.p.class(styles.skipped).attr('data-question-skipped', active.id).children('Skipped')] : []),
        QuestionAnswer.fields(h, {
          id: active.id,
          options: active.options.map(option => ({ label: option.label, description: option.description ?? null, preview: option.preview ?? null })),
          multiSelect: active.multiSelect,
          allowCustom: active.allowCustom,
          draft,
          proposal: null,
          busy: model.busy,
          onChoice: label => QuestionCardMessage.Toggled({ id: active.id, label }),
          onTyped: text => QuestionCardMessage.Typed({ id: active.id, text }),
          onUseReply: messageId => QuestionCardMessage.UseReply({ id: active.id, messageId }),
        }),
        h.div.class(styles.footer).children(
          h.div.class(styles.pager).children(
            h.button
              .attr('type', 'button')
              .class(styles.action)
              .attr('data-question-prev', active.id)
              .attr('aria-label', 'Previous question')
              .attr('disabled', model.busy || position === 0 ? '' : undefined)
              .on('click', () => QuestionCardMessage.Stepped({ index: position - 1 }))
              .children('Back'),
            h.button
              .attr('type', 'button')
              .class(styles.action)
              .attr('data-question-skip', active.id)
              .attr('disabled', model.busy ? '' : undefined)
              .on('click', () => QuestionCardMessage.SkippedQuestion({ id: active.id }))
              .children('Skip'),
          ),
          isLast
            ? h.button
                .attr('type', 'button')
                .class(styles.primary)
                .attr('data-question-submit', active.id)
                .attr('disabled', model.busy || !allResolved ? '' : undefined)
                .on('click', () => QuestionCardMessage.Submitted())
                .children(model.busy ? 'Sending…' : 'Submit')
            : h.button
                .attr('type', 'button')
                .class(styles.primary)
                .attr('data-question-next', active.id)
                .attr('disabled', model.busy || !canAdvance ? '' : undefined)
                .on('click', () => QuestionCardMessage.Stepped({ index: position + 1 }))
                .children('Next'),
        ),
        ...alert,
      )
  },
})

/** Each card reads its own slot's params (`local`): a shared layer would read the first card's questions for all. */
export const QuestionCard = QuestionCardNoDeps.pipe(Component.provide([ReadQuestion.layer, AnswerQuestion.layer, AnswerQuestions.layer], { local: true }))

export default { component: QuestionCard, events: IslandEvents } satisfies IslandModule
