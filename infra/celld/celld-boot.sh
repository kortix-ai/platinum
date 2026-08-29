#!/bin/sh
# pt-celld boot — every line here exists because a spike found it the hard way.
set -e
# Log root is overridable ONLY so this script can be exercised without a guest
# (infra/celld/test/boot_test.sh). It defaults to the real path and nothing in
# the image sets it.
LOG_DIR="${CELLD_LOG_DIR:-/var/log}"
NET_SYSFS="${CELLD_NET_SYSFS:-/sys/class/net}"
LOG="$LOG_DIR/celld-boot.log"; exec >>"$LOG" 2>&1
echo "[boot] $(date -Is) starting"

# (1) pt-base guests come up with eth0 DOWN and unconfigured. The MAC encodes the
#     CP-assigned 10.42.x.y, so derive the address from it rather than guessing.
GUEST_IP=""
if ! ip -4 addr show eth0 2>/dev/null | grep -q 'inet '; then
  MAC=$(cat "$NET_SYSFS/eth0/address" 2>/dev/null || echo "")
  HI=$(printf '%d' 0x$(echo "$MAC" | cut -d: -f5) 2>/dev/null || echo 0)
  LO=$(printf '%d' 0x$(echo "$MAC" | cut -d: -f6) 2>/dev/null || echo 0)
  if [ "$HI" != 0 ] || [ "$LO" != 0 ]; then
    GUEST_IP="10.42.$HI.$LO"
    ip addr add "$GUEST_IP/16" dev eth0 2>/dev/null || true
    ip link set eth0 up 2>/dev/null || true
    ip route add default via 10.42.0.1 2>/dev/null || true
    echo "[boot] eth0 -> $GUEST_IP"
  fi
fi
[ -n "$GUEST_IP" ] || GUEST_IP=$(ip -4 -o addr show eth0 2>/dev/null | awk '{print $4}' | cut -d/ -f1)
echo "[boot] guest ip=${GUEST_IP:-<none>}"

# (7) celld caps residency off the fd limit: 4096 fds => only ~512 cells.
ulimit -n "${CELLD_NOFILE:-8192}" 2>/dev/null || true
echo "[boot] nofile=$(ulimit -n)"

: "${CELLD_BUCKET:?CELLD_BUCKET is required}"
: "${AWS_ACCESS_KEY_ID:?bucket credentials are required}"

# ONE NODE PER MICROVM IS THE DEFAULT, and that is a durability decision.
#
# Two nodes inside one guest peer on loopback and share a failure domain
# entirely: measured, SIGKILL to both lost 37.2% of ACKNOWLEDGED writes. Peering
# across microVMs loses none — 2283 of 2283 survived an owner kill, with the
# peer serving the cell 13 s later. See infra/celld/PEERING.md.
#
# So a second local node is now opt-in (CELLD_NODES=2) rather than the default,
# and the way to get a durable fleet is to run a SECOND SANDBOX in the same org:
# the control plane pairs them (src/peerGroups.ts), the host opens the path
# between their TAPs, and celld finds the peer through the shared bucket prefix.
NODES="${CELLD_NODES:-1}"
BASE_PORT="${CELLD_BASE_PORT:-8080}"
INT_PORT="${CELLD_INT_BASE_PORT:-8090}"

# PEERS ARE DISCOVERED THROUGH THE BUCKET, NOT CONFIGURED.
#
# celld has no --peers flag; `celld --help` offers only --advertise, "Address
# peers can reach". Nodes register there and find each other through the fleet
# prefix they share. So the only thing this script has to get right is
# ADVERTISING AN ADDRESS A PEER IN ANOTHER MICROVM CAN ACTUALLY REACH — the
# guest IP, not loopback.
#
# --internal-listen must bind 0.0.0.0 for that to mean anything, and that port
# carries UNAUTHENTICATED OPERATOR ROUTES (celld's own help: "operator routes
# permit unauthenticated work, eviction, state inspection"). Reaching it is
# therefore governed entirely by the host's peer allowlist, which pairs only
# sandboxes of the SAME ORG. That allowlist is not an optimisation; it is the
# authentication boundary for this port, and widening it would hand one tenant
# eviction rights over another's cells.
if [ -n "$GUEST_IP" ] && [ "${CELLD_CROSS_VM:-1}" = "1" ]; then
  ADVERTISE_HOST="$GUEST_IP"; INTERNAL_BIND="0.0.0.0"
else
  # No address, or explicitly opted out: fall back to the old loopback-only
  # behaviour rather than advertising something a peer cannot reach.
  ADVERTISE_HOST="127.0.0.1"; INTERNAL_BIND="127.0.0.1"
  echo "[boot] WARN peering on loopback only (guest ip unknown or CELLD_CROSS_VM=0)"
fi

# (6) THE 36x ONE. Co-located nodes MUST get distinct CELLD_NODE values or one
#     evicts the other as a "gray follower", fleet acks collapse to bucket acks
#     and every durable write goes from ~4ms to ~165ms — with only a WARN in the log.
#
#     The node id is also what a peer is known by, so it must be unique across
#     the ORG's whole fleet, not merely within this guest — two sandboxes each
#     called "cell-0" would evict each other exactly as two local nodes did.
#
#     THE GUEST ADDRESS IS NOT ENOUGH FOR THAT, and an earlier version of this
#     comment claimed it was. Guest addresses are unique per HOST: the agent's
#     allocator is a per-process pool over 10.42.0.0/16 and its offset defaults
#     to 0, so every host starts at 10.42.1.1 and hands out the same addresses
#     in the same order. The first cell on two different hosts is 10.42.1.1 on
#     both. The fleet registry, though, is per ORG in the shared bucket prefix
#     and spans every host — so one org's two cells, placed on two hosts by an
#     ordinary scheduling decision, would both register "10-42-1-1-0" and evict
#     each other. Exactly the failure the paragraph above is about.
#
#     So the host sets CELLD_NODE_PREFIX from the SANDBOX ID, which the control
#     plane guarantees unique over the scope the registry actually spans (see
#     cellNodePrefix in hosts/host-agent/cmd/host-agent/cell_s3_forward.go).
#     The guest-address fallback below is for running this script outside
#     Platinum, where there is one host and the collision cannot arise.
PREFIX="${CELLD_NODE_PREFIX:-$(echo "${GUEST_IP:-local}" | tr '.' '-')}"

i=0
PIDS=""
while [ "$i" -lt "$NODES" ]; do
  LP=$((BASE_PORT + i)); IP=$((INT_PORT + i))
  # NODE_ID is a variable and not only a command prefix: a prefix is invisible to
  # the echo below, so the boot log named every node "" — the one line an
  # operator reads to find out which node this guest actually is.
  NODE_ID="$PREFIX-$i"
  CELLD_NODE="$NODE_ID" \
  setsid celld --bucket "$CELLD_BUCKET" \
    ${CELLD_ENDPOINT:+--endpoint "$CELLD_ENDPOINT"} \
    ${CELLD_REGION:+--region "$CELLD_REGION"} \
    --listen "0.0.0.0:$LP" \
    --internal-listen "$INTERNAL_BIND:$IP" \
    --advertise "$ADVERTISE_HOST:$IP" \
    >>"$LOG_DIR/celld-$i.log" 2>&1 </dev/null &
  PIDS="$PIDS $!"
  echo "[boot] node $NODE_ID listen=$LP internal=$INTERNAL_BIND:$IP advertise=$ADVERTISE_HOST:$IP"
  i=$((i + 1))
  sleep 2
done

echo "[boot] $NODES node(s) started; peers discovered through $CELLD_BUCKET"

# SUPERVISE, do not sleep. This was `tail -f /dev/null`, and that made the
# entrypoint outlive the thing it exists to run.
#
# celld starts in the BACKGROUND, so when it dies — a crash, an OOM, or the
# ordinary case of a fleet with no deployment, where it exits with
# `read s3://.../deploy/current.json: no such key` — the boot script went on
# blocking, PID 1 stayed up, invm-agent kept answering vsock pings, and the
# control plane reported the sandbox `running`. MEASURED ON DEV 2026-08-29:
# two cells, both `state=running`, celld dead in both, nothing anywhere said so.
#
# A dead node has to take the entrypoint with it, because the entrypoint exiting
# is the only signal the platform can see. POSIX sh has no `wait -n`, so poll:
# `kill -0` costs nothing and 5s is far inside any reaper window.
while :; do
  for p in $PIDS; do
    if ! kill -0 "$p" 2>/dev/null; then
      echo "[boot] node pid $p EXITED — failing the entrypoint so the platform sees a dead cell"
      exit 1
    fi
  done
  sleep 5
done
