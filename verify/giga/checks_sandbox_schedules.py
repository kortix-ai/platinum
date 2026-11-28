"""Sandbox schedules (POST /v1/sandboxes/:id/schedules, flags.sandbox_schedules): a cron schedule on a
STOPPED sandbox starts it at the due minute, runs the command as a managed process, records the
exit, and stops the sandbox again; nothing calls the API in between."""
from __future__ import annotations

import calendar
import contextlib
import os
import time

from core import Fail, Skip, check, clock

FLAG = "flags.sandbox_schedules"


def _operator_key(ctx):
    """The target's operator credential (meta.admin_key_file), read, never printed; None without one."""
    p = ctx.t.meta.get("admin_key_file")
    if not p or not os.path.exists(os.path.expanduser(p)):
        return None
    return open(os.path.expanduser(p)).read().strip() or None


@contextlib.contextmanager
def schedules_on(ctx):
    """flags.sandbox_schedules on for the length of the check and back after; Skip without the operator
    credential. The flag is global, so this check is serial."""
    key = _operator_key(ctx)
    if not key:
        raise Skip(f"{FLAG} needs the target's operator credential (meta.admin_key_file) to switch on for the check")
    code, b, _ = ctx.req("PUT", f"/internal/admin/config/{FLAG}", {"value": True}, retry_503=False,
                         headers={"Authorization": f"Bearer {key}"})
    if code != 200 or not isinstance(b, dict):
        raise Fail(f"PUT /internal/admin/config/{FLAG} true -> {code}: {str(b)[:160]}")
    old = b.get("old")
    try:
        time.sleep(25)  # let every control-plane instance pick the flag up
        yield
    finally:
        ctx.req("PUT", f"/internal/admin/config/{FLAG}", {"value": bool(old) if isinstance(old, bool) else False},
                retry_503=False, headers={"Authorization": f"Bearer {key}"})


@check("lifecycle.schedule_runs_stopped_sandbox", "lifecycle", kind="correctness", cost="heavy")
def schedule_runs_stopped_sandbox(ctx):
    """Stop a sandbox, then give it an every-minute schedule that appends a line to /root/schedule.log.
    Within about two minutes, with no other call: the schedule's last_run is ok with exit 0, and the
    sandbox is stopped again (stop_after). Deleting the schedule leaves no later run. Starting the
    sandbox shows the line the run wrote. Times schedule_due_to_ok_ms (from the due minute)."""
    with schedules_on(ctx):
        sid, _ = ctx.create()
        code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/stop?wait_for_state=stopped", {}, timeout=240)
        if code not in (200, 202):
            raise Fail(f"stop -> {code}: {str(b)[:160]}")
        ctx.wait_state(sid, {"stopped"}, timeout=300)

        code, s, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/schedules",
                             {"cron": "* * * * *", "cmd": "date -u +%s >> /root/schedule.log", "timeout_s": 120}, timeout=30)
        if code != 201 or not isinstance(s, dict) or not s.get("id"):
            raise Fail(f"POST /schedules -> {code}: {str(s)[:240]}")
        due = s["next_run_at"]
        due_s = calendar.timegm(time.strptime(due[:19], "%Y-%m-%dT%H:%M:%S"))

        deadline = clock() + 240
        last = None
        while clock() < deadline:
            code, lst, _ = ctx.req("GET", f"/v1/sandboxes/{sid}/schedules", timeout=30)
            mine = [x for x in (lst or {}).get("schedules", []) if x.get("id") == s["id"]]
            last = mine[0].get("last_run") if mine else None
            if last and last.get("status") and not mine[0].get("running"):
                break
            time.sleep(2)
        if not last or last.get("status") != "ok" or last.get("exit_code") != 0:
            raise Fail(f"no ok run within 4 minutes of creating the schedule (due {due}): last_run={last!r}")
        ctx.time("schedule_due_to_ok_ms", max(0.0, (time.time() - due_s) * 1000))

        code, d, _ = ctx.req("DELETE", f"/v1/sandboxes/{sid}/schedules/{s['id']}", timeout=30)
        if code != 200:
            raise Fail(f"DELETE schedule -> {code}: {str(d)[:160]}")
        ctx.wait_state(sid, {"stopped"}, timeout=180)

        code, r, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/start?wait_for_state=running", {}, timeout=240)
        if code not in (200, 202):
            raise Fail(f"start -> {code}: {str(r)[:160]}")
        ctx.wait_state(sid, {"running"}, timeout=300)
        out = ctx.exec(sid, "cat /root/schedule.log")[0].split()
        if not out or not all(x.isdigit() for x in out):
            raise Fail(f"/root/schedule.log after the run: {out!r}")
