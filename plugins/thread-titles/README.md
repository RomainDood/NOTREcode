# @notrecode/thread-titles

Generated thread titles. After the first answer in a thread a person started, or in a subagent's own thread still carrying its generic title, the cheapest model this installation can call names the thread in a few words ("Fix the OAuth login redirect" instead of "the login page loops back to /login after the google…"). Ported from DSH's `dsh-session-title` with its first-prompt provider (MIT, © 2026 DeepSeek): the same instruction and answer parsing, adapted to read the start of the first answer too.

A built-in, **off by default**: every new thread would spend a model call on its own. Turn it on with `notre plugins enable thread-titles` or its switch in Settings › Plugins. Until then every surface (web, TUI, `notre chat`, `notre -p`, the REPL) titles a new thread from its first message with the same rule, `ThreadTitles.fromMessage` in `@notrecode/threads/titles`.

## Operations

| Operation              | Kind     | Exposed | Notes                                                                                                                                                                                                                                                              |
| ---------------------- | -------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `threads.retitle`      | mutation | no      | `thread`, `answer` (the first answer's message id) → `{ title, renamed, skipped }`; what the plugin runs after each early agent answer, with the rules below. `skipped`: `not-first-answer`, `not-started-by-a-person`, `named`, `renamed-meanwhile`, `same-title` |
| `threads.suggestTitle` | mutation | no      | `thread`, optional `model` → `{ title, suggestedBy, model, costMicros }`; renames nothing. Fails with `ThreadTitleUnavailable` (no message, no model), `ThreadTitleRefused` (no title in the answer), `ModelError`                                                 |

## When a thread is retitled

1. Once, on the first agent message with text in the first 50 messages of the thread (`threads.retitle`).
2. Only a thread a person created, or a subagent's own thread (linked `subagent` or `delegation` under its parent): a fork, an import or another thread an agent started keeps its name.
3. Only while the title is still `ThreadTitles.fromParts(first message)` or the generic `Subagent` for a subagent thread: a thread created with its own title (`notre chat --title`, a backlog item, a named delegation) or renamed by a person keeps it. The title is read again just before the rename, so a rename made while the model answered wins too.
4. A failure (no model, a refused answer, a provider error) logs one warning and keeps the first-message title.

## Replacing the title source

```ts
contribute(threadsSuggestTitle).impl({ name: 'local', overrides: ['thread-titles/model'], run: suggestLocally })
```

## Settings

1. `thread-titles.model`: the model a title is asked of (`provider/model`); the cheapest available one when unset.
2. `thread-titles.maxOutputTokens`: output tokens one title may spend, 16–4000, default 200.
