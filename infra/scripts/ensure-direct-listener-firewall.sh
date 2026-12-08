#!/usr/bin/env bash
# CAP CONNECTIONS PER SOURCE ON THIS HOST'S DIRECT LISTENER (apps/edge/src/directListener.ts).
#
# The direct listener answers anyone on EDGE_DIRECT_PORT (443): a request is judged only once its
# TLS handshake and headers are in, so one address holding thousands of open connections would
# hold the listener. Two tagged rules, ahead of the input chain's accepts, reset a new connection
# from an address that already holds PT_DIRECT_CONN_PER_SOURCE (128) to that port: in the running
# ruleset and in /etc/nftables.conf so it survives a reboot. Idempotent; a changed port or limit
# replaces the rules. infra/scripts/nftables-base.nft carries the same for a new host.
#
#   ensure-direct-listener-firewall.sh                     # port from edge-proxy.env, else 443
#   PT_DIRECT_CONN_PER_SOURCE=64 ensure-direct-listener-firewall.sh
set -euo pipefail

NFT="${PT_NFT_BIN:-nft}"
EDGE_ENV="${PT_EDGE_ENV:-/etc/platinum/edge-proxy.env}"
CONF="${PT_NFTABLES_CONF:-/etc/nftables.conf}"
TAG="pt-direct-limit"

PORT="${EDGE_DIRECT_PORT:-}"
[ -n "$PORT" ] || PORT="$(sed -n 's/^EDGE_DIRECT_PORT=//p' "$EDGE_ENV" 2>/dev/null | tail -1 || true)"
PORT="${PORT:-443}"
LIMIT="${PT_DIRECT_CONN_PER_SOURCE:-128}"
if ! [[ "$PORT" =~ ^[0-9]{1,5}$ ]] || (( PORT < 1 || PORT > 65535 )); then
  echo "ensure-direct-listener-firewall: EDGE_DIRECT_PORT must be a port, got '$PORT'" >&2; exit 2
fi
if ! [[ "$LIMIT" =~ ^[0-9]{1,6}$ ]] || (( LIMIT < 1 )); then
  echo "ensure-direct-listener-firewall: PT_DIRECT_CONN_PER_SOURCE must be a positive number, got '$LIMIT'" >&2; exit 2
fi
R4="tcp dport $PORT ct state new add @direct_src4 { ip saddr ct count over $LIMIT } counter reject with tcp reset comment \"$TAG\""
R6="tcp dport $PORT ct state new add @direct_src6 { ip6 saddr ct count over $LIMIT } counter reject with tcp reset comment \"$TAG\""

if ! "$NFT" list chain inet platinum_filter input >/dev/null 2>&1; then
  echo "ensure-direct-listener-firewall: no inet platinum_filter input chain — inbound is not filtered here, nothing to cap"
  exit 0
fi

# Running ruleset: the two sets (adding an existing one with the same spec is a no-op), then the two
# rules first in the chain, replacing any older pair.
"$NFT" add set inet platinum_filter direct_src4 '{ type ipv4_addr; size 65535; flags dynamic; }'
"$NFT" add set inet platinum_filter direct_src6 '{ type ipv6_addr; size 65535; flags dynamic; }'
listing="$("$NFT" -a list chain inet platinum_filter input)"
if grep -F "comment \"$TAG\"" <<<"$listing" | grep -Fq "tcp dport $PORT ct state new add @direct_src4 { ip saddr ct count over $LIMIT }" \
   && grep -F "comment \"$TAG\"" <<<"$listing" | grep -Fq "add @direct_src6 { ip6 saddr ct count over $LIMIT }" \
   && [ "$(grep -cF "comment \"$TAG\"" <<<"$listing")" = 2 ]; then
  echo "ensure-direct-listener-firewall: input already caps tcp $PORT at $LIMIT per source"
else
  while read -r handle; do
    [ -n "$handle" ] && "$NFT" delete rule inet platinum_filter input handle "$handle"
  done < <(grep -F "comment \"$TAG\"" <<<"$listing" | sed -n 's/.*# handle \([0-9]\+\).*/\1/p' | sort -rn)
  "$NFT" insert rule inet platinum_filter input "$R6"
  "$NFT" insert rule inet platinum_filter input "$R4"
  echo "ensure-direct-listener-firewall: input now caps tcp $PORT at $LIMIT per source"
fi

# Boot-time ruleset: the sets before `chain input`, the rules first inside it.
if [ -f "$CONF" ] && grep -q 'chain input' "$CONF"; then
  grep -vF "comment \"$TAG\"" "$CONF" | grep -vE '^[[:space:]]*set direct_src[46] ' > "$CONF.new"
  awk -v r4="        $R4" -v r6="        $R6" '
    /chain input[[:space:]]*\{/ && !done {
      print "    set direct_src4 { type ipv4_addr; size 65535; flags dynamic; }"
      print "    set direct_src6 { type ipv6_addr; size 65535; flags dynamic; }"
      print; inp = 1; next
    }
    inp && /type filter hook input/ { print; print r4; print r6; inp = 0; done = 1; next }
    { print }
  ' "$CONF.new" > "$CONF.next" && mv "$CONF.next" "$CONF" && rm -f "$CONF.new"
  echo "ensure-direct-listener-firewall: $CONF caps tcp $PORT at $LIMIT per source at boot"
fi
