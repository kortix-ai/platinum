"""Durable snapshots (apps/api/src/snapshotsDurable.ts): with the org's durableSnapshots on, a user
snapshot outlives its sandbox. The check deletes the sandbox, then boots a NEW sandbox from the snapshot
(POST /v1/sandboxes/from-snapshot) and reads back the file written before the snapshot, finds the
snapshot by its id alone, and deletes it by its id alone. It turns the setting on for its own org with
the operator key (meta.admin_key_file) and puts back what was stored, after any failure; without the key
it is a Skip."""
from __future__ import annotations

import json
import os
import time

import gutil as g
from core import Fail, Skip, check, clock, request_pause

FIELD = "durableSnapshots"
CONFIG_SETTLE_S = 25  # every control-plane instance reads app_config again within ~20 s


def _operator_key(ctx):
    """The target's operator credential (meta.admin_key_file), read, never printed; None without one."""
    p = (ctx.t.meta or {}).get("admin_key_file")
    if not p or not os.path.exists(os.path.expanduser(p)):
        return None
    return open(os.path.expanduser(p)).read().strip() or None


def _org_override(ctx, key, org, body):
    """PATCH one org's overrides; returns the answer (it carries "old", the org's entry before)."""
    code, b = g.raw(ctx, "PATCH", f"/internal/admin/org-overrides/{org}", data=json.dumps(body).encode(),
                    headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"}, auth=False)[:2]
    parsed = g.jbody(b)
    if code != 200 or not isinstance(parsed, dict):
        raise Fail(f"PATCH /internal/admin/org-overrides {body} -> {code}: {str(b)[:200]}")
    return parsed


@check("snapshot.durable_outlives_sandbox", "snapshot", kind="correctness", cost="heavy", needs=("fleet",))
def durable_outlives_sandbox(ctx):
    """A durable snapshot outlives its sandbox: after DELETE of the sandbox, POST /v1/sandboxes/from-snapshot
    boots a new sandbox holding the snapshot's file, GET /v1/sandboxes/snapshots/:id finds it, and DELETE
    /v1/sandboxes/snapshots/:id removes it."""
    key = _operator_key(ctx)
    if not key:
        raise Skip(f"needs the operator key (meta.admin_key_file) to turn on {FIELD} for this org")
    code, me, _ = ctx.req("GET", "/v1/me")
    org = me.get("orgId") if code == 200 and isinstance(me, dict) else None
    if not org:
        raise Fail(f"GET /v1/me -> {code}: {str(me)[:160]}")
    old = (_org_override(ctx, key, org, {"set": {FIELD: True}}).get("old") or {}).get(FIELD)
    failed = None
    try:
        request_pause(ctx, CONFIG_SETTLE_S)
        sid, _ = ctx.create()
        marker = f"durable-{ctx.run_id}-{int(time.time())}"
        ctx.exec(sid, f"echo {marker} > /root/durable.txt && sync")
        t0 = clock()
        code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/snapshot", {}, timeout=240)
        snap = (b or {}).get("id") if isinstance(b, dict) else None
        if code not in (200, 201, 202) or not snap:
            raise Fail(f"snapshot -> {code}: {str(b)[:160]}")
        g.until(lambda: snap in str(ctx.req("GET", f"/v1/sandboxes/{sid}/snapshots")[1]), 360, 2, f"snapshot {snap} listed")
        ctx.time("snapshot_to_listed", (clock() - t0) * 1000)

        code, b, _ = ctx.req("DELETE", f"/v1/sandboxes/{sid}")
        if code not in (200, 202, 204):
            raise Fail(f"DELETE sandbox -> {code}: {str(b)[:160]}")
        g.until(lambda: ctx.req("GET", f"/v1/sandboxes/{sid}")[0] == 404, 120, 1, f"sandbox {sid} deleted")
        # The host's delete runs after the row is stamped: give it time to have run before booting.
        time.sleep(5)

        code, b, _ = ctx.req("GET", f"/v1/sandboxes/snapshots/{snap}")
        if code != 200 or not isinstance(b, dict) or b.get("durable") is not True or b.get("sandbox_deleted") is not True:
            raise Fail(f"GET /v1/sandboxes/snapshots/{snap} after the sandbox's delete -> {code}: {str(b)[:200]}")

        t0 = clock()
        code, b, _ = ctx.req("POST", "/v1/sandboxes/from-snapshot?wait_for_state=running&wait_timeout_ms=60000",
                             {"snapshot_id": snap}, timeout=240)
        nid = (b or {}).get("id") if isinstance(b, dict) else None
        if nid:
            ctx.adopt(nid)
        if code != 201 or not nid:
            raise Fail(f"from-snapshot -> {code}: {str(b)[:200]}")
        ctx.wait_state(nid, {"running"}, timeout=240)
        ctx.time("from_snapshot_to_running", (clock() - t0) * 1000)
        got = ctx.exec(nid, "cat /root/durable.txt")[0].strip()
        if got != marker:
            raise Fail(f"the sandbox booted from the snapshot reads {got!r}, wanted {marker!r}")

        code, b, _ = ctx.req("DELETE", f"/v1/sandboxes/snapshots/{snap}")
        if code != 200 or not isinstance(b, dict) or b.get("deleted") is not True:
            raise Fail(f"DELETE /v1/sandboxes/snapshots/{snap} -> {code}: {str(b)[:160]}")
        if ctx.req("GET", f"/v1/sandboxes/snapshots/{snap}")[0] != 404:
            raise Fail(f"snapshot {snap} is still found after its delete")
    except BaseException as e:
        failed = e
        raise
    finally:
        try:
            _org_override(ctx, key, org, {"set": {FIELD: old}} if isinstance(old, bool) else {"unset": [FIELD]})
        except BaseException as e:  # a failed restore is the failure only when the check itself passed
            ctx.metric("restore_failed", str(e)[:200])
            if failed is None:
                raise
