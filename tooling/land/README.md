# land

`node --run land -- <workspace> [test paths…]` lands the commits one agent workspace holds above `main@origin`: it
rebases them, restores generated files from main, regenerates once at the tip, runs every gate, and pushes only when the
tree is green — then proves the push with a fresh fetch.

It replaces `/tmp/notre-land-one.sh`. The shell script trusted its writes (`jj describe … >/dev/null 2>&1` reported
success while a busy `.git/index.lock` left the description unset), merged generated conflicts by hand, greped the gate
output, and checked the push against a stale `main@origin`. Each of those is now a postcondition this tool reads back.

## Usage

```sh
node --run land -- <workspace> [test paths…] [--accept-flaky] [--no-push] [--keep-workspace]
```

`<workspace>` is the jj workspace **name** (its folder is `<repo-parent>/agent-<workspace>`), the same name
`node tooling/agent-workspace/main.ts <name>` creates. Test paths are passed to vitest on top of the always-run set.

| Flag               | Effect                                                                                         |
| ------------------ | ---------------------------------------------------------------------------------------------- |
| `--accept-flaky`   | land even though a test failed in the batch and passed alone; the file is named in the summary |
| `--no-push`        | run every step but the bookmark and the push (the working copy stays on the tip)               |
| `--keep-workspace` | do not forget and delete the agent workspace after a verified push                             |

Exit codes name the failure class, so a lead can triage without reading the output:

| Code | Meaning                                                                                             |
| ---- | --------------------------------------------------------------------------------------------------- |
| 0    | landed and pushed                                                                                   |
| 1    | nothing to land (no described commit above `main@origin`)                                           |
| 2    | conflicts that are not generated files (the message lists the files)                                |
| 3    | a description in the stack is empty, `wip` or not a Conventional Commit title                       |
| 4    | the rebase did not put the stack on `main@origin`, or another workspace holds a stack commit as `@` |
| 5    | `PUSH_MISMATCH`: the remote does not hold the tip after the push                                    |
| 6    | a gate or a test failed                                                                             |
| 7    | a jj command failed, or its postcondition did not hold                                              |
| 8    | usage, or the current directory is not a jj workspace                                               |

Every step prints one JSON line (`{"step":"prepare","ok":true,"ms":412,"detail":"2 commit(s), 1 generated file(s) restored"}`)
and the run ends with one human line:

```
land: flash-2 · 2 commit(s) at kkmqzvpl · 184.2 s · typecheck lint fmt docs sdk map features obvious tests affected · pushed
```

## Repository pinning

The tool resolves the workspace root once (`jj workspace root`) and pins **every** jj call to it with `-R <root>` (git
reads run in that directory). Nothing the tool writes depends on the shell's idea of a directory, so a shell sitting in
another checkout, or a test run from inside a real workspace, cannot make it snapshot, restore or rewrite a repository it
was not given. Before any write it also refuses:

1. a workspace name that is not a workspace **of this repository** (the message lists the workspaces that are);
2. a workspace whose folder is not `<repo-parent>/agent-<name>` (the tool never rewrites or deletes a folder it did not
   create);
3. a cwd and a resolved root that belong to different repositories.

The suite carries the same pinning (`-R <repo>` for jj, `-C <repo>` for git, an explicit `cwd` for every child), and two
tests encode it: one runs a whole land with its `cwd` deliberately inside _another_ repository and asserts that repository
is untouched, and the guard test runs a land with the suite's own workspace as `cwd` and asserts that workspace's `@`,
diff and files are unchanged (it skips with a line on stderr outside a jj workspace, e.g. CI).

## Pipeline

1. **Lock.** `<shared .jj>/land.lock` is taken atomically; a second land queues in `<shared .jj>/land.queue` and starts
   only when its ticket is first. A holder that stopped is reclaimed after its heartbeat lease (90 s), and a lock nobody
   can read is never deleted. The lock is one per repository, not per workspace: `.jj/repo` in a secondary workspace is a
   pointer file, so the tool resolves the shared `.jj` from it.
2. **Fetch.** `jj git fetch`, verified: `main@origin` must equal `git ls-remote origin refs/heads/main`.
3. **Guards.** The tip is `latest(::<workspace>@ ~ empty())`; an empty stack is exit 1. The tool refuses a divergent
   change id in the stack, an empty/`wip`/non-Conventional description, and a stack checked out by another workspace
   (`jj workspace list` names the holder).
4. **Rebase.** `jj rebase -s roots(main@origin..tip) -d main@origin`, verified: `main@origin` is an ancestor of the tip,
   and a stack that was not already there has a new commit id. A no-op rebase still refuses if the stack is not on main.
5. **Generated files.** In every commit of the stack, each path `@notrecode/runtime-contracts/generated-paths` names that
   conflicts is restored from `main@origin`: generated files never come from a merge. Any conflict left is a real one:
   exit 2, with the file list and the commit that owns it.
6. **Checkout.** `jj new <tip>`, verified: `@-` is the tip and the working copy is empty (a failed checkout leaves the old
   tree on disk — the silent revert the shell script once recorded).
7. **Regenerate.** `node --run regen` (a tip without a `regen` script, such as an older stack, runs
   `pnpm install --lockfile-only --prefer-offline`, `node --run sdk:gen`, `node --run docs:build` instead). The output
   is folded into the tip (`jj squash --into`, or `jj abandon @` when it changed nothing): one commit per change, no
   separate `chore: regenerate`.
8. **Gates.** budget-ratchet, typecheck, lint, fmt:check, `regen --check` (`docs` and `sdk:gen --check` on a tip without `regen`),
   `map --check`, `features:check`, `obvious:check`, then the tests. Each is read structurally — a process exit code, or
   vitest's `--reporter=json` report; never a grep over human output. Each gate declares the repo paths it reads
   ([`paths`](./gates.ts)); a gate that declares none reads the whole tree and is therefore invalidated by any move. The
   test batch is the paths typed on the command line, plus [`alwaysRun`](./gates.ts), plus what the affected gate
   selects. A file that failed in the batch is rerun alone: it passes alone, it is `FLAKY_UNDER_LOAD` and the land
   refuses unless `--accept-flaky`; it fails alone, the land is red.
9. **Push.** Re-read the base first: `jj git fetch` again, and when `main@origin` moved meanwhile, rebase the stack onto
   the new tip and restore the generated files it conflicts on — the same rule step 3 applies. Only the gates whose
   declared paths the intervening commits touched run a second time; the rest keep the result they earned, and the tests
   are rerun against the union of what the stack and the move touched. Then `jj bookmark set main -r <tip>`, then
   `jj git push --bookmark main`, then a fresh `jj git fetch` that must show `main@origin` at the tip with `git ls-remote`
   agreeing. Any mismatch is `PUSH_MISMATCH` (exit 5) with both ids.
10. **Cleanup.** Only after a verified push: forget the agent workspace and delete its folder, and only when the folder is
    exactly `<repo-parent>/agent-<workspace>`; any doubt leaves it in place with a warning.

### The affected unit gate

The affected gate is computed, not guessed, in a checkout that has a `test:select` script: `runTests` calls the same
`select` implementation `checks.select` contributes (the recorded map of what each `unit` test file loaded, read against
the stack from `main@origin`), and runs exactly the files it names. Its receipt says which selector answered:

| Receipt                                                                        | What ran                                                                                                       |
| ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| `N file(s) selected by checks.select against <base>`                           | the recorded selection, minus the exact paths the batch already runs                                           |
| `N file(s) — every unit file, because checks.select chose a full run (<why>)`  | the whole `unit` project: a toolchain file, a path added, deleted or renamed, an input no record names, no map |
| `N file(s) — every unit file, because checks.select could not answer (<why>)`  | the whole `unit` project, because the selector failed                                                          |
| `skipped: checks.select selected no unit file this batch does not already run` | nothing: no Vitest child starts at all                                                                         |
| `N file(s) selected by vitest related`                                         | `vitest related`, kept for checkouts without `test:select` and for `NOTRECODE_LAND_SELECT_UNIT=0`              |

Every real `unit` run carries `--experimental.recordDependencies`, so the map the gate selects from is the map its own
runs write. The plan is read before the batch starts: a batch that ran first would record only the files it touched and
every other file would read as unrecorded, which is a full run by another name. When `main@origin` moves during the
gates, the record answers for the base that just moved, so the recheck runs every `unit` file instead of the files the
move touched. The gate never narrows the `system` or the acceptance suites: those are the remote heavy gate's, and no
record can carry a file that spawns a process.

`NOTRECODE_LAND_SELECT_UNIT=0` is the diagnostic opt-out: it keeps the `vitest related` path on a checkout that has the
selector, so a lead can compare the two.

## Files

| File       | What it owns                                                                                                                                                                                      |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `main.ts`  | the entry: args, lock, pipeline order, the JSON step lines and the summary                                                                                                                        |
| `jj.ts`    | every jj read and write, each write with its postcondition; the stages (`prepareStack`, `rebaseStack`, `restoreGenerated`, `checkoutTip`, `foldRegeneratedOutput`, `setBookmark`, `verifyPushed`) |
| `queue.ts` | the lock and its FIFO queue                                                                                                                                                                       |
| `gates.ts` | gate definitions with the paths each reads, the process runner, path-based reuse of a finished run, vitest report parsing, flake classification                                                   |

Tests: `test/land.system.test.ts` runs the pipeline against throwaway colocated jj repos with a local bare Git remote
(never the real one), proves each refusal, and guards repository pinning (`acts only on the repository it was given`,
`leaves the workspace the suite runs from untouched`); `test/queue.test.ts` covers the lock; `test/gates.test.ts` covers
report parsing, the affected gate's plan and one real vitest run; `test/land-select.system.test.ts` runs the affected
gate against a real scratch jj stack whose green base recorded a real Vitest map — the selection, a cold map, an empty
selection and a moved base.

## Not here (yet)

- **No jj merge tool.** A per-file 3-way tool cannot boot the registry, so generated files are restored and regenerated
  instead of merged (`jj fix`/`jj resolve --tool` are per-file, same limit).
- **No integration-queue plugin.** Lead decision 3 in `.tmp/plans/deterministic.md` keeps a lock file first.
- **Affected tests and timeout scaling** move to `tooling/land/affected.ts` and `NOTRECODE_TIMEOUT_SCALE` in chunk E; the
  related-set selection currently lives inside `gates.ts`.
