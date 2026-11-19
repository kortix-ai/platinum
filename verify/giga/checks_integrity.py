"""Integrity: what a user had before a lifecycle step is exactly what they have after.

The checks that matter most: a stop/start is a RESUME (RAM bytes, running processes,
clock), not a cold boot; disk data survives every path; a fork inherits and then
diverges; a remote resume (the stop snapshot fetched back through S3) is as exact as
a local one. checks_seed.integrity.stop_start_keeps_ram_process_clock is the local one."""
from __future__ import annotations

import time

import gutil as g
from core import Fail, check, clock


def _arm_ram(ctx, sid, mb=256):
    ctx.exec(sid, f"head -c {mb}M /dev/urandom > /dev/shm/giga && sync")
    ctx.exec(sid, "setsid sh -c 'echo $$ > /run/giga.pid; exec sleep 1000000' </dev/null >/dev/null 2>&1 & i=0; while [ ! -s /run/giga.pid ] && [ $i -lt 100 ]; do sleep 0.05; i=$((i+1)); done")
    pid = ctx.exec(sid, "cat /run/giga.pid")[0].strip()
    want = ctx.exec(sid, "sha256sum /dev/shm/giga | cut -c1-64")[0].strip()
    if ctx.exec(sid, f"kill -0 {pid}", check_rc=False)[1] != 0:
        raise Fail(f"harness: the probe process {pid} did not start")
    g.arm_freeze_witness(ctx, sid)
    return pid, want


def _verify_ram(ctx, sid, pid, want, what):
    got = ctx.exec(sid, "sha256sum /dev/shm/giga 2>/dev/null | cut -c1-64", check_rc=False)[0].strip()
    if got != want:
        raise Fail(f"{what}: RAM changed (a cold boot, or corruption): {got[:12] or 'file gone'} != {want[:12]}")
    if ctx.exec(sid, f"kill -0 {pid}", check_rc=False)[1] != 0:
        raise Fail(f"{what}: the process started before the stop (pid {pid}) is gone")
    g.verify_froze(ctx, sid, what)
    t1 = time.time()
    guest = float(ctx.exec(sid, "date +%s.%N")[0].strip())
    skew = abs(guest - (t1 + time.time()) / 2)
    ctx.metric("clock_skew_s", round(skew, 3))
    if skew > 2.5:
        raise Fail(f"{what}: guest clock off by {skew:.2f}s")


@check("integrity.disk_file_survives_stop_start", "integrity")
def disk_survives(ctx):
    """A checksummed file on the rootfs is byte-identical after stop/start (e2e-deep 35)."""
    sid, _ = ctx.create()
    ctx.exec(sid, "head -c 8M /dev/urandom > /root/d.bin && sha256sum /root/d.bin > /root/d.sha && sync")
    g.arm_freeze_witness(ctx, sid)
    g.stop(ctx, sid)
    g.hold_stopped()
    g.start(ctx, sid)
    out, rc, _ = ctx.exec(sid, "sha256sum -c /root/d.sha", check_rc=False)
    if rc != 0:
        raise Fail(f"rootfs file changed across stop/start: {out[:120]!r}")
    g.verify_froze(ctx, sid, "stop/start")


@check("integrity.resume_after_2min_idle", "integrity", cost="heavy")
def resume_after_idle(ctx):
    """A sandbox stopped for 2 minutes resumes with the same RAM, processes and a correct clock."""
    sid, _ = ctx.create(shape=(1, 2048, 10))
    pid, want = _arm_ram(ctx, sid)
    g.stop(ctx, sid)
    time.sleep(120)
    t0 = clock()
    g.start(ctx, sid)
    ctx.exec(sid, "true")
    ctx.time("resume_after_idle_to_exec", (clock() - t0) * 1000)
    _verify_ram(ctx, sid, pid, want, "after 2 min stopped")


@check("integrity.fork_inherits_then_diverges", "integrity", cost="heavy")
def fork_isolation(ctx):
    """A fork has the parent's rootfs; writes in the fork never reach the parent (e2e-deep 40)."""
    sid, _ = ctx.create()
    g.put_file(ctx, sid, "/root/fork.txt", b"parent-version")
    ctx.exec(sid, "sync")
    t0 = clock()
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/fork", {}, timeout=180)
    fid = (b or {}).get("id") if isinstance(b, dict) else None
    if code not in (200, 201, 202) or not fid:
        raise Fail(f"fork -> {code}: {str(b)[:160]}")
    ctx.sandboxes.append(fid)
    ctx.created += 1
    ctx.wait_state(fid, {"running"}, timeout=180)
    ctx.time("fork_to_running", (clock() - t0) * 1000)
    _, fb = g.get_file(ctx, fid, "/root/fork.txt")
    if fb != b"parent-version":
        raise Fail(f"fork did not inherit the parent file: {fb[:40]!r}")
    g.put_file(ctx, fid, "/root/fork.txt", b"fork-version")
    _, pb = g.get_file(ctx, sid, "/root/fork.txt")
    if pb != b"parent-version":
        raise Fail(f"a write in the fork changed the parent: {pb[:40]!r}")
    if ctx.exec(sid, "echo parent-alive")[0].strip() != "parent-alive":
        raise Fail("the parent stopped answering after the fork")


@check("integrity.resume_remote_after_eviction", "integrity", cost="destructive")
def resume_remote(ctx):
    """The prod-dominant path: stop, wait until the snapshot is PUBLISHED to S3, evict the
    host's local copy, start. The resume must be as exact as a local one (twin only)."""
    sid, _ = ctx.create(shape=(1, 2048, 10))
    pid, want = _arm_ram(ctx, sid)
    since = g.host_ssh("date '+%Y-%m-%d %H:%M:%S'", ctx=ctx, sid=sid).strip()
    g.stop(ctx, sid)

    def published():
        out = g.host_ssh(f"sudo -n journalctl -u platinum-host-agent --since '{since}' --no-pager | "
                         f"grep -E 'sandbox {sid} (snap → S3 elapsed=|snap→S3 failed|snap→S3 partial)' | tail -1", ctx=ctx, sid=sid)
        return "elapsed" if ("snap → S3 elapsed=" in out and " mem=0B" not in out) else ("failed" if "failed" in out else None)
    if g.until(published, 300, 3, "the stop snapshot's publication") != "elapsed":
        raise Fail("the stop snapshot failed to publish to S3 (sidecar/upload path)")
    g.host_ssh(f"sudo -n rm -rf /var/platinum/data/vms/{sid}/stop-snap /var/platinum/data/snap-upload/{sid}", ctx=ctx, sid=sid)
    t0 = clock()
    g.start(ctx, sid)
    ctx.exec(sid, "true")
    ctx.time("remote_resume_to_exec", (clock() - t0) * 1000)
    _verify_ram(ctx, sid, pid, want, "remote resume")
