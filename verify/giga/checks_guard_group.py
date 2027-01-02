"""The guest guard (hosts/host-agent/cmd/host-agent/pt-guard.sh) takes a whole process group when many
middling processes of one command fill the box together: one command starts enough 100 MB holders in the
background to overrun RAM and swap, no single one of them is the hog, and the guard kills every process of
that command's group, says so in /run/pt/events, and the box answers again. Prod 2026-11-28: a script
started 40 CLIs at ~100 MB each on 4 GB, and one-process-at-a-time handling never ended the stall."""
from __future__ import annotations

import time

from checks_guest_oom import GUARD_IS, GUARD_UP, GUARD_VERSION
from core import Fail, Skip, check, clock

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


# The guard acts after 10 s at 20 % (MEM_ON_SECS, MEM_ON): this long at it, and it would have.
STALL_S = 25
SWAP_ON = "for i in $(seq 1 30); do grep -q '^SwapTotal: *[1-9]' /proc/meminfo && exit 0; sleep 1; done; exit 1"
STALLED = "awk '/^full/ {sub(\"avg10=\", \"\", $2); print int($2)}' /proc/pressure/memory"


@check("guest.guard_spares_an_idle_program", "guest", kind="correctness", cost="heavy")
def guard_spares_an_idle_program(ctx):
    """A container that works past its own memory limit does not cost another program its life. A program that
    does nothing holds a quarter of the guest's RAM; beside the guard's groups, one with memory.max 64 MB works
    on 96 MB, as a container with a limit does. The box's memory "full" pressure stands at 20 % or more for
    STALL_S seconds with most of its RAM free, and the guard slows, pauses and stops nothing: no new line in
    /run/pt/events, the idle program still there. Skips where the host installs another version of the guard."""
    sid, _ = ctx.create()
    if ctx.exec(sid, GUARD_UP, timeout_ms=90000, check_rc=False)[1] != 0:
        raise Fail("the guest guard was not up 60 s after the create")
    out, rc, _ = ctx.exec(sid, f"set -- {GUARD_VERSION}; {GUARD_IS}", timeout_ms=90000, check_rc=False)
    if rc != 0:
        raise Skip(f"the host's guard is {out.strip()!r}, not this tree's {GUARD_VERSION}")
    if ctx.exec(sid, SWAP_ON, timeout_ms=60000, check_rc=False)[1] != 0:
        raise Skip("the guest has no swap: the kernel ends a container at its limit there, and nothing stalls")
    idle_mb = _mem_kb(ctx, sid)[0] // 1024 // 4
    # tail keeps the last idle_mb of its input until that ends, and it does not end.
    ctx.exec(sid, f"mkdir -p /sys/fs/cgroup/giga && echo $((64 << 20)) > /sys/fs/cgroup/giga/memory.max && "
                  f"nohup setsid sh -c '(head -c {idle_mb}M /dev/zero; sleep 600) | tail -c {idle_mb}M' >/dev/null 2>&1 </dev/null & "
                  f"sleep 5")
    look = (f"echo $({STALLED}) $(awk '/^MemAvailable/ {{print int($2 / 1024)}}' /proc/meminfo) "
            f"$(ps -eo comm,rss | awk '$1 == \"tail\" && $2 > {idle_mb * 900}' | wc -l) $(cat /run/pt/events 2>/dev/null | wc -l)")
    _, _, idle, seen = ctx.exec(sid, look)[0].split()
    if idle != "1":
        raise Fail(f"the idle program does not hold its {idle_mb} MB")
    ctx.exec(sid, "nohup setsid sh -c 'echo $$ > /sys/fs/cgroup/giga/cgroup.procs; exec dd if=/dev/zero of=/dev/null bs=96M' "
                  ">/dev/null 2>&1 </dev/null & sleep 1")
    t0, since, least = clock(), None, None
    while since is None or clock() - since < STALL_S:
        full, free, idle, events = ctx.exec(sid, look)[0].split()
        if idle != "1" or events != seen:
            raise Fail(f"after {clock() - t0:.0f} s ({full} % stalled, {free} MB free) the guard took the idle program: "
                       + ctx.exec(sid, "tail -n 3 /run/pt/events")[0])
        if int(full) < 20:
            since = None
        elif since is None:
            since, least = clock(), int(free)
        else:
            least = min(least, int(free))
        if since is None and clock() - t0 > 90:
            raise Fail(f"the box never stalled for the container ({full} %): nothing was shown")
        time.sleep(1)
    ctx.metric("stalled_pct", int(full))
    ctx.metric("least_available_mb", least)
