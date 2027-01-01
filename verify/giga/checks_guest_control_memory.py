"""Guest control pages remain locked before first exec and after a real stop/start, and the guest answers
while its control programs cannot read its disk.

guest.control_memory_locked_across_resume guards the residency/readiness contract when startup page population is
parallelized. It is not a latency benchmark and does not distinguish the serial
implementation: the unit worker test and paired twin runs cover that change.

guest.control_answers_on_a_stalled_disk is what the lock is for (prod 2026-11-04, main2).
"""
import json
import shlex
import time

import gutil as g
from core import Fail, check


STATUS = r"""for p in /proc/[0-9]*; do
  [ "$(cat "$p/comm" 2>/dev/null)" = invm-agent ] || continue
  echo "AgentPid: ${p##*/}"
  grep -E '^(VmLck|VmRSS):' "$p/status"
  exit 0
done
exit 3"""


def control_status(ctx, sid):
    out, rc, _ = ctx.exec(sid, STATUS, check_rc=False)
    fields = {}
    for line in out.splitlines():
        parts = line.split()
        if len(parts) >= 2 and parts[1].isdigit():
            fields[parts[0].rstrip(":")] = int(parts[1])
    if rc or not all(k in fields for k in ("AgentPid", "VmLck", "VmRSS")):
        raise Fail(f"{sid}: cannot read live control agent residency: {out!r}, rc={rc}")
    if fields["VmLck"] <= 0 or fields["VmRSS"] <= 0:
        raise Fail(f"{sid}: agent served exec without locked resident control pages: {fields}")
    return fields


@check("guest.control_memory_locked_across_resume", "guest", kind="correctness", cost="heavy")
def control_memory_locked_across_resume(ctx):
    """A four-vCPU guest serves with locked control memory and keeps it across resume."""
    sid, _ = ctx.create(shape=(4, 8192, 20))
    before = control_status(ctx, sid)
    ctx.metric("control_locked_before_kib", before["VmLck"])
    ctx.metric("control_rss_before_kib", before["VmRSS"])
    ctx.exec(sid, "head -c 16M /dev/urandom > /dev/shm/control-memory-witness")
    want = ctx.exec(sid, "sha256sum /dev/shm/control-memory-witness")[0].split()[0]
    g.arm_freeze_witness(ctx, sid)
    g.stop(ctx, sid)
    g.hold_stopped()
    g.start(ctx, sid)
    after = control_status(ctx, sid)
    ctx.metric("control_locked_after_kib", after["VmLck"])
    ctx.metric("control_rss_after_kib", after["VmRSS"])
    # The agent serves the exec that reads its own status, so its locked total includes whatever that exec
    # maps at the moment: on the lane (2026-11-10) "before" read 4096 KiB above "after" in 2 of 6 runs
    # (1267684 -> 1263588, RSS equal or higher, same pid), where the other runs read equal. Losing the lock
    # across resume drops VmLck by hundreds of MiB, so a slack of max(16 MiB, 2%) still catches it.
    slack = max(16384, before["VmLck"] // 50)
    if after["AgentPid"] != before["AgentPid"] or after["VmLck"] < before["VmLck"] - slack:
        raise Fail(f"control agent identity or residency changed: {before} -> {after} (slack {slack} KiB)")
    got = ctx.exec(sid, "sha256sum /dev/shm/control-memory-witness")[0].split()[0]
    if got != want:
        raise Fail("control-memory startup change lost guest RAM across stop/start")
    g.verify_froze(ctx, sid, "control-memory stop/start")


# Stops every disk read of pt-control (the agent and the keepalive), then pushes out what of the two programs'
# own files the kernel will let go: MADV_PAGEOUT, which it refuses for a locked mapping. An agent that is not
# locked stops at its next instruction and does not even answer this. The limit lifts itself after LIFT seconds.
STALL = r"""
import ctypes, glob, json, os, subprocess
LIFT = 45
io = "/sys/fs/cgroup/pt-control/io.max"
devs = [open(d + "/dev").read().strip() for d in glob.glob("/sys/block/vd*")]
def limit(v):
    for d in devs:
        with open(io, "w") as f: f.write(f"{d} rbps={v} riops={v}")
subprocess.Popen(["sh", "-c", f"sleep {LIFT}; " + "; ".join(f"echo '{d} rbps=max riops=max' > {io}" for d in devs)],
                 start_new_session=True, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
limit(2)
libc = ctypes.CDLL(None)
class iov(ctypes.Structure): _fields_ = [("base", ctypes.c_void_p), ("len", ctypes.c_size_t)]
got = {}
for pid in sorted(int(p[6:]) for p in glob.glob("/proc/[0-9]*")):
    p = f"/proc/{pid}"
    try: name = open(p + "/comm").read().strip()
    except OSError: continue
    # The oldest of a name: a command the agent is starting has its name for a moment.
    if name not in ("invm-agent", "pt-ka") or name in got: continue
    fd = libc.syscall(434, pid, 0); out = 0; exe = os.readlink(p + "/exe")
    for l in open(p + "/maps"):
        f = l.split()
        if " ".join(f[5:]) != exe or f[1][0] != "r": continue
        a, b = (int(x, 16) for x in f[0].split("-"))
        out += max(0, libc.syscall(440, fd, ctypes.byref(iov(a, b - a)), 1, 21, 0))
    kb = {l.split(":")[0]: int(l.split()[1]) for l in open(p + "/status") if l.startswith(("VmRSS", "RssAnon", "RssFile", "VmLck"))}
    got[name] = {"pid": pid, "pushed_out": out, "disks": len(devs), **kb}
print(json.dumps(got))
"""
# Holds the guest's memory, bytes that do not compress, until about 40 MB are left; ends by itself. In a group of
# its own: pt-work has a ceiling below that (pt-guard.sh memory.high).
HOG = r"""
import os, time
os.makedirs("/sys/fs/cgroup/giga-hog", exist_ok=True)
open("/sys/fs/cgroup/giga-hog/cgroup.procs", "w").write(str(os.getpid()))
def left(): return next(int(l.split()[1]) for l in open("/proc/meminfo") if l.startswith("MemAvailable")) // 1024
held, until = [], time.time() + 15
while left() > 40 and time.time() < until: held.append(os.urandom(min(8, left() - 38) << 20))
open("/dev/shm/hog", "w").write(str(left())); time.sleep(30)
"""
WAKES = "for p in /proc/[0-9]*; do [ \"$(cat $p/comm 2>/dev/null)\" = pt-ka ] && awk '/^voluntary/{print $2}' $p/status; done; true"


PTKA_GUEST = "/usr/local/bin/pt-ka"
PTKA_HOST = "/var/platinum/data/builds/pt-ka"


def ptka_is_current(ctx, sid):
    """Whether the guest runs the pt-ka its host builds templates with now: True, False, or None when either side
    cannot be read (then the check judges pt-ka as before).

    A guest's pt-ka is the one baked into its template when the template was built (template-from-docker.sh), and a
    host roll does not change it. A lane whose default template predates hosts/pt-ka/mlock_linux.go runs a pt-ka that
    never locks its memory: lane gates 183b4aaf4 and ca296af26 (2026-12-22) failed 'pt-ka was not locked' on it,
    which says nothing about the release under test."""
    guest = ctx.exec(sid, f"sha256sum {PTKA_GUEST} 2>/dev/null | cut -c1-64", check_rc=False)[0].strip()
    if len(guest) != 64:
        return None
    try:
        # Root's: the builds directory is not readable by the hosts' ssh user (the lane's ubuntu).
        host = (g.host_ssh(f"sudo -n sha256sum {PTKA_HOST} | cut -c1-64", timeout=60, ctx=ctx, sid=sid) or "").strip()
    except Exception:  # no host access here (Skip), or the read failed: judge pt-ka as before
        return None
    if len(host) != 64:
        return None
    return guest == host


def stalled(ctx, sid, when, fill=False, judge_ptka=True):
    """Stall pt-control's disk (and fill the memory), then ten execs and the keepalive must go on as if nothing was wrong.
    judge_ptka False (the guest's pt-ka is an older template build than its host's): pt-ka's pages and pings are
    recorded, not judged."""
    try:
        said, rc, _ = ctx.exec(sid, f"python3 -c {shlex.quote(STALL)} 2>&1", timeout_ms=15000, check_rc=False)
        if rc and rc > 0:
            raise RuntimeError(f"{when}: the disk could not be stalled: exit {rc}: {said[-300:]}")
        got = json.loads(said)
        if fill:
            ctx.exec(sid, f"setsid python3 -c {shlex.quote(HOG)} </dev/null >/dev/null 2>&1 &")
            ctx.metric(f"{when}_left_mib", int(ctx.exec(sid, "for i in $(seq 1 20); do [ -s /dev/shm/hog ] && break; sleep 1; done; cat /dev/shm/hog",
                                                        timeout_ms=30000)[0]))
        slowest, wakes = 0, []
        for _ in range(10):
            out, _, ms = ctx.exec(sid, WAKES, timeout_ms=10000)
            wakes.append(int(out.split()[0]) if out.split() else 0)
            slowest = max(slowest, ms)
            time.sleep(0.3)
    except (Fail, OSError, ValueError) as e:
        raise Fail(f"{when}: the guest stopped answering once its agent could not read the disk: {e}")
    if "invm-agent" not in got or not got["invm-agent"]["disks"]:
        raise Fail(f"{when}: nothing was stalled: {got}")
    for name, r in got.items():
        if r["pushed_out"] and name == "pt-ka" and not judge_ptka:
            ctx.note(f"{when}: pt-ka (an older template build than its host's) not locked, {r['pushed_out']} bytes "
                     "pushed out: not judged")
            ctx.metric(f"{when}_pt_ka_template_pushed_out_bytes", r["pushed_out"])
            continue
        if r["pushed_out"]:
            raise Fail(f"{when}: {name} was not locked, {r['pushed_out']} bytes of it were pushed out")
        for k in ("VmRSS", "RssAnon", "RssFile"):
            ctx.metric(f"{when}_{name.replace('-', '_')}_{k.lower()}_kib", r[k])
    ctx.metric(f"{when}_slowest_exec_ms", slowest)
    if "pt-ka" in got and wakes[-1] <= wakes[0]:
        if not judge_ptka:
            ctx.note(f"{when}: the keepalive of an older template pt-ka paused under the stall: {wakes}: not judged")
        else:
            raise Fail(f"{when}: the network keepalive stopped: {wakes}")
    if g.state_of(ctx, sid) != "running":
        raise Fail(f"{when}: the sandbox is {g.state_of(ctx, sid)}")
    return got["invm-agent"]["pid"]


@check("guest.control_answers_on_a_stalled_disk", "guest", kind="correctness", cost="heavy")
def control_answers_on_a_stalled_disk(ctx):
    """With no disk reads left to its agent a guest answers exec and keeps its network alive: idle, with its memory
    nearly full, and right after a stop and start."""
    sid, _ = ctx.create(shape=(1, 512, 10))
    g.need(ctx, sid, "python3")
    ctx.exec(sid, "for i in $(seq 1 60); do [ -e /sys/fs/cgroup/pt-control/io.max ] && [ -s /run/pt/guard.pid ] && exit 0; sleep 1; done; exit 1",
             timeout_ms=70000)
    current = ptka_is_current(ctx, sid)
    ctx.metric("pt_ka_is_hosts_build", "unread" if current is None else int(current))
    judge = current is not False
    pid = stalled(ctx, sid, "idle", judge_ptka=judge)
    time.sleep(45)  # until the limit has lifted
    after = stalled(ctx, sid, "full", fill=True, judge_ptka=judge)
    time.sleep(45)
    g.stop(ctx, sid)
    g.hold_stopped()
    g.start(ctx, sid)
    last = stalled(ctx, sid, "resumed", judge_ptka=judge)
    if not pid == after == last:
        raise Fail(f"the agent was started again: pid {pid}, {after}, {last}")
