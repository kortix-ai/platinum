"""Zero writes on a root disk read back as zeroes, and the data around them is kept, whether or not the host turns
them into hole punches (host env PT_CH_ZERO_PUNCH, off by default; infra/ch/patches/0015); and where the check can
see the host, a zero file is a hole in the image exactly when the setting is on.

With the setting on, Cloud Hypervisor sends a guest write of at least 64 KiB of whole zero 4 KiB blocks to
fallocate(PUNCH_HOLE | KEEP_SIZE) on the raw image instead of writing the bytes: the range must still read back as
zeroes after a flush, from the disk (not the guest's page cache), and across a stop and start. The punch must also
replace data that was there before (a zero overwrite of a flushed random range), and leave the random bytes on
either side of it.

storage.zero_punch (light): a 1 vCPU sandbox writes, each flushed with sync: a zero file (the rootfs bench's
`head -c N /dev/zero` and sync), a random file, and a random file whose middle MiB is then overwritten in place with
zeroes and flushed again. Every file's digest is read from the disk (page cache dropped) and must equal the digest
of the bytes that were written, before and after the sandbox is stopped and started. With host access (the lane's
hosts_ssh), the zero file's extents (filefrag in the guest: the root disk is the whole image, 4 KiB blocks) are
looked up in the host's image with SEEK_DATA: with the VM's CH running 0015 and PT_CH_ZERO_PUNCH=1 in its
environment, at most HOLE_SLACK of them may hold data; otherwise at least DATA_SHARE of them must (written, not
punched). Without host access only the data is judged (metric host_view=none); it never skips. Metrics: the zero
and the random write + sync throughput, the mode, and the zero file's data bytes in the image.
"""
import re

import gutil as g
from core import Fail, Skip, check

SHAPE = (1, 512, 4)
ZERO_MIB = 32
DATA_MIB = 8
DIR = "/root/.giga-zero-punch"
SHM = "/dev/shm/.giga-zero-punch"
DROP = "echo 3 > /proc/sys/vm/drop_caches"
FILES = ("z", "d", "m")
HOLE_SLACK = 1 << 20  # punched: request edges under 64 KiB may still be written
DATA_SHARE = 0.9  # written: nearly every byte of the zero file is data in the image
MARK = "zero writes become hole punches"
VM_DIR = "/var/platinum/data/vms"
SUDO = "sudo -n"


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


def extents_probe():
    """The zero file's physical extents on the root disk, in 4 KiB blocks: `ext <start> <len>` lines."""
    return (f"filefrag -v -b4096 {DIR}/z 2>/dev/null | awk -F: '$1 ~ /^ *[0-9]+$/ "
            "{split($3, p, /\\.\\./); print \"ext\", p[1] + 0, $4 + 0}'")


def parse_extents(out):
    """[(start_block, n_blocks)] from extents_probe's output."""
    got = []
    for line in str(out).splitlines():
        m = re.fullmatch(r"ext (\d+) (\d+)", line.strip())
        if m and int(m.group(2)) > 0:
            got.append((int(m.group(1)), int(m.group(2))))
    return got


def host_probe(sid, extents):
    """On the sandbox's host: whether its CH runs with zero punching (patched binary and the env key), and how many
    bytes of the given 4 KiB-block extents of its root image hold data (SEEK_DATA/SEEK_HOLE)."""
    ranges = " ".join(f"{a * 4096}:{n * 4096}" for a, n in extents)
    return (
        f"pid=$(ps -eo pid=,args= | awk -v s='/{sid}/' '$2 ~ /cloud-hypervisor/ && index($0, s) {{print $1; exit}}'); "
        f"if [ -n \"$pid\" ] && {SUDO} grep -aqF '{MARK}' /proc/$pid/exe 2>/dev/null; then echo patched=1; else echo patched=0; fi; "
        f"if [ -n \"$pid\" ] && {SUDO} cat /proc/$pid/environ 2>/dev/null | tr '\\0' '\\n' | grep -qx 'PT_CH_ZERO_PUNCH=1'; "
        "then echo env=1; else echo env=0; fi; "
        f"{SUDO} python3 -c \"import os,sys\n"
        "f=os.open(sys.argv[1],os.O_RDONLY);d=0\n"
        "for r in sys.argv[2:]:\n"
        " a,n=map(int,r.split(':'));e=a+n;o=a\n"
        " while o<e:\n"
        "  try: s=os.lseek(f,o,os.SEEK_DATA)\n"
        "  except OSError: break\n"
        "  if s>=e: break\n"
        "  h=os.lseek(f,s,os.SEEK_HOLE);d+=min(h,e)-s;o=h\n"
        f"print('data_bytes=%d'%d)\" {VM_DIR}/{sid}/rootfs.ext4 {ranges}"
    )


def parse_host(out):
    got = {}
    for line in str(out).splitlines():
        m = re.fullmatch(r"(patched|env|data_bytes)=(\d+)", line.strip())
        if m:
            got[m.group(1)] = int(m.group(2))
    return got


def host_verdict(host, total):
    """(mode, None) when the zero file's place in the image matches the VM's mode, else (mode, what is wrong)."""
    on = host.get("patched") == 1 and host.get("env") == 1
    mode = "on" if on else "off"
    data = host.get("data_bytes")
    if data is None:
        return mode, "the host did not say how much of the zero file is data in the image"
    if on and data > HOLE_SLACK:
        return mode, f"zero punching is on, but {data} of the zero file's {total} bytes are data in the image"
    if not on and data < DATA_SHARE * total:
        return mode, f"zero punching is off, but only {data} of the zero file's {total} bytes are data in the image"
    return mode, None


def _host_view(ctx, sid):
    """The zero file's mode and data bytes in the host's image, or None without host access."""
    out, _, _ = ctx.exec(sid, extents_probe(), timeout_ms=60000)
    extents = parse_extents(out)
    total = sum(n for _, n in extents) * 4096
    if total < ZERO_MIB * 1048576:
        raise Fail(f"filefrag found {total} bytes of extents for the {ZERO_MIB} MiB zero file: {str(out)[:160]!r}")
    try:
        host = parse_host(g.host_ssh(host_probe(sid, extents), ctx=ctx, sid=sid))
    except Skip:
        return None
    mode, why = host_verdict(host, total)
    ctx.metric("zero_file_image_data_bytes", host.get("data_bytes"))
    ctx.metric("zero_punch_mode", mode)
    if why:
        raise Fail(why)
    return mode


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
        if _host_view(ctx, sid) is None:
            ctx.metric("host_view", "none")
        g.stop(ctx, sid)
        g.start(ctx, sid)
        out, _, _ = ctx.exec(sid, read_probe(), timeout_ms=60000)
        why = verdict(d, parse(out), "after a stop and start")
        if why:
            raise Fail(why)
    finally:
        with ctx.cleanup_phase():
            ctx.delete(sid)
