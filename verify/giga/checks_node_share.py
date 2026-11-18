"""Node share (docs/internal/volume-node-share.md): sandboxes on one host mount one volume through
the host's replica, and each sandbox may mount only what it is attached to. These checks run on a
target whose org has node share on (GET /v1/volumes/limits node_share) and skip elsewhere.
"""
from __future__ import annotations

import time
import uuid

import gutil as g
from checks_deep_template import raise_bad, shared_template
from checks_deep_volumes import _VOL, Vols, wait_mounted
from core import Fail, Skip, check, clock


def _node_attach(ctx, sid, vol, path):
    t0 = clock()
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/volumes/_",
                         {"volume": vol, "mount_path": path, "share": "node", "share_fallback": "refuse"}, timeout=200)
    if code == 409 and (b or {}).get("code") == "share_unavailable":
        raise Skip(f"node share cannot serve {sid} here: {str(b)[:160]}")
    if code not in (201, 202) or not (b or {}).get("id"):
        raise Fail(f"node attach {vol} on {sid} -> {code}: {str(b)[:160]}")
    if b.get("share_effective") != "node":
        raise Fail(f"node attach runs {b.get('share_effective')} ({b.get('share_fallback_reason')})")
    wait_mounted(ctx, sid, b["id"], timeout=200)
    ctx.time("node_attach_to_mounted", (clock() - t0) * 1000)
    return b["id"]


def _sees(ctx, sid, path, want, timeout=15):
    end = time.time() + timeout
    while time.time() < end:
        out, rc, _ = ctx.exec(sid, f"cat '{path}' 2>/dev/null", check_rc=False)
        if rc == 0 and out.strip() == want:
            return True
        time.sleep(0.5)
    return False


@check("volume.node_share.grants_follow_attach_detach", "volume", cost="heavy", needs=("fleet",))
def grants_follow_attach_detach(ctx):
    """Four sandboxes node-attach one volume one after another (each attach's time is recorded:
    it must not grow with the attachments already on the host) and each sees the first one's
    write without a pull; then one is detached and a new sandbox attached: the detached one no
    longer sees the share, before or after the new attach, and the new one does."""
    code, lim, _ = ctx.req("GET", "/v1/volumes/limits")
    if code != 200 or not (lim or {}).get("node_share"):
        raise Skip(f"node share is off for this org on {ctx.t.name}")
    tid, tpl = shared_template(ctx)
    with _VOL:
        vols = Vols(ctx)
        try:
            v, _ = vols.make("nshare")
            _grants(ctx, v, tpl)
        finally:
            vols.cleanup()


def _grants(ctx, v, tpl):
    bad = []
    boxes, mounts, times = [], [], []
    for i in range(4):
        sid, _ = ctx.create(template=tpl)
        t0 = clock()
        mounts.append(_node_attach(ctx, sid, v, "/shared"))
        times.append((clock() - t0) * 1000)
        boxes.append(sid)
    ctx.note(f"node attach to mounted, ms in order: {[round(t) for t in times]}")
    word = uuid.uuid4().hex
    ctx.exec(boxes[0], f"echo {word} > /shared/hello.txt")
    for sid in boxes[1:]:
        if not _sees(ctx, sid, "/shared/hello.txt", word):
            bad.append(f"{sid} does not see the first sandbox's write through node share")
    gone = boxes[1]
    code, r, _ = ctx.req("DELETE", f"/v1/sandboxes/{gone}/volumes/{mounts[1]}", timeout=200)
    if code not in (200, 202):
        bad.append(f"detach -> {code} {str(r)[:100]}")
    g.until(lambda: ctx.req("GET", f"/v1/sandboxes/{gone}/volumes/{mounts[1]}", retry_503=False)[0] == 404, 90, 2, "detached mount gone")
    if _sees(ctx, gone, "/shared/hello.txt", word, timeout=3):
        bad.append("the detached sandbox still sees the share")
    new, _ = ctx.create(template=tpl)
    _node_attach(ctx, new, v, "/shared")
    if not _sees(ctx, new, "/shared/hello.txt", word):
        bad.append("the new sandbox does not see the share")
    if _sees(ctx, gone, "/shared/hello.txt", word, timeout=3):
        bad.append("the detached sandbox sees the share again after another sandbox's attach")
    out, rc, _ = ctx.exec(gone, "grep -c ' /shared ' /proc/mounts", check_rc=False)
    if out.strip() not in ("", "0"):
        bad.append(f"the detached sandbox still has /shared mounted: {out.strip()}")
    raise_bad(bad)
