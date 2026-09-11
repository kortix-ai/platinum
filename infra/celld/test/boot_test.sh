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
  chmod +x "$dir/bin/ip" "$dir/bin/celld" "$dir/bin/tail" "$dir/bin/setsid"

  ( cd "$dir"
    export PATH="$dir/bin:$PATH"
    for kv in "$@"; do export "${kv?}"; done
    # The script logs under CELLD_LOG_DIR, which exists for exactly this.
    # The script SUPERVISES now (a node that exits is restarted with a backoff),
    # so it never returns on its own: run it in the background, wait for the
    # stub node's argv to land in celld-0.log, then stop the supervisor. The
    # decisions under test are all made before the first node starts.
    CELLD_LOG_DIR="$dir/var/log" CELLD_NET_SYSFS="$dir/sys" sh "$SCRIPT" >/dev/null 2>&1 &
    # Wait for every node of the boot to have been started ("node(s) started"),
    # or — when a case sets RUN_BOOT_WAIT_PIDS=N — for N node-start lines, which
    # is how a case observes a RESTART. A script that refused to start (no
    # bucket) is gone at once; do not sit out the timeout for it.
    local boot=$! i=0
    while [ "$i" -lt 150 ] && kill -0 "$boot" 2>/dev/null; do
      if [ -n "${RUN_BOOT_WAIT_PIDS:-}" ]; then
        [ "$(grep -c 'pid=' "$dir/var/log/celld-boot.log" 2>/dev/null)" -ge "$RUN_BOOT_WAIT_PIDS" ] && break
      else
        grep -q "node(s) started" "$dir/var/log/celld-boot.log" 2>/dev/null && break
      fi
      sleep 0.1; i=$((i + 1))
    done
    sleep 0.3   # let the last-started stub node write its argv before the supervisor is stopped
    kill "$boot" 2>/dev/null; wait "$boot" 2>/dev/null || true
    cat "$dir/var/log/celld-boot.log" "$dir"/var/log/celld-*.log 2>/dev/null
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
# Every measurement in infra/celld/*.md is against celld 0.3.0: the payload
# signature style the gateway assumes, the exact degrade strings the live tests
# grep for, the --advertise/--internal-listen flags celld-boot.sh passes, the
# write-all ack tier. celld is PRE-1.0 — none of that is API.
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
  *"V=v0.3.0"*)      pass "the template pins the celld version it was measured against" ;;
  *)                 fail "celld version pin" "no pinned version found in the install step" ;;
esac

case "$install_cmd" in
  *sha256sum*-c*) pass "the celld download is checksum-verified, not trusted" ;;
  *)              fail "celld checksum" "the install step does not verify a checksum" ;;
esac

case "$install_cmd" in
  *'--version | grep -qx "celld 0.3.0"'*) pass "the build fails if the binary is not the pinned version" ;;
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
out=$(RUN_BOOT_WAIT_PIDS=2 run_boot "10.42.3.7/16" "02:42:00:00:03:07" CELLD_BUCKET=s3://b AWS_ACCESS_KEY_ID=k)
case "$out" in
  *"EXITED rc=0 — restarting in 1s"*) pass "a node that exits is logged with its exit code and restarted after the first backoff" ;;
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

exit $FAILED
