"""Start kinds: every way a user waits for a sandbox, timed to the FIRST COMMAND.

TTFC (time to first command) runs from the call that starts the operation
(create, start, fork, clone) until an exec in the new or resumed guest returns.
That is what a user's code waits for. A host's "resumed in 300 ms" means little
when the first exec comes 2 s later.

Every sample also checks what came back. A resume must return the SAME machine
(the RAM bytes written before the stop and a process started before the stop).
The guest clock must lie within 2.5 s of its request interval, not its midpoint.
Incomplete or slow probes fail separately from proven state loss; a create must run a command.

Samples per kind come from the target's meta.samples (default 6 where the
target allows heavy checks, else 1-2). Resumes reuse one sandbox for all their
cycles, so prod-light costs at most 4 sandboxes.

Where the target gives host access (meta.host_ssh = {"host": "user@ip",
"key": "/path"}), each sample also carries the host-agent's own phase timings
for that sandbox ([resume-timing] v2 events, [perf] create lines), so a TTFC
regression can be attributed to a phase.
"""
from __future__ import annotations

import concurrent.futures as cf
import json
import math
import re
import statistics
import subprocess
import threading
import time

from core import Fail, Skip, StateLoss, StateProbeIncomplete, StateProbeSlow, check, clock
import gutil as g

VMS = "/var/platinum/data/vms"
TEMPLATES = "/var/platinum/data/templates"


# ---------------------------------------------------------------- helpers

def fit(ctx, shape):
    """A shape the target's template accepts: templates carry a minimum (the bench's
    kortix-twin needs 4 vCPU / 8 GB), so 'small' means the smallest the template allows.
    meta.min_shape = [cpu, ram_mb, disk_gb]."""
    lo = ctx.t.meta.get("min_shape")
    if not lo:
        return shape
    return tuple(max(a, b) for a, b in zip(shape, lo))


def samples(ctx, light_default=2):
    n = ctx.t.meta.get("samples")
    if n:
        return int(n)
    return 6 if "heavy" in ctx.t.allow else light_default


def host(ctx, cmd, timeout=60):
    """Run a command on the target's host (bench twin only). '' when there is no host access."""
    hs = ctx.t.meta.get("host_ssh")
    if not isinstance(hs, dict) or not hs.get("host"):
        return ""
    r = subprocess.run(["ssh", "-i", hs.get("key", ""), "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", hs["host"], cmd],
                       capture_output=True, text=True, timeout=timeout)
    return r.stdout


def has_host(ctx):
    hs = ctx.t.meta.get("host_ssh")
    return isinstance(hs, dict) and bool(hs.get("host"))


def host_now(ctx):
    return host(ctx, "date '+%Y-%m-%d %H:%M:%S'").strip()


PERF_TOTAL = re.compile(r"\[perf\] (sbx_\w+) waitGuestReady=(\d+)ms total=(\d+)ms \(attempt 1/")
PERF_PHASE = re.compile(r"\[perf\] (sbx_\w+) (materialize|cloneRootfs|setupTAP|startVM)=(\d+)ms")


def host_phases(ctx, sid, since, op):
    """The host's own phases for one sandbox since `since`: a create's [perf] lines, or a
    resume's [resume-timing] v2 events (fetch + resume)."""
    if not has_host(ctx) or not since:
        return {}
    cmd = f"sudo -n journalctl -u platinum-host-agent --since '{since}' --no-pager -o cat | grep -F '{sid}'"
    if ctx.t.meta.get("hosts_ssh"):   # the load lane: the box can be on either host
        import loadkit
        out = loadkit.host_run_all(ctx, cmd, timeout=90)
    else:
        out = host(ctx, cmd, timeout=90)
    ph = {}
    if op == "create":
        for line in out.splitlines():
            m = PERF_PHASE.search(line)
            if m:
                ph.setdefault(m.group(2), int(m.group(3)))
            m = PERF_TOTAL.search(line)
            if m:
                ph.setdefault("waitGuestReady", int(m.group(2)))
                ph.setdefault("host_total", int(m.group(3)))
        return ph
    for line in out.splitlines():
        if "[resume-timing]" not in line:
            continue
        try:
            d = json.loads(line[line.index("{"):])
        except ValueError:
            continue
        pre = "fetch_" if d.get("operation") == "stop_snapshot_fetch" else "resume_"
        ph[pre + "total"] = d.get("total_ms")
        ph[pre + "mode"] = d.get("mode")
        for k, v in (d.get("phase_ms") or {}).items():
            ph[pre + k] = v
        tiers = [t for t in ((d.get("tiers") or {}).get(part) or {} for part in ("memory", "rootfs"))]
        decoded = sum((t.get("decode") or {}).get("samples", 0) for t in tiers)
        if decoded:
            ph["fetch_decoded_chunks"] = decoded
            ph["fetch_decode_ms"] = round(sum((t.get("decode") or {}).get("worker_ms", 0) for t in tiers) / decoded, 1)
    return ph


def record_host(ctx, kind, phases_list):
    """Median of each host phase across a kind's samples."""
    keys = {k for p in phases_list for k, v in p.items() if isinstance(v, (int, float))}
    if keys:
        ctx.metric(f"{kind}_host_p50", {k: statistics.median([p[k] for p in phases_list if isinstance(p.get(k), (int, float))])
                                        for k in sorted(keys)})
    modes = sorted({str(p.get("resume_mode")) for p in phases_list if p.get("resume_mode")})
    if modes:
        ctx.metric(f"{kind}_resume_modes", modes)


def first_exec(ctx, sid):
    out, _, _ = ctx.exec(sid, "echo ttfc")
    if out.strip() != "ttfc":
        raise Fail(f"{sid}: first exec returned {out.strip()!r}")


def timed_create(ctx, kind, shape=None, template=None):
    since = host_now(ctx) if has_host(ctx) else None
    t0 = clock()
    sid, create_ms = ctx.create(template=template, shape=shape)
    first_exec(ctx, sid)
    ttfc = (clock() - t0) * 1000
    ctx.time(f"{kind}_ttfc", ttfc)
    ctx.time(f"{kind}_api", create_ms)
    return sid, host_phases(ctx, sid, since, "create")


def arm_state(ctx, sid, mb=128):
    """Give the guest state a cold boot cannot fake: random bytes in RAM (tmpfs) and a
    running process. Returns (sha, pid)."""
    ctx.exec(sid, f"head -c {mb}M /dev/urandom > /dev/shm/giga && sync")
    # A previous probe's PID file is not readiness for its replacement process.
    ctx.exec(sid, "set -e; rm -f /run/giga.pid; setsid sh -c 'echo $$ > /run/giga.pid; exec sleep 1000000' </dev/null >/dev/null 2>&1 & i=0; while [ ! -s /run/giga.pid ] && [ $i -lt 100 ]; do sleep 0.05; i=$((i+1)); done")
    pid = ctx.exec(sid, "cat /run/giga.pid")[0].strip()
    sha = ctx.exec(sid, "sha256sum /dev/shm/giga | cut -c1-64")[0].strip()
    if not pid.isdigit() or len(sha) != 64:
        raise Fail(f"{sid}: could not set up the state probe (pid {pid!r})")
    return sha, pid


def _state_exec(ctx, sid, cmd, what):
    """A failed command/HTTP response is unavailable evidence, never missing state."""
    try:
        out, rc, _ = ctx.exec(sid, cmd, check_rc=True)
    except Fail as e:
        raise StateProbeIncomplete(f"{what}: state probe incomplete: {e}") from e
    if rc != 0:
        raise StateProbeIncomplete(f"{what}: state probe exit {rc}: {cmd!r}; stdout={out[:120]!r}")
    return out.strip()


def verify_same_machine(ctx, sid, sha, pid, what):
    """Verify RAM/process/clock with explicit loss, incomplete and latency failures.

    A guest timestamp is sampled somewhere in its request interval, not necessarily
    at the midpoint. Only distance outside that interval can prove clock skew.
    """
    if not re.fullmatch(r"[0-9a-f]{64}", sha or "") or not str(pid).isdigit():
        raise StateProbeIncomplete(f"{what}: invalid RAM/process oracle")
    got = _state_exec(ctx, sid, "if [ -r /dev/shm/giga ]; then sha256sum /dev/shm/giga; "
                      "elif [ ! -e /dev/shm/giga ]; then echo missing; else exit 2; fi", what)
    if got == "missing":
        raise StateLoss(f"{what}: RAM changed: /dev/shm/giga missing")
    match = re.fullmatch(r"([0-9a-f]{64})\s+/dev/shm/giga", got)
    if not match:
        raise StateProbeIncomplete(f"{what}: invalid RAM checksum response {got[:120]!r}")
    if match[1] != sha:
        raise StateLoss(f"{what}: RAM changed (a cold boot or corruption): /dev/shm/giga differs")
    process = _state_exec(ctx, sid, f"if [ ! -d /proc/{pid} ]; then echo gone; "
                          f"elif kill -0 {pid}; then record=$(cat /proc/{pid}/stat) || exit 2; "
                          "state=${record##*) }; state=${state%% *}; "
                          "case \"$state\" in Z|X|x) echo dead;; "
                          "R|S|D|T|t|W|K|P|I) echo alive;; *) exit 2;; esac; else exit 2; fi", what)
    if process in ("gone", "dead"):
        raise StateLoss(f"{what}: the process started before the stop (pid {pid}) is {process}")
    if process != "alive":
        raise StateProbeIncomplete(f"{what}: invalid process response {process[:120]!r}")
    t1, m1 = time.time(), time.monotonic()
    sample = _state_exec(ctx, sid, "date +%s.%N", what)
    t2, m2 = time.time(), time.monotonic()
    try:
        guest = float(sample)
    except ValueError as e:
        raise StateProbeIncomplete(f"{what}: invalid guest clock response {sample[:120]!r}") from e
    if not math.isfinite(guest) or abs((t2 - t1) - (m2 - m1)) > 0.5:
        raise StateProbeIncomplete(f"{what}: nonfinite guest clock or observer wall clock changed during probe")
    skew = abs(guest - (t1 + t2) / 2)
    outside = max(t1 - guest, guest - t2, 0)
    if outside > 2.5:
        raise StateLoss(f"{what}: guest clock outside request interval by {outside:.2f}s "
                        f"(exec round trip {t2 - t1:.2f}s)")
    if t2 - t1 > 5:
        raise StateProbeSlow(f"{what}: clock probe exec took {t2 - t1:.1f}s; guest timestamp is within "
                             "the request interval tolerance, so this does not prove clock state loss")
    return skew


def stop(ctx, sid):
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/stop?wait_for_state=stopped", {}, timeout=180)
    if code not in (200, 202):
        raise Fail(f"stop {sid} -> HTTP {code}: {str(b)[:160]}")
    ctx.wait_state(sid, {"stopped"}, timeout=180, step=0.5)


def timed_start(ctx, sid):
    """POST /start (wait_for_state=running), then the first exec. Returns TTFC ms."""
    t0 = clock()
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/start?wait_for_state=running", {}, timeout=300)
    if code not in (200, 202):
        raise Fail(f"start {sid} -> HTTP {code}: {str(b)[:200]}")
    if code == 202:
        ctx.wait_state(sid, {"running"}, timeout=300, step=0.1)
    first_exec(ctx, sid)
    return (clock() - t0) * 1000


def resume_cycles(ctx, kind, n, wait_s=0.0, evict=False, mb=128, shape=None, before_stop=None, after_stop=None,
                  sid=None, before_start=None):
    """n stop/start cycles on ONE sandbox, each verified as the same machine. before_stop(sid, i)
    runs just before each stop; after_stop(sid, i, since) just after it; before_start(sid, i) just
    before the start. sid: a sandbox the caller already made (else one is created here)."""
    if sid is None:
        sid, _ = ctx.create(shape=fit(ctx, shape or ctx.t.shape))
    sha, pid = arm_state(ctx, sid, mb)
    g.arm_freeze_witness(ctx, sid)
    phases, skews, frozen = [], [], []
    for i in range(n):
        since = host_now(ctx) if has_host(ctx) else None
        if before_stop:
            before_stop(sid, i)
        mark = g.freeze_mark(ctx, sid)
        stop(ctx, sid)
        if after_stop:
            after_stop(sid, i, since)
        if evict and not evict_local_stopsnap(ctx, sid, since):
            ctx.note(f"{kind} cycle {i}: snapshot publication not confirmed; cycle skipped (harness, not a resume result)")
            ctx.req("POST", f"/v1/sandboxes/{sid}/start?wait_for_state=running", {}, timeout=300)
            ctx.wait_state(sid, {"running"}, timeout=300)
            continue
        if wait_s:
            time.sleep(wait_s)
        if before_start:
            before_start(sid, i)
        ttfc = timed_start(ctx, sid)
        skews.append(verify_same_machine(ctx, sid, sha, pid, f"{kind} cycle {i}"))
        # A stop that never stopped keeps RAM, process and clock, so the checks above pass it
        # as a fast resume. Two witnesses that cannot be fooled that way: the guest wrote no
        # stamps while 'stopped' (counted, not clock-read), and the host logged a resume.
        fz = g.freeze_since(ctx, sid, mark)
        frozen.append(fz["frozen_s"])
        if wait_s >= 1.0 and fz["frozen_s"] < 0.5 * wait_s:
            raise Fail(f"{kind} cycle {i}: the guest never froze: {fz['lines']} stamps written across a "
                       f"{wait_s:.0f}s 'stop' ({fz['frozen_s']:.2f}s unaccounted), so this was no resume")
        ph = host_phases(ctx, sid, since, "resume")
        if has_host(ctx) and since and not (ph.get("resume_total") or ph.get("fetch_total")):
            raise Fail(f"{kind} cycle {i}: the host logged no [resume-timing] for this start, so it was not a "
                       "stop-snapshot resume (a stop that never stopped, or a cold boot)")
        ctx.time(f"{kind}_ttfc", ttfc)
        phases.append(ph)
    if not ctx.timings.get(f"{kind}_ttfc"):
        raise Skip(f"{kind}: no cycle could be measured")
    if skews:
        ctx.metric(f"{kind}_clock_skew_max_s", round(max(skews), 3))
    if frozen:
        ctx.metric(f"{kind}_frozen_min_s", round(min(frozen), 3))
    record_host(ctx, kind, phases)


def evict_local_stopsnap(ctx, sid, since, timeout=300):
    """Evict only after a nonempty upload and fresh CP refs acknowledgement.

    The upload completion line alone cannot authorize removal of the local copy.
    """
    run = host
    if ctx.t.meta.get("hosts_ssh"):   # the load lane: the box can be on either host
        import loadkit
        run = loadkit.host_run_all
    end = time.time() + timeout
    while time.time() < end:
        out = run(ctx, f"sudo -n journalctl -u platinum-host-agent --since '{since}' --no-pager -o cat | "
                       f"grep -E 'sandbox {sid} (snap → S3 elapsed=|snap→S3 failed|snap→S3 partial)' | tail -1")
        if ("snap → S3 elapsed=" in out and " mem=0B" not in out):
            import loadmix
            if loadmix.refs_acked(ctx, [sid]) != "ok":   # uploaded, but the CP never got the refs
                return False
            run(ctx, f"sudo -n rm -rf {VMS}/{sid}/stop-snap /var/platinum/data/snap-upload/{sid}")
            time.sleep(1.0)
            return True
        if "snap→S3 failed" in out:
            return False
        time.sleep(2)
    return False


# ---------------------------------------------------------------- creates

@check("startkind.create.hot_template", "startkind", kind="perf", cost="light")
def create_hot(ctx):
    """Create from a template already warm on the host (the common prod create)."""
    wsid, _ = timed_create(ctx, "warmup")  # make sure the template is hot; not recorded as a sample
    ctx.delete(wsid)
    ctx.timings.pop("warmup_ttfc", None)
    ctx.timings.pop("warmup_api", None)
    phases = []
    for _ in range(samples(ctx, light_default=1)):
        sid, ph = timed_create(ctx, "create_hot")
        phases.append(ph)
        ctx.delete(sid)
    record_host(ctx, "create_hot", phases)


@check("startkind.create.shape_small", "startkind", kind="perf", cost="light")
def create_small(ctx):
    """1 vCPU / 1 GB: the smallest box a user can ask for."""
    phases = []
    for _ in range(samples(ctx, light_default=1)):
        sid, ph = timed_create(ctx, "create_small", shape=fit(ctx, (1, 1024, 10)))
        phases.append(ph)
        ctx.delete(sid)
    record_host(ctx, "create_small", phases)


@check("startkind.create.shape_large", "startkind", kind="perf", cost="heavy")
def create_large(ctx):
    """4 vCPU / 8 GB: a large agent box."""
    phases = []
    for _ in range(samples(ctx)):
        sid, ph = timed_create(ctx, "create_large", shape=fit(ctx, (4, 8192, 20)) if not ctx.t.meta.get("min_shape") else fit(ctx, (8, 16384, 20)))
        phases.append(ph)
        ctx.delete(sid)
    record_host(ctx, "create_large", phases)


@check("startkind.create.cold_template", "startkind", kind="perf", cost="destructive")
def create_cold(ctx):
    """The first create after the host lost its prepared template: materialize from CAS
    (local chunks, L2, S3) plus the one-time template jobs. Twin only: it deletes the
    host's prepared template file, the way rate.py's fresh_template does."""
    if not has_host(ctx):
        raise Skip("needs host access to invalidate the template")
    tpl = ctx.t.template
    tfile = f"{TEMPLATES}/{tpl}/rootfs.ext4"
    phases = []
    for _ in range(max(1, samples(ctx) // 2)):
        host(ctx, f"sudo -n sh -c 'rm -f {tfile} {tfile}.manifest-etag {tfile}.manifest-sha256 {tfile}.prepared.tmp "
                  f"{tfile}.grown-* {tfile}.compact*'")
        sid, ph = timed_create(ctx, "create_cold")
        phases.append(ph)
        ctx.delete(sid)
        time.sleep(25)  # let the one-time template jobs (compaction, journal) settle before the next sample
    record_host(ctx, "create_cold", phases)


# ---------------------------------------------------------------- resumes

@check("startkind.resume.local_fresh", "startkind", kind="perf", cost="light")
def resume_local_fresh(ctx):
    """stop, then start within seconds: the stop snapshot is local and fresh."""
    resume_cycles(ctx, "resume_fresh", samples(ctx), wait_s=1.0)


@check("startkind.resume.local_aged_2min", "startkind", kind="perf", cost="light")
def resume_local_aged_2(ctx):
    """stop, wait 2 min, start: the image may have left the host's page cache."""
    resume_cycles(ctx, "resume_aged2m", 1 if "heavy" not in ctx.t.allow else 2, wait_s=120)


@check("startkind.resume.local_aged_10min", "startkind", kind="perf", cost="heavy")
def resume_local_aged_10(ctx):
    """stop, wait 10 min, start: inside prod's 15-min local keep, mostly out of cache."""
    resume_cycles(ctx, "resume_aged10m", 2, wait_s=600)


class host_load:
    """Saturate every target host's CPU (one spinner per core) and keep its data disk busy
    with direct writes, for at most `seconds`. Runs as a transient systemd unit so a crashed
    run cannot leave it behind; leaving the block stops it and removes the scratch file."""

    def __init__(self, ctx, seconds=600):
        self.ctx, self.seconds = ctx, int(seconds)
        self.unit = f"giga-hostload-{int(time.time())}"

    def __enter__(self):
        # Four direct-write streams: prod's slow stops came on a data disk shared by dozens of
        # busy guests, not on an otherwise idle one.
        f = "/var/platinum/data/giga-hostload"
        body = (f"for i in $(seq $(nproc)); do (while :; do :; done) & done; "
                f"for j in 1 2 3 4; do (while :; do dd if=/dev/zero of={f}.$j bs=4M count=1024 oflag=direct "
                f"conv=notrunc status=none; done) & done; wait")
        all_hosts(self.ctx, f"sudo -n systemd-run --quiet --collect --unit {self.unit} -p RuntimeMaxSec={self.seconds} "
                            f"/bin/sh -c '{body}'")
        time.sleep(20)
        cpu = [float(v) for v in all_hosts(self.ctx, "vmstat 1 2 | tail -1 | awk '{print 100-$15}'").split()
               if v.replace(".", "", 1).isdigit()]
        if cpu:
            self.ctx.metric("host_cpu_busy_pct_min", round(min(cpu), 1))
        return self

    def __exit__(self, *exc):
        all_hosts(self.ctx, f"sudo -n systemctl stop {self.unit} 2>/dev/null; sudo -n rm -f /var/platinum/data/giga-hostload.*")
        return False


def all_hosts(ctx, cmd, timeout=90):
    """cmd on every sandbox host of the target (the lane has 2), stdout concatenated."""
    if ctx.t.meta.get("hosts_ssh"):
        import loadkit
        return loadkit.host_run_all(ctx, cmd, timeout=timeout)
    return host(ctx, cmd, timeout=timeout)


@check("startkind.resume.local_under_host_load", "startkind", kind="correctness", cost="heavy", serial=True)
def resume_local_under_host_load(ctx):
    """stop/start while the host's CPU is saturated and its disk is busy, with the guest
    holding ~1.5 GB of dirty page cache at the stop: the box must come back as the SAME
    machine (RAM, process, clock), not as a disk-only cold boot.

    The stop freezes the guest filesystem before the snapshot, and FIFREEZE must flush every
    dirty page first. The freeze RPC is bounded at 10 s, so a guest that was merely slow to
    flush was classed as wedged and the stop went disk-only, discarding its RAM: 227 prod
    stops in the 7 days to 2026-10-17 (up to 33 per host on the 2026-10-13 disk-I/O day, at
    about twice the host's median iowait).
    The host pre-flushes now (#1669); this check fails on any agent that does not."""
    if not has_host(ctx):
        raise Skip("needs host access to load the host's CPU and disk")
    dirty = {}

    def make_dirty(sid, i):
        # Raise the guest's dirty limits so the data stays in page cache until the stop, as
        # it does in a busy prod box between writeback intervals.
        out = ctx.exec(sid, "sysctl -qw vm.dirty_ratio=80 vm.dirty_background_ratio=60 vm.dirty_expire_centisecs=360000; "
                            "dd if=/dev/urandom of=/root/giga-dirty bs=1M count=1536 status=none; "
                            "awk '/^(Dirty|Writeback):/{s+=$2} END{print int(s/1024)}' /proc/meminfo",
                       timeout_ms=300000)[0].strip()
        dirty[i] = int(out) if out.isdigit() else -1

    def no_disk_only(sid, i, since):
        line = all_hosts(ctx, f"sudo -n journalctl -u platinum-host-agent --since '{since}' --no-pager -o cat | "
                         f"grep -E 'sandbox {sid}.*(stopping disk-only|stop pre-flush)' | tail -2")
        if "stopping disk-only" in line:
            raise Fail(f"resume_under_load cycle {i}: the stop discarded the RAM with {dirty.get(i)} MiB dirty: "
                       f"{line.strip()[-300:]}")

    # The box exists BEFORE the load, and the load ends after each stop, before its start: the
    # behaviour under test is the stop (the guest's dirty pages flushed through FIFREEZE on a
    # saturated host). With the load already on, placement refuses the create (503 cpu_saturated)
    # and the CP refuses the start on the source host ("host saturated", the known CPU-guard
    # behaviour that load.noisy_neighbour covers): every run on the lane and the bench, 2026-10-17
    # and -18, ended at that create and never measured a stop.
    sid, _ = ctx.create(shape=fit(ctx, (2, 8192, 20)))
    load = {"cm": None}

    def load_on(sid, i):
        load["cm"] = host_load(ctx, seconds=900).__enter__()
        make_dirty(sid, i)

    def load_off(sid, i):
        if load["cm"]:
            load["cm"].__exit__(None, None, None)
            load["cm"] = None

    try:
        resume_cycles(ctx, "resume_under_load", max(1, min(2, samples(ctx) // 2)), wait_s=1.0,
                      sid=sid, before_stop=load_on, after_stop=no_disk_only, before_start=load_off)
    finally:
        load_off(sid, -1)
    if dirty:
        ctx.metric("resume_under_load_dirty_mib_min", min(dirty.values()))


@check("startkind.resume.remote", "startkind", kind="perf", cost="destructive")
def resume_remote(ctx):
    """stop, wait for the snapshot to publish, evict the local stop-snap (prod's evictor,
    15 min after the push), start: the snapshot is assembled through CAS. This is ~88%
    of prod resumes at the 15-min keep (exam-v5)."""
    if not has_host(ctx):
        raise Skip("needs host access to evict the local stop snapshot")
    resume_cycles(ctx, "resume_remote", samples(ctx), evict=True, mb=512, shape=fit(ctx, (2, 4096, 20)))


# A chunk fetched on its own decodes and verifies in about 3 ms on a lane host (1.3 ms zstd plus
# two sha256 passes). Above this the fetches are queueing, and a queue here holds a fetch slot.
DECODE_QUEUE_MS = 10
CHUNK_CACHE = "/var/platinum/data/cas-chunks"


@check("startkind.resume.remote_decode", "startkind", cost="destructive")
def resume_remote_decode(ctx):
    """A resume assembled through CAS decompresses its fetched chunks in parallel. With one
    decoder for the host every chunk queued for it holding a fetch slot: prod averaged 45 ms a
    chunk on 2026-11-07, and restores ran at half the rate S3 could serve (#3048)."""
    if not has_host(ctx):
        raise Skip("needs host access to evict the local stop snapshot")
    first = {}

    def fill(sid, i):
        # Compressible, like a real guest: random bytes store raw and cost the decoder nothing.
        ctx.exec(sid, "tar cf - /usr 2>/dev/null | head -c 1024M > /dev/shm/giga-text; true", timeout_ms=180000)

    def mark(sid, i, since):
        first.setdefault("since", since)

    def cold(sid, i):
        # The stop published these chunks through the local cache, so without this the start
        # clones them and fetches nothing. Only chunks newer than this check's first stop go.
        import loadkit
        run = loadkit.host_run_all if ctx.t.meta.get("hosts_ssh") else host
        run(ctx, f"sudo -n find {CHUNK_CACHE} -type f -newermt '{first['since']}' -delete")

    resume_cycles(ctx, "resume_decode", 2, evict=True, mb=128, shape=fit(ctx, (2, 4096, 20)),
                  before_stop=fill, after_stop=mark, before_start=cold)
    p50 = ctx.metrics.get("resume_decode_host_p50") or {}
    chunks, decode = p50.get("fetch_decoded_chunks"), p50.get("fetch_decode_ms")
    if not chunks or chunks < 200:
        raise Skip(f"{chunks} chunks decoded: the restore did not fetch, {str(p50)[:200]}")
    if decode > DECODE_QUEUE_MS:
        raise Fail(f"{decode} ms per decoded chunk over {chunks} chunks (over {DECODE_QUEUE_MS} ms): "
                   "fetches are queueing for a decoder")


@check("startkind.resume.disk_only", "startkind", kind="perf", cost="heavy")
def resume_disk_only(ctx):
    """A stopped box whose memory cannot come back (resize of a stopped sandbox, the
    documented cold-boot path): TTFC of a cold boot that keeps the disk. The disk file
    must survive; RAM is expected to be gone."""
    phases = []
    for i in range(max(1, samples(ctx) // 2)):
        sid, _ = ctx.create(shape=fit(ctx, (1, 1024, 10)))
        ctx.exec(sid, "echo giga-disk > /root/giga-disk && sync")
        since = host_now(ctx) if has_host(ctx) else None
        stop(ctx, sid)
        c0, r0, d0 = fit(ctx, (1, 1024, 10))
        # TTFC runs from the resize call: resizing a stopped box cold-boots it right
        # away (it comes back running), so a /start afterwards finds it up already and
        # would time only a no-op (an 18 ms "cold boot" on the 2026-10-16 bench run).
        t0 = clock()
        code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/resize", {"cpu": c0, "ram_mb": r0 * 2, "disk_gb": d0}, timeout=300)
        if code not in (200, 202):
            raise Skip(f"resize of a stopped sandbox -> HTTP {code}: {str(b)[:160]}")
        st = ctx.wait_state(sid, {"stopped", "running"}, timeout=300, step=0.1)
        if st == "stopped":
            code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/start?wait_for_state=running", {}, timeout=300)
            if code not in (200, 202):
                raise Fail(f"start after resize -> HTTP {code}: {str(b)[:160]}")
            ctx.wait_state(sid, {"running"}, timeout=300, step=0.1)
        first_exec(ctx, sid)
        ttfc = (clock() - t0) * 1000
        ctx.metric("disk_only_came_back", st)
        if ctx.exec(sid, "cat /root/giga-disk", check_rc=False)[0].strip() != "giga-disk":
            raise Fail(f"disk_only cycle {i}: a file written before the stop is gone")
        ctx.time("resume_disk_only_ttfc", ttfc)
        phases.append(host_phases(ctx, sid, since, "resume"))
        ctx.delete(sid)
    record_host(ctx, "resume_disk_only", phases)


@check("startkind.unarchive", "startkind", kind="perf", cost="heavy")
def unarchive(ctx):
    """archive a stopped box (disk to cold storage, local freed), then start: the restore
    from cold storage. The docs promise archive keeps memory and processes."""
    sid, _ = ctx.create(shape=fit(ctx, (1, 1024, 10)))
    sha, pid = arm_state(ctx, sid, 64)
    stop(ctx, sid)
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{sid}/archive", {}, timeout=120)
    if code not in (200, 202):
        raise Skip(f"archive -> HTTP {code}: {str(b)[:160]}")
    ctx.wait_state(sid, {"archived"}, timeout=900, step=2)
    since = host_now(ctx) if has_host(ctx) else None
    ttfc = timed_start(ctx, sid)
    verify_same_machine(ctx, sid, sha, pid, "unarchive")
    ctx.time("unarchive_ttfc", ttfc)
    record_host(ctx, "unarchive", [host_phases(ctx, sid, since, "resume")])


# ---------------------------------------------------------------- new sandboxes from an old one

def new_sandbox_id(b):
    if isinstance(b, dict):
        for k in ("id", "sandbox_id"):
            if str(b.get(k, "")).startswith("sbx_"):
                return b[k]
        for k in ("sandbox", "clone", "fork"):
            if isinstance(b.get(k), dict) and str(b[k].get("id", "")).startswith("sbx_"):
                return b[k]["id"]
    return None


@check("startkind.fork", "startkind", kind="perf", cost="heavy")
def fork(ctx):
    """fork a running sandbox: snapshot + clone in one call, the new box cold-boots
    from the parent's disk. The parent keeps running; the child sees the parent's files."""
    parent, _ = ctx.create(shape=fit(ctx, (1, 1024, 10)))
    ctx.exec(parent, "echo giga-parent > /root/giga-fork && sync")
    for i in range(max(1, samples(ctx) // 2)):
        t0 = clock()
        code, b, _ = ctx.req("POST", f"/v1/sandboxes/{parent}/fork", {}, timeout=300)
        child = new_sandbox_id(b)
        if code not in (200, 201, 202) or not child:
            raise Fail(f"fork -> HTTP {code}: {str(b)[:200]}")
        ctx.sandboxes.append(child)
        ctx.created += 1
        ctx.wait_state(child, {"running"}, timeout=300, step=0.2)
        first_exec(ctx, child)
        ctx.time("fork_ttfc", (clock() - t0) * 1000)
        if ctx.exec(child, "cat /root/giga-fork", check_rc=False)[0].strip() != "giga-parent":
            raise Fail(f"fork {i}: the child does not see the parent's file")
        if ctx.exec(parent, "echo alive")[0].strip() != "alive":
            raise Fail(f"fork {i}: the parent stopped answering")
        ctx.delete(child)


@check("startkind.snapshot_clone", "startkind", kind="perf", cost="heavy")
def snapshot_clone(ctx):
    """snapshot a running sandbox, then clone a new sandbox from that snapshot: the
    new box boots the snapshot's disk."""
    src, _ = ctx.create(shape=fit(ctx, (1, 1024, 10)))
    ctx.exec(src, "echo giga-snap > /root/giga-snap && sync")
    t0 = clock()
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{src}/snapshot", {}, timeout=300)
    snap = (b or {}).get("id") if isinstance(b, dict) else None
    if code not in (200, 201, 202) or not str(snap or "").startswith("snap"):
        raise Fail(f"snapshot -> HTTP {code}: {str(b)[:200]}")
    ctx.time("snapshot_api", (clock() - t0) * 1000)
    ctx.exec(src, "echo after > /root/giga-snap")  # the clone must see the snapshot, not this
    t1 = clock()
    code, b, _ = ctx.req("POST", f"/v1/sandboxes/{src}/clone", {"snapshot_id": snap}, timeout=300)
    clone = new_sandbox_id(b)
    if code not in (200, 201, 202) or not clone:
        raise Fail(f"clone -> HTTP {code}: {str(b)[:200]}")
    ctx.sandboxes.append(clone)
    ctx.created += 1
    ctx.wait_state(clone, {"running"}, timeout=300, step=0.2)
    first_exec(ctx, clone)
    ctx.time("clone_ttfc", (clock() - t1) * 1000)
    got = ctx.exec(clone, "cat /root/giga-snap", check_rc=False)[0].strip()
    if got != "giga-snap":
        raise Fail(f"clone sees {got!r} in a file the snapshot held as 'giga-snap'")


# ---------------------------------------------------------------- under load

@check("startkind.create.burst4", "startkind", kind="perf", cost="heavy")
def burst4(ctx):
    """4 creates at the same instant (13% of prod creates overlap another on the host)."""
    rounds = max(1, samples(ctx) // 2)
    for _ in range(rounds):
        with cf.ThreadPoolExecutor(4) as ex:
            res = list(ex.map(lambda _i: _burst_one(ctx), range(4)))
        for sid, ms in res:
            ctx.time("burst4_ttfc", ms)
            ctx.delete(sid)
        time.sleep(5)


def _burst_one(ctx):
    t0 = clock()
    sid, _ = ctx.create()
    first_exec(ctx, sid)
    return sid, (clock() - t0) * 1000


@check("startkind.create.under_churn", "startkind", kind="perf", cost="heavy")
def under_churn(ctx):
    """Hot creates while 4 other sandboxes stop and start in a loop (prod's normal
    background: backups, snapshot saves, resumes moving bytes on the same host)."""
    bg = [ctx.create()[0] for _ in range(4)]
    halt = threading.Event()

    def loop(sid):
        while not halt.is_set():
            ctx.req("POST", f"/v1/sandboxes/{sid}/stop?wait_for_state=stopped", {}, timeout=180)
            if halt.is_set():
                break
            ctx.req("POST", f"/v1/sandboxes/{sid}/start?wait_for_state=running", {}, timeout=300)
            halt.wait(2.0)

    threads = [threading.Thread(target=loop, args=(s,), daemon=True) for s in bg]
    for th in threads:
        th.start()
    try:
        time.sleep(10)  # let the churn get going
        phases = []
        for _ in range(samples(ctx)):
            sid, ph = timed_create(ctx, "churn_create")
            phases.append(ph)
            ctx.delete(sid)
            time.sleep(3)
        record_host(ctx, "churn_create", phases)
    finally:
        halt.set()
        for th in threads:
            th.join(timeout=200)
