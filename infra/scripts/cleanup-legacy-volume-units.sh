#!/usr/bin/env bash
# Stop and disable the systemd units of retired volume stacks: JuiceFS
# (platinum-juicefs-*), storage nodes (platinum-storage-agent*,
# platinum-storage-enroll*) and object-FUSE shared volumes (transient pt-sv*
# rclone/virtiofsd scopes).
#
# Best-effort and idempotent: a host that never ran any of them lists no units
# and exits 0, and a unit that refuses to stop is reported, never fatal.
# deploy-hosts.sh runs this only when PT_LEGACY_VOLUME_CLEANUP=1.
set -uo pipefail

SYSTEMCTL="${SYSTEMCTL:-systemctl}"
patterns=('platinum-juicefs-*' 'platinum-storage-agent*' 'platinum-storage-enroll*' 'pt-sv*')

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
