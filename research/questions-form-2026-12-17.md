# Agent question forms: how good harnesses ask and batch questions

Date 2026-12-17. Question: an agent needs to ask one or several questions (choices single or multi, plus free text)
and the person answers in one inline form. We studied t3code, dshfiles and DSH's native question UI, then replicated
the batch form on notrecode's existing `questions.*` system.

## References

1. **t3code** (`https://github.com/pingdotgg/t3code.git`, shallow clone at `/tmp/t3code`, commit `0cb3352d`):
   - `apps/web/src/components/chat/ComposerPendingUserInputPanel.tsx`: a composer banner card for a `user_input_request`.
     One question at a time with a `1/4` counter (`ComposerBanner.Count`), header (`activeQuestion.header`) as a muted
     eyebrow beside the counter, question text, radio/checkbox rows with 32 px-ish density (`py-1.5`, `gap-2.5`,
     rounded-md), a `Kbd` hint per option (`1`–`9`, Alt/Control digit while the composer holds focus), single-select
     auto-advance after 200 ms, a collapse toggle and a dismiss control. The composer's own field is the free-text
     "Other" answer; option `preview` renders under the choice as Markdown.
   - `apps/web/src/pendingUserInput.ts`: `derivePendingUserInputProgress` returns `activeQuestion`, `selectedOptionValues`,
     `customAnswer`, `answeredQuestionCount`, `isLastQuestion`, `isComplete`; answers are kept per question id and the
     batch submits only when `buildPendingUserInputAnswers` returns non-null.
   - `apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts` (`claudeUserInputQuestions`, `claudeSdkUserInputAnswers`,
     the `toolName === "AskUserQuestion"` branch): Claude Code's built-in question tool arrives on the SDK's
     `canUseTool` channel as `questions: [{ question, header, options: [{ label, description, preview? }], multiSelect? }]`
     and is answered by `behavior: "allow"` with `updatedInput: { questions, answers }`, where `answers` maps the
     question text to the picked labels and typed text joined with `", "`.
2. **dshfiles** (`~/dev/dshfiles`, MIT): `plugins/@dshfiles/user-questions/src/native/QuestionComposer.tsx` +
   `draft-store.ts` + `contract/slots.ts`, and `plugins/@dshfiles/agent-questions/README.md`.
   - DSH's native `ask_user_question` takes a `questions` array (`AskUserQuestionItem`: `question`, `header`, `options`,
     `multiSelect`, `detail`, `intent`). The composer card shows one question at a time with a footer pager
     (`1 / N`, chevron prev/next, hidden for a single question), `Skip`, and `Next`/`Submit`; every question is answered
     or explicitly skipped before the final Submit. Options draw as radio rows with a number shortcut (`aria-keyshortcuts
     1..9`) or checkbox rows for multi-select, a recommended suffix renders as a badge, and the free-text row sits last
     with an edit icon (inline with options, a framed textarea when there are none).
   - The draft store persists per question (`selected`, `custom`, `skipped`) across a remount; a batch is one request
     answered by one structured answer batch (`QuestionAnswer = AskUserQuestionAnswer`).
   - `agent-questions` routes subagent/revisioned questions through a durable row and an inbox wakeup, not a prose
     message; the timeline card and the inbox answer the same record.
3. **DSH native user-questions** (`~/dev/dshfiles/node_modules/@deepseek-ai/dsh-user-questions`): the host holds an
   open `user-questions/request` waterfall until the card settles, and an answer batch is validated against the asked
   ids, offered labels, single vs multi and custom text before delivery.

## What each does

| Element                       | Best reference            | What notrecode had                                | Verdict                                                                                         |
| ----------------------------- | ------------------------- | ------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Several questions in one call | t3code / dshfiles         | `questions.ask` took one `question`               | copy: `questions: [...]` batch, one row per question, one wait on all                           |
| One form for a batch          | t3code, dshfiles          | one card per single question tool call            | adapt: timeline card reads `questions.batch` and draws one pager form                           |
| Progress `1 / N`              | t3code, dshfiles          | none                                              | copy: muted header row with `n / N` counter                                                     |
| Question header               | t3code, dshfiles          | none                                              | copy: optional `header` on each question, drawn as the muted label                              |
| Choices single/multi          | our `QuestionAnswer.form` | existing radios/checks, 32 px rows, 44 px phone   | reuse: kept our tokens and form body; added `QuestionAnswer.fields`/`actions`                   |
| Free text                     | our form                  | textarea under choices                            | reuse: same textarea, trimmed custom answer                                                     |
| Skip per question             | dshfiles                  | one Skip per question record                      | copy: batch Skip marks the current question skipped and advances; Submit sends skips            |
| Submit / Next / Back          | dshfiles                  | single Answer/Skip                                | copy: `Back`, `Skip`, `Next` on non-last, `Submit` on last when every question resolved         |
| Single-select auto-advance    | t3code                    | none                                              | skip: explicit Next avoids surprising keyboard/test flows for now                               |
| Collapse / dismiss            | t3code                    | none                                              | skip: the card is already compact and lives under the tool row; no modal                        |
| Claude Code `AskUserQuestion` | t3code                    | treated as a permission ask / denied in `dontAsk` | copy: parse on `can_use_tool`, ask via `questions.ask`, answer `allow` + `updatedInput.answers` |
| Codex `request_user_input`    | t3code                    | asked one question at a time, N approval waits    | copy: one batch call, answers by id                                                             |
| CLI / MCP                     | our system                | single-question flags; `--input` for arrays       | keep: `notre questions ask --input` passes the batch; per-question ids answer from CLI/MCP      |

## What none of them do that notrecode needs

1. A batched question that survives a server restart and a resumed turn: the call key and stored rows re-attach the
   same batch by run, thread and question texts (`questions.ts`), and a subagent's batch relays once to its top thread.
2. One record type read by every surface: timeline card, Questions panel/board, inbox notice (one row per batch),
   `notre questions list|batch|answer`, MCP tools and the TUI all read the same rows.
3. A question answered by a chat reply is only a proposal until confirmed (`questions.proposeAnswer`), and answering
   never posts a second chat message (`questions-answer-authority`): the waiting call returns the answers and the store
   keeps them.

## Verification notes

- No reference screenshot of t3code's or DSH's card was available offline; the anatomy above comes from reading the
  source files named above (code, not recall).
- The replicated form is proven by `plugins/agent-loop/test/question-card.effect.test.ts` (batch scene, pager, submit
  and skip), `plugins/agent-loop/test/questions-batch.test.ts` (store, wait, batch query, auto-posted timeline row,
  Claude AskUserQuestion row reuse, one inbox row) and the scratch-instance screenshots
  `apps/web/artifacts/questions-batch-desktop.webp` and `apps/web/artifacts/questions-batch-phone.webp` (scripted
  instance, desktop 1280 and phone 390, stopped afterwards).

## Council

Rounds: 2 (read-only code council: Claude Opus 5.5, GPT 6.3 Astra medium, DeepSeek 4.1 Flash high).

| Seat           | Round 1 | Round 2 |
| -------------- | ------- | ------- |
| Claude Opus    | 7/10    | 7/10    |
| GPT Astra      | 5/10    | 7/10    |
| DeepSeek Flash | 6/10    | 7/10    |

Round 1 findings folded in: external harnesses get the inline timeline row (`questions.ask` posts and anchors its own
ToolCall row when the harness did not, and reuses Claude Code's `AskUserQuestion` row with a card slot); batch reads
check thread `readable()` and `byCall` rejects another thread's question; same-prompt batch siblings are not withdrawn
as repeats; partial submit reloads and merges the batch; batch inbox notices carry no one-press chips; Claude blank
questions keep answer order; headerless batch no longer prints the prompt twice; skip state persists across a remount;
wait wakes before re-reading; inserts are transactional.

Round 2 findings folded in: cross-batch repeat withdrawal only withdraws the matching row (not its unrelated
siblings); CLI question cleanup matches any question of the batch; batch drafts survive a failed submit; replay keys
serialize the question list; batch expired/withdrawn notes stay actionable.

Deliberate gaps left, written here: the pre-release break of the old `{ question }` input (no compat shim per repo
policy; legacy stored rows and keys still read back); no 1–9 keyboard shortcuts or single-select auto-advance; batch
proposals hidden; TUI steps through a batch question by question; Claude duplicate question texts collapse in its own
answers map; Claude `AskUserQuestion` under a live full-access/`dontAsk` CLI is unverified (no tokens spent).
