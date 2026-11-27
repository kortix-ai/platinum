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
FLAG_OPEN_S = 90  # the config refresh is ~20 s on every control-plane instance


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


@check("snapshot.memory_clone_processes_survive", "snapshot", kind="correctness", cost="heavy")
def memory_clone_processes_survive(ctx):
    """A counter process runs in a sandbox, which is then stopped with memory saved. A memory fork with
    count=2 answers 201 with two forks; each reaches running, answers its first command, and still runs
    the counter under the SAME PID, with the count continuing from the stop (never reset). The forks
    have different addresses. The source is still stopped, starts on its own memory and its counter is
    alive too. Times memory_fork_to_first_command_ms."""
    with memory_clone_on(ctx):
        sid, _ = ctx.create()
        marker = f"mc-{int(clock() * 1000) % 10_000_000}"
        ctx.exec(sid, f"nohup sh -c 'M={marker}; i=0; while :; do i=$((i+1)); echo $i > /dev/shm/{marker}; sleep 1; done' >/dev/null 2>&1 &")
        g.until(lambda: ctx.exec(sid, f"cat /dev/shm/{marker}", check_rc=False)[1] == 0, 30, 1, "the counter writing")
        pid = ctx.exec(sid, f"pgrep -f 'M={marker}' | head -1")[0].strip()
        code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/stop?wait_for_state=stopped", {}, timeout=240)
        if code not in (200, 202):
            raise Fail(f"stop -> {code}: {str(b)[:160]}")
        ctx.wait_state(sid, {"stopped"}, timeout=300)
        code, s, _ = ctx.req("GET", f"/v1/sandboxes/{sid}", timeout=30)
        if (s or {}).get("memory_saved") is not True:
            raise Fail(f"the stop saved no memory (memory_saved={(s or {}).get('memory_saved')!r}); nothing to fork")
        at_stop = None

        t0 = clock()
        code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/fork", {"memory": True, "count": 2}, timeout=120)
        if code != 201 or len((b or {}).get("forks") or []) != 2:
            raise Fail(f"memory fork -> {code}: {str(b)[:240]}")
        forks = [f["id"] for f in b["forks"]]
        for f in forks:
            ctx.sandboxes.append(f)
            ctx.created += 1
        addresses = set()
        for f in forks:
            ctx.wait_state(f, {"running"}, timeout=300)
            g.until(lambda f=f: ctx.exec(f, "echo up", check_rc=False)[1] == 0, 60, 0.5, f"fork {f} answering")
            out = ctx.exec(f, f"pgrep -f 'M={marker}' | head -1; cat /dev/shm/{marker}; hostname -I")[0].split()
            if len(out) < 3:
                raise Fail(f"fork {f}: no counter process or address: {out!r}")
            if out[0] != pid:
                raise Fail(f"fork {f}: the counter runs as PID {out[0]}, the source ran it as {pid}: it restarted, the memory was not carried")
            at_stop = at_stop or int(out[1])
            if int(out[1]) < 2:
                raise Fail(f"fork {f}: the count is {out[1]}, reset instead of continuing")
            addresses.add(out[2])
        ctx.time("memory_fork_to_first_command_ms", (clock() - t0) * 1000)
        if len(addresses) != 2:
            raise Fail(f"the two forks share an address: {sorted(addresses)}")

        code, s, _ = ctx.req("GET", f"/v1/sandboxes/{sid}", timeout=30)
        if (s or {}).get("state") != "stopped":
            raise Fail(f"the source is {(s or {}).get('state')!r} after the fork, not stopped")
        code, r, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/start?wait_for_state=running", {}, timeout=240)
        if code not in (200, 202):
            raise Fail(f"start of the source -> {code}: {str(r)[:160]}")
        ctx.wait_state(sid, {"running"}, timeout=300)
        if ctx.exec(sid, f"pgrep -f 'M={marker}' | head -1")[0].strip() != pid:
            raise Fail("the source's own counter did not survive its start after the fork")
