"""volSettleUploads: a save's stored bytes settle to what it uploaded, minutes not a day after it."""
from __future__ import annotations

import time

import gutil as g
from checks_browsers_captcha_click import _granted
from checks_deep_volumes import _VOL, Vols, get, mount_of, sandbox_commit, wait_mounted
from core import Fail, Skip, check, clock

MIB = 1024 * 1024
SIZE = 16 * MIB
#: A grant reaches every control-plane node within a config refresh; a settled save within a few seconds.
GRANT_S, SETTLE_S = 60, 30


def line(n: int) -> bytes:
    return f"giga settle round {n} ".encode() + b"platinum" * 8 + b"\n"


def _usage(ctx, v):
    code, b, _ = ctx.req("GET", f"/v1/volumes/{v}")
    stored = ((b or {}).get("usage") or {}).get("stored_bytes")
    if code != 200 or not isinstance(stored, int):
        raise Fail(f"GET /v1/volumes/{v} -> {code}: {str(b)[:160]}")
    return stored


def _round(ctx, v, sid, mid, n, within_s):
    """Save 16 MiB of text. (bytes the save was recorded with, bytes the volume's usage grew by once it settled or
    `within_s` passed, whether the writing host offered to settle it)."""
    before = _usage(ctx, v)
    ctx.exec(sid, f"yes '{line(n).decode().rstrip()}' | head -c {SIZE} > /data/round-{n}.txt && sync")
    commit = sandbox_commit(ctx, sid, mid)["commit_id"]
    code, hist, _ = ctx.req("GET", f"/v1/volumes/{v}/commits?limit=20")
    mine = next((c for c in (hist or {}).get("commits") or [] if c.get("id") == commit), None)
    if code != 200 or mine is None:
        raise Fail(f"commit {commit} is not in the volume's history -> {code}")
    stats = mine.get("stats") or {}
    whole = int(stats.get("uploaded_bytes") or 0)
    end = clock() + within_s
    while True:
        grew = _usage(ctx, v) - before
        if grew < whole // 4 or clock() > end:
            return whole, grew, stats.get("settles_behind") is True
        time.sleep(1)


@check("volume.settle_uploads", "volume", kind="correctness", cost="heavy")
def settle_uploads(ctx):
    """With volSettleUploads a 16 MiB save of text stops counting 16 MiB in the volume's stored bytes once its chunks are in object storage, without waiting for the sweep; its files read back."""
    with _VOL, _granted(ctx, {"volSettleUploads": True}):
        vols = Vols(ctx)
        try:
            v, _ = vols.make("settle")
            sid, _ = ctx.create(volumes={"/data": {"volume": v}})
            mid = mount_of(ctx, sid, "/data")["id"]
            wait_mounted(ctx, sid, mid)
            # A save taken before the grant arrived keeps its whole count, and so does one the host was not
            # certain of: another round is made until one settles.
            end, n = clock() + GRANT_S + SETTLE_S, 0
            while True:
                n += 1
                whole, grew, offered = _round(ctx, v, sid, mid, n, SETTLE_S)
                if whole >= SIZE and grew < whole // 4:
                    break
                if clock() > end:
                    if not offered:
                        raise Skip("the host's saves are not ones it settles (an older host-agent, or no save behind the ack)")
                    raise Fail(f"{SETTLE_S} s after a {whole}-byte save of text the volume still counts {grew} bytes of it")
            ctx.metric("save_counted_whole_bytes", whole)
            ctx.metric("save_counted_settled_bytes", grew)
            want = (line(n) * (SIZE // len(line(n)) + 1))[:SIZE]
            code, got, _ = get(ctx, v, f"/round-{n}.txt")
            if code != 200 or got != want:
                raise Fail(f"round-{n}.txt reads back -> {code}, {len(got or b'')} bytes, not what was saved")
        finally:
            vols.cleanup()
