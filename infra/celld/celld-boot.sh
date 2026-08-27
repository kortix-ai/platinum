#!/bin/sh
# pt-celld boot — every line here exists because a spike found it the hard way.
set -e
LOG=/var/log/celld-boot.log; exec >>"$LOG" 2>&1
echo "[boot] $(date -Is) starting"

# (1) pt-base guests come up with eth0 DOWN and unconfigured. The MAC encodes the
#     CP-assigned 10.42.x.y, so derive the address from it rather than guessing.
if ! ip -4 addr show eth0 2>/dev/null | grep -q 'inet '; then
  MAC=$(cat /sys/class/net/eth0/address 2>/dev/null || echo "")
  HI=$(printf '%d' 0x$(echo "$MAC" | cut -d: -f5) 2>/dev/null || echo 0)
  LO=$(printf '%d' 0x$(echo "$MAC" | cut -d: -f6) 2>/dev/null || echo 0)
  if [ "$HI" != 0 ] || [ "$LO" != 0 ]; then
    ip addr add "10.42.$HI.$LO/16" dev eth0 2>/dev/null || true
    ip link set eth0 up 2>/dev/null || true
    ip route add default via 10.42.0.1 2>/dev/null || true
    echo "[boot] eth0 -> 10.42.$HI.$LO"
  fi
fi

# (7) celld caps residency off the fd limit: 4096 fds => only ~512 cells.
ulimit -n "${CELLD_NOFILE:-8192}" 2>/dev/null || true
echo "[boot] nofile=$(ulimit -n)"

: "${CELLD_BUCKET:?CELLD_BUCKET is required}"
: "${AWS_ACCESS_KEY_ID:?bucket credentials are required}"
NODES="${CELLD_NODES:-2}"
BASE_PORT="${CELLD_BASE_PORT:-8080}"
INT_PORT="${CELLD_INT_BASE_PORT:-8090}"

# (6) THE 36x ONE. Co-located nodes MUST get distinct CELLD_NODE values or one
#     evicts the other as a "gray follower", fleet acks collapse to bucket acks
#     and every durable write goes from ~4ms to ~165ms — with only a WARN in the log.
i=0
while [ "$i" -lt "$NODES" ]; do
  LP=$((BASE_PORT + i)); IP=$((INT_PORT + i))
  if [ "$NODES" -gt 1 ]; then
    CELLD_NODE="${CELLD_NODE_PREFIX:-cell}-$i" \
    setsid celld --bucket "$CELLD_BUCKET" ${CELLD_ENDPOINT:+--endpoint "$CELLD_ENDPOINT"} ${CELLD_REGION:+--region "$CELLD_REGION"} \
      --listen "0.0.0.0:$LP" --internal-listen "127.0.0.1:$IP" --advertise "127.0.0.1:$IP" \
      >>"/var/log/celld-$i.log" 2>&1 </dev/null &
  else
    CELLD_NODE="${CELLD_NODE_PREFIX:-cell}-$i" \
    setsid celld --bucket "$CELLD_BUCKET" ${CELLD_ENDPOINT:+--endpoint "$CELLD_ENDPOINT"} ${CELLD_REGION:+--region "$CELLD_REGION"} \
      --listen "0.0.0.0:$LP" >>"/var/log/celld-$i.log" 2>&1 </dev/null &
  fi
  echo "[boot] node $i listen=$LP internal=$IP"
  i=$((i + 1))
  sleep 2
done

# Peering happens on GUEST loopback only — the host bridge drops pt-* to pt-*
# unconditionally, so a cross-VM fleet is not possible and is not attempted.
echo "[boot] $NODES node(s) started; peering on guest loopback"
tail -f /dev/null
