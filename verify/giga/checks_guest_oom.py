"""A large file written in parts and joined in the guest never costs a default (512 MB) sandbox its agent.

Dev 2026-12-11: files.write of a 170 MB body (16 MiB parts, then the SDK's in-guest `cat` join) ran a 512 MB
guest out of memory in about 1 of 6 tries. The kernel's OOM killer took the in-VM agent (oom_score_adj 0,
~80 MB locked, ranked first), the exec answering the join lost its reply (500 exec_transport, "vsock read
header: EOF") and pt-init started a new agent. The page cache of the parts (written by the agent) and of the
join (its `cat`, still in the agent's cgroup) sat under pt-control's 256 MiB memory.min, and the dirty limit
(1 GiB, sized to the disk) was larger than the guest's RAM.

The check does what the SDK does, JOINS times: four 16 MiB parts in flight to PUT /files, then one exec of the
SDK's atomic join (cat the parts into a temp file, sync, rename). Every join answers exit 0 with the whole
file, no exec ever answers exec_transport, and the agent's pid is the same at the end as at the start.
"""
from __future__ import annotations

import concurrent.futures as cf
import os
import random
import time

import gutil as g
from core import Fail, check, clock

JOINS = int(os.environ.get("GIGA_OOM_JOINS", "8"))
PART = 16 << 20
TOTAL = 128 << 20
# packages/sdk-ts/src/index.ts JOIN_PARTS_ATOMIC_SH, as the SDK sends it.
JOIN_PARTS_ATOMIC_SH = ('d=$1; t=$2; shift 2; rc=0; for p in "$@"; do [ -f "$p" ] || { echo "missing part $p" >&2; rc=3; }; done; '
                        '[ $rc = 0 ] && { cat -- "$@" > "$t" && sync -- "$t" && mv -f -- "$t" "$d"; rc=$?; }; rm -f -- "$@" "$t"; exit $rc')
STATE = ("a=$(pgrep -x invm-agent | head -1); echo \"$a $(cat /proc/$a/oom_score_adj) "
         "$(grep oom_kill /proc/vmstat | cut -d' ' -f2) $(cat /sys/fs/cgroup/pt-control/memory.min 2>/dev/null || echo -) "
         "$(cat /proc/sys/vm/dirty_bytes) $(cut -d: -f3 /proc/self/cgroup)\"")


def _exec(ctx, sid, cmd):
    """ctx.exec, waiting out an agent that is starting again (pt-init restarts it within ~2 s)."""
    t0 = clock()
    while True:
        try:
            return ctx.exec(sid, cmd)
        except Fail:
            if clock() - t0 > 30:
                raise
            time.sleep(1)


def _state(ctx, sid):
    out = _exec(ctx, sid, STATE)[0].split()
    if len(out) < 6:
        raise Fail(f"cannot read the guest's agent and memory state: {out!r}")
    return {"pid": out[0], "adj": out[1], "oom_kill": int(out[2]), "control_min": out[3], "dirty_bytes": out[4],
            "grandchild_cgroup": out[5]}


@check("guest.large_join_keeps_the_agent", "guest", kind="correctness", cost="heavy")
def large_join_keeps_the_agent(ctx):
    """On a 1 vCPU / 512 MB sandbox, JOINS (8) times: 128 MiB in eight 16 MiB parts, four in flight, through
    PUT /files, then the SDK's atomic join in one exec. Every join answers HTTP 200, exit 0, and leaves a file of
    exactly 128 MiB; no exec answers exec_transport; the agent's pid is unchanged at the end. Metrics: the guest's
    oom_kill events, the agent's oom_score_adj, pt-control's memory.min, vm.dirty_bytes and the cgroup an exec's
    child runs in, before and after."""
    sid, _ = ctx.create(shape=(1, 512, 2))
    before = _state(ctx, sid)
    for k, v in before.items():
        ctx.metric(f"before_{k}", v)
    chunk = random.Random(ctx.run_id).randbytes(PART)
    n_parts = TOTAL // PART
    failures = []

    def put(path):
        code, body = g.raw(ctx, "PUT", f"/v1/sandboxes/{sid}/files?path={g.q(path)}", data=chunk,
                           headers={"Content-Type": "application/octet-stream"}, timeout=300)
        if code not in (200, 201, 204):
            raise Fail(f"PUT {path} -> {code}: {body[:200]!r}")

    for i in range(JOINS):
        dest = f"/root/giga-join-{i}.bin"
        parts = [f"/root/.giga-part-{i}-{k}" for k in range(n_parts)]
        with cf.ThreadPoolExecutor(4) as pool:
            list(pool.map(put, parts))
        t0 = clock()
        code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/exec",
                             {"cmd": ["sh", "-c", JOIN_PARTS_ATOMIC_SH, "sh", dest, f"/root/.giga-part-{i}-all", *parts],
                              "timeout_ms": 300000}, timeout=330)
        ctx.time("join_ms", (clock() - t0) * 1000)
        res = (b.get("result") or b) if isinstance(b, dict) else {}
        if code != 200 or res.get("exit_code") != 0:
            what = (b.get("code") if isinstance(b, dict) else None) or f"exit {res.get('exit_code')}"
            failures.append(f"join {i}: HTTP {code} {what}: {str(b)[:200]}")
            _exec(ctx, sid, f"rm -f {dest} /root/.giga-part-{i}-*")
            continue
        size = _exec(ctx, sid, f"stat -c %s {dest}; rm -f {dest}")[0].strip()
        if size != str(TOTAL):
            failures.append(f"join {i}: the file is {size} bytes, want {TOTAL}")

    after = _state(ctx, sid)
    for k, v in after.items():
        ctx.metric(f"after_{k}", v)
    ctx.metric("joins", JOINS)
    ctx.metric("oom_kills", after["oom_kill"] - before["oom_kill"])
    ctx.metric("failed_joins", len(failures))
    if failures or after["pid"] != before["pid"]:
        raise Fail(f"{len(failures)} of {JOINS} joins failed {failures[:3]}; agent pid {before['pid']} -> {after['pid']}, "
                   f"{after['oom_kill'] - before['oom_kill']} OOM kills in the guest")
