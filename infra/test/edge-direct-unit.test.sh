#!/usr/bin/env bash
# The direct listener's process (apps/edge/src/directListener.ts, EDGE_ROLE=direct) under systemd:
# a roll restarts it with what it ships and gates on it; it is part of the proxy; its role and budget
# cannot be overridden by the proxy's env file; its failure alerts; its watchdog is armed.
# Security re-review of #4305: a roll restarted only platinum-edge-proxy, so the tenant-reachable
# listener kept old code and :80 relayed closes to an old process.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
U="$ROOT/infra/systemd/platinum-edge-direct.service"
A="$ROOT/infra/systemd/platinum-edge-direct-alert.service"
DH="$ROOT/infra/deploy-hosts.sh"
fail() { echo "FAIL: $*" >&2; exit 1; }
pass() { echo "ok - $*"; }

grep -qx 'PartOf=platinum-edge-proxy.service' "$U" || fail "no PartOf=platinum-edge-proxy.service: a proxy restart leaves the direct process on old code"
grep -qx 'OnFailure=platinum-edge-direct-alert.service' "$U" || fail "no OnFailure=: restarts exhausted, nobody hears"
grep -q 'ExecStart=/bin/sh /opt/platinum/infra/scripts/onfailure-alert.sh platinum-edge-direct$' "$A" || fail "the alert unit does not name platinum-edge-direct"
pass "part of the proxy (restarted and stopped with it), its failure alerts"

exec_line=$(sed -n 's/^ExecStart=//p' "$U")
case "$exec_line" in
  "/usr/bin/env EDGE_ROLE=direct PT_EDGE_WS_BUDGET_BYTES="[0-9]*" /usr/local/bin/bun run src/server.ts") ;;
  *) fail "ExecStart does not set the role and budget on the command line: $exec_line" ;;
esac
grep -qE '^Environment=.*(EDGE_ROLE|PT_EDGE_WS_BUDGET_BYTES)' "$U" && fail "the role or budget is still in Environment=, which EnvironmentFile= overrides"
# What the process sees when the proxy's env file sets both: the command line wins.
seen=$(env EDGE_ROLE=proxy PT_EDGE_WS_BUDGET_BYTES=4294967296 ${exec_line%%/usr/local/bin/bun*} sh -c 'echo "$EDGE_ROLE $PT_EDGE_WS_BUDGET_BYTES"')
[ "$seen" = "direct 536870912" ] || fail "an env file's EDGE_ROLE/budget would win: $seen"
grep -qx 'StateDirectory=platinum-edge' "$U" && grep -qx 'StateDirectoryMode=0700' "$U" || fail "no 0700 state directory for the close socket"
pass "role and budget on the command line (an env file cannot override them), close socket in a 0700 state directory"

# The roll: after :80's gate, a running or enabled direct process that did not restart with the
# proxy is restarted, and the roll gates on its close socket.
gate80=$(grep -n 'edge gate: active, listening on :80' "$DH" | head -1 | cut -d: -f1)
restart=$(grep -n 'sudo systemctl restart platinum-edge-direct' "$DH" | head -1 | cut -d: -f1)
health=$(grep -n 'unix-socket .*http://direct-control.pt.invalid/health' "$DH" | head -1 | cut -d: -f1)
[ -n "$gate80" ] && [ -n "$restart" ] && [ -n "$health" ] && [ "$gate80" -lt "$restart" ] && [ "$restart" -lt "$health" ] \
  || fail "deploy-hosts.sh does not restart and gate the direct process after :80 (gate=$gate80 restart=$restart health=$health)"
grep -q 'is-enabled --quiet platinum-edge-direct' "$DH" && grep -q 'ActiveEnterTimestampMonotonic --value platinum-edge-direct' "$DH" \
  || fail "the roll does not decide on the direct process's own state"
grep -q 'GATE FAIL: the direct listener is enabled but its close socket does not answer\\"; exit 39' "$DH" || fail "no gate failure for a direct process that does not answer"
for f in platinum-edge-direct.service platinum-edge-direct-alert.service platinum-edge-direct-watchdog.service platinum-edge-direct-watchdog.timer; do
  grep -q "/opt/platinum/infra/systemd/$f" "$DH" || fail "the roll does not install $f"
done
pass "the roll installs the units, restarts the direct process with what it ships and gates on its close socket"

if command -v systemd-analyze >/dev/null; then
  out=$(systemd-analyze verify "$U" "$A" "$ROOT/infra/systemd/platinum-edge-direct-watchdog.service" "$ROOT/infra/systemd/platinum-edge-direct-watchdog.timer" 2>&1 \
    | grep -E 'platinum-edge-direct' | grep -vE 'is not executable|Command .* is not|No such file|bun|/opt/platinum|Failed to prepare|unit file .* not found' || true)
  [ -z "$out" ] || fail "systemd-analyze: $out"
  pass "systemd-analyze verify finds nothing wrong in the units"
fi
echo "edge-direct-unit: all cases passed"
