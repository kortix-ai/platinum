#!/usr/bin/env bash
# Throughput and propagation of a ptfs mount. A is written; B is a second
# mount of the same volume (another machine's view, its own cache).
#   clients/ptfs/e2e/bench.sh A B
# SMALL (default 500) small files, BIG_MB (default 1024) for the sequential
# pass. Prints "BENCH <name> <value> <unit>" lines.
set -eu
A=${1:?mount A}; B=${2:?mount B}
SMALL=${SMALL:-500}; BIG_MB=${BIG_MB:-1024}; RUN=bench-$$
now() { python3 -c 'import time;print(time.time())'; }
since() { python3 -c "import sys,time;print('%.3f'%(time.time()-float(sys.argv[1])))" "$1"; }
rate() { python3 -c "import sys;print('%.1f'%(float(sys.argv[1])/float(sys.argv[2])))" "$1" "$2"; }
wait_for() { for _ in $(seq 1 "${WAIT_TICKS:-600}"); do if eval "$1"; then return 0; fi; sleep 0.05; done; return 1; }
mkdir -p "$A/$RUN/small"
head -c 4096 /dev/urandom > /tmp/ptfs-bench-4k

t=$(now); for i in $(seq 1 "$SMALL"); do cp /tmp/ptfs-bench-4k "$A/$RUN/small/f$i"; done; s=$(since "$t")
echo "BENCH small_create_4KiB $(rate "$SMALL" "$s") files/s ($SMALL files in ${s}s as the writer sees it)"
WAIT_TICKS=12000 wait_for "[ \"\$(ls '$B/$RUN/small' 2>/dev/null | wc -l | tr -d ' ')\" = $SMALL ]"; s=$(since "$t")
echo "BENCH small_create_until_on_B $(rate "$SMALL" "$s") files/s (from the first create on A until B lists the last, ${s}s)"
t=$(now); cat "$B/$RUN/small/"* > /dev/null; s=$(since "$t")
echo "BENCH small_read_cold_4KiB $(rate "$SMALL" "$s") files/s (B, empty cache)"
t=$(now); cat "$B/$RUN/small/"* > /dev/null; s=$(since "$t")
echo "BENCH small_read_warm_4KiB $(rate "$SMALL" "$s") files/s (B, cached)"
t=$(now); n=$(ls -l "$B/$RUN/small" | wc -l); s=$(since "$t")
echo "BENCH ls_l_${SMALL}_files ${s} s ($n lines)"

t=$(now); dd if=/dev/zero of="$A/$RUN/big.bin" bs=1048576 count="$BIG_MB" 2>/dev/null; s=$(since "$t")
echo "BENCH seq_write_${BIG_MB}MiB $(rate "$BIG_MB" "$s") MiB/s (dd + upload on close, ${s}s)"
t=$(now); WAIT_TICKS=12000 wait_for "python3 -c 'import os,sys;sys.exit(os.path.getsize(sys.argv[1])!=int(sys.argv[2]))' '$B/$RUN/big.bin' $((BIG_MB*1048576)) 2>/dev/null"; s=$(since "$t")
echo "BENCH seq_write_until_on_B ${s} s (after A's close returned, until B lists the full size)"
t=$(now); dd if="$B/$RUN/big.bin" of=/dev/null bs=1048576 2>/dev/null; s=$(since "$t")
echo "BENCH seq_read_cold_${BIG_MB}MiB $(rate "$BIG_MB" "$s") MiB/s (B, empty cache, ${s}s)"
t=$(now); dd if="$B/$RUN/big.bin" of=/dev/null bs=1048576 2>/dev/null; s=$(since "$t")
echo "BENCH seq_read_warm_${BIG_MB}MiB $(rate "$BIG_MB" "$s") MiB/s (B, cached, ${s}s)"

lat=()
for i in $(seq 1 10); do
  t=$(now); echo "$i" > "$A/$RUN/p$i"
  wait_for "[ -f '$B/$RUN/p$i' ]"; lat+=("$(since "$t")")
done
python3 - "${lat[@]}" <<'PY'
import sys, statistics
v = sorted(float(x) for x in sys.argv[1:])
print("BENCH propagation_A_to_B p50 %.2f s, max %.2f s (n=%d: write+close on A until visible on B)" % (statistics.median(v), v[-1], len(v)))
PY
rm -rf "$A/$RUN"
