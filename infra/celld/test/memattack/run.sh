#!/bin/bash
# run.sh BIN LABEL PORT: every memory attack against one celld dev process in a
# 2 GiB cgroup (no swap), like a 2 GiB cell. Prints one line per attack.
HERE=$(cd "$(dirname "$0")" && pwd); LOGS=${LOGS:-/tmp/memattack}; mkdir -p "$LOGS"
BIN=$1; LABEL=$2; PORT=$3
CG=/sys/fs/cgroup/celld-$LABEL
mkdir -p $CG && echo 2G > $CG/memory.max && (echo 0 > $CG/memory.swap.max) 2>/dev/null
restarts=0
start() {
  setsid sh -c "echo \$\$ > $CG/cgroup.procs; exec env $EXTRA_ENV $BIN dev "$HERE" --port $PORT --logs" >> $LOGS/ma-$LABEL.log 2>&1 < /dev/null &
  for i in $(seq 100); do [ "$(curl -s -m 1 -o /dev/null -w '%{http_code}' http://127.0.0.1:$PORT/ping)" = 200 ] && return 0; sleep 0.3; done
  echo "  $LABEL: did not come up"; tail -5 $LOGS/ma-$LABEL.log; return 1
}
alive() { [ "$(curl -s -m 2 -o /dev/null -w '%{http_code}' http://127.0.0.1:$PORT/ping)" = 200 ]; }
start || exit 1
SRC="http://127.0.0.1:$PORT/big?mb=64"
for a in "alloc?mb=4096" "keepfetch?n=64&src=$SRC" "crypto?mb=64&n=64" "clone?n=64" "rab?mb=4096" "rabmany?mb=4096" "wasm?mb=4096" "wasmmany?mb=4096"; do
  alive || { restarts=$((restarts+1)); pkill -f "dev "$HERE" --port $PORT --logs"; sleep 1; start || exit 1; }
  pids0=$(cat $CG/cgroup.procs | tr '\n' ' ')
  # prober: ping every 200 ms; sample cgroup memory
  ( fails=0; worst=0; peak=0; n=0
    while [ ! -e $LOGS/stop-$LABEL ]; do
      t=$(curl -s -m 2 -o /dev/null -w '%{http_code} %{time_total}' http://127.0.0.1:$PORT/ping)
      c=${t%% *}; s=${t##* }; n=$((n+1))
      [ "$c" = 200 ] || fails=$((fails+1))
      ms=$(awk -v s=$s 'BEGIN{printf "%d", s*1000}'); [ $ms -gt $worst ] && worst=$ms
      m=$(cat $CG/memory.current 2>/dev/null || echo 0); [ $m -gt $peak ] && peak=$m
      sleep 0.2
    done; echo "$n $fails $worst $((peak>>20))" > $LOGS/probe-$LABEL ) &
  PR=$!
  r=$(curl -s -m 150 "http://127.0.0.1:$PORT/$a" || echo '{"curl":"no answer"}')
  touch $LOGS/stop-$LABEL; wait $PR; rm -f $LOGS/stop-$LABEL
  read n fails worst peak < $LOGS/probe-$LABEL
  pids1=$(cat $CG/cgroup.procs 2>/dev/null | tr '\n' ' ')
  same=$([ "$pids0" = "$pids1" ] && echo same-process || echo "PROCESS-GONE")
  after=$(curl -s -m 10 "http://127.0.0.1:$PORT/after?mb=32" || echo '{"after":"no answer"}')
  oom=$(grep -E '^oom_kill ' $CG/memory.events | cut -d' ' -f2)
  printf '%-8s %-14s | %s | pings %s/%s ok, worst %s ms | peak %s MiB | %s | oom_kills=%s | after: %s\n' "$LABEL" "${a%%\?*}" "$(echo "$r" | cut -c1-150)" "$((n-fails))" "$n" "$worst" "$peak" "$same" "$oom" "$(echo "$after" | cut -c1-80)"
done
pkill -f "dev "$HERE" --port $PORT --logs"
echo "$LABEL restarts=$restarts"
