import { agentEvents, agentInterrupt, agentRun, agentsList, agentSteer, isAgentProgress } from '@notrecode/agent-loop/contracts'
import { agentContext } from '@notrecode/agent-loop/context'
import { ComposerCommands } from '@notrecode/cli-plugin/composer-commands'
import { TuiContributions } from '@notrecode/cli-plugin/tui'
import { ContextCards } from '@notrecode/runtime-contracts/context-cards'
import { DraftSuggestions } from '@notrecode/runtime-contracts/draft-suggestions'
import { ApprovalAnswers } from './approval-answers.ts'
import { StatusItemText } from '@notrecode/runtime-contracts/status-items'
import { toolsList } from '@notrecode/runtime-contracts/exposure'
import { renderedFromFormatter, renderOutput } from '@notrecode/runtime-contracts/render'
import { RenderFormatterOutput } from '@notrecode/runtime-contracts/render-formatter-output'
import { modelsList } from '@notrecode/models/contracts'
import { runsApprove, runsGet, runsList, runsReject, runsWatch } from '@notrecode/runs/contracts'
import { type Connection, errorHint, OperationDenied, ResolutionError } from '@notrecode/sdk/client'
import { messagesList, messagesSend, messagesWatch, type Thread, threadsCreate, threadsList, threadsSearch, threadsWatch } from '@notrecode/threads/contracts'
import { TerminalPairing } from '@notrecode/tui-mcp/terminal'
import { Cause, Clock, Effect, Match, Option, Result, Schema, Stream } from 'effect'
import { type Command, type Feature, type Msg, type QuestionCard, type Subscription, TuiModel } from './model.ts'
import { ScreenRegistry } from './screens/index.ts'

/** The pending question the card shows, decoded from `questions.list`'s output at the TUI boundary. */
const PendingQuestion = Schema.Struct({
  id: Schema.String,
  question: Schema.String,
  options: Schema.Array(Schema.Struct({ label: Schema.String, description: Schema.optionalKey(Schema.String) })),
  multiSelect: Schema.Boolean,
  allowCustom: Schema.Boolean,
})
const PendingQuestions = Schema.Array(PendingQuestion)

/**
 * The mention menu's operation, read from the module that declares it when the menu opens rather than at boot: every
 * `defineOperation` call of `@notrecode/tools-core/contracts` is kept by the bundler, so a thin TUI importing that module
 * for this one id paid ~15 KB of its own bundle for a menu a session may never open.
 */
const mentionOperation = () => import('@notrecode/tools-core/contracts').then(module => module.fsMentions)

/** A plugin screen whose module did not load: the banner names what failed and the fix, never a bare stack. */
class ScreenLoadFailed extends Schema.TaggedError<ScreenLoadFailed>()('ScreenLoadFailed', {
  message: Schema.String,
  hint: Schema.String,
}) {}

type Emit = (msg: Msg) => Effect.Effect<void>

/**
 * Messages one `LoadOlder` reads: a few screens of transcript, read when the reader scrolls back rather than with the
 * snapshot. A bounded `messages.watch` carries the thread's newest page, so this is what fills the history behind it.
 */
const olderPage = 80

/**
 * The archived rows the sidebar's filter reads: at most one page of them, and the most pages of `threads.list` the
 * filter walks looking for them (`threads.list` caps a page at 200, so this is 4000 threads read at worst).
 */
const archivedRows = 200
const archivedPageWalks = 20

/** One page of `threads.list`, as far as the archived read cares: the rows, and where the next page starts. */
type ThreadsPage = { readonly threads: ReadonlyArray<Thread>; readonly next: string | null }

const hasTag = Schema.is(Schema.Struct({ _tag: Schema.String }))

const describe = (error: unknown): string => {
  const tag = hasTag(error) ? error._tag : 'Error'
  const message = error instanceof Error && error.message !== '' ? error.message : tag
  return `${message} → ${errorHint({ error, channel: 'cli' })}`
}

/** A result view's lines: the screen's own reading of the output, else the JSON the operation answered with. */
const resultText = (format: ((output: Schema.Json) => string) | undefined, output: Schema.Json): string => {
  if (format === undefined) return JSON.stringify(output, null, 2) ?? 'null'
  try {
    return format(output)
  } catch (error) {
    return `the screen could not read the result: ${error instanceof Error ? error.message : String(error)}`
  }
}

/**
 * A contributed screen decodes its answer against the shape it shipped with, and a server on another version drifts it.
 * The host runs that read first, so the mismatch reaches the screen as its error line with the upgrade (`describe`
 * appends the `hint`) rather than as the Schema dump the reducer's own catch would print.
 */
const driftedScreen = (command: Extract<Command, { _tag: 'LoadScreen' }>, output: Schema.Json, also: Schema.Json | undefined): Msg | undefined => {
  // Core screens ship with the client; only a plugin's screen can read an answer this client never shaped.
  if (ScreenRegistry.loader(command.id) === undefined) return undefined
  const spec = ScreenRegistry.of(command.id)
  if (spec === undefined) return undefined
  try {
    // The same read the reducer makes of this answer: a filter's own rows replace the load's while a query narrows it.
    const { filter } = spec
    if (filter !== undefined && command.query !== '' && also !== undefined) filter.rows(also)
    else spec.rows(output, also)
    return undefined
  } catch (error) {
    return { _tag: 'ScreenFailed', id: command.id, query: command.query, message: describe(error) }
  }
}

/** A missing plugin (not loaded locally, not exposed remotely) hides the feature; anything else is a banner with the hint. */
const isMissing = (error: unknown) => error instanceof ResolutionError || (error instanceof OperationDenied && error.by === 'transport')
const failure = (error: unknown, feature: Feature | undefined): Msg =>
  feature !== undefined && isMissing(error) ? { _tag: 'Unavailable', feature } : { _tag: 'Failed', message: describe(error) }

/**
 * The send's own failures, as `SendFailed`: the draft the composer cleared comes back only when the operation that posts
 * the prompt, or the one that starts the turn, failed. Every other failure in this file is another command's, and the
 * send it does not name may still land, so restoring the draft there would offer to send one prompt twice. An interrupt
 * is not a failure of anything: it travels on to `runCommand`, which drops it.
 */
const asSendFailure = (emit: Emit, send: Effect.Effect<void, unknown>): Effect.Effect<void, unknown> =>
  send.pipe(
    Effect.catchCause(cause => {
      if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause)
      return emit({ _tag: 'SendFailed', message: describe(Cause.squash(cause)) })
    }),
  )

/** The thread's context cards with something to say now; a server without the layout, or a failed card, reads as none. */
const readCards = (connection: Connection, emit: Emit, thread: string) =>
  Effect.flatMap(
    ContextCards.read((operation, input) => connection.invokeEncoded(operation, input), { threadId: thread, since: null }),
    cards => emit({ _tag: 'CardsLoaded', thread, cards }),
  ).pipe(
    // A read that dies still says it landed: the composer's layout waits for one of the two answers, and the cause travels
    // on to the banner exactly as before.
    Effect.tapCause(() => emit({ _tag: 'CardsRead', thread })),
  )
/** What `ui.statusItems` answers, decoded once per answer with a Schema hoisted here. */
const decodeStatusItems = Schema.decodeUnknownEffect(Schema.Array(StatusItemText))

/** The feature a command reads, so a failure from a missing plugin hides that feature instead of raising a banner. */
type CommandFeatures = { readonly [Tag in Command['_tag']]?: Feature }
const commandFeatures: CommandFeatures = {
  LoadContext: 'context',
  LoadQuestions: 'questions',
  LoadModels: 'models',
  LoadAgents: 'agents',
  LoadTools: 'tools',
  SearchThreads: 'search',
}

const featureOf = (command: Command): Feature | undefined => commandFeatures[command._tag]

const sendAndRun = (
  connection: Connection,
  emit: Emit,
  options: { readonly thread: string; readonly text: string; readonly agent: string | null; readonly model: string | null },
) =>
  asSendFailure(
    emit,
    Effect.gen(function* () {
      yield* connection.invoke(messagesSend, { thread: options.thread, parts: [{ _tag: 'Text', text: options.text }] })
      const started = yield* connection.invoke(agentRun, {
        threadId: options.thread,
        wait: false,
        ...(options.agent === null ? {} : { agent: options.agent }),
        ...(options.model === null ? {} : { model: options.model }),
      })
      yield* emit({ _tag: 'RunStarted', thread: options.thread, runId: started.runId })
    }),
  )

const body = (connection: Connection, command: Command, emit: Emit): Effect.Effect<void, unknown> => {
  return Match.valueTags(command, {
    Connect: (): Effect.Effect<void, unknown> => Effect.flatMap(connection.participant, participant => emit({ _tag: 'Connected', me: participant.id })),
    // The editor owns the terminal while it runs, so the loop opens it inline instead of forking a command here.
    EditDraft: (): Effect.Effect<void, unknown> => Effect.void,
    SearchThreads: (command): Effect.Effect<void, unknown> =>
      Effect.flatMap(connection.invoke(threadsSearch, { query: command.query, limit: 20 }), result =>
        emit({ _tag: 'SearchHits', query: command.query, hits: result.hits }),
      ),
    CreateThread: (command): Effect.Effect<void, unknown> =>
      asSendFailure(
        emit,
        Effect.gen(function* () {
          const thread = yield* connection.invoke(threadsCreate, { title: command.title })
          // The choice travels back with the id it belongs to: the person may pick another one before this answer lands.
          yield* emit({ _tag: 'ThreadCreated', thread, agent: command.agent, model: command.model })
          yield* sendAndRun(connection, emit, { thread: thread.id, text: command.text, agent: command.agent, model: command.model })
        }),
      ),
    SendAndRun: (command): Effect.Effect<void, unknown> => sendAndRun(connection, emit, command),
    Steer: (command): Effect.Effect<void, unknown> =>
      Effect.flatMap(connection.invoke(agentSteer, { runId: command.runId, text: command.text, mode: command.mode }), result =>
        emit({ _tag: 'Steered', mode: command.mode, runId: result.runId, delivered: result.delivered }),
      ),
    Interrupt: (command): Effect.Effect<void, unknown> =>
      Effect.andThen(
        connection.invoke(agentInterrupt, { runId: command.runId, reason: 'interrupted from the TUI' }),
        emit({ _tag: 'Notice', text: 'interrupted' }),
      ),
    // Bound to the call the card showed (multiplayer M6): a call that changed since is refused, nothing recorded.
    Approve: (command): Effect.Effect<void, unknown> =>
      Effect.asVoid(
        connection.invoke(
          runsApprove,
          command.request === null
            ? { runId: command.runId, approval: command.key }
            : { runId: command.runId, approval: command.key, request: command.request },
        ),
      ),
    // The plugin's data names the operation; the server decodes its input and the run's own events move the card.
    RunAnswer: (command): Effect.Effect<void, unknown> => Effect.asVoid(connection.invokeEncoded(command.operation, command.input)),
    Reject: (command): Effect.Effect<void, unknown> =>
      Effect.asVoid(connection.invoke(runsReject, { runId: command.runId, approval: command.key, reason: 'rejected by the operator from the TUI' })),
    ReadRun: (command): Effect.Effect<void, unknown> =>
      Effect.flatMap(connection.invoke(runsGet, { runId: command.runId }), run => emit({ _tag: 'RunRead', run })),
    FindRun: (command): Effect.Effect<void, unknown> =>
      Effect.flatMap(connection.invoke(runsList, { threadId: command.thread, states: [...TuiModel.activeRunStates], limit: 1 }), runs =>
        emit({ _tag: 'RunFound', thread: command.thread, run: runs[0] ?? null }),
      ),
    // The picker is about to open: the agents come with each CLI's own model ids, so a row is a pair the CLI can run.
    // It costs one bounded read per stale CLI profile (no tokens); a plain agents read elsewhere stays cheap.
    LoadAgents: (): Effect.Effect<void, unknown> =>
      Effect.flatMap(connection.invoke(agentsList, { includeModels: true, readModels: true }), agents => emit({ _tag: 'AgentsLoaded', agents })),
    LoadModels: (): Effect.Effect<void, unknown> => Effect.flatMap(connection.invoke(modelsList, {}), models => emit({ _tag: 'ModelsLoaded', models })),
    // The plugins' `/` commands come with the tools: a row is offered while its operation is, so both are read together.
    // A server without the layout contributes none.
    LoadTools: (): Effect.Effect<void, unknown> =>
      Effect.all(
        [
          connection.invoke(toolsList, { channel: 'palette' }),
          connection.invokeEncoded('ui.contributions', {}).pipe(
            Effect.map(contributions => ({
              composerCommands: ComposerCommands.read(contributions),
              approvalViews: ApprovalAnswers.read(contributions),
              tuiCommands: TuiContributions.commands(contributions),
            })),
            Effect.orElseSucceed(() => ({ composerCommands: [], approvalViews: [], tuiCommands: [] })),
          ),
        ],
        { concurrency: 'unbounded' },
      ).pipe(Effect.flatMap(([result, contributed]) => emit({ _tag: 'ToolsLoaded', tools: result.tools, ...contributed }))),
    // Every project, archived included. `threads.list` sorts by `updatedAt` descending, so one page of everything is
    // not the archive: a row archived long ago sits below every newer live thread, and the sidebar's filter would draw
    // nothing. Read on until the archived rows are found, the table ends, or the walk's own bound is reached.
    LoadThreads: (): Effect.Effect<void, unknown> =>
      Effect.gen(function* () {
        const archived: Array<Thread> = []
        let cursor: string | null = null
        let pages = 0
        do {
          const page: ThreadsPage = yield* connection.invoke(
            threadsList,
            cursor === null ? { includeArchived: true, limit: archivedRows } : { includeArchived: true, limit: archivedRows, cursor },
          )
          archived.push(...page.threads.filter(thread => thread.archivedAt !== null))
          cursor = page.next
          pages += 1
        } while (cursor !== null && archived.length < archivedRows && pages < archivedPageWalks)
        yield* emit({ _tag: 'ThreadsListed', threads: archived })
      }),
    LoadSuggestions: (): Effect.Effect<void, unknown> =>
      Effect.gen(function* () {
        // Every path answers, even with nothing to suggest: the composer's layout depends on knowing this read landed, and
        // a read that stays silent would leave it waiting for a frame that never comes.
        const declared = yield* connection.invokeEncoded('ui.contributions', {}).pipe(Effect.result)
        // A server without the UI registry (or one that does not expose it) has no suggestions: the draft simply has none.
        if (declared._tag === 'Failure') {
          if (isMissing(declared.failure)) return yield* emit({ _tag: 'SuggestionsLoaded', rows: [] })
          return yield* Effect.fail(declared.failure)
        }
        const suggestions = DraftSuggestions.of(Array.isArray(declared.success) ? declared.success : [])
        if (suggestions.length === 0) return yield* emit({ _tag: 'SuggestionsLoaded', rows: [] })
        const rows = yield* Effect.forEach(suggestions, suggestion =>
          Effect.gen(function* () {
            const result = yield* connection.invokeEncoded(suggestion.query.operation, suggestion.query.input ?? {}).pipe(Effect.result)
            // A plugin that is off, or an operation the server does not expose, offers no rows; any other failure is a banner.
            if (result._tag === 'Failure') {
              if (isMissing(result.failure)) return []
              return yield* Effect.fail(result.failure)
            }
            const answer = yield* Schema.decodeUnknownEffect(Schema.Json)(result.success)

            return DraftSuggestions.rows({ suggestion, answer })
          }),
        )
        yield* emit({ _tag: 'SuggestionsLoaded', rows: rows.flat() })
      }),
    // A menu that cannot list paths still opens: the row that failed says why, exactly as the web composer does.
    LoadMentions: (command): Effect.Effect<void, unknown> =>
      Effect.flatMap(Effect.promise(mentionOperation), mentions =>
        connection.invoke(mentions, { query: command.query, limit: 30 }).pipe(
          Effect.map(listed => ({ _tag: 'MentionsLoaded', thread: command.thread, query: command.query, files: listed.paths, error: '' }) as const),
          Effect.catch(error =>
            Effect.succeed({ _tag: 'MentionsLoaded', thread: command.thread, query: command.query, files: [], error: describe(error) } as const),
          ),
          Effect.flatMap(emit),
        ),
      ),
    // The plugins' status items as the layout reads them (`ui.statusItems`), by id, for the open thread: the budget and the
    // context share are items their plugins declare. A server without the layout serves none. An item offered hidden
    // (`hiddenByDefault`) stays off the line, as on the web bar.
    LoadStatusItems: (command): Effect.Effect<void, unknown> =>
      connection.invokeEncoded('ui.statusItems', command.thread === null ? {} : { threadId: command.thread }).pipe(
        Effect.flatMap(decodeStatusItems),
        Effect.map(items => items.filter(item => item.hidden !== true)),
        Effect.orElseSucceed(() => []),
        Effect.flatMap(items => emit({ _tag: 'StatusItemsLoaded', thread: command.thread, items })),
      ),
    LoadCards: (command): Effect.Effect<void, unknown> => readCards(connection, emit, command.thread),
    // A contributed key or card action: the plugin's data names the operation, and the cards are read again after it.
    RunContributed: (command): Effect.Effect<void, unknown> =>
      Effect.andThen(
        connection.invokeEncoded(command.operation, command.input),
        Effect.andThen(emit({ _tag: 'Notice', text: command.title }), command.thread === null ? Effect.void : readCards(connection, emit, command.thread)),
      ),
    // The page before the loaded messages: `messages.list` reads backwards from the snapshot's `earlier` cursor.
    LoadOlder: (command): Effect.Effect<void, unknown> =>
      Effect.flatMap(connection.invoke(messagesList, { thread: command.thread, cursor: command.cursor, order: 'desc', limit: olderPage }), page =>
        emit({ _tag: 'MessagesOlder', thread: command.thread, messages: page.messages, earlier: page.next }),
      ),
    LoadContext: (command): Effect.Effect<void, unknown> =>
      Effect.flatMap(connection.invoke(agentContext, { threadId: command.thread }), context =>
        emit({
          _tag: 'ContextLoaded',
          thread: command.thread,
          context: { through: context.through, mode: context.mode },
        }),
      ),
    LoadQuestions: (command): Effect.Effect<void, unknown> =>
      Effect.gen(function* () {
        let question: QuestionCard | null = null
        const attempts = Math.max(1, command.attempts)
        for (let attempt = 0; attempt < attempts; attempt++) {
          const output = yield* connection.invokeEncoded('questions.list', { threadId: command.thread, status: 'open', limit: 1 })
          const pending = yield* Schema.decodeUnknownEffect(PendingQuestions)(output)
          const first = pending[0]
          if (first !== undefined) {
            question = first
            break
          }
          if (attempt + 1 < attempts) yield* Effect.yieldNow
        }
        yield* emit({ _tag: 'QuestionsLoaded', thread: command.thread, question })
      }),
    AnswerQuestion: (command): Effect.Effect<void, unknown> =>
      Effect.gen(function* () {
        const answer = { id: command.id, selected: [...command.selected] }
        yield* connection.invokeEncoded('questions.answer', command.custom === '' ? answer : { ...answer, custom: command.custom })
        yield* emit({ _tag: 'QuestionAnswered', thread: command.thread })
      }),
    PairOpen: (command): Effect.Effect<void, unknown> =>
      Effect.gen(function* () {
        const opened = yield* TerminalPairing.openLease(connection).pipe(Effect.result)
        if (opened._tag === 'Failure') return yield* emit(failure(opened.failure, featureOf(command)))
        if (opened.success._tag === 'NoLease') return yield* emit({ _tag: 'PairEnded', message: 'the terminal channel answered no lease' })
        yield* emit({ _tag: 'Paired', pairing: opened.success.pairing, expiresAt: opened.success.expiresAt })
      }),
    // The notice is written by the answer, so the status line never claims a lease is gone before the kernel says so.
    PairClose: (command): Effect.Effect<void, unknown> =>
      Effect.gen(function* () {
        const closed = yield* TerminalPairing.closeLease({ connection, pairing: command.pairing }).pipe(Effect.timeout('2 seconds'), Effect.result)
        yield* emit({ _tag: 'PairEnded', message: closed._tag === 'Failure' ? describe(closed.failure) : 'pairing revoked' })
      }),
    LoadScreenSpec: (command): Effect.Effect<void, unknown> =>
      Effect.gen(function* () {
        const load = ScreenRegistry.loader(command.id)
        if (load === undefined)
          return yield* emit({ _tag: 'ScreenFailed', id: command.id, message: `unknown screen ${command.id} → open the palette to list every screen` })
        const loaded = yield* Effect.tryPromise({
          try: () => load(),
          catch: error =>
            new ScreenLoadFailed({
              message: `the ${command.id} screen did not load: ${error instanceof Error ? error.message : String(error)}`,
              hint: 'Run `notre plugins update`, or disable the plugin that declares it (`notre plugins disable <id>`).',
            }),
        }).pipe(Effect.result)
        if (loaded._tag === 'Failure') return yield* emit({ _tag: 'ScreenFailed', id: command.id, message: describe(loaded.failure) })
        yield* emit({ _tag: 'ScreenSpecLoaded', id: ScreenRegistry.remember(loaded.success).id })
      }),
    LoadScreen: (command): Effect.Effect<void, unknown> =>
      Effect.gen(function* () {
        const result = yield* connection.invokeEncoded(command.operation, command.input).pipe(Effect.result)
        if (result._tag === 'Failure') return yield* emit({ _tag: 'ScreenFailed', id: command.id, query: command.query, message: describe(result.failure) })
        const at = yield* Clock.currentTimeMillis
        const output = yield* Schema.decodeUnknownEffect(Schema.Json)(result.success)
        const also = command.also
        if (also === undefined)
          return yield* emit(driftedScreen(command, output, undefined) ?? { _tag: 'ScreenLoaded', id: command.id, query: command.query, at, output })
        // A second read that the first's output rules out (no team, so no feed) is skipped, not failed.
        if (also.when !== undefined && !also.when(output))
          return yield* emit(driftedScreen(command, output, undefined) ?? { _tag: 'ScreenLoaded', id: command.id, query: command.query, at, output })
        const second = yield* connection.invokeEncoded(also.operation, also.input).pipe(Effect.result)
        if (second._tag === 'Failure') return yield* emit({ _tag: 'ScreenFailed', id: command.id, query: command.query, message: describe(second.failure) })
        const extra = yield* Schema.decodeUnknownEffect(Schema.Json)(second.success)
        yield* emit(driftedScreen(command, output, extra) ?? { _tag: 'ScreenLoaded', id: command.id, query: command.query, at, output, extra })
      }),
    ScreenAction: (command): Effect.Effect<void, unknown> =>
      Effect.gen(function* () {
        const result = yield* connection.invokeEncoded(command.operation, command.input).pipe(Effect.result)
        if (result._tag === 'Failure')
          return yield* emit({
            _tag: 'ScreenActionDone',
            id: command.id,
            operation: command.operation,
            text: describe(result.failure),
            isError: true,
            after: command.after,
            input: command.input,
            pollMs: command.pollMs ?? 0,
          })
        const output = yield* Schema.decodeUnknownEffect(Schema.Json)(result.success)
        yield* emit({
          _tag: 'ScreenActionDone',
          id: command.id,
          operation: command.operation,
          text: resultText(command.format, output),
          isError: false,
          after: command.after,
          input: command.input,
          pollMs: command.pollMs ?? 0,
        })
      }),
    Invoke: (command): Effect.Effect<void, unknown> =>
      Effect.gen(function* () {
        const input = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))(command.input).pipe(Effect.option)
        if (input._tag === 'None')
          return yield* emit({
            _tag: 'Invoked',
            operation: command.operation,
            text: 'The input is not JSON: write an object such as {"thread":"…"}.',
            isError: true,
            screen: command.screen ?? '',
            at: command.at ?? null,
          })
        const result = yield* connection.invokeEncoded(command.operation, input.value).pipe(Effect.result)
        if (result._tag === 'Failure')
          return yield* emit({
            _tag: 'Invoked',
            operation: command.operation,
            text: describe(result.failure),
            isError: true,
            screen: command.screen ?? '',
            at: command.at ?? null,
          })
        // The exposure's render spec: the same text `notre <group> <verb>` prints; a formatter spec is one more call.
        const spec = command.render
        const formatted =
          spec?._tag === 'Formatter'
            ? yield* Schema.decodeUnknownEffect(Schema.Json)({ operation: command.operation, input: input.value, output: result.success }).pipe(
                Effect.flatMap(payload => connection.invokeEncoded(spec.operation, payload)),
                Effect.flatMap(Schema.decodeUnknownEffect(RenderFormatterOutput)),
                Effect.map(renderedFromFormatter),
                Effect.option,
              )
            : undefined
        const rendered =
          spec === undefined
            ? undefined
            : spec._tag === 'Formatter'
              ? Option.getOrUndefined(formatted ?? Option.none())
              : renderOutput({ spec, output: result.success, input: input.value })
        const text = rendered === undefined ? (JSON.stringify(result.success, null, 2) ?? 'null') : rendered.lines.map(line => line.text).join('\n')
        // A plugin `/` command that `opens` a thread (a fork, a handoff): the answer names it, or says why it does not.
        const answer = Option.getOrElse(Schema.decodeUnknownOption(Schema.Json)(result.success), () => null)
        const opened = command.command === undefined ? Result.succeed(undefined) : ComposerCommands.opened(command.command, answer)
        yield* emit({
          _tag: 'Invoked',
          operation: command.operation,
          text: Result.isFailure(opened) ? `${text}\n${opened.failure.message}\nhint: ${opened.failure.hint}` : text,
          isError: Result.isFailure(opened),
          screen: command.screen ?? '',
          at: command.at ?? null,
          opened: Result.getOrUndefined(opened),
        })
      }),
  })
}

/**
 * Runs one command: the kernel operations it names, answering with messages. Failures become a message too (a banner
 * with the recovery hint, or a hidden feature when its plugin is missing); a defect (a local boot failure) is reported
 * the same way, so the UI never dies with the terminal in raw mode.
 */
export const runCommand = (connection: Connection, command: Command, emit: Emit): Effect.Effect<void> =>
  body(connection, command, emit).pipe(
    Effect.catchCause(cause => {
      if (Cause.hasInterruptsOnly(cause)) return Effect.void
      const error = Cause.squash(cause)
      if (command._tag === 'Connect') return emit({ _tag: 'ConnectFailed', message: describe(error) })
      return emit(failure(error, featureOf(command)))
    }),
    Effect.withSpan('tui command', { attributes: { command: command._tag } }),
  )

/** The stream behind a subscription, as messages. Ends quietly when its plugin is missing (the feature hides). */
export const subscriptionStream = (connection: Connection, subscription: Subscription): Stream.Stream<Msg> => {
  const source: Stream.Stream<Msg, unknown> = (() => {
    return Match.valueTags(subscription, {
      Threads: (): Stream.Stream<Msg, unknown> => Stream.map(connection.stream(threadsWatch, {}), (event): Msg => ({ _tag: 'Threads', event })),
      // Bounded: opening a thread reads its newest page, and the snapshot's `earlier` pages backwards from there.
      Messages: (subscription): Stream.Stream<Msg, unknown> =>
        Stream.map(connection.stream(messagesWatch, { thread: subscription.thread, tail: olderPage }), (event): Msg => ({
          _tag: 'Messages',
          thread: subscription.thread,
          event,
        })),
      AgentEvents: (subscription): Stream.Stream<Msg, unknown> =>
        Stream.map(Stream.filter(connection.stream(agentEvents, { threadId: subscription.thread }), isAgentProgress), ({ event }): Msg => ({
          _tag: 'Agent',
          thread: subscription.thread,
          event,
        })),
      Run: (subscription): Stream.Stream<Msg, unknown> =>
        Stream.flatMap(connection.stream(runsWatch, { runId: subscription.runId }), (entry): Stream.Stream<Msg> => {
          if (entry.event._tag !== 'Lifecycle') return Stream.empty
          const msg: Msg = { _tag: 'RunState', runId: subscription.runId, state: entry.event.state, reason: entry.event.reason }
          return Stream.make(msg)
        }),
      Generations: (): Stream.Stream<Msg, unknown> =>
        connection.generations === undefined
          ? Stream.empty
          : Stream.map(connection.generations, generation => ({ _tag: 'Generation', id: generation.id }) as const),
      // One read after each interval, sequentially: the action already read once, a slow operation never overlaps its
      // next read, and closing the view interrupts the stream.
      Poll: (subscription): Stream.Stream<Msg, unknown> =>
        Stream.mapEffect(Stream.drop(Stream.tick(`${subscription.everyMs} millis`), 1), () =>
          Effect.gen(function* () {
            const result = yield* connection.invokeEncoded(subscription.operation, subscription.input).pipe(Effect.result)
            const text =
              result._tag === 'Failure'
                ? describe(result.failure)
                : resultText(subscription.format, yield* Schema.decodeUnknownEffect(Schema.Json)(result.success))

            return {
              _tag: 'ScreenActionDone',
              id: subscription.screen,
              operation: subscription.operation,
              text,
              isError: result._tag === 'Failure',
              after: 'result',
              input: subscription.input,
              pollMs: subscription.everyMs,
              patch: subscription.patch,
            } satisfies Msg
          }),
        ),
    })
  })()
  return source.pipe(
    Stream.catchCause(cause => {
      if (Cause.hasInterruptsOnly(cause)) return Stream.empty
      return Stream.make(failure(Cause.squash(cause), undefined))
    }),
  )
}
