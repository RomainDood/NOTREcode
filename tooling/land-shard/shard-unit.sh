#!/usr/bin/env bash
# shard-unit.sh <tree> <out-dir> [--tag <name>] [--record]
# Runs the whole `unit` Vitest project of <tree> (a checkout with node_modules installed, on this host) split across the
# fleet hosts in parallel, and merges the answer into <out-dir>:
#   tests.log      every shard's output, one `=== shard <host>` header each (FAIL lines and summaries as vitest prints)
#   shards.note    one line: per host, workers, files, chunks, install and run seconds, the end times and their spread
#   rc             0 green, 1 a test failed (every chunk complete), 75 a chunk never completed (host failure)
# --record adds `--experimental.recordDependencies` and merges every shard's dependencies.json and results.json into
# <out-dir>/dependencies.json and <out-dir>/results.json (main-check keeps them as the selector's map). It also traces
# what each file reads, lists and probes (NOTRECODE_TRACE_READS=1, tooling/vitest/trace-reads.ts; SHARD_TRACE=0 turns
# that off) and merges the traces into <out-dir>/reads.json, which the selector reads beside the record.
# SHARD_FILES=<file>: only the unit files it lists, one per line (the lander's large selections), never the whole project.
# SHARD_PROJECT=<name>: the Vitest project to run (unit by default; the gate's `system` step shards its files the same way,
# durations read from projects.<name> of SHARD_DURATIONS). SHARD_WORKER_CAP=<n>: at most n workers on any host (a system
# file drives a browser and a server, so its gate shard runs two per host).
#
# One shared work queue (2026-12-07). The plan packs the files, longest first, into chunks of about
# `SHARD_CHUNK_SECONDS` reference seconds (20; the target shrinks for a small selection). The chunks are only the claim
# unit: a host claims its share of the next round under one `mkdir` lock, runs every claimed chunk in ONE Vitest
# invocation, then measures what it actually did (reference seconds per wall second) and claims its share of the next
# round. Each round takes about 1/3 of the remaining wall time, so the shares go to the hosts that really finish work
# and the shards end together instead of the plan's `speed` deciding. Measured 2026-12-07 before this change: the static
# split sent 80 % of the reference seconds to the lander (configured speed 4.8, real throughput about 3.1) and it ended
# 2 to 3 minutes after emi and cachyos. A host whose batch leaves no Vitest summary (OOM, ssh drop) stops claiming, and
# the end pass retries every chunk it held on another host.
# `--record` keeps one run per host: the dependency record and the read traces are written per run, so a batched run
# would have to merge the cache after every batch; only main-check (a full run) calls `--record`.
#
# Hosts come from $SHARD_HOSTS_FILE (no default: the lander.conf names it), one per line:
#   <name> <ssh-target|local> <port> <cores> <max-workers> <speed>
# A host is probed first (load, free memory): workers = min(max, cores - load1, free GB / 1.5); under 2 it is skipped,
# and an unreachable host is skipped. Each file's duration comes from $SHARD_DURATIONS (Vitest's results.json of the
# last full run, in reference-host milliseconds; an unknown file counts as 3 s). Remote hosts get the tree by rsync (no
# node_modules, no .git) into $SHARD_REMOTE_ROOT/shard-<tag>, install from the lockfile against their own pnpm store, and get
# the queue beside it (`$SHARD_REMOTE_ROOT/shard-<tag>.queue`).
set -uo pipefail
TREE=${1:?usage: shard-unit.sh <tree> <out-dir> [--tag <name>] [--record]}; OUT=${2:?out-dir}; shift 2
TAG=lander; RECORD=0
while [ $# -gt 0 ]; do case $1 in --tag) TAG=${2:?}; shift 2 ;; --record) RECORD=1; shift ;; *) echo "shard-unit: unknown $1" >&2; exit 64 ;; esac; done
TRACE=0; [ "$RECORD" = 1 ] && TRACE=${SHARD_TRACE:-1}
PROJECT=${SHARD_PROJECT:-unit}
READS=node_modules/.vitest/reads
# Locations come from the environment or the host's lander.conf (LANDER_CONFIG, written by setup-lander.sh); nothing is
# derived from a home directory. SHARD_HOSTS_FILE (LANDER_SHARD_HOSTS) and SHARD_DURATIONS (LANDER_TEST_MAP/results.json)
# are required; SHARD_REMOTE_ROOT (LANDER_SHARD_REMOTE_ROOT, the folder on a remote host that takes the tree, relative to
# its login directory or absolute) is required once a host is remote. SHARD_REMOTE_PATH is prepended to PATH there (else
# node and pnpm come from that host's own PATH) and SHARD_REMOTE_TMP is its TMPDIR (else its default).
CONFIG_WHY=""
if [ -n "${LANDER_CONFIG:-}" ]; then
  if [ -f "$LANDER_CONFIG" ]; then . "$LANDER_CONFIG"; else CONFIG_WHY="LANDER_CONFIG=$LANDER_CONFIG does not exist"; fi
fi
HOSTS_FILE=${SHARD_HOSTS_FILE:-${LANDER_SHARD_HOSTS:-}}
DUR=${SHARD_DURATIONS:-${LANDER_TEST_MAP:+$LANDER_TEST_MAP/results.json}}
REMOTE_ROOT=${SHARD_REMOTE_ROOT:-${LANDER_SHARD_REMOTE_ROOT:-}}
REMOTE_PATH=${SHARD_REMOTE_PATH:-${LANDER_SHARD_REMOTE_PATH:-}}
REMOTE_TMP=${SHARD_REMOTE_TMP:-${LANDER_SHARD_REMOTE_TMP:-}}
[ -n "$CONFIG_WHY" ] || [ -n "$HOSTS_FILE" ] || CONFIG_WHY="no SHARD_HOSTS_FILE (LANDER_SHARD_HOSTS)"
[ -n "$CONFIG_WHY" ] || [ -f "$HOSTS_FILE" ] || CONFIG_WHY="the shard hosts file $HOSTS_FILE does not exist"
[ -n "$CONFIG_WHY" ] || [ -n "$DUR" ] || CONFIG_WHY="no SHARD_DURATIONS (LANDER_TEST_MAP)"
[ -n "$CONFIG_WHY" ] || [ -n "$REMOTE_ROOT" ] || ! awk '$1 !~ /^#/ && NF && $2 != "local" {f=1} END{exit !f}' "$HOSTS_FILE" \
  || CONFIG_WHY="$HOSTS_FILE lists a remote host but there is no SHARD_REMOTE_ROOT (LANDER_SHARD_REMOTE_ROOT)"
[ -z "$CONFIG_WHY" ] || CONFIG_WHY="missing config: $CONFIG_WHY; write this host's lander.conf with tooling/land-queue/setup-lander.sh and pass LANDER_CONFIG=<path>"
TIMEOUT=${SHARD_TIMEOUT:-1500}
MIN_CAP=${SHARD_MIN_CAPACITY:-8}
CHUNK_SECONDS=${SHARD_CHUNK_SECONDS:-20}
CHUNK_MIN_SECONDS=${SHARD_CHUNK_MIN_SECONDS:-10}
ROUNDS=${SHARD_ROUNDS:-3}
CHUNK_TIMEOUT=${SHARD_CHUNK_TIMEOUT:-900}
# SHARD_ONLY=<regex>: only the unit files matching it (a probe or a test of this script, never a gate).
# SHARD_EXCLUDE=<regex>: host names to leave out.
# SHARD_RESERVE=<regex>: hosts used only when the others' capacity is under SHARD_MIN_CAPACITY (main-check keeps the
# lander for the landings, but a run with emi down and cachyos loaded must still complete on the lander: 2026-12-07,
# no main-check completed for hours at cachyos 2 workers).
# Expanded on the remote host: its PATH and TMPDIR come from the config, or stay that host's own.
RPATH="${REMOTE_PATH:+export PATH=\"$REMOTE_PATH\":\$PATH; }${REMOTE_TMP:+mkdir -p \"$REMOTE_TMP\" && export TMPDIR=\$(cd \"$REMOTE_TMP\" && pwd); }true"
# 2026-12-08 (r105, previous version: shard-unit.sh.bak-r105): on cachyos ananicy-cpp puts every ssh-started process and
# every `node` in SCHED_IDLE, so this shard shared the CPU evenly with every helper and fixer run there (load 17-29 on 12
# cores) and ran at 0.27 recorded s per worker-second (queue rates 16:30: cachyos 0.51 for 2 workers, m1 2.50). The remote
# run promotes its own session (the shell, vitest and every test child, every 5 s, since ananicy re-idles a new exec) to
# SCHED_OTHER nice 0, which an unprivileged user may do there (RLIMIT_NICE 31): the shard then wins over the idle runs.
# SHARD_PROMOTE=0 turns it off; a host without chrt runs as before.
if [ "${SHARD_PROMOTE:-1}" = 1 ]; then
  RPATH="$RPATH; "'command -v chrt >/dev/null && (s=$$; while kill -0 $s; do for p in $(ps -o pid= -s $s); do for t in /proc/$p/task/*; do chrt -o -p 0 ${t##*/}; renice -n 0 -p ${t##*/}; done; done; sleep 5; done) >/dev/null 2>&1 </dev/null & true'
fi
CACHEDIR=node_modules/.vitest/vitest/da39a3ee5e6b4b0d3255bfef95601890afd80709
command -v timeout >/dev/null || timeout() { shift; "$@"; }  # macOS hosts ship no coreutils timeout
rm -rf "$OUT"; mkdir -p "$OUT"
if [ -n "$CONFIG_WHY" ]; then echo "shard-unit: $CONFIG_WHY" >&2; echo "$CONFIG_WHY" >"$OUT/shards.note"; echo 75 >"$OUT/rc"; exit 75; fi
QUEUE=$OUT/queue; mkdir -p "$QUEUE"
TREE=$(cd "$TREE" && pwd -P) || exit 64
rssh() { local t=$1 p=$2; shift 2; ssh -n -o ConnectTimeout=6 -o BatchMode=yes -o ServerAliveInterval=30 -p "$p" "$t" "$@"; }
secs() { printf '%dm%02ds' $(($1 / 60)) $(($1 % 60)); }

# probe <name> <target> <port> <cores> <maxw> → prints `<workers> <load>`, or `0 <why>`
probe() {
  local load mem w
  if [ "$2" = local ]; then
    load=$( (sysctl -n vm.loadavg 2>/dev/null | awk '{print $2}') || cut -d' ' -f1 /proc/loadavg); mem=999
  else
    # The idle-class runnable threads (ananicy's SCHED_IDLE helper runs) are not this shard's competition once it promotes
    # itself (RPATH above): they come off load1, so a host busy with helpers still gives the lander its workers.
    local idle=0
    read -r load mem idle < <(rssh "$2" "$3" 'echo $(cut -d" " -f1 /proc/loadavg) $(awk "/MemAvailable/{print int(\$2/1048576)}" /proc/meminfo) $(ps -eLo cls=,stat= | awk "\$1 == \"IDL\" && \$2 ~ /^R/ {n++} END {print n+0}")' 2>/dev/null) || true
    [ -z "${load:-}" ] && { echo "0 unreachable"; return; }
    [ "${SHARD_PROMOTE:-1}" = 1 ] && load=$(awk -v l="$load" -v i="${idle:-0}" 'BEGIN { x = l - i; if (x < 0) x = 0; printf "%.2f", x }')
  fi
  w=$(awk -v c="$4" -v l="$load" -v m="$mem" -v x="$5" 'BEGIN{w=int(c-l); if (int(m/1.5)<w) w=int(m/1.5); if (x<w) w=x; if (w<0) w=0; print w}')
  # The lander's load is mostly its own gates running beside this shard: it keeps its full share (2026-12-07, a load-based
  # share gave it 2 workers and the run took 6m35s instead of 4m30s).
  [ "$2" = local ] && w=$5
  # A loaded lander (land-git's load_cap) keeps fewer workers for its own shard.
  [ "$2" = local ] && [ -n "${SHARD_LOCAL_MAX_WORKERS:-}" ] && [ "$SHARD_LOCAL_MAX_WORKERS" -lt "$w" ] && w=$SHARD_LOCAL_MAX_WORKERS
  [ -n "${SHARD_WORKER_CAP:-}" ] && [ "$SHARD_WORKER_CAP" -lt "$w" ] && w=$SHARD_WORKER_CAP
  if [ "$w" -lt 2 ]; then echo "0 load-$load-mem-${mem}G"; else echo "$w $load"; fi
}

ACTIVE=(); SKIPPED=(); SKIPNOTE=""; RESERVE=()
declare -A TARGET PORT WORKERS SPEED
while read -r name target port cores maxw speed; do
  case $name in '' | \#*) continue ;; esac
  if [ -n "${SHARD_EXCLUDE:-}" ] && echo "$name" | grep -qE "^($SHARD_EXCLUDE)$"; then SKIPNOTE="$SKIPNOTE $name excluded;"; continue; fi
  read -r w why < <(probe "$name" "$target" "$port" "$cores" "$maxw")
  TARGET[$name]=$target; PORT[$name]=$port; SPEED[$name]=$speed
  if [ "$w" = 0 ]; then SKIPNOTE="$SKIPNOTE $name skipped ($why);"; SKIPPED+=("$name:$why"); continue; fi
  if [ -n "${SHARD_RESERVE:-}" ] && echo "$name" | grep -qE "^($SHARD_RESERVE)$"; then RESERVE+=("$name:$w"); SKIPNOTE="$SKIPNOTE $name reserve;"; continue; fi
  WORKERS[$name]=$w; ACTIVE+=("$name")
done <"$HOSTS_FILE"
# Too little capacity left (every remote host loaded): take back the reachable skipped ones at two workers.
cap=0; for h in "${ACTIVE[@]:-}"; do [ -n "$h" ] && cap=$((cap + WORKERS[$h])); done
if [ "$cap" -lt "$MIN_CAP" ]; then
  for r in "${RESERVE[@]:-}"; do
    [ -z "$r" ] && continue; h=${r%%:*}; WORKERS[$h]=${r#*:}; ACTIVE+=("$h"); cap=$((cap + WORKERS[$h]))
    SKIPNOTE="${SKIPNOTE/ $h reserve;/ $h reserve taken (others under $MIN_CAP workers);}"
  done
fi
if [ "$cap" -lt "$MIN_CAP" ]; then
  for s in "${SKIPPED[@]:-}"; do
    [ -z "$s" ] && continue; case $s in *unreachable*) continue ;; esac
    h=${s%%:*}; WORKERS[$h]=2; ACTIVE+=("$h"); SKIPNOTE="${SKIPNOTE/ $h skipped/ $h taken back at 2w}"
  done
fi
[ ${#ACTIVE[@]} = 0 ] && { echo "no shard host reachable:$SKIPNOTE" >"$OUT/shards.note"; echo 75 >"$OUT/rc"; exit 75; }

# The file list of the tree as Vitest sees it.
(cd "$TREE" && pnpm exec vitest list --filesOnly --project $PROJECT --json="$OUT/list.json" >/dev/null 2>"$OUT/list.err") \
  || { echo "vitest list failed: $(tail -1 "$OUT/list.err")" >"$OUT/shards.note"; echo 75 >"$OUT/rc"; exit 75; }
for h in "${ACTIVE[@]}"; do printf '%s %s %s\n' "$h" "${WORKERS[$h]}" "${SPEED[$h]}"; done >"$OUT/hosts.active"

# plan_static: the split before the queue, kept for --record (one run per host keeps the record and the traces whole):
# longest first, each file to the host whose least busy worker would finish it earliest.
plan_static() {
  node -e '
const fs = require("fs"), [list, dur, hostsFile, out, root] = process.argv.slice(1);
const known = (() => { try { return JSON.parse(fs.readFileSync(dur, "utf8")).projects[process.env.SHARD_PROJECT || "unit"].files } catch { return {} } })();
const only = process.env.SHARD_ONLY ? new RegExp(process.env.SHARD_ONLY) : undefined;
const picked = process.env.SHARD_FILES ? new Set(fs.readFileSync(process.env.SHARD_FILES, "utf8").split("\n").filter(Boolean)) : undefined;
const files = JSON.parse(fs.readFileSync(list, "utf8")).map((f) => f.file.startsWith(root + "/") ? f.file.slice(root.length + 1) : f.file).filter((f) => (!only || only.test(f)) && (!picked || picked.has(f)));
const hosts = fs.readFileSync(hostsFile, "utf8").trim().split("\n").map((l) => { const [name, w, s] = l.split(" "); return { name, lanes: Array(Number(w)).fill(0), speed: Number(s), files: [], ms: 0 } });
const ms = (f) => known[f]?.duration ?? 3000;
for (const f of [...new Set(files)].sort((a, b) => ms(b) - ms(a))) {
  let best, bestEnd = Infinity, bestLane = 0;
  for (const h of hosts) { const i = h.lanes.indexOf(Math.min(...h.lanes)); const end = h.lanes[i] + ms(f) / h.speed; if (end < bestEnd) { best = h; bestEnd = end; bestLane = i } }
  best.lanes[bestLane] = bestEnd; best.files.push(f); best.ms += ms(f);
}
for (const h of hosts) fs.writeFileSync(`${out}/queue/record-${h.name}.files`, h.files.join("\n") + "\n");
' "$OUT/list.json" "$DUR" "$OUT/hosts.active" "$OUT" "$TREE" >"$OUT/plan.txt" || { echo "shard plan failed" >"$OUT/shards.note"; echo 75 >"$OUT/rc"; exit 75; }
}

# plan_queue: longest first into chunks of about the target; chunk names are the queue order, so the glob below pops the
# longest chunk first (a chunk holding one 90 s file is its own chunk and goes out before the small ones fill in).
plan_queue() {
  node -e '
const fs = require("fs"), [list, dur, hostsFile, out, root] = process.argv.slice(1);
const known = (() => { try { return JSON.parse(fs.readFileSync(dur, "utf8")).projects[process.env.SHARD_PROJECT || "unit"].files } catch { return {} } })();
const only = process.env.SHARD_ONLY ? new RegExp(process.env.SHARD_ONLY) : undefined;
const picked = process.env.SHARD_FILES ? new Set(fs.readFileSync(process.env.SHARD_FILES, "utf8").split("\n").filter(Boolean)) : undefined;
const files = JSON.parse(fs.readFileSync(list, "utf8")).map((f) => f.file.startsWith(root + "/") ? f.file.slice(root.length + 1) : f.file).filter((f) => (!only || only.test(f)) && (!picked || picked.has(f)));
const hosts = fs.readFileSync(hostsFile, "utf8").trim().split("\n").filter(Boolean).map((l) => l.split(" "));
const ms = (f) => known[f]?.duration ?? 3000;
const unique = [...new Set(files)].sort((a, b) => ms(b) - ms(a));
const total = unique.reduce((sum, f) => sum + ms(f), 0);
const workers = hosts.reduce((sum, [, w]) => sum + Number(w), 0);
const max = Number(process.env.SHARD_CHUNK_SECONDS || 20) * 1000;
const min = Number(process.env.SHARD_CHUNK_MIN_SECONDS || 10) * 1000;
// Chunks are the claim unit, so a small one keeps the last round of a fast host short; the claim loop packs many into
// each batch (about one round of wall time), so startup is paid per round, not per chunk.
const target = Math.max(min, Math.min(max, Math.round(total / (workers * 4))));
const chunks = [];
for (const f of unique) {
  const into = chunks.find((c) => c.left >= ms(f));
  if (into) { into.files.push(f); into.ms += ms(f); into.left -= ms(f); into.max = Math.max(into.max, ms(f)) }
  else chunks.push({ files: [f], ms: ms(f), left: target - ms(f), max: ms(f) });
}
chunks.sort((a, b) => b.ms - a.ms);
chunks.forEach((c, i) => {
  const name = `chunk-${String(i).padStart(4, "0")}`;
  fs.writeFileSync(`${out}/queue/${name}.files`, c.files.join("\n") + "\n");
  fs.writeFileSync(`${out}/queue/${name}.meta`, `${c.files.length} ${Math.round(c.ms)} ${Math.round(c.max)}\n`);
});
fs.writeFileSync(`${out}/queue/remaining`, String(Math.round(total)));
fs.writeFileSync(`${out}/queue/rates`, "");
const longest = chunks[0];
if (longest) console.log(`queue ${chunks.length} chunks of ~${Math.round(target / 1000)}s (${unique.length} files, ${Math.round(total / 1000)}s, longest ${Math.round(longest.ms / 1000)}s)`);
else console.log("queue 0 chunks (nothing to run)");
' "$OUT/list.json" "$DUR" "$OUT/hosts.active" "$OUT" "$TREE" >"$OUT/plan.txt" || { echo "shard plan failed" >"$OUT/shards.note"; echo 75 >"$OUT/rc"; exit 75; }
}

REC=""; [ "$RECORD" = 1 ] && REC="--experimental.recordDependencies"

# complete <log> <files>: the run's own summary is its LAST `Test Files` line and counts every file the run was given;
# tests that spawn vitest print summaries of their own mid-log, so "a summary exists" proves nothing.
complete() {
  local n; n=$(sed 's/\x1b\[[0-9;]*m//g' "$1" | grep -E '^ +Test Files ' | tail -1 | sed -nE 's/.*\(([0-9]+)\)[[:space:]]*$/\1/p')
  [ -n "$n" ] && [ "$n" -ge "$(grep -c . "$2")" ]
}

# run_chunk <host> <files-list> <workers> <log>: one Vitest invocation over the list; writes <log>.rc.
run_chunk() {
  local h=$1 list=$2 w=$3 log=$4 dir="$REMOTE_ROOT/shard-$TAG" rc ssh_e
  if [ ! -s "$list" ]; then
    echo "shard-unit: an empty file list reached run_chunk (a missing list would run the whole project)" >"$log"
    echo 75 >"$log.rc"; return 1
  fi
  if [ "${TARGET[$h]}" = local ]; then
    (cd "$TREE" && NOTRECODE_TRACE_READS=$TRACE timeout "$CHUNK_TIMEOUT" pnpm exec vitest run --project $PROJECT --maxWorkers="$w" $REC $(cat "$list")) >"$log" 2>&1; rc=$?
  else
    # A claimed batch is made on this host after the tree shipped, so its list travels with the run.
    ssh_e="ssh -p ${PORT[$h]} -o ConnectTimeout=6 -o BatchMode=yes"
    if ! rsync -a -e "$ssh_e" "$list" "${TARGET[$h]}:$REMOTE_ROOT/shard-$TAG.queue/" >>"$log" 2>&1; then
      echo "shard-unit: shipping the file list to $h failed" >>"$log"; echo 75 >"$log.rc"; return 1
    fi
    rssh "${TARGET[$h]}" "${PORT[$h]}" "$RPATH; cd $dir && NOTRECODE_TRACE_READS=$TRACE timeout $CHUNK_TIMEOUT pnpm exec vitest run --project $PROJECT --maxWorkers=$w $REC \$(cat ../shard-$TAG.queue/$(basename "$list"))" >"$log" 2>&1; rc=$?
  fi
  echo "$rc" >"$log.rc"
}

# ship_and_install <host> <log>: the tree once, the queue beside it, then the lockfile install. Touches <log>.shipped as
# soon as the tree is there, so the local shard (which writes apps/web/dist) starts only after every tree has shipped.
ship_and_install() {
  local h=$1 log=$2 dir="$REMOTE_ROOT/shard-$TAG" shipped
  [ "${TARGET[$h]}" = local ] && { touch "$log.shipped"; return 0; }
  local ssh_e="ssh -p ${PORT[$h]} -o ConnectTimeout=6 -o BatchMode=yes"
  # The ignored build and scratch folders stay home: tests create and delete them while the tree ships (2026-12-07,
  # rsync lost apps/web/dist mid-copy and the cachyos shard failed). Exit 24 is "some files vanished", not a failure.
  rsync -a --delete -e "$ssh_e" --exclude node_modules --exclude .git --exclude dist --exclude dist.next --exclude dist.prev \
    --exclude .tmp --exclude .runtime --exclude .turbo --exclude .alchemy --exclude '*.tsbuildinfo' "$TREE/" "${TARGET[$h]}:$dir/" >"$log" 2>&1
  shipped=$?; [ "$shipped" = 24 ] && shipped=0
  touch "$log.shipped"
  [ "$shipped" = 0 ] || return 1
  rsync -a --delete -e "$ssh_e" "$QUEUE/" "${TARGET[$h]}:$REMOTE_ROOT/shard-$TAG.queue/" >>"$log" 2>&1 || return 1
  rssh "${TARGET[$h]}" "${PORT[$h]}" "$RPATH; cd $dir && git init -q 2>/dev/null; timeout 900 pnpm install --frozen-lockfile --prefer-offline >../shard-$TAG.install.log 2>&1" >>"$log" 2>&1 || return 1
}

# The static path (--record): one Vitest run per host over the plan's file list, then the old retry of a shard that left
# no summary, on a host that completed its own.
run_shard_static() {
  local h=$1 files=$2 log=$3 w=$4 t0 t1 rc dir="$REMOTE_ROOT/shard-$TAG"
  t0=$(date +%s); t1=$t0
  if [ "${TARGET[$h]}" = local ]; then
    (cd "$TREE" && rm -rf "$READS" && NOTRECODE_TRACE_READS=$TRACE timeout "$TIMEOUT" pnpm exec vitest run --project $PROJECT --maxWorkers="$w" $REC $(cat "$files")) >"$log" 2>&1; rc=$?
  else
    if ! ship_and_install "$h" "$log" >>"$log" 2>&1; then
      rc=75; echo "shard-unit: shipping the tree to $h or installing there failed" >>"$log"; t1=$(date +%s)
    else
      t1=$(date +%s)
      rssh "${TARGET[$h]}" "${PORT[$h]}" "$RPATH; cd $dir && rm -rf $READS && NOTRECODE_TRACE_READS=$TRACE timeout $TIMEOUT pnpm exec vitest run --project $PROJECT --maxWorkers=$w $REC \$(cat ../shard-$TAG.queue/$(basename "$files"))" >"$log" 2>&1; rc=$?
      if [ "$RECORD" = 1 ]; then
        local ssh_e="ssh -p ${PORT[$h]} -o ConnectTimeout=6 -o BatchMode=yes"
        mkdir -p "$log.cache"
        rsync -a -e "$ssh_e" "${TARGET[$h]}:$dir/$CACHEDIR/dependencies.json" "${TARGET[$h]}:$dir/$CACHEDIR/results.json" "$log.cache/" >/dev/null 2>&1
        [ "$TRACE" = 1 ] && rsync -a -e "$ssh_e" "${TARGET[$h]}:$dir/$READS/" "$log.cache/reads/" >/dev/null 2>&1
      fi
    fi
  fi
  if [ "${TARGET[$h]}" = local ] && [ "$RECORD" = 1 ]; then
    mkdir -p "$log.cache"; cp "$TREE/$CACHEDIR/dependencies.json" "$TREE/$CACHEDIR/results.json" "$log.cache/" 2>/dev/null
    [ "$TRACE" = 1 ] && [ -d "$TREE/$READS" ] && cp -R "$TREE/$READS" "$log.cache/reads"
  fi
  echo "$rc" >"$log.rc"; echo "$((t1 - t0)) $(($(date +%s) - t1))" >"$log.secs"; mkdir -p "$log.cache"; echo "${SPEED[$h]}" >"$log.cache/speed"
}

# set_rate <host> <ref-seconds per wall second>: the queue's measured capacity for one host, under the same lock.
set_rate() {
  local h=$1 r=$2 waiting=0
  while ! mkdir "$QUEUE/.lock" 2>/dev/null; do waiting=$((waiting + 1)); sleep 0.05; [ "$waiting" -gt 1200 ] && return 1; done
  grep -v "^$h " "$QUEUE/rates" >"$QUEUE/rates.tmp" 2>/dev/null || : >"$QUEUE/rates.tmp"
  echo "$h $r" >>"$QUEUE/rates.tmp"
  mv "$QUEUE/rates.tmp" "$QUEUE/rates"
  rmdir "$QUEUE/.lock"
}

# claim_round <host>: under the queue lock, claim this host's share of the next round: about 1/ROUNDS of the remaining
# wall time, weighted by each host's measured throughput (its configured workers * speed until it has run a round). A
# chunk is claimed with an atomic mkdir; CLAIMED_LIST, CLAIMED_CHUNKS and CLAIMED_MS describe the batch, and the claim
# returns 1 when there is nothing left to claim.
claim_round() {
  local h=$1 waiting=0 remaining target f b ms
  while ! mkdir "$QUEUE/.lock" 2>/dev/null; do waiting=$((waiting + 1)); sleep 0.05; [ "$waiting" -gt 1200 ] && return 1; done
  remaining=$(cat "$QUEUE/remaining" 2>/dev/null || echo 0); remaining=${remaining%%.*}
  target=$(awk -v r="$remaining" -v h="$h" -v n="$ROUNDS" -v file="$QUEUE/rates" '
    BEGIN { me = 0; others = 0
      while ((getline line < file) > 0) { split(line, a, " "); if (a[1] == h) me = a[2]; else others += a[2] }
      if (me + others <= 0) { print 0; exit }
      printf "%.0f", r * me / (me + others) / n }')
  CLAIMED_LIST=$OUT/$h.claim.files; CLAIMED_CHUNKS=$OUT/$h.claim.chunks
  : >"$CLAIMED_LIST"; : >"$CLAIMED_CHUNKS"; CLAIMED_MS=0
  for f in "$QUEUE"/chunk-*.files; do
    [ -e "$f" ] || continue
    b=${f%.files}
    [ -e "$b.done" ] && continue
    [ -d "$b.claim" ] && continue
    mkdir "$b.claim" 2>/dev/null || continue
    echo "$h" >"$b.claim/host"
    cat "$f" >>"$CLAIMED_LIST"; echo "${b##*/}" >>"$CLAIMED_CHUNKS"
    ms=$(cut -d' ' -f2 "$b.meta"); CLAIMED_MS=$((CLAIMED_MS + ms))
    [ "$CLAIMED_MS" -ge "${target:-0}" ] && break
  done
  remaining=$((remaining - CLAIMED_MS)); [ "$remaining" -lt 0 ] && remaining=0
  echo "$remaining" >"$QUEUE/remaining"
  rmdir "$QUEUE/.lock"
  [ "$CLAIMED_MS" -gt 0 ]
}

# run_host_queue <host> <workers> <log>: ship once, then repeat: claim this host's share of the next round, run every
# claimed chunk in one Vitest invocation, measure what it did, claim again. One invocation per round keeps the startup
# cost at one per round instead of one per chunk (the first design paid it per chunk: 11m19s against 9m06s), and the
# measured rate decides the next share, so a host that is slower than its `speed` takes less work instead of ending
# last. A batch that leaves no Vitest summary stops this host from claiming; the end pass retries its chunks elsewhere.
run_host_queue() {
  local h=$1 w=$2 log=$3 t0 t1 batch=0 rc wall rate files=0 chunks=0 installed name start
  t0=$(date +%s)
  : >"$log"
  if ! ship_and_install "$h" "$log" >>"$log" 2>&1; then
    echo "shard-unit: shipping the tree to $h or installing there failed" >>"$log"
    echo "0 0 0 0" >"$OUT/$h.counts"; echo "$h" >"$OUT/$h.failed"; return 1
  fi
  installed=$(date +%s)
  set_rate "$h" "$(awk -v w="$w" -v s="${SPEED[$h]}" 'BEGIN { print w * s }')"
  while :; do
    claim_round "$h" || break
    batch=$((batch + 1)); start=$(date +%s)
    run_chunk "$h" "$CLAIMED_LIST" "$w" "$log.batch"
    rc=$(cat "$log.batch.rc")
    if complete "$log.batch" "$CLAIMED_LIST"; then
      while IFS= read -r name; do
        [ -z "$name" ] && continue
        echo "$rc" >"$QUEUE/$name.rc"; [ "$rc" = 0 ] || echo "$name" >>"$OUT/reds"; touch "$QUEUE/$name.done"
      done <"$CLAIMED_CHUNKS"
      { echo "=== batch $batch $h $(grep -c . "$CLAIMED_LIST") files"; cat "$log.batch"; } >>"$log"
      files=$((files + $(grep -c . "$CLAIMED_LIST"))); chunks=$((chunks + $(grep -c . "$CLAIMED_CHUNKS")))
      wall=$(( $(date +%s) - start )); [ "$wall" -lt 1 ] && wall=1
      rate=$(awk -v ms="$CLAIMED_MS" -v s="$wall" 'BEGIN { printf "%.2f", ms / 1000 / s }')
      set_rate "$h" "$rate"
    else
      while IFS= read -r name; do [ -n "$name" ] && rm -rf "$QUEUE/$name.claim"; done <"$CLAIMED_CHUNKS"
      { echo "=== batch $batch $h (did not complete)"; cat "$log.batch"; } >>"$log"
      break
    fi
  done
  t1=$(date +%s)
  echo "$chunks $files $((installed - t0)) $((t1 - installed))" >"$OUT/$h.counts"
}

# build_answer: tests.log under `=== shard <host>`, the note, and rc from the chunks that ran. Shared by both paths.
build_answer() {
  local h log chunks files inst run ends="" maxend=0 minend=99999 spread rc2=0 total
  FINAL=(); NOTE=""
  for h in "${ACTIVE[@]}"; do
    log=$OUT/$h.log; [ -e "$log" ] || : >"$log"
    if [ -e "$OUT/$h.counts" ]; then
      read -r chunks files inst run <"$OUT/$h.counts"
      total=$((inst + run)); [ "$total" -gt "$maxend" ] && maxend=$total; [ "$total" -lt "$minend" ] && minend=$total
      ends="$ends $h $(secs "$total")"
      NOTE="$NOTE $h ${WORKERS[$h]}w ${files}f i${inst}s $(secs "$run");"
    else
      NOTE="$NOTE $h ${WORKERS[$h]}w failed-install;"
    fi
    FINAL+=("$log")
  done
  for log in "${FINAL[@]}"; do echo "=== shard $(basename "$log" .log)"; cat "$log"; done >"$OUT/tests.log"
  for f in "$QUEUE"/chunk-*.files; do b=${f%.files}; [ -e "$b.done" ] || { rc2=75; break; }; done
  if [ "$rc2" = 0 ] && [ -s "$OUT/reds" ]; then rc2=1; fi
  spread=$((maxend - minend)); [ "$minend" = 99999 ] && spread=0
  echo "sharded $(secs $(($(date +%s) - START))):$NOTE$SKIPNOTE ends$ends spread $(secs "$spread"); ${QUEUEPLAN:-}" | sed 's/;;*/;/g; s/ *;*$//' >"$OUT/shards.note"
  echo "$rc2" >"$OUT/rc"
}
START=$(date +%s)

if [ "$RECORD" = 1 ]; then
  plan_static
  PLAN=(); for h in "${ACTIVE[@]}"; do [ "$(grep -c . "$QUEUE/record-$h.files" 2>/dev/null)" -gt 0 ] && PLAN+=("$h"); done
  ACTIVE=("${PLAN[@]}")
  # Remote shards first; the local one starts once every tree has shipped, so its own writes never race the copy.
  for h in "${ACTIVE[@]}"; do [ "${TARGET[$h]}" = local ] && continue; run_shard_static "$h" "$QUEUE/record-$h.files" "$OUT/$h.log" "${WORKERS[$h]}" & done
  for h in "${ACTIVE[@]}"; do [ "${TARGET[$h]}" = local ] && continue; until [ -e "$OUT/$h.log.shipped" ]; do sleep 1; done; done
  for h in "${ACTIVE[@]}"; do [ "${TARGET[$h]}" = local ] || continue; run_shard_static "$h" "$QUEUE/record-$h.files" "$OUT/$h.log" "${WORKERS[$h]}" & done
  wait
  # A shard without Vitest's summary reruns once on the host that finished first among the others (or itself, alone).
  FINAL=(); NOTE=""; ENDS=""; MAXEND=0; MINEND=99999
  for h in "${ACTIVE[@]}"; do
    log=$OUT/$h.log; read -r inst run <"$log.secs" 2>/dev/null || { inst=0; run=0; }
    ENDS="$ENDS $h $(secs "$((inst + run))")"
    [ "$((inst + run))" -gt "$MAXEND" ] && MAXEND=$((inst + run))
    [ "$((inst + run))" -lt "$MINEND" ] && MINEND=$((inst + run))
    NOTE="$NOTE $h ${WORKERS[$h]}w $(grep -c . "$QUEUE/record-$h.files")f i${inst}s $(secs "$run");"
    if complete "$log" "$QUEUE/record-$h.files"; then FINAL+=("$log"); continue; fi
    alt=""; for o in "${ACTIVE[@]}"; do [ "$o" != "$h" ] && complete "$OUT/$o.log" "$QUEUE/record-$o.files" && { alt=$o; break; }; done
    alt=${alt:-$h}
    mv "$log" "$log.first"
    run_shard_static "$alt" "$QUEUE/record-$h.files" "$OUT/$h-retry.log" "${WORKERS[$alt]}"
    read -r inst run <"$OUT/$h-retry.log.secs"
    NOTE="$NOTE RETRY $h on $alt (first rc $(cat "$log.rc" 2>/dev/null)) $(secs "$run");"
    FINAL+=("$OUT/$h-retry.log")
  done
  for log in "${FINAL[@]}"; do echo "=== shard $(basename "$log" .log)"; cat "$log"; done >"$OUT/tests.log"
  rc=0; for log in "${FINAL[@]}"; do if ! complete "$log" "$QUEUE/record-$(basename "$log" .log | sed 's/-retry$//').files"; then rc=75; break; elif [ "$(cat "$log.rc")" != 0 ]; then rc=1; fi; done
  echo "sharded $(secs $(($(date +%s) - START))):$NOTE$SKIPNOTE ends$ENDS spread $(secs "$((MAXEND - MINEND))")" | sed 's/;$//' >"$OUT/shards.note"
  if [ "$RECORD" = 1 ] && [ $rc != 75 ]; then
    node -e '
const fs = require("fs"), [out, ...dirs] = process.argv.slice(1);
const read = (p) => { try { return JSON.parse(fs.readFileSync(p, "utf8")) } catch { return undefined } };
const deps = { version: 2, projects: {} }, results = { version: 1, projects: {} };
for (const d of dirs) {
  const dj = read(`${d}/dependencies.json`), rj = read(`${d}/results.json`);
  for (const [p, v] of Object.entries(dj?.projects ?? {})) {
    const into = (deps.projects[p] ??= { modules: [], index: new Map(), files: {} });
    const remap = (e) => e && { at: e.at, deps: e.deps.map((i) => { const m = v.modules[i]; if (!into.index.has(m)) { into.index.set(m, into.modules.length); into.modules.push(m) } return into.index.get(m) }) };
    into.config ??= remap(v.config); if (v.globalSetup) into.globalSetup ??= remap(v.globalSetup);
    for (const [f, e] of Object.entries(v.files)) into.files[f] = remap(e);
  }
  // Durations stay in one unit, the reference host (speed 1): a host twice as fast ran a 10 s file in 5 s.
  const speed = Number(fs.existsSync(`${d}/speed`) ? fs.readFileSync(`${d}/speed`, "utf8") : 1) || 1;
  for (const [p, v] of Object.entries(rj?.projects ?? {})) for (const [f, e] of Object.entries(v.files)) (results.projects[p] ??= { files: {} }).files[f] = { ...e, duration: e.duration * speed };
}
for (const v of Object.values(deps.projects)) delete v.index;
fs.writeFileSync(`${out}/dependencies.json`, JSON.stringify(deps)); fs.writeFileSync(`${out}/results.json`, JSON.stringify(results));
// The traces, merged into the TraceFile test-select decodes: {version: 1, files: {<test>: {read, listed, probed}}}, keys sorted.
const traced = {};
for (const d of dirs) for (const name of (() => { try { return fs.readdirSync(`${d}/reads`) } catch { return [] } })()) {
  const t = read(`${d}/reads/${name}`);
  if (t && typeof t.file === "string") traced[t.file] = { read: t.read ?? [], listed: t.listed ?? [], probed: t.probed ?? [] };
}
const keys = Object.keys(traced).sort();
if (keys.length > 0) fs.writeFileSync(`${out}/reads.json`, JSON.stringify({ version: 1, files: Object.fromEntries(keys.map((k) => [k, traced[k]])) }));
' "$OUT" $(for log in "${FINAL[@]}"; do echo "$log.cache"; done)
  fi
  echo "$rc" >"$OUT/rc"
  exit "$rc"
fi

plan_queue
# Nothing selected (an empty SHARD_FILES): no host to ship to and nothing to run.
if ! ls "$QUEUE"/chunk-*.files >/dev/null 2>&1; then
  : >"$OUT/tests.log"; echo "sharded 0m00s: nothing to run" >"$OUT/shards.note"; echo 0 >"$OUT/rc"; exit 0
fi
QUEUEPLAN=$(cat "$OUT/plan.txt")
# Every active host's configured capacity is in the rates before the first claim, so the first host to start does not
# take a share that assumed the others absent; each driver replaces its line with what it actually did after a batch.
for h in "${ACTIVE[@]}"; do printf '%s %s\n' "$h" "$(awk -v w="${WORKERS[$h]}" -v s="${SPEED[$h]}" 'BEGIN { print w * s }')" >>"$QUEUE/rates"; done
# Remote shards first; the local one starts once every tree has shipped, so its own writes never race the copy.
for h in "${ACTIVE[@]}"; do [ "${TARGET[$h]}" = local ] && continue; run_host_queue "$h" "${WORKERS[$h]}" "$OUT/$h.log" & done
for h in "${ACTIVE[@]}"; do [ "${TARGET[$h]}" = local ] && continue; until [ -e "$OUT/$h.log.shipped" ] || [ -e "$OUT/$h.failed" ]; do sleep 1; done; done
for h in "${ACTIVE[@]}"; do [ "${TARGET[$h]}" = local ] || continue; run_host_queue "$h" "${WORKERS[$h]}" "$OUT/$h.log" & done
wait
# The end pass: a chunk no host finished (the host died, or its run left no summary) gets one more run on a host that
# completed its own; a chunk still without a summary leaves rc at 75.
RETRIED=""
INCOMPLETE=()
for f in "$QUEUE"/chunk-*.files; do b=${f%.files}; [ -e "$b.done" ] || INCOMPLETE+=("$f"); done
for f in "${INCOMPLETE[@]:-}"; do
  [ -z "$f" ] && continue
  b=${f%.files}
  for h in "${ACTIVE[@]}"; do
    [ -e "$OUT/$h.failed" ] && continue
    [ -e "$OUT/$h.counts" ] || continue
    run_chunk "$h" "$f" "${WORKERS[$h]}" "$OUT/$h-retry.log"
    if complete "$OUT/$h-retry.log" "$f"; then
      read -r rc2 <"$OUT/$h-retry.log.rc"; echo "$rc2" >"$b.rc"; [ "$rc2" = 0 ] || echo "$b" >>"$OUT/reds"
      touch "$b.done"; rm -rf "$b.claim"
      { echo "=== chunk ${b##*/} $h (retry, first try $(cat "$b.incomplete" 2>/dev/null || echo unknown))"; cat "$OUT/$h-retry.log"; } >>"$OUT/$h.log"
      RETRIED="$RETRIED $(basename "$b")@$h"
      break
    fi
  done
  [ -e "$b.done" ] || echo "$(basename "$b") never completed" >"$OUT/$b.incomplete.final"
done
[ -n "$RETRIED" ] && QUEUEPLAN="$QUEUEPLAN; retried$RETRIED"
build_answer
exit "$(cat "$OUT/rc")"
