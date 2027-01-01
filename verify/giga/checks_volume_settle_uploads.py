"""volSettleUploads: a save's stored bytes settle to what it uploaded, minutes not a day after it."""
from __future__ import annotations

import time

from checks_browsers_captcha_click import _granted
from checks_deep_volumes import _VOL, Vols, get, gsha, mount_of, sandbox_commit, sha, wait_mounted
from core import Fail, Skip, check, clock

MIB = 1024 * 1024
#: One save: random bytes no volume of the org can hold yet and no codec shrinks, then text that stores as almost
#: nothing. So what it really stores is known from both sides, and neither dedup nor compression explains a figure below NEW.
NEW, SIZE = 1 * MIB, 16 * MIB
#: A grant reaches every control-plane node within a config refresh; a save settles within a few seconds.
GRANT_S, SETTLE_S = 60, 20


def judge(before, now, whole):
    """What a volume's (stored bytes, measured bytes) did across a save recorded with `whole` uploaded bytes:
    "swept" (the sweep measured the volume meanwhile, so the difference says nothing), "low" (it counts less than the
    save certainly stored), "settled", or "whole"."""
    if now[1] != before[1]:
        return "swept"
    grew = now[0] - before[0]
    if grew < NEW:
        return "low"
    return "settled" if grew < whole // 4 else "whole"


def _usage(ctx, v):
    code, b, _ = ctx.req("GET", f"/v1/volumes/{v}")
    b = b if isinstance(b, dict) else {}
    out = (b.get("usage") or {}).get("stored_bytes"), b.get("unique_bytes")
    if code != 200 or not all(isinstance(x, int) for x in out):
        raise Fail(f"GET /v1/volumes/{v} -> {code}: {str(b)[:160]}")
    return out


def _uploaded(ctx, v):
    """Each recent commit's recorded upload. A mount saves by itself too, so a round counts every commit it made."""
    code, hist, _ = ctx.req("GET", f"/v1/volumes/{v}/commits?limit=50")
    if code != 200 or not isinstance((hist or {}).get("commits"), list):
        raise Fail(f"GET /v1/volumes/{v}/commits -> {code}: {str(hist)[:160]}")
    return {c["id"]: int((c.get("stats") or {}).get("uploaded_bytes") or 0) for c in hist["commits"]}


def _round(ctx, v, sid, mid, n, settles):
    """One save and how its count ends: (judge's word, recorded bytes, bytes the usage grew by). Ends at once when it
    settles or reads low, and after SETTLE_S otherwise. Its file must read back from object storage."""
    seen, before = _uploaded(ctx, v), _usage(ctx, v)
    path = f"/round-{n}.bin"
    ctx.exec(sid, f"{{ head -c {NEW} /dev/urandom; yes 'giga settle platinum' | head -c {SIZE - NEW}; }} > /data{path} && sync")
    sandbox_commit(ctx, sid, mid)
    end = clock() + SETTLE_S
    while True:
        whole = sum(b for c, b in _uploaded(ctx, v).items() if c not in seen)
        now = _usage(ctx, v)
        word = judge(before, now, whole)
        if word != "whole" or clock() > end:
            break
        time.sleep(1)
    grew = now[0] - before[0]
    if word == "low":
        raise Fail(f"round {n}: a save that stored at least {NEW} new bytes counts {grew} (recorded {whole}): the budget reads too low")
    if word == "settled" and not settles:
        return word, whole, grew  # the caller decides: the grant may still be on its way out
    code, got, _ = get(ctx, v, path)
    if code != 200 or len(got or b"") != SIZE or sha(got) != gsha(ctx, sid, f"/data{path}"):
        raise Fail(f"{path} reads back -> {code}, {len(got or b'')} bytes, not what was saved")
    return word, whole, grew


def _until(ctx, v, sid, mid, n, want):
    """Rounds until one ends as `want`: a grant takes up to GRANT_S to arrive, and a save the host was not certain of
    keeps its whole count. (next round number, recorded bytes, bytes grown)."""
    end = clock() + GRANT_S
    while True:
        n += 1
        word, whole, grew = _round(ctx, v, sid, mid, n, want == "settled")
        if word == want and whole >= SIZE:
            return n, whole, grew
        if clock() > end:
            if word == "swept":
                raise Skip("the daily sweep measured the volume in every round")
            if whole < SIZE:
                raise Skip(f"this target stores a save before it answers: {whole} bytes counted for {SIZE} written, nothing to settle")
            if want == "settled":
                raise Fail(f"{SETTLE_S} s after a save recorded with {whole} bytes the volume still counts {grew} of them "
                           "(a host-agent without settlement does this too)")
            raise Fail(f"with volSettleUploads off a save recorded with {whole} bytes counts {grew} before any sweep")


@check("volume.settle_uploads", "volume", kind="correctness", cost="heavy")
def settle_uploads(ctx):
    """A 16 MiB save with 1 MiB of new random bytes counts every changed block whole with volSettleUploads off. With it on,
    it counts at least those new bytes and under a quarter of the blocks within seconds, no sweep between; files read back."""
    with _VOL:
        vols = Vols(ctx)
        try:
            v, _ = vols.make("settle")
            sid, _ = ctx.create(volumes={"/data": {"volume": v}})
            mid = mount_of(ctx, sid, "/data")["id"]
            wait_mounted(ctx, sid, mid)
            with _granted(ctx, {"volSettleUploads": False}):
                n, _, kept = _until(ctx, v, sid, mid, 0, "whole")
            with _granted(ctx, {"volSettleUploads": True}):
                _, whole, grew = _until(ctx, v, sid, mid, n, "settled")
            ctx.metric("save_counted_without_grant_bytes", kept)
            ctx.metric("save_counted_whole_bytes", whole)
            ctx.metric("save_counted_settled_bytes", grew)
        finally:
            vols.cleanup()
