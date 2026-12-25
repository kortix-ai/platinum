"""flags.snapshot_route_fast (apps/api/src/api/sandboxes.ts POST /:id/snapshot): the route waits 6 database round
trips instead of 12. Its reads before the capture go out together, the row its completion already wrote is not
inserted again, and its audit row is not waited for. Nothing a caller sees may change.

With the check's own org granted the setting (limits.org_overrides[org].snapshotRouteFast, set with the target's
operator credential and put back after): POST /:id/snapshot answers 200 with the snapshot's id, its sandbox, a
positive size and signed true; the list holds exactly one row with that id and size; the org's audit log holds one
sandbox.snapshot row for the sandbox (written as the answer leaves, durably); a restore from the snapshot brings the
disk back; a stopped sandbox's snapshot is refused 409 sandbox_not_running, as before; DELETE removes it.
No operator credential, or an API without the setting: the same contract with the org as it is, said in the notes.
Never a Skip.
"""
from __future__ import annotations

import time
from datetime import datetime, timedelta, timezone

import gutil as g
from core import Fail, check, clock, request_pause
from checks_browsers import _operator_key
from checks_browsers_warm_pool import _override

FIELD = "snapshotRouteFast"
CONFIG_SETTLE_S = 25  # every control-plane instance reads app_config again within ~20 s


def _grant(ctx, held):
    """Turn the setting on for this check's org. `held` is filled BEFORE the PATCH goes out, so the check's
    finally puts the org back whatever happens after (a lost answer, a deadline in the settle wait): the old
    value when the answer said it, else the field unset."""
    admin = _operator_key(ctx)
    if not admin:
        ctx.note(f"no operator credential on this target: {FIELD} not granted, the contract is checked as the org is")
        return
    code, me, _ = ctx.req("GET", "/v1/me")
    org = me.get("orgId") if code == 200 and isinstance(me, dict) else None
    if not org:
        raise Fail(f"GET /v1/me -> {code}: {str(me)[:160]}")
    held.update(admin=admin, org=org, attempted=True)
    try:
        r = _override(ctx, admin, org, {"set": {FIELD: True}})
    except Fail as e:
        if "not patchable" in str(e):
            held["attempted"] = False  # refused: nothing was written
            ctx.note(f"{FIELD} is not an org override on this API: the contract is checked without it")
            return
        raise
    held["old"] = (r.get("old") or {}).get(FIELD)
    if (r.get("entry") or {}).get(FIELD) is not True:
        ctx.note(f"{FIELD} did not take on this API: the contract is checked without it")
        return
    ctx.metric("granted", True)
    request_pause(ctx, CONFIG_SETTLE_S)


def _put_back(ctx, held):
    if not held.get("attempted"):
        return
    was = held.get("old")
    # Teardown is permitted past the case's deadline or stop on the lane; outside cleanup_phase the request
    # itself would raise Incomplete before the PATCH went out, and the set would stay.
    with ctx.cleanup_phase():
        _override(ctx, held["admin"], held["org"], {"set": {FIELD: was}} if isinstance(was, bool) else {"unset": [FIELD]})


def _audit_rows(ctx, sid, since):
    """The org's sandbox.snapshot audit rows for `sid` since `since`, or None when this key cannot read the log."""
    code, b, _ = ctx.req("GET", f"/v1/audit?action=sandbox.snapshot&since={since}&limit=200", timeout=30, retry_503=True)
    if code == 403:
        return None
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"GET /v1/audit?action=sandbox.snapshot -> {code}: {str(b)[:160]}")
    return [r for r in b.get("rows") or [] if isinstance(r, dict) and r.get("resourceId") == sid and r.get("action") == "sandbox.snapshot"]


@check("snapshot.route_fast_contract", "snapshot", kind="correctness", cost="heavy")
def route_fast_contract(ctx):
    """With snapshotRouteFast granted: POST /:id/snapshot answers 200 (id, sandbox_id, size_bytes, signed), one listed
    row, one sandbox.snapshot audit row; a restore brings the snapshot-time disk back; a stopped box is refused 409
    sandbox_not_running; DELETE removes the snapshot."""
    since = (datetime.now(timezone.utc) - timedelta(minutes=5)).strftime("%Y-%m-%dT%H:%M:%SZ")
    held = {}
    failed = None
    try:
        _grant(ctx, held)
        sid, _ = ctx.create()
        marker = f"routefast-{ctx.run_id}-{int(time.time())}"
        ctx.exec(sid, f"echo {marker} > /root/keep.txt && sync")
        t0 = clock()
        code, b, ms = ctx.req("POST", f"/v1/sandboxes/{sid}/snapshot", {}, timeout=240)
        if code != 200 or not isinstance(b, dict):
            raise Fail(f"snapshot -> {code}: {str(b)[:200]}, wanted 200 (the host finished it inside the route's wait)")
        snap = b.get("id")
        if not snap or b.get("sandbox_id") != sid or not isinstance(b.get("size_bytes"), int) or b["size_bytes"] <= 0 \
                or b.get("signed") is not True:
            raise Fail(f"snapshot answered {b}, wanted its id, sandbox_id {sid}, a positive size_bytes and signed true")
        ctx.time("snapshot_api", ms)
        listed = [s for s in (ctx.req("GET", f"/v1/sandboxes/{sid}/snapshots")[1] or []) if isinstance(s, dict) and s.get("id") == snap]
        if len(listed) != 1:
            raise Fail(f"the list holds {len(listed)} rows for {snap} right after the 200, wanted exactly 1")
        ctx.time("snapshot_to_listed", (clock() - t0) * 1000)
        size = listed[0].get("size_bytes", listed[0].get("sizeBytes"))
        if size is not None and int(size) != b["size_bytes"]:
            raise Fail(f"the list says size {size}, the snapshot answered {b['size_bytes']}")
        if _audit_rows(ctx, sid, since) is None:
            ctx.note("this key cannot read the org's audit log (403): the audit row is not checked")
        else:
            rows = g.until(lambda: _audit_rows(ctx, sid, since) or None, 30, 1, f"the sandbox.snapshot audit row of {sid}")
            if len(rows) != 1:
                raise Fail(f"{len(rows)} sandbox.snapshot audit rows for {sid}, wanted 1")

        ctx.exec(sid, "echo JUNK > /root/junk.txt && rm /root/keep.txt && sync")
        code, rb, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/restore", {"snapshot_id": snap}, timeout=240)
        if code not in (200, 201, 202):
            raise Fail(f"restore from {snap} -> {code}: {str(rb)[:200]}")
        ctx.wait_state(sid, {"running"}, timeout=600)
        got = g.until(lambda: (lambda r: r[0] if r[1] == 0 else None)(
            ctx.exec(sid, "cat /root/keep.txt 2>/dev/null; ls /root/junk.txt 2>/dev/null; echo END", check_rc=False)),
            30, 2, "the restored guest answering")
        if marker not in got:
            raise Fail(f"the restore did not bring back the file written before the snapshot: {got[:120]!r}")
        if "junk.txt" in got:
            raise Fail("the restore left the file written after the snapshot")

        code, db_, _ = ctx.req("DELETE", f"/v1/sandboxes/{sid}/snapshots/{snap}")
        if code not in (200, 202, 204):
            raise Fail(f"DELETE snapshot {snap} -> {code}: {str(db_)[:160]}")
        g.until(lambda: snap not in str(ctx.req("GET", f"/v1/sandboxes/{sid}/snapshots")[1]), 60, 2, f"snapshot {snap} gone from the list")

        # A refusal keeps its answer: a stopped box's snapshot is 409 sandbox_not_running and queues nothing.
        code, sb, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/stop?wait_for_state=stopped&wait_timeout_ms=60000", {}, timeout=120)
        if code not in (200, 202):
            raise Fail(f"stop {sid} -> {code}: {str(sb)[:160]}")
        ctx.wait_state(sid, {"stopped"}, timeout=180)
        code, rb, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/snapshot", {}, timeout=60, retry_503=False)
        if code != 409 or not isinstance(rb, dict) or rb.get("code") != "sandbox_not_running":
            raise Fail(f"a stopped sandbox's snapshot -> {code}: {str(rb)[:200]}, wanted 409 sandbox_not_running")
    except BaseException as e:
        failed = e
        raise
    finally:
        try:
            _put_back(ctx, held)
        except BaseException as e:
            ctx.note(f"the org override {FIELD} was not put back: {e}")
            if failed is None:
                raise
