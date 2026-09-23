#!/usr/bin/env bash
# A CONTROL-PLANE-ONLY CHANGE MUST NOT ROLL THE HOST FLEET.
#
# deploy-hosts.yml once listed apps/api/src/api/sandboxes.ts — the most-edited
# file in the repo — so a CP-only PR restarted every host-agent. Measured on
# prod 2026-09-23: of five rolls that day, two (0b5fb9ad, 9bd4a9a1) touched no
# host file at all.
#
# A roll is not free. Restarting the agent drops its in-memory `vms` map;
# recoverRunningVMs re-adopts most entries but not all, and the next stop on a
# missed one force-kills the VM with NO stop-snapshot (pause.go). That sandbox
# can never resume without a backup fresher than 1.5x its interval. The 06:52
# restart orphaned 26 running sandboxes in one minute.
#
# This guards the shape, not one filename: nothing under apps/api/src/api/ (the
# CP's HTTP route layer) belongs in a host-deploy trigger. A genuine CP<->host
# contract belongs in its own module, listed explicitly.
set -uo pipefail
HERE=$(cd "$(dirname "$0")/../.." && pwd)
WF="$HERE/.github/workflows/deploy-hosts.yml"
PASS=0; FAIL=0
pass(){ printf '  \033[32mPASS\033[0m %s\n' "$1"; PASS=$((PASS+1)); }
fail(){ printf '  \033[31mFAIL\033[0m %s\n' "$1"; FAIL=$((FAIL+1)); }

[ -f "$WF" ] || { echo "  missing $WF"; exit 1; }
# The paths: block of the push trigger, up to the next top-level key.
# Indent-agnostic: take the paths: block and stop at the next key at the SAME
# indent. A hardcoded column is how the first version of this guard parsed
# nothing and nearly passed vacuously.
PATHS=$(awk '
  /^[[:space:]]*paths:[[:space:]]*$/ && !p { match($0,/^[[:space:]]*/); ind=RLENGTH; p=1; next }
  p { match($0,/^[[:space:]]*/); cur=RLENGTH
      if ($0 ~ /^[[:space:]]*-[[:space:]]/ && cur > ind) { print; next }
      if ($0 ~ /^[[:space:]]*#/) next
      if ($0 ~ /^[[:space:]]*$/) next
      if (cur <= ind) p=0 }
' "$WF")
[ -n "$PATHS" ] || { echo "  could not parse a paths: block — the guard would be vacuous"; exit 1; }

if printf '%s\n' "$PATHS" | grep -qE "apps/api/src/api/"; then
  fail "deploy-hosts triggers on a CP route file: $(printf '%s\n' "$PATHS" | grep -E 'apps/api/src/api/' | tr -d " '-" | tr '\n' ' ')"
else
  pass "no apps/api/src/api/* route file triggers a host roll"
fi

# The shared-volume capability modules are a REAL contract and must stay.
for keep in sharedVolumeHostCapability.ts sharedVolumeWriteGateway.ts sharedVolumeAttachmentDispatch.ts; do
  printf '%s\n' "$PATHS" | grep -q "$keep" \
    && pass "still rolls on the host contract module $keep" \
    || fail "$keep dropped from deploy-hosts paths — a real CP<->host contract stopped triggering a roll"
done

# And the things that obviously must roll. grep -F: "hosts/**" is a glob, and
# as a regex the ** is a repetition operator that makes grep error out.
for keep in 'hosts/**' 'apps/edge/**' 'infra/build-host-binaries.sh'; do
  printf '%s\n' "$PATHS" | grep -qF "$keep" \
    && pass "still rolls on ${keep}" \
    || fail "${keep} dropped from deploy-hosts paths"
done

echo; echo "  deploy-hosts CP-only paths: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
