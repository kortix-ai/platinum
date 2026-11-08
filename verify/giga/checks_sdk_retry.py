"""The SDK's retries, against a live API: file writes made through the Python SDK while the
volume under them is being pulled all succeed (the guest waits for the remount, the client
retries a retryable answer), and every acknowledged write is in the volume afterwards."""
from __future__ import annotations

import os
import sys
import threading

from checks_deep_volumes import _VOL, Vols, get, mount_of, pull, sandbox_commit, wait_mounted
from core import Fail, check, clock

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "packages", "sdk-py"))


@check("sdk.retry_rides_out_a_volume_pull", "volume", cost="heavy")
def rides_out_a_pull(ctx):
    """Python SDK writes under /data while the mount is pulled (64 MiB dirty, so the volume is
    away for a moment): no call raises, and each written file is in the volume's head."""
    from platinum import Platinum, PlatinumError

    with _VOL:
        vols = Vols(ctx)
        try:
            v, _ = vols.make("sdkretry")
            sid, _ = ctx.create(volumes={"/data": {"volume": v}})
            m = mount_of(ctx, sid, "/data")
            if not m:
                raise Fail("no /data mount")
            wait_mounted(ctx, sid, m["id"])
            ctx.exec(sid, "head -c 64M /dev/urandom > /data/big.bin")
            pt = Platinum(token=ctx.t.key, api_url=ctx.t.api)
            done, errors, written, slowest = threading.Event(), [], [], [0.0]

            def writer():
                i = 0
                while not done.is_set() or i < 5:
                    path = f"/data/w{i}.txt"
                    t0 = clock()
                    try:
                        pt.request("PUT", f"/v1/sandboxes/{sid}/files", query={"path": path}, content=f"w{i}".encode())
                        written.append(i)
                    except PlatinumError as e:
                        errors.append(f"{path}: {e}")
                    slowest[0] = max(slowest[0], clock() - t0)
                    i += 1

            th = threading.Thread(target=writer, daemon=True)
            th.start()
            try:
                pull(ctx, sid, m["id"])
            finally:
                done.set()
                th.join(120)
            ctx.time("sdk_write_slowest_during_pull", slowest[0] * 1000)
            if errors:
                raise Fail(f"{len(errors)} of {len(errors) + len(written)} SDK writes raised during a pull: {errors[0][:160]}")
            sandbox_commit(ctx, sid, m["id"])
            missing = [i for i in written if get(ctx, v, f"/w{i}.txt")[1] != f"w{i}".encode()]
            if missing:
                raise Fail(f"acknowledged writes missing from the volume head: {missing[:10]}")
        finally:
            vols.cleanup()
