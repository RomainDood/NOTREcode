#!/usr/bin/env bash
# main-check.sh: the full unit project on main, off the landing path (owner, 2026-12-06: a landing's checks take at most
# 3 min). landq.sh starts it in the background after every push. It runs the whole `unit` project on main's tip, sharded
# over the fleet hosts from the lander's own main-check worktree with `shard-unit.sh --record`, installs the result as
# the lander's test map (what checks.select reads: dependencies.json, reads.json, results.json, sha) and main's known
# reds, and on a NEW red messages the leads with the red tests and the landings since the last green run.
# One run at a time; a push while it runs leaves a .pending mark and the loop takes the newest main next.
#
# Every location comes from landq.conf (LANDQ_CONFIG, which landq.sh passes; tooling/land-queue/setup-lander.sh --queue):
#   fleet, repo                the queue host's folder (state goes to <fleet>/main-check) and the bare repo it pushes from
#   the first `host` line      the lander (ssh=<alias> or its name) and its lander.conf (config=)
#   main_check_wt              the lander-side worktree main-check owns (never the lander's _lander or _lander-main)
#   main_check_out             the lander-side folder shard-unit writes the run to
#   main_check_reserve         optional shard-hosts regex used only as a reserve (the lander keeps its cores for landings)
#   main_check_leads           optional DSH sessions told about a new red; main_check_notify: optional log that gets one line per new red
# The lander's clone, test map, known reds and PATH come from its lander.conf.
set -uo pipefail
CONF=${LANDQ_CONFIG:-}
fail() { echo "main-check: $1; test map and known reds NOT refreshed. $2"; exit 78; }
[ -f "$CONF" ] || fail "no landq.conf (LANDQ_CONFIG='$CONF')" "Write it with tooling/land-queue/setup-lander.sh --queue and start main-check through landq.sh."
conf_fleet="" conf_repo="" conf_main_check_wt="" conf_main_check_out="" conf_main_check_reserve="" conf_main_check_leads="" conf_main_check_notify=""
# The values are shell-quoted by setup-lander.sh (printf %q), read the way landq.sh reads them.
while IFS= read -r line || [ -n "$line" ]; do
  case $line in fleet=* | repo=* | main_check_wt=* | main_check_out=* | main_check_reserve=* | main_check_leads=* | main_check_notify=*) eval "conf_$line" ;; esac
done <"$CONF"
FLEET=$conf_fleet; R=$conf_repo; MWT=$conf_main_check_wt; MOUT=$conf_main_check_out
RESERVE=$conf_main_check_reserve; LEADS=$conf_main_check_leads; NOTIFY=$conf_main_check_notify
HOST_LINE=$(sed -n 's/^host //p' "$CONF" | head -1)
LANDER=$(echo "$HOST_LINE" | tr ',' '\n' | sed -n 's/^ssh=//p'); [ -n "$LANDER" ] || LANDER=${HOST_LINE%%,*}
LANDER_CONF=$(echo "$HOST_LINE" | tr ',' '\n' | sed -n 's/^config=//p')
SETUP="tooling/land-queue/setup-lander.sh --queue --config $CONF"
[ -d "$FLEET" ] || fail "no fleet folder ($CONF fleet=)" "Rewrite it: $SETUP --fleet <dir> …"
# 2026-12-13: R came from a thread workspace; the thread was archived on Dec 8, every run since exited with nothing but
# git's own error in the log, and the lander's test map froze for five days (221 unit files unrecorded, run by every gate).
git --git-dir="$R" rev-parse --git-dir >/dev/null 2>&1 || fail "repo '$R' is not a git dir ($CONF repo=)" "Rewrite it: $SETUP --repo <bare repo>"
[ -n "$LANDER" ] && [ -n "$LANDER_CONF" ] || fail "no lander with a config= in the first host line of $CONF" "Rewrite it: $SETUP --host <name>,config=<lander.conf> …"
[ -n "$MWT" ] && [ -n "$MOUT" ] || fail "no main_check_wt / main_check_out in $CONF" "Rewrite it: $SETUP --main-check-wt <dir on the lander> --main-check-out <dir on the lander> …"
cd "$FLEET" || exit 1
OUT=main-check; mkdir -p "$OUT"
touch "$OUT/.pending"
mkdir "$OUT/.lock" 2>/dev/null || exit 0
trap 'rmdir "$OUT/.lock"' EXIT
# on_lander <script>: runs on the lander with its lander.conf sourced and its PATH.
on_lander() { ssh -o ServerAliveInterval=30 "$LANDER" ". $(printf %q "$LANDER_CONF") && export PATH=\$LANDER_PATH:\$PATH && $1"; }
# run_unit <sha>: writes $OUT/remote.rc (`rc=N`: 0 green, 1 reds, 75 a shard never completed). The tree checks itself
# with its own shard-unit.sh. 2026-12-07: a single host OOM-killed runs twice in a row (rc=137), hence the sharding.
run_unit() {
  on_lander "set -u; W=$(printf %q "$MWT"); O=$(printf %q "$MOUT")
    git -C \"\$LANDER_CLONE\" fetch -q origin
    [ -d \"\$W\" ] || git -C \"\$LANDER_CLONE\" worktree add -f -q --detach \"\$W\" $1
    cd \"\$W\" && git checkout -q -f --detach $1 && git clean -fdq -e node_modules \
      && pnpm install --frozen-lockfile --prefer-offline >/dev/null 2>&1 \
      && LANDER_CONFIG=$(printf %q "$LANDER_CONF") SHARD_RESERVE=$(printf %q "$RESERVE") bash tooling/land-shard/shard-unit.sh \"\$W\" \"\$O\" --tag main-check --record >\"\$O.out\" 2>&1
    echo rc=\$?" >"$OUT/remote.rc" 2>&1
}
# run_system <sha> <file>...: the system files the landings since the last check changed, on main, sharded as the
# `system` project two workers a host. A gate runs no system file over its 180 s cap nor what does not fit its wall
# (land-git.sh system_tests): this is where those run. Writes $OUT/system-<sha>.log, or nothing when no shard completed.
run_system() {
  local sha=$1; shift
  on_lander "set -u; W=$(printf %q "$MWT"); O=$(printf %q "$MOUT")-system; cd \"\$W\" && printf '%s\n' $* >\"\$O.files\" \
    && LANDER_CONFIG=$(printf %q "$LANDER_CONF") SHARD_RESERVE=$(printf %q "$RESERVE") SHARD_PROJECT=system SHARD_WORKER_CAP=2 \
      SHARD_FILES=\"\$O.files\" SHARD_DURATIONS=\"\$LANDER_TEST_MAP/system-results.json\" bash tooling/land-shard/shard-unit.sh \"\$W\" \"\$O\" --tag main-check-system >\"\$O.out\" 2>&1
    echo rc=\$?" >"$OUT/system.rc" 2>&1
  scp -q "$LANDER:$MOUT-system/tests.log" "$OUT/system-$sha.log" 2>/dev/null || rm -f "$OUT/system-$sha.log"
  grep -q 'rc=75' "$OUT/system.rc" && rm -f "$OUT/system-$sha.log"
  return 0
}
while [ -e "$OUT/.pending" ]; do
  rm -f "$OUT/.pending"
  sha=$(git --git-dir="$R" ls-remote origin refs/heads/main | cut -f1)
  [ -n "$sha" ] || { echo "main-check: ls-remote origin main failed in $R; test map NOT refreshed, the next push retries"; exit 1; }
  [ "$(cat "$OUT/last-sha" 2>/dev/null)" = "$sha" ] && continue
  start=$(date +%s); echo "=== $(date '+%F %T') main-check $sha"
  run_unit "$sha"
  scp -q "$LANDER:$MOUT/tests.log" "$LANDER:$MOUT/shards.note" "$OUT/" || continue
  mv "$OUT/tests.log" "$OUT/unit-$sha.log"
  # One summary per shard: every one must be there (shard-unit retries a dead shard once on another host). A run
  # without vitest's summary writes nothing (2026-12-06: two killed runs each wrote `checked *` with 0 reds).
  total=$(sed 's/\x1b\[[0-9;]*m//g' "$OUT/unit-$sha.log" | grep -E '^ +Tests ' | sed -E 's/^ +Tests +//' | tr '\n' ';')
  if grep -q 'rc=75' "$OUT/remote.rc" || [ -z "$total" ]; then
    echo "main-check ${sha:0:12}: INCOMPLETE ($(grep -o 'rc=[0-9]*' "$OUT/remote.rc"); $(cat "$OUT/shards.note" 2>/dev/null)), known reds and test map kept; the next push checks again"
    continue
  fi
  # The map belongs to the run, not to its reds: installed before they are parsed. Traces from another map are removed.
  on_lander "O=$(printf %q "$MOUT"); T=\$LANDER_TEST_MAP; mkdir -p \"\$T\" && [ -s \"\$O/dependencies.json\" ] \
    && for f in dependencies.json results.json; do cp \"\$O/\$f\" \"\$T/\$f.new\" && mv \"\$T/\$f.new\" \"\$T/\$f\"; done \
    && { if [ -s \"\$O/reads.json\" ]; then cp \"\$O/reads.json\" \"\$T/reads.json.new\" && mv \"\$T/reads.json.new\" \"\$T/reads.json\"; else rm -f \"\$T/reads.json\"; fi; } \
    && echo $sha >\"\$T/sha\"" </dev/null || { echo "main-check ${sha:0:12}: test map NOT installed on $LANDER"; continue; }
  sed 's/\x1b\[[0-9;]*m//g' "$OUT/unit-$sha.log" | grep -E '^ FAIL ' | sed -E 's/^ FAIL +(\|?[a-z]+\|? +)?//; s/ +\[ [^]]* \]$//; s/ +[0-9]+ms$//' | grep -E '^[^ ]+\.test\.[cm]?[jt]sx?( > |$)' | sort -u >"$OUT/reds-$sha.txt"
  # Never an empty list from a failed run: 0 reds is written only when the summary itself says nothing failed.
  if ! [ -s "$OUT/reds-$sha.txt" ] && echo "$total" | grep -q failed; then
    echo "main-check ${sha:0:12}: summary says failed but no test id was read ($total); known reds kept"; continue
  fi
  # The system files changed since the last check (a gate may have left them to this run), and the system rows this run
  # does not recheck: a system red stays listed until a run of its file says otherwise.
  prev=$(cat "$OUT/last-sha" 2>/dev/null)
  sysfiles=$( [ -n "$prev" ] && git --git-dir="$R" diff --name-only --diff-filter=AM "$prev" "$sha" -- '*.system.test.ts' 2>/dev/null | tr '\n' ' ')
  : >"$OUT/system-checked.txt"; : >"$OUT/system-reds.txt"
  if [ -n "${sysfiles// /}" ]; then
    run_system "$sha" $sysfiles
    if [ -f "$OUT/system-$sha.log" ] && sed 's/\x1b\[[0-9;]*m//g' "$OUT/system-$sha.log" | grep -qE '^ +Test Files '; then
      printf '%s\n' $sysfiles >"$OUT/system-checked.txt"
      sed 's/\x1b\[[0-9;]*m//g' "$OUT/system-$sha.log" | grep -E '^ FAIL ' | sed -E 's/^ FAIL +(\|?[a-z]+\|? +)?//; s/ +\[ [^]]* \]$//; s/ +[0-9]+ms$//' \
        | grep -E '^[^ ]+\.test\.[cm]?[jt]sx?( > |$)' | sort -u >"$OUT/system-reds.txt"
    else echo "main-check ${sha:0:12}: the system run of $sysfiles did not complete; its files stay unchecked"; fi
  fi
  { on_lander 'cat "${LANDER_KNOWN_REDS:-/dev/null}" 2>/dev/null' </dev/null | sed -n 's/^red //p'; cat main-system/reds.txt 2>/dev/null; } | grep -E '^[^ ]+\.system\.test\.[cm]?[jt]sx?( > |$)' \
    | awk -v checkedfile="$OUT/system-checked.txt" 'BEGIN { while ((getline l < checkedfile) > 0) C[l] = 1 } { f = $0; sub(/ > .*/, "", f); if (!(f in C)) print }' >"$OUT/system-carried.txt"
  # Known reds rebuilt from this run, installed after every complete run even when main moved on (2026-12-07: a
  # carried-forward list grew to 107 rows on a green main). On a newer main the lander rechecks a failing file there.
  # The last on-demand system run's reds (landq.sh system-run, main-system.sh) ride along with the rows above.
  { printf 'main %s %s\nchecked *\n' "$sha" "$(date '+%F %T')"; sed 's/^/checked /' "$OUT/system-checked.txt"
    cat "$OUT/reds-$sha.txt" "$OUT/system-reds.txt" "$OUT/system-carried.txt" | awk '!seen[$0]++' | sed 's/^/red /'; } >"$OUT/known-reds.next"
  if on_lander '[ -n "${LANDER_KNOWN_REDS:-}" ] && cat >"$LANDER_KNOWN_REDS"' <"$OUT/known-reds.next"; then cp "$OUT/known-reds.next" known-reds.txt
  else echo "main-check: no LANDER_KNOWN_REDS in $LANDER:$LANDER_CONF (tooling/land-queue/setup-lander.sh); known reds not installed"; fi
  green=$(cat "$OUT/last-green" 2>/dev/null)
  new=$( [ -n "$prev" ] && grep -vxF -f "$OUT/reds-$prev.txt" "$OUT/reds-$sha.txt" 2>/dev/null)
  if [ -n "$new" ]; then
    landed=$(git --git-dir="$R" log --format='%h %s' "${green:-$prev}..$sha" 2>/dev/null | head -30)
    msg="main-check: NEW red on main ${sha:0:12} (full unit project, sharded: $total):
$(echo "$new" | head -15)
Landings since the last green run (${green:0:12}):
$landed
Fix or quarantine today (AGENTS.md toolchain 9). Full log: $PWD/$OUT/unit-$sha.log"
    for s in $LEADS; do dshx comm send --quiet --principal main-check "$s" "$msg" >/dev/null 2>&1 || echo "LEAD_NOTICE_FAILED $s"; done
    # One line per new red, written in one append so a concurrent writer never splits a line.
    printf '%s\n' "$new" | sed "s/^/$(date +%H:%M) MAIN-RED /; s/\$/ after ${sha:0:12}/" >"$OUT/main-red.lines"
    [ -n "$NOTIFY" ] && cat "$OUT/main-red.lines" >>"$NOTIFY"
  fi
  [ -s "$OUT/reds-$sha.txt" ] || echo "$sha" >"$OUT/last-green"
  echo "$sha" >"$OUT/last-sha"
  echo "main-check ${sha:0:12}: $(wc -l <"$OUT/reds-$sha.txt" | tr -d ' ') red, $(echo -n "$new" | grep -c .) new, $(( $(date +%s) - start ))s, $total $(cat "$OUT/shards.note")"
  ls -t "$OUT"/unit-*.log 2>/dev/null | tail -n +11 | while read -r f; do s=${f##*unit-}; rm -f "$f" "$OUT/reds-${s%.log}.txt"; done
done
