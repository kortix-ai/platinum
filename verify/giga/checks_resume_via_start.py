"""POST /v1/sandboxes/:id/resume served by /start's handler (flags.resume_via_start, limits.org_overrides[org].resumeViaStart;
apps/api/src/api/sandboxes.ts servedAsResume). Nothing a caller sees may change but the time.

With the check's own org granted resumeViaStart (set with the target's operator credential, put back after):

- pause (waited to stopped), then resume waited to running: 200 running with its host_id; when the pause saved
  memory, the resume restored it (restore "memory") and a process started before the pause is the same process
  after it; a file written before the pause is there;
- a resume of the running box answers 200 running with its host_id;
- pause and resume back to back, the pause still stopping: the resume lets it settle and answers running;
- a resume of a sandbox that does not exist answers 404 sandbox_not_found.

Timed: resume_api (the waited resume after a waited pause). Without an operator credential, or on an API where
resumeViaStart is not an org override, the same contract is asserted with the setting as the API has it, and the
check says so: it never skips.
"""
import time

from core import Fail, check, request_pause
from checks_browsers import _operator_key
from checks_browsers_warm_pool import _override

FIELD = "resumeViaStart"
CONFIG_SETTLE_S = 25  # every control-plane process reads app_config again within ~20 s
# setsid: an exec ends its session's process group, so a plain background job would be gone before the pause.
LOOP = ("(setsid sh -c 'echo $$ > /root/rvs.pid; while :; do sleep 1; done' </dev/null >/dev/null 2>&1 &); "
        "for i in 1 2 3 4 5 6 7 8 9 10; do [ -s /root/rvs.pid ] && break; sleep 0.1; done; cat /root/rvs.pid")


def _pause(ctx, sid, wait=True):
    q = "?wait_for_state=stopped&wait_timeout_ms=30000" if wait else ""
    code, b, ms = ctx.req("POST", f"/v1/sandboxes/{sid}/pause{q}", {}, timeout=60)
    if code not in ((200,) if wait else (200, 202)) or not isinstance(b, dict):
        raise Fail(f"pause{q} -> {code}: {str(b)[:200]}")
    if wait and b.get("state") != "stopped":
        raise Fail(f"a waited pause answered {b}, wanted state stopped")
    return b, ms


def _resume(ctx, sid):
    code, b, ms = ctx.req("POST", f"/v1/sandboxes/{sid}/resume?wait_for_state=running&wait_timeout_ms=60000", {}, timeout=90)
    if code != 200 or not isinstance(b, dict) or b.get("state") != "running" or b.get("id") != sid or not b.get("host_id"):
        raise Fail(f"resume -> {code}: {str(b)[:200]}, wanted 200 running with its id and host_id")
    return b, ms


def _grant(ctx):
    """Turn resumeViaStart on for this check's org. Returns (admin, org, old) when it did, else None (noted)."""
    admin = _operator_key(ctx)
    if not admin:
        ctx.note("no operator credential for this target: the contract is checked with the setting as it is")
        return None
    org = (ctx.req("GET", "/v1/me")[1] or {}).get("orgId")
    if not org:
        raise Fail("GET /v1/me named no orgId")
    try:
        r = _override(ctx, admin, org, {"set": {FIELD: True}})
    except BaseException as e:
        if isinstance(e, Fail) and "not patchable" in str(e):
            ctx.note(f"{FIELD} is not an org override on this API: the contract is checked with /resume's own handler")
            return None
        # The set may have landed with its answer lost: take it back (the field is this check's own).
        try:
            _restore(ctx, (admin, org, None))
        except BaseException as undo:
            ctx.note(f"the org override {FIELD} may be left set: {undo}")
        raise
    granted = admin, org, (r.get("old") or {}).get(FIELD)
    if (r.get("entry") or {}).get(FIELD) is not True:
        ctx.note(f"{FIELD} did not stick on this API: the contract is checked with /resume's own handler")
        _restore(ctx, granted)
        return None
    return granted


def _restore(ctx, granted):
    # In the case's cleanup phase: on the load lane a deadline or a stop that ended the check would otherwise
    # refuse this request too, before it is sent (core.Ctx.cleanup_phase).
    admin, org, old = granted
    with ctx.cleanup_phase():
        _override(ctx, admin, org, {"set": {FIELD: old}} if isinstance(old, bool) else {"unset": [FIELD]})


@check("sandbox.resume_via_start_contract", "sandbox", kind="correctness", cost="light")
def resume_via_start_contract(ctx):
    """A resume served by /start's handler answers as /resume always did: running with its host and its memory
    after a pause, running for a running box, running after a pause it had to let settle, 404 for no such box."""
    granted, failed = None, None
    try:
        granted = _grant(ctx)
        ctx.metric("resume_via_start", granted is not None)
        if granted:
            request_pause(ctx, CONFIG_SETTLE_S)
        sid, _ = ctx.create()
        pid = ctx.exec(sid, LOOP)[0].strip()
        if not pid.isdigit() or ctx.exec(sid, f"kill -0 {pid} && echo alive", check_rc=False)[0].strip() != "alive":
            raise Fail(f"the background process did not start: {pid[:80]!r}")
        ctx.exec(sid, "echo kept > /root/rvs.txt && sync")

        # 1. A waited pause, then a waited resume.
        pb, _ = _pause(ctx, sid)
        rb, ms = _resume(ctx, sid)
        ctx.time("resume_api", ms)
        if pb.get("memory_saved") is True:
            if rb.get("restore") != "memory" or rb.get("ram_restored") is not True:
                raise Fail(f"the pause saved memory, the resume answered {rb}, wanted restore memory")
            if ctx.exec(sid, f"kill -0 {pid} && echo alive", check_rc=False)[0].strip() != "alive":
                raise Fail(f"process {pid} started before the pause is gone after the resume")
        else:
            ctx.note(f"the pause answered memory_saved={pb.get('memory_saved')!r}: the process is not expected back")
        if ctx.exec(sid, "cat /root/rvs.txt")[0].strip() != "kept":
            raise Fail("the file written before the pause is gone after the resume")
        code, g, _ = ctx.req("GET", f"/v1/sandboxes/{sid}")
        if code != 200 or (g or {}).get("state") != "running":
            raise Fail(f"GET after the resume -> {code}: {str(g)[:160]}, wanted running")

        # 2. A resume of the running box.
        code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/resume", {}, retry_503=False)
        if code != 200 or not isinstance(b, dict) or b.get("state") != "running" or b.get("host_id") != rb.get("host_id"):
            raise Fail(f"resume of a running box -> {code}: {str(b)[:200]}, wanted 200 running on {rb.get('host_id')}")

        # 3. Pause and resume back to back: the resume lets the pause settle.
        _pause(ctx, sid, wait=False)
        _resume(ctx, sid)
        if ctx.exec(sid, "echo back")[0].strip() != "back":
            raise Fail("the guest does not answer after a pause and a resume back to back")

        # 4. No such sandbox.
        code, b, _ = ctx.req("POST", "/v1/sandboxes/sbx_00000000000000000000000000/resume", {}, retry_503=False)
        if code != 404 or (b or {}).get("code") != "sandbox_not_found":
            raise Fail(f"resume of no such sandbox -> {code}: {str(b)[:160]}, wanted 404 sandbox_not_found")
    except BaseException as e:
        failed = e
        raise
    finally:
        if granted:
            try:
                _restore(ctx, granted)
            except BaseException as e:  # a failed restore is the failure only when the check itself passed
                ctx.note(f"the org override {FIELD} was not restored: {e}")
                if failed is None:
                    raise
