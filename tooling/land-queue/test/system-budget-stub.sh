#!/usr/bin/env bash
# system-budget-stub.sh [<land-git.sh>]: the gate's system step fits the 10-minute gate (owner, 2026-12-13; l-sysred-0's
# system step took 896 s, one 889 s file on two local workers). A file over the 180 s cap and the files that do not fit
# the wall are named and left to main-check; a plan that fits two local workers runs here, a longer one is sharded with
# shard-unit.sh as `system`, two workers a host; every run's file times land in the test map's system-results.json.
# Runs the real `system_tests` against a fake checkout, a fake pnpm and a fake shard-unit.sh. Pass a path to check an
# older lander: against the script that ran every system file locally the first case fails.
set -u
LG=${1:-$(cd "$(dirname "$0")/.." && pwd)/land-git.sh}
SETUPDIR=$(cd "$(dirname "$0")/.." && pwd)
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
pass=0 fail=0
check() { if eval "$2"; then echo "ok   $1"; pass=$((pass + 1)); else echo "FAIL $1"; fail=$((fail + 1)); fi; }
export HOME=$T GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
export W=$T/work G=$T/gates
git init -q -b main "$W" && cd "$W" || exit 1
mkdir -p apps/cli/test apps/web/test tooling/land-shard
for f in apps/cli/test/bundle-pty.system.test.ts apps/cli/test/bundle-smoke.system.test.ts apps/web/test/slow.system.test.ts \
  apps/web/test/a.system.test.ts apps/web/test/b.system.test.ts apps/web/test/c.system.test.ts \
  apps/web/test/d.system.test.ts apps/web/test/e.system.test.ts; do : >"$f"; done
cat >tooling/land-shard/shard-unit.sh <<EOF
#!/usr/bin/env bash
# Writes down what it was asked to shard and answers one passing summary per file.
printf '%s\n' "\$SHARD_PROJECT \$SHARD_WORKER_CAP" >"$T/shard-args"; cp "\$SHARD_FILES" "$T/shard-files"
mkdir -p "\$2"; while read -r f; do echo " ✓  system  \$f (1 test) 150000ms"; done <"\$SHARD_FILES" >"\$2/tests.log"
echo " Test Files  1 passed (1)" >>"\$2/tests.log"; echo "m1 2w; cachyos 2w" >"\$2/shards.note"
EOF
git add -A && git commit -qm base
bash "$SETUPDIR/setup-lander.sh" --config "$T/conf/lander.conf" --clone "$W" --wt "$T/x/wt" --main-wt "$T/x/main" \
  --gates "$G" --gate-logs "$T/x/logs" --test-map "$T/x/map" --known-reds "$T/x/known-reds.txt" --flakes "$T/x/flakes.txt" \
  --gates-file "$T/x/gates.jsonl" --shard-hosts "$T/x/hosts.tsv" >/dev/null
export LANDER_CONFIG=$T/conf/lander.conf
mkdir -p "$G" "$T/x/map" "$T/bin"
printf 'm1 local 22 10 4 4.8\ncachyos astahmer@cachyos 22 12 10 1.0\nemi emi@emi 2222 16 8 1.2\n' >"$T/x/hosts.tsv"
cat >"$T/bin/pnpm" <<EOF
#!/usr/bin/env bash
# The local run: write down the files it was handed and pass each in 40 s.
case "\$1 \$2" in "exec vitest") printf '%s\n' "\$*" >"$T/vitest-args"; for f in "\$@"; do case \$f in *.system.test.ts) echo " ✓  system  \$f (1 test) 40000ms" ;; esac; done ;; esac
exit 0
EOF
chmod +x "$T/bin/pnpm"
results() { printf '{"projects":{"system":{"files":{%s}}}}\n' "$1" >"$T/x/map/system-results.json"; }
run_system() { # run_system <TESTS> → RC, NOTE
  rm -rf "$G"/* "$T/vitest-args" "$T/shard-args" "$T/shard-files"
  PATH="$T/bin:$PATH" LAND_SOURCE_ONLY=1 LAND_W=$W LAND_G=$G bash -c '
    . "$1"; cd "$W"
    MEMBERS=(one); TESTS=$2; NO_SHARD=0
    system_tests >"$G/system.log" 2>&1; echo "RC=$?" >"'"$T"'/rc"' _ "$LG" "$1" >"$T/out" 2>&1
  RC=$(sed -n 's/^RC=//p' "$T/rc" 2>/dev/null | tail -1); NOTE=$(cat "$G/system.note" 2>/dev/null)
}

results '"apps/web/test/slow.system.test.ts":{"duration":889000},"apps/cli/test/bundle-smoke.system.test.ts":{"duration":110000},"apps/cli/test/bundle-pty.system.test.ts":{"duration":14000}'
run_system "apps/web/test/slow.system.test.ts"
check "a file over the 180 s cap does not run in the gate" '! grep -q slow.system "$T/vitest-args" 2>/dev/null'
check "the note names it for main-check" 'echo "$NOTE" | grep -q "deferred to main-check.*apps/web/test/slow.system.test.ts (889s, slow)"'
check "the bundle smoke still runs, here, on two workers" 'grep -q -- "--project system --maxWorkers=2 .*bundle-smoke" "$T/vitest-args"'
check "a short plan is not sharded" '[ ! -f "$T/shard-args" ]'
check "the step passes" '[ "$RC" = 0 ]'
check "the run records each file it ran" 'grep -q "\"apps/cli/test/bundle-smoke.system.test.ts\":{\"duration\":40000}" "$T/x/map/system-results.json"'
check "the record keeps the deferred file's time" 'grep -q "\"apps/web/test/slow.system.test.ts\":{\"duration\":889000}" "$T/x/map/system-results.json"'

results '"apps/web/test/a.system.test.ts":{"duration":175000},"apps/web/test/b.system.test.ts":{"duration":175000},"apps/web/test/c.system.test.ts":{"duration":175000},"apps/web/test/d.system.test.ts":{"duration":175000},"apps/web/test/e.system.test.ts":{"duration":175000},"apps/cli/test/bundle-smoke.system.test.ts":{"duration":110000},"apps/cli/test/bundle-pty.system.test.ts":{"duration":14000}'
run_system "apps/web/test/a.system.test.ts apps/web/test/b.system.test.ts apps/web/test/c.system.test.ts apps/web/test/d.system.test.ts apps/web/test/e.system.test.ts"
check "a plan over two local workers is sharded as the system project, two workers a host" 'grep -qx "system 2" "$T/shard-args"'
check "every file fits the shard hosts' wall" '[ "$(wc -l <"$T/shard-files" | tr -d " ")" = 7 ]'
check "nothing runs locally then" '[ ! -f "$T/vitest-args" ]'
check "the note says it was sharded" 'echo "$NOTE" | grep -q "on 6 worker(s); sharded: m1 2w"'
check "the shard log is the step log" 'grep -q "c.system.test.ts" "$G/system.log"'

results '"apps/web/test/a.system.test.ts":{"duration":175000},"apps/web/test/b.system.test.ts":{"duration":175000},"apps/web/test/c.system.test.ts":{"duration":175000},"apps/web/test/d.system.test.ts":{"duration":175000},"apps/web/test/e.system.test.ts":{"duration":175000},"apps/cli/test/bundle-smoke.system.test.ts":{"duration":110000},"apps/cli/test/bundle-pty.system.test.ts":{"duration":14000}'
export LAND_SYSTEM_WALL=150
run_system "apps/web/test/a.system.test.ts apps/web/test/b.system.test.ts apps/web/test/c.system.test.ts apps/web/test/d.system.test.ts apps/web/test/e.system.test.ts"
unset LAND_SYSTEM_WALL
check "what does not fit the wall even sharded is cut, named, and left to main-check" 'echo "$NOTE" | grep -q "apps/web/test/a.system.test.ts (175s, cut)"'
check "the rest still runs" 'grep -q "bundle-smoke" "$T/vitest-args"'

echo "$pass passed, $fail failed"
[ "$fail" = 0 ]
