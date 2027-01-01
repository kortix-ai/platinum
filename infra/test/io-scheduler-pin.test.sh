#!/usr/bin/env bash
# pin-io-scheduler.sh writes host-install.sh's exact udev rule, switches only NVMe
# namespaces that offer mq-deadline, is idempotent, and is reached by both install
# paths (01-bootstrap.sh for the CP-served installer) and by every fleet roll.
set -u
cd "$(dirname "$0")/.." || exit 1
PASS=0; FAIL=0; pass() { echo "  PASS $1"; PASS=$((PASS+1)); }; fail() { echo "  FAIL $1"; FAIL=$((FAIL+1)); }
W=$(mktemp -d); trap 'rm -rf "$W"' EXIT
mkdir -p "$W/udev" "$W/sys/nvme0n1/queue" "$W/sys/nvme1n1/queue" "$W/sys/sda/queue"
echo '[none] mq-deadline' > "$W/sys/nvme0n1/queue/scheduler"
echo '[none]' > "$W/sys/nvme1n1/queue/scheduler"
echo '[mq-deadline] none' > "$W/sys/sda/queue/scheduler"
run() { PT_UDEV_RULES_DIR="$W/udev" PT_SYS_BLOCK="$W/sys" PATH="/usr/bin:/bin" sh scripts/pin-io-scheduler.sh; }

out=$(run) && pass "script exits 0" || fail "script failed: $out"
want=$(sed -n "/^cat > \/etc\/udev\/rules.d\/60-platinum-ioscheduler.rules <<'UDEV'$/,/^UDEV$/p" scripts/host-install.sh | sed '1d;$d')
[ -n "$want" ] && [ "$(cat "$W/udev/60-platinum-ioscheduler.rules")" = "$want" ] \
  && pass "udev rule byte-identical to host-install.sh" || fail "udev rule differs from host-install.sh"
[ "$(cat "$W/sys/nvme0n1/queue/scheduler")" = mq-deadline ] && pass "NVMe offering mq-deadline is switched" || fail "nvme0n1 not switched"
[ "$(cat "$W/sys/nvme1n1/queue/scheduler")" = '[none]' ] && pass "NVMe without mq-deadline is left alone" || fail "nvme1n1 changed"
[ "$(cat "$W/sys/sda/queue/scheduler")" = '[mq-deadline] none' ] && pass "non-NVMe devices are not touched" || fail "sda changed"
echo "$out" | grep -q '^io scheduler nvme0n1: mq-deadline$' && pass "reports the applied scheduler" || fail "report: $out"
before=$(cat "$W/udev/60-platinum-ioscheduler.rules"); run >/dev/null
[ "$(cat "$W/udev/60-platinum-ioscheduler.rules")" = "$before" ] && pass "idempotent" || fail "second run changed the rule"

# Reached by the served installer (01-bootstrap.sh, VM hosts only) and every roll.
awk '/^if \[ "\$HOST_ROLE" = "cp" \]; then$/{f=1} f&&/pin-io-scheduler.sh/{print; exit}' 01-bootstrap.sh | grep -q 'scripts/pin-io-scheduler.sh' \
  && pass "01-bootstrap.sh pins it for VM hosts" || fail "01-bootstrap.sh does not call pin-io-scheduler.sh"
grep -q 'sudo sh /opt/platinum/infra/scripts/pin-io-scheduler.sh' deploy-hosts.sh && pass "deploy-hosts.sh re-applies it on a roll" || fail "deploy-hosts.sh does not call it"

echo "io-scheduler-pin: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
