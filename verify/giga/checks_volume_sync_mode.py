"""sync_mode is deprecated: POST, PUT and PATCH /v1/volumes accept it and ignore it. Every new block
volume is made in the one mode, whatever a client sends; no value is a 4xx and no open is a 409."""
from __future__ import annotations

from checks_deep_volumes import _VOL, Vols
from core import Fail, check

OLD = "git"  # the retired value a client may still send


@check("volume.sync_mode_ignored", "volume", kind="correctness", cost="light")
def volume_sync_mode_ignored(ctx):
    """POST with sync_mode "git" and no type makes a block volume in drive mode; a junk sync_mode is a
    201 too; PUT opens it again under any sync_mode with a 200 (never a 409 sync_mode_mismatch); and
    PATCH with only sync_mode answers 200 and leaves the mode as it was."""
    with _VOL:
        vols = Vols(ctx)
        try:
            _, v = vols.make("syncmode", type=None, sync_mode=OLD)
            if v.get("type") != "block" or v.get("sync_mode") != "drive":
                raise Fail(f"POST sync_mode={OLD!r} made type {v.get('type')!r} sync_mode {v.get('sync_mode')!r}, wanted block/drive")
            _, junk = vols.make("syncmode-junk", type="block", sync_mode="nope")
            if junk.get("sync_mode") != "drive":
                raise Fail(f"POST sync_mode='nope' made sync_mode {junk.get('sync_mode')!r}, wanted drive")
            for mode in (OLD, "drive", "nope"):
                code, b, _ = ctx.req("PUT", f"/v1/volumes/{v['name']}", {"sync_mode": mode})
                if code != 200 or (b or {}).get("id") != v["id"] or (b or {}).get("sync_mode") != "drive":
                    raise Fail(f"PUT {v['name']} sync_mode={mode!r} -> {code}: {str(b)[:160]} (wanted 200, the same drive volume)")
            code, b, _ = ctx.req("PATCH", f"/v1/volumes/{v['name']}", {"sync_mode": OLD})
            if code != 200 or (b or {}).get("sync_mode") != "drive":
                raise Fail(f"PATCH {v['name']} sync_mode={OLD!r} -> {code}: {str(b)[:160]} (wanted 200, still drive)")
        finally:
            vols.cleanup()
