#!/usr/bin/env bash
# journalctl refuses "+" after -u/--unit ("+" can only be used between terms):
# host-diagnostics.yml's grep input read `-u platinum-host-agent + _TRANSPORT=kernel`,
# dropped journalctl's stderr, and so printed nothing for every grep it was
# ever given. A disjunction has to join two field matches
# (_SYSTEMD_UNIT=<unit>.service + _TRANSPORT=kernel). This refuses the broken
# form anywhere a workflow or an infra script runs journalctl, and, where
# journalctl exists, checks that the form host-diagnostics.yml uses parses.
set -u
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
PASS=0; FAIL=0; pass() { printf '  \033[32mPASS\033[0m %s\n' "$1"; PASS=$((PASS+1)); }; fail() { printf '  \033[31mFAIL\033[0m %s\n' "$1"; FAIL=$((FAIL+1)); }

bad=$(grep -rnE 'journalctl[^|]*(-u|--unit)[ =][^ |]+ \+ ' "$ROOT/.github/workflows" "$ROOT/infra" 2>/dev/null \
  | grep -v 'journalctl-plus-after-unit.test.sh' || true)
[ -z "$bad" ] && pass "no journalctl joins -u to another match with +" || fail "journalctl -u ... + ... (journalctl refuses it): $bad"

grep -q 'journalctl "${recent\[@\]}" -o short-iso --no-pager _SYSTEMD_UNIT=platinum-host-agent.service + _PID=1 UNIT=platinum-host-agent.service + _TRANSPORT=kernel' \
  "$ROOT/.github/workflows/host-diagnostics.yml" \
  && pass "host-diagnostics.yml greps the agent's and the kernel's journal with two field matches" \
  || fail "host-diagnostics.yml's grep_journal no longer reads the agent's and the kernel's journal"

if command -v journalctl >/dev/null 2>&1; then
  out=$(journalctl --no-pager -n 0 _SYSTEMD_UNIT=platinum-host-agent.service + _PID=1 UNIT=platinum-host-agent.service + _TRANSPORT=kernel 2>&1 || true)
  case "$out" in *"can only be used between terms"*) fail "journalctl refuses the fixed form: $out" ;; *) pass "journalctl parses the fixed form" ;; esac
  out=$(journalctl --no-pager -n 0 -u platinum-host-agent + _TRANSPORT=kernel 2>&1 || true)
  case "$out" in *"can only be used between terms"*) pass "journalctl still refuses the old form (the reason for this test)" ;; *) pass "this journalctl accepts the old form too" ;; esac
else
  pass "no journalctl here: parse check skipped"
fi

echo "journalctl-plus-after-unit: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
