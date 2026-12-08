#!/usr/bin/env bash
# CAP CONNECTIONS ON THIS HOST'S DIRECT LISTENER (apps/edge/src/directListener.ts).
#
# The direct listener answers anyone on EDGE_DIRECT_PORT (443): a request is judged only once its
# TLS handshake and headers are in, so a network holding thousands of open connections would hold
# the listener. Four tagged rules, first in the input chain, reset a connection to that port from a
# /24 or a /64 that already holds PT_DIRECT_CONN_PER_NET (512), or once PT_DIRECT_CONN_TOTAL (16384)
# are open in all; in the running ruleset and in /etc/nftables.conf so it survives a reboot.
#
# Counted once per connection, at the client's ACK that completes the TCP handshake (ct label 101
# marks it counted): a spoofed SYN never completes, so it counts for nothing. Counting at the SYN
# (the first version) let ~70 spoofed SYN/s, each held ~60 s by conntrack, fill the total, and 128
# from one spoofed address lock out a customer's NAT. Per /24 and /64, not per address: one IPv6
# client has a whole /64. synproxy would do the same but needs nf_conntrack_tcp_loose=0 for the
# whole host, whose guests' NAT then could not pick up a flow after a conntrack flush.
#
# Idempotent; a changed port or limit replaces the rules. Refuses ports the listener never takes
# (SSH, :80, 8080). infra/scripts/nftables-base.nft carries the same for a new host.
#
#   ensure-direct-listener-firewall.sh                     # port from edge-proxy.env, else 443
#   PT_DIRECT_CONN_PER_NET=256 PT_DIRECT_CONN_TOTAL=8192 ensure-direct-listener-firewall.sh
set -euo pipefail

NFT="${PT_NFT_BIN:-nft}"
EDGE_ENV="${PT_EDGE_ENV:-/etc/platinum/edge-proxy.env}"
CONF="${PT_NFTABLES_CONF:-/etc/nftables.conf}"
TAG="pt-direct-limit"
LABEL=101

PORT="${EDGE_DIRECT_PORT:-}"
[ -n "$PORT" ] || PORT="$(sed -n 's/^EDGE_DIRECT_PORT=//p' "$EDGE_ENV" 2>/dev/null | tail -1 || true)"
PORT="${PORT:-443}"
PER_NET="${PT_DIRECT_CONN_PER_NET:-512}"
TOTAL="${PT_DIRECT_CONN_TOTAL:-16384}"
if ! [[ "$PORT" =~ ^[0-9]{1,5}$ ]] || (( PORT < 1 || PORT > 65535 )); then
  echo "ensure-direct-listener-firewall: EDGE_DIRECT_PORT must be a port, got '$PORT'" >&2; exit 2
fi
case "$PORT" in
  22|80|8080) echo "ensure-direct-listener-firewall: EDGE_DIRECT_PORT $PORT is refused (SSH, the edge's :80, the CP-facing 8080)" >&2; exit 2 ;;
esac
if ! [[ "$PER_NET" =~ ^[0-9]{1,6}$ ]] || (( PER_NET < 1 )); then
  echo "ensure-direct-listener-firewall: PT_DIRECT_CONN_PER_NET must be a positive number, got '$PER_NET'" >&2; exit 2
fi
if ! [[ "$TOTAL" =~ ^[0-9]{1,7}$ ]] || (( TOTAL < PER_NET )); then
  echo "ensure-direct-listener-firewall: PT_DIRECT_CONN_TOTAL must be a number at least PT_DIRECT_CONN_PER_NET, got '$TOTAL'" >&2; exit 2
fi
ONCE="tcp dport $PORT ct state established ct direction original ct label != $LABEL"
R4="$ONCE add @direct_src4 { ip saddr & 255.255.255.0 ct count over $PER_NET } counter reject with tcp reset comment \"$TAG\""
R6="$ONCE add @direct_src6 { ip6 saddr & ffff:ffff:ffff:ffff:: ct count over $PER_NET } counter reject with tcp reset comment \"$TAG\""
RT="$ONCE ct count over $TOTAL counter reject with tcp reset comment \"$TAG\""
RL="$ONCE ct label set $LABEL comment \"$TAG\""

if ! "$NFT" list chain inet platinum_filter input >/dev/null 2>&1; then
  echo "ensure-direct-listener-firewall: no inet platinum_filter input chain — inbound is not filtered here, nothing to cap"
  exit 0
fi

# Running ruleset: the two sets (adding an existing one with the same spec is a no-op), then the four
# rules first in the chain (ahead of its established accept), replacing any older ones.
"$NFT" add set inet platinum_filter direct_src4 '{ type ipv4_addr; size 65535; flags dynamic; }'
"$NFT" add set inet platinum_filter direct_src6 '{ type ipv6_addr; size 65535; flags dynamic; }'
listing="$("$NFT" -a list chain inet platinum_filter input)"
ours="$(grep -F "comment \"$TAG\"" <<<"$listing" || true)"
if [ "$(grep -c . <<<"$ours")" = 4 ] \
   && grep -Fq "add @direct_src4 { ip saddr & 255.255.255.0 ct count over $PER_NET }" <<<"$ours" \
   && grep -Fq "add @direct_src6 { ip6 saddr & ffff:ffff:ffff:ffff:: ct count over $PER_NET }" <<<"$ours" \
   && grep -Fq "ct count over $TOTAL " <<<"$ours" \
   && [ "$(grep -cF "tcp dport $PORT ct state established" <<<"$ours")" = 4 ]; then
  echo "ensure-direct-listener-firewall: input already caps tcp $PORT at $PER_NET per /24 or /64, $TOTAL in all"
else
  while read -r handle; do
    [ -n "$handle" ] && "$NFT" delete rule inet platinum_filter input handle "$handle"
  done < <(sed -n 's/.*# handle \([0-9]\+\).*/\1/p' <<<"$ours" | sort -rn)
  "$NFT" insert rule inet platinum_filter input "$RL"
  "$NFT" insert rule inet platinum_filter input "$RT"
  "$NFT" insert rule inet platinum_filter input "$R6"
  "$NFT" insert rule inet platinum_filter input "$R4"
  echo "ensure-direct-listener-firewall: input now caps tcp $PORT at $PER_NET per /24 or /64, $TOTAL in all"
fi

# Boot-time ruleset: the sets before `chain input`, the rules first inside it.
if [ -f "$CONF" ] && grep -q 'chain input' "$CONF"; then
  grep -vF "comment \"$TAG\"" "$CONF" | grep -vE '^[[:space:]]*set direct_src[46] ' > "$CONF.new"
  awk -v r4="        $R4" -v r6="        $R6" -v rt="        $RT" -v rl="        $RL" '
    /chain input[[:space:]]*\{/ && !done {
      print "    set direct_src4 { type ipv4_addr; size 65535; flags dynamic; }"
      print "    set direct_src6 { type ipv6_addr; size 65535; flags dynamic; }"
      print; inp = 1; next
    }
    inp && /type filter hook input/ { print; print r4; print r6; print rt; print rl; inp = 0; done = 1; next }
    { print }
  ' "$CONF.new" > "$CONF.next" && mv "$CONF.next" "$CONF" && rm -f "$CONF.new"
  echo "ensure-direct-listener-firewall: $CONF caps tcp $PORT at $PER_NET per /24 or /64, $TOTAL in all, at boot"
fi
