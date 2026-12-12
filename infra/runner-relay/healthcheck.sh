#!/usr/bin/env bash
# Health check and failover for the host side of the Azure Storage relay.
# Run by azure-relay-health.timer every 10 s.
#
# Healthy = the tunnel link is up, the relay answers ping over it, and the
# relay's splice proxy accepts a TCP connection. After AZR_DOWN_AFTER failed
# checks in a row the ip rule is removed (Azure traffic goes direct); after
# AZR_UP_AFTER good checks in a row it is restored. Also re-creates our nft
# table if something flushed it (e.g. an nftables.service reload of a
# "flush ruleset" snapshot), and re-adds the VM subnet routes to the relay
# routing table every run (the kernel drops them when a bridge goes down).
#
# VM safety gate: while the rule is present, every run asks the kernel to
# route a marked packet from a VM address on each VM bridge to a relayed
# address (vm_path_check in lib.sh, the same lookup an arriving VM packet
# gets, reverse-path check included). If that would not leave through the
# tunnel, the rule is removed at once, without waiting for AZR_DOWN_AFTER.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=infra/runner-relay/lib.sh
. "$here/lib.sh"
load_conf "$AZR_ETC/host.conf"
: "${AZR_DOWN_AFTER:=2}"
: "${AZR_UP_AFTER:=2}"

need_root
mkdir -p "$AZR_RUN"

rule_present() { ip -4 rule show | grep -q "^$AZR_RULE_PRIO:.*lookup $AZR_TABLE"; }
count() { cat "$AZR_RUN/$1" 2>/dev/null || echo 0; }

probe() {
  ip link show "$AZR_IFACE" up 2>/dev/null | grep -q UP || return 1
  ping -n -q -c 2 -i 0.3 -W 1 -I "$AZR_IFACE" "$AZR_TUN_RELAY" >/dev/null 2>&1 || return 1
  timeout 3 bash -c "exec 3<>/dev/tcp/$AZR_TUN_RELAY/$AZR_PROXY_PORT" 2>/dev/null || return 1
}

# Self-heal pieces that other tools may remove.
if ip link show "$AZR_IFACE" >/dev/null 2>&1; then
  nft_table_exists || { warn "nft table inet $AZR_NFT_TABLE missing; reloading"; "$here/host-setup.sh" reload-nft; }
  vm_routes_ok=1
  ensure_vm_routes || vm_routes_ok=0
  ip -4 route show table "$AZR_TABLE" | grep -q '^default' \
    || ip route replace default dev "$AZR_IFACE" table "$AZR_TABLE"
fi

drop_rule() { while rule_present; do ip -4 rule del priority "$AZR_RULE_PRIO" || break; done; }

# Rule present but VM packets would not make it into the tunnel: go direct now.
vm_gate() {
  rule_present || return 0
  local out
  if [ "${vm_routes_ok:-1}" = 1 ] && out="$(vm_path_check)"; then return 0; fi
  drop_rule
  log "VM return path check failed, rule removed, Azure Storage traffic goes direct: $(printf '%s' "${out:-VM routes missing}" | grep -m1 FAIL || echo "${out:-VM routes missing}")"
  return 1
}

if probe; then
  echo 0 >"$AZR_RUN/fails"; echo $(( $(count oks) + 1 )) >"$AZR_RUN/oks"
  if ! rule_present && [ "$(count oks)" -ge "$AZR_UP_AFTER" ]; then
    ip -4 rule add fwmark "$AZR_MARK/$AZR_MARK_MASK" lookup "$AZR_TABLE" priority "$AZR_RULE_PRIO"
    vm_gate || exit 1
    log "relay healthy: Azure Storage traffic now goes through $AZR_IFACE"
  else
    vm_gate || exit 1
  fi
else
  echo 0 >"$AZR_RUN/oks"; echo $(( $(count fails) + 1 )) >"$AZR_RUN/fails"
  if rule_present && [ "$(count fails)" -ge "$AZR_DOWN_AFTER" ]; then
    drop_rule
    log "relay unreachable: rule removed, Azure Storage traffic goes direct"
  fi
  exit 1
fi
