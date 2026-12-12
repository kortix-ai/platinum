"""Parallel writes and flushes to distinct files on one mounted block volume."""
from checks_deep_template import shared_template
from checks_deep_volumes import _VOL, Vols, mount_of, wait_mounted
from core import check, Fail

# POSIX sh and coreutils only: the shared template is debian:12-slim, which has
# no python3 (the Python version of this workload exited 127 on every gate run
# from 004b3a710 on). Eight writers at once, each into its own file: 64 blocks
# of 4 KiB, a write plus fsync per block (dd conv=fsync), then each block read
# back and checked against the bytes written.
WORKLOAD = r"""
set -u
ARGS=$(seq 2048)
w() {
  i=$1; f=./flush-$i; : > "$f"; : > "/tmp/want-$i"
  j=1
  while [ "$j" -le 64 ]; do
    pat=$(printf '\\%03o\\%03o' "$i" "$j")
    env printf "$pat%.0s" $ARGS > "/tmp/blk-$i"
    [ "$(wc -c < "/tmp/blk-$i")" -eq 4096 ] || { echo "writer $i: block $j is not 4096 bytes"; return 1; }
    dd if="/tmp/blk-$i" of="$f" bs=4096 seek=$((j - 1)) count=1 conv=notrunc,fsync status=none || return 1
    cksum < "/tmp/blk-$i" >> "/tmp/want-$i"
    j=$((j + 1))
  done
  j=1
  while [ "$j" -le 64 ]; do
    got=$(dd if="$f" bs=4096 skip=$((j - 1)) count=1 status=none | cksum)
    [ "$got" = "$(sed -n "${j}p" "/tmp/want-$i")" ] || { echo "writer $i: wrong data in block $j after flush"; return 1; }
    j=$((j + 1))
  done
}
pids=""
for i in 1 2 3 4 5 6 7 8; do w "$i" & pids="$pids $!"; done
bad=0
for p in $pids; do wait "$p" || bad=1; done
rm -f ./flush-*
[ "$bad" -eq 0 ] && echo "512 flushes verified"
"""


@check("volume.parallel_flush", "volume", kind="correctness", cost="heavy", needs=("fleet",))
def parallel_flush(ctx):
    """Each of eight writers reads its own bytes after 64 4 KiB writes, each followed by an fsync."""
    _, template = shared_template(ctx)
    with _VOL:
        vols = Vols(ctx)
        try:
            name, _ = vols.make("flush")
            sid, _ = ctx.create(template=template, volumes={"/data": {"volume": name}})
            wait_mounted(ctx, sid, mount_of(ctx, sid, "/data")["id"])
            out, rc, _ = ctx.exec(sid, "cd /data && sh -s <<'SH'\n" + WORKLOAD + "\nSH", timeout_ms=120000)
            if rc or "512 flushes verified" not in out:
                raise Fail(f"the parallel write, fsync and readback workload did not complete (exit {rc}): {str(out)[-300:]}")
            return "512 flushes verified across 8 files"
        finally:
            vols.cleanup()
