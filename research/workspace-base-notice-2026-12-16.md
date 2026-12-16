# How should a tool start a thread when the repository's local main is conflicted or ahead, without failing the send? (2026-12-16)

Owner, 2026-12-16: starting a new thread failed on its first send with a raw red error because local `main` was
conflicted (`jj log -r main` failed: ``Name `main` is conflicted``). Owner: "this shouldn't happen ever, we need to
handle this situation properly". Ran `ask-rephrased` (neutral need, nothing of ours shown) with fresh CLI seats
(Claude Opus 5.5, GPT 6.3 Astra, DeepSeek 4.1 Flash), then `replicate-best` and `ask-council` on the default.

## The neutral question (round 1, sent to three seats)

A developer tool gives every conversation/thread its own isolated git-style working copy (a worktree or VCS workspace)
created automatically from the repository's main line before the first message is sent. The underlying VCS can have a
valid local main bookmark plus a remote-tracking main (origin/main). Sometimes the local main bookmark becomes
conflicted (local commits landed directly on it, or a fetch raced with a local move) or sits ahead of origin with
unpushed commits. Today creating the isolated working copy fails, the first message is rejected with a raw VCS error,
and the person has to stop and repair the repo by hand.

Requirements: starting a new conversation must never fail because of the repository's local main bookmark state; it
should quietly start from the trustworthy main line (the remote-tracking tip) when local main is conflicted or ahead.
When the repository really needs human attention, show a calm, non-blocking, inline notice with a one-click fix (and a
way to dismiss/keep the local state), never a modal or a wall of VCS error text. The user's first message must always be
kept and sent. Agents must also be prevented from moving the local main bookmark in ad-hoc shell commands, because
changes land through a queue.

Ask: 2–4 best products for this kind of "ref is conflicted or diverged, keep user moving with a calm inline notice and
one-click repair"; what to copy/skip; the usual way to make base resolution robust and what the notice should say and
offer; one idea we would not think of.

## Round 1 answers (as they came, condensed to their claims)

### Seat A — Claude Opus 5.5 (knowledge only)

1. References: GitHub Desktop (inline banner with Pull origin / Fetch / Force push when diverged, never a modal), jj
   (conflicted bookmark stays `main??` while `main@origin` stays trustworthy; conflict is data, fix later), Dropbox
   (never block a save, keep both versions, resolve later).
2. Copy GitHub Desktop's inline banner with one primary action and plain language; skip force-push as a one-click option.
   Copy jj's separation of local and remote refs and conflicts as data; skip jargon like `main??`. Copy Dropbox's never
   lose input; skip silent duplicate copies.
3. Save the first message to durable storage before any VCS work; try a short fetch and continue on failure; pick base
   order `main@origin` if it exists, else non-conflicted local `main`, else last good base; classify local main as
   in sync/behind/ahead/conflicted/missing and store it without throwing; create the workspace from the chosen commit ID,
   retry once, then send without a workspace and flag; show the notice only for ahead/conflicted with "Started from
   origin/main. Your local main has 3 unpushed commits (or: has a conflict). [Reset local main to origin] [Keep as is] ×".
4. Idea: enforce main protection in the VCS too (a git `reference-transaction` hook or jj `immutable_heads()`),
   because regex over shell commands misses aliases, scripts and tools.

### Seat B — GPT 6.3 Astra (knowledge only)

1. References: GitHub Desktop (contextual branch status, explicit recovery actions), VS Code (unobtrusive status,
   expandable technical details), Dropbox (preserve conflicting work, keep syncing, explain afterward), Linear (calm
   notices, optimistic submission, automatic retry). Skip modal-heavy conflict resolution, cryptic Git terminology and
   notification clutter.
2. Copy GitHub Desktop's branch status/recovery, VS Code's details behind a collapsed disclosure, Dropbox's preservation
   and Linear's calm retry; skip hiding actionable failures for long.
3. Persist the first message immediately with an idempotency key; resolve `main@origin` and local `main` independently
   to immutable commit IDs; classify by ancestry (equal/behind/ahead/diverged/conflicted/missing → workspace base is
   remote for all but conflict/diverged get a repair notice); create from the selected commit ID, never an ambiguous
   bookmark expression; dispatch the persisted message automatically; keep repair separate from workspace creation.
   Notice: "Your local main has 3 unpublished commits. This conversation started from origin/main. Your work is safe.
   [Back up and realign main] [Keep local main] [Details]".
4. Idea: have the landing queue publish a dedicated workspace-base ref every conversation starts from, making local
   main irrelevant to startup and repair optional housekeeping.

### Seat C — DeepSeek 4.1 Flash (knowledge only)

1. References: Jujutsu (conflicts as ordinary data, mutable main as a flaw), Graphite (trunk reconciliation, merge queue,
   preserve-before-restack), Sapling (clear ancestry).
2. Copy jj's conflict-as-state and operation undo; skip its mutable-main workflow. Copy Graphite's trunk reconciliation
   and merge queue; skip mandatory SaaS/stacking. Copy Sapling's clarity.
3. Accept and durably store the message first; fetch remote main into a private ref, verify against remote-tracking tip,
   create worktree from exact commit ID; remote tip wins when local main conflicted or ahead; never rewrite local main to
   create a workspace. Notice: "Local main has unpushed or conflicting changes. New chats use origin/main." Offer
   "Keep my commits and use origin/main" (save local commits to a rescue branch, compare-and-swap local main, then start)
   plus "Keep local state" dismiss. Enforce main protection in the shell wrapper/sandbox, not prompts; agents submit
   through the queue.
4. Idea: decouple chat creation from VCS hydration — create the thread and show the message immediately, build the
   worktree asynchronously from a verified commit.

## Where they agree, and what we took (replicate-best)

| Element                               | Best reference                                    | notrecode before                                                                   | Verdict                                                                                                   |
| ------------------------------------- | ------------------------------------------------- | ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Never fail the send                   | Opus/Flash (persist message first)                | message posted after workspace create in `SendMessage`; base conflict aborted send | **copy**: post message before workspace work                                                              |
| Base resolution order                 | Astra/Opus (remote tip wins, immutable commit id) | local `main` only; conflicted across lines refused                                 | **copy**: `main@origin`, else `trunk()`, else settle local conflict to newest head; create from commit id |
| Never mutate local main during create | Flash/jj                                          | same-line conflict already settled local main; across-line errored                 | **adapt**: leave local main untouched when a remote tip exists                                            |
| Calm inline notice                    | GitHub Desktop / Linear                           | raw red VCS error in the composer                                                  | **copy**: existing inline thread-body notice pattern (`missing-workspace.ts`), `role=status`              |
| One primary fix + keep                | GitHub Desktop / Opus                             | none                                                                               | **copy**: "Reset main to origin" (backup first) + "Keep local main" hides for visit                       |
| Preserve local work                   | Dropbox / Astra/Flash                             | local commits only reachable in graph                                              | **copy**: `keep/<base>-<short>` bookmarks before moving main                                              |
| Repair separate from create           | Astra                                             | repair inside create                                                               | **copy**: `workspaces.base` query + `workspaces.repairBase` mutation                                      |
| Agent cannot move local main          | Opus/Flash                                        | only destructive git guard                                                         | **adapt**: `shell.run` admit guard on jj/git main mutations and pushes                                    |
| Dedicated workspace-base ref          | Astra idea                                        | —                                                                                  | **skip for now**: larger change; `main@origin`/`trunk()` is the same trustworthy tip today                |

## Default built

1. `plugins/workspace/src/base.ts`: `resolveJjBase` picks an immutable commit id for `jj workspace add`, records the
   requested base when clean or the remote-tracking selector (`main@origin`, else `trunk()`) when local main is
   conflicted or ahead/diverged, and with no remote settles a conflict to its newest head. `inspectJjBase` reports the
   state read-only; `repairJjBase` backs up local-only targets under `keep/<base>-<short>` bookmarks and points local
   base at the remote tip.
2. `plugins/workspace/src/workspaces.ts`: creation uses `resolveJjBase`; new `workspaces.base` query and
   `workspaces.repairBase` mutation (admin).
3. `plugins/workspace/src/ui/missing-workspace.ts`: the same thread-body notice island shows the base notice with one
   press to reset local main, or keep it for this visit; no new island module, no page-layout change (reuses the
   existing inline notice styling).
4. `plugins/threads/src/ui/thread-view-part.ts`: `SendMessage` stores the message before workspace creation.
5. `plugins/workspace/src/local-main-guard.ts`: refuses shell commands that move/create/delete local `main`, rebase or
   squash main, or push it, naming `landing.enqueue`.

## Council validation of the default

Round 1 on the default: Claude Opus 5.5 6.5/10, GPT 6.3 Astra 6/10, DeepSeek 4.1 Flash 7/10. Every seat flagged the same
shape as right (start from `main@origin` from an immutable commit id, leave local `main` untouched, calm inline notice
with one press, message never unsent, guard agents), and ranked the same blockers. Folded in before landing:

1. **`main@origin` leaking into later landing.** `baseBookmarkName` / `localBaseBookmark` in the workspace
   contracts separate the recorded start selector from the local bookmark the queue lands on: integration, stack landing,
   pushes and fetches use `main`, the landing board and queue targets show `main`, so a fallback-base thread batches and
   lands like any other.
2. **Repair losing references or racing a landing.** `uniqueCommits` now counts `::left ~ ::right`, fails instead of
   reading zero, a conflicted bookmark with no readable target refuses rather than resetting, and the repair re-reads
   local `main` before moving it and refuses if it changed.
3. **One press repairing unrelated repositories.** `workspaces.repairBase` takes the `project` from the notice and repairs
   only that repository; the UI sends `model.base.project`.
4. **Explicit side bookmarks stealing trunk.** `trunk()` fallback only applies to the plugin's base or `main`; an explicit
   `feature` base only looks at `feature@origin`. Behind-origin `main` now also starts from the remote tip.
5. **No-remote conflict moving main.** The settle now backs up every side that is not an ancestor of the winner under
   `keep/<base>-<short>` before moving the bookmark.
6. **Notice wording.** The notice says `This thread started from …` only when the workspace's recorded base is the
   remote selector, else `New threads start from …`; the button says `Back up and reset main`; `Keep local main` hides it
   for the visit.
7. **Guard false positives and gaps.** `git branch feature main`, `git branch --contains/--merged main` stay allowed;
   jj short bookmark actions, `jj squash -t main`, `jj abandon/describe/duplicate main`, and `--bookmark=main` are caught.

Left open and written down rather than hidden: the shell guard stays textual over `shell.run` (a CLI runtime's own shell,
scripts, aliases or `jj undo` can bypass it; a ref-hook or operation-boundary guard is the backstop), a posted message
whose workspace setup fails stays in the thread without a run (it is never unsent, but needs an explicit retry), and a
concurrent external landing between the repair's final read and its bookmark write is narrowed by the re-read, not
locked against the queue.

## Not done yet

1. No browser screenshots of the notice: no dev server runs on this Mac (executor rule 1), so proof is the Effect UI
   scene test plus the real-jj repository tests; visual council screenshots remain open.
2. Git repositories do not get the notice or base fallback (only jj bookmarks have conflicted state here).
3. A per-project persisted dismissal for `Keep local main` (today it hides for the visit).
