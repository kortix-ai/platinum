#!/usr/bin/env bash
# Write the live CPU/memory resize settings into a host-agent EnvironmentFile.
#
#   apply-host-live-resize-env.sh <off|root|all> [max-cpu] [max-ram-mb] [free-page-reporting off|on|all] [host-env]
#
# PT_LIVE_RESIZE decides whether a COLD BOOT gets hotplug headroom (spare vCPU
# slots and a virtio-mem region, hosts/host-agent live_resize.go). It changes
# nothing for a VM that already runs: a VM keeps the shape it booted with until
# its next cold boot. PT_LIVE_RESIZE_MAX_CPU / PT_LIVE_RESIZE_MAX_RAM_MB are
# the ceilings of that headroom. Free page reporting gives a cold boot a
# balloon through which the guest returns memory it has freed to the host
# (live_resize.go freePageReportingArgs): `on` for root-volume boots only
# (PT_GUEST_FREE_PAGE_REPORTING=1), `all` for memory-snapshot boots too
# (PT_GUEST_FREE_PAGE_REPORTING_SNAPSHOTS=1, PR #2596).
#
# A script, not a hand edit, for the reason apply-host-cas-env.sh gives:
# liveResizeMode() treats anything it does not recognise as "off", so a typo
# would silently keep the fleet without headroom while the operator believes
# the rollout happened. The canonical host roll writes it on every run, from
# the lane's GitHub variables, so it can never drift or be ambient.
set -euo pipefail

MODE="${1:?usage: apply-host-live-resize-env.sh <off|root|all> [max-cpu] [max-ram-mb] [free-page-reporting off|on|all] [host-env]}"
MAX_CPU="${2:-}"
MAX_RAM="${3:-}"
FPR="${4:-off}"
TARGET="${5:-/etc/platinum/host.env}"

die() { echo "apply-host-live-resize-env: $*" >&2; exit 1; }

# The vocabulary is exactly what live_resize.go liveResizeMode() maps, minus
# its synonyms: one spelling per meaning.
case "$MODE" in
  off|root|all) ;;
  1|on|true) die "use 'all' (it means the same and is the one spelling)" ;;
  *) die "unknown mode '$MODE' (want: off, root, all)" ;;
esac
case "$FPR" in
  all) FPR_VALUE=1; FPR_SNAPSHOTS=1 ;;
  on) FPR_VALUE=1; FPR_SNAPSHOTS=0 ;;
  off|'') FPR_VALUE=0; FPR_SNAPSHOTS=0 ;;
  *) die "free-page-reporting must be off, on or all, got '$FPR'" ;;
esac
num() { [ -z "$1" ] || [[ "$1" =~ ^[1-9][0-9]*$ ]] || die "$2 must be a positive integer, got '$1'"; }
num "$MAX_CPU" max-cpu
num "$MAX_RAM" max-ram-mb
[ -z "$MAX_CPU" ] || [ "$MAX_CPU" -le 255 ] || die "max-cpu $MAX_CPU is above 255"
[ -z "$MAX_RAM" ] || [ "$MAX_RAM" -ge 1024 ] || die "max-ram-mb $MAX_RAM is below 1024"

[ -f "$TARGET" ] && [ ! -L "$TARGET" ] || die "target must be a regular, non-symlink file"

target_dir="$(dirname "$TARGET")"
tmp="$(mktemp "$target_dir/.host.env.lr.XXXXXX")"
cleanup() { rm -f "$tmp"; }
trap cleanup EXIT
umask 077

awk '
  $0 == "# Live CPU/memory resize — managed by the canonical host rollout." { next }
  /^PT_LIVE_RESIZE=/ || /^PT_LIVE_RESIZE_MAX_CPU=/ || /^PT_LIVE_RESIZE_MAX_RAM_MB=/ || /^PT_GUEST_FREE_PAGE_REPORTING=/ || /^PT_GUEST_FREE_PAGE_REPORTING_SNAPSHOTS=/ { next }
  /^[[:space:]]*$/ { blanks++; next }
  { while (blanks-- > 0) print ""; blanks=0; print }
' "$TARGET" > "$tmp"
{
  echo
  echo "# Live CPU/memory resize — managed by the canonical host rollout."
  echo "PT_LIVE_RESIZE=$MODE"
  [ -z "$MAX_CPU" ] || echo "PT_LIVE_RESIZE_MAX_CPU=$MAX_CPU"
  [ -z "$MAX_RAM" ] || echo "PT_LIVE_RESIZE_MAX_RAM_MB=$MAX_RAM"
  echo "PT_GUEST_FREE_PAGE_REPORTING=$FPR_VALUE"
  echo "PT_GUEST_FREE_PAGE_REPORTING_SNAPSHOTS=$FPR_SNAPSHOTS"
} >> "$tmp"

# The file carries S3 and volume credentials; never loosen its mode.
existing_mode="$(stat -c '%a' "$TARGET" 2>/dev/null || stat -f '%Lp' "$TARGET" 2>/dev/null || echo 600)"
chmod "0${existing_mode#0}" "$tmp" 2>/dev/null || chmod 0600 "$tmp"
mv -f "$tmp" "$TARGET"
trap - EXIT

[ "$(sed -n 's/^PT_LIVE_RESIZE=//p' "$TARGET" | tail -1)" = "$MODE" ] \
  || die "PT_LIVE_RESIZE did not land in $TARGET"
[ "$(sed -n 's/^PT_GUEST_FREE_PAGE_REPORTING_SNAPSHOTS=//p' "$TARGET" | tail -1)" = "$FPR_SNAPSHOTS" ] \
  || die "PT_GUEST_FREE_PAGE_REPORTING_SNAPSHOTS did not land in $TARGET"
echo "apply-host-live-resize-env: PT_LIVE_RESIZE=$MODE${MAX_CPU:+ MAX_CPU=$MAX_CPU}${MAX_RAM:+ MAX_RAM_MB=$MAX_RAM} PT_GUEST_FREE_PAGE_REPORTING=$FPR_VALUE PT_GUEST_FREE_PAGE_REPORTING_SNAPSHOTS=$FPR_SNAPSHOTS"
