#!/usr/bin/env bash
# CAP CONNECTIONS ON THIS HOST'S DIRECT LISTENER (apps/edge/src/directListener.ts).
#
# The rules and why they are shaped so are in direct-listener-rules.sh: short conntrack timeouts
# once a connection closes, counted once at handshake completion, at most PT_DIRECT_CONN_PER_ADDR
# (128) per address, PT_DIRECT_CONN_PER_NET (512) per /24 or /64 and PT_DIRECT_CONN_TOTAL (16384)
# in all. This puts them first in the running input chain and in /etc/nftables.conf so they survive
# a reboot. Idempotent: the rules carry a version, and a host whose rules differ in any way is
# rewritten. Refuses ports the listener never takes (SSH, :80, 8080). Not synproxy: it needs
# nf_conntrack_tcp_loose=0 host-wide, and the guests' NAT could then not pick up a flow after a
# conntrack flush.
#
#   ensure-direct-listener-firewall.sh                     # port from edge-proxy.env, else 443
#   PT_DIRECT_CONN_PER_ADDR=64 PT_DIRECT_CONN_PER_NET=256 ensure-direct-listener-firewall.sh
set -euo pipefail
# shellcheck source=direct-listener-rules.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/direct-listener-rules.sh"

NFT="${PT_NFT_BIN:-nft}"
EDGE_ENV="${PT_EDGE_ENV:-/etc/platinum/edge-proxy.env}"
CONF="${PT_NFTABLES_CONF:-/etc/nftables.conf}"
TAG="$DIRECT_RULES_TAG"

PORT="${EDGE_DIRECT_PORT:-}"
[ -n "$PORT" ] || PORT="$(sed -n 's/^EDGE_DIRECT_PORT=//p' "$EDGE_ENV" 2>/dev/null | tail -1 || true)"
PORT="${PORT:-443}"
PER_ADDR="${PT_DIRECT_CONN_PER_ADDR:-128}"
PER_NET="${PT_DIRECT_CONN_PER_NET:-512}"
TOTAL="${PT_DIRECT_CONN_TOTAL:-16384}"
num() { [[ "$1" =~ ^[0-9]{1,7}$ ]] && (( $1 >= 1 )); }
if ! [[ "$PORT" =~ ^[0-9]{1,5}$ ]] || (( PORT < 1 || PORT > 65535 )); then
  echo "ensure-direct-listener-firewall: EDGE_DIRECT_PORT must be a port, got '$PORT'" >&2; exit 2
fi
case "$PORT" in
  22|80|8080) echo "ensure-direct-listener-firewall: EDGE_DIRECT_PORT $PORT is refused (SSH, the edge's :80, the CP-facing 8080)" >&2; exit 2 ;;
esac
if ! num "$PER_ADDR" || ! num "$PER_NET" || ! num "$TOTAL" || (( PER_ADDR > PER_NET || PER_NET > TOTAL )); then
  echo "ensure-direct-listener-firewall: want 1 <= PT_DIRECT_CONN_PER_ADDR ($PER_ADDR) <= PT_DIRECT_CONN_PER_NET ($PER_NET) <= PT_DIRECT_CONN_TOTAL ($TOTAL)" >&2; exit 2
fi
RULES="$(direct_listener_rules "$PORT" "$PER_ADDR" "$PER_NET" "$TOTAL")"
VERSION="$(head -1 <<<"$RULES" | sed -n "s/.*comment \"$TAG \([0-9a-f]*\)\"$/\1/p")"
WANT=$(grep -c . <<<"$RULES")

if ! "$NFT" list chain inet platinum_filter input >/dev/null 2>&1; then
  echo "ensure-direct-listener-firewall: no inet platinum_filter input chain — inbound is not filtered here, nothing to cap"
  exit 0
fi

# Running ruleset: the objects (adding an identical one is a no-op), then the rules first in the
# chain (ahead of its established accept), replacing any of another version.
while IFS= read -r obj; do
  case "$obj" in
    "set "*) name=${obj#set }; name=${name%% *}; "$NFT" add set inet platinum_filter "$name" "${obj#set $name }" ;;
    "ct timeout "*) name=${obj#ct timeout }; name=${name%% *}; "$NFT" add ct timeout inet platinum_filter "$name" "${obj#ct timeout $name }" ;;
  esac
done < <(direct_listener_objects)
listing="$("$NFT" -a list chain inet platinum_filter input)"
ours="$(grep -F "comment \"$TAG" <<<"$listing" || true)"
if [ "$(grep -c . <<<"$ours")" = "$WANT" ] && [ "$(grep -cF "comment \"$TAG $VERSION\"" <<<"$ours")" = "$WANT" ]; then
  echo "ensure-direct-listener-firewall: input already caps tcp $PORT ($PER_ADDR per address, $PER_NET per /24 or /64, $TOTAL in all; $VERSION)"
else
  while read -r handle; do
    [ -n "$handle" ] && "$NFT" delete rule inet platinum_filter input handle "$handle"
  done < <(sed -n 's/.*# handle \([0-9]\+\).*/\1/p' <<<"$ours" | sort -rn)
  while IFS= read -r rule; do
    "$NFT" insert rule inet platinum_filter input "$rule"
  done < <(tac <<<"$RULES")
  echo "ensure-direct-listener-firewall: input now caps tcp $PORT ($PER_ADDR per address, $PER_NET per /24 or /64, $TOTAL in all; $VERSION)"
fi

# Boot-time ruleset: the objects before `chain input`, the rules first inside it.
if [ -f "$CONF" ] && grep -q 'chain input' "$CONF"; then
  grep -vF "comment \"$TAG" "$CONF" | grep -vE '^[[:space:]]*(set direct_(src|addr)[46] |ct timeout direct_tcp[46] )' > "$CONF.new"
  OBJS="$(direct_listener_objects | sed 's/^/    /')" INDENTED="$(sed 's/^/        /' <<<"$RULES")" awk '
    /chain input[[:space:]]*\{/ && !done { print ENVIRON["OBJS"]; print; inp = 1; next }
    inp && /type filter hook input/ { print; print ENVIRON["INDENTED"]; inp = 0; done = 1; next }
    { print }
  ' "$CONF.new" > "$CONF.next" && mv "$CONF.next" "$CONF" && rm -f "$CONF.new"
  echo "ensure-direct-listener-firewall: $CONF caps tcp $PORT at boot ($VERSION)"
fi
