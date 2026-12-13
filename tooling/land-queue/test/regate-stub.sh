#!/usr/bin/env bash
# regate-stub.sh: the scoped re-gate (land-10x R5, LAND_REGATE=1). The real gates() on a fake checkout, with the
# planner's answer canned (plugins/integration-queue/test/fleet-regate.test.ts proves the planner): a reused step never
# runs and counts green, a green lint or fmt the fix touched runs on the changed files only, a red one runs whole, and
# LAND_REGATE unset runs every step as before.
set -u
LG=$(cd "$(dirname "$0")/.." && pwd)/land-git.sh
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
pass=0 fail=0
check() { if eval "$2"; then echo "ok   $1"; pass=$((pass + 1)); else echo "FAIL $1"; fail=$((fail + 1)); fi; }
export HOME=$T GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t
export W=$T/work G=$T/gates
git init -q --bare "$T/origin.git"
git init -q -b main "$W" && cd "$W" || exit 1
echo base >a.txt && git add -A && git commit -qm base && git remote add origin "$T/origin.git" && git push -q origin main
mkdir -p tooling/land-queue tooling/land-shard tooling/land-line plugins/integration-queue/src apps/cli/test
: >apps/cli/test/bundle-smoke.system.test.ts; : >apps/cli/test/bundle-pty.system.test.ts  # the system step's floor
for f in tooling/land-queue/gates-main.ts tooling/land-shard/shard-unit.sh tooling/land-shard/rerun-alone.sh tooling/land-line/set-budgets.sh tooling/land-queue/gates.ts plugins/integration-queue/src/landing-regate-main.ts; do echo '#' >"$f"; done
git add -A && git commit -qm gates && git push -q origin main
bash "$(dirname "$LG")/setup-lander.sh" --config "$T/conf/lander.conf" --clone "$W" --wt "$T/x/wt" --main-wt "$T/x/main" \
  --gates "$G" --gate-logs "$T/x/logs" --test-map "$T/x/map" --known-reds "$T/x/known-reds.txt" --flakes "$T/x/flakes.txt" \
  --gates-file "$T/x/gates.jsonl" --shard-hosts "$T/x/hosts.tsv" >/dev/null
export LANDER_CONFIG=$T/conf/lander.conf
mkdir -p "$G" "$T/x" "$T/bin" && : >"$T/x/known-reds.txt"
export CALLS=$T/calls PLAN=$T/plan
export REAL_NODE=$(command -v node)
cat >"$T/bin/node" <<'EOF'
#!/usr/bin/env bash
case "$*" in
  "-e "*) exec "$REAL_NODE" "$@" ;;
  *landing-regate-main.ts\ plan*) cat "$PLAN"; exit 0 ;;
  *landing-regate-main.ts\ *) echo "regate $*" >>"$CALLS"; exit 0 ;;
  "tooling/cache/main.ts run "*) exit 1 ;;
esac
echo "node $*" >>"$CALLS"; exit 0
EOF
cat >"$T/bin/pnpm" <<'EOF'
#!/usr/bin/env bash
echo "pnpm $*" >>"$CALLS"; exit 0
EOF
chmod +x "$T/bin/"*
gate() { # gate [env...]: one gates() run of a batch of one; prints RC and GATETIME, the step calls land in $CALLS
  : >"$CALLS"; rm -rf "$G"; mkdir -p "$G"
  env "$@" PATH="$T/bin:$PATH" LAND_SOURCE_ONLY=1 LAND_W=$W LAND_G=$G bash -c '
    . "$1"
    MEMBERS=(one); TESTS=""; REGEN=0; BUDGETS=0; BTOUCH=0
    unit_tests() { echo 1 >"$G/tests.ran"; echo "unit_tests" >>"$CALLS"; }
    gates; rc=$?
    printf "RC=%s\nGATETIME=%s\nFAILLINE=%s\n" "$rc" "${GATETIME:-}" "${FAILLINE:-}"' _ "$LG" >"$T/out" 2>&1
}
val() { sed -n "s/^$1=//p" "$T/out" | head -1; }
called() { grep -qF -- "$1" "$CALLS"; }

gate
check "off by default: every step runs" 'called "node --run typecheck" && called "node --run lint" && called unit_tests && called "pnpm exec vitest run --project system"'
check "off by default: no plan is asked" '! called regate && ! grep -q regate "$T/out"'

cat >"$PLAN" <<'EOF'
REGATE_MODE='rebase-only'
REGATE_WHY='the line did not change'
REGATE_BASE='0123'
REGATE_RUN='lint'
REGATE_REUSE='typecheck fmt regen map features tests system'
REGATE_SCOPED=''
REGATE_FIX=''
REGATE_LINT_FILES=''
REGATE_FMT_FILES=''
REGATE_TEST_FILES=''
EOF
gate LAND_REGATE=1
check "rebase-only: the red step runs whole" 'called "node --run lint"'
check "rebase-only: the reused steps never run" '! called "node --run typecheck" && ! called unit_tests && ! called "vitest run --project system" && ! called "map --check"'
check "rebase-only: reused tests are no host failure, the gate passes" '[ "$(val RC)" = 0 ]'
check "rebase-only: the verdict says what ran and what was reused" 'val GATETIME | grep -q "regate rebase-only: ran lint, reused typecheck,fmt"'

cat >"$PLAN" <<'EOF'
REGATE_MODE='scoped'
REGATE_WHY='fix of 2 file(s)'
REGATE_BASE='0123'
REGATE_RUN='lint fmt tests'
REGATE_REUSE='typecheck regen map features system'
REGATE_SCOPED='lint fmt'
REGATE_FIX='plugins/a/src/a.ts plans/p.md'
REGATE_LINT_FILES='plugins/a/src/a.ts'
REGATE_FMT_FILES='plugins/a/src/a.ts plans/p.md'
REGATE_TEST_FILES=''
EOF
gate LAND_REGATE=1
check "scoped: a green lint the fix touched runs on its files, knip and the plans index" 'called "pnpm exec oxlint plugins/a/src/a.ts" && called "node --run lint:unused" && called "node --run plans:check" && ! grep -qx "node --run lint" "$CALLS"'
check "scoped: a green fmt the fix touched checks its files only" 'called "pnpm exec oxfmt --check --config .oxfmtrc.json plugins/a/src/a.ts plans/p.md" && ! called "fmt:check"'
check "scoped: the tests step runs, the out-of-reach steps do not" 'called unit_tests && ! called "node --run typecheck" && ! called "vitest run --project system"'

# The record a refusal leaves: every step not green, ended early or untested.
rm -rf "$G"; mkdir -p "$G"
for n in typecheck fmt regen map features system; do echo 0 >"$G/$n.rc"; done
echo 1 >"$G/lint.rc"; echo 0 >"$G/tests.rc"; : >"$G/tests.untested"
steps=$(LAND_SOURCE_ONLY=1 LAND_W=$W LAND_G=$G bash -c '. "$1"; regate_rerun_steps' _ "$LG" 2>/dev/null)
check "the refusal records the red and the untested steps" '[ "$steps" = lint,tests ]'

[ "$fail" -gt 0 ] && { echo "--- out"; cat "$T/out"; echo "--- calls"; cat "$CALLS"; }
echo "regate-stub: $pass passed, $fail failed"
[ "$fail" = 0 ]
