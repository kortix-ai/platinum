"""Live Platinum backend — real sandboxes on the ISOLATED bench lane.

The simulator in platinum.py stays the default. This module drives a real
control plane over its public API and turns a workload run into an ascent
Result. It is fenced to the bench: `BenchTarget` refuses any API host that is
not on the allowlist, and refuses every *.platinum.dev API host outright, so a
mis-set env var cannot point the optimizer at a customer lane.

What one workload run measures, per sandbox (all client-observed unless noted):
  post_ms     POST /v1/sandboxes round trip (admission + scheduling decision)
  ready_ms    POST sent -> GET shows state=running   (user-perceived spawn)
  srv_ms      started_at - created_at from the CP      (server-side, no poll error)
  exec_ms     the verification exec round trip
  delete_ms   DELETE round trip
and three anti-cheat checks that make a sandbox count as a VERIFIED task:
  nonce       the guest computed sha256(nonce) itself and it matches ours
  shape       the guest sees the vCPUs and RAM we asked for (no silent shrink)
  no leak     after DELETE the sandbox is really gone (404 / deleted)

cost_per_ktask uses EXTERNAL cost truth (Scaleway list price of the bench
boxes x wall seconds), never a number the system under test reports.
"""
from __future__ import annotations

import concurrent.futures as cf
import hashlib
import json
import os
import secrets
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime

from ..types import Pruned, Result

# EUR/hour list prices of the bench boxes (Scaleway fr-par, 2026-10). External
# cost truth: the optimizer can't move these by changing what Platinum reports.
FLEET_EUR_PER_HOUR = float(os.environ.get("BENCH_FLEET_EUR_PER_HOUR", str(0.213 + 0.043)))

TERMINAL = {"running", "failed-start", "failed", "error", "deleted", "stopped"}


def _pct(vals, q):
    if not vals:
        return None
    s = sorted(vals)
    return s[max(0, min(len(s) - 1, int(round(q * (len(s) - 1)))))]


def _ts(s):
    try:
        return datetime.fromisoformat(str(s).replace("Z", "+00:00")).timestamp()
    except Exception:
        return None


class BenchTarget:
    """One bench control plane. Every request goes through _guard()."""

    def __init__(self, base_url=None, api_key=None, admin_token=None, allowed=None):
        self.base = (base_url or os.environ.get("BENCH_API", "")).rstrip("/")
        self.key = api_key or os.environ.get("BENCH_API_KEY", "")
        self.admin = admin_token or os.environ.get("BENCH_ADMIN_TOKEN", "")
        self.allowed = set(allowed or os.environ.get("BENCH_ALLOWED_HOSTS", "78.232.61.137").split(","))
        self._guard()

    def _guard(self):
        host = urllib.parse.urlparse(self.base).hostname or ""
        if host.endswith("platinum.dev"):
            raise RuntimeError(f"refusing {host}: platinum.dev API hosts are customer lanes, never a bench")
        if host not in self.allowed:
            raise RuntimeError(f"refusing {host}: not in BENCH_ALLOWED_HOSTS {sorted(self.allowed)}")
        if not self.key:
            raise RuntimeError("BENCH_API_KEY is required")

    def req(self, method, path, body=None, timeout=30, admin=False):
        tok = self.admin if admin else self.key
        data = json.dumps(body).encode() if body is not None else None
        r = urllib.request.Request(self.base + path, data=data, method=method,
                                   headers={"Authorization": f"Bearer {tok}", "Content-Type": "application/json"})
        t = time.perf_counter()
        try:
            with urllib.request.urlopen(r, timeout=timeout) as resp:
                raw = resp.read()
                code = resp.status
        except urllib.error.HTTPError as e:
            raw, code = e.read(), e.code
        except Exception as e:  # connection refused / timeout: the CP itself failed
            return 0, {"error": str(e)[:200]}, (time.perf_counter() - t) * 1000.0
        ms = (time.perf_counter() - t) * 1000.0
        try:
            return code, json.loads(raw or b"null"), ms
        except ValueError:
            return code, {"raw": raw[:200].decode("utf-8", "replace")}, ms

    def health(self):
        code, _, ms = self.req("GET", "/health", timeout=5)
        return code == 200, ms


RETRYABLE = {429, 503}


def one_task(t: BenchTarget, template, cpu, ram_mb, disk_gb, run_id, hold_s=0.0, ready_timeout=120.0,
             retries=0, rng=None):
    """Spawn -> verify -> (hold) -> delete one sandbox. Never raises: a failure
    is a data point, recorded with the phase it died in.

    retries > 0 models a real client: a 429/503 admission refusal is retried
    with jittered exponential backoff (0.5 s doubling, capped at 4 s), and
    ready_ms is measured from the FIRST attempt, so time spent queued behind
    capacity counts against the latency the user sees."""
    nonce = secrets.token_hex(16)
    rec = {"run": run_id, "outcome": "?", "phase": "post", "cpu": cpu, "ram_mb": ram_mb, "attempts": 0}
    t0 = time.perf_counter()
    rng = rng or secrets.SystemRandom()
    for attempt in range(retries + 1):
        rec["attempts"] = attempt + 1
        code, b, ms = t.req("POST", "/v1/sandboxes", {
            "template": template, "cpu": cpu, "ram_mb": ram_mb, "disk_gb": disk_gb,
            "metadata": {"bench_run": run_id}}, timeout=60)
        if code not in RETRYABLE or attempt == retries:
            break
        time.sleep(min(4.0, 0.5 * 2 ** attempt) * (0.5 + rng.random()))
    rec["post_ms"], rec["post_http"] = round(ms, 1), code
    sid = (b or {}).get("id") if isinstance(b, dict) else None
    if not sid:
        rec["outcome"] = "rejected"
        # Name WHICH limit refused it: a policy ceiling (in-flight cap, rate
        # bucket, org pool) and a capacity refusal are different findings.
        b = b if isinstance(b, dict) else {}
        why = b.get("code") or str(code)
        if b.get("bucket"):
            why += f":{b['bucket']}-bucket"
        elif "inflight" in b:
            why += f":inflight {b.get('inflight')}/{b.get('cap')}"
        elif b.get("resource"):
            why += f":pool {b['resource']}"
        elif b.get("error"):
            why += ":" + str(b["error"])[:60]
        rec["error"] = f"http {code} {why}"[:120]
        return rec
    rec["id"] = sid
    rec["phase"] = "boot"
    state, row = (b or {}).get("state"), b
    deadline = time.perf_counter() + ready_timeout
    # 0.25 s is the official Python SDK's wait_running() interval (sdk-py
    # __init__.py:1309): this polling load on the CP is what real clients cause.
    while state not in TERMINAL and time.perf_counter() < deadline:
        time.sleep(0.25)
        c2, row2, _ = t.req("GET", f"/v1/sandboxes/{sid}", timeout=15)
        if c2 == 200 and isinstance(row2, dict):
            row, state = row2, row2.get("state")
    rec["state"] = state
    if state != "running":
        rec["outcome"] = "timeout" if state not in TERMINAL else "failed-start"
        rec["error"] = str((row or {}).get("error") or state)[:160]
    else:
        rec["ready_ms"] = round((time.perf_counter() - t0) * 1000.0, 1)
        row = row or {}
        # GET /v1/sandboxes/:id is camelCase; the create response and CLI are snake_case
        a = _ts(row.get("createdAt") or row.get("created_at"))
        s = _ts(row.get("startedAt") or row.get("started_at"))
        if a and s:
            rec["srv_ms"] = round((s - a) * 1000.0, 1)
        rec["host"] = row.get("hostId") or row.get("host_id")
        # verification: the guest must do the work itself, on the shape we paid for
        rec["phase"] = "verify"
        cmd = (f"printf %s {nonce} | sha256sum | cut -c1-64; nproc; "
               "awk '/MemTotal/{print int($2/1024)}' /proc/meminfo")
        c3, ex, ems = t.req("POST", f"/v1/sandboxes/{sid}/exec", {"cmd": cmd, "timeout_ms": 20000}, timeout=40)
        rec["exec_ms"] = round(ems, 1)
        out = (ex.get("result") or ex) if isinstance(ex, dict) else {}   # /exec nests under "result"
        rec["exec_exit"] = out.get("exit_code")
        lines = str(out.get("stdout", "")).split() if c3 == 200 and out.get("exit_code") == 0 else []
        want = hashlib.sha256(nonce.encode()).hexdigest()
        rec["nonce_ok"] = bool(lines) and lines[0] == want
        try:
            rec["guest_cpu"], rec["guest_ram_mb"] = int(lines[1]), int(lines[2])
        except (IndexError, ValueError):
            rec["guest_cpu"] = rec["guest_ram_mb"] = None
        # MemTotal sits below the allocation (kernel + firmware reservations); a
        # silent shrink shows up as well under 80% of what was asked for.
        rec["shape_ok"] = (rec["guest_cpu"] == cpu and rec["guest_ram_mb"] is not None
                           and rec["guest_ram_mb"] >= 0.80 * ram_mb)
        rec["outcome"] = "verified" if (rec["nonce_ok"] and rec["shape_ok"]) else "unverified"
        if hold_s > 0:
            time.sleep(hold_s)
    rec["phase"] = "delete"
    c4, _, dms = t.req("DELETE", f"/v1/sandboxes/{sid}", timeout=60)
    rec["delete_ms"], rec["delete_http"] = round(dms, 1), c4
    rec["leaked"] = c4 not in (200, 202, 204, 404)
    rec["total_ms"] = round((time.perf_counter() - t0) * 1000.0, 1)
    return rec


def leak_sweep(t: BenchTarget, run_id, wait_s=60.0):
    """After a run: any sandbox tagged with this run that is not gone is a leak."""
    deadline = time.time() + wait_s
    left = []
    while time.time() < deadline:
        code, b, _ = t.req("GET", "/v1/sandboxes?limit=500", timeout=30)
        rows = b if isinstance(b, list) else (b or {}).get("sandboxes", (b or {}).get("data", [])) if isinstance(b, dict) else []
        left = [r.get("id") for r in rows if isinstance(r, dict)
                and (r.get("metadata") or {}).get("bench_run") == run_id
                and r.get("state") not in ("deleted", "deleting")]
        if not left:
            return []
        time.sleep(3)
    return left


def reap_bench_sandboxes(t: BenchTarget, older_than_s=600.0, keep_prefixes=("churn-pool",)):
    """Janitor: delete sandboxes a bench run tagged (metadata.bench_run) and then
    abandoned — a killed loop leaves its in-flight trial running, which holds
    host capacity and biases every later measurement (it stalled the first twin
    surface: wait_idle never saw an idle host). Only rows older than
    `older_than_s` are touched, so another live process's in-flight sandboxes
    (seconds old) are safe; long-lived pools opt out by tag prefix."""
    code, b, _ = t.req("GET", "/v1/sandboxes?limit=500", timeout=30)
    rows = b if isinstance(b, list) else (b or {}).get("sandboxes", []) if isinstance(b, dict) else []
    now, gone = time.time(), []
    for r in rows:
        if not isinstance(r, dict) or r.get("state") in ("deleted", "deleting"):
            continue
        tag = str((r.get("metadata") or {}).get("bench_run") or "")
        born = _ts(r.get("createdAt") or r.get("created_at"))
        if tag and not tag.startswith(keep_prefixes) and born and now - born > older_than_s:
            if t.req("DELETE", f"/v1/sandboxes/{r['id']}", timeout=60)[0] in (200, 202, 204, 404):
                gone.append(r["id"])
    return gone


def summarize(recs, wall_s):
    ok = [r for r in recs if r["outcome"] == "verified"]
    ready = [r["ready_ms"] for r in recs if "ready_ms" in r]
    srv = [r["srv_ms"] for r in recs if "srv_ms" in r]
    n = len(recs)
    by = {}
    for r in recs:
        by[r["outcome"]] = by.get(r["outcome"], 0) + 1
    return {
        "n": n, "wall_s": round(wall_s, 2), "outcomes": by,
        "verified": len(ok), "success_rate": (len(ok) / n) if n else 0.0,
        "ready_p50": _pct(ready, .5), "ready_p95": _pct(ready, .95), "ready_p99": _pct(ready, .99),
        "ready_max": max(ready) if ready else None,
        "srv_p50": _pct(srv, .5), "srv_p95": _pct(srv, .95),
        "post_p95": _pct([r["post_ms"] for r in recs if "post_ms" in r], .95),
        "exec_p95": _pct([r["exec_ms"] for r in recs if "exec_ms" in r], .95),
        "delete_p95": _pct([r["delete_ms"] for r in recs if "delete_ms" in r], .95),
        "throughput_per_s": (len(ok) / wall_s) if wall_s > 0 else 0.0,
        "errors": sorted({r.get("error", "") for r in recs if r.get("error")})[:6],
    }


class Ledger:
    """Append-only JSONL of every run (summary + per-sandbox records): the audit
    trail and the panel's raw data. One writer lock; readers tolerate a torn tail."""

    def __init__(self, path=None):
        self.path = path or os.environ.get("BENCH_LEDGER", "/root/benchruns.jsonl")
        self._lock = threading.Lock()

    def append(self, entry):
        line = json.dumps(entry, separators=(",", ":"))
        with self._lock, open(self.path, "a") as f:
            f.write(line + "\n")


def wait_idle(t: BenchTarget, timeout_s=90.0):
    """Block until every ready host reports zero allocated vCPU. Deleted
    sandboxes release capacity a beat after their rows go; a storm started
    before that inherits a 'full' host and measures the previous run, not
    itself (it also walks straight into the spawn-lock deadlock, BENCH.md P4).
    Needs the admin token; returns seconds waited, or None if it can't tell."""
    if not t.admin:
        return None
    t0 = time.time()
    while time.time() - t0 < timeout_s:
        code, b, _ = t.req("GET", "/v1/admin/hosts", admin=True, timeout=15)
        rows = b if isinstance(b, list) else (b or {}).get("hosts", []) if isinstance(b, dict) else []
        ready = [h for h in rows if isinstance(h, dict) and h.get("state") == "ready"]
        if code == 200 and ready and all(float(h.get("cpu_allocated") or 0) == 0 for h in ready):
            return round(time.time() - t0, 1)
        time.sleep(2)
    return round(time.time() - t0, 1)


def storm(t: BenchTarget, n, concurrency, template, cpu=1, ram_mb=512, disk_gb=2, hold_s=0.0,
          label="storm", ledger: Ledger | None = None, extra=None, retries=0):
    """W1 spawn storm: n tasks at the given concurrency. Returns the summary."""
    run_id = f"{label}-{int(time.time())}-{secrets.token_hex(3)}"
    idle_wait = wait_idle(t)
    cp_ok_before, _ = t.health()
    t0 = time.perf_counter()
    with cf.ThreadPoolExecutor(max_workers=max(1, concurrency)) as ex:
        recs = list(ex.map(lambda _i: one_task(t, template, cpu, ram_mb, disk_gb, run_id, hold_s,
                                               retries=retries), range(n)))
    wall = time.perf_counter() - t0
    leaks = leak_sweep(t, run_id)
    cp_ok_after, _ = t.health()
    s = summarize(recs, wall)
    s.update({"run": run_id, "label": label, "concurrency": concurrency, "template": template,
              "shape": {"cpu": cpu, "ram_mb": ram_mb, "disk_gb": disk_gb}, "hold_s": hold_s,
              "leaks": leaks, "cp_ok": cp_ok_before and cp_ok_after, "ts": time.time(),
              "idle_wait_s": idle_wait, "retries": retries,
              "retried_tasks": sum(1 for r in recs if r.get("attempts", 1) > 1)})
    s["cost_per_ktask"] = (FLEET_EUR_PER_HOUR / 3600.0 * wall / s["verified"] * 1000.0) if s["verified"] else None
    if extra:
        s.update(extra)
    if ledger:
        ledger.append({"kind": "run", "summary": s, "records": recs})
    return s


def gates(s, p95_budget_ms):
    """Hard constraints (benchmark-design.md §3, the subset a bench run can see).
    Each is a magnitude so ascent's feasibility-first ranking can order the
    infeasible ones too; 0 means green."""
    n = max(1, s["n"])
    return {
        "failed_start": (s["outcomes"].get("failed-start", 0) + s["outcomes"].get("timeout", 0)) / n,
        "rejected": s["outcomes"].get("rejected", 0) / n,
        "unverified": s["outcomes"].get("unverified", 0) / n,
        "leaked": float(len(s["leaks"])),
        "cp_down": 0.0 if s["cp_ok"] else 1.0,
        "p95_over_budget": max(0.0, ((s["ready_p95"] or 10 * p95_budget_ms) - p95_budget_ms) / p95_budget_ms),
    }


def read_app_config(t: BenchTarget):
    """{key: row} from GET /internal/admin/config.json (admin token)."""
    code, b, _ = t.req("GET", "/internal/admin/config.json", admin=True, timeout=15)
    if code != 200 or not isinstance(b, dict):
        raise RuntimeError(f"config read failed: http {code} {str(b)[:160]}")
    return {row["key"]: row for row in b.get("config", []) if isinstance(row, dict) and "key" in row}


def apply_app_config(t: BenchTarget, config, bounds=None):
    """Write each knob with PUT /internal/admin/config/<key>, then read the whole
    registry back. Refuses to run if the live registry's bounds have drifted from
    the search space the optimizer was built on: optimizing a stale domain would
    credit configs the CP clamps or rejects. Returns {key: live value}."""
    if not t.admin:
        raise RuntimeError("BENCH_ADMIN_TOKEN is required to write knobs")
    live = read_app_config(t)
    for k, (_d, lo, hi) in (bounds or {}).items():
        row = live.get(k)
        if row is None:
            raise RuntimeError(f"knob {k} is not in the live registry")
        if ("min" in row and abs(float(row["min"]) - lo) > 1e-9) or ("max" in row and abs(float(row["max"]) - hi) > 1e-9):
            raise RuntimeError(f"knob {k} bounds drifted: space [{lo},{hi}] vs live [{row.get('min')},{row.get('max')}]")
    for k, v in config.items():
        code, b, _ = t.req("PUT", f"/internal/admin/config/{urllib.parse.quote(k, safe='')}",
                           {"value": v}, admin=True, timeout=15)
        if code != 200:
            raise RuntimeError(f"knob write {k}={v} failed: http {code} {str(b)[:160]}")
    live = read_app_config(t)
    return {k: live[k]["value"] for k in config if k in live}


class LiveBackend:
    """Applies a knob config to the bench CP, then measures a spawn storm at
    increasing fidelity (rungs) so the pruner can cut a bad config cheaply.

    `apply_fn(target, config) -> dict` writes the knobs and returns what the CP
    reads back; a mismatch is recorded as a violation (a config that silently
    didn't apply must never be credited)."""

    def __init__(self, target: BenchTarget, apply_fn, template, rungs=((8, 8), (16, 16), (32, 32)),
                 shape=(1, 512, 2), p95_budget_ms=30000.0, settle_s=3.0, ledger: Ledger | None = None,
                 retries=8):
        # Default rungs straddle the default capacity (20 vCPU on the bench
        # host): below it every knob config measures the same, so the top rung
        # must exceed it for admission knobs to matter at all.
        self.t, self.apply_fn, self.template = target, apply_fn, template
        self.rungs, self.shape, self.budget = rungs, shape, p95_budget_ms
        self.settle_s, self.ledger, self.retries = settle_s, ledger, retries

    def evaluate(self, config, report=None) -> Result:
        readback = self.apply_fn(self.t, config)
        mismatch = sum(1.0 for k, v in config.items()
                       if k in readback and abs(float(readback[k]) - float(v)) > 1e-6)
        time.sleep(self.settle_s)
        cpu, ram, disk = self.shape
        last = None
        spent = 0.0
        for i, (n, conc) in enumerate(self.rungs):
            last = storm(self.t, n, conc, self.template, cpu, ram, disk, label=f"trial-r{i}",
                         ledger=self.ledger, extra={"config": config, "rung": i}, retries=self.retries)
            spent += last["wall_s"]
            cost = last["cost_per_ktask"] if last["cost_per_ktask"] is not None else 1e9
            if report is not None and i < len(self.rungs) - 1 and report(i, cost):
                raise Pruned()
        v = gates(last, self.budget)
        v["config_not_applied"] = mismatch
        return Result(
            objectives={"cost_per_ktask": last["cost_per_ktask"] if last["cost_per_ktask"] is not None else 1e9,
                        "spawn_p95_ms": last["ready_p95"] if last["ready_p95"] is not None else 1e9},
            feasible=all(x <= 0.0 for x in v.values()),
            violations=v, cost=spent,
            meta={"run": last["run"], "success_rate": last["success_rate"], "srv_p95": last["srv_p95"],
                  "throughput": last["throughput_per_s"]})


def find_knee(t: BenchTarget, template, levels=(1, 2, 4, 8, 16, 32, 64, 96, 128), shape=(1, 512, 2),
              min_success=0.95, p95_budget_ms=30000.0, ledger: Ledger | None = None, on_level=None):
    """Stress-to-break: one wave of `c` sandboxes at concurrency `c`, rising,
    until success drops below `min_success`, p95 blows the budget, or the CP
    stops answering. Returns (rows, knee) where knee is the last level that held."""
    rows, knee = [], None
    cpu, ram, disk = shape
    for c in levels:
        s = storm(t, c, c, template, cpu, ram, disk, label=f"knee-c{c}", ledger=ledger)
        broke = (s["success_rate"] < min_success or not s["cp_ok"]
                 or (s["ready_p95"] or 0) > p95_budget_ms or s["leaks"])
        s["broke"] = bool(broke)
        rows.append(s)
        if on_level:
            on_level(rows, knee)
        if broke:
            break
        knee = c
    return rows, knee
