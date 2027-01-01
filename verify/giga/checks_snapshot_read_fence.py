"""KRTX-6421: a completed snapshot clone keeps its disk after source deletion.
The host unit regression holds the disk-open boundary to force deletion overlap;
this live check covers the API caller and the independent clone's first read.
"""
from core import Fail, check
from checks_snapshot import _snapshot
import gutil as g


@check("snapshot.clone_survives_source_delete", "snapshot", kind="correctness", cost="heavy", needs=("fleet",))
def clone_survives_source_delete(ctx):
    sid, _ = ctx.create()
    marker = f"fence-{ctx.run_id}"
    ctx.exec(sid, f"echo {marker} > /root/fence.txt && sync")
    snap = _snapshot(ctx, sid)
    code, body, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/clone", {"snapshot_id": snap}, timeout=240)
    child = body.get("id") if isinstance(body, dict) else None
    if code not in (200, 201, 202) or not child or child == sid:
        raise Fail(f"snapshot clone -> {code}: {str(body)[:160]}")
    ctx.adopt(child)
    ctx.wait_state(child, {"running"}, timeout=240)
    ctx.delete(sid)
    g.until(lambda: ctx.exec(child, "cat /root/fence.txt")[0].strip() == marker,
            30, 2, "clone retains its snapshot disk after source deletion")
