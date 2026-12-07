#!/usr/bin/env bash
# The boot unit's aec-network-up (written by 03-network.sh) waits for the IPv4 default route before it reads the
# uplink, and refuses with a message rather than write an empty uplink into the NAT rule. OVH 2026-12-07: a NIC
# with a static IPv6 address next to DHCPv4 reached network-online.target before DHCP answered, `ip route get`
# said "Network is unreachable", and the rule became `oifname "" masquerade`: the unit failed at every boot.
set -u
cd "$(dirname "$0")/.." || exit 1
PASS=0; FAIL=0; pass() { echo "  PASS $1"; PASS=$((PASS+1)); }; fail() { echo "  FAIL $1"; FAIL=$((FAIL+1)); }
W=$(mktemp -d); trap 'rm -rf "$W"' EXIT

# The script exactly as 03-network.sh writes it: its heredoc body, expanded by the shell the same way.
body=$(awk '/^cat > \/usr\/local\/bin\/aec-network-up << EOF$/{f=1; next} f&&/^EOF$/{exit} f' 03-network.sh)
[ -n "$body" ] || { echo "aec-network-up heredoc not found in 03-network.sh"; exit 1; }
BRIDGE=pt-br0 SUBNET=10.42.0.0/16 HOST_IP=10.42.0.1 bash -c "cat <<EOF
$body
EOF" > "$W/aec-network-up"

# Stubs: `ip -4 route show default` is empty until the route appears (after ROUTE_AFTER calls); `ip -o route
# get` names enp6s0 only once it has; nft and sysctl record what they were asked; sleep returns at once.
mkdir -p "$W/bin"
cat > "$W/bin/ip" <<'EOF'
#!/bin/sh
n=$(cat "$STATE/calls" 2>/dev/null || echo 0)
case "$*" in
  "-4 route show default") n=$((n+1)); echo $n > "$STATE/calls"; [ "$n" -gt "$ROUTE_AFTER" ] && echo "default via 192.0.2.1 dev enp6s0"; exit 0 ;;
  "-o route get 1.1.1.1") [ "$n" -gt "$ROUTE_AFTER" ] && { echo "1.1.1.1 via 192.0.2.1 dev enp6s0 src 192.0.2.10 uid 0"; exit 0; }; echo "RTNETLINK answers: Network is unreachable" >&2; exit 2 ;;
  "link show pt-br0") exit 0 ;;
  *) exit 0 ;;
esac
EOF
cat > "$W/bin/nft" <<'EOF'
#!/bin/sh
echo "$*" >> "$STATE/nft"
case "$1" in list) exit 1 ;; esac
exit 0
EOF
printf '#!/bin/sh\nexit 0\n' > "$W/bin/sysctl"; printf '#!/bin/sh\nexit 0\n' > "$W/bin/sleep"
chmod +x "$W/bin/"*
run() {  # run <route appears after N route checks> [wait seconds]
  rm -rf "$W/state"; mkdir -p "$W/state"
  STATE="$W/state" ROUTE_AFTER="$1" PT_NET_ROUTE_WAIT_S="${2:-60}" PATH="$W/bin:/usr/bin:/bin" sh "$W/aec-network-up" > "$W/out" 2>&1
}

run 5 && grep -q 'postrouting ip saddr 10.42.0.0/16 oifname enp6s0 masquerade' "$W/state/nft" \
  && pass "the route arrives late: waits for it, then NAT on the real uplink" || fail "late route: $(cat "$W/out") nft: $(cat "$W/state/nft" 2>/dev/null)"
[ "$(cat "$W/state/calls")" = 6 ] && pass "it checked the route until it appeared (6 checks)" || fail "route checks: $(cat "$W/state/calls")"

run 999 3; rc=$?
[ "$rc" -ne 0 ] && grep -q 'no IPv4 uplink (no default route after 3 s)' "$W/out" && pass "no route ever: exits non-zero and says why" || fail "no route: rc=$rc $(cat "$W/out")"
! grep -q 'oifname  *masquerade\|oifname "" masquerade' "$W/state/nft" 2>/dev/null && ! grep -q masquerade "$W/state/nft" 2>/dev/null \
  && pass "no route ever: no NAT rule written at all" || fail "an empty-uplink rule was written: $(cat "$W/state/nft")"

run 0 && [ "$(cat "$W/state/calls")" = 1 ] && grep -q 'oifname enp6s0 masquerade' "$W/state/nft" \
  && pass "route already there: no wait" || fail "route present: calls=$(cat "$W/state/calls") $(cat "$W/out")"

echo "network-up-route-wait: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
