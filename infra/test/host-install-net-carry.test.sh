#!/usr/bin/env bash
# A REINSTALL KEEPS EVERY PT_VM_* AND PT_NET_* SETTING.
# host.env is rewritten from scratch, and the carry list names only some of the
# per-VM and network keys. A key it does not name (a fair-share link, a split
# upload cap, a flood guard) used to vanish on a normal reinstall. The carry block
# is extracted from host-install.sh verbatim and run against a disposable host.env.
set -u
cd "$(dirname "$0")/.."
PASS=0; FAIL=0; pass() { echo "  PASS $1"; PASS=$((PASS+1)); }; fail() { echo "  FAIL $1"; FAIL=$((FAIL+1)); }
W=$(mktemp -d); trap 'rm -rf "$W"' EXIT
awk '/^carry_keys\(\) \{/{p=1} p{print} p&&/^EDGE_CARRY=/{exit}' scripts/host-install.sh > "$W/block.sh"
[ -s "$W/block.sh" ] || { fail "carry block not found in host-install.sh"; exit 1; }
sed -e "s|/etc/platinum/host.env|$W/host.env|g" -e "s|/etc/platinum/edge-proxy.env|$W/edge-proxy.env|g" "$W/block.sh" > "$W/run.sh"
printf 'printf "%%s\\n" "$HOST_CARRY"\n' >> "$W/run.sh"
# Run with no PT_* from the caller's environment, so only the file decides.
run() { env -i PATH="$PATH" HOME="${HOME:-/tmp}" "$@" bash -euo pipefail "$W/run.sh"; }

# 1) a host with keys the carry list does not name: every one comes back, once
cat > "$W/host.env" <<'EOF'
ADMIN_TOKEN=t
PT_VM_NET_MBPS=500
PT_NET_FAIR_LINK_MBPS=1050
PT_NET_FAIR_FLOOR_MBPS=40
PT_VM_NET_TX_MBPS=200
PT_VM_NET_RX_MBPS=700
PT_NET_FLOOD_GUARD=drop
PT_VM_DISK_MULT=4
EOF
out=$(run PT_FLEET_PROFILE=0)
missing=""
for kv in PT_VM_NET_MBPS=500 PT_NET_FAIR_LINK_MBPS=1050 PT_NET_FAIR_FLOOR_MBPS=40 PT_VM_NET_TX_MBPS=200 PT_VM_NET_RX_MBPS=700 PT_NET_FLOOD_GUARD=drop PT_VM_DISK_MULT=4; do
  grep -qxF "$kv" <<<"$out" || missing="$missing $kv"
done
[ -z "$missing" ] && pass "a reinstall keeps every PT_VM_* and PT_NET_* key" || fail "dropped:$missing in: $out"
[ "$(grep -c '^PT_VM_NET_MBPS=' <<<"$out")" = 1 ] && pass "a key the list names is written once" || fail "duplicate key: $out"
grep -q '^ADMIN_TOKEN=' <<<"$out" && fail "carried a non-PT_VM/PT_NET key: $out" || pass "only PT_VM_* and PT_NET_* keys are carried generically"
grep -qx '' <<<"$out" && fail "blank line in the carry: $out" || pass "no blank lines"

# 2) the fleet profile still fills the named keys, and the host's extra keys come too
out=$(run)
grep -qxF 'PT_VM_DISK_MBPS=200' <<<"$out" && grep -qxF 'PT_NET_FAIR_LINK_MBPS=1050' <<<"$out" && pass "profile and extra keys together" || fail "profile run: $out"

# 3) an explicit 0 or off survives; the last line of a key wins, as for the named keys
printf 'PT_NET_FAIR_LINK_MBPS=0\nPT_VM_NET_TX_MBPS=300\nPT_VM_NET_TX_MBPS=250\n' > "$W/host.env"
out=$(run PT_FLEET_PROFILE=0)
grep -qxF 'PT_NET_FAIR_LINK_MBPS=0' <<<"$out" && grep -qxF 'PT_VM_NET_TX_MBPS=250' <<<"$out" && [ "$(grep -c '^PT_VM_NET_TX_MBPS=' <<<"$out")" = 1 ] \
  && pass "explicit 0 kept, last value wins, one line" || fail "values: $out"

# 4) a new host (no host.env) carries nothing extra and the block does not fail
rm -f "$W/host.env"
out=$(run PT_FLEET_PROFILE=0) && [ -z "$out" ] && pass "no host.env: nothing carried, no error" || fail "no host.env: rc/out: $out"

# 5) a key name with odd characters is never taken as a key, a value never becomes two lines
printf 'PT_NET_X;rm=1\nPT_NET_OK=a\r\n' > "$W/host.env"
out=$(run PT_FLEET_PROFILE=0)
[ "$out" = "PT_NET_OK=a" ] && pass "only plain key names, CR stripped" || fail "odd keys: $out"

# 6) a setting given in the installer's environment is written even when the
# host lacks it (enabling fair sharing at install), and the host's value wins
printf 'PT_NET_FAIR_FLOOR_MBPS=40\n' > "$W/host.env"
out=$(run PT_FLEET_PROFILE=0 PT_NET_FAIR_LINK_MBPS=1050 PT_NET_FAIR_FLOOR_MBPS=99)
grep -qxF 'PT_NET_FAIR_LINK_MBPS=1050' <<<"$out" && pass "a PT_NET_* setting from the installer env is written" || fail "env setting lost: $out"
grep -qxF 'PT_NET_FAIR_FLOOR_MBPS=40' <<<"$out" && [ "$(grep -c '^PT_NET_FAIR_FLOOR_MBPS=' <<<"$out")" = 1 ] && pass "the host's own value wins over the installer env" || fail "env overrode the host: $out"

echo; echo "  host-install PT_VM/PT_NET carry: $PASS passed, $FAIL failed"; [ "$FAIL" -eq 0 ]
