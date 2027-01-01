#!/usr/bin/env bash
# verify-nic-pinned.sh against a fake netplan that renders the networkd files
# recorded from prod nodes on 2026-11-19: every pinned shape passes, and each
# name-only match fails, naming the interface.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SCRIPT="$ROOT/infra/scripts/verify-nic-pinned.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

mkdir -p "$TMP/bin"
# `netplan generate --root-dir R` copies the case's recorded render into R, and
# asserts the script handed it the node's persistent config (and only that).
cat > "$TMP/bin/netplan" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
[ "$1" = generate ] && [ "$2" = --root-dir ] || { echo "fake netplan: unexpected $*" >&2; exit 2; }
r="$3"
[ -n "$(ls "$r"/etc/netplan 2>/dev/null)" ] || { echo "fake netplan: no etc/netplan in root" >&2; exit 2; }
[ ! -e "$r/run/netplan" ] || { echo "fake netplan: runtime config was copied" >&2; exit 2; }
[ -f "$PT_FAKE_CASE/refuse" ] && { cat "$PT_FAKE_CASE/refuse" >&2; exit 1; }
mkdir -p "$r/run/systemd/network"
cp "$PT_FAKE_CASE"/render/* "$r/run/systemd/network/"
SH
chmod +x "$TMP/bin/netplan"
export PT_NETPLAN_BIN="$TMP/bin/netplan"

pass=0
case_() {  # name, expect (ok text | FAIL text), extra env
  local name="$1" expect="$2" out rc=0
  mkdir -p "$TMP/$name/root/etc/netplan"
  [ -n "$(ls "$TMP/$name/root/etc/netplan")" ] || echo "network: {version: 2}" > "$TMP/$name/root/etc/netplan/00.yaml"
  out="$(PT_FAKE_CASE="$TMP/$name" PT_NETPLAN_ROOT="$TMP/$name/root" PT_SYS_CLASS_NET="$TMP/$name/sys" bash "$SCRIPT" 2>&1)" || rc=$?
  case "$expect" in
    ok*) [ $rc -eq 0 ] && grep -qF "$expect" <<<"$out" || { echo "FAIL $name: expected '$expect' rc=0, got rc=$rc: $out"; exit 1; } ;;
    *)   [ $rc -ne 0 ] && grep -qF "$expect" <<<"$out" || { echo "FAIL $name: expected failure '$expect', got rc=$rc: $out"; exit 1; } ;;
  esac
  echo "  ok  $name"
  pass=$((pass + 1))
}
render() { mkdir -p "$TMP/$1/render"; cat > "$TMP/$1/render/$2"; }
mac() { mkdir -p "$TMP/$1/sys/$2"; echo "$3" > "$TMP/$1/sys/$2/address"; }

# pt-us-east-1 before 2026-11-19 22:19Z: both bare-metal ports matched by name.
render us-host-before 10-netplan-enp129s0f0np0.network <<'X'
[Match]
Name=enp129s0f0np0

[Link]
MTUBytes=1500

[Network]
LinkLocalAddressing=ipv6
Address=172.16.8.10/22
X
render us-host-before 10-netplan-enp129s0f0np0.link <<'X'
[Match]
OriginalName=enp129s0f0np0

[Link]
WakeOnLan=off
MTUBytes=1500
X
render us-host-before 10-netplan-enp129s0f1np1.network <<'X'
[Match]
Name=enp129s0f1np1

[Network]
Address=23.29.127.142/30
Gateway=23.29.127.141
X
mac us-host-before enp129s0f0np0 84:16:0c:bb:4c:d0
case_ us-host-before 'matched by kernel name only: enp129s0f0np0 (mac 84:16:0c:bb:4c:d0) enp129s0f1np1'

# pt-us-east-1 after: match macaddress + set-name the old name.
render us-host-after 10-netplan-enp129s0f0np0.network <<'X'
[Match]
PermanentMACAddress=84:16:0c:bb:4c:d0
Name=enp129s0f0np0

[Network]
Address=172.16.8.10/22
X
render us-host-after 10-netplan-enp129s0f0np0.link <<'X'
[Match]
PermanentMACAddress=84:16:0c:bb:4c:d0

[Link]
Name=enp129s0f0np0
X
render us-host-after 10-netplan-enp129s0f1np1.network <<'X'
[Match]
PermanentMACAddress=84:16:0c:bb:4c:d1
Name=enp129s0f1np1

[Network]
Address=23.29.127.142/30
X
case_ us-host-after 'ok (2 NIC(s) matched by MAC: enp129s0f0np0 enp129s0f1np1)'

# EU Elastic Metal host: cloud-init eth0 matched by MAC (kernel name kept), the
# private VLAN on top is netplan's own device and is named by netplan.
render eu-host 10-netplan-eth0.network <<'X'
[Match]
PermanentMACAddress=a0:88:c2:00:00:01

[Network]
DHCP=ipv4
VLAN=pn2832
X
render eu-host 10-netplan-pn2832.netdev <<'X'
[NetDev]
Name=pn2832
Kind=vlan

[VLAN]
Id=2832
X
render eu-host 10-netplan-pn2832.network <<'X'
[Match]
Name=pn2832

[Network]
Address=172.16.4.3/22
X
case_ eu-host 'ok (1 NIC(s) matched by MAC: eth0)'

# us-east CP after the 11-19 fix: private NIC under a netplan id of its own,
# matched by MAC (no set-name); public NIC cloud-init macaddress + set-name.
render us-cp 10-netplan-pt-private.network <<'X'
[Match]
PermanentMACAddress=02:01:01:b0:00:02

[Network]
Address=172.16.8.2/22
X
render us-cp 10-netplan-ens3.network <<'X'
[Match]
PermanentMACAddress=1e:00:ef:00:07:4a
Name=ens3

[Network]
DHCP=ipv4
X
case_ us-cp 'ok (2 NIC(s) matched by MAC: ens3 pt-private)'

# The incident's file: the private NIC matched as ens8 (it came back as ens4).
render us-cp-incident 10-netplan-ens8.network <<'X'
[Match]
Name=ens8

[Network]
Address=172.16.8.2/22
X
case_ us-cp-incident 'matched by kernel name only: ens8.'

# A config netplan refuses would not come up at boot either.
mkdir -p "$TMP/refused"; echo "Error in network definition: unknown key 'adresses'" > "$TMP/refused/refuse"
case_ refused "netplan generate refuses this node's config"

# Runtime config is the writer's business: only etc/ and lib/ reach the render.
mkdir -p "$TMP/runtime-skipped/root/run/netplan"; echo "network: {version: 2}" > "$TMP/runtime-skipped/root/run/netplan/x.yaml"
render runtime-skipped 10-netplan-eth0.network <<'X'
[Match]
PermanentMACAddress=a0:88:c2:00:00:02
X
case_ runtime-skipped 'ok (1 NIC(s) matched by MAC: eth0)'

# No persistent config at all: nothing to pin.
mkdir -p "$TMP/none/root"
out="$(PT_NETPLAN_ROOT="$TMP/none/root" bash "$SCRIPT" 2>&1)"; grep -qF 'ok (no persistent netplan config)' <<<"$out" || { echo "FAIL none: $out"; exit 1; }
echo "  ok  none"; pass=$((pass + 1))

# No netplan binary: say so, never pass silently.
out="$(PT_NETPLAN_BIN=/nonexistent/netplan PT_NETPLAN_ROOT="$TMP/us-cp/root" bash "$SCRIPT" 2>&1)" && { echo "FAIL no-binary passed: $out"; exit 1; }
grep -qF 'no netplan binary' <<<"$out" || { echo "FAIL no-binary: $out"; exit 1; }
echo "  ok  no-binary"; pass=$((pass + 1))

echo "verify-nic-pinned.test: $pass passed"
