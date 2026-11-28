#!/usr/bin/env bash
# verify-nic-pinned.sh: every physical NIC this node's persistent netplan config
# addresses is matched by its MAC, not by the kernel's name for it.
#
# Read-only. Renders /etc/netplan and /lib/netplan exactly as boot does
# (`netplan generate` into a scratch root, nothing live is touched) and exits 1,
# naming the interface, when a rendered systemd-networkd .network file matches a
# device by Name= only and no .netdev says netplan creates that device (a VLAN,
# bond or bridge is named by netplan itself, so its name is stable; its parent
# NIC is checked on its own entry).
#
# Why: a kernel NIC name comes from the PCI slot, the firmware and the kernel's
# naming scheme. Any of them can change across a reboot: a provider moving a VPS
# to another hypervisor, a NIC firmware update, a kernel that names ports
# differently. A config matched by that name then configures nothing. prod
# us-east 2026-11-19: Hivelocity migrated the region's control plane VPS, its
# private NIC came back as ens4 instead of ens8, the netplan file matched
# `ens8`, the CP had no private address, it could not reach its only host on
# :18048 and nothing could be placed in the region for three hours. The fix is
# `match: {macaddress: …}` plus `set-name: <the old name>`: same behaviour
# today, and a rename on a later boot is undone instead of fatal.
#
# Runtime config under /run/netplan is not checked: whatever writes it at boot
# (a provider agent configuring a DHCP private network) writes it against that
# boot's names.
set -euo pipefail
NETPLAN="${PT_NETPLAN_BIN:-netplan}"
ROOT="${PT_NETPLAN_ROOT:-}"          # tests: read the config from here instead of /
SYS="${PT_SYS_CLASS_NET:-/sys/class/net}"

fail() { echo "verify-nic-pinned: FAIL: $*" >&2; exit 1; }

command -v "$NETPLAN" >/dev/null 2>&1 || fail "no netplan binary ($NETPLAN): cannot render this node's network config"

T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
n_src=0
for d in etc/netplan lib/netplan; do
  [ -d "$ROOT/$d" ] || continue
  mkdir -p "$T/$d"
  for f in "$ROOT/$d"/*.yaml "$ROOT/$d"/*.yml; do
    [ -f "$f" ] || continue
    cp "$f" "$T/$d/"; chmod 600 "$T/$d/$(basename "$f")"
    n_src=$((n_src + 1))
  done
done
[ "$n_src" -gt 0 ] || { echo "verify-nic-pinned: ok (no persistent netplan config)"; exit 0; }

gen_err="$("$NETPLAN" generate --root-dir "$T" 2>&1)" || fail "netplan generate refuses this node's config (it would not come up either): $gen_err"

net_dir="$T/run/systemd/network"
pinned=() bad=()
shopt -s nullglob
for f in "$net_dir"/10-netplan-*.network; do
  # [Match] section only.
  match="$(awk '/^\[/{m=($0=="[Match]")} m' "$f")"
  name="$(sed -n 's/^Name=//p' <<<"$match" | head -1)"
  if grep -qE '^(PermanentMACAddress|MACAddress)=' <<<"$match"; then
    pinned+=("${name:-$(basename "$f" .network | sed 's/^10-netplan-//')}")
    continue
  fi
  [ -n "$name" ] || continue                       # matched by driver/path: not a name
  [ -f "$net_dir/10-netplan-$name.netdev" ] && continue   # netplan creates it (vlan/bond/bridge)
  mac=""; [ -r "$SYS/$name/address" ] && mac="$(cat "$SYS/$name/address")"
  bad+=("$name${mac:+ (mac $mac)}")
done

if [ "${#bad[@]}" -gt 0 ]; then
  fail "matched by kernel name only: ${bad[*]}. A rename on the next boot leaves it unconfigured. Add to its netplan entry: match: {macaddress: \"<mac>\"} and set-name: <its current name>; validate with netplan generate --root-dir before installing; no netplan apply needed."
fi
echo "verify-nic-pinned: ok (${#pinned[@]} NIC(s) matched by MAC${pinned:+: ${pinned[*]}})"
