"""Parallel writes and flushes to distinct files on one mounted block volume."""
from checks_deep_template import shared_template
from checks_deep_volumes import _VOL, Vols, mount_of, wait_mounted
from core import check, Fail

# POSIX sh and coreutils only: the shared template is debian:12-slim, which has
# no python3 (the Python version of this workload exited 127 on every gate run
# from 004b3a710 on). Each of eight writers' 64 blocks of 4 KiB are made first;
# then the eight write at once, each with one dd whose every 4 KiB write is
# synced (oflag=sync), so their flushes overlap on the volume as the threads'
# did; then each block is read back and checked against the bytes written.
WORKLOAD = r"""
# Call src and check directly: sh suppresses errexit inside a function used
# with ||. Two failed checksum commands must never compare equal.
set -eu
block_sum() {
  sum=$(cksum < "$1") || return 1
  case "$sum" in
    *" 4096") crc=${sum% 4096} ;;
    *) echo "missing or short block checksum for $1" >&2; return 1 ;;
  esac
  case "$crc" in
    ''|*[!0-9]*) echo "invalid block checksum for $1" >&2; return 1 ;;
  esac
  printf '%s\n' "$sum"
}
ARGS=$(seq 2048)
src() {
  i=$1; : > "/tmp/src-$i"; : > "/tmp/want-$i"
  j=1
  while [ "$j" -le 64 ]; do
    pat=$(printf '\\%03o\\%03o' "$i" "$j")
    env printf "$pat%.0s" $ARGS > "/tmp/blk-$i"
    [ "$(wc -c < "/tmp/blk-$i")" -eq 4096 ] || { echo "writer $i: block $j is not 4096 bytes"; return 1; }
    cat "/tmp/blk-$i" >> "/tmp/src-$i"
    block_sum "/tmp/blk-$i" >> "/tmp/want-$i"
    j=$((j + 1))
  done
}
check() {
  i=$1; j=1
  while [ "$j" -le 64 ]; do
    dd if="./flush-$i" of="/tmp/blk-$i" bs=4096 skip=$((j - 1)) count=1 status=none
    got=$(block_sum "/tmp/blk-$i")
    expected=$(sed -n "${j}p" "/tmp/want-$i")
    [ "$got" = "$expected" ] || { echo "writer $i: wrong data in block $j after flush"; return 1; }
    j=$((j + 1))
  done
}
for i in 1 2 3 4 5 6 7 8; do src "$i"; done
pids=""
for i in 1 2 3 4 5 6 7 8; do dd if="/tmp/src-$i" of="./flush-$i" bs=4096 count=64 oflag=sync status=none & pids="$pids $!"; done
bad=0
for p in $pids; do wait "$p" || bad=1; done
[ "$bad" -eq 0 ] || { echo "a synced writer failed"; exit 1; }
for i in 1 2 3 4 5 6 7 8; do check "$i"; done
rm -f ./flush-*
echo "512 flushes verified"
"""


@check("volume.parallel_flush", "volume", kind="correctness", cost="heavy", needs=("fleet",))
def parallel_flush(ctx):
    """Eight writers at once, 64 synced 4 KiB writes each on one block volume, then every block reads back as written."""
    _, template = shared_template(ctx)
    with _VOL:
        vols = Vols(ctx)
        try:
            name, _ = vols.make("flush")
            sid, _ = ctx.create(template=template, volumes={"/data": {"volume": name}})
            wait_mounted(ctx, sid, mount_of(ctx, sid, "/data")["id"])
            out, rc, _ = ctx.exec(sid, "cd /data && sh -s <<'SH'\n" + WORKLOAD + "\nSH", timeout_ms=120000, check_rc=False)
            if rc or "512 flushes verified" not in out:
                raise Fail(f"the parallel write, fsync and readback workload did not complete (exit {rc}): {str(out)[-300:]}")
            return "512 flushes verified across 8 files"
        finally:
            vols.cleanup()
