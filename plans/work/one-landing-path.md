# One landing path — `plans/work/one-landing-path.md`

## 1. Which path survives and why

**Survives: `plugins/integration-queue`.**
One queue, one state store, one consumer, one public operation family (`landing.*`; `integrations.*` migrates into it and is deleted). The queue owns ordering, locks, batching, bisection, cancellation/retry, notifications, audit, and host dispatch. Gates and tests never run on M4; fleet hosts run the single TypeScript lander. M4 only orchestrates queue/state/host probes and the final conditional push.

Why this one:

- It is the only path already a plugin with operations exposed on every channel from one declaration: agent tool, MCP, generated CLI, palette (`plugins/integration-queue/src/exposures.ts:7-49`, `plugins/integration-queue/src/contracts.ts:411-438`, `:523-536`).
- It already owns durable runs, per-target claim/batch, bisection, receipts, retry/cancel/watch, and queue UI/TUI (`plugins/integration-queue/src/plugin.ts:284-289`, `plugins/integration-queue/README.md`).
- It already contains the fleet execution primitives needed for M4-as-orchestrator: SSH host probes, lanes, gate deadlines, fetch/push CAS, and fleet failover (`plugins/integration-queue/src/landing-hosts.ts:118`, `landing-lane.ts`, `landing-consumer.ts`, `landing-push.ts`).
- The other two paths are walled-off one-shot mechanisms:
  - `node --run land` lands one cwd-bound workspace, holds its own repo lock, and runs the fast gates and unit tests locally (`tooling/land/main.ts:9-22`, `tooling/land/main.ts:205-218`, `tooling/land/queue.ts:5-11`). That bypasses the queue and violates “M4 only orchestrates”.
  - lead-tools landq is still a shell/TS hybrid: `landq.sh` is a launcher and `system-run` still shells to bash (`tooling/land-queue/landq.sh:1-36`), `land-line.sh` prepares a line, pushes a branch, then shells `landq.sh enqueue` (`tooling/land-line/land-line.sh:110-128`), and state lives in external TSV/files. The versioned plugin side currently only reads/edits those files and delegates enqueue back to `qadd.sh` (`plugins/integration-queue/src/landing.ts:150-207`), so it is two queue representations, not one.

**Single public unit:** one landing request names its source:
- `Thread` (the Land button, agents, CLI, reviews/auto-land), or
- `Revision` (commit id + optional fleet bookmark, for staged fleet work).

Both go through the same queue entry, same consumer lock, same gate plan, same CAS push. The current split between `integrations.*` and file-backed `landing.*` is deleted. (Name choice: `landing.*`; keeping `integrations.*` would be a mechanical rename only.)

**M4 boundary:** coordinator may run lightweight queue state, host/lane selection, git fetch/CAS push, and jj/git metadata staging. All build/test/lint/typecheck/regen gates and lander staging run on fleet hosts. The queue’s own lock (single consumer + host lock) serializes lands; enqueue wakes the consumer and callers get status via subscription/query, never by polling.

## 2. What folds in, what gets deleted

| Source | Folds into surviving path | Deleted |
| --- | --- | --- |
| `tooling/land` | Workspace guards, description validation, generated-file restore/regen rule, push verification/CAS, cleanup-after-verified-push, gate selection inputs | Whole `tooling/land/`, `node --run land`, its repo lock and wait queue, `--no-push`/`--keep-workspace`/`--local-heavy` flags |
| lead-tools `qadd.sh/.ts` | Enqueue refusals/precheck into `landing.enqueue` plus shared `tooling/preflight` | `qadd.sh`, `qadd.ts`, `land-queue.txt` direct writes; external copies after cutover |
| lead-tools `land-runner.sh` | Batching/waiting replaced by the plugin consumer; nobody waits on enqueue | `land-runner.sh`, polling loop, `landed.log` as source of truth |
| `tooling/land-queue/*.sh` | Host probe/drift/deploy, lanes, budgets, gate record parsing, post-push hooks, main-check/main-system/retake, orphan sweep, delete-landed | Every `.sh`: `land-git`, `main-check`, `main-system`, `retake-main`, `orphan-sweep`, `precheck`, `delete-landed`, `setup-lander`, `static-steps`, `landq.sh` launcher after CLI parity |
| `tooling/land-line/*.sh` | Staging/conflict rules become one internal staging operation; shared resolver remains TS | `land-line.sh`, `classify.sh`, `resolve.sh`, `set-budgets.sh` after TS ports |
| `tooling/land-shard/*.sh` | One TypeScript shard/rerun implementation used by the lander and remote test runner | `shard-unit.sh`, `rerun-alone.sh` after TS ports |
| `tooling/fleet-lead/sweep-remote.sh` | TS fleet cleanup command | Shell version |
| Plugin duplicate paths | Single plugin storage/queue, one consumer, one operation family | File-backed `landing.*` delegates, `landing-ledger.ts` TSV writer, `landing-fleet.ts` file parser, separate `integrations.*` pump/store surfaces, `landing-config.ts` external-file parser |
| Direct landing triggers | Land chip/turn/palette/TUI, `reviews.accept integrate`, `workspaces.autoLand`, backlog, leftovers, best-of enqueue instead of moving the base | Direct exposed `workspaces.integrate` path; keep implementation internal/non-exposed for the queue/tests only |

External lead-tools copies (`land-line.sh`, resolver copies, `land.sh`, `land-after.sh`, `deploy-lander.ts`) are retired by operator cutover after the repo ports land, not silently rewritten by a repo commit.

## 3. Ordered revisions

Port revisions **P1–P16** in §4 land before **R2**; each P is its own revision. Then:

| # | Conventional Commit title | Files touched | Verified via remote |
| --- | --- | --- | --- |
| R1 | `fix(workspace): count landed copies by source paths and ignore generated outputs` | `plugins/workspace/src/landed-copies.ts`, generated-path predicate from `tooling/regen/generated.ts`/`tooling/land/generated.ts`, `vcs-jj.ts`/`vcs-backend.ts`, `vcs-history.ts`, workspace tests | `node --run test:remote -- unit plugins/workspace/test/landed-copies.test.ts plugins/workspace/test/vcs-history.system.test.ts` |
| R2 | `feat(integration-queue): own fleet hosts, lanes and budgets in plugin settings` | `plugins/integration-queue/src/contracts.ts` options, `landing-config.ts`, `landing-host-steps.ts`, `landing-hosts.ts`, settings/setup tests | `node --run test:remote -- unit plugins/integration-queue/test/fleet-config.test.ts plugins/integration-queue/test/fleet-hosts.test.ts --typecheck` |
| R3 | `refactor(integration-queue): make plugin storage the one landing ledger` | `store.ts` migrations, `landing-ledger.ts`, `landing-consumer.ts`, `plugin.ts`, report/tally export readers; delete `landing-fleet.ts` file readers and `landing-ledger-main.ts` file-state path | `node --run test:remote -- unit plugins/integration-queue/test/fleet-ledger.test.ts plugins/integration-queue/test/fleet-consumer.test.ts` |
| R4 | `refactor(integration-queue): unify thread and revision landings under landing.enqueue` | `contracts.ts` (`source` union), `exposures.ts`, `landing-exposures.ts`, `plugin.ts`, queue panel/TUI, generated operation metadata | `node --run test:remote -- unit plugins/integration-queue/test/batch-claim.test.ts plugins/integration-queue/test/fleet-queue.test.ts` and `-- system plugins/integration-queue/test/ui.effect.test.ts` |
| R5 | `feat(integration-queue): execute every gate on a fleet host from one consumer` | `plugin.ts` remove local `workspacesStack`/`checksRun` pump, `landing-consumer.ts`, `landing-lane.ts`, `landing-host-steps.ts`, `landing-push.ts`, host-lock; use TS lander from P16 | `node --run test:remote -- system plugins/integration-queue/test/fleet-consumer.system.test.ts plugins/integration-queue/test/remote.system.test.ts` |
| R6 | `feat(workspace): make Land enqueue through the one landing operation` | `ui/workspace-chip.ts:134-155`, `ui-metadata.ts:95-111`, TUI workspaces panel, workspace exposures; remove public exposure of `workspaces.integrate` | `node --run test:remote -- system apps/web/test/workspace-land.system.test.ts` + `node --run test:remote -- unit plugins/workspace/test/exposures.test.ts` |
| R7 | `refactor(landing): route reviews, auto-land, backlog and leftovers through landing.enqueue` | `plugins/reviews/src/reviews-plugin.ts:246-250`, `plugins/workspace/src/landing.ts` auto-land, `plugins/backlog/src/service.ts:1214-1224`, `plugins/workspace/src/leftover-actions.ts`, best-of handoff | `node --run test:remote -- unit plugins/reviews/test plugins/backlog/test plugins/workspace/test/landing-model.test.ts` |
| R8 | `refactor(cli): remove node --run land and old queue entry points` | delete `tooling/land/**`, `package.json` `land` script, `tooling/land-queue/landq.sh`, plugin legacy `landing.ts`/`landing-ledger-main.ts` launcher, AGENTS/skills/README references; keep only TypeScript lander modules | `node --run test:remote -- unit plugins/integration-queue/test/fleet-launcher.test.ts apps/cli/test/ops-ids.test.ts` + `node --run test:remote -- typecheck` |

Cutover after R8: freeze intake at idle, back up state, reconcile queued/running entries, stop old starters, enable the plugin consumer, run one canary, then remove external lead-tools wrappers.

## 4. `.sh` → TypeScript porting order

One script per revision; add the TS implementation and parity test in that revision, switch callers, delete that `.sh` in the same revision. Leaves first; `land-git.sh` last because it calls most of them.

| # | Script → target | Revision title | Verified via remote |
| --- | --- | --- | --- |
| P1 | `tooling/land-line/classify.sh` → `tooling/land-line/classify.ts` | `refactor(land-line): port classify to TypeScript` | `test:remote -- unit tooling/land-line/test/classify.test.ts` |
| P2 | `tooling/land-line/resolve.sh` → `tooling/land-line/resolve.ts` | `refactor(land-line): port resolve to TypeScript` | `test:remote -- system tooling/land-line/test/resolve.system.test.ts` |
| P3 | `tooling/land-line/set-budgets.sh` → `tooling/land-line/set-budgets.ts` | `refactor(land-line): port set-budgets to TypeScript` | `test:remote -- unit tooling/land-line/test/set-budgets.test.ts` |
| P4 | `tooling/land-queue/orphan-sweep.sh` → `tooling/land-queue/orphan-sweep.ts` | `refactor(landing): port orphan-sweep to TypeScript` | `test:remote -- unit tooling/land-queue/test/orphan-sweep.test.ts` |
| P5 | `tooling/land-queue/delete-landed.sh` → `tooling/land-queue/delete-landed.ts` | `refactor(landing): port delete-landed to TypeScript` | `test:remote -- system tooling/land-queue/test/delete-landed.system.test.ts` |
| P6 | `tooling/land-queue/setup-lander.sh` → `tooling/land-queue/setup-lander.ts` | `refactor(landing): port setup-lander to TypeScript` | `test:remote -- unit tooling/land-queue/test/setup-lander.test.ts` |
| P7 | `tooling/land-queue/precheck.sh` → `tooling/preflight/precheck.ts` | `refactor(preflight): port precheck to TypeScript` | `test:remote -- unit tooling/preflight/test/precheck.test.ts` |
| P8 | `tooling/land-shard/shard-unit.sh` → `tooling/land-shard/shard-unit.ts` | `refactor(land-shard): port shard-unit to TypeScript` | `test:remote -- unit tooling/land-shard/test/shard-unit.test.ts` |
| P9 | `tooling/land-shard/rerun-alone.sh` → `tooling/land-shard/rerun-alone.ts` | `refactor(land-shard): port rerun-alone to TypeScript` | `test:remote -- unit tooling/land-shard/test/rerun-alone.test.ts` |
| P10 | `tooling/land-queue/static-steps.sh` → `tooling/land-queue/static-steps.ts` | `refactor(landing): port static-steps to TypeScript` | `test:remote -- unit tooling/land-queue/test/static-steps.test.ts` |
| P11 | `tooling/land-queue/retake-main.sh` → `tooling/land-queue/retake-main.ts` | `refactor(landing): port retake-main to TypeScript` | `test:remote -- system tooling/land-queue/test/retake-main.system.test.ts` |
| P12 | `tooling/land-queue/main-check.sh` → `tooling/land-queue/main-check.ts` | `refactor(landing): port main-check to TypeScript` | `test:remote -- system tooling/land-queue/test/main-check.system.test.ts` |
| P13 | `tooling/land-queue/main-system.sh` → `tooling/land-queue/main-system.ts` | `refactor(landing): port main-system to TypeScript` | `test:remote -- system tooling/land-queue/test/main-system.system.test.ts` |
| P14 | `tooling/fleet-lead/sweep-remote.sh` → `tooling/fleet-lead/sweep-remote.ts` | `refactor(fleet): port sweep-remote to TypeScript` | `test:remote -- unit tooling/fleet-lead/test/sweep-remote.test.ts` |
| P15 | `tooling/land-line/land-line.sh` → `plugins/integration-queue/src/landing-staging.ts` | `refactor(landing): port line staging into the queue` | `test:remote -- system plugins/integration-queue/test/fleet-intake.system.test.ts` |
| P16 | `tooling/land-queue/land-git.sh` → `plugins/integration-queue/src/lander-main.ts` + lander modules | `refactor(landing): port the fleet lander to TypeScript` | `test:remote -- system tooling/land-queue/test/land-git-batch.system.test.ts` + `plugins/integration-queue/test/fleet-lane.system.test.ts` |

## 5. Landed-copy rule decision

**Adopt path containment plus generated-path exclusion, with guards; not title-only and not whole-tree equality.**

Evidence for the problem: the strict rule (`plugins/workspace/src/landed-copies.ts:19-37`) requires same first line and identical whole-commit change (same paths/object ids, else empty whole `jj interdiff`). Commit `ac00fa3a` records that this still counts 19 revisions on the owner’s 63-revision chain because landed copies folded regenerated files, VISION merges, or fixes.

Proposed rule:

1. Find same-first-line revisions on `::base` (existing).
2. For each candidate, take its own changed source paths, including both rename endpoints and deletions. Exclude generated/derived paths from **one** shared predicate: `tooling/regen/generated.ts` `generatedPaths` plus recorded/evidence paths already listed by `tooling/land/generated.ts` (captures, screenshots/render parity, budget files where land regenerates/measures them).
3. Candidate is landed when a same-title copy has the same change on every candidate source path: per-path blob equality or `jj interdiff` limited to those paths. Extra paths the copy changed (regen folds, other docs merges) are ignored.
4. Guardrails:
   - A generated-only candidate never becomes landed merely because all its paths were excluded; require full equality or keep it pending.
   - A title-only match never counts; a different change on any candidate source path keeps it “to land”.
   - Empty revisions keep their separate rule.
   - Reuse the same generated-path predicate in lander/resolver, not a third list.
5. Limitation: narrowed equality handles copy-only extra paths and regenerated files, but not a copy that added extra lines to a path the candidate also edited (for example a VISION merge in the same file). Test the real 63-chain fixture; if that remains nonzero, add hunk-level containment only for append-only docs/indexes, never for code paths.

Tests: extend `workspaces.system.test.ts` / `vcs-history.system.test.ts` with the 63-chain shape: landed copy with extra regenerated paths and copy-only VISION edits hides (19→0), a different edit on a candidate source path stays visible, generated-only candidate stays pending.

## 6. Open questions for the owner

1. Operation family name: keep `landing.*` (recommended; matches Land button/CLI) or retain `integrations.*`? Design is identical; only generated command names change.
2. Must `tooling/land-queue/report.ts`, `tooling/burst/tally.ts`, and lead logs keep an append-only `ledger.tsv` export, or may they query/export plugin storage? This decides whether TSV survives as an export only.
3. May M4 perform lightweight jj/git staging and the CAS push, with only gates/tests on fleet hosts (recommended), or should even workspace staging happen on a fleet host?
4. For `reviews.accept`, auto-land and backlog “done when integrated”, is enqueue returning immediately the accepted semantic, with the item settling when the queue emits `landed`/`parked`?
5. Keep `workspaces.integrate` as an internal non-exposed primitive used by the queue/tests, or delete it entirely once every caller enqueues?
6. Confirm the generated/derived ignore set should include capture stamps/screenshots and the four size-budget files, not only `regen` outputs.

Verified: read-only `ast-outline`/`rg` inspection → file/line evidence above; no file edits made.  
Unverified: no tests, typecheck, or landing run, per read-only instruction.

## Decisions (owner, 2026-12-16)

Owner delegated these choices; the recommended answers are adopted:

1. Operation family: `landing.*`. `integrations.*` folds into it and is deleted.
2. TSV ledger survives only as an export generated from plugin storage; report.ts / tally.ts read storage.
3. M4 may do lightweight jj/git staging and the CAS push. Every gate, test, lint, typecheck and regen runs on fleet hosts.
4. `reviews.accept`, auto-land and backlog enqueue and return at once; items settle on the queue's `landed` / `parked` event.
5. `workspaces.integrate` stays as an internal, non-exposed primitive for the queue and tests.
6. The generated/derived ignore set includes capture stamps, screenshots and the four size-budget files, not only regen outputs.

Rules for every executor:

1. The M4 Mac only orchestrates: never run vitest, typecheck, regen, lint or `node --run land` locally. Checks run via `node --run test:remote` (AGENTS.md §Toolchain 12).
2. One script / logical change per revision. Conventional Commit title, body says why, no Co-Authored-By.
3. A ported script ships its TS implementation plus a parity/regression test, switches callers, and deletes the `.sh` in the same revision.
4. Land through the current remote land queue. Greens land; fix all reds together in one pass, requeue once. Rely on the queue lock, never poll.
