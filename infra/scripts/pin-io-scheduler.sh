#!/bin/sh
# Pin the mq-deadline I/O scheduler on every NVMe namespace: a udev rule for boot
# and hotplug, and now for the devices already present. Idempotent.
#
# The host-agent runs template builds, CAS chunk I/O and stop snapshots in the
# IDLE I/O class so a guest's own disk I/O always goes first, but the NVMe default
# scheduler `none` ignores I/O priority and makes every ionice a no-op (the
# measurement is in host-install.sh, step 3b). host-install.sh wrote this rule;
# the CP-served installer (01-bootstrap.sh) did not, so every host installed the
# documented way ran `none`. Load lane, 2026-10-27: both fresh hosts on `none`
# while the six prod hosts, installed earlier, ran mq-deadline. deploy-hosts.sh
# re-applies it on every roll, so hosts installed before this fix get it too.
#
# The rule text is byte-identical to host-install.sh's (infra/test/io-scheduler-pin.test.sh).
set -eu
rules_dir=${PT_UDEV_RULES_DIR:-/etc/udev/rules.d}
sys_block=${PT_SYS_BLOCK:-/sys/block}

mkdir -p "$rules_dir"
cat > "$rules_dir/60-platinum-ioscheduler.rules" <<'UDEV'
# Platinum: guest-boot I/O must be able to preempt build I/O. mq-deadline honors
# ionice/io.prio.class; the NVMe default `none` does not. See host-install.sh.
ACTION=="add|change", KERNEL=="nvme[0-9]*n[0-9]*", ATTR{queue/scheduler}=="*mq-deadline*", ATTR{queue/scheduler}="mq-deadline"
UDEV
if command -v udevadm >/dev/null 2>&1; then udevadm control --reload-rules 2>/dev/null || true; fi

# udev only re-triggers on hotplug, so apply it to the devices already present.
for q in "$sys_block"/nvme*/queue/scheduler; do
  [ -e "$q" ] || continue
  if grep -q 'mq-deadline' "$q"; then echo mq-deadline > "$q" 2>/dev/null || true; fi
  dev=${q#"$sys_block"/}
  echo "io scheduler ${dev%%/*}: $(cat "$q" 2>/dev/null)"
done
