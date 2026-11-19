#!/bin/bash
# retain.sh BIN PORT: module-scope memory past the budget. Expect terminations,
# then (10 s over the line) a graceful self-shutdown. Logs every request.
HERE=$(cd "$(dirname "$0")" && pwd); LOGS=${LOGS:-/tmp/memattack}; mkdir -p "$LOGS"
BIN=$1; PORT=$2; CG=/sys/fs/cgroup/celld-retain
mkdir -p $CG && echo 2G > $CG/memory.max
setsid sh -c "echo \$\$ > $CG/cgroup.procs; exec env $EXTRA_ENV $BIN dev "$HERE" --port $PORT --logs" > $LOGS/retain.log 2>&1 < /dev/null &
for i in $(seq 100); do [ "$(curl -s -m 1 -o /dev/null -w '%{http_code}' http://127.0.0.1:$PORT/ping)" = 200 ] && break; sleep 0.3; done
t0=$(date +%s.%N)
for i in $(seq 60); do
  r=$(curl -s -m 20 http://127.0.0.1:$PORT/retain || echo "no answer (curl rc $?)")
  p=$(curl -s -m 2 -o /dev/null -w '%{http_code}' http://127.0.0.1:$PORT/ping)
  printf '%5.1fs #%02d mem=%4d MiB ping=%s %s\n' "$(awk -v a=$(date +%s.%N) -v b=$t0 'BEGIN{print a-b}')" $i $(( $(cat $CG/memory.current) >> 20 )) "$p" "$(echo "$r" | cut -c1-150)"
  [ -z "$(cat $CG/cgroup.procs)" ] && { echo "process exited; oom_kills=$(grep -E '^oom_kill ' $CG/memory.events | cut -d' ' -f2)"; break; }
  sleep 0.5
done
grep -E "memory guard|ArrayBuffer budget|shutting down|shutdown|SIGTERM" $LOGS/retain.log | cut -c1-260 | head -12
pkill -f "dev "$HERE" --port $PORT --logs"
