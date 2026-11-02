"""Snapshots: disk point-in-time snapshot, restore rolls the DISK back with a healthy guest,
clone boots the snapshot's disk under a new identity, the list shows it, delete removes it
(verify/feature-matrix-e2e.sh; e2e-deep.sh I 34, 48; incident-reliability snapshot/clone)."""
from __future__ import annotations

import time

import gutil as g
from core import Fail, check, clock


def _snapshot(ctx, sid):
    t0 = clock()
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/snapshot", {}, timeout=240)
    snap = (b or {}).get("id") if isinstance(b, dict) else None
    if code not in (200, 201, 202) or not snap:
        raise Fail(f"snapshot -> {code}: {str(b)[:160]}")
    # 202 = the host is still writing it; the row appears when the command finishes (e2e-deep 34)
    g.until(lambda: snap in str(ctx.req("GET", f"/v1/sandboxes/{sid}/snapshots")[1]), 360, 2, f"snapshot {snap} listed")
    ctx.time("snapshot_to_listed", (clock() - t0) * 1000)
    return snap


@check("snapshot.restore_rolls_disk_back", "snapshot", cost="heavy")
def restore_rollback(ctx):
    """snapshot -> change files -> restore: the snapshot-time file is back, later junk is gone,
    and the guest can still sync (feature-matrix, e2e-deep 34)."""
    sid, _ = ctx.create()
    ctx.exec(sid, "echo KEEP > /root/k.txt && sync")
    snap = _snapshot(ctx, sid)
    ctx.exec(sid, "echo JUNK > /root/j.txt && rm /root/k.txt && sync")
    t0 = clock()
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/restore", {"snapshot_id": snap}, timeout=240)
    if code not in (200, 201, 202):
        raise Fail(f"restore -> {code}: {str(b)[:160]}")
    ctx.wait_state(sid, {"running"}, timeout=600)
    ctx.time("restore_to_running", (clock() - t0) * 1000)
    v = g.until(lambda: (lambda r: r[0] if r[1] == 0 else None)(
        ctx.exec(sid, "cat /root/k.txt 2>/dev/null; ls /root/j.txt 2>/dev/null; sync && echo SYNC-OK", check_rc=False)),
        30, 2, "the restored guest answering")
    if "KEEP" not in v:
        raise Fail(f"restore did not bring back the snapshot-time file: {v[:80]!r}")
    if "j.txt" in v:
        raise Fail("restore left the post-snapshot file in place")
    if "SYNC-OK" not in v:
        raise Fail("the restored guest cannot sync (block device wedged)")


@check("snapshot.clone_from_snapshot", "snapshot", cost="heavy")
def clone(ctx):
    """clone {snapshot_id} boots the snapshot's disk as a NEW sandbox (feature-matrix, incident-reliability)."""
    sid, _ = ctx.create()
    ctx.exec(sid, "echo CLONED > /root/c.txt && sync")
    snap = _snapshot(ctx, sid)
    t0 = clock()
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/clone", {"snapshot_id": snap}, timeout=240)
    cid = (b or {}).get("id") if isinstance(b, dict) else None
    if code not in (200, 201, 202) or not cid:
        raise Fail(f"clone -> {code}: {str(b)[:160]}")
    ctx.sandboxes.append(cid)
    ctx.created += 1
    if cid == sid:
        raise Fail("clone returned the source sandbox's id")
    ctx.wait_state(cid, {"running"}, timeout=240)
    ctx.time("clone_to_running", (clock() - t0) * 1000)
    if ctx.exec(cid, "cat /root/c.txt")[0].strip() != "CLONED":
        raise Fail("the clone lacks the snapshot's data")


@check("snapshot.list_and_delete", "snapshot", cost="heavy")
def list_delete(ctx):
    """A taken snapshot is listed; DELETE /snapshots/:id removes it (e2e-deep 48, incident-reliability)."""
    sid, _ = ctx.create()
    snap = _snapshot(ctx, sid)
    code, b, _ = ctx.req("DELETE", f"/v1/sandboxes/{sid}/snapshots/{snap}")
    if code not in (200, 202, 204):
        raise Fail(f"DELETE snapshot -> {code}: {str(b)[:160]}")
    g.until(lambda: snap not in str(ctx.req("GET", f"/v1/sandboxes/{sid}/snapshots")[1]), 60, 2, f"snapshot {snap} gone from the list")
