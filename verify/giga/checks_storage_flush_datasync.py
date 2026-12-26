"""Guest flushes of a root disk keep every write, whether the host's Cloud Hypervisor flushes the image with fsync
(today) or with fdatasync (host env PT_CH_FLUSH_DATASYNC=1 with CH patch 0018, off by default); and where the check
can see the host, the VM's flush mode is the one its host asked for, CH says so, and the agent's probe agrees.

With the setting on, CH answers a guest's virtio FLUSH with fdatasync(2) of the raw image instead of fsync(2) (io_uring
IORING_FSYNC_DATASYNC, AIO IOCB_CMD_FDSYNC): the image's timestamps no longer force a host journal commit, and its
device flushes, per guest flush. Every flushed write must still read back from the disk, also after the VM is stopped
and started. The check cannot cut a host's power: it proves the data path and the mode, not durability across a host
crash (fdatasync's guarantee, the one QEMU relies on for raw files).

storage.flush_datasync (light): a 1 vCPU sandbox overwrites two preallocated files, each write flushed on its own:
OPS_4K writes of 4 KiB with O_DIRECT|O_DSYNC (a write + fdatasync per op) and OPS_64K buffered writes of 64 KiB with
O_SYNC (a write + fsync per op), timed. Each file's digest is read from the disk (page cache dropped) and must equal
the digest of the bytes written, before and after a stop and start. With host access (the lane's hosts_ssh): the
VM's CH process is ON when its binary carries 0018's literal and its environment has PT_CH_FLUSH_DATASYNC=1, and
  - CH's log (ch.log, when it logged the disk's open at info level, as a restore does) must hold 0018's line exactly
    when ON;
  - an agent whose start line says `flush-datasync off(ch cannot)` while the VM's CH carries 0018 has a broken probe,
    when the agent started after the CH binary it probes was installed (a CH swapped in later is probed at the next
    agent start).
Without host access only the data is judged (metric host_view=none); it never skips. Metrics: microseconds per
flushed op of each kind, the mode.
"""
import re

import gutil as g
from core import Fail, Skip, check

SHAPE = (1, 512, 4)
OPS_4K = 256
OPS_64K = 64
DIR = "/root/.giga-flush-datasync"
SHM = "/dev/shm/.giga-flush-datasync"
DROP = "echo 3 > /proc/sys/vm/drop_caches"
DIRECT = "direct,"  # the 4 KiB writes bypass the guest's page cache, as a database's do
FILES = ("a", "b")
# One whole string literal of CH 0018 (infra/ch/patches/0018), the agent's probe (flush_datasync.go
# chFlushDatasyncProbe); test_storage_flush_datasync.py checks the three agree.
PROBE = "RAW disk: a guest flush is an fdatasync of the image (PT_CH_FLUSH_DATASYNC)"
OPENED = "Opening RAW disk file with"  # factory.rs at info level: ch.log logged the disk's open
VM_DIR = "/var/platinum/data/vms"
CH_BIN = "/usr/local/bin/cloud-hypervisor"  # the agent's chBinary, the file its start-up probe reads
SUDO = "sudo -n"


def write_probe():
    """Preallocate DIR/a and DIR/b (written and synced), overwrite them with random bytes from SHM one flushed op at
    a time, print the per-op microseconds and the digests of the bytes written, then the digests read from the disk."""
    a, b = OPS_4K * 4096, OPS_64K * 65536
    return (
        f"set -e; mkdir -p {DIR} {SHM}; "
        f"head -c {a} /dev/urandom > {SHM}/a; head -c {b} /dev/urandom > {SHM}/b; "
        f"head -c {a} /dev/zero > {DIR}/a; head -c {b} /dev/zero > {DIR}/b; sync; "
        f"echo \"want_a=$(sha256sum < {SHM}/a | cut -c1-64)\"; "
        f"echo \"want_b=$(sha256sum < {SHM}/b | cut -c1-64)\"; "
        f"s=$(date +%s%N); dd if={SHM}/a of={DIR}/a bs=4096 count={OPS_4K} oflag={DIRECT}dsync conv=notrunc status=none; "
        f"e=$(date +%s%N); echo \"us_4k=$(( (e - s) / 1000 / {OPS_4K} ))\"; "
        f"s=$(date +%s%N); dd if={SHM}/b of={DIR}/b bs=65536 count={OPS_64K} oflag=sync conv=notrunc status=none; "
        f"e=$(date +%s%N); echo \"us_64k=$(( (e - s) / 1000 / {OPS_64K} ))\"; "
        f"rm -rf {SHM}; " + read_probe()
    )


def read_probe():
    """The digests of DIR's files read from the disk (the guest's page cache dropped first; empty when missing)."""
    return (
        f"sync; if {DROP} 2>/dev/null; then echo dropped=1; else echo dropped=0; fi; "
        + "; ".join(f"echo \"got_{f}=$(sha256sum < {DIR}/{f} 2>/dev/null | cut -c1-64)\"" for f in FILES)
    )


def parse(out):
    """{'want_<f>', 'got_<f>', 'us_4k', 'us_64k', 'dropped'} from a probe's output; numbers as int."""
    got = {}
    for line in str(out).splitlines():
        m = re.fullmatch(r"(want_\w|got_\w|us_4k|us_64k|dropped)=(.*)", line.strip())
        if m:
            k, v = m.group(1), m.group(2).strip()
            got[k] = int(v) if k in ("us_4k", "us_64k", "dropped") and v.isdigit() else v
    return got


def verdict(want, got, when):
    """None when every file read back from the disk as written, else what is wrong."""
    if got.get("dropped") != 1:
        return f"{when}: could not drop the guest's page cache, so the files would not be read from the disk"
    names = {"a": "the file of 4 KiB O_DIRECT|O_DSYNC writes", "b": "the file of 64 KiB O_SYNC writes"}
    for f in FILES:
        w = want.get(f"want_{f}")
        if not w or len(w) != 64:
            return f"{when}: no digest of what was written to {names[f]}"
        if got.get(f"got_{f}") != w:
            return f"{when}: {names[f]} read back from the disk as {got.get(f'got_{f}')!r}, not {w}"
    return None


def host_probe(sid):
    """On the sandbox's host: whether its CH process carries 0018 and runs with PT_CH_FLUSH_DATASYNC=1, what its
    ch.log says (the disk's open logged at all, 0018's line), and the agent's last flush-datasync start line."""
    log = f"{VM_DIR}/{sid}/ch.log"
    return (
        f"pid=$(ps -eo pid=,args= | awk -v s='/{sid}/' '$2 ~ /cloud-hypervisor/ && index($0, s) {{print $1; exit}}'); "
        f"if [ -n \"$pid\" ] && {SUDO} grep -aqF '{PROBE}' /proc/$pid/exe 2>/dev/null; then echo patched=1; else echo patched=0; fi; "
        f"if [ -n \"$pid\" ] && {SUDO} cat /proc/$pid/environ 2>/dev/null | tr '\\0' '\\n' | grep -qx 'PT_CH_FLUSH_DATASYNC=1'; "
        "then echo env=1; else echo env=0; fi; "
        f"c=$({SUDO} grep -c '{OPENED}' {log} 2>/dev/null); echo opened=${{c:-0}}; "
        f"c=$({SUDO} grep -cF '{PROBE}' {log} 2>/dev/null); echo said=${{c:-0}}; "
        # Whether the agent started after its CH binary was installed (its start-up probe read that binary).
        "a=$(systemctl show -p MainPID --value platinum-host-agent 2>/dev/null); "
        "if [ -n \"$a\" ] && [ \"$a\" != 0 ] && up=$(ps -o etimes= -p \"$a\" | tr -d ' ') && [ -n \"$up\" ] "
        f"&& m=$(stat -c %Y {CH_BIN} 2>/dev/null); then echo agent_after_ch=$(( $(date +%s) - up >= m ? 1 : 0 )); fi; "
        # Only since the agent's own start (its start-up line is the one wanted): a whole boot's agent journal on a
        # long-lived host takes minutes to read (the 2026-12-25 pre-prod gate: TimeoutExpired at 120 s, an ERR).
        "s=-6h; [ -n \"$up\" ] && s=@$(( $(date +%s) - up - 5 )); "
        f"timeout 60 {SUDO} journalctl -u platinum-host-agent --since \"$s\" -o cat --no-pager 2>/dev/null | "
        "grep -oE '\\[host-agent\\] flush-datasync (on|off\\(ch cannot\\))' | tail -1"
    )


def parse_host(out):
    got = {"agent": None}
    for line in str(out).splitlines():
        line = line.strip()
        m = re.fullmatch(r"(patched|env|opened|said|agent_after_ch)=(\d+)", line)
        if m:
            got[m.group(1)] = int(m.group(2))
        m = re.fullmatch(r"\[host-agent\] flush-datasync (.+)", line)
        if m:
            got["agent"] = m.group(1)
    return got


def host_verdict(host):
    """(mode, None) when the VM's flush mode, CH's log and the agent's probe agree, else (mode, what is wrong)."""
    if "patched" not in host or "env" not in host:
        return "unknown", "the host did not say whether the VM's CH carries 0018 and has PT_CH_FLUSH_DATASYNC"
    on = host["patched"] == 1 and host["env"] == 1
    mode = "on" if on else "off"
    if on and host.get("agent") == "off(ch cannot)" and host.get("agent_after_ch") == 1:
        return mode, ("the agent says its CH cannot flush with fdatasync, but the VM's CH carries 0018 and the agent "
                      "started after that binary was installed: the probe is broken")
    if host.get("said", 0) > 0 and not on:
        return mode, "CH logged fdatasync flushes although the host did not ask (or its binary lacks 0018's literal)"
    if host.get("opened", 0) > 0 and on and host.get("said", 0) == 0:
        return mode, "the host asked for fdatasync flushes and CH carries 0018, but ch.log opened the disk without saying so"
    return mode, None


def _host_view(ctx, sid, when):
    """The VM's flush mode, or None without host access."""
    try:
        host = parse_host(g.host_ssh(host_probe(sid), ctx=ctx, sid=sid))
    except Skip:
        return None
    mode, why = host_verdict(host)
    ctx.metric("flush_datasync_mode", mode)
    if why:
        raise Fail(f"{when}: {why}")
    return mode


@check("storage.flush_datasync", "storage", kind="correctness", cost="light")
def flush_datasync(ctx):
    """Flushed overwrites (4 KiB O_DIRECT|O_DSYNC and 64 KiB O_SYNC, one flush per write) read back from the disk as
    written after a flush and after a stop and start: what PT_CH_FLUSH_DATASYNC's fdatasync flushes must keep, and
    what fsync flushes keep; with host access, the VM's mode, CH's log and the agent's probe agree."""
    sid, _ = ctx.create(shape=SHAPE)
    try:
        out, _, _ = ctx.exec(sid, write_probe(), timeout_ms=180000)
        d = parse(out)
        if not isinstance(d.get("us_4k"), int) or not isinstance(d.get("us_64k"), int):
            raise Fail(f"the flushed writes printed no timings: {str(out).strip()[-200:]!r}")
        ctx.metric("odirect_dsync_4k_us_per_op", d["us_4k"])
        ctx.metric("osync_64k_us_per_op", d["us_64k"])
        why = verdict(d, d, "after the flushed writes")
        if why:
            raise Fail(why)
        if _host_view(ctx, sid, "after boot") is None:
            ctx.metric("host_view", "none")
        g.stop(ctx, sid)
        g.start(ctx, sid)
        out, _, _ = ctx.exec(sid, read_probe(), timeout_ms=60000)
        why = verdict(d, parse(out), "after a stop and start")
        if why:
            raise Fail(why)
        _host_view(ctx, sid, "after a stop and start")
    finally:
        with ctx.cleanup_phase():
            ctx.delete(sid)
