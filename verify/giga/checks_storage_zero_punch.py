"""Zero writes on a root disk read back as zeroes, and the data around them is kept, whether or not the host turns
them into hole punches (host env PT_CH_ZERO_PUNCH, off by default; infra/ch/patches/0015).

With the setting on, Cloud Hypervisor sends a guest write of whole zero 4 KiB blocks to fallocate(PUNCH_HOLE |
KEEP_SIZE) on the raw image instead of writing the bytes: the range must still read back as zeroes after a flush,
from the disk (not the guest's page cache), and across a stop and start. The punch must also replace data that
was there before (a zero overwrite of a flushed random range), and leave the random bytes on either side of it.

storage.zero_punch (light): a 1 vCPU sandbox writes, each flushed with sync: a zero file (the rootfs bench's
`head -c N /dev/zero` and sync), a random file, and a random file whose middle MiB is then overwritten in place with
zeroes and flushed again. Every file's digest is read from the disk (page cache dropped) and must equal the digest
of the bytes that were written, before and after the sandbox is stopped and started. Metrics: the zero and the
random write + sync throughput. It judges data, not the mode: on the lane (setting off, a CH without 0015) it proves
the zero path writes as before; the mode's effect is the CH unit tests' and a canary host's.
"""
import re

import gutil as g
from core import Fail, check

SHAPE = (1, 512, 4)
ZERO_MIB = 32
DATA_MIB = 8
DIR = "/root/.giga-zero-punch"
SHM = "/dev/shm/.giga-zero-punch"
DROP = "echo 3 > /proc/sys/vm/drop_caches"
FILES = ("z", "d", "m")


def write_probe():
    """Write the three files under DIR, each flushed with sync; print the timed throughputs and the digests of the
    bytes written (kept in SHM, made before the clock starts), then the digests read back from the disk."""
    return (
        f"set -e; mkdir -p {DIR} {SHM}; "
        f"head -c {DATA_MIB * 1048576} /dev/urandom > {SHM}/d; "
        f"head -c 2097152 /dev/urandom > {SHM}/m0; "
        # m's expected bytes: its random 2 MiB with the middle MiB (offset 512 KiB) zeroed.
        f"cp {SHM}/m0 {SHM}/m; dd if=/dev/zero of={SHM}/m bs=4096 seek=128 count=256 conv=notrunc status=none; "
        f"echo \"want_z=$(head -c {ZERO_MIB * 1048576} /dev/zero | sha256sum | cut -c1-64)\"; "
        f"echo \"want_d=$(sha256sum < {SHM}/d | cut -c1-64)\"; "
        f"echo \"want_m=$(sha256sum < {SHM}/m | cut -c1-64)\"; "
        f"s=$(date +%s%N); head -c {ZERO_MIB * 1048576} /dev/zero > {DIR}/z; sync; e=$(date +%s%N); "
        f"echo \"zero_us=$(( (e - s) / 1000 ))\"; "
        f"s=$(date +%s%N); cat {SHM}/d > {DIR}/d; sync; e=$(date +%s%N); "
        f"echo \"data_us=$(( (e - s) / 1000 ))\"; "
        f"cat {SHM}/m0 > {DIR}/m; sync; "
        f"dd if=/dev/zero of={DIR}/m bs=4096 seek=128 count=256 conv=notrunc status=none; sync; "
        f"rm -rf {SHM}; " + read_probe()
    )


def read_probe():
    """The digests of DIR's files read from the disk (the guest's page cache dropped first; empty when missing)."""
    return (
        f"sync; if {DROP} 2>/dev/null; then echo dropped=1; else echo dropped=0; fi; "
        + "; ".join(f"echo \"got_{f}=$(sha256sum < {DIR}/{f} 2>/dev/null | cut -c1-64)\"" for f in FILES)
    )


def parse(out):
    """{'want_<f>', 'got_<f>', 'zero_us', 'data_us', 'dropped'} from a probe's output; numbers as int."""
    got = {}
    for line in str(out).splitlines():
        m = re.fullmatch(r"(want_\w|got_\w|zero_us|data_us|dropped)=(.*)", line.strip())
        if m:
            k, v = m.group(1), m.group(2).strip()
            got[k] = int(v) if k in ("zero_us", "data_us", "dropped") and v.isdigit() else v
    return got


def verdict(want, got, when):
    """None when every file read back from the disk as written, else what is wrong."""
    if got.get("dropped") != 1:
        return f"{when}: could not drop the guest's page cache, so the files would not be read from the disk"
    names = {"z": "the zero file", "d": "the random file", "m": "the random file with a zeroed middle MiB"}
    for f in FILES:
        w = want.get(f"want_{f}")
        if not w or len(w) != 64:
            return f"{when}: no digest of what was written to {names[f]}"
        if got.get(f"got_{f}") != w:
            return f"{when}: {names[f]} read back from the disk as {got.get(f'got_{f}')!r}, not {w}"
    return None


@check("storage.zero_punch", "storage", kind="correctness", cost="light")
def zero_punch(ctx):
    """Zero writes (a zero file, and zeroes over flushed random bytes) read back from the disk as zeroes, with the
    random bytes around them kept, after a flush and after a stop and start: what PT_CH_ZERO_PUNCH's hole punches
    must leave a guest, and what plain writes leave it."""
    sid, _ = ctx.create(shape=SHAPE)
    try:
        out, _, _ = ctx.exec(sid, write_probe(), timeout_ms=180000)
        d = parse(out)
        if not isinstance(d.get("zero_us"), int) or not isinstance(d.get("data_us"), int):
            raise Fail(f"the writes printed no timings: {str(out).strip()[-200:]!r}")
        ctx.metric("zero_write_sync_MBps", round(ZERO_MIB * 1048576 / max(d["zero_us"], 1), 1))
        ctx.metric("data_write_sync_MBps", round(DATA_MIB * 1048576 / max(d["data_us"], 1), 1))
        why = verdict(d, d, "after the flush")
        if why:
            raise Fail(why)
        g.stop(ctx, sid)
        g.start(ctx, sid)
        out, _, _ = ctx.exec(sid, read_probe(), timeout_ms=60000)
        why = verdict(d, parse(out), "after a stop and start")
        if why:
            raise Fail(why)
    finally:
        with ctx.cleanup_phase():
            ctx.delete(sid)
