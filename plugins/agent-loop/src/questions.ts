import { contribute } from '@notrecode/kernel/contribution'
import { minIdPrefix, resolveIdPrefix } from '@notrecode/kernel/id-prefix'
import { CurrentInvocation, type Participant } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { ContentHash } from '@notrecode/kernel/hash'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { type Migration, migrate, transaction } from '@notrecode/storage'
import { type MessagePart, messagesList, messagesSend, threadsArchiveHolds, threadsTree } from '@notrecode/threads/contracts'
import { Clock, Deferred, Duration, Effect, Option, Result, Schema } from 'effect'
import { agentRun } from './contracts.ts'
import { QuestionNotices } from './notification.ts'
import { askToolView, askUserQuestionTimelineCard, askUserQuestionView, questionsCard, questionsPanel, questionTimelineCard } from './ui-metadata.ts'
import { SqlClient } from 'effect/sql'
import {
  type AskAnswer,
  type AskOutcome,
  Question,
  QuestionIdInvalid,
  QuestionNotFound,
  QuestionRefused,
  questionsAnswer,
  questionsAsk,
  questionsBatch,
  questionsBoard,
  questionsGet,
  questionsLink,
  questionsList,
  questionsProposeAnswer,
  QuestionStored,
  questionsUnlink,
  questionsWithdraw,
  QuestionsOptions,
  QuestionStorageFailure,
  linkValueProblem,
  type WorkLink,
} from './question-contracts.ts'
import { questionBoardOf, questionRowOf } from './question-board.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-questions',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.andThen(
        sql`CREATE TABLE inbox_questions (
          id TEXT PRIMARY KEY,
          call_key TEXT NOT NULL,
          recipient TEXT NOT NULL,
          thread_id TEXT,
          status TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          question TEXT NOT NULL
        )`,
        sql`CREATE INDEX inbox_questions_key ON inbox_questions (call_key, created_at DESC)`,
      ).pipe(Effect.asVoid),
    ),
  },
  {
    id: '002-questions-relay',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          // The top thread of the asking thread's delegation chain, where the question is relayed; null for earlier rows.
          sql`ALTER TABLE inbox_questions ADD COLUMN relay_thread_id TEXT`,
        ]),
      ),
    ),
  },
  {
    id: '003-questions-anchor',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          // Where each question was asked: the tool-call message of a thread. Written once at ask time, so a card or a
          // read by call never scans a thread's messages again (the 200-message scan byCall falls back to old rows only).
          sql`CREATE TABLE inbox_question_anchors (
            question_id TEXT NOT NULL,
            thread_id TEXT NOT NULL,
            call_id TEXT NOT NULL,
            message_id TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            PRIMARY KEY (question_id, thread_id, call_id)
          )`,
          sql`CREATE INDEX inbox_question_anchors_call ON inbox_question_anchors (thread_id, call_id)`,
          // The person's own reply an answer was confirmed from; one reply answers one question (the unique index).
          sql`ALTER TABLE inbox_questions ADD COLUMN answered_from_message_id TEXT`,
          sql`CREATE UNIQUE INDEX inbox_questions_from_message ON inbox_questions (answered_from_message_id)
            WHERE answered_from_message_id IS NOT NULL`,
        ]),
      ),
    ),
  },
  {
    id: '004-questions-batch',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.asVoid(
        Effect.all([
          // A batched ask stores one row per question, grouped under the first question's id (`batch_id`) and ordered
          // by `batch_index`: the timeline card reads the whole form by call id through this group.
          sql`ALTER TABLE inbox_questions ADD COLUMN batch_id TEXT`,
          sql`ALTER TABLE inbox_questions ADD COLUMN batch_index INTEGER NOT NULL DEFAULT 0`,
          sql`UPDATE inbox_questions SET batch_id = id WHERE batch_id IS NULL`,
          sql`CREATE INDEX inbox_questions_batch ON inbox_questions (batch_id, batch_index)`,
        ]),
      ),
    ),
  },
]

const QuestionJson = Schema.fromJsonString(Question)
/** The column rows these queries read, decoded once: a schema built in a function body compiles on every call. */
const QuestionIdRows = Schema.Array(Schema.Struct({ id: Schema.String }))
const AnchorRows = Schema.Array(Schema.Struct({ question_id: Schema.String }))
const AnchorPlaceRows = Schema.Array(Schema.Struct({ question_id: Schema.String, message_id: Schema.String, call_id: Schema.String }))
const AnchorTotalRows = Schema.Array(Schema.Struct({ total: Schema.Number }))
const decodeQuestion = Schema.decodeUnknownEffect(QuestionJson)
const encodeQuestion = Schema.encodeEffect(QuestionJson)
const AskedQuestionText = Schema.Struct({ question: Schema.String })
/** The input a `questions.ask` tool call was posted with: the batch shape, or the one-question shape older rows hold. */
const AskedInput = Schema.Union([
  Schema.Struct({
    questions: Schema.Array(AskedQuestionText),
    questionIds: Schema.optionalKey(Schema.Array(Schema.String)),
    questionId: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({ question: Schema.String, questionId: Schema.optionalKey(Schema.String) }),
])
type AskedInput = typeof AskedInput.Type
const decodeAskedInput = Schema.decodeUnknownOption(AskedInput)
const askedTexts = (input: AskedInput): ReadonlyArray<{ readonly question: string }> =>
  'questions' in input ? input.questions : [{ question: input.question }]
const askedBatchId = (input: AskedInput): string | undefined => ('questions' in input ? (input.questionIds?.[0] ?? input.questionId) : input.questionId)
const BatchRows = Schema.Array(Schema.Struct({ total: Schema.Number }))
/** `threads.access` answers the caller's rights on a thread; answering a question needs the `read` one. */
const ThreadRead = Schema.decodeUnknownOption(Schema.Struct({ rights: Schema.Array(Schema.String) }))
/** A kernel call by id answers its errors as `unknown`: the tag is parsed once, never cast to a domain type. */
const WireFailure = Schema.decodeUnknownOption(Schema.Struct({ _tag: Schema.String }))
/** The agent loop stamps each step's messages with its run (`agent.step`); the call's run is the asking call's correlation. */
const decodeStepStamp = Schema.decodeUnknownOption(Schema.Struct({ runId: Schema.String }))

const fnv1a = (text: string) => ContentHash.of(text).toString(16)

/**
 * The same tool call asked again (a turn resumed after a restart re-runs its unfinished call) finds its question by this
 * key instead of asking twice: the call's run, its thread and the question text.
 */
const callKey = (input: { readonly runId: string; readonly threadId: string | null; readonly questions: ReadonlyArray<{ readonly question: string }> }) =>
  `${input.runId}:${input.threadId ?? '-'}:${fnv1a(JSON.stringify(input.questions.map(question => question.question.trim())))}`
/** The key older single-question rows were stored under, so a resumed call still finds its question after the change. */
const legacyCallKey = (input: { readonly runId: string; readonly threadId: string | null; readonly question: string }) =>
  `${input.runId}:${input.threadId ?? '-'}:${fnv1a(input.question.trim())}`

const humanBehind = (participant: Participant): string =>
  participant.kind === 'human' ? participant.id : participant.onBehalfOf === undefined ? 'local' : humanBehind(participant.onBehalfOf)

/** Wakes a waiting `questions.ask` in this process at once; another process's answer is found by the poll. */
const waiters = new WeakMap<SqlClient.SqlClient, Map<string, Deferred.Deferred<void>>>()

const exposures = exposeTools({
  name: 'questions',
  entries: [
    {
      _tag: 'Tool',
      operation: questionsAsk.id,
      cli: { flags: { threadId: 'thread' } },
      render: {
        _tag: 'Text',
        lines: [
          '{status}[[: {selected|join:, }]][[ “{custom}”]]',
          { each: 'answers', lines: ['  {question|firstLine|head:80}: {status}[[ → {selected|join:, }]][[ “{custom}”]]'] },
          '{note}',
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: questionsAnswer.id,
      cli: { positional: ['id'] },
      render: { _tag: 'Text', lines: ['{status}: {question|firstLine|head:80}[[ → {answer.selected|join:, }]][[ “{answer.custom}”]]'] },
    },
    {
      _tag: 'Tool',
      operation: questionsProposeAnswer.id,
      cli: { positional: ['id'], flags: { messageId: 'message' } },
      render: { _tag: 'Text', lines: ['{status}: {question|firstLine|head:80}', 'a reply is proposed: answer it to confirm'] },
    },
    {
      _tag: 'Tool',
      operation: questionsWithdraw.id,
      cli: { positional: ['id'] },
      render: { _tag: 'Text', lines: ['{status}: {question|firstLine|head:80}'] },
    },
    {
      _tag: 'Tool',
      operation: questionsLink.id,
      cli: { positional: ['id'], flags: { kind: 'kind', value: 'value', label: 'label' } },
      render: { _tag: 'Text', lines: ['{status}: {question|firstLine|head:80}', { each: 'links', lines: ['  linked {kind}: {value}'] }] },
    },
    {
      _tag: 'Tool',
      operation: questionsUnlink.id,
      cli: { positional: ['id'], flags: { kind: 'kind', value: 'value' } },
      render: { _tag: 'Text', lines: ['{status}: {question|firstLine|head:80}', { each: 'links', lines: ['  linked {kind}: {value}'] }] },
    },
    {
      _tag: 'Tool',
      operation: questionsList.id,
      cli: { flags: { threadId: 'thread' } },
      render: {
        _tag: 'Text',
        lines: [
          {
            each: '',
            lines: ['{id|head:8}\t{status}\t{question|firstLine|head:80}', { each: 'options', lines: ['    - {label}[[: {description}]]'] }],
            empty: 'no open questions.',
          },
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: questionsBoard.id,
      cli: { flags: { threadId: 'thread', status: 'status', direction: 'direction', limit: 'limit' } },
      render: {
        _tag: 'Text',
        lines: [
          {
            each: 'rows',
            lines: ['{directionText|lower}	{status}	{text|firstLine|head:80}[[ · {detail}]][[ · {link.kind} {link.value}]]'],
            empty: 'nothing asked in this thread, and nothing waiting for you.',
          },
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: questionsGet.id,
      cli: { positional: ['id'], flags: { threadId: 'thread' } },
      render: { _tag: 'Text', lines: ['{status} · asked by {askedBy}', '{question}', { each: 'options', lines: ['  - {label}[[: {description}]]'] }] },
    },
    {
      _tag: 'Tool',
      operation: questionsBatch.id,
      cli: { flags: { threadId: 'thread', callId: 'call' } },
      render: {
        _tag: 'Text',
        lines: [
          {
            each: '',
            lines: ['{status}\t{question|firstLine|head:80}', { each: 'options', lines: ['    - {label}[[: {description}]]'] }],
            empty: 'this call asked no question.',
          },
        ],
      },
    },
  ],
})

/**
 * Questions with choices that wait for the user's answer, stored in SQLite and shown as an inbox row (when the inbox is
 * loaded), a timeline card under the `questions.ask` tool row (`src/ui/question-card.ts`, when the web shell is loaded),
 * `notre questions …` and MCP tools. Part of the agent loop (`questions` in its config). Needs the `SqlClient`.
 */
export const questionContributions = Effect.fn('question contributions')(function* (options: QuestionsOptions = {}) {
  const settings = yield* Schema.decodeUnknownEffect(QuestionsOptions)(options)
  const sql = yield* SqlClient.SqlClient
  yield* migrate({ plugin: 'agent-loop-questions', migrations })
  const defaultTimeout = settings.defaultTimeoutSeconds ?? 1_800
  const poll = Duration.millis(settings.pollMillis ?? 1_000)
  const pending = waiters.get(sql) ?? new Map<string, Deferred.Deferred<void>>()
  waiters.set(sql, pending)

  const storageFailure = (cause: { readonly message: string }) =>
    new QuestionStorageFailure({
      message: `questions could not be read or written: ${cause.message}`,
      hint: 'Check that the SQLite database file is writable and not locked by another process, then retry.',
    })
  const rows = (query: Effect.Effect<ReadonlyArray<{ readonly question: string }>, { readonly message: string }>) =>
    query.pipe(
      Effect.flatMap(found => Effect.forEach(found, row => decodeQuestion(row.question))),
      Effect.mapError(storageFailure),
    )
  const byId = (id: string) =>
    Effect.map(rows(sql<{ readonly question: string }>`SELECT question FROM inbox_questions WHERE id = ${id}`), found => Option.fromUndefinedOr(found[0]))
  /** The question ids starting with `prefix`, newest first: what a copied question id is resolved against. */
  const matching = (prefix: string) =>
    sql<{ readonly id: string }>`SELECT id FROM inbox_questions WHERE id >= ${prefix} AND id < ${`${prefix}\uffff`}
        ORDER BY created_at DESC, rowid DESC LIMIT 10`.pipe(
      Effect.flatMap(found => Schema.decodeUnknownEffect(QuestionIdRows)(found)),
      Effect.map(found => found.map(row => row.id)),
      Effect.mapError(storageFailure),
    )
  /** Every row of one ask call (one row for a single question), in the order the call asked them. */
  const byKey = (key: string) =>
    Effect.map(
      rows(sql<{ readonly question: string }>`SELECT question FROM inbox_questions WHERE call_key = ${key} ORDER BY created_at ASC, rowid ASC`),
      found => found.toSorted((left, right) => (left.batch?.index ?? 0) - (right.batch?.index ?? 0)),
    )
  const batchIdOf = (question: Question) => question.batch?.id ?? question.id
  /** The rows of one call key, falling back to the legacy single-question key for rows stored before the batch shape. */
  const questionsForKey = (input: {
    readonly runId: string
    readonly threadId: string | null
    readonly questions: ReadonlyArray<{ readonly question: string }>
  }) =>
    Effect.gen(function* () {
      const found = yield* byKey(callKey(input))
      if (found.length > 0 || input.questions.length !== 1) return found
      const first = input.questions[0]
      return first === undefined ? found : yield* byKey(legacyCallKey({ runId: input.runId, threadId: input.threadId, question: first.question }))
    })
  /** The rows of one batch in ask order; a single question is its own batch of one. */
  const siblingsOf = (question: Question) =>
    question.batch === undefined
      ? Effect.succeed<ReadonlyArray<Question>>([question])
      : rows(
          sql<{ readonly question: string }>`SELECT question FROM inbox_questions WHERE batch_id = ${question.batch.id}
              ORDER BY batch_index ASC, rowid ASC`,
        ).pipe(Effect.map(found => (found.length === 0 ? [question] : found)))
  const openInBatch = (batchId: string) =>
    sql<{ readonly total: number }>`SELECT COUNT(*) AS total FROM inbox_questions WHERE batch_id = ${batchId} AND status = 'open'`.pipe(
      Effect.flatMap(found => Schema.decodeUnknownEffect(BatchRows)(found)),
      Effect.map(found => found[0]?.total ?? 0),
      Effect.mapError(storageFailure),
    )
  const insert = (question: Question, key: string) =>
    Effect.flatMap(
      encodeQuestion(question),
      json =>
        sql`INSERT INTO inbox_questions (id, call_key, recipient, thread_id, relay_thread_id, status, created_at, question, batch_id, batch_index)
              VALUES (${question.id}, ${key}, ${question.recipient}, ${question.threadId}, ${question.relayThreadId ?? null}, ${question.status}, ${question.createdAt}, ${json}, ${batchIdOf(question)}, ${question.batch?.index ?? 0})`,
    ).pipe(Effect.asVoid, Effect.mapError(storageFailure))
  /**
   * Moves a question on from `from` (open, or expired for a late answer); false when another answer (or the expiry) got
   * there first. Whoever settles it closes its inbox row, so a Skip, a withdrawal or an answer whose asking call already
   * stopped leaves no open notice behind.
   */
  const settle = (question: Question, from: 'open' | 'expired' = 'open', fromMessageId?: string) =>
    Effect.flatMap(
      encodeQuestion(question),
      json =>
        sql<{ readonly id: string }>`UPDATE inbox_questions SET status = ${question.status}, question = ${json},
              answered_from_message_id = ${fromMessageId ?? null}
            WHERE id = ${question.id} AND status = ${from} RETURNING id`,
    ).pipe(
      Effect.map(updated => updated.length > 0),
      Effect.mapError(storageFailure),
      // The inbox row closes once the whole batch settled: a batch of three stays open until its last question is answered.
      Effect.tap(settled =>
        settled
          ? openInBatch(batchIdOf(question)).pipe(
              Effect.flatMap(open => (open === 0 ? closeNotice(question) : Effect.void)),
              Effect.catchCause(() => Effect.void),
            )
          : Effect.void,
      ),
    )
  /** Rewrites the record in place whatever its status (an appended link): false when the row is gone. */
  const save = (question: Question) =>
    Effect.flatMap(
      encodeQuestion(question),
      json => sql<{ readonly id: string }>`UPDATE inbox_questions SET question = ${json} WHERE id = ${question.id} RETURNING id`,
    ).pipe(
      Effect.map(updated => updated.length > 0),
      Effect.mapError(storageFailure),
    )
  /** Rewrites an open question in place without changing its status (a proposal): false when it settled meanwhile. */
  const saveOpen = (question: Question) =>
    Effect.flatMap(
      encodeQuestion(question),
      json =>
        sql<{ readonly id: string }>`UPDATE inbox_questions SET question = ${json}
            WHERE id = ${question.id} AND status = 'open' RETURNING id`,
    ).pipe(
      Effect.map(updated => updated.length > 0),
      Effect.mapError(storageFailure),
    )
  /** Every question anchored to one `threadId` + `callId`, in the order they were anchored at ask time. */
  const anchorsOfCall = (threadId: string, callId: string) =>
    sql<{ readonly question_id: string }>`SELECT question_id FROM inbox_question_anchors
          WHERE thread_id = ${threadId} AND call_id = ${callId} ORDER BY created_at ASC, rowid ASC`.pipe(
      Effect.flatMap(found => Schema.decodeUnknownEffect(AnchorRows)(found)),
      Effect.map(found => found.map(row => row.question_id)),
      Effect.mapError(storageFailure),
    )
  /** The first question a `threadId` + `callId` pair names, from the anchor stored at ask time: no message is read. */
  const anchorOfCall = (threadId: string, callId: string) => Effect.map(anchorsOfCall(threadId, callId), found => Option.fromUndefinedOr(found[0]))
  /** Where each question of one thread was asked: one query for the list, never a message scan per row. */
  const anchorsOfThread = (threadId: string) =>
    sql<{ readonly question_id: string; readonly message_id: string; readonly call_id: string }>`SELECT question_id, message_id, call_id
          FROM inbox_question_anchors WHERE thread_id = ${threadId}`.pipe(
      Effect.flatMap(found => Schema.decodeUnknownEffect(AnchorPlaceRows)(found)),
      Effect.map(found => new Map(found.map(row => [row.question_id, { messageId: row.message_id, callId: row.call_id }]))),
      Effect.mapError(storageFailure),
    )
  const anchorCount = (questionId: string) =>
    sql<{ readonly total: number }>`SELECT COUNT(*) AS total FROM inbox_question_anchors WHERE question_id = ${questionId}`.pipe(
      Effect.flatMap(found => Schema.decodeUnknownEffect(AnchorTotalRows)(found)),
      Effect.map(found => found[0]?.total ?? 0),
      Effect.mapError(storageFailure),
    )
  const saveAnchor = (questionId: string, threadId: string, callId: string, messageId: string) =>
    Effect.flatMap(
      Clock.currentTimeMillis,
      at =>
        sql`INSERT OR IGNORE INTO inbox_question_anchors (question_id, thread_id, call_id, message_id, created_at)
            VALUES (${questionId}, ${threadId}, ${callId}, ${messageId}, ${at})`,
    ).pipe(Effect.asVoid, Effect.mapError(storageFailure))

  const notFound = (what: string) => new QuestionNotFound({ message: `no question ${what}`, hint: 'List open questions with `notre questions list`.' })

  /** The question a copied id names: the full id, or any unique prefix of at least `minIdPrefix` characters. */
  const resolveId = (raw: string) =>
    Effect.gen(function* () {
      const resolution = yield* resolveIdPrefix({ raw, candidates: matching })
      if (resolution._tag === 'TooShort')
        return yield* new QuestionIdInvalid({
          id: resolution.prefix,
          reason: 'too-short',
          matches: [],
          message: `question id ${resolution.prefix} is too short to name one question`,
          hint: `Pass at least the first ${minIdPrefix} characters \`notre questions list\` prints, or the full id.`,
        })
      if (resolution._tag === 'Ambiguous')
        return yield* new QuestionIdInvalid({
          id: resolution.prefix,
          reason: 'ambiguous',
          matches: resolution.candidates,
          message: `question id ${resolution.prefix} matches ${resolution.candidates.length} questions`,
          hint: `Pass a longer prefix or the full id: ${resolution.candidates.join(', ')}.`,
        })
      if (resolution._tag === 'None') return yield* notFound(resolution.prefix)

      return resolution.id
    })

  const answerOf = (question: Question): AskAnswer => ({
    questionId: question.id,
    question: question.question,
    ...(question.header === undefined ? {} : { header: question.header }),
    status: question.status,
    selected: question.answer?.selected ?? [],
    custom: question.answer?.custom ?? null,
  })

  const outcomeOf = (questions: ReadonlyArray<Question>): AskOutcome => {
    const first = questions[0]
    if (first === undefined) return { questionId: '', status: 'withdrawn', selected: [], custom: null, answers: [], note: 'The question was withdrawn.' }
    const answers = questions.map(answerOf)
    const head = answers[0]!
    if (questions.length === 1) {
      const selected = head.selected
      const custom = head.custom
      const notes = {
        answered: `The user answered${selected.length === 0 ? '' : `: ${selected.join(', ')}`}${custom === null ? '' : ` (“${custom}”)`}.`,
        skipped: 'The user skipped the question: continue without it and do not ask it again.',
        withdrawn: 'The question was withdrawn: its answer is no longer needed, so continue without it.',
        expired: 'No answer before the question expired: continue with what the answer does not block, and say what still needs the user’s decision.',
        open: 'Still waiting for the answer.',
      } satisfies Record<Question['status'], string>
      return { questionId: head.questionId, status: head.status, selected, custom, answers, note: notes[first.status] }
    }
    const status = questions.every(question => question.status === 'skipped')
      ? 'skipped'
      : questions.every(question => question.status === 'expired')
        ? 'expired'
        : questions.every(question => question.status === 'withdrawn')
          ? 'withdrawn'
          : questions.some(question => question.status === 'answered')
            ? 'answered'
            : questions.some(question => question.status === 'open')
              ? 'open'
              : first.status
    const said = (answer: AskAnswer) => {
      const line = answer.question.split('\n')[0] ?? ''
      if (answer.status === 'answered') {
        const chosen = [...answer.selected, ...(answer.custom === null ? [] : [`“${answer.custom}”`])].join(', ')
        return `${line} → ${chosen}`
      }
      if (answer.status === 'skipped') return `${line} → skipped`
      if (answer.status === 'withdrawn') return `${line} → withdrawn`
      if (answer.status === 'expired') return `${line} → expired without an answer`
      return `${line} → still waiting`
    }
    const answered = questions.filter(question => question.status === 'answered').length
    const note =
      status === 'skipped'
        ? 'The user skipped the questions: continue without them and do not ask again.'
        : status === 'expired'
          ? 'No answer before the questions expired: continue with what the answer does not block, and say what still needs the user’s decision.'
          : status === 'withdrawn'
            ? 'The questions were withdrawn: their answers are no longer needed, so continue without them.'
            : `The user answered ${answered} of ${questions.length} questions: ${answers.map(said).join('; ')}. Continue with what was answered and do not ask the skipped ones again.`
    return { questionId: head.questionId, status, selected: head.selected, custom: head.custom, answers, note }
  }

  const wait = (questions: ReadonlyArray<Question>): Effect.Effect<AskOutcome, QuestionStorageFailure, Kernel> =>
    Effect.gen(function* () {
      const ids = questions.map(question => question.id)
      let current = questions
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each wake re-reads the rows the previous one changed
      while (true) {
        const open = current.filter(question => question.status === 'open')
        if (open.length === 0) break
        const now = yield* Clock.currentTimeMillis
        let nextExpiry = Number.POSITIVE_INFINITY
        for (const question of open) {
          if (now >= question.expiresAt) yield* settle({ ...question, status: 'expired' })
          else nextExpiry = Math.min(nextExpiry, question.expiresAt)
        }
        const wake = yield* Deferred.make<void>()
        for (const id of ids) pending.set(id, wake)
        current = yield* Effect.forEach(current, question => Effect.map(byId(question.id), found => Option.getOrElse(found, () => question)))
        if (!current.some(question => question.status === 'open')) break
        const waitFor = Number.isFinite(nextExpiry) ? Duration.min(poll, Duration.millis(Math.max(0, nextExpiry - now))) : poll
        yield* Effect.raceFirst(Deferred.await(wake), Effect.sleep(waitFor))
      }
      return outcomeOf(current)
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          for (const id of questions.map(question => question.id)) pending.delete(id)
        }),
      ),
    )

  const relayCallId = (id: string) => `question:${id}`
  const callIdOf = (part: MessagePart) => (part._tag === 'ToolCall' || part._tag === 'ToolResult' ? part.callId : undefined)

  /**
   * The top thread of a thread's delegation chain: walk `threads.tree` parent edges while they are `delegation` links.
   * Null for a top-level thread, for a chain that never leaves `threadId`, and when the threads plugin is not loaded.
   */
  const delegationRoot = (threadId: string) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const tree = yield* kernel.invoke(threadsTree, { threadId }).pipe(Effect.orElseSucceed(() => null))

      if (tree === null) return null
      const parents = new Map(tree.nodes.map(node => [node.thread.id, node.parent]))
      let current = threadId
      for (let hop = 0; hop < 64; hop++) {
        const parent = parents.get(current)
        if (parent === undefined || parent === null || parent.kind !== 'delegation') break
        current = parent.threadId
      }
      return current === threadId ? null : current
    })

  /** Posts a relayed part in the parent thread once: a resumed turn re-runs the ask and must not duplicate the row. */
  const postRelay = (questions: ReadonlyArray<Question>, part: MessagePart, anchorKey: string) =>
    Effect.gen(function* () {
      const first = questions[0]
      const thread = first?.relayThreadId
      if (first === undefined || thread === undefined) return
      if ((yield* anchorsOfCall(thread, anchorKey)).length > 0) return
      const kernel = yield* Kernel
      // A question asked before anchors were stored may have relayed already: read its thread once, then remember it.
      if ((yield* anchorCount(first.id)) === 0) {
        const page = yield* kernel.invoke(messagesList, { thread, order: 'desc', limit: 200 }).pipe(Effect.orElseSucceed(() => ({ messages: [], next: null })))
        const callId = callIdOf(part)
        const posted = page.messages.find(message => message.parts.some(each => each._tag === part._tag && callIdOf(each) === callId))
        if (posted !== undefined) {
          yield* Effect.forEach(questions, question => saveAnchor(question.id, thread, anchorKey, posted.id), { discard: true })
          return
        }
      }
      const sent = yield* kernel.invoke(messagesSend, { thread, parts: [part] })
      yield* Effect.forEach(questions, question => saveAnchor(question.id, thread, anchorKey, sent.id), { discard: true })
    }).pipe(
      Effect.catchCause(cause =>
        Effect.logWarning(`question relay to ${questions[0]?.relayThreadId ?? 'its parent'} failed; the question still waits in its own thread`, cause),
      ),
    )

  const closeRelay = (questions: ReadonlyArray<Question>, outcome: AskOutcome) => {
    const first = questions[0]
    return first === undefined || first.relayThreadId === undefined
      ? Effect.void
      : postRelay(questions, { _tag: 'ToolResult', callId: relayCallId(first.id), output: { ...outcome }, isError: false }, `${relayCallId(first.id)}:result`)
  }

  const notify = (questions: ReadonlyArray<Question>) =>
    Effect.gen(function* () {
      const first = questions[0]
      if (first === undefined) return
      const kernel = yield* Kernel
      const thread = first.relayThreadId ?? first.threadId
      const single = questions.length === 1
      const lines = questions.flatMap(question => [
        ...(single || question.header === undefined ? [] : [`${question.header}:`]),
        question.question,
        ...question.options.map(option => `- ${option.label}${option.description === undefined ? '' : `: ${option.description}`}`),
      ])
      yield* QuestionNotices.publish({
        participant: first.recipient,
        questionId: batchIdOf(first),
        // A batch is answered as one form in the timeline card: one-press inbox chips would only answer its first row.
        choices: single ? first.options.map(option => option.label) : [],
        // The question is the row's title (Linear's and GitHub's inbox lead with the thing itself, not its type).
        title: first.question.split('\n')[0] ?? '',
        body: [
          ...lines,
          ...(first.relayThreadId === undefined ? [] : [`Asked by a subagent in thread ${first.threadId}.`]),
          // Backticked: a surface that draws the row's own answers drops the terminal's line (`inbox/src/ui/notifications.ts`).
          single
            ? `Answer in the thread, or: \`notre questions answer ${first.id} --selected '["…"]'\``
            : `Answer the questions in the thread, or list them: \`notre questions list${first.threadId === null ? '' : ` --thread ${first.threadId}`}\``,
        ].join('\n'),
        thread,
      }).pipe(Effect.provideService(Kernel, kernel))
    }).pipe(Effect.catchCause(cause => Effect.logDebug(`question ${questions[0]?.id ?? '?'}: no inbox row (the inbox plugin is not loaded)`, cause)))

  /** The question settled: its inbox row closes, wherever it was answered. */
  const closeNotice = (question: Question) =>
    Effect.asVoid(
      QuestionNotices.resolve({
        participant: question.recipient,
        questionId: batchIdOf(question),
        thread: question.relayThreadId ?? question.threadId,
      }),
    )

  /**
   * Where the asking thread's tool call for this question is, recorded while its page is still recent: a card, a
   * relay retry or `questions.get` then reads one indexed row instead of a thread's last 200 messages. Best effort:
   * a question whose call page already rolled over keeps the old `byCall` path.
   */
  const anchorAsk = (questions: ReadonlyArray<Question>, asked: ReadonlyArray<{ readonly question: string }>): Effect.Effect<boolean, never, Kernel> =>
    Effect.gen(function* () {
      const first = questions[0]
      const threadId = first?.threadId
      if (first === undefined || threadId === null || threadId === undefined) return false
      const kernel = yield* Kernel
      const page = yield* kernel
        .invoke(messagesList, { thread: threadId, order: 'desc', limit: 50 })
        .pipe(Effect.orElseSucceed(() => ({ messages: [], next: null })))
      for (const message of page.messages)
        for (const part of message.parts) {
          if (part._tag !== 'ToolCall' || (part.tool !== questionsAsk.id && part.tool !== 'AskUserQuestion')) continue
          const input = decodeAskedInput(part.input)
          const rawFirst = Option.match(input, { onNone: () => '', onSome: value => askedTexts(value)[0]?.question ?? '' })
          const storedFirst = asked[0]?.question ?? ''
          if (rawFirst !== storedFirst && !storedFirst.endsWith(` asks: ${rawFirst}`)) continue
          if ((yield* anchorsOfCall(threadId, part.callId)).length > 0) continue
          yield* Effect.forEach(questions, question => saveAnchor(question.id, threadId, part.callId, message.id), { discard: true })
          return true
        }
      return false
    }).pipe(Effect.catchCause(cause => Effect.logDebug(`question ${questions[0]?.id ?? '?'}: its tool call was not anchored`, cause).pipe(Effect.as(false))))

  const relayOptions = (options: ReadonlyArray<Question['options'][number]>) =>
    options.map(option => (option.description === undefined ? { label: option.label } : { label: option.label, description: option.description }))

  const relayPart = (questions: ReadonlyArray<Question>, threadId: string | null): MessagePart => {
    const first = questions[0]!
    if (questions.length === 1)
      return {
        _tag: 'ToolCall',
        callId: relayCallId(first.id),
        tool: questionsAsk.id,
        input: {
          question: first.question,
          options: relayOptions(first.options),
          multiSelect: first.multiSelect,
          ...(first.allowCustom === false ? { allowCustom: false } : {}),
          ...(first.header === undefined ? {} : { header: first.header }),
          questionId: first.id,
          askedIn: threadId,
        },
      }
    return {
      _tag: 'ToolCall',
      callId: relayCallId(first.id),
      tool: questionsAsk.id,
      input: {
        questions: questions.map(question => ({
          question: question.question,
          ...(question.header === undefined ? {} : { header: question.header }),
          options: relayOptions(question.options),
          multiSelect: question.multiSelect,
          ...(question.allowCustom === false ? { allowCustom: false } : {}),
          ...(question.preview === null ? {} : { preview: question.preview }),
        })),
        questionIds: questions.map(question => question.id),
        askedIn: threadId,
      },
    }
  }

  /**
   * The tool-call row of a question a CLI harness asked through its own channel (Claude Code's AskUserQuestion, Codex's
   * request_user_input): the native loop already posted its own tool call, so the timeline card renders the same row and
   * inline form on every harness. Posted after the rows exist, so the card never reads before the question is stored.
   */
  const postAskRow = (questions: ReadonlyArray<Question>, threadId: string) =>
    Effect.gen(function* () {
      const first = questions[0]
      if (first === undefined) return false
      const kernel = yield* Kernel
      const callId = relayCallId(first.id)
      const input = {
        questions: questions.map(question => ({
          question: question.question,
          ...(question.header === undefined ? {} : { header: question.header }),
          options: relayOptions(question.options),
          multiSelect: question.multiSelect,
          ...(question.allowCustom === false ? { allowCustom: false } : {}),
          ...(question.preview === null ? {} : { preview: question.preview }),
        })),
        questionIds: questions.map(question => question.id),
      }
      const sent = yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'ToolCall', callId, tool: questionsAsk.id, input }] })
      yield* Effect.forEach(questions, question => saveAnchor(question.id, threadId, callId, sent.id), { discard: true })
      return true
    }).pipe(
      Effect.catchCause(cause =>
        Effect.logDebug(`question ${questions[0]?.id ?? '?'}: no timeline row (the threads plugin did not take the message)`, cause).pipe(Effect.as(false)),
      ),
    )

  /** Closes the tool-call row `postAskRow` wrote once its call settled. */
  const postAskResult = (questions: ReadonlyArray<Question>, outcome: AskOutcome) =>
    Effect.gen(function* () {
      const first = questions[0]
      if (first === undefined || first.threadId === null) return
      const kernel = yield* Kernel
      yield* kernel.invoke(messagesSend, {
        thread: first.threadId,
        parts: [{ _tag: 'ToolResult', callId: relayCallId(first.id), output: { ...outcome }, isError: false }],
      })
    }).pipe(Effect.catchCause(cause => Effect.logDebug(`question ${questions[0]?.id ?? '?'}: its timeline row did not close`, cause)))

  const ask = (input: typeof questionsAsk.input.Type) =>
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      const threadId = input.threadId ?? invocation.scope.thread ?? null
      const key = callKey({ runId: invocation.correlationId, threadId, questions: input.questions })
      const known = yield* questionsForKey({ runId: invocation.correlationId, threadId, questions: input.questions })
      if (known.length > 0) {
        for (const question of known) yield* (yield* QuestionStored)(question)
        const outcome = yield* wait(known)
        yield* closeRelay(known, outcome)
        return outcome
      }
      const relay = settings.relayToParent === false || threadId === null ? null : yield* delegationRoot(threadId)
      const now = yield* Clock.currentTimeMillis
      const batchId = WallClock.randomId()
      const questions: ReadonlyArray<Question> = input.questions.map((asked, index) => ({
        id: index === 0 ? batchId : WallClock.randomId(),
        askedBy: invocation.participant.id,
        recipient: humanBehind(invocation.participant),
        threadId,
        ...(relay === null ? {} : { relayThreadId: relay }),
        question: asked.question,
        ...(asked.header === undefined ? {} : { header: asked.header }),
        options: asked.options ?? [],
        multiSelect: asked.multiSelect ?? false,
        allowCustom: asked.allowCustom ?? true,
        preview: asked.preview ?? null,
        ...(input.questions.length > 1 ? { batch: { id: batchId, index, total: input.questions.length } } : {}),
        status: 'open',
        answer: null,
        links: [],
        createdAt: now,
        expiresAt: now + (input.timeoutSeconds ?? defaultTimeout) * 1_000,
      }))
      yield* transaction(Effect.forEach(questions, question => insert(question, key), { discard: true })).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.mapError(storageFailure),
      )
      for (const question of questions) yield* (yield* QuestionStored)(question)
      const anchored = yield* anchorAsk(questions, input.questions)
      if (relay !== null) yield* postRelay(questions, relayPart(questions, threadId), relayCallId(batchId))
      const postedRow = relay === null && !anchored && threadId !== null ? yield* postAskRow(questions, threadId) : false
      yield* notify(questions)
      const outcome = yield* wait(questions).pipe(
        Effect.onInterrupt(() =>
          postedRow
            ? postAskResult(questions, {
                questionId: batchId,
                status: 'withdrawn',
                selected: [],
                custom: null,
                answers: questions.map(question => ({
                  questionId: question.id,
                  question: question.question,
                  ...(question.header === undefined ? {} : { header: question.header }),
                  status: 'withdrawn' as const,
                  selected: [],
                  custom: null,
                })),
                note: 'The question was withdrawn: its answer is no longer needed, so continue without it.',
              })
            : Effect.void,
        ),
      )
      yield* closeRelay(questions, outcome)
      if (postedRow) yield* postAskResult(questions, outcome)

      return outcome
    }).pipe(Effect.withSpan('question ask', { attributes: { questions: input.questions.length } }))

  /**
   * The asking call already returned `expired`, so a late answer reaches the agent as a message in the asking thread,
   * then a turn to read it. A thread that is gone or archived keeps the answer on the question row only.
   */
  const deliverLate = (question: Question) =>
    Effect.gen(function* () {
      if (question.threadId === null) return
      const kernel = yield* Kernel
      const selected = question.answer?.selected ?? []
      const custom = question.answer?.custom ?? null
      const said = [...selected, ...(custom === null ? [] : [`“${custom}”`])].join(', ') || 'skipped it'
      yield* kernel.invoke(messagesSend, {
        thread: question.threadId,
        parts: [
          {
            _tag: 'Text',
            text: `[late answer] Question ${question.id} (“${question.question.split('\n')[0] ?? ''}”) expired before the user answered: ${said}.`,
          },
        ],
      })
      yield* kernel
        .invoke(agentRun, { threadId: question.threadId })
        .pipe(Effect.catchCause(cause => Effect.logDebug(`question ${question.id}: the late answer is posted; no agent turn started`, cause)))
    }).pipe(Effect.catchCause(cause => Effect.logWarning(`question ${question.id}: the late answer is stored, but the asking thread was not told`, cause)))

  /** A question still waiting on its person is unfinished work: auto-archive would hide it. */
  const pendingHold = contribute(threadsArchiveHolds).finalize({
    name: 'questions-pending',
    map: (output, input) =>
      rows(
        sql<{ readonly question: string }>`SELECT question FROM inbox_questions WHERE status = 'open'
            AND (thread_id = ${input.thread} OR relay_thread_id = ${input.thread}) ORDER BY created_at DESC LIMIT 1`,
      ).pipe(
        Effect.map(found => {
          const question = found[0]
          if (question === undefined) return output
          return {
            holds: [
              ...output.holds,
              {
                by: 'questions',
                reason: `question ${question.id.slice(0, 8)} waits for an answer: ${question.question.slice(0, 300)}`,
                hint: `Answer or skip it: notre questions answer ${question.id.slice(0, 8)}.`,
              },
            ],
          }
        }),
        Effect.catchTag('QuestionStorageFailure', error =>
          Effect.succeed({ holds: [...output.holds, { by: 'questions', reason: error.message.slice(0, 500), hint: error.hint }] }),
        ),
      ),
  })

  /**
   * A question is a person's decision, and only the person who can read the thread it waits in takes it: the members
   * plugin's `threads.access` is the read, asked as the caller itself, the same decision every other guarded call goes
   * through. Without it, any `@ui` holder (a device, a peer, an agent wearing a person's kind) would answer another
   * member's question by id alone. A question asked in no thread names no thread to read, and an installation without
   * the members plugin has no membership to decide on.
   */
  const readable = (question: Question) =>
    Effect.gen(function* () {
      if (question.threadId === null) return
      const kernel = yield* Kernel
      const loaded = yield* kernel.operations
      if (!loaded.some(operation => operation.id === 'threads.access')) return
      const outcome = yield* Effect.result(kernel.invokeEncoded('threads.access', { thread: question.threadId }))
      const denied = Result.isFailure(outcome)
        ? Option.match(WireFailure(outcome.failure), {
            onNone: () => 'its access could not be read',
            onSome: failure => (failure._tag === 'OperationDenied' ? 'you may not read it' : `its access could not be read (${failure._tag})`),
          })
        : Option.match(ThreadRead(outcome.success), {
            onNone: () => 'its access answered an unexpected shape',
            onSome: read => (read.rights.includes('read') ? undefined : 'you hold no read right on it'),
          })
      if (denied === undefined) return
      return yield* new QuestionRefused({
        message: `only a person who can read thread ${question.threadId} answers question ${question.id}: ${denied}`,
        hint: 'Answer it in the thread, or `notre questions answer` on the installation.',
      })
    })

  /**
   * The person's own reply, posted in the question's thread after it was asked, that the agent read as the answer; the
   * refusals name what is wrong with the message instead of trusting the caller's choice.
   */
  const replyOfPerson = (question: Question, messageId: string) =>
    Effect.gen(function* () {
      if (question.threadId === null)
        return yield* new QuestionRefused({
          message: `question ${question.id} was asked outside a thread, so it has no reply to confirm`,
          hint: 'Answer it with the choices.',
        })
      const kernel = yield* Kernel
      const page = yield* kernel
        .invoke(messagesList, { thread: question.threadId, order: 'desc', limit: 500 })
        .pipe(Effect.orElseSucceed(() => ({ messages: [], next: null })))
      const message = page.messages.find(each => each.id === messageId)
      if (message === undefined)
        return yield* new QuestionRefused({
          message: `message ${messageId} is not among the last ${page.messages.length} messages of thread ${question.threadId}`,
          hint: 'Confirm a reply posted in the thread the question was asked in.',
        })
      if (message.author.kind !== 'human' || message.author.id !== question.recipient || message.onBehalfOf !== null)
        return yield* new QuestionRefused({
          message: `message ${messageId} is not the person's own reply: ${message.author.id} wrote it`,
          hint: 'Confirm a message the person wrote themselves.',
        })
      if (message.at < question.createdAt)
        return yield* new QuestionRefused({
          message: `message ${messageId} was posted before question ${question.id} was asked`,
          hint: 'Confirm a reply to the question.',
        })
      const used = yield* sql<{ readonly id: string }>`SELECT id FROM inbox_questions
            WHERE answered_from_message_id = ${messageId} AND id <> ${question.id} LIMIT 1`.pipe(
        Effect.flatMap(found => Schema.decodeUnknownEffect(QuestionIdRows)(found)),
        Effect.map(found => Option.fromUndefinedOr(found[0]?.id)),
        Effect.mapError(storageFailure),
      )
      if (Option.isSome(used))
        return yield* new QuestionRefused({
          message: `message ${messageId} already answers question ${used.value}`,
          hint: 'One reply answers one question: confirm another reply, or answer with the choices.',
        })
    })

  /** Settles an open question as withdrawn and returns its waiting call; null when it settled meanwhile. */
  const withdrawOpen = (question: Question, reason?: string) =>
    Effect.gen(function* () {
      const withdrawn: Question = reason === undefined ? { ...question, status: 'withdrawn' } : { ...question, status: 'withdrawn', withdrawnReason: reason }
      if (!(yield* settle(withdrawn, 'open'))) return null
      if (withdrawn.batch === undefined) yield* closeRelay([withdrawn], outcomeOf([withdrawn]))
      const waiter = pending.get(question.id)
      if (waiter !== undefined) yield* Deferred.succeed(waiter, undefined)

      return withdrawn
    })

  /** Withdraws one question and, when it belongs to a batch, every open sibling so the batch's waiting call returns. */
  const withdrawWhole = (question: Question, reason?: string) =>
    Effect.gen(function* () {
      const withdrawn = yield* withdrawOpen(question, reason)
      if (withdrawn === null) return null
      if (withdrawn.batch === undefined) return withdrawn
      for (const sibling of yield* siblingsOf(withdrawn)) {
        if (sibling.id === withdrawn.id || sibling.status !== 'open') continue
        yield* withdrawOpen(sibling, reason)
      }
      const settledRows = (yield* siblingsOf(withdrawn)).filter(row => row.id === withdrawn.id || row.status !== 'open')
      yield* closeRelay(settledRows, outcomeOf(settledRows.map(row => (row.id === withdrawn.id ? withdrawn : row))))
      return withdrawn
    })

  /**
   * The older open asks of the same question in the same thread, to the same person: once the newest is answered they
   * are withdrawn as `asked again`, so the agent that asked twice gets one answer and the person answers once.
   */
  const askedBefore = (question: Question) =>
    question.threadId === null
      ? Effect.succeed<ReadonlyArray<Question>>([])
      : Effect.map(
          rows(
            sql<{ readonly question: string }>`SELECT question FROM inbox_questions
                WHERE thread_id = ${question.threadId} AND recipient = ${question.recipient} AND status = 'open' AND id != ${question.id}`,
          ),
          found =>
            found.filter(
              each =>
                each.question === question.question &&
                each.createdAt <= question.createdAt &&
                // Two questions of one batch may share a prompt: they are one ask, not a repeat of each other.
                (question.batch === undefined || each.batch?.id !== question.batch.id),
            ),
        )

  const answer = (input: typeof questionsAnswer.input.Type) =>
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      if (invocation.participant.kind !== 'human' || invocation.participant.onBehalfOf !== undefined)
        return yield* new QuestionRefused({
          message: 'answering a question is a person’s decision: an agent, a service, a paired device or a peer does not answer for them',
          hint: 'Answer it in the thread, or `notre questions answer` on the installation.',
        })
      const found = yield* byId(yield* resolveId(input.id))
      if (Option.isNone(found)) return yield* notFound(input.id)
      const question = found.value
      yield* readable(question)
      // Confirming the same reply twice is the same answer: it returns what is stored instead of resuming twice.
      if (input.fromMessageId !== undefined && question.answer?.fromMessageId === input.fromMessageId) return question
      // An identical resend (a retry after a refresh) is the same answer too: the stored answer comes back unchanged.
      const stored = question.answer
      if (stored != null) {
        const proposed = question.proposal?.messageId === input.fromMessageId ? question.proposal : undefined
        const askedSelected = [...(input.selected ?? (proposed === undefined || input.custom !== undefined ? [] : proposed.selected))].sort()
        const askedCustom =
          input.custom === undefined || input.custom === ''
            ? input.selected === undefined && input.custom === undefined && proposed !== undefined
              ? proposed.custom
              : null
            : input.custom
        const sameSelected =
          stored.selected.length === askedSelected.length && [...stored.selected].sort().every((label, index) => label === askedSelected[index])
        if (sameSelected && stored.custom === askedCustom && (stored.fromMessageId ?? undefined) === input.fromMessageId) return question
      }
      const late = question.status === 'expired' && settings.lateAnswers !== false
      if (question.status !== 'open' && !late)
        return yield* new QuestionRefused({
          message: `question ${question.id} is already ${question.status}`,
          hint: 'Nothing to answer; ask the agent again in the thread if needed.',
        })
      const proposal = question.proposal?.messageId === input.fromMessageId ? question.proposal : undefined
      if (input.fromMessageId !== undefined) {
        if (proposal === undefined)
          return yield* new QuestionRefused({
            message: `message ${input.fromMessageId} is not the reply the agent proposed for question ${question.id}`,
            hint: 'Confirm the reply the question card offers, or answer with the choices.',
          })
        yield* replyOfPerson(question, input.fromMessageId)
      }
      // Confirming a proposed reply answers with what the agent read in it, unless the person changed the choice.
      const selected = input.selected ?? (proposal === undefined || input.custom !== undefined ? [] : proposal.selected)
      const unknown = selected.filter(label => !question.options.some(option => option.label === label))
      if (unknown.length > 0)
        return yield* new QuestionRefused({
          message: `not an option: ${unknown.join(', ')}`,
          hint: `Choose among: ${question.options.map(option => option.label).join(', ') || '(no options: answer with custom)'}.`,
        })
      if (!question.multiSelect && selected.length > 1)
        return yield* new QuestionRefused({ message: 'this question takes one choice', hint: 'Pass a single label in selected.' })
      const custom =
        input.custom === undefined || input.custom === ''
          ? input.selected === undefined && input.custom === undefined && proposal !== undefined
            ? proposal.custom
            : null
          : input.custom
      if (custom !== null && !question.allowCustom)
        return yield* new QuestionRefused({ message: 'this question takes one of its options only', hint: 'Pass selected instead of custom.' })
      const recorded = {
        selected,
        custom,
        by: invocation.participant.id,
        at: yield* Clock.currentTimeMillis,
      }
      const answered: Question = {
        ...question,
        status: selected.length === 0 && custom === null ? 'skipped' : 'answered',
        answer: input.fromMessageId === undefined ? recorded : { ...recorded, fromMessageId: input.fromMessageId },
      }
      if (!(yield* settle(answered, late ? 'expired' : 'open', input.fromMessageId)))
        return yield* new QuestionRefused({
          message: `question ${question.id} was answered or expired meanwhile`,
          hint: 'Read it with `notre questions get`.',
        })
      if (late) {
        yield* deliverLate(answered)
        return answered
      }
      const waiter = pending.get(question.id)
      if (waiter !== undefined) yield* Deferred.succeed(waiter, undefined)
      yield* Effect.forEach(yield* askedBefore(answered), older => withdrawOpen(older, 'asked again'), { discard: true })

      return answered
    })

  /**
   * The agent reads one of the person's messages as an answer: it is stored as a proposal and nothing else changes. A
   * claim over a message is not the answer, so the question stays open and no run is woken until the person confirms it.
   */
  const proposeAnswer = (input: typeof questionsProposeAnswer.input.Type) =>
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      if (invocation.participant.kind === 'human')
        return yield* new QuestionRefused({
          message: 'a proposal is the agent’s reading of a reply: a person answers with `questions.answer` instead',
          hint: `Answer it: notre questions answer ${input.id}.`,
        })
      const found = yield* byId(yield* resolveId(input.id))
      if (Option.isNone(found)) return yield* notFound(input.id)
      const question = found.value
      if (question.status !== 'open')
        return yield* new QuestionRefused({
          message: `question ${question.id} is ${question.status}: only an open question takes a proposed answer`,
          hint: 'Ask the agent again if the decision still matters.',
        })
      yield* replyOfPerson(question, input.messageId)
      const selected = input.selected ?? []
      const unknown = selected.filter(label => !question.options.some(option => option.label === label))
      if (unknown.length > 0)
        return yield* new QuestionRefused({
          message: `not an option: ${unknown.join(', ')}`,
          hint: `Choose among: ${question.options.map(option => option.label).join(', ') || '(no options: propose custom)'}.`,
        })
      if (!question.multiSelect && selected.length > 1)
        return yield* new QuestionRefused({ message: 'this question takes one choice', hint: 'Pass a single label in selected.' })
      const custom = input.custom === undefined || input.custom === '' ? null : input.custom
      if (custom !== null && !question.allowCustom)
        return yield* new QuestionRefused({ message: 'this question takes one of its options only', hint: 'Propose selected instead of custom.' })
      const proposed: Question = {
        ...question,
        proposal: { messageId: input.messageId, selected, custom, by: invocation.participant.id, at: yield* Clock.currentTimeMillis },
      }
      if (!(yield* saveOpen(proposed)))
        return yield* new QuestionRefused({ message: `question ${question.id} was answered meanwhile`, hint: 'Read it with `notre questions get`.' })

      return proposed
    })

  /** The agent cancels its own open question: the record stays as `withdrawn`, and the waiting call returns at once. */
  const withdraw = (input: typeof questionsWithdraw.input.Type) =>
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      const found = yield* byId(yield* resolveId(input.id))
      if (Option.isNone(found)) return yield* notFound(input.id)
      const question = found.value
      const agentAsked = invocation.participant.id === question.askedBy
      const personWaits =
        invocation.participant.kind === 'human' && invocation.participant.onBehalfOf === undefined && humanBehind(invocation.participant) === question.recipient
      if (!agentAsked && !personWaits)
        return yield* new QuestionRefused({
          message: `question ${question.id} waits on ${question.recipient}: only the agent that asked it, or that person, withdraws it`,
          hint: 'Answer it instead, or ask the agent to withdraw it.',
        })
      if (question.status !== 'open')
        return yield* new QuestionRefused({
          message: `question ${question.id} is already ${question.status}`,
          hint: 'Nothing to withdraw; read it with `notre questions get`.',
        })
      const withdrawn = yield* withdrawWhole(question)
      if (withdrawn === null)
        return yield* new QuestionRefused({ message: `question ${question.id} changed meanwhile`, hint: 'Read it with `notre questions get`.' })
      // A Skip settles the repeated ask the way an answer does: the person decided it once, for every copy.
      if (input.skipped === true) yield* Effect.forEach(yield* askedBefore(withdrawn), older => withdrawOpen(older, 'asked again'), { discard: true })

      return withdrawn
    })

  /**
   * Appends a typed link by explicit id (`plugins/agent-loop/README.md` op 5): the record never reads a
   * commit's trailers to find it, and stores no proof of its own, so a commit link stays a claim the workstream ledger
   * may prove on trunk. The same kind and value twice is the link already there.
   */
  const link = (input: typeof questionsLink.input.Type) =>
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      const found = yield* byId(yield* resolveId(input.id))
      if (Option.isNone(found)) return yield* notFound(input.id)
      const question = found.value
      const value = input.value.trim()
      const problem = linkValueProblem(input.kind, value)
      if (problem !== undefined)
        return yield* new QuestionRefused({
          message: `a ${input.kind} link to ${value} is not shaped like one: ${problem}`,
          hint: 'Pass the id itself, not a URL or a sentence.',
        })
      if (question.links.some(each => each.kind === input.kind && each.value === value)) return question
      const added: WorkLink = { kind: input.kind, value, by: invocation.participant.id, at: yield* Clock.currentTimeMillis }
      const labelled: WorkLink = input.label === undefined || input.label === '' ? added : { ...added, label: input.label }
      const linked: Question = { ...question, links: [...question.links, labelled] }
      if (!(yield* save(linked)))
        return yield* new QuestionRefused({ message: `question ${question.id} disappeared meanwhile`, hint: 'List questions with `notre questions list`.' })

      return linked
    })

  /** Removes one link: the person may remove any, an agent only a link it added itself. */
  const unlink = (input: typeof questionsUnlink.input.Type) =>
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      const found = yield* byId(yield* resolveId(input.id))
      if (Option.isNone(found)) return yield* notFound(input.id)
      const question = found.value
      const value = input.value.trim()
      const held = question.links.find(each => each.kind === input.kind && each.value === value)
      if (held === undefined)
        return yield* new QuestionRefused({
          message: `question ${question.id} holds no ${input.kind} link to ${value}`,
          hint: 'Read its links with `notre questions get`.',
        })
      const person = invocation.participant.kind === 'human' && invocation.participant.onBehalfOf === undefined
      if (!person && held.by !== invocation.participant.id)
        return yield* new QuestionRefused({
          message: `a ${input.kind} link to ${value} was added by ${held.by}: only that agent or the person removes it`,
          hint: 'Ask the person, or link another id.',
        })
      const unlinked: Question = { ...question, links: question.links.filter(each => each !== held) }
      if (!(yield* save(unlinked)))
        return yield* new QuestionRefused({ message: `question ${question.id} disappeared meanwhile`, hint: 'List questions with `notre questions list`.' })

      return unlinked
    })

  /** The questions a `questions.ask` tool call asked: its run and question texts are in the thread's model message. */
  const byCall = (threadId: string, callId: string) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const page = yield* kernel
        .invoke(messagesList, { thread: threadId, order: 'desc', limit: 200 })
        .pipe(Effect.orElseSucceed(() => ({ messages: [], next: null })))
      for (const message of page.messages)
        for (const part of message.parts)
          if (part._tag === 'ToolCall' && part.callId === callId) {
            const asked = decodeAskedInput(part.input)
            const stamp = message.parts.flatMap(each =>
              each._tag === 'Extension' && each.kind === 'agent.step' ? Option.toArray(decodeStepStamp(each.data)) : [],
            )
            const runId = stamp[0]?.runId ?? message.correlationId.split('/')[0] ?? ''
            const askedInThread = (question: Question) => question.threadId === threadId || question.relayThreadId === threadId
            if (Option.isSome(asked)) {
              const explicit = askedBatchId(asked.value)
              if (explicit !== undefined) {
                const found = yield* byId(explicit)
                return Option.isSome(found) && askedInThread(found.value) ? yield* siblingsOf(found.value) : []
              }
              return (yield* questionsForKey({ runId, threadId, questions: askedTexts(asked.value) })).filter(askedInThread)
            }
          }

      return []
    }).pipe(Effect.orElseSucceed((): ReadonlyArray<Question> => []))

  /**
   * The one list (`plugins/agent-loop/README.md` op 7): this plugin's questions only, because the
   * workstream plugin appends its ask rows through `contribute(questions.board)` — its own ledger, one place to read,
   * and the list is the questions alone when that plugin is off.
   */
  const board = (input: typeof questionsBoard.input.Type) =>
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      const recipient = humanBehind(invocation.participant)
      const status = input.status ?? 'all'
      const limit = input.limit ?? 100
      const threadId = input.threadId ?? null
      const found = yield* rows(
        sql<{ readonly question: string }>`SELECT question FROM inbox_questions
            WHERE (${threadId} IS NULL OR thread_id = ${threadId} OR relay_thread_id = ${threadId})
              AND (${status} = 'all' OR status = ${status})
              AND (${threadId} IS NOT NULL OR recipient = ${recipient})
            ORDER BY created_at DESC, rowid DESC LIMIT ${limit}`,
      )
      const places = threadId === null ? new Map<string, { readonly messageId: string; readonly callId: string }>() : yield* anchorsOfThread(threadId)

      const direction = input.direction ?? 'all'
      const asked = direction === 'me-asked' ? [] : found.map(question => ({ ...questionRowOf(question), anchor: places.get(question.id) ?? null }))
      return questionBoardOf(asked, { now: yield* Clock.currentTimeMillis, viewer: recipient })
    })

  const get = (input: typeof questionsGet.input.Type) =>
    Effect.gen(function* () {
      if (input.id !== undefined) {
        const found = yield* byId(yield* resolveId(input.id))
        if (Option.isNone(found)) return yield* notFound(input.id)
        yield* readable(found.value)
        return found.value
      }
      if (input.threadId === undefined || input.callId === undefined)
        return yield* new QuestionRefused({ message: 'name a question', hint: 'Pass id, or threadId and callId.' })
      const anchored = yield* anchorOfCall(input.threadId, input.callId)
      if (Option.isSome(anchored)) {
        const found = yield* byId(anchored.value)
        if (Option.isSome(found)) {
          yield* readable(found.value)
          return found.value
        }
      }
      const found = yield* byCall(input.threadId, input.callId)
      if (found[0] !== undefined) {
        yield* readable(found[0])
        return found[0]
      }
      return yield* notFound(`for call ${input.callId}`)
    })

  const batch = (input: typeof questionsBatch.input.Type) =>
    Effect.gen(function* () {
      const anchored = yield* anchorsOfCall(input.threadId, input.callId)
      if (anchored.length > 0) {
        const found = yield* byId(anchored[0]!)
        if (Option.isSome(found)) {
          yield* readable(found.value)
          return yield* siblingsOf(found.value)
        }
      }
      const found = yield* byCall(input.threadId, input.callId)
      if (found[0] !== undefined) {
        yield* readable(found[0])
        return found
      }
      return yield* notFound(`for call ${input.callId}`)
    })

  const list = (input: typeof questionsList.input.Type) =>
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      const recipient = humanBehind(invocation.participant)
      const status = input.status ?? 'open'
      const limit = input.limit ?? 50
      const threadId = input.threadId ?? null
      return yield* rows(
        sql<{ readonly question: string }>`SELECT question FROM inbox_questions WHERE recipient = ${recipient}
              AND (${status} = 'all' OR status = ${status}) AND (${threadId} IS NULL OR thread_id = ${threadId} OR relay_thread_id = ${threadId})
              ORDER BY created_at DESC, rowid DESC LIMIT ${limit}`,
      )
    })

  return [
    contribute(questionsAsk).impl({ name: 'sqlite', strength: 'default', run: ask }),
    contribute(questionsAnswer).impl({ name: 'sqlite', strength: 'default', run: answer }),
    contribute(questionsProposeAnswer).impl({ name: 'sqlite', strength: 'default', run: proposeAnswer }),
    contribute(questionsWithdraw).impl({ name: 'sqlite', strength: 'default', run: withdraw }),
    contribute(questionsLink).impl({ name: 'sqlite', strength: 'default', run: link }),
    contribute(questionsUnlink).impl({ name: 'sqlite', strength: 'default', run: unlink }),
    contribute(questionsGet).impl({ name: 'sqlite', strength: 'default', run: get }),
    contribute(questionsBatch).impl({ name: 'sqlite', strength: 'default', run: batch }),
    contribute(questionsList).impl({ name: 'sqlite', strength: 'default', run: list }),
    contribute(questionsBoard).impl({ name: 'sqlite', strength: 'default', run: board }),
    whenLoaded(pendingHold),
    contributeUi({
      plugin: 'agent-loop',
      part: 'questions',
      entries: [questionsPanel, questionsCard, askToolView, askUserQuestionView, questionTimelineCard, askUserQuestionTimelineCard],
    }),
    whenLoaded(exposures),
  ]
})
