---
readme: plugins/agent-loop/README.md
screenshots: apps/web/artifacts/desktop-10-steer-queued.png, apps/web/artifacts/desktop-context-01-breakdown.png, apps/web/artifacts/desktop-context-02-plan-mode.png, apps/web/artifacts/phone-context-02-plan-mode.png, apps/web/artifacts/phone-11-steer-applied.png
recordings: apps/cli/artifacts/repl-steer.txt, apps/cli/artifacts/repl-plan.txt, apps/cli/artifacts/questions-list.txt
---

The native agent loop: a durable turn that builds the prompt, streams the model, runs tool calls as operations and repeats; steering, plan mode, compaction, context breakdown, the ask-the-user question card and turn summaries.

## Use cases

1. **Steer an agent mid-turn**: type while it works; the message is queued and applied at the next step, recorded on the run so a replay applies it again.
2. **Plan before acting**: plan mode offers the model queries only and makes it propose a plan you approve before any edit (`agent.plan.approve`, `/plan approve`, the web Approve plan button).
3. **Let the agent ask before it guesses**: `questions.ask` posts one or several questions (each with options, single or multi select, free text, an optional header and a sandboxed HTML preview) and the turn waits; a batch renders as one form in the web timeline (`questions.batch` reads a call's questions), it reaches you as an inbox row, a card under the tool row, `notre questions list` / `notre questions answer` and an MCP tool, Claude Code's `AskUserQuestion` and Codex's `request_user_input` ride the same questions, and an unanswered question expires with a note the model can act on. The question stores where it was asked, so its card still finds it in a long thread; a chat reply only proposes an answer (`questions.proposeAnswer`) until you confirm it, and the agent can withdraw its own open question (`questions.withdraw`) when the answer no longer matters.
4. **See what fills the context**: the context breakdown shows tokens per instructions, history and tools, and the turn summary folds a turn's tool calls into one line with counts and timing.

## Key settings

1. `agent-loop.mode`: start turns in build mode or plan mode.
2. `agent-loop.maxSteps`: model calls per run before the loop stops; unset means no cap, so a turn runs until the model stops and the budgets plugin bounds the spend; an agent may set its own.
3. `agent-loop.questions`: the ask-the-user tool (`enabled`, `defaultTimeoutSeconds` 30 min, `pollMillis`); `{ enabled: false }` removes it.
4. `agent-loop.modelRoute`: Use for new threads, the route a thread a person starts runs on when nothing names one; `notre setup` fills it. The retired `agent-loop.defaultModel` moves into it when the installation loads.
5. `agent-loop.compaction`: compact automatically before a prompt outgrows the context window.
