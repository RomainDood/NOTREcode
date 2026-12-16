# @notrecode/workspace

One workspace per thread, beside the project, so parallel agents never edit the same checkout. The thread's work can be
snapshotted, inspected, integrated onto the base bookmark and removed, and the file and shell tools resolve paths in the
thread's workspace automatically. A project that spans several repositories gets one worktree per repository in the same
thread workspace, on the thread's branch: one turn edits them all, and every operation reports per repository.

## Operations (`@notrecode/workspace/contracts`)

| Operation                    | Kind     | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ---------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workspaces.create`          | mutation | `jj workspace add <dir> --name thread-<id> -r <base>` for a thread and records it. Default directory `<project>/../<project name>-threads/thread-<id>`, default base `main`. A thread gets one workspace.                                                                                                                                                                                                                                                                                                                                                                                |
| `workspaces.get`             | query    | The thread's recorded workspace, or `WorkspaceNotFound`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `workspaces.list`            | query    | Every recorded workspace, oldest first, optionally only one project's.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `workspaces.status`          | query    | `jj status` in the workspace plus the revisions above its base (newest first, empty working-copy changes included).                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `workspaces.diff`            | query    | `jj diff --git --from <base> --to @` in the workspace: everything the thread changed, as a git patch. `maxBytes` (default 60000; the JJ runner keeps at most 64 KiB) cuts at a file boundary and sets `truncated`. The reviews plugin's default `reviews.changes` reads it.                                                                                                                                                                                                                                                                                                              |
| `workspaces.revision`        | query    | `{ thread }` → `{ changeId, commitId }` of the workspace's `@` (git `HEAD`), read with `jj log` after a working-copy snapshot (the file tools never tell JJ, so a read without one returned the commit before the turn's edits; +10 to 40 ms on the NOTREcode repository), one entry per member repository. Run records store it per agent model step ([runs](../runs/README.md#replay-and-run-records); `plugins/agent-loop/test/workspace-revision.system.test.ts`).                                                                                                                   |
| `workspaces.snapshot`        | mutation | `jj describe -m <message>` on the current change, then `jj new`: the described revision is what integrate lands.                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `workspaces.integrate`       | mutation | Rebases the workspace's revisions onto its base, reports the conflicts inside the thread's own range, then advances the base bookmark when it is clean and the base is a local bookmark. Never pushes or fetches. `description` is given to each revision being integrated that has none (the backlog fills it with `b:<id> <title>`). `land: false` stops after the rebase; `expectedBaseCommits` refuses a base that moved; the result reports `baseCommits`/`baseMoved`.                                                                                                              |
| `workspaces.stack`           | mutation | Stacks several threads' revisions in order on one scratch bookmark that starts at the base (a batch's staging ref), so a single gate run sees all of them. Each unit is rebased onto the previous unit's tip; a unit whose rebase conflicts is moved back onto the base and reported with its conflicts, and an empty unit reports `upToDate`. `from` names the revision a unit currently sits on (the base by default), which is how a batch restacks the units behind a culprit. The base itself never moves. JJ only: a multi-repo project or a git base is refused with the way out. |
| `workspaces.stackLand`       | mutation | Advances the base bookmark to one revision of a stack, and only that: the caller's gate result decides what lands. `expectedBaseCommit` refuses a base that moved since the stack was built (`baseMoved: true`, nothing landed).                                                                                                                                                                                                                                                                                                                                                         |
| `workspaces.stackDrop`       | mutation | Deletes the scratch bookmark a stack was built on, leaving every revision where it stands: what a batch does on its way out, success or failure. An absent bookmark reports `dropped: false`.                                                                                                                                                                                                                                                                                                                                                                                            |
| `workspaces.remove`          | mutation | `jj workspace forget`, delete the folder and drop the record (and its port slot). Requires `confirm: true`; refuses unintegrated work unless `force: true`.                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `workspaces.forgeInspection` | query    | What a forge would publish from the workspace: its GitHub origin split into owner and repository, its single current bookmark, whether the working copy is empty, and the base it branched from. No remote URL and no credential, so the result is safe to show or log. A multi-repository workspace reports `supported: false`.                                                                                                                                                                                                                                                         |
| `thread.pullRequest.open`    | mutation | Publishes the workspace branch as a GitHub pull request: `{ thread, title, body?, head?, base?, confirm: true }`. Off unless `workspace.pullRequests.secret` names a token. Refuses uncommitted changes, a missing origin, an unpushed branch and a branch that already has an open pull request. Never pushes, never opens a second one.                                                                                                                                                                                                                                                |
| `thread.pullRequest.list`    | query    | The repository pull requests, optionally one branch one and filtered by state. Read-only; needs the same configured token.                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `workspaces.recipe`          | query    | The effective workspace recipe: `.notrecode/workspace.json` plus `.worktreeinclude` copy patterns, the workspace's port slot and resolved ports, the environment to export to setup commands and to `processes.start`, and the untracked files the recipe copies. Works as a preview before create when `project` is given.                                                                                                                                                                                                                                                              |

It also contributes an `impl` of `@notrecode/tools-core`'s `workspace.root` (query), so `fs.*`, `shell.run` and any other
tool that asks for the workspace root run inside the calling thread's workspace. A `finalize` on `workspace.readRoots`
adds the other workspaces of that repository (`jj workspace list`), so a read (and a link preview in the thread) reaches
a file a helper left in its own workspace; the read roots' closed hidden folders and `.env` files still apply, and writes
and the shell stay in the thread's workspace.

The thread header's workspace chip has a Land button beside it ("↑ N to land", hidden at 0) and a "Land into <base>…" menu row: both run `workspaces.integrate` after a confirmation that lists the revisions about to move, then say what landed or which revisions conflict. The palette and agents reach the same write through the `page.workspace.land` command (human-only, destructive).

Every error is a `Schema.TaggedError` with a recovery `hint`: `JjCommandFailed`, `WorkspaceNotFound`, `WorkspaceExists`,
`WorkspaceMissingDirectory`, `WorkspaceProjectNotFound`, `WorkspaceHasChanges`,
`WorkspaceStorageFailure`, `WorkspaceIoFailure`, `WorkspaceRecipeInvalid`, `WorkspaceSetupFailed`,
`WorkspaceStackUnsupported` (a batch over a multi-repo project or a git base). A destructive call without `confirm: true` is rejected by the kernel as `InvalidInput` (the field is `Schema.Literal(true)`).

## The VCS seam

`src/vcs-backend.ts` declares `VcsBackend`: the verbs a thread workspace runs over one repository whichever VCS it is —
`status`, `diff`, `log`, `revision`, `snapshot`, `changedFiles`, `exactChangedFiles` and `trackedFiles`. `src/vcs-jj.ts`
implements it over the `jj` runner and `src/vcs-git.ts` over the `git` one, so a workspace read or snapshot never branches
on `repo.vcs`. A workspace's lifecycle stays with its own backend: creating a jj workspace, rebasing onto a base bookmark
and stacking threads have no git counterpart, and the VCS graph keeps its richer per-VCS queries (`src/vcs-history.ts`).

## Pull requests (opt-in)

Publishing is off until the installation names a token reference:

1. `notre secrets set GITHUB` (or export the variable the alias maps to) stores the token server-side. The configuration
   only ever holds `secret:GITHUB`.
2. `notre config set workspace.pullRequests.secret secret:GITHUB` turns `thread.pullRequest.open` and
   `thread.pullRequest.list` on. `workspace.pullRequests.apiBase` overrides `https://api.github.com` (a proxy, a test).
3. Without it the operations refuse with that config command, and nothing builds a transport: an installation that never
   publishes pays nothing.

The owner and repository come from the workspace own origin, the token is resolved per call and never returned, and
redirects are not followed. `confirm: true` has no default: opening a pull request is visible to everyone with
repository access. It never spawns `gh` or reads an ambient token, never pushes or fetches, and logs one span per unit
(owner, repository, method, thread), never a body or a credential.

The forge seam is `makeGitHubForge({ owner, repo, secret, client, apiBase? })` in `src/github-forge.ts`: `list` and
`create` over an injected `HttpClient`. A second forge (GitLab) is a second adapter behind the same
`thread.pullRequest.*` contracts with its own origin pattern; the kernel never learns what a forge is.

Every refusal names one next step:

| Situation                        | Next step                                                      |
| -------------------------------- | -------------------------------------------------------------- |
| Publishing off (no secret)       | `notre config set workspace.pullRequests.secret secret:GITHUB` |
| No workspace, or its folder gone | `notre workspaces create <project>`                            |
| Multi-repository workspace       | publish from a single-repository workspace                     |
| No GitHub origin                 | `git remote add origin git@github.com:<owner>/<repo>.git`      |
| Uncommitted changes              | `notre workspaces snapshot --message <text>`                   |
| No single current bookmark       | `jj bookmark create <name>`                                    |
| Branch already has an open PR    | open it, or push more commits to it                            |
| Branch not pushed (GitHub 422)   | `jj git push --bookmark <branch>`                              |
| Rate limit (429, or 403 with 0)  | wait for the reset (at most an hour), then retry               |
| Missing token                    | `notre secrets set GITHUB`                                     |
| No secret store loaded           | `notre plugins enable secrets`                                 |
| Token refused (401/403)          | `notre secrets set <alias>` with repository access             |
| Unreachable or unreadable answer | retry; check the machine reaches api.github.com                |

Proof: `test/github-forge.test.ts` (a recorded fixture replayed in process), `test/pull-request-contracts.test.ts`
(`confirm` has no default) and `test/pull-requests.system.test.ts` (a real jj workspace and kernel). Follow-ups: the
GitLab adapter, one pull request per member of a multi-repository workspace, `thread.pullRequest.view` once something
needs it (`pr-steward` already watches), and a pre-flight "is the branch pushed" check instead of GitHub's 422.

## Commit trailers in a shell

`plugins/team` stamps `Notrecode-Thread: notre://<installation key>/thread/<id>` on the commit a `workspaces.snapshot` or
`workspaces.integrate` writes, by passing it as a `trailers` input; this plugin applies it with `trailers.ts`. A commit an
agent makes itself — `shell.run "jj commit -m …"` in its thread workspace — passes through neither, so the trailer would be
missing and `notre thread-of` could not resolve it.

So a shell in a thread workspace starts with an environment that makes jj stamp the same trailer itself: `JJ_CONFIG` gains
one file holding `templates.commit_trailers = '"Notrecode-Thread: notre://…/thread/<id>"'`, which jj 0.46 appends on every
`jj commit`/`jj describe`. The seam is `shell.environment`, not `shell.run`'s `prepare` (prepare rewrites a call's input,
which carries the command and not the environment), so no command text changes: a pipeline, a wrapper script or a `sudo`
inside one keep working. The decoration is inert — the environment comes back unchanged — unless the caller is a thread
with a jj workspace.

- The user's own jj config still applies: `JJ_CONFIG` is a `:`-separated path list on this jj version, and the paths
  `jj config path --user` reports come first, with this plugin's file last. Only `templates.commit_trailers` is added (it
  wins over a user who sets that key); every other setting of theirs, including the author, is untouched.
- `team.commitTrailers` decides, read through `config.resolve` for the calling thread, and `NOTRECODE_NO_TRAILERS=1` in the
  shell's environment turns it off for that shell whatever the setting says. Same rule, same two switches as a snapshot.
- The installation key comes from `federation.installation.info` by operation id, so this plugin needs no dependency on
  `plugins/federation`; without that operation (federation not loaded) the trailer stays off.
- The files live in one temporary directory per plugin generation, outside every workspace so no commit snapshots them,
  and are removed with the generation.

## Destructive git in a colocated checkout

A colocated checkout (`jj git init --colocate`) keeps `.git` beside `.jj`, both writing one working copy. Git writes it
behind jj's back, so what jj recorded as the parent of the working copy is no longer what is on disk, and `jj undo` —
which walks jj's own operation log — cannot bring the content back. This plugin therefore contributes an `admit` guard
on `shell.run` (`src/git-guard.ts`): a command that changes files or the index in such a checkout is refused before
anything spawns, and the refusal names the jj command that is reversible.

| Verb            | Refused when                                                                    |
| --------------- | ------------------------------------------------------------------------------- |
| `git reset`     | without `--soft` (which moves the branch only)                                  |
| `git checkout`  | any `--`, `.`, `-f`, `--force` or `-p` argument (`-b` creates a branch instead) |
| `git restore`   | always                                                                          |
| `git clean`     | a `-f…` cluster or `--force` (`-n` only lists)                                  |
| `git stash`     | unless the next token is `list` or `show`                                       |
| `git switch`    | `-f`, `--force` or `--discard-changes`                                          |
| `git rm`        | always                                                                          |
| `git read-tree` | `-u` or `--reset`                                                               |

The refusal is one line naming the segment and the way out — `jj restore <paths>` or `jj abandon` to drop changes,
`jj new <rev>` to move, `jj undo` to step back, each reversible with `jj op log` — and it is not configurable: a setting
that lets an agent lose work jj cannot recover has no safe default. A read-only or reversible git command
(`git status`, `git log -p`, `git reset --soft`, `git stash list`, `git checkout -b`) runs as before, and so does every
command in a plain git repository or a secondary jj workspace, which has no `.git` beside its `.jj` and where git fails
on its own.

The reading is textual and deliberately small — no shell parser and no dependency. The command line is split on `&&`,
`||`, `;`, `|` and newlines, each segment on whitespace, with the leading `NAME=value` tokens and the
`sudo`/`command`/`exec`/`env` wrappers dropped, then git's global options (`-C <arg>`, `-c <arg>`, `--git-dir=…`, …
`--no-pager`, `-P`, `--literal-pathspecs`) skipped before the subcommand. So the limits are:

- A segment that reaches another directory through `cd other && git reset --hard`, or names one with `git -C other`,
  is judged by where the segment itself runs: the guard resolves the call's directory (`workspace.root` joined with
  `input.cwd`) and never follows a `cd` earlier in the line.
- Quoting is not parsed: `echo "git reset --hard"` is not guarded because its program is `echo`, and
  `bash -c "git reset --hard"` is not guarded either.
- A guard that cannot read the directory or the workspace root denies instead of allowing, with the reason that
  nothing ran and the same jj equivalents.

## Multi-repo projects

`workspaces.project` resolves a project into the repositories a thread workspace branches. Resolution is explicit and
read-only, and finds, in order:

1. a `.code-workspace` file (given directly, or the only one in the folder): its `folders` that are repositories; the
   others are reported in `skipped` and never branched;
2. a git repository with submodules: the superproject and each submodule (from `.gitmodules`);
3. a folder of repositories: every immediate child that is a repository root (`.jj`, or `.git` — a directory or the file
   a git worktree has);
4. otherwise one repository, or the repository the given path is inside.

A project with several members gets one worktree per member under the thread workspace directory, which stays the one
`workspace.root`:

```
<project>/../<project name>-threads/thread-<id>/
  api/    # jj workspace add, name thread-<id>-api
  web/    # jj workspace add, name thread-<id>-web
  cli/    # git worktree add -b thread-<id>, branch thread-<id>
```

Every member is on the thread's branch: a JJ workspace from the base revision, a git worktree on branch `thread-<id>`
(one branch name across the repositories). A git submodule is checked out inside its superproject's worktree at its own
relative path, on the same branch. The file and shell tools need no change: a member's path is `repo/path` under the
root, so `fs.read`, `fs.grep`, `fs.applyPatch` and `shell.run { cwd: 'api' }` span the project. `workspaces.status`,
`workspaces.diff`, `workspaces.snapshot`, `workspaces.integrate`, `workspaces.remove` and `workspaces.revision` report
one entry per member in `repos` and act on every member in one call; the top-level fields keep the single-repo meaning
(the first member's revision, the joined patch, the aggregate integration result). `reviews.changes` prefixes each
repository's files with its name so a review shows the whole project, and `reviews.accept { integrate: true }` lands all
of them.

A recipe is read once from the project root (the folder, or the `.code-workspace` file's folder): `copy` globs are matched
in each member repository and copied into its worktree, while `setup` runs once in the workspace root (so it can
`cd api && pnpm install`). The slot and ports are per project, as before. Provisioning stays two-phase: a failure
discards every worktree created so far, the folder and the records.

A submodule never integrates on its own, because its commit is recorded by the superproject's gitlink: the superproject
is snapshotted and rebased, and the submodule's branch goes with the worktree when the workspace is removed. A single git
repository (no JJ) works the same way with one git worktree, one branch and a base branch that is fast-forwarded on
integrate.

### A stack: several threads behind one gate

`workspaces.stack` builds the stack a batch lands: `jj rebase -r` moves each unit's own revisions onto the previous
unit's tip, on a scratch bookmark (`merge-queue/staging-<run id>`, local, never pushed), and `jj workspace update-stale`
refreshes each thread's files so a check run in the last unit's workspace reads the whole stack. `workspaces.stackLand`
then moves the base to one revision of it — the whole stack when the gate passed, a bisected half when it did not — and
`workspaces.stackDrop` deletes the bookmark when the run ends, success or failure. A unit that conflicts with the stack
is rebased back onto the base and reported, so the batch can land it on its own afterwards. The operation is
deliberately jj-only: a git base has no scratch bookmark to stack on, so the queue lands one entry at a time there.

#### Repairing the two conflicts a stack can prove

A stack meets exactly the conflicts the regen table predicts, and both have one right answer: a generated file is never
merged by hand, and an append-only ledger only grows. `NOTRECODE_STACK_REPAIR_ROOT` opts in — it names one absolute,
canonical checkout, it must be the repository the stack lands in, and the runtime must report that directory
`trust.status: trusted`; unset, missing, unreadable or untrusted all leave the stack exactly as it was. Off by default,
because a repair runs that checkout's own generator.

With it set, a conflicted unit is repaired when, and only when, all of this holds:

1. **One revision, one conflict.** The unit has a single nonempty revision and the conflict sits in it (an empty
   working-copy child inherits it, which is the same conflict). Earlier revisions of a unit are never rewritten.
2. **The exact paths.** `jj diff --from <rebased-parent> --to <rebased-tip> --template 'if(target.conflict(), json(path) ++ "\n")'`
   names them; every path is decoded, refused if it is absolute or holds `.`/`..`/backslash/empty segments, and every
   one of them has a version on the merge base, on the unit's own side and on the rebased parent. A deletion, an
   addition, a rename or a symlink has no such triple and parks the unit.
3. **One class.** Either the ledger `plans/work/README.md` alone, or generated files (`*.gen.ts`) alone. Mixed classes,
   and any path a generator does not own, park the unit.

The append-only ledger is merged as data: both sides must be the base bytes plus a nonempty block of Markdown table
rows, and the answer is the base followed by the first side's rows, then the second's, an identical row added twice
kept once. A side that edited a byte before its own block, or added a different row under a row number the other side
also used, parks the unit.

A generated file is regenerated, never merged: the rebased parent's bytes are seeded into a scratch
`jj workspace add -r <rebased-tip>` workspace, the checkout's `node tooling/regen/main.ts --only <file> --root <scratch>`
rewrites it from the merged sources, and `--check --no-cache` proves the result is what the generator writes. The
scratch installs a pinned checkout's dependencies (`pnpm install --frozen-lockfile --ignore-scripts`) when the checkout
has a `pnpm-lock.yaml`; a checkout without one has nothing to install. Nothing runs in the project's own working copy or
in the thread's.

The repair then snapshots the scratch, refuses a diff outside the allowed paths or a tree that still holds a conflict,
and squashes exactly those paths into the unit with one `jj squash --from <scratch> --into <rebased-tip>
--use-destination-message -- <paths>`, after checking the unit still sits on the parent it was rebased onto. The unit's
tree must then equal the tree the scratch verified. Any failure drops the scratch workspace and its name, leaves the
unit conflicted, and reports it exactly as before: no partially applied repair survives, and the base never moves. One
attempt per unit per stack.

### Rebase only, and a base that moved

`land: false` stops after the rebase and leaves the base where it is; for a JJ workspace it also runs
`jj workspace update-stale`, because a rebase run from the project rewrites the thread workspace and its files only
update at the next jj command inside it. A caller that wants to run something on the rebased tree (the integration queue
runs the project checks) then lands it in a second call. `expectedBaseCommits` takes the `baseCommits` of an earlier call
(repository name → commit) and refuses to land a repository whose base moved since: that repository reports
`baseMoved: true`, nothing is rebased or landed for it, and the note names the two commits. `baseCommits` maps every
repository to the commit its base pointed at when the call read it, so the aggregate `baseMoved` is true when any
member moved. `conflicts` only lists the conflicted revisions inside the thread's own range (`conflicts() & (base..head)`):
another thread's conflict never parks this one.

## Workspace recipes

A project can describe how a fresh workspace becomes usable in `.notrecode/workspace.json`:

```json
{
  "setup": ["corepack enable", "pnpm install --frozen-lockfile"],
  "copy": [".env.example", "local-settings.json", "certs/dev.pem"],
  "ports": { "app": 3000, "api": 4100 },
  "env": { "NODE_ENV": "development" },
  "allowSecrets": false
}
```

`workspaces.create` applies it, in this order, after `jj workspace add` and before returning:

1. **copy** — every glob match under the project root that the repository does not track (ignored files such as a
   local settings file or a certificate; a modified tracked file is left alone) is copied to the same relative path.
   `.worktreeinclude` (the file Claude Code worktrees use) adds copy patterns: one glob per line, `#` comments. A match
   that holds a **secret** — an `.env` with values in it (`.env`, `.env.local`, `.env.production`…), a private key or
   keystore (`.pem`, `.key`, `.p12`, `.pfx`, `.jks`, `.keystore`, `.ppk`, `id_rsa`…), or a credential store
   (`.npmrc`, `.netrc`, `.pgpass`, `.git-credentials`, `credentials.json`, `kubeconfig`…) — is **withheld**: written to
   the workspace only when the recipe sets `"allowSecrets": true`, and always listed in `withheld` so the preview says
   what stayed behind. `.env.example`, `.env.sample`, `.env.template`, `.env.dist` and `.env.defaults` hold key names,
   not values, so a template is copied either way.
2. **ports** — the workspace gets the lowest slot no other workspace of this project holds; each base port becomes
   `base + slot`, so `app` is `3000` in the first workspace and `3001` in the second.
3. **setup** — the commands run in order, in the workspace, through `/bin/sh`, with the host environment plus:
   `NOTRECODE_WORKSPACE_SLOT`, `NOTRECODE_WORKSPACE_PATH`, `NOTRECODE_WORKSPACE_THREAD`, `NOTRECODE_PORT_<NAME>` per port,
   `PORT` for the first declared port, and the recipe's `env`.

`workspaces.recipe` returns the same view — `slot`, resolved `ports`, `environment`, matched `files`, the `withheld`
secrets, `allowSecrets`, effective `copy` globs, `applied` — so a caller can pass it to `processes.start` as
`env`/`ports` (that plugin exports the same `NOTRECODE_PORT_<NAME>` names) or preview what creating a workspace for
`project` would do. A record of what was actually
provisioned is stored with the workspace, so a later recipe edit does not rewrite history.

A failed copy or setup command **discards the workspace**: it is forgotten in JJ, its folder is deleted and its record
is dropped, so create either returns a ready workspace or fails with `WorkspaceSetupFailed` (command, exit code and the
tail of its output) and nothing half provisioned. `WorkspaceRecipeInvalid` (bad JSON, unknown key, wrong type) is
reported before JJ runs. The setup timeout is 10 minutes per command (`setupTimeoutMs`).

**Trust.** `.notrecode/workspace.json` is a cloned repository's to write, so `setup` and `env` apply only where the
runtime trusts the project: the recipe asks the runtime's `trust.status` through the kernel, and a project that is
`untrusted`, `changed` since it was granted, or whose verdict cannot be read keeps its `copy` and `ports` but not its
commands. The workspace is still created, its `setup` reads empty in `workspaces.recipe`, and a warning row says what
was withheld and names `notre trust grant`, the one command that loads it. A kernel that registers no `trust.status` (an
embedding, this plugin's own tests) has no trust model and applies the recipe as written.

## Plugin, options, layers

`workspacePlugin(options?)`:

- `base` (default `main`): revision a new workspace branches from unless `workspaces.create` names one.
- `workspacesDirectory`: parent for `thread-<id>` folders (default `<project>/../<project name>-threads`).
- `environment`: extra environment for the `jj` child process; set `JJ_USER` / `JJ_EMAIL` on a machine without a JJ
  identity. Merged over the host environment.
- `command` (default `jj`) and `timeoutMs` (default 60 s) for the child process.
- `git`: `{ command, environment, timeoutMs }` for the git side (default `git` on `PATH`, with the plugin's
  `environment` plus these entries). Set `GIT_AUTHOR_NAME` / `GIT_AUTHOR_EMAIL` on a machine without a git identity.
- `setupTimeoutMs` (default 10 min): a recipe setup command still running after this long is killed with its group.
- `autoWorkspace: { projectRoot, base?, when? }` (off by default): contribute an `around` on `agent.run` that creates the
  thread's workspace before its first turn runs when the thread has none, so tools scoped to the thread work in it
  without a second explicit `workspaces.create`. `base` defaults to the plugin's `base`. If provisioning fails the run
  fails with `ThreadsStorageFailure` carrying the JJ reason and the recovery path; the thread stays open and its error
  shows in the thread view. `threads.create` itself stays instant and does no workspace work. For a jj repository, a
  requested base bookmark that is conflicted or ahead of its remote-tracking tip (`main@origin`, else `trunk()`) does
  not fail the send: the workspace branches from that immutable remote tip and records it as its base, leaving local
  `main` untouched; with no remote a conflict settles to its newest head. The thread notice (`workspaces.base`) offers
  one press (`workspaces.repairBase`) to point local `main` at the tip, preserving local-only commits under
  `keep/<base>-<commit>` bookmarks first. Agents' shell commands that would move or publish local `main` are refused
  before they run: landing goes through the queue.

**How jj is called.** Every `jj` call is scripted and classified. `makeJj` puts `--no-pager --color=never` in front of every command, and a read
whose answer an unrecorded edit cannot change passes `{ ignoreWorkingCopy: true }` (`--ignore-working-copy`): history, a
frozen revision, a bookmark, this project's other workspaces, jj's config. A read that must see edits no jj command has
recorded keeps the snapshot, and it is the first read of its request: the reads after it take `--ignore-working-copy`, so one
request records a working copy once, not once per read. The rule exists because a snapshot writes an operation under the repository lock: the Workspaces panel took 5.9 s
at one operation per row and 0.44 s once its reads stopped snapshotting (`verification/bench/jj-reads/`). A plugin or a tool that
spawns jj without the flags fails `plugins/project-checks/test/jj-spawn-flags.test.ts`, and the operation counts are
pinned in `test/jj-reads.system.test.ts`.

Setup needs `SqlClient` (the `@notrecode/storage-sqlite` layer, whose migrations it applies) and `FileSystem`, `Path`,
`ChildProcessSpawner` (all in `@effect/platform-node`'s `NodeServices.layer`); the spawner is captured for recipe setup
commands, so a contribution needs no service beyond the kernel. There is no service to provide: the
plugin's setup captures the store and the JJ runner in its contributions. It contributes to `workspace.root`, which
`@notrecode/tools-core` defines, so load both plugins in one kernel; with `autoWorkspace` it also contributes to
`agent.run`, which `@notrecode/agent-loop` defines, so that plugin must be loaded too, and it reads the thread record
with `threads.get`, so `@notrecode/threads` must be loaded as well.

```ts
import * as NodeServices from '@effect/platform-node/NodeServices'
import { makeKernel } from '@notrecode/kernel/kernel'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { ShellJobs, toolsCorePlugin, Workspace } from '@notrecode/tools-core'
import { workspacePlugin } from '@notrecode/workspace'
import { workspacesCreate, workspacesIntegrate, workspacesSnapshot } from '@notrecode/workspace/contracts'
import { Effect, Layer } from 'effect'

const program = Effect.gen(function* () {
  const kernel = yield* makeKernel([workspacePlugin({ base: 'main' }), toolsCorePlugin()])
  const workspace = yield* kernel.invoke(workspacesCreate, { thread: 't1', project: '/code/app' })
  // workspace.path === '/code/app-threads/thread-t1'
  yield* kernel.invoke(workspacesSnapshot, { thread: 't1', message: 'fix login' })
  const integrated = yield* kernel.invoke(workspacesIntegrate, { thread: 't1' })
  // integrated.conflicts is empty and `main` now points at the thread's head
})

program.pipe(
  Effect.scoped,
  Effect.provide(Layer.mergeAll(NodeServices.layer, SqlitePlatform.node({ filename: '/tmp/notrecode.db' }), Workspace.layer('/code/app'), ShellJobs.layer)),
)
```

## Design decisions

1. **The record is bookkeeping, JJ owns the content.** One `jj_workspaces` row per thread (`thread_id` primary key,
   directory unique) says which workspace belongs to which thread and which base it started from. Status, conflicts
   and diffs are always read from JJ, never cached, so a hand-run `jj` command and the operations never disagree.
2. **`workspace.root` matches the thread per call.** A contribution's static `scope` must name a thread id when the
   plugin is set up, but threads appear at runtime; so the implementation runs at strength `normal` (above tools-core's
   `default`), reads `CurrentInvocation.scope.thread`, and serves that thread's recorded directory. A thread with no
   record delegates to the previous (installation) implementation, which keeps a plain kernel working. A recorded
   workspace whose folder is gone stays the root, so the file and shell tools refuse with a recovery hint
   (`workspaces.remove` with `force`, then `workspaces.create`), and a storage failure is a defect: either fallback would
   silently write this thread's files into the project checkout. Callers that act for a thread outside its own turn (the
   agent loop's prompt assembly, `agent.context`) set `scope.thread` themselves.
3. **Create is two steps, parent first.** JJ creates the destination itself but needs its parent to exist, so the
   plugin creates `<project>/../<project name>-threads` and then runs `jj workspace add`. `--name` is derived from the
   thread id (`thread-<id>`, reduced to path-safe characters) and a JJ workspace name is never reused across records,
   so two threads cannot share one.
4. **Snapshot describes, then starts a new change.** Change ids survive a rewrite, so reading `@` before
   `jj describe -m <message>` followed by `jj new` identifies exactly the revision the message describes. A thread can
   snapshot repeatedly: each snapshot leaves a landed revision and a fresh empty working copy.
5. **Integrate rebases and only then advances.** `jj rebase -s 'roots(<base>..<head>)' -d <base>` moves the oldest
   thread revision and everything above it onto the current base tip; this is a no-op when the base has not moved.
   Conflicts come from `jj log -r 'conflicts()'`; while any exist the base bookmark is left alone and the note says
   how to recover. When the rebase is clean and the base names a local bookmark, `jj bookmark set` advances it to the
   thread head. Nothing is pushed, fetched, abandoned or deleted.
6. **Removal checks the workspace's own revisions.** "Unintegrated changes" means the workspace still has a non-empty
   revision above its base. Comparing a diff against the base instead would call an untouched workspace dirty as soon
   as another thread advanced `main`; the revision check does not. `confirm: true` is mandatory, `force: true` skips the
   check (and allows removing a workspace whose folder is already gone). Forget first: `jj workspace forget` also
   unregisters the git worktree a colocated repository creates, leaving the folder for the plugin to delete.
7. **JJ runs as an argv child process, never a shell.** Revsets and descriptions are arguments, so nothing is quoted or
   re-parsed. Environment is the host's plus the plugin's overrides, output is capped at 64 KiB per stream, each
   command has a timeout and its own span, and a failure carries JJ's stderr with a hint to run it in a terminal.
8. **Automatic workspaces are a composition, not a second create path.** `autoWorkspace` is an `around` on
   `agent.run`: when the thread has no workspace and its settings (or the installation) ask for one, it creates the
   workspace before the next implementation runs, so the thread still comes from the threads plugin and the workspace
   from this one, while `threads.create` returns at once and does no workspace work. A failure fails the run with
   `ThreadsStorageFailure` (which `agent.run` shares with `threads.create`): the message names the repository and the
   JJ reason, and the hint gives the way back and how to turn it off for the thread (`notre config unset
   workspace.autoWorkspace --thread <id>`). Nothing is archived on failure: archiving would close the tab and hide the
   error, so the thread stays open and the client sends again. A `WorkspaceExists` from another provisioning in flight
   is treated as success. Repository base state never fails a send: `resolveJjBase` picks the remote-tracking tip when
   local `main` is conflicted or ahead, and the notice's one-press repair is separate from creation.
9. **A multi-repo project is an explicit set, one root.** `workspaces.project` decides the members from the project path
   alone (a folder scan, a `.code-workspace` file, `.gitmodules`), never from what an agent names, and a single repository
   stays exactly what it was: one worktree at the recorded path, one row, no extra query and no extra VCS command. A
   multi-repo workspace keeps one root, `<thread>/<repo>/…`, so `workspace.root` and every path tool already span the
   project without a second path API; the contracts only gain `repos` arrays.
10. **Git is a peer of JJ through the same seams.** A repository's `vcs` comes from its marker (`.jj` wins over a
    colocated `.git`): create, snapshot, diff, integrate and remove run `jj workspace` or `git worktree` through one
    adapter each, with the same bounded output, timeout, error type and recovery hint. Integration advances the base the
    way that VCS can: `jj bookmark set`, or a fast-forward merge of the base branch in the checkout that holds it
    (`git branch -f` when another worktree holds it is reported, never forced). Nothing is pushed.
11. **A submodule lands through the superproject.** Its worktree lives inside the superproject's, its commit is recorded
    by the superproject's gitlink, and the superproject's snapshot commits the submodules first. `workspaces.integrate`
    reports a submodule as up to date instead of moving a base it does not have, and removal skips it because removing the
    superproject's worktree removes it.
12. **Provisioning is part of create, not a second operation.** `workspaces.create` reads the recipe, allocates the slot,
    copies files and runs setup itself, so `autoWorkspace` (an `agent.run` decorator) provisions identically with no
    second path to keep in sync. The plan (`planRecipe`) is shared with `workspaces.recipe`, so a preview and the real run
    cannot disagree; the applied definition is stored (`jj_workspace_recipes`), so the query reports what happened, not
    what the file says today. Copy uses the same resolver as everything else: the project root from `jj root`, tracked
    paths from `jj file list`; only untracked matches are copied, which keeps a modified tracked file the project's own
    change. Setup runs through `/bin/sh` with the full host environment (a `pnpm install` needs it); failures carry the
    output tail and discard the workspace, because a half-provisioned checkout that still answers `workspaces.get` would
    let an agent work in a broken tree.

## Design: the landing board and the graph

1. **One section per project** (DSH's repository headers), counts in the header with a zero not drawn, one Land all on
   the group behind a confirm that lists every item, and one state per row in fixed precedence: folder gone → nothing
   to land → question or approval → conflict → working → missing description → stale → ready, in plain words. Projects
   that wait on the person sort first. Auto-land per project is off by default and goes through
   `workspaces.integrate`, never on failed or absent checks.
2. **The VCS graph reads like DSH's JJ view**: two flat bars (scope and actions), lanes with compact ref chips (drawing
   adapted from dshfiles' `revision-graph-cell`, `vcs.log` stays authoritative), a workspace name on a chip filled with
   its lane colour, the change id at the row's end with its shortest unique prefix bold as `jj log` colours it, and
   jj's own italic `(empty)` and `(no description)`, on every width.

## Tests

- `test/project.test.ts` (in-process): project resolution for a single jj or git repository, a path inside one, a folder
  of repositories, a `.code-workspace` file (comments, renamed folders, a non-repository folder reported as skipped, the
  only-workspace-file fallback), a git repository with submodules, and the errors with their hints.
- `test/multirepo.system.test.ts` (real `jj` and real git on two jj repositories and one git repository in a folder): one
  workspace branches all three, a turn edits them, status/diff/revision report each, one integrate moves every base,
  unintegrated work in any repository blocks an unforced removal, and a conflict stops only its repository.
- `test/git.system.test.ts` (real git): a git repository without JJ gets a worktree on the thread branch, snapshot, diff,
  integrate (fast-forward) and remove; a superproject with a submodule branches both, a turn edits both, and the
  superproject lands the gitlink.
- `test/vcs-backend.system.test.ts` (real `jj` and real git): one contract over `VcsBackend` for both
  implementations — status, diff, log, revision, snapshot, the changed paths and the tracked paths of one change —
  and the two differences it pins: jj tracks every non-ignored path and always has a working-copy revision, git
  lists only added paths and a change id is its commit id.
- `test/workspaces.test.ts` (in-process, no `jj`): records and queries, `workspace.root` per thread plus fallback for a
  thread without a record, a record whose folder is gone staying the root (`fs.write` refuses with the recovery hint),
  create guards before JJ runs, removal needing `confirm` and refusing a
  missing folder, boundary validation of the contracts, and auto-workspace: off by default, and a failed provisioning
  archives the thread, fails with the reason and a recovery hint, and records no workspace.
- `test/recipe.test.ts` (in-process): slot allocation and reuse, resolved ports, the exported environment (`PORT`,
  `NOTRECODE_PORT_*`, workspace variables), recipe parsing with `.worktreeinclude` merging, invalid JSON and unknown keys,
  the `allowSecrets` opt-in read from the file, copy matching that skips tracked files and generated directories and
  withholds secrets (a `.env` template is not one), and copying with parent creation.
- `test/recipe-trust.test.ts` (in-process, a kernel serving `trust.status`): an untrusted project keeps its copy rules
  and ports but not its `setup` or `env`, with a refusal row naming `notre trust grant`; a `changed` project and an
  unreadable verdict withhold them too; a trusted project and a kernel with no trust operation keep them.
- `test/recipe.system.test.ts` (real `jj` and real shell commands): create carries only the ignored files its copy rules
  select and never `.env` or a key file, exports the slot and ports to setup commands, and a second workspace gets the
  next slot; `allowSecrets: true` carries them and `withheld` records what stayed behind; a failing setup command
  discards folder, JJ workspace and record; preview before create, a broken recipe failing before JJ runs,
  `.worktreeinclude` patterns copied, and removal freeing the slot for reuse.
- `test/shell-trailers.system.test.ts` (real `jj` through `shell.run`, a stand-in for `federation.installation.info` and
  `config.resolve`): a `jj commit` run in a thread workspace's shell carries the `Notrecode-Thread` trailer and the user's
  own `JJ_CONFIG` settings stay loaded beside the plugin's file; `NOTRECODE_NO_TRAILERS=1` and `team.commitTrailers` off for
  the thread each leave it untagged; a git workspace's shell environment is untouched.
- `test/git-guard.test.ts` (in-process, pure): which command-line segments count as destructive, through environment
  assignments, git's global options, `sudo`/`env` wrappers and command chains, and which spellings are left alone
  (`git status`, `git reset --soft`, `git stash list`, `git checkout -b`, `echo "git reset --hard"`, `legit`, `gitk`).
- `test/git-guard.system.test.ts` (real `jj` and real git, `shell.run` through a kernel whose installation root is the
  checkout): `git checkout -- a.txt` in a colocated checkout is refused as `OperationDenied` with the jj alternative and
  the file keeps its working-copy content, `git status --short` still runs, and the same checkout in a plain git
  repository runs and restores the file.
- `test/workspaces.system.test.ts` (real `jj` in a temporary repository, `JJ_USER`/`JJ_EMAIL` set for the children):
  create beside the project, snapshot, status, `workspace.root`; a clean integrate that advances `main` and then
  reports "up to date"; a conflicting rebase that reports conflicts, leaves `main` alone, blocks unforced removal and
  is cleaned up by `force: true`.
- `apps/cli/test/workspace.system.test.ts` composes this plugin with threads, runs, tools-core, models (scripted) and
  the agent loop: `threads.create` leaves no workspace and returns at once, the first `agent.run` provisions a real
  workspace beside the project before the turn writes inside it (not in the project root), and the default agent lists
  `workspaces.integrate`; and a folder of
  repositories through the real CLI: `notre workspaces project` lists both, `create` branches both, `diff` reports both,
  `integrate` lands both. Recorded CLI session:
  [plugins/workspace/artifacts/workspaces-multirepo.txt](../../plugins/workspace/artifacts/workspaces-multirepo.txt) (refreshed by that
  test with `NOTRECODE_SCREENSHOTS=1`).

## Open

1. A `jj workspace add` that fails after creating its destination, or a record insert that loses a race after the
   workspace was created, can leave a folder or a registered JJ workspace without a row. The error hint points at
   `jj workspace list`; no automatic cleanup runs. `autoWorkspace` does not delete such leftovers either.
2. The recorded `base` is a verbatim revset resolved in the project checkout (so `base: '@'` means that checkout's
   working copy). If the bookmark behind it is renamed or deleted, `status`, `integrate` and an unforced `remove` fail
   with `JjCommandFailed`; `integrate`'s note explains how to recover, everything else needs `force: true`.
3. Integration reports `conflicts()` repository-wide, not only conflicts in the thread's revisions; a pre-existing
   conflict elsewhere blocks the bookmark from advancing.
4. `workspaces.remove` trusts the recorded path and does not re-check that it is outside the project; rows are only
   written by this plugin, so a corrupted database is the only way that matters.
5. There is no cross-process lock around create/integrate; JJ's own repository lock serializes the commands themselves.
6. A recipe is read from `.notrecode/workspace.json` only. A `recipe` key inside `.notrecode/config.json` is not read:
   `packages/runtime` validates that file strictly and rejects unknown keys, so adding one there would break config load.
7. A workspace whose provisioning never ran (for example a crash between `jj workspace add` and the record insert) can
   leave an unrecorded JJ workspace and folder behind; `jj workspace list` is the recovery path. `workspaces.remove`
   does not know about it.
8. Port slots are per project and reused when a workspace is removed, so a process still running from a removed
   workspace can clash with the next workspace's ports. Stop its processes before removing the workspace.
9. Two concurrent `workspaces.create` calls for the same project can pick the same free slot; the second fails after
   provisioning (its folder is discarded) because the slot is unique. Serialize creates per project, or retry the loser.
10. A copy glob is matched against the project's working copy, and only untracked matches are copied: a file ignored by
    the project's `.gitignore` is copied, a tracked file's uncommitted edits are not. `.worktreeinclude` patterns are
    added, never replacing the recipe's. A match holding a secret is withheld unless the recipe sets
    `"allowSecrets": true`: the deny-list is code, so no glob widens around it, and `workspaces.recipe` lists what was
    withheld.
11. Setup output is only kept in the error; a successful setup's output is discarded (a `pnpm install` log is noise).
12. Relative `directory` and `workspacesDirectory` paths resolve against the process working directory, not the project.
13. A recipe runs shell commands from the repository (and the same happens through `autoWorkspace`), so they apply only
    while the runtime trusts the project (`trust.status`). `copy` and `ports` are not gated: they run no command. The
    trust verdict is read when a workspace is created or a recipe previewed, so a grant lands on the next create; a
    workspace created before the grant keeps the empty `setup` it was provisioned with.
14. A folder scan is one level deep: nested repositories below a wrapper folder are not members unless a
    `.code-workspace` file names them.
15. Nothing pushes, opens a PR or updates submodule remote URLs. `workspaces.integrate` is local; opening the PRs stays
    the person's `gh` call, and `prSteward.watch { also }` watches them afterwards.
16. A git base branch that another worktree holds, or one whose checkout is dirty, is reported instead of advanced (the
    rebase still ran); the note names the `git merge --ff-only` to finish it. A conflicted git rebase leaves the rebase in
    progress for the user to finish, like a conflicted JJ revision.
17. A submodule whose `.gitmodules` URL cannot be fetched makes `workspaces.create` fail and discards the workspace; the
    pinned commit is read from the superproject's `HEAD`, so an uncommitted gitlink falls back to the project base.
18. A commit made in the shell of a git workspace carries no trailer. git 2.50 has no environment-only route: the
    `trailer.<token>.*` keys `GIT_CONFIG_COUNT` can carry only shape the trailers `git interpret-trailers` is handed, and
    `git commit -m` adds none; the alternative is a `commit-msg` hook, which this plugin does not install. jj workspaces
    are covered (`templates.commit_trailers`).
