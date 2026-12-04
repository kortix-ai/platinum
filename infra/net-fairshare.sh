#!/usr/bin/env bash
# net-fairshare.sh: manual test tool for fair guest network sharing, the same
# host qdiscs the host-agent installs when PT_NET_FAIR_LINK_MBPS is set
# (hosts/host-agent/cmd/host-agent/vm_fairshare.go). Run as root on a host.
#
#   net-fairshare.sh setup LINK_MBPS [GUEST_PCT=85] [FLOOR_MBPS=50] [TX_MBPS]
#       HTB on pt-br0 (guest RX, handle 2:) and on the IFB pt-fair-tx (guest
#       TX, handle 1:). Guests together get GUEST_PCT % of LINK_MBPS each way.
#       TX_MBPS defaults to PT_VM_NET_MBPS from /etc/platinum/host.env and is
#       clamped to it: a guest's TX ceiling never rises.
#   net-fairshare.sh attach TAP [GUEST_MAC]   shape one guest; the MAC defaults
#       to the guest MAC the bridge learned on TAP. Refused when the floors of
#       every shaped guest plus the default class would exceed the guest budget
#       (the host-agent lowers the floors instead). A failed attach removes the
#       classes and filter it added.
#   net-fairshare.sh attach-all               every pt-tap* on pt-br0
#   net-fairshare.sh status                   classes with rates and counters
#   net-fairshare.sh teardown                 remove everything this installed;
#       refuses while a live TAP is still shaped unless FORCE=1 (see below),
#       and always when it cannot list the links or read one's filters
#
# Only guest traffic enters these qdiscs: the uplink, tailscale0, SSH and
# loopback are never touched, so the host keeps (100 - GUEST_PCT) % of the
# link however busy the guests are.
#
# With the stock host-agent (sharing off) CH still caps each NIC at
# PT_VM_NET_MBPS in both directions, so a guest cannot burst above that here;
# this shows the sharing and the host headroom, the agent flag shows the burst.
# Guest RX is shaped on the bridge, after it has crossed the uplink: it shares
# what arrives between guests but cannot keep a sender from filling the
# uplink's receive side.
# PT_FAIR_BRIDGE / PT_FAIR_IFB / PT_FAIR_CONF / PT_FAIR_TAP_PREFIX / PT_FAIR_SYSNET point it elsewhere.
set -euo pipefail

# Overridable to try the recipe on a test bridge (e.g. inside a netns).
BR=${PT_FAIR_BRIDGE:-pt-br0}
IFB=${PT_FAIR_IFB:-pt-fair-tx}
CONF=${PT_FAIR_CONF:-/run/pt-net-fairshare.env}
SYSNET=${PT_FAIR_SYSNET:-/sys/class/net}
Q=60000

die() { echo "net-fairshare: $*" >&2; exit 1; }
[ "$(id -u)" = 0 ] || die "run as root"

class_id() { # guest MAC 02:42:00:00:HI:LO -> HI<<8|LO, in hex
  local m=${1,,}
  [[ $m =~ ^02:42:00:00:([0-9a-f]{2}):([0-9a-f]{2})$ ]] || die "MAC $1 is not a guest MAC (02:42:00:00:..:..)"
  printf '%x' $(( 0x${BASH_REMATCH[1]} << 8 | 0x${BASH_REMATCH[2]} ))
}

guest_mac() { # the non-permanent MAC the bridge learned on a TAP
  bridge fdb show br "$BR" brport "$1" 2>/dev/null | awk '!/permanent/ && $1 ~ /^02:42:00:00:/ {print $1; exit}'
}

cmd_setup() {
  local link=${1:?LINK_MBPS} pct=${2:-85} floor=${3:-50} tx=${4:-} old
  old=$(sed -n 's/^PT_VM_NET_MBPS=//p' /etc/platinum/host.env 2>/dev/null | tail -1)
  local guest=$(( link * pct / 100 ))
  [ -n "$tx" ] || tx=${old:-$guest}
  [ -n "$old" ] && [ "$old" -gt 0 ] && [ "$tx" -gt "$old" ] && tx=$old
  [ "$tx" -gt "$guest" ] && tx=$guest
  [ "$floor" -gt "$tx" ] && floor=$tx
  grep -qE '^PT_VM_NET_(RX|TX)_MBPS=.' /etc/platinum/host.env 2>/dev/null &&
    die "PT_VM_NET_RX_MBPS/PT_VM_NET_TX_MBPS is set: the split cap owns the TAP ingress filter; unset it first"
  ip link show "$BR" >/dev/null 2>&1 || die "$BR missing"
  ip link show "$IFB" >/dev/null 2>&1 || ip link add "$IFB" type ifb
  ip link set "$IFB" up
  tc -batch - <<EOF
qdisc replace dev $IFB root handle 1: htb default 2 direct_qlen 1000
class replace dev $IFB parent 1: classid 1:1 htb $(rates $guest $guest)
class replace dev $IFB parent 1:1 classid 1:2 htb $(rates $floor $floor)
qdisc replace dev $IFB parent 1:2 fq_codel
qdisc replace dev $BR root handle 2: htb default 2 direct_qlen 1000
class replace dev $BR parent 2: classid 2:1 htb $(rates $guest $guest)
class replace dev $BR parent 2:1 classid 2:2 htb $(rates $floor $guest)
qdisc replace dev $BR parent 2:2 fq_codel
EOF
  printf 'GUEST=%s\nFLOOR=%s\nTX=%s\n' "$guest" "$floor" "$tx" > "$CONF"
  echo "guests ${guest} Mb/s together each way, floor ${floor}, TX ceiling ${tx} per guest"
}

cmd_attach() {
  local tap=${1:?TAP} mac=${2:-} id
  [ -f "$CONF" ] || die "run setup first"
  # shellcheck disable=SC1090
  . "$CONF"
  [ -n "$mac" ] || mac=$(guest_mac "$tap")
  [ -n "$mac" ] || die "no guest MAC learned on $tap; pass it"
  id=$(class_id "$mac")
  # Admission: every guest's floor plus the default class's within the budget.
  local had n
  had=$(tc class show dev "$IFB" classid "1:$id" 2>/dev/null)
  n=$(tc class show dev "$IFB" | grep -c ' parent 1:1 ') || true # guests + the default class
  [ -n "$had" ] || n=$((n + 1))
  [ $((n * FLOOR)) -le "$GUEST" ] || die "attach $tap refused: $n floors of ${FLOOR} Mb/s exceed the ${GUEST} Mb/s guest budget"
  if ! tc -batch - <<EOF
class replace dev $IFB parent 1:1 classid 1:$id htb $(rates $FLOOR $TX)
qdisc replace dev $IFB parent 1:$id fq_codel
class replace dev $BR parent 2:1 classid 2:$id htb $(rates $FLOOR $GUEST)
qdisc replace dev $BR parent 2:$id fq_codel
filter replace dev $BR parent 2: protocol all pref 10 handle 0x$id flower dst_mac ${mac,,} classid 2:$id
qdisc replace dev $tap clsact
filter replace dev $tap ingress pref 1 handle 1 matchall action skbedit priority 1:$id pipe action mirred egress redirect dev $IFB
EOF
  then
    # Undo what applied, unless the class was there before (another TAP's).
    [ -n "$had" ] || tc -force -batch - <<EOF || true
filter del dev $BR parent 2: protocol all pref 10 handle 0x$id flower
class del dev $BR classid 2:$id
class del dev $IFB classid 1:$id
EOF
    die "attach $tap failed; its classes and filter were removed"
  fi
  echo "$tap ($mac) -> class $id"
}

rates() { # rates RATE CEIL -> htb args; bursts are 5 ms of the rate, at least 64 KiB
  local r=$1 c=$2 br bc
  br=$(( r * 1000000 / 8 / 200 )); [ $br -gt 65536 ] || br=65536
  bc=$(( c * 1000000 / 8 / 200 )); [ $bc -gt 65536 ] || bc=65536
  echo "rate ${r}mbit ceil ${c}mbit burst $br cburst $bc quantum $Q"
}

# Every guest TAP: pt-tap- (boots, resumes), pt-clo- (clone restores), pt-fork-
# (forks). teardown must see them all, or it deletes the IFB under a guest that
# still redirects into it and black-holes that guest's TX.
taps() { ls "$SYSNET" | grep -E "^${PT_FAIR_TAP_PREFIX:-pt-(tap|clo|fork)-}" || true; }

# redirecting: the links whose ingress redirects into the IFB. Fails (status 1)
# when the links cannot be listed or a link that still exists cannot be read.
redirecting() {
  local t out names
  names=$(ls "$SYSNET") && [ -n "$names" ] || return 1
  for t in $names; do
    [ "$t" = "$IFB" ] && continue
    if ! out=$(tc filter show dev "$t" ingress 2>&1); then
      [ -e "$SYSNET/$t" ] && return 1
      continue # gone since the listing
    fi
    case $out in *"$IFB"*) echo "$t" ;; esac
  done
}

case "${1:-}" in
  setup) shift; cmd_setup "$@" ;;
  attach) shift; cmd_attach "$@" ;;
  attach-all) for t in $(taps); do cmd_attach "$t" || true; done ;;
  status)
    [ -f "$CONF" ] && cat "$CONF"
    echo "== guest TX ($IFB)"; tc -s class show dev "$IFB" 2>/dev/null | grep -E '^class|Sent|rate [0-9]' || true
    echo "== guest RX ($BR)"; tc -s class show dev "$BR" 2>/dev/null | grep -E '^class|Sent|rate [0-9]' || true
    ;;
  teardown)
    # Every link, not only the TAP prefixes; a link that cannot be listed or
    # read stops the teardown (FORCE=1 included): deleting the IFB under a
    # guest that still redirects into it black-holes that guest's TX.
    live=$(redirecting) || die "cannot tell which links still redirect to $IFB; nothing removed"
    # A guest the host-agent booted with sharing on has CH's NIC bucket at the
    # guest budget: dropping its redirect would lift its TX above PT_VM_NET_MBPS.
    [ -z "$live" ] || [ "${FORCE:-0}" = 1 ] || die "TAPs still shaped: $(echo $live). Tear down at a drain, or FORCE=1 if every one of them booted with sharing off (CH still caps them)"
    # Only this tool's filter (pref 1); the TAP's clsact and any other filter stay.
    for t in $live; do tc filter del dev "$t" ingress pref 1 || true; done
    left=$(redirecting) || die "cannot re-read the links after removing the redirects; $IFB kept"
    [ -z "$left" ] || die "still redirecting to $IFB after removing the filters: $(echo $left); $IFB kept"
    tc qdisc show dev "$BR" root | grep -q 'htb 2:' && tc qdisc del dev "$BR" root || true
    ip link show "$IFB" >/dev/null 2>&1 && ip link del "$IFB" || true
    rm -f "$CONF"; echo "removed"
    ;;
  *) sed -n '2,32p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
