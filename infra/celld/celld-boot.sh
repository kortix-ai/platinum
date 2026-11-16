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

# EVERY LOG HERE IS CAPPED, because a Worker writes into one. celld prints a
# Worker's console.log on its stdout, which start_node appends to
# celld-<n>.log on this disk, with no limit of its own: one request wrote 2 GiB
# in 15 s (2026-11-16, celld 0.6.3-pt.8, 64 KiB lines). A full disk is the
# failure the disk reserve exists to prevent: celld's WAL capture fails, the
# node aborts, and every restart fails on the same full disk. Even idle, celld
# logs ~29 MiB a day (prod, platinum-demo), and nothing rotated it.
#
# Once a second, a log over CELLD_LOG_MAX_MB keeps its last CELLD_LOG_MAX_MB in
# <name>.1 and starts again empty. The writers hold their files with O_APPEND
# (`>>`), so a truncated file is written from its new end, not at the old
# offset. A log stays under the cap plus one second of writes, its copy under
# the cap plus 64 KiB. The copy can fail on a full disk; the truncation still
# frees the space. The loop ends with the boot supervisor, so a test run leaves
# nothing behind.
LOG_MAX_MB="${CELLD_LOG_MAX_MB:-64}"
cap_logs() {
  boot_pid=$1; max=$((LOG_MAX_MB * 1048576))
  while kill -0 "$boot_pid" 2>/dev/null; do
    for f in "$LOG_DIR"/celld-*.log "$LOG_DIR"/dockerd.log; do
      [ -f "$f" ] || continue
      size=$(wc -c <"$f" 2>/dev/null | tr -d ' '); size=${size:-0}
      [ "$size" -gt "$max" ] || continue
      # count bounds the copy: the writer keeps appending while dd reads, and
      # an unbounded copy chased it (254 MiB kept at 64 on Dev, 2026-11-16).
      dd if="$f" of="$f.1" bs=65536 skip=$(( (size - max) / 65536 )) count=$(( max / 65536 + 1 )) 2>/dev/null || rm -f "$f.1"
      : >"$f"
      echo "[boot] $(date -Is) $(basename "$f") passed ${LOG_MAX_MB} MiB: its last ${LOG_MAX_MB} MiB are in $(basename "$f").1"
    done
    sleep 1
  done
}
cap_logs $$ &
# Written by celld-stop for the duration of a host stop. The rootfs survives a
# stop, so a marker left by the last one must not suppress this boot's restarts.
STOP_MARKER="${CELLD_STOP_MARKER:-/run/celld-stopping}"
rm -f "$STOP_MARKER"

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

# celld 0.5+ REFUSES TO START while any CELLD_VAR_* is set — even `--version`
# exits 1 (crates/celld/env_vars.rs). Hosts that predate 0.6.2 inject exactly
# these six for the old R2 shim, so they go here, by name and nothing wider:
# a CELLD_VAR_* a USER set must keep failing loudly, because upstream's reason
# for the refusal is that dropping it silently "reads inside a Worker as a
# missing secret with nothing in the log". The control plane refuses those at
# create; this only keeps an old host from bricking a new template.
for v in ENDPOINT ACCESS_KEY_ID SECRET_ACCESS_KEY REGION BUCKET PREFIX; do
  if [ -n "$(eval "echo \${CELLD_VAR_PT_S3_$v+x}")" ]; then
    unset "CELLD_VAR_PT_S3_$v"; echo "[boot] dropped host-injected CELLD_VAR_PT_S3_$v (celld 0.6 refuses CELLD_VAR_*)"
  fi
done

# CONTAINERS NEED AN ENGINE IN THIS GUEST. celld drives Docker's Engine API over
# a unix socket and fences its bridges with nftables before any container
# starts; a node without one serves every class except a container class. The
# engine shares this microVM's kernel, which is the tenant's own boundary — the
# same trust as Docker in any Platinum sandbox. Started before celld so the
# socket exists when a cell first calls ctx.container.start(); never fatal.
# CELLD_DOCKERD and CELLD_DOCKER_SOCK exist so test/boot_test.sh can run this
# on a machine that has a real dockerd of its own; nothing in the image sets them.
DOCKERD="${CELLD_DOCKERD:-dockerd}"
DOCKER_SOCK="${CELLD_DOCKER_SOCK:-/var/run/docker.sock}"
if command -v "$DOCKERD" >/dev/null 2>&1 && [ "${CELLD_CONTAINERS:-1}" = "1" ]; then
  # A container's stdout is a json-file under /var/lib/docker on this disk:
  # capped too, at 16 MiB in 2 files a container.
  "$DOCKERD" --host="unix://$DOCKER_SOCK" --log-opt max-size=16m --log-opt max-file=2 \
    >>"$LOG_DIR/dockerd.log" 2>&1 </dev/null &
  DOCKERD_PID=$!
  i=0; while [ "$i" -lt 40 ] && [ ! -S "$DOCKER_SOCK" ]; do sleep 0.5; i=$((i + 1)); done
  if [ -S "$DOCKER_SOCK" ]; then echo "[boot] container engine ready (dockerd pid $DOCKERD_PID)"
  else echo "[boot] WARN dockerd did not come up in 20 s — container classes will fail to start; see $LOG_DIR/dockerd.log"; fi
  # celld finds the engine by DOCKER_HOST before its default socket paths.
  export DOCKER_HOST="unix://$DOCKER_SOCK"
fi

# ONE WORKING DIRECTORY PER NODE, THE SAME ONE ACROSS RESTARTS. celld's default
# is $TMPDIR/celld-<pid>, a new directory per process: every supervisor restart
# below orphaned the last one's SQLite cache and follower fragments, and the
# upstream contract is to keep them ("a restarting node serves follower
# fragments while it recovers its own predecessor").
WATCH_ROOT="${CELLD_WATCH_ROOT:-/var/lib/celld}"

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

# MEMORY LIMITS ARE PER PROCESS, SO TWO LOCAL NODES SPLIT THEM.
#
# celld (kortix-ai/celld pt.2) sizes its ArrayBuffer budget (half the memory)
# and its memory guard (85%, at least 384 MiB below all) from the guest's memory, per process. Two nodes in
# one guest would each claim that whole share, and together reach the kernel's
# OOM kill the limits exist to prevent. With CELLD_NODES>1, each node gets an
# equal part, unless the cell's env already sets the knob.
if [ "$NODES" -gt 1 ]; then
  MEM_MB=$(awk '/^MemTotal:/ {print int($2 / 1024)}' /proc/meminfo 2>/dev/null)
  if [ "${MEM_MB:-0}" -gt 0 ]; then
    : "${CELLD_ARRAY_BUFFER_LIMIT_MB:=$((MEM_MB / 2 / NODES))}"
    LINE_MB=$((MEM_MB * 85 / 100)); [ $((MEM_MB - 384)) -lt "$LINE_MB" ] && LINE_MB=$((MEM_MB - 384))
    : "${CELLD_MEMORY_LIMIT_MB:=$((LINE_MB / NODES))}"
    export CELLD_ARRAY_BUFFER_LIMIT_MB CELLD_MEMORY_LIMIT_MB
    echo "[boot] $NODES nodes share ${MEM_MB} MiB: ArrayBuffer budget ${CELLD_ARRAY_BUFFER_LIMIT_MB} MiB, memory guard ${CELLD_MEMORY_LIMIT_MB} MiB per node"
  fi
fi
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

# ONE NODE, STARTED THE SAME WAY EVERY TIME — at boot and on every restart.
start_node() {  # $1 = node index; sets NODE_PID
  LP=$((BASE_PORT + $1)); IP=$((INT_PORT + $1))
  NODE_ID="$PREFIX-$1"
  mkdir -p "$WATCH_ROOT/node-$1"
  CELLD_NODE="$NODE_ID" CELLD_WATCH="$WATCH_ROOT/node-$1" \
  setsid celld --bucket "$CELLD_BUCKET" \
    ${CELLD_ENDPOINT:+--endpoint "$CELLD_ENDPOINT"} \
    ${CELLD_REGION:+--region "$CELLD_REGION"} \
    --listen "0.0.0.0:$LP" \
    --internal-listen "$INTERNAL_BIND:$IP" \
    --advertise "$ADVERTISE_HOST:$IP" \
    >>"$LOG_DIR/celld-$1.log" 2>&1 </dev/null &
  NODE_PID=$!
  echo "[boot] node $NODE_ID pid=$NODE_PID listen=$LP internal=$INTERNAL_BIND:$IP advertise=$ADVERTISE_HOST:$IP"
}

i=0; PIDS=""
while [ "$i" -lt "$NODES" ]; do
  start_node "$i"; PIDS="$PIDS $NODE_PID"
  i=$((i + 1)); sleep 2
done

echo "[boot] $NODES node(s) started; peers discovered through $CELLD_BUCKET"

# SUPERVISE AND RESTART. This used to `exit 1` on the first node exit "so the
# platform sees a dead cell" — and the platform saw nothing. dev, 2026-09-05:
# the host agent restarted for a deploy, its S3 gateway blinked for ~2 s, the
# node-lease CAS came back ambiguous, the next renew was rejected and celld
# SELF-FENCED (rc=3) at 00:12:10Z; the entrypoint exited; the sandbox stayed
# `running` for 95 minutes with nothing listening on :8080 (edge: 502).
#
# A cell's state is in the bucket and a fenced node re-acquires its lease once
# the TTL lapses, so the right answer is to start it again — but NOT SOONER
# THAN ONE LEASE LIFETIME. That is upstream's supervisor contract ("restart
# without an attempt limit and wait at least one lease lifetime between
# attempts"): a node restarted inside its predecessor's lease races the
# predecessor's still-valid authority. So the first wait is the lease (the
# CELLD_TTL_MS celld itself reads, default 10 s) plus a second, it doubles to
# four times that, and it resets after a node has lived a minute — a crash loop
# is loud in celld-boot.log, never hot.
#
# A node the HOST is stopping is not restarted: celld-stop drops STOP_MARKER
# before it sends SIGTERM, so the handoff's clean exit is not mistaken for a
# crash and undone while the VM is being taken down.
LEASE_S=$(( (${CELLD_TTL_MS:-10000} + 999) / 1000 ))
MIN_BACKOFF=$((LEASE_S + 1)); MAX_BACKOFF=$((MIN_BACKOFF * 4))
BACKOFF=$MIN_BACKOFF; RESTARTS=0; STARTED_AT=$(date +%s)
while :; do
  NEW=""; j=0
  for p in $PIDS; do
    if ! kill -0 "$p" 2>/dev/null; then
      rc=0; wait "$p" 2>/dev/null || rc=$?
      if [ -e "$STOP_MARKER" ]; then
        echo "[boot] $(date -Is) node $j (pid $p) exited rc=$rc during a host stop — not restarting"
        j=$((j + 1)); continue
      fi
      RESTARTS=$((RESTARTS + 1))
      echo "[boot] $(date -Is) node $j (pid $p) EXITED rc=$rc — restarting in ${BACKOFF}s (restart #$RESTARTS; state is in the bucket, a fenced node re-acquires its lease after the TTL)"
      sleep "$BACKOFF"
      BACKOFF=$((BACKOFF * 2)); [ "$BACKOFF" -gt "$MAX_BACKOFF" ] && BACKOFF=$MAX_BACKOFF
      # Look again: the backoff is up to 4x the lease, and a stop that lands
      # inside it has already taken its pgrep snapshot without this node. A node
      # started now would be one the stop never hands off or waits for.
      if [ -e "$STOP_MARKER" ]; then
        echo "[boot] $(date -Is) node $j: a host stop began during the backoff — not restarting"
        j=$((j + 1)); continue
      fi
      start_node "$j"; p=$NODE_PID; STARTED_AT=$(date +%s)
    fi
    NEW="$NEW $p"; j=$((j + 1))
  done
  PIDS="$NEW"
  # A node that has lived a minute earns the short backoff back.
  if [ "$BACKOFF" -gt "$MIN_BACKOFF" ] && [ $(( $(date +%s) - STARTED_AT )) -ge 60 ]; then BACKOFF=$MIN_BACKOFF; fi
  sleep 5
done
