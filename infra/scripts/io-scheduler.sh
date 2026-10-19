#!/bin/bash
# io-scheduler.sh — mq-deadline on every NVMe namespace, now and on every boot/hotplug.
#
# WHY. The kernel's default scheduler for multiqueue NVMe is `none`, which has no
# notion of I/O priority or read/write deadlines. Two Platinum guarantees depend on
# a scheduler that has them:
#   * #71: template builds and CAS chunk I/O run ioniced IDLE so a booting guest's
#     reads preempt them. ionice is a no-op under `none` (host-install.sh step 3b,
#     measured on prod NVMe: a cache-cold 2 GB read 2.0 s under a write storm on
#     `none`, 0.9 s on mq-deadline with the storm ioniced).
#   * a stop storm (many VMs dumping RAM at once) must not stall a neighbour's reads
#     behind gigabytes of writeback: mq-deadline expires reads at 500 ms vs writes at
#     5 s and dispatches reads first.
# The rule lived only in host-install.sh, but the control plane's generated installer
# runs 01-bootstrap.sh, so every host built through it ran `none`: on 2026-10-17 four
# of five prod hosts (.122 .124 .125 .126) and the bench twin; only .121 had it.
#
# Shared by 01-bootstrap.sh, host-install.sh and deploy-hosts.sh (so a roll converges
# existing hosts). Idempotent. PT_SYSFS_ROOT / PT_UDEV_RULES_DIR exist for the test
# (infra/test/io-scheduler.test.sh).
set -u
SYS=${PT_SYSFS_ROOT:-/sys}
UDEV=${PT_UDEV_RULES_DIR:-/etc/udev/rules.d}
RULE="$UDEV/60-platinum-ioscheduler.rules"
WANT='ACTION=="add|change", KERNEL=="nvme[0-9]*n[0-9]*", ATTR{queue/scheduler}=="*mq-deadline*", ATTR{queue/scheduler}="mq-deadline"'

mkdir -p "$UDEV"
if ! grep -qxF "$WANT" "$RULE" 2>/dev/null; then
  {
    echo "# Platinum: NVMe I/O scheduler = mq-deadline (honors ionice, read deadlines)."
    echo "# Written by infra/scripts/io-scheduler.sh; see its header for why."
    echo "$WANT"
  } > "$RULE.tmp" && mv "$RULE.tmp" "$RULE"
  if [ -z "${PT_SYSFS_ROOT:-}" ]; then udevadm control --reload-rules 2>/dev/null || true; fi
fi

switched=0
for q in "$SYS"/block/nvme*n*/queue/scheduler; do
  [ -e "$q" ] || continue
  cur=$(cat "$q")
  case "$cur" in
    *"[mq-deadline]"*) ;;                     # already
    *mq-deadline*) echo mq-deadline > "$q" && switched=$((switched + 1)) ;;
    *) echo "io-scheduler: $(dirname "$(dirname "$q")"): mq-deadline unavailable ($cur)" >&2 ;;
  esac
done
echo "io-scheduler: rule $RULE ok; switched $switched device(s); nvme0n1 now: $(cat "$SYS/block/nvme0n1/queue/scheduler" 2>/dev/null || echo absent)"
