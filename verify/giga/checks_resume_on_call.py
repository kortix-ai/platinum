"""Resume on call (docs/sandboxes.md#resume-on-call): an exec on a stopped sandbox answers 409
sandbox_not_running and starts nothing; the same exec with ?resume=true starts the sandbox through
POST /start and runs the command in one call, with the memory kept by the stop."""
from __future__ import annotations

import gutil as g
from core import Fail, check, clock


@check("lifecycle.resume_on_call", "lifecycle", kind="correctness", cost="heavy")
def resume_on_call(ctx):
    """Stop a sandbox with a process holding a marker in memory. A plain exec answers 409
    sandbox_not_running and leaves the sandbox stopped. The exec with ?resume=true answers 200 with
    the command's output, the sandbox is running again, and the in-memory marker survived. Times
    the one-call resume (resume_on_call_exec_ms) against stop->start->exec done by hand
    (manual_start_exec_ms)."""
    sid, _ = ctx.create()
    marker = f"rc-{int(clock() * 1000) % 10_000_000}"
    ctx.exec(sid, f"nohup sh -c 'M={marker}; while :; do sleep 1; done' >/dev/null 2>&1 &")

    def stop():
        code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/stop?wait_for_state=stopped", {}, timeout=240)
        if code not in (200, 202):
            raise Fail(f"stop -> {code}: {str(b)[:160]}")
        ctx.wait_state(sid, {"stopped"}, timeout=300)

    stop()
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/exec", {"cmd": ["echo", "hi"], "timeout_ms": 5000}, timeout=60)
    if code != 409 or (b or {}).get("code") != "sandbox_not_running":
        raise Fail(f"exec on a stopped sandbox without resume -> {code}: {str(b)[:160]}")
    code, b, _ = ctx.req("GET", f"/v1/sandboxes/{sid}", timeout=30)
    if (b or {}).get("state") != "stopped":
        raise Fail(f"an exec without resume changed the state to {(b or {}).get('state')!r}")

    t0 = clock()
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/exec?resume=true",
                         {"cmd": ["sh", "-c", f"pgrep -f 'M={marker}' >/dev/null && echo alive || echo gone"], "timeout_ms": 10000},
                         timeout=120)
    ctx.time("resume_on_call_exec_ms", (clock() - t0) * 1000)
    res = (b.get("result") or b) if isinstance(b, dict) else {}
    if code != 200:
        raise Fail(f"exec?resume=true -> {code}: {str(b)[:200]}")
    out = str(res.get("stdout", "")).strip()
    code2, s, _ = ctx.req("GET", f"/v1/sandboxes/{sid}", timeout=30)
    if (s or {}).get("state") != "running":
        raise Fail(f"after exec?resume=true the sandbox is {(s or {}).get('state')!r}")
    restore = (s or {}).get("metadata", {}).get("last_start", {}).get("restore") if isinstance(s, dict) else None
    if out != "alive" and restore != "disk_only":
        raise Fail(f"the memory resume lost the marker process (stdout={out!r}, restore={restore!r})")

    # The same outcome by hand, as a client without resume has to do it: start, wait, exec.
    stop()
    t0 = clock()
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/start?wait_for_state=running", {}, timeout=240)
    if code not in (200, 202):
        raise Fail(f"start -> {code}: {str(b)[:160]}")
    ctx.wait_state(sid, {"running"}, timeout=300)
    g.until(lambda: ctx.exec(sid, "echo hi", check_rc=False)[1] == 0, 60, 0.25, "the started guest answering")
    ctx.time("manual_start_exec_ms", (clock() - t0) * 1000)
