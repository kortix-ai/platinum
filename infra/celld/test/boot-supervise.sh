#!/usr/bin/env bash
# THE CELL'S ENTRYPOINT SUPERVISES ITS NODE — a celld that exits is started again,
# and a celld the HOST is stopping is not.
#
# dev, 2026-09-05: a cell's celld self-fenced (rc=3) after a ~2 s S3-gateway blink
# during a host-agent deploy; celld-boot.sh exited "so the platform sees a dead
# cell", the platform saw nothing, and the sandbox stayed `running` for 95
# minutes answering 502. Every claim here runs the REAL celld-boot.sh (and
# celld-stop.sh) in a Linux container with a fake `celld`.
#
# The restart wait is one lease lifetime plus a second (upstream's supervisor
# contract), so the claims set CELLD_TTL_MS=900: a 2 s first wait, doubling to
# a 4x cap of 8 s — the same arithmetic as celld's default 10 s lease (11 s,
# capped at 44 s), at a speed a test can wait for.
#
#   bash infra/celld/test/boot-supervise.sh        (needs docker)
set -u
cd "$(dirname "$0")/.."   # infra/celld
PASS=0; FAIL=0
pass() { echo "  PASS $1"; PASS=$((PASS+1)); }
fail() { echo "  FAIL $1"; FAIL=$((FAIL+1)); }
command -v docker >/dev/null || { echo "  FAIL docker is required (the entrypoint uses setsid/ip; macOS has neither)"; exit 1; }
box() { docker run --rm -v "$PWD/celld-boot.sh:/celld-boot.sh:ro" -v "$PWD/celld-stop.sh:/celld-stop.sh:ro" alpine:3.20 sh -c "$1" 2>&1; }
ENV='export PATH=/w/bin:$PATH CELLD_LOG_DIR=/w/log CELLD_NET_SYSFS=/w/sys CELLD_BUCKET=b AWS_ACCESS_KEY_ID=k CELLD_CROSS_VM=0 CELLD_WATCH_ROOT=/w/watch CELLD_STOP_MARKER=/w/stop-marker'

OUT=$(box '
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
'"$ENV"' CELLD_TTL_MS=900
sh /celld-boot.sh & BOOT=$!
sleep 18
echo "runs=$(cat /w/state/runs)"
echo "boot_alive=$(kill -0 $BOOT 2>/dev/null && echo yes || echo no)"
echo "same_args=$(cmp -s /w/state/args.1 /w/state/args.3 && echo yes || echo no)"
echo "args1=$(cat /w/state/args.1)"
echo "--- log"; cat /w/log/celld-boot.log
kill $BOOT 2>/dev/null; pkill -f "sleep 3600" 2>/dev/null; true
')
echo "$OUT" | sed 's/^/    | /' | head -40
runs=$(echo "$OUT" | sed -n 's/^runs=//p'); alive=$(echo "$OUT" | sed -n 's/^boot_alive=//p'); same=$(echo "$OUT" | sed -n 's/^same_args=//p')
[ "$runs" = "3" ] && pass "the node was started 3 times: boot, restart after rc=3, restart after rc=3 again" || fail "runs=$runs (want 3)"
[ "$alive" = "yes" ] && pass "the entrypoint is still alive — it supervises instead of exiting 1 into a sandbox that stays running" || fail "the entrypoint exited"
echo "$OUT" | grep -q "EXITED rc=3 — restarting in 2s" && pass "the first exit is logged with its code and waits out the lease (2 s at CELLD_TTL_MS=900)" || fail "no 'EXITED rc=3 — restarting in 2s' line"
echo "$OUT" | grep -q "restarting in 4s" && pass "the second exit doubles the wait (4 s)" || fail "no 'restarting in 4s' line"
[ "$same" = "yes" ] && pass "a restarted node gets exactly the arguments the first one had (same listen/internal/advertise)" || fail "args differ between run 1 and run 3"
echo "$OUT" | grep -q -- "--listen 0.0.0.0:8080 --internal-listen 127.0.0.1:8090" && pass "and those are the real celld flags (listen :8080, internal :8090)" || fail "unexpected celld args: $(echo "$OUT" | sed -n 's/^args1=//p')"

# AT CELLD'S OWN DEFAULT LEASE the first wait is 11 s: never sooner than the
# 10 s a fenced node's lease takes to lapse. Only the decision is checked.
OUT0=$(box '
mkdir -p /w/bin /w/log /w/sys
printf "#!/bin/sh\nexit 3\n" > /w/bin/celld; chmod +x /w/bin/celld
'"$ENV"'
sh /celld-boot.sh & BOOT=$!
for i in $(seq 1 30); do grep -q "restarting in" /w/log/celld-boot.log 2>/dev/null && break; sleep 0.5; done
grep -oE "restarting in [0-9]+s" /w/log/celld-boot.log | head -1
kill $BOOT 2>/dev/null; true
')
echo "$OUT0" | grep -q "restarting in 11s" && pass "at the default 10 s lease the first restart waits 11 s" || fail "default-lease wait: $(echo "$OUT0" | tail -1)"

# THE BACKOFF RESETS AFTER A MINUTE OF UPTIME. A node that crashed once, then
# lived 65 s, then crashed again waits the short lease again, not the doubled
# wait a crash LOOP earns — or every fence a cell suffers slows the next one.
OUT2=$(box '
set -u
mkdir -p /w/bin /w/log /w/sys /w/state
cat > /w/bin/celld <<"EOF"
#!/bin/sh
n=$(cat /w/state/runs 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > /w/state/runs
case "$n" in 1) sleep 0.3; exit 3;; 2) sleep 65; exit 3;; *) exec sleep 3600;; esac
EOF
chmod +x /w/bin/celld
'"$ENV"' CELLD_TTL_MS=900
sh /celld-boot.sh & BOOT=$!
for i in $(seq 1 100); do [ "$(cat /w/state/runs 2>/dev/null || echo 0)" -ge 3 ] && break; sleep 1; done
sleep 1
echo "runs=$(cat /w/state/runs)"
echo "--- log"; grep -E "EXITED" /w/log/celld-boot.log
kill $BOOT 2>/dev/null; pkill -f "sleep 3600" 2>/dev/null; true
')
echo "$OUT2" | sed 's/^/    | /' | head -12
runs2=$(echo "$OUT2" | sed -n 's/^runs=//p')
[ "$runs2" = "3" ] && pass "crash, 65 s of uptime, crash: the node was started 3 times" || fail "runs=$runs2 (want 3)"
echo "$OUT2" | grep -E "restart #2" | grep -q "restarting in 2s" && pass "the second crash, after a minute of uptime, waits the lease again — the backoff reset (a crash loop would have earned 4 s)" || fail "backoff did not reset: $(echo "$OUT2" | grep -E 'restart #2' | cut -c1-120)"

# THE BACKOFF CAPS AT FOUR LEASES. A node that never comes up keeps being
# retried (the bucket may be back any second) — 2, 4, 8, then 8 — never 16.
OUT3=$(box '
set -u
mkdir -p /w/bin /w/log /w/sys /w/state
printf "#!/bin/sh\nn=\$(cat /w/state/runs 2>/dev/null || echo 0); echo \$((n+1)) > /w/state/runs; exit 3\n" > /w/bin/celld
chmod +x /w/bin/celld
'"$ENV"' CELLD_TTL_MS=900
sh /celld-boot.sh & BOOT=$!
for i in $(seq 1 90); do [ "$(grep -c "restarting in 8s" /w/log/celld-boot.log 2>/dev/null)" -ge 2 ] && break; sleep 1; done
sleep 1
echo "backoffs=$(grep -oE "restarting in [0-9]+s" /w/log/celld-boot.log | grep -oE "[0-9]+" | tr "\n" " ")"
kill $BOOT 2>/dev/null; true
')
seq3=$(echo "$OUT3" | sed -n 's/^backoffs=//p' | sed 's/ *$//')
case "$seq3" in "2 4 8 8"*) pass "a node that never comes up is retried after 2, 4, 8 and then 8 s (measured: $seq3)" ;; *) fail "backoff sequence was '$seq3', want 2 4 8 8 …" ;; esac
echo "$seq3" | grep -qE "(^| )16( |$)" && fail "the backoff passed four leases (saw 16 s) — the cap is gone" || pass "…and never 16 s: the cap holds"

# TWO NODES, THE RIGHT ONE RESTARTED. A dead node 1 must come back as node 1
# (listen :8081) while node 0 keeps its pid — restarting it as node 0 would bind
# a second process to :8080 and leave :8081 dead.
OUT4=$(box '
set -u
mkdir -p /w/bin /w/log /w/sys /w/state
cat > /w/bin/celld <<"EOF"
#!/bin/sh
echo "$$ $*" >> /w/state/starts
case "$*" in *"--listen 0.0.0.0:8081"*) [ -f /w/state/died-once ] || { touch /w/state/died-once; sleep 0.3; exit 3; } ;; esac
exec sleep 3600
EOF
chmod +x /w/bin/celld
'"$ENV"' CELLD_TTL_MS=900 CELLD_NODES=2
sh /celld-boot.sh & BOOT=$!
for i in $(seq 1 30); do [ "$(wc -l < /w/state/starts 2>/dev/null || echo 0)" -ge 3 ] && break; sleep 1; done
sleep 1
echo "starts=$(wc -l < /w/state/starts)"
echo "restarted_index=$(grep -oE "node [0-9]+ \(pid" /w/log/celld-boot.log | head -1)"
echo "third_start_listen=$(sed -n 3p /w/state/starts | grep -oE "\-\-listen [^ ]+")"
echo "node0_starts=$(grep -c "listen 0.0.0.0:8080" /w/state/starts)"
kill $BOOT 2>/dev/null; pkill -f "sleep 3600" 2>/dev/null; true
')
echo "$OUT4" | sed 's/^/    | /' | tail -4
[ "$(echo "$OUT4" | sed -n 's/^starts=//p')" = "3" ] && pass "two nodes started, one died, exactly one was started again (3 starts)" || fail "starts=$(echo "$OUT4" | sed -n 's/^starts=//p') (want 3)"
echo "$OUT4" | grep -q "restarted_index=node 1 (pid" && echo "$OUT4" | grep -q "third_start_listen=--listen 0.0.0.0:8081" && [ "$(echo "$OUT4" | sed -n 's/^node0_starts=//p')" = "1" ] \
  && pass "the dead node came back as node 1 on :8081 and node 0 was never started again — the pid bookkeeping restarts the RIGHT node" \
  || fail "wrong node restarted: $(echo "$OUT4" | grep -E 'restarted_index|third_start_listen|node0_starts' | tr '\n' ' ')"

# A HOST STOP IS NOT A CRASH. celld-stop drops the marker and asks the node to
# leave; the node's clean exit must NOT be undone by a restart while the host
# takes the VM down. This node exits on SIGTERM like celld's handoff does.
NODE_TERM='cat > /w/bin/celld <<"EOF"
#!/bin/sh
n=$(cat /w/state/runs 2>/dev/null || echo 0); echo $((n+1)) > /w/state/runs
trap "echo term >> /w/state/signals; exit 0" TERM
while :; do sleep 0.2; done
EOF
chmod +x /w/bin/celld'
OUT5=$(box '
set -u
mkdir -p /w/bin /w/log /w/sys /w/state
'"$NODE_TERM"'
'"$ENV"' CELLD_TTL_MS=900
sh /celld-boot.sh & BOOT=$!
sleep 3
sh /celld-stop.sh 10 handoff; echo "stop_rc=$?"
sleep 9
echo "runs=$(cat /w/state/runs)"
echo "signals=$(cat /w/state/signals 2>/dev/null)"
echo "--- log"; grep -E "stop|exited|EXITED" /w/log/celld-boot.log
kill $BOOT 2>/dev/null; true
')
echo "$OUT5" | sed 's/^/    | /' | tail -6
[ "$(echo "$OUT5" | sed -n 's/^stop_rc=//p')" = "0" ] && pass "celld-stop (handoff) returned 0: every node exited inside the grace" || fail "celld-stop rc=$(echo "$OUT5" | sed -n 's/^stop_rc=//p')"
[ "$(echo "$OUT5" | sed -n 's/^signals=//p')" = "term" ] && pass "handoff is SIGTERM — celld's graceful path" || fail "signals: $(echo "$OUT5" | sed -n 's/^signals=//p')"
[ "$(echo "$OUT5" | sed -n 's/^runs=//p')" = "1" ] && echo "$OUT5" | grep -q "during a host stop — not restarting" \
  && pass "the stopped node was not restarted, and the supervisor said why" \
  || fail "restarted during a host stop: runs=$(echo "$OUT5" | sed -n 's/^runs=//p')"

# PRESERVE asks each node's own operator port (read from its argv) for
# POST /shutdown?handoff=preserve. This image has no curl, which is exactly the
# fallback case: the stop still ends the node, by SIGTERM, and says so.
OUT6=$(box '
set -u
mkdir -p /w/bin /w/log /w/sys /w/state
'"$NODE_TERM"'
'"$ENV"' CELLD_TTL_MS=900
sh /celld-boot.sh & BOOT=$!
sleep 3
sh /celld-stop.sh 10 preserve; echo "stop_rc=$?"
echo "signals=$(cat /w/state/signals 2>/dev/null)"
grep -E "preserve" /w/log/celld-boot.log
kill $BOOT 2>/dev/null; true
')
echo "$OUT6" | sed 's/^/    | /' | tail -4
echo "$OUT6" | grep -q "preserve shutdown unavailable on port '8090'" && [ "$(echo "$OUT6" | sed -n 's/^signals=//p')" = "term" ] && [ "$(echo "$OUT6" | sed -n 's/^stop_rc=//p')" = "0" ] \
  && pass "preserve found the node's port (8090) from its argv, and without curl fell back to SIGTERM — the node still left cleanly" \
  || fail "preserve fallback: $(echo "$OUT6" | grep -E 'stop_rc|signals|preserve' | tr '\n' ' ')"

echo; echo "  celld-boot supervise: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
