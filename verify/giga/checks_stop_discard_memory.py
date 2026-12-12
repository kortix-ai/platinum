"""A stop without memory (POST /v1/sandboxes/:id/stop {"memory": "discard"}): the stop keeps the disk and
takes no memory image, so the next start cold-boots. A process that ran before the stop is gone after the
start, a file on the disk is still there, and the answers say so (memory_saved false, restore disk_only).
An unknown value is refused before anything stops."""
from __future__ import annotations

import gutil as g
from core import Fail, check, clock


@check("lifecycle.stop_discard_memory_cold_boots", "lifecycle", kind="correctness", cost="heavy")
def stop_discard_memory_cold_boots(ctx):
    """A counter runs (POST /processes, so it outlives its call) and a file is written to the disk. A stop
    with {"memory": "bogus"} answers 400 invalid_memory and the sandbox keeps running. A stop with
    {"memory": "discard"} reaches stopped with memory_saved false. The start answers restore disk_only and
    ram_restored false; the guest's boot_id is new (a memory resume keeps it), no process runs the counter,
    and the disk file holds what was written."""
    # Each step and each observed value is a metric: the PR lane report carries metrics, not Fail messages.
    ctx.metric("reached", "create")
    sid, _ = ctx.create()
    marker = f"sdm-{int(clock() * 1000) % 10_000_000}"
    ctx.metric("reached", "processes")
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/processes",
                         {"cmd": f"echo $$ > /dev/shm/{marker}.pid; while :; do sleep 1; done"}, timeout=60)
    if code != 201:
        raise Fail(f"POST /processes (the counter) -> {code}: {str(b)[:200]}")
    g.until(lambda: ctx.exec(sid, f"test -s /dev/shm/{marker}.pid", check_rc=False)[1] == 0, 30, 0.5,
            "the counter writing its PID")
    ctx.metric("reached", "disk_file")
    ctx.exec(sid, f"echo {marker} > /var/tmp/{marker}.disk && sync")
    boot_before = ctx.exec(sid, "cat /proc/sys/kernel/random/boot_id")[0].strip()

    ctx.metric("reached", "stop_bogus")
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/stop", {"memory": "bogus"}, timeout=60)
    ctx.metric("stop_bogus_status", code)
    if code != 400 or (b or {}).get("code") != "invalid_memory":
        raise Fail(f"stop with memory=bogus -> {code}: {str(b)[:200]} (want 400 invalid_memory)")
    code, s, _ = ctx.req("GET", f"/v1/sandboxes/{sid}", timeout=30)
    if (s or {}).get("state") != "running":
        raise Fail(f"a refused stop left the sandbox {(s or {}).get('state')!r}, not running")

    ctx.metric("reached", "stop_discard")
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/stop?wait_for_state=stopped", {"memory": "discard"}, timeout=240)
    ctx.metric("stop_discard_status", code)
    if code not in (200, 202):
        raise Fail(f"stop with memory=discard -> {code}: {str(b)[:200]}")
    ctx.wait_state(sid, {"stopped"}, timeout=300)
    code, s, _ = ctx.req("GET", f"/v1/sandboxes/{sid}", timeout=30)
    ctx.metric("memory_saved", str((s or {}).get("memory_saved")))
    ctx.metric("stop_path", str(((s or {}).get("metadata") or {}).get("last_stop")))
    if (s or {}).get("memory_saved") is not False:
        raise Fail(f"a stop asked to discard memory answered memory_saved={(s or {}).get('memory_saved')!r}, want false")

    ctx.metric("reached", "start")
    code, r, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/start?wait_for_state=running", {}, timeout=300)
    ctx.metric("start_restore", str((r or {}).get("restore")))
    if code not in (200, 202):
        raise Fail(f"start after the stop -> {code}: {str(r)[:200]}")
    ctx.wait_state(sid, {"running"}, timeout=300)
    if (r or {}).get("restore") not in (None, "disk_only") or (r or {}).get("ram_restored") is True:
        raise Fail(f"the start resumed memory: restore={(r or {}).get('restore')!r} ram_restored={(r or {}).get('ram_restored')!r}")
    ctx.metric("reached", "after_start")
    g.until(lambda: ctx.exec(sid, "echo up", check_rc=False)[1] == 0, 60, 0.5, "the cold-booted sandbox answering")
    # /dev/shm is not RAM-backed in every guest, so a leftover PID file proves nothing; the boot_id does.
    # Each probe is its own exec: a command line that names the counter's path matches `pgrep -f` itself.
    boot_after = ctx.exec(sid, "cat /proc/sys/kernel/random/boot_id")[0].strip()
    counter = ctx.exec(sid, f"pgrep -f '[/]dev/shm/{marker}[.]pid' >/dev/null && echo counter || echo no-counter",
                       check_rc=False)[0].strip()
    disk, rc = ctx.exec(sid, f"cat /var/tmp/{marker}.disk", check_rc=False)[:2]
    ctx.metric("after_start", f"boot_changed={boot_after != boot_before} {counter} disk={disk.strip()}")
    if not boot_after or boot_after == boot_before:
        raise Fail(f"the guest did not boot again: boot_id {boot_before!r} before the stop, {boot_after!r} after the start")
    if counter != "no-counter":
        raise Fail(f"a process from before the stop runs after the start: {counter!r}")
    if disk.strip() != marker:
        raise Fail(f"the disk file is missing after the cold boot: {disk.strip()!r} (rc {rc})")
