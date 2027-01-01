"""File writes through the Python SDK while the volume under them is being pulled: no call
raises. The guest waits for the remount, or refuses with a retryable volume_busy (or the host
with a retryable 503) that the client retries."""
from __future__ import annotations

import os
import sys
import threading

from checks_deep_volumes import _VOL, Vols, mount_of, pull, sandbox_commit, wait_mounted
from core import Fail, check, clock

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "packages", "sdk-py"))


def _writes_during_a_pull(ctx, vols, tag):
    """Writes /data/w<i>.txt through the SDK while the mount is pulled (64 MiB dirty, so the
    volume is away for a moment). Returns (volume, errors, acknowledged indexes)."""
    from platinum import Platinum, PlatinumError

    v, _ = vols.make(tag)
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
    sandbox_commit(ctx, sid, m["id"])
    return v, errors, written


@check("sdk.retry_no_error_during_volume_pull", "volume", cost="heavy")
def no_error_during_a_pull(ctx):
    """SDK writes under /data while the mount is pulled: none raises."""
    with _VOL:
        vols = Vols(ctx)
        try:
            _v, errors, written = _writes_during_a_pull(ctx, vols, "sdkretry")
            if errors:
                raise Fail(f"{len(errors)} of {len(errors) + len(written)} SDK writes raised during a pull: {errors[0][:160]}")
        finally:
            vols.cleanup()

