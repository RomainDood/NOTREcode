# land-shard

`shard-unit.sh` runs the whole `unit` Vitest project of one checkout split across the fleet hosts in parallel, and
merges the answer. The lander's FULL lane (a line the test selector refuses) and `main-check.sh` (the full run after
every push, which refreshes main's known reds and the selector's map) both use it.

```sh
shard-unit.sh <tree> <out-dir> [--tag <name>] [--record]
```

Why: on 2026-12-07 almost every line fell back to the whole unit project, which ran on cachyos alone: 13–23 min per
line at load 30–60, OOM-killed twice in a row on main-check, so two or three lines landed per hour while ten waited.

## How it splits

1. **Hosts** come from `$SHARD_HOSTS_FILE` (or `LANDER_SHARD_HOSTS` of the `LANDER_CONFIG` file `setup-lander.sh` writes; no default), one per line:
   `<name> <ssh-target|local> <port> <cores> <max-workers> <speed>`. Each is probed first (load, free memory):
   `workers = min(max, cores − load1, free GB / 1.5)`; under two it is skipped, and an unreachable host is skipped. The
   lander itself (`local`) always keeps two workers, because the other gates run beside its shard. When the hosts left
   offer fewer than `SHARD_MIN_CAPACITY` (8) workers, the reachable skipped ones are taken back at two workers.
   `SHARD_EXCLUDE=<regex>` leaves hosts out; `SHARD_RESERVE=<regex>` keeps them in reserve, used only when the others'
   capacity is under `SHARD_MIN_CAPACITY` (main-check reserves the lander, so a run with emi down and cachyos loaded still
   completes; `test/reserve-stub.sh [<shard-unit.sh>]`).
2. **One shared queue, longest first (2026-12-07).** `vitest list --filesOnly --project unit` names the files; each
   file's duration comes from `$SHARD_DURATIONS` (Vitest's `results.json` of the last full run, in reference-host
   milliseconds; an unknown file counts as 3 s). The plan packs the files longest first into chunks of about
   `SHARD_CHUNK_SECONDS` (20 s; `SHARD_CHUNK_MIN_SECONDS` 10). Chunks are only the claim unit: each host claims its
   share of the next round under one `mkdir` lock, runs every claimed chunk in ONE `vitest run`, measures what it did
   (reference seconds per wall second), and claims its share of the next round; a round is about 1/3 of the remaining
   wall time (`SHARD_ROUNDS`). A host whose `speed` overstates it therefore takes less work, and one whose run leaves
   no Vitest summary (OOM, ssh drop) stops claiming — its chunks are retried at the end on a host that finished its own.
   The first design ran one Vitest per chunk: it measured 11m19s against 9m06s for the static split, because Vitest's
   startup was paid per chunk and every chunk ended waiting for its longest file.
3. **Trees.** The lander runs its shard in `<tree>`. A remote host gets the tree by `rsync` (no `node_modules`, no
   `.git`) into `<SHARD_REMOTE_ROOT>/shard-<tag>`, the queue beside it in
   `<SHARD_REMOTE_ROOT>/shard-<tag>.queue`, and installs from the lockfile against its own pnpm store
   (`--frozen-lockfile --prefer-offline`, 4–30 s warm). Each round ships its claimed file list with the run, so a
   missing list can never fall back to `vitest run` with no filter.
4. **CPU class (2026-12-08).** On cachyos, `ananicy-cpp` puts every ssh-started process, and every `node`, in
   `SCHED_IDLE`: the shard there shared the CPU evenly with every helper run and delivered 0.27 reference seconds per
   worker-second against 1.0 for the same host alone (queue rates 16:30: cachyos 0.51 for 2 workers, m1 2.50). A remote
   run now promotes its own session (the shell, Vitest and every test child, re-applied every 5 s because ananicy
   re-idles each new exec) to `SCHED_OTHER` nice 0, which an unprivileged user may do there (`RLIMIT_NICE` 31), so the
   shard wins over the idle helper runs; the idle-class runnable threads also come off the host's load1, so a host busy
   with helpers still gives the shard its workers. `SHARD_PROMOTE=0` turns both off, and a host without `chrt` runs as
   before.
5. **Answer.** `tests.log` holds every shard's output under `=== shard <host>` (`=== batch N <host>` inside), so the
   lander's triage (known reds per file, rerun alone, flakes) reads it unchanged. `rc` is 0 green, 1 a test failed, 75 a
   chunk never completed (the lander turns 75 into `HOST_FAILED`, which requeues instead of refusing). `shards.note` is
   one line the lander prints in its VERDICT: `sharded 3m40s: m1 4w 803f i0s 2m31s; emi 8w 1189f i29s 3m38s;
   ends m1 2m31s emi 3m38s spread 1m07s; queue 222 chunks of ~20s (2035 files, 5171s, longest 86s)`.
6. **Record.** With `--record`, the static split runs one Vitest per host with `--experimental.recordDependencies`
   (a batched run would have to merge the dependency record and the read traces after every batch); the per-host
   `dependencies.json` files are merged (module lists re-interned) and so are the `results.json` durations, scaled by
   each host's speed so the next plan keeps one unit. Each shard also runs with `NOTRECODE_TRACE_READS=1` (off with
   `SHARD_TRACE=0`), and the per-file read traces it ships back are merged into `reads.json`, the trace
   [test-select](../test-select/README.md#read-traces-package-consumers-and-the-fallback) answers data paths from.

Measured on 2026-12-07 (the lander m1-perso M1 Pro, emi-fixe Ryzen 7 3800X under WSL, cachyos Ryzen 5 2600). These rows
are the static split; the numbers of the queue are in [verification/bench/unit-speed](../../verification/bench/unit-speed/README.md):

| Run                          | Total  | m1 (lander)          | emi                      | cachyos                      |
| ---------------------------- | ------ | -------------------- | ------------------------ | ---------------------------- |
| probe, uncalibrated          | 5m38s  | 4w 803 files 2m32s   | 8w 1 189 files 5m38s     | skipped, load 37             |
| landing l-r50-plan2, 01:41   | 4m30s  | 4w 1 301 files 4m05s | 8w 693 files 35s + 3m55s | skipped, load 12             |
| landing l-r50-plan2, 01:50   | 6m35s  | 2w 995 files 5m50s   | 6w 781 files 12s + 6m23s | 2w 218 files 72s + 2m09s     |
| main-check 3632777d, 01:48   | 8m40s  | 2w 797 files 5m51s   | 8w 838 files 58s + 6m11s | failed shipping, rerun on m1 |
| before: cachyos alone, 01:28 | 11m02s | —                    | —                        | 10w, the whole project       |

The second landing ran beside the first sharded main-check, so both shared every host and the load-based share left
the lander two workers. Since then the lander always keeps its configured workers (its load is mostly its own gates),
and main-check runs with `SHARD_EXCLUDE=m1`, on emi and cachyos only. The main-check row also found a race: `rsync`
shipped the tree while the lander's own shard was writing `apps/web/dist`, so the remote shards now ship first, the
ignored build folders stay home, and rsync's "files vanished" exit counts as shipped. Speeds in `shard-hosts.tsv` came
from the probe: m1 4.8, emi 1.2, cachyos 1.0.

## The fleet scripts that call it

They live outside the repository (on the lander `~/fleet/bin`, on the lead's Mac the fleet folder); each change keeps
the previous version beside it as `<script>.bak-shard`.

| Script          | Change (2026-12-07)                                                                                                    |
| --------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `land-git.sh`   | The FULL lane runs `shard-unit.sh "$W" "$G/shards" --tag lander` instead of rsync + one `vitest run` on cachyos; the   |
|                 | shard note joins `SELECTNOTE`, so the VERDICT prints per-shard times; rc 75 writes `tests.host` (HOST_FAILED).         |
|                 | A batch whose stacked lines both moved a size budget (a budget-file conflict, or two members touching one) takes the   |
|                 | incoming side, then runs `set-budgets.sh` once on the integrated tree and commits `build: size budgets for the landing |
|                 | batch …`with the`Budget-Raise:` trailers.                                                                              |
| `main-check.sh` | Runs on the lander's own worktree `~/fleet/wt/_main-check` through `shard-unit.sh --record` instead of on cachyos      |
|                 | alone; keeps the merged map and copies the merged durations to `~/fleet/test-map/results.json` for the next plan.      |

The same change made a conflict in the research index, the scene index, a `*.gen.json`, a `generated/` file or a capture
stamp count as generated in a batch (take the incoming side, regenerate once): every line regenerates
`research/README.md`, so two lines in one batch always conflicted there. `test/land-git-batch-stub.sh [<land-git.sh>]`
stages two such lines through the lander's own `stage` in a scratch repository (5/5 on the new script, 0/5 on
`land-git.sh.bak-shard`, which refuses the second line as CONFLICTS).

`tooling/land-line/set-budgets.sh` is the budget step both `land-line.sh` (per line, against main) and `land-git.sh`
(once per batch) run; the lander keeps a copy in `~/fleet/bin`.

`SHARD_ONLY=<regex>` limits a run to the unit files matching it, for a probe of the script itself, never for a gate;
`SHARD_EXCLUDE=<regex>` leaves hosts out by name. `SHARD_PROJECT=system` runs that project's files instead of `unit`
(durations from `projects.system` of `SHARD_DURATIONS`) and `SHARD_WORKER_CAP=<n>` caps every host's workers: the gate's
system step and main-check shard system files with both, two workers a host. `SHARD_FILES=<file>` runs only the files it lists: the lander
shards a selection whose recorded work is over about 60 s on m1 alone (results.json reference seconds / 12.7;
`LAND_SHARD_ABOVE`, `LAND_SHARD_SPEED`), because 400-900 selected files took 180-520 s there against about 215 s for the
whole project sharded. m1 keeps its 4 workers for the lander's own shard. Since 2026-12-07 (`land-git.sh.bak-r67`) the
lander's gate folder is `~/fleet/land-git-gates` (was `/tmp`, which a reboot wipes), it restores main-check's
`reads.json` beside the map, and the VERDICT names every `fallback:` path the selector answered by owning package.

## Rerunning a new red alone, elsewhere (2026-12-07)

A unit failure that is not red on main used to rerun alone on the lander, which had just run every gate at once: on
2026-12-07 lines bounced on files that pass alone (flows, media, file-changed, composer-popover-slot). `land-git.sh`'s
`triage` now hands the tests gate's new reds to `rerun-alone.sh <tree> <out-log> <file>…` (the lander keeps a copy in
`~/fleet/bin`; previous `land-git.sh` beside it as `land-git.sh.bak-rerunhost`). It ranks the hosts of
`shard-hosts.tsv` by load1 / cores, skips unreachable ones and those under 2 GB free, and runs the files with one worker
on the least-loaded host (rsync into `<SHARD_REMOTE_ROOT>/rerun-alone`, install from the lockfile), up to two completed runs: the
second, on the next host, runs only what the first left red. A test is new red only when it failed on every try; a
host that gives no vitest summary does not count as a try, and when none completes every failure stands (exit 75). The
VERDICT says where: `tests: FLAKY n passed alone on cachyos (…)` or `… first new: <id>; reran alone on cachyos,emi`.
The system gate still reruns on the lander (its bundle tests need the lander's build).

`test/rerun-alone-stub.sh [<land-git.sh>]` drives the script and the lander's own `triage` with stub `ssh`, `rsync` and
`pnpm` (17/17 on the new `land-git.sh`, 12/17 on the previous one, which reruns on the loaded lander). One real run
from the lead's Mac: a unit file reran on cachyos in 26 s (cold install) and on emi, both green.
