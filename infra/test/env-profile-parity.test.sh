#!/usr/bin/env bash
# infra/env.sh profile parity (kortix-ai/platinum#3249): a key Staging has and
# Production lacks fails CI unless infra/env-profile-exceptions says why.
# EDGE_HINT_SECRET sat in that gap for four months before it hung two hosts.
set -u
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
P=0; F=0
pass() { echo "  PASS $1"; P=$((P + 1)); }
fail() { echo "  FAIL $1"; F=$((F + 1)); }
run() { bash "$ROOT/infra/env.sh" parity "$T/stg" "$T/prd" "$T/exc" >"$T/out" 2>&1; }

printf 'DOTENV_PUBLIC_KEY_STAGING="ab"\nA="encrypted:x"\nB="encrypted:y"\n' > "$T/stg"
printf 'DOTENV_PUBLIC_KEY_PRODUCTION="cd"\nA="encrypted:x"\n' > "$T/prd"
: > "$T/exc"
if run; then fail "a Staging-only key with no reason passes"; else grep -q ' B' "$T/out" && pass "a Staging-only key with no reason fails, naming the key" || fail "the failure does not name B"; fi

printf '# comment\nB the reason prod is right without it\n' > "$T/exc"
run && pass "an excepted key with a reason passes" || fail "an excepted key with a reason fails: $(cat "$T/out")"

printf 'B\n' > "$T/exc"
if run; then fail "an exception with no reason passes"; else grep -q 'no reason' "$T/out" && pass "an exception with no reason fails" || fail "wrong message: $(cat "$T/out")"; fi

printf 'B reason\n' > "$T/exc"; printf 'DOTENV_PUBLIC_KEY_PRODUCTION="cd"\nA="encrypted:x"\nB="encrypted:z"\n' > "$T/prd"
if run; then fail "a stale exception (prod has the key now) passes"; else grep -q 'no longer Staging-only' "$T/out" && pass "a stale exception fails" || fail "wrong message: $(cat "$T/out")"; fi

printf 'DOTENV_PUBLIC_KEY_PRODUCTION="cd"\nA="encrypted:x"\nB="encrypted:z"\nC="encrypted:w"\n' > "$T/prd"; : > "$T/exc"
run && pass "Production-only keys are fine" || fail "Production-only keys fail: $(cat "$T/out")"

bash "$ROOT/infra/env.sh" parity "$ROOT/apps/api/.env.staging" "$ROOT/apps/api/.env.prod" "$ROOT/infra/env-profile-exceptions" >"$T/out" 2>&1 \
  && pass "the committed profiles and exceptions agree" || fail "committed profiles: $(cat "$T/out")"

echo "env-profile-parity: $P passed, $F failed"
[ "$F" -eq 0 ]
