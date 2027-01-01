#!/usr/bin/env bash
# celld-boot.sh is the file whose every line exists because a spike found it the
# hard way, and it was rewritten for cross-VM peering with nothing testing it.
#
# This runs the real script against stubbed `ip` and `celld`, so the decisions it
# makes are observable without a guest, a bridge or a bucket. What is checked is
# only what the script DECIDES — the derived address, what it advertises, what it
# binds, and what it names itself — because those are the four things that
# silently produce a node no peer can reach.
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
SCRIPT="$HERE/../celld-boot.sh"
FAILED=0

pass() { printf '  ok   %s\n' "$1"; }
fail() { printf '  FAIL %s\n     %s\n' "$1" "$2"; FAILED=1; }

# Runs the boot script in a sandbox where `ip` reports a chosen address (or
# none) and `celld` records its argv instead of executing.
#   $1 = the `inet` line `ip -4 addr show eth0` should print, '' for none
#   $2 = the MAC to expose at /sys/class/net/eth0/address
# Extra args are exported into the script's environment.
run_boot() {
  local inet="$1" mac="$2"; shift 2
  local dir; dir="$(mktemp -d)"
  mkdir -p "$dir/bin" "$dir/sys/eth0" "$dir/var/log"
  echo "$mac" > "$dir/sys/eth0/address"

  cat > "$dir/bin/ip" <<IPEOF
#!/bin/sh
# -4 addr show eth0        -> the configured address, or nothing
# -4 -o addr show eth0     -> the one-line form the fallback parses
case "\$*" in
  *"-o addr show eth0"*) [ -n "$inet" ] && echo "2: eth0    inet $inet brd + scope global eth0"; exit 0 ;;
  *"addr show eth0"*)    [ -n "$inet" ] && echo "    inet $inet scope global eth0"; exit 0 ;;
esac
exit 0
IPEOF
  cat > "$dir/bin/celld" <<'CELLDEOF'
#!/bin/sh
echo "CELLD_ARGV: $*"
echo "CELLD_NODE_ENV: ${CELLD_NODE:-<unset>}"
echo "CELLD_IDLE_EVICT_S: ${CELLD_IDLE_EVICT_S:-<unset>}"
echo "CELLD_WATCH: ${CELLD_WATCH:-<unset>}"
echo "CELLD_MEM: ab=${CELLD_ARRAY_BUFFER_LIMIT_MB:-<unset>} guard=${CELLD_MEMORY_LIMIT_MB:-<unset>}"
echo "CELLD_DOCKER_HOST: ${DOCKER_HOST:-<unset>}"
echo "CELLD_VARS: $(env | grep '^CELLD_VAR_' | cut -d= -f1 | sort | tr '\n' ' ')"
# A Worker that logs a lot: celld prints its console.log on stdout.
[ -n "${STUB_LOG_MB:-}" ] && { head -c $((STUB_LOG_MB * 1048576)) /dev/zero | tr '\0' 'x'; echo; }
# A host stop in progress: celld-stop drops the marker, THEN the node exits.
[ -n "${STUB_STOPS_HOST:-}" ] && : >"$CELLD_STOP_MARKER"
# A crash, then a host stop that lands while the supervisor sits out its backoff.
if [ -n "${STUB_STOPS_HOST_AFTER:-}" ]; then
  ( sleep "$STUB_STOPS_HOST_AFTER"; : >"$CELLD_STOP_MARKER" ) >/dev/null 2>&1 &
  exit 1
fi
exit 0
CELLDEOF
  cat > "$dir/bin/tail" <<'TAILEOF'
#!/bin/sh
exit 0
TAILEOF
  # The script launches each node under `setsid`; macOS has none, so without a
  # stub the node never starts and every claim below fails for the wrong reason.
  cat > "$dir/bin/setsid" <<'SETSIDEOF'
#!/bin/sh
exec "$@"
SETSIDEOF
  # A container engine only when the case asks for one: a stub dockerd that
  # creates the socket path it was given, the way the real one does. The
  # script is pointed at THIS path (CELLD_DOCKERD) either way — a CI runner
  # has a real dockerd on PATH, and finding it made every boot here wait 20 s
  # for a socket and miss its 15 s window (2026-10-19, CI run 7d587d18).
  if [ -n "${STUB_DOCKERD:-}" ]; then
    cat > "$dir/bin/dockerd" <<'DOCKERDEOF'
#!/bin/sh
echo "DOCKERD_ARGV: $*"
sock=$(echo "$*" | sed -n 's|.*--host=unix://\([^ ]*\).*|\1|p')
exec python3 -c 'import socket,sys,time; s=socket.socket(socket.AF_UNIX); s.bind(sys.argv[1]); s.listen(); time.sleep(30)' "$sock"
DOCKERDEOF
    chmod +x "$dir/bin/dockerd"
  fi
  chmod +x "$dir/bin/ip" "$dir/bin/celld" "$dir/bin/tail" "$dir/bin/setsid"

  ( cd "$dir"
    export PATH="$dir/bin:$PATH"
    # The runner's own engine settings are not the guest's (a dind image
    # exports DOCKER_HOST=tcp://docker:2375); the script decides from scratch.
    unset DOCKER_HOST
    for kv in "$@"; do export "${kv?}"; done
    # The script logs under CELLD_LOG_DIR, which exists for exactly this.
    # The script SUPERVISES now (a node that exits is restarted with a backoff),
    # so it never returns on its own: run it in the background, wait for the
    # stub node's argv to land in celld-0.log, then stop the supervisor. The
    # decisions under test are all made before the first node starts.
    [ -n "${PRE_STOP_MARKER:-}" ] && : >"$dir/stop-marker"
    CELLD_LOG_DIR="$dir/var/log" CELLD_NET_SYSFS="$dir/sys" CELLD_WATCH_ROOT="$dir/watch" \
      CELLD_STOP_MARKER="$dir/stop-marker" CELLD_DOCKER_SOCK="$dir/docker.sock" \
      CELLD_DOCKERD="$dir/bin/dockerd" sh "$SCRIPT" >/dev/null 2>&1 &
    # Wait for every node of the boot to have been started ("node(s) started"),
    # or — when a case sets RUN_BOOT_WAIT_PIDS=N — for N node-start lines, which
    # is how a case observes a RESTART. A script that refused to start (no
    # bucket) is gone at once; do not sit out the timeout for it.
    local boot=$! i=0
    while [ "$i" -lt 150 ] && kill -0 "$boot" 2>/dev/null; do
      if [ -n "${RUN_BOOT_WAIT_FOR:-}" ]; then
        grep -q "$RUN_BOOT_WAIT_FOR" "$dir/var/log/celld-boot.log" 2>/dev/null && break
      elif [ -n "${RUN_BOOT_WAIT_PIDS:-}" ]; then
        started=$(grep -c 'pid=' "$dir/var/log/celld-boot.log" 2>/dev/null)
        [ "${started:-0}" -ge "$RUN_BOOT_WAIT_PIDS" ] && break
      else
        grep -q "node(s) started" "$dir/var/log/celld-boot.log" 2>/dev/null && break
      fi
      sleep 0.1; i=$((i + 1))
    done
    sleep 0.3   # let the last-started stub node write its argv before the supervisor is stopped
    kill "$boot" 2>/dev/null; wait "$boot" 2>/dev/null || true
    pkill -f "$dir/docker.sock" 2>/dev/null || true
    # The sizes of what the script left in its log directory, and whether
    # anything it started outlived it (the log cap ends with the supervisor).
    if [ -n "${RUN_BOOT_LS:-}" ]; then
      for f in "$dir"/var/log/*; do echo "LOGSIZE $(basename "$f") $(wc -c <"$f" | tr -d ' ')"; done
      sleep 1.5; pgrep -f "sh $SCRIPT" >/dev/null && echo "LEFTOVER after the supervisor stopped: $(pgrep -af "sh $SCRIPT" | head -2 | tr '\n' ' ')"
    fi
    cat "$dir/var/log/celld-boot.log" "$dir"/var/log/celld-*.log "$dir"/var/log/dockerd.log 2>/dev/null
  )
  rm -rf "$dir"
}

echo "── celld-boot.sh"

# THE POINT OF THE REWRITE. A node that advertises loopback is invisible to every
# peer in another microVM, and nothing reports that — the ensemble simply never
# forms and each node believes it is alone.
out=$(run_boot "10.42.3.7/16" "02:42:00:00:03:07" CELLD_BUCKET=s3://b AWS_ACCESS_KEY_ID=k)
case "$out" in
  *"--advertise 10.42.3.7:8090"*) pass "advertises the GUEST address, not loopback" ;;
  *) fail "advertises the guest address" "$(echo "$out" | grep -i advertise | head -2)" ;;
esac
case "$out" in
  *"--internal-listen 0.0.0.0:8090"*) pass "binds the peer port so the advertised address is reachable" ;;
  *) fail "binds 0.0.0.0" "$(echo "$out" | grep -i internal | head -2)" ;;
esac

# (1) from the header: pt-base guests come up with eth0 DOWN, and the MAC is the
# only place the CP-assigned address can be recovered from.
out=$(run_boot "" "02:42:00:00:2a:0b" CELLD_BUCKET=s3://b AWS_ACCESS_KEY_ID=k)
case "$out" in
  *"eth0 -> 10.42.42.11"*) pass "derives the address from the MAC when eth0 is unconfigured" ;;
  *) fail "derives 10.42.42.11 from 02:42:00:00:2a:0b" "$(echo "$out" | head -4)" ;;
esac
case "$out" in
  *"--advertise 10.42.42.11:8090"*) pass "advertises the derived address too" ;;
  *) fail "advertises the derived address" "$(echo "$out" | grep -i advertise | head -1)" ;;
esac

# No address at all: advertising something unreachable would be worse than
# admitting the node is loopback-only, so it must fall back and SAY SO.
out=$(run_boot "" "00:00:00:00:00:00" CELLD_BUCKET=s3://b AWS_ACCESS_KEY_ID=k)
case "$out" in
  *"--advertise 127.0.0.1:8090"*) pass "falls back to loopback when there is no address" ;;
  *) fail "loopback fallback" "$(echo "$out" | grep -i advertise | head -1)" ;;
esac
case "$out" in
  *"WARN peering on loopback only"*) pass "warns that it is loopback-only" ;;
  *) fail "warns on loopback fallback" "$(echo "$out" | head -5)" ;;
esac

# The escape hatch, for a host whose peer allowlist is not in place.
out=$(run_boot "10.42.3.7/16" "02:42:00:00:03:07" CELLD_BUCKET=s3://b AWS_ACCESS_KEY_ID=k CELLD_CROSS_VM=0)
case "$out" in
  *"--advertise 127.0.0.1:8090"*) pass "CELLD_CROSS_VM=0 forces loopback" ;;
  *) fail "CELLD_CROSS_VM=0" "$(echo "$out" | grep -i advertise | head -1)" ;;
esac

# (6) THE 36x ONE, widened: a node id must be unique across the ORG's fleet, not
# merely within one guest, or two sandboxes evict each other as gray followers.
out=$(run_boot "10.42.3.7/16" "02:42:00:00:03:07" CELLD_BUCKET=s3://b AWS_ACCESS_KEY_ID=k)
case "$out" in
  *"CELLD_NODE_ENV: 10-42-3-7-0"*) pass "node id falls back to the guest address outside Platinum" ;;
  *) fail "node id fallback" "$(echo "$out" | grep NODE_ENV | head -1)" ;;
esac

# THAT FALLBACK IS ONLY UNIQUE WITHIN ONE HOST, and this case used to be named
# "so two sandboxes cannot collide", which is not true and is the failure it was
# supposed to be guarding.
#
# The agent's IP allocator is a per-process pool over 10.42.0.0/16 whose offset
# defaults to 0, so every host starts at 10.42.1.1 and hands out the same
# addresses in the same order. The celld fleet registry is per ORG in the shared
# bucket prefix and spans every host. One org's two cells on two hosts would
# both be 10.42.1.1 -> both "10-42-1-1-0" -> mutual eviction, fleet acks down to
# bucket acks, ~4ms writes becoming ~165ms, with only a WARN.
#
# So the HOST supplies CELLD_NODE_PREFIX from the sandbox id, and what this
# actually has to prove is that the script prefers it over the address.
out=$(run_boot "10.42.1.1/16" "02:42:00:00:01:01" CELLD_BUCKET=s3://b AWS_ACCESS_KEY_ID=k \
      CELLD_NODE_PREFIX=sbx-01JABC)
case "$out" in
  *"CELLD_NODE_ENV: sbx-01JABC-0"*) pass "CELLD_NODE_PREFIX from the host wins over the guest address" ;;
  *) fail "node prefix override" "$(echo "$out" | grep NODE_ENV | head -1)" ;;
esac

# And the two colliding hosts, side by side: same address, different sandbox,
# different node id. This is the property the fleet registry actually needs.
a=$(run_boot "10.42.1.1/16" "02:42:00:00:01:01" CELLD_BUCKET=s3://b AWS_ACCESS_KEY_ID=k \
     CELLD_NODE_PREFIX=sbx-onhostA | grep "CELLD_NODE_ENV:" | head -1)
b=$(run_boot "10.42.1.1/16" "02:42:00:00:01:01" CELLD_BUCKET=s3://b AWS_ACCESS_KEY_ID=k \
     CELLD_NODE_PREFIX=sbx-onhostB | grep "CELLD_NODE_ENV:" | head -1)
if [ -n "$a" ] && [ "$a" != "$b" ]; then
  pass "two hosts that hand out the SAME guest address still get distinct node ids"
else
  fail "cross-host node id collision" "A=$a B=$b"
fi

# One node per microVM is the durable default: two in one guest share a failure
# domain and lost 37.2% of ACKNOWLEDGED writes on a SIGKILL to both.
out=$(run_boot "10.42.3.7/16" "02:42:00:00:03:07" CELLD_BUCKET=s3://b AWS_ACCESS_KEY_ID=k)
n=$(echo "$out" | grep -c "CELLD_ARGV:")
[ "$n" = "1" ] && pass "starts ONE node by default" || fail "one node by default" "started $n"

out=$(run_boot "10.42.3.7/16" "02:42:00:00:03:07" CELLD_BUCKET=s3://b AWS_ACCESS_KEY_ID=k CELLD_NODES=2)
n=$(echo "$out" | grep -c "CELLD_ARGV:")
[ "$n" = "2" ] && pass "CELLD_NODES=2 still starts two" || fail "CELLD_NODES=2" "started $n"

# celld's ArrayBuffer budget (half the memory) and memory guard (85%) are per
# process: two nodes in one guest split them, one node keeps celld's defaults,
# and a value the cell's env sets wins.
mem=$(echo "$out" | grep "CELLD_MEM:" | sort -u)
if [ -r /proc/meminfo ]; then
  MB=$(awk '/^MemTotal:/ {print int($2 / 1024)}' /proc/meminfo)
  LINE=$((MB * 85 / 100)); [ $((MB - 384)) -lt "$LINE" ] && LINE=$((MB - 384))
  want="CELLD_MEM: ab=$((MB / 2 / 2)) guard=$((LINE / 2))"
  [ "$mem" = "$want" ] && pass "two nodes split the memory limits ($want)" || fail "two nodes split the memory limits" "got '$mem', want '$want'"
  out=$(run_boot "10.42.3.7/16" "02:42:00:00:03:07" CELLD_BUCKET=s3://b AWS_ACCESS_KEY_ID=k CELLD_NODES=2 CELLD_MEMORY_LIMIT_MB=500)
  case "$(echo "$out" | grep "CELLD_MEM:" | sort -u)" in
    *"guard=500") pass "a memory limit the cell sets is kept with two nodes" ;;
    *) fail "a memory limit the cell sets is kept" "$(echo "$out" | grep "CELLD_MEM:" | sort -u)" ;;
  esac
fi
out=$(run_boot "10.42.3.7/16" "02:42:00:00:03:07" CELLD_BUCKET=s3://b AWS_ACCESS_KEY_ID=k)
[ "$(echo "$out" | grep "CELLD_MEM:")" = "CELLD_MEM: ab=<unset> guard=<unset>" ] && pass "one node leaves the memory limits to celld" || fail "one node leaves the memory limits to celld" "$(echo "$out" | grep "CELLD_MEM:")"

# Refuse rather than start something that cannot work.
out=$(run_boot "10.42.3.7/16" "02:42:00:00:03:07" AWS_ACCESS_KEY_ID=k)
case "$out" in
  *"CELLD_ARGV:"*) fail "refuses without a bucket" "started anyway" ;;
  *) pass "refuses to start without CELLD_BUCKET" ;;
esac

# The spec embeds this script base64'd. A drift means the template ships one
# version while the repo reviews another — invisible in a diff.
EMBEDDED=$(python3 -c "
import json,base64,sys
d=json.load(open('$HERE/../pt-celld.spec.json'))
for s in d['steps']:
    if s.get('op')=='copy' and s.get('dst','').endswith('celld-boot'):
        sys.stdout.write(base64.b64decode(s['content_b64']).decode()); break
")
if [ "$EMBEDDED" = "$(cat "$SCRIPT")" ]; then
  pass "pt-celld.spec.json embeds THIS script, byte for byte"
else
  fail "spec embeds this script" "the embedded copy has drifted from celld-boot.sh"
fi

# THE TEMPLATE MUST PIN celld, and this is not a style preference.
#
# What the platform claims about cells is measured against ONE celld: 0.6.2,
# on dev hosts, by verify/workers-parity (the payload signature style the
# gateway assumes, the S3 verbs it forwards, the env names celld refuses at
# startup, the --advertise/--internal-listen flags celld-boot.sh passes).
# celld is PRE-1.0 — none of that is API, and 0.3 -> 0.6 broke three of them.
#
# The install step used to fetch releases/latest. v0.4.0 is already published,
# so the first template build would have shipped a version nobody verified,
# into the tenant boundary, with no change in this repo.
install_cmd=$(python3 -c "
import json
d = json.load(open('$HERE/../pt-celld.spec.json'))
print(next((s.get('cmd','') for s in d['steps'] if s.get('op') == 'run'), ''))
")
case "$install_cmd" in
  *releases/latest*) fail "celld version pin" "the install step still fetches releases/latest" ;;
  *"V=v0.6.3"*)      pass "the template pins the celld version it was measured against" ;;
  *)                 fail "celld version pin" "no pinned version found in the install step" ;;
esac

case "$install_cmd" in
  *sha256sum*-c*) pass "the celld download is checksum-verified, not trusted" ;;
  *)              fail "celld checksum" "the install step does not verify a checksum" ;;
esac

case "$install_cmd" in
  *'--version | grep -qx "celld 0.6.3"'*) pass "the build fails if the binary is not the pinned version" ;;
  *)                                      fail "celld version assertion" "--version is not asserted" ;;
esac

# THE ENTRYPOINT MUST DIE WITH ITS NODE.
#
# celld runs in the BACKGROUND and this script used to end in `tail -f
# /dev/null`, so when celld exited — crash, OOM, or the ordinary no-deployment
# case (`read s3://.../deploy/current.json: no such key`) — PID 1 stayed up,
# invm-agent kept answering pings, and the control plane reported the sandbox
# `running`. Measured on dev 2026-08-29: two cells `state=running`, celld dead
# in both. The stubbed celld here exits immediately, which is exactly the case
# that used to be invisible — and the stubbed `tail` returning 0 is why this
# suite never caught it.
case "$(grep -c '^[[:space:]]*tail -f /dev/null' "$SCRIPT" || true)" in
  0) pass "the entrypoint does not block on tail -f /dev/null" ;;
  *) fail "entrypoint supervision" "still ends in tail -f /dev/null; a dead celld would be invisible" ;;
esac

# The stub node exits at once. The old contract took the entrypoint down "so
# the platform sees a dead cell" — and on dev (2026-09-05) the platform saw a
# `running` sandbox answering 502 for 95 minutes. The node is RESTARTED now.
# NOT SOONER THAN ONE LEASE LIFETIME: upstream's supervisor contract. The
# default lease is celld's CELLD_TTL_MS=10000, so the first wait is 11 s.
out=$(RUN_BOOT_WAIT_FOR="restarting in" run_boot "10.42.3.7/16" "02:42:00:00:03:07" CELLD_BUCKET=s3://b AWS_ACCESS_KEY_ID=k)
case "$out" in
  *"EXITED rc=0 — restarting in 11s"*) pass "a node that exits waits out a whole lease (11 s at celld's default TTL) before it is restarted" ;;
  *) fail "restart waits a lease" "$(echo "$out" | grep -E 'EXITED|restart' | tail -2 | tr '\n' ' ')" ;;
esac
# The wait follows the lease celld is actually configured with — and a short
# one is how the rest of this suite observes a restart without waiting 11 s.
out=$(RUN_BOOT_WAIT_PIDS=2 run_boot "10.42.3.7/16" "02:42:00:00:03:07" CELLD_BUCKET=s3://b AWS_ACCESS_KEY_ID=k CELLD_TTL_MS=900)
case "$out" in
  *"EXITED rc=0 — restarting in 2s"*) pass "a node that exits is logged with its exit code and restarted after its lease (CELLD_TTL_MS=900 -> 2 s)" ;;
  *) fail "dead node restart" "$(echo "$out" | grep -E 'EXITED|restart' | tail -2 | tr '\n' ' ')" ;;
esac
n=$(echo "$out" | grep -c "CELLD_ARGV:")
[ "$n" -ge 2 ] && pass "…and the restarted node ran with the same argv (${n} starts observed)" || fail "restarted node ran" "starts: $n"
case "$out" in
  *"failing the entrypoint"*) fail "entrypoint stays up" "the entrypoint still exits on a node death" ;;
  *) pass "the entrypoint never exits on a node death — a sandbox is not left running with nothing on :8080" ;;
esac

# SCALE-TO-ZERO RIDES ON ONE ENV VAR REACHING celld. The template sets
# CELLD_IDLE_EVICT_S (300 on the platform, #872); the entrypoint must hand it to
# the node untouched — and must not invent one when the template sets none.
# Measured live on dev 2026-09-05 (330 s idle → rebuilt); this is the repo's
# claim that the path between the template and the node stays open.
out=$(run_boot "10.42.3.7/16" "02:42:00:00:03:07" CELLD_BUCKET=s3://b AWS_ACCESS_KEY_ID=k CELLD_IDLE_EVICT_S=300)
case "$out" in
  *"CELLD_IDLE_EVICT_S: 300"*) pass "the template's CELLD_IDLE_EVICT_S reaches celld unchanged — idle eviction is the template's decision" ;;
  *) fail "idle-evict env passthrough" "$(echo "$out" | grep IDLE_EVICT | head -1)" ;;
esac
out=$(run_boot "10.42.3.7/16" "02:42:00:00:03:07" CELLD_BUCKET=s3://b AWS_ACCESS_KEY_ID=k)
case "$out" in
  *"CELLD_IDLE_EVICT_S: <unset>"*) pass "and without one the entrypoint sets none of its own (celld's default: never evict idle)" ;;
  *) fail "no invented idle policy" "$(echo "$out" | grep IDLE_EVICT | head -1)" ;;
esac

# A HOST STOP IS NOT A CRASH. celld-stop drops the marker and SIGTERMs the
# node; the clean exit that follows must not be "restarted" while the host is
# taking the VM down — a restarted node would re-acquire the leases the
# handoff just released.
out=$(RUN_BOOT_WAIT_FOR="during a host stop" run_boot "10.42.3.7/16" "02:42:00:00:03:07" CELLD_BUCKET=s3://b AWS_ACCESS_KEY_ID=k CELLD_TTL_MS=900 STUB_STOPS_HOST=1)
case "$out" in
  *"during a host stop — not restarting"*) pass "a node that exits during a host stop is not restarted" ;;
  *) fail "host stop is not a crash" "$(echo "$out" | grep -E 'EXITED|exited|restart' | tail -2 | tr '\n' ' ')" ;;
esac
[ "$(echo "$out" | grep -c "CELLD_ARGV:")" -eq 1 ] && pass "…and it was started exactly once" || fail "not restarted" "starts: $(echo "$out" | grep -c "CELLD_ARGV:")"
# A stop that lands DURING the restart backoff. The node crashed (no marker), the
# supervisor chose to restart it and sleeps out the backoff (4 s at a 3 s lease);
# celld-stop drops the marker 1.5 s after that decision and snapshots the nodes
# without this one. The supervisor must look again after the sleep.
out=$(RUN_BOOT_WAIT_FOR="began during the backoff" run_boot "10.42.3.7/16" "02:42:00:00:03:07" CELLD_BUCKET=s3://b AWS_ACCESS_KEY_ID=k CELLD_TTL_MS=3000 STUB_STOPS_HOST_AFTER=3.5)
case "$out" in
  *"began during the backoff — not restarting"*) pass "a stop that lands during the restart backoff is honoured after the sleep" ;;
  *) fail "stop during backoff" "$(echo "$out" | grep -E 'EXITED|exited|restart|backoff' | tail -2 | tr '\n' ' ')" ;;
esac
[ "$(echo "$out" | grep -c "CELLD_ARGV:")" -eq 1 ] && pass "…and the crashed node was not started again" || fail "not restarted after a stop in the backoff" "starts: $(echo "$out" | grep -c "CELLD_ARGV:")"
# The rootfs outlives a stop, so the LAST stop's marker is still there at the
# next boot; it must not suppress this boot's crash restarts.
out=$(PRE_STOP_MARKER=1 RUN_BOOT_WAIT_PIDS=2 run_boot "10.42.3.7/16" "02:42:00:00:03:07" CELLD_BUCKET=s3://b AWS_ACCESS_KEY_ID=k CELLD_TTL_MS=900)
[ "$(echo "$out" | grep -c "CELLD_ARGV:")" -ge 2 ] && pass "a stop marker left by the previous stop does not disable restarts after the next boot" || fail "stale stop marker cleared" "$(echo "$out" | grep -E 'EXITED|exited' | tail -2 | tr '\n' ' ')"

# celld 0.5+ refuses to START with any CELLD_VAR_* set. Hosts older than this
# template inject six for the retired R2 shim; the entrypoint drops exactly
# those, and leaves a user's own to fail loudly (upstream: a silently dropped
# var "reads inside a Worker as a missing secret with nothing in the log").
out=$(run_boot "10.42.3.7/16" "02:42:00:00:03:07" CELLD_BUCKET=s3://b AWS_ACCESS_KEY_ID=k \
  CELLD_VAR_PT_S3_ENDPOINT=e CELLD_VAR_PT_S3_ACCESS_KEY_ID=a CELLD_VAR_PT_S3_SECRET_ACCESS_KEY=s \
  CELLD_VAR_PT_S3_REGION=r CELLD_VAR_PT_S3_BUCKET=b CELLD_VAR_PT_S3_PREFIX=p CELLD_VAR_MINE=x)
case "$out" in
  *"CELLD_VARS: CELLD_VAR_MINE "*) pass "the host-injected CELLD_VAR_PT_S3_* are dropped and a user's CELLD_VAR_* is not" ;;
  *) fail "CELLD_VAR_* handling" "$(echo "$out" | grep CELLD_VARS | head -1)" ;;
esac
case "$out" in
  *"dropped host-injected CELLD_VAR_PT_S3_SECRET_ACCESS_KEY"*) pass "…and the drop is logged by name" ;;
  *) fail "drop is logged" "$(echo "$out" | grep dropped | head -1)" ;;
esac

# One working directory per node, the same one on every restart (celld's own
# default is a fresh $TMPDIR/celld-<pid> each time).
out=$(run_boot "10.42.3.7/16" "02:42:00:00:03:07" CELLD_BUCKET=s3://b AWS_ACCESS_KEY_ID=k CELLD_NODES=2)
w0=$(echo "$out" | grep -o 'CELLD_WATCH: [^ ]*node-0' | head -1); w1=$(echo "$out" | grep -o 'CELLD_WATCH: [^ ]*node-1' | head -1)
[ -n "$w0" ] && [ -n "$w1" ] && pass "each node gets its own stable CELLD_WATCH (node-0, node-1)" || fail "per-node CELLD_WATCH" "$(echo "$out" | grep CELLD_WATCH | tr '\n' ' ')"

# A WORKER CANNOT FILL THE DISK THROUGH ITS LOGS. celld prints console.log on
# stdout and start_node appends that to celld-0.log; one request wrote 2 GiB in
# 15 s. Past CELLD_LOG_MAX_MB the last CELLD_LOG_MAX_MB go to celld-0.log.1 and
# the log starts again, and the watcher does not outlive the supervisor.
out=$(RUN_BOOT_WAIT_FOR="passed 1 MiB" RUN_BOOT_LS=1 run_boot "10.42.3.7/16" "02:42:00:00:03:07" CELLD_BUCKET=s3://b AWS_ACCESS_KEY_ID=k CELLD_LOG_MAX_MB=1 STUB_LOG_MB=3)
case "$out" in
  *"celld-0.log passed 1 MiB: its last 1 MiB are in celld-0.log.1"*) pass "a node log past CELLD_LOG_MAX_MB is cut, and says where its last MiB went" ;;
  *) fail "log cap" "$(echo "$out" | grep -E 'LOGSIZE|passed' | tr '\n' ' ')" ;;
esac
cur=$(echo "$out" | sed -n 's/^LOGSIZE celld-0.log //p'); old=$(echo "$out" | sed -n 's/^LOGSIZE celld-0.log.1 //p')
if [ -n "$cur" ] && [ -n "$old" ] && [ "$cur" -le 1048576 ] && [ "$old" -ge 1048576 ] && [ "$old" -lt $((1048576 + 65536)) ]; then
  pass "…the log is back under the cap and the kept copy holds its last 1 MiB ($cur and $old bytes)"
else fail "log cap sizes" "celld-0.log=${cur:-missing} celld-0.log.1=${old:-missing} (3 MiB written, cap 1 MiB)"; fi
case "$out" in
  *LEFTOVER*) fail "the log cap ends with the supervisor" "$(echo "$out" | grep LEFTOVER)" ;;
  *) pass "…and the cap loop ends with the supervisor" ;;
esac
out=$(STUB_DOCKERD=1 run_boot "10.42.3.7/16" "02:42:00:00:03:07" CELLD_BUCKET=s3://b AWS_ACCESS_KEY_ID=k)
case "$out" in
  *"DOCKERD_ARGV:"*"--log-opt max-size=16m --log-opt max-file=2"*) pass "a container's own log is capped by the engine (16 MiB in 2 files)" ;;
  *) fail "container log cap" "$(echo "$out" | grep DOCKERD_ARGV | head -1)" ;;
esac

# CONTAINERS: an engine in the guest when the template ships one, up BEFORE
# celld so a cell's first ctx.container.start() finds the socket, and handed to
# celld by DOCKER_HOST. Without one, nothing about the boot changes.
out=$(STUB_DOCKERD=1 run_boot "10.42.3.7/16" "02:42:00:00:03:07" CELLD_BUCKET=s3://b AWS_ACCESS_KEY_ID=k)
case "$out" in
  *"container engine ready"*) pass "a template with dockerd starts it and waits for its socket" ;;
  *) fail "container engine" "$(echo "$out" | grep -i -E 'docker|container' | head -2 | tr '\n' ' ')" ;;
esac
case "$out" in
  *"CELLD_DOCKER_HOST: unix://"*"/docker.sock"*) pass "…and celld is handed the engine by DOCKER_HOST" ;;
  *) fail "DOCKER_HOST reaches celld" "$(echo "$out" | grep CELLD_DOCKER_HOST | head -1)" ;;
esac
eng=$(echo "$out" | grep -n "container engine ready" | head -1 | cut -d: -f1); node=$(echo "$out" | grep -n "\[boot\] node " | head -1 | cut -d: -f1)
[ -n "$eng" ] && [ -n "$node" ] && [ "$eng" -lt "$node" ] && pass "…and the engine is up before the first node starts" || fail "engine before celld" "engine line $eng, node line $node"
out=$(STUB_DOCKERD=1 run_boot "10.42.3.7/16" "02:42:00:00:03:07" CELLD_BUCKET=s3://b AWS_ACCESS_KEY_ID=k CELLD_CONTAINERS=0)
case "$out" in
  *"DOCKERD_ARGV"*|*"container engine"*) fail "CELLD_CONTAINERS=0" "dockerd was started anyway" ;;
  *) pass "CELLD_CONTAINERS=0 keeps the engine off" ;;
esac
out=$(run_boot "10.42.3.7/16" "02:42:00:00:03:07" CELLD_BUCKET=s3://b AWS_ACCESS_KEY_ID=k)
case "$out" in
  *"CELLD_DOCKER_HOST: <unset>"*) pass "a template without dockerd boots exactly as before (no engine, no DOCKER_HOST)" ;;
  *) fail "no engine, no change" "$(echo "$out" | grep -E 'CELLD_DOCKER_HOST|container' | head -2 | tr '\n' ' ')" ;;
esac

exit $FAILED
