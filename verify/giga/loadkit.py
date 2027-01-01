"""Load kit: the pieces every load scenario in LOAD.md is built from (not a check file).

  OpenLoop(rate_per_s, duration_s, fn)   Poisson arrivals; latency from the INTENDED start
  ClosedLoop(workers, duration_s, fn)    capacity-style loop (says so in its rows)
  summarize(rows, warmup_s=60)           per-op p50/p90/p99 of correct ops, ok / shed (by
                                         code) / hard-error counts, arrival/completion rates
  Telemetry(ctx, out_path)               per-second host / CP / DB samples next to the result
  Orgs(ctx)                              one client per org (meta.org_key_files), to spread
                                         load past the per-org write limit
  sweep(ctx)                             leave-nothing-behind assertion
  arm_state / verify_state               the RAM + process + clock check of a resume

LOAD.md §1 is the contract these implement:
- Every op says whether it was right (`ok`), refused (`shed`: 429/503) or broken (`error`).
  A fast wrong answer is an error.
- An open loop schedules each op at its Poisson arrival time and measures from that time,
  so a slow platform shows up as latency instead of as fewer requests (coordinated
  omission).

An op function is called as fn(i, intended_t) and returns a dict with at least:
  {"op": "<name>", "code": <http status or 0>, "ok": bool}
and optionally "shed" (default: code in (429, 503)), "error" (str: why it is wrong), and
any extra fields, which are kept on the row. Fail records a broken contract; unclassified
Python exceptions are harness rows, never product proof. Consumers must reject harness-
invalid measurements rather than grade their surviving operations as a successful load.
"""
from __future__ import annotations

import concurrent.futures as cf
import json
import math
import os
from queue import SimpleQueue
import random
import re
import subprocess
import threading
import time
import urllib.parse

import core
from core import Fail, Skip

SHED_CODES = (429, 503)


# ----------------------------------------------------------------------------- loops

def _row(base, i, intended, start, end):
    r = dict(base or {})
    r.setdefault("op", "op")
    r.setdefault("code", 0)
    if "shed" not in r:
        r["shed"] = r.get("code") in SHED_CODES
    if "ok" not in r:
        r["ok"] = (not r["shed"]) and 200 <= int(r.get("code") or 0) < 300 and not r.get("error")
    if r["ok"] and r.get("error"):
        r["ok"] = False
    r.update(i=i, intended=round(intended, 6), start=round(start, 6), end=round(end, 6),
             ms=round((end - intended) * 1000.0, 2), service_ms=round((end - start) * 1000.0, 2))
    return r


class _LoadClock:
    """Monotonic deadlines; bracket wall samples so descheduling is not a clock step."""

    def __init__(self):
        self.before = time.monotonic()
        self.wall = time.time()
        self.after = time.monotonic()
        self.observed_wall = self.wall
        self.step = None

    def sample(self):
        before = time.monotonic()
        wall = time.time()
        after = time.monotonic()
        lower = wall - self.wall - (after - self.before)
        upper = wall - self.wall - (before - self.after)
        # A millisecond outside both sampling intervals is observer discontinuity,
        # not a fast/slow platform response. Preserve the last observed lower bound.
        if lower > 0.001:
            self.step = lower
        elif upper < -0.001:
            self.step = upper
        self.observed_wall = wall
        return after

    def qualify(self, rows):
        step = self.step
        if step is None:
            step = next((row["clock_step_s"] for row in rows if "clock_step_s" in row), None)
        if step is not None:
            for row in rows:
                row.setdefault("clock_step_s", round(step, 6))
                # Do not hide a separately observed wrong response or state loss.
                if not row.get("contract") and (row.get("ok") or row.get("shed")):
                    row["harness"] = True
        return rows


def _call(fn, i, intended):
    clock = _LoadClock()
    start = clock.wall
    try:
        out = fn(i, intended)
    except Fail as e:  # a broken contract inside one op is an error row, not a dead run
        out = {"op": getattr(fn, "__name__", "op"), "code": 0, "ok": False, "shed": False, "error": f"fail: {e}"[:300]}
    except Exception as e:  # noqa: BLE001 — an unclassified runner exception is not product proof
        out = {"op": getattr(fn, "__name__", "op"), "code": 0, "ok": False, "shed": False,
               "harness": True, "error_kind": "runner_exception", "error": f"{type(e).__name__}: {e}"[:300]}
    clock.sample()
    return clock.qualify([_row(out, i, intended, start, clock.observed_wall)])[0]


class OpenLoop:
    """Poisson arrivals at rate_per_s for duration_s. Each op's latency (`ms`) runs from its
    intended arrival, so queueing in the client or the platform counts against it; `service_ms`
    is the time the op itself ran. If max_inflight ops are already running when an arrival is
    due, that op is recorded as a harness row `client_saturated`, not a platform error.
    Every intended arrival remains in the result, including arrivals the generator cannot send.

        rows = OpenLoop(5, 120, fn).run()
    """

    def __init__(self, rate_per_s, duration_s, fn, max_inflight=256, seed=None):
        if not math.isfinite(rate_per_s) or not math.isfinite(duration_s) or rate_per_s <= 0 or duration_s <= 0:
            raise ValueError("rate and duration must be finite and positive")
        if int(max_inflight) < 1:
            raise ValueError("max_inflight must be positive")
        self.rate, self.duration, self.fn, self.max_inflight = float(rate_per_s), float(duration_s), fn, int(max_inflight)
        self.rng = random.Random(seed)
        self.mode = "open"

    def run(self):
        rows, lock, inflight = [], threading.Lock(), [0]
        clock = _LoadClock()
        t0 = clock.wall
        end = clock.after + self.duration
        completed = SimpleQueue()
        with cf.ThreadPoolExecutor(self.max_inflight) as ex:
            t, i = clock.after, 0
            while True:
                t += self.rng.expovariate(self.rate)
                if t >= end:
                    break
                # Retain completed rows, not a Future for every offered operation.
                while not completed.empty():
                    rows.append(completed.get().result())
                intended = t0 + (t - clock.after)
                delay = t - clock.sample()
                if delay > 0:
                    time.sleep(delay)
                with lock:
                    full = inflight[0] >= self.max_inflight
                    if not full:
                        inflight[0] += 1
                if full:
                    now = time.time()
                    rows.append(_row({"op": "arrival", "code": 0, "ok": False, "shed": False,
                                      "harness": True, "error": "client_saturated"}, i, intended, now, now))
                    i += 1
                    continue

                def go(i=i, intended=intended):
                    try:
                        return _call(self.fn, i, intended)
                    finally:
                        with lock:
                            inflight[0] -= 1
                ex.submit(go).add_done_callback(completed.put)
                i += 1
        # Shutdown joins the workers and their completion callbacks before draining.
        while not completed.empty():
            rows.append(completed.get().result())
        if len(rows) != i:
            raise RuntimeError(f"load worker completion missing: {len(rows)}/{i} intended arrivals")
        for r in rows:
            r["loop"] = "open"
            r.update(window_start=t0, window_end=t0 + self.duration, target_per_s=self.rate)
        clock.sample()
        rows.sort(key=lambda r: r["intended"])
        return clock.qualify(rows)


class ClosedLoop:
    """`workers` loops, each issuing its next op when its last one returns, for duration_s.
    For capacity (max sustained rate); its latencies are NOT open-loop latencies, and each row
    says loop=closed so a report cannot mix them up."""

    def __init__(self, workers, duration_s, fn):
        self.workers, self.duration, self.fn = int(workers), float(duration_s), fn
        self.mode = "closed"

    def run(self):
        rows, lock, counter = [], threading.Lock(), [0]
        clock = _LoadClock()
        end = clock.after + self.duration

        def worker(w):
            out = []
            while clock.sample() < end:
                with lock:
                    i = counter[0]
                    counter[0] += 1
                r = _call(self.fn, i, time.time())
                r["worker"] = w
                out.append(r)
            return out
        with cf.ThreadPoolExecutor(self.workers) as ex:
            for part in ex.map(worker, range(self.workers)):
                rows.extend(part)
        for r in rows:
            r["loop"] = "closed"
        clock.sample()
        rows.sort(key=lambda r: r["intended"])
        return clock.qualify(rows)


# ----------------------------------------------------------------------------- stats

def _sorted_pct(s, p):
    if not s:
        return None
    k = (len(s) - 1) * p / 100.0
    lo, hi = math.floor(k), math.ceil(k)
    v = s[lo] if lo == hi else s[lo] + (s[hi] - s[lo]) * (k - lo)
    return round(v, 1)


def pct(values, p):
    return _sorted_pct(sorted(values), p) if values else None


def dist(values):
    s = sorted(values)
    return {"n": len(values), "p50": _sorted_pct(s, 50), "p90": _sorted_pct(s, 90), "p99": _sorted_pct(s, 99),
            "max": round(max(values), 1) if values else None}


def _slope(xs, ys):
    n = len(xs)
    mx, my = sum(xs) / n, sum(ys) / n
    den = sum((x - mx) ** 2 for x in xs)
    return 0.0 if den == 0 else sum((x - mx) * (y - my) for x, y in zip(xs, ys)) / den


def steady_state(rows, bucket_s=60.0, max_slope=0.02):
    """Is the rolling p50 flat? Per-minute p50 of ok ops, least-squares slope relative to the
    median, per minute. None when there are fewer than 3 minutes to judge."""
    ok = [r for r in rows if r.get("ok")]
    if not ok:
        return {"steady": None, "why": "no ok ops"}
    t0 = min(r["intended"] for r in ok)
    buckets = {}
    for r in ok:
        buckets.setdefault(int((r["intended"] - t0) // bucket_s), []).append(r["ms"])
    keys = sorted(k for k, v in buckets.items() if len(v) >= 3)
    if len(keys) < 3:
        return {"steady": None, "why": f"{len(keys)} scored minute(s); need 3"}
    p50s = [pct(buckets[k], 50) for k in keys]
    med = sorted(p50s)[len(p50s) // 2] or 1.0
    rel = _slope(keys, p50s) / med
    return {"steady": abs(rel) < max_slope, "slope_per_min": round(rel, 4), "minutes": len(keys),
            "p50_by_minute": p50s}


def summarize(rows, warmup_s=60):
    """Score by intended arrivals, never by completion/drain time.

    Legacy latency/error fields describe platform rows; ok_per_s still includes drain time.
    Harness rows remain in offered counts but never become product errors. New cohort rates
    use the offered window; completed_per_s counts only completions inside that window.
    admitted_n means an observed terminal 2xx, not proof that the operation was correct.
    """
    if not math.isfinite(warmup_s) or warmup_s < 0:
        raise ValueError("warmup_s must be finite and nonnegative")
    if not rows:
        return {"scored": 0, "of": 0, "ops": {}, "error_rate": 0.0, "shed_n": 0,
                "ok_per_s": 0.0, "offered_n": 0, "sent_n": 0, "admitted_n": 0,
                "completed_n": 0, "completed_in_window_n": 0, "harness_n": 0,
                "harness_share": 0.0, "offered_per_s": 0.0, "achieved_offered_per_s": 0.0,
                "sent_per_s": 0.0, "admitted_per_s": 0.0, "completed_per_s": 0.0,
                "steady": {"steady": None, "why": "no rows"}}
    t0 = min(r.get("window_start", r["intended"]) for r in rows)
    arrival_end = max(r.get("window_end", r["intended"]) for r in rows)
    t1 = max(r.get("raw_end", r["end"]) for r in rows)
    span = t1 - t0
    arrival_span = arrival_end - t0
    ordered = sorted(rows, key=lambda r: r["intended"])
    if warmup_s == 0 or arrival_span >= 3 * warmup_s:
        cut = t0 + warmup_s
        scored = [r for r in ordered if r["intended"] >= cut]
        warm = {"warmup_s": warmup_s}
    else:
        k = int(len(rows) * 0.1)
        scored = ordered[k:]
        cut = scored[0]["intended"] if scored else t0
        warm = {"warmup_ops": k}
    wspan = max(1e-9, max((r["end"] for r in scored), default=t1) - cut)
    # Old caller-supplied rows may not carry the generator's window. Their completion
    # boundary is the only available rate denominator; never invent a configured duration.
    window_end = arrival_end if any("window_end" in r for r in rows) else max(arrival_end, t1)
    offered_span = max(1e-9, window_end - cut)
    platform = [r for r in scored if not r.get("harness")]
    ops = {}
    for r in platform:
        o = ops.setdefault(r.get("op", "op"), {"lat": [], "svc": [], "ok": 0, "shed": {}, "errors": {}, "n": 0})
        o["n"] += 1
        if r.get("ok"):
            o["ok"] += 1
            o["lat"].append(r["ms"])
            o["svc"].append(r["service_ms"])
        elif r.get("shed"):
            c = str(r.get("code"))
            o["shed"][c] = o["shed"].get(c, 0) + 1
        else:
            e = str(r.get("error") or f"http {r.get('code')}")[:80]
            o["errors"][e] = o["errors"].get(e, 0) + 1
    out = {}
    for name, o in sorted(ops.items()):
        nerr = sum(o["errors"].values())
        out[name] = {"n": o["n"], "ok": o["ok"], "shed": o["shed"], "shed_n": sum(o["shed"].values()),
                     "errors": o["errors"], "error_n": nerr,
                     "error_rate": round(nerr / max(1, o["n"]), 4),
                     "latency": dist(o["lat"]), "service": dist(o["svc"]),
                     "ok_per_s": round(o["ok"] / wspan, 3)}
    tot_err = sum(v["error_n"] for v in out.values())
    sent = len(platform)
    admitted = sum(200 <= int(r.get("code") or 0) < 300 for r in platform)
    completed_in_window = sum(r.get("raw_end", r["end"]) <= window_end for r in platform)
    harness_n = len(scored) - sent
    offered_rate = round(len(scored) / offered_span, 3)
    return {"scored": len(scored), "of": len(rows), **warm, "span_s": round(span, 1),
            "offered_span_s": round(offered_span, 6), "loop": rows[0].get("loop"), "ops": out,
            "error_rate": round(tot_err / max(1, sent), 4),
            "shed_n": sum(v["shed_n"] for v in out.values()),
            "ok_per_s": round(sum(v["ok"] for v in out.values()) / wspan, 3),
            "offered_n": len(scored), "sent_n": sent, "admitted_n": admitted,
            "completed_n": sent, "completed_in_window_n": completed_in_window,
            "harness_n": harness_n, "harness_share": round(harness_n / max(1, len(scored)), 4),
            "offered_per_s": offered_rate, "achieved_offered_per_s": offered_rate,
            "sent_per_s": round(sent / offered_span, 3),
            "admitted_per_s": round(admitted / offered_span, 3),
            "completed_per_s": round(completed_in_window / offered_span, 3),
            "steady": steady_state(platform)}


def require_generator(rows, product_failures=()):
    """Reject an incomplete driver without hiding independently observed broken contracts.

    Call after evidence/cleanup, before interpreting rate/latency guardrails. Refusals and
    generator saturation alone are not product failures; a wrong response still is.
    """
    harness = sum(bool(r.get("harness")) for r in rows)
    clock_invalid = any("clock_step_s" in r for r in rows)
    if not harness and not clock_invalid:
        return
    broken = [str(r.get("error") or r.get("contract") or f"http {r.get('code')}")[:160]
              for r in rows if not r.get("harness") and
              ((not r.get("ok") and not r.get("shed")) or r.get("contract"))]
    if broken or product_failures:
        raise Fail("; ".join([*product_failures, *broken])[:1400])
    if clock_invalid:
        raise Skip("INVALID: observer wall clock stepped; load timings are unqualified")
    raise Skip(f"INVALID: generator could not serve {harness}/{len(rows)} intended arrivals")


def save_rows(rows, path):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as fh:
        for r in rows:
            fh.write(json.dumps(r) + "\n")


# ----------------------------------------------------------------------------- host access

def host_target(ctx):
    """(user@host, keyfile) of the target's sandbox host, or None. meta.host_ssh wins, then
    meta.twin_host ("user@ip /key"), then TWIN_HOST/TWIN_KEY from the environment."""
    hs = ctx.t.meta.get("host_ssh")
    if isinstance(hs, dict) and hs.get("host"):
        return hs["host"], hs.get("key", "")
    th = ctx.t.meta.get("twin_host")
    if isinstance(th, str) and th.strip():
        parts = th.split()
        return parts[0], (parts[1] if len(parts) > 1 else ctx.t.meta.get("twin_key") or os.environ.get("TWIN_KEY", ""))
    if os.environ.get("TWIN_HOST") and os.environ.get("TWIN_KEY"):
        return os.environ["TWIN_HOST"], os.environ["TWIN_KEY"]
    return None


def host_run(ctx, cmd, timeout=120):
    """stdout of cmd on the target's host; '' without host access. Never ps/pgrep -f on a
    prod-like host: they hang behind a VMM wedged in exit_mm (2026-10-16)."""
    ht = host_target(ctx)
    if not ht:
        return ""
    r = subprocess.run(["ssh", "-i", ht[1], "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", ht[0], cmd],
                       capture_output=True, text=True, timeout=timeout)
    return r.stdout


def host_targets(ctx):
    """Every sandbox host of the target: meta.hosts_ssh [{host, key}, ...] (the load lane has 2),
    else the single host_target(), else []."""
    hs = ctx.t.meta.get("hosts_ssh")
    if isinstance(hs, list) and hs:
        return [(h["host"], h.get("key", "")) for h in hs if isinstance(h, dict) and h.get("host")]
    ht = host_target(ctx)
    return [ht] if ht else []


def host_run_all(ctx, cmd, timeout=120):
    """stdout of cmd on EVERY host of the target, concatenated (journal lines carry the hostname).
    A box can land on any host, so journal reads, evictions and cache drops go to all of them."""
    hts = host_targets(ctx)
    if not hts:
        return ""

    def one(ht):
        try:
            return subprocess.run(["ssh", "-i", ht[1], "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", ht[0], cmd],
                                  capture_output=True, text=True, timeout=timeout).stdout
        except Exception:  # noqa: BLE001 — one unreachable host must not hide the others' output
            return ""
    with cf.ThreadPoolExecutor(len(hts)) as ex:
        return "".join(ex.map(one, hts))


def host_now(ctx):
    return host_run(ctx, "date '+%Y-%m-%d %H:%M:%S'", timeout=30).strip()


def host_journal(ctx, since, pattern, timeout=120):
    """host-agent journal lines since `since` matching a fixed string."""
    if not since:
        return ""
    return host_run(ctx, f"sudo -n journalctl -u platinum-host-agent --since '{since}' --no-pager -o cat "
                         f"| grep -F -- {json.dumps(pattern)}", timeout=timeout)


# ----------------------------------------------------------------------------- telemetry

_HOST_LOOP = r"""
nic=$(ip -o route get 1.1.1.1 2>/dev/null | sed -n 's/.* dev \([^ ]*\).*/\1/p')
while :; do
  printf 'T %s\n' "$(date +%s.%N)"
  head -1 /proc/stat
  grep -E '^(MemTotal|MemAvailable|SwapTotal|SwapFree|Dirty|Writeback):' /proc/meminfo
  cat /proc/loadavg
  awk '$3 ~ /^(nvme[0-9]+n[0-9]+|sd[a-z]+|vd[a-z]+)$/ {printf "dsk %s %d %d %d\n", $3, $6, $10, $13}' /proc/diskstats
  sudo -n df -B1 --output=used,size /var/platinum/data 2>/dev/null | tail -1 | awk '{print "df", $1, $2}'
  grep -c ^processor /proc/cpuinfo | awk '{print "cpus", $1}'
  [ -n "$nic" ] && printf 'net %s %s\n' "$(cat /sys/class/net/$nic/statistics/rx_bytes)" "$(cat /sys/class/net/$nic/statistics/tx_bytes)"
  cg=/sys/fs/cgroup/pt.slice/pt-vms.slice
  [ -r $cg/memory.current ] && printf 'vms %s %s\n' "$(cat $cg/memory.current)" "$(awk '{a[$1]=$2} END {print a["high"]+0, a["max"]+0, a["oom_kill"]+0}' $cg/memory.events)"
  printf 'nvm %s\n' "$(ls -d $cg/pt-vm-* 2>/dev/null | wc -l)"
  printf 'E\n'
  sleep %INTERVAL%
done
"""


class Telemetry:
    """Per-second samples while a scenario runs:
      host  (every host of the target: meta.hosts_ssh, else the one host; samples carry h=<ip>)
            CPU busy %, memory available / swap, loadavg, disk read/write MB/s and IO busy %
            (all physical disks; busy = the busiest one), data-disk used bytes        (needs host access)
      cp    API process CPU %, RSS MB, open FDs, and /health HTTP round-trip latency
            (includes network, request handling and a cached or live DB probe; not event-loop delay)
            (runner on the CP box, or over meta.cp_ssh + meta.cp_unit for a separate CP)
      db    connections active / total (local postgres of the bench CP), every 5th sample

    with Telemetry(ctx, "/var/lib/giga/load/<run>/<scenario>.jsonl") as tm:
        ...
    tm.summary -> {"host": {...peaks/means}, "cp": {...}, "db": {...}, "samples": n}
    """

    def __init__(self, ctx, out_path=None, interval=1.0, db_every=5, limits=None, on_trip=None):
        """limits: {"mem_avail_min_mb": N, "data_disk_max_pct": P}. The first host sample past a
        limit sets `tripped` (why) and `abort`, and calls on_trip(why) once from the reader:
        the emergency brake of a scenario that pushes the host on purpose (LOAD.md L14/L15)."""
        self.ctx, self.interval, self.db_every = ctx, float(interval), int(db_every)
        self.limits, self.on_trip = dict(limits or {}), on_trip
        self.tripped, self.abort = None, threading.Event()
        self.out_path = out_path or os.path.join("/var/lib/giga/load", ctx.run_id, "telemetry.jsonl")
        self.samples, self.summary = [], {}
        self._stop = threading.Event()
        self._threads, self._ssh, self._sshs = [], None, []
        self._lock = threading.Lock()
        u = urllib.parse.urlparse(ctx.t.api)
        self._local_cp = u.hostname in ("127.0.0.1", "localhost")
        self._port = u.port or (443 if u.scheme == "https" else 80)

    # -- host: one ssh session streaming samples (no per-sample ssh handshake)
    def _host_reader(self):
        """One streaming reader per host (meta.hosts_ssh on the 2-host lane, else the one host)."""
        hts = host_targets(self.ctx)
        if len(hts) <= 1:
            if hts:
                self._host_reader_one(hts[0])
            return
        ths = [threading.Thread(target=self._host_reader_one, args=(ht,), daemon=True) for ht in hts]
        for th in ths:
            th.start()
        for th in ths:
            th.join()

    def _host_reader_one(self, ht):
        hname = ht[0].split("@")[-1]
        script = _HOST_LOOP.replace("%INTERVAL%", str(self.interval))
        try:
            proc = subprocess.Popen(["ssh", "-i", ht[1], "-o", "BatchMode=yes", "-o", "ConnectTimeout=10",
                                     "-o", "ServerAliveInterval=10", ht[0], "bash -s"],
                                    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
            proc.stdin.write(script)
            proc.stdin.close()
        except Exception:  # noqa: BLE001 — no host telemetry; the scenario still runs
            return
        self._sshs.append(proc)
        self._ssh = self._ssh or proc
        prev, cur = None, {}
        for line in proc.stdout:
            if self._stop.is_set():
                break
            f = line.split()
            if not f:
                continue
            if f[0] == "T":
                cur = {"t": float(f[1])}
            elif f[0] == "cpu":
                v = [int(x) for x in f[1:9]]
                cur["cpu_total"], cur["cpu_busy"], cur["cpu_iowait"] = sum(v), sum(v) - v[3] - v[4], v[4]
            elif f[0].endswith(":") and len(f) >= 2:
                cur[f[0][:-1].lower() + "_kb"] = int(f[1])
            elif f[0] == "dsk" and len(f) == 5:
                cur.setdefault("dsk", {})[f[1]] = (int(f[2]), int(f[3]), int(f[4]))
            elif f[0] == "df" and len(f) == 3:
                cur["df_used"], cur["df_size"] = int(f[1]), int(f[2])
            elif f[0] == "cpus":
                cur["cpus"] = int(f[1])
            elif f[0] == "net" and len(f) == 3:
                cur["net_rx"], cur["net_tx"] = int(f[1]), int(f[2])
            elif f[0] == "vms" and len(f) == 5:
                cur["vms"] = [int(x) for x in f[1:]]
            elif f[0] == "nvm" and len(f) == 2 and f[1].isdigit():
                cur["nvm"] = int(f[1])
            elif len(f) == 5 and "/" in f[3]:
                cur["load1"] = float(f[0])
            elif f[0] == "E":
                if prev and "cpu_total" in cur and "cpu_total" in prev:
                    dt = max(1e-6, cur["t"] - prev["t"])
                    tot = max(1, cur["cpu_total"] - prev["cpu_total"])
                    h = {"cpu_pct": round(100.0 * (cur["cpu_busy"] - prev["cpu_busy"]) / tot, 1),
                         "iowait_pct": round(100.0 * (cur["cpu_iowait"] - prev["cpu_iowait"]) / tot, 1),
                         "mem_avail_mb": cur.get("memavailable_kb", 0) // 1024,
                         "mem_total_mb": cur.get("memtotal_kb", 0) // 1024,
                         "swap_used_mb": (cur.get("swaptotal_kb", 0) - cur.get("swapfree_kb", 0)) // 1024,
                         "dirty_mb": (cur.get("dirty_kb", 0) + cur.get("writeback_kb", 0)) // 1024,
                         "load1": cur.get("load1"), "cpus": cur.get("cpus")}
                    if cur.get("dsk") and prev.get("dsk"):
                        a, b = cur["dsk"], prev["dsk"]
                        both = [d for d in a if d in b]
                        h.update(disk_r_mbs=round(sum(a[d][0] - b[d][0] for d in both) * 512 / 1e6 / dt, 1),
                                 disk_w_mbs=round(sum(a[d][1] - b[d][1] for d in both) * 512 / 1e6 / dt, 1),
                                 # the busiest physical disk (the data disk is an md RAID over them)
                                 disk_busy_pct=round(min(100.0, max([(a[d][2] - b[d][2]) / 10.0 / dt for d in both] or [0])), 1))
                    if "net_rx" in cur and "net_rx" in prev:
                        h.update(net_rx_mbs=round((cur["net_rx"] - prev["net_rx"]) / 1e6 / dt, 1),
                                 net_tx_mbs=round((cur["net_tx"] - prev["net_tx"]) / 1e6 / dt, 1),
                                 net_rx_total_mb=round(cur["net_rx"] / 1e6, 1))
                    if "df_used" in cur:
                        h.update(data_disk_used_gb=round(cur["df_used"] / 1e9, 1),
                                 data_disk_used_pct=round(100.0 * cur["df_used"] / max(1, cur["df_size"]), 1))
                    if "nvm" in cur:  # running VM cgroups under pt-vms.slice (the Load Lab's per-host VM count)
                        h["vms_n"] = cur["nvm"]
                    if "vms" in cur:  # pt-vms.slice: memory, and cumulative MemoryHigh / MemoryMax / OOM-kill events
                        h.update(vms_slice_mb=cur["vms"][0] // 1048576, slice_high_total=cur["vms"][1],
                                 slice_max_total=cur["vms"][2], slice_oom_kill_total=cur["vms"][3])
                    h["h"] = hname
                    self._add("host", cur["t"], h)
                    self._guard(h)
                prev = cur

    def _guard(self, h):
        why = None
        lim = self.limits
        if "mem_avail_min_mb" in lim and h.get("mem_avail_mb") is not None and h["mem_avail_mb"] < lim["mem_avail_min_mb"]:
            why = f"host MemAvailable {h['mem_avail_mb']} MB < {lim['mem_avail_min_mb']} MB"
        elif "data_disk_max_pct" in lim and h.get("data_disk_used_pct") is not None and h["data_disk_used_pct"] > lim["data_disk_max_pct"]:
            why = f"host data disk {h['data_disk_used_pct']}% > {lim['data_disk_max_pct']}%"
        if why and not self.tripped:
            self.tripped = why
            self.abort.set()
            self._add("brake", time.time(), {"why": why})
            if self.on_trip:
                try:
                    self.on_trip(why)
                except Exception as e:  # noqa: BLE001 — the brake must never kill the reader
                    self._add("brake", time.time(), {"error": str(e)[:200]})

    def host_ok(self):
        """True once the host stream has produced a sample (a braked scenario must not run blind)."""
        return any(s["src"] == "host" for s in self.samples)

    # -- CP: the API process on this box, plus /health latency
    def _cp_pid(self):
        try:
            out = subprocess.run(["ss", "-ltnpH", f"sport = :{self._port}"], capture_output=True, text=True, timeout=10).stdout
            m = re.search(r"pid=(\d+)", out)
            return int(m.group(1)) if m else None
        except Exception:  # noqa: BLE001
            return None

    def _cp_reader(self):
        pid = self._cp_pid() if self._local_cp else None
        hz = os.sysconf("SC_CLK_TCK") if hasattr(os, "sysconf") else 100
        prev = None
        n = 0
        while not self._stop.is_set():
            t = time.time()
            s = {}
            if pid:
                try:
                    st = open(f"/proc/{pid}/stat").read().rsplit(")", 1)[1].split()
                    cpu = (int(st[11]) + int(st[12])) / hz
                    if prev:
                        s["cpu_pct"] = round(100.0 * (cpu - prev[1]) / max(1e-6, t - prev[0]), 1)
                    prev = (t, cpu)
                    for line in open(f"/proc/{pid}/status"):
                        if line.startswith("VmRSS:"):
                            s["rss_mb"] = int(line.split()[1]) // 1024
                    s["fds"] = len(os.listdir(f"/proc/{pid}/fd"))
                except Exception:  # noqa: BLE001 — the CP restarted: find it again
                    pid, prev = self._cp_pid(), None
            h0 = time.perf_counter()
            code, _, _ = self.ctx._req("GET", "/health", timeout=10, retry_503=False, retry_429=False)
            s["health_ms"] = round((time.perf_counter() - h0) * 1000.0, 1)
            s["health_code"] = code
            if self._local_cp:
                hb = self._heartbeat_age()
                if hb is not None:
                    s["hb_age_s"] = hb
            if self._local_cp and n % self.db_every == 0:
                s.update(self._db())
            self._add("cp", t, s)
            n += 1
            self._stop.wait(max(0.0, self.interval - (time.time() - t)))

    def _cp_remote_reader(self):
        """CP process CPU/RSS/FDs, DB connections and host heartbeat age on a CP that is not this
        box (meta.cp_ssh {host, key} + meta.cp_unit, e.g. the load lane's own CP)."""
        cs, unit = self.ctx.t.meta.get("cp_ssh"), self.ctx.t.meta.get("cp_unit")
        if self._local_cp or not isinstance(cs, dict) or not cs.get("host") or not unit:
            return
        q = ("select count(*) filter (where state='active'), count(*), count(*) filter (where wait_event_type='Lock') "
             "from pg_stat_activity where datname=current_database()")
        hb = "select coalesce(round(max(extract(epoch from now() - last_heartbeat))::numeric, 1), -1) from hosts where state = 'ready'"
        script = f"""hz=$(getconf CLK_TCK); n=0
while :; do
  pid=$(systemctl show -p MainPID --value {unit})
  if [ -n "$pid" ] && [ "$pid" != 0 ] && [ -r /proc/$pid/stat ]; then
    printf 'P %s %s %s %s\n' "$(date +%s.%N)" "$(awk '{{print $14+$15}}' /proc/$pid/stat)" "$(awk '/VmRSS/{{print $2}}' /proc/$pid/status)" "$(ls /proc/$pid/fd | wc -l)"
  fi
  if [ $((n % {self.db_every})) -eq 0 ]; then
    printf 'D %s %s %s\n' "$(date +%s.%N)" "$(runuser -u postgres -- psql -X -A -t -d platinum -c "{q}" 2>/dev/null | tr '|' ' ')" "$(runuser -u postgres -- psql -X -A -t -d platinum -c "{hb}" 2>/dev/null)"
  fi
  n=$((n+1)); sleep {self.interval}
done
"""
        try:
            proc = subprocess.Popen(["ssh", "-i", cs.get("key", ""), "-o", "BatchMode=yes", "-o", "ConnectTimeout=10",
                                     "-o", "ServerAliveInterval=10", cs["host"], "bash -s"],
                                    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
            proc.stdin.write(script)
            proc.stdin.close()
        except Exception:  # noqa: BLE001
            return
        self._sshs.append(proc)
        hz, prev = 100, None
        for line in proc.stdout:
            if self._stop.is_set():
                break
            f = line.split()
            try:
                if f and f[0] == "P" and len(f) == 5:
                    t, ticks = float(f[1]), int(f[2])
                    smp = {"rss_mb": int(f[3]) // 1024, "fds": int(f[4])}
                    if prev:
                        smp["cpu_pct"] = round(100.0 * (ticks - prev[1]) / hz / max(1e-6, t - prev[0]), 1)
                    prev = (t, ticks)
                    self._add("cp", t, smp)
                elif f and f[0] == "D" and len(f) == 6:
                    smp = {"db_active": int(f[2]), "db_conns": int(f[3]), "db_lock_waits": int(f[4])}
                    if float(f[5]) >= 0:
                        smp["hb_age_s"] = float(f[5])
                    self._add("cp", float(f[1]), smp)
            except ValueError:
                continue

    def _db(self):
        cmd = self.ctx.t.meta.get("db_cmd") or ["runuser", "-u", "postgres", "--", "psql", "-X", "-A", "-t", "-d", "platinum", "-c"]
        q = "select count(*) filter (where state='active'), count(*), count(*) filter (where wait_event_type='Lock') from pg_stat_activity where datname=current_database()"
        try:
            out = subprocess.run(list(cmd) + [q], capture_output=True, text=True, timeout=10).stdout.strip()
            a, t, lk = (int(x) for x in out.split("|"))
            return {"db_active": a, "db_conns": t, "db_lock_waits": lk}
        except Exception:  # noqa: BLE001
            return {}

    def _heartbeat_age(self):
        """Seconds since the oldest ready host's last heartbeat, as the CP's DB sees it."""
        cmd = self.ctx.t.meta.get("db_cmd") or ["runuser", "-u", "postgres", "--", "psql", "-X", "-A", "-t", "-d", "platinum", "-c"]
        try:
            out = subprocess.run(list(cmd) + ["select round(max(extract(epoch from now() - last_heartbeat))::numeric, 1) from hosts where state = 'ready'"],
                                 capture_output=True, text=True, timeout=5).stdout.strip()
            return float(out) if out else None
        except Exception:  # noqa: BLE001
            return None

    def _add(self, src, t, sample):
        with self._lock:
            self.samples.append({"src": src, "t": round(t, 3), **sample})

    def __enter__(self):
        self.t0 = time.time()
        for fn in (self._host_reader, self._cp_reader, self._cp_remote_reader):
            th = threading.Thread(target=fn, daemon=True)
            th.start()
            self._threads.append(th)
        return self

    def __exit__(self, *exc):
        self._stop.set()
        for proc in self._sshs:
            try:
                proc.kill()
            except Exception:  # noqa: BLE001
                pass
        for th in self._threads:
            th.join(timeout=15)
        try:
            os.makedirs(os.path.dirname(self.out_path), exist_ok=True)
            with open(self.out_path, "w") as fh:
                for s in self.samples:
                    fh.write(json.dumps(s) + "\n")
        except OSError:
            pass
        self.summary = self.summarize()
        return False

    def window(self, t0, t1):
        """Summary of the samples between two wall times (e.g. one storm inside a scenario)."""
        return self.summarize([s for s in self.samples if t0 <= s["t"] <= t1])

    def summarize(self, samples=None):
        samples = self.samples if samples is None else samples
        out = {"samples": len(samples), "path": self.out_path}
        for src in ("host", "cp"):
            ss = [s for s in samples if s["src"] == src]
            keys = sorted({k for s in ss for k, v in s.items() if isinstance(v, (int, float)) and k not in ("t",)})
            d = {}
            for k in keys:
                vals = [s[k] for s in ss if isinstance(s.get(k), (int, float))]
                if vals:
                    d[k] = {"max": round(max(vals), 1), "mean": round(sum(vals) / len(vals), 1), "p99": pct(vals, 99)}
            out[src] = d
        if out["host"].get("mem_avail_mb"):
            out["host"]["mem_avail_mb"]["min"] = min(s["mem_avail_mb"] for s in samples if s["src"] == "host" and "mem_avail_mb" in s)
        hs = [s for s in samples if s["src"] == "host"]
        names = sorted({s.get("h") for s in hs if s.get("h")})
        for k in ("slice_high_total", "slice_max_total", "slice_oom_kill_total", "net_rx_total_mb"):
            tot, seen = 0, False
            for hn in (names or [None]):
                v = [s[k] for s in hs if k in s and (hn is None or s.get("h") == hn)]
                if v:
                    tot, seen = tot + (v[-1] - v[0]), True
            if seen:
                out["host"][k.replace("_total", "_delta")] = round(tot, 1)
        if len(names) > 1:  # the merged "host" block above is the max/mean over all hosts' samples
            out["by_host"] = {}
            for hn in names:
                sub = [s for s in hs if s.get("h") == hn]
                d = {}
                for k in ("cpu_pct", "mem_avail_mb", "disk_busy_pct", "data_disk_used_pct", "net_rx_mbs", "net_tx_mbs"):
                    vals = [s[k] for s in sub if isinstance(s.get(k), (int, float))]
                    if vals:
                        d[k] = {"max": round(max(vals), 1), "mean": round(sum(vals) / len(vals), 1)}
                rx = [s["net_rx_total_mb"] for s in sub if "net_rx_total_mb" in s]
                if len(rx) >= 2:
                    d["net_rx_delta_mb"] = round(rx[-1] - rx[0], 1)
                out["by_host"][hn] = d
        if self.tripped:
            out["brake"] = self.tripped
        return out


# ----------------------------------------------------------------------------- orgs

class Orgs(list):
    """One Ctx per org: meta.org_key_files (list of key files, mode 600), else just the target's
    own key. Every client shares the scenario's run id, so its boxes are tagged and swept; call
    .cleanup() (or use as a context manager) to delete what the extra clients created."""

    def __init__(self, ctx):
        super().__init__()
        self.ctx = ctx
        files = ctx.t.meta.get("org_key_files") or []
        self.append(ctx)
        for path in files:
            try:
                key = open(os.path.expanduser(path)).read().strip()
            except OSError:
                continue
            if not key or key == ctx.t.key:
                continue
            t = core.Target(name=f"{ctx.t.name}:{os.path.basename(path)}", api=ctx.t.api, key=key, allow=ctx.t.allow,
                            template=ctx.t.template, shape=ctx.t.shape, budget_sandboxes=ctx.t.budget_sandboxes,
                            meta=ctx.t.meta)
            self.append(core.Ctx(t, ctx.run_id))

    @property
    def spread(self):
        return len(self) > 1

    def cleanup(self):
        for c in self[1:]:
            for sid in list(c.sandboxes):
                try:
                    if c.delete(sid) in GONE:
                        c.sandboxes.remove(sid)
                except Exception:  # noqa: BLE001
                    pass

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.cleanup()
        return False


# ----------------------------------------------------------------------------- leave nothing behind

GONE = (200, 202, 204, 404)   # a DELETE answered with one of these: the box is gone or going
# A run id: giga's 20261016T140222-6d378c, the Load Lab's ll-20261018T121207-f5c9. A box name
# that starts with one (optionally after "giga-") belongs to that run: core.tag_create names every
# Load Lab box <run id>-<8 hex>.
_NAME_RUN = re.compile(r"^(?:giga-)?((?:ll-)?\d{8}t\d{6}-[0-9a-f]+)(?:-|$)")


_RUN_TS = re.compile(r"^(?:giga-)?(?:ll-)?(\d{8}[Tt]\d{6})")


def run_started(run_id):
    """The UTC epoch in a run id (20261016T140222-6d378c, ll-20261018T121207-f5c9), or None."""
    m = _RUN_TS.match(str(run_id or ""))
    if not m:
        return None
    import calendar
    return calendar.timegm(time.strptime(m.group(1).upper(), "%Y%m%dT%H%M%S"))


def run_of(box):
    """The giga run a sandbox row belongs to: metadata.giga_run, else the run id its name starts
    with, else None."""
    run = (box.get("metadata") or {}).get("giga_run")
    if run:
        return str(run)
    m = _NAME_RUN.match(str(box.get("name") or "").lower())
    return m.group(1) if m else None


def _parent(box):
    return (box.get("metadata") or {}).get("forkedFrom") or box.get("forked_from_id") or box.get("parent_id")


def run_boxes(rows, run_id, born=()):
    """The rows of one org's sandbox list that belong to run_id: tagged with it (metadata.giga_run
    or the name), listed in born (every id the run's clients were handed back), or forked from one
    of those. A fork child carries the API's {forkedFrom, snapshotId} metadata, never ours."""
    born, low = set(born or ()), str(run_id).lower()
    hit = {r.get("id") for r in rows if r.get("id") in born or str(run_of(r) or "").lower() == low}
    grew = True
    while grew:
        grew = False
        for r in rows:
            p = _parent(r)
            if r.get("id") not in hit and p and (p in hit or p in born):
                hit.add(r.get("id"))
                grew = True
    return [r for r in rows if r.get("id") in hit]


def key_files(cfg, name=""):
    """[(label, key_file)] of every key giga holds for one target (its targets.json entry): its own
    key, meta.org_key_files and meta.other_key_file. A run's boxes can only be in these orgs, so a
    sweep that lists all of them sees everything a run made. Labels match aggressor_orgs()."""
    meta = cfg.get("meta") or {}
    out = []
    if cfg.get("key_file"):
        out.append((name or "main", cfg["key_file"]))
    for path in list(meta.get("org_key_files") or []) + ([meta["other_key_file"]] if meta.get("other_key_file") else []):
        out.append((f"{name}:{os.path.basename(path)}", path))
    seen, uniq = set(), []
    for label, path in out:
        if path not in seen:
            seen.add(path)
            uniq.append((label, path))
    return uniq


def clients(api, keys, run_id):
    """[(label, Ctx)] for [(label, key_file)]: a fresh, untapped client per org (a key read from
    its file, never printed). An unreadable file is skipped; a key seen twice is listed once."""
    out, seen = [], set()
    for label, path in keys:
        try:
            key = open(os.path.expanduser(path)).read().strip()
        except OSError:
            continue
        if not key or key in seen:
            continue
        seen.add(key)
        out.append((label, core.Ctx(core.Target(name=label, api=api.rstrip("/"), key=key), run_id)))
    return out


def reap(orgs, run_id, settle_s=180, born=(), step_s=5.0):
    """Delete everything run_id left in these orgs ([(label, Ctx)]) and wait until no list shows
    it. sweep() only ASSERTS; this is the cleanup a run's end owes. A delete the API refuses (429
    while a tenant flood has the org at its write limit, 409, 5xx) is retried on the next pass, so
    a refused delete can no longer drop a box from the books, which is how 62 boxes outlived two
    lane runs on 2026-10-18 (every one tagged; aggressors.rm gave up after six 429s).
    Returns {"leaked": boxes still listed, "swept": deleted here, "left": [...], "unverified":
    [orgs whose list failed], "orgs": {label: {"swept", "left"[, "error"]}}}."""
    deadline = time.time() + settle_s
    deleted, per = set(), {label: {"swept": 0, "left": 0} for label, _ in orgs}
    while True:
        left, unverified = [], []
        for label, c in orgs:
            o = per[label]
            rows, code = _list_all(c, "/v1/sandboxes")
            if code != 200:
                unverified.append(label)
                o["error"] = f"list HTTP {code}"
                continue
            o.pop("error", None)
            mine = [r for r in run_boxes(rows, run_id, born) if r.get("state") != "deleted"]
            o["left"] = len(mine)
            limited = False
            for r in mine:
                left.append(f"{label}:{r.get('id')}:{r.get('state')}")
                if r.get("state") == "deleting" or limited:
                    continue
                dc, _, _ = c.req("DELETE", f"/v1/sandboxes/{r.get('id')}", timeout=60, retry_429=False)
                if dc in GONE:
                    if r.get("id") not in deleted:
                        deleted.add(r.get("id"))
                        o["swept"] += 1
                elif dc == 429:
                    limited = True   # the org is at its write limit: the next pass retries
        if (not left and not unverified) or time.time() >= deadline:
            break
        time.sleep(step_s)
    return {"leaked": len(left), "swept": len(deleted), "left": left[:50], "unverified": unverified, "orgs": per}


def _list_all(ctx, path):
    rows, offset = [], 0
    for _ in range(100):
        sep = "&" if "?" in path else "?"
        code, b, _ = ctx.req("GET", f"{path}{sep}paginated=true&limit=100&offset={offset}", timeout=60)
        if code != 200:
            return rows, code
        if isinstance(b, list):
            rows.extend(b)
            return rows, code
        page = (b or {}).get("rows") or (b or {}).get("data") or (b or {}).get("templates") or (b or {}).get("keys") or []
        rows.extend(page)
        if not (b or {}).get("has_more") or not page:
            return rows, code
        offset += len(page)
    return rows, 200


def sweep(ctx, settle_s=60, clients=None):
    """Assert the run left nothing behind: no sandbox tagged with this run's giga_run still
    alive, no template or API key whose name carries the run id. Deletes still in flight get
    settle_s to finish. Raises Fail naming what leaked; returns the counts otherwise."""
    clients = clients or [ctx]
    run = ctx.run_id
    low = run.lower()
    deadline = time.time() + settle_s
    leaked = {}
    while True:
        leaked = {"sandboxes": [], "templates": [], "keys": []}
        for c in clients:
            rows, _ = _list_all(c, "/v1/sandboxes")
            leaked["sandboxes"] += [f"{r.get('id')}:{r.get('state')}" for r in run_boxes(rows, run)
                                    if r.get("state") not in ("deleted", "deleting")]
            trows, _ = _list_all(c, "/v1/templates")
            leaked["templates"] += [str(r.get("name")) for r in trows if low in str(r.get("name", "")).lower()
                                    and r.get("state") not in ("deprecated", "deleted", "failed")]
            krows, _ = _list_all(c, "/v1/auth/api-keys")
            leaked["keys"] += [str(r.get("name")) for r in krows
                               if low in str(r.get("name", "")).lower() and not r.get("revoked_at") and not r.get("revokedAt")]
        if not any(leaked.values()) or time.time() >= deadline:
            break
        time.sleep(5)
    if any(leaked.values()):
        raise Fail("left behind: " + "; ".join(f"{k} {v[:8]}" for k, v in leaked.items() if v))
    return {k: 0 for k in leaked}


# ----------------------------------------------------------------------------- same machine

def arm_state(ctx, sid, mb=128):
    """RAM bytes + a running process a cold boot cannot fake. Returns (sha, pid)."""
    import checks_startkind as sk
    return sk.arm_state(ctx, sid, mb)


def verify_state(ctx, sid, sha, pid, what="resume"):
    """Verify the original RAM/process/clock oracle; return midpoint clock skew in seconds.

    Raises core.StateLoss only for proven loss, StateProbeIncomplete for failed/malformed
    probes, or StateProbeSlow for the existing slow-sample contract. All remain Fail.
    """
    import checks_startkind as sk
    return sk.verify_same_machine(ctx, sid, sha, pid, what)


# ----------------------------------------------------------------------------- scale

def scale(ctx, key, small, large):
    """A scenario's size: meta.load[key] wins, then meta.load_scale ('large' on the load lane,
    else 'small'), then env GIGA_LOAD_<KEY>."""
    load = ctx.t.meta.get("load") or {}
    if key in load:
        return load[key]
    env = os.environ.get(f"GIGA_LOAD_{key.upper()}")
    if env:
        return type(small)(env) if not isinstance(small, (list, tuple)) else [int(x) for x in env.split(",")]
    return large if ctx.t.meta.get("load_scale") == "large" else small


def load_dir(ctx, scenario):
    d = os.path.join(os.environ.get("GIGA_LOAD_DIR", "/var/lib/giga/load"), ctx.run_id)
    try:
        os.makedirs(d, exist_ok=True)
    except OSError:
        d = os.path.join("/tmp", "giga-load", ctx.run_id)
        os.makedirs(d, exist_ok=True)
    return os.path.join(d, f"{scenario}.jsonl")


# ----------------------------------------------------------------------------- aggressors (CONTINUITY.md)

AGGRESSORS: dict = {}


def register_aggressor(col):
    """Class decorator: the scenario files register one adapter per CONTINUITY.md column
    (C1–C20). An adapter is a small class over the scenario's own helpers."""
    def deco(cls):
        cls.col = col
        AGGRESSORS[col] = cls
        return cls
    return deco


class Aggressor:
    """One load condition, run in OTHER orgs beside a victim.

    setup()     make what the rounds need (boxes, a parent, a server); may raise Skip (the cell
                is then graded '—', not applicable here)
    round()     one bounded unit of load (a storm, a burst, one fault cycle), ≤ ~2 min; returns a
                dict of counts ({"ops", "ok", "shed", "errors"} at least)
    teardown()  undo setup; must never raise

    Intensity is one of small (Dev), knee (the twin), large (the load lane); size() picks.
    The adapter's own failures are recorded in stats, never raised: an aggressor that could
    not produce its load makes the cell's evidence say so, it does not grade the victim."""
    col = "C?"
    name = "aggressor"
    needs_host = False      # needs ssh to the sandbox host(s) (chaos, host-side storms)
    dangerous = False       # pushes a host to a guard (memory/disk): opt-in only
    rounds_spaced_s = 0.0   # idle between rounds (fault cycles)

    def __init__(self, ctx, orgs, intensity="small", stop=None):
        self.ctx, self.orgs, self.intensity = ctx, list(orgs), intensity
        self.stop = stop or threading.Event()
        self.stats = {"rounds": 0, "ops": 0, "ok": 0, "shed": 0, "errors": 0, "error_kinds": {}, "round_ms": []}
        self._i = 0

    def size(self, small, knee, large):
        return {"small": small, "knee": knee, "large": large}.get(self.intensity, small)

    def org(self):
        """Round-robin over the aggressor's orgs."""
        c = self.orgs[self._i % len(self.orgs)]
        self._i += 1
        return c

    def setup(self):
        pass

    def round(self):
        return {}

    def teardown(self):
        pass

    def add(self, out):
        s = self.stats
        for k in ("ops", "ok", "shed", "errors"):
            s[k] += int((out or {}).get(k, 0) or 0)
        for k, v in ((out or {}).get("error_kinds") or {}).items():
            s["error_kinds"][k] = s["error_kinds"].get(k, 0) + v

    def err(self, kind):
        self.stats["errors"] += 1
        k = str(kind)[:80]
        self.stats["error_kinds"][k] = self.stats["error_kinds"].get(k, 0) + 1


def aggressor_orgs(ctx):
    """Clients for the aggressor: every org in meta.org_key_files, else meta.other_key_file,
    each its own Ctx sharing the run id (so its boxes are tagged and swept). Never the
    victim's own key."""
    files = list(ctx.t.meta.get("org_key_files") or [])
    if not files and ctx.t.meta.get("other_key_file"):
        files = [ctx.t.meta["other_key_file"]]
    out = []
    for path in files:
        try:
            key = open(os.path.expanduser(path)).read().strip()
        except OSError:
            continue
        if not key or key == ctx.t.key:
            continue
        t = core.Target(name=f"{ctx.t.name}:{os.path.basename(path)}", api=ctx.t.api, key=key, allow=ctx.t.allow,
                        template=ctx.t.template, shape=ctx.t.shape, budget_sandboxes=ctx.t.budget_sandboxes,
                        meta=ctx.t.meta)
        out.append(core.Ctx(t, ctx.run_id))
    return out


class aggressor:
    """with aggressor("C2", ctx, orgs, intensity="knee", warmup_s=30) as a: ...victim...

    Runs the column's rounds back to back in a background thread from setup until the block
    exits (or duration_s passes), after warmup_s of load before the block starts. On exit:
    stop, join, teardown, and delete whatever the aggressor's clients still hold. a.stats
    is the achieved intensity; a.skipped says why the column does not apply."""

    def __init__(self, name, ctx, orgs=None, duration_s=None, intensity="small", warmup_s=30.0):
        if name not in AGGRESSORS:
            raise KeyError(f"no aggressor registered for {name} (have {sorted(AGGRESSORS)})")
        self.name, self.ctx = name, ctx
        self.orgs = orgs if orgs is not None else aggressor_orgs(ctx)
        self.duration_s, self.warmup_s = duration_s, float(warmup_s)
        self.stop = threading.Event()
        self.a = AGGRESSORS[name](ctx, self.orgs or [ctx], intensity, self.stop)
        self.skipped, self.thread, self.t0 = None, None, None
        self.stats = self.a.stats

    def _loop(self):
        end = (self.t0 + self.duration_s) if self.duration_s else None
        while not self.stop.is_set() and (end is None or time.time() < end):
            r0 = time.time()
            try:
                self.a.add(self.a.round())
            except Skip as e:
                self.skipped = self.skipped or f"round: {e}"
                break
            except Exception as e:  # noqa: BLE001 — the aggressor's failure is evidence, not the victim's grade
                self.a.err(f"{type(e).__name__}: {e}")
                self.stop.wait(2.0)
            self.stats["rounds"] += 1
            self.stats["round_ms"].append(round((time.time() - r0) * 1000))
            if self.a.rounds_spaced_s:
                self.stop.wait(self.a.rounds_spaced_s)

    def __enter__(self):
        if not self.orgs and self.a.needs_host is False and self.name not in ("C0",):
            self.skipped = "no aggressor org (meta.org_key_files / meta.other_key_file)"
            return self
        if self.a.needs_host and not host_target(self.ctx) and not self.ctx.t.meta.get("hosts"):
            self.skipped = "needs host access (meta.host_ssh / meta.hosts)"
            return self
        if self.a.dangerous and os.environ.get("GIGA_CONTINUITY_DANGEROUS") != "1":
            self.skipped = "pushes a host to its memory/disk guard: opt-in with GIGA_CONTINUITY_DANGEROUS=1 (twin or lane)"
            return self
        try:
            self.a.setup()
        except Skip as e:
            self.skipped = f"setup: {e}"
            self._teardown()
            return self
        except Exception as e:  # noqa: BLE001
            self.skipped = f"setup failed: {type(e).__name__}: {str(e)[:200]}"
            self._teardown()
            return self
        self.t0 = time.time()
        self.thread = threading.Thread(target=self._loop, daemon=True)
        self.thread.start()
        self.stop.wait(self.warmup_s)
        return self

    def _teardown(self):
        try:
            self.a.teardown()
        except Exception as e:  # noqa: BLE001
            self.stats["teardown_error"] = f"{type(e).__name__}: {str(e)[:200]}"
        for c in (self.orgs or []):
            for sid in list(c.sandboxes):
                try:
                    if c.delete(sid) in GONE:   # a refused delete keeps the box on the books for the run's sweep
                        c.sandboxes.remove(sid)
                except Exception:  # noqa: BLE001
                    pass

    def __exit__(self, *exc):
        self.stop.set()
        if self.thread:
            self.thread.join(timeout=600)
            self.stats["still_running_after_join"] = self.thread.is_alive()
        if self.t0 is not None:
            self.stats["active_s"] = round(time.time() - self.t0, 1)
            self._teardown()
        return False

    def summary(self):
        s = dict(self.stats)
        rm = s.pop("round_ms", [])
        s["round_ms"] = dist(rm)
        s["skipped"] = self.skipped
        s["col"], s["name"], s["intensity"] = self.name, self.a.name, self.a.intensity
        return s
