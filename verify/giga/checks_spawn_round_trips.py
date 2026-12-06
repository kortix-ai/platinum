"""Create, clone and fork with fewer sequential database round trips, under the org setting
spawnFewerRoundTrips (off by default, flags.spawn_fewer_round_trips; apps/api/src/api/sandboxes.ts,
creditGateCache.ts creditGateCached, templateLookup.ts refresh-ahead, scheduler.ts HOST_FACTS_RETURNING).

Prod's control plane reaches its database at ~20 ms a round trip, so the create handler spent 130-240 ms
(clone ~900 ms) before the host heard of the box. With the setting on, a create reuses the credit gate's
admit for up to 2 s, refreshes its template ahead of expiry, takes the reserved host's facts from the
reservation instead of re-reading the host in its transaction, and answers its region from those facts;
clone and fork send their independent reads together and their insert transaction in two flights.

None of that may change what a caller sees. With the operator key (meta.admin_key_file) the check turns
the setting on for its own org (PATCH /internal/admin/org-overrides/<org> {"set": {"spawnFewerRoundTrips":
true}}), waits 45 s for every control-plane node's config refresh, then: two creates back to back (the
second rides the cached gate) each run, and each create's answer names the region GET /v1/sandboxes/<id>
reports; a snapshot of the first is cloned and the clone runs and answers an exec; the first is forked and
the fork runs. Every sandbox is deleted, and the org's old value is put back, pass or fail.
"""
from __future__ import annotations

import os

import gutil as g
from core import Fail, Skip, check, request_pause

SETTLE_S = 45  # app_config refreshes every 20 s on every control-plane node
KEY = "spawnFewerRoundTrips"


def _admin(ctx):
    p = ctx.t.meta.get("admin_key_file")
    return open(os.path.expanduser(p)).read().strip() if p and os.path.exists(os.path.expanduser(p)) else None


def _setting_on(ctx, admin):
    """spawnFewerRoundTrips on for this run's org; returns the undo (the org's old value, or unset)."""
    code, me, _ = ctx.req("GET", "/v1/me")
    org = me.get("orgId") if code == 200 and isinstance(me, dict) else None
    if not org:
        raise Fail(f"GET /v1/me -> {code}: named no orgId")

    def patch(body):
        c, b, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{g.q(org)}", body, timeout=30,
                          retry_503=False, headers={"Authorization": f"Bearer {admin}"})
        if c != 200 or not isinstance(b, dict) or not b.get("ok"):
            raise Fail(f"PATCH /internal/admin/org-overrides/{org} {body} -> {c}: {str(b)[:200]}")
        return b

    old = (patch({"set": {KEY: True}}).get("old") or {}).get(KEY)
    ctx.metric("spawn_fewer_round_trips_old", old if isinstance(old, bool) else "unset")
    return lambda: patch({"set": {KEY: old}} if isinstance(old, bool) else {"unset": [KEY]})


def _child(ctx, code, b, what):
    """A clone's or fork's answer: adopted for cleanup, then waited to running."""
    cid = b.get("id") if isinstance(b, dict) else None
    if cid:
        ctx.adopt(cid)
    if code not in (200, 201, 202) or not str(cid or "").startswith("sbx_"):
        raise Fail(f"{what} -> {code}: {str(b)[:200]}")
    ctx.wait_state(cid, {"running"}, timeout=300)
    return cid


@check("create.fewer_round_trips", "create", kind="correctness", cost="heavy")
def fewer_round_trips(ctx):
    """With spawnFewerRoundTrips on for the org, two creates in a row run and answer the region GET reports;
    a clone of a snapshot and a fork both run."""
    admin = _admin(ctx)
    if not admin:
        raise Skip("needs the operator key (meta.admin_key_file): the setting is per org and off by default")
    ctx.reserve(4)
    undo = _setting_on(ctx, admin)
    try:
        request_pause(ctx, SETTLE_S)
        first = None
        for i in range(2):
            body = ctx.create_body(wait=True)
            code, b, ms = ctx.req("POST", "/v1/sandboxes", body, timeout=180, retry_503=False)
            sid = b.get("id") if isinstance(b, dict) else None
            if sid:
                ctx.adopt(sid)
            if code not in (200, 201, 202) or not sid:
                raise Fail(f"create {i + 1} with the setting on -> {code}: {str(b)[:200]}")
            ctx.time(f"create_{i + 1}_ms", ms)
            if b.get("state") != "running":
                ctx.wait_state(sid, {"running"}, timeout=180)
            c, got, _ = ctx.req("GET", f"/v1/sandboxes/{sid}", timeout=20)
            if c != 200 or not isinstance(got, dict):
                raise Fail(f"GET /v1/sandboxes/{sid} -> {c}: {str(got)[:160]}")
            if not b.get("region") or b.get("region") != got.get("region"):
                raise Fail(f"create {i + 1} answered region {b.get('region')!r}, GET reports {got.get('region')!r}")
            first = first or sid
        ctx.exec(first, "echo fewer-round-trips > /root/frt.txt && sync")
        code, s, _ = ctx.req("POST", f"/v1/sandboxes/{first}/snapshot", {}, timeout=240, retry_503=False)
        snap = s.get("id") if isinstance(s, dict) else None
        if code not in (200, 202) or not str(snap).startswith("snap_"):
            raise Fail(f"snapshot -> {code}: {str(s)[:160]}")
        g.until(lambda: snap in str(ctx.req("GET", f"/v1/sandboxes/{first}/snapshots")[1]), 360, 2, f"snapshot {snap} listed")
        code, b, ms = ctx.req("POST", f"/v1/sandboxes/{first}/clone", {"snapshot_id": snap}, timeout=120, retry_503=False)
        ctx.time("clone_ms", ms)
        clone = _child(ctx, code, b, "clone with the setting on")
        out, _, _ = ctx.exec(clone, "cat /root/frt.txt")
        if out.strip() != "fewer-round-trips":
            raise Fail(f"the clone does not carry its snapshot's file: {out[:80]!r}")
        code, b, ms = ctx.req("POST", f"/v1/sandboxes/{first}/fork", {}, timeout=300, retry_503=False)
        ctx.time("fork_ms", ms)
        _child(ctx, code, b, "fork with the setting on")
    finally:
        with ctx.cleanup_phase():
            for sid in list(ctx.sandboxes):
                ctx.delete(sid)
            undo()
