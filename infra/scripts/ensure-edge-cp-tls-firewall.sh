#!/usr/bin/env bash
# OPEN THE EDGE'S CONTROL-PLANE TLS PORT TO THE CONTROL PLANE ONLY (apps/edge/src/cpTls.ts).
#
# With EDGE_CP_TLS_PORT in /etc/platinum/edge-proxy.env the host edge serves the control plane's
# preview leg over TLS on that port. The host's input chain drops new connections to it, so this
# admits it from the addresses the control plane reaches this host from:
#   - EDGE_TRUSTED_PEERS (edge-proxy.env): the lane's CP addresses as this host sees them, the list
#     :80's peer gate admits previews from (apps/edge/src/peerGate.ts); IPv4 addresses and CIDRs;
#   - the host-agent's vsock_rpc chain (setup-vsock-rpc.sh): the install-time CP address, the
#     region's other control-plane nodes (PT_CP_EXTRA_IPS) and its on-link private addresses, then drop.
# Tagged rules (comment carries a hash of port and peers), idempotent, live and in
# /etc/nftables.conf (before the base ruleset's drop) so they survive a reboot. A port the base
# ruleset accepts from anyone (22 80 443 3000 8080, the direct TCP range) is refused: there the
# boot copy would come after that accept. The control plane pins a published certificate only once
# it has completed a handshake on this port itself (apps/api/src/edgeTls.ts), so an address left
# out here keeps the host in clear, never cut off. A host roll runs this before restarting the edge
# (infra/deploy-hosts.sh).
#
#   ensure-edge-cp-tls-firewall.sh        # port from edge-proxy.env; unset or off: removes the rules
# Exits non-zero, changing nothing, when the port is set but refused or cannot be confined.
set -euo pipefail
cd /

NFT="${PT_NFT_BIN:-nft}"
EDGE_ENV="${PT_EDGE_ENV:-/etc/platinum/edge-proxy.env}"
HOST_ENV="${PT_HOST_ENV:-/etc/platinum/host.env}"
CONF="${PT_NFTABLES_CONF:-/etc/nftables.conf}"
TAG="pt-edge-cp-tls"

envval() { sed -n "s/^$1=//p" "$2" 2>/dev/null | tail -1 || true; }
unquote() { local v="${1//[[:space:]]/}"; v=${v#\"}; v=${v%\"}; v=${v#\'}; v=${v%\'}; printf '%s' "$v"; }

PORT="${EDGE_CP_TLS_PORT-}"
[ -n "${EDGE_CP_TLS_PORT+x}" ] || PORT="$(envval EDGE_CP_TLS_PORT "$EDGE_ENV")"
PORT="$(unquote "$PORT")"   # as systemd reads it
case "$PORT" in ''|0|off|OFF) PORT="" ;; esac
PEERS=()
if [ -n "$PORT" ]; then
  if ! [[ "$PORT" =~ ^[0-9]{1,5}$ ]] || (( 10#$PORT < 1 || 10#$PORT > 65535 )); then
    echo "ensure-edge-cp-tls-firewall: EDGE_CP_TLS_PORT must be a port, got '$PORT'" >&2; exit 2
  fi
  PORT=$((10#$PORT))
  case "$PORT" in 22|80|443|3000|8080|18048)
    echo "ensure-edge-cp-tls-firewall: EDGE_CP_TLS_PORT $PORT is refused (SSH, a port the base ruleset opens to everyone, or the host-agent's :18048)" >&2; exit 2 ;;
  esac
  RANGE="$(envval PT_TCP_PORT_RANGE "$HOST_ENV")"; RANGE="${RANGE:-20000-29999}"
  if [[ "$RANGE" =~ ^([0-9]+)-([0-9]+)$ ]] && (( PORT >= BASH_REMATCH[1] && PORT <= BASH_REMATCH[2] )); then
    echo "ensure-edge-cp-tls-firewall: EDGE_CP_TLS_PORT $PORT is inside the direct TCP range $RANGE, which is open to everyone" >&2; exit 2
  fi
  raw="${EDGE_TRUSTED_PEERS-}"
  [ -n "${EDGE_TRUSTED_PEERS+x}" ] || raw="$(envval EDGE_TRUSTED_PEERS "$EDGE_ENV")"
  raw="${raw#\"}"; raw="${raw%\"}"; raw="${raw#\'}"; raw="${raw%\'}"
  local_peers=()
  IFS=', ' read -ra local_peers <<< "$raw"
  for p in "${local_peers[@]}"; do
    [ -n "$p" ] || continue
    if [[ "$p" =~ ^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})(/([0-9]|[12][0-9]|3[0-2]))?$ ]] \
      && (( BASH_REMATCH[1] <= 255 && BASH_REMATCH[2] <= 255 && BASH_REMATCH[3] <= 255 && BASH_REMATCH[4] <= 255 )); then
      PEERS+=("$p")
    else
      echo "ensure-edge-cp-tls-firewall: EDGE_TRUSTED_PEERS entry '$p' is not an IPv4 address or CIDR: skipped (vsock_rpc still applies)"
    fi
  done
fi

if ! "$NFT" list chain inet platinum_filter input >/dev/null 2>&1; then
  if [ -n "$PORT" ]; then
    echo "ensure-edge-cp-tls-firewall: no inet platinum_filter input chain: cannot confine :$PORT to the control plane" >&2; exit 3
  fi
  echo "ensure-edge-cp-tls-firewall: no inet platinum_filter input chain, and no port to open"; exit 0
fi
if [ -n "$PORT" ] && ! "$NFT" list chain inet platinum_filter vsock_rpc >/dev/null 2>&1; then
  echo "ensure-edge-cp-tls-firewall: no vsock_rpc chain (the control plane's addresses): run infra/scripts/setup-vsock-rpc.sh first; :$PORT stays closed" >&2
  exit 3
fi

# The desired rules, in chain order: the trusted peers' accept, then everyone else to vsock_rpc.
HASH="$(printf '%s %s' "$PORT" "${PEERS[*]:-}" | sha256sum | cut -c1-12)"
COMMENT="$TAG h=$HASH"
RULES=()
if [ -n "$PORT" ]; then
  if [ ${#PEERS[@]} -gt 0 ]; then
    set_items="$(IFS=,; echo "${PEERS[*]}")"; set_items="${set_items//,/, }"
    RULES+=("iifname != \"lo\" ip saddr { $set_items } tcp dport $PORT accept comment \"$COMMENT\"")
  fi
  RULES+=("iifname != \"lo\" tcp dport $PORT jump vsock_rpc comment \"$COMMENT\"")
fi

# Running ruleset: keep exactly the current set, else replace every tagged rule.
listing="$("$NFT" -a list chain inet platinum_filter input)"
have_all="$(grep -cF "comment \"$TAG" <<<"$listing" || true)"
have_cur="$(grep -cF "comment \"$COMMENT\"" <<<"$listing" || true)"
if [ "$have_all" = "${#RULES[@]}" ] && [ "$have_cur" = "${#RULES[@]}" ]; then
  echo "ensure-edge-cp-tls-firewall: live rules already current (${#RULES[@]})"
else
  while read -r handle; do
    [ -n "$handle" ] && "$NFT" delete rule inet platinum_filter input handle "$handle"
  done < <(grep -F "comment \"$TAG" <<<"$listing" | sed -n 's/.*# handle \([0-9]\+\).*/\1/p')
  # Place after pt-direct-limit when present (keeping slots 1..9 intact), else insert at head.
  last_direct="$(grep -F 'comment "pt-direct-limit' <<<"$listing" | sed -n 's/.*# handle \([0-9]\+\).*/\1/p' | tail -1 || true)"
  for (( i=${#RULES[@]}-1; i>=0; i-- )); do
    if [ -n "$last_direct" ]; then
      "$NFT" add rule inet platinum_filter input position "$last_direct" "${RULES[$i]}"
    else
      "$NFT" insert rule inet platinum_filter input "${RULES[$i]}"
    fi
  done
  if [ -n "$PORT" ]; then echo "ensure-edge-cp-tls-firewall: :$PORT admitted from ${PEERS[*]:-} + vsock_rpc"
  else echo "ensure-edge-cp-tls-firewall: EDGE_CP_TLS_PORT unset: no rules"; fi
fi

# Boot-time ruleset: the same lines inside the base `chain input`, before its drop.
if [ -f "$CONF" ] && grep -q 'ct state new drop' "$CONF"; then
  block=""
  for r in "${RULES[@]}"; do block+="        $r"$'\n'; done
  awk -v block="$block" -v tag="comment \"$TAG" '
    index($0, tag) { next }
    /chain input/ { inp = 1 }
    inp && /ct state new drop/ && !done { printf "%s", block; done = 1 }
    { print }
    inp && /^[[:space:]]*}/ { inp = 0 }
  ' "$CONF" > "$CONF.pt-new"
  if cmp -s "$CONF" "$CONF.pt-new"; then rm -f "$CONF.pt-new"; else chmod 600 "$CONF.pt-new"; mv "$CONF.pt-new" "$CONF"; fi
  echo "ensure-edge-cp-tls-firewall: $CONF has ${#RULES[@]} rule(s) for the control-plane TLS port at boot"
fi
