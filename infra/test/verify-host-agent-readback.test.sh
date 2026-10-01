#!/usr/bin/env bash
# Fixture coverage for the post-roll host receipt gate.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
READBACK="$ROOT/infra/scripts/verify-host-agent-readback.sh"
WORKFLOW="$ROOT/.github/workflows/deploy-hosts.yml"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

cat > "$TMP/ssh" <<'FAKE'
#!/usr/bin/env bash
printf '%s' "${FAKE_ROW:-}"
FAKE
chmod +x "$TMP/ssh"

want_agent=git:0123456789ab
run_readback() {
  FAKE_ROW="$1" SSH_BIN="$TMP/ssh" CP_TARGET=cp.example HOST_TARGET=100.64.0.9 \
    EXPECTED_AGENT_VERSION="$want_agent" ROLLOUT_STARTED_AT=1700000000 \
    PT_HOST_READBACK_ATTEMPTS=1 PT_HOST_READBACK_SLEEP_SECONDS=0 "$READBACK"
}

run_readback "${want_agent}|ready|1700000001" >/dev/null
# Operator-parked hosts are sticky; a roll cannot clear them and must not fail on them.
run_readback "${want_agent}|quarantined|1700000001" >/dev/null
run_readback "${want_agent}|draining|1700000001" >/dev/null

expect_fail() {
  local why="$1" row="$2" want="$3"
  if run_readback "$row" >"$TMP/out" 2>&1; then
    echo "expected $why to fail the readback" >&2; exit 1
  fi
  grep -Fq "$want" "$TMP/out" || { echo "$why failed without naming $want:" >&2; cat "$TMP/out" >&2; exit 1; }
}
expect_fail 'a stale agent version' 'git:bbbbbbbbbbbb|ready|1700000001' 'agent_version'
expect_fail 'a lost host' "${want_agent}|lost|1700000001" 'state'
expect_fail 'no fresh row' '' 'returned 0 fresh rows'
expect_fail 'an ambiguous address' "${want_agent}|ready|1700000001
${want_agent}|ready|1700000002" 'returned 2 fresh rows'

grep -Fq 'infra/scripts/verify-host-agent-readback.sh' "$WORKFLOW" || {
  echo 'deploy-hosts.yml no longer reads back the host receipt after each roll' >&2; exit 1; }

echo "ok   post-roll host receipt gate"
