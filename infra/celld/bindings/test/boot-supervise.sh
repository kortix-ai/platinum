#!/usr/bin/env bash
# THE CELL'S ENTRYPOINT SUPERVISES ITS NODE — a celld that exits is started again.
#
# dev, 2026-09-05: a cell's celld self-fenced (rc=3) after a ~2 s S3-gateway blink
# during a host-agent deploy; celld-boot.sh exited "so the platform sees a dead
# cell", the platform saw nothing, and the sandbox stayed `running` for 95
# minutes answering 502. Every claim here runs the REAL celld-boot.sh in a Linux
# container with a fake `celld` that exits 3 twice and then lives.
#
# EXPECTED_PASSES=12
set -u
cd "$(dirname "$0")/../.."   # infra/celld
PASS=0; FAIL=0
pass() { echo "  PASS $1"; PASS=$((PASS+1)); }
fail() { echo "  FAIL $1"; FAIL=$((FAIL+1)); }
command -v docker >/dev/null || { echo "  FAIL docker is required (the entrypoint uses setsid/ip; macOS has neither)"; exit 1; }
OUT=$(docker run --rm -v "$PWD/celld-boot.sh:/celld-boot.sh:ro" alpine:3.20 sh -c '
set -u
mkdir -p /w/bin /w/log /w/sys /w/state
cat > /w/bin/celld <<"EOF"
#!/bin/sh
# The node: records every start and its args; exits 3 (SELF-FENCE) on runs 1-2, lives from run 3.
n=$(cat /w/state/runs 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > /w/state/runs
echo "$*" > "/w/state/args.$n"
if [ "$n" -le 2 ]; then sleep 0.3; exit 3; fi
exec sleep 3600
EOF
chmod +x /w/bin/celld
export PATH=/w/bin:$PATH CELLD_LOG_DIR=/w/log CELLD_NET_SYSFS=/w/sys CELLD_BUCKET=b AWS_ACCESS_KEY_ID=k CELLD_CROSS_VM=0
sh /celld-boot.sh & BOOT=$!
sleep 16
echo "runs=$(cat /w/state/runs)"
echo "boot_alive=$(kill -0 $BOOT 2>/dev/null && echo yes || echo no)"
echo "same_args=$(cmp -s /w/state/args.1 /w/state/args.3 && echo yes || echo no)"
echo "args1=$(cat /w/state/args.1)"
echo "--- log"; cat /w/log/celld-boot.log
kill $BOOT 2>/dev/null; pkill -f "sleep 3600" 2>/dev/null; true
' 2>&1)
echo "$OUT" | sed 's/^/    | /' | head -40
runs=$(echo "$OUT" | sed -n 's/^runs=//p'); alive=$(echo "$OUT" | sed -n 's/^boot_alive=//p'); same=$(echo "$OUT" | sed -n 's/^same_args=//p')
[ "$runs" = "3" ] && pass "the node was started 3 times in 16 s: boot, restart after rc=3, restart after rc=3 again" || fail "runs=$runs (want 3)"
[ "$alive" = "yes" ] && pass "the entrypoint is still alive — it supervises instead of exiting 1 into a sandbox that stays running" || fail "the entrypoint exited"
echo "$OUT" | grep -q "EXITED rc=3 — restarting in 1s" && pass "the first exit is logged with its code and a 1 s backoff" || fail "no 'EXITED rc=3 — restarting in 1s' line"
echo "$OUT" | grep -q "restarting in 2s" && pass "the second exit doubles the backoff (2 s)" || fail "no 'restarting in 2s' line"
[ "$same" = "yes" ] && pass "a restarted node gets exactly the arguments the first one had (same listen/internal/advertise)" || fail "args differ between run 1 and run 3"
echo "$OUT" | grep -q -- "--listen 0.0.0.0:8080 --internal-listen 127.0.0.1:8090" && pass "and those are the real celld flags (listen :8080, internal :8090)" || fail "unexpected celld args: $(echo "$OUT" | sed -n 's/^args1=//p')"

# THE BACKOFF RESETS AFTER A MINUTE OF UPTIME — the one branch the run above never
# reaches. A node that crashed once, then lived 65 s, then crashed again must be
# restarted after 1 s, not after the doubled 2 s that a crash LOOP earns. Without
# the reset, every fence a cell ever suffers makes its next recovery slower.
OUT2=$(docker run --rm -v "$PWD/celld-boot.sh:/celld-boot.sh:ro" alpine:3.20 sh -c '
set -u
mkdir -p /w/bin /w/log /w/sys /w/state
cat > /w/bin/celld <<"EOF"
#!/bin/sh
n=$(cat /w/state/runs 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > /w/state/runs
case "$n" in 1) sleep 0.3; exit 3;; 2) sleep 65; exit 3;; *) exec sleep 3600;; esac
EOF
chmod +x /w/bin/celld
export PATH=/w/bin:$PATH CELLD_LOG_DIR=/w/log CELLD_NET_SYSFS=/w/sys CELLD_BUCKET=b AWS_ACCESS_KEY_ID=k CELLD_CROSS_VM=0
sh /celld-boot.sh & BOOT=$!
for i in $(seq 1 100); do [ "$(cat /w/state/runs 2>/dev/null || echo 0)" -ge 3 ] && break; sleep 1; done
sleep 1
echo "runs=$(cat /w/state/runs)"
echo "--- log"; grep -E "EXITED" /w/log/celld-boot.log
kill $BOOT 2>/dev/null; pkill -f "sleep 3600" 2>/dev/null; true
' 2>&1)
echo "$OUT2" | sed 's/^/    | /' | head -12
runs2=$(echo "$OUT2" | sed -n 's/^runs=//p')
[ "$runs2" = "3" ] && pass "crash, 65 s of uptime, crash: the node was started 3 times" || fail "runs=$runs2 (want 3)"
echo "$OUT2" | grep -E "restart #2" | grep -q "restarting in 1s" && pass "the second crash, after a minute of uptime, waits 1 s again — the backoff reset (a crash loop would have earned 2 s)" || fail "backoff did not reset: $(echo "$OUT2" | grep -E 'restart #2' | cut -c1-120)"

# THE BACKOFF CAPS AT 30 s. A node that never comes up must keep being retried
# (the bucket may be back any second) but not faster than every 30 s, and not
# ever slower: 1, 2, 4, 8, 16, then 30 — never 32. A crash loop is loud in the
# log, never hot, and never asleep for minutes.
OUT3=$(docker run --rm -v "$PWD/celld-boot.sh:/celld-boot.sh:ro" alpine:3.20 sh -c '
set -u
mkdir -p /w/bin /w/log /w/sys /w/state
printf "#!/bin/sh\nn=\$(cat /w/state/runs 2>/dev/null || echo 0); echo \$((n+1)) > /w/state/runs; exit 3\n" > /w/bin/celld
chmod +x /w/bin/celld
export PATH=/w/bin:$PATH CELLD_LOG_DIR=/w/log CELLD_NET_SYSFS=/w/sys CELLD_BUCKET=b AWS_ACCESS_KEY_ID=k CELLD_CROSS_VM=0
sh /celld-boot.sh & BOOT=$!
for i in $(seq 1 90); do grep -q "restarting in 30s" /w/log/celld-boot.log 2>/dev/null && break; sleep 1; done
sleep 1
echo "runs=$(cat /w/state/runs)"
echo "backoffs=$(grep -oE "restarting in [0-9]+s" /w/log/celld-boot.log | grep -oE "[0-9]+" | tr "\n" " ")"
kill $BOOT 2>/dev/null; true
' 2>&1)
echo "$OUT3" | sed 's/^/    | /' | tail -3
seq3=$(echo "$OUT3" | sed -n 's/^backoffs=//p' | sed 's/ *$//')
case "$seq3" in "1 2 4 8 16 30"*) pass "a node that never comes up is retried after 1, 2, 4, 8, 16 and then 30 s (measured: $seq3)" ;; *) fail "backoff sequence was '$seq3', want 1 2 4 8 16 30 …" ;; esac
echo "$seq3" | grep -qE "(^| )32( |$)" && fail "the backoff passed 30 s (saw 32 s) — the cap is gone" || pass "…and never 32 s: the cap holds"

# TWO NODES, THE RIGHT ONE RESTARTED. With CELLD_NODES=2 the supervisor tracks
# pids by index; a dead node 1 must come back as node 1 (listen :8081, internal
# :8091) while node 0 keeps its pid. Restarting it as node 0 would bind a second
# process to :8080 and leave :8081 dead — the bookkeeping bug this claims against.
OUT4=$(docker run --rm -v "$PWD/celld-boot.sh:/celld-boot.sh:ro" alpine:3.20 sh -c '
set -u
mkdir -p /w/bin /w/log /w/sys /w/state
cat > /w/bin/celld <<"EOF"
#!/bin/sh
# node 1 (listen :8081) exits once; everything else lives.
echo "$$ $*" >> /w/state/starts
case "$*" in *"--listen 0.0.0.0:8081"*) [ -f /w/state/died-once ] || { touch /w/state/died-once; sleep 0.3; exit 3; } ;; esac
exec sleep 3600
EOF
chmod +x /w/bin/celld
export PATH=/w/bin:$PATH CELLD_LOG_DIR=/w/log CELLD_NET_SYSFS=/w/sys CELLD_BUCKET=b AWS_ACCESS_KEY_ID=k CELLD_CROSS_VM=0 CELLD_NODES=2
sh /celld-boot.sh & BOOT=$!
for i in $(seq 1 30); do [ "$(wc -l < /w/state/starts 2>/dev/null || echo 0)" -ge 3 ] && break; sleep 1; done
sleep 1
echo "starts=$(wc -l < /w/state/starts)"
echo "restart_lines=$(grep -c "EXITED" /w/log/celld-boot.log)"
echo "restarted_index=$(grep -oE "node [0-9]+ \(pid" /w/log/celld-boot.log | head -1)"
echo "third_start_listen=$(sed -n 3p /w/state/starts | grep -oE "\-\-listen [^ ]+")"
echo "node0_starts=$(grep -c "listen 0.0.0.0:8080" /w/state/starts)"
kill $BOOT 2>/dev/null; pkill -f "sleep 3600" 2>/dev/null; true
' 2>&1)
echo "$OUT4" | sed 's/^/    | /' | tail -5
[ "$(echo "$OUT4" | sed -n 's/^starts=//p')" = "3" ] && pass "two nodes started, one died, exactly one was started again (3 starts)" || fail "starts=$(echo "$OUT4" | sed -n 's/^starts=//p') (want 3)"
echo "$OUT4" | grep -q "restarted_index=node 1 (pid" && echo "$OUT4" | grep -q "third_start_listen=--listen 0.0.0.0:8081" && [ "$(echo "$OUT4" | sed -n 's/^node0_starts=//p')" = "1" ] \
  && pass "the dead node came back as node 1 on :8081 and node 0 was never started again — the pid bookkeeping restarts the RIGHT node" \
  || fail "wrong node restarted: $(echo "$OUT4" | grep -E 'restarted_index|third_start_listen|node0_starts' | tr '\n' ' ')"

echo; echo "  celld-boot supervise: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
