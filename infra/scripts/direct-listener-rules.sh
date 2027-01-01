#!/usr/bin/env bash
# THE DIRECT LISTENER'S CONNECTION CAPS, IN ONE PLACE (apps/edge/src/directListener.ts).
#
# Sourced by ensure-direct-listener-firewall.sh (a live host and its /etc/nftables.conf) and
# direct-conncount-selftest.sh (the boot self-test); infra/scripts/nftables-base.nft carries the
# same lines for a new host, and infra/test/ensure-direct-listener-firewall.test.sh holds it to them.
#
# On the direct port, first in the input chain:
#   - every new connection gets short conntrack timeouts once it closes (fin_wait, close_wait,
#     last_ack, time_wait, close: 5 s): a client that never answers the edge's FIN would otherwise
#     stay counted for 120 s (FIN_WAIT), and ~4 new connections a second would keep a /24 full;
#   - a connection is counted ONCE, at the client's ACK that completes the handshake (ct label 101
#     marks it counted), so a spoofed SYN, which never completes, counts for nothing;
#   - at most PER_ADDR per address (/32, /128), PER_NET per /24 or /64, TOTAL in all; past one of
#     them the connection is reset. PER_ADDR below PER_NET: one address (one machine of a
#     customer's NAT pool) cannot fill its network's share;
#   - except a fleet host's address (set direct_fleet4, kept by ensure-direct-fleet-set.sh from the
#     addresses the control plane sees its hosts connect from): every tenant on that host egresses
#     through it, so one of them could hold its PER_ADDR and cut the others off. A fleet address
#     has its own bucket instead, PER_FLEET (512) per address, outside the /24 budget: one host's
#     tenant cannot use up its /24's share and cut off another fleet host, or a customer, there.
#     Each tenant is then held to its org's WebSocket cap at the listener (directListener.ts).
# direct-conncount-selftest.sh proves the count works on the running kernel before the listener
# starts: a kernel that no longer counts confirmed connections would otherwise disable every cap
# without a word.

DIRECT_RULES_TAG="pt-direct-limit"
# Where a root-run script may honor its test seams (PT_NFT_BIN and the like): only while this file
# exists and root owns it. /run is root's, so no other user can make it; a test makes it with sudo.
DIRECT_TEST_OVERRIDES_FLAG="/run/platinum-direct-test-overrides"
direct_test_overrides_allowed() {
  local f="$DIRECT_TEST_OVERRIDES_FLAG"
  [ -f "$f" ] && [ ! -L "$f" ] && [ "$(stat -c %u "$f" 2>/dev/null)" = 0 ]
}
DIRECT_RULES_LABEL=101

# The objects the rules use, one nft declaration per line (inside `table inet platinum_filter`).
direct_listener_objects() {
  local p='policy = { fin_wait : 5s, close_wait : 5s, last_ack : 5s, time_wait : 5s, close : 5s }'
  echo "set direct_addr4 { type ipv4_addr; size 65535; flags dynamic; }"
  echo "set direct_addr6 { type ipv6_addr; size 65535; flags dynamic; }"
  echo "set direct_src4 { type ipv4_addr; size 65535; flags dynamic; }"
  echo "set direct_src6 { type ipv6_addr; size 65535; flags dynamic; }"
  echo "set direct_fleet4 { type ipv4_addr; size 65535; }"
  echo "set direct_fleetconn4 { type ipv4_addr; size 65535; flags dynamic; }"
  echo "ct timeout direct_tcp4 { protocol tcp; l3proto ip; $p; }"
  echo "ct timeout direct_tcp6 { protocol tcp; l3proto ip6; $p; }"
}

# The rules, in order, one per line: direct_listener_rules PORT PER_ADDR PER_NET TOTAL [PER_FLEET]. Each carries
# the comment `pt-direct-limit <version>`, the version a hash of the rules themselves, so a host
# whose rules differ in any way (port, limits, shape) is rewritten.
direct_listener_rules() {
  local port=$1 addr=$2 net=$3 total=$4 fleet=${5:-512}
  local once="tcp dport $port ct state established ct direction original ct label != $DIRECT_RULES_LABEL"
  local body
  body=$(cat <<EOF
meta nfproto ipv4 tcp dport $port ct state new ct timeout set "direct_tcp4"
meta nfproto ipv6 tcp dport $port ct state new ct timeout set "direct_tcp6"
$once ip saddr @direct_fleet4 add @direct_fleetconn4 { ip saddr ct count over $fleet } counter reject with tcp reset
$once ip saddr != @direct_fleet4 add @direct_addr4 { ip saddr ct count over $addr } counter reject with tcp reset
$once add @direct_addr6 { ip6 saddr ct count over $addr } counter reject with tcp reset
$once ip saddr != @direct_fleet4 add @direct_src4 { ip saddr & 255.255.255.0 ct count over $net } counter reject with tcp reset
$once add @direct_src6 { ip6 saddr & ffff:ffff:ffff:ffff:: ct count over $net } counter reject with tcp reset
$once ct count over $total counter reject with tcp reset
$once ct label set $DIRECT_RULES_LABEL
EOF
)
  local v
  v=$( { direct_listener_objects; printf '%s\n' "$body"; } | sha256sum | cut -c1-8)
  while IFS= read -r line; do printf '%s comment "%s %s"\n' "$line" "$DIRECT_RULES_TAG" "$v"; done <<<"$body"
}
