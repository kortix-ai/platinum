"""Load over time and under failure (LOAD.md §3 E): L16 soak, L17 chaos, L18 lifecycle churn.

DESTRUCTIVE. These fill a host, restart its agent, swap the control plane, kill VMMs, slow
S3 and the database and cut the host off from the CP. They run only on a target that allows
"destructive" and names its hosts (the bench twin, the load lane), never on prod, and only
under that target's lock (twin-run / lane-run).

  load.soak              prod's mix at 1× for GIGA_LOAD_SOAK_S (twin 20 min, lane 6 h): per-op
                         latency per hour, and every minute the resources a leak shows in
                         (CP RSS/heap/FDs/threads, DB connections, host-agent and edge RSS/
                         threads/FDs, VMMs, zombie VMMs, leftover VM dirs, S3 objects of
                         deleted boxes, guest clock skew, IP/VMM agreement). A resource whose
                         growth the live boxes do not explain (OLS slope CI excludes 0 and the
                         growth is material) fails.
  load.chaos             prod's mix at 1×, then ONE fault per phase (GIGA_CHAOS_FAULTS, default
                         a,b,c,d,e,f): user-visible results before / during / after, time to
                         recover, orphaned claims, stuck boxes, state of boxes resumed after,
                         and proof the environment is restored (chaos.restored).
  load.lifecycle_churn   N boxes each looping create → use → stop → resume → pause → resume →
                         fork → delete for GIGA_LOAD_CHURN_S, with the invariants checked every
                         minute (no box stuck in a transitional state > 120 s, VMMs == running
                         rows, no IP reused while claimed) and at the end (billed running
                         seconds ≈ observed, deleted boxes' host dirs and S3 objects gone).
"""
from __future__ import annotations

import concurrent.futures as cf
import math
import os
import random
import re
import subprocess
import threading
import time
import urllib.parse

import chaos
import checks_startkind as sk
import gutil
import loadkit as lk
import loadmix as lm
from core import Fail, Skip, StateLoss, check

# ----------------------------------------------------------------------------- guard


destructive_target = lm.load_target


# ----------------------------------------------------------------------------- statistics

_T975 = {1: 12.71, 2: 4.30, 3: 3.18, 4: 2.78, 5: 2.57, 6: 2.45, 7: 2.36, 8: 2.31, 9: 2.26, 10: 2.23, 12: 2.18,
         15: 2.13, 20: 2.09, 25: 2.06, 30: 2.04, 40: 2.02, 60: 2.00, 120: 1.98}


def t975(df):
    if df <= 0:
        return float("inf")
    for k in sorted(_T975):
        if df <= k:
            return _T975[k]
    return 1.96


def _solve3(a, b):
    """Solve the 3×3 system a·x = b (Gauss-Jordan); None if singular."""
    m = [row[:] + [b[i]] for i, row in enumerate(a)]
    for c in range(3):
        p = max(range(c, 3), key=lambda r: abs(m[r][c]))
        if abs(m[p][c]) < 1e-12:
            return None
        m[c], m[p] = m[p], m[c]
        for r in range(3):
            if r != c:
                f = m[r][c] / m[c][c]
                m[r] = [x - f * y for x, y in zip(m[r], m[c])]
    return [m[i][3] / m[i][i] for i in range(3)]


def growth(ts_h, ys, live):
    """Least squares y = a + b·t + c·live. Returns b (per hour) with its 95% CI, the growth over
    the run the b term explains, and n. With constant `live` it falls back to y = a + b·t."""
    n = len(ys)
    if n < 6:
        return {"n": n, "slope_per_h": None}
    use_live = len(set(live)) > 1
    xs = [[1.0, t, float(l)] for t, l in zip(ts_h, live)] if use_live else [[1.0, t, 0.0] for t in ts_h]
    k = 3 if use_live else 2
    xtx = [[sum(x[i] * x[j] for x in xs) for j in range(3)] for i in range(3)]
    if not use_live:
        xtx[2][2] = 1.0
    xty = [sum(x[i] * y for x, y in zip(xs, ys)) for i in range(3)]
    beta = _solve3(xtx, xty)
    if beta is None:
        return {"n": n, "slope_per_h": None}
    res = [y - sum(bi * xi for bi, xi in zip(beta, x)) for x, y in zip(xs, ys)]
    s2 = sum(r * r for r in res) / max(1, n - k)
    # (X'X)^-1[1][1] via solving X'X·v = e1
    v = _solve3(xtx, [0.0, 1.0, 0.0])
    se = math.sqrt(max(0.0, s2 * (v[1] if v else 0.0)))
    tq = t975(n - k)
    span = max(ts_h) - min(ts_h)
    return {"n": n, "slope_per_h": round(beta[1], 4), "ci": [round(beta[1] - tq * se, 4), round(beta[1] + tq * se, 4)],
            "growth_over_run": round(beta[1] * span, 3), "per_live_box": round(beta[2], 4) if use_live else None,
            "first": ys[0], "last": ys[-1]}


# Material growth: the slope's CI must exclude 0 AND the growth over the run exceed this.
LEAK_FLOORS = {"cp_rss_mb": 64, "cp_heap_mb": 64, "cp_fds": 32, "cp_threads": 8, "db_conns": 4,
               "agent_rss_mb": 64, "agent_fds": 32, "agent_threads": 16, "edge_rss_mb": 64, "edge_fds": 32,
               "vm_dirs_extra": 4, "s3_objects_deleted": 1}


def leak_verdicts(samples, keys):
    out, leaks = {}, []
    if not samples:
        return out, leaks
    t0 = samples[0]["t"]
    for k in keys:
        pts = [(s["t"], s[k], s.get("live", 0)) for s in samples if isinstance(s.get(k), (int, float))]
        if len(pts) < 6:
            continue
        g = growth([(t - t0) / 3600.0 for t, _, _ in pts], [y for _, y, _ in pts], [l for _, _, l in pts])
        out[k] = g
        if g.get("slope_per_h") is None:
            continue
        floor = LEAK_FLOORS.get(k, 0)
        if g["ci"][0] > 0 and g["growth_over_run"] > floor:
            leaks.append(f"{k} +{g['growth_over_run']} over the run (slope {g['slope_per_h']}/h, CI {g['ci']})")
    return out, leaks


# ----------------------------------------------------------------------------- resource probes

HOST_PROBE = r"""
a=$(systemctl show -p MainPID --value platinum-host-agent); e=$(systemctl show -p MainPID --value platinum-edge-proxy)
for p in "$a" "$e"; do
  if [ -n "$p" ] && [ "$p" != 0 ] && [ -d /proc/$p ]; then
    printf 'P %s %s %s\n' "$(awk '/^VmRSS/{print $2}' /proc/$p/status)" "$(awk '/^Threads/{print $2}' /proc/$p/status)" "$(ls /proc/$p/fd | wc -l)"
  else echo 'P - - -'; fi
done
n=0; d=""; for f in /proc/[0-9]*/comm; do c=$(timeout 0.1 cat $f 2>/dev/null) || continue
  case "$c" in cloud-hyperviso*) n=$((n+1)); s=$(timeout 0.2 awk '/^State:/{print $2; exit}' ${f%/comm}/status 2>/dev/null)
    [ "$s" = D ] && d="$d ${f%/comm}";; esac; done
echo "CH $n${d:+ D$d}"
echo "VMDIRS $(ls /var/platinum/data/vms 2>/dev/null | grep -c ^sbx_)"
echo "TAPS $(ls /sys/class/net | grep -c ^pt-tap)"
"""


def host_probe(host):
    out = chaos.host_run(host, HOST_PROBE, timeout=90)
    s, procs = {}, []
    for line in out.splitlines():
        f = line.split()
        if not f:
            continue
        if f[0] == "P":
            procs.append(f[1:4])
        elif f[0] == "CH":
            s["vmms"] = int(f[1])
            s["d_state_pids"] = [p.split("/")[-1] for p in f[2:] if p.startswith(("D", "/"))]
            s["d_state_pids"] = [x for x in s["d_state_pids"] if x and x != "D"]
        elif f[0] == "VMDIRS":
            s["vm_dirs"] = int(f[1])
        elif f[0] == "TAPS":
            s["taps"] = int(f[1])
    for name, p in zip(("agent", "edge"), procs):
        if p[0] != "-":
            s[f"{name}_rss_mb"], s[f"{name}_threads"], s[f"{name}_fds"] = int(p[0]) // 1024, int(p[1]), int(p[2])
    return s


MEM_LINE = re.compile(r"\[mem\] rss=([\d.]+) GB .*?heapUsed=([\d.]+) GB")


def cp_probe(ctx, unit):
    s = {}
    port = urllib.parse.urlparse(ctx.t.api).port or 3000
    try:
        out = chaos.cp_run(ctx, f"ss -ltnpH 'sport = :{port}'", timeout=20)
        pids = sorted(set(re.findall(r"pid=(\d+)", out)))
        if pids:
            p = pids[0]
            st = chaos.cp_run(ctx, f"awk '/^VmRSS|^Threads/{{print $2}}' /proc/{p}/status; ls /proc/{p}/fd | wc -l", timeout=20).split()
            if len(st) >= 3:
                s["cp_rss_mb"], s["cp_threads"], s["cp_fds"] = int(st[0]) // 1024, int(st[1]), int(st[2])
        mem = chaos.cp_run(ctx, f"journalctl -u '{unit}' --since '-5min' --no-pager -o cat | grep -F '[mem]' | tail -1", timeout=30)
        m = MEM_LINE.search(mem)
        if m:
            s["cp_heap_mb"] = round(float(m.group(2)) * 1024)
        rows = chaos.db(ctx, "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database()")
        if rows:
            s["db_conns"] = int(rows[0][0])
    except Skip:
        pass
    return s


S3_COUNT_TS = r"""
import { S3Client } from "bun";
const ep = process.env.PT_S3_ENDPOINT ?? "";
const c = new S3Client({ accessKeyId: process.env.PT_S3_ACCESS_KEY, secretAccessKey: process.env.PT_S3_SECRET_KEY,
  endpoint: ep.includes("://") ? ep : `https://${ep}`, region: process.env.PT_S3_REGION, bucket: process.env.PT_S3_BUCKET });
const P = (process.env.PT_S3_PREFIX ?? "").replace(/\/+$/, ""); const pre = P ? P + "/" : "";
for (const sid of (await Bun.stdin.text()).split("\n").map((s) => s.trim()).filter(Boolean)) {
  let n = 0, token: string | undefined;
  try {
    do { const r: any = await c.list({ prefix: `${pre}vms/${sid}/`, continuationToken: token, maxKeys: 1000 });
         n += (r.contents ?? []).length; token = r.isTruncated ? r.nextContinuationToken : undefined; } while (token);
    console.log(sid, n);
  } catch (e: any) { console.log(sid, "ERR"); }
}
"""


def s3_objects(ctx, sids):
    """{sid: object count under the box's own S3 prefix (<prefix>/vms/<sid>/)}: its manifests
    and sidecars, not the shared CAS chunks. Read-only LIST with the CP's own credentials."""
    if not sids:
        return {}
    bun = ctx.t.meta.get("cp_bun") or "$(command -v bun || ls /opt/bun-*/bun | tail -1)"
    cmd = ("mkdir -p /root/giga-lt && cat > /root/giga-lt/s3count.ts <<'TS'\n" + S3_COUNT_TS + "\nTS\n"
           "set -a; . /etc/platinum/control-plane.env 2>/dev/null || . /etc/platinum.env; set +a; "
           f"printf '%s\\n' {' '.join(sids)} | timeout 300 {bun} /root/giga-lt/s3count.ts")
    out = chaos.cp_run(ctx, cmd, timeout=330)
    res = {}
    for line in out.splitlines():
        f = line.split()
        if len(f) == 2 and f[0].startswith("sbx_") and f[1].isdigit():
            res[f[0]] = int(f[1])
    return res


def vm_dirs_left(ctx, sids):
    """Deleted boxes whose VM directory is still on a host."""
    if not sids:
        return []
    left = []
    for h in lm.hosts_of(ctx):
        out = chaos.host_run(h, "cd /var/platinum/data/vms 2>/dev/null && ls -d " + " ".join(sids) + " 2>/dev/null", timeout=60)
        left += [x for x in out.split() if x.startswith("sbx_")]
    return sorted(set(left))


def guest_skew(pool, n=3):
    skews = []
    for _ in range(n):
        b = pool.checkout("running")
        if not b:
            break
        try:
            t1 = time.time()
            code, r, _ = b.org.req("POST", f"/v1/sandboxes/{b.sid}/exec", {"cmd": "date +%s.%N", "timeout_ms": 10000},
                                   timeout=30, retry_503=False)
            t2 = time.time()
            out = (r.get("result") or r) if isinstance(r, dict) else {}
            if code == 200:
                skews.append(abs(float(str(out.get("stdout", "0")).strip() or 0) - (t1 + t2) / 2))
        except (ValueError, TypeError):
            pass
        finally:
            pool.release(b)
    return round(max(skews), 3) if skews else None


ALIVE = ("running", "starting", "stopping", "resuming", "migrating", "restoring", "pausing", "creating", "paused")


def ip_vmm_agreement(ctx, run_id=None):
    """Compare every host's VMM scopes with the CP's rows: a VMM with no live row (leaked VM),
    a running row with no VMM (phantom), two VMMs on one guest IP. Whole host, not just this
    run: a leak is a leak whoever caused it."""
    rows = chaos.db(ctx, "SELECT s.id, s.state, coalesce(s.internal_ip, ''), coalesce(h.public_ip, ''), coalesce(s.metadata->>'giga_run', '') "
                         "FROM sandboxes s LEFT JOIN hosts h ON h.id = s.host_id WHERE s.deleted_at IS NULL AND s.state <> 'deleted'")
    by_sid = {r[0]: r for r in rows}
    vmms = {}
    for h in lm.hosts_of(ctx):
        for sid, (unit, ip, active) in chaos.vmm_units(h).items():
            vmms[sid] = (h[0], ip, active)
    leaked = [sid for sid in vmms if sid not in by_sid or by_sid[sid][1] not in ALIVE]
    phantom = [r[0] for r in rows if r[1] == "running" and r[0] not in vmms]
    ips = {}
    for sid, (h, ip, _) in vmms.items():
        if ip:
            ips.setdefault((h, ip), []).append(sid)
    dup = {f"{h}:{ip}": s for (h, ip), s in ips.items() if len(s) > 1}
    claim = {}
    for r in rows:
        if r[2] and r[1] not in ("failed", "failed-start"):
            claim.setdefault((r[3], r[2]), []).append(r[0])
    dup_rows = {f"{h}:{ip}": s for (h, ip), s in claim.items() if len(s) > 1}
    return {"vmms": len(vmms), "running_rows": sum(1 for r in rows if r[1] == "running"),
            "leaked_vmms": leaked, "phantom_running": phantom, "dup_vmm_ip": dup, "dup_claimed_ip": dup_rows}


class Sampler:
    """Every `every_s`: CP, DB, every host, live boxes, guest skew, IP/VMM agreement; every
    `s3_every` samples, S3 objects left by the boxes this run already deleted."""

    def __init__(self, ctx, pool, every_s=60, s3_every=10, unit=None):
        self.ctx, self.pool, self.every = ctx, pool, every_s
        self.s3_every, self.unit = s3_every, unit or ctx.t.meta.get("cp_unit") or "platinum-bench-cp"
        self.samples, self.agreement = [], []
        self._stop = threading.Event()
        self._th = None
        self.d_seen = {}

    def one(self, n):
        s = {"t": time.time(), "live": self.pool.live_count(), "running": self.pool.running_count()}
        s.update(cp_probe(self.ctx, self.unit))
        hp = [host_probe(h) for h in lm.hosts_of(self.ctx)]
        for k in ("agent_rss_mb", "agent_threads", "agent_fds", "edge_rss_mb", "edge_fds", "vmms", "vm_dirs", "taps"):
            vals = [x[k] for x in hp if isinstance(x.get(k), int)]
            if vals:
                s[k] = max(vals) if k.startswith(("agent", "edge")) else sum(vals)
        # a VMM is a zombie when it sits in D state in two samples a minute apart
        d_now = {p for x in hp for p in x.get("d_state_pids", [])}
        s["zombie_vmms"] = len(d_now & set(self.d_seen.get("last", set())))
        self.d_seen["last"] = d_now
        s["vm_dirs_extra"] = max(0, (s.get("vm_dirs") or 0) - s["live"])
        s["skew_s"] = guest_skew(self.pool)
        try:
            a = ip_vmm_agreement(self.ctx)
            s.update(leaked_vmms=len(a["leaked_vmms"]), phantom_running=len(a["phantom_running"]),
                     dup_ips=len(a["dup_vmm_ip"]) + len(a["dup_claimed_ip"]))
            self.agreement.append({"t": s["t"], **a})
        except Exception as e:  # noqa: BLE001
            s["agreement_error"] = str(e)[:120]
        if n % self.s3_every == 0:
            gone = [g["sid"] for g in self.pool.gone if time.time() - g["deleted"] > 300]
            if gone:
                cnt = s3_objects(self.ctx, gone[-200:])
                s["s3_objects_deleted"] = sum(cnt.values())
                s["s3_deleted_boxes_with_objects"] = sum(1 for v in cnt.values() if v)
        self.samples.append(s)

    def _loop(self):
        n = 0
        while not self._stop.is_set():
            t = time.time()
            try:
                self.one(n)
            except Exception as e:  # noqa: BLE001 — a probe failing must not stop the soak
                self.samples.append({"t": t, "probe_error": f"{type(e).__name__}: {e}"[:200]})
            n += 1
            self._stop.wait(max(1.0, self.every - (time.time() - t)))

    def __enter__(self):
        self._th = threading.Thread(target=self._loop, daemon=True)
        self._th.start()
        return self

    def __exit__(self, *exc):
        self._stop.set()
        if self._th:
            self._th.join(timeout=600)
        return False


# ----------------------------------------------------------------------------- L16 soak

@check("load.soak", "load", kind="perf", cost="destructive")
def soak(ctx):
    """Prod's mix at 1× for hours with the full lifecycle; resources sampled every minute.
    Fails on a leak the live boxes do not explain, a zombie VMM, a leaked or phantom VM, a
    guest clock off by more than 1 s, last-hour p99 above 1.2× the first hour's, or hard
    errors above 0.1%."""
    destructive_target(ctx)
    duration = int(lk.scale(ctx, "soak_s", 1200, 21600))
    rate_x = float(lk.scale(ctx, "soak_x", 1.0, 1.0))
    every = int(lk.scale(ctx, "soak_sample_s", 60, 60))
    path = lk.load_dir(ctx, "soak")
    with lk.Orgs(ctx) as orgs:
        pool = lm.Pool(ctx, orgs, seed=f"{ctx.run_id}-soak")
        try:
            rr, rl = lm.reserve_targets(rate_x, remote_fraction=pool.remote_fraction)
            size = int(lk.scale(ctx, "soak_pool", 12, 32)) + rr + rl
            pool.fill(size)
            pool.start_stopper(rl, rr)
            time.sleep(min(90, duration / 10))
            with lk.Telemetry(ctx, path.replace(".jsonl", "-telemetry.jsonl")) as tm, \
                    Sampler(ctx, pool, every_s=every) as sm:
                summ, rows, harn = lm.run_mix(ctx, pool, rate_x, duration, seed=f"{ctx.run_id}-soak")
            lk.save_rows(rows, path)
        finally:
            pool.close()
    samples = [s for s in sm.samples if "probe_error" not in s]
    keys = ["cp_rss_mb", "cp_heap_mb", "cp_fds", "cp_threads", "db_conns", "agent_rss_mb", "agent_threads", "agent_fds",
            "edge_rss_mb", "edge_fds", "vm_dirs_extra", "s3_objects_deleted"]
    slopes, leaks = leak_verdicts(samples, keys)
    # p99 per op in the first vs the last hour (or third, on a short run)
    t0 = min((r["intended"] for r in rows), default=0)
    span = (max((r["end"] for r in rows), default=t0) - t0)
    win = 3600.0 if span >= 3 * 3600 else span / 3
    first = [r for r in rows if r.get("ok") and t0 + min(60, win / 4) <= r["intended"] < t0 + win]
    last = [r for r in rows if r.get("ok") and r["intended"] >= t0 + span - win]
    p99s = {}
    drift = []
    for op in sorted({r["op"] for r in rows}):
        a = [r["ms"] for r in first if r["op"] == op]
        b = [r["ms"] for r in last if r["op"] == op]
        if len(a) >= 20 and len(b) >= 20:
            pa, pb = lk.pct(a, 99), lk.pct(b, 99)
            p99s[op] = {"first": pa, "last": pb, "ratio": round(pb / max(pa, 1e-9), 2)}
            if pb > 1.2 * pa:
                drift.append(f"{op} p99 {pa}→{pb} ms")
    zombies = max((s.get("zombie_vmms", 0) for s in samples), default=0)
    leaked = max((s.get("leaked_vmms", 0) for s in samples), default=0)
    phantom_runs = [s.get("phantom_running", 0) for s in samples]
    phantom = max((min(a, b) for a, b in zip(phantom_runs, phantom_runs[1:])), default=0)  # two samples in a row
    skew = max((s["skew_s"] for s in samples if isinstance(s.get("skew_s"), (int, float))), default=None)
    ctx.metric("summary", summ)
    ctx.metric("side", lm.side_summary(pool))
    ctx.metric("telemetry", tm.summary)
    ctx.metric("slopes", slopes)
    ctx.metric("p99_first_vs_last", p99s)
    ctx.metric("samples", len(samples))
    ctx.metric("max", {"zombie_vmms": zombies, "leaked_vmms": leaked, "phantom_running": phantom, "skew_s": skew,
                       "dup_ips": max((s.get("dup_ips", 0) for s in samples), default=0)})
    lk.save_rows(sm.samples, path.replace(".jsonl", "-resources.jsonl"))
    for op, v in summ["ops"].items():
        for ms in [r["ms"] for r in rows if r["op"] == op and r.get("ok")][:500]:
            ctx.time(op, ms)
    ctx.note(f"soak {duration}s at {rate_x}x: {summ['ok_per_s']} ok/s, errors {summ['error_rate']:.2%}, "
             f"harness {summ['harness_share']:.2%}, leaks {len(leaks)}, zombies {zombies}, skew {skew}")
    if summ["harness_share"] > 0.01:
        raise Skip(f"INVALID: the harness could not serve {summ['harness_share']:.1%} of arrivals (pool too small)")
    bad = []
    if summ["error_rate"] > 0.001:
        top = {op: v["errors"] for op, v in summ["ops"].items() if v["error_n"]}
        bad.append(f"hard errors {summ['error_rate']:.2%} > 0.1%: {str(top)[:300]}")
    bad += [f"leak: {l}" for l in leaks]
    if zombies:
        bad.append(f"{zombies} zombie VMM(s) (D state in two samples a minute apart)")
    if leaked:
        bad.append(f"{leaked} VMM(s) running with no live row")
    if phantom:
        bad.append(f"{phantom} box(es) 'running' with no VMM, in two samples in a row")
    if skew is not None and skew > 1.0:
        bad.append(f"guest clock skew {skew}s > 1 s")
    bad += [f"latency drift: {d}" for d in drift]
    if bad:
        raise Fail("; ".join(bad)[:1400])


# ----------------------------------------------------------------------------- L17 chaos

RETRYABLE = (0, 429, 502, 503, 504)   # 0 = the connection itself failed, which a client retries


def _window(rows, t0, t1):
    rs = [r for r in rows if t0 <= r["intended"] < t1]
    ok = sum(1 for r in rs if r.get("ok"))
    shed = sum(1 for r in rs if r.get("shed"))
    errs = [r for r in rs if not r.get("ok") and not r.get("shed")]
    hard = [r for r in errs if r.get("code") not in RETRYABLE]
    kinds = {}
    for r in errs:
        k = f"{r.get('op')}:{r.get('code')}:{str(r.get('error', ''))[:60]}"
        kinds[k] = kinds.get(k, 0) + 1
    return {"n": len(rs), "ok": ok, "shed": shed, "errors": len(errs), "non_retryable": len(hard),
            "error_kinds": dict(sorted(kinds.items(), key=lambda kv: -kv[1])[:8]),
            "p99_ms": lk.pct([r["ms"] for r in rs if r.get("ok")], 99)}


def _recovery_s(rows, t_end, base_rate):
    """Seconds after the fault ended until a 10 s window's error rate is back to baseline + 1%."""
    t = t_end
    last = max((r["intended"] for r in rows), default=t_end)
    while t < last:
        w = [r for r in rows if t <= r["intended"] < t + 10]
        if w:
            er = sum(1 for r in w if not r.get("ok") and not r.get("shed")) / len(w)
            if er <= base_rate + 0.01:
                return round(t - t_end, 1)
        t += 5
    return None


def _stuck(pool, ctx):
    rows = chaos.db(ctx, f"SELECT id, state FROM sandboxes WHERE metadata->>'giga_run' = '{ctx.run_id}' "
                         "AND deleted_at IS NULL")
    return [f"{r[0]}:{r[1]}" for r in rows if r[1] in lm.TRANSITIONAL]


def _verify_some(pool, n=6):
    """Start or exec a sample of pool boxes and check the same-machine state survived."""
    lost, probe_errors, done = [], [], 0
    for _ in range(n):
        b = pool.checkout("running")
        if not b:
            break
        try:
            if b.sha:
                lk.verify_state(b.org, b.sid, b.sha, b.pid, "after the fault")
                done += 1
        except Fail as e:
            (lost if isinstance(e, StateLoss) else probe_errors).append(f"{b.sid}: {e}"[:200])
        finally:
            pool.release(b)
    return done, lost, probe_errors


FAULTS = {
    "a": lambda ctx, pool, small: chaos.AgentRestart(ctx, lm.hosts_of(ctx)[0]),
    "b": lambda ctx, pool, small: chaos.CpBlueGreen(ctx, hold_s=20 if small else 60),
    "c": lambda ctx, pool, small: chaos.KillVmm(ctx, (pool.checkout("running") or _no_box()).sid),
    "d": lambda ctx, pool, small: chaos.S3Degrade(ctx, duration_s=120 if small else 300),
    "e": lambda ctx, pool, small: chaos.DbLatency(ctx, duration_s=90 if small else 180),
    "f": lambda ctx, pool, small: chaos.CpLinkDrop(ctx, duration_s=30),
}


def _no_box():
    raise Fail("chaos: no running pool box to kill")


@check("load.chaos", "load", kind="perf", cost="destructive")
def chaos_check(ctx):
    """Prod's mix at 1× with one fault per phase (a agent restart, b CP blue-green, c VMM kill,
    d S3 slow/lossy, e DB +20 ms, f host↔CP cut 30 s). Each phase: 60 s before, the fault, 120 s
    after. Pass: (b) zero failed user requests; (a)(f) only retryable errors and nothing stuck
    or orphaned 2 min later; (c) the killed box leaves 'running' and nothing else is touched;
    (d)(e) degraded but correct (no state loss, only retryable errors). The environment must
    be restored after every phase."""
    destructive_target(ctx)
    small = ctx.t.meta.get("load_scale") != "large"
    faults = [f.strip() for f in os.environ.get("GIGA_CHAOS_FAULTS", "a,b,c,d,e,f").split(",") if f.strip() in FAULTS]
    before, after = int(lk.scale(ctx, "chaos_before_s", 60, 60)), int(lk.scale(ctx, "chaos_after_s", 120, 120))
    path = lk.load_dir(ctx, "chaos")
    phases, problems = [], []
    # Read-only preflight first: a fault that cannot run here is skipped before any load starts.
    pre = {}
    for key in faults:
        if key == "c":
            continue
        try:
            FAULTS[key](ctx, None, small).preflight()
        except Skip as e:
            pre[key] = str(e)
    for key, why in pre.items():
        phases.append({"fault": key, "skipped": f"preflight: {why}", "verdict": "skip"})
    faults = [k for k in faults if k not in pre]
    before_check = chaos.restored(ctx, settle_s=30)
    if any(v != "ok" for v in before_check.values()):
        raise Skip(f"the environment is not clean before chaos: {before_check}")
    with lk.Orgs(ctx) as orgs:
        pool = lm.Pool(ctx, orgs, seed=f"{ctx.run_id}-chaos")
        try:
            rr, rl = lm.reserve_targets(1.0, remote_fraction=pool.remote_fraction)
            pool.fill(int(lk.scale(ctx, "chaos_pool", 10, 24)) + rr + rl)
            pool.start_stopper(rl, rr)
            time.sleep(45)
            for key in faults:
                ph = {"fault": key}
                fault_box = None
                rows_box = []
                stop_traffic = threading.Event()

                planned = {"a": 30, "b": 120 + (20 if small else 60), "c": 30, "d": 120 if small else 300,
                           "e": 90 if small else 180, "f": 30}[key]

                def traffic():
                    # one open loop per phase, long enough to cover before + fault + after
                    est = before + after + planned + 30
                    s, rows, harn = lm.run_mix(ctx, pool, 1.0, est, seed=f"{ctx.run_id}-chaos-{key}")
                    rows_box.extend(rows)
                th = threading.Thread(target=traffic, daemon=True)
                t_start = time.time()
                th.start()
                time.sleep(before)
                f = FAULTS[key](ctx, pool, small)
                if key == "c":
                    fault_box = f.sid
                try:
                    with f:
                        pass
                except Skip as e:
                    ph["skipped"] = str(e)
                except Fail as e:
                    ph["inject_error"] = str(e)[:300]
                ph.update(f.report())
                if key == "c" and fault_box:
                    for b in list(pool.boxes):
                        if b.sid == fault_box:
                            t_k = time.time()
                            st = None
                            while time.time() - t_k < 120:
                                code, bb, _ = b.org.req("GET", f"/v1/sandboxes/{b.sid}", timeout=20)
                                st = (bb or {}).get("state") if isinstance(bb, dict) else None
                                if st and st != "running":
                                    break
                                time.sleep(1)
                            ph["killed_box_state"] = st
                            ph["killed_box_detected_s"] = round(time.time() - t_k, 1) if st != "running" else None
                            pool.retire_later(b, "chaos kill")
                th.join(timeout=before + after + 900)
                t_end_fault = f.t_restored or time.time()
                rows = rows_box
                base = _window(rows, t_start + min(30, before / 2), f.t_inject or t_end_fault)
                during = _window(rows, f.t_inject or t_end_fault, t_end_fault)
                post = _window(rows, t_end_fault, t_end_fault + after)
                ph.update(before=base, during=during, after=post,
                          recovery_s=_recovery_s(rows, t_end_fault, base["errors"] / max(1, base["n"])))
                time.sleep(5)
                ph["stuck_boxes"] = _stuck(pool, ctx)
                if key == "a" and isinstance(f, chaos.AgentRestart):
                    time.sleep(max(0, 120 - (time.time() - t_end_fault)))
                    ph["orphaned_claims"] = f.orphaned_claims()
                ph["verified_after"], ph["state_lost"], ph["state_probe_errors"] = _verify_some(pool)
                ctx.metric("state_loss", ctx.metrics.get("state_loss", 0) + len(ph["state_lost"]))
                ph["restored"] = chaos.restored(ctx)
                lk.save_rows(rows, path.replace(".jsonl", f"-{key}.jsonl"))
                phases.append(ph)
                # verdict per fault
                p = []
                notok = {k: v for k, v in ph["restored"].items() if v != "ok"}
                if notok:
                    p.append(f"environment NOT restored: {notok}")
                if ph.get("inject_error"):
                    p.append(f"injection failed: {ph['inject_error']}")
                if ph.get("skipped"):
                    pass
                elif key == "b":
                    failed = during["errors"] + during["shed"] + post["errors"]
                    if failed:
                        p.append(f"{failed} failed user request(s) across the swap: {during['error_kinds'] or post['error_kinds']}")
                elif key in ("a", "f", "d", "e"):
                    if during["non_retryable"] + post["non_retryable"]:
                        p.append(f"non-retryable errors: {during['error_kinds'] or post['error_kinds']}")
                if ph["stuck_boxes"]:
                    p.append(f"stuck after the fault: {ph['stuck_boxes'][:5]}")
                if ph.get("orphaned_claims"):
                    p.append(f"{len(ph['orphaned_claims'])} orphaned claim(s) 2 min after the agent restart: "
                             f"{[c['op'] for c in ph['orphaned_claims']][:5]}")
                if ph["state_lost"]:
                    p.append(f"state lost after the fault: {ph['state_lost'][:2]}")
                if ph["state_probe_errors"]:
                    p.append(f"state verification failed after the fault: {ph['state_probe_errors'][:2]}")
                if key == "c" and ph.get("killed_box_state") == "running":
                    p.append("the killed box still reads 'running' 2 min later")
                if p:
                    problems.append(f"({key}) {f.name}: " + "; ".join(p))
                ph["verdict"] = "skip" if ph.get("skipped") else ("FAIL" if p else "pass")
                ctx.note(f"chaos {key} {f.name}: {ph['verdict']}; during {during['errors']} err / {during['n']}, "
                         f"after {post['errors']} err, recovery {ph['recovery_s']}s")
        finally:
            pool.close()
            final = chaos.restored(ctx)
    ctx.metric("phases", phases)
    ctx.metric("restored_final", final)
    ctx.metric("side", lm.side_summary(pool))
    if not phases or all(p.get("skipped") for p in phases):
        raise Skip("no fault could run on this target: " + "; ".join(str(p.get("skipped")) for p in phases)[:400])
    notok = {k: v for k, v in final.items() if v != "ok"}
    if notok:
        problems.append(f"environment NOT restored at the end: {notok}")
    if problems:
        raise Fail(" | ".join(problems)[:1400])


# ----------------------------------------------------------------------------- L18 lifecycle churn

class Invariants:
    """Every 15 s: this run's rows from the CP (a box in a transitional state > 120 s is
    stuck); every minute: VMMs vs rows (leaked, phantom, IP reuse; a violation must show in
    two checks in a row)."""

    def __init__(self, ctx, every_s=60):
        self.ctx, self.every = ctx, every_s
        self.trans = {}               # sid -> (state, since)
        self.stuck = {}
        self.agree, self.violations = [], []
        self._stop = threading.Event()
        self._th = None
        self._prev = None

    def _states(self):
        rows = chaos.db(self.ctx, f"SELECT id, state FROM sandboxes WHERE metadata->>'giga_run' = '{self.ctx.run_id}' "
                                  "AND deleted_at IS NULL")
        now = time.time()
        seen = set()
        for sid, st in rows:
            seen.add(sid)
            if st in lm.TRANSITIONAL:
                prev = self.trans.get(sid)
                if not prev or prev[0] != st:
                    self.trans[sid] = (st, now)
                elif now - prev[1] > 120 and sid not in self.stuck:
                    self.stuck[sid] = {"state": st, "since_s": round(now - prev[1])}
            else:
                self.trans.pop(sid, None)
        for sid in list(self.trans):
            if sid not in seen:
                self.trans.pop(sid, None)

    def _agreement(self):
        a = ip_vmm_agreement(self.ctx)
        cur = {"leaked": set(a["leaked_vmms"]), "phantom": set(a["phantom_running"]),
               "dup": set(a["dup_vmm_ip"]) | set(a["dup_claimed_ip"])}
        if self._prev:
            for k in cur:
                both = cur[k] & self._prev[k]
                if both:
                    self.violations.append({"t": time.time(), "kind": k, "items": sorted(both)[:10]})
        self._prev = cur
        self.agree.append({"t": time.time(), "vmms": a["vmms"], "running_rows": a["running_rows"],
                           **{k: len(v) for k, v in cur.items()}})

    def _loop(self):
        n = 0
        while not self._stop.is_set():
            try:
                self._states()
                if n % max(1, int(self.every // 15)) == 0:
                    self._agreement()
            except Exception as e:  # noqa: BLE001
                self.violations.append({"t": time.time(), "kind": "checker_error", "items": [str(e)[:160]]})
            n += 1
            self._stop.wait(15)

    def __enter__(self):
        self._th = threading.Thread(target=self._loop, daemon=True)
        self._th.start()
        return self

    def __exit__(self, *exc):
        self._stop.set()
        if self._th:
            self._th.join(timeout=120)
        return False


def _wait_running(org, sid, timeout=300):
    org.wait_state(sid, {"running"}, timeout=timeout, step=0.2)


def _churn_box(ctx, org, rng, end, rows, lock, ledger, k):
    """One box's lifecycle loop until `end`. Each transition is a row; a wrong result is an
    error row and the box is abandoned (deleted) so a broken box cannot hide later ones."""
    def rec(op, t0, ok=True, code=200, error=None, **kw):
        with lock:
            rows.append({"op": op, "ok": ok, "code": code, "ms": round((time.time() - t0) * 1000, 1), "t": t0,
                         **({"error": error[:200]} if error else {}), **kw})
        return ok

    def think():
        time.sleep(rng.uniform(1, 5))

    while time.time() < end:
        t0 = time.time()
        body = {"template": lm.TPL, "cpu": lm.SHAPE[0], "ram_mb": lm.SHAPE[1], "disk_gb": lm.SHAPE[2], "wait": True,
                "metadata": {"giga_run": ctx.run_id, "giga_load": "churn"}}
        code, b, _ = org.req("POST", "/v1/sandboxes", body, timeout=180, retry_503=True)
        sid = b.get("id") if isinstance(b, dict) else None
        if sid:
            with lock:
                org.sandboxes.append(sid)
                org.created += 1
                ledger[sid] = {"run_s": 0.0, "since": None, "transitions": 0, "deleted": None, "cpu": lm.SHAPE[0]}
        if code not in (200, 201, 202) or not sid:
            rec("create", t0, ok=False, code=code, error=f"create {code}: {str(b)[:120]}")
            time.sleep(5)
            continue

        def running(on):
            with lock:
                L = ledger[sid]
                if on and L["since"] is None:
                    L["since"] = time.time()
                elif not on and L["since"] is not None:
                    L["run_s"] += time.time() - L["since"]
                    L["since"] = None
                L["transitions"] += 1
        running(True)
        alive = True
        try:
            sha, pid = lk.arm_state(org, sid, 32)
            rec("create", t0)
            # use: a file written through exec and read back through the files API
            t0 = time.time()
            tok = f"churn-{k}-{rng.randrange(1 << 30)}"
            org.exec(sid, f"echo {tok} > /root/churn.txt && sync")
            c2, data = gutil.get_file(org, sid, "/root/churn.txt")
            if data.decode(errors="replace").strip() != tok:
                raise Fail("file read back differs")
            rec("use", t0)
            think()
            # stop → resume
            t0 = time.time()
            code, b, _ = org.req("POST", f"/v1/sandboxes/{sid}/stop?wait_for_state=stopped", {}, timeout=180)
            if code == 202:
                org.wait_state(sid, {"stopped"}, timeout=180)
            if code not in (200, 202):
                raise Fail(f"stop {code}: {str(b)[:120]}")
            running(False)
            rec("stop", t0)
            think()
            t0 = time.time()
            code, b, _ = org.req("POST", f"/v1/sandboxes/{sid}/start?wait_for_state=running", {}, timeout=300)
            if code == 202:
                _wait_running(org, sid)
            if code not in (200, 202):
                raise Fail(f"start {code}: {str(b)[:120]}")
            running(True)
            lk.verify_state(org, sid, sha, pid, "churn resume")
            rec("resume", t0)
            think()
            # pause → resume
            t0 = time.time()
            code, b, _ = org.req("POST", f"/v1/sandboxes/{sid}/pause", {}, timeout=180)
            if code not in (200, 202):
                raise Fail(f"pause {code}: {str(b)[:120]}")
            org.wait_state(sid, {"paused", "stopped"}, timeout=180, step=0.25)
            running(False)
            rec("pause", t0)
            think()
            t0 = time.time()
            code, b, _ = org.req("POST", f"/v1/sandboxes/{sid}/resume", {}, timeout=300)
            if code not in (200, 202):
                raise Fail(f"resume {code}: {str(b)[:120]}")
            _wait_running(org, sid)
            running(True)
            lk.verify_state(org, sid, sha, pid, "churn pause/resume")
            rec("pause_resume", t0)
            think()
            # fork: the child sees the parent's file, the parent keeps running
            t0 = time.time()
            code, b, _ = org.req("POST", f"/v1/sandboxes/{sid}/fork", {}, timeout=300)
            child = sk.new_sandbox_id(b)
            if code not in (200, 201, 202) or not child:
                raise Fail(f"fork {code}: {str(b)[:120]}")
            with lock:
                org.sandboxes.append(child)
                org.created += 1
                ledger[child] = {"run_s": 0.0, "since": time.time(), "transitions": 1, "deleted": None, "cpu": lm.SHAPE[0]}
            _wait_running(org, child)
            if org.exec(child, "cat /root/churn.txt", check_rc=False)[0].strip() != tok:
                raise Fail("the fork does not see the parent's file")
            rec("fork", t0)
            t0 = time.time()
            org.req("DELETE", f"/v1/sandboxes/{child}", timeout=120)
            with lock:
                L = ledger[child]
                L["run_s"] += time.time() - L["since"]
                L["since"], L["deleted"] = None, time.time()
                if child in org.sandboxes:
                    org.sandboxes.remove(child)
            rec("fork_delete", t0)
            think()
        except Fail as e:
            rec("lifecycle", time.time(), ok=False, code=0, error=f"{sid}: {e}", failure_category=e.category)
        except Exception as e:  # noqa: BLE001
            rec("lifecycle", time.time(), ok=False, code=0, error=f"{sid}: {type(e).__name__}: {e}")
        finally:
            t0 = time.time()
            code, _, _ = org.req("DELETE", f"/v1/sandboxes/{sid}", timeout=120)
            running(False)
            with lock:
                ledger[sid]["deleted"] = time.time()
                if sid in org.sandboxes:
                    org.sandboxes.remove(sid)
            rec("delete", t0, ok=code in (200, 202, 204, 404), code=code)


def billing_check(ctx, ledger, tol=0.01, per_transition_s=3.0, wait_s=240):
    """Billed running seconds (sandbox.uptime cpu-seconds / cpu) vs what the client observed,
    over this run's boxes, once their watermarks are finalized."""
    sids = [s for s in ledger if ledger[s]["deleted"]]
    if not sids:
        return {"checked": 0}
    inlist = ",".join(f"'{s}'" for s in sids)
    end = time.time() + wait_s
    while True:
        rows = chaos.db(ctx, f"SELECT count(*) FILTER (WHERE finalized_at IS NULL), count(*) FROM sandbox_billing_watermark "
                             f"WHERE sandbox_id IN ({inlist})")
        open_n = int(rows[0][0]) if rows else 0
        if open_n == 0 or time.time() > end:
            break
        time.sleep(10)
    rows = chaos.db(ctx, "SELECT sandbox_id, sum(quantity) FROM billing_events WHERE event_type = 'sandbox.uptime' "
                         f"AND size_class = 'cpu' AND sandbox_id IN ({inlist}) GROUP BY 1")
    billed = {r[0]: float(r[1]) for r in rows}
    obs = sum(ledger[s]["run_s"] for s in sids)
    got = sum(billed.get(s, 0.0) / max(1, ledger[s]["cpu"]) for s in sids)
    trans = sum(ledger[s]["transitions"] for s in sids)
    allow = tol * obs + per_transition_s * trans
    worst = sorted(((abs(billed.get(s, 0.0) / max(1, ledger[s]["cpu"]) - ledger[s]["run_s"]), s) for s in sids), reverse=True)[:3]
    return {"checked": len(sids), "observed_running_s": round(obs, 1), "billed_running_s": round(got, 1),
            "diff_s": round(got - obs, 1), "allowed_s": round(allow, 1), "unfinalized": open_n,
            "boxes_without_events": sum(1 for s in sids if s not in billed), "ok": abs(got - obs) <= allow,
            "worst": [{"sid": s, "diff_s": round(d, 1)} for d, s in worst]}


@check("load.lifecycle_churn", "load", kind="perf", cost="destructive")
def lifecycle_churn(ctx):
    """N boxes, each looping create → use → stop → resume → pause → resume → fork → delete
    with 1-5 s think time. Fails on any invariant violation (stuck > 120 s, leaked/phantom VMM,
    IP reuse, both seen twice in a row), billed running seconds off by more than 1% + 3 s per
    transition, a deleted box whose VM dir or S3 objects remain, or a transition error rate
    above 0.5%."""
    destructive_target(ctx)
    n = int(lk.scale(ctx, "churn_boxes", 8, 64))
    duration = int(lk.scale(ctx, "churn_s", 900, 7200))
    grace = int(lk.scale(ctx, "churn_reclaim_grace_s", 300, 600))
    path = lk.load_dir(ctx, "churn")
    rows, lock, ledger = [], threading.Lock(), {}
    with lk.Orgs(ctx) as orgs, Invariants(ctx) as inv:
        end = time.time() + duration
        with cf.ThreadPoolExecutor(n) as ex:
            futs = [ex.submit(_churn_box, ctx, orgs[k % len(orgs)], random.Random(f"{ctx.run_id}-{k}"), end, rows, lock, ledger, k)
                    for k in range(n)]
            for f in futs:
                f.result()
    deleted = [s for s, L in ledger.items() if L["deleted"]]
    bill = billing_check(ctx, ledger)
    time.sleep(max(0, grace - (time.time() - max((L["deleted"] for L in ledger.values() if L["deleted"]), default=time.time()))))
    dirs = vm_dirs_left(ctx, deleted)
    s3 = s3_objects(ctx, deleted)
    s3_left = {s: c for s, c in s3.items() if c}
    lk.save_rows(rows, path)
    per = {}
    for op in sorted({r["op"] for r in rows}):
        rs = [r for r in rows if r["op"] == op]
        per[op] = {"n": len(rs), "errors": sum(1 for r in rs if not r["ok"]),
                   "latency": lk.dist([r["ms"] for r in rs if r["ok"]])}
        for r in rs[:300]:
            if r["ok"]:
                ctx.time(f"churn_{op}", r["ms"])
    errs = [r for r in rows if not r["ok"]]
    losses = [r for r in errs if r.get("failure_category") == StateLoss.category]
    ctx.metric("state_loss", len(losses))
    err_rate = len(errs) / max(1, len(rows))
    ctx.metric("transitions", per)
    ctx.metric("boxes", {"created": len(ledger), "deleted": len(deleted)})
    ctx.metric("stuck", inv.stuck)
    ctx.metric("violations", inv.violations[:50])
    ctx.metric("agreement_samples", inv.agree[-20:])
    ctx.metric("billing", bill)
    ctx.metric("reclaim", {"grace_s": grace, "vm_dirs_left": dirs[:20], "vm_dirs_left_n": len(dirs),
                           "s3_boxes_with_objects": len(s3_left), "s3_objects_left": sum(s3_left.values()),
                           "s3_checked": len(s3), "examples": dict(list(s3_left.items())[:5])})
    ctx.metric("error_kinds", sorted({r.get("error", "")[:100] for r in errs})[:10])
    ctx.note(f"churn {n} boxes × {duration}s: {len(rows)} transitions, {len(errs)} errors, stuck {len(inv.stuck)}, "
             f"violations {len(inv.violations)}, billing {bill.get('diff_s')}s of {bill.get('allowed_s')}s allowed, "
             f"VM dirs left {len(dirs)}, S3 boxes with objects {len(s3_left)}/{len(s3)}")
    bad = []
    if losses:
        bad.append(f"SEVERITY-1 state lost in {len(losses)} lifecycle(s): {[r['error'] for r in losses[:2]]}")
    if err_rate > 0.005:
        bad.append(f"{len(errs)}/{len(rows)} transitions failed: {sorted({r.get('error', '')[:80] for r in errs})[:4]}")
    if inv.stuck:
        bad.append(f"{len(inv.stuck)} box(es) stuck > 120 s in a transitional state: {dict(list(inv.stuck.items())[:4])}")
    real = [v for v in inv.violations if v["kind"] != "checker_error"]
    if real:
        bad.append(f"invariant violations: {real[:3]}")
    if bill.get("checked") and not bill.get("ok"):
        bad.append(f"billing: billed {bill['billed_running_s']}s vs observed {bill['observed_running_s']}s running "
                   f"(allowed ±{bill['allowed_s']}s)")
    if dirs:
        bad.append(f"{len(dirs)} deleted box(es) still have a VM dir on a host {grace}s later: {dirs[:3]}")
    if s3_left:
        bad.append(f"{len(s3_left)}/{len(s3)} deleted box(es) still own {sum(s3_left.values())} S3 object(s) under vms/<sid>/ "
                   f"{grace}s after delete")
    if bad:
        raise Fail("; ".join(bad)[:1400])
