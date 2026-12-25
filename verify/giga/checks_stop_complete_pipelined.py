"""The two-trip stop completion (hosts.complete_pipelined_stop; per org limits.org_overrides[org].completePipelinedStop,
apps/api/src/api/hosts.ts completeStopInTwoTrips): the host's report that a /stop or /pause stopped its sandbox
commits in two database round trips instead of ten. Nothing a caller sees may change.

With the check's own org given the override (the target's operator key, meta.admin_key_file; what was stored is put
back after, on any failure): a sandbox runs a counter process and holds a file; a waited /stop answers stopped with
memory_saved, GET reads stopped with the same memory_saved, and a waited /start answers running with the restore that
memory_saved promised (memory: the counter still runs; disk only: the file is there). The same through /pause and
/resume. With the override set, each stop's report must have taken the two-trip path: its host.sandbox.stop.done
audit row (the operator's audit read, per command) carries metadata.completedIn "two-trip"; a report that fell back
to the ordinary path has none, and fails the check. Without an operator key, or on an API that has no such override, it says so and checks the same contract
with the setting as the API has it: it never Skips (the load lane gates releases on it).

Timed: stop_api, start_api, pause_api, resume_api.
"""
from __future__ import annotations

import time

import gutil as g
from core import Fail, check, request_pause
from checks_browsers import _operator_key
from checks_browsers_warm_pool import _as, _override

FIELD = "completePipelinedStop"
CONFIG_SETTLE_S = 25  # every control-plane instance reads app_config again within ~20 s



def _get(ctx, sid):
    code, b, _ = ctx.req("GET", f"/v1/sandboxes/{sid}", timeout=30)
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"GET /v1/sandboxes/{sid} -> {code}: {str(b)[:160]}")
    return b


def _down(ctx, sid, route):
    """POST /stop or /pause, waited: 200 stopped with memory_saved true or false, and GET agrees."""
    code, b, ms = ctx.req("POST", f"/v1/sandboxes/{sid}/{route}?wait_for_state=stopped&wait_timeout_ms=60000", {}, timeout=120)
    if code != 200 or not isinstance(b, dict) or b.get("state") != "stopped":
        raise Fail(f"{route} -> {code}: {str(b)[:200]}, wanted 200 stopped")
    ctx.time(f"{route}_api", ms)
    saved = b.get("memory_saved")
    if saved not in (True, False):
        raise Fail(f"{route} answered memory_saved={saved!r}: the stop's record was not written with its state")
    g = _get(ctx, sid)
    if g.get("state") != "stopped" or g.get("memory_saved") is not saved:
        raise Fail(f"after {route} GET reads state={g.get('state')!r} memory_saved={g.get('memory_saved')!r}, "
                   f"the {route} answered stopped/{saved!r}")
    return saved


def _two_trip_marks(ctx, admin, sid, stops, timeout_s=20.0):
    """The operator's audit read of this sandbox: each of its `stops` reports (host.sandbox.stop.done) must carry the
    two-trip path's mark (metadata.completedIn, api/hosts.ts STOP_TWO_TRIP_AUDIT). Per command, so it does not
    matter which control-plane process answers the read; a report that fell back to the ordinary path has no mark."""
    deadline = time.monotonic() + timeout_s
    rows = []
    while True:
        code, b, _ = ctx.req("GET", f"/internal/admin/audit.json?q={g.q(sid)}&limit=100", retry_503=False, headers=_as(admin))
        if code != 200 or not isinstance(b, dict):
            raise Fail(f"GET /internal/admin/audit.json?q={sid} -> {code}: {str(b)[:160]}")
        rows = [r for r in b.get("rows") or [] if isinstance(r, dict) and r.get("action") == "host.sandbox.stop.done"
                and r.get("resourceId") == sid]
        if len(rows) >= stops or time.monotonic() >= deadline:
            break
        time.sleep(0.5)
    marks = [((r.get("metadata") or {}).get("completedIn")) for r in rows]
    if len(rows) < stops or any(m != "two-trip" for m in marks):
        raise Fail(f"{stops} stop report(s) of {sid} with {FIELD} on, audit marks {marks}: "
                   "a report completed the ordinary way (the two-trip path fell back or was not tried)")
    return marks


def _counter(ctx, sid, marker):
    """A counter that outlives its call (POST /processes, as checks_stop_discard_memory runs one)."""
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/processes",
                         {"cmd": f"i=0; while :; do i=$((i+1)); echo $i > /root/{marker}.cnt; sleep 0.05; done"}, timeout=60)
    if code != 201:
        raise Fail(f"POST /processes (the counter) -> {code}: {str(b)[:200]}")
    for _ in range(60):
        if _count(ctx, sid, marker) > 0:
            return
        time.sleep(0.5)
    raise Fail("the counter never wrote its count")


def _count(ctx, sid, marker):
    out = ctx.exec(sid, f"cat /root/{marker}.cnt 2>/dev/null || echo 0", check_rc=False)[0].strip()
    return int(out) if out.isdigit() else 0


def _up(ctx, sid, route, saved, marker, counter):
    """POST /start or /resume, waited: 200 running with the restore memory_saved promised, and the guest shows it."""
    code, b, ms = ctx.req("POST", f"/v1/sandboxes/{sid}/{route}?wait_for_state=running&wait_timeout_ms=60000", {}, timeout=180)
    if code != 200 or not isinstance(b, dict) or b.get("state") != "running":
        raise Fail(f"{route} -> {code}: {str(b)[:200]}, wanted 200 running")
    ctx.time(f"{route}_api", ms)
    restored = b.get("restore")
    ctx.metric(f"{route}_restore", str(restored))
    if saved is True and restored != "memory" or saved is False and restored != "disk_only":
        raise Fail(f"the stop said memory_saved={saved!r}, the {route} restored {restored!r}")
    if ctx.exec(sid, f"cat /root/{marker}.txt")[0].strip() != marker:
        raise Fail(f"the file written before the stop is gone after the {route}")
    if saved:
        # A memory resume keeps the guest's processes: the counter started before the stop still counts.
        before = _count(ctx, sid, counter)
        time.sleep(0.5)
        after = _count(ctx, sid, counter)
        if not before or after <= before:
            raise Fail(f"the counter started before the stop does not run after a memory {route} ({before} -> {after})")


@check("sandbox.stop_pipelined_contract", "sandbox", kind="correctness", cost="light")
def stop_pipelined_contract(ctx):
    """With completePipelinedStop on for the check's org: a waited /stop answers stopped with memory_saved, GET
    agrees, and a waited /start brings back what it promised (the counter process, the file); then the same
    through /pause and /resume."""
    admin = _operator_key(ctx)
    org = (ctx.req("GET", "/v1/me")[1] or {}).get("orgId") if admin else None
    if not admin:
        ctx.note(f"no operator key for this target: {FIELD} is not set, the contract is checked with the API's setting")
    elif not org:
        raise Fail("GET /v1/me named no orgId")
    # Put back once a set was ATTEMPTED: a PATCH whose answer was lost may still have landed, and a deadline or
    # a cancel (the load lane's case guard) can interrupt the settle pause. An unknown earlier value is unset.
    restore = None
    on = False
    failed = None
    try:
        if admin and org:
            restore = {"unset": [FIELD]}
            code, r, _ = ctx.req("PATCH", f"/internal/admin/org-overrides/{g.q(org)}", {"set": {FIELD: True}},
                                 retry_503=False, headers=_as(admin))
            if code == 200 and isinstance(r, dict) and r.get("ok"):
                was = (r.get("old") or {}).get(FIELD)
                if isinstance(was, bool):
                    restore = {"set": {FIELD: was}}
                on = True
                ctx.metric("override", "set")
                request_pause(ctx, CONFIG_SETTLE_S)
            else:
                # A 400 is a refusal (an API without the override): nothing landed, nothing to put back. Any other
                # answer may have landed: the field is unset after the check.
                if code == 400:
                    restore = None
                ctx.metric("override", "not set")
                ctx.note(f"{FIELD} could not be set on this API ({code}: {str(r)[:120]}): the contract is checked with the API's setting")
        else:
            ctx.metric("override", "not set")
        sid, _ = ctx.create()
        marker = f"scp-{int(time.time() * 1000) % 10_000_000}"
        ctx.exec(sid, f"echo {marker} > /root/{marker}.txt && sync")
        for n, (down, up) in enumerate((("stop", "start"), ("pause", "resume")), 1):
            # A new counter each round: a disk-only round ends the one before it.
            _counter(ctx, sid, f"{marker}-{down}")
            saved = _down(ctx, sid, down)
            ctx.metric(f"{down}_memory_saved", str(saved))
            # With the setting on, the report must have taken the two-trip path: a silent fallback fails here.
            if on:
                ctx.metric(f"{down}_path", ",".join(_two_trip_marks(ctx, admin, sid, n)))
            _up(ctx, sid, up, saved, marker, f"{marker}-{down}")
        if not on:
            ctx.note(f"{FIELD} was not set here: the contract is checked, the two-trip path is not asserted")
    except BaseException as e:
        failed = e
        raise
    finally:
        if restore:
            try:
                # Past a deadline or a cancel the case guard refuses every request (Ctx.req): the put-back runs in
                # the bounded teardown phase it permits.
                with ctx.cleanup_phase():
                    _override(ctx, admin, org, restore)
            except BaseException as e:  # a failed restore is the failure only when the check itself passed
                ctx.metric("restore_failed", str(e)[:200])
                if failed is None:
                    raise
