"""What a start restored, and what an expired wait answers (docs/sandboxes.md "Stop and start").

A start that cold-boots the kept disk answered 200 running exactly like a memory resume:
233 of 90,874 prod resumes in a week lost every guest process with no signal (PR #1648 control
plane, #1649 host agent). /start?wait_for_state=running answered 200 when its wait ran out with
the box still starting, and the first exec got 409 (giga chaos, host-to-CP link cut).
"""
from __future__ import annotations

import json
import subprocess
import time

import gutil as g
from core import Fail, Skip, check

MARK = "/root/giga-restore-mark"
PID = "/run/giga-restore.pid"


def _arm(ctx, sid):
    """A file on disk and a live process: what a memory resume keeps and a cold boot loses half of."""
    ctx.exec(sid, f"echo kept > {MARK} && sync")
    ctx.exec(sid, f"setsid sh -c 'echo $$ > {PID}; exec sleep 1000000' </dev/null >/dev/null 2>&1 & {g.sh_wait_file(PID)}")
    pid = ctx.exec(sid, f"cat {PID}")[0].strip()
    if not pid.isdigit():
        raise Fail(f"{sid}: could not start the witness process (pid {pid!r})")
    return pid


def _alive(ctx, sid, pid):
    return ctx.exec(sid, f"kill -0 {pid} 2>/dev/null && echo yes || echo no", check_rc=False)[0].strip() == "yes"


def _file_kept(ctx, sid):
    return ctx.exec(sid, f"cat {MARK} 2>/dev/null", check_rc=False)[0].strip() == "kept"


def _start_waited(ctx, sid, timeout_ms=60000):
    """POST /start waiting for running; follows a 202 (an expired wait) until running."""
    for _ in range(5):
        code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/start?wait_for_state=running&wait_timeout_ms={timeout_ms}",
                             {}, timeout=timeout_ms / 1000 + 30)
        if code == 409 and (b or {}).get("code") == "in_progress":
            time.sleep(2)
            continue
        if code not in (200, 202):
            raise Fail(f"start -> HTTP {code}: {str(b)[:200]}")
        if code == 202:
            ctx.wait_state(sid, {"running"}, timeout=300, step=0.2)
        return code, (b or {})
    raise Fail(f"{sid}: start kept answering 409 in_progress")


def _check_fields(body):
    """The restore fields, when present, are well-formed and agree with each other."""
    restore, ram = body.get("restore"), body.get("ram_restored")
    if restore is None and ram is None:
        return None
    if restore not in ("memory", "disk_only", "running") or not isinstance(ram, bool) or ram != (restore != "disk_only"):
        raise Fail(f"malformed restore fields: restore={restore!r} ram_restored={ram!r}")
    return restore


@check("lifecycle.start_reports_restore", "lifecycle")
def start_reports_restore(ctx):
    """A normal stop/start resumes memory and says so: restore=memory, ram_restored=true, and the
    witness process and file both survived (docs/sandboxes.md "What a start restored")."""
    sid, _ = ctx.create()
    pid = _arm(ctx, sid)
    g.stop(ctx, sid)
    code, body = _start_waited(ctx, sid)
    if code != 200:
        raise Skip("the start's wait ran out (202); the restore fields ride only on a 200 running answer")
    restore = _check_fields(body)
    alive, kept = _alive(ctx, sid, pid), _file_kept(ctx, sid)
    ctx.metric("restore", restore)
    if not kept:
        raise Fail(f"{sid}: the file written before the stop is gone after start")
    if restore is None:
        # Older control plane or host agent: the fields are absent by contract, never guessed.
        raise Skip(f"no restore reported (control plane #1648 / host agent #1649 not deployed here); process alive={alive}")
    if restore == "disk_only":
        if alive:
            raise Fail(f"{sid}: restore=disk_only but the pre-stop process {pid} is alive — the field lies")
        raise Fail(f"{sid}: a normal stop/start cold-booted the disk (restore=disk_only): the guest's processes were lost")
    if restore == "memory" and not alive:
        raise Fail(f"{sid}: restore=memory but the pre-stop process {pid} is gone — the field lies")


@check("lifecycle.expired_wait_is_202", "lifecycle")
def expired_wait_is_202(ctx):
    """/start?wait_for_state=running whose wait runs out while the box is still starting answers
    202 + Retry-After + wait_timed_out, never 200 (a 200 reads as running to every SDK)."""
    sid, _ = ctx.create()
    for attempt in range(3):
        g.stop(ctx, sid)
        code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/start?wait_for_state=running&wait_timeout_ms=1", {}, timeout=60)
        b = b or {}
        if code == 200 and b.get("state") == "running":
            continue  # it really was running within 1 ms: nothing proven, try again
        if code == 200:
            raise Fail(f"an expired wait answered 200 with state {b.get('state')!r}: a client reads that as running")
        if code != 202:
            raise Fail(f"start with an expiring wait -> HTTP {code}: {str(b)[:160]}")
        if b.get("wait_timed_out") is not True:
            # The expired-wait answer names itself (a join answers 202 too, but this box was stopped).
            raise Fail(f"202 without wait_timed_out: {str(b)[:160]}")
        ctx.wait_state(sid, {"running"}, timeout=300, step=0.2)
        return
    raise Skip("every start reached running within 1 ms; the expired-wait answer was not exercised")


def _host(ctx, sid, cmd, timeout=60):
    host, key = g.sandbox_host(ctx, sid)  # the lane has two hosts: run where the box lives
    r = subprocess.run(["ssh", "-i", key, "-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes", "-o", "ConnectTimeout=10", host, cmd],
                       capture_output=True, text=True, timeout=timeout)
    if r.returncode != 0:
        raise Fail(f"host command failed ({r.returncode}): {r.stderr.strip()[:200]}")
    return r.stdout


@check("lifecycle.cold_start_reports_ram_lost", "lifecycle", cost="destructive")
def cold_start_reports_ram_lost(ctx):
    """Force the disk-only path on ONE test box (its stop-meta says disk_only, as a stop that found
    the guest wedged writes it), then start it: the answer must say restore=disk_only,
    ram_restored=false; the process is gone and the file is kept."""
    sid, _ = ctx.create()
    pid = _arm(ctx, sid)
    g.stop(ctx, sid)
    meta = f"/var/platinum/data/vms/{sid}/stop-snap/stop-meta.json"
    flip = ("import json,sys; p=sys.argv[1]; m=json.load(open(p)); m['disk_only']=True; "
            "json.dump(m, open(p+'.tmp','w')); import os; os.replace(p+'.tmp', p); print('ok')")
    out = _host(ctx, sid, f"sudo -n python3 -c {json.dumps(flip)} {meta}")
    if "ok" not in out:
        raise Fail(f"could not mark {sid}'s stop-meta disk_only: {out[:160]!r}")
    code, body = _start_waited(ctx, sid)
    if code != 200:
        raise Skip("the start's wait ran out (202); the restore fields ride only on a 200 running answer")
    restore = _check_fields(body)
    alive, kept = _alive(ctx, sid, pid), _file_kept(ctx, sid)
    ctx.metric("restore", restore)
    if not kept:
        raise Fail(f"{sid}: the kept disk lost the file written before the stop")
    if alive:
        raise Fail(f"{sid}: the forced disk-only start kept process {pid}: the fault did not take")
    if restore is None:
        raise Skip("no restore reported (control plane #1648 / host agent #1649 not deployed here): the cold boot happened silently")
    if restore != "disk_only":
        raise Fail(f"{sid}: a cold boot that lost process {pid} answered restore={restore!r}, ram_restored={body.get('ram_restored')!r}")
