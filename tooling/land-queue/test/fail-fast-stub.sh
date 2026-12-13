#!/usr/bin/env bash
# fail-fast-stub.sh: a gate red on a cheap step ends the slow unit and system runs at once, so a doomed line frees the
# lander in ~2 min instead of holding it for its test run (2026-12-07). Runs the real gates() against a fake checkout.
set -u
LG=$(cd "$(dirname "$0")/.." && pwd)/land-git.sh
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
REAL_NODE=$(command -v node)
pass=0 fail=0
check() { if eval "$2"; then echo "ok   $1"; pass=$((pass + 1)); else echo "FAIL $1"; fail=$((fail + 1)); fi; }
export HOME=$T GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
export W=$T/work G=$T/gates
git init -q --bare "$T/origin.git"
git init -q -b main "$W" && cd "$W" || exit 1
echo base >a.txt && git add -A && git commit -qm base && git remote add origin "$T/origin.git" && git push -q origin main
mkdir -p tooling/land-queue tooling/land-shard tooling/land-line apps/cli/test
: >apps/cli/test/bundle-smoke.system.test.ts; : >apps/cli/test/bundle-pty.system.test.ts  # the system step's floor
for f in tooling/land-queue/gates-main.ts tooling/land-shard/shard-unit.sh tooling/land-shard/rerun-alone.sh tooling/land-line/set-budgets.sh tooling/land-queue/gates.ts; do echo '#' >"$f"; done
git add -A && git commit -qm gates && git push -q origin main
bash "$(dirname "$LG")/setup-lander.sh" --config "$T/conf/lander.conf" --clone "$W" --wt "$T/x/wt" --main-wt "$T/x/main" \
  --gates "$G" --gate-logs "$T/x/logs" --test-map "$T/x/map" --known-reds "$T/x/known-reds.txt" --flakes "$T/x/flakes.txt" \
  --gates-file "$T/x/gates.jsonl" --shard-hosts "$T/x/hosts.tsv" >/dev/null
export LANDER_CONFIG=$T/conf/lander.conf
mkdir -p "$G" "$T/x" && : >"$T/x/known-reds.txt"
# The fake toolchain: every static check passes but lint, and both slow steps would sleep for a minute if left alone.
mkdir -p "$T/bin"
cat >"$T/bin/node" <<EOF
#!/usr/bin/env bash
case "\$*" in
  "-e "*) exec "$REAL_NODE" "\$@" ;;
  "tooling/cache/main.ts run "*) exit 1 ;;
  --run\ lint*) sleep 1; exit 1 ;;
  --run\ typecheck*|--run\ fmt*|--run\ regen*|--run\ features:check*) exit 0 ;;
  "verification/src/scratch/main.ts map --check") exit 0 ;;
  *) exit 0 ;;
esac
EOF
cat >"$T/bin/pnpm" <<EOF
#!/usr/bin/env bash
[ "\$1" = install ] && exit 0
echo \$\$ >"$T/system.pid"; sleep 60
EOF
chmod +x "$T/bin/"*
run_gate() { # run_gate → GATERV, GATETIME, ELAPSED S
  local t0; t0=$(date +%s)
  PATH="$T/bin:$PATH" LAND_FAIL_FAST=${STUB_FAIL_FAST:-always} LAND_SOURCE_ONLY=1 LAND_W=$W LAND_G=$G bash -c '
    . "$1"
    MEMBERS=(one); TESTS=""; REGEN=0; BUDGETS=0; BTOUCH=0
    unit_tests() { echo 1 >"$G/tests.ran"; echo "$BASHPID" >"'"$T"'/tests.pid"; sleep "$(cat '"$T"'/slow 2>/dev/null || echo 0)"; echo unit ran; }
    gates; echo "RC=$? FAILGATE=${FAILGATE:-} FAILLINE=${FAILLINE:-}" >"'"$T"'/rc"; echo "$GATETIME" >"'"$T"'/gatetime"' _ "$LG" >"$T/out" 2>&1
  ELAPSED=$(( $(date +%s) - t0 ))
  GATERV=$(sed -n 's/^RC=\([0-9]*\).*/\1/p' "$T/rc"); GATETIME=$(cat "$T/gatetime" 2>/dev/null)
  GATEFAIL=$(sed -n 's/^RC=[0-9]* FAILGATE=\([^ ]*\).*/\1/p' "$T/rc")
}
# A lint red: the gate ends once lint is red, not when the minute-long slow steps finish.
: >"$T/out"; echo 60 >"$T/slow"; rm -f "$T/tests.pid" "$T/system.pid"
run_gate
check "a lint red refuses the gate" '[ "$GATERV" != 0 ] && [ "$GATEFAIL" = lint ]'
check "the slow steps were ended, not waited for" '[ "$ELAPSED" -lt 20 ]'
check "the verdict says the gate stopped early" 'echo "$GATETIME" | grep -q "; stopped at lint after "'
check "each slow step is marked killed, with the step that killed it" '[ "$(cat "$G/tests.killed")" = lint ] && [ "$(cat "$G/system.killed")" = lint ]'
[ "${STUB_DEBUG:-0}" = 1 ] && { echo "tests.pid=$(cat "$T/tests.pid" 2>/dev/null) system.pid=$(cat "$T/system.pid" 2>/dev/null)"; ps -p "$(cat "$T/tests.pid" 2>/dev/null)" -o pid=,command= 2>/dev/null; }
[ "${STUB_DEBUG:-0}" = 1 ] && for f in tests system; do echo "$f $(cat "$T/$f.pid" 2>/dev/null): $(ps -o pid=,pgid=,ppid=,stat=,command= -p "$(cat "$T/$f.pid" 2>/dev/null)" 2>/dev/null)"; done
check "the slow steps wrote their pids" '[ -s "$T/tests.pid" ] && [ -s "$T/system.pid" ]'
# A killed child can still sit as a zombie until its parent reaps it: what matters is that it no longer runs.
not_running() { local st; st=$(ps -o stat= -p "$1" 2>/dev/null); [ -z "$st" ] || case $st in Z*) true ;; *) false ;; esac; }
check "no slow process survives the gate" 'not_running "$(cat "$T/tests.pid")" && not_running "$(cat "$T/system.pid")"'
# A derived red is the repairer's business: it must NOT stop the tests, which a repaired line still needs.
printf '#!/usr/bin/env bash\ncase "\\$*" in "tooling/cache/main.ts run "*) exit 1 ;; --run\\ lint*|--run\\ fmt*) exit 0 ;; --run\\ regen*) exit 1 ;; *) exit 0 ;; esac\n' >"$T/bin/node"; chmod +x "$T/bin/node"
rm -f "$G"/*.killed "$T/tests.pid" "$T/system.pid"; echo 0 >"$T/slow"
cat >"$T/bin/pnpm" <<EOF
#!/usr/bin/env bash
[ "\$1" = install ] && exit 0
echo ran >>"$T/system-ran"
EOF
chmod +x "$T/bin/pnpm"
cat >"$T/bin/node" <<EOF
#!/usr/bin/env bash
case "\$*" in
  "-e "*) exec "$REAL_NODE" "\$@" ;;
  "tooling/cache/main.ts run "*) exit 1 ;;
  --run\ regen*) exit 1 ;;
  "verification/src/scratch/main.ts map --check") exit 0 ;;
  *) exit 0 ;;
esac
EOF
chmod +x "$T/bin/node"
run_gate
check "a derived-only red does not kill the slow steps" '[ "$(cat "$G/tests.rc" 2>/dev/null)" = 0 ] && [ "$(cat "$G/system.rc" 2>/dev/null)" = 0 ] && ! ls "$G"/*.killed >/dev/null 2>&1'
# All green: nothing is marked killed and the gate passes.
cat >"$T/bin/node" <<EOF
#!/usr/bin/env bash
case "\$*" in "tooling/cache/main.ts run "*) exit 1 ;; *) exit 0 ;; esac
EOF
chmod +x "$T/bin/node"
rm -f "$G"/*.killed
run_gate
check "an all-green gate passes with no killed step" '[ "$GATERV" = 0 ] && [ "$ELAPSED" -lt 20 ] && ! ls "$G"/*.killed >/dev/null 2>&1'
[ "${STUB_DEBUG:-0}" = 1 ] && { echo "--- out"; cat "$T/out"; echo "--- rc"; cat "$T/rc"; echo "--- gate"; cat "$T/gatetime"; }
echo "pass=$pass fail=$fail"
[ "$fail" = 0 ]
