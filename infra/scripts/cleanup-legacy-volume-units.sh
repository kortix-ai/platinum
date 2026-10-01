#!/usr/bin/env bash
# Stop and disable the systemd units of retired volume stacks: JuiceFS
# (platinum-juicefs-*), storage nodes (platinum-storage-agent*,
# platinum-storage-enroll*) and object-FUSE shared volumes (transient pt-sv*
# rclone/virtiofsd scopes).
#
# Best-effort and idempotent: a host that never ran any of them lists no units
# and exits 0, and a unit that refuses to stop is reported, never fatal.
# deploy-hosts.sh runs this only when PT_LEGACY_VOLUME_CLEANUP=1.
#
# It REFUSES (exit 3, nothing stopped) while a VM may still have a legacy
# share attached: an active pt-sv* scope (the virtiofsd/rclone serving a live
# guest's virtio-fs device) while any cloud-hypervisor runs. Stopping those
# under a guest wedges every process that touches the mount in D state, and
# only a reboot recovers the sandbox. Stop or archive those sandboxes first
# (or migrate their data), then rerun; --force skips the check.
set -uo pipefail

SYSTEMCTL="${SYSTEMCTL:-systemctl}"
PGREP="${PGREP:-pgrep}"
patterns=('platinum-juicefs-*' 'platinum-storage-agent*' 'platinum-storage-enroll*' 'pt-sv*')

force=0
for a in "$@"; do
  case "$a" in
    --force) force=1 ;;
    *) echo "usage: $0 [--force]" >&2; exit 2 ;;
  esac
done

if [ "$force" != 1 ]; then
  # ACTIVE column of list-units: a scope only exists while its processes live.
  live_scopes="$("$SYSTEMCTL" list-units --all --plain --no-legend 'pt-sv*' 2>/dev/null | awk '$1 ~ /^pt-sv/ && $3 == "active" {print $1}')"
  vms="$("$PGREP" -f 'cloud-hypervisor' 2>/dev/null | head -50 | tr '\n' ' ')"
  if [ -n "$live_scopes" ] && [ -n "${vms// /}" ]; then
    echo "legacy volume cleanup: REFUSED: legacy shares are still served to running VMs" >&2
    printf '  active scope: %s\n' $live_scopes >&2
    echo "  cloud-hypervisor pids: $vms" >&2
    echo "  stop or archive the sandboxes that attach them, then rerun (or pass --force to stop them anyway)" >&2
    exit 3
  fi
fi

units="$(
  {
    "$SYSTEMCTL" list-units --all --plain --no-legend "${patterns[@]}" 2>/dev/null | awk '{print $1}'
    "$SYSTEMCTL" list-unit-files --no-legend "${patterns[@]}" 2>/dev/null | awk '{print $1}'
  } | grep . | sort -u
)"

if [ -z "$units" ]; then
  echo "legacy volume cleanup: no retired volume units present"
  exit 0
fi

# Timers first, so nothing re-triggers a service while it is being stopped.
ordered="$(printf '%s\n' "$units" | grep '\.timer$'; printf '%s\n' "$units" | grep -v '\.timer$')"

while IFS= read -r unit; do
  [ -n "$unit" ] || continue
  if "$SYSTEMCTL" stop "$unit" >/dev/null 2>&1; then
    echo "legacy volume cleanup: stopped $unit"
  else
    echo "legacy volume cleanup: WARN could not stop $unit" >&2
  fi
  case "$unit" in
    *.scope) ;; # transient: nothing to disable
    *) "$SYSTEMCTL" disable "$unit" >/dev/null 2>&1 || true ;;
  esac
  "$SYSTEMCTL" reset-failed "$unit" >/dev/null 2>&1 || true
done <<< "$ordered"
exit 0
