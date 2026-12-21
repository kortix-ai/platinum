"""A guest's /tmp skips the host disk flush on fsync only while flags.guest_tmp_no_flush is on, and only pt-init's /tmp.

A guest's /tmp is pt-init's ext4 image on a loop device (/var/lib/pt-tmp.ext4 on the root disk), recreated empty on
every boot. An fsync there went through the loop device to a journal commit on the root ext4 and two flushes of the
virtio disk, which Cloud Hypervisor turns into fsyncs on the host's shared disk: a 4 KiB write + fdatasync on /tmp
3.1 ms on a Prod us-east 1 vCPU guest, 12.6-17.7 ms on Dev (2026-12-15). With the flag on, the guest baseline
(host-agent guest_tmp_flush.go, after every boot, restore and resume) remounts that /tmp nobarrier: 0.08 ms and
0.17-0.23 ms. With it off, a /tmp it had remounted gets its flushes back at the guest's next restore or resume.

guest.tmp_no_flush (heavy, serial, the operator key): the flag on (SETTLE_S for the config and the next heartbeat),
a 1 vCPU / 512 MB sandbox with a disk large enough for the disk-backed /tmp must show /tmp nobarrier within
BASELINE_WAIT_S, and a synchronous 4 KiB write there must cost at most TMP_MAX_US; then the flag off, the same
sandbox stopped and started (a resume runs the baseline) must show /tmp without nobarrier; a file left in /tmp
before the stop must still be there, else the start booted afresh, never exercised the remount back, and the check
skips. Metrics: the cost of a synchronous 4 KiB write on /tmp with the flag on and off, and on the root disk. A guest whose /tmp is not the
disk-backed image (a tmpfs: no mkfs.ext4 or loop device in the image, or a disk too small) skips. The flag's old
value is put back (true again, else its stored row removed). The flag is global: for the check's ~2 minutes every
guest that boots, restores or resumes on the target takes the flag's value.
"""
import os
import re
import time

import gutil as g
from core import Fail, Skip, check, request_pause

FLAG = "flags.guest_tmp_no_flush"
SETTLE_S = 45         # app_config refreshes every 20 s on every control-plane node; hosts read it every 5 s
BASELINE_WAIT_S = 30  # the baseline runs in the background right after the restore or resume
WRITES = 50
TMP_MAX_US = 2000     # 80-230 us measured with the flag on; one host flush costs 500 us to 17 ms
SHAPE = (1, 512, 4)   # pt-tmp needs a quarter of the root disk, at least 1 GiB, with 1 GiB left over
IMAGE = "/var/lib/pt-tmp.ext4"

# "mount=<dev> <type> <opts>" for the visible /tmp, "backing=<file>" for its loop device, then the cost of one
# synchronous 4 KiB write on /tmp and on the root disk ("" when dd cannot write synchronously).
PROBE = (
    "awk '$2 == \"/tmp\" {m = $1 \" \" $3 \" \" $4} END {print \"mount=\" m}' /proc/mounts; "
    "d=$(awk '$2 == \"/tmp\" {d = $1} END {print d}' /proc/mounts); "
    "echo \"backing=$(cat /sys/block/${d#/dev/}/loop/backing_file 2>/dev/null)\"; "
    "for p in /tmp /var/tmp; do f=$p/.giga-tmp-flush; s=$(date +%s%N); "
    f"if dd if=/dev/zero of=$f bs=4k count={WRITES} oflag=dsync 2>/dev/null; then e=$(date +%s%N); "
    f"echo \"us_${{p#/}}=$(( (e - s) / {WRITES} / 1000 ))\"; else echo \"us_${{p#/}}=\"; fi; rm -f $f; done"
)


# A file in /tmp that only a resume from memory keeps (every boot recreates /tmp empty).
MARK = "echo giga > /tmp/.giga-tmp-flush-mark && test -s /tmp/.giga-tmp-flush-mark && echo marked"
MARKED = "test -f /tmp/.giga-tmp-flush-mark && echo kept || echo gone"


def parse(out):
    """{'dev', 'type', 'opts': set, 'backing', 'us_tmp', 'us_var/tmp'} from PROBE's output."""
    got = {"dev": "", "type": "", "opts": set(), "backing": "", "us_tmp": None, "us_var/tmp": None}
    for line in str(out).splitlines():
        m = re.fullmatch(r"(mount|backing|us_tmp|us_var/tmp)=(.*)", line.strip())
        if not m:
            continue
        k, v = m.group(1), m.group(2).strip()
        if k == "mount":
            parts = v.split()
            if len(parts) >= 3:
                got["dev"], got["type"], got["opts"] = parts[0], parts[1], set(parts[2].split(","))
        elif k == "backing":
            got["backing"] = v
        else:
            got[k] = int(v) if v.isdigit() else None
    return got


def is_pt_tmp(d):
    """True when the visible /tmp is pt-init's disk-backed image."""
    return d["type"] == "ext4" and re.fullmatch(r"/dev/loop\d+", d["dev"]) is not None and d["backing"] == IMAGE


def verdict(d, flag_on):
    """None when /tmp's barrier mode follows the flag (and, with it on, a synchronous write is cheap), else why not."""
    if not is_pt_tmp(d):
        return None
    if flag_on:
        if "nobarrier" not in d["opts"]:
            return f"the flag is on but /tmp is mounted {','.join(sorted(d['opts']))}"
        if d["us_tmp"] is not None and d["us_tmp"] > TMP_MAX_US:
            return f"/tmp is nobarrier but a synchronous 4 KiB write took {d['us_tmp']} us (max {TMP_MAX_US})"
        return None
    if "nobarrier" in d["opts"]:
        return "the flag is off but /tmp is still mounted nobarrier after a resume"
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


def _read(ctx, sid, tag, flag_on):
    """PROBE until /tmp's mode follows the flag (the baseline runs in the background) or BASELINE_WAIT_S passes."""
    deadline = time.monotonic() + BASELINE_WAIT_S
    while True:
        out, _, _ = ctx.exec(sid, PROBE, timeout_ms=60000)
        d = parse(out)
        if not is_pt_tmp(d):
            raise Skip(f"/tmp is not the disk-backed image here ({d['type'] or 'unknown'} on {d['dev'] or '?'})")
        why = verdict(d, flag_on)
        if why is None or time.monotonic() > deadline:
            break
        time.sleep(2)
    for k, name in (("us_tmp", "tmp"), ("us_var/tmp", "root")):
        if d.get(k) is not None:
            ctx.metric(f"{tag}_{name}_sync_write_us", d[k])
    if why:
        raise Fail(f"{tag}: {why}")
    return d


def _admin(ctx):
    p = os.path.expanduser(ctx.t.meta.get("admin_key_file") or "")
    if not p or not os.path.exists(p):
        return None
    with open(p) as f:
        return f.read().strip() or None


@check("guest.tmp_no_flush", "guest", kind="correctness", cost="heavy", serial=True)
def guest_tmp_no_flush(ctx):
    """flags.guest_tmp_no_flush on: a new sandbox's disk-backed /tmp is remounted nobarrier and a synchronous 4 KiB
    write there costs at most TMP_MAX_US; off: the same sandbox, stopped and started from memory (a file left in
    /tmp is still there), has its flushes back. A start that booted afresh (the file is gone) proves nothing about
    the remount back and skips. The flag's old value is put back."""
    key = _admin(ctx)
    if not key:
        raise Skip(f"needs the operator key (meta.admin_key_file): {FLAG} is global and off by default")
    old = _flag(ctx, key, True)
    ctx.metric("flag_old", old if isinstance(old, bool) else "unset")
    try:
        request_pause(ctx, SETTLE_S)
        sid, _ = ctx.create(shape=SHAPE)
        _read(ctx, sid, "on", True)
        _flag(ctx, key, False)
        request_pause(ctx, SETTLE_S)
        out, _, _ = ctx.exec(sid, MARK, timeout_ms=30000)
        if out.strip() != "marked":
            raise Fail(f"could not leave a file in /tmp before the stop: {out.strip()[:120]!r}")
        g.stop(ctx, sid)
        g.start(ctx, sid)
        _read(ctx, sid, "off", False)
        out, _, _ = ctx.exec(sid, MARKED, timeout_ms=30000)
        resumed = out.strip() == "kept"
        ctx.metric("off_resumed_from_memory", resumed)
        if not resumed:
            raise Skip("the start booted afresh (the file left in /tmp is gone): /tmp was recreated with its flushes, "
                       "so the remount back to barrier was not exercised")
    finally:
        with ctx.cleanup_phase():
            for s in list(ctx.sandboxes):
                ctx.delete(s)
            try:
                _put_back(ctx, key, old)
            except Fail as e:
                ctx.note(f"{FLAG} was not put back ({e}); set it by hand")
