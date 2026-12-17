import { defineOperation } from '@notrecode/kernel/operation'
import { Context, Effect, Schema } from 'effect'

/**
 * Questions an agent asks the user, with choices and an optional HTML preview; the asking call waits for the answer.
 * Ported from DSH's ask-user tool (`@dshfiles/tool-ask-user` 0.1.0 and `@dshfiles/user-questions` 0.1.0, MIT,
 * astahmer/dshfiles): the input shape (question, options with descriptions, multi-select, a custom answer, a sandboxed
 * HTML preview) and the skip semantics. The asking call is an agent's tool, so questions live with the agent loop; the inbox shows each one as a row.
 */

const maxOptions = 12
const maxQuestions = 12
const maxPreviewChars = 200_000

const QuestionOption = Schema.Struct({
  label: Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(120)),
  description: Schema.optionalKey(Schema.Trimmed.check(Schema.isMaxLength(500))),
  /** Self-contained HTML shown under this choice in a sandboxed frame: a mockup, a chart or a table for that option. */
  preview: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(maxPreviewChars))),
})
type QuestionOption = typeof QuestionOption.Type

/** One question of a `questions.ask` call: its prompt, optional header, choices and answer mode. */
export const AskQuestion = Schema.Struct({
  question: Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(4_000)),
  /** A short label above the question (`Database`, `Scope`): Claude Code's own question header. */
  header: Schema.optionalKey(Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(80))),
  options: Schema.optionalKey(Schema.Array(QuestionOption).check(Schema.isMaxLength(maxOptions))),
  multiSelect: Schema.optionalKey(Schema.Boolean),
  allowCustom: Schema.optionalKey(Schema.Boolean),
  preview: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(maxPreviewChars))),
})
export type AskQuestion = typeof AskQuestion.Type

const QuestionStatus = Schema.Literals(['open', 'answered', 'skipped', 'withdrawn', 'expired'])
type QuestionStatus = typeof QuestionStatus.Type

const Answer = Schema.Struct({
  /** Labels of the chosen options; empty with no `custom` means the user skipped the question. */
  selected: Schema.Array(Schema.String),
  custom: Schema.NullOr(Schema.String),
  by: Schema.String,
  at: Schema.Int,
  /**
   * The person's own message this answer was confirmed from, when they answered from a chat reply instead of the choices.
   * Set by `questions.answer` only after the agent proposed that message and the person confirmed it: a claim over a
   * message is evidence, never an answer on its own.
   */
  fromMessageId: Schema.optionalKey(Schema.String),
})
type Answer = typeof Answer.Type

/**
 * The person's chat reply the agent reads as an answer, waiting for the person's confirmation: never terminal, never
 * wakes a run. `questions.answer` with `fromMessageId` is what turns it into the answer.
 */
const AnswerProposal = Schema.Struct({
  messageId: Schema.String,
  selected: Schema.Array(Schema.String),
  custom: Schema.NullOr(Schema.String),
  /** Who proposed it (an agent's participant id) and when. */
  by: Schema.String,
  at: Schema.Int,
})
type AnswerProposal = typeof AnswerProposal.Type

/**
 * What a question can be linked to, by a stable id the caller passes: never a URL that rots and never read from a
 * commit's trailers. `commit`/`change` name a revision, `revset` a jj revset, `pr` a change request, `plan` a work file
 * with an optional `#<row id>`, `phase` a phase, `check` a checklist item and `ask` a WH30 ask. A link is a claim, not a
 * proof: only the workstream ledger proves a commit on trunk.
 */
const WorkLinkKind = Schema.Literals(['change', 'commit', 'revset', 'pr', 'plan', 'phase', 'check', 'ask'])

const linkValuePatterns = {
  change: /^[0-9a-zA-Z]{4,64}$/u,
  commit: /^[0-9a-zA-Z]{4,64}$/u,
  revset: /^\S(?:.{0,198}\S)?$/u,
  pr: /^\d{1,9}$/u,
  plan: /^(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+\.md(?:#[A-Za-z0-9._-]+)?$/u,
  phase: /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/u,
  check: /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/u,
  ask: /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/u,
} satisfies Record<typeof WorkLinkKind.Type, RegExp>

export const WorkLink = Schema.Struct({
  kind: WorkLinkKind,
  /** The id itself: a commit prefix, a revset, a change-request number, a `plans/…md#row` path, a phase, item or ask id. */
  value: Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(300)),
  /** How the id reads in the list ("plan row WH30", "Files highlight"): optional, never the only pointer. */
  label: Schema.optionalKey(Schema.Trimmed.check(Schema.isMaxLength(200))),
  /** Who added it (a participant id) and when: absent on a link the workstream ledger derives from a work item. */
  by: Schema.optionalKey(Schema.String),
  at: Schema.optionalKey(Schema.Int),
}).check(Schema.makeFilter(link => linkValueProblem(link.kind, link.value)))
export type WorkLink = typeof WorkLink.Type

const linkValueHints = {
  change: 'a change link is at least 4 letters or digits of the id',
  commit: 'a commit link is at least 4 letters or digits of the id',
  revset: 'a revset link is one jj revset with no surrounding space',
  pr: 'a pr link is the change-request number',
  plan: 'a plan link is a plans/<file>.md path, with an optional #<row id> (plans/work/work-hierarchy.md#WH30)',
  phase: 'a phase link is an id of letters, digits, dots, dashes or underscores',
  check: 'a check link is a checklist id of letters, digits, dots, dashes or underscores',
  ask: 'an ask link is an ask id of letters, digits, dots, dashes or underscores',
} satisfies Record<WorkLink['kind'], string>

/** Why a link value does not fit its kind, in the words the caller reads; undefined when it does. */
export const linkValueProblem = (kind: WorkLink['kind'], value: string): string | undefined =>
  linkValuePatterns[kind].test(value.trim()) ? undefined : linkValueHints[kind]

export const Question = Schema.Struct({
  id: Schema.String,
  /** Who asked (an agent's participant id) and on behalf of whom: the person whose inbox shows it. */
  askedBy: Schema.String,
  recipient: Schema.String,
  threadId: Schema.NullOr(Schema.String),
  /** The top thread of the asking thread's delegation chain, where the question is relayed; absent when asked in a top-level thread. */
  relayThreadId: Schema.optionalKey(Schema.String),
  question: Schema.String,
  /** A short label above the question, when the asker gave one. */
  header: Schema.optionalKey(Schema.String),
  options: Schema.Array(QuestionOption),
  multiSelect: Schema.Boolean,
  allowCustom: Schema.Boolean,
  /** Self-contained HTML the UI shows in a sandboxed frame (no network, no access to the page); null without one. */
  preview: Schema.NullOr(Schema.String),
  /**
   * Where the question sits when one `questions.ask` call asked several: the batch is the first question's id, `index`
   * its 0-based place and `total` how many the call asked. Absent on a single-question ask and on older rows.
   */
  batch: Schema.optionalKey(
    Schema.Struct({
      id: Schema.String,
      index: Schema.Int,
      total: Schema.Int,
    }),
  ),
  status: QuestionStatus,
  /** Why a withdrawn question was withdrawn when the agent did not: `asked again`, once a newer identical ask was answered. */
  withdrawnReason: Schema.optionalKey(Schema.String),
  answer: Schema.NullOr(Answer),
  /** The agent's proposed reading of a chat reply; the question stays `open` until the person confirms it. */
  proposal: Schema.optionalKey(AnswerProposal),
  /**
   * The work this question was about or that resolved it, append-only and by explicit id: `questions.link`. A record
   * written before links existed reads as none.
   */
  links: Schema.Array(WorkLink).pipe(Schema.withDecodingDefaultKey(Effect.succeed<ReadonlyArray<WorkLink>>([]))),
  createdAt: Schema.Int,
  expiresAt: Schema.Int,
})
export type Question = typeof Question.Type

export class QuestionNotFound extends Schema.TaggedError<QuestionNotFound>()('QuestionNotFound', { message: Schema.String, hint: Schema.String }) {}

export class QuestionRefused extends Schema.TaggedError<QuestionRefused>()('QuestionRefused', { message: Schema.String, hint: Schema.String }) {}

export class QuestionStorageFailure extends Schema.TaggedError<QuestionStorageFailure>()('QuestionStorageFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/**
 * The id cannot name one question: shorter than the prefix `notre questions list` prints, or a prefix several questions
 * share. `questions.answer` and `questions.get` accept the first 8+ characters of a question id.
 */
export class QuestionIdInvalid extends Schema.TaggedError<QuestionIdInvalid>()('QuestionIdInvalid', {
  /** What the caller passed, trimmed. */
  id: Schema.String,
  reason: Schema.Literals(['too-short', 'ambiguous']),
  /** The questions the prefix matches, newest first; empty when the prefix is too short to look one up. */
  matches: Schema.Array(Schema.String),
  message: Schema.String,
  hint: Schema.String,
}) {}

const QuestionError = Schema.Union([QuestionNotFound, QuestionRefused, QuestionIdInvalid, QuestionStorageFailure])

export const AskAnswer = Schema.Struct({
  questionId: Schema.String,
  question: Schema.String,
  header: Schema.optionalKey(Schema.String),
  status: QuestionStatus,
  selected: Schema.Array(Schema.String),
  custom: Schema.NullOr(Schema.String),
})
export type AskAnswer = typeof AskAnswer.Type

export const AskOutcome = Schema.Struct({
  /** The first question's id (the batch id when several were asked). */
  questionId: Schema.String,
  /** The call's overall status: `answered` when any question was answered, `skipped` when every one was skipped. */
  status: QuestionStatus,
  /** The first question's answer, mirrored for one-question callers. */
  selected: Schema.Array(Schema.String),
  custom: Schema.NullOr(Schema.String),
  /** Every question of the call, in the order it asked them. */
  answers: Schema.Array(AskAnswer),
  /** What to do next, in words the model can act on. */
  note: Schema.String,
})
export type AskOutcome = typeof AskOutcome.Type

export const questionsAsk = defineOperation({
  id: 'questions.ask',
  kind: 'mutation',
  description:
    'Ask the user one or several questions in one form and wait for the answers. Each question is brief and self-contained, with `options` to pick from (put a recommended one first and say so), `multiSelect` for several, and `allowCustom` (default true) for a typed answer; `header` is an optional short label (e.g. `Database`). Ask several in one call when they belong together: they render as one form the user submits once, and the call returns every answer. `preview` is optional self-contained HTML (a mockup, a chart, a table) shown in a sandboxed frame with no network; an option can carry its own `preview` the same way, shown under its choice. Use it only for information or a decision inspection cannot settle; keep working on what the answer does not block. An empty answer means the user skipped that question: continue without it and do not ask it again. Runs only when the work needs the user’s decision.',
  input: Schema.Struct({
    questions: Schema.Array(AskQuestion).check(Schema.isMinLength(1), Schema.isMaxLength(maxQuestions)),
    threadId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))),
    timeoutSeconds: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 7 * 24 * 3_600 }))).annotate({
      description: 'How long to wait; default from config (30 minutes). An unanswered question expires.',
    }),
  }),
  output: AskOutcome,
  error: QuestionError,
})

/**
 * Told the stored question as soon as `questions.ask` has it, before the call waits for the answer. An in-process caller
 * that must not act before the question is readable (a CLI turn parks its run, and the card reads the question once)
 * provides it around the call; the default, for every other caller, does nothing.
 */
export const QuestionStored = Context.Reference<(question: Question) => Effect.Effect<void>>('notrecode/agent-loop/QuestionStored', {
  defaultValue: () => () => Effect.void,
})

export const questionsAnswer = defineOperation({
  id: 'questions.answer',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    'Answer an open question: `selected` option labels and/or a `custom` text; neither skips it. The waiting agent continues with the answer. An expired question can still be answered: the asking thread gets the answer as a message and its agent is woken. Only a person answers. `fromMessageId` confirms the person’s own chat reply the agent proposed for this question, instead of the choices. Runs only when the user answers.',
  input: Schema.Struct({
    id: Schema.NonEmptyString.annotate({
      description: 'The full question id, or any unique prefix of at least 8 characters that `notre questions list` prints.',
    }),
    selected: Schema.optionalKey(Schema.Array(Schema.String).check(Schema.isMaxLength(maxOptions))),
    custom: Schema.optionalKey(Schema.Trimmed.check(Schema.isMaxLength(4_000))),
    fromMessageId: Schema.optionalKey(
      Schema.String.annotate({
        description: "The id of the person's own reply the agent proposed for this question: the answer is confirmed from that message.",
      }),
    ),
  }),
  output: Question,
  error: QuestionError,
})

export const questionsProposeAnswer = defineOperation({
  id: 'questions.proposeAnswer',
  kind: 'mutation',
  description:
    'Propose one of the person’s own replies as the answer to an open question, with the choice it reads as. Nothing is answered: the person confirms it, or answers another way, and the question stays open until then. Refused when the message is not the person’s own, is in another thread, or predates the question. Runs only when a reply actually answers a question you asked.',
  input: Schema.Struct({
    id: Schema.NonEmptyString.annotate({
      description: 'The full question id, or any unique prefix of at least 8 characters that `notre questions list` prints.',
    }),
    messageId: Schema.NonEmptyString.annotate({ description: 'The id of the person’s own message that reads as the answer.' }),
    selected: Schema.optionalKey(Schema.Array(Schema.String).check(Schema.isMaxLength(maxOptions))),
    custom: Schema.optionalKey(Schema.Trimmed.check(Schema.isMaxLength(4_000))),
  }),
  output: Question,
  error: QuestionError,
})

export const questionsWithdraw = defineOperation({
  id: 'questions.withdraw',
  kind: 'mutation',
  description:
    'Withdraw your own open question when its answer is no longer needed (the turn was cancelled, the answer was found elsewhere): the record keeps the question and its status becomes `withdrawn`, and the waiting call returns without an answer. Refused once the question is answered, skipped or expired. Runs only when you cancel a question you asked.',
  input: Schema.Struct({
    id: Schema.NonEmptyString.annotate({
      description: 'The full question id, or any unique prefix of at least 8 characters that `notre questions list` prints.',
    }),
    skipped: Schema.optionalKey(
      Schema.Boolean.annotate({
        description:
          'The person skipped it (Skip on the run card or in the inbox): the older identical asks in its thread are withdrawn too, as an answer withdraws them.',
      }),
    ),
  }),
  output: Question,
  error: QuestionError,
})

export const questionsLink = defineOperation({
  id: 'questions.link',
  kind: 'mutation',
  description:
    'Link a question to the work it was about or that resolved it, by an explicit id: a `commit` or `change` prefix, a jj `revset`, a `pr` number, a `plan` file with an optional `#<row id>`, a `phase`, a checklist item (`check`) or an `ask` id. Nothing is derived from a commit’s trailers: those stay evidence, and only the workstream ledger proves a commit on trunk. The same kind and value twice is the link already there, and the record keeps every link append-only. Runs only when the user asked, or when the work that resolved the question is known.',
  input: Schema.Struct({
    id: Schema.NonEmptyString.annotate({
      description: 'The full question id, or any unique prefix of at least 8 characters that `notre questions list` prints.',
    }),
    kind: Schema.Literals(['change', 'commit', 'revset', 'pr', 'plan', 'phase', 'check', 'ask']),
    value: Schema.NonEmptyString.annotate({
      description: 'The id itself: a commit or change prefix, `main@origin..@`, a change-request number, `plans/work/x.md#WH30`, a phase, item or ask id.',
    }),
    label: Schema.optionalKey(Schema.Trimmed.check(Schema.isMaxLength(200))).annotate({
      description: 'How the link reads in the list ("plan row WH30"): optional, the id is the pointer.',
    }),
  }),
  output: Question,
  error: QuestionError,
})

export const questionsUnlink = defineOperation({
  id: 'questions.unlink',
  kind: 'mutation',
  description:
    'Remove one link from a question, by its kind and value: the person may remove any link, an agent only the ones it added. Refused when the question holds no such link. Runs only when the user asked.',
  input: Schema.Struct({
    id: Schema.NonEmptyString.annotate({
      description: 'The full question id, or any unique prefix of at least 8 characters that `notre questions list` prints.',
    }),
    kind: Schema.Literals(['change', 'commit', 'revset', 'pr', 'plan', 'phase', 'check', 'ask']),
    value: Schema.NonEmptyString,
  }),
  output: Question,
  error: QuestionError,
})

export const questionsBatch = defineOperation({
  id: 'questions.batch',
  kind: 'query',
  exposure: ['ui'],
  description:
    'Every question a `questions.ask` tool call of a thread asked, in the order it asked them: a one-question call answers a list of one. The timeline card reads it by the slot’s `threadId` and `callId`. Read-only.',
  input: Schema.Struct({
    threadId: Schema.NonEmptyString,
    callId: Schema.NonEmptyString,
  }),
  output: Schema.Array(Question),
  error: QuestionError,
})

export const questionsGet = defineOperation({
  id: 'questions.get',
  kind: 'query',
  exposure: ['ui'],
  description:
    'One question with its choices, preview and answer: by `id`, or the question a `questions.ask` tool call of a thread asked (`threadId` + `callId`, as the timeline card asks). Read-only.',
  input: Schema.Struct({
    id: Schema.optionalKey(
      Schema.String.annotate({ description: 'The full question id, or any unique prefix of at least 8 characters that `notre questions list` prints.' }),
    ),
    threadId: Schema.optionalKey(Schema.String),
    callId: Schema.optionalKey(Schema.String),
  }),
  output: Question,
  error: QuestionError,
})

export const questionsList = defineOperation({
  id: 'questions.list',
  kind: 'query',
  exposure: ['ui'],
  description:
    'Questions asked of the caller, newest first; `status: "open"` (default) lists what still waits for an answer, and `status: "all"` every status including answered, withdrawn and expired. Read-only.',
  input: Schema.Struct({
    status: Schema.optionalKey(Schema.Literals(['open', 'all', 'answered', 'skipped', 'withdrawn', 'expired'])),
    threadId: Schema.optionalKey(Schema.String),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
  }),
  output: Schema.Array(Question),
  error: QuestionError,
})

/**
 * What the two records read as in one list (`plugins/agent-loop/README.md`): a question keeps its
 * own statuses and an ask its work stages, so the row normalizes only for grouping and filters. `direction` is the
 * person's side of the exchange, rendered "Asked you" or "You asked". `detail` is the one line the thread card and the
 * panel show, and `mark` its glyph state: computed here, never in a view.
 */
const QuestionRowStatus = Schema.Literals(['open', 'answered', 'skipped', 'withdrawn', 'expired', 'decided', 'built', 'landed', 'closed', 'declined'])

const RowAnswer = Schema.Struct({
  /** What the person gave: the choices, their own words, or nothing (a skip). */
  kind: Schema.Literals(['choice', 'text', 'none']),
  text: Schema.String,
  selected: Schema.Array(Schema.String),
  custom: Schema.NullOr(Schema.String),
  by: Schema.String,
  at: Schema.Int,
  /** The person's own chat reply the answer was confirmed from, when it was. */
  messageId: Schema.NullOr(Schema.String),
})

export const QuestionRow = Schema.Struct({
  /** Stable across reads: `q:<question id>` for a question, `a:<ask id>` for a work item the person asks for. */
  id: Schema.NonEmptyString,
  source: Schema.Literals(['question', 'ask']),
  direction: Schema.Literals(['asked-me', 'me-asked']),
  /** "Asked you" or "You asked": the same direction, in the words the list shows. */
  directionText: Schema.String,
  /** Who asked it: the agent's participant id for a question, the person's for an ask. */
  participant: Schema.NullOr(Schema.String),
  threadId: Schema.NullOr(Schema.String),
  /** Where it was asked, from the anchor stored at ask time: never a message scan. */
  anchor: Schema.NullOr(Schema.Struct({ messageId: Schema.String, callId: Schema.String })),
  text: Schema.String,
  /** One line for the card and the list row: the answer, or where it stands. */
  detail: Schema.String,
  /** The card's second line: the answer a settled row was given, or the state of the reader's own ask; '' for none. */
  cardDetail: Schema.String,
  /** The card's right column: the age, with who asked in front only when the card's rows have more than one asker. */
  cardValue: Schema.String,
  /** Whose the card row is, as its identity tile reads it: the asker's participant id, or who gave the latest answer. */
  cardWho: Schema.String,
  /** That participant as the reader names them (`You`, `coder`): the tile's initial and its accessible name. */
  cardWhoName: Schema.String,
  /** The card's glyph: `done` on the answer under "Latest answer", '' elsewhere (a dot only ever means new). */
  cardMark: Schema.String,
  /** When the card may dot this row: its `updatedAt`, or null on a row that shows a glyph instead (the card counts dots). */
  cardNewAt: Schema.NullOr(Schema.Int),
  /** When someone other than the viewer answered it, null for an open row or the viewer's own answer: "1 answered" counts it. */
  othersAnsweredAt: Schema.NullOr(Schema.Int),
  /** How long an open question has waited (`40m`, `2d`), else when it was answered or settled (`5m`, `Dec 7`), from the board's read. */
  age: Schema.String,
  /** The newest settled row the card draws under its "Latest answer" rule. */
  latestAnswer: Schema.Boolean,
  mark: Schema.Literals(['waiting', 'running', 'done', 'failed', 'idle']),
  status: QuestionRowStatus,
  options: Schema.Array(Schema.Struct({ label: Schema.String, description: Schema.NullOr(Schema.String) })),
  multiSelect: Schema.Boolean,
  allowCustom: Schema.Boolean,
  answer: Schema.NullOr(RowAnswer),
  /** The agent's reading of the person's own reply, waiting for their confirmation: never the answer. */
  proposal: Schema.NullOr(
    Schema.Struct({ messageId: Schema.String, selected: Schema.Array(Schema.String), custom: Schema.NullOr(Schema.String), by: Schema.String, at: Schema.Int }),
  ),
  links: Schema.Array(WorkLink),
  /** The one link a view presses beside the row: the change, commit or revset that settled it; null for none. */
  link: Schema.NullOr(WorkLink),
  askedAt: Schema.NullOr(Schema.Int),
  answeredAt: Schema.NullOr(Schema.Int),
  updatedAt: Schema.NullOr(Schema.Int),
  expiresAt: Schema.NullOr(Schema.Int),
  /** This row waits on the person now: an open question, or an ask whose close or decision is theirs. */
  needsPerson: Schema.Boolean,
  /** The answer created follow-up work (an ask, plan, phase or checklist item is linked): only then a missing work link matters. */
  followUp: Schema.Boolean,
  /** `followUp` and no change, commit, revset or change request linked yet: the one case the list flags. */
  missingWorkLink: Schema.Boolean,
  /** The ask's work file, for a row that comes from the workstream ledger. */
  path: Schema.NullOr(Schema.String),
  line: Schema.NullOr(Schema.Int),
})
export type QuestionRow = typeof QuestionRow.Type

export const QuestionBoardCounts = Schema.Struct({
  total: Schema.Int,
  needsYou: Schema.Int,
  open: Schema.Int,
  answered: Schema.Int,
  history: Schema.Int,
  landed: Schema.Int,
  withdrawn: Schema.Int,
  missingWorkLink: Schema.Int,
})
export type QuestionBoardCounts = typeof QuestionBoardCounts.Type

/**
 * The one list every surface reads: every row, open first, the thread card's short list, and the counts the card and the
 * panel group by. `questions.board` answers with its own questions and the workstream plugin appends its ask rows, so a
 * projection is the same list whether or not that plugin is loaded.
 */
export const QuestionBoard = Schema.Struct({
  /** Who read it (the person behind the caller): rows they asked or answered read "You", never their own name. */
  viewer: Schema.String,
  rows: Schema.Array(QuestionRow),
  card: Schema.Array(QuestionRow),
  counts: QuestionBoardCounts,
  /**
   * `answered` once every question on the board is answered, `''` otherwise: the card's summary reads "answered", with
   * the answered check its `settled` declares, instead of "1 answered of 1" (council round 5, codex-ask13).
   */
  settled: Schema.Literals(['answered', '']),
})
export type QuestionBoard = typeof QuestionBoard.Type

const BoardStatus = Schema.Literals(['all', 'open', 'answered', 'skipped', 'withdrawn', 'expired', 'decided', 'built', 'landed', 'closed', 'declined'])

export const questionsBoard = defineOperation({
  id: 'questions.board',
  kind: 'query',
  description:
    'Every question and work item of one thread in one list, or the caller’s own across threads: each with its direction (“Asked you” / “You asked”), status, answer, proposed reply, links to the work that resolved it, where it was asked and whether it waits on the person. The workstream plugin appends the work items the person asked for when it is loaded; without it the list is the questions alone. Read-only.',
  input: Schema.Struct({
    threadId: Schema.optionalKey(Schema.String.annotate({ description: 'One thread’s list; without it, the caller’s questions across threads.' })),
    status: Schema.optionalKey(
      BoardStatus.annotate({ description: 'One status, or `all` (default): the panel filters in its own URL, the card reads the short list.' }),
    ),
    direction: Schema.optionalKey(
      Schema.Literals(['all', 'asked-me', 'me-asked']).annotate({ description: '`asked-me` reads what the agent asked you; `me-asked` what you asked for.' }),
    ),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
  }),
  output: QuestionBoard,
  error: QuestionError,
})

export const questionOperations = [
  questionsAsk,
  questionsAnswer,
  questionsProposeAnswer,
  questionsWithdraw,
  questionsLink,
  questionsUnlink,
  questionsGet,
  questionsBatch,
  questionsList,
  questionsBoard,
] as const

/** `plugins.builtin.agent-loop.config.questions`. */
export const QuestionsOptions = Schema.Struct({
  /** Off: no question tools. Default on: asking is how an agent gets a decision instead of guessing. */
  enabled: Schema.optionalKey(Schema.Boolean),
  /** How long a question waits when the call names no timeout. Default 1800 s. */
  defaultTimeoutSeconds: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 7 * 24 * 3_600 }))),
  /** How often a waiting call looks for an answer given in another process. Default 1000 ms. */
  pollMillis: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 10, maximum: 60_000 }))),
  /** Relay a subagent's question to the top thread of its delegation chain. Default on. */
  relayToParent: Schema.optionalKey(Schema.Boolean),
  /** Let the person still answer a question that expired: the asking thread gets the answer as a message and its agent a turn. Default on. */
  lateAnswers: Schema.optionalKey(Schema.Boolean),
})
export type QuestionsOptions = typeof QuestionsOptions.Type
