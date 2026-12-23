"""Hot pause (limits.org_overrides[org].hotPause behind flags.hot_pause; apps/api/src/hotPause.ts,
hosts/host-agent/cmd/host-agent/hot_pause.go).

With the check's own org granted a short window, set with the target's operator credential and put back after,
a /pause keeps the VM paused in place for that window instead of writing a memory image and stopping it:

- pause, then resume at once: the pause answers `stopped`, memory_saved null (nothing is saved yet),
  memory_in_place true and hot_pause_until; GET reads
  `stopped` with hotPausedUntil (a paused sandbox is a stopped one) and exec answers 409; the resume answers
  running, restore "memory", hot_resume true, and a process started before the pause is the same process
  after it, its counter still counting;
- pause, then wait past the window: the host runs the stop the pause would have been and reports it
  (hotPausedUntil clears on GET, memory_saved says what that stop saved); the resume is an ordinary one (no
  hot_resume), the box runs with its files, and memory_saved agrees with what the resume restored.

Timed: hot_pause_api, hot_resume_api, spilled_resume_api, hot_spill_reported. Serial: the grant is the
org's, so no other check's pause may run while it is set. No operator credential, or an API without the
grant: Skip.
"""
import time

from core import Fail, Skip, check
from checks_browsers import _operator_key
from checks_browsers_warm_pool import _override

FIELD = "hotPause"
WINDOW_S = 4
COUNTER = "nohup sh -c 'i=0; while :; do i=$((i+1)); echo $i > /root/hp.cnt; sleep 0.05; done' >/dev/null 2>&1 & echo $!"


def _get(ctx, sid):
    code, b, _ = ctx.req("GET", f"/v1/sandboxes/{sid}", timeout=20)
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"GET /v1/sandboxes/{sid} -> {code}: {str(b)[:160]}")
    return b


def _pause(ctx, sid):
    code, b, ms = ctx.req("POST", f"/v1/sandboxes/{sid}/pause?wait_for_state=stopped&wait_timeout_ms=30000", {}, timeout=60)
    if code != 200 or not isinstance(b, dict) or b.get("state") != "stopped":
        raise Fail(f"pause -> {code}: {str(b)[:200]}, wanted 200 stopped")
    return b, ms


def _resume(ctx, sid):
    code, b, ms = ctx.req("POST", f"/v1/sandboxes/{sid}/resume?wait_for_state=running&wait_timeout_ms=30000", {}, timeout=60)
    if code != 200 or not isinstance(b, dict) or b.get("state") != "running":
        raise Fail(f"resume -> {code}: {str(b)[:200]}, wanted 200 running")
    return b, ms


def _counter(ctx, sid):
    return int(ctx.exec(sid, "cat /root/hp.cnt")[0].strip() or 0)


@check("lifecycle.hot_pause_resume", "lifecycle", kind="correctness", cost="heavy", serial=True)
def hot_pause_resume(ctx):
    """With hotPause granted: pause+resume at once runs the same VM again (hot_resume, same process);
    pause, wait past the window, resume is an ordinary resume after the host's own stop."""
    admin = _operator_key(ctx)
    if not admin:
        raise Skip("no operator credential for this target: the hot pause is granted per org by an override")
    org = (ctx.req("GET", "/v1/me")[1] or {}).get("orgId")
    if not org:
        raise Fail("GET /v1/me named no orgId")
    try:
        r = _override(ctx, admin, org, {"set": {FIELD: WINDOW_S}})
    except Fail as e:
        if "not patchable" in str(e):
            raise Skip(f"{FIELD} is not an org override on this API: it has no hot pause")
        raise
    was = (r.get("old") or {}).get(FIELD)
    if (r.get("entry") or {}).get(FIELD) != WINDOW_S:
        raise Skip(f"{FIELD} is not an org override on this API: it has no hot pause")
    try:
        sid, _ = ctx.create()
        pid = ctx.exec(sid, COUNTER)[0].strip()
        ctx.exec(sid, "echo kept > /root/hp.txt && sync")
        time.sleep(0.3)

        # 1. pause, resume at once: in place.
        b, ms = _pause(ctx, sid)
        ctx.time("hot_pause_api", ms)
        if b.get("memory_saved") is not None or b.get("memory_in_place") is not True or not b.get("hot_pause_until"):
            raise Fail(f"a granted pause answered {b}, wanted memory_saved null, memory_in_place true and hot_pause_until")
        g = _get(ctx, sid)
        if g.get("state") != "stopped" or not g.get("hotPausedUntil"):
            raise Fail(f"GET after a hot pause reads state={g.get('state')!r} hotPausedUntil={g.get('hotPausedUntil')!r}")
        code, eb, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/exec", {"cmd": "true"}, retry_503=False)
        if code != 409:
            raise Fail(f"exec of a hot-paused (stopped) box -> {code}: {str(eb)[:160]}, wanted 409")
        rb, ms = _resume(ctx, sid)
        ctx.time("hot_resume_api", ms)
        if rb.get("hot_resume") is not True or rb.get("restore") != "memory" or rb.get("ram_restored") is not True:
            raise Fail(f"a resume inside the window answered {rb}, wanted restore memory and hot_resume true")
        if ctx.exec(sid, f"kill -0 {pid} && echo alive")[0].strip() != "alive":
            raise Fail(f"process {pid} started before the hot pause is gone after its resume")
        before = _counter(ctx, sid)
        time.sleep(0.5)
        if _counter(ctx, sid) <= before:
            raise Fail("the counter process stopped counting after the hot resume")
        if _get(ctx, sid).get("hotPausedUntil"):
            raise Fail("hotPausedUntil still set on a running box")

        # 2. pause, wait past the window: the host's own stop, then an ordinary resume.
        b, ms = _pause(ctx, sid)
        ctx.time("hot_pause_api", ms)
        t0 = time.monotonic()
        end = t0 + WINDOW_S + 60
        while time.monotonic() < end:
            g = _get(ctx, sid)
            if g.get("state") != "stopped":
                raise Fail(f"a hot-paused box left stopped on its own: {g.get('state')!r}")
            if not g.get("hotPausedUntil"):
                break
            time.sleep(0.5)
        else:
            raise Fail(f"the host did not report the end of a {WINDOW_S} s hot pause within {WINDOW_S + 60} s")
        ctx.time("hot_spill_reported", (time.monotonic() - t0) * 1000)
        saved = g.get("memory_saved")
        if saved not in (True, False):
            raise Fail(f"after the host's own stop GET reads memory_saved={saved!r}, wanted what that stop saved")
        rb, ms = _resume(ctx, sid)
        ctx.time("spilled_resume_api", ms)
        if rb.get("hot_resume"):
            raise Fail(f"a resume after the window answered hot_resume: {rb}")
        restored = rb.get("restore")
        if saved is True and restored != "memory" or saved is False and restored != "disk_only":
            raise Fail(f"the stop that ended the window said memory_saved={saved!r}, the resume restored {restored!r}")
        if ctx.exec(sid, "cat /root/hp.txt")[0].strip() != "kept":
            raise Fail("a file written before the pauses is gone after the spilled resume")
        ctx.metric("spilled_restore", restored)
    finally:
        patch = {"set": {FIELD: was}} if isinstance(was, int) and was > 0 else {"unset": [FIELD]}
        try:
            _override(ctx, admin, org, patch)
        except Fail as e:
            ctx.note(f"the org override {FIELD} was not restored: {e}")
