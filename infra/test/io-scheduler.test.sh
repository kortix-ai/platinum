#!/usr/bin/env bash
# io-scheduler.sh must leave every NVMe namespace on mq-deadline, persist the udev
# rule, be idempotent, and every path that builds or rolls a VM host must run it:
# the rule lived only in host-install.sh while the control plane's generated
# installer runs 01-bootstrap.sh, so 4 of 5 prod hosts ran `none` (2026-10-17),
# which ignores ionice and dispatches a neighbour's reads behind stop-storm writeback.
# Driven against a fake sysfs and udev dir.
set -eu
HERE="$(cd "$(dirname "$0")" && pwd)"
SCRIPT="$HERE/../scripts/io-scheduler.sh"
FAILED=0
pass() { echo "  ok   $1"; }
fail() { echo "  FAIL $1"; echo "     $2"; FAILED=1; }

T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
mkq() { mkdir -p "$T/sys/block/$1/queue"; printf '%s\n' "$2" > "$T/sys/block/$1/queue/scheduler"; }
mkq nvme0n1 "[none] mq-deadline"
mkq nvme1n1 "none [mq-deadline] bfq"
mkq nvme2n1 "[none]"                       # no mq-deadline compiled in: left alone, reported
mkdir -p "$T/sys/block/nvme0n1p1"          # a partition: no queue/, skipped
mkq sda "[none] mq-deadline"               # not NVMe: untouched

echo "── first run"
out=$(PT_SYSFS_ROOT="$T/sys" PT_UDEV_RULES_DIR="$T/udev" bash "$SCRIPT" 2>"$T/err")
[ "$(cat "$T/sys/block/nvme0n1/queue/scheduler")" = "mq-deadline" ] && pass "none -> mq-deadline" \
  || fail "nvme0n1 switched" "$(cat "$T/sys/block/nvme0n1/queue/scheduler")"
grep -q '\[mq-deadline\]' "$T/sys/block/nvme1n1/queue/scheduler" && pass "already mq-deadline: untouched" \
  || fail "nvme1n1 untouched" "$(cat "$T/sys/block/nvme1n1/queue/scheduler")"
grep -q 'mq-deadline unavailable' "$T/err" && [ "$(cat "$T/sys/block/nvme2n1/queue/scheduler")" = "[none]" ] \
  && pass "no mq-deadline available: reported, not forced" || fail "nvme2n1" "$(cat "$T/err")"
[ "$(cat "$T/sys/block/sda/queue/scheduler")" = "[none] mq-deadline" ] && pass "non-NVMe untouched" \
  || fail "sda untouched" "$(cat "$T/sys/block/sda/queue/scheduler")"
echo "$out" | grep -q 'switched 1 device' && pass "reports what it switched" || fail "report" "$out"
grep -qF 'KERNEL=="nvme[0-9]*n[0-9]*", ATTR{queue/scheduler}=="*mq-deadline*", ATTR{queue/scheduler}="mq-deadline"' \
  "$T/udev/60-platinum-ioscheduler.rules" && pass "udev rule persisted (boot + hotplug)" \
  || fail "udev rule" "$(cat "$T/udev/60-platinum-ioscheduler.rules" 2>/dev/null)"

echo "── second run is a no-op"
# sysfs reports the selection in brackets after a write; make the fake do the same.
for f in "$T"/sys/block/*/queue/scheduler; do [ "$(cat "$f")" = "mq-deadline" ] && echo "none [mq-deadline]" > "$f"; done
before=$(stat -c %Y "$T/udev/60-platinum-ioscheduler.rules" 2>/dev/null || stat -f %m "$T/udev/60-platinum-ioscheduler.rules")
sleep 1
out=$(PT_SYSFS_ROOT="$T/sys" PT_UDEV_RULES_DIR="$T/udev" bash "$SCRIPT" 2>/dev/null)
after=$(stat -c %Y "$T/udev/60-platinum-ioscheduler.rules" 2>/dev/null || stat -f %m "$T/udev/60-platinum-ioscheduler.rules")
echo "$out" | grep -q 'switched 0 device' && [ "$before" = "$after" ] && pass "idempotent" || fail "idempotent" "$out ($before vs $after)"

echo "── every VM-host path runs it"
grep -q 'scripts/io-scheduler.sh' "$HERE/../01-bootstrap.sh" && pass "01-bootstrap.sh (the CP's generated installer)" \
  || fail "01-bootstrap.sh" "does not run scripts/io-scheduler.sh"
grep -q 'io-scheduler.sh' "$HERE/../scripts/host-install.sh" && pass "host-install.sh" \
  || fail "host-install.sh" "does not run scripts/io-scheduler.sh"
grep -q 'infra/scripts/io-scheduler.sh' "$HERE/../deploy-hosts.sh" && pass "deploy-hosts.sh (a roll converges existing hosts)" \
  || fail "deploy-hosts.sh" "does not run io-scheduler.sh on the host"
grep -q 'mq-deadline' "$HERE/../02-verify.sh" && pass "02-verify.sh checks it" || fail "02-verify.sh" "no scheduler check"

[ "$FAILED" = 0 ] && echo "PASS io-scheduler" || { echo "FAIL io-scheduler"; exit 1; }
