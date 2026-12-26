#!/usr/bin/env bash
# OPEN THE DIRECT TCP RANGE ON THIS HOST (apps/edge/src/directTcp.ts).
#
# A `direct: true` tcp exposure is accepted by the edge on the host that runs
# the sandbox, on its public port from PT_TCP_PORT_RANGE. The host's input chain
# (infra/01-bootstrap.sh) accepts new connections only on 22/80/443/3000/8080 and
# drops the rest, so the range is opened here: one rule, tagged, idempotent, in
# the running ruleset and in /etc/nftables.conf so it survives a reboot. Only the
# edge listens in this range, and only on ports the control plane allocated.
#
#   ensure-direct-tcp-firewall.sh            # range from host.env, else 20000-29999
#   PT_TCP_PORT_RANGE=30000-30999 ensure-direct-tcp-firewall.sh
set -euo pipefail

NFT="${PT_NFT_BIN:-nft}"
HOST_ENV="${PT_HOST_ENV:-/etc/platinum/host.env}"
CONF="${PT_NFTABLES_CONF:-/etc/nftables.conf}"
TAG="pt-direct-tcp"

RANGE="${PT_TCP_PORT_RANGE:-}"
[ -n "$RANGE" ] || RANGE="$(sed -n 's/^PT_TCP_PORT_RANGE=//p' "$HOST_ENV" 2>/dev/null | tail -1 || true)"
RANGE="${RANGE:-20000-29999}"
if ! [[ "$RANGE" =~ ^([0-9]{4,5})-([0-9]{4,5})$ ]] || (( BASH_REMATCH[1] < 1024 || BASH_REMATCH[2] > 65535 || BASH_REMATCH[1] > BASH_REMATCH[2] )); then
  echo "ensure-direct-tcp-firewall: PT_TCP_PORT_RANGE must be <min>-<max> within 1024-65535, got '$RANGE'" >&2
  exit 2
fi
if (( BASH_REMATCH[1] <= 18048 && BASH_REMATCH[2] >= 18048 )); then
  echo "ensure-direct-tcp-firewall: PT_TCP_PORT_RANGE '$RANGE' must not include vsock-rpc port 18048" >&2
  exit 2
fi
RULE="tcp dport $RANGE accept comment \"$TAG\""

if ! "$NFT" list chain inet platinum_filter input >/dev/null 2>&1; then
  echo "ensure-direct-tcp-firewall: no inet platinum_filter input chain — inbound is not filtered here, nothing to open"
  exit 0
fi

# Running ruleset: keep an exact rule, replace a stale one (a changed range).
listing="$("$NFT" -a list chain inet platinum_filter input)"
if grep -F "comment \"$TAG\"" <<<"$listing" | grep -Fq "tcp dport $RANGE accept"; then
  echo "ensure-direct-tcp-firewall: input already accepts tcp $RANGE"
else
  while read -r handle; do
    [ -n "$handle" ] && "$NFT" delete rule inet platinum_filter input handle "$handle"
  done < <(grep -F "comment \"$TAG\"" <<<"$listing" | sed -n 's/.*# handle \([0-9]\+\).*/\1/p')
  # Place after pt-direct-limit when present (keeping slots 1..9 intact), else insert at head.
  last_direct="$(grep -F 'comment "pt-direct-limit' <<<"$listing" | sed -n 's/.*# handle \([0-9]\+\).*/\1/p' | tail -1 || true)"
  if [ -n "$last_direct" ]; then
    "$NFT" add rule inet platinum_filter input position "$last_direct" tcp dport "$RANGE" accept comment "\"$TAG\""
  else
    "$NFT" insert rule inet platinum_filter input tcp dport "$RANGE" accept comment "\"$TAG\""
  fi
  echo "ensure-direct-tcp-firewall: input now accepts tcp $RANGE"
fi

# Boot-time ruleset: the same line inside `chain input`, before its drop.
if [ -f "$CONF" ] && grep -q 'chain input' "$CONF"; then
  if grep -Fq "comment \"$TAG\"" "$CONF"; then
    sed -i -E "s|tcp dport [0-9]+-[0-9]+ accept comment \"$TAG\"|$RULE|" "$CONF"
  else
    awk -v rule="        $RULE" '
      /chain input/ { inp = 1 }
      inp && /ct state new drop/ && !done { print rule; done = 1 }
      { print }
      inp && /^[[:space:]]*}/ { inp = 0 }
    ' "$CONF" > "$CONF.new" && mv "$CONF.new" "$CONF"
  fi
  echo "ensure-direct-tcp-firewall: $CONF accepts tcp $RANGE at boot"
fi
