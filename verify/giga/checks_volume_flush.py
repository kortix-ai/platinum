"""Parallel writes and flushes to distinct files on one mounted block volume."""
from checks_deep_template import shared_template
from checks_deep_volumes import _VOL, Vols, mount_of, wait_mounted
from core import check, Fail

WORKLOAD = r"""
import concurrent.futures, os, tempfile

def write(i):
    with tempfile.TemporaryFile(dir=".") as f:
        for j in range(64):
            data = bytes([i, j]) * 2048
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        f.seek(0)
        for j in range(64):
            if f.read(4096) != bytes([i, j]) * 2048:
                raise RuntimeError("wrong data after flush")

with concurrent.futures.ThreadPoolExecutor(8) as pool:
    list(pool.map(write, range(8)))
print("512 flushes verified")
"""


@check("volume.parallel_flush", "volume", kind="correctness", cost="heavy", needs=("fleet",))
def parallel_flush(ctx):
    """Each of eight writers reads its own bytes after repeated 4 KiB writes and fsyncs."""
    _, template = shared_template(ctx)
    with _VOL:
        vols = Vols(ctx)
        try:
            name, _ = vols.make("flush")
            sid, _ = ctx.create(template=template, volumes={"/data": {"volume": name}})
            wait_mounted(ctx, sid, mount_of(ctx, sid, "/data")["id"])
            out, rc, _ = ctx.exec(sid, "cd /data && python3 - <<'PY'\n" + WORKLOAD + "\nPY", timeout_ms=120000)
            if rc or "512 flushes verified" not in out:
                raise Fail("the parallel write, fsync and readback workload did not complete")
            return "512 flushes verified across 8 files"
        finally:
            vols.cleanup()
