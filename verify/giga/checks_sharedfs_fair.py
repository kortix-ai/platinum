"""Shared volumes keep apart under a write burst: while one shared volume takes a burst of writes
through the files API, another shared volume's writes are answered, never 503 volume_busy.

metad grants its shared commit slots fairly across orgs, and keys its per-key write queues by
volume (hosts/sharedfs/internal/metad/orgfair.go). Before that, a busy volume's queued
transactions sat ahead of every other volume's, and a create of the same name or inode number in
two volumes waited on one queue. The flood a single giga org can send is bounded by the
control plane's own write budget (429s, retried), so this is the contract seen from one org; the
two-org flood is the Go test TestOrgFloodDoesNotSlowAnotherOrg.

SKIPS where no host serves shared volumes.
"""
from __future__ import annotations

import concurrent.futures as cf
import time

from checks_deep_volumes import _VOL, Vols, put
from checks_sharedfs import _volume
from core import Fail, check, clock

BURST_WORKERS = 4
BURST_FILES = 30   # per worker
QUIET_WRITES = 10


@check("volume.shared.burst_does_not_shed_other_volume", "volume", kind="correctness", cost="light")
def burst_does_not_shed_other_volume(ctx):
    with _VOL:
        vols = Vols(ctx)
        try:
            busy, quiet = _volume(ctx, vols, "burst"), _volume(ctx, vols, "quiet")
            stop = time.time() + 300

            def burst(w):
                bad = []
                for i in range(BURST_FILES):
                    if time.time() > stop:
                        break
                    code, b, _ = put(ctx, busy, f"/b/w{w}/f{i}.txt", f"burst {w} {i}\n".encode())
                    if code not in (200, 201):
                        bad.append(f"{code} {str(b)[:80]}")
                return bad

            with cf.ThreadPoolExecutor(BURST_WORKERS) as ex:
                futs = [ex.submit(burst, w) for w in range(BURST_WORKERS)]
                time.sleep(1.0)
                lat, refused = [], []
                for i in range(QUIET_WRITES):
                    t0 = clock()
                    code, b, _ = put(ctx, quiet, f"/q/f{i}.txt", f"quiet {i}\n".encode())
                    lat.append((clock() - t0) * 1000)
                    if code not in (200, 201):
                        refused.append(f"{code} {str(b)[:120]}")
                burst_bad = [x for f in futs for x in f.result()]
            lat.sort()
            ctx.metric("shared_quiet_write_p50_ms", round(lat[len(lat) // 2], 1))
            ctx.metric("shared_quiet_write_max_ms", round(lat[-1], 1))
            ctx.metric("shared_burst_write_errors", len(burst_bad))
            if refused:
                raise Fail(f"the quiet shared volume's writes were refused during another volume's burst: {refused[:3]}")
            if burst_bad:
                ctx.note(f"burst volume answers that were not 2xx: {burst_bad[:3]}")
            ctx.note(f"{QUIET_WRITES} quiet writes during a {BURST_WORKERS}x{BURST_FILES} burst: p50 {lat[len(lat) // 2]:.0f} ms, max {lat[-1]:.0f} ms")
        finally:
            vols.cleanup()
