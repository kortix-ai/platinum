"""Repeated stops: a box that stops, resumes and stops again must not get slower to stop.

Agents stop and resume the same box all day (autostop/wake). The continuity matrix (W8,
Dev 2026-10-16) saw a box's 2nd and 3rd stop take 7-9x its first (610 -> 4,346 -> 5,439 ms);
the Dev repro on 2026-10-17 gave 2.7 s -> 9.0 s -> 8.9 s. Two causes, both visible in the
host journal: the next stop waited 2.4-3.0 s for the previous stop's cancelled snapshot
upload to unwind (#1662), and on hosts without CH's hole-aware prefault (patch 0004) every
memory image after the first resume is dense, doubling the dump.
"""
from __future__ import annotations

import time

import loadkit as lk
from core import Fail, check, clock

CYCLES = 3
GAP_S = 1.0      # resume -> next stop: inside the previous stop's upload, as agents do
HOLD_S = 2.0     # stopped -> start


def _stop_wait(ctx, sid):
    t0 = clock()
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/stop?wait_for_state=stopped", {}, timeout=300)
    ms = (clock() - t0) * 1000.0
    if code not in (200, 202) or (b or {}).get("state") != "stopped":
        raise Fail(f"stop -> HTTP {code} state={(b or {}).get('state')!r}: {str(b)[:160]}")
    return ms


def _start_wait(ctx, sid):
    t0 = clock()
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/start?wait_for_state=running&wait_timeout_ms=100000", {}, timeout=300)
    ms = (clock() - t0) * 1000.0
    if code not in (200, 202) or (b or {}).get("state") != "running":
        ctx.wait_state(sid, {"running"}, timeout=120)
    return ms


@check("lifecycle.repeated_stop_latency", "lifecycle", kind="perf")
def repeated_stop_latency(ctx):
    """stop/start x3 with RAM state and a live process: every resume is the same machine, and
    stop N takes at most 2x stop 1 (or stop 1 + 1 s when stop 1 is tiny)."""
    sid, _ = ctx.create()
    ctx.wait_state(sid, {"running"}, timeout=120)
    sha, pid = lk.arm_state(ctx, sid, 128)
    stops = []
    for n in range(1, CYCLES + 1):
        stops.append(_stop_wait(ctx, sid))
        ctx.time(f"stop_{n}", stops[-1])
        time.sleep(HOLD_S)
        ctx.time(f"start_{n}", _start_wait(ctx, sid))
        lk.verify_state(ctx, sid, sha, pid, f"resume {n}")
        time.sleep(GAP_S)
    first = stops[0]
    limit = max(2.0 * first, first + 1000.0)
    ctx.metric("stop_ratio_max", round(max(stops[1:]) / first, 2) if first else None)
    slow = [(n + 1, round(ms)) for n, ms in enumerate(stops) if n > 0 and ms > limit]
    if slow:
        raise Fail(f"repeated stops slow down: stop ms {[round(s) for s in stops]} — stop "
                   f"{', '.join(f'{n} ({ms} ms)' for n, ms in slow)} over the limit {round(limit)} ms "
                   f"(2x stop 1, or stop 1 + 1 s)")
