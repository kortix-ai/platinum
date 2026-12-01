"""The guest guard (hosts/host-agent/cmd/host-agent/pt-guard.sh) takes a whole process group when many
middling processes of one command fill the box together: one command starts enough 100 MB holders in the
background to overrun RAM and swap, no single one of them is the hog, and the guard kills every process of
that command's group, says so in /run/pt/events, and the box answers again. Prod 2026-11-28: a script
started 40 CLIs at ~100 MB each on 4 GB, and one-process-at-a-time handling never ended the stall."""
from __future__ import annotations

import time

from core import Fail, check, clock

HOLD_MB = 100
# Long enough for the guard's ladder (10 s trigger, 20 s slowed, 40 s paused) on a stalled box.
RESOLVE_S = 300


def _mem_kb(ctx, sid):
    out = ctx.exec(sid, "awk '/^MemTotal:/{m=$2} /^SwapTotal:/{s=$2} END{print m, s}' /proc/meminfo")[0].split()
    return int(out[0]), int(out[1])


@check("guest.guard_stops_a_command_group", "guest", kind="correctness", cost="heavy")
def guard_stops_a_command_group(ctx):
    """One command (POST /processes, so it outlives its call) starts N background workers of 100 MB each
    (`dd if=/dev/zero of=/dev/null bs=100M`: dd rewrites its 100 MB buffer for as long as it runs, so it
    keeps the memory busy like a working CLI, never idles into swap), N sized to 1.2x the guest's RAM:
    past pt-work's memory.high, under RAM plus swap, so the kernel's OOM killer stays out of it. Within RESOLVE_S every
    holder is gone, /run/pt/events names "processes of" a group as stopped, and the sandbox answers an exec
    within 10 s. Times guard_group_resolution_ms from the start of the command."""
    sid, _ = ctx.create()
    mem_kb, swap_kb = _mem_kb(ctx, sid)
    n = max(4, int(mem_kb * 1.2 / (HOLD_MB * 1024)))
    seen = int(ctx.exec(sid, "wc -l < /run/pt/events 2>/dev/null || echo 0")[0].strip() or "0")
    hold = f"dd if=/dev/zero of=/dev/null bs={HOLD_MB}M 2>/dev/null"
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/processes",
                         {"cmd": f"for i in $(seq {n}); do ({hold}) & done; wait"}, timeout=60)
    if code != 201:
        raise Fail(f"POST /processes (the holders) -> {code}: {str(b)[:200]}")
    t0 = clock()
    ctx.note(f"{n} holders of {HOLD_MB} MB on {mem_kb // 1024} MB RAM + {swap_kb // 1024} MB swap")
    # The PR lane report carries metrics, not Fail messages: what the check saw goes there.
    ctx.metric("holders", n)
    ctx.metric("guest_mem_mb", mem_kb // 1024)
    ctx.metric("guest_swap_mb", swap_kb // 1024)

    events = ""
    while True:
        try:
            out, rc = ctx.exec(sid, f"echo holders=$(pgrep -c -x dd); tail -n +$(( {seen} + 1 )) /run/pt/events 2>/dev/null; true",
                               timeout_ms=60000, check_rc=False)[:2]
        except Fail as e:  # a stalled box may not answer while the guard works
            out, rc = str(e), -1
        ctx.metric("last_poll", out.splitlines()[0][:60] if out else f"rc={rc}")
        ctx.metric("last_event", (out.strip().splitlines() or [""])[-1][:160])
        if rc == 0 and out.startswith("holders=0") and "processes of" in out:
            events = out
            break
        if clock() - t0 > RESOLVE_S:
            raise Fail(f"after {RESOLVE_S} s the holders are not all gone, or the guard named no group: {out[-600:]!r}")
        time.sleep(5)
    ctx.time("guard_group_resolution_ms", (clock() - t0) * 1000)
    for line in events.splitlines()[-4:]:
        ctx.note(f"guard: {line[:240]}")
    if "stopped the" not in events or "group (pgid" not in events:
        raise Fail(f"the guard ended the holders without naming the group it stopped: {events[-600:]!r}")
    t1 = clock()
    out, rc = ctx.exec(sid, "echo up", timeout_ms=30000, check_rc=False)[:2]
    if rc != 0 or "up" not in out or clock() - t1 > 10:
        raise Fail(f"the sandbox answered exec {rc} {out!r} in {clock() - t1:.1f} s after the guard acted")
