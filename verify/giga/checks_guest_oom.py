"""A large file written in parts and joined in the guest never costs a default (512 MB) sandbox its agent.

Dev 2026-12-11: files.write of a 170 MB body (parts of up to 16 MiB, then the SDK's in-guest `cat` join) ran a
512 MB guest out of memory in 7 of 60 tries. The kernel's OOM killer took the in-VM agent (oom_score_adj 0,
~80 MB locked, ranked first), the exec answering the join lost its reply (500 exec_transport, "vsock read
header: EOF") and pt-init started a new agent. The page cache of the parts (written by the agent) and of the
join (its `cat`, still in the agent's cgroup) sat under pt-control's 256 MiB memory.min, and the dirty limit
(1 GiB, sized to the disk) was larger than the guest's RAM.

The check does what the SDK does, JOINS times: four parts in flight to PUT /files, then one exec of the
SDK's atomic join (cat the parts into a temp file, sync, rename). Every join answers exit 0 with the whole
file, no exec ever answers exec_transport, the guest records no OOM kill, and the agent's pid is the same at
the end as at the start. What the host agent sets in every guest is asserted too, since a join fails only
about 1 time in 9 without it: pt-control's memory.min at most 1/8 of RAM and vm.dirty_bytes at most 15 %.
What the in-VM agent sets (its oom_score_adj -999, an exec's child in pt-work) is recorded, not asserted:
a sandbox restored from a template captured before it runs the older agent until the template is recaptured.
"""
from __future__ import annotations

import concurrent.futures as cf
import hashlib
import os
import random
import time

import gutil as g
from core import Fail, check, clock

JOINS = int(os.environ.get("GIGA_OOM_JOINS", "10"))
# The body that failed: a 128 MiB file as base64 text, in the parts the SDK sends it in, the host proxy's
# single-write limit (16 MiB less 4 KiB; its 413 payload_too_large names max_bytes and the SDK adopts it): 11.
TOTAL = 178956972
PART = 16773120
# The host installs the guard (pt-control's memory.min) after the create answers: wait for it.
GUARD_UP = ("for i in $(seq 1 60); do [ -e /sys/fs/cgroup/pt-control/memory.min ] && [ -s /run/pt/guard.pid ] && exit 0; "
            "sleep 1; done; exit 1")
# The version the host agent of this tree installs (guest_guard.go ptGuardVersion: the first 6 bytes of the
# script's sha256, in hex). A guest restored from a template runs the template's guard until the baseline
# replaces it: up to 60 s more is waited for this one, then the joins run regardless (the asserts read the end).
_GUARD_SH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "hosts", "host-agent", "cmd",
                         "host-agent", "pt-guard.sh")
try:
    with open(_GUARD_SH, "rb") as _f:
        GUARD_VERSION = hashlib.sha256(_f.read()).hexdigest()[:12]
except OSError:
    GUARD_VERSION = ""
GUARD_IS = ("for i in $(seq 1 60); do [ \"$(cat /run/pt/guard.version 2>/dev/null)\" = \"$1\" ] && exit 0; sleep 1; done; "
            "cat /run/pt/guard.version 2>/dev/null; exit 1")
# packages/sdk-ts/src/index.ts JOIN_PARTS_ATOMIC_SH, as the SDK sends it.
JOIN_PARTS_ATOMIC_SH = ('d=$1; t=$2; shift 2; rc=0; for p in "$@"; do [ -f "$p" ] || { echo "missing part $p" >&2; rc=3; }; done; '
                        '[ $rc = 0 ] && { cat -- "$@" > "$t" && sync -- "$t" && mv -f -- "$t" "$d"; rc=$?; }; rm -f -- "$@" "$t"; exit $rc')
STATE = ("a=$(pgrep -x invm-agent | head -1); echo \"$a $(cat /proc/$a/oom_score_adj) "
         "$(grep oom_kill /proc/vmstat | cut -d' ' -f2) $(cat /sys/fs/cgroup/pt-control/memory.min 2>/dev/null || echo -) "
         "$(cat /proc/sys/vm/dirty_bytes) $(cut -d: -f3 /proc/self/cgroup) "
         "$(grep MemTotal /proc/meminfo | tr -s ' ' | cut -d' ' -f2)\"")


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
    if len(out) < 7:
        raise Fail(f"cannot read the guest's agent and memory state: {out!r}")
    return {"pid": out[0], "adj": out[1], "oom_kill": int(out[2]), "control_min": out[3], "dirty_bytes": out[4],
            "grandchild_cgroup": out[5], "mem_total_kib": int(out[6])}


@check("guest.large_join_keeps_the_agent", "guest", kind="correctness", cost="heavy")
def large_join_keeps_the_agent(ctx):
    """On a 1 vCPU / 512 MB sandbox with its guard up, JOINS (10) times: 178,956,972 bytes in 11 parts of up to
    16,773,120, four in flight, through PUT /files, then the SDK's atomic join in one exec. Every join answers
    HTTP 200, exit 0, and leaves the whole file; no exec answers exec_transport; the agent's pid is unchanged.
    Metrics: the guest's oom_kill events, the agent's oom_score_adj, pt-control's memory.min, vm.dirty_bytes and
    the cgroup an exec's child runs in, before and after."""
    sid, _ = ctx.create(shape=(1, 512, 2))
    if ctx.exec(sid, GUARD_UP, timeout_ms=90000, check_rc=False)[1] != 0:
        raise Fail("the guest guard was not up 60 s after the create (no pt-control memory.min or guard pid)")
    if GUARD_VERSION:
        out, rc, _ = ctx.exec(sid, f"set -- {GUARD_VERSION}; {GUARD_IS}", timeout_ms=90000, check_rc=False)
        ctx.metric("guard_version_matched", rc == 0)
        if rc != 0:
            ctx.note(f"the guest's guard is {out.strip()!r}, not this tree's {GUARD_VERSION}, after 60 s; joining anyway")
    before = _state(ctx, sid)
    for k, v in before.items():
        ctx.metric(f"before_{k}", v)
    chunk = random.Random(ctx.run_id).randbytes(PART)
    sizes = [PART] * (TOTAL // PART) + ([TOTAL % PART] if TOTAL % PART else [])
    failures = []

    def put(job):
        path, n = job
        code, body = g.raw(ctx, "PUT", f"/v1/sandboxes/{sid}/files?path={g.q(path)}", data=chunk[:n],
                           headers={"Content-Type": "application/octet-stream"}, timeout=300)
        if code not in (200, 201, 204):
            raise Fail(f"PUT {path} -> {code}: {body[:200]!r}")

    for i in range(JOINS):
        dest = f"/root/giga-join-{i}.bin"
        parts = [f"/root/.giga-part-{i}-{k}" for k in range(len(sizes))]
        with cf.ThreadPoolExecutor(4) as pool:
            list(pool.map(put, zip(parts, sizes)))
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
    ram = after["mem_total_kib"] * 1024
    problems = []
    if failures or after["pid"] != before["pid"] or after["oom_kill"] != before["oom_kill"]:
        problems.append(f"{len(failures)} of {JOINS} joins failed {failures[:3]}; agent pid {before['pid']} -> "
                        f"{after['pid']}, {after['oom_kill'] - before['oom_kill']} OOM kills in the guest")
    if not after["control_min"].isdigit() or int(after["control_min"]) > ram // 8:
        problems.append(f"pt-control memory.min {after['control_min']}, want at most 1/8 of RAM ({ram // 8})")
    if not after["dirty_bytes"].isdigit() or int(after["dirty_bytes"]) > ram * 15 // 100:
        problems.append(f"vm.dirty_bytes {after['dirty_bytes']}, want at most 15 % of RAM ({ram * 15 // 100})")
    if problems:
        raise Fail("; ".join(problems))
