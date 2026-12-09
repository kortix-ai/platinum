#!/usr/bin/env bash
# CAP CONNECTIONS ON THIS HOST'S DIRECT LISTENER (apps/edge/src/directListener.ts).
#
# The rules and why they are shaped so are in direct-listener-rules.sh: short conntrack timeouts
# once a connection closes, counted once at handshake completion, at most PT_DIRECT_CONN_PER_ADDR
# (128) per address (fleet hosts exempt), PT_DIRECT_CONN_PER_NET (512) per /24 or /64 and
# PT_DIRECT_CONN_TOTAL (16384) in all. This puts them first in the running input chain, in ONE nft
# transaction (objects, removal of any other version, the rules: the port is never uncapped in
# between, and never marked counted without being counted), and in /etc/nftables.conf so they
# survive a reboot; then it reads the live chain back and exits 1 unless it holds exactly this
# version's rules. platinum-edge-direct runs it before the listener starts (ExecStartPre), so a
# listener never serves on a chain without them.
#
# Idempotent; refuses ports the listener never takes (SSH, :80, 8080). Not synproxy: it needs
# nf_conntrack_tcp_loose=0 host-wide, and the guests' NAT could then not pick up a flow after a
# conntrack flush.
#
#   ensure-direct-listener-firewall.sh                     # port from edge-proxy.env, else 443
#   PT_DIRECT_CONN_PER_ADDR=64 PT_DIRECT_CONN_PER_NET=256 ensure-direct-listener-firewall.sh
#   ensure-direct-listener-firewall.sh --verify            # only the live-chain check
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=direct-listener-rules.sh
. "$HERE/direct-listener-rules.sh"

# The test's seams (a fake nft, other files) are honored as root only when a root-owned flag file
# says this is a test: as root this runs from systemd, and its environment is not a test's.
OVERRIDES=1
if [ "$(id -u)" = 0 ] && ! direct_test_overrides_allowed; then OVERRIDES=0; fi
ov() { if [ "$OVERRIDES" = 1 ]; then printf '%s' "${!1:-$2}"; else printf '%s' "$2"; fi; }
NFT="$(ov PT_NFT_BIN nft)"
EDGE_ENV="$(ov PT_EDGE_ENV /etc/platinum/edge-proxy.env)"
CONF="$(ov PT_NFTABLES_CONF /etc/nftables.conf)"
TAG="$DIRECT_RULES_TAG"
VERIFY_ONLY=0
[ "${1:-}" = "--verify" ] && VERIFY_ONLY=1

PORT="${EDGE_DIRECT_PORT:-}"
[ -n "$PORT" ] || PORT="$(sed -n 's/^EDGE_DIRECT_PORT=//p' "$EDGE_ENV" 2>/dev/null | tail -1 || true)"
PORT="${PORT:-443}"
PER_ADDR="${PT_DIRECT_CONN_PER_ADDR:-128}"
PER_FLEET="${PT_DIRECT_CONN_PER_FLEET:-512}"
PER_NET="${PT_DIRECT_CONN_PER_NET:-512}"
TOTAL="${PT_DIRECT_CONN_TOTAL:-16384}"
num() { [[ "$1" =~ ^[0-9]{1,7}$ ]] && (( $1 >= 1 )); }
if ! [[ "$PORT" =~ ^[0-9]{1,5}$ ]] || (( PORT < 1 || PORT > 65535 )); then
  echo "ensure-direct-listener-firewall: EDGE_DIRECT_PORT must be a port, got '$PORT'" >&2; exit 2
fi
case "$PORT" in
  22|80|8080) echo "ensure-direct-listener-firewall: EDGE_DIRECT_PORT $PORT is refused (SSH, the edge's :80, the CP-facing 8080)" >&2; exit 2 ;;
esac
if ! num "$PER_ADDR" || ! num "$PER_NET" || ! num "$TOTAL" || ! num "$PER_FLEET" || (( PER_ADDR > PER_NET || PER_NET > TOTAL || PER_FLEET > TOTAL )); then
  echo "ensure-direct-listener-firewall: want 1 <= PT_DIRECT_CONN_PER_ADDR ($PER_ADDR) <= PT_DIRECT_CONN_PER_NET ($PER_NET) <= PT_DIRECT_CONN_TOTAL ($TOTAL), PT_DIRECT_CONN_PER_FLEET ($PER_FLEET) <= the total" >&2; exit 2
fi
RULES="$(direct_listener_rules "$PORT" "$PER_ADDR" "$PER_NET" "$TOTAL" "$PER_FLEET")"
VERSION="$(head -1 <<<"$RULES" | sed -n "s/.*comment \"$TAG \([0-9a-f]*\)\"$/\1/p")"
WANT=$(grep -c . <<<"$RULES")

if ! "$NFT" list chain inet platinum_filter input >/dev/null 2>&1; then
  echo "ensure-direct-listener-firewall: no inet platinum_filter input chain — inbound is not filtered here, nothing to cap"
  [ "$VERIFY_ONLY" = 1 ] && exit 1
  exit 0
fi

# The live chain holds exactly this version's rules, first, in order.
live_ok() {
  local listing ours
  listing="$("$NFT" list chain inet platinum_filter input)"
  ours="$(grep -F "comment \"$TAG" <<<"$listing" || true)"
  [ "$(grep -c . <<<"$ours")" = "$WANT" ] && [ "$(grep -cF "comment \"$TAG $VERSION\"" <<<"$ours")" = "$WANT" ] || return 1
  # They come before anything else in the chain (the established accept included).
  local first
  first="$(grep -vE '^[[:space:]]*(table |chain |type |\}|$)' <<<"$listing" | head -"$WANT" | grep -cF "comment \"$TAG $VERSION\"" || true)"
  [ "$first" = "$WANT" ]
}

if [ "$VERIFY_ONLY" = 0 ]; then
  if live_ok; then
    echo "ensure-direct-listener-firewall: input already caps tcp $PORT ($PER_ADDR per address, $PER_NET per /24 or /64, $TOTAL in all; $VERSION)"
  else
    # One transaction: the objects, every rule of another version out, this version's in (inserted
    # bottom-up so they read top-down first in the chain). nft applies all of it or none of it.
    # Built whole first, checked complete, then piped once on stdin (never through a file: a file
    # at a predictable path under a world-writable directory could be put there first by someone
    # else, and nft would apply it as root). A generator that dies half-way leaves nothing to pipe,
    # so nft never commits a partial transaction.
    handles="$("$NFT" -a list chain inet platinum_filter input | grep -F "comment \"$TAG" | sed -n 's/.*# handle \([0-9]\+\).*/\1/p' | sort -rn || true)"
    objs="$(direct_listener_objects)" || { echo "ensure-direct-listener-firewall: the objects could not be generated; nothing applied" >&2; exit 1; }
    inserts="$(tac <<<"$RULES")" || { echo "ensure-direct-listener-firewall: the rules could not be ordered; nothing applied" >&2; exit 1; }
    tx=""
    while IFS= read -r obj; do
      tx+="$(sed -E 's/^(set|ct timeout) ([a-z0-9_]+) /add \1 inet platinum_filter \2 /' <<<"$obj")"$'\n'
    done <<<"$objs"
    for h in $handles; do tx+="delete rule inet platinum_filter input handle $h"$'\n'; done
    while IFS= read -r rule; do [ -n "$rule" ] && tx+="insert rule inet platinum_filter input $rule"$'\n'; done <<<"$inserts"
    if [ "$(grep -c '^add ' <<<"$tx")" != "$(grep -c . <<<"$objs")" ] || [ "$(grep -c '^insert rule ' <<<"$tx")" != "$WANT" ]; then
      echo "ensure-direct-listener-firewall: the transaction is incomplete; nothing applied" >&2; exit 1
    fi
    if ! printf '%s' "$tx" | "$NFT" -f -; then
      echo "ensure-direct-listener-firewall: the transaction was refused; the chain is as it was" >&2; exit 1
    fi
    echo "ensure-direct-listener-firewall: input now caps tcp $PORT ($PER_ADDR per address, $PER_NET per /24 or /64, $TOTAL in all; $VERSION)"
  fi

  # Boot-time ruleset: the objects before `chain input`, the rules first inside it.
  if [ -f "$CONF" ] && grep -q 'chain input' "$CONF"; then
    grep -vF "comment \"$TAG" "$CONF" | grep -vE '^[[:space:]]*(set direct_(src|addr|fleet|fleetconn)[46] |ct timeout direct_tcp[46] )' > "$CONF.new"
    OBJS="$(direct_listener_objects | sed 's/^/    /')" INDENTED="$(sed 's/^/        /' <<<"$RULES")" awk '
      /chain input[[:space:]]*\{/ && !done { print ENVIRON["OBJS"]; print; inp = 1; next }
      inp && /type filter hook input/ { print; print ENVIRON["INDENTED"]; inp = 0; done = 1; next }
      { print }
    ' "$CONF.new" > "$CONF.next" && mv "$CONF.next" "$CONF" && rm -f "$CONF.new"
    echo "ensure-direct-listener-firewall: $CONF caps tcp $PORT at boot ($VERSION)"
  fi
fi

if ! live_ok; then
  echo "ensure-direct-listener-firewall: FAILED: the live input chain does not hold this version's caps ($VERSION) first; the direct listener must not serve" >&2
  exit 1
fi
echo "ensure-direct-listener-firewall: verified: the live chain holds the caps ($VERSION) first"
