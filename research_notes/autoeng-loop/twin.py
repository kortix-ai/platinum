#!/usr/bin/env python3
"""twin — replay prod's per-host arrival process on a bench host, across a CPU
ladder, and interpolate each create phase to prod's core count.

Why: a bench result is only useful if it predicts prod. One hardware point can't
(E1's sign flips with cores), so we measure on the SAME silicon at several core
counts (cgroup cpuset on the VM, build and host-agent slices) with load held
constant PER CORE, fit each phase vs cores, and predict at prod's 48. The fitted
BASELINE must reproduce prod's measured phase distribution (prod_profile.json)
before any predicted delta is trusted — that is the fidelity gate.

  python3 twin.py ladder --host epyc --cores 4,8,16,24,32 --minutes 12 --intensity 1
  python3 twin.py fit runs.jsonl
"""
from __future__ import annotations

import argparse
import concurrent.futures as cf
import json
import math
import os
import random
import re
import secrets
import subprocess
import sys
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "ascent"))
from ascent.adapters.platinum_live import (BenchTarget, Ledger, leak_sweep, one_task,  # noqa: E402
                                           summarize, wait_idle)

# TWIN_HOST retargets every "epyc" call (the 24/7 twin replaces the time-boxed 32-core one).
HOSTS = {"epyc": os.environ.get("TWIN_HOST", "ubuntu@62.210.216.167"), "xeon": "ubuntu@62.210.91.135"}
KEY = os.path.expanduser(os.environ.get("TWIN_KEY", "~/.ssh/pt_bench_ed25519"))
PROD_CORES = 48
PHASES = ("total", "startVM", "cloneRootfs", "cp", "cp.work", "resize2fs", "other", "setupTAP",
          "waitGuestReady", "materialize")


def ssh(host, cmd, timeout=180):
    r = subprocess.run(["ssh", "-i", KEY, "-o", "ConnectTimeout=10", "-o", "BatchMode=yes", HOSTS[host], cmd],
                       capture_output=True, text=True, timeout=timeout)
    return r.stdout


def set_cores(host, c):
    """Restrict every place create work runs — VM scopes, template builds and the
    host-agent itself (clone/resize/TAP run in its cgroup) — to the first c online
    CPUs. Runtime-only properties: a reboot or `set_cores(host, 0)` restores all."""
    online = ssh(host, "cat /sys/devices/system/cpu/online").strip()
    cpus = []
    for part in online.split(","):
        a, _, b = part.partition("-")
        cpus += list(range(int(a), int(b or a) + 1))
    sel = cpus if c <= 0 or c >= len(cpus) else cpus[:c]
    spec = ",".join(str(x) for x in sel)
    for unit in ("pt-vms.slice", "pt-builds.slice", "platinum-host-agent.service"):
        ssh(host, f"sudo -n systemctl set-property --runtime {unit} AllowedCPUs={spec}")
    got = ssh(host, "systemctl show pt-vms.slice -p AllowedCPUs --value").strip()
    return len(sel), got


def host_perf(host, since):
    out = ssh(host, f"sudo -n journalctl -u platinum-host-agent --since '{since}' --no-pager | grep '\\[perf\\]'")
    per = {}
    for line in out.splitlines():
        m = re.search(r"\[perf\] (sbx_\w+) (.*)", line)
        if not m:
            continue
        d = per.setdefault(m.group(1), {})
        rest = m.group(2)
        for k, v in re.findall(r"(\w[\w+]*)=(\d+)ms", rest.split("(")[0]):
            d[k] = int(v)
        inner = re.search(r"\((.*)\)", rest)
        if inner:
            for k, v in re.findall(r"([\w+]+)=(\d+)ms", inner.group(1)):
                d["cp." + k if k in ("queue", "work") else k] = int(v)
    return per


class Replay:
    """Prod's per-host arrival process: a busy minute's create count is drawn from
    prod's empirical distribution, the creates inside it are spaced by prod's
    sub-minute inter-arrival gaps. `intensity` scales the count (binomial thinning
    below 1, replication above), so intensity = cores/48 keeps load per core equal
    to prod's."""

    def __init__(self, profile, seed=0):
        self.counts = profile["busy_minute_counts"]
        self.gaps = profile["gaps_lt60_s"]
        self.rng = random.Random(seed)

    def minute(self, intensity):
        k = self.rng.choice(self.counts)
        whole, frac = int(intensity), intensity - int(intensity)
        n = k * whole + sum(1 for _ in range(k) if self.rng.random() < frac)
        offs, t = [], 0.0
        for _ in range(n):
            offs.append(t)
            t += self.rng.choice(self.gaps)
        if offs and offs[-1] > 55.0:  # keep the burst inside its minute, preserving its shape
            s = 55.0 / offs[-1]
            offs = [o * s for o in offs]
        return offs


def run(t, host, cores, minutes, intensity, template, shape, hold_s, ledger, seed=0, extra=None):
    ncores, got = set_cores(host, cores)
    idle = wait_idle(t)
    rp = Replay(json.load(open(os.path.join(HERE, "prod_profile.json"))), seed=seed)
    run_id = f"twin-{host}-c{ncores}-x{intensity:g}-{int(time.time())}-{secrets.token_hex(2)}"
    since = ssh(host, "date '+%Y-%m-%d %H:%M:%S'").strip()
    cpu, ram, disk = shape
    recs, lock = [], threading.Lock()
    t0 = time.time()

    def task(at):
        time.sleep(max(0.0, at - time.time()))
        r = one_task(t, template, cpu, ram, disk, run_id, hold_s=hold_s, ready_timeout=180.0, retries=8)
        r["t_submit"] = round(at - t0, 2)
        with lock:
            recs.append(r)

    with cf.ThreadPoolExecutor(max_workers=64) as ex:
        futs = []
        for m in range(minutes):
            for off in rp.minute(intensity):
                futs.append(ex.submit(task, t0 + 60.0 * m + off))
        for f in futs:
            f.result()
    wall = time.time() - t0
    time.sleep(3)
    leaks = leak_sweep(t, run_id)
    # Only this run's sandboxes: a concurrent churn pool logs its own [perf]
    # lines (restores on start) into the same window, and must not be counted
    # as foreground creates.
    mine = {r.get("id") for r in recs if r.get("id")}
    perf = {sid: d for sid, d in host_perf(host, since).items() if sid in mine}
    s = summarize(recs, wall)
    s.update({"run": run_id, "label": f"twin-c{ncores}-x{intensity:g}", "concurrency": ncores, "template": template,
              "host": host, "cores": ncores, "allowed_cpus": got, "intensity": intensity, "minutes": minutes,
              "hold_s": hold_s, "leaks": leaks, "cp_ok": t.health()[0], "ts": time.time(), "idle_wait_s": idle,
              "cost_per_ktask": None})
    if extra:
        s.update(extra)  # before the ledger write, so labels like the A/B arm are recorded with the run
    ledger.append({"kind": "run", "summary": s, "records": recs, "perf": perf})
    return s, perf


def surface(t, host, cores_list, ks, reps, template, shape, ledger):
    """Service-time surface L_phase(c, k): isolated simultaneous bursts of k
    creates on c cores, each burst starting from an idle host. Prod measures
    L(48, k) directly (prod_profile.json phase_ms_by_overlap_k), so every cell
    extrapolated to c=48 has a ground truth to be checked against."""
    from ascent.adapters.platinum_live import storm
    cpu, ram, disk = shape
    try:
        for c in cores_list:
            n, got = set_cores(host, c)
            for k in ks:
                for r in range(max(1, reps.get(k, 1))):
                    since = ssh(host, "date '+%Y-%m-%d %H:%M:%S'").strip()
                    s = storm(t, k, k, template, cpu, ram, disk, label=f"surf-c{n}-k{k}", retries=8,
                              extra={"cores": n, "k": k, "rep": r, "host": host, "allowed_cpus": got})
                    time.sleep(2)
                    perf = host_perf(host, since)
                    ledger.append({"kind": "surface", "summary": s, "perf": perf})
                    tot = sorted(d.get("total", 0) for d in perf.values())
                    print(f"c={n:>2} k={k:>2} rep {r}: verified {s['verified']}/{s['n']} host total p50 "
                          f"{tot[len(tot)//2] if tot else None} perf n={len(perf)}", flush=True)
    finally:
        set_cores(host, 0)


class Churn:
    """Background byte-moving at a target rate: a pool of running sandboxes is
    cycled stop -> start, so every stop takes a memory+disk snapshot and uploads
    it (the activity prod's slow creates are surrounded by). Runs on its own
    threads until stop() is called."""

    def __init__(self, t, template, shape, pool, stops_per_min):
        self.t, self.template, self.shape = t, template, shape
        self.pool_n, self.rate = pool, stops_per_min
        self.ids, self.halt = [], threading.Event()
        self.ops = {"stop": 0, "start": 0, "err": 0, "skipped_busy": 0}
        self.busy, self.blk = set(), threading.Lock()

    def _create(self):
        cpu, ram, disk = self.shape
        code, b, _ = self.t.req("POST", "/v1/sandboxes", {"template": self.template, "cpu": cpu, "ram_mb": ram,
                                                          "disk_gb": disk, "metadata": {"bench_run": "churn-pool"}},
                                timeout=60)
        return (b or {}).get("id") if isinstance(b, dict) else None

    def _wait(self, sid, states, timeout=180):
        end = time.time() + timeout
        while time.time() < end and not self.halt.is_set():
            c, b, _ = self.t.req("GET", f"/v1/sandboxes/{sid}", timeout=15)
            if c == 200 and isinstance(b, dict) and b.get("state") in states:
                return b.get("state")
            time.sleep(1)
        return None

    def start(self):
        with cf.ThreadPoolExecutor(max_workers=8) as ex:
            self.ids = [i for i in ex.map(lambda _: self._create(), range(self.pool_n)) if i]
        for i in self.ids:
            self._wait(i, {"running"})
        self.th = threading.Thread(target=self._loop, daemon=True)
        self.th.start()
        return len(self.ids)

    def _cycle(self, sid):
        try:
            c, _, _ = self.t.req("POST", f"/v1/sandboxes/{sid}/stop", {}, timeout=120)
            self.ops["stop" if c in (200, 202) else "err"] += 1
            self._wait(sid, {"stopped", "archived"})
            c, _, _ = self.t.req("POST", f"/v1/sandboxes/{sid}/start", {}, timeout=120)
            self.ops["start" if c in (200, 202) else "err"] += 1
            self._wait(sid, {"running"})
        finally:
            with self.blk:
                self.busy.discard(sid)

    def _loop(self):
        gap = 60.0 / max(0.1, self.rate)
        with cf.ThreadPoolExecutor(max_workers=max(2, self.pool_n)) as ex:
            i = 0
            while not self.halt.is_set():
                sid = self.ids[i % len(self.ids)]
                i += 1
                with self.blk:  # a sandbox still mid-cycle is skipped, never double-driven
                    if sid in self.busy:
                        self.ops["skipped_busy"] += 1
                        sid = None
                    else:
                        self.busy.add(sid)
                if sid:
                    ex.submit(self._cycle, sid)
                self.halt.wait(gap)

    def stop(self):
        self.halt.set()
        self.th.join(timeout=300)
        for i in self.ids:
            self.t.req("DELETE", f"/v1/sandboxes/{i}", timeout=60)


def churn_ab(t, host, blocks, minutes, template, shape, pool, stops_per_min, ledger, seed=0):
    """E3: is the create tail caused by background stop/snapshot/upload churn?
    Alternating blocks (OFF, ON, ON, OFF …) on one host at full cores: foreground
    creates follow prod's arrival process at intensity 1; ON blocks add churn."""
    order = []
    for _ in range(blocks):
        order += ["off", "on", "on", "off"]
    bg = None
    for i, arm in enumerate(order):
        if arm == "on" and bg is None:
            bg = Churn(t, template, shape, pool, stops_per_min)
            print(f"[{i}] churn pool up: {bg.start()} sandboxes cycling at {stops_per_min}/min", flush=True)
        if arm == "off" and bg is not None:
            bg.stop()
            print(f"[{i}] churn stopped: {bg.ops}", flush=True)
            bg = None
        s, perf = run(t, host, 0, minutes, 1.0, template, shape, 20.0, ledger, seed=seed + i,
                      extra={"arm": arm, "block": i})
        tot = sorted(d.get("total", 0) for d in perf.values())
        print(f"[{i}] {arm}: {s['verified']}/{s['n']} host total p50 {tot[len(tot)//2] if tot else None} "
              f"p90 {tot[int(0.9*(len(tot)-1))] if tot else None}", flush=True)
    if bg is not None:
        bg.stop()


# ── interpolation ────────────────────────────────────────────────────────────

def _q(v, q):
    s = sorted(v)
    return s[min(len(s) - 1, int(round(q * (len(s) - 1))))] if s else None


def _fit(xs, ys, form):
    """Least squares for y = a + b*f(c). Forms: inv (1/c), log (ln c), lin (c)."""
    f = {"inv": lambda c: 1.0 / c, "log": math.log, "lin": lambda c: float(c)}[form]
    X = [f(x) for x in xs]
    n = len(X)
    mx, my = sum(X) / n, sum(ys) / n
    sxx = sum((x - mx) ** 2 for x in X)
    b = sum((x - mx) * (y - my) for x, y in zip(X, ys)) / sxx if sxx else 0.0
    a = my - b * mx
    return lambda c: a + b * f(c)


def _loo(xs, ys, form):
    err = 0.0
    for i in range(len(xs)):
        g = _fit(xs[:i] + xs[i + 1:], ys[:i] + ys[i + 1:], form)
        err += (g(xs[i]) - ys[i]) ** 2
    return err


def fit(path, q=0.5, boot=300, seed=11, phases=("total", "cp.work", "cloneRootfs", "waitGuestReady", "startVM")):
    """For every phase and burst size k: fit the phase quantile against cores,
    predict at prod's 48 with a bootstrap 95% interval, and check it against
    prod's measured value at the same k. A phase passes the fidelity gate when
    prod's value falls inside the interval or within 25% of the prediction."""
    P = json.load(open(os.path.join(HERE, "prod_profile.json")))
    by_k, by_reflink = P["phase_ms_by_overlap_k"], P.get("cp_ms_by_inflight_reflinks", {})

    def prod_ref(ph, k, qk):
        """Like-for-like prod reference, or None when prod never runs in that
        regime. The twin's k is k SIMULTANEOUS creates. For the reflink phases,
        prod's comparable quantity is reflinks truly in flight together (prod:
        87% solo, 0.3% 4+); for everything else only the solo case (k=1) is
        unambiguous — prod's '±2.5 s overlap' is not simultaneity, and treating
        it as such produced a false MISMATCH on the first fit."""
        if ph in ("cp", "cp.work"):
            if k <= 4 and str(k) in by_reflink:
                return by_reflink[str(k)].get(qk)
            return None
        if k == 1:
            return (by_k.get("1") or by_k.get(1) or {}).get(ph, {}).get(qk)
        return None
    cells = {}
    for line in open(path):
        if not line.strip():
            continue
        e = json.loads(line)
        if e.get("kind") != "surface":
            continue
        s = e["summary"]
        cells.setdefault((s["cores"], s["k"]), []).extend(e["perf"].values())
    rng = random.Random(seed)
    qk = "p50" if q == 0.5 else "p90"
    out, rows = {}, []
    for ph in phases:
        for k in sorted({k for _, k in cells}):
            cs = sorted(c for c, kk in cells if kk == k)
            if len(cs) < 3:
                continue
            ys = [_q([d[ph] for d in cells[(c, k)] if ph in d], q) for c in cs]
            if any(y is None for y in ys):
                continue
            form = min(("inv", "log", "lin"), key=lambda f: _loo(cs, ys, f))
            pred = _fit(cs, ys, form)(PROD_CORES)
            bs = []
            for _ in range(boot):
                yb = []
                for c in cs:
                    v = [d[ph] for d in cells[(c, k)] if ph in d]
                    yb.append(_q([v[rng.randrange(len(v))] for _ in v], q))
                bs.append(_fit(cs, yb, form)(PROD_CORES))
            bs.sort()
            lo, hi = bs[int(0.025 * boot)], bs[int(0.975 * boot)]
            prod = prod_ref(ph, k, qk)
            ok = None if prod is None else bool(lo <= prod <= hi or (prod > 0 and abs(pred - prod) / prod <= 0.25))
            out[(ph, k)] = {"form": form, "pred": pred, "ci": [lo, hi], "prod": prod, "fidelity": ok,
                            "by_c": dict(zip(cs, ys))}
            rows.append((ph, k, cs, ys, form, pred, lo, hi, prod, ok))
    print(f"quantile {qk}; predicted at c={PROD_CORES} vs prod measured at the same overlap k\n")
    for ph, k, cs, ys, form, pred, lo, hi, prod, ok in rows:
        print(f"{ph:15s} k={k:<2d} " + " ".join(f"c{c}={y:<6.0f}" for c, y in zip(cs, ys)) +
              f" {form:3s} pred {pred:6.0f} [{lo:6.0f},{hi:6.0f}] prod {prod if prod is not None else '-':>6} "
              f"{'stress (no prod ref)' if ok is None else 'OK' if ok else 'MISMATCH'}")
    allc = sorted({c for (c, _k) in cells})
    gated = [r for r in rows if r[9] is not None]
    passed = sum(1 for r in gated if r[9])
    return {"quantile": qk, "cores": allc, "pass": passed, "total": len(gated),
            "note": f"{passed}/{len(gated)} gated phase×burst cells pass ({qk}); twin fitted on EPYC 8324P at c∈{allc}, "
                    f"extrapolated to prod's 48 cores, compared like-for-like (reflink phases vs prod reflinks truly in "
                    f"flight; other phases at k=1). Cells beyond prod's observed regime are stress points, not gated.",
            "rows": [{"phase": ph, "k": k, "by_c": {str(c): y for c, y in zip(cs, ys)}, "form": form, "pred": pred,
                      "ci": [lo, hi], "prod": prod, "fidelity": ok}
                     for ph, k, cs, ys, form, pred, lo, hi, prod, ok in rows]}


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    lad = sub.add_parser("ladder")
    lad.add_argument("--host", default="epyc")
    lad.add_argument("--cores", default="4,8,16,24,32")
    lad.add_argument("--minutes", type=int, default=12)
    lad.add_argument("--intensity", default="per-core", help="'per-core' (= cores/48) or a number")
    lad.add_argument("--template", default="kortix-twin")
    lad.add_argument("--shape", default="4,8192,20")
    lad.add_argument("--hold", type=float, default=20.0)
    lad.add_argument("--seed", type=int, default=0)
    sf = sub.add_parser("surface")
    sf.add_argument("--host", default="epyc")
    sf.add_argument("--cores", default="8,16,24,32")
    sf.add_argument("--ks", default="1,2,4,8,16")
    sf.add_argument("--samples", type=int, default=24, help="target sandboxes per (c,k) cell")
    sf.add_argument("--template", default="kortix-twin")
    sf.add_argument("--shape", default="4,8192,20")
    ch = sub.add_parser("churn")
    ch.add_argument("--host", default="epyc")
    ch.add_argument("--blocks", type=int, default=1)
    ch.add_argument("--minutes", type=int, default=8)
    ch.add_argument("--pool", type=int, default=12)
    ch.add_argument("--stops-per-min", type=float, default=4.4)
    ch.add_argument("--template", default="kortix-twin")
    ch.add_argument("--shape", default="4,8192,20")
    f = sub.add_parser("fit")
    f.add_argument("ledger")
    f.add_argument("--q", type=float, default=0.5)
    f.add_argument("--out", help="write the fidelity table as JSON (the panel's twin card)")
    a = ap.parse_args()
    if a.cmd == "fit":
        res = fit(a.ledger, q=a.q)
        if a.out:
            json.dump(res, open(a.out, "w"))
        return
    t = BenchTarget()
    led = Ledger()
    from ascent.adapters.platinum_live import reap_bench_sandboxes
    reaped = reap_bench_sandboxes(t)
    if reaped:
        print(f"janitor: deleted {len(reaped)} abandoned bench sandboxes", flush=True)
    shape = tuple(int(x) for x in a.shape.split(","))
    if a.cmd == "surface":
        ks = [int(x) for x in a.ks.split(",")]
        surface(t, a.host, [int(x) for x in a.cores.split(",")], ks,
                {k: max(1, math.ceil(a.samples / k)) for k in ks}, a.template, shape, led)
        return
    if a.cmd == "churn":
        churn_ab(t, a.host, a.blocks, a.minutes, a.template, shape, a.pool, a.stops_per_min, led)
        return
    try:
        for c in (int(x) for x in a.cores.split(",")):
            inten = c / PROD_CORES if a.intensity == "per-core" else float(a.intensity)
            s, perf = run(t, a.host, c, a.minutes, inten, a.template, shape, a.hold, led, seed=a.seed)
            tot = sorted(d.get("total", 0) for d in perf.values())
            print(f"c={s['cores']:>2} x{inten:.2f}: {s['verified']}/{s['n']} verified  client p50 {s['ready_p50']} p95 {s['ready_p95']}  "
                  f"host total p50 {tot[len(tot)//2] if tot else None}  perf n={len(perf)}  leaks {len(s['leaks'])}", flush=True)
    finally:
        set_cores(a.host, 0)


if __name__ == "__main__":
    main()
