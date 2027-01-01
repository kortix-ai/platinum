"""Snapshot bytes after the guest frees memory (free page reporting guard).

A stop snapshot is written sparsely (CH write_region_sparse over the guest-RAM memfd),
but a page the guest touched once stays data in the memfd after the guest frees it, so
the image, the stop time and a remote resume's fetch track the RAM the guest EVER
touched. With PT_CH_FREE_PAGE_REPORTING=1 (host-agent chballoon.go) a size-0
virtio-balloon reports freed 2 MiB blocks and CH punches them out of the memfd.

This check measures it: arm a live 128 MiB region + a process, allocate and free a
large anonymous buffer, let reporting settle, stop, and read the stop snapshot's
ALLOCATED size on the host. It always records the bytes; it FAILS only where the box
has the balloon device (the feature is on) and the freed buffer still sits in the
image, and on any state loss across the resume. Needs host access (bench, lane).
"""
from __future__ import annotations

import time

import checks_startkind as sk
import loadkit as lk
from core import Fail, Skip, check, clock

FREE_MIB = 2048          # anonymous buffer the guest fills, then frees
SETTLE_S = 20            # page_reporting_delay is 2 s; several rounds


def _alloc_mib(ctx, sid):
    out = lk.host_run_all(ctx, f"sudo -n stat -c '%s %b %B' {sk.VMS}/{sid}/stop-snap/memory-ranges 2>/dev/null")
    for line in out.split("\n"):
        p = line.split()
        if len(p) == 3:
            return int(p[1]) * int(p[2]) / 2**20, int(p[0]) / 2**20
    return None, None


@check("snapshot.freed_memory_leaves_the_image", "snapshot", kind="perf", cost="heavy")
def freed_memory_leaves_the_image(ctx):
    """A guest that allocates then frees 2 GiB: does the stop snapshot still carry it?"""
    if not lk.host_targets(ctx):
        raise Skip("needs host access to read the stop snapshot's allocated size")
    sid, _ = ctx.create(shape=sk.fit(ctx, (2, 4096, 20)))
    out, _, _ = ctx.exec(sid, "ls -d /sys/bus/virtio/drivers/virtio_balloon/virtio* 2>/dev/null | wc -l", check_rc=False)
    balloon = out.strip() not in ("", "0")
    ctx.metric("balloon_device", balloon)
    sha, pid = sk.arm_state(ctx, sid, 128)
    # Baseline image: stop with the guest as it is now.
    c0 = clock()
    sk.stop(ctx, sid)
    ctx.time("stop_baseline", (clock() - c0) * 1000)
    base_alloc, ram = _alloc_mib(ctx, sid)
    sk.timed_start(ctx, sid)
    sk.verify_same_machine(ctx, sid, sha, pid, "baseline resume")
    # Touch FREE_MIB of fresh anonymous memory in a short-lived process, then let it exit.
    ctx.exec(sid, f"python3 -c \"b=bytearray(b'\\x01')*({FREE_MIB}<<20); print(len(b))\"", timeout_ms=300000)
    time.sleep(SETTLE_S)
    c0 = clock()
    sk.stop(ctx, sid)
    ctx.time("stop_after_free", (clock() - c0) * 1000)
    after_alloc, _ = _alloc_mib(ctx, sid)
    ttfc = sk.timed_start(ctx, sid)
    ctx.time("resume_after_free_ttfc", ttfc)
    sk.verify_same_machine(ctx, sid, sha, pid, "resume after the free")
    if base_alloc is None or after_alloc is None:
        raise Skip("the host kept no stop-snap/memory-ranges to measure (snapshot evicted or path moved)")
    grew = after_alloc - base_alloc
    ctx.metric("image_alloc_mib", {"baseline": round(base_alloc), "after_free": round(after_alloc),
                                   "grew": round(grew), "ram": round(ram or 0)})
    if balloon and grew > FREE_MIB * 0.5:
        raise Fail(f"free page reporting is on (balloon device present) but the image grew {grew:.0f} MiB after the guest "
                   f"freed {FREE_MIB} MiB ({base_alloc:.0f} -> {after_alloc:.0f} MiB allocated): freed pages are still dumped")
