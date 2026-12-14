"""Public contract of the one-trip running completion (hosts.complete_pipelined).

A host's report that a create, warm restore or start is running may commit in one
round trip instead of four or five. Nothing a caller sees may change: a waited
create answers running and runs a command, a stop then a start answers running
again, keeps the disk, and runs a command.
"""
from __future__ import annotations

import time

from core import Fail, check


@check("sandbox.complete_running_contract", "sandbox", kind="correctness", cost="light")
def complete_running_contract(ctx):
    """A waited create (its running report: sandbox.create or a warm restore) answers running,
    then a stop and a waited start (sandbox.start's running report) answer running again; the
    file written before the stop is still there, and both boots run a command."""
    sid, _ = ctx.create()
    marker = f"pt-{int(time.time())}"
    out, _, _ = ctx.exec(sid, ["sh", "-c", f"echo {marker} > ~/complete-check.txt && cat ~/complete-check.txt"])
    if marker not in out:
        raise Fail(f"{sid}: wrote {marker}, read {out[:80]!r}")
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/stop", {}, timeout=120)
    if code not in (200, 202):
        raise Fail(f"stop {sid} -> HTTP {code}: {str(b)[:160]}")
    ctx.wait_state(sid, {"stopped"}, timeout=180)
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/start?wait_for_state=running", {}, timeout=240)
    if code not in (200, 201, 202):
        raise Fail(f"start {sid} -> HTTP {code}: {str(b)[:160]}")
    state = ctx.wait_state(sid, {"running"}, timeout=240)
    if state != "running":
        raise Fail(f"{sid}: state {state!r} after start")
    out, _, _ = ctx.exec(sid, ["sh", "-c", "cat ~/complete-check.txt"])
    if marker not in out:
        raise Fail(f"{sid}: after stop/start the file reads {out[:80]!r}, wanted {marker}")
