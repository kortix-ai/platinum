"""Memory fork of a stopped sandbox (POST /v1/sandboxes/:id/fork {"memory": true}, flags.memory_clone):
two forks start from the memory a stop saved, with the source's processes still alive under their
original PIDs, each fork on its own address; the source stays stopped and starts again on its own
memory."""
from __future__ import annotations

import contextlib
import os
import time

import gutil as g
from core import Fail, Skip, check, clock

FLAG = "flags.memory_clone"


def _operator_key(ctx):
    """The target's operator credential (meta.admin_key_file), read, never printed; None without one."""
    p = ctx.t.meta.get("admin_key_file")
    if not p or not os.path.exists(os.path.expanduser(p)):
        return None
    return open(os.path.expanduser(p)).read().strip() or None


@contextlib.contextmanager
def memory_clone_on(ctx):
    """flags.memory_clone on for the length of the check and back after; Skip without the operator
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


def start_counter(ctx, sid, marker):
    """A counter owned by the guest agent (POST /processes): it outlives the call, unlike a plain
    `cmd &` from /exec, whose process group is killed when the command returns. It writes its own PID
    to /dev/shm/<marker>.pid and its count, once a second, to /dev/shm/<marker>. Returns the PID."""
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/processes",
                         {"cmd": f"echo $$ > /dev/shm/{marker}.pid; i=0; while :; do i=$((i+1)); echo $i > /dev/shm/{marker}; sleep 1; done"},
                         timeout=60)
    if code != 201:
        raise Fail(f"POST /processes (the counter) -> {code}: {str(b)[:200]}")
    g.until(lambda: ctx.exec(sid, f"test -s /dev/shm/{marker}.pid && test \"$(cat /dev/shm/{marker} 2>/dev/null || echo 0)\" -ge 3",
                             check_rc=False)[1] == 0, 30, 0.5, "the counter reaching 3")
    return ctx.exec(sid, f"cat /dev/shm/{marker}.pid")[0].strip()


def count_now(ctx, sid, marker):
    return int(ctx.exec(sid, f"cat /dev/shm/{marker}")[0].strip() or 0)


def counter_alive(ctx, sid, marker, pid, what):
    """The counter of /dev/shm/<marker>.pid is the same PID, alive, and still counting."""
    out = ctx.exec(sid, f"cat /dev/shm/{marker}.pid; kill -0 $(cat /dev/shm/{marker}.pid) && echo alive; cat /dev/shm/{marker}")[0].split()
    if len(out) < 3 or out[0] != pid or out[1] != "alive":
        raise Fail(f"{what}: the counter's PID file/liveness reads {out!r}, the source's counter was PID {pid}: "
                   "its memory was not carried, or the process did not survive")
    first = int(out[2])
    time.sleep(2.5)
    later = int(ctx.exec(sid, f"cat /dev/shm/{marker}")[0].strip() or 0)
    if later <= first:
        raise Fail(f"{what}: the counter stopped counting ({first} then {later})")
    return first


# serial: memory_clone_on() flips the GLOBAL flags.memory_clone and restores it after. In the parallel
# pass the first of these two checks to finish switched it off while the other was mid-fork (the #3800
# PR lane run, 2026-11-28: 403 memory_clone_not_enabled). Serial checks run one at a time, after it.
@check("snapshot.memory_clone_processes_survive", "snapshot", kind="correctness", cost="heavy", serial=True)
def memory_clone_processes_survive(ctx):
    """A counter process runs in a sandbox, which is then stopped with memory saved. A memory fork with
    count=2 answers 201 with two forks; each reaches running, answers its first command, and still runs
    the counter under the SAME PID, with the count continuing from the stop (never reset). The forks
    have different addresses. The source is still stopped, starts on its own memory and its counter is
    alive too. Times memory_fork_to_first_command_ms."""
    with memory_clone_on(ctx):
        sid, _ = ctx.create()
        marker = f"mc-{int(clock() * 1000) % 10_000_000}"
        pid = start_counter(ctx, sid, marker)
        before = count_now(ctx, sid, marker)  # the stop freezes the count at this or later
        code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/stop?wait_for_state=stopped", {}, timeout=240)
        if code not in (200, 202):
            raise Fail(f"stop -> {code}: {str(b)[:160]}")
        ctx.wait_state(sid, {"stopped"}, timeout=300)
        code, s, _ = ctx.req("GET", f"/v1/sandboxes/{sid}", timeout=30)
        if (s or {}).get("memory_saved") is not True:
            raise Fail(f"the stop saved no memory (memory_saved={(s or {}).get('memory_saved')!r}); nothing to fork")
        ctx.reserve(2)  # the two forks count against the check and run budgets
        t0 = clock()
        code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/fork", {"memory": True, "count": 2}, timeout=120)
        if code != 201 or len((b or {}).get("forks") or []) != 2:
            raise Fail(f"memory fork -> {code}: {str(b)[:240]}")
        forks = [f["id"] for f in b["forks"]]
        for f in forks:
            ctx.adopt(f)
        addresses = set()
        first_answer = None
        for f in forks:
            ctx.wait_state(f, {"running"}, timeout=300)
            g.until(lambda f=f: ctx.exec(f, "echo up", check_rc=False)[1] == 0, 60, 0.5, f"fork {f} answering")
            first_answer = first_answer or clock()
            count = counter_alive(ctx, f, marker, pid, f"fork {f}")
            if count < before:
                raise Fail(f"fork {f}: the count is {count}, below the {before} it had reached before the stop: it reset")
            addresses.add(ctx.exec(f, "hostname -I")[0].split()[0])
        ctx.time("memory_fork_to_first_command_ms", (first_answer - t0) * 1000)
        if len(addresses) != 2:
            raise Fail(f"the two forks share an address: {sorted(addresses)}")

        code, s, _ = ctx.req("GET", f"/v1/sandboxes/{sid}", timeout=30)
        if (s or {}).get("state") != "stopped":
            raise Fail(f"the source is {(s or {}).get('state')!r} after the fork, not stopped")
        code, r, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/start?wait_for_state=running", {}, timeout=240)
        if code not in (200, 202):
            raise Fail(f"start of the source -> {code}: {str(r)[:160]}")
        ctx.wait_state(sid, {"running"}, timeout=300)
        counter_alive(ctx, sid, marker, pid, "the source after its start")


@check("snapshot.memory_fork_running_source", "snapshot", kind="correctness", cost="heavy", serial=True)
def memory_fork_running_source(ctx):
    """A counter process runs in a RUNNING sandbox. A memory fork of it (count=1), with no stop called
    first, answers 201. The fork reaches running with the counter under the SAME PID, the count
    continuing. The source answers source_state starting, comes back running with its own counter
    alive under that PID, and keeps counting. Times memory_fork_source_paused_ms (the source's pause,
    from the API's answer)."""
    with memory_clone_on(ctx):
        sid, _ = ctx.create()
        marker = f"mr-{int(clock() * 1000) % 10_000_000}"
        pid = start_counter(ctx, sid, marker)
        before = count_now(ctx, sid, marker)  # the fork's own stop freezes the count at this or later

        ctx.reserve(1)
        code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/fork", {"memory": True, "count": 1}, timeout=180)
        if code != 201 or len((b or {}).get("forks") or []) != 1:
            raise Fail(f"memory fork of a running sandbox -> {code}: {str(b)[:240]}")
        fork = b["forks"][0]["id"]
        ctx.adopt(fork)
        if b.get("source_state") not in ("starting", "running"):
            raise Fail(f"the source was not started again: source_state={b.get('source_state')!r} {str(b.get('source_note'))[:120]}")
        if isinstance(b.get("source_paused_ms"), (int, float)):
            ctx.time("memory_fork_source_paused_ms", b["source_paused_ms"])

        ctx.wait_state(fork, {"running"}, timeout=300)
        g.until(lambda: ctx.exec(fork, "echo up", check_rc=False)[1] == 0, 60, 0.5, "the fork answering")
        count = counter_alive(ctx, fork, marker, pid, "the fork")
        if count < before:
            raise Fail(f"the fork's count is {count}, below the {before} it had reached before the fork: it reset")

        ctx.wait_state(sid, {"running"}, timeout=300)
        if counter_alive(ctx, sid, marker, pid, "the source after the fork") < before:
            raise Fail("the source's count went back after the fork")
