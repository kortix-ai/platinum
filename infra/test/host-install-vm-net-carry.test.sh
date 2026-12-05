#!/usr/bin/env bash
# A REINSTALL KEEPS EVERY PT_VM_* AND PT_NET_* SETTING, WHATEVER ITS NAME.
# host-install.sh rewrites host.env from scratch and used to carry only the keys
# it listed by name, so a per-sandbox network or VM setting added later (a flood
# limit, an upload cap, fair sharing) vanished on a normal reinstall while the
# listed PT_VM_NET_MBPS survived. The carry block is extracted verbatim and run
# against a disposable host.env.
set -u
cd "$(dirname "$0")/.."
PASS=0; FAIL=0; pass() { echo "  PASS $1"; PASS=$((PASS+1)); }; fail() { echo "  FAIL $1"; FAIL=$((FAIL+1)); }
W=$(mktemp -d); trap 'rm -rf "$W"' EXIT
awk '/^carry_keys\(\) \{/{p=1} p{print} p&&/^EDGE_CARRY=/{exit}' scripts/host-install.sh > "$W/block.sh"
[ -s "$W/block.sh" ] || { fail "carry block not found in host-install.sh"; exit 1; }
sed -e "s|/etc/platinum/host.env|$W/host.env|g" -e "s|/etc/platinum/edge-proxy.env|$W/edge-proxy.env|g" "$W/block.sh" > "$W/run.sh"
printf 'printf "%%s\\n" "$HOST_CARRY"\n' >> "$W/run.sh"
# A clean environment: only what a case passes is set.
run() { env -i PATH="$PATH" HOME="$W" PT_FLEET_PROFILE=0 "$@" bash -euo pipefail "$W/run.sh"; }

# 1) a reinstall keeps every PT_VM_* / PT_NET_* key the host has, listed or not
cat > "$W/host.env" <<'EOF'
CONTROL_PLANE_URL=http://cp
ADMIN_TOKEN=t
PT_VM_NET_MBPS=500
PT_VM_FLOOD_SYN_PS=200
PT_VM_FLOOD_UDP_PPS=10000
PT_VM_FLOOD_MODE=counter
PT_VM_NET_TX_MBPS=100
PT_NET_FAIRSHARE=1
PT_NET_GUEST_BUDGET_MBPS=850
PT_VMX_NOT_OURS=1
PT_S3_BUCKET=b
EOF
out=$(run)
missing=""
for kv in PT_VM_NET_MBPS=500 PT_VM_FLOOD_SYN_PS=200 PT_VM_FLOOD_UDP_PPS=10000 PT_VM_FLOOD_MODE=counter \
          PT_VM_NET_TX_MBPS=100 PT_NET_FAIRSHARE=1 PT_NET_GUEST_BUDGET_MBPS=850; do
  grep -qxF "$kv" <<<"$out" || missing="$missing $kv"
done
[ -z "$missing" ] && pass "a reinstall keeps every PT_VM_* and PT_NET_* setting" || fail "dropped:$missing in: $out"
[ "$(grep -c '^PT_VM_NET_MBPS=' <<<"$out")" = 1 ] && pass "a key carried by name is not written twice" || fail "duplicate PT_VM_NET_MBPS: $out"
grep -qE '^(ADMIN_TOKEN|CONTROL_PLANE_URL|PT_VMX_NOT_OURS|PT_S3_BUCKET)=' <<<"$out" && fail "carried a key outside PT_VM_*/PT_NET_*: $out" || pass "only PT_VM_* and PT_NET_* keys are swept up"
grep -qx '' <<<"$out" && fail "blank line in the carry: $(printf %q "$out")" || pass "no blank lines"

# 2) the host's value beats the installer env; the env fills a key the host lacks
out=$(run PT_VM_FLOOD_SYN_PS=999 PT_VM_FLOOD_ICMP_PPS=50)
grep -qxF 'PT_VM_FLOOD_SYN_PS=200' <<<"$out" && pass "the host's own value wins over the installer env" || fail "env overrode the host: $out"
grep -qxF 'PT_VM_FLOOD_ICMP_PPS=50' <<<"$out" && pass "a new setting from the installer env is written" || fail "env setting lost: $out"

# 3) the last line of a key wins, as systemd reads it, and a value stays one line
printf 'PT_VM_FLOOD_UDP_PPS=1\nPT_VM_FLOOD_UDP_PPS=2\n' > "$W/host.env"
out=$(run "$(printf 'PT_NET_X=1\nADMIN_TOKEN=evil')")
grep -qxF 'PT_VM_FLOOD_UDP_PPS=2' <<<"$out" && [ "$(grep -c '^PT_VM_FLOOD_UDP_PPS=' <<<"$out")" = 1 ] && pass "a repeated key is carried once, last value" || fail "repeated key: $out"
grep -q '^ADMIN_TOKEN=' <<<"$out" && fail "injected line: $out" || pass "a multi-line value cannot inject a line"

# 4) a new host with none set carries none
rm -f "$W/host.env"
out=$(run)
[ -z "$out" ] && pass "nothing set anywhere carries nothing" || fail "carried from nowhere: $out"

echo; echo "  host-install PT_VM_*/PT_NET_* carry: $PASS passed, $FAIL failed"; [ "$FAIL" -eq 0 ]
