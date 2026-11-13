"""Many sandboxes joining one volume's node replica at once do not queue behind each other.

The first create opens the volume's replica on its host; then N more creates with
share "node" on the same volume go in together. Each is answered with a running
sandbox (never 503 volume_locked), and every one placed on the replica's host
runs node and reads the bytes the volume holds. The control plane's lock for
that attach is shared (vol/nodeReplicas.ts lockReplicaFor); before it was
exclusive per volume and the creates ran one after another.
"""
from __future__ import annotations

import os
from concurrent.futures import ThreadPoolExecutor

from checks_deep_volumes import _VOL, Vols, mount_of, must_put, shared_template
from core import Fail, Skip, check, clock

# Node share off for the org, or a host/guest that cannot serve it: nothing to measure.
_UNAVAILABLE = {"flag_off", "draining", "not_drive", "host_too_old", "guest_lacks_nodefs", "not_implemented"}


@check("volume.node_share.parallel_attach", "volume", kind="correctness", cost="heavy", needs=("fleet",))
def parallel_attach(ctx):
    """N creates joining an open node replica at once: all running, none 503 volume_locked,
    the ones on the replica's host run node and read the volume's bytes."""
    n = int(os.environ.get("GIGA_NODE_SHARE_N", "8"))
    _, tpl = shared_template(ctx)
    with _VOL:
        vols = Vols(ctx)
        try:
            v, _ = vols.make("node-par", sync_mode="drive")
            must_put(ctx, v, "/seed.txt", b"node-share-parallel-7")
            spec = {"/shared": {"volume": v, "share": "node", "share_fallback": "private"}}
            first, _ = ctx.create(template=tpl, volumes=spec)
            m = mount_of(ctx, first, "/shared") or {}
            if m.get("share_effective") != "node":
                why = m.get("share_fallback_reason")
                if why in _UNAVAILABLE:
                    raise Skip(f"node share is not available here ({why})")
                raise Fail(f"first node mount runs {m.get('share_effective')}: {why}")
            code, sb, _ = ctx.req("GET", f"/v1/sandboxes/{first}")
            replica_host = (sb or {}).get("host_id")
            ctx.reserve(n)

            def one(_i):
                body = ctx.create_body(template=tpl, volumes=spec)
                t0 = clock()
                code, b, _ = ctx.req("POST", "/v1/sandboxes", body, timeout=180, retry_503=False)
                return code, b, (clock() - t0) * 1000

            with ThreadPoolExecutor(max_workers=n) as pool:
                res = list(pool.map(one, range(n)))
            bad, ids = [], []
            for code, b, ms in res:
                if isinstance(b, dict) and b.get("id"):
                    ctx.adopt(b["id"])
                    ids.append(b["id"])
                ctx.time("node_share_parallel_create", ms)
                if code == 503 and isinstance(b, dict) and b.get("code") == "volume_locked":
                    bad.append("a create was refused 503 volume_locked")
                elif code not in (200, 201, 202):
                    bad.append(f"create -> {code}: {str(b)[:160]}")
            ctx.metric("node_share_parallel_n", n)
            for sid in ids:
                ctx.wait_state(sid, {"running"}, timeout=180)
                _, sb, _ = ctx.req("GET", f"/v1/sandboxes/{sid}")
                mm = mount_of(ctx, sid, "/shared") or {}
                if (sb or {}).get("host_id") == replica_host and mm.get("share_effective") != "node":
                    bad.append(f"{sid} on the replica's host runs {mm.get('share_effective')}: {mm.get('share_fallback_reason')}")
                out, _, _ = ctx.exec(sid, "cat /shared/seed.txt", check_rc=False)
                if out.strip() != "node-share-parallel-7":
                    bad.append(f"{sid} reads {out.strip()[:60]!r} at /shared/seed.txt")
            if bad:
                raise Fail("; ".join(bad[:6]))
        finally:
            vols.cleanup()
