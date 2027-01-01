#!/usr/bin/env bash

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DEPLOY="$ROOT/infra/deploy-hosts.sh"

line_of() {
  grep -nF "$1" "$DEPLOY" | head -1 | cut -d: -f1
}

ensure_line="$(line_of 'sudo /opt/platinum/infra/scripts/ensure-host-netfilter.sh')"
agent_unit_line="$(line_of '/opt/platinum/infra/systemd/platinum-host-agent.service')"
alert_unit_line="$(line_of '/opt/platinum/infra/systemd/platinum-host-agent-alert.service')"
reload_line="$(line_of 'sudo systemctl daemon-reload')"
first_restart_line="$(grep -nF 'sudo systemctl restart platinum-host-agent' "$DEPLOY" | sed -n '1p' | cut -d: -f1)"
promote_line="$(line_of 'sudo /opt/platinum/infra/scripts/promote-host-secret-carrier.sh')"
second_restart_line="$(grep -nF 'sudo systemctl restart platinum-host-agent' "$DEPLOY" | sed -n '2p' | cut -d: -f1)"

[ "$ensure_line" -lt "$first_restart_line" ]
[ "$agent_unit_line" -lt "$reload_line" ]
[ "$alert_unit_line" -lt "$reload_line" ]
[ "$agent_unit_line" -lt "$first_restart_line" ]
[ "$alert_unit_line" -lt "$first_restart_line" ]
[ "$first_restart_line" -lt "$promote_line" ]
[ "$promote_line" -lt "$second_restart_line" ]
[ "$(grep -cF 'sudo systemctl restart platinum-host-agent' "$DEPLOY")" -eq 2 ]
# The second restart happens only when the promotion CHANGED something: a host
# already enforcing must not be restarted again (each restart blinks the cell S3
# gateway and fences every running cell). The guard reads the promotion's own
# "already enforcing" line and sits between the promotion and the restart.
guard_line="$(line_of "grep -q 'already enforcing'")"
[ -n "$guard_line" ]
[ "$promote_line" -lt "$guard_line" ]
[ "$guard_line" -lt "$second_restart_line" ]
# …and the gates after it still read the journal from the ONE restart this roll did.
[ "$(line_of 'carrier_restart_epoch=\$restart_epoch')" -gt "$guard_line" ]
grep -Fq 'carrier_rule_count' "$DEPLOY"
grep -Fq 'anti-spoof enforcement read-back' "$DEPLOY"
grep -Fq 'anti-spoof diagnostics: bridge ports' "$DEPLOY"
grep -Fq 'anti-spoof diagnostics: tap_ip set' "$DEPLOY"
grep -Fq 'anti-spoof diagnostics: recent l2iso journal' "$DEPLOY"
if grep -Fq "grep 'anti-spoof armed (mode=enforce)'" "$DEPLOY"; then
  echo 'promotion gate must verify nft state instead of a transient log line' >&2
  exit 1
fi
grep -Fq 'secret-carrier restart collapsed VM count' "$DEPLOY"
grep -Fq 'host-agent secret hardening is not effective' "$DEPLOY"
grep -Fq 'credential arena armed' "$DEPLOY"
grep -Fq 'initial capability heartbeat failed' "$DEPLOY"
grep -Fq '[secrets\] capability heartbeat accepted: secretsV=' "$DEPLOY"
grep -Fq 'control plane did not accept protected-secret capability secretsV=$SECRETS_WIRE_V' "$DEPLOY"
grep -Fq 'secret capability gate: control plane accepted secretsV=$SECRETS_WIRE_V' "$DEPLOY"
# The expected capability is read from the agent source, never a literal: a
# literal 2 failed every roll of the v3 agent.
grep -Fq "SECRETS_WIRE_V=\"\$(sed -n 's/^const secretsWireVersion" "$DEPLOY"
if grep -Eq "grep -q 'secretsV=[0-9]" "$DEPLOY"; then
  echo 'capability gate must not pin a literal secretsV' >&2
  exit 1
fi
grep -Fq 'PT_SECRET_CAPABILITY_STABILITY_SECONDS:-65' "$DEPLOY"
grep -Fq 'secret capability stability gate: secretsV=$SECRETS_WIRE_V survived a full anti-spoof reconciliation' "$DEPLOY"
grep -Fq 'capability stability diagnostics: bridge ports' "$DEPLOY"
grep -Fq 'capability stability diagnostics: tap_ip set' "$DEPLOY"
grep -Fq 'PT_EXPECT_CONTROL_PLANE_URL' "$DEPLOY"
grep -Fq 'host control-plane mismatch' "$DEPLOY"
grep -Fq 'exactly one platinum-host-agent process' "$DEPLOY"
grep -Fq 'for i in \$(seq 1 20); do' "$DEPLOY"
grep -Fq '[ \"\$agent_processes\" -eq 1 ] && break' "$DEPLOY"

WORKFLOW="$ROOT/.github/workflows/deploy-hosts.yml"
# The origin is the owning regional CP's runtime value, not a lane-wide apex.
# regional-deployment.test.sh proves US selection and wrong-region refusal.
grep -Fq 'owner=$(bash infra/scripts/resolve-host-cp.sh "$host")' "$WORKFLOW"
grep -Fq "expected_origin=\$(printf '%s' \"\$owner\" | jq -er '.origin')" "$WORKFLOW"
grep -Fq 'PT_EXPECT_CONTROL_PLANE_URL="$expected_origin" infra/deploy-hosts.sh "$host"' "$WORKFLOW"

fixture="$(mktemp -d)"
trap 'rm -rf "$fixture"' EXIT
mkdir -p "$fixture/repo/infra" "$fixture/repo/dist" "$fixture/bin" "$fixture/repo/hosts/host-agent/cmd/host-agent"
cp "$DEPLOY" "$fixture/repo/infra/deploy-hosts.sh"
# deploy-hosts reads the expected secretsV from the agent source it rolls.
cp "$ROOT/hosts/host-agent/cmd/host-agent/secretlease.go" "$fixture/repo/hosts/host-agent/cmd/host-agent/secretlease.go"
touch "$fixture/repo/dist/host-agent" "$fixture/repo/dist/invm-agent"
chmod +x "$fixture/repo/dist/host-agent" "$fixture/repo/dist/invm-agent"
printf '%s\n' '#!/usr/bin/env bash' 'printf "%s\n" "ELF 64-bit LSB executable, x86-64"' > "$fixture/bin/file"
printf '%s\n' '#!/usr/bin/env bash' 'exit 0' > "$fixture/bin/rsync"
printf '%s\n' '#!/usr/bin/env bash' 'shift' 'bash -n <<< "$*"' > "$fixture/bin/ssh"
chmod +x "$fixture/bin/file" "$fixture/bin/rsync" "$fixture/bin/ssh"
PT_PROMOTE_SECRET_CARRIER=1 PATH="$fixture/bin:$PATH" \
  "$fixture/repo/infra/deploy-hosts.sh" test-host >/dev/null 2>"$fixture/stderr"
[ ! -s "$fixture/stderr" ] || {
  echo 'deploy-hosts expanded a remote-script comment or command on the local runner:' >&2
  cat "$fixture/stderr" >&2
  exit 1
}

printf 'deploy-hosts-secret-carrier: pass\n'
