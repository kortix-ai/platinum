#!/usr/bin/env bash
# verify-boot-units.sh: every unit a sandbox host needs after a reboot is
# enabled for boot.
#
# Read-only. Exits 1, naming each unit and its state, when one of them would not
# start by itself on the next boot.
#
# Why: `systemctl restart` works on a disabled unit, so a roll that restarts a
# unit proves it runs, not that it comes back. A host whose boot link went
# missing passes every roll and loses the unit on its next reboot, planned or
# not (a provider maintenance reboot is what started prod us-east 2026-11-19).
# prod pt-host-ams-3, found 2026-11-20: platinum-edge-proxy had been running
# for days while disabled; a reboot would have left the host registered with
# nothing on :80, and every preview URL on it would have answered 502.
#
# Accepted: enabled, alias, generated. Rejected: disabled, masked, static and
# indirect (nothing starts them at boot), enabled-runtime (the link lives in
# /run and is gone after the reboot it is meant to survive), and a unit that is
# not installed.
set -euo pipefail
SYSTEMCTL="${PT_SYSTEMCTL:-systemctl}"
UNITS="${PT_BOOT_UNITS:-platinum-host-agent.service platinum-edge-proxy.service platinum-network.service nftables.service}"

ok=() bad=()
for u in $UNITS; do
  st="$("$SYSTEMCTL" is-enabled "$u" 2>/dev/null || true)"
  st="${st%%$'\n'*}"
  case "$st" in
    enabled|alias|generated) ok+=("$u") ;;
    '') bad+=("$u (not installed)") ;;
    *) bad+=("$u ($st)") ;;
  esac
done

if [ ${#bad[@]} -gt 0 ]; then
  echo "verify-boot-units: FAIL: not enabled for boot: ${bad[*]}. It runs now, but the next reboot leaves it stopped. Fix: sudo systemctl enable <unit> (unmask it first if masked); enabling does not restart it."
  exit 1
fi
echo "verify-boot-units: ok (${#ok[@]} unit(s) enabled for boot: ${ok[*]})"
