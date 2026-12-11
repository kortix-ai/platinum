#!/bin/bash
# lazyctl.sh start|crash|stop — a LazyFS mount for TestVolcheckPowerLoss.
#
# LazyFS (github.com/dsrhaslab/lazyfs) keeps every write in its own memory
# until the file is fsynced. "crash" kills it with SIGKILL and mounts it
# again over the same root: what was written and not fsynced is gone, as
# after a power cut. Needs root, fuse3, and LAZYFS pointing at the binary.
set -u
B=${LAZYFS_BASE:-/tmp/vn-r6-e7}
LZ=${LAZYFS:-$B/lazyfs/lazyfs/build/lazyfs}
MNT=$B/lmnt ROOT=$B/lroot CFG=$B/lazyfs.toml FIFO=$B/faults.fifo

start() {
  mkdir -p "$MNT" "$ROOT"
  [ -p "$FIFO" ] || mkfifo "$FIFO"
  cat > "$CFG" <<EOF
[faults]
fifo_path="$FIFO"
[cache]
apply_eviction=false
[cache.simple]
custom_size="2gb"
blocks_per_page=1
[filesystem]
log_all_operations=false
logfile=""
EOF
  setsid "$LZ" "$MNT" --config-path "$CFG" -o allow_other -o modules=subdir -o subdir="$ROOT" > "$B/lazyfs.out" 2>&1 < /dev/null &
  for _ in $(seq 100); do mountpoint -q "$MNT" && return 0; sleep 0.05; done
  echo "lazyfs did not mount"; return 1
}

stop_hard() {
  pkill -KILL -x lazyfs
  for _ in $(seq 100); do pgrep -x lazyfs > /dev/null || break; sleep 0.02; done
  fusermount3 -uz "$MNT" 2>/dev/null || umount -l "$MNT" 2>/dev/null
}

case "${1:-}" in
  start) start ;;
  crash) stop_hard; start ;;
  stop) fusermount3 -u "$MNT" 2>/dev/null; pkill -x lazyfs; true ;;
  *) echo "usage: $0 start|crash|stop"; exit 2 ;;
esac
