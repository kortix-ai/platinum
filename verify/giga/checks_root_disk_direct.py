"""A root disk keeps every flushed write and its 512-byte geometry while flags.root_disk_direct switches it between
buffered and direct I/O.

A sandbox's root disk is a file on the host's XFS data root. Buffered (the flag off), Cloud Hypervisor wrote the
guest's blocks into the host page cache and a guest flush (an fsync of the file) wrote them all out before
returning; with the flag on, host-agent root_disk_direct.go opens the file direct=on (O_DIRECT) at the sandbox's
next boot, restore or resume, so the writes reach the device while the guest is still writing. A guest flush is an
fsync of the file in both modes. What a user can see is that nothing else changes: the disk shows 512-byte sectors
and a write-back cache, the rootfs bench's writes (a sequential file and small files, each flushed with sync)
succeed, and everything flushed in one mode reads back intact after a stop and start in the other.

storage.root_disk_direct (heavy, serial, the operator key): the flag on (SETTLE_S for the config and the next
heartbeat), a 1 vCPU / 512 MB sandbox writes the bench's pattern and flushes it; the flag off, the sandbox is
stopped and started (its resume reopens the disk buffered), the first files must read back with the same digest,
and it writes and flushes a second set; the flag on again, stopped and started (reopened direct), both sets must
read back. The disk's logical block size must stay 512 and its cache write back throughout. Metrics: the
sequential write + sync throughput and the small-file write + sync rate in each mode. The flag's old value is put
back (true again, else its stored row removed). The flag is global: for the check's few minutes every sandbox
that boots, restores or resumes on the target takes the flag's value.
"""
import os
import re

import gutil as g
from core import Fail, Skip, check, request_pause

FLAG = "flags.root_disk_direct"
SETTLE_S = 45  # app_config refreshes every 20 s on every control-plane node; hosts read it every 5 s
SHAPE = (1, 512, 4)
SEQ_MIB = 64
SMALL = 20
DIR = "/root/.giga-root-disk-direct"


def write_probe(tag):
    """The rootfs bench's writes under DIR/tag: SEQ_MIB MiB then SMALL x 64 KiB files, each flushed with sync
    (the bench's fallback when the image has no fsync binary), timed; then the disk's geometry and the set's digest.
    The bytes are random (made in /dev/shm before the clock starts): a lost block reads back as zeros, which a
    zero-filled file would not tell apart."""
    d, src = f"{DIR}/{tag}", "/dev/shm/.giga-root-disk-direct"
    return (
        f"set -e; mkdir -p {d} {src}; head -c {SEQ_MIB * 1048576} /dev/urandom > {src}/seq.bin; "
        f"for i in $(seq 1 {SMALL}); do head -c 65536 /dev/urandom > {src}/f$i; done; "
        f"s=$(date +%s%N); cat {src}/seq.bin > {d}/seq.bin; sync; e=$(date +%s%N); "
        f"echo \"seq_us=$(( (e - s) / 1000 ))\"; s=$(date +%s%N); "
        f"for i in $(seq 1 {SMALL}); do cat {src}/f$i > {d}/f$i; sync; done; e=$(date +%s%N); "
        f"echo \"small_us=$(( (e - s) / 1000 ))\"; rm -rf {src}; " + read_probe(tag)
    )


def read_probe(tag):
    """The disk's logical block size and cache mode, and the digest of DIR/tag's files (empty when any is missing)."""
    d = f"{DIR}/{tag}"
    return (
        "r=$(awk '$2 == \"/\" {d = $1} END {print d}' /proc/mounts); r=${r#/dev/}; "
        "echo \"lbs=$(cat /sys/block/$r/queue/logical_block_size 2>/dev/null)\"; "
        "echo \"wc=$(cat /sys/block/$r/queue/write_cache 2>/dev/null)\"; "
        f"echo \"sum_{tag}=$(cd {d} 2>/dev/null && ls seq.bin $(seq -f 'f%g' 1 {SMALL}) >/dev/null 2>&1 && "
        f"cat seq.bin $(seq -f 'f%g' 1 {SMALL}) | sha256sum | cut -c1-64)\""
    )


def parse(out):
    """{'lbs', 'wc', 'seq_us', 'small_us', 'sum_<tag>'...} from a probe's output; numbers as int."""
    got = {}
    for line in str(out).splitlines():
        m = re.fullmatch(r"(lbs|wc|seq_us|small_us|sum_\w+)=(.*)", line.strip())
        if not m:
            continue
        k, v = m.group(1), m.group(2).strip()
        got[k] = int(v) if k in ("lbs", "seq_us", "small_us") and v.isdigit() else v
    return got


def geometry(d, when):
    """None when the root disk shows 512-byte sectors and a write-back cache, else what is wrong."""
    if d.get("lbs") != 512:
        return f"{when}: the root disk's logical block size is {d.get('lbs')!r}, not 512"
    if d.get("wc") != "write back":
        return f"{when}: the root disk's cache is {d.get('wc')!r}, not write back"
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


def _write(ctx, sid, tag, mode):
    out, err, _ = ctx.exec(sid, write_probe(tag), timeout_ms=180000)
    d = parse(out)
    if not d.get(f"sum_{tag}") or not isinstance(d.get("seq_us"), int) or not isinstance(d.get("small_us"), int):
        raise Fail(f"{mode}: the bench's writes failed: {(str(out) + str(err)).strip()[-200:]!r}")
    why = geometry(d, mode)
    if why:
        raise Fail(why)
    ctx.metric(f"{mode}_seq_write_sync_MBps", round(SEQ_MIB * 1048576 / d["seq_us"], 1))
    ctx.metric(f"{mode}_small_write_sync_ops", round(SMALL * 1e6 / d["small_us"], 1))
    return d[f"sum_{tag}"]


def _verify(ctx, sid, sums, mode):
    for tag, want in sums.items():
        out, _, _ = ctx.exec(sid, read_probe(tag), timeout_ms=60000)
        d = parse(out)
        why = geometry(d, mode)
        if why:
            raise Fail(why)
        if d.get(f"sum_{tag}") != want:
            raise Fail(f"{mode}: files flushed before the stop read back as {d.get(f'sum_{tag}')!r}, not {want}")


@check("storage.root_disk_direct", "storage", kind="correctness", cost="heavy", serial=True)
def root_disk_direct(ctx):
    """flags.root_disk_direct: a root disk opened direct (on) and buffered (off) keeps 512-byte sectors and a
    write-back cache, the rootfs bench's flushed writes succeed in both modes, and everything flushed in one mode
    reads back intact after a stop and start that reopens the disk in the other. The flag's old value is put back."""
    key = _admin(ctx)
    if not key:
        raise Skip(f"needs the operator key (meta.admin_key_file): {FLAG} is global and off by default")
    old = _flag(ctx, key, True)
    ctx.metric("flag_old", old if isinstance(old, bool) else "unset")
    try:
        request_pause(ctx, SETTLE_S)
        sid, _ = ctx.create(shape=SHAPE)
        sums = {"on": _write(ctx, sid, "on", "on")}
        _flag(ctx, key, False)
        request_pause(ctx, SETTLE_S)
        g.stop(ctx, sid)
        g.start(ctx, sid)
        _verify(ctx, sid, sums, "off")
        sums["off"] = _write(ctx, sid, "off", "off")
        _flag(ctx, key, True)
        request_pause(ctx, SETTLE_S)
        g.stop(ctx, sid)
        g.start(ctx, sid)
        _verify(ctx, sid, sums, "on again")
    finally:
        with ctx.cleanup_phase():
            for s in list(ctx.sandboxes):
                ctx.delete(s)
            try:
                _put_back(ctx, key, old)
            except Fail as e:
                ctx.note(f"{FLAG} was not put back ({e}); set it by hand")
