#!/usr/bin/env bash
# /etc/platinum.env must never name a version that is not running.
#
# cp-swap.sh reads PT_SOURCE_VERSION to know what to health-gate the new colour
# on, so deploy-bundle.sh has to write the stamp BEFORE the swap. But the swap
# can REFUSE — it does exactly that while a cas-gc sweep holds the leader lease
# — and under `set -euo pipefail` that refusal ended the deploy with the new
# version already stamped. The old binary kept serving, and the file said
# otherwise.
#
# MEASURED, prod 2026-08-19: deploy of git:4d6b47050361 refused at 10:10:09
# ("a cas-gc sweep is RUNNING and this swap would kill it"). Correct refusal.
# For the next 8 minutes /etc/platinum.env read git:4d6b47050361 while pid
# 608664 — git:b47734cbf03c, up since 01:44Z — served every request.
#
# Runs the REAL fragments cut out of infra/deploy-bundle.sh, not a paraphrase,
# with cp-swap stubbed to succeed or refuse.
#
#   ./verify/deploy-version-stamp.sh
set -euo pipefail
cd "$(dirname "$0")/.."

# Runs inside a Linux container ON PURPOSE. deploy-bundle.sh executes on the
# Ubuntu control plane, and its `sed -i` (GNU, no suffix arg) is a syntax error
# under the BSD sed on a macOS laptop — so a host-run harness would fail on the
# harness, not on the thing under test.
exec docker run --rm -i -v "$PWD/infra/deploy-bundle.sh:/src/deploy-bundle.sh:ro" debian:12-slim bash -s <<'INNER'
set -euo pipefail
TMP=$(mktemp -d)
fail() { echo "FAIL: $1"; exit 1; }

build() {                      # $1 = swap exit code
  local swap_rc="$1"
  printf '#!/usr/bin/env bash\nset -euo pipefail\nVERSION="git:1111aaaa1111"\n' > "$TMP/run.sh"
  sed -n '/^# Patch \/etc\/platinum.env: set or update PT_SOURCE_VERSION\./,/^echo "PT_SOURCE_VERSION=\$VERSION" >> \/etc\/platinum.env$/p' \
    /src/deploy-bundle.sh >> "$TMP/run.sh"
  sed -n '/^# THE STAMP MUST NOT OUTLIVE A SWAP THAT DID NOT HAPPEN\./,/^fi$/p' \
    /src/deploy-bundle.sh >> "$TMP/run.sh"
  printf 'echo DEPLOY-COMPLETED\n' >> "$TMP/run.sh"
  sed -i "s/\\\\\\$/\\$/g; s#/etc/platinum.env#$TMP/platinum.env#g; s#/etc/platinum/cp-active#$TMP/cp-active#g; s#bash /opt/platinum/infra/cp-swap.sh#bash $TMP/cp-swap.sh#g" "$TMP/run.sh"
  printf '#!/usr/bin/env bash\nexit %s\n' "$swap_rc" > "$TMP/cp-swap.sh"
  chmod +x "$TMP/cp-swap.sh"
}
health() {                     # $1 = version the live colour reports ("" = unreachable)
  mkdir -p "$TMP/bin"; echo blue > "$TMP/cp-active"
  if [ -z "${1:-}" ]; then
    printf '#!/bin/sh\nexit 7\n' > "$TMP/bin/curl"
  else
    printf '#!/bin/sh\necho %s\n' "{\"status\":\"ok\",\"version\":\"$1\"}" > "$TMP/bin/curl"
  fi
  chmod +x "$TMP/bin/curl"
}
stamp() { grep -oE '^PT_SOURCE_VERSION=.*' "$TMP/platinum.env" | head -1 | cut -d= -f2- || true; }

health "git:1111aaaa1111"
build 0
# Fixtures are lowercase hex ON PURPOSE: the deploy greps git:[0-9a-f]+, so a
# word like git:OLDVERSION never matches and every health-port assertion below
# would pass through the fallback instead — testing nothing.
grep -q 'PREV_SOURCE_VERSION=' "$TMP/run.sh" || fail "extraction missed the stamp fragment"
grep -q 'cp-swap.sh; then'     "$TMP/run.sh" || fail "extraction missed the swap-failure fragment"
echo "== 1. swap SUCCEEDS -> the new version is stamped =="
printf 'DATABASE_URL=x\nPT_SOURCE_VERSION=git:0000bbbb0000\n' > "$TMP/platinum.env"
health "git:1111aaaa1111"
build 0
PATH="$TMP/bin:$PATH" bash "$TMP/run.sh" >/dev/null 2>&1 || fail "a successful swap must not fail the deploy"
[ "$(stamp)" = "git:1111aaaa1111" ] || fail "after a successful swap the stamp must be the new version, got '$(stamp)'"

echo "== 2. swap REFUSES -> the stamp goes back to what is still serving =="
printf 'DATABASE_URL=x\nPT_SOURCE_VERSION=git:0000bbbb0000\n' > "$TMP/platinum.env"
health "git:0000bbbb0000"
build 1
PATH="$TMP/bin:$PATH" bash "$TMP/run.sh" >/dev/null 2>&1 && fail "a refused swap must still fail the deploy"
[ "$(stamp)" = "git:0000bbbb0000" ] \
  || fail "THE 2026-08-19 BUG: refused swap left the stamp at '$(stamp)', but git:0000bbbb0000 is still serving"

echo "== 3. exactly one PT_SOURCE_VERSION line survives (no duplicate/stale pair) =="
[ "$(grep -c '^PT_SOURCE_VERSION=' "$TMP/platinum.env")" = "1" ] \
  || fail "restore left $(grep -c '^PT_SOURCE_VERSION=' "$TMP/platinum.env") stamp lines — a reader takes the first and may take the wrong one"

echo "== 4. unrelated env keys are untouched =="
grep -q '^DATABASE_URL=x$' "$TMP/platinum.env" || fail "the restore clobbered other env keys"

echo "== 5. FIRST-EVER deploy (no prior stamp) + refusal -> no stamp at all =="
# Nothing has ever been deployed, so no colour is up to answer the health port.
printf 'DATABASE_URL=x\n' > "$TMP/platinum.env"
health ""
build 1
PATH="$TMP/bin:$PATH" bash "$TMP/run.sh" >/dev/null 2>&1 && fail "a refused swap must still fail the deploy"
[ -z "$(stamp)" ] || fail "with nothing previously running the stamp must be absent, got '$(stamp)'"
grep -q '^PT_SOURCE_VERSION=$' "$TMP/platinum.env" \
  && fail "wrote an EMPTY PT_SOURCE_VERSION= line — cp-swap would then health-gate on the empty string"

echo "== 6. the operator is told, not just silently corrected =="
printf 'DATABASE_URL=x\nPT_SOURCE_VERSION=git:0000bbbb0000\n' > "$TMP/platinum.env"
build 1
out=$(PATH="$TMP/bin:$PATH" bash "$TMP/run.sh" 2>&1 || true)
echo "$out" | grep -q 'PT_SOURCE_VERSION set to git:0000bbbb0000' \
  || fail "a silent restore is how a refused deploy gets mistaken for a landed one; output was: $out"
echo "$out" | grep -q 'DEPLOY-COMPLETED' && fail "the deploy must NOT continue past a refused swap"

echo "== 7. a refused swap REPAIRS a stamp a PREVIOUS refusal already broke =="
# The real prod state on 2026-08-19: the file said git:4d6b47050361 from an
# earlier refusal; git:b47734cbf03c was serving. Restoring "previous" would
# write the lie back.
printf 'DATABASE_URL=x\nPT_SOURCE_VERSION=git:dddd4444dddd\n' > "$TMP/platinum.env"
build 1; health "git:acce5555ed00"
PATH="$TMP/bin:$PATH" bash "$TMP/run.sh" >/dev/null 2>&1 && fail "a refused swap must still fail the deploy"
[ "$(stamp)" = "git:acce5555ed00" ] \
  || fail "the stamp must come from the health port, not the file — got '$(stamp)'"

echo "== 8. health port unreachable -> fall back to the file, never invent =="
printf 'DATABASE_URL=x\nPT_SOURCE_VERSION=git:0000bbbb0000\n' > "$TMP/platinum.env"
build 1; health ""
PATH="$TMP/bin:$PATH" bash "$TMP/run.sh" >/dev/null 2>&1 && fail "a refused swap must still fail the deploy"
[ "$(stamp)" = "git:0000bbbb0000" ] \
  || fail "with no answer from the health port the previous value is the best available, got '$(stamp)'"

echo
echo "PASS — a refused swap leaves /etc/platinum.env naming the version that is actually serving."
INNER
