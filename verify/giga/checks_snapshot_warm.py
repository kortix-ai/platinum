"""A create from a user snapshot restores the snapshot's warm image (flags.snapshot_warm_capture, host-agent
snapshot_warm.go).

A user snapshot is disk-only: a create from it cold-boots the snapshot's disk. With the flag on, the host builds a
memory image of that disk in the background after the snapshot (a hidden VM boots a copy of the disk, is frozen,
paused and captured), and a create from the snapshot restores the image instead. What the sandbox sees must stay the
cold boot's: the snapshot's disk and nothing written after it, booted fresh (no process of the source alive), its own
identity, and a root filesystem that takes writes (the capture froze it; the restore thaws it).

snapshot.warm_restore (heavy, serial, the operator key): the flag on (SETTLE_S for the config and the next heartbeat).
A sandbox writes a marker and starts a process, is snapshotted, then writes a second marker (to the same file and to
a new one). After CAPTURE_S (or, with host access, once its host logged the capture), RESTORES creates from the
snapshot must each answer running, read exactly the first marker, have no second file and no source process, take a
write, and carry a machine-id of their own. And they must be warm: every restore of one memory image resumes the
image's kernel, so they share one boot id, which is not the source's; two cold boots never share one. With host
access, each must also have logged its warm restore. The flag's old value is put back (true again, else its stored
row removed); for the check's ~1-2 minutes every user snapshot on the target is captured.
"""
import os
import re
import shlex
import time

import gutil as g
from core import Fail, Skip, check, clock, request_pause

FLAG = "flags.snapshot_warm_capture"
SETTLE_S = 45     # app_config refreshes every 20 s on every control-plane node; hosts read it every 5 s
CAPTURE_S = 20    # the capture starts when the snapshot answers; boot + freeze + snapshot took ~2-4 s on Dev
CAPTURE_MAX_S = 90
RESTORES = 2
FILE = "/root/warm-check.txt"
AFTER = "/root/warm-check-after.txt"
SLEEPER = 31337   # `sleep 31337`: a process of the source's, which a fresh boot of its disk does not run
READ_OK = "__journal_read__"
# What a restored sandbox holds, one field per line: the marker file, whether the later file exists, its boot id,
# its machine-id, whether the source's process runs, and whether a write to its root filesystem completes.
# The marker file on one line (its newlines as spaces), so a later line in it cannot hide on a line of its own.
PROBE = (f"printf 'file=%s\\n' \"$(tr '\\n' ' ' < {FILE} 2>/dev/null)\"; "
         f"if [ -e {AFTER} ]; then echo after=yes; else echo after=no; fi; "
         "printf 'boot=%s\\n' \"$(cat /proc/sys/kernel/random/boot_id)\"; "
         "printf 'mid=%s\\n' \"$(cat /etc/machine-id 2>/dev/null)\"; "
         # A process whose argv STARTS with `sleep SLEEPER` (anchored: this probe's own shell names it too).
         f"if grep -qa '^sleep.{SLEEPER}' /proc/[0-9]*/cmdline 2>/dev/null; then echo proc=alive; else echo proc=gone; fi; "
         "echo w > /root/warm-check-write && sync && echo write=ok")
RESTORE_LINE = re.compile(r"\[perf\] (sbx_[0-9A-Za-z]+) snapshot-warm restore from \S+ TOTAL=(\d+)ms")


def parse_probe(out):
    """PROBE's output as a dict (missing fields are empty)."""
    d = {}
    for line in (out or "").splitlines():
        if "=" in line:
            k, v = line.split("=", 1)
            d[k.strip()] = v.strip()
    return {k: d.get(k, "") for k in ("file", "after", "boot", "mid", "proc", "write")}


def verdict(source_boot, marker, restores):
    """What is wrong with the restores (a list of parse_probe dicts), or None."""
    for i, r in enumerate(restores, 1):
        if r["file"] != marker:
            return f"restore #{i} reads {r['file']!r} in {FILE}, the snapshot held {marker!r}"
        if r["after"] != "no":
            return f"restore #{i} has {AFTER}, written after the snapshot"
        if r["proc"] != "gone":
            return f"restore #{i} runs the source's `sleep {SLEEPER}`: not a fresh boot of the snapshot's disk"
        if r["write"] != "ok":
            return f"restore #{i}'s root filesystem took no write (still frozen?)"
        if not r["boot"]:
            return f"restore #{i} has no boot id"
    boots = {r["boot"] for r in restores}
    if len(boots) != 1:
        return (f"the restores booted separately (boot ids {sorted(boots)}): cold boots, not restores of one warm "
                "image (the flag off on the host, an agent without snapshot_warm.go, or the capture not done)")
    if source_boot in boots:
        return "a restore shares the source's boot id: a memory image of the source, not a boot of its snapshot's disk"
    mids = [r["mid"] for r in restores if r["mid"]]
    if len(set(mids)) != len(mids):
        return f"restores share a machine-id ({mids}): clone hygiene did not run"
    return None


def _flag(ctx, key, value):
    code, b, _ = ctx.req("PUT", f"/internal/admin/config/{FLAG}", {"value": value}, retry_503=False,
                         headers={"Authorization": f"Bearer {key}"})
    if code not in (200, 204) or not isinstance(b, dict):
        raise Fail(f"PUT /internal/admin/config/{FLAG} {value} -> {code}: {str(b)[:160]}")
    return b.get("old")


def _put_back(ctx, key, old):
    """The flag as it was: true again, else back to its code default (off) with no stored row."""
    if old is True:
        _flag(ctx, key, True)
        return
    code, b, _ = ctx.req("DELETE", f"/internal/admin/config/{FLAG}", None, retry_503=False,
                         headers={"Authorization": f"Bearer {key}"})
    if code not in (200, 204):
        raise Fail(f"DELETE /internal/admin/config/{FLAG} -> {code}: {str(b)[:160]}")


def _admin(ctx):
    p = os.path.expanduser(ctx.t.meta.get("admin_key_file") or "")
    if not p or not os.path.exists(p):
        return None
    with open(p) as f:
        return f.read().strip() or None


def _host_journal(ctx, sid, since, pattern):
    """The source host's agent journal since `since` (epoch s), lines with `pattern`; None without host access."""
    try:
        out = g.host_ssh(f"J=$(sudo -n journalctl -u platinum-host-agent --since @{int(since)} --no-pager -o cat) && "
                         f"echo {READ_OK} && printf '%s\\n' \"$J\" | grep -F {shlex.quote(pattern)} || true",
                         timeout=60, ctx=ctx, sid=sid) or ""
    except Skip:
        return None
    return out if READ_OK in out else None


def _await_capture(ctx, sid, snap, since):
    """Until the source's host logged the snapshot's capture (or CAPTURE_S without host access)."""
    end = clock() + CAPTURE_MAX_S
    while True:
        out = _host_journal(ctx, sid, since, f"{sid}/{snap}")
        if out is None:
            ctx.note(f"no host journal: waited {CAPTURE_S} s for the capture")
            request_pause(ctx, CAPTURE_S)
            return None
        m = re.search(r"snapshot-warm capture \S+ TOTAL=(\d+)ms", out)
        if m:
            ctx.time("warm_capture", int(m.group(1)))
            return out
        if "not captured" in out:
            raise Fail(f"{snap} was not captured: {out.strip().splitlines()[-1][:300]}")
        if clock() > end:
            raise Fail(f"{snap}: no capture logged on its host within {CAPTURE_MAX_S} s")
        request_pause(ctx, 2)


def _restore(ctx, snap, n):
    """One waited create from `snap`; its id and the client's time to running."""
    ctx.reserve()
    t0 = clock()
    code, b, _ = ctx.req("POST", "/v1/sandboxes/from-snapshot?wait_for_state=running&wait_timeout_ms=60000",
                         {"snapshot_id": snap}, timeout=240)
    ms = (clock() - t0) * 1000
    nid = (b or {}).get("id") if isinstance(b, dict) else None
    if nid:
        ctx.adopt(nid)
    if code != 201 or not nid or b.get("state") != "running":
        raise Fail(f"from-snapshot #{n} -> {code}: {str(b)[:200]}")
    ctx.time("from_snapshot_running_ms", ms)
    return nid


# The source sandbox. A warm builder takes at most 4096 MiB of guest RAM (snapshot_warm.go warmCaptureMaxRamMb) and
# skips a bigger snapshot, so a source at the target template's own minimum proves nothing where that minimum is above
# it: the load lane's kortix-twin is 4 vCPU / 8 GiB (targets.json min_shape, which create_body enforces), and every
# gate from 32fc429cd to 7f1ab1233 failed "not captured: 8192 MiB of guest RAM". A small inline image has no such
# minimum; the image template is content-addressed, so the lane reuses one build (image.* checks start the same one).
SOURCE = {"image": {"base_image": "ubuntu:24.04"}, "cpu": 2, "ram_mb": 2048, "disk_gb": 10}


def _source(ctx):
    """A running 2 vCPU / 2 GiB sandbox of SOURCE, adopted (cleaned up with the check's others)."""
    ctx.reserve()
    code, b, _ = ctx.req("POST", "/v1/sandboxes", {**SOURCE, "wait": True}, timeout=180, retry_503=False)
    if code not in (200, 201, 202) or not isinstance(b, dict) or not b.get("id"):
        raise Fail(f"create the source from {SOURCE['image']['base_image']} -> HTTP {code}: {str(b)[:200]}")
    ctx.adopt(b["id"])
    if code == 202 or b.get("wait_timed_out") or b.get("state") != "running":
        ctx.wait_state(b["id"], {"running"}, timeout=180)
    return b["id"]


@check("snapshot.warm_restore", "snapshot", kind="correctness", cost="heavy", serial=True)
def snapshot_warm_restore(ctx):
    """flags.snapshot_warm_capture on: creates from a user snapshot restore its warm image (one shared boot id, not
    the source's), see exactly the snapshot's disk (the marker before it, not the one after), run no process of the
    source, take writes and have their own machine-id. The flag's old value is put back."""
    key = _admin(ctx)
    if not key:
        raise Skip(f"needs the operator key (meta.admin_key_file): {FLAG} is global and off by default")
    old = _flag(ctx, key, True)
    ctx.metric("flag_old", old if isinstance(old, bool) else "unset")
    snap, made = None, []
    try:
        request_pause(ctx, SETTLE_S)
        since = time.time() - 2
        sid = _source(ctx)
        marker = f"warm-{ctx.run_id}-{int(time.time())}"
        ctx.exec(sid, f"echo {marker} > {FILE} && sync")
        ctx.exec(sid, f"setsid sleep {SLEEPER} </dev/null >/dev/null 2>&1 & echo started")
        src = parse_probe(ctx.exec(sid, PROBE, timeout_ms=30000)[0])
        if src["proc"] != "alive" or not src["boot"]:
            raise Fail(f"the source's own probe reads {src}: its `sleep {SLEEPER}` did not start, so a restore's "
                       "missing one would prove nothing")
        source_boot = src["boot"]
        code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/snapshot", {}, timeout=240)
        snap = (b or {}).get("id") if isinstance(b, dict) else None
        if code not in (200, 201, 202) or not snap:
            raise Fail(f"snapshot -> {code}: {str(b)[:160]}")
        g.until(lambda: snap in str(ctx.req("GET", f"/v1/sandboxes/{sid}/snapshots")[1]), 360, 2, f"snapshot {snap} listed")
        # After the snapshot: what no restore of it may see.
        ctx.exec(sid, f"echo after-{marker} >> {FILE} && echo after > {AFTER} && sync")
        _await_capture(ctx, sid, snap, since)
        got = []
        for n in range(1, RESTORES + 1):
            nid = _restore(ctx, snap, n)
            made.append(nid)
            got.append(parse_probe(ctx.exec(nid, PROBE, timeout_ms=30000)[0]))
        bad = verdict(source_boot, marker, got)
        if bad:
            raise Fail(bad)
        journal = _host_journal(ctx, sid, since, "snapshot-warm restore")
        if journal is None:
            ctx.note("no host journal: warm proven by the shared boot id only")
        else:
            logged = {m.group(1): int(m.group(2)) for m in RESTORE_LINE.finditer(journal)}
            missing = [nid for nid in made if nid not in logged]
            if missing:
                raise Fail(f"{missing} logged no warm restore on their host")
            for nid in made:
                ctx.time("warm_restore_host", logged[nid])
        code, b, _ = ctx.req("DELETE", f"/v1/sandboxes/snapshots/{snap}")
        if code != 200:
            raise Fail(f"DELETE /v1/sandboxes/snapshots/{snap} -> {code}: {str(b)[:160]}")
        snap = None
    finally:
        with ctx.cleanup_phase():
            try:  # first: a teardown past the cleanup budget must not leave a global flag on
                _put_back(ctx, key, old)
            except Exception as e:  # noqa: BLE001 - Fail, or the cleanup budget's Incomplete
                ctx.note(f"{FLAG} was not put back ({e}); set it by hand")
            if snap:
                try:
                    ctx.req("DELETE", f"/v1/sandboxes/snapshots/{snap}")
                except Exception as e:  # noqa: BLE001
                    ctx.metric("snapshot_cleanup_failed", str(e)[:200])
            for s in list(ctx.sandboxes):
                ctx.delete(s)
    return {"restores": len(made), "boot_shared": True}
