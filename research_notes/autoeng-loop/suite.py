#!/usr/bin/env python3
"""The 24/7 twin suite: a fixed set of prod-shaped scenarios, run on a timer, each
result compared with the trailing runs so a regression is flagged the run it
appears in.

Scenarios (sized for an 8-core / 64 GB twin, prod's hot shape 4c/8GB/20GB):
  solo       12 creates one after another               — the common case (prod k=1 is 87%)
  burst4     3 bursts of 4 simultaneous creates          — prod's 4+-in-flight tail
  hotgate    6 creates, each 1 s after two starts that must fetch their snapshot
             (both heavy-op gate slots held, E10b's design)    — P9 / #1571
  churn      12 creates while 4 sandboxes cycle stop→start — E3's background byte-moving

Per scenario: verified/n and p50/p90/max of host total and of the phases that
explain it (materialize, cloneRootfs, startVM, waitGuestReady), read from the
twin's own [perf] lines for exactly the sandboxes the scenario created.

Regression rule: a scenario's statistic (host-total p50; for bursts the median
of burst means, see burst_stat) more than its gate above the median of its last
5 valid runs, with a Mann-Whitney p < 0.01 against the pooled samples of those
runs, is flagged. The gate is 5x the scenario's own run-to-run MAD, clamped to
5-15 %. One noisy run does not page anyone; a real shift does.

Validity: a run measures the code only if the twin still looks like prod. The
preflight checks the outcomes past contaminations broke (run 1: creates split
across two hosts after the reconciler lifted a cordon; run 5: +300 ms per S3
connect after a systemd upgrade restarted networkd and dropped the assigned
IPv6), heals what it safely can, and marks the run invalid otherwise. An invalid
run is recorded and shown, but flags nothing and never enters a baseline.

  BENCH_API=… BENCH_API_KEY=… BENCH_ADMIN_TOKEN=… TWIN_HOST=ubuntu@<ip> \
    python3 suite.py --ledger suite.jsonl --out suite-latest.json
"""
from __future__ import annotations

import argparse
import concurrent.futures as cf
import hashlib
import json
import math
import os
import re
import statistics
import sys
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "ascent"))
sys.path.insert(0, HERE)
from ascent.adapters.platinum_live import BenchTarget, one_task, wait_idle  # noqa: E402
from ab_analyze import mwu  # noqa: E402
import e10b_hotgate  # noqa: E402
import twin  # noqa: E402

TPL = "kortix-twin"
SHAPE = (4, 8192, 20)
PHASES = ("total", "materialize", "cloneRootfs", "startVM", "waitGuestReady")
# The prod fleet is migrating 6.8.0-88 -> 6.8.0-124 (kernel-upgrade-plan.md: -124 carries the
# userfaultfd release-hang fix behind the zombie VMs). The twin moved first and passed (30/30
# cold boots, suite in range). Both kernels are prod for the migration; drop -88 when the fleet is done.
PROD_KERNELS = ("6.8.0-88-generic", "6.8.0-124-generic")
PROD_KERNEL = PROD_KERNELS[0]
S3_CONNECT_MAX_MS = 50.0  # prod hosts measure 10-24 ms; the IPv6 trap measures ~200-300 ms


def q(v, p):
    v = sorted(v)
    return v[min(len(v) - 1, int(p * (len(v) - 1)))] if v else None


def run_creates(t, label, plan, hold_s=5.0):
    """plan: list of (delay_s, n_simultaneous). Returns (records, ids)."""
    run_id = f"suite-{label}-{int(time.time())}"
    recs, lock = [], threading.Lock()

    def go(burst):
        r = one_task(t, TPL, *SHAPE, run_id, hold_s=hold_s, ready_timeout=180.0, retries=8)
        r["burst"] = burst
        with lock:
            recs.append(r)

    t0 = time.time()
    with cf.ThreadPoolExecutor(16) as ex:
        for bi, (delay, n) in enumerate(plan):
            time.sleep(max(0.0, t0 + delay - time.time()))
            list(ex.map(go, [bi] * n))
    return recs, {r.get("id") for r in recs if r.get("id")}


def perf_for(since, ids):
    per = {sid: d for sid, d in twin.host_perf("epyc", since).items() if sid in ids}
    out = {}
    for ph in PHASES:
        v = [d[ph] for d in per.values() if ph in d]
        out[ph] = {"p50": q(v, .5), "p90": q(v, .9), "max": max(v) if v else None, "n": len(v)}
    out["_total_samples"] = sorted(d["total"] for d in per.values() if "total" in d)
    out["_phase_samples"] = {ph: [d.get(ph) for d in per.values()] for ph in PHASES}  # aligned per create
    out["_per"] = per
    return out


def burst_stat(recs, per):
    """Median over bursts of each burst's mean host total. A 4-wide burst is a
    staircase (clones of one template serialize, ~400 ms a step), and the p50 of
    3x4 samples sits exactly on the step-2/step-3 edge: one slow burst moved it a
    whole step (1,866 -> 2,250 ms, runs 2-3 of 2026-10-15) with nothing changed."""
    by = {}
    for r in recs:
        tot = per.get(r.get("id") or "", {}).get("total")
        if tot is not None:
            by.setdefault(r["burst"], []).append(tot)
    means = [statistics.mean(v) for v in by.values() if v]
    return round(statistics.median(means), 1) if means else None


def burst_units(recs, per):
    """One value per burst: the mean host total of its creates (stats-toolbox F3)."""
    by = {}
    for r in recs:
        tot = per.get(r.get("id") or "", {}).get("total")
        if tot is not None:
            by.setdefault(r["burst"], []).append(tot)
    return [round(statistics.mean(v), 1) for _, v in sorted(by.items()) if v]


def _state(t, sid, states, timeout=240, step=0.1):
    end = time.time() + timeout
    while time.time() < end:
        c, b, _ = t.req("GET", f"/v1/sandboxes/{sid}", timeout=15)
        if c == 200 and isinstance(b, dict) and b.get("state") in states:
            return b.get("state")
        time.sleep(step)
    return None


def _exec(t, sid, cmd, timeout_ms=60000):
    c, ex, _ = t.req("POST", f"/v1/sandboxes/{sid}/exec", {"cmd": cmd, "timeout_ms": timeout_ms}, timeout=timeout_ms / 1000 + 20)
    out = (ex.get("result") or ex) if isinstance(ex, dict) else {}
    return c, out.get("exit_code"), str(out.get("stdout") or "")


RESUMED = re.compile(r"^(\d+\.\d+) .*sandbox (sbx_\w+) resumed from stop-snap in (\d+)ms")


def _resume_probe_setup(t, sid, dirty_gb, tag):
    """Dirty RAM with random bytes, start a process that must survive, and return
    (checksums of two 64 MB slices at fixed offsets, the process pid).

    exec kills its process group on return, so `nohup … &` dies with the exec
    (every trial of the first exam-v4 suite run, 2026-10-15 21:30, read as a resume
    that lost its process). setsid moves it out of the group; the sleep lets it land
    before the group is killed (pt-tmp-migrate.sh documents the race). A process not
    alive before the stop is a harness failure, never charged to the resume."""
    _exec(t, sid, f"head -c {dirty_gb}G /dev/urandom > /dev/shm/{tag} && sync && echo ok", 180000)
    _exec(t, sid, f"setsid sh -c 'echo $$ > /run/{tag}.pid; exec sleep 1000000' </dev/null >/dev/null 2>&1 & sleep 0.3")
    _, _, pid = _exec(t, sid, f"cat /run/{tag}.pid")
    pid = pid.strip()
    _, rc, _ = _exec(t, sid, f"kill -0 {pid}") if pid.isdigit() else (None, 1, "")
    if rc != 0:
        raise RuntimeError(f"{sid}: probe process did not start (pid {pid!r})")
    sums = {}
    for off in (64, dirty_gb * 1024 - 256):
        _, _, out = _exec(t, sid, f"dd if=/dev/shm/{tag} bs=1M skip={off} count=64 2>/dev/null | sha256sum | cut -c1-64")
        sums[off] = out.strip()
    return sums, pid


def _resume_correct(t, sid, sums, pid, tag):
    """The guest came back as it was: RAM slices byte-identical, the pre-stop
    process alive, and its clock within 2 s of the host (CP) clock."""
    errs = []
    for off, want in sums.items():
        _, _, out = _exec(t, sid, f"dd if=/dev/shm/{tag} bs=1M skip={off} count=64 2>/dev/null | sha256sum | cut -c1-64")
        if not want or out.strip() != want:
            errs.append(f"RAM slice @{off}MB changed")
    _, rc, _ = _exec(t, sid, f"kill -0 {pid}")
    if rc != 0:
        errs.append(f"pre-stop process {pid} gone")
    t0 = time.time()
    _, _, out = _exec(t, sid, "date +%s.%N")
    t1 = time.time()
    # 2 s, not 1: the agent sets the guest clock with busybox `date -s`, which takes
    # whole seconds, so every resumed guest lands up to 1 s behind BY DESIGN
    # (snapshot.go guestClockDriftMax). With the CP<->host offset (~0.1 s) a 1 s
    # bound failed ~1 resume in 7 on prod's own agent and voided ratings as
    # INVALID (2026-10-15 22:44, 3/16). The check exists for the frozen-clock bug
    # (minutes behind), which 2 s still catches.
    try:
        skew = abs(float(out.strip()) - (t0 + t1) / 2)
        if skew > 2.0 + (t1 - t0) / 2:
            errs.append(f"guest clock off by {skew:.2f}s")
    except ValueError:
        errs.append("no guest clock reading")
    return errs


START = re.compile(r"^(\d+\.\d+) .*op=sandbox\.start sbx=(sbx_\w+)")


def resume_remote_scenario(t, trials=6, pool=3, dirty_gb=2):
    """Prod's dominant path (metrics-inventory.md: ~70 % of user wait): the stop
    snapshot is NOT on the host at /start, so it is assembled through CAS (L2/S3)
    first. Each trial: stop -> wait for the snapshot upload -> evict the local
    stop-snap (e10b_hotgate.arm) -> /start. The unit is the host's own span from
    receiving sandbox.start to "resumed from stop-snap" (fetch + restore); the
    client's start -> verified exec is kept as client_samples. Correctness: RAM
    slices byte-identical, a pre-stop process alive, clock within 2 s."""
    wait_idle(t)
    ids = []
    for _ in range(pool):
        c, b, _ = t.req("POST", "/v1/sandboxes", {"template": TPL, "cpu": SHAPE[0], "ram_mb": SHAPE[1], "disk_gb": SHAPE[2],
                                                  "metadata": {"bench_run": "suite-resume-remote-pool"}}, timeout=90)
        if isinstance(b, dict) and b.get("id"):
            ids.append(b["id"])
    since = twin.ssh("epyc", "date '+%Y-%m-%d %H:%M:%S'").strip()
    probes, client, starts, ok, errs, skipped = {}, [], [], 0, [], 0
    try:
        for sid in ids:
            _state(t, sid, {"running"}, step=1.0)
            probes[sid] = _resume_probe_setup(t, sid, dirty_gb, "suite")
        for k in range(trials):
            sid = ids[k % len(ids)]
            if not e10b_hotgate.arm(t, sid):  # stop + PUBLISHED upload + evict the local stop-snap
                # A harness event, not the candidate's resume: the snapshot never published
                # (S3 timeout), so evicting would force a lossy cold boot. Skip the trial;
                # two or more in one run make the row invalid (an upload regression must
                # not hide behind skips).
                skipped += 1
                errs.append(f"harness: {sid} snapshot publication not confirmed; trial skipped")
                continue
            # exactly what prod's evictor leaves (stopsnap_evict.go, 15 min after the push):
            # no stop-snap, no staged upload copy; the jail's rootfs.ext4 stays
            twin.ssh("epyc", f"sudo -n rm -rf /var/platinum/data/snap-upload/{sid}")
            time.sleep(1.0)
            t0w, t0 = time.time(), time.perf_counter()
            t.req("POST", f"/v1/sandboxes/{sid}/start", {}, timeout=180)
            st = _state(t, sid, {"running", "failed-start", "error"}, timeout=300)
            if st == "running":
                _exec(t, sid, "true")  # the user's first command: the client unit stops here
            ms = (time.perf_counter() - t0) * 1000.0
            bad = _resume_correct(t, sid, *probes[sid], "suite") if st == "running" else [f"state={st}"]
            if not bad:
                ok += 1
                client.append(round(ms, 1))
                starts.append((sid, t0w))
            else:
                errs.append(f"{sid}: {'; '.join(bad)}")
    finally:
        for sid in ids:
            t.req("DELETE", f"/v1/sandboxes/{sid}", timeout=60)
    lines = twin.ssh("epyc", f"sudo -n journalctl -u platinum-host-agent --since '{since}' --no-pager -o short-unix "
                             f"| grep -E 'op=sandbox.start sbx=|resumed from stop-snap in'")
    st_lines = [(float(m.group(1)), m.group(2)) for m in (START.search(x) for x in lines.splitlines()) if m]
    rs_lines = [(float(m.group(1)), m.group(2)) for m in (RESUMED.search(x) for x in lines.splitlines()) if m]
    host, used_s, used_r = [], set(), set()
    for sid, tw in starts:
        i = next((i for i, (ts, s2) in enumerate(st_lines) if s2 == sid and ts >= tw - 2 and i not in used_s), None)
        if i is None:
            continue
        j = next((j for j, (ts, s2) in enumerate(rs_lines) if s2 == sid and ts >= st_lines[i][0] and j not in used_r), None)
        if j is None:
            continue
        used_s.add(i)
        used_r.add(j)
        host.append(round((rs_lines[j][0] - st_lines[i][0]) * 1000.0, 1))
    out = {"n": trials - skipped, "verified": ok, "samples": sorted(host), "units": host, "client_samples": sorted(client),
           "errors": errs[:20], "skipped": skipped, "phases": {"total": {"p50": q(host, .5), "p90": q(host, .9),
                                                    "max": max(host) if host else None, "n": len(host)}}}
    if len(host) < ok:
        out["invalid"] = f"{ok - len(host)}/{ok} verified resumes without host start/resumed lines"
    if skipped >= 2:
        out["invalid"] = f"snapshot publication failed {skipped}/{trials} (S3 or the upload path): resume_remote not measurable"
    return out


def resume_scenario(t, trials=8, pool=4, dirty_gb=2):
    """What a user waits for when a stopped sandbox comes back. Each guest holds
    dirty_gb of random data in RAM (prod's stop snapshots run ~3 GB), so its
    snapshot carries real bytes; the exec after each start checks those bytes came
    back, which a cold boot cannot fake. The unit is the host's own "resumed from
    stop-snap in N ms" (stats-toolbox F7: a client poll quantizes at its interval);
    the client-observed start -> exec time is kept as client_samples."""
    wait_idle(t)
    ids = []
    for _ in range(pool):
        c, b, _ = t.req("POST", "/v1/sandboxes", {"template": TPL, "cpu": SHAPE[0], "ram_mb": SHAPE[1], "disk_gb": SHAPE[2],
                                                  "metadata": {"bench_run": "suite-resume-pool"}}, timeout=90)
        if isinstance(b, dict) and b.get("id"):
            ids.append(b["id"])
    since = twin.ssh("epyc", "date '+%Y-%m-%d %H:%M:%S'").strip()
    client, starts, ok, errs = [], [], 0, []
    try:
        probes = {}
        for sid in ids:
            _state(t, sid, {"running"}, step=1.0)
            probes[sid] = _resume_probe_setup(t, sid, dirty_gb, "suite")
        for k in range(trials):
            sid = ids[k % len(ids)]
            t.req("POST", f"/v1/sandboxes/{sid}/stop", {}, timeout=120)
            if _state(t, sid, {"stopped"}, step=0.5) != "stopped":
                errs.append(f"{sid} did not stop")
                continue
            time.sleep(1.0)
            t0w, t0 = time.time(), time.perf_counter()
            t.req("POST", f"/v1/sandboxes/{sid}/start", {}, timeout=120)
            st = _state(t, sid, {"running", "failed-start", "error"})
            if st == "running":
                # The client unit stops at the user's first command, BEFORE the RAM
                # checks: reading 2x64 MB back added ~0.5-0.8 s of noise per trial and
                # left the exam's client cross-check (evalspec validity) unable to
                # confirm a 120 ms resume win at 2 pairs.
                _exec(t, sid, "true")
            ms = (time.perf_counter() - t0) * 1000.0
            bad = _resume_correct(t, sid, *probes[sid], "suite") if st == "running" else [f"state={st}"]
            if not bad:
                ok += 1
                client.append(round(ms, 1))
                starts.append((sid, t0w))
            else:
                errs.append(f"{sid}: {'; '.join(bad)}")
    finally:
        for sid in ids:
            t.req("DELETE", f"/v1/sandboxes/{sid}", timeout=60)
    lines = twin.ssh("epyc", f"sudo -n journalctl -u platinum-host-agent --since '{since}' --no-pager -o short-unix | grep 'resumed from stop-snap in'")
    seen = [(float(m.group(1)), m.group(2), int(m.group(3))) for m in (RESUMED.search(x) for x in lines.splitlines()) if m]
    host, used = [], set()
    for sid, tw in starts:  # each verified start -> the first resume line of that sandbox after it
        hit = next((i for i, (ts, s2, _) in enumerate(seen) if s2 == sid and ts >= tw - 2 and i not in used), None)
        if hit is not None:
            used.add(hit)
            host.append(seen[hit][2])
    out = {"n": trials, "verified": ok, "samples": sorted(host), "units": host, "client_samples": sorted(client),
           "errors": errs[:20], "phases": {"total": {"p50": q(host, .5), "p90": q(host, .9),
                                                    "max": max(host) if host else None, "n": len(host)}}}
    if len(host) < ok:
        out["invalid"] = f"{ok - len(host)}/{ok} verified resumes without a host resume line"
    return out


def scenario(t, name):
    wait_idle(t)
    since = twin.ssh("epyc", "date '+%Y-%m-%d %H:%M:%S'").strip()
    bg = None
    if name == "solo":
        plan = [(i * 6.0, 1) for i in range(12)]
    elif name == "burst4":
        plan = [(i * 30.0, 4) for i in range(3)]
    elif name == "hotgate":
        return hotgate(t)
    elif name == "resume":
        return resume_scenario(t)
    elif name == "resume_remote":
        return resume_remote_scenario(t)
    elif name == "churn":
        bg = twin.Churn(t, TPL, SHAPE, pool=4, stops_per_min=6.0)
        bg.start()
        since = twin.ssh("epyc", "date '+%Y-%m-%d %H:%M:%S'").strip()
        plan = [(i * 8.0, 1) for i in range(12)]
    else:
        raise ValueError(name)
    try:
        recs, ids = run_creates(t, name, plan)
    finally:
        if bg:
            bg.stop()
    time.sleep(3)
    p = perf_for(since, ids)
    verified = sum(1 for r in recs if r.get("outcome") == "verified")
    out = {"n": len(recs), "verified": verified,
           "ready_p50": q([r["ready_ms"] for r in recs if "ready_ms" in r], .5),
           "client_samples": sorted(r["ready_ms"] for r in recs if r.get("ready_ms")),
           "phases": {k: v for k, v in p.items() if not k.startswith("_")}, "samples": p["_total_samples"],
           "phase_samples": p["_phase_samples"], "bg": getattr(bg, "ops", None)}
    if max(n for _, n in plan) > 1:
        out["stat"] = {"name": "burst_mean_p50", "value": burst_stat(recs, p["_per"])}
        out["units"] = burst_units(recs, p["_per"])  # the exam's unit for a burst: one burst mean
    else:
        out["units"] = p["_total_samples"]
    if p["total"]["n"] < verified:  # a create the twin never logged ran somewhere else
        out["invalid"] = f"{verified - p['total']['n']}/{verified} verified creates not on the twin"
    return out


def hotgate(t, trials=6, pool=4):
    """E10b's trial, repeated: two armed sandboxes start (each fetches under a
    foreground gate slot), and a hot-template create follows 1 s later. On prod
    code the create waits for a slot (~1.4 s on the twin); with #1571 it does not."""
    ids = []
    for _ in range(pool):
        c, b, _ = t.req("POST", "/v1/sandboxes", {"template": TPL, "cpu": SHAPE[0], "ram_mb": SHAPE[1], "disk_gb": SHAPE[2],
                                                  "metadata": {"bench_run": "suite-hotgate-pool"}}, timeout=90)
        if isinstance(b, dict) and b.get("id"):
            ids.append(b["id"])
    try:
        for sid in ids:
            e10b_hotgate.state(t, sid, {"running"})
        # Arming (stop + PUBLISHED upload + evict) is 34-93 s per box and happens before any timed
        # trial, so the boxes arm side by side: ~15 of hotgate's 28 min per rating were these waits
        # run one after another (twin 2026-10-18). The trial itself is unchanged.
        with cf.ThreadPoolExecutor(len(ids) or 1) as ex:
            ok_arm = list(ex.map(lambda sid: e10b_hotgate.arm(t, sid), ids))
        armed = [sid for sid, ok in zip(ids, ok_arm) if ok]
        mats, tots, ok = [], [], 0
        for k in range(trials):
            pair = [armed[(2 * k) % len(armed)], armed[(2 * k + 1) % len(armed)]]
            since = twin.ssh("epyc", "date '+%Y-%m-%d %H:%M:%S'").strip()
            for sid in pair:
                t.req("POST", f"/v1/sandboxes/{sid}/start", {}, timeout=120)
            time.sleep(1.0)
            r = one_task(t, TPL, *SHAPE, f"suite-hotgate-{int(time.time())}", hold_s=3.0, ready_timeout=180.0, retries=8)
            ok += r.get("outcome") == "verified"
            time.sleep(2)
            m, _skipped, tot = e10b_hotgate.materialize_of(since, r.get("id") or "none")
            if m is not None:
                mats.append(m)
            if tot is not None:
                tots.append(tot)
            def rearm(sid):  # re-arm for the next trial that uses this pair (both at once)
                e10b_hotgate.state(t, sid, {"running"})
                e10b_hotgate.arm(t, sid)
            with cf.ThreadPoolExecutor(2) as ex:
                list(ex.map(rearm, dict.fromkeys(pair)))  # one box armed: the "pair" is it twice
    finally:
        for sid in ids:
            t.req("DELETE", f"/v1/sandboxes/{sid}", timeout=60)
    ph = {p: {"p50": None, "p90": None, "max": None, "n": 0} for p in PHASES}
    ph["total"] = {"p50": q(tots, .5), "p90": q(tots, .9), "max": max(tots) if tots else None, "n": len(tots)}
    ph["materialize"] = {"p50": q(mats, .5), "p90": q(mats, .9), "max": max(mats) if mats else None, "n": len(mats)}
    out = {"n": trials, "verified": ok, "ready_p50": None, "phases": ph, "samples": sorted(tots), "units": tots,
           "bg": {"armed": len(armed)}}
    if len(tots) < ok:
        out["invalid"] = f"{ok - len(tots)}/{ok} verified creates not on the twin"
    return out


def fingerprint(t):
    """What was measured: the twin's agent binary and kernel, the CP's version."""
    md5 = twin.ssh("epyc", "md5sum /usr/local/bin/host-agent | cut -c1-12").strip()
    kern = twin.ssh("epyc", "uname -r").strip()
    sched = twin.ssh("epyc", "cat /sys/block/nvme0n1/queue/scheduler").strip()
    code, b, _ = t.req("GET", "/health", timeout=10)
    ver = (b or {}).get("version") if isinstance(b, dict) else None
    return {"agent_md5": md5, "kernel": kern, "scheduler": sched, "cp_version": ver}


def _probe():
    out = twin.ssh("epyc", "echo kernel=$(uname -r); echo nproc=$(nproc); "
                   "echo sched=$(cat /sys/block/nvme0n1/queue/scheduler); "
                   "echo agent=$(systemctl is-active platinum-host-agent); "
                   "echo cpus=$(systemctl show pt-vms.slice -p AllowedCPUs --value); "
                   "echo s3=$(for i in 1 2 3; do curl -s -o /dev/null -w '%{time_connect} ' --max-time 3 "
                   "https://s3.fr-par.scw.cloud/; done)", timeout=60)
    kv = dict(line.split("=", 1) for line in out.splitlines() if "=" in line)
    conn = [float(x) * 1000 for x in kv.get("s3", "").split() if float(x) > 0]
    kv["s3_ms"] = round(min(conn), 1) if conn else None
    return kv


def _cpu_count(spec):
    n = 0
    for part in filter(None, spec.split(",")):
        a, _, b = part.partition("-")
        n += int(b or a) - int(a) + 1
    return n


def _failures(t, kv):
    bad = {}
    if kv.get("kernel") not in PROD_KERNELS:
        bad["kernel"] = f"kernel {kv.get('kernel')} not a prod kernel {PROD_KERNELS}"
    if kv.get("nproc") != "8":
        bad["nproc"] = f"nproc {kv.get('nproc')} != 8"
    if not kv.get("sched", "").startswith("[none]"):
        bad["sched"] = f"scheduler {kv.get('sched')} != none (prod)"
    if kv.get("agent") != "active":
        bad["agent"] = f"host-agent {kv.get('agent')}"
    if kv.get("cpus") and _cpu_count(kv["cpus"]) < 8:
        bad["cpus"] = f"pt-vms.slice pinned to {kv['cpus']} (a cpuset experiment left it)"
    if kv.get("s3_ms") is None or kv["s3_ms"] > S3_CONNECT_MAX_MS:
        bad["s3"] = f"S3 connect {kv.get('s3_ms')} ms > {S3_CONNECT_MAX_MS:.0f} (IPv6 source trap, BENCH.md #7)"
    if t.admin:
        # 0 ready right after an arm swap is the host-agent re-registering (its restart is part of
        # installing an arm), not a cordon: wait up to 90 s for it before calling the run invalid.
        # A rating of #1664 went INVALID on exactly that, 9 s after the restart (2026-10-17 19:49).
        for _ in range(19):
            code, b, _ = t.req("GET", "/v1/admin/hosts", admin=True, timeout=15)
            rows = b if isinstance(b, list) else (b or {}).get("hosts", []) if isinstance(b, dict) else []
            ready = [h for h in rows if isinstance(h, dict) and h.get("state") == "ready"]
            if code != 200 or len(ready) != 0:
                break
            time.sleep(5)
        if code == 200 and len(ready) != 1:
            bad["hosts"] = f"{len(ready)} ready hosts, want only the twin (P10 cordon trap)"
    return bad


def preflight(t):
    """Probe, heal what is safe to heal (network, cpuset), probe again. A stopped
    agent or a wrong kernel is not healed: that is a finding, not noise."""
    kv = _probe()
    bad, healed = _failures(t, kv), []
    if "s3" in bad:
        twin.ssh("epyc", "sudo -n networkctl reconfigure $(ip -o -6 route show default | awk '{print $5; exit}')")
        time.sleep(15)
        healed.append("networkctl reconfigure (s3)")
    if "cpus" in bad:
        twin.set_cores("epyc", 0)
        healed.append("set_cores 0 (cpus)")
    if healed:
        kv = _probe()
        bad = _failures(t, kv)
    return {"probe": kv, "healed": healed, "invalid": sorted(bad.values())}


def regressions(history, cur, name):
    def stat(s):  # the scenario's own summary statistic when it declares one, else the host-total p50
        return (s.get("stat") or {}).get("value") if "stat" in cur else s["phases"]["total"]["p50"]

    prev = [h for h in history if name in h.get("scenarios", {}) and not h.get("invalid")
            and not h["scenarios"][name].get("invalid") and not h["scenarios"][name].get("error")
            and stat(h["scenarios"][name])][-5:]
    if len(prev) < 3:
        return None
    vals = [stat(h["scenarios"][name]) for h in prev]
    base = statistics.median(vals)
    pooled = [x for h in prev for x in h["scenarios"][name].get("samples", [])]
    now = stat(cur)
    if not now or not base or not pooled or not cur["samples"]:
        return None
    p = mwu(pooled, cur["samples"])
    worse = (now - base) / base
    # The gate scales with how noisy this scenario has actually been: 5x its
    # run-to-run MAD, never under 5 %, never over 15 %. Solo/burst4 measure ~1 %
    # apart run to run, so a fixed 15 % gate let a 10 % regression through.
    mad = statistics.median(abs(v - base) for v in vals) / base
    thr = min(0.15, max(0.05, 5 * mad))
    return {"stat": (cur.get("stat") or {}).get("name", "p50"), "baseline_p50": base, "now_p50": now,
            "delta": round(worse, 3), "p": p, "gate": round(thr, 3), "flag": worse > thr and p < 0.01}


# CUSUM (stats-toolbox.md item 5): the one-shot gate above never sees a sustained
# small shift (a 1 % solo regression is ~2 sigma, under any 5 % gate, and the
# median-of-5 baseline absorbs it within three runs). Page's CUSUM on the log stat
# against a FROZEN reference (the first CUSUM_REF in-control runs of this agent +
# kernel fingerprint) accumulates it: k=0.5 sigma, h=5 sigma -> in-control ARL ~930
# runs (~116 days at 8 runs/day), a 1-sigma shift flagged in ~10 runs. S- is the
# mirror: a shipped speedup shows up there.
CUSUM_K, CUSUM_H, CUSUM_REF, CUSUM_MIN_SIGMA = 0.5, 5.0, 20, 0.003


def cusum(history, run, name):
    import evalspec  # Qn scale

    def stat(sc):
        return (sc.get("stat") or {}).get("value") or (sc.get("phases") or {}).get("total", {}).get("p50")

    fp = lambda r: ((r.get("fingerprint") or {}).get("agent_md5"), (r.get("fingerprint") or {}).get("kernel"))
    cur = run["scenarios"].get(name) or {}
    if run.get("invalid") or cur.get("invalid") or cur.get("error") or not stat(cur):
        return None
    seg = [h for h in history if fp(h) == fp(run) and not h.get("invalid")
           and not (h.get("scenarios", {}).get(name) or {}).get("invalid")
           and not (h.get("scenarios", {}).get(name) or {}).get("error") and stat(h.get("scenarios", {}).get(name) or {})]
    vals = [math.log(stat(h["scenarios"][name])) for h in seg]
    if len(vals) < 5:
        return None
    # Frozen: the oldest runs of this fingerprint only, never the recent ones a
    # drift would be in (while history is short: its first half, at least 5).
    ref = vals[:min(CUSUM_REF, max(5, len(vals) // 2))]
    mu0 = statistics.median(ref)
    s0 = max(evalspec.qn_scale(ref), CUSUM_MIN_SIGMA)
    sp = sm = 0.0
    for v in vals[len(ref):] + [math.log(stat(cur))]:
        z = max(-4.0, min(4.0, (v - mu0) / s0))
        sp, sm = max(0.0, sp + z - CUSUM_K), max(0.0, sm - z - CUSUM_K)
    return {"s_plus": round(sp, 2), "s_minus": round(sm, 2), "h": CUSUM_H, "alarm": sp > CUSUM_H, "improved": sm > CUSUM_H,
            "ref_n": len(ref), "ref": round(math.exp(mu0), 1), "sigma_pct": round(100 * s0, 2)}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--ledger", default=os.environ.get("SUITE_LEDGER", "suite.jsonl"))
    ap.add_argument("--out", default=os.environ.get("SUITE_OUT", "suite-latest.json"))
    ap.add_argument("--only", default="solo,burst4,hotgate,churn,resume,resume_remote")
    a = ap.parse_args()
    t = BenchTarget()
    history = []
    if os.path.exists(a.ledger):
        for line in open(a.ledger):
            try:
                history.append(json.loads(line))
            except json.JSONDecodeError:
                pass
    pf = preflight(t)
    run = {"ts": time.time(), "fingerprint": fingerprint(t), "preflight": pf, "invalid": pf["invalid"],
           "scenarios": {}, "regressions": {}}
    print(f"preflight s3 {pf['probe'].get('s3_ms')} ms kernel {pf['probe'].get('kernel')} "
          f"healed {pf['healed'] or '-'} invalid {pf['invalid'] or '-'}", flush=True)
    for name in a.only.split(","):
        t0 = time.time()
        try:
            run["scenarios"][name] = scenario(t, name)
        except Exception as e:  # noqa: BLE001 — one broken scenario must not lose the others
            run["scenarios"][name] = {"error": repr(e)[:300]}
            continue
        run["scenarios"][name]["wall_s"] = round(time.time() - t0, 1)
        r = regressions(history, run["scenarios"][name], name)
        why = run["invalid"] or run["scenarios"][name].get("invalid")
        if r and why:  # measured, shown, but a drifted twin cannot accuse the code
            r["flag"], r["suppressed"] = False, why if isinstance(why, str) else "; ".join(why)
        if r:
            run["regressions"][name] = r
        c = cusum(history, run, name)
        if c:
            run.setdefault("cusum", {})[name] = c
        ph = run["scenarios"][name]["phases"]
        print(f"{name:8s} {run['scenarios'][name]['verified']}/{run['scenarios'][name]['n']} "
              f"total p50 {ph['total']['p50']} p90 {ph['total']['p90']} max {ph['total']['max']} | "
              f"materialize p90 {ph.get('materialize', {}).get('p90')} | {r if r else 'no baseline yet'}"
              f"{' | cusum ' + str(c) if c else ''}", flush=True)
    run["id"] = hashlib.sha1(json.dumps(run["fingerprint"], sort_keys=True).encode()).hexdigest()[:8] + f"-{int(run['ts'])}"
    with open(a.ledger, "a") as f:
        f.write(json.dumps(run) + "\n")
    latest = {"latest": run, "history": [{"ts": h["ts"], "fingerprint": h.get("fingerprint"),
                                          "p50": {k: v.get("phases", {}).get("total", {}).get("p50")
                                                  for k, v in h.get("scenarios", {}).items()},
                                          "flags": [k for k, v in h.get("regressions", {}).items() if v.get("flag")]
                                                   + [k + " cusum" for k, v in (h.get("cusum") or {}).items() if v.get("alarm")],
                                          "invalid": h.get("invalid") or []}
                                         for h in (history + [run])[-60:]]}
    latest["latest"] = json.loads(json.dumps(run))  # the ledger keeps the samples; the panel does not need them
    for s in latest["latest"]["scenarios"].values():
        s.pop("samples", None)
        s.pop("phase_samples", None)
    tmp = a.out + ".tmp"
    json.dump(latest, open(tmp, "w"))
    os.replace(tmp, a.out)
    flagged = [k for k, v in run["regressions"].items() if v.get("flag")]
    flagged += [f"{k} (cusum S+ {v['s_plus']})" for k, v in (run.get("cusum") or {}).items() if v.get("alarm") and not run["invalid"]]
    if run["invalid"]:
        print("INVALID RUN (twin drift): " + "; ".join(run["invalid"]), flush=True)
    print("REGRESSION: " + ", ".join(flagged) if flagged else "no regression", flush=True)


if __name__ == "__main__":
    main()
