#!/usr/bin/env bash
# A commit reaches prod only with its release proof: the pre-prod gate's verdict and a
# green staging deploy (its blocking test suite) on that exact commit. Drives
# infra/scripts/require-release-proof.sh with a stub `gh` that answers from fixtures, and
# checks that promote-prod.yml runs it before the fast-forward.
set -uo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
S="$root/infra/scripts/require-release-proof.sh"
W="$root/.github/workflows/promote-prod.yml"
fails=0
ok()  { printf '  ok   %s\n' "$1"; }
bad() { printf '  FAIL %s\n' "$1"; fails=$((fails + 1)); }

T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin"
# `gh api PATH --jq EXPR`: the fixture for that path, through jq, as gh prints it.
cat > "$T/bin/gh" <<'EOF'
#!/usr/bin/env bash
path=$2; expr=$4
case "$path" in
  *"/statuses"*) f="$FIXTURES/statuses.json" ;;
  *"/runs"*)     f="$FIXTURES/runs.json" ;;
  *) echo "unexpected gh path: $path" >&2; exit 9 ;;
esac
jq -r "$expr" "$f"
EOF
chmod +x "$T/bin/gh"
export FIXTURES="$T" GH_REPO=kortix-ai/platinum PATH="$T/bin:$PATH"

SHA=0123456789abcdef0123456789abcdef01234567
PASS='[{"context":"preprod-gate","state":"success","description":"PASS 219/0 dynamic, latency steady"},{"context":"ci/other","state":"failure","description":"x"}]'
FAILV='[{"context":"preprod-gate","state":"failure","description":"FAIL 146/153 dynamic"}]'
GREEN='{"workflow_runs":[{"id":77,"conclusion":"success"}]}'
RED='{"workflow_runs":[{"id":78,"conclusion":"failure"}]}'

# $1 name  $2 expected exit  $3 statuses  $4 runs  $5 substring  [env assignments...]
check() {
  local name=$1 want=$2 statuses=$3 runs=$4 sub=$5; shift 5
  printf '%s' "$statuses" > "$T/statuses.json"
  printf '%s' "$runs" > "$T/runs.json"
  local out got
  out=$(env -u BREAK_GLASS_REASON -u BREAK_GLASS_ACTORS -u ACTOR "$@" bash "$S" "$SHA" 2>&1); got=$?
  if [ "$got" -ne "$want" ]; then bad "$name (exit $got, wanted $want)"; printf '%s\n' "$out" | sed 's/^/       /'; return; fi
  if ! grep -qF -- "$sub" <<<"$out"; then bad "$name (output missing '$sub')"; printf '%s\n' "$out" | sed 's/^/       /'; return; fi
  ok "$name"
}

echo "require-release-proof:"
check "gate PASS and a green staging deploy may go" 0 "$PASS" "$GREEN" "pre-prod gate PASS on 012345678"
check "no gate verdict is refused (prod moved ahead of its gate twice on 2026-11-05)" 1 '[]' "$GREEN" "no pre-prod gate verdict"
check "a FAIL verdict is refused, and says why" 1 "$FAILV" "$GREEN" "is 'failure': FAIL 146/153 dynamic"
check "a gate still pending is refused" 1 '[{"context":"preprod-gate","state":"pending","description":"running"}]' "$GREEN" "is 'pending'"
check "the newest verdict wins: a re-run that passed goes" 0 \
  '[{"context":"preprod-gate","state":"success","description":"PASS"},{"context":"preprod-gate","state":"failure","description":"FAIL"}]' "$GREEN" "gate PASS"
check "the newest verdict wins: a re-run that failed is refused" 1 \
  '[{"context":"preprod-gate","state":"failure","description":"FAIL"},{"context":"preprod-gate","state":"success","description":"PASS"}]' "$GREEN" "is 'failure'"
check "another context's success is no gate verdict" 1 '[{"context":"ci/other","state":"success","description":"x"}]' "$GREEN" "no pre-prod gate verdict"
check "a failed staging deploy is refused even with a gate PASS" 1 "$PASS" "$RED" "no successful staging deploy-cp"
check "no staging deploy at all is refused" 1 "$PASS" '{"workflow_runs":[]}' "no successful staging deploy-cp"
check "both missing lists both" 1 '[]' '{"workflow_runs":[]}' "no successful staging deploy-cp"

echo "break glass:"
check "a listed actor with a reason may go, loudly" 0 "$FAILV" "$GREEN" "BREAK GLASS by kubet" \
  ACTOR=kubet BREAK_GLASS_ACTORS="alice, kubet" BREAK_GLASS_REASON="prod down, revert 1234"
check "an actor not on the list is refused" 1 "$FAILV" "$GREEN" "break glass refused" \
  ACTOR=mallory BREAK_GLASS_ACTORS="alice,kubet" BREAK_GLASS_REASON="trust me"
check "an empty list admits nobody" 1 "$FAILV" "$GREEN" "break glass refused" \
  ACTOR=kubet BREAK_GLASS_REASON="prod down"
check "a listed actor with no reason is refused" 1 "$FAILV" "$GREEN" "is 'failure'" \
  ACTOR=kubet BREAK_GLASS_ACTORS="kubet"
check "a substring of a listed name is not that name" 1 "$FAILV" "$GREEN" "break glass refused" \
  ACTOR=kube BREAK_GLASS_ACTORS="kubet" BREAK_GLASS_REASON="x"

out=$(bash "$S" abc123 2>&1); got=$?
if [ "$got" -eq 2 ] && grep -qF "full 40-hex" <<<"$out"; then ok "a short sha is refused before any lookup"; else bad "short sha (exit $got)"; fi

echo "promote-prod.yml:"
proof=$(grep -n 'require-release-proof.sh' "$W" | head -1 | cut -d: -f1)
merge=$(grep -n 'git merge --ff-only' "$W" | head -1 | cut -d: -f1)
if [ -n "$proof" ] && [ -n "$merge" ] && [ "$proof" -lt "$merge" ]; then ok "the proof runs before the fast-forward"; else bad "the proof must run before git merge --ff-only (proof line ${proof:-none}, merge line ${merge:-none})"; fi
if grep -qF 'BREAK_GLASS_REASON: ${{ inputs.break_glass_reason }}' "$W"; then ok "the break-glass reason reaches the step only through env"; else bad "break_glass_reason must reach the step through env"; fi
if grep -qF 'BREAK_GLASS_ACTORS: ${{ vars.RELEASE_BREAK_GLASS_ACTORS }}' "$W"; then ok "the actors come from a repository variable, not an input"; else bad "BREAK_GLASS_ACTORS must come from vars"; fi
if grep -qE '^  statuses: read' "$W"; then ok "the token may read commit statuses"; else bad "permissions need statuses: read"; fi

[ "$fails" -eq 0 ] && { echo "require-release-proof: all passed"; exit 0; }
echo "require-release-proof: $fails failed"
exit 1
