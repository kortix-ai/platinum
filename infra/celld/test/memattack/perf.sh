#!/bin/bash
# perf.sh STOCK_CELLD PATCHED_CELLD: the same light workloads on both, no cgroup limit.
# Prints the median of 7 curl total times per route.
HERE=$(cd "$(dirname "$0")" && pwd); LOGS=${LOGS:-/tmp/memattack}; mkdir -p "$LOGS"
for pair in "stock $1 8791" "patched $2 8792"; do set -- $pair; L=$1; BIN=$2; PORT=$3
  setsid sh -c "exec env CELLD_ARRAY_BUFFER_LIMIT_MB=1024 CELLD_MEMORY_LIMIT_MB=1843 $BIN dev "$HERE" --port $PORT --logs" > $LOGS/perf-$L.log 2>&1 < /dev/null &
  for i in $(seq 100); do [ "$(curl -s -m 1 -o /dev/null -w '%{http_code}' http://127.0.0.1:$PORT/ping)" = 200 ] && break; sleep 0.3; done
  for r in "ping" "churn?n=200000" "digest?n=2000" "legit?mb=600" "big?mb=256"; do
    ts=$(for k in $(seq 7); do curl -s -o $LOGS/perf-body -w '%{time_total}\n' "http://127.0.0.1:$PORT/$r"; done | sort -n | sed -n 4p)
    printf '%-4s %-16s median %6.1f ms  %s\n' $L "${r%%\?*}" "$(awk -v t=$ts 'BEGIN{print t*1000}')" "$(head -c 90 $LOGS/perf-body | tr -d '\n' | grep -v '^A*$')"
  done
  pkill -f "dev "$HERE" --port $PORT --logs"; sleep 1
done
echo PERF-DONE
