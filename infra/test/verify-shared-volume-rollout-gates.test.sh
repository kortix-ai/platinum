#!/usr/bin/env bash
# Fixture coverage for no-fleet-advance rollout receipts.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
WORKFLOW="$ROOT/.github/workflows/deploy-hosts.yml"
MANIFEST="$ROOT/infra/scripts/verify-control-plane-manifest.sh"
READBACK="$ROOT/infra/scripts/verify-shared-volume-capability-readback.sh"
RUNTIME="$ROOT/infra/scripts/reconcile-shared-volume-runtime.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

cat > "$TMP/ssh" <<'EOF'
#!/usr/bin/env bash
if [[ "$*" == *'curl -fsS'* ]]; then
  printf '%s' "${FAKE_MANIFEST:-{}}"
else
  printf '%s' "${FAKE_ROW:-}"
fi
EOF
chmod +x "$TMP/ssh"

want_agent=git:0123456789ab
want_fp=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa

FAKE_MANIFEST='{"sourceVersion":"git:0123456789ab"}' SSH_BIN="$TMP/ssh" \
  PT_MANIFEST_VERIFY_ATTEMPTS=1 PT_MANIFEST_VERIFY_SLEEP_SECONDS=0 \
  "$MANIFEST" cp.example "$want_agent" >/dev/null
if FAKE_MANIFEST='{"sourceVersion":"git:bbbbbbbbbbbb"}' SSH_BIN="$TMP/ssh" \
  PT_MANIFEST_VERIFY_ATTEMPTS=1 PT_MANIFEST_VERIFY_SLEEP_SECONDS=0 \
  "$MANIFEST" cp.example "$want_agent" >"$TMP/out" 2>&1; then
  echo 'expected wrong control-plane manifest to fail' >&2; exit 1
fi
grep -Fq 'exact-candidate-not-serving' "$TMP/out"

run_readback() {
  FAKE_ROW="$1" SSH_BIN="$TMP/ssh" CP_TARGET=cp.example HOST_TARGET=100.64.0.9 \
    EXPECTED_AGENT_VERSION="$want_agent" EXPECTED_FINGERPRINT="$want_fp" EXPECTED_GATEWAY_V=0 \
    ROLLOUT_STARTED_AT=1700000000 PT_SHARED_VOLUME_READBACK_ATTEMPTS=1 \
    PT_SHARED_VOLUME_READBACK_SLEEP_SECONDS=0 "$READBACK"
}
run_readback "${want_agent}|ready|1700000001|1|${want_fp}|0|" >/dev/null
for bad in \
  "git:bbbbbbbbbbbb|ready|1700000001|1|${want_fp}|0|" \
  "${want_agent}|ready|1699999999|1|${want_fp}|0|" \
  "${want_agent}|ready|1700000001|0|${want_fp}|0|" \
  "${want_agent}|ready|1700000001|1|bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb|0|" \
  "${want_agent}|ready|1700000001|1|${want_fp}|1|cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"; do
  if run_readback "$bad" >"$TMP/out" 2>&1; then
    echo 'expected bad shared-volume CP receipt to fail' >&2; exit 1
  fi
  grep -Fq 'candidate-ready-fresh-exact-capability-not-accepted' "$TMP/out"
done
! grep -Fq "$want_fp" "$TMP/out"

# Reconciliation must detect an attachment before its first mutating apt/rclone
# operation. This pins the regression where an in-use cache/spool was modified
# during an existing-host roll. The bounded FUSE smoke path must likewise be
# under the only AppArmor-allowed attachment hierarchy.
active_line=$(grep -n 'if active_shared_runtime; then' "$RUNTIME" | head -1 | cut -d: -f1)
apt_line=$(grep -n '^apt-get update -qq' "$RUNTIME" | head -1 | cut -d: -f1)
[ "$active_line" -lt "$apt_line" ]
noop_line=$(grep -n 'if "$0" --fuse-smoke' "$RUNTIME" | head -1 | cut -d: -f1)
[ "$noop_line" -lt "$active_line" ]
grep -Fq 'active-attachment-runtime-mutation-refused' "$RUNTIME"
grep -Fq 'shared-volumes/attachments/.runtime-smoke.XXXXXX' "$RUNTIME"
! grep -Fq '"$DATA_ROOT/.sv-runtime-fuse.XXXXXX"' "$RUNTIME"

# A normal host roll may never downgrade "missing lane config" into a green
# shared_volume_v=0 result. The exact CP and authoritative per-host readbacks
# are unconditional once the non-edge host job begins.
grep -Fq 'refusing a host roll that could finish at shared_volume_v=0' "$WORKFLOW"
! grep -Fq 'configured=false' "$WORKFLOW"
! grep -Fq "steps.volume-config.outputs.configured == 'true'" "$WORKFLOW"
! grep -Fq 'if [ "${{ steps.volume-config.outputs.configured }}" = true ]' "$WORKFLOW"
grep -Fq 'infra/scripts/verify-control-plane-manifest.sh' "$WORKFLOW"
grep -Fq 'infra/scripts/verify-shared-volume-capability-readback.sh' "$WORKFLOW"
grep -Fq 'for cp_entry in $CP_HOSTS; do' "$WORKFLOW"
! grep -Fq 'verify-control-plane-manifest.sh "$cp_target" "git:${GITHUB_SHA:0:12}"' <(sed -n '/Verify exact control-plane candidate/,/Roll one host at a time/p' "$WORKFLOW" | sed '/for cp_entry in \$CP_HOSTS/,/done/d')
grep -Fq 'verify_all_cp()' "$WORKFLOW"
pre_host_fence=$(grep -nF 'verify_all_cp' "$WORKFLOW" | awk -F: '$1 > 300 { print $1; exit }')
deploy_line=$(grep -nF 'infra/deploy-hosts.sh "$host"' "$WORKFLOW" | cut -d: -f1)
post_host_fence=$(grep -nF 'verify_all_cp' "$WORKFLOW" | awk -F: -v deploy="$deploy_line" '$1 > deploy { print $1; exit }')
[ -n "$pre_host_fence" ] && [ "$pre_host_fence" -lt "$deploy_line" ]
[ -n "$post_host_fence" ] && [ "$post_host_fence" -gt "$deploy_line" ]

printf 'verify-shared-volume-rollout-gates: pass\n'
