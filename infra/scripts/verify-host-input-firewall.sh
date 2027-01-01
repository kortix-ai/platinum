#!/usr/bin/env bash
# verify-host-input-firewall.sh: the host's inbound firewall still keeps the
# internet (and every guest, whose traffic leaves NATed as this host's or a
# neighbour's address) off the host-agent's vsock-rpc proxy on :18048.
#
# Read-only. Exits 1, naming the problem, when the live inet platinum_filter
# input chain:
#   - is missing, or has neither a drop policy nor a `ct state new drop` / `drop`
#     rule, so every port with a listener is open;
#   - accepts :18048 without a source address (`ip saddr`/`ip6 saddr`), or jumps
#     to a chain that has an accept without one or does not end in a drop;
#   - has an unconditional `accept` before its drop.
#
# Why: these rules are written once, by host-install.sh / setup-vsock-rpc.sh,
# and nothing re-asserts them (the host-agent re-asserts only its own chains, and
# nftables.service is not enabled). On 2026-11-16 a Development host had lost
# them: input policy accept, no vsock_rpc chain, and :18048 answered the whole
# internet and a Worker in a cell on a neighbouring host. TLS and the bearer
# token still held, but the layer meant to keep everyone but the control plane
# off it was gone, and nothing noticed. A host roll runs this after the
# direct-tcp step, so a host that lost them fails its roll instead.
set -euo pipefail
NFT="${PT_NFT_BIN:-nft}"
PORT="${PT_VSOCK_RPC_PORT:-18048}"

fail() { echo "verify-host-input-firewall: FAIL: $*" >&2; exit 1; }

chain="$("$NFT" list chain inet platinum_filter input 2>/dev/null)" || fail "no inet platinum_filter input chain: inbound is not filtered"

# Rule lines only (no table/chain/type headers or braces).
rules() { grep -vE '^[[:space:]]*(table |chain |type |\}|$)' <<<"$1" | sed -E 's/^[[:space:]]+//; s/[[:space:]]+(counter( packets [0-9]+ bytes [0-9]+)?)([[:space:]]|$)/ /; s/^counter( packets [0-9]+ bytes [0-9]+)? //'; }
has_saddr() { grep -qE '(^| )ip6? saddr ' <<<"$1"; }
names_port() {  # the rule's dport (a number, a set or a range) covers $PORT
  local d
  d="$(grep -oE 'dport (\{[^}]*\}|[0-9]+(-[0-9]+)?)' <<<"$1" | head -1 | sed -E 's/^dport //; s/[{}]//g')" || true
  [ -n "$d" ] || return 1
  local item
  for item in ${d//,/ }; do
    if [[ "$item" =~ ^([0-9]+)-([0-9]+)$ ]]; then
      (( PORT >= BASH_REMATCH[1] && PORT <= BASH_REMATCH[2] )) && return 0
    elif [ "$item" = "$PORT" ]; then
      return 0
    fi
  done
  return 1
}

policy_drop=0
grep -qE 'policy drop;' <<<"$chain" && policy_drop=1

dropped=$policy_drop
while IFS= read -r r; do
  [ -n "$r" ] || continue
  if [[ "$r" =~ ^(ct\ state\ new\ )?drop$ ]] || [[ "$r" =~ ^ct\ state\ new\ (counter\ )?drop$ ]]; then
    dropped=1
    continue
  fi
  (( dropped )) && continue   # past the drop: no new connection reaches it
  if [ "$r" = "accept" ]; then
    fail "an unconditional accept before the drop opens every port"
  fi
  names_port "$r" || continue
  if [[ "$r" =~ jump\ ([A-Za-z0-9_]+) ]]; then
    sub="${BASH_REMATCH[1]}"
    body="$("$NFT" list chain inet platinum_filter "$sub" 2>/dev/null)" || fail ":$PORT jumps to $sub, which does not exist"
    last=""
    while IFS= read -r s; do
      [ -n "$s" ] || continue
      last="$s"
      if [[ "$s" == *accept* ]] && ! has_saddr "$s"; then
        fail ":$PORT jumps to $sub, which accepts without a source address: $s"
      fi
    done < <(rules "$body")
    [[ "$last" =~ (^| )drop$ ]] || fail ":$PORT jumps to $sub, which does not end in a drop (last rule: ${last:-none})"
  elif [[ "$r" == *accept* ]]; then
    has_saddr "$r" || fail ":$PORT is accepted from any source: $r"
  fi
done < <(rules "$chain")

(( dropped )) || fail "the input chain has no drop policy and no 'ct state new drop': every listening port is open"
echo "verify-host-input-firewall: ok (:$PORT limited to listed sources, new connections dropped)"
