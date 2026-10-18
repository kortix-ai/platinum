#!/usr/bin/env bash
# egress-shape.sh — shape this host's public egress just under its provider's cap.
#
# Opt-in: PT_PUBLIC_EGRESS_MBIT=<Mbit/s> in /etc/platinum/host.env (or the environment).
# Run as ExecStartPre of platinum-host-agent.service, so it applies at boot and on every roll.
# Unset or 0 removes a cake root this script installed and touches nothing else.
#
# WHY. The load lane's public uplink (EM-I120E-NVME) drops everything above 1.04 Gb/s: the NIC
# is 25G and the host's own qdisc dropped nothing, so the policer sits upstream, and its drops
# hit every flow on the uplink, not just the ones filling it. 20 stops at once pushed their
# snapshots to S3 at exactly 1.04 Gb/s with 6% of segments retransmitted and 80-90 RTOs a
# second. The CP reaches the agent over that same uplink there, so a neighbour's exec answer
# waited out a 200 ms RTO (400 ms when the retry was lost too): exec p99 16 -> 216-220 ms, max
# 422-430 ms, in 5 of 5 runs of giga L6 load.stop_storm. A cake shaper a little below the cap
# moves the queue onto the host, where flow queueing sends the sparse CP<->agent flow ahead of
# the bulk PUTs, and the bulk flows lose packets to cake (fast retransmit) instead of to the
# policer (RTO): retransmits 6.1-6.3% -> 0.5-0.6%, RTOs 0, exec p99 50-56 ms, max 85 ms,
# snapshot publish p50 +3-5% (2 of 2 runs at 900 Mbit/s, 2026-10-18).
#
# Prod does not set it: there the CP talks to the agent over the private network (0
# retransmits on those sockets), and public egress runs well past 1 Gb/s. Set it only where the
# public cap is known; a value above the real cap shapes nothing and a value far below it
# slows every S3 push.
set -euo pipefail

TC=${PT_TC_BIN:-tc}
IP=${PT_IP_BIN:-ip}
MODPROBE=${PT_MODPROBE_BIN:-modprobe}
ENV_FILE=${PT_HOST_ENV_FILE:-/etc/platinum/host.env}

mbit=${PT_PUBLIC_EGRESS_MBIT:-}
if [ -z "$mbit" ] && [ -r "$ENV_FILE" ]; then
  mbit=$(sed -n 's/^PT_PUBLIC_EGRESS_MBIT=//p' "$ENV_FILE" | tail -1 | tr -d "\"' ")
fi

dev=$("$IP" -o route get 1.1.1.1 2>/dev/null | grep -oE 'dev [^ ]+' | head -1 | cut -d' ' -f2 || true)
if [ -z "$dev" ]; then
  echo "egress-shape: no default route; nothing to shape" >&2
  exit 0
fi
root=$("$TC" qdisc show dev "$dev" root 2>/dev/null | head -1 || true)

if [ -z "$mbit" ] || [ "$mbit" = 0 ]; then
  case "$root" in
    *"qdisc cake"*)
      "$TC" qdisc del dev "$dev" root
      echo "egress-shape: $dev unshaped (PT_PUBLIC_EGRESS_MBIT unset; removed cake)" ;;
    *)
      echo "egress-shape: off ($dev)" ;;
  esac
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

"$MODPROBE" sch_cake 2>/dev/null || true
# replace = change in place when cake is already the root: no flap, no lost packets.
"$TC" qdisc replace dev "$dev" root cake bandwidth "${mbit}mbit" besteffort
echo "egress-shape: $dev shaped to ${mbit} Mbit/s (cake)"
