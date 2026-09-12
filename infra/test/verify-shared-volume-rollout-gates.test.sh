#!/usr/bin/env bash
# Fixture coverage for no-fleet-advance rollout receipts.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
WORKFLOW="$ROOT/.github/workflows/deploy-hosts.yml"
DEPLOY="$ROOT/infra/deploy-hosts.sh"
MANIFEST="$ROOT/infra/scripts/verify-control-plane-manifest.sh"
READBACK="$ROOT/infra/scripts/verify-shared-volume-capability-readback.sh"
RUNTIME="$ROOT/infra/scripts/reconcile-shared-volume-runtime.sh"
ENV_SCRIPT="$ROOT/infra/env.sh"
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

# Match the actual pre-PR private health contract, not only the new root
# manifest field. This is the contract mismatch that previously made the gate
# wait for 15 minutes and then abort every host roll.
FAKE_MANIFEST='{"status":"ok","version":"git:0123456789ab","sharedVolumesEnabled":false}' SSH_BIN="$TMP/ssh" \
  PT_MANIFEST_VERIFY_ATTEMPTS=1 PT_MANIFEST_VERIFY_SLEEP_SECONDS=0 \
  "$MANIFEST" cp.example "$want_agent" >/dev/null
FAKE_MANIFEST='{"status":"ok","version":"git:0123456789ab","sharedVolumesEnabled":false}' SSH_BIN="$TMP/ssh" \
  PT_REQUIRE_SHARED_VOLUMES_DISABLED=1 PT_MANIFEST_VERIFY_ATTEMPTS=1 PT_MANIFEST_VERIFY_SLEEP_SECONDS=0 \
  "$MANIFEST" cp.example "$want_agent" >/dev/null
if FAKE_MANIFEST='{"status":"ok","version":"git:0123456789ab","sharedVolumesEnabled":true}' SSH_BIN="$TMP/ssh" \
  PT_REQUIRE_SHARED_VOLUMES_DISABLED=1 PT_MANIFEST_VERIFY_ATTEMPTS=1 PT_MANIFEST_VERIFY_SLEEP_SECONDS=0 \
  "$MANIFEST" cp.example "$want_agent" >"$TMP/out" 2>&1; then
  echo 'expected missing storage config with an enabled feature to fail' >&2; exit 1
fi
grep -Fq 'exact-candidate-not-serving' "$TMP/out"
if FAKE_MANIFEST='{"status":"ok","version":"git:bbbbbbbbbbbb"}' SSH_BIN="$TMP/ssh" \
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
FAKE_ROW="${want_agent}|ready|1700000001|0||0|" SSH_BIN="$TMP/ssh" CP_TARGET=cp.example HOST_TARGET=100.64.0.9 \
  EXPECTED_AGENT_VERSION="$want_agent" EXPECTED_FINGERPRINT= EXPECTED_SHARED_VOLUME_V=0 EXPECTED_GATEWAY_V=0 \
  ROLLOUT_STARTED_AT=1700000000 PT_SHARED_VOLUME_READBACK_ATTEMPTS=1 \
  PT_SHARED_VOLUME_READBACK_SLEEP_SECONDS=0 "$READBACK" >/dev/null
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

# A host an operator has deliberately PARKED must not fail the fleet roll.
#
# The gate used to demand state=ready and nothing else. On the dev fleet
# 2026-08-30..09-02 that made every run red: each host logged
# "GATE PASS ... CH proc(s) intact" and "rolled and gated healthy", and the
# workflow then aborted on
#
#   state    expected ready    got quarantined
#
# for one host an operator had quarantined on purpose. The same workflow's
# verify-fleet-list.sh already treats exactly this case as an advisory warning
# ("must never be the reason an emergency roll cannot run"), so one step waved
# the parked target through and a later step failed the fleet for it.
#
# quarantined/draining are operator-set and sticky (only 'lost' auto-reverts),
# so the roll cannot clear them and must not require them cleared. The RECEIPT
# still has to be exact, which the failure cases below pin.
for parked in draining quarantined; do
  run_readback "${want_agent}|${parked}|1700000001|1|${want_fp}|0|" >"$TMP/out" 2>&1 || {
    echo "a deliberately ${parked} host failed the roll on an otherwise exact receipt" >&2
    cat "$TMP/out" >&2; exit 1; }
done

# ...and a parked host's RECEIPT is still checked exactly. Accepting the state
# must not become accepting the host.
for bad in \
  "git:bbbbbbbbbbbb|quarantined|1700000001|1|${want_fp}|0|" \
  "${want_agent}|quarantined|1699999999|1|${want_fp}|0|" \
  "${want_agent}|quarantined|1700000001|0|${want_fp}|0|"; do
  if run_readback "$bad" >"$TMP/out" 2>&1; then
    echo 'a parked host with a WRONG receipt was accepted' >&2; exit 1
  fi
  grep -Fq 'candidate-ready-fresh-exact-capability-not-accepted' "$TMP/out"
done

# A state nobody vouched for still fails, and the message now names what IS
# allowed instead of the old bare "expected ready".
if run_readback "${want_agent}|installing|1700000001|1|${want_fp}|0|" >"$TMP/out" 2>&1; then
  echo 'an unexpected host state was accepted' >&2; exit 1
fi
grep -Fq 'one of: ready draining quarantined' "$TMP/out"

# Normal host rolls enforce the core receipt but merely observe the optional
# Shared Volume capability. A stale/different capability must not poison main.
FAKE_ROW="${want_agent}|ready|1700000001|1|bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb|1|cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc" \
  SSH_BIN="$TMP/ssh" CP_TARGET=cp.example HOST_TARGET=100.64.0.9 \
  EXPECTED_AGENT_VERSION="$want_agent" ROLLOUT_STARTED_AT=1700000000 \
  PT_SHARED_VOLUME_READBACK_MODE=observe PT_SHARED_VOLUME_READBACK_ATTEMPTS=1 \
  PT_SHARED_VOLUME_READBACK_SLEEP_SECONDS=0 "$READBACK" >"$TMP/out"
grep -Fq 'core receipt exact; optional capability storage-v=1 gateway-v=1' "$TMP/out"
if FAKE_ROW="git:bbbbbbbbbbbb|ready|1700000001|1|${want_fp}|0|" \
  SSH_BIN="$TMP/ssh" CP_TARGET=cp.example HOST_TARGET=100.64.0.9 \
  EXPECTED_AGENT_VERSION="$want_agent" ROLLOUT_STARTED_AT=1700000000 \
  PT_SHARED_VOLUME_READBACK_MODE=observe PT_SHARED_VOLUME_READBACK_ATTEMPTS=1 \
  PT_SHARED_VOLUME_READBACK_SLEEP_SECONDS=0 "$READBACK" >"$TMP/out" 2>&1; then
  echo 'observe mode must still reject the wrong core agent version' >&2; exit 1
fi
grep -Fq 'agent_version' "$TMP/out"

# Reconciliation must detect an attachment before its first mutating apt/rclone
# operation. This pins the regression where an in-use cache/spool was modified
# during an existing-host roll. The bounded FUSE smoke path must likewise be
# under the only AppArmor-allowed attachment hierarchy.
active_line=$(grep -n 'if active_shared_runtime; then' "$RUNTIME" | head -1 | cut -d: -f1)
apt_line=$(grep -n 'apt-get update -qq' "$RUNTIME" | head -1 | cut -d: -f1)
[ "$active_line" -lt "$apt_line" ]
noop_line=$(grep -n 'if "$0" --fuse-smoke' "$RUNTIME" | head -1 | cut -d: -f1)
[ "$noop_line" -lt "$active_line" ]
grep -Fq 'active-attachment-runtime-mutation-refused' "$RUNTIME"
grep -Fq 'shared-volumes/attachments/.runtime-smoke.XXXXXX' "$RUNTIME"
! grep -Fq '"$DATA_ROOT/.sv-runtime-fuse.XXXXXX"' "$RUNTIME"

# Normal rolls preserve optional capability state. Configure and disable are
# explicit operations; disable alone requires the CP feature flag to be off.
grep -Fq 'shared_volume_mode:' "$WORKFLOW"
grep -Fq 'options: [preserve, configure, disable]' "$WORKFLOW"
grep -Fq "github.event_name == 'push' && 'preserve'" "$WORKFLOW"
grep -Fq 'PT_REQUIRE_SHARED_VOLUMES_DISABLED:' "$WORKFLOW"
grep -Fq 'PT_EXPECT_SHARED_VOLUME_V:' "$WORKFLOW"
grep -Fq 'PT_SHARED_VOLUME_READBACK_MODE:' "$WORKFLOW"
grep -Fq 'infra/scripts/verify-control-plane-manifest.sh' "$WORKFLOW"
grep -Fq 'infra/scripts/verify-shared-volume-capability-readback.sh' "$WORKFLOW"
grep -Fq 'for cp_entry in $CP_HOSTS; do' "$WORKFLOW"
! grep -Fq "      - 'apps/api/src/server.ts'" "$WORKFLOW"
! grep -Fq 'verify-control-plane-manifest.sh "$cp_target" "git:${GITHUB_SHA:0:12}"' <(sed -n '/Verify exact control-plane candidate/,/Roll one host at a time/p' "$WORKFLOW" | sed '/for cp_entry in \$CP_HOSTS/,/done/d')
grep -Fq 'verify_all_cp()' "$WORKFLOW"
pre_host_fence=$(grep -nF 'verify_all_cp' "$WORKFLOW" | awk -F: '$1 > 300 { print $1; exit }')
deploy_line=$(grep -nF 'infra/deploy-hosts.sh "$host"' "$WORKFLOW" | cut -d: -f1)
post_host_fence=$(grep -nF 'verify_all_cp' "$WORKFLOW" | awk -F: -v deploy="$deploy_line" '$1 > deploy { print $1; exit }')
[ -n "$pre_host_fence" ] && [ "$pre_host_fence" -lt "$deploy_line" ]
[ -n "$post_host_fence" ] && [ "$post_host_fence" -gt "$deploy_line" ]

# A prerequisite failure must happen before a new host-agent executable is
# installed, leaving both the running process and on-disk binary known-good.
runtime_line=$(grep -n 'reconcile-shared-volume-runtime.sh' "$DEPLOY" | head -1 | cut -d: -f1)
binary_line=$(grep -n 'dist/host-agent /usr/local/bin/host-agent' "$DEPLOY" | head -1 | cut -d: -f1)
[ "$runtime_line" -lt "$binary_line" ]
grep -Fq 'timeout 300s apt-get update' "$RUNTIME"
grep -Fq 'Acquire::Retries=3' "$RUNTIME"
grep -Fq 'reason apt-update-failed' "$RUNTIME"
! grep -Fq 'must be configured in every release lane' "$ENV_SCRIPT"
grep -Fq 'new Set(volumeNamespaces).size !== volumeNamespaces.length' "$ENV_SCRIPT"

# The body is interpolated into a double-quoted ssh command. Every quote that
# belongs to the remote shell must therefore be escaped locally. In particular,
# the old `first != ""` became `first !=` on the host and aborted after restart.
! grep -Fq 'first != ""' "$DEPLOY"
grep -Fq 'if (length(first)) print first' "$DEPLOY"
! sed -n '/TCPKeepAlive=yes "\$H" "/,/"$/p' "$DEPLOY" | grep -Eq '(^|[^\\])"'
# The remote script is assembled with a double-quoted local SSH argument, so
# even prose comments must not contain a live local command substitution.
! sed -n '/TCPKeepAlive=yes "\$H" "/,/"$/p' "$DEPLOY" | sed 's/\\`//g' | grep -F '`'

# `hosts` has no unique constraint on public_ip and no soft delete, so a
# reinstall under a fresh host id leaves the old row behind forever. Matching on
# the address alone returned both rows, the single-row check could never pass,
# and a host that was ready and exact on every field aborted the whole fleet
# roll. The query is scoped to the rows that are live for THIS roll instead.
grep -Fq 'last_heartbeat >= to_timestamp($ROLLOUT_STARTED_AT)' "$READBACK"
run_readback "${want_agent}|ready|1700000001|1|${want_fp}|0|
${want_agent}|lost|1600000001|1|${want_fp}|0|" >"$TMP/out" 2>&1 && {
  echo 'two live rows for one address is ambiguous and must be refused' >&2; exit 1; }
grep -Fq 'candidate-ready-fresh-exact-capability-not-accepted' "$TMP/out"

# Deconfiguration is explicit, preserves CAS keys, and runs before the agent
# binary swap. Preserve mode never reaches it.
grep -Fq 'apply-host-volume-env.sh --clear /etc/platinum/host.env' "$DEPLOY"
grep -Fq 'Shared Volume config: preserved (optional capability is outside this roll)' "$DEPLOY"
clear_line=$(grep -n 'apply-host-volume-env.sh --clear' "$DEPLOY" | head -1 | cut -d: -f1)
binary_line=$(grep -n 'dist/host-agent /usr/local/bin/host-agent' "$DEPLOY" | head -1 | cut -d: -f1)
[ "$clear_line" -lt "$binary_line" ]

printf 'verify-shared-volume-rollout-gates: pass\n'
