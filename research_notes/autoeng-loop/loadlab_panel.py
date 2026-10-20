"""loadlab_panel — the panel side of the giga Load Lab (verify/giga/LOADLAB.md).

The page (`/loadlab`) builds a run spec (target, a MIX of load generators, workflows and checks
to run under it), starts it, and draws the run live from the bench-CP Load Lab API. This module
holds the page, a server-side proxy to that API, and a mock of the same contract for development.

  LOADLAB_URL         the engine's /v1 base (default http://78.232.61.137:8090/v1); "mock" serves
                      the built-in mock instead (development, render checks)
  LOADLAB_TOKEN_FILE  the bearer token file (default /root/.loadlab-token, mode 600). The token is
                      added server-side on every proxied call; it never reaches the browser or a log.
  LOADLAB_CAMPAIGN_URL optional read-only campaign API; canonical history stays on LOADLAB_URL.
  LOADLAB_BASELINE_URL optional read-only native baseline API; when configured it is the default.
  LOADLAB_BASELINE_TOKEN_FILE its server-side bearer file (default /root/.loadlab-baseline-token).

Safety: the proxy refuses any spec whose target is prod before it is forwarded (the engine refuses
it again); only /loadlab/api/<path> with a conservative character set is forwarded.
"""
from __future__ import annotations

import json
import math
import os
import random
import re
import threading
import time
import urllib.error
import urllib.request

import panel_labels  # plain names for every internal code (labels.json + check_docs.json)
import panel_evidence

LOADLAB_URL = os.environ.get("LOADLAB_URL", "http://78.232.61.137:8090/v1").rstrip("/")
TOKEN_FILE = os.environ.get("LOADLAB_TOKEN_FILE", "/root/.loadlab-token")
CAMPAIGN_URL = os.environ.get("LOADLAB_CAMPAIGN_URL", "").rstrip("/")
BASELINE_URL = os.environ.get("LOADLAB_BASELINE_URL", "").rstrip("/")
SOURCES = {"canonical": {"label": "Canonical history", "url": LOADLAB_URL, "read_only": False,
                          "token_file": TOKEN_FILE}}
if CAMPAIGN_URL:
    SOURCES["campaign"] = {"label": "Deep correctness campaign", "url": CAMPAIGN_URL, "read_only": True,
                           "token_file": os.environ.get("LOADLAB_CAMPAIGN_TOKEN_FILE", "/root/.loadlab-campaign-token")}
if BASELINE_URL:
    SOURCES["baseline"] = {"label": "Native baseline", "url": BASELINE_URL, "read_only": True,
                           "token_file": os.environ.get("LOADLAB_BASELINE_TOKEN_FILE", "/root/.loadlab-baseline-token")}
MAX_BODY = 64 * 1024

_PATH = re.compile(r"^[A-Za-z0-9_\-./]{1,200}$")
_QUERY = re.compile(r"^[A-Za-z0-9_\-.=&%:,]{0,400}$")
_tok = {}


def _token(path):
    try:
        st = os.stat(path)
    except OSError:
        return ""
    identity = (st.st_ino, st.st_mtime_ns, st.st_size)
    cached = _tok.get(path)
    if not cached or cached[0] != identity:
        try:
            with open(path) as f:
                cached = (identity, f.read().strip())
                _tok[path] = cached
        except OSError:
            return ""
    return cached[1]


def is_prod(spec) -> bool:
    """A spec aimed at prod in any spelling (target name, an URL) is refused."""
    t = str((spec or {}).get("target", "")).strip().lower()
    return t in ("prod", "production") or t.startswith("prod") or "platinum.dev" in t


def _err(code, msg, **extra):
    return code, json.dumps({"error": msg, **extra}).encode()


def proxy(method: str, rest: str, query: str, body: bytes | None):
    """(status, JSON bytes); sources are fixed server-side, never supplied as URLs by the client."""
    if not _PATH.fullmatch(rest or "") or ".." in rest or not _QUERY.fullmatch(query or ""):
        return _err(400, "bad path")
    if rest == "sources" and method == "GET":
        return 200, json.dumps({
            "default": "baseline" if BASELINE_URL else ("campaign" if CAMPAIGN_URL else "canonical"),
            "sources": [{"id": name, "label": s["label"], "read_only": s["read_only"]}
                        for name, s in SOURCES.items()],
        }).encode()
    parts = rest.split("/", 2)
    if len(parts) != 3 or parts[0] != "source" or parts[1] not in SOURCES:
        return _err(404, "unknown evidence source")
    source = SOURCES[parts[1]]
    rest = parts[2]
    if source["read_only"] and method != "GET":
        return _err(403, "evidence source is read-only; use canonical controls to schedule a new test")
    if source["read_only"] and rest.rstrip("/") == "benchmark/runtime":
        return _err(403, "read-only evidence sources do not allow live runtime probes")
    if method == "POST":
        if body is not None and len(body) > MAX_BODY:
            return _err(413, "spec too large")
        if rest.rstrip("/") == "runs":
            try:
                spec = json.loads(body or b"{}")
            except ValueError:
                return _err(400, "spec is not JSON")
            if not isinstance(spec, dict):
                return _err(400, "spec must be an object")
            if is_prod(spec):
                return _err(400, "prod is never a Load Lab target (synthetic only, never load)")
    if source["url"] == "mock":
        code, payload = MOCK_ENGINE.handle(method, rest, query, body)
    else:
        tok = _token(source["token_file"])
        if not tok:
            return _err(503, "Load Lab token missing on the panel for the selected evidence source")
        url = f"{source['url']}/{rest}" + (f"?{query}" if query else "")
        req = urllib.request.Request(url, data=(body or b"{}") if method == "POST" else None, method=method,
                                     headers={"Authorization": f"Bearer {tok}", "Content-Type": "application/json",
                                              "User-Agent": "benchboard-loadlab/1"})
        try:
            with urllib.request.urlopen(req, timeout=15) as r:
                code, payload = r.status, r.read()
        except urllib.error.HTTPError as e:
            return e.code, e.read() or json.dumps({"error": f"engine answered {e.code}"}).encode()
        except Exception as e:  # noqa: BLE001 — never echo the URL/token
            return _err(502, "Load Lab engine unreachable", detail=type(e).__name__)
    if code == 200 and rest == "catalog":
        try:
            cat = json.loads(payload)
            cat["read_only"] = bool(cat.get("read_only") or source["read_only"])
            payload = json.dumps(cat).encode()
        except (ValueError, TypeError, AttributeError):
            return _err(502, "Load Lab catalog is not a valid object")
    return code, payload


# ---------------------------------------------------------------------------------------------
# Mock engine: the LOADLAB.md contract, synthetic data. For development and the render check only.
# ---------------------------------------------------------------------------------------------
_GENS = [
    ("C1", "create storm", "bursts of creates (L2)"), ("C2", "resume storm", "many stopped boxes start at once (L5)"),
    ("C3", "stop storm", "dirty-RAM boxes stop together; snapshot uploads (L6)"), ("C4", "fork storm", "fan-out forks (L11)"),
    ("C5", "cold template wave", "first creates of a fresh template (L20)"), ("C6", "tenant flood", "another org at its limits (L8)"),
    ("C7", "stream firehose", "stdin + stream output + PTYs (L7)"), ("C8", "API read saturation", "list/get/usage polling (L9)"),
    ("C9", "template build storm", "concurrent from-image builds (L10)"), ("C10", "network saturation", "egress + preview ingress (L12)"),
    ("C11", "file I/O", "parallel 200 MB uploads/downloads (L13)"), ("C12", "memory pressure", "fill to the guard (L14)"),
    ("C13", "disk pressure", "fill disks to the guard (L15)"), ("C14", "CPU noisy neighbour", "neighbours spin every core (L4)"),
    ("C15", "host-agent restart", "fault: restart the agent (L17a)"), ("C16", "CP blue-green deploy", "fault: CP swap (L17b)"),
    ("C17", "S3 latency/errors", "fault: +500 ms / 5% errors on S3 (L17d)"), ("C18", "DB latency", "fault: +20 ms DB (L17e)"),
    ("C19", "host↔CP link drop", "fault: 30 s link cut (L17f)"), ("C20", "host-agent upgrade roll", "fault: deploy-hosts style roll (L22)"),
]
_WFS = [("W1", "agent quick session", "episodic", None), ("W2", "coding session", "episodic", None),
        ("W3", "CI job", "episodic", None), ("W4", "data job 200 MB", "episodic", None),
        ("W5", "interactive terminal", "continuous", 1000), ("W6", "live preview app", "continuous", 2000),
        ("W7", "log stream", "continuous", 1000), ("W8", "long-lived agent", "episodic", None),
        ("W9", "fork fan-out", "episodic", None), ("W10", "snapshot to template", "episodic", None),
        ("W11", "docker in sandbox", "episodic", None), ("W12", "autostop and wake", "episodic", None),
        ("W13", "shared volume", "episodic", None), ("W14", "secrets over TLS", "episodic", None),
        ("W15", "compat SDKs", "episodic", None), ("W16", "idle box stays idle", "episodic", None)]
_CHECKS = [("lifecycle.create_exec_delete", "lifecycle", "light"), ("exec.rtt", "exec", "light"),
           ("files.binary_10mib_roundtrip", "files", "light"), ("network.edge_first_byte_and_keepalive", "network", "light"),
           ("integrity.stop_start_keeps_ram_process_clock", "integrity", "light"), ("startkind.resume.local_fresh", "startkind", "light")]
_OPS = ["create", "start", "exec", "get", "expose"]


class _Mock:
    def __init__(self):
        self.runs: dict[str, dict] = {}
        self.lock = threading.Lock()
        self.n = 0

    def catalog(self):
        holder = "time-soak pid=4242 since 2026-10-17T03:21Z" if int(time.time() / 600) % 2 else None
        faults = {f"C{i}" for i in range(15, 21)}
        return {"targets": [{"id": "twin", "scale": "normal", "lock": "/run/bench-twin.lock", "holder": None, "busy": False,
                             "hosts": 1, "cpus_note": "1 host, 8 CPU, prod build", "max_mix_rate_x": 4.0},
                            {"id": "lane", "scale": "large", "lock": "/run/giga-lane.lock", "holder": holder, "busy": bool(holder),
                             "hosts": 2, "cpus_note": "2 hosts + own CP, prod build", "max_mix_rate_x": 8.0},
                            {"id": "dev", "scale": "small", "lock": None, "holder": None, "busy": False,
                             "hosts": 2, "cpus_note": "Development, 2 hosts, shared with the team: small scale only", "max_mix_rate_x": 1.0}],
                "generators": [{"id": g, "name": n, "what": w, "kind": "fault" if g in faults else "load",
                                "dangerous": g in ("C12", "C13"),
                                "targets": ["lane"] if g in ("C16", "C19") else (["twin", "lane"] if g in faults | {"C12", "C13"} else ["twin", "lane", "dev"]),
                                "intensity": {"min": 0.1, "max": 1.0, "default": 1.0}} for g, n, w in _GENS] +
                              [{"id": "mix", "name": "prod mix (L3 open loop)", "what": "prod's op mix as Poisson arrivals at rate_x × prod's average rate",
                                "kind": "load", "targets": ["twin", "lane", "dev"],
                                "rate_x": {"min": 0.1, "default": 1.0, "max": {"twin": 4.0, "lane": 8.0, "dev": 1.0}}}],
                "workflows": [{"id": w, "name": n, "kind": k, "gap_budget_ms": g} for w, n, k, g in _WFS],
                "checks": [{"id": c, "category": cat, "cost": cost, "kind": "correctness"} for c, cat, cost in _CHECKS],
                "presets": [{"id": "prod-mix-2x-interactive", "name": "prod mix 2× + terminal/preview/log victims",
                             "spec": {"target": "lane", "duration_s": 600, "label": "prod mix 2× vs terminal / preview / log",
                                      "load": [{"gen": "mix", "rate_x": 2.0}], "workflows": ["W5", "W6", "W7"], "checks": ["exec.rtt"], "reps": 3}}],
                "limits": {"max_duration_s": 1800, "max_warmup_s": 120, "max_generators": 6, "max_workflows": 8, "max_checks": 10, "reps": [1, 5]},
                "mock": True}

    def start(self, spec):
        with self.lock:
            self.n += 1
            rid = time.strftime("%Y%m%dT%H%M%S", time.gmtime()) + f"-mock{self.n:02d}"
            self.runs[rid] = {"id": rid, "spec": spec, "created": time.time(), "stopped": None}
        return {"id": rid, "state": "queued"}

    def _phase(self, r, now=None):
        now = now or time.time()
        sp = r["spec"]
        q = r["created"] + 4
        w = q + min(int(sp.get("warmup_s", 30)), 15)
        e = w + min(int(sp.get("duration_s", 300)), 240)
        if r["stopped"] and now >= r["stopped"]:
            return "stopped", q, w, min(e, r["stopped"])
        if now < q - 2:
            return "queued", q, w, e
        if now < q:
            return "launching", q, w, e
        if now < w:
            return "warmup", q, w, e
        if now < e:
            return "running", q, w, e
        if now < e + 5:
            return "cooldown", q, w, e
        return "done", q, w, e

    def _point(self, r, t):
        sp = r["spec"]
        noh = sp.get("target") == "dev"  # the engine has no host SSH on Dev: host {} means "not measured"
        rng = random.Random(f"{r['id']}{int(t)}")
        intensity = sum(float(g.get("intensity", g.get("rate_x", 1.0))) for g in sp.get("load") or []) or 0.2
        wave = 1 + 0.35 * math.sin(t / 37.0)
        by = {o: round(max(0.0, base * intensity * wave * rng.uniform(0.8, 1.2)), 2)
              for o, base in zip(_OPS, (0.6, 2.4, 22.0, 9.0, 1.5))}
        cpu = min(0.995, 0.25 + 0.3 * intensity * wave + rng.uniform(-0.04, 0.04))
        hosts = {h: {"cpu": round(min(0.999, cpu * (1.0 if i == 0 else 0.82)), 3), "mem_used": round(0.55 + 0.1 * intensity, 3),
                     "iowait": round(max(0.0, 0.05 * intensity * wave + rng.uniform(-0.02, 0.02)), 3),
                     "disk_busy": round(min(1.0, 0.2 * intensity * wave), 3), "net_rx_mbs": round(60 * intensity * wave, 1),
                     "net_tx_mbs": round(18 * intensity, 1), "vms": 20 + int(10 * intensity)}
                 for i, h in enumerate(["195.154.103.233", "195.154.103.228"][: (2 if sp.get("target") == "lane" else 1)])}
        if noh:
            hosts = {}
        hot = cpu > 0.9
        victims = {}
        for w in sp.get("workflows") or []:
            bad = hot and rng.random() < (0.35 if w in ("W5", "W7") else 0.08)
            victims[w] = {"ok": not bad, "gap_ms": int(rng.uniform(80, 260) * (8 if bad else 1))}
        st = self._phase(r, t)[0]
        return {"t": int(t), "phase": st, "host_access": not noh, "load": {"ops_s": round(sum(by.values()), 2), "by_op": by,
                                      "p50_ms": {"exec": int(9 + 6 * cpu), "start": int(380 + 400 * cpu), "create": int(900 + 700 * cpu)},
                                      "p99_ms": {"exec": int(30 + 300 * cpu ** 3), "start": int(900 + 2500 * cpu ** 3), "create": int(1800 + 3000 * cpu ** 3)},
                                      "shed_s": {"429": round(max(0.0, 0.4 * intensity - 0.3), 2), "503": round(1.5 if hot else 0.0, 2)},
                                      "err_s": round(0.05 if hot and rng.random() < 0.2 else 0.0, 2)},
                "host": hosts, "cp": {"loop_lag_ms": int(3 + 30 * cpu ** 4), "rss_mb": 600 + int(intensity * 40),
                                      "db_conns": 10 + int(8 * intensity), "req_s": round(sum(by.values()) * 1.3, 1)},
                "victims": victims}

    def detail(self, rid):
        r = self.runs.get(rid)
        if not r:
            return None
        st, q, w, e = self._phase(r)
        noh = r["spec"].get("target") == "dev"
        out = {"id": rid, "label": r["spec"].get("label") or "", "target": r["spec"].get("target"), "spec": r["spec"],
               "state": st, "phase": ("load" if st == "warmup" else None), "created": r["created"], "started": q,
               "running_since": w if st not in ("queued", "launching", "warmup") else None,
               "ended": e if st in ("done", "stopped") else None, "holder": None, "host_access": not noh,
               "hosts": [] if noh else ["195.154.103.233", "195.154.103.228"][: (2 if r["spec"].get("target") == "lane" else 1)],
               "host_note": "no host access: Dev hosts are not reachable from the bench CP (CP-side metrics only)" if noh else None}
        if st in ("done", "stopped"):
            out["summary"] = self.summary(r, q, e)
        return out

    def summary(self, r, start, end):
        pts = [self._point(r, t) for t in range(int(start), int(end))]
        grades, why = {}, {}
        for w in r["spec"].get("workflows") or []:
            bad = [p for p in pts if not p["victims"].get(w, {}).get("ok", True)]
            grades[w] = "✗" if len(bad) > 3 else ("~" if bad else "✓")
            if bad:
                why[w] = [f"gap {bad[0]['victims'][w]['gap_ms']} ms at {time.strftime('%H:%M:%S', time.gmtime(bad[0]['t']))} (host cpu {max(h['cpu'] for h in bad[0]['host'].values()):.2f})"]
        checks = {c: {"pass": len(pts) // 15, "fail": 1 if c == "lifecycle.create_exec_delete" else 0} for c in r["spec"].get("checks") or []}
        ops = [p["load"]["ops_s"] for p in pts] or [0]
        noh = r["spec"].get("target") == "dev"
        hosts = {}
        for p in pts:
            for h, v in p["host"].items():
                m = hosts.setdefault(h, {"cpu": 0, "mem_used": 0, "iowait": 0, "disk_busy": 0, "vms": 0})
                for k in m:
                    m[k] = max(m[k], v.get(k) or 0)
        p50 = {o: int(min(p["load"]["p50_ms"].get(o, 9e9) for p in pts)) for o in ("exec", "start", "create")} if pts else {}
        p99 = {o: int(max(p["load"]["p99_ms"].get(o, 0) for p in pts)) for o in ("exec", "start", "create")} if pts else {}
        slow = [{"t": int(start) + 40, "op": "create", "code": 201, "ms": 7420, "attempt_ms": 1910, "client_wait": True},
                {"t": int(start) + 90, "op": "get", "code": 200, "ms": 11499, "attempt_ms": 11499, "client_wait": False}]
        return {"grades": grades, "why": why, "checks": checks,
                "load": {"achieved_ops_s": round(sum(ops) / len(ops), 1), "shed_pct": 2.7, "err_pct": 0.0,
                         "p50_ms": p50, "p99_ms": p99, "max_ms": {o: v * 2 for o, v in p99.items()},
                         "n": {o: 40 * len(pts) // 60 + 1 for o in p50}, "slow": slow},
                "peaks": {"host_cpu": None if noh else max((h["cpu"] for h in hosts.values()), default=0),
                          "cp_loop_lag_ms": max((p["cp"]["loop_lag_ms"] for p in pts), default=0),
                          "hosts": hosts, "window": "whole run"},
                "host_access": not noh,
                "host_note": "no host access: Dev hosts are not reachable from the bench CP (CP-side metrics only)" if noh else None,
                "state_loss": [], "leaked": 0}

    def series(self, rid, since):
        r = self.runs.get(rid)
        if not r:
            return None
        st, q, w, e = self._phase(r)
        hi = min(time.time(), e)
        lo = max(q, since + 1 if since else q)
        return {"points": [self._point(r, t) for t in range(int(lo), int(hi))]}

    def events(self, rid, since):
        r = self.runs.get(rid)
        if not r:
            return None
        st, q, w, e = self._phase(r)
        ev = [{"t": int(q), "type": "phase", "state": "warmup", "phase": "setup", "target": r["spec"].get("target")}]
        if time.time() >= w:
            ev.append({"t": int(w), "type": "phase", "state": "running", "until": int(e)})
        for g in r["spec"].get("load") or []:
            ev.append({"t": int(q) + 1, "type": "generator", "gen": g.get("gen"), "status": "started"})
        for t in range(int(w), int(min(time.time(), e)), 12):
            for c in r["spec"].get("checks") or []:
                ok = not (c == "lifecycle.create_exec_delete" and t % 96 == 0)
                ev.append({"t": t, "type": "check", "check": c, "status": "pass" if ok else "fail", "wall_ms": 900,
                           **({} if ok else {"detail": "create -> 503 host saturated"})})
            for wf in r["spec"].get("workflows") or []:
                if wf in ("W1", "W8") and t % 36 == 0:
                    ev.append({"t": t, "type": "workflow", "row": wf, "rep": 1 + (t // 36) % 3, "status": "pass"})
            if t % 60 == 0 and len(r["spec"].get("load") or []) > 1:
                ev.append({"t": t, "type": "shed_burst", "sheds_s": 7, "codes": [503]})
            if t % 84 == 0:
                ev.append({"t": t, "type": "slow_request", "source": "load", "op": "create", "code": 201, "ms": 7420,
                           "attempt_ms": 1910, "backoff_ms": 5400, "started": t - 7.4})
            if t % 96 == 0:
                ev.append({"t": t, "type": "slow_request", "source": "victim", "op": "get", "code": 200, "ms": 11499,
                           "attempt_ms": 11499, "backoff_ms": 0, "started": t - 11.5})
        if st in ("done", "stopped"):
            ev.append({"t": int(e), "type": "phase", "state": st})
        return {"events": [x for x in ev if x["t"] > (since or 0)]}

    def handle(self, method, rest, query, body):
        q = dict(kv.split("=", 1) for kv in (query or "").split("&") if "=" in kv)
        parts = rest.strip("/").split("/")
        if method == "GET" and parts == ["catalog"]:
            return 200, json.dumps(self.catalog()).encode()
        if parts == ["runs"]:
            if method == "POST":
                spec = json.loads(body or b"{}")
                if spec.get("target") not in ("twin", "lane", "dev"):
                    return _err(400, "unknown target")
                return 201, json.dumps({**self.start(spec), "warnings": [], "spec": spec}).encode()
            runs = []
            for k in sorted(self.runs, reverse=True)[: int(q.get("limit", 50))]:
                d = self.detail(k)
                full = d.get("summary")
                short = None if not full else {"grades": full["grades"], "shed_pct": full["load"]["shed_pct"], "err_pct": full["load"]["err_pct"],
                                               "achieved_ops_s": full["load"]["achieved_ops_s"], "state_loss": len(full["state_loss"]),
                                               "leaked": full["leaked"], "checks": {c: {"pass": v["pass"], "fail": v["fail"]} for c, v in full["checks"].items()}}
                runs.append({k2: d.get(k2) for k2 in ("id", "label", "target", "state", "created", "started", "ended", "error")} | {"summary": short})
            return 200, json.dumps({"runs": runs}).encode()
        if len(parts) >= 2 and parts[0] == "runs":
            rid = parts[1]
            if rid not in self.runs:
                return _err(404, "no such run")
            if len(parts) == 2:
                return 200, json.dumps(self.detail(rid)).encode()
            if parts[2] == "series":
                return 200, json.dumps(self.series(rid, float(q.get("since", 0) or 0))).encode()
            if parts[2] == "events":
                return 200, json.dumps(self.events(rid, float(q.get("since", 0) or 0))).encode()
            if parts[2] == "stop" and method == "POST":
                self.runs[rid]["stopped"] = time.time()
                return 200, json.dumps({"id": rid, "state": "stopping"}).encode()
        if parts == ["compare"]:
            a, b = self.detail(q.get("a", "")), self.detail(q.get("b", ""))
            if not a or not b:
                return _err(404, "no such run")
            sa, sb = a.get("summary") or {}, b.get("summary") or {}
            if not sa or not sb:
                return _err(404, "both runs need a summary")
            d = lambda x, y: round(y - x, 3) if isinstance(x, (int, float)) and isinstance(y, (int, float)) else None
            la, lb = sa.get("load") or {}, sb.get("load") or {}
            delta = {k: d(la.get(k), lb.get(k)) for k in ("achieved_ops_s", "shed_pct", "err_pct")}
            delta["host_cpu_peak"] = d((sa.get("peaks") or {}).get("host_cpu"), (sb.get("peaks") or {}).get("host_cpu"))
            wf = set(sa.get("grades") or {}) | set(sb.get("grades") or {})
            delta["grades"] = {r: [(sa.get("grades") or {}).get(r), (sb.get("grades") or {}).get(r)] for r in sorted(wf)}
            return 200, json.dumps({"a": sa, "b": sb, "delta": delta}).encode()
        return _err(404, "not found")


MOCK_ENGINE = _Mock()


# ---------------------------------------------------------------------------------------------
# The page. Self-contained: inline CSS/JS, hand-drawn SVG charts, no external scripts (Geist from
# Google Fonts, system font when it does not load). Same tokens as the bench panel: pure black,
# hairline borders, neutral series colours; green/amber/red/blue only ever mean ok/warn/fail/running.
# ---------------------------------------------------------------------------------------------
HTML = panel_evidence.inject(panel_labels.inject(r"""<!doctype html><html lang=en><head><meta charset=utf-8>
<meta name=viewport content="width=device-width,initial-scale=1">
<title>Benchmaxxer · Loads</title>
<style>
:root{color-scheme:dark;--bg:#000;--card:#0a0a0a;--line:#1f1f1f;--ring:#27272a;--fg:#fafafa;--mut:#a1a1aa;--dim:#71717a;--in:#09090b;
 --ok:#22c55e;--bad:#ef4444;--warn:#f59e0b;--run:#3b82f6;--r:8px;
 --sans:Geist,Inter,ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;--mono:"Geist Mono",ui-monospace,SFMono-Regular,Menlo,monospace}
*{box-sizing:border-box}
html,body{background:var(--bg)}
body{margin:0;color:var(--fg);font:14px/1.5 var(--sans);-webkit-font-smoothing:antialiased;font-variant-numeric:tabular-nums}
a{color:var(--fg);text-decoration:none}a:hover{text-decoration:underline}
header{position:sticky;top:0;z-index:10;background:rgba(0,0,0,.9);border-bottom:1px solid var(--line)}
.bar{max-width:1200px;margin:0 auto;padding:0 24px;min-height:52px;display:flex;align-items:center;gap:12px}
.brand{font-weight:600;font-size:14px}
.env{font-size:12px;color:var(--mut);border:1px solid var(--line);border-radius:6px;padding:1px 8px;display:inline-flex;align-items:center;gap:6px}
.upd{margin-left:auto;color:var(--dim);font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
nav{max-width:1200px;margin:0 auto;padding:0 16px;display:flex;gap:4px;align-items:center;flex-wrap:wrap}
nav a{color:var(--mut);font-size:13px;padding:8px 8px 10px;border-bottom:1px solid transparent;white-space:nowrap}
nav a:hover{color:var(--fg);text-decoration:none}nav a.on{color:var(--fg);border-bottom-color:var(--fg)}
main{max-width:1200px;margin:0 auto;padding:32px 24px 64px;display:flex;flex-direction:column;gap:32px;align-items:stretch}
@media(max-width:720px){.bar,main{padding-left:16px;padding-right:16px}.upd{display:none}}
.source-bar{height:auto;min-height:52px;flex-wrap:wrap;padding-top:8px;padding-bottom:8px}.source-bar label{flex:none}.source-bar select{max-width:100%}.source-bar #sourcehint{flex:1 1 180px;min-width:0;overflow-wrap:anywhere}.env{min-width:0;overflow-wrap:anywhere}
h2{font-size:14px;font-weight:600;margin:0}
.h{display:flex;align-items:center;gap:12px;margin:0 0 12px;min-height:28px}.h .s{color:var(--dim);font-size:12px}.h .end{margin-left:auto}
.card{background:var(--card);border:1px solid var(--line);border-radius:var(--r);min-width:0}
.sub{color:var(--dim);font-size:12px}.mut{color:var(--mut)}
.mono,code{font-family:var(--mono);font-size:12px}code{color:var(--mut)}
.dot{display:inline-block;width:6px;height:6px;border-radius:50%;background:#3f3f46;flex:none;vertical-align:middle}
.badge{display:inline-flex;align-items:center;gap:6px;font-size:12px;line-height:20px;padding:0 8px;border:1px solid var(--line);border-radius:6px;color:var(--mut);white-space:nowrap}
/* builder */
.sec{padding:16px;border-bottom:1px solid var(--line)}.sec:last-child{border-bottom:0}
.sec h3{margin:0 0 12px;font-size:13px;font-weight:600;display:flex;align-items:center;gap:8px}.sec h3 .sub{font-weight:400;margin-left:auto}
.row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.tgts{display:flex;flex-direction:column;gap:6px}
.tgt{width:100%;text-align:left;border:1px solid var(--line);border-radius:6px;padding:12px;cursor:pointer;min-width:0;display:grid;grid-template-columns:1fr auto;gap:2px 8px;align-items:baseline}
.tgt:hover{border-color:var(--ring)}.tgt.sel{border-color:#71717a;background:#111}
.tgt b{font-size:13px;font-weight:500}.tgt .sub{grid-column:1/-1;line-height:1.4}.tgt .lk{grid-column:2;grid-row:1;display:flex;align-items:center;gap:6px}
.gen{border:1px solid var(--line);border-radius:6px;padding:10px 12px;margin-top:8px}
.gen .gh{display:flex;justify-content:space-between;gap:8px;align-items:baseline;font-size:13px}
.gen .gd{color:var(--mut);font-size:12px;overflow-wrap:anywhere;margin:4px 0 8px}
.gen .warnl{color:var(--warn);font-size:12px;margin-bottom:6px}
.gen .row{flex-wrap:nowrap}.gen .val{font-size:12px;color:var(--mut);min-width:68px;text-align:right;white-space:nowrap}
input[type=range]{width:100%;accent-color:#fafafa;height:16px;margin:0}
button{background:transparent;color:var(--fg);border:1px solid var(--line);border-radius:6px;padding:5px 12px;font:13px var(--sans);cursor:pointer}
button:hover{border-color:var(--ring);background:#111}button:disabled{opacity:.45;cursor:not-allowed;background:transparent}
button.primary{background:#fafafa;border-color:#fafafa;color:#09090b;font-weight:500;width:100%;padding:8px 12px}
button.primary:hover{background:#e4e4e7}button.primary:disabled{background:#27272a;border-color:#27272a;color:var(--dim);opacity:1}
button.stop{color:var(--bad)}
button.x{border:0;padding:0 4px;color:var(--dim);background:none;font-size:14px;line-height:1}button.x:hover{color:var(--fg)}
select,input[type=text],input[type=number],input[type=search]{background:var(--in);color:var(--fg);border:1px solid var(--line);border-radius:6px;padding:6px 10px;font:13px var(--sans);outline:none;min-width:0}
select:focus,input:focus{border-color:#71717a}:focus-visible{outline:2px solid #a1a1aa;outline-offset:3px}
.field{display:flex;flex-direction:column;gap:6px;font-size:12px;color:var(--mut)}
.f2{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-top:12px}
.chips{display:flex;flex-wrap:wrap;gap:6px}
.chip{border:1px solid var(--line);border-radius:6px;padding:2px 8px;cursor:pointer;font-size:12px;color:var(--mut);user-select:none;white-space:nowrap}
.chip:hover{border-color:var(--ring)}.chip.on{color:var(--fg);border-color:#71717a;background:#111}
.lst{max-height:168px;overflow:auto;border:1px solid var(--line);border-radius:6px;padding:4px 0;margin-top:8px}
.lst label{display:flex;gap:8px;align-items:center;font-size:12px;padding:3px 10px;cursor:pointer}.lst label:hover{background:#111}
.lst label .sub{margin-left:auto;white-space:nowrap}.lst label .mono{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.lst label input{flex:none}
input[type=checkbox]{accent-color:#fafafa;margin:0}
.err{border:1px solid #7f1d1d;color:#fca5a5;border-radius:6px;padding:8px 10px;margin-top:8px;font-size:12px;display:none}
.empty{color:var(--dim);padding:32px 16px;text-align:center;font-size:13px}
/* live */
.status{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
.status .state{font-size:20px;font-weight:600;display:flex;align-items:center;gap:10px}.status .state .dot{width:8px;height:8px}
.status .ttl{font-size:14px;color:var(--mut);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.meta{color:var(--dim);font-size:12px;margin-top:4px}
.prog{height:2px;background:var(--line);border-radius:2px;overflow:hidden;margin-top:12px}.prog>i{display:block;height:100%}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(128px,1fr));gap:16px 24px;margin-top:16px}
.stat{min-width:0}.stat .l{font-size:12px;color:var(--mut)}.stat .v{font-size:20px;font-weight:600}.stat .cap{font-size:12px;color:var(--dim);line-height:1.4;margin-top:2px}
.g{display:inline-flex;align-items:center;gap:4px;font-size:12px;line-height:20px;padding:0 8px;border:1px solid var(--line);border-radius:6px;color:var(--mut);white-space:nowrap}
.g.ok{color:var(--ok)}.g.mid{color:var(--warn)}.g.bad{color:var(--bad)}.g.na{color:var(--dim)}
.charts{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,340px),1fr));gap:12px;margin-top:24px}
#c_hosts{display:contents}
.ch{position:relative;background:#000;border:1px solid var(--line);border-radius:0;padding:12px 12px 8px;min-width:0;font-family:var(--mono)}
.ch .t{font-size:13px;font-weight:500;display:flex;justify-content:space-between;gap:8px;align-items:baseline}.ch .t .sub{font-weight:400}
.leg{display:flex;flex-wrap:wrap;gap:2px 12px;font-size:12px;color:var(--dim);margin:4px 0 6px}
.leg span{display:inline-flex;align-items:center;gap:6px;white-space:nowrap}.leg b{color:var(--mut);font-weight:500}
.leg i{display:inline-block;width:10px;height:0;border-top:1px solid}.leg i.d{border-top-style:dashed}
svg{display:block;width:100%;overflow:visible;font-family:var(--mono)}
.tip{position:absolute;pointer-events:none;background:#000;border:1px solid var(--line);border-radius:0;padding:6px 8px;font-size:12px;z-index:5;max-width:calc(100% - 8px);overflow-wrap:anywhere;display:none}
.tip .v{font-weight:600;color:var(--fg)}
.tip i{display:inline-block;width:10px;height:0;border-top:1.5px solid;vertical-align:middle;margin-right:6px}
table{width:100%;border-collapse:collapse}
th,td{text-align:left;padding:8px 12px;border-bottom:1px solid var(--line);font-size:13px;vertical-align:middle}
th{color:var(--dim);font-weight:500;font-size:12px;white-space:nowrap}
tbody tr:last-child td{border-bottom:0}td.n,th.n{text-align:right}
tr.click{cursor:pointer}tr.click:hover td{background:#0f0f0f}tr.cur td{background:#111}
.board{table-layout:fixed}.board td{padding:16px;vertical-align:top}.board td.name{overflow-wrap:anywhere}.board td.strip{padding-top:16px}
.board td.det{color:var(--mut);font-size:13px;overflow-wrap:anywhere}
details{border:1px solid var(--line);border-radius:var(--r);background:var(--card);margin-top:12px}
details>summary{cursor:pointer;padding:10px 16px;font-size:13px;color:var(--mut);list-style:none;display:flex;gap:8px}
details>summary::-webkit-details-marker{display:none}
details>summary::after{content:"+";margin-left:auto;color:var(--dim)}details[open]>summary::after{content:"\2212"}
details[open]>summary{border-bottom:1px solid var(--line);color:var(--fg)}
.ev{max-height:280px;overflow:auto;font-size:12px}
.ev div{padding:4px 16px;border-bottom:1px solid #141414;display:flex;gap:10px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ev .k{min-width:84px;color:var(--dim)}.ev .tm{color:var(--dim);font-family:var(--mono)}
.scroll{overflow-x:auto}
.mt{margin-top:32px}
.cid{font-family:var(--mono);font-size:11px;color:var(--dim);margin-left:6px;white-space:nowrap}
.summary{font-size:15px;line-height:1.6;color:var(--fg);margin:16px 0 0;max-width:900px}
.chcap{font-size:12px;color:var(--dim);margin:2px 0 4px;line-height:1.4}
.lst label .ck{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.board td.det{white-space:normal}.board td.det div{line-height:1.6}
.page-intro h1{font-size:28px;letter-spacing:-.8px;line-height:1.2;margin:4px 0 12px;font-weight:600}.page-intro p{max-width:720px;margin:0;color:var(--mut)}
.eyebrow{font-size:12px;color:var(--mut);text-transform:uppercase;letter-spacing:.1em}.section-head{margin-bottom:16px}.section-head h2{font-size:19px;letter-spacing:-.3px}.section-head p{color:var(--mut);margin:4px 0 0}
#benchmark.card{padding:0;border:0;background:none}.run-section{min-width:0}.run-section>.h{margin-bottom:16px}.run-section>.h h2{font-size:19px}
.run-hero{padding:24px;border:1px solid var(--line);border-radius:var(--r);background:var(--card)}.run-hero .meta{margin-top:16px;line-height:1.7;overflow-wrap:anywhere}
.attention{margin-top:20px;border-left:2px solid var(--warn);padding:0 0 0 16px}.attention h3{font-size:14px;margin:0 0 8px}.attention ul{padding-left:18px;margin:0}.attention li{padding:4px 0;overflow-wrap:anywhere}.attention .sub{margin-top:8px}
.metric-details{padding:0 20px 20px}.metric-details .stats{grid-template-columns:repeat(3,minmax(0,1fr));gap:24px}.charts{margin:0;padding:16px}
#builder{margin:0}#builder>summary{padding:20px;font-size:15px;color:var(--fg)}.builder-intro{padding:16px 20px;color:var(--mut);border-bottom:1px solid var(--line)}.form{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));align-items:start}.form>.sec{height:100%;padding:20px}.form>#scenarioDetails{grid-column:1/-1;padding:0 20px;margin:0!important}.form>.sec:last-child{grid-column:1/-1}
.ops-nav{position:relative;margin:0 0 0 auto;background:transparent;border:0;border-radius:0}.ops-nav>summary{font-size:13px;padding:8px;color:var(--mut)}.ops-nav[open]>summary{border:0}.ops-links{position:absolute;right:0;top:100%;min-width:190px;padding:8px;background:#0a0a0a;border:1px solid var(--line);border-radius:8px;box-shadow:0 12px 30px #000}.ops-links a{display:block;border:0;padding:10px 12px}
.history-table{table-layout:fixed}.history-table td{vertical-align:top;padding-top:16px;padding-bottom:16px}.history-open{border:0;padding:0;text-align:left;font-size:14px;font-weight:500;overflow-wrap:anywhere}.history-open:hover{background:none;text-decoration:underline}.history-meta{color:var(--mut);font-size:12px;margin-top:6px;line-height:1.7;overflow-wrap:anywhere}.history-evidence{margin-top:8px;color:var(--mut);font-size:12px;line-height:1.7}.history-table .cid{white-space:normal;overflow-wrap:anywhere}
@media(max-width:720px){main{gap:28px;padding-top:24px}.bar{flex-wrap:wrap}.brand{padding:12px 0}.page-intro h1{font-size:25px}.run-hero{padding:18px}.status .state{font-size:18px}.status .ttl{width:100%;white-space:normal}.form{grid-template-columns:1fr}.form>.sec{height:auto}.metric-details .stats{grid-template-columns:repeat(2,minmax(0,1fr))}.board,.board tbody,.board tr,.board td{display:block;width:auto}.board colgroup{display:none}.board tr{padding:16px;border-bottom:1px solid var(--line)}.board tr:last-child{border-bottom:0}.board td{padding:4px 0!important;border:0}.board td.name{font-weight:500}.board td.strip{margin-top:8px}.history-table,.history-table tbody,.history-table tr,.history-table td{display:block;width:auto}.history-table thead{display:none}.history-table tr{padding:16px;border-bottom:1px solid var(--line)}.history-table td{border:0;padding:5px 0}.history-table td:first-child{float:right;margin-left:12px}.history-table td.n{text-align:left}.ops-nav{margin-left:0}.ops-links{right:auto;left:0}.ev div{white-space:normal;overflow-wrap:anywhere}.ev .k{min-width:72px}.f2{gap:8px}}
</style></head><body>
__BENCHMAXXER_SIDEBAR__
<header class=panel-topbar><div class=bar><button type=button id=sidebar-toggle aria-controls=panel-sidebar aria-expanded=false aria-label="Open navigation">☰</button><span class=panel-crumb>BENCHMARK / <b id=panel-page-label>Loads</b></span><span class=env id=eng>Evidence connection…</span><span class=upd id=tagline>Saved load records</span><div class=panel-header-actions><a href="/#overview" data-h="#overview">Cohort</a><button type=button id=panel-refresh>Refresh evidence</button></div></div>
<div class="bar source-bar"><label for=source>Evidence source</label><select id=source aria-label="Evidence source"></select><span class=sub id=sourcehint></span></div></header>
<main>
 <section class=page-intro><h1>Load conditions and recorded runs</h1><p>Eight required conditions, their actual case outcomes, measured pressure and saved run evidence. Completion alone is not a pass.</p></section>
 <section id=benchmark class=card aria-label="Eight-load benchmark coverage">Loading benchmark evidence…</section>
 <section id=selected-run class=run-section aria-labelledby=selected-heading>
  <div class=h><h2 id=selected-heading>Selected run</h2><span class=end><button class=stop id=stop style="display:none">Stop test</button></span></div>
  <div id=live><div class="card empty">Loading recorded run…</div></div>
 </section>
 <section aria-labelledby=history-heading>
  <div class="h section-head"><h2 id=history-heading>Run history</h2><span class=s>Select a run or choose two to compare.</span><span class=end><button id=cmp disabled>Compare</button></span></div>
  <div id=hist class="card scroll"><div class=empty>Loading…</div></div><div id=cmpout></div>
 </section>
 <details id=builder style="display:none"><summary>Advanced · configure a custom test</summary><div class=builder-intro>Custom tests are separate from the required benchmark cohort. These controls run only against an available test target; production is never used.</div><div class=form>
  <div class=sec><h3>Where to run</h3><div class=tgts id=targets></div><div class=sub style="margin-top:8px">Production is never used for load. Only one test runs on a place at a time.</div></div>
  <div class=sec><h3>Load to apply <span class=sub>add several to mix them</span></h3><select id=addgen style="width:100%"></select>
   <div id=gens></div></div>
  <div class=sec><h3>What to watch</h3>
   <div class=sub style="margin-bottom:8px">Users' work during the load <span id=wfsel></span></div><div class=chips id=wfs></div>
   <div class=sub id=wfhint style="margin-top:8px">Live tasks (terminal, preview, log stream) are watched 10 times a second; any freeze longer than their limit counts.</div>
   <div class=sub style="margin:16px 0 8px">Checks to repeat during the load <span id=cksel></span></div>
   <input type=search id=ckq placeholder="Find a check" style="width:100%">
   <div class=lst id=cks></div></div>
  <div class=sec><h3>Settings</h3>
   <label class=field>Name this test<input type=text id=label placeholder="What is this test for?"></label>
   <label class=field style="margin-top:12px"><span style="display:flex;justify-content:space-between">How long the load runs <b id=durv style="color:var(--fg);font-weight:500"></b></span><input type=range id=dur min=60 max=1800 step=30 value=300></label>
   <div class=f2><label class=field>Repeats of each task<input type=number id=reps min=1 max=5 value=3></label><label class=field>Quiet warm-up, seconds<input type=number id=warm min=0 max=120 value=30></label></div>
   <label class=field style="margin-top:12px">Observe after pressure stops, seconds<input type=number id=recovery min=0 max=300 value=0></label>
   <div class=sub id=recoveryhint>Recovery is measured separately; it cannot erase stress failures.</div>
   <div class=sub style="margin:16px 0 8px">Ready-made tests</div><div class=chips id=presets></div></div>
   <div id=scenarioDetails class=sub style="margin-top:12px"></div>
  <div class=sec><button class=primary id=start>Start test</button>
   <div class=sub id=why style="margin-top:8px"></div>
   <div class=err id=starterr></div></div>
 </div></details>
</main>
<script>
const LBL=__LABELS__;
const $=id=>document.getElementById(id);
const esc=s=>String(s==null?'':s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
// Observed series use matte orange and neutral comparison tones; state retains its own colours.
const PAL=['#c58b58','#b0a2ba','#a1a1aa','#71717a'];
const ST={good:'#22c55e',warn:'#f59e0b',serious:'#f59e0b',crit:'#ef4444',idle:'#52525b',run:'#3b82f6'};
const MAXPTS=2400;
var OPENS={};
let CAT=null, RUNS=[], SEL=null, RUN=null, SER=[], EVT=[], lastT=0, lastE=0, CMP=new Set();
const spec={target:null,duration_s:300,label:'',load:[],workflows:[],checks:[],reps:3,warmup_s:30,recovery_s:0};
let SOURCE=null, SOURCE_READ_ONLY=true, BUILDER_READY=false;
const selectionKey=()=>'ll_sel_'+SOURCE;

async function api(path,opt){
  const prefix=path==='sources'?'':'source/'+encodeURIComponent(SOURCE)+'/';
  const r=await fetch('/loadlab/api/'+prefix+path,opt); const tx=await r.text(); let j; try{j=JSON.parse(tx)}catch(e){j={raw:tx}}
  if(!r.ok){const e=new Error((j&&j.error)||('HTTP '+r.status)); e.status=r.status; e.body=j; throw e;} return j;}
const post=(p,b)=>api(p,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b||{})});
const fmtT=t=>t?new Date(t*1000).toISOString().slice(11,19):'—';
const dur=s=>{s=Math.max(0,Math.round(s));return (s>=3600?Math.floor(s/3600)+'h':'')+String(Math.floor(s%3600/60)).padStart(s>=3600?2:1,'0')+':'+String(s%60).padStart(2,'0')};
const durWords=s=>{s=Math.round(s||0);if(s<90)return s+' seconds';const m=Math.round(s/60);return m<90?m+' minute'+(m>1?'s':''):(s/3600).toFixed(1)+' hours';};
const sec=ms=>ms==null||isNaN(ms)?'—':ms<1000?Math.round(ms)+' ms':(ms/1000).toFixed(ms<10000?1:0)+' s';
const rng=o=>{if(!o)return{min:0.1,max:1,default:1}; if(Array.isArray(o))return{min:+o[0],max:+o[1],default:+(o[2]??1)}; return{min:+(o.min??0.1),max:(typeof o.max==='object'?o.max:+(o.max??1)),default:+(o.default??1)}};
const genKey=g=>(g&&g.rate_x!=null&&g.intensity==null)?'rate_x':'intensity';
const gradeCls=g=>g==='✓'?'ok':g==='~'||g==='?'?'mid':g==='✗'?'bad':'na';
const ACTIVE=['queued','launching','waiting','warmup','running','cooldown','recovering'];
const holderOf=t=>t&&(t.lock_holder||t.holder)||null; const busyOf=t=>!!(t&&(t.busy||holderOf(t)));
const LIM=k=>CAT&&((CAT.limits&&CAT.limits[k]!=null)?CAT.limits[k]:CAT[k]);
const nLoss=x=>Array.isArray(x)?x.length:(x|0);
const dot=c=>`<span class=dot style="background:${c}"></span>`;
const keep=(k)=>`data-disclosure="${k}" ${OPENS[k]?'open':''} ontoggle="OPENS['${k}']=this.open"`;
const cid=c=>`<span class=cid>${esc(c)}</span>`;
const lc=s=>s&&/^[A-Z][a-z]/.test(s)?s[0].toLowerCase()+s.slice(1):s;
const cap1=s=>s?s[0].toUpperCase()+s.slice(1):s;
const joinAnd=a=>a.length<2?(a[0]||''):a.slice(0,-1).join(', ')+' and '+a[a.length-1];
const humanize=s=>cap1(String(s||'').replace(/[._:]+/g,' ').trim());
const stat=(l,v,cap,col)=>`<div class=stat><div class=l>${l}</div><div class=v style="${col?'color:'+col:''}">${v}</div>${cap?`<div class=cap>${cap}</div>`:''}</div>`;
function replacePanel(id,html){const host=$(id),active=document.activeElement;
  const focused=active&&host.contains?.(active)?active:null;
  const focusKey=focused&&(focused.getAttribute('data-focus')||focused.closest?.('details')?.getAttribute('data-disclosure'));
  const opened=new Map();const detailKey=d=>d.getAttribute('data-disclosure')||d.querySelector('summary')?.textContent;
  host.querySelectorAll('details').forEach(d=>opened.set(detailKey(d),d.open));
  host.innerHTML=html;
  host.querySelectorAll('details').forEach(d=>{const key=detailKey(d);if(opened.has(key))d.open=opened.get(key);});
  if(focusKey){const next=[...host.querySelectorAll('[data-focus],details[data-disclosure]')].find(el=>(el.getAttribute('data-focus')||el.getAttribute('data-disclosure'))===focusKey);(next?.matches('details')?next.querySelector('summary'):next)?.focus({preventScroll:true});}}

// ---------------- plain names: a code is never shown alone ----------------
const catWf=id=>((CAT&&CAT.workflows)||[]).find(w=>w.id===id)||{};
const wfName=id=>((LBL.workflows||{})[id]||{}).name||humanize(catWf(id).name)||'User task';
const wfDoes=id=>((LBL.workflows||{})[id]||{}).does||'';
const wfH=id=>`${esc(wfName(id))}${cid(id)}`;
function genName(id){if(!id)return 'Load';const sc=/^scenario:load\.(.+)$/.exec(id);if(sc)return (LBL.scenarios||{})[sc[1]]||humanize(sc[1]);
  return ((LBL.loads||{})[id]||{}).name||humanize((genDef(id)||{}).name)||'Load';}
const genDoes=id=>((LBL.loads||{})[id]||{}).does||(genDef(id)||{}).what||'';
const level=g=>g.level||(g.intensity>=0.75?'full':g.intensity>=0.4?'medium':'small');
const genPhrase=g=>g.rate_x!=null?`${genName(g.gen)} ×${(+g.rate_x).toFixed(g.rate_x%1?1:0)}`:`${genName(g.gen)} (${level(g)})`;
const tgtName=t=>((LBL.targets||{})[t]||{}).name||humanize(t);
const tgtDoes=t=>((LBL.targets||{})[t]||{}).does||'';
const ckText=id=>codeWords((LBL.checks||{})[id]||((CAT&&CAT.checks)||[]).find(c=>c.id===id)?.what||humanize(String(id||'').split('.').slice(-1)[0])).replace(/production-like traffic/g,'mix');
const ckShort=id=>{const t=ckText(id);return t.split(/[:;(]/)[0].trim().replace(/[.,]$/,'');};
const ckH=id=>`${esc(ckText(id))}${cid(id)}`;
const gradeName=g=>((LBL.grades||{})[g]||{}).name||(g==='?'?'Unproven':'Not graded yet');
const gradeH=g=>`<span class="g ${gradeCls(g)}">${esc(gradeName(g))}</span>`;
const opName=o=>(LBL.ops||{})[o]||String(o||'').replace(/_/g,' ');
const stateLabel=(st,sum)=>{const c=stateColor(st,sum);if(st==='done')return sum&&sum.verdict==='INVALID'?'Finished · invalid evidence':c===ST.crit?'Finished · failed evidence':c===ST.warn?'Finished · unproven':'Finished · local PASS';return {running:'Running',recovering:'Observing recovery',warmup:'Warming up',cooldown:'Stopping pressure / cooling down',queued:'Queued',launching:'Starting',waiting:'Waiting for the test target',failed:'Run failed',stopped:'Stopped · incomplete'}[st]||humanize(st||'unknown');};
// "gap 2098 ms > 1000 ms budget", "start 5025 ms vs C0 917 ms (> 1.5×)" -> words
function whyParts(list,wf){const by={},bud=wf?catWf(wf).gap_budget_ms:null;for(const w of list||[]){let m;
  if((m=/^gap (\d+) ms(?: > (\d+) ms budget)?(?: at ([\d:]+))?(?: \(host cpu ([\d.]+)\))?/.exec(w))){const k='gap',v=+m[1],lim=m[2]?+m[2]:bud;
    if(!by[k]||v>by[k].v)by[k]={v,t:`froze for ${sec(v)}${m[3]?' at '+m[3]:''}${lim?` (the limit is ${sec(lim)})`:''}${m[4]?`, with the host CPU at ${Math.round(100*m[4])}%`:''}`};continue;}
  if((m=/^(\w+) (\d+) ms vs C0 (\d+) ms \(> ([\d.]+)×\)/.exec(w))){const k=m[1],v=+m[2],b=+m[3];if(!by[k]||v>by[k].v)by[k]={v,t:`${opName(m[1])} took ${sec(v)}, ${(v/b).toFixed(1)}× its ${sec(b)} with no load (the limit is ${m[4]}×)`};continue;}
  const k='x'+Object.keys(by).length;by[k]={v:0,t:codeWords(w)};}
 return Object.values(by).map(x=>x.t);}
const codeWords=s=>String(s||'').replace(/\bC0\b/g,'no load').replace(/\b(W\d{1,2})\b/g,(m,c)=>wfName(c)).replace(/\b(C\d{1,2})\b/g,(m,c)=>genName(c)).replace(/\b(prod )?mix\b/gi,'production-like traffic');
const labelOf=r=>codeWords((r&&(r.label||(r.spec||{}).label))||'Untitled test');  // a person's label may use the codes too
const failWords=s=>{s=String(s||'');let m=/HTTP (\d{3}):?\s*\{?'?error'?:\s*'([^']+)'/.exec(s);if(m)return `the platform answered "${m[2]}" (HTTP ${m[1]})`;return codeWords(s.slice(0,120));};

function normEvent(e){const k=e.kind||e.type||''; const o=Object.assign({},e,{kind:k}); o.name=e.name||e.check||e.row||e.gen||'';
  const st=e.status||e.state||(k==='dynamic_case'?e.result?.status:null);
  if(e.ok===undefined){ if(k==='check'||(k==='workflow'&&st&&st!=='up')) o.ok=st==='pass'?true:st==='skip'?null:false;
    if(k==='dynamic_case')o.ok=st==='pass'?true:['fail','error'].includes(st)?false:null;
    if(k==='state_loss'||k==='error'||k==='brake'||(k==='generator'&&(['failed','error','startup_failed'].includes(st)||Object.values(e.errors||{}).some(x=>typeof x==='number'?x>0:!!x)))) o.ok=false; }
  if(k==='dynamic_case'){o.name='Native oracle';o.msg=e.result?.detail||'Native case '+(st||'outcome unavailable');}
  if(!o.msg) o.msg=e.message||e.detail||e.why||(k==='phase'?[e.state,e.phase,e.holder].filter(Boolean).join(' · '):'')||
    (k==='generator'?[st,e.errors?JSON.stringify(e.errors):'',e.why].filter(Boolean).join(' '):'')||
    (k==='shed_burst'?`${e.sheds_s}/s refused (${(e.codes||[]).join(',')})`:'')||(k==='workflow'?`${st||''}${e.rep?' repeat '+e.rep:''}`:'')||
    (k==='check'?`${st||''}${e.wall_ms?' · '+e.wall_ms+' ms':''}`:'')||(k==='note'?(e.warnings||[]).join('; '):'')||
    (k==='slow_request'?`${e.source||''} ${e.op||''} → ${e.code??'?'} in ${Math.round(e.ms||0)} ms (last attempt ${Math.round(e.attempt_ms||0)} ms${e.backoff_ms?', client back-off '+Math.round(e.backoff_ms)+' ms':''})`:'')||st||'';
  if(k==='slow_request'){o.name=e.op||''; o.clientWait=(e.backoff_ms||0)>(e.ms||0)/2;}
  return o;}
function stateColor(st,sum){if(st==='done'){if(sum&&(sum.verdict==='FAIL'||nLoss(sum.state_loss)>0||Object.values(sum.grades||{}).includes('✗')||Object.values(sum.checks||{}).some(c=>c.fail>0)))return ST.crit;
    if(!sum||sum.verdict!=='PASS')return ST.warn;return ST.good;}
  if(st==='failed')return ST.crit; if(st==='stopped')return ST.idle; if(st==='waiting'||st==='queued'||st==='launching')return ST.warn; return ST.run;}

// ---------------- builder ----------------
function renderTargets(){const ts=(CAT&&CAT.targets)||[];
  replacePanel('targets',ts.map(t=>{const busy=busyOf(t), h=holderOf(t); return `<button type=button class="tgt ${spec.target===t.id?'sel':''}" data-t="${esc(t.id)}" data-focus="target-${esc(t.id)}" aria-pressed="${spec.target===t.id}" title="${esc(tgtDoes(t.id))}${h?' · in use by: '+esc(h):''}">`+
   `<b>${esc(tgtName(t.id))}</b><span class="sub lk">${dot(busy?ST.warn:ST.good)}${busy?'in use':'free'}${t.queued?' · '+t.queued+' waiting':''}</span><span class=sub>${esc(cap1(tgtDoes(t.id)))}</span></button>`;}).join('')||'<span class=sub>No places to run on: the engine sent none.</span>');
  document.querySelectorAll('.tgt').forEach(el=>el.onclick=()=>{spec.target=el.getAttribute('data-t');renderTargets();renderGenPicker();renderGens();renderStart();});}
const genOK=d=>!d||!Array.isArray(d.targets)||!spec.target||d.targets.includes(spec.target);
const rmax=(r)=>typeof r.max==='object'&&r.max?(+(r.max[spec.target]??Math.max(...Object.values(r.max)))):r.max;
function genDef(id){return ((CAT&&CAT.generators)||[]).find(g=>g.id===id)}
function renderGenPicker(){const gs=(CAT&&CAT.generators)||[];
  const grp={load:'Load',fault:'Faults (undone afterwards)',scenario:'Full scenarios (run alone)'};
  $('addgen').innerHTML='<option value="">Add a load…</option>'+Object.entries(grp).map(([k,lab])=>{const xs=gs.filter(g=>(g.kind||'load')===k); return xs.length?
    `<optgroup label="${esc(lab)}">${xs.map(g=>`<option value="${esc(g.id)}" ${genOK(g)?'':'disabled'}>${esc(genName(g.id))}${g.dangerous?' (pushes host safety limits)':''}${genOK(g)?'':' (not on '+esc(tgtName(spec.target))+')'}</option>`).join('')}</optgroup>`:'';}).join('');
  $('addgen').onchange=e=>{const id=e.target.value; if(!id)return; const d=genDef(id)||{}; const k=genKey(d); const r=rng(d[k]);
    spec.load.push({gen:id,[k]:Math.min(r.default,rmax(r)||r.default)}); e.target.value=''; renderGens(); renderStart();};}
function renderGens(){
  if(!spec.load.length){$('gens').innerHTML='<div class=sub style="margin-top:8px">No load yet. Users\' work and checks can also be watched on a quiet system.</div>';return;}
  $('gens').innerHTML=spec.load.map((g,i)=>{const d=genDef(g.gen)||{}; const k=g.rate_x!=null?'rate_x':'intensity'; const r=rng(d[k]); const mx=rmax(r); const v=Math.min(g[k],mx); g[k]=v;
    const warn=!genOK(d)?`<div class=warnl>Cannot run on ${esc(tgtName(spec.target))}. Works on: ${esc((d.targets||[]).map(tgtName).join(', '))}</div>`:(d.dangerous?`<div class=warnl>Pushes the host's safety limits (memory or disk). It stops itself if they trip.</div>`:'');
    return `<div class=gen><div class=gh><span><b style="font-weight:500">${esc(genName(g.gen))}</b>${cid(g.gen)}</span><button class=x data-rm="${i}" title="Remove">×</button></div>`+
     `<div class=gd title="${esc(genDoes(g.gen))}">${esc(cap1(genDoes(g.gen)))}</div>${warn}<div class=row><input type=range aria-label="${esc(genName(g.gen))} strength" data-i="${i}" data-k="${k}" min="${r.min}" max="${mx}" step="0.1" value="${v}">`+
     `<span class=val id="gv${i}">${k==='rate_x'?(+v).toFixed(1)+'× production':'strength '+(+v).toFixed(1)+' ('+level({intensity:+v})+')'}</span></div></div>`;}).join('');
  document.querySelectorAll('#gens input[type=range]').forEach(el=>el.oninput=()=>{const i=+el.getAttribute('data-i');const k=el.getAttribute('data-k');
    spec.load[i][k]=+el.value; const o=$('gv'+i); if(o)o.textContent=k==='rate_x'?(+el.value).toFixed(1)+'× production':'strength '+(+el.value).toFixed(1)+' ('+level({intensity:+el.value})+')';});
  document.querySelectorAll('#gens [data-rm]').forEach(el=>el.onclick=()=>{spec.load.splice(+el.getAttribute('data-rm'),1);renderGens();renderStart();});}
function renderWfs(){const ws=(CAT&&CAT.workflows)||[];
  replacePanel('wfs',ws.map(w=>`<button type=button class="chip ${spec.workflows.includes(w.id)?'on':''}" data-w="${esc(w.id)}" data-focus="workflow-${esc(w.id)}" aria-pressed="${spec.workflows.includes(w.id)}" title="${esc(cap1(wfDoes(w.id)))}${w.gap_budget_ms?' · may freeze at most '+sec(w.gap_budget_ms):''}">${esc(wfName(w.id))}</button>`).join(''));
  $('wfsel').textContent=spec.workflows.length?'· '+spec.workflows.length+' selected':'';
  document.querySelectorAll('#wfs .chip').forEach(el=>el.onclick=()=>{const id=el.getAttribute('data-w');const i=spec.workflows.indexOf(id);
    if(i<0)spec.workflows.push(id);else spec.workflows.splice(i,1); renderWfs(); renderStart();});}
function renderChecks(){const q=($('ckq').value||'').toLowerCase(); const cs=((CAT&&CAT.checks)||[]).filter(c=>!q||c.id.toLowerCase().includes(q)||(c.category||'').includes(q)||ckText(c.id).toLowerCase().includes(q));
  $('cks').innerHTML=cs.slice(0,300).map(c=>`<label title="${esc(ckText(c.id))} (${esc(c.id)})"><input type=checkbox data-c="${esc(c.id)}" ${spec.checks.includes(c.id)?'checked':''}>`+
    `<span class=ck>${esc(ckText(c.id))}</span><span class=sub>${c.cost==='heavy'?'slow':'quick'}</span></label>`).join('')||'<div class=sub style="padding:4px 10px">No check matches.</div>';
  $('cksel').textContent=spec.checks.length?'· '+spec.checks.length+' selected':'';
  document.querySelectorAll('#cks input').forEach(el=>el.onchange=()=>{const id=el.getAttribute('data-c');const i=spec.checks.indexOf(id);
    if(el.checked&&i<0)spec.checks.push(id); if(!el.checked&&i>=0)spec.checks.splice(i,1); $('cksel').textContent=spec.checks.length?'· '+spec.checks.length+' selected':''; renderStart();});}
const PRESETS=[
 {id:'prod-mix-2x-interactive', s:{load:[{gen:'mix',rate_x:2}],workflows:['W5','W6','W7'],checks:['exec.rtt']}},
 {id:'resume-storm-vs-everything', s:{load:[{gen:'C2',intensity:1}],workflows:['W1','W5','W6','W7','W8','W12'],checks:['lifecycle.create_exec_delete']}},
 {id:'cp-deploy-under-load', s:{load:[{gen:'mix',rate_x:1},{gen:'C16',intensity:1}],workflows:['W5','W6','W7'],checks:['exec.rtt']}},
 {id:'noisy-neighbour-vs-interactive', s:{load:[{gen:'C14',intensity:1}],workflows:['W5','W7','W1'],checks:['exec.rtt']}},
 {id:'release-continuity-subset', s:{load:[{gen:'C1',intensity:1},{gen:'C2',intensity:1},{gen:'C3',intensity:1},{gen:'C6',intensity:1}],workflows:['W1','W5','W6','W7','W8'],checks:[]}},
];
const presetName=p=>(LBL.presets||{})[p.id]||humanize(p.name||p.id);
function renderPresets(){const cp=((CAT&&CAT.presets)||[]).map(p=>({id:p.id,name:p.name,s:p.spec||p})); const ps=cp.length?cp:PRESETS;
  $('presets').innerHTML=ps.map((p,i)=>`<button type=button class=chip data-p="${i}">${esc(presetName(p))}</button>`).join('');
  document.querySelectorAll('#presets .chip').forEach(el=>el.onclick=()=>{const p=ps[+el.getAttribute('data-p')].s;
    const known=new Set(((CAT&&CAT.generators)||[]).map(g=>g.id));
    spec.load=(p.load||[]).filter(g=>!known.size||known.has(g.gen)).map(g=>Object.assign({},g));
    spec.workflows=(p.workflows||[]).slice(); spec.checks=(p.checks||[]).slice(); if(p.target)spec.target=p.target;
    spec.scenario_id=p.scenario_id||null;spec.template=p.template||'';
    $('dur').value=p.duration_s??300;$('warm').value=p.warmup_s??30;$('reps').value=p.reps??3;$('recovery').value=p.recovery_s??0;
    if(!$('label').value)$('label').value=presetName(ps[+el.getAttribute('data-p')]);
    renderTargets();renderGenPicker();renderGens();renderWfs();renderChecks();renderScenario();renderStart();});}
function renderScenario(){const p=(CAT?.scenario_matrix?.scenarios||[]).find(p=>p.id===spec.scenario_id);
 $('scenarioDetails').innerHTML=p?`<strong>${esc(p.resource_hypothesis)}</strong><p>Starting point only: edited settings are fingerprinted as customized, not silently treated as the nominal scenario.</p><details><summary>What this condition measures and does not prove</summary><ul>${(p.measured_quantities||[]).map(x=>`<li>${esc(x)}</li>`).join('')}</ul><b>Positive evidence needed</b><ul>${(p.positive_evidence_needed||[]).map(x=>`<li>${esc(x)}</li>`).join('')}</ul><b>Still unproven</b><ul>${(p.unproven_coverage||[]).map(x=>`<li>${esc(x)}</li>`).join('')}</ul></details>`:'';}
function readForm(){spec.label=$('label').value.trim(); spec.duration_s=+$('dur').value; spec.reps=Math.max(1,Math.min(5,+$('reps').value||1));
  spec.warmup_s=Math.max(0,Math.min(120,+$('warm').value||0));spec.recovery_s=Math.max(0,Math.min(LIM('max_recovery_s')??300,+$('recovery').value||0)); $('durv').textContent=durWords(spec.duration_s);}
function blockers(){readForm(); const b=[]; const t=((CAT&&CAT.targets)||[]).find(x=>x.id===spec.target);
  if(!CAT)b.push('the Load Lab engine is not answering'); if(!spec.target)b.push('pick where to run'); else if(/^prod/i.test(spec.target))b.push('production is never used for load');
  if(SOURCE_READ_ONLY||(CAT&&CAT.read_only))b.push('this evidence source is read-only; canonical history retains the test controls');
  if(spec.recovery_s>0&&LIM('max_recovery_s')==null)b.push('this producer does not support recovery evidence');
  if(busyOf(t))b.push(tgtName(spec.target)+' is in use by another test');
  if(!spec.load.length&&!spec.workflows.length&&!spec.checks.length)b.push('add a load, a user task to watch, or a check');
  const bad=spec.load.filter(g=>!genOK(genDef(g.gen))).map(g=>genName(g.gen)); if(bad.length)b.push(bad.join(', ')+' cannot run on '+tgtName(spec.target));
  const lim=[['max_generators',spec.load.length,'loads'],['max_workflows',spec.workflows.length,'user tasks'],['max_checks',spec.checks.length,'checks']];
  for(const [k,n,lab] of lim){const m=LIM(k); if(m!=null&&n>m)b.push(`at most ${m} ${lab}`);}
  const mx=LIM('max_duration_s')||1800; if(spec.duration_s>mx)b.push('at most '+durWords(mx)); return b;}
function renderStart(){const b=blockers(); $('start').disabled=b.length>0;
  $('why').textContent=b.length?cap1(b.join(' · ')):`${tgtName(spec.target)} · ${spec.load.length} load${spec.load.length===1?'':'s'} · ${spec.workflows.length} task${spec.workflows.length===1?'':'s'} watched · ${spec.checks.length} check${spec.checks.length===1?'':'s'} · ${durWords(spec.duration_s)}`;
  $('start').textContent='Start test';}
async function startRun(){const e=$('starterr'); e.style.display='none'; readForm(); if(blockers().length)return;
  $('start').disabled=true; $('start').textContent='Starting…';
  try{const r=await post('runs',JSON.parse(JSON.stringify(spec))); if(r.warnings&&r.warnings.length){e.textContent='The engine adjusted the test: '+codeWords(r.warnings.join('; ')); e.style.display='block'; e.style.borderColor='#78350f'; e.style.color='#fcd34d';}
    await select(r.id); await loadRuns();}
  catch(x){e.textContent='Not started: '+x.message+(x.body&&x.body.detail?' ('+x.body.detail+')':''); e.style.display='block';}
  renderStart();}

// ---------------- charts ----------------
function niceMax(v){if(!(v>0))return 1; const p=Math.pow(10,Math.floor(Math.log10(v))); for(const m of [1,2,2.5,5,10])if(v<=m*p)return m*p; return 10*p;}
function lastVal(sr){for(let i=sr.pts.length-1;i>=0;i--){if(sr.pts[i][1]!=null)return sr.pts[i][1];} return null;}
function peakVal(sr){let m=null; for(const p of sr.pts)if(p[1]!=null&&(m==null||p[1]>m))m=p[1]; return m;}
var LEGEND='now';  // a live run's legend shows the latest value; a finished run's shows its peak
function bucket(pts,t0,t1,n,agg){if(pts.length<=n*1.25)return pts; const w=(t1-t0)/n, out=[]; let cur=-1,ts=0,vs=[],c=0;
  const flush=()=>{if(c){const v=vs.length?(agg==='max'?Math.max(...vs):vs.reduce((a,b)=>a+b,0)/vs.length):null; out.push([ts/c,v]);}};
  for(const [t,v] of pts){const b=Math.floor((t-t0)/w); if(b!==cur){flush(); cur=b; ts=0; vs=[]; c=0;} ts+=t; c++; if(v!=null)vs.push(v);} flush(); return out;}
function chartHTML(el,o){ // o: {title, cap, unit, series:[{name,color,dash,pts}] (at most 4), log, max, pct, agg}
  const W=Math.max(300,el.clientWidth||640), H=o.h||140, L=56, R=12, T=12, B=24, iw=W-L-R, ih=H-T-B;
  const t0=o.t0, t1=Math.max(o.t1, t0+10); const X=t=>L+(t-t0)/(t1-t0)*iw; const gap=Math.max(5,2.5*(t1-t0)/(o.n||160));
  o.series=o.series.map(sr=>Object.assign({},sr,{pts:bucket(sr.pts,t0,t1,o.n||160,o.agg)}));
  let vmax=o.max!=null?o.max:niceMax(Math.max(0,...o.series.flatMap(s=>s.pts.map(p=>p[1]))));
  const lg=!!o.log, lo=lg?Math.log10(Math.max(1,o.lmin||1)):0, hi=lg?Math.log10(Math.max(10,vmax)):vmax;
  const Y=v=>{const y=lg?Math.log10(Math.max(1,v)):v; return T+ih-(Math.max(lo,Math.min(hi,y))-lo)/((hi-lo)||1)*ih;};
  let ticks; if(lg){const d=[];for(let e=Math.floor(lo);e<=Math.ceil(hi);e++)if(e<=hi+1e-9)d.push(Math.pow(10,e)); ticks=d.length<=3?d:[d[0],d[Math.floor(d.length/2)],d[d.length-1]];}
  else ticks=[0,vmax/2,vmax];
  const fv=v=>o.pct?Math.round(v*100)+'%':(v>=1000?(v/1000).toFixed(v>=10000?0:1)+'k':(+v).toFixed(v<10&&v%1?1:0));
  let s=`<svg viewBox="0 0 ${W} ${H}" height=${H} preserveAspectRatio=none role=img aria-label="${esc(o.title+' · '+(o.unit||''))}" style="font-family:var(--mono)">`;
  for(const v of ticks){const y=Y(v).toFixed(1); s+=`<line x1=${L} x2=${W-R} y1=${y} y2=${y} stroke="var(--line)" stroke-width=1 shape-rendering=crispEdges /><text x=${L-8} y=${(+y+4).toFixed(1)} fill="var(--mut)" font-size=11 text-anchor=end>${fv(v)}</text>`;}
  for(let i=0;i<=2;i++){const t=t0+(t1-t0)*i/2; s+=`<text x=${X(t).toFixed(1)} y=${H-3} fill="#71717a" font-size=11 text-anchor=${i===0?'start':i===2?'end':'middle'}>${fmtT(t)}</text>`;}
  (o.marks||[]).forEach(m=>{if(m.t<t0||m.t>t1)return;const x=X(m.t).toFixed(1),right=X(m.t)>W/2; s+=`<line x1=${x} x2=${x} y1=${T} y2=${T+ih} stroke="var(--dim)" stroke-dasharray="2 3" /><text x=${(+x+(right?-4:4))} y=${T+10} text-anchor=${right?'end':'start'} fill="var(--mut)" font-size=10>${esc(m.label)}</text>`;});
  for(const sr of o.series){ if(!sr.pts.length)continue; let d='',points=''; let prev=null;
    for(const [t,v] of sr.pts){ if(v==null){prev=null;continue;} const x=X(t).toFixed(1),y=Y(v).toFixed(1);d+=(prev==null||t-prev>gap?'M'+x+','+y:'H'+x+'V'+y);points+=`<rect x=${(+x-1)} y=${(+y-1)} width=2 height=2 fill="${sr.color}"/>`; prev=t;}
    s+=`<path d="${d}" fill=none stroke="${sr.color}" stroke-width=1 ${sr.dash?'stroke-dasharray="4 3"':''} stroke-linejoin=miter stroke-linecap=butt vector-effect=non-scaling-stroke />${points}`;}
  s+=`<line class=xh x1=0 x2=0 y1=${T} y2=${T+ih} stroke="#52525b" stroke-width=1 style="display:none" /><rect x=${L} y=${T} width=${iw} height=${ih} fill=transparent class=hit /></svg>`;
  el._chart={o,X,t0,t1,L,iw,W,fv,gap};
  const legend=`<div class=leg><span>${LEGEND==='peak'?'highest':'now'}</span>${o.series.map(sr=>{const v=LEGEND==='peak'?peakVal(sr):lastVal(sr);return `<span><i class="${sr.dash?'d':''}" style="border-top-color:${sr.color}"></i>${esc(sr.name)}${v!=null?` <b>${fv(v)}</b>`:''}</span>`;}).join('')}</div>`;
  return `<div class=t><span>${esc(o.title)}</span><span class=sub>${esc(o.unit||'')}</span></div>${o.cap?`<div class=chcap>${esc(o.cap)}</div>`:''}${legend}${s}<div class=tip></div>`;}
function bindHover(el){ if(el._hb)return; el._hb=1;
  el.addEventListener('pointermove',ev=>{const c=el._chart; if(!c)return; const svg=el.querySelector('svg'); const tip=el.querySelector('.tip'); if(!svg||!tip)return;
    const r=svg.getBoundingClientRect(); const px=(ev.clientX-r.left)/r.width*c.W; if(px<c.L||px>c.L+c.iw){tip.style.display='none';return;}
    const t=c.t0+(px-c.L)/c.iw*(c.t1-c.t0); const rows=[]; let tt=null;
    for(const sr of c.o.series){let best=null,bd=1e9; for(const p of sr.pts){const d=Math.abs(p[0]-t); if(d<bd){bd=d;best=p;}} if(best&&bd<=c.gap){tt=best[0]; rows.push([sr,best[1]]);}}
    const xh=svg.querySelector('.xh'); if(tt==null){tip.style.display='none'; if(xh)xh.style.display='none'; return;}
    if(xh){const x=c.X(tt).toFixed(1); xh.setAttribute('x1',x); xh.setAttribute('x2',x); xh.style.display='';}
    tip.innerHTML=`<div class=sub style="margin-bottom:2px">${fmtT(tt)}</div>`+rows.map(([sr,v])=>`<div><i style="border-top-color:${sr.color}"></i><span class=v>${v==null?'—':c.fv(v)}</span> <span class=sub>${esc(sr.name)}</span></div>`).join('');
    tip.style.display='block'; const lx=ev.clientX-el.getBoundingClientRect().left; tip.style.left=Math.max(4,Math.min(lx+12,el.clientWidth-tip.offsetWidth-4))+'px'; tip.style.top='34px';});
  el.addEventListener('pointerleave',()=>{const tip=el.querySelector('.tip'); if(tip)tip.style.display='none'; const xh=el.querySelector('.xh'); if(xh)xh.style.display='none';});}
function drawChart(id,o){const el=$(id); if(!el)return; const any=o.series.some(sr=>sr.pts.some(p=>p[1]!=null));
  if(!any){el._chart=null; el.innerHTML=`<div class=t><span>${esc(o.title)}</span><span class=sub>${esc(o.unit||'')}</span></div><svg viewBox="0 0 300 20" height=20></svg><div class=empty style="padding:24px 8px">No numbers from this place yet.</div>`; return;}
  el.innerHTML=chartHTML(el,o); bindHover(el);}

// ---------------- the result in words ----------------
const brief=(value,max=180)=>{const text=String(value==null?'':value).replace(/\s+/g,' ');return text.length>max?text.slice(0,max)+'…':text;};
function runSummary(){const sp=RUN.spec||{},sum=RUN.summary,active=ACTIVE.includes(RUN.state);
  const loads=(sp.load||[]).map(genPhrase),tasks=(sp.workflows||[]).map(wfName),checks=(sp.checks||[]).map(ckShort);
  const lead=(loads.length?joinAnd(loads):'No added pressure')+' on '+tgtName(RUN.target||sp.target)+'.';
  const scope=[tasks.length?'User tasks: '+joinAnd(tasks):'No user tasks selected',checks.length?'Repeated checks: '+joinAnd(checks):'No repeated checks selected'].join('. ')+'.';
  let result;
  if(sum)result=sum.verdict==='PASS'?'The saved run verdict is PASS. This is local evidence, not proof that every required load passed.':`The saved run verdict is ${sum.verdict||'unavailable'}. It does not qualify as passing evidence.`;
  else result=active?'Evidence is still arriving. There is no final verdict yet.':'No terminal summary was recorded. This run cannot establish a pass.';
  return esc(lead)+' '+esc(result)+'<br><span class=mut>'+esc(scope)+'</span>';}
function runAttention(){const sum=RUN.summary,items=[],seen=new Set();
  const add=text=>{text=brief(codeWords(text),300);if(text&&!seen.has(text)){seen.add(text);items.push(text);}};
  if(RUN.error)add(RUN.error);
  for(const r of sum?.verdict_reasons||[])add(typeof r==='string'?r:r.detail||r.message||r.reason||r.code||JSON.stringify(r));
  for(const [w,g] of Object.entries(sum?.grades||{}))if(g!=='✓')add(wfName(w)+': '+(whyParts(sum?.why?.[w],w).join('; ')||gradeName(g)));
  for(const [c,s] of Object.entries(sum?.checks||{}))if(s.fail>0)add(ckShort(c)+': '+s.fail+' failed attempt(s). '+(s.last_fail?failWords(s.last_fail):'Failure detail unavailable.'));
  for(const e of EVT)if(e.ok===false||['error','brake','state_loss'].includes(e.kind))add((e.name?(/^W\d+$/.test(e.name)?wfName(e.name):e.kind==='check'?ckShort(e.name):humanize(e.name))+': ':'')+(e.msg||'Recorded failure; diagnostic detail unavailable.'));
  if(nLoss(sum?.state_loss))add(nLoss(sum.state_loss)+' reported state-loss signals. Older probe classifications need independent review; the failing evidence is retained.');
  if(nLoss(sum?.leaked))add(nLoss(sum.leaked)+' sandbox(es) remained after cleanup.');
  if(!items.length){if(sum?.verdict==='PASS')return '';add(ACTIVE.includes(RUN.state)?'No failure diagnostic has been recorded yet. A running test is not a pass.':'No failure diagnostic is available. Missing evidence does not establish correctness.');}
  return `<section class=attention aria-label="Run blockers"><h3>What needs attention</h3><ul>${items.slice(0,6).map(x=>`<li>${esc(x)}</li>`).join('')}</ul><div class=sub>${items.length>6?`${items.length-6} more recorded diagnostics are available below. `:''}Saved diagnostics and the event log retain the available detail, including failures before a final summary.</div></section>`;}

// ---------------- live run ----------------
function seriesOf(f){return SER.map(p=>{let v; try{v=f(p)}catch(e){v=null} return [p.t, v==null||isNaN(v)?null:+v];});}
function keysOf(f){const s=new Set(); for(const p of SER){try{Object.keys(f(p)||{}).forEach(k=>s.add(k))}catch(e){}} return [...s].sort();}
function sumOf(keys,f){return seriesOf(p=>{let a=null; for(const k of keys){const v=+((f(p)||{})[k]); if(!isNaN(v)&&(f(p)||{})[k]!=null)a=(a||0)+v;} return a;});}
function runWindow(){const sp=(RUN&&RUN.spec)||{}; const t0=(RUN&&RUN.started)||(SER[0]&&SER[0].t)||Date.now()/1000;
  const plan=t0+(+sp.warmup_s||0)+(+sp.duration_s||300)+(+sp.recovery_s||0); const last=SER.length?SER[SER.length-1].t:t0;
  if(RUN&&RUN.ended) return [t0, Math.max(RUN.ended, last)];
  // live: the axis grows with the run (at least 2 min, never past the planned end) so early data is readable
  return [t0, Math.min(plan, Math.max(t0+120, last+20))];}
function emptyLive(){return `<div class="card empty">No recorded run is selected. ${RUNS===null?'Run history is currently unavailable.':'Choose a run from the history below.'}${!SOURCE_READ_ONLY&&CAT&&!CAT.read_only?' Custom test controls are in Advanced.':''} Missing run evidence is not a pass.</div>`;}
function renderLive(){
  if(!RUN){$('live').innerHTML=emptyLive(); $('stop').style.display='none'; return;}
  const st=RUN.state, sum=RUN.summary, sp=RUN.spec||{}; const [t0,t1]=runWindow(); const now=Date.now()/1000;
  const planned=(+sp.warmup_s||0)+(+sp.duration_s||0)+(+sp.recovery_s||0); const el=Math.max(0,(RUN.ended||Math.min(now,t0+planned+3600))-t0);
  const col=stateColor(st,sum); LEGEND=ACTIVE.includes(st)?'now':'peak';
  $('stop').style.display=ACTIVE.includes(st)&&CAT&&!CAT.read_only&&!SOURCE_READ_ONLY?'':'none';
  try{if(history&&history.replaceState){const q=new URLSearchParams(location.search);q.set('source',SOURCE);q.set('run',RUN.id);history.replaceState(null,'','/loadlab?'+q.toString()+location.hash);}}catch(e){}
  let h=`<div class=run-hero><div class=status><span class=state>${dot(col)}${esc(stateLabel(st,sum))}</span><span class=ttl>${esc(labelOf(RUN))}</span><span class=sub style="margin-left:auto">${dur(el)} elapsed · ${dur(planned)} planned</span></div>`+
    `<div class=prog><i style="width:${Math.min(100,planned?100*el/planned:0).toFixed(1)}%;background:${col}"></i></div>`+
    `<p class=summary id=llsum>${runSummary()}</p>`+
    `<div class=meta>${esc(tgtName(RUN.target||sp.target))} · ${(sp.load||[]).map(g=>esc(genPhrase(g))+cid(g.gen)).join(' + ')||'no load'} · ${sp.warmup_s||0} s quiet warm-up, then ${durWords(sp.duration_s)} of load · ${sp.recovery_s||0} s separately measured post-load recovery${(RUN.holder||RUN.lock_holder)?' · waiting for another test to finish':''}${RUN.phase?' · now: '+esc(RUN.phase):''}${cid(RUN.id)}</div>${runAttention()}</div>`;
  h+=`<div class="section-head mt"><h2>Checks in this run</h2><p>Task grades and repeated check attempts are local to this run. Timeline strips show recorded observations; gaps are not proof of health.</p></div><div class="card scroll" id=board></div>`;
  if(sum&&(sum.verdict_reasons||[]).length)h+=`<details ${keep('raw')}><summary>Saved gate reasons and probe diagnostics (${sum.verdict_reasons.length})</summary><pre style="padding:16px;max-height:400px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere">${esc(JSON.stringify({verdict_reasons:sum.verdict_reasons,state_loss:sum.state_loss,state_loss_detail:sum.state_loss_detail,why:sum.why,checks:sum.checks},null,2))}</pre></details>`;
  if(sum){const Ls=sum.load||{}, sl=nLoss(sum.state_loss);
    h+=`<details ${keep('run-metrics')}><summary>Run measurements · traffic, errors and cleanup</summary><div class=metric-details><div class=stats>`+
      stat('Tracked API requests per second',esc(Ls.achieved_ops_s??'unavailable'),'Completed Ctx.req calls per second; raw file/edge transfers are separate. This is not validated goodput.')+
      stat('Final requests refused',Ls.shed_pct==null?'unavailable':esc(Ls.shed_pct)+'%','Share ending in HTTP 429/503; earlier refused retry attempts are excluded.')+
      stat('Final requests with errors',Ls.err_pct==null?'unavailable':esc(Ls.err_pct)+'%','Share ending in transport/server errors; excludes earlier retries and correctness failures.',(+Ls.err_pct>0)?ST.crit:'')+
      stat('Reported state-loss signals',sum.state_loss==null?'unavailable':esc(sl),'Instrument reports, not confirmed process or memory loss; inspect the saved probe evidence.',sl?ST.crit:'')+
      stat('Sandboxes left after cleanup',sum.leaked==null?'unavailable':esc(nLoss(sum.leaked)),'Recorded remaining sandbox count; unavailable is not a clean result.',sum.leaked==null||nLoss(sum.leaked)?ST.warn:'')+
      stat('Busiest host CPU',sum.peaks&&sum.peaks.host_cpu!=null?Math.round(100*sum.peaks.host_cpu)+'%':(sum.host_access===false?'not measured':'unavailable'),'Observed whole-run peak, not an average; CPU alone does not identify a bottleneck.')+`</div></div></details>`;
    h+=`<details ${keep('measurement-evidence')}><summary>Measurement method · requests, retries, load and recovery</summary><div style="padding:16px">${BenchEvidence.render(sum.evidence,{detailed:true,workflowName:wfName,operationName:opName,generatorName:genName,checkName:ckText})}</div></details>`;}
  h+=`<details ${keep('charts')}><summary>Telemetry timelines · traffic, latency and host pressure</summary><div class=charts><div class=ch id=c_load></div><div class=ch id=c_shed></div><div class=ch id=c_lat></div><div class=ch id=c_lag></div><div class=ch id=c_db></div><div class=ch id=c_net></div><div id=c_hosts></div></div></details>`;
  if(sum&&sum.load&&(sum.load.n||sum.load.p99_ms)){const L=sum.load; const ops2=Object.keys(L.n||L.p99_ms||{}).sort((a,b)=>((L.n||{})[b]||0)-((L.n||{})[a]||0));
    const slow=L.slow||[]; const pk=(sum.peaks||{}); const ph=pk.hosts||{}; const pc=x=>x==null?'—':Math.round(100*x)+'%';
    h+=`<details ${keep('req')}><summary>Requests by kind <span class=sub>${ops2.length} kinds · successful ones only</span></summary><div class=scroll><table><thead><tr><th>Kind of request</th><th class=n>How many</th><th class=n title="half were faster">Typical</th><th class=n title="1 in 100 was slower">Slowest 1%</th><th class=n>Slowest</th></tr></thead><tbody>`+
      ops2.map(o=>`<tr><td>${esc(cap1(opName(o)))}${cid(o)}</td><td class=n>${esc((L.n||{})[o]??'—')}</td><td class=n>${sec((L.p50_ms||{})[o])}</td><td class=n>${sec((L.p99_ms||{})[o])}</td><td class=n>${sec((L.max_ms||{})[o])}</td></tr>`).join('')+`</tbody></table></div></details>`+
      `<details ${keep('slow')}><summary>Requests that took 5 s or more <span class=sub>${slow.length?slow.length+' shown':'none'}</span></summary>`+
      (slow.length?`<div class=scroll><table><thead><tr><th>When</th><th>Kind</th><th>Answer</th><th class=n>Total wait</th><th class=n>Last try</th><th>Where the time went</th></tr></thead><tbody>`+slow.map(x=>`<tr><td class="sub mono">${fmtT(x.t)}</td><td>${esc(cap1(opName(x.op)))}</td><td>${esc(x.code)}</td><td class=n>${sec(x.ms)}</td><td class=n>${sec(x.attempt_ms)}</td>`+
        `<td>${x.client_wait?`<span class="g mid" title="wall time beyond the last attempt includes earlier attempts, retry waits and client overhead">earlier attempts / client waiting</span>`:`<span class="g bad" title="the recorded last attempt accounts for most of the wall time">slow last attempt</span>`}</td></tr>`).join('')+`</tbody></table></div>`:'<div class=empty style="padding:16px">No request took 5 s or more.</div>')+`</details>`+
      `<details ${keep('peaks')}><summary>Busiest moments <span class=sub>${pk.window==='whole run'?'whole test':esc(pk.window||'')} · control plane delay peaked at ${esc(pk.cp_loop_lag_ms??'—')} ms</span></summary>`+
      (Object.keys(ph).length?`<div class=scroll><table><thead><tr><th>Host</th><th class=n>CPU</th><th class=n>Memory</th><th class=n title="time spent waiting for the disk">Disk wait</th><th class=n>Disk busy</th><th class=n>Sandboxes</th></tr></thead><tbody>`+Object.entries(ph).map(([hh,v])=>`<tr><td class=mono>${esc(hh)}</td><td class=n style="${(v.cpu||0)>=.9?'color:var(--bad)':''}">${pc(v.cpu)}</td><td class=n>${pc(v.mem_used)}</td><td class=n>${pc(v.iowait)}</td><td class=n>${pc(v.disk_busy)}</td><td class=n>${esc(v.vms??'—')}</td></tr>`).join('')+`</tbody></table></div>`:
        `<div class=empty style="padding:16px;${sum.host_access===false?'color:var(--warn)':''}">${esc(sum.host_access===false?(sum.host_note||'no host access on this target'):'No host numbers recorded.')}</div>`)+`</details>`;}
  h+=`<details ${keep('ev')}><summary>Recorded event log <span class=sub id=evn></span></summary><div class=ev id=evlog></div></details>`;
  replacePanel('live',h);
  const marks=[]; const lon=RUN.running_since||RUN.warmup_until; if(lon)marks.push({t:lon,label:'load starts'});
  EVT.filter(e=>e.kind==='fault'||e.kind==='inject').forEach(e=>marks.push({t:e.t,label:genName(e.name)||'fault'}));
  EVT.filter(e=>e.kind==='phase'&&e.state==='recovering').forEach(e=>marks.push({t:e.t,label:'pressure stopped · recovery'}));
  const vol={}; for(const p of SER)for(const [o,v] of Object.entries((p.load&&p.load.by_op)||{}))vol[o]=(vol[o]||0)+(+v||0);
  const byVol=Object.keys(vol).sort((a,b)=>vol[b]-vol[a]); const top=byVol.slice(0,2), rest=byVol.slice(2);
  // at most 4 series per chart: the total, the two busiest kinds of request, everything else
  const oser=top.map((o,i)=>({name:opName(o),color:PAL[i+1],pts:seriesOf(p=>p.load.by_op[o])}));
  if(rest.length)oser.push({name:rest.length+' other kinds',color:PAL[3],pts:sumOf(rest,p=>p.load.by_op)});
  drawChart('c_load',{title:'Tracked API requests per second',cap:'Completed Ctx.req calls. Raw file/edge transfers have separate generator evidence; this is not total platform traffic.',unit:'per second',t0,t1,marks,series:[{name:'tracked',color:PAL[0],pts:seriesOf(p=>p.load.ops_s)}].concat(oser)});
  const sheds=keysOf(p=>p.load.shed_s), sv={}; for(const p of SER)for(const [k,v] of Object.entries((p.load&&p.load.shed_s)||{}))sv[k]=(sv[k]||0)+(+v||0);
  const sTop=sheds.sort((a,b)=>(sv[b]||0)-(sv[a]||0)).slice(0,2), sRest=sheds.filter(k=>!sTop.includes(k));
  drawChart('c_shed',{title:'Refused and failed requests',cap:'Recorded refusal and error rates, per second. Refusals can trigger retries; these series are not a count of failed user tasks.',unit:'per second',agg:'max',t0,t1,marks,series:sTop.map((k,i)=>({name:'refused ('+k+')',color:ST.warn,dash:i>0,pts:seriesOf(p=>p.load.shed_s[k])}))
    .concat(sRest.length?[{name:'refused, other',color:PAL[3],pts:sumOf(sRest,p=>p.load.shed_s)}]:[]).concat([{name:'failed',color:ST.crit,pts:seriesOf(p=>p.load.err_s)}])});
  const lk=keysOf(p=>Object.assign({},p.load.p99_ms,p.load.p50_ms)); const lops=lk.sort((a,b)=>(vol[b]||0)-(vol[a]||0)).slice(0,2);
  drawChart('c_lat',{title:'Request response time',cap:'Solid: recorded 99th percentile (99% at or below). Dashed: median (50% at or below). These are interval measurements, not a whole-run percentile; vertical scale is logarithmic.',unit:'ms',log:1,agg:'max',t0,t1,marks,series:lops.flatMap((o,i)=>[{name:opName(o)+', p99',color:PAL[i+1],pts:seriesOf(p=>p.load.p99_ms[o])},{name:'median',color:PAL[i+1],dash:1,pts:seriesOf(p=>p.load.p50_ms[o])}])});
  const lastP=SER[SER.length-1]||{}; const noHost=RUN.host_access===false||(sum&&sum.host_access===false)||lastP.host_access===false;
  const hnote=RUN.host_note||(sum&&sum.host_note)||'no host access on this target';
  const hosts=noHost?[]:keysOf(p=>p.host);
  $('c_hosts').innerHTML=noHost?`<div class=ch><div class=t><span>Hosts</span><span class=sub>no host access</span></div><div class=empty style="padding:20px 8px;color:var(--warn)">${esc(cap1(hnote))}</div><div class=sub style="padding:0 4px 4px">Host charts are hidden on purpose: an empty chart would look idle, but here nothing was measured.</div></div>`:
    (hosts.map((hh,i)=>`<div class=ch id=c_h${i}></div>`).join('')||'<div class=ch><div class=t><span>Hosts</span></div><div class=empty>No host numbers yet.</div></div>');
  const HM=[['cpu','CPU'],['mem_used','memory'],['iowait','disk wait'],['disk_busy','disk busy']];
  hosts.forEach((hh,i)=>drawChart('c_h'+i,{title:'Host '+hh,cap:'Observed host pressure. CPU or disk saturation suggests contention; it does not independently identify the limiting resource.',unit:((SER.length&&SER[SER.length-1].host[hh]||{}).vms??'—')+' sandboxes',pct:1,max:1,t0,t1,marks,
    series:HM.map(([k,n],j)=>({name:n,color:PAL[j],pts:seriesOf(p=>p.host[hh][k])}))}));
  if(noHost){const el=$('c_net'); if(el)el.innerHTML=`<div class=t><span>Network traffic</span><span class=sub>MB per second</span></div><div class=empty style="padding:24px 8px">Not measured: ${esc(hnote)}</div>`;}
  else if(hosts.length<=2) drawChart('c_net',{title:'Network traffic',cap:'Data in (solid) and out (dashed) of each host.',unit:'MB per second',t0,t1,series:hosts.flatMap((hh,i)=>[{name:hh+' in',color:PAL[i],pts:seriesOf(p=>p.host[hh].net_rx_mbs)},{name:'out',color:PAL[i],dash:1,pts:seriesOf(p=>p.host[hh].net_tx_mbs)}])});
  else drawChart('c_net',{title:'Network traffic',cap:'Data in (solid) and out (dashed), all hosts together.',unit:'MB per second · '+hosts.length+' hosts',t0,t1,series:[{name:'in',color:PAL[0],pts:sumOf(hosts,p=>Object.fromEntries(Object.entries(p.host||{}).map(([k,v])=>[k,v.net_rx_mbs])))},{name:'out',color:PAL[0],dash:1,pts:sumOf(hosts,p=>Object.fromEntries(Object.entries(p.host||{}).map(([k,v])=>[k,v.net_tx_mbs])))}]});
  drawChart('c_lag',{title:'Control plane event-loop delay',cap:'Recorded event-loop scheduling delay in milliseconds; not end-to-end request latency or a correctness verdict.',unit:'ms',agg:'max',t0,t1,marks,series:[{name:'delay',color:PAL[0],pts:seriesOf(p=>p.cp.loop_lag_ms)}]});
  drawChart('c_db',{title:'Database connections in use',cap:'Connections the control plane holds open. Hitting its limit makes requests queue.',unit:'connections',t0,t1,series:[{name:'in use',color:PAL[0],pts:seriesOf(p=>p.cp.db_conns)}]});
  renderBoard(t0,t1); renderEvents();}
function renderBoard(t0,t1){const sp=(RUN&&RUN.spec)||{}; const sum=RUN&&RUN.summary; const rows=[];
  const W=420,H=12; const X=t=>((t-t0)/((t1-t0)||1)*W);
  const svgS=s=>`<svg viewBox="0 0 ${W} ${H}" height=${H} preserveAspectRatio=none style="background:#111">${s}</svg>`;
  for(const w of sp.workflows||[]){const pts=SER.filter(p=>p.victims&&p.victims[w]); const last=pts[pts.length-1]; const budget=catWf(w).gap_budget_ms;
    let strip=''; for(const p of pts){const v=p.victims[w]; if(v.ok==null&&v.gap_ms==null)continue; const bad=v.ok===false; const gap=budget&&v.gap_ms>budget;
      strip+=`<rect x=${X(p.t).toFixed(1)} y=${bad||gap?0:4} width=${Math.max(1.5,W/((t1-t0)||1)).toFixed(1)} height=${bad||gap?H:4} fill="${bad?ST.crit:gap?ST.warn:ST.good}" opacity=${bad||gap?1:.45} />`;}
    for(const e of EVT.filter(e=>e.name===w)) strip+=`<rect x=${X(e.t).toFixed(1)} y=0 width=2 height=${H} fill="${e.ok===false?ST.crit:ST.good}" />`;
    const g=sum&&sum.grades?sum.grades[w]:null; const lv=last&&last.victims[w]; const dc=!lv||lv.ok==null?ST.idle:(lv.ok===false?ST.crit:ST.good);
    const reasons=g&&sum.why&&sum.why[w]?whyParts(sum.why[w],w):[];
    const live=lv?[lv.gap_ms!=null?`longest freeze so far ${sec(lv.gap_ms)}${budget?' (limit '+sec(budget)+')':''}`:'',lv.ttfb_p99_ms!=null?`first byte, slowest 1%: ${sec(lv.ttfb_p99_ms)}`:'',lv.running?`repeat ${lv.rep} running`:'',lv.last&&!lv.running?`repeat ${lv.rep}: ${lv.last}`:''].filter(Boolean).join(' · '):'';
    const det=reasons.length?cap1(joinAnd(reasons)):g==='✓'?'within its limits the whole time':live||'waiting for the first result';
    rows.push(`<tr><td class=name>${dot(dc)} <span style="margin-left:6px">${esc(wfName(w))}</span>${cid(w)}</td>`+
      `<td>${g?gradeH(g):'<span class=sub>watching</span>'}</td><td class=det title="${esc(det)}"><div>${esc(det)}</div></td><td class=strip>${svgS(strip)}</td></tr>`);}
  for(const c of sp.checks||[]){const ev=EVT.filter(e=>e.kind==='check'&&e.name===c); const last=ev[ev.length-1]; const s=sum&&sum.checks?sum.checks[c]:null;
    const pass=s?s.pass:ev.filter(e=>e.ok===true).length, fail=s?s.fail:ev.filter(e=>e.ok===false).length;
    let strip=''; for(const e of ev) strip+=`<rect x=${X(e.t).toFixed(1)} y=${e.ok===false?0:3} width=2.5 height=${e.ok===false?H:6} fill="${e.ok===false?ST.crit:ST.good}" opacity=${e.ok===false?1:.6} />`;
    const dc=!last||last.ok==null?ST.idle:(last.ok===false?ST.crit:ST.good);
    const det=`passed ${pass} of ${pass+fail} executed attempts${s&&s.skip?'; skipped '+s.skip+'×':''}${s&&s.last_fail?'; last failure: '+failWords(s.last_fail):(last&&last.ok===false&&last.msg?'; last failure: '+failWords(last.msg):'')}`;
    rows.push(`<tr><td class=name title="${esc(ckText(c))}">${dot(dc)} <span style="margin-left:6px">Check: ${esc(ckShort(c))}</span>${cid(c)}</td>`+
      `<td><span class="g ${fail?'bad':pass?'ok':'na'}">${fail?'Failed '+fail+'×':pass?'Passed':s&&s.skip?'Unproven (skipped)':'Not run yet'}</span></td><td class=det title="${esc(det)}"><div>${esc(cap1(det))}</div></td><td class=strip>${svgS(strip)}</td></tr>`);}
  $('board').innerHTML=rows.length?`<table class=board><colgroup><col style="width:30%"><col style="width:120px"><col style="width:36%"><col></colgroup><tbody>${rows.join('')}</tbody></table>`:'<div class=empty>This test watched no user task and ran no check.</div>';}
function renderEvents(){const ev=EVT.slice(-300).reverse();
  $('evn').textContent=EVT.length?EVT.length+' events':'';
  const kindName=k=>({check:'check',workflow:'user task',phase:'stage',generator:'load',slow_request:'slow request',shed_burst:'refusals',state_loss:'reported state loss',fault:'fault',inject:'fault',note:'note',error:'error',brake:'safety stop'})[k]||k;
  $('evlog').innerHTML=ev.map(e=>{const c=e.ok===false||e.kind==='error'||e.kind==='state_loss'||e.kind==='brake'||(e.kind==='slow_request'&&!e.clientWait)?ST.crit:e.kind==='fault'||e.kind==='inject'||e.kind==='shed_burst'||e.kind==='slow_request'?ST.warn:'';
    const nm=/^W\d+$/.test(e.name)?wfName(e.name):/^C\d+$/.test(e.name)||e.name==='mix'?genName(e.name):e.name;
    return `<div title="${esc((nm||'')+' '+codeWords(e.msg||''))}"><span class=tm>${fmtT(e.t)}</span><span class=k>${esc(kindName(e.kind||''))}</span><span style="${c?'color:'+c:''}">${esc(nm||'')} <span class=mut>${esc(codeWords(e.msg||''))}</span></span></div>`;}).join('')||'<div class=sub>Nothing yet.</div>';}
function ingestSeries(r){const pts=(r&&(r.points||r.series))||(Array.isArray(r)?r:[]); for(const p of pts){if(p&&p.t>lastT){SER.push(p);lastT=p.t;}}
  if(SER.length>MAXPTS)SER=SER.slice(-MAXPTS);}
function ingestEvents(r){const ev=(r&&r.events)||(Array.isArray(r)?r:[]); for(const e of ev){if(e&&e.t>=lastE){EVT.push(normEvent(e));}} if(ev.length)lastE=Math.max(lastE,...ev.map(e=>e.t||0))+0.001;
  if(EVT.length>5000)EVT=EVT.slice(-5000);}
function revealSelectedRun(){
 const section=$('selected-run'),header=document.querySelector('header');
 section.style.scrollMarginTop=(header.getBoundingClientRect().height+16)+'px';
 section.scrollIntoView({block:'start',behavior:'instant'});
}
async function select(id){SEL=id; SER=[]; EVT=[]; lastT=0; lastE=0; RUN=null; try{localStorage.setItem(selectionKey(),id)}catch(e){} await refreshRun(); renderHist();revealSelectedRun();}
async function refreshRun(){if(!SEL){renderLive();return;}
  try{RUN=await api('runs/'+encodeURIComponent(SEL));
    const [s,e]=await Promise.all([api(`runs/${encodeURIComponent(SEL)}/series?since=${lastT}`).catch(()=>null),api(`runs/${encodeURIComponent(SEL)}/events?since=${Math.floor(lastE)}`).catch(()=>null)]);
    if(s)ingestSeries(s); if(e)ingestEvents(e);}
  catch(x){if(x.status===404){SEL=null;RUN=null;}}
  renderLive();}
async function stopRun(){if(SOURCE_READ_ONLY||!CAT||CAT.read_only||!SEL||!confirm('Stop this test? Cleanup will be attempted; inspect its recorded result afterward.'))return; try{await post('runs/'+encodeURIComponent(SEL)+'/stop');}catch(x){alert('Could not stop: '+x.message);} refreshRun();}

// ---------------- history + compare ----------------
async function loadRuns(){try{const r=await api('runs?limit=200'); RUNS=(r&&r.runs)||(Array.isArray(r)?r:[]);}catch(x){RUNS=null;} renderHist();}
function renderHist(){if(RUNS===null){$('hist').innerHTML='<div class=empty>The Load Lab engine is not answering; past tests will show when it is back.</div>';return;}
  if(!RUNS.length){$('hist').innerHTML='<div class=empty>No recorded runs are available from this source. Required loads remain unproven until evidence is recorded.</div>';return;}
  replacePanel('hist',`<table class=history-table><thead><tr><th style="width:44px"><span class=sub>Pick</span></th><th style="width:24%">Run status</th><th>Recorded run and user tasks</th><th style="width:23%">Check attempts / traffic</th></tr></thead><tbody>`+
   RUNS.map(r=>{const s=r.summary||{},g=s.grades||{},ck=Object.values(s.checks||{}),cp=ck.reduce((a,c)=>a+(c.pass|0),0),cf=ck.reduce((a,c)=>a+(c.fail|0),0);
    const o=s.achieved_ops_s??(s.load||{}).achieved_ops_s,sh=s.shed_pct??(s.load||{}).shed_pct;
    return `<tr class="click ${r.id===SEL?'cur':''}" data-r="${esc(r.id)}"><td><input type=checkbox aria-label="Compare ${esc(labelOf(r))}" data-cmp="${esc(r.id)}" data-focus="compare-${esc(r.id)}" ${CMP.has(r.id)?'checked':''}></td>`+
     `<td>${dot(stateColor(r.state,r.summary))} ${esc(stateLabel(r.state,r.summary))}${r.error?`<div class=history-evidence style="color:var(--bad)">${esc(brief(failWords(r.error)))}</div>`:''}${nLoss(s.state_loss)?`<div class=history-evidence style="color:var(--bad)">${nLoss(s.state_loss)} reported state-loss signals</div>`:''}</td>`+
     `<td><button type=button class=history-open data-open="${esc(r.id)}" data-focus="run-${esc(r.id)}" ${r.id===SEL?'aria-current=true':''}>${esc(labelOf(r))}</button>${cid(r.id)}<div class=history-meta>${esc(tgtName(r.target||''))} · ${r.started?esc(new Date(r.started*1000).toLocaleString([], {month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'})):'start time unavailable'}</div>`+
     `<div class=history-evidence>${Object.entries(g).map(([w,v])=>`${esc(wfName(w))}: <span class="${gradeCls(v)}">${esc(lc(gradeName(v)))}</span>`).join('<br>')||'Task results unavailable'}</div></td>`+
     `<td><div>${ck.length?`${cp} passed · <span style="${cf?'color:var(--bad)':''}">${cf} failed</span> attempts`:'Check results unavailable'}</div><div class=history-meta>${o==null?'Request rate unavailable':esc(o)+' tracked requests/s'}<br>${sh==null?'Refusal share unavailable':esc(sh)+'% final requests refused'}</div></td></tr>`;}).join('')+`</tbody></table>`);
  document.querySelectorAll('#hist [data-open]').forEach(button=>button.onclick=()=>select(button.getAttribute('data-open')));
  document.querySelectorAll('#hist tr.click').forEach(tr=>tr.onclick=ev=>{if(ev.target?.closest('button,input,a,details'))return; select(tr.getAttribute('data-r'));});
  document.querySelectorAll('#hist [data-cmp]').forEach(cb=>cb.onchange=()=>{const id=cb.getAttribute('data-cmp'); if(cb.checked){CMP.add(id); if(CMP.size>2)CMP.delete([...CMP][0]);} else CMP.delete(id); $('cmp').disabled=CMP.size!==2; renderHist();});
  $('cmp').disabled=CMP.size!==2;}
const METRIC={achieved_ops_s:'Tracked API requests per second',shed_pct:'Tracked API refusals, %',err_pct:'Tracked API errors, %',host_cpu_peak:'Busiest host CPU',cp_loop_lag_ms_peak:'Control plane delay, highest (ms)',state_loss:'Reported state-loss signals',p99_ms:'Slowest 1% (ms)',p50_ms:'Typical (ms)',n:'Tracked requests'};
async function compare(){const [a,b]=[...CMP]; $('cmpout').innerHTML='<div class=sub style="margin-top:12px">Comparing…</div>';
  try{const r=await api(`compare?a=${encodeURIComponent(a)}&b=${encodeURIComponent(b)}`); const A=r.a||{}, B=r.b||{}; const sa=A.summary||A, sb=B.summary||B;
   const la=(RUNS||[]).find(x=>x.id===a)||{}, lb=(RUNS||[]).find(x=>x.id===b)||{};
   const wf=[...new Set(Object.keys(sa.grades||{}).concat(Object.keys(sb.grades||{})))].sort();
   const d=r.delta||{}; const num=v=>typeof v==='number'?(v>0?'+':'')+(+v).toFixed(2):'—';
   const val=(s,k)=>{const L=s.load||{}, P=s.peaks||{}; if(k in L)return L[k]; if(k==='host_cpu_peak')return P.host_cpu; if(k==='cp_loop_lag_ms_peak')return P.cp_loop_lag_ms; if(k==='state_loss')return s.state_loss==null?null:nLoss(s.state_loss); return null;};
   const rows=[];
   wf.forEach(w=>{const ga=(sa.grades||{})[w], gb=(sb.grades||{})[w]; rows.push(`<tr><td>${esc(wfName(w))}${cid(w)}</td><td>${ga?gradeH(ga):'—'}</td><td>${gb?gradeH(gb):'—'}</td><td class=n>${ga===gb?'<span class=sub>same</span>':'<span style="color:var(--warn)">changed</span>'}</td></tr>`);});
   for(const [k,v] of Object.entries(d)){ if(k==='grades')continue;
     if(v&&typeof v==='object'&&!Array.isArray(v)){ for(const [op,dv] of Object.entries(v)) rows.push(`<tr><td>${esc(METRIC[k]||humanize(k))}, ${esc(opName(op))}</td><td>${esc(((sa.load||{})[k]||{})[op]??'—')}</td><td>${esc(((sb.load||{})[k]||{})[op]??'—')}</td><td class=n>${num(dv&&typeof dv==='object'?dv.delta:dv)}</td></tr>`);}
     else rows.push(`<tr><td>${esc(METRIC[k]||humanize(k))}</td><td>${esc(v&&v.a!=null?v.a:(val(sa,k)??'—'))}</td><td>${esc(v&&v.b!=null?v.b:(val(sb,k)??'—'))}</td><td class=n>${num(v&&typeof v==='object'?v.delta:v)}</td></tr>`);}
   const eligibility=r.comparison;
   const note=eligibility?.eligible?'Compatible recorded conditions; these are observed differences, not a causal or statistical performance win.':'Regression interpretation unavailable. Inspect side by side only; incompatible or missing evidence cannot establish a performance win.';
   const reasons=eligibility?.reasons||[];
   const details=reasons.length?`<details><summary>${reasons.length} recorded comparison limits</summary><ul>${reasons.map(x=>`<li>${x.run_id?cid(x.run_id)+' ':''}${esc(x.detail||x.code)}</li>`).join('')}</ul></details>`:'';
   $('cmpout').innerHTML=`<div class="card scroll" style="margin-top:12px"><p class=meta>${esc(note)}</p>${details}<table><thead><tr><th></th><th>${esc(labelOf(la))}${cid(a)}</th><th>${esc(labelOf(lb))}${cid(b)}</th><th class=n>Observed difference (second − first)</th></tr></thead><tbody>${rows.join('')}</tbody></table></div>`;}
  catch(x){$('cmpout').innerHTML=`<div class=err style="display:block">Could not compare: ${esc(x.message)}</div>`;}}

// ---------------- boot ----------------
let BUILDER_SIGNATURE='';
async function loadCatalog(){try{CAT=await api('catalog'); $('eng').innerHTML=`${dot(CAT.mock?ST.warn:ST.good)}${CAT.mock?'Practice data · not measured evidence':'Evidence connected'}${SOURCE_READ_ONLY||CAT.read_only?' · read-only':''}`;
   if(!spec.target){const t=(CAT.targets||[]).find(x=>!busyOf(x))||(CAT.targets||[])[0]; if(t)spec.target=t.id;}
   $('recovery').disabled=LIM('max_recovery_s')==null;$('recoveryhint').textContent=LIM('max_recovery_s')==null?'This producer has no recovery instrument; missing evidence is not a pass.':'Recovery is measured separately; it cannot erase stress failures.';}
  catch(x){CAT=null; $('eng').innerHTML=`${dot(ST.crit)}Evidence unavailable (${esc(x.message)})`;}
  const writable=CAT&&!CAT.read_only&&!SOURCE_READ_ONLY;
  $('builder').style.display=writable?'':'none';
  if(!writable)$('stop').style.display='none';
  BenchEvidence.mountBenchmark($('benchmark'),CAT?.benchmark,{view:'loads',sourceId:SOURCE,sourceLabel:$('source').selectedOptions[0]?.textContent||SOURCE});
  BenchShell.update({id:SOURCE,label:$('source').selectedOptions[0]?.textContent||SOURCE},CAT?.benchmark,CAT?.read_only,CAT||{});
  const signature=CAT?JSON.stringify([CAT.generators,CAT.workflows,CAT.checks,CAT.presets,CAT.scenario_matrix,CAT.limits]):'';
  if(writable&&(!BUILDER_READY||signature!==BUILDER_SIGNATURE)){
   const active=document.activeElement,inside=active&&$('builder').contains(active);
   const focus=inside?{id:active.id,tag:active.tagName,attrs:[...active.attributes].filter(x=>x.name.startsWith('data-')).map(x=>[x.name,x.value]),start:active.selectionStart,end:active.selectionEnd}:null;
   renderTargets();renderGenPicker();renderGens();renderWfs();renderChecks();renderPresets();renderScenario();BUILDER_READY=true;BUILDER_SIGNATURE=signature;
   const replacement=focus?.id?$(focus.id):focus?.attrs.length?[...$('builder').querySelectorAll(focus.tag)].find(el=>focus.attrs.every(([key,value])=>el.getAttribute(key)===value)):null;
   if(replacement){replacement.focus({preventScroll:true});if(focus.start!=null&&replacement.setSelectionRange)try{replacement.setSelectionRange(focus.start,focus.end)}catch(_error){}}
  }else if(writable)renderTargets();
  renderStart();}
async function loadSources(){
  const config=await api('sources');
  const sources=config.sources||[];
  const requested=new URLSearchParams(location.search).get('source')||config.default;
  const selected=sources.find(s=>s.id===requested);
  if(!selected)throw new Error('Unknown evidence source');
  SOURCE=selected.id;SOURCE_READ_ONLY=!!selected.read_only;
  $('source').innerHTML=sources.map(s=>`<option value="${esc(s.id)}">${esc(s.label)}</option>`).join('');
  $('source').value=SOURCE;
  $('sourcehint').textContent=selected.read_only?'Read-only recorded evidence · no test scheduling or stop controls':'Recorded evidence · custom test controls available in Advanced';
  $('source').onchange=()=>{const q=new URLSearchParams(location.search);q.set('source',$('source').value);q.delete('run');location.assign('/loadlab?'+q.toString());};
}
async function tick(){if(!SOURCE)try{await loadSources();}catch(x){$('eng').textContent='Evidence unavailable: '+x.message;BenchEvidence.mountBenchmark($('benchmark'),null,{view:'loads'});return;}
  await loadCatalog(); await loadRuns(); let s=null; try{s=localStorage.getItem(selectionKey())}catch(e){}
  let q=null; try{q=new URLSearchParams(location.search).get('run')}catch(e){}
  if(!SEL){const act=(RUNS||[]).find(r=>r.state==='running')||(RUNS||[]).find(r=>ACTIVE.includes(r.state)); SEL=q||(act&&act.id)||s||((RUNS||[])[0]||{}).id||null;} await refreshRun();}
try{const qs=String(location.search||'').replace(/([?&])run=[^&]*&?/,'$1').replace(/[?&]$/,''); document.querySelectorAll('#nav a[data-h]').forEach(a=>a.setAttribute('href','/'+qs+a.getAttribute('data-h')));}catch(e){}
$('start').onclick=startRun; $('stop').onclick=stopRun; $('cmp').onclick=compare; $('ckq').oninput=renderChecks;
['label','dur','reps','warm','recovery'].forEach(id=>$(id).oninput=renderStart);
let n=0; setInterval(async()=>{n++; if(RUN&&ACTIVE.includes(RUN.state))await refreshRun(); if(n%3===0)await loadRuns(); if(n%8===0)await loadCatalog();},2000);
const requestedRunAnchor=location.hash==='#selected-run';
tick().then(()=>{if(requestedRunAnchor&&RUN)revealSelectedRun();});
</script></body></html>"""))
