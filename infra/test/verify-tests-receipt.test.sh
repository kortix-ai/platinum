#!/usr/bin/env bash
# infra/scripts/verify-tests-receipt.sh is the gate between "tests skipped" and a
# production deploy or host roll. It used to accept any 32-hex receipt; this
# checks that a receipt now passes only when it is bound to the commit being
# deployed, under the controller (act), and refuses everything else.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
fail() { echo "FAIL: $1"; [ -f "$T/out" ] && sed 's/^/    /' "$T/out"; exit 1; }

# A checkout whose HEAD the gate reads.
git -C "$T" init -q repo
git -C "$T/repo" -c user.email=t@t -c user.name=t -c commit.gpgsign=false commit -q --allow-empty -m x
HEAD_SHA="$(git -C "$T/repo" rev-parse HEAD)"
OTHER_SHA="$(printf '%040d' 7)"
R="$(printf 'a%.0s' $(seq 1 32))"

# curl stub: answers /runs/<id> with $T/row, or fails when there is none.
mkdir -p "$T/bin"
cat > "$T/bin/curl" <<'STUB'
#!/usr/bin/env bash
case "${*: -1}" in */runs/*) [ -f "$ROW" ] && cat "$ROW" && exit 0 ;; esac
exit 22
STUB
chmod +x "$T/bin/curl"

row() { printf '%s' "$1" > "$T/row"; }
gate() {   # gate VAR=VAL...: 0 when the gate lets the deploy through
  set +e
  ( cd "$T/repo" && env -u ACT -u RECEIPT -u RECEIPT_SHA -u CI_URL PATH="$T/bin:$PATH" ROW="$T/row" "$@" \
      bash "$root/infra/scripts/verify-tests-receipt.sh" deploy ) > "$T/out" 2>&1
  local rc=$?; set -e; return "$rc"
}
pass() { gate "$@" || fail "expected PASS: $*"; }
refuse() { if gate "$@"; then fail "expected REFUSE: $*"; fi; }

proved="{\"id\":\"$R\",\"sha\":\"$HEAD_SHA\",\"status\":\"completed\",\"conclusion\":\"success\",\"testsPassed\":true}"

echo "== tests that ran are enough; red or missing tests never are =="
rm -f "$T/row"
pass TESTS=success
refuse TESTS=failure
refuse TESTS=cancelled
refuse TESTS=skipped
refuse TESTS=skipped RECEIPT=nothex ACT=true RECEIPT_SHA="$HEAD_SHA"

echo "== a receipt outside act is a stray variable =="
refuse TESTS=skipped RECEIPT="$R" RECEIPT_SHA="$HEAD_SHA"
grep -q 'not Platinum CI' "$T/out" || fail "the refusal did not say why"

echo "== a receipt must name THIS commit =="
pass   TESTS=skipped RECEIPT="$R" ACT=true RECEIPT_SHA="$HEAD_SHA"
refuse TESTS=skipped RECEIPT="$R" ACT=true RECEIPT_SHA="$OTHER_SHA"
refuse TESTS=skipped RECEIPT="$R" ACT=true
grep -q 'names no commit' "$T/out" || fail "an unbound receipt was not reported as such"

echo "== the controller ledger, when reachable, must agree =="
row "$proved"
pass   TESTS=skipped RECEIPT="$R" ACT=true CI_URL=https://ci.invalid
pass   TESTS=skipped RECEIPT="$R" ACT=true CI_URL=https://ci.invalid RECEIPT_SHA="$HEAD_SHA"
row "{\"id\":\"$R\",\"sha\":\"$OTHER_SHA\",\"status\":\"completed\",\"conclusion\":\"success\",\"testsPassed\":true}"
refuse TESTS=skipped RECEIPT="$R" ACT=true CI_URL=https://ci.invalid RECEIPT_SHA="$HEAD_SHA"
row "{\"id\":\"$R\",\"sha\":\"$HEAD_SHA\",\"status\":\"completed\",\"conclusion\":\"failure\"}"
refuse TESTS=skipped RECEIPT="$R" ACT=true CI_URL=https://ci.invalid
row "{\"id\":\"$R\",\"sha\":\"$HEAD_SHA\",\"status\":\"completed\",\"conclusion\":\"success\",\"testsPassed\":true,\"testsReceipt\":\"$R\"}"
refuse TESTS=skipped RECEIPT="$R" ACT=true CI_URL=https://ci.invalid
# A push's own phase 2: the run that proved the suite is still running.
row "{\"id\":\"$R\",\"sha\":\"$HEAD_SHA\",\"status\":\"running\"}"
pass   TESTS=skipped RECEIPT="$R" ACT=true CI_URL=https://ci.invalid
row "not json"
refuse TESTS=skipped RECEIPT="$R" ACT=true CI_URL=https://ci.invalid

echo "== an unreachable ledger: only the controller-supplied commit can bind it =="
rm -f "$T/row"
refuse TESTS=skipped RECEIPT="$R" ACT=true CI_URL=https://ci.invalid
pass   TESTS=skipped RECEIPT="$R" ACT=true CI_URL=https://ci.invalid RECEIPT_SHA="$HEAD_SHA"

echo "verify-tests-receipt: a receipt deploys only the commit it certifies, and only under Platinum CI"
