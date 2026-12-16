# How should a thread timeline say which subagent reported what, why a tool call failed, and what a finished turn did — without making a person open the same thing twice?

Owner screenshots, 2026-12-16: six stacked `1 subagent reported back 20:39` rows naming no subagent or outcome; five identical
`1 subagent reported back · 1 failed 18:02` rows; and `Worked for 57m 26s · 21 tool calls · 2 failed` opening to a closed
`Ran 18 commands, called 3 tools · 2 failed` group, so reading any failure took two disclosures and even then said only
"Failed". The same round: the composer's `3 subagents ↗` row opened a separate Subagents page of raw task prompts and
monospace result excerpts, while the richer compact subagent rows never appeared in the thread's right context cards.

## 1. References

| Reference                                                                                                                        | What it does                                                                                                                                                                                  | What we took                                                                                                        |
| -------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| GitHub Actions workflow run summary                                                                                              | A run lists its jobs with a status glyph, the job's name and its duration; a failed job opens straight to its failed step, where the command and the first error line sit together _(recall)_ | Status glyph + title + outcome + one-line error on the same row; an expanded turn draws its steps, no inner summary |
| Linear activity and sub-issues                                                                                                   | Activity groups consecutive events into one row per actor with a one-line summary; sub-issues list each item with a state mark and an open link _(recall)_                                    | Consecutive reports group into one row; every reported subagent is one row with its title, state and open thread    |
| Claude Code and Codex background-agent notifications                                                                             | An agent finishing posts a notification naming the agent, its outcome and a result preview; the agent's list shows live step/timer while it runs and an open action _(recall)_                | Subagent rows carry title, live step or outcome, model, elapsed time and their own ↗; the card names running counts |
| DSH/dshfiles Live work dock and subagent rows (`plugins/delegation/src/ui/turn-subagents.ts`, `subagents-display-2026-12-11.md`) | One 32 px row per subagent: glyph by state, name, outcome, model, time, own ↗; running first, finished counted                                                                                | The shared `subagent-list.ts` row anatomy used by the composer's expanded list and the context column card          |
| VS Code activity peek and right-side cards                                                                                       | The right side shows the same compact row the main surface draws, counts folded into the header, active items first _(recall)_                                                                | The Subagents context card: running and finished counts in the summary, active rows with live step and elapsed time |

## 2. What was built

1. **Reports** (`plugins/delegation/src/ui/results-notice.ts`): one summary line, then one row per subagent by title,
   outcome (`Done` / `Failed` / `Stopped`) and one-line result; a failed child says why from the run's `reason` (else its
   last words, else "ended without a message"); a press opens the child's thread. Consecutive report parts merge into one
   row through a declared `SlotItem.group` option (`timeline.ts` `groupParts`), so the timeline stays domain-free.
2. **Reported once** (`plugins/delegation/src/plugin.ts`): `delegation.report` skips children whose row is already
   reported, so a replayed trigger delivery or a retry of the failed wake posts no duplicate message.
3. **Folds** (`plugins/threads/src/ui/timeline-component.ts`): an open fold whose only child is one `Calls` group draws
   that group's lines directly under the turn header, with no second disclosure; more than one child keeps the group
   head.
4. **Failed calls inline** (`plugins/threads/src/ui/timeline.ts` `TimelineRead.shortError`, component rows): a failed
   call line reads `Failed · <short error>` after its command; a failed tool row carries `data-part="tool-error"`.
5. **Subagents in place** (`plugins/delegation/src/ui/subagent-rows.ts`, `subagent-list.ts`): the dock line expands the
   thread's subagents in place — active first, recent five then Show more, each row opening its thread or its CLI call;
   `delegation.threadSubagents` returns running and finished counts. The Subagents panel is demoted (no line opens it).
6. **Subagents card** (`plugins/delegation/src/ui/subagents-card.ts`, `context.card:<card>` slot body in the context
   column): summary `2 running · 3 finished`, body the shared active rows with live step, model, elapsed and ↗.

## 3. Gaps and unverified

1. No visual council round ran: this executor runs on the M4 orchestration host, where dev servers and screenshots are
   forbidden; the reference cells are recalled behaviour, not captured images. Screenshots and a council round stay due
   before this UI is called finished (plans/17-verification-debt.md).
2. `plugins/delegation/features.json` (`report-notice`, `stack-rows`) and the marketplace projection still describe the
   old notice and the Subagents panel fallback; refresh them with the generated marketplace data on the fleet.
3. The Subagents panel still exists (demoted): reachable from the palette, it keeps its old raw cards.
