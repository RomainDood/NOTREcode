import type { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'

/**
 * The one answer composer of a question: its choices as radio or check rows, the agent's proposed reply with one press
 * to confirm it, an optional typed answer, then Answer and Skip. The Questions panel's open row and the timeline card
 * under a `questions.ask` row both draw it, so a question answers the same way wherever a person meets it, and both send
 * the same `questions.answer` input (`QuestionAnswer.inputOf`). Answering stays a person's press: nothing here answers
 * on its own.
 *
 * Reimplements the question composer of `@dshfiles/user-questions` and the sandboxed preview of `@dshfiles/html-render`
 * (MIT, React): a preview may run scripts, but only in an opaque origin with no network.
 */

interface AnswerOption {
  readonly label: string
  readonly description: string | null
  /** Self-contained HTML drawn under the choice in a sandboxed frame; null without one. */
  readonly preview: string | null
}

export interface AnswerDraft {
  readonly selected: ReadonlyArray<string>
  readonly custom: string
}

interface BodyOptions<M> {
  /** What the form's data attributes name: a panel row id, or the question id on the card. */
  readonly id: string
  readonly options: ReadonlyArray<AnswerOption>
  readonly multiSelect: boolean
  readonly allowCustom: boolean
  readonly draft: AnswerDraft
  /** The agent's reading of the person's own reply, in words, with the message it came from; null without one. */
  readonly proposal: { readonly messageId: string; readonly text: string } | null
  readonly busy: boolean
  readonly onChoice: (label: string) => M
  readonly onTyped: (text: string) => M
  readonly onUseReply: (messageId: string) => M
}

interface FormOptions<M> extends BodyOptions<M> {
  readonly answer: M
  readonly skip: M
}

interface ActionsOptions<M> {
  readonly id: string
  readonly busy: boolean
  readonly canAnswer: boolean
  readonly answerLabel: string
  readonly answer: M
  readonly skip: M
}

const styles = {
  area: css.class({ display: 'flex', flexDirection: 'column', gap: 1 }),
  /** The radios, one 32 px row each on a pointer (44 on touch), with no gap: a list, not separate buttons. */
  choices: css.class({ display: 'flex', flexDirection: 'column', gap: 0 }),
  choice: css.class({
    display: 'flex',
    alignItems: 'flex-start',
    gap: 1.5,
    width: '100%',
    minHeight: '32px',
    // The ring starts on the question's text edge: the row reaches back over its own 8 px padding and hairline.
    marginInlineStart: '-9px',
    paddingInline: 1,
    paddingBlock: 0.5,
    textAlign: 'left',
    font: 'inherit',
    fontSize: 'sm',
    color: 'inherit',
    cursor: 'pointer',
    borderRadius: 'sm',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'transparent',
    backgroundColor: 'transparent',
    _hover: { backgroundColor: 'bg-hover' },
    '&[aria-pressed="true"]': { borderColor: 'accent', backgroundColor: 'bg-raised' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent' },
    phone: { minHeight: '44px' },
  }),
  /** A ring for one choice, a square for several, filled with the accent once picked. */
  dot: css.class({
    flex: 'none',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '14px',
    height: '14px',
    marginTop: 0.25,
    borderWidth: '1.5px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'full',
    '&[data-multi="true"]': { borderRadius: 'xs' },
    '&[data-on="true"]': { borderWidth: '5px', borderColor: 'accent' },
    '&[data-multi="true"][data-on="true"]': { borderWidth: '7px' },
  }),
  body: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0 }),
  label: css.class({ fontSize: 'sm', color: 'fg' }),
  note: css.class({ fontSize: '2xs', color: 'fg-muted' }),
  preview: css.class({
    display: 'block',
    boxSizing: 'border-box',
    width: '100%',
    height: '320px',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'bg',
    '&[data-choice-preview]': { height: '200px' },
  }),
  proposal: css.class({
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-start',
    gap: 1,
    padding: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'bg-muted',
  }),
  proposalText: css.class({ margin: 0, fontSize: 'sm', color: 'fg', overflowWrap: 'anywhere' }),
  input: css.class({
    boxSizing: 'border-box',
    width: '100%',
    minHeight: '44px',
    padding: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'bg',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    _placeholder: { color: 'fg-subtle', fontSize: 'sm' },
    // At rest the field sits in the card's hairline; with the caret its edge darkens.
    _focus: { borderColor: 'border-strong' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent', outlineOffset: '-1px' },
    // The draft grows with its words; a corner grip is one more control on a row that already has two.
    resize: 'none',
    phone: { fontSize: 'field', _placeholder: { fontSize: 'field' } },
  }),
  // Answer and Skip share one right-aligned line, 32 px on a pointer and 44 on touch.
  actions: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 1, minHeight: '32px', phone: { minHeight: '44px' } }),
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
    // Filled accent once there is something to send: the one primary action of the composer.
    borderColor: 'accent',
    backgroundColor: 'accent',
    color: 'accent-fg',
    font: 'inherit',
    fontSize: 'xs',
    cursor: 'pointer',
    _hover: { opacity: 0.9 },
    // Nothing to send yet: a muted fill and muted ink, clearly off, never a faded accent that still reads as a press.
    '&[disabled]': { borderColor: 'border', backgroundColor: 'bg-muted', color: 'fg-subtle', cursor: 'default', _hover: { opacity: 1 } },
    '&:focus-visible': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent' },
    phone: { minHeight: '44px', minWidth: '44px', fontSize: 'sm' },
  }),
}

// The page's theme tokens are values inside the frame, since custom properties do not cross into another document;
// `:where(body)` keeps the preview's own CSS winning.
const themeFallbacks: ReadonlyArray<readonly [string, string]> = [
  ['--notre-color-bg', 'Canvas'],
  ['--notre-color-bg-raised', 'Canvas'],
  ['--notre-color-fg', 'CanvasText'],
  ['--notre-color-fg-muted', 'GrayText'],
  ['--notre-color-border', 'ButtonBorder'],
  ['--notre-color-accent', 'Highlight'],
  ['--notre-font-sans', 'system-ui, sans-serif'],
  ['--notre-font-mono', 'ui-monospace, monospace'],
]

const themeStyle = (): string => {
  const root = globalThis.document?.documentElement
  const computed = root === undefined ? undefined : globalThis.getComputedStyle(root)
  const declarations = themeFallbacks.map(([name, fallback]) => `${name}: ${computed?.getPropertyValue(name).trim() || fallback}`).join(';')
  const scheme = root?.dataset['scheme'] ?? 'light dark'
  return (
    `<style>:root{${declarations}}html{color-scheme:${scheme}}` +
    `:where(body){margin:0;background:var(--notre-color-bg);color:var(--notre-color-fg);font:14px var(--notre-font-sans)}</style>`
  )
}

/** The frame's whole document: no network, inline styles and scripts only, the page's theme as values. */
const previewDocument = (html: string): string =>
  `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; font-src data:">${themeStyle()}${html}`

export class QuestionAnswer {
  /** A toggle: a single-choice question keeps one label, a multiple-choice one adds or drops it. */
  static readonly toggled = (input: {
    readonly selected: ReadonlyArray<string>
    readonly multiSelect: boolean
    readonly label: string
  }): ReadonlyArray<string> =>
    input.selected.includes(input.label)
      ? input.selected.filter(each => each !== input.label)
      : input.multiSelect
        ? [...input.selected, input.label]
        : [input.label]

  /** Something to send: a choice or typed words. Skip sends neither. */
  static readonly ready = (draft: AnswerDraft): boolean => draft.selected.length > 0 || draft.custom.trim() !== ''

  /** What `questions.answer` takes for a draft: an empty typed answer is left out, so a draft with nothing chosen skips. */
  static readonly inputOf = (input: { readonly id: string; readonly draft: AnswerDraft }) => {
    const text = input.draft.custom.trim()
    return text === '' ? { id: input.id, selected: input.draft.selected } : { id: input.id, selected: input.draft.selected, custom: text }
  }

  /** An answer's or a proposal's words: the choices, then the typed reply in quotes. */
  static readonly wordsOf = (answer: { readonly selected: ReadonlyArray<string>; readonly custom: string | null }): string =>
    [...answer.selected, ...(answer.custom === null ? [] : [`“${answer.custom}”`])].join(', ')

  /** A sandboxed preview frame: scripts run, but with no same origin and no network they reach neither the page nor the kernel. */
  static readonly preview = <M>(h: Html.H<M>, options: { readonly html: string; readonly label: string; readonly choice: boolean }) =>
    h.iframe
      .attr('aria-label', options.label)
      .attr('sandbox', 'allow-scripts')
      .attr('srcdoc', previewDocument(options.html))
      .attr('data-choice-preview', options.choice ? '' : undefined)
      .class(styles.preview)

  /** The choices, proposal and own-answer field of one question, without the Answer and Skip row. */
  /** The choices, proposal and own-answer field of one question, in order. */
  static readonly body = <M>(h: Html.H<M>, options: BodyOptions<M>) => [
    h.div
      .class(styles.choices)
      .attr('role', 'group')
      .attr('aria-label', 'Choices')
      .children(
        ...options.options.flatMap(option => {
          const pressed = options.draft.selected.includes(option.label)
          return [
            h.button
              .key(option.label)
              .attr('type', 'button')
              .attr('aria-pressed', pressed ? 'true' : 'false')
              .attr('data-question-choice', option.label)
              .class(styles.choice)
              .on('click', () => options.onChoice(option.label))
              .children(
                h.span
                  .class(styles.dot)
                  .attr('data-multi', options.multiSelect ? 'true' : 'false')
                  .attr('data-on', pressed ? 'true' : 'false')
                  .attr('aria-hidden', 'true'),
                h.span
                  .class(styles.body)
                  .children(
                    h.span.class(styles.label).children(option.label),
                    ...(option.description === null ? [] : [h.span.class(styles.note).children(option.description)]),
                  ),
              ),
            ...(option.preview === null
              ? []
              : [QuestionAnswer.preview(h, { html: option.preview, label: `Preview: ${option.label}`, choice: true }).key(`preview:${option.label}`)]),
          ]
        }),
      ),
    options.proposal !== null &&
      h.div.class(styles.proposal).children(
        h.p.class(styles.proposalText).children(options.proposal.text),
        h.button
          .attr('type', 'button')
          .class(styles.primary)
          .attr('disabled', options.busy ? '' : undefined)
          .attr('data-question-use-reply', options.proposal.messageId)
          .on('click', () => options.onUseReply(options.proposal?.messageId ?? ''))
          .children('Use this reply'),
      ),
    ...(options.allowCustom
      ? [
          h.textarea
            .attr('aria-label', 'Your answer')
            .attr('rows', '2')
            .attr('placeholder', options.options.length === 0 ? 'Your answer' : 'Or type your own answer')
            .class(styles.input)
            .value(options.draft.custom)
            .on('input', ({ value }) => options.onTyped(value)),
        ]
      : []),
  ]

  /** The choices, proposal and own-answer field of one question, without the Answer and Skip row. */
  static readonly fields = <M>(h: Html.H<M>, options: BodyOptions<M>) =>
    h.div
      .class(styles.area)
      .attr('data-question-answer', options.id)
      .children(...QuestionAnswer.body(h, options))

  /** The Answer and Skip row of one question's form. */
  static readonly actions = <M>(h: Html.H<M>, options: ActionsOptions<M>) =>
    h.div.class(styles.actions).children(
      h.button
        .attr('type', 'button')
        .class(styles.primary)
        .attr('disabled', !options.busy && options.canAnswer ? undefined : '')
        .attr('data-question-submit', options.id)
        .on('click', () => options.answer)
        .children(options.busy ? 'Sending…' : options.answerLabel),
      h.button
        .attr('type', 'button')
        .attr('data-question-skip', options.id)
        .attr('disabled', options.busy ? '' : undefined)
        .class(styles.action)
        .on('click', () => options.skip)
        .children('Skip'),
    )

  static readonly form = <M>(h: Html.H<M>, options: FormOptions<M>) =>
    h.div
      .class(styles.area)
      .attr('data-question-answer', options.id)
      .children(
        ...QuestionAnswer.body(h, options),
        QuestionAnswer.actions(h, {
          id: options.id,
          busy: options.busy,
          canAnswer: QuestionAnswer.ready(options.draft),
          answerLabel: 'Answer',
          answer: options.answer,
          skip: options.skip,
        }),
      )

  /** The quiet outlined button the composer's Skip wears, for a view's other secondary actions. */
  static readonly actionClass = styles.action
}
