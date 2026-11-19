#!/usr/bin/env bash
# egress-shape.sh — shape this host's PUBLIC egress just under its provider's cap, and nothing else.
#
# Opt-in: PT_PUBLIC_EGRESS_MBIT=<Mbit/s> in /etc/platinum/host.env (or the environment).
# Run as ExecStartPre of platinum-host-agent.service, so it applies at boot and on every roll.
# Unset or 0 removes the tree this script installed (or #1687's bare cake root), so the kernel
# default (mq, one fq_codel per TX queue) comes back. A root qdisc someone else put there is
# left alone.
#
# WHY. Elastic Metal's public uplink is policed upstream at ~1.05 Gb/s per server, for both IP
# families. The NIC is 25G and the host's qdisc drops nothing, so the policer's drops hit every
# public flow on the host, not only the flows that fill it. On prod (2026-10-18, read-only)
# stop-snapshot pushes to S3 held public egress at 1.03-1.07 Gb/s for ~110 of 120 s, with
# 5.9-6.5% of segments retransmitted host-wide. The S3 GETs of a resume on the same host lost
# their own requests and ACKs too (1.5-2.9% retransmits on the GET sockets).
# On the load lane, 20 stops at once pinned the uplink at 1.04 Gb/s with 6% retransmits and
# 80-90 RTOs/s, and a neighbour's exec waited out a 200 ms RTO (p99 16 -> 216 ms).
# Cake a little below the cap moves that queue onto the host. Its flow queueing sends sparse
# flows (GET requests, ACKs, the lane CP's exec answers) ahead of the bulk PUTs, and the bulk
# flows lose packets to cake (fast retransmit) instead of to the policer (RTO). Measured at
# 950 Mbit/s: GET-socket retransmits 1.5-2.9% -> 0, uploads -6 to -8%.
#
# WHAT IS PUBLIC. On prod, the private network pn2832 (CP<->agent, the L2 cache on :8082,
# Postgres) is an 802.1Q VLAN on the same physical NIC as the public address. Its frames pass
# the NIC's root qdisc too, but the public cap does not apply to them: 0.00-0.01% retransmits
# at up to 0.8 Gb/s while public traffic lost 3-5%. A plain cake root would hold them under a
# cap they are not subject to. So the root is a 2-band prio, and only one band is shaped:
#   e5:2  fq_codel, never shaped. It takes anything VLAN-tagged, untagged IPv4/IPv6 to a
#         destination that is not the internet (PRIVATE4/PRIVATE6 below), and anything that
#         is not IP (ARP, LLDP). The priomap sends every unmatched packet here, so a missing
#         or failed filter can only under-shape. It can never slow private traffic.
#   e5:1  cake at PT_PUBLIC_EGRESS_MBIT. It takes untagged IPv4 and IPv6 to every other
#         destination: the host's own S3 and HTTPS traffic, and the guests' egress. Masquerade
#         runs in POSTROUTING, before the qdisc, so guest traffic arrives here already NATed.
# The shaped band is the strict-priority one ON PURPOSE. cake releases at most
# PT_PUBLIC_EGRESS_MBIT, so it can take no more than that from the root, and while it is
# throttled prio moves straight on to e5:2, so private packets never wait for its timer.
# The other order starves public egress. With private on top, a private flood that saturates
# the root's dequeue (~15 Gb/s on the lane's 8 cores) took the shaped band from 966 to
# 0-470 Mbit/s (2026-10-18). DRR/ETS would stop at a throttled cake and stall private.
# This is a classful root, not a clsact + ifb redirect. Through the root, a packet stays owned
# by its socket until the NIC sends it, so TCP small queues keep the shaped queue short. A
# mirred redirect clones the packet and frees the original, which ends that backpressure.
# u32 rather than a BPF classifier: no object file to build or ship, and the same filters in
# every iproute2 release.
#
# Prod does not set it yet; its rollout starts with a one-host canary.
set -euo pipefail

TC=${PT_TC_BIN:-tc}
IP=${PT_IP_BIN:-ip}
MODPROBE=${PT_MODPROBE_BIN:-modprobe}
ENV_FILE=${PT_HOST_ENV_FILE:-/etc/platinum/host.env}
H=e5          # root handle
PUB=$H:1       # band 1: cake, public egress only
PRIV=$H:2      # band 2: unshaped, and the priomap default

# Destinations that are not the internet. Same list as meterInternal4/6 in
# hosts/host-agent/cmd/host-agent/netmeter.go; the test fails if the two drift apart.
PRIVATE4="10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10 169.254.0.0/16 127.0.0.0/8 224.0.0.0/4"
PRIVATE6="fc00::/7 fe80::/10 ::1/128 ff00::/8"

mbit=${PT_PUBLIC_EGRESS_MBIT:-}
if [ -z "$mbit" ] && [ -r "$ENV_FILE" ]; then
  mbit=$(sed -n 's/^PT_PUBLIC_EGRESS_MBIT=//p' "$ENV_FILE" | tail -1 | tr -d "\"' ")
fi

route_dev() { "$IP" -o "$@" 2>/dev/null | grep -oE 'dev [^ ]+' | head -1 | cut -d' ' -f2 || true; }
dev=$(route_dev route get 1.1.1.1)
if [ -z "$dev" ]; then
  echo "egress-shape: no default route; nothing to shape" >&2
  exit 0
fi
root=$("$TC" qdisc show dev "$dev" root 2>/dev/null | head -1 || true)

ours() {  # this script's tree, or #1687's bare cake root, which this replaces
  case "$root" in "qdisc prio $H: "*|"qdisc cake "*) return 0 ;; esac
  return 1
}

if [ -z "$mbit" ] || [ "$mbit" = 0 ]; then
  if ours; then
    "$TC" qdisc del dev "$dev" root
    echo "egress-shape: $dev unshaped (PT_PUBLIC_EGRESS_MBIT unset); kernel default qdisc restored"
  else
    echo "egress-shape: off ($dev)"
  fi
  exit 0
fi

case "$mbit" in
  *[!0-9]*)
    echo "egress-shape: PT_PUBLIC_EGRESS_MBIT=$mbit is not a whole number of Mbit/s; leaving $dev as it is" >&2
    exit 1 ;;
esac
if [ "$mbit" -lt 100 ]; then
  echo "egress-shape: PT_PUBLIC_EGRESS_MBIT=$mbit is below 100 Mbit/s, which would starve the host; leaving $dev as it is" >&2
  exit 1
fi

dev6=$(route_dev -6 route get 2001:4860:4860::8888)
if [ -n "$dev6" ] && [ "$dev6" != "$dev" ]; then
  echo "egress-shape: IPv6 egress leaves via $dev6, not $dev; only $dev is shaped" >&2
fi

# Any failure: remove the half-built tree so the NIC is back on the kernel default, and say so.
# Only our own root is removed; if the first replace failed, whatever was there stays.
# The unit runs this as ExecStartPre=-, so the agent still starts.
fail() {
  echo "egress-shape: FAILED on $dev at: $*; restoring the kernel default qdisc (unshaped)" >&2
  case "$("$TC" qdisc show dev "$dev" root 2>/dev/null | head -1 || true)" in
    "qdisc prio $H: "*) "$TC" qdisc del dev "$dev" root 2>/dev/null || true ;;
  esac
  exit 1
}

"$MODPROBE" -a sch_prio sch_fq_codel sch_cake cls_u32 2>/dev/null || true
# replace = change in place when the tree is already there: no flap, no lost packets.
"$TC" qdisc replace dev "$dev" root handle $H: prio bands 2 priomap 1 1 1 1 1 1 1 1 1 1 1 1 1 1 1 1 \
  || fail "root prio"
"$TC" qdisc replace dev "$dev" parent $PRIV handle ${H}2: fq_codel || fail "unshaped band"
"$TC" qdisc replace dev "$dev" parent $PUB handle ${H}1: cake bandwidth "${mbit}mbit" besteffort \
  || fail "cake band"

# Rebuild the filters from scratch so a partial earlier run converges. Until the last two lines
# land, everything goes to the unshaped band. Private rules first, so a failure part-way leaves
# nothing shaped rather than private traffic shaped.
"$TC" filter del dev "$dev" parent $H: 2>/dev/null || true
filter() { "$TC" filter add dev "$dev" parent $H: "$@" || fail "filter $*"; }
filter protocol 802.1Q prio 1 u32 match u32 0 0 classid $PRIV
filter protocol 802.1ad prio 2 u32 match u32 0 0 classid $PRIV
for net in $PRIVATE4; do filter protocol ip prio 3 u32 match ip dst "$net" classid $PRIV; done
for net in $PRIVATE6; do filter protocol ipv6 prio 4 u32 match ip6 dst "$net" classid $PRIV; done
filter protocol ip prio 5 u32 match u32 0 0 classid $PUB
filter protocol ipv6 prio 6 u32 match u32 0 0 classid $PUB

echo "egress-shape: $dev public egress shaped to ${mbit} Mbit/s (cake, $PUB); VLAN-tagged and private destinations unshaped ($PRIV)"
