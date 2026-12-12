"""A create from a snapshot answers running only once it is running (POST /v1/sandboxes/from-snapshot).

The host's running report of that cold boot may commit in one database round trip instead of four
(hosts.complete_pipelined_clone, the org override completePipelinedClone, api/hosts.ts
completeRunningInOneTrip). What a caller sees must not change: the waited POST answers 201 running, the
first GET right after it says running, the first exec right after it runs and reads the file written
before the snapshot, and a second create from the same snapshot does the same. With the operator key
(meta.admin_key_file) the check turns the one-trip report on for its own org, so it runs the new path,
and puts back what was stored, after any failure; without the key it runs the path the org has.
"""
from __future__ import annotations

import json
import os
import time

import gutil as g
from core import Fail, check, clock, request_pause

FIELDS = ("completePipelined", "completePipelinedClone")
CONFIG_SETTLE_S = 25  # every control-plane instance reads app_config again within ~20 s


def _operator_key(ctx):
    """The target's operator credential (meta.admin_key_file), read, never printed; None without one."""
    p = (ctx.t.meta or {}).get("admin_key_file")
    if not p or not os.path.exists(os.path.expanduser(p)):
        return None
    with open(os.path.expanduser(p)) as f:
        return f.read().strip() or None


def _org_override(ctx, key, org, body):
    """PATCH one org's overrides; returns the answer (it carries "old", the org's entry before)."""
    code, b = g.raw(ctx, "PATCH", f"/internal/admin/org-overrides/{org}", data=json.dumps(body).encode(),
                    headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"}, auth=False)[:2]
    parsed = g.jbody(b)
    if code != 200 or not isinstance(parsed, dict):
        raise Fail(f"PATCH /internal/admin/org-overrides {body} -> {code}: {str(b)[:200]}")
    return parsed


def _restore_and_prove(ctx, snap, marker, n):
    """One waited create from `snap`: 201 running, GET running, the first exec reads `marker`."""
    ctx.reserve()
    t0 = clock()
    code, b, _ = ctx.req("POST", "/v1/sandboxes/from-snapshot?wait_for_state=running&wait_timeout_ms=60000",
                         {"snapshot_id": snap}, timeout=240)
    ms = (clock() - t0) * 1000
    nid = (b or {}).get("id") if isinstance(b, dict) else None
    if nid:
        ctx.adopt(nid)
    if code != 201 or not nid:
        raise Fail(f"from-snapshot #{n} -> {code}: {str(b)[:200]}")
    if b.get("state") != "running" or b.get("snapshot_id") != snap:
        raise Fail(f"from-snapshot #{n} answered {json.dumps(b)[:200]}, wanted state running from {snap}")
    ctx.time("from_snapshot_running_ms", ms)
    # Right after the answer, with no wait in between: what an SDK does next.
    code, row, _ = ctx.req("GET", f"/v1/sandboxes/{nid}")
    if code != 200 or not isinstance(row, dict) or row.get("state") != "running":
        raise Fail(f"GET {nid} right after from-snapshot #{n} -> {code}: {str(row)[:200]}")
    got = ctx.exec(nid, "cat /root/restore-check.txt")[0].strip()
    if got != marker:
        raise Fail(f"{nid} (from-snapshot #{n}) reads {got!r}, wanted {marker!r}")
    return nid


@check("snapshot.from_snapshot_running", "snapshot", kind="correctness", cost="heavy", needs=("fleet",))
def from_snapshot_running(ctx):
    """POST /v1/sandboxes/from-snapshot?wait_for_state=running answers 201 running; the sandbox reads
    running on the next GET and its first exec reads the file written before the snapshot; twice from one
    snapshot. With the operator key, on the one-trip running report (completePipelined + Clone)."""
    key = _operator_key(ctx)
    org = None
    old = None          # the org's entries before the PATCH; None until a PATCH may have applied
    snap = None
    failed = None
    try:
        if key:
            code, me, _ = ctx.req("GET", "/v1/me")
            org = me.get("orgId") if code == 200 and isinstance(me, dict) else None
            if not org:
                raise Fail(f"GET /v1/me -> {code}: {str(me)[:160]}")
            old = {}    # a PATCH whose answer is lost may still have applied: put back as unset
            before = _org_override(ctx, key, org, {"set": {f: True for f in FIELDS}}).get("old") or {}
            old = {f: before.get(f) for f in FIELDS}
            ctx.metric("one_trip_clone", True)
            request_pause(ctx, CONFIG_SETTLE_S)
        else:
            ctx.metric("one_trip_clone", "org default (no operator key)")
        sid, _ = ctx.create()
        marker = f"restore-{ctx.run_id}-{int(time.time())}"
        ctx.exec(sid, f"echo {marker} > /root/restore-check.txt && sync")
        code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/snapshot", {}, timeout=240)
        snap = (b or {}).get("id") if isinstance(b, dict) else None
        if code not in (200, 201, 202) or not snap:
            raise Fail(f"snapshot -> {code}: {str(b)[:160]}")
        g.until(lambda: snap in str(ctx.req("GET", f"/v1/sandboxes/{sid}/snapshots")[1]), 360, 2, f"snapshot {snap} listed")
        for n in (1, 2):
            nid = _restore_and_prove(ctx, snap, marker, n)
            ctx.delete(nid)
        code, b, _ = ctx.req("DELETE", f"/v1/sandboxes/snapshots/{snap}")
        if code != 200:
            raise Fail(f"DELETE /v1/sandboxes/snapshots/{snap} -> {code}: {str(b)[:160]}")
        snap = None
    except BaseException as e:
        failed = e
        raise
    finally:
        # A snapshot a failure left: removed here, not left to its sandbox's teardown (a durable one, which
        # another check may turn on for this org meanwhile, would outlive its sandbox and keep billing).
        if snap:
            try:
                ctx.req("DELETE", f"/v1/sandboxes/snapshots/{snap}")
            except BaseException as e:
                ctx.metric("snapshot_cleanup_failed", str(e)[:200])
        if key and org and old is not None:
            try:
                keep = {f: v for f, v in old.items() if isinstance(v, bool)}
                drop = [f for f in FIELDS if f not in keep]
                body = {**({"set": keep} if keep else {}), **({"unset": drop} if drop else {})}
                _org_override(ctx, key, org, body)
            except BaseException as e:  # a failed restore is the failure only when the check itself passed
                ctx.metric("restore_failed", str(e)[:200])
                if failed is None:
                    raise
