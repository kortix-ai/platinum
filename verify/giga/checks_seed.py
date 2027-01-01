"""Seed checks: the shape every other catalog follows.

A check proves ONE user-visible promise and times what the user waits for.
Keep each one independent (its own sandboxes), idempotent, and cheap unless it
says otherwise in `cost`.
"""
from __future__ import annotations

import time

import gutil as g
from core import Fail, check, clock


@check("lifecycle.create_exec_delete", "lifecycle")
def create_exec_delete(ctx):
    """A created sandbox runs a command and returns its output; delete removes it."""
    t0 = clock()
    sid, _ = ctx.create()
    out, _, ms = ctx.exec(sid, "echo giga-$((6*7))")
    ctx.time("create_to_first_exec", (clock() - t0) * 1000)
    ctx.time("exec_rtt", ms)
    if out.strip() != "giga-42":
        raise Fail(f"exec output {out.strip()!r}, wanted 'giga-42'")
    ctx.delete(sid)
    code, b, _ = ctx.req("GET", f"/v1/sandboxes/{sid}")
    if code == 200 and isinstance(b, dict) and b.get("state") not in ("deleted", "deleting", None):
        raise Fail(f"after DELETE the sandbox reads state {b.get('state')!r}")


@check("integrity.stop_start_keeps_ram_process_clock", "integrity")
def stop_start_keeps_state(ctx):
    """stop + start resumes the SAME machine: RAM bytes identical, a running process
    still alive, the clock within 2 s of real time. A cold boot fails this, and so does a
    stop that never stopped the VM (the guest's clock stamps show no freeze)."""
    sid, _ = ctx.create(shape=(1, 2048, 10))
    ctx.exec(sid, "head -c 256M /dev/urandom > /dev/shm/giga && sync")
    ctx.exec(sid, "setsid sh -c 'echo $$ > /run/giga.pid; exec sleep 1000000' </dev/null >/dev/null 2>&1 & i=0; while [ ! -s /run/giga.pid ] && [ $i -lt 100 ]; do sleep 0.05; i=$((i+1)); done")
    pid = ctx.exec(sid, "cat /run/giga.pid")[0].strip()
    want = ctx.exec(sid, "sha256sum /dev/shm/giga | cut -c1-64")[0].strip()
    g.arm_freeze_witness(ctx, sid)
    ctx.req("POST", f"/v1/sandboxes/{sid}/stop", {}, timeout=120)
    ctx.wait_state(sid, {"stopped"})
    g.hold_stopped()
    t0 = clock()
    ctx.req("POST", f"/v1/sandboxes/{sid}/start", {}, timeout=180)
    ctx.wait_state(sid, {"running"}, step=0.1)
    ctx.exec(sid, "true")
    ctx.time("resume_to_first_exec", (clock() - t0) * 1000)
    got = ctx.exec(sid, "sha256sum /dev/shm/giga | cut -c1-64")[0].strip()
    if got != want:
        raise Fail("RAM changed across stop/start (a cold boot, or corruption)")
    if ctx.exec(sid, f"kill -0 {pid}", check_rc=False)[1] != 0:
        raise Fail(f"the process started before the stop (pid {pid}) is gone")
    g.verify_froze(ctx, sid, "stop/start")
    t1 = time.time()
    guest = float(ctx.exec(sid, "date +%s.%N")[0].strip())
    skew = abs(guest - (t1 + time.time()) / 2)
    ctx.metric("clock_skew_s", round(skew, 3))
    if skew > 2.5:
        raise Fail(f"guest clock off by {skew:.2f}s after resume")
