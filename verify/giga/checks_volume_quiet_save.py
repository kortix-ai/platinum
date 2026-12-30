"""A save on a quiet block volume lands while other volumes of the org are being written (vol/writeSlots.ts):
their writers wait for merges and for the gateway without keeping the process-wide write slots from it."""
from __future__ import annotations

import concurrent.futures as cf
import threading

from checks_deep_volumes import _VOL, Vols, get, must_put
from checks_volume_upload_base_id import _head_id, _plan
from core import Fail, check, clock

FILES, SAVES, BUSY, WRITERS = 1200, 8, 2, 4   # 2 volumes x 4 writers: every slot of one control-plane process
LIMIT_MS = 5000
PAUSE_S = 0.5   # per writer: with the saves, under the org's 20 writes/s


@check("volume.quiet_save", "volume", kind="correctness", cost="light", needs=("fleet",))
def quiet_save(ctx):
    """Eight one-file saves to a 1,200-file block volume while two other volumes take four writes at a time:
    each lands on the head (outcome fast) within 5 s and reads back, and every write of the others lands."""
    with _VOL:
        vols = Vols(ctx)
        try:
            quiet, _ = vols.make("quiet")
            return _quiet_save(ctx, quiet, [vols.make("busy")[0] for _ in range(BUSY)])
        finally:
            vols.cleanup()


def _save(ctx, v, files):
    """One upload on the head; returns its ms from plan to commit."""
    base = _head_id(ctx, v)
    t0 = clock()
    code, p = _plan(ctx, v, base, files)
    if code != 200:
        raise Fail(f"plan -> {code}: {str(p)[:200]}")
    code, r, _ = ctx.req("POST", f"/v1/volumes/{v}/files/upload/{p['upload_id']}/commit", {"base_id": base}, timeout=120)
    ms = (clock() - t0) * 1000
    if code != 200 or (r or {}).get("outcome") != "fast":
        raise Fail(f"commit -> {code}: {str(r)[:200]} (want 200 fast)")
    return ms


def _quiet_save(ctx, quiet, busy):
    ctx.metric("reached", "seed")
    _save(ctx, quiet, {f"/d{i % 40}/f{i}.txt": b"seed" for i in range(FILES)})
    for _ in range(3):
        ctx.time("quiet_save_alone", _save(ctx, quiet, {"/d1/f1.txt": b"alone"}))

    ctx.metric("reached", "busy")
    stop = threading.Event()
    started = threading.Barrier(BUSY * WRITERS + 1)
    writes = []   # one entry per landed write of the busy volumes

    def write(v, w):
        n = 0
        while not stop.is_set():
            n += 1
            must_put(ctx, v, f"/w{w}.txt", f"{n}".encode())
            writes.append(v)
            if n == 1:
                started.wait(60)
            stop.wait(PAUSE_S)
        return v, w, n

    with cf.ThreadPoolExecutor(BUSY * WRITERS) as ex:
        writers = [ex.submit(write, v, w) for v in busy for w in range(WRITERS)]
        try:
            try:
                started.wait(60)
            except threading.BrokenBarrierError:
                raise Fail("the busy volumes' writers did not all land a first write in 60 s") from None
            slow, before, judged = [], len(writes), 0
            for i in range(3 * SAVES):   # one that met a 429 is made again
                limited = ctx.rate_limited[0]
                ms = _save(ctx, quiet, {"/d1/f1.txt": f"save {i}".encode()})
                if ctx.rate_limited[0] != limited:   # its time may hold the client's 429 pauses: not a timing
                    ctx.note(f"save {i}: {round(ms)} ms with a 429 retried meanwhile, not judged")
                    continue
                ctx.time("quiet_save_busy", ms)
                if ms >= LIMIT_MS:
                    slow.append(round(ms))
                judged += 1
                if judged == SAVES:
                    break
            beside = len(writes) - before
        finally:
            stop.set()
            started.abort()
        landed = [f.result() for f in writers]

    ctx.metric("busy_writes", beside)
    if not beside:
        raise Fail("no write of the busy volumes landed during the saves: nothing was measured")
    if not judged:
        raise Fail(f"all {i + 1} saves met a 429 of the org's write limit: the time of a save was not measured")
    if slow:
        raise Fail(f"{len(slow)} of {judged} saves took {slow} ms while other volumes were written (limit {LIMIT_MS})")
    if get(ctx, quiet, "/d1/f1.txt")[1] != f"save {i}".encode():
        raise Fail("the quiet volume does not read its last save")
    for v, w, n in landed:
        if get(ctx, v, f"/w{w}.txt")[1] != f"{n}".encode():
            raise Fail(f"writer {w} of a busy volume: its last write does not read back")
    return f"{judged} saves landed beside {beside} writes of {BUSY} other volumes"
