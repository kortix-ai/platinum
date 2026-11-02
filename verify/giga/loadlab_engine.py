"""Load Lab runner (LOADLAB.md): one run = a mix of load generators + workflows + checks under it,
streamed as a 1-point-per-second series, an event log and a graded summary.

  python3 giga.py loadlab-run --spec /var/lib/giga/loadlab/<id>/spec.json --id <id>

The API (loadlab.py) validates with the same validate() and starts this via systemd-run, so a run
survives the API restarting. Everything a run writes lives in /var/lib/giga/loadlab/<id>/:
spec.json, status.json, series.jsonl, events.jsonl, summary.json, giga.jsonl, telemetry.jsonl.

Safety (LOADLAB.md, hard): targets twin | lane | dev only (prod is refused here too); every run
takes its lane's lock with a bounded wait and never preempts; the load phase is capped at 30 min
(SIGINT -> cleanup; systemd SIGKILLs 10 min later); chaos faults restore in finally (aggressors.py);
intensity is clamped per target.

Leave nothing behind: every create is tagged metadata.giga_run=<id> and named <id>-<hex>
(core.tag_create), every box the run is handed back is written to born.jsonl, and the orgs the
run can reach are recorded in status.json (org_keys) before its first create. Whatever way the
run ends (done, stopped, failed, an exception), reap_run() lists every one of those orgs, deletes
the run's boxes, waits until no list shows them and records `leaked` (boxes still alive) in the
summary. A runner that never got that far (SIGKILL, OOM, a reboot) is reaped by the API
(loadlab.py recover_once) once its unit is gone, at the API's startup too.
"""
from __future__ import annotations

import concurrent.futures as cf
import datetime as dt
import fcntl
import hashlib
import json
import math
import os
import re
import signal
import subprocess
import threading
import time
import traceback

import core
import loadkit as lk
import loadlab_metrics as lm_metrics
import loadlab_scenarios as scenarios
import loadlab_identity as product_observer
from core import Skip

ROOT = os.environ.get("GIGA_LOADLAB_DIR", "/var/lib/giga/loadlab")
TARGETS = {  # Load Lab name -> (targets.json name, lock, owner file, base intensity, max mix rate_x)
    "twin": ("bench", "/run/bench-twin.lock", "/run/bench-twin.owner", "knee", 4.0),
    "lane": ("lane", "/run/giga-lane.lock", "/run/giga-lane.owner", "large", 8.0),
    "dev": ("dev", "/run/giga-dev-loadlab.lock", "/run/giga-dev-loadlab.owner", "small", 0.5),
}
LEVELS = ["small", "knee", "large"]
MAX_DURATION_S, MAX_WARMUP_S, MAX_WAIT_S, MAX_BASELINE_S, MAX_RECOVERY_S = 1800, 300, 3600, 600, 300
BASELINE_TTL_S = 2 * 3600
FAULTS = {"C15", "C16", "C17", "C18", "C19", "C20"}
LANE_ONLY = {"C16", "C18"}          # need the target's own CP box (the lane's); never the bench CP
DANGEROUS = {"C12", "C13"}
# Reserved twin slots (rate.py): suite 00/3:15, full giga run 01/07/13/19:05.
SUITE_HOURS, GIGA_SLOTS = range(0, 24, 3), ((1, 5), (7, 5), (13, 5), (19, 5))

WORKFLOW_NAMES = {
    "W1": "agent quick session", "W2": "coding session", "W3": "CI job", "W4": "200 MB data job",
    "W5": "interactive terminal", "W6": "live preview app + WebSockets", "W7": "log stream",
    "W8": "long-lived agent (RAM + process through 3 resumes)", "W9": "fork fan-out", "W10": "snapshot to clone",
    "W11": "docker in sandbox", "W12": "autostop and wake", "W13": "shared volume", "W14": "secrets over TLS",
    "W15": "compat SDKs (E2B, Daytona)", "W16": "idle box stays idle",
}


# ============================================================================= spec

class SpecError(ValueError):
    pass


def _load_all():
    """Register every check + aggressor (giga.load_checks imports checks_*.py)."""
    import giga
    giga.load_checks()
    import aggressors  # noqa: F401 — registers C1–C20
    return core.REGISTRY


def level_for(target, intensity):
    """intensity 0.1..1.0 -> small/knee/large: 1.0 (>= 0.75) is the target's own level, 0.4–0.75 one
    below, < 0.4 small. Dev is always small."""
    base = LEVELS.index(TARGETS[target][3])
    k = base if intensity >= 0.75 else (base - 1 if intensity >= 0.4 else 0)
    return LEVELS[max(0, k)]


def generators(target=None):
    """Catalog of generators: C1–C20, mix, scenario:<load.* check>."""
    reg = _load_all()
    out = []
    for col, cls in sorted(lk.AGGRESSORS.items(), key=lambda kv: int(kv[0][1:])):
        doc = (cls.__doc__ or "").strip().split("\n")[0]
        allowed = [t for t in TARGETS if _gen_allowed(col, t)[0]]
        out.append({"id": col, "name": cls.name, "what": doc, "kind": "fault" if col in FAULTS else "load",
                    "needs_host": bool(cls.needs_host), "dangerous": col in DANGEROUS, "targets": allowed,
                    "intensity": {"min": 0.1, "max": 1.0, "default": 1.0}})
    out.append({"id": "mix", "name": "prod mix (L3 open loop)",
                "what": "prod's op mix (GET 400 : expose 118 : exec 95 : start 7 : create 1) as Poisson arrivals at rate_x × prod's average rate",
                "kind": "load", "needs_host": False, "dangerous": False, "targets": list(TARGETS),
                "rate_x": {"min": 0.1, "default": 1.0, "max": {t: v[4] for t, v in TARGETS.items()}}})
    for cid, chk in sorted(reg.items()):
        if chk.category == "load" and cid.startswith("load."):
            out.append({"id": f"scenario:{cid}", "name": cid, "what": (chk.doc or "").split("\n")[0][:200],
                        "kind": "scenario", "needs_host": True, "dangerous": cid in ("load.memory_pressure", "load.disk_pressure"),
                        "targets": [t for t in ("twin", "lane")]})
    return out


def _gen_allowed(gid, target):
    if gid in LANE_ONLY and target != "lane":
        return False, f"{gid} needs the target's own CP box: lane only"
    if (gid in FAULTS or gid in DANGEROUS) and target == "dev":
        return False, f"{gid} injects faults / pushes host guards: twin or lane only"
    if gid.startswith("scenario:") and target == "dev":
        return False, "load scenarios need host access: twin or lane only"
    return True, ""


def _pressure_number(value, field):
    if isinstance(value, bool):
        raise SpecError(f"{field} must be a finite number")
    try:
        number = float(1.0 if value is None else value)
    except (TypeError, ValueError, OverflowError) as exc:
        raise SpecError(f"{field} must be a finite number") from exc
    if not math.isfinite(number):
        raise SpecError(f"{field} must be a finite number")
    return number


def validate(spec, *, planning=False):
    """Normalize a run; credential-free planning never bypasses real start preflight."""
    if not isinstance(spec, dict):
        raise SpecError("spec must be a JSON object")
    reg = _load_all()
    import checks_continuity as cc
    warn = []
    target = str(spec.get("target") or "").strip().lower()
    if target == "prod" or target.startswith("prod") or "api.platinum.dev" in target:
        raise SpecError("prod is never a Load Lab target (twin, lane or dev only)")
    if target not in TARGETS:
        raise SpecError(f"target must be one of {sorted(TARGETS)}")
    try:
        duration = int(spec.get("duration_s", 300))
    except (TypeError, ValueError):
        raise SpecError("duration_s must be a number of seconds")
    if duration < 30:
        raise SpecError("duration_s must be >= 30")
    if duration > MAX_DURATION_S:
        warn.append(f"duration_s {duration} clamped to {MAX_DURATION_S}")
        duration = MAX_DURATION_S
    warmup = max(0, min(int(spec.get("warmup_s", 30) or 0), MAX_WARMUP_S))
    wait_s = max(0, min(int(spec.get("wait_s", 1800) or 0), MAX_WAIT_S))
    reps = max(1, min(int(spec.get("reps", 3) or 3), 5))
    label = str(spec.get("label") or "")[:120]
    recovery = spec.get("recovery_s", 0)
    if isinstance(recovery, bool) or not isinstance(recovery, int) or not 0 <= recovery <= MAX_RECOVERY_S:
        raise SpecError(f"recovery_s must be an integer in [0, {MAX_RECOVERY_S}]")
    scenario_id = spec.get("scenario_id")
    if scenario_id is not None and (not isinstance(scenario_id, str) or scenarios.get_scenario(scenario_id) is None):
        raise SpecError(f"unknown scenario_id {scenario_id}")
    # The victims' and aggressors' template (checks_continuity.continuity_ctx): on the lane every
    # box is otherwise the target's kortix-twin at its 4 vCPU / 8 GB minimum, and a 'large' storm
    # (C2: 40 boxes = 160 vCPU) alone outgrows the lane's 2 × 40 allocatable vCPU, so the victims
    # are refused for capacity the aggressor took (2026-10-18 nightly: '23 of 40 boxes refused').
    template = str(spec.get("template") or "").strip()
    if template and not re.fullmatch(r"[a-z0-9][a-z0-9._-]{0,63}", template):
        raise SpecError("template must be a template name ([a-z0-9._-], at most 64)")
    dangerous_ok = bool(spec.get("dangerous"))
    load = []
    raw_load = spec.get("load") or []
    if not isinstance(raw_load, list) or len(raw_load) > 6:
        raise SpecError("load must be a list of at most 6 generators")
    known = {g["id"] for g in generators()}
    for item in raw_load:
        if not isinstance(item, dict) or not item.get("gen"):
            raise SpecError("each load entry needs a gen")
        gid = str(item["gen"])
        if gid not in known:
            raise SpecError(f"unknown generator {gid}")
        ok, why = _gen_allowed(gid, target)
        if not ok:
            raise SpecError(why)
        if (gid in DANGEROUS or gid in ("scenario:load.memory_pressure", "scenario:load.disk_pressure")) and not dangerous_ok:
            raise SpecError(f"{gid} pushes a host to its memory/disk guard: set \"dangerous\": true to allow it")
        e = {"gen": gid}
        if gid == "mix":
            rx = _pressure_number(item.get("rate_x"), "rate_x")
            cap = TARGETS[target][4]
            clamped = max(0.1, min(rx, cap))
            if rx != clamped:
                warn.append(f"mix rate_x {rx} clamped to {clamped} on {target}")
            e["rate_x"] = round(clamped, 2)
        else:
            it = _pressure_number(item.get("intensity"), "intensity")
            if it > 1.0 or it < 0.1:
                warn.append(f"{gid} intensity {it} clamped to [0.1, 1.0]")
            it = max(0.1, min(it, 1.0))
            e["intensity"] = round(it, 2)
            e["level"] = level_for(target, e["intensity"]) if not gid.startswith("scenario:") else TARGETS[target][3]
        load.append(e)
    if len({e["gen"] for e in load}) != len(load):
        raise SpecError("a generator may appear once per run")
    wfs = [str(w) for w in (spec.get("workflows") or [])]
    if len(wfs) > 8:
        raise SpecError("at most 8 workflows")
    for w in wfs:
        if w not in cc.ROWS:
            raise SpecError(f"unknown workflow {w} (W1–W16)")
    chks = [str(c) for c in (spec.get("checks") or [])]
    if len(chks) > 10:
        raise SpecError("at most 10 checks")
    tcfg = {"allow": ["light", "heavy"]} if planning else _target_cfg(target)
    for cid in chks:
        c = reg.get(cid)
        if not c:
            raise SpecError(f"unknown check {cid}")
        if c.category in ("continuity", "load"):
            raise SpecError(f"{cid} is a load/continuity check: not a check to repeat under load (use scenario:{cid} as a generator)")
        if c.cost not in tcfg.get("allow", ["light"]):
            raise SpecError(f"{cid} is {c.cost}: not allowed on {target}")
    if not load and not wfs and not chks:
        raise SpecError("nothing to run: add a generator, a workflow or a check")
    extra = {}
    if any(key in spec for key in ("benchmark_profile", "journey_reps", "dynamic_cases", "case_sandbox_budget", "expected_runtime_identity", "benchmark_pin_id")):
        import benchmark_plan
        try:
            extra = benchmark_plan.normalize_run(spec, target=target, config=tcfg, workflows=wfs,
                                                 has_load=bool(load), planning=planning)
        except ValueError as exc:
            raise SpecError(str(exc)) from exc
    if "coordinator_unit" in spec:
        coordinator = spec["coordinator_unit"]
        if (not isinstance(coordinator, str) or len(coordinator) > 255
                or not re.fullmatch(r"platinum-pr-bench-pr-[1-9][0-9]*-[0-9a-f]{40}\.service", coordinator)):
            raise SpecError("coordinator_unit must name a PR benchmark coordinator service")
        extra["coordinator_unit"] = coordinator
    clean = {"target": target, "duration_s": duration, "warmup_s": warmup, "wait_s": wait_s, "reps": reps,
             "label": label, "load": load, "workflows": wfs, "checks": chks, "dangerous": dangerous_ok,
             "recovery_s": recovery, **({"scenario_id": scenario_id} if scenario_id is not None else {}),
             **({"template": template} if template else {}), **extra}
    if not planning and clean.get("benchmark_pin_id"):
        import benchmark_receipts
        try:
            benchmark_receipts.validate_submission(ROOT, clean)
        except ValueError as exc:
            raise SpecError(str(exc)) from exc
    return clean, warn


def _target_cfg(target):
    path = os.environ.get("GIGA_TARGETS", os.path.join(os.path.dirname(os.path.abspath(__file__)), "targets.json"))
    try:
        return json.load(open(path))[TARGETS[target][0]]
    except (OSError, KeyError, ValueError):
        return {}


# ============================================================================= run directory

class RunDir:
    def __init__(self, rid):
        self.id = rid
        self.dir = os.path.join(ROOT, rid)
        os.makedirs(self.dir, exist_ok=True)
        self._lock = threading.Lock()
        self.status = self.read("status.json") or {"id": rid, "state": "queued"}
        self._series = open(os.path.join(self.dir, "series.jsonl"), "a")
        self._events = open(os.path.join(self.dir, "events.jsonl"), "a")

    def path(self, name):
        return os.path.join(self.dir, name)

    def read(self, name):
        try:
            return json.load(open(self.path(name)))
        except (OSError, ValueError):
            return None

    def write(self, name, obj):
        tmp = self.path(name + ".tmp")
        with open(tmp, "w") as fh:
            json.dump(obj, fh, default=str)
        os.replace(tmp, self.path(name))

    def set(self, **kv):
        with self._lock:
            self.status.update(kv)
            self.status["updated"] = time.time()
            self.write("status.json", self.status)

    def event(self, kind, **kv):
        e = {"t": round(time.time(), 3), "type": kind, **kv}
        with self._lock:
            self._events.write(json.dumps(e, default=str) + "\n")
            self._events.flush()
        return e

    def point(self, p):
        with self._lock:
            self._series.write(json.dumps(p, default=str) + "\n")
            self._series.flush()

    def close(self):
        for fh in (self._series, self._events):
            try:
                fh.close()
            except Exception:  # noqa: BLE001
                pass


# ============================================================================= leave nothing behind

REAP_SETTLE_S = 180


def _jread(path, default=None):
    try:
        with open(path) as source:
            return json.load(source)
    except (OSError, ValueError):
        return default


def _jwrite(path, obj):
    tmp = path + ".tmp"
    with open(tmp, "w") as fh:
        json.dump(obj, fh, default=str)
    os.replace(tmp, path)


def run_orgs(st, spec):
    """(api, [(org, key_file)]) a run can reach: what it recorded in status.json before its first
    create, else (a run from before that record) every key giga holds for its target."""
    if st.get("org_keys") and st.get("api"):
        return st["api"], [(o["org"], o["key_file"]) for o in st["org_keys"]]
    target = (spec or {}).get("target") or st.get("target")
    if target not in TARGETS:
        return None, []
    cfg = _target_cfg(target)
    return cfg.get("api"), lk.key_files(cfg, TARGETS[target][0])


def born_of(run_dir):
    """{sid: org} of every box the run was handed back (born.jsonl)."""
    out = {}
    try:
        for line in open(os.path.join(run_dir, "born.jsonl")):
            try:
                r = json.loads(line)
                out[r["sid"]] = r.get("org")
            except (ValueError, KeyError):
                continue
    except OSError:
        pass
    return out


def reap_run(run_dir, by="runner", settle_s=REAP_SETTLE_S, rd=None):
    """Sweep every org a run could reach: delete each box tagged with its id (metadata or name),
    each box it was handed back (born.jsonl) and their fork children; wait until no list shows
    them; record the result as status.cleanup (by the runner) or status.after_exit (by the API
    once the runner is gone), and `leaked` (boxes still alive) in the summary.
    rd: the runner's own RunDir (its in-memory status is the one that gets written)."""
    rid = os.path.basename(run_dir.rstrip("/"))
    st = (rd.status if rd else _jread(os.path.join(run_dir, "status.json"), {})) or {}
    spec = _jread(os.path.join(run_dir, "spec.json"), {}) or {}
    api, keys = run_orgs(st, spec)
    if not api or not keys:
        res = {"leaked": None, "swept": 0, "error": "no target or keys recorded for this run"}
    elif "api.platinum.dev" in api or (spec.get("target") or st.get("target")) not in TARGETS:
        res = {"leaked": None, "swept": 0, "error": f"refused: {api} is not a Load Lab target"}   # prod: never
    else:
        born = born_of(run_dir)
        res = lk.reap(lk.clients(api, keys, rid), rid, settle_s=settle_s, born=born)
        made = {}
        for org in born.values():
            made[org] = made.get(org, 0) + 1
        res["created_by_org"] = made
    res.update(by=by, at=round(time.time(), 1))
    kv = {}
    if by == "runner":
        kv["cleanup"] = res
    else:
        prev = st.get("after_exit") or {}
        res["attempts"] = int(prev.get("attempts") or 0) + 1
        clean = res.get("leaked") == 0 and not res.get("unverified")
        res["done"] = clean or res["attempts"] >= 3 or bool(res.get("error"))   # else retried in 10 min
        kv["after_exit"] = res
        if not st.get("cleanup"):
            kv["cleanup"] = res
    leaked = res.get("leaked")
    sp = os.path.join(run_dir, "summary.json")
    sm = _jread(sp) or {"id": rid, "target": spec.get("target"), "label": spec.get("label"), "partial": True}
    sm["leaked"] = leaked
    if by == "runner" or not sm.get("cleanup"):
        sm["cleanup"] = res
    if by != "runner":
        sm["after_exit"] = res
    apply_verdict(sm, spec, st.get("state"), st.get("error"))
    kv["summary"] = _short(sm)
    if rd:
        rd.set(**kv)
    else:
        cur = _jread(os.path.join(run_dir, "status.json"), {}) or {}
        cur.update(kv, updated=time.time())
        _jwrite(os.path.join(run_dir, "status.json"), cur)
    _jwrite(sp, sm)
    return res


# ============================================================================= request tap

def op_of(method, path):
    p = path.split("?")[0].rstrip("/")
    parts = p.split("/")
    if p == "/v1/sandboxes":
        return "create" if method == "POST" else "list"
    if len(parts) >= 4 and parts[1] == "v1" and parts[2] == "sandboxes":
        if len(parts) == 4:
            return {"GET": "get", "DELETE": "delete", "PATCH": "update"}.get(method, "other")
        verb = parts[4]
        if verb in ("start", "resume"):
            return "start"
        if verb in ("stop", "pause"):
            return "stop"
        if verb in ("exec", "run-code"):
            return "exec"
        if verb == "expose":
            return "expose"
        if verb in ("fork", "clone", "snapshot", "snapshots"):
            return "fork"
        if verb == "processes":
            return "process"
        if verb == "files":
            return "files"
        return "read" if method == "GET" else "other"
    if p.startswith("/v1/templates"):
        return "template"
    return "read" if method == "GET" else "other"


class Tap:
    """Recorded tapped logical calls and attempt/wait observations, separated by caller source."""

    SLOW_MS = 5000.0
    SOURCES = frozenset(("load", "victim", "case"))

    def __init__(self):
        self.lock = threading.Lock()
        self.events = []          # (end_t, source, op, code, ms): trimmed to the last 30 s
        self.scopes = {}          # bounded source keys; one run-retained copy of each observation
        self.generator_counts = {}
        self.call_sequence = 0
        self.n = 0
        self.on_slow = None

    def wrap(self, ctx, source, generator_id=None):
        if source not in self.SOURCES:
            raise ValueError(f"unsupported Tap source: {source!r}")
        if getattr(ctx, "_ll_tapped", False):
            return ctx
        orig = ctx.req
        supports_observer = getattr(orig, "__func__", None) is core.Ctx.req
        with self.lock:
            records = self.scopes.get(source)
            if records is None:
                records = self.scopes[source] = {
                    "logical": [], "attempts": [], "waits": [],
                    "observer_contexts": 0, "unobserved_contexts": 0}
            records["observer_contexts" if supports_observer else "unobserved_contexts"] += 1

        def req(method, path, *a, **kw):
            t0 = time.time()
            clock0 = time.perf_counter()
            op = op_of(method.upper(), path)
            with self.lock:
                self.call_sequence += 1
                call_id = self.call_sequence
            waits = [0.0, 0.0] if supports_observer else None
            if supports_observer:
                downstream = kw.pop("_observe", None)

                def observe(record):
                    if record["kind"] == "wait":
                        waits[0] += record["elapsed_ms"]
                        waits[1] += record["requested_ms"]
                    with self.lock:
                        collection = records["attempts" if record["kind"] == "attempt" else "waits"]
                        collection.append({**record, "call_id": call_id, "op": op})
                    if downstream is not None:
                        downstream(record)

                kw["_observe"] = observe
            out = orig(method, path, *a, **kw)
            ms = (time.perf_counter() - clock0) * 1000.0
            t1 = time.time()
            code = int((out[0] if isinstance(out, tuple) and out else 0) or 0)
            attempt = out[2] if isinstance(out, tuple) and len(out) > 2 and lm_metrics.number(out[2]) else None
            with self.lock:
                self.events.append((t1, source, op, code, ms))
                records["logical"].append((t1, op, code, ms, attempt, supports_observer))
                if source == "load" and generator_id is not None:
                    counts = self.generator_counts.get(generator_id)
                    if counts is None:
                        counts = self.generator_counts[generator_id] = {"completed": 0, "response_2xx": 0}
                    counts["completed"] += 1
                    if 200 <= code < 300:
                        counts["response_2xx"] += 1
                self.n += 1
            if ms >= self.SLOW_MS and self.on_slow:
                client_wait = lm_metrics.client_wait_ms(ms, attempt)
                self.on_slow(source=source, op=op, code=code, ms=round(ms),
                             attempt_ms=round(attempt) if attempt is not None else None,
                             backoff_ms=round(waits[0]) if waits is not None else None,
                             requested_retry_wait_ms=round(waits[1]) if waits is not None else None,
                             client_wait_ms=round(client_wait) if client_wait is not None else None,
                             started=round(t0, 3))
            return out
        ctx.req = req
        ctx._ll_tapped = True
        return ctx

    def window(self, t0, t1, source=None):
        with self.lock:
            return [e for e in self.events if t0 <= e[0] < t1 and (source is None or e[1] == source)]

    def trim(self, keep_after):
        with self.lock:
            self.events = [e for e in self.events if e[0] >= keep_after]


def _shed(code):
    return code in (429, 503)


def _err(code):
    return code == 0 or (code >= 500 and code != 503)


# ============================================================================= host health

# Read-only, never ps/pgrep/cmdline (they block forever behind a VMM wedged in exit_mm): walk
# /proc/*/comm with per-read timeouts, as research_notes/autoeng-loop/zombie_vms.sh does.
_HOST_HEALTH_SH = r'''
n=0; z=0; for f in /proc/[0-9]*/comm; do
  c=$(timeout 0.1 cat "$f" 2>/dev/null) || continue
  case "$c" in cloud-hyperviso*) ;; *) continue;; esac
  p=${f#/proc/}; p=${p%/comm}; n=$((n+1))
  s=$(timeout 0.2 awk '/^State:/{print $2; exit}' /proc/$p/status 2>/dev/null)
  [ "$s" = D ] || continue
  w=$(sudo -n timeout 0.3 cat /proc/$p/wchan 2>/dev/null)
  [ "$w" = exit_mm ] && z=$((z+1))
done
echo "ch=$n zombie_ch=$z load1=$(cut -d' ' -f1 /proc/loadavg) cpus=$(grep -c ^processor /proc/cpuinfo) blocked=$(awk '/^procs_blocked/{print $2}' /proc/stat) uptime_s=$(cut -d' ' -f1 /proc/uptime | cut -d. -f1)"
'''


def version_drift(ctx, target):
    """The lane is meant to run prod's code. Its CP's sourceVersion against prod's public GET /
    (read-only, unauthenticated: the same document any visitor gets). On 2026-10-18 the lane ran
    e4ebc8cd8386 while prod ran 62b3e0c7e288: 39 commits, among them #1657 (stdin out of the org's
    20/s write budget), so every W5 under exec.rtt was ✗ on a 429 prod no longer sends."""
    if target != "lane":
        return None
    import urllib.request as ur

    def ver(url):
        try:
            with ur.urlopen(ur.Request(url, headers={"User-Agent": "giga-eval/1"}), timeout=10) as r:
                return (json.loads(r.read() or b"{}") or {}).get("sourceVersion")
        except Exception:  # noqa: BLE001 — unknown is not drift
            return None
    mine, prod = ver(ctx.t.api.rstrip("/") + "/"), ver("https://api.platinum.dev/")
    if mine and prod and mine != prod:
        return (f"the lane CP runs {mine}, prod runs {prod}: the lane is not at prod parity, so a ✗ here "
                f"may be one prod has already fixed (roll the lane to prod's ref)")
    return None


def host_health(ctx):
    """{host: {ch, zombie_ch, load1, cpus, blocked, uptime_s}} for every host of the target, and the
    reasons a run on them is suspect. A cloud-hypervisor stuck in exit_mm (the uffd release vs KVM
    async-PF hang) keeps a kvm kworker spinning one core — 1 of the lane's 8 per host — and parks
    D-state readers on the box: the 2026-10-18 nightly ran on both lane hosts in that state (.228
    since 10-16 23:58, .233 until its 10:50 reboot) and every lane grade it produced was suspect."""
    out, suspect = {}, []

    def one(ht):
        try:
            r = subprocess.run(["ssh", "-i", ht[1], "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", ht[0], "sh -s"],
                                  input=_HOST_HEALTH_SH, capture_output=True, text=True, timeout=60)
            kv = dict(x.split("=", 1) for x in (r.stdout.strip().splitlines() or [""])[-1].split() if "=" in x)
            return ht[0].split("@")[-1], {k: (float(v) if "." in v else int(v)) for k, v in kv.items() if v.replace(".", "", 1).isdigit()}
        except Exception as e:  # noqa: BLE001 — an unreachable host is itself a finding
            return ht[0].split("@")[-1], {"error": f"{type(e).__name__}: {str(e)[:80]}"}
    hts = lk.host_targets(ctx)
    if not hts:
        return out, suspect
    with cf.ThreadPoolExecutor(len(hts)) as ex:
        for h, v in ex.map(one, hts):
            out[h] = v
            if v.get("error"):
                suspect.append(f"host {h} unreachable for the health check ({v['error']})")
                continue
            if v.get("zombie_ch"):
                suspect.append(f"host {h} has {v['zombie_ch']} cloud-hypervisor stuck in exit_mm (zombie VM: a kvm kworker spins "
                               f"one of its {v.get('cpus', '?')} CPUs and process scans hang) — reboot it before trusting this run")
            elif v.get("cpus") and (v.get("load1") or 0) > 2 * v["cpus"]:
                suspect.append(f"host {h} load {v['load1']} on {v['cpus']} CPUs before the run started")
    return out, suspect


# ============================================================================= locks

def _reserved_slot_soon(minutes):
    now = dt.datetime.now(dt.timezone.utc)
    end = now + dt.timedelta(minutes=minutes)
    for d in range(2):
        day = (now + dt.timedelta(days=d)).date()
        slots = [dt.datetime(day.year, day.month, day.day, h, 15, tzinfo=dt.timezone.utc) for h in SUITE_HOURS]
        slots += [dt.datetime(day.year, day.month, day.day, h, m, tzinfo=dt.timezone.utc) for h, m in GIGA_SLOTS]
        for s in slots:
            if now <= s <= end:
                return s
    return None


def _release_gate_waiting():
    """A priority <= 0 rating waiting in the twin queue (release gates first)."""
    import glob
    for p in glob.glob("/var/lib/bench-suite/queue/*.json"):
        try:
            if int(json.load(open(p)).get("priority", 5)) <= 0:
                return os.path.basename(p)
        except (OSError, ValueError, TypeError):
            continue
    return None


def _twin_blocker(need_min):
    g = _release_gate_waiting()
    if g:
        return f"release gate queued ({g})"
    sl = _reserved_slot_soon(need_min)
    if sl:
        return f"reserved twin slot at {sl:%H:%M} UTC inside this run"
    return None


def acquire(rd, target, label, wait_s, need_min, stop):
    """Take the target's lock with twin-run / lane-run semantics (a BLOCKING flock, so a Load Lab
    run queues fairly with the plans that use flock -w; a non-blocking poll would always lose the
    wake-up race to them) within wait_s. Returns the open lock file (keep it open for the run) or
    None. On the twin, a queued release-gate rating or a reserved suite/giga slot inside the run
    keeps the run waiting, before and after the lock is taken."""
    _, lock, owner, _, _ = TARGETS[target]
    deadline = time.time() + wait_s
    last = None
    # lane-run's queue: background plans (more-*, storm-*, continuity-*, …) yield the lane to any
    # live waiter listed in /run/giga-lane.waiters. A Load Lab run never registered, so a plan
    # re-took the lane between its items while a run (the nightly battery included) waited out
    # its whole wait_s behind it.
    waiter = None
    if target == "lane":
        try:
            os.makedirs("/run/giga-lane.waiters", exist_ok=True)
            waiter = f"/run/giga-lane.waiters/{os.getpid()}"
            with open(waiter, "w") as w:
                w.write(f"loadlab-{rd.id}\n")
        except OSError:
            waiter = None

    def unwait():
        if waiter:
            try:
                os.remove(waiter)
            except OSError:
                pass

    def say(why):
        nonlocal last
        if why != last:
            rd.set(state="waiting", holder=why)
            rd.event("phase", state="waiting", holder=why)
            last = why

    try:
        return _acquire_loop(rd, target, lock, owner, wait_s, need_min, stop, deadline, say, lambda: last)
    finally:
        unwait()


def _acquire_loop(rd, target, lock, owner, wait_s, need_min, stop, deadline, say, last_why):
    while not stop.is_set() and time.time() < deadline:
        if target == "twin":
            why = _twin_blocker(need_min)
            if why:
                say(why)
                stop.wait(10)
                continue
        fh = open(lock, "a+")
        got = threading.Event()

        def take(fh=fh, got=got):
            try:
                fcntl.flock(fh, fcntl.LOCK_EX)
                got.set()
            except Exception:  # noqa: BLE001 — the file was closed under us: give up quietly
                pass
        threading.Thread(target=take, daemon=True).start()
        while not got.is_set() and not stop.is_set() and time.time() < deadline:
            if not got.wait(5):
                try:
                    say("held by " + (open(owner).read().strip() or "?"))
                except OSError:
                    say("held")
        if not got.is_set():
            break  # the flock thread may still be blocked: the runner exits next, which ends it
        if target == "twin":
            why = _twin_blocker(need_min)
            if why:  # a release gate arrived while we waited: hand the twin back and wait again
                fcntl.flock(fh, fcntl.LOCK_UN)
                fh.close()
                say(why)
                stop.wait(10)
                continue
        with open(owner, "w") as o:
            o.write(f"loadlab-{rd.id} pid={os.getpid()} since={time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())}\n")
        return fh
    if not stop.is_set():
        last = last_why()
        rd.set(state="failed", error=f"gave up waiting {wait_s}s for {target}: {last}")
        rd.event("error", message=f"gave up waiting for {target}: {last}")
    return None


def release(fh, target):
    if not fh:
        return
    try:
        os.remove(TARGETS[target][2])
    except OSError:
        pass
    try:
        fcntl.flock(fh, fcntl.LOCK_UN)
        fh.close()
    except Exception:  # noqa: BLE001
        pass


# ============================================================================= generators

class MixGen:
    """The L3 prod mix as an open loop in the aggressor orgs, for warmup + duration."""
    gid = "mix"

    def __init__(self, ctx, orgs, rate_x, seconds, target, rd):
        self.ctx, self.orgs, self.rate_x, self.seconds, self.target, self.rd = ctx, orgs, rate_x, seconds, target, rd
        self.thread, self.summary, self.error, self.pool = None, None, None, None
        self.correctness_failures, self.state_lost = [], []
        self.finished_at = None
        self.stop_error = None

    def start(self):
        import loadmix as lm
        small = self.target == "dev"
        self.pool = lm.Pool(self.ctx, self.orgs, seed=f"{self.ctx.run_id}-mix", watch_snaps=not small)
        rr, rl = lm.reserve_targets(self.rate_x, remote_fraction=self.pool.remote_fraction)
        running = 2 if small else (8 if self.target == "twin" else 16)
        if small:
            rr, rl = 0, 1
        self.pool.fill(running + rr + rl, parallel=4 if small else 8)
        self.pool.start_stopper(rl, rr)
        self.thread = threading.Thread(target=self._run, daemon=True)
        self.thread.start()

    def _run(self):
        import loadmix as lm
        try:
            s, rows, harn = lm.run_mix(self.ctx, self.pool, self.rate_x, self.seconds, seed=f"{self.ctx.run_id}-ll",
                                       max_inflight=64 if self.target == "dev" else 256)
            # Preserve the actual offered-window cohorts/denominators, not only headline rates.
            # These open-loop arrivals are not comparable to closed-loop C-generator intensity.
            self.summary = {**s, "ops": {op: {**values, "p50": (values.get("latency") or {}).get("p50"),
                                            "p99": (values.get("latency") or {}).get("p99")}
                                      for op, values in (s.get("ops") or {}).items()}}
            for row in rows:
                detail = str(row.get("error") or "")
                if not row.get("ok") and not row.get("harness") and not row.get("shed"):
                    self.correctness_failures.append((detail or f"{row.get('op')}: HTTP {row.get('code')}")[:300])
                if core.is_state_loss(row):
                    self.state_lost.append(detail[:300])
            lk.save_rows(rows + harn, self.rd.path("mix-rows.jsonl"))
        except core.Fail as exc:
            self.correctness_failures.append(str(exc)[:300])
            if isinstance(exc, core.StateLoss):
                self.state_lost.append(str(exc)[:300])
            self.error = f"Fail: {exc}"[:300]
        except Exception as e:  # noqa: BLE001
            self.error = f"{type(e).__name__}: {e}"[:300]
        finally:
            self.finished_at = time.time()

    def stop(self):
        if self.thread:
            self.thread.join(timeout=max(30, self.seconds + 120))
            if self.thread.is_alive():
                self.stop_error = "mix thread did not stop"
                self.error = self.error or self.stop_error
        if self.pool:
            try:
                self.pool.close()
            except Exception as e:  # noqa: BLE001
                self.stop_error = f"pool close: {e}"[:200]
                self.error = self.error or self.stop_error

    def shutdown_verified(self):
        if self.thread is None or self.thread.is_alive() or self.stop_error:
            return False
        if self.pool:
            with self.pool.lock:
                if any(self.pool.reserve.values()) or self.pool.boxes:
                    return False
            if self.pool._stopper and self.pool._stopper.is_alive():
                return False
        return True

    def stats(self):
        return {"summary": self.summary, "error": self.error, "rate_x": self.rate_x,
                "correctness_failures": self.correctness_failures, "state_lost": self.state_lost,
                "finished_at": self.finished_at, "stop_error": self.stop_error}


class AggGen:
    """One CONTINUITY.md column (C1–C20) as a generator."""

    def __init__(self, gid, ctx, orgs, level):
        self.gid, self.ctx, self.level = gid, ctx, level
        # Same tenant credentials, separate ownership: teardown may delete only this generator's boxes.
        self.orgs = [core.Ctx(c.t, c.run_id) for c in orgs]
        self.cm = lk.aggressor(gid, ctx, orgs=self.orgs, intensity=level, warmup_s=0)
        self.round_errors, self.correctness_failures = [], []
        run_round = self.cm.a.round

        def observed_round():
            try:
                return run_round()
            except core.Fail as exc:
                self.correctness_failures.append(str(exc)[:300])
                raise
            except Skip:
                raise
            except Exception as exc:  # noqa: BLE001 — loadkit otherwise counts these as ops errors
                self.round_errors.append(f"{type(exc).__name__}: {exc}"[:300])
                raise

        self.cm.a.round = observed_round
        setup = self.cm.a.setup

        def observed_setup():
            try:
                return setup()
            except core.Fail as exc:
                self.correctness_failures.append(str(exc)[:300])
                raise

        self.cm.a.setup = observed_setup

    def start(self):
        self.cm.__enter__()

    def stop(self):
        self.cm.__exit__(None, None, None)

    @property
    def skipped(self):
        return self.cm.skipped

    def stats(self):
        stats = self.cm.summary()
        stats["platform_errors"] = max(0, stats.get("errors", 0) - len(self.round_errors) - len(self.correctness_failures))
        return {**stats, "round_errors": self.round_errors,
                "correctness_failures": self.correctness_failures}

    def shutdown_verified(self):
        return not self.cm.summary().get("still_running_after_join", True)


class ScenarioGen:
    """A load.* check run as a generator, repeated while the run lasts."""

    def __init__(self, gid, ctx, stop_ev):
        self.gid, self.ctx, self.stop_ev = gid, ctx, stop_ev
        self.cid = gid.split(":", 1)[1]
        self.results, self.thread = [], None

    def start(self):
        self.thread = threading.Thread(target=self._run, daemon=True)
        self.thread.start()

    def _run(self):
        chk = core.REGISTRY[self.cid]
        while not self.stop_ev.is_set():
            try:
                r = core.run_check(chk, self.ctx.t, self.ctx.run_id)
            except Exception as exc:  # noqa: BLE001 — retain thread failure as missing load evidence
                self.results.append({"status": "error", "detail": f"{type(exc).__name__}: {exc}"[:300], "wall_ms": 0})
                break
            self.results.append({"status": r["status"], "detail": r["detail"][:300], "wall_ms": r["wall_ms"]})
            if r["status"] != "pass":
                break

    def stop(self):
        if self.thread:
            self.thread.join(timeout=900)
            if self.thread.is_alive():
                self.results.append({"status": "error", "detail": "scenario thread did not stop", "wall_ms": 0})

    @property
    def skipped(self):
        return self.results[0]["detail"] if self.results and self.results[0]["status"] == "skip" else None

    def stats(self):
        return {"runs": self.results}

    def shutdown_verified(self):
        return self.thread is not None and not self.thread.is_alive()


# ============================================================================= victims (live)

def victim_live(row, v, now):
    """One second's status of a continuous victim."""
    try:
        with v.lock:
            if row == "W5":
                got = sorted(v.got.values())
                last = got[-1] if got else None
                lost = [n for n, t in v.sent.items() if n not in v.got and t < now - 3.0]
                return {"ok": bool(last) and (now - last) * 1000 < 1000 and not lost[-3:],
                        "gap_ms": round((now - last) * 1000) if last else None}
            if row == "W7":
                last = v.lines[-1][0] if v.lines else None
                bad = [e for e in v.order_err if e[0] >= now - 10]
                return {"ok": bool(last) and (now - last) * 1000 < 1000 and not bad,
                        "gap_ms": round((now - last) * 1000) if last else None}
            if row == "W6":
                recent = [r for r in v.http if r[1] >= now - 10]
                oks = [r[4] for r in recent if r[2]]
                last_ok = max((r[1] for r in v.http if r[2]), default=None)
                ttfb = sorted(oks)[min(len(oks) - 1, int(0.99 * (len(oks) - 1) + 0.5))] if oks else None
                ws_ok = all(any(x[1] for x in lst[-3:]) for lst in v.ws.values()) if v.ws else None
                return {"ok": bool(last_ok) and (now - last_ok) * 1000 < 2000 and ws_ok is not False,
                        "ttfb_p99_ms": round(ttfb) if ttfb is not None else None,
                        "gap_ms": round((now - last_ok) * 1000) if last_ok else None, "ws_ok": ws_ok}
    except Exception as e:  # noqa: BLE001
        return {"ok": None, "error": str(e)[:80]}
    return {"ok": None}


# ============================================================================= baseline

def _baseline_path(target):
    return os.path.join(ROOT, "baselines", f"{target}.json")


def instrument_fingerprint():
    """Hash the exact runner/oracle modules, including the evidence instrument."""
    instrument = hashlib.sha256()
    directory = os.path.dirname(os.path.abspath(__file__))
    try:
        with os.scandir(directory) as entries:
            modules = sorted(e.name for e in entries if e.is_file() and (
                e.name == "benchmark_catalog.json" or (e.name.endswith(".py") and not e.name.startswith("test_"))))
        if not modules:
            return None
        for name in sorted([*modules, "deploy/loadlab_nightly.py"]):
            instrument.update(name.encode() + b"\0")
            with open(os.path.join(directory, name), "rb") as source:
                instrument.update(source.read())
    except OSError:
        return None
    return instrument.hexdigest()


def baseline_identity(ctx, product=None):
    """Reuse C0 only for a complete observed CP/host runtime and effective fixture/config."""
    product = product if product is not None else product_observer.observe(ctx)
    runtime = product_observer.signature(product)
    build = product.get("control_plane_version") if isinstance(product, dict) else None
    ctx._loadlab_product_identity = build
    if runtime is None:
        return None
    try:
        import urllib.parse
        code, templates, _ = ctx.req("GET", "/v1/templates?name=" + urllib.parse.quote(ctx.t.template, safe=""),
                                     timeout=10, retry_429=False, retry_503=False)
        if code != 200 or not isinstance(templates, list) or not templates:
            return None
        fixtures = [t for t in templates if t.get("state") == "ready"]
        if not fixtures:
            return None
    except Exception:  # noqa: BLE001 — uncertain fixture identity forbids cache reuse
        return None
    instrument = instrument_fingerprint()
    if instrument is None:
        return None
    config = {"api": ctx.t.api, "template": ctx.t.template, "shape": ctx.t.shape,
              "meta": ctx.t.meta, "build": build, "runtime_identity": runtime, "fixtures": fixtures,
              "instrument": instrument}
    return hashlib.sha256(json.dumps(config, sort_keys=True, default=str).encode()).hexdigest()


def load_baseline(target, rows, identity=None, required_reps=3):
    if identity is None:
        return {}
    b = _jread(_baseline_path(target), {}) or {}
    now = time.time()
    return {r: b[r]["base"] for r in rows if isinstance(b.get(r), dict)
            and b[r].get("identity") == identity
            and 0 <= now - b[r].get("ts", 0) <= BASELINE_TTL_S
            and isinstance(b[r].get("base"), dict)
            and b[r]["base"].get("_reps", 0) >= max(3, required_reps)}


def save_baseline(target, base, identity=None):
    if identity is None:
        return
    p = _baseline_path(target)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    cur = _jread(p, {}) or {}
    for r, v in base.items():
        if v:
            cur[r] = {"ts": time.time(), "identity": identity, "base": v}
    _jwrite(p, cur)


def _inside_running_window(observation, window):
    timing = observation.get("t")
    return (isinstance(window, (list, tuple)) and len(window) == 2
            and all(lm_metrics.number(value) for value in window) and window[0] < window[1]
            and isinstance(timing, (list, tuple)) and len(timing) == 2
            and all(lm_metrics.number(value) for value in timing)
            and window[0] <= timing[0] <= timing[1] <= window[1]
            and ("actual_completed_at" not in observation
                 or (lm_metrics.number(observation["actual_completed_at"])
                     and timing[0] <= observation["actual_completed_at"] <= window[1]
                     and math.isclose(timing[1], observation["actual_completed_at"], rel_tol=0, abs_tol=.01))))


def _qualified_check_success(check, window):
    return any(observation.get("status") == "pass" and _inside_running_window(observation, window)
               for observation in check.get("observations") or [])


def _qualified_workflow_timing(observation, row, window):
    import checks_continuity as cc
    if cc.ROWS[row][0] == "window":
        return lm_metrics.dormant_window_encloses(observation, window)
    return _inside_running_window(observation, window)


def _qualified_workflow_count(summary, row):
    observations = ((((summary.get("evidence") or {}).get("workflows") or {}).get(row) or {}).get("repetitions") or [])
    return sum(observation.get("status") == "pass" and observation.get("grade") in ("✓", "~")
               and _qualified_workflow_timing(observation, row, summary.get("running_window"))
               for observation in observations)


def apply_verdict(summary, spec, state, error=None):
    """Recompute validity without letting missing evidence erase a demonstrated failure."""
    reasons = [r for r in summary.get("verdict_reasons") or [] if r.get("outcome") == "FAIL"]

    def add(outcome, code, scope, detail):
        reason = {"outcome": outcome, "code": code, "scope": scope, "detail": str(detail)}
        if reason not in reasons:
            reasons.append(reason)

    if state != "done":
        add("INVALID", "incomplete_run", "run", error or f"run is {state}")
    if summary.get("partial"):
        add("INVALID", "partial_summary", "run", "runner did not finish an evidence summary")
    if summary.get("stopped_by") or summary.get("brake"):
        add("INVALID", "stopped_run", "run", summary.get("stopped_by") or summary.get("brake"))
    if summary.get("running_s", 0) + 0.5 < spec.get("duration_s", 0):
        add("INVALID", "short_window", "run", "requested running window was not completed")
    if summary.get("worker_errors"):
        add("INVALID", "worker_incomplete", "run", summary["worker_errors"])
    if summary.get("suspect"):
        add("INVALID", "environment_confounded", "environment", "; ".join(summary["suspect"]))
    required = max(3, spec.get("reps", 3))
    for row in spec.get("workflows", []):
        stress_required = max(3, lm_metrics.workflow_repetitions(spec, row))
        grade = (summary.get("grades") or {}).get(row)
        if grade == "✗":
            add("FAIL", "workflow_failure", row, "; ".join((summary.get("why") or {}).get(row) or ["correctness/interruption failure"]))
        elif grade not in ("✓", "~"):
            add("INVALID", "workflow_unproven", row, "; ".join((summary.get("why") or {}).get(row) or ["no proven workflow grade"]))
        if len((summary.get("rep_grades") or {}).get(row) or []) < stress_required:
            add("INVALID", "missing_repetitions", row, f"need {stress_required} completed repetitions")
        if _qualified_workflow_count(summary, row) < stress_required:
            add("INVALID", "workflow_timing_unproven", row,
                f"need {stress_required} passing graded repetitions with qualified workflow timing")
        baseline = (summary.get("baselines") or {}).get(row) or {}
        if baseline.get("_reps", 0) < required:
            add("INVALID", "missing_baseline", row, "no healthy same-identity C0 with enough repetitions")
    for cid in spec.get("checks", []):
        check = summary.setdefault("checks", {}).setdefault(cid, {"pass": 0, "fail": 0, "skip": 0, "error": 0})
        if check.get("fail", 0):
            add("FAIL", "check_failure", cid, check.get("last_fail") or f"{check['fail']} failed check(s)")
        if not _qualified_check_success(check, summary.get("running_window")):
            add("INVALID", "check_unproven", cid, "requested check has no passing observation inside the running window")
        if check.get("error", 0):
            add("INVALID", "check_error", cid, check.get("last_error") or "check runner failed")
    gens = summary.setdefault("load", {}).setdefault("generators", {})
    traffic = [entry["gen"] for entry in spec.get("load", [])
               if entry["gen"] == "mix" or (entry["gen"].startswith("C") and entry["gen"] not in FAULTS)]
    if traffic and not summary["load"].get("measured_requests", 0):
        add("INVALID", "missing_request_measurements", "load",
            "traffic was requested but no completed API requests were independently captured in the running window")
    for entry in spec.get("load", []):
        gid = entry["gen"]
        gen = gens.setdefault(gid, {"status": "not_started"})
        if not gen or gen.get("status") != "started":
            add("INVALID", "generator_not_started", gid, gen.get("error") or gen.get("status") or "no generator evidence")
        for key in ("skipped", "error", "stop_error", "teardown_error", "still_running_after_join", "round_errors", "generator_invalid", "setup_short"):
            if gen.get(key):
                add("INVALID", "generator_incomplete", gid, f"{key}: {gen[key]}")
        if gen.get("correctness_failures") or gen.get("state_lost"):
            add("FAIL", "generator_correctness", gid, gen.get("correctness_failures") or gen["state_lost"])
        if gen.get("platform_errors", 0):
            add("FAIL", "generator_product_errors", gid, gen.get("error_kinds") or gen["platform_errors"])
        if gid.startswith("C") and not gen.get("rounds", 0):
            add("INVALID", "generator_no_rounds", gid, "no completed generator round")
        if gid.startswith("C") and gid not in FAULTS and not gen.get("ops", 0):
            add("INVALID", "generator_no_operations", gid, "generator produced no load operations")
        if gid == "mix" and not gen.get("summary"):
            add("INVALID", "generator_no_results", gid, "mix produced no summary")
        if gid == "mix" and not sum(v.get("n", 0) for v in ((gen.get("summary") or {}).get("ops") or {}).values()):
            add("INVALID", "generator_no_operations", gid, "mix produced no measured platform operations")
        if gid == "mix" and (gen.get("summary") or {}).get("harness_share", 0) > 0.01:
            add("INVALID", "generator_harness_saturation", gid, "load driver dropped more than 1% of arrivals")
        if gid == "mix" and gen.get("finished_at") is not None:
            run_end = (summary.get("running_window") or [None, None])[1]
            if run_end is not None and gen["finished_at"] + 1 < run_end:
                add("INVALID", "generator_ended_early", gid, "mix finished before the requested load window ended")
        if gid.startswith("scenario:"):
            runs = gen.get("runs") or []
            if any(r.get("status") == "fail" for r in runs):
                add("FAIL", "scenario_failure", gid, "scenario correctness/load contract failed")
            if not runs or any(r.get("status") != "pass" for r in runs):
                add("INVALID", "scenario_incomplete", gid, "scenario has missing, skipped or failed rounds")
    if spec.get("recovery_s", 0):
        recovery = summary.get("recovery") or {}
        window = recovery.get("window") or [None, None]
        if (recovery.get("availability") != "observed" or not recovery.get("shutdown_verified")
                or recovery.get("requested_s") != spec["recovery_s"] or len(window) != 2
                or not all(lm_metrics.number(value) for value in window)
                or window[1] - window[0] < spec["recovery_s"]):
            add("INVALID", "recovery_unproven", "recovery", "requested post-shutdown recovery evidence is incomplete")
        for row in spec.get("workflows", []):
            grade = (recovery.get("grades") or {}).get(row)
            if grade == "✗":
                add("FAIL", "recovery_workflow_failure", row, "recovery workflow failed")
            elif grade not in ("✓", "~") or len((recovery.get("rep_grades") or {}).get(row) or []) < required:
                add("INVALID", "recovery_workflow_unproven", row, "requested recovery repetitions are not proven")
        for cid in spec.get("checks", []):
            check = (recovery.get("checks") or {}).get(cid) or {}
            observations = check.get("observations") or []
            if (any(o.get("status") == "fail" and
                    (o.get("failure_category") != core.StateProbeIncomplete.category or core.is_state_loss(o))
                    for o in observations)
                    or check.get("fail", 0) > sum(o.get("status") == "fail" for o in observations)):
                add("FAIL", "recovery_check_failure", cid, check.get("last_fail") or "recovery check failed")
            if not check.get("pass") or not check.get("observations") or check.get("skip") or check.get("error"):
                add("INVALID", "recovery_check_unproven", cid, "requested recovery check is not proven")
        if recovery.get("verdict") not in ("PASS", "FAIL", "INVALID"):
            add("INVALID", "recovery_unproven", "recovery", "requested recovery observations are unavailable")
        for reason in recovery.get("verdict_reasons") or []:
            add(reason["outcome"], reason["code"], reason["scope"], reason["detail"])
        if recovery.get("verdict") == "INVALID" and not recovery.get("verdict_reasons"):
            add("INVALID", "recovery_unproven", "recovery", "requested recovery observations are incomplete")
        if recovery.get("verdict") == "FAIL":
            add("FAIL", "recovery_failure", "recovery", "a recovery correctness/interruption observation failed")
    if summary.get("state_loss", 0):
        add("FAIL", "state_loss", "run", summary.get("state_loss_detail") or summary["state_loss"])
    cleanup = summary.get("after_exit") or summary.get("cleanup") or {}
    leaked = summary.get("leaked")
    if (isinstance(leaked, (int, float)) and leaked > 0) or (isinstance(leaked, str) and leaked):
        add("FAIL", "cleanup_leak", "cleanup", leaked)
    for sweep in (summary.get("cleanup") or {}, summary.get("after_exit") or {}):
        if sweep.get("leaked", 0):
            add("FAIL", "cleanup_leak", "cleanup", sweep["leaked"])
    if cleanup.get("leaked") != 0 or cleanup.get("error") or cleanup.get("unverified"):
        add("INVALID", "cleanup_unverified", "cleanup", cleanup.get("error") or cleanup.get("unverified") or "no clean sweep proof")
    if "benchmark_profile" in spec or spec.get("expected_runtime_identity") is not None:
        source = ((summary.get("evidence") or {}).get("source") or {})
        window = summary.get("running_window") or [None, None]
        if "benchmark_profile" in spec:
            dynamic = summary.get("dynamic_cases") or {}
            if dynamic.get("observed_failures", 0):
                add("FAIL", "dynamic_case_failure", "benchmark", "an observed dynamic oracle/platform contract failed")
            owned_cleanup = dynamic.get("cleanup") or {}
            if owned_cleanup.get("remaining_sandboxes", 0) or owned_cleanup.get("remaining_snapshots", 0):
                add("FAIL", "dynamic_cleanup_residue", "benchmark", "owned dynamic resources remain after final cleanup")
            if dynamic.get("complete") is not True:
                add("INVALID", "dynamic_bank_unproven", "benchmark", "every pinned case must pass once inside the actual load window with verified ownership and final cleanup")
            load_proof = summary.get("load_evidence") or {}
            if load_proof.get("verified") is not True:
                add("INVALID", "independent_load_unproven", "benchmark", load_proof.get("reasons") or "no generator-specific in-window work proof")
            import benchmark_plan
            import loadlab_decision
            recorded_instrument = source.get("instrument_sha256")
            instrument_proven = isinstance(recorded_instrument, str) and re.fullmatch(r"(?:sha256:)?[0-9a-f]{64}", recorded_instrument)
            if not instrument_proven or not lm_metrics.qualified_journeys(
                    spec, summary.get("evidence") or {}, window,
                    benchmark_plan.journey_definition(instrument=recorded_instrument), loadlab_decision.JOURNEY_SCOPE):
                add("INVALID", "journey_evidence_unproven", "benchmark", "every required homogeneous journey needs its recorded producer identity, unique passing retry-inclusive verified timing fully inside the load window")
        measured_end = window[1]
        recovery_window = (summary.get("recovery") or {}).get("window")
        if isinstance(recovery_window, (list, tuple)) and len(recovery_window) == 2 and lm_metrics.number(recovery_window[1]):
            measured_end = max(measured_end, recovery_window[1]) if lm_metrics.number(measured_end) else recovery_window[1]
        observed_runtime, identity_problem = product_observer.bound_signature(source, window[0], measured_end)
        if identity_problem:
            add("INVALID", identity_problem, "benchmark", "complete runtime observations must enclose all measurement")
        if not identity_problem and observed_runtime != spec.get("expected_runtime_identity"):
            add("INVALID", "runtime_pin_mismatch", "benchmark", "actual configured runtime does not match the pre-execution context pin")
    summary["verdict"] = ("FAIL" if any(r["outcome"] == "FAIL" for r in reasons)
                          else "INVALID" if reasons else "PASS")
    summary["verdict_reasons"] = reasons
    return summary


# ============================================================================= the run

class Run:
    def __init__(self, spec, rid):
        import dynamic_cases
        self.spec, self.id = spec, rid
        self.rd = RunDir(rid)
        self.stop = threading.Event()
        self.case_mutation_admission = dynamic_cases.MutationAdmission(8)
        self.load_stop = threading.Event()   # set when the load phase ends (scenario generators stop)
        self.stopped_by = None
        self.tap = Tap()
        self.tap.on_slow = lambda **kv: self.rd.event("slow_request", **kv)
        self.host_access = None     # None until telemetry starts; False: the target has no host SSH
        self.gens = []
        self.generator_results = {e["gen"]: {"status": "not_started"} for e in spec["load"]}
        self.worker_errors = []
        self.victims = {}           # continuous row -> object
        self.ep_reps = {}           # row -> [rep dicts]
        self.checks = {}            # id -> {"pass", "fail", "last_fail"}
        self.live_ep = {}           # row -> {"ok", "running", "last"}
        self.t_run0 = self.t_run1 = None
        self.state_loss = []
        self._shed_streak = 0
        self._fault_seen = {}
        self._err_seen = {}
        self.host_health, self.suspect = {}, []   # host_health() at setup; suspect: why grades may not be the platform's
        self.idle = None            # W16's IdleBoxes, torn down on every exit path
        self.cleanup = None         # reap_run()'s result once the run's orgs were swept
        self._born_lock = threading.Lock()
        self.base, self.cont_reps = {}, {}
        self.baseline_identity = None
        self._gen_lock = threading.Lock()
        self._generators_stopped = False
        self.product_identity = None
        self.product_start = self.product_end = None
        self.recovery = None
        self._recovery_lock = threading.Lock()
        self._stress_workers = []
        self._startup_workers = []
        self.run_clock0 = None
        self.dynamic_cases = None
        self.dynamic_progress = None
        self.journey_definition = None
        if spec.get("benchmark_profile"):
            import benchmark_plan
            self.journey_definition = benchmark_plan.journey_definition()

    # ---- every box the run was handed back (core.BORN_HOOK)
    def _born(self, c, sid):
        if c.run_id != self.id:
            return
        with self._born_lock, open(self.rd.path("born.jsonl"), "a") as fh:
            fh.write(json.dumps({"t": round(time.time(), 3), "sid": sid, "org": c.t.name}) + "\n")

    def _cleanup(self):
        """Sweep every org the run could reach, once. Runs while the lane lock is still held, so
        the next run starts on a clean target."""
        if self.cleanup is None:
            self.rd.event("phase", state=self.rd.status.get("state"), phase="cleanup")
            try:
                self.cleanup = reap_run(self.rd.dir, by="runner", rd=self.rd)
            except Exception as e:  # noqa: BLE001 — the API's recovery reaps it again after exit
                self.cleanup = {"leaked": None, "error": f"{type(e).__name__}: {str(e)[:200]}"}
                self.rd.event("error", message=f"cleanup: {self.cleanup['error']}")
            c = self.cleanup
            if c.get("swept"):
                self.rd.event("note", message=f"cleanup deleted {c['swept']} box(es) the generators and workflows left",
                              cleanup={k: c.get(k) for k in ("swept", "orgs")})
            if c.get("leaked") or c.get("unverified"):
                self.rd.event("error", message=f"leak: {c.get('leaked')} box(es) still listed after the sweep "
                                               f"({', '.join(c.get('left') or [])[:300]}); unverified orgs: {c.get('unverified')}")
        return self.cleanup

    # ---- signals
    def on_signal(self, signum, _frame):
        if not self.stop.is_set():
            self.stopped_by = signal.Signals(signum).name
            self.rd.event("phase", state="stopping", why=f"{self.stopped_by} received")
        self.stop.set()

    # ---- series
    def _series_loop(self, tm):
        last_t = int(time.time())
        while not self._done.is_set():
            now = time.time()
            t = int(now)
            if t == last_t:
                time.sleep(0.2)
                continue
            last_t = t
            try:
                self.rd.point(self._point(t, tm))
                self._watch(t)
            except Exception as e:  # noqa: BLE001 — a bad point must never stop the run
                self.rd.event("error", message=f"series: {type(e).__name__}: {e}"[:200])

    def _generator_progress(self):
        # Scalar reads only: no requests, histogram summaries or binary hashes on ticks.
        with self.tap.lock:
            counts = {gid: dict(values) for gid, values in self.tap.generator_counts.items()}
        result = {}
        for gen in self.gens:
            if isinstance(gen, AggGen):
                raw = gen.cm.stats
                counters = {key: raw.get(key, 0) for key in ("ops", "rounds")}
                primary = "verified_file_roundtrips" if gen.gid == "C11" else "ops"
                if primary not in counters:
                    counters[primary] = raw.get(primary, 0)
                thread = gen.cm.thread
            elif isinstance(gen, MixGen):
                counters, primary, thread = counts.get(gen.gid, {}), "response_2xx", gen.thread
            else:
                counters, primary, thread = {"completed": len(gen.results)}, "completed", gen.thread
            result[gen.gid] = {"active": thread is not None and thread.is_alive(),
                               "primary_counter": primary, "counters": counters}
        return {"observed_at": time.time(), "generators": result}

    def _point(self, t, tm):
        recent_requests = self.tap.window(t - 10, t)
        cut = t - 1
        win = [e for e in recent_requests if e[1] == "load"]
        ev = [e for e in win if e[0] >= cut]
        by_op, shed, err = {}, {}, 0
        for _, _, op, code, _ in ev:
            by_op[op] = by_op.get(op, 0) + 1
            if _shed(code):
                shed[str(code)] = shed.get(str(code), 0) + 1
            elif _err(code):
                err += 1
        lat = {}
        for _, _, op, code, ms in win:
            if 200 <= code < 300:
                lat.setdefault(op, []).append(ms)
        distributions = {op: lk.dist(v) for op, v in lat.items() if v}
        p50 = {op: d["p50"] for op, d in distributions.items()}
        p99 = {op: d["p99"] for op, d in distributions.items()}
        allreq = sum(1 for e in recent_requests if e[0] >= cut)
        host = {}
        cp = {}
        if tm is not None:
            with tm._lock:
                recent = [s for s in tm.samples[-400:] if s["t"] >= t - 4]
            for s in recent:
                if s["src"] == "host":
                    h = s.get("h") or "host"
                    tot = s.get("mem_total_mb") or 0
                    host[h] = {"cpu": _f(s.get("cpu_pct"), 100), "mem_used": round(1 - (s.get("mem_avail_mb") or 0) / tot, 3) if tot else None,
                               "iowait": _f(s.get("iowait_pct"), 100), "disk_busy": _f(s.get("disk_busy_pct"), 100),
                               "net_rx_mbs": s.get("net_rx_mbs"), "net_tx_mbs": s.get("net_tx_mbs"), "vms": s.get("vms_n")}
                elif s["src"] == "cp":
                    for key in ("health_ms", "rss_mb", "db_conns", "cpu_pct", "hb_age_s"):
                        if s.get(key) is not None:
                            cp[key] = s[key]
        cp["req_s"] = allreq
        victims = {}
        now = time.time()
        for row, v in self.victims.items():
            victims[row] = victim_live(row, v, now)
        for row, st in self.live_ep.items():
            victims[row] = dict(st)
        return {"t": t, "phase": self.rd.status.get("state"),
                "load": {"ops_s": len(ev), "by_op": by_op, "p50_ms": p50, "p99_ms": p99, "shed_s": shed, "err_s": err},
                "host": host, "host_access": self.host_access, "cp": cp, "victims": victims,
                "generator_progress": self._generator_progress()}

    def _watch(self, t):
        """Discrete events from the stream: shed bursts, aggressor errors, faults."""
        ev = self.tap.window(t - 1, t, "load")
        sheds = sum(1 for e in ev if _shed(e[3]))
        if sheds >= 5:
            self._shed_streak += 1
            if self._shed_streak == 3:
                self.rd.event("shed_burst", sheds_s=sheds, codes=sorted({e[3] for e in ev if _shed(e[3])}))
        else:
            self._shed_streak = 0
        if t % 10 == 0:
            for g in self.gens:
                if isinstance(g, AggGen):
                    st = g.cm.stats
                    for f in (st.get("faults") or [])[self._fault_seen.get(g.gid, 0):]:
                        self.rd.event("fault", gen=g.gid, **{k: v for k, v in f.items() if v is not None})
                    self._fault_seen[g.gid] = len(st.get("faults") or [])
                    ek = st.get("error_kinds") or {}
                    old = self._err_seen.get(g.gid, {})
                    new = {k: v - old.get(k, 0) for k, v in ek.items() if v > old.get(k, 0)}
                    if new:
                        self.rd.event("generator", gen=g.gid, errors=new)
                    self._err_seen[g.gid] = dict(ek)
                    for s in (st.get("state_lost") or [])[len([x for x in self.state_loss if x.startswith(g.gid)]):]:
                        self.state_loss.append(f"{g.gid}: {s}")
                        self.rd.event("state_loss", gen=g.gid, detail=s)
            self.tap.trim(t - 30)

    def _start_generator(self, entry, ctx, orgs, seconds, target):
        gid = entry["gen"]
        record = self.generator_results[gid]
        record["status"] = "starting"
        gen = None
        try:
            if gid == "mix":
                gen = MixGen(ctx, orgs, entry["rate_x"], seconds, target, self.rd)
            elif gid.startswith("scenario:"):
                gen = ScenarioGen(gid, core.Ctx(ctx.t, self.id), self.load_stop)
            else:
                gen = AggGen(gid, ctx, orgs, entry["level"])
                for client in gen.orgs:
                    self.tap.wrap(client, "load", gid)
            gen.start()
            record["ready_at"] = time.time()
            with self._gen_lock:
                self.gens.append(gen)
            skipped = getattr(gen, "skipped", None)
            record["status"] = "skipped" if skipped else "started"
            if skipped:
                record["skipped"] = skipped
            self.rd.event("generator", gen=gid, status=record["status"],
                          **({"why": skipped} if skipped else {}))
        except Exception as exc:  # noqa: BLE001 — retain every requested generator
            record.update(status="startup_failed", error=f"{type(exc).__name__}: {exc}"[:300])
            if isinstance(exc, core.Fail):
                record["correctness_failures"] = [str(exc)[:300]]
            self.rd.event("generator", gen=gid, status="failed", why=record["error"])
            if gen is not None:
                try:
                    gen.stop()
                except Exception as stop_exc:  # noqa: BLE001
                    record["stop_error"] = str(stop_exc)[:200]

    def _stop_generators(self):
        self.load_stop.set()
        if not self._generators_stopped:
            self._generators_stopped = True
            for gen in self.gens:
                record = self.generator_results[gen.gid]
                try:
                    gen.stop()
                except Exception as exc:  # noqa: BLE001
                    record["stop_error"] = str(exc)[:200]
                try:
                    record.update(gen.stats())
                    record["shutdown_verified"] = not any(record.get(key) for key in
                        ("stop_error", "teardown_error", "still_running_after_join")) and gen.shutdown_verified()
                except Exception as exc:  # noqa: BLE001
                    record["error"] = f"stats: {exc}"[:200]
        return self.generator_results

    # ---- phases
    def run(self):
        spec, rd = self.spec, self.rd
        signal.signal(signal.SIGINT, self.on_signal)
        signal.signal(signal.SIGTERM, self.on_signal)
        self._done = threading.Event()
        target = spec["target"]
        tname = TARGETS[target][0]
        if spec.get("template"):
            os.environ["GIGA_CONT_TEMPLATE"] = spec["template"]   # continuity_ctx reads it first
        if spec.get("dangerous"):
            os.environ["GIGA_CONTINUITY_DANGEROUS"] = "1"
        os.environ.setdefault("GIGA_LOAD", "1")
        if target != "twin":
            # loadkit.host_target falls back to TWIN_HOST/TWIN_KEY (from /etc/bench-suite.env): on the
            # lane or Dev that would sample — and inject faults on — the twin's host instead.
            os.environ.pop("TWIN_HOST", None)
            os.environ.pop("TWIN_KEY", None)
        rd.set(state="waiting", target=target, started=None, pid=os.getpid())
        need_min = int((spec["duration_s"] + spec["warmup_s"] + spec.get("recovery_s", 0) + MAX_BASELINE_S + 600) / 60)
        lockfh = acquire(rd, target, spec.get("label"), spec["wait_s"], need_min, self.stop)
        if not lockfh:
            if self.stop.is_set():
                rd.set(state="stopped", ended=time.time(), error="stopped while waiting")
            summary = apply_verdict({"partial": True, "load": {"generators": self.generator_results},
                                     "cleanup": {"leaked": 0, "note": "never started"}},
                                    spec, rd.status.get("state"), rd.status.get("error"))
            rd.write("summary.json", summary)
            rd.set(summary=_short(summary))
            rd.close()
            return 1
        tm = None
        agg_orgs, ctx = [], None
        try:
            # Before the first create: the orgs this run can reach (key FILES, never keys) and a
            # record of every box it is handed back. reap_run() — here or in the API's recovery
            # after a SIGKILL — sweeps exactly these.
            cfg = _target_cfg(target)
            rd.set(api=cfg.get("api"), org_keys=[{"org": lbl, "key_file": kf} for lbl, kf in lk.key_files(cfg, tname)])
            core.BORN_HOOK = self._born
            _load_all()
            import checks_continuity as cc
            base_t = core.Target.load(tname)
            ctx = cc.continuity_ctx(core.Ctx(base_t, self.id))
            if spec.get("benchmark_profile") or spec.get("expected_runtime_identity") is not None:
                self.product_start = product_observer.observe(ctx)
                if product_observer.signature(self.product_start) != spec.get("expected_runtime_identity"):
                    self.suspect.append("configured runtime does not match the context pinned before submission")
                    raise SpecError("runtime pin mismatch before fixture or generator setup")
            agg_orgs = lk.aggressor_orgs(ctx) or [core.Ctx(ctx.t, self.id)]
            for c in agg_orgs:
                self.tap.wrap(c, "load", "mix")
            rd.set(state="warmup", phase="setup", started=time.time(), holder=None)
            rd.event("phase", state="warmup", phase="setup", target=target, aggressor_orgs=len(agg_orgs))
            hosts = [h.split("@")[-1] for h, _ in lk.host_targets(ctx)]
            has_host = bool(hosts)
            # Host telemetry comes from the target's own meta only (targets.json): Dev has no host SSH
            # from the bench CP, so its points carry host={} and host_access=false — never another box's.
            self.host_access = has_host
            rd.set(host_access=has_host, hosts=hosts,
                   host_note=None if has_host else f"no host access: {target} has no host SSH from the bench CP")
            # A proven explicit context is its reference, not moving Production.
            drift = None if spec.get("expected_runtime_identity") is not None else version_drift(ctx, target)
            if has_host:
                self.host_health, self.suspect = host_health(ctx)
            if drift:
                self.suspect.append(drift)
            if has_host or drift:
                rd.set(host_health=self.host_health, suspect=self.suspect)
                rd.event("note", host_health=self.host_health, suspect=self.suspect)
            tm = lk.Telemetry(ctx, rd.path("telemetry.jsonl"),
                              limits={"mem_avail_min_mb": 2048, "data_disk_max_pct": 95} if has_host else None,
                              on_trip=lambda why: (rd.event("brake", why=why), self.stop.set()))
            tm.__enter__()
            ser = threading.Thread(target=self._series_loop, args=(tm,), daemon=True)
            ser.start()
            rows = spec["workflows"]
            cont_rows = [r for r in rows if cc.ROWS[r][0] == "continuous"]
            ep_rows = [r for r in rows if cc.ROWS[r][0] in ("episodic", "custom")]
            win_rows = [r for r in rows if cc.ROWS[r][0] == "window"]
            # continuous victims first: they sample through baseline and load alike
            for r in cont_rows:
                v = cc.CONTINUOUS[r](ctx)
                try:
                    v.setup()
                    self.tap.wrap(v.c, "victim")
                    self.victims[r] = v
                    rd.event("workflow", row=r, status="up")
                except Exception as e:  # noqa: BLE001
                    self.ep_reps[r] = [{"status": "skip" if isinstance(e, Skip) else "fail" if isinstance(e, core.Fail) else "error",
                                        "detail": f"setup: {type(e).__name__}: {str(e)[:200]}"}]
                    rd.event("workflow", row=r, status="setup_failed", detail=str(e)[:200])
                    v.teardown()
            idle = None
            if win_rows:
                idle = self.idle = cc.IdleBoxes(ctx, spec["reps"])
                try:
                    idle.setup()
                except Exception as e:  # noqa: BLE001
                    self.ep_reps["W16"] = [{"status": "fail" if isinstance(e, core.Fail) else "error", "detail": f"setup: {str(e)[:200]}"}]
                    idle.teardown()
                    idle = self.idle = None
            # C0 is reusable only for the same effective fixture/config and deployed build.
            if self.product_start is None:
                self.product_start = product_observer.observe(ctx)
            identity = baseline_identity(ctx, self.product_start)
            self.product_identity = getattr(ctx, "_loadlab_product_identity", None)
            self.baseline_identity = identity
            required = max(3, spec["reps"])
            base = self.base = load_baseline(target, rows, identity, required_reps=required)
            missing = [r for r in rows if r not in base]
            if missing and not self.stop.is_set():
                rd.set(state="warmup", phase="baseline")
                rd.event("phase", state="warmup", phase="baseline", rows=missing)
                b0 = time.time()
                c0 = {}
                for r in [x for x in missing if x in ep_rows]:
                    for _ in range(required):
                        if self.stop.is_set() or time.time() - b0 > MAX_BASELINE_S:
                            break
                        self.live_ep[r] = {"ok": None, "running": True, "phase": "baseline"}
                        rep = cc.run_episodic(ctx, r) if cc.ROWS[r][0] == "episodic" else cc.long_lived_agent(ctx)
                        c0.setdefault(r, []).append(rep)
                        self.live_ep[r] = {"ok": rep["status"] == "pass", "running": False, "phase": "baseline"}
                cont_missing = [x for x in missing if x in self.victims]
                if cont_missing:
                    for _ in range(required):
                        t0 = time.time()
                        self.stop.wait(10)
                        t1 = time.time()
                        for r in cont_missing:
                            c0.setdefault(r, []).append({"status": "pass", "cont": self.victims[r].slice(t0, t1), "steps": {}})
                        if self.stop.is_set():
                            break
                if "W16" in missing and not self.stop.is_set():
                    baseline_idle = cc.IdleBoxes(ctx, required)
                    try:
                        baseline_idle.setup()
                        c0["W16"] = baseline_idle.finish()
                    finally:
                        baseline_idle.teardown()
                fresh = {r: cc.baseline(reps, row=r, required_reps=required) for r, reps in c0.items()}
                base.update({r: v for r, v in fresh.items() if v})
                save_baseline(target, fresh, identity)
                rd.event("baseline", rows=sorted(fresh), measured_s=round(time.time() - b0))
            # generators
            if not self.stop.is_set():
                rd.set(state="warmup", phase="load")
                total = spec["warmup_s"] + spec["duration_s"]
                ths = [threading.Thread(target=self._start_generator,
                                        args=(e, ctx, agg_orgs, total, target), daemon=True)
                       for e in spec["load"]]
                self._startup_workers = ths
                for th in ths:
                    th.start()
                for th in ths:
                    th.join(timeout=900)
                    if th.is_alive():
                        self.worker_errors.append("generator startup did not finish")
                rd.event("phase", state="warmup", phase="load", generators=len(self.gens))
                self.stop.wait(spec["warmup_s"])
            # running
            if not self.stop.is_set():
                self.t_run0 = time.time()
                self.run_clock0 = time.perf_counter()
                end = self.t_run0 + spec["duration_s"]
                rd.set(state="running", phase=None, running_since=self.t_run0)
                rd.event("phase", state="running", until=round(end))
                chk_thread = threading.Thread(target=self._checks_loop, args=(ctx, end), daemon=True)
                chk_thread.start()
                ep_thread = threading.Thread(target=self._episodic_loop, args=(ctx, ep_rows, end), daemon=True)
                ep_thread.start()
                self._stress_workers = [ep_thread, chk_thread]
                if spec.get("dynamic_cases"):
                    bank_thread = threading.Thread(target=self._dynamic_loop, args=(ctx, end),
                                                   name="dynamic-underload-bank", daemon=True)
                    self._stress_workers.append(bank_thread)
                    bank_thread.start()
                deadline_clock = self.run_clock0 + spec["duration_s"]
                while time.perf_counter() < deadline_clock and not self.stop.is_set():
                    self.stop.wait(min(5.0, max(0.0, deadline_clock - time.perf_counter())))
                self.t_run1 = time.time()
                # After a stop the cleanup must finish inside the unit's TimeoutStopSec: a rep
                # still running is cut off (the reap deletes what it made), not waited for.
                for th in self._stress_workers:
                    th.join(timeout=60 if self.stop.is_set() else 600)
                    if th.is_alive():
                        self.worker_errors.append(f"{th.name}: did not finish before cleanup")
            # cooldown
            self.load_stop.set()
            rd.set(state="cooldown")
            rd.event("phase", state="cooldown")
            run_end = self.t_run1 or time.time()
            cont_reps = {}
            if self.t_run0:
                k = spec["reps"]
                span = (run_end - self.t_run0) / k
                for r, v in self.victims.items():
                    cont_reps[r] = [{"status": "pass", "cont": v.slice(self.t_run0 + i * span, self.t_run0 + (i + 1) * span),
                                     "steps": {}, "t": [self.t_run0 + i * span, self.t_run0 + (i + 1) * span]}
                                    for i in range(k)]
            self.cont_reps = cont_reps
            gstats = self._stop_generators()
            if idle:
                try:
                    self.ep_reps["W16"] = idle.finish()
                except Exception as ex:  # noqa: BLE001
                    self.ep_reps["W16"] = [{"status": "fail" if isinstance(ex, core.Fail) else "error", "detail": str(ex)[:200]}]
            if spec.get("recovery_s", 0):
                self._recover(ctx, cc, base, gstats)
                rd.set(state="cooldown")
                rd.event("phase", state="cooldown")
            for r, v in list(self.victims.items()):
                v.teardown()
                self.live_ep[r] = {"ok": None, "done": True}
            self.victims = {}
            if idle:
                idle.teardown()
                self.idle = None
            # lk.sweep() only ASSERTED and listed two of the run's orgs' worth of clients; boxes a
            # refused delete dropped stayed up (62 on 2026-10-18). reap_run deletes and waits.
            cleanup = self._cleanup()
            self._observe_product_end(ctx)
            summary = self._summary(cc, base, cont_reps, gstats, cleanup, tm)
            final = "stopped" if self.stop.is_set() else "done"
            if tm and tm.tripped:
                summary["brake"] = tm.tripped
            apply_verdict(summary, spec, final)
            rd.write("summary.json", summary)
            self._giga_rows(summary)
            rd.set(state=final, ended=time.time(), summary=_short(summary))
            rd.event("phase", state=final)
            return 0 if summary["verdict"] == "PASS" else 1
        except Exception as e:  # noqa: BLE001
            rd.set(state="failed", ended=time.time(), error=f"{type(e).__name__}: {e}"[:400])
            rd.event("error", message=traceback.format_exc()[-1200:])
            return 1
        finally:
            self.stop.set()
            self._done.set()
            self._stop_generators()
            for v in self.victims.values():
                try:
                    v.teardown()
                except Exception:  # noqa: BLE001
                    pass
            if self.idle:
                try:
                    self.idle.teardown()
                except Exception:  # noqa: BLE001
                    pass
            # Every exit path sweeps (an exception, a stop mid-setup): the normal path already did.
            if self.cleanup is None:
                self._cleanup()
            if ctx is not None and self.product_start is not None and self.product_end is None:
                self._observe_product_end(ctx)
            if rd.status.get("state") == "failed":
                if "cc" in locals():
                    summary = self._summary(cc, self.base, self.cont_reps, self.generator_results, self.cleanup, None)
                else:
                    summary = {"partial": True, "checks": self.checks,
                               "load": {"generators": self.generator_results}, "cleanup": self.cleanup,
                               "evidence": self._evidence({}, {}, {}, self.generator_results)}
                apply_verdict(summary, spec, "failed", rd.status.get("error"))
                rd.write("summary.json", summary)
                if "grades" in summary:
                    self._giga_rows(summary)
                rd.set(summary=_short(summary))
            core.BORN_HOOK = None
            if tm:
                try:
                    tm.__exit__(None, None, None)
                except Exception:  # noqa: BLE001
                    pass
            release(lockfh, target)
            rd.close()

    def _observe_product_end(self, ctx):
        try:
            self.product_end = product_observer.observe(ctx, self.product_start)
        except Exception:
            self.product_end = {"schema_version": 1, "errors": ["runtime identity observation failed"]}
        observation = product_observer.stability(self.product_start, self.product_end)
        if observation["changes"]:
            self.suspect.append("product identity changed during the run: " + ", ".join(observation["changes"]))

    def _recovery_evidence(self):
        import copy
        with self._recovery_lock:
            raw = copy.deepcopy(self.recovery)
        return lm_metrics.recovery_evidence(self.spec, raw, self.base)

    def _recover(self, ctx, cc, base, generators):
        """Observe only after verified load shutdown, retaining the existing continuous victims."""
        self.base = base
        shutdown = {entry["gen"]: {"verified": bool((generators.get(entry["gen"]) or {}).get("shutdown_verified")),
                                  "stop_error": (generators.get(entry["gen"]) or {}).get("stop_error"),
                                  "teardown_error": (generators.get(entry["gen"]) or {}).get("teardown_error")}
                    for entry in self.spec["load"]}
        workers_alive = any(th.is_alive() for th in self._startup_workers + self._stress_workers)
        raw = self.recovery = {"window": [None, None], "deadline": None, "generators": shutdown,
                               "shutdown_verified": all(g["verified"] for g in shutdown.values()) and not workers_alive,
                               "checks": {}, "repetitions": {}, "worker_errors": []}
        if workers_alive or self.worker_errors:
            raw["worker_errors"].append("stress/startup workers did not complete cleanly")
        if not raw["shutdown_verified"] or raw["worker_errors"] or self.stop.is_set() or self.t_run0 is None:
            return
        start = time.time()
        deadline = start + self.spec["recovery_s"]
        raw["window"][0], raw["deadline"] = start, deadline
        self.rd.set(state="recovering", recovery_since=start, recovery_deadline=deadline)
        self.rd.event("phase", state="recovering", until=deadline)
        threads = []
        if self.spec["checks"]:
            threads.append(threading.Thread(target=self._recovery_checks, args=(ctx, deadline), daemon=True,
                                            name="recovery-checks"))
        for row in self.spec["workflows"]:
            if cc.ROWS[row][0] != "continuous":
                threads.append(threading.Thread(target=self._recovery_workflow, args=(ctx, cc, row, deadline),
                                                daemon=True, name=f"recovery-{row}"))
        for thread in threads:
            thread.start()
        self.stop.wait(max(0, deadline - time.time()))
        end = min(time.time(), deadline)
        with self._recovery_lock:
            raw["window"][1] = end
        for thread in threads:
            thread.join(timeout=max(0, deadline - time.time()))
            if thread.is_alive():
                with self._recovery_lock:
                    raw["worker_errors"].append(f"{thread.name}: incomplete at recovery deadline")
        required = max(3, self.spec["reps"])
        for row, victim in self.victims.items():
            span = (end - start) / required
            reps = []
            for i in range(required):
                a, b = start + i * span, start + (i + 1) * span
                try:
                    reps.append({"status": "pass", "steps": {}, "cont": victim.slice(a, b), "t": [a, b]})
                except Exception as exc:  # noqa: BLE001 — a probe error is missing evidence, not success
                    reps.append({"status": "fail" if isinstance(exc, core.Fail) else "error",
                                 "detail": f"{type(exc).__name__}: {exc}", "t": [a, b],
                                 "failure_category": getattr(exc, "category", None)})
            with self._recovery_lock:
                raw["repetitions"][row] = reps

    def _recovery_checks(self, ctx, deadline):
        for cid in self.spec["checks"]:
            if time.time() >= deadline or self.stop.is_set():
                return
            started = time.time()
            try:
                result = core.run_check(core.REGISTRY[cid], ctx.t, self.id, deadline=deadline, stop=self.stop,
                                        prepare=self._prepare_case)
            except Exception as exc:  # noqa: BLE001
                result = {"status": "fail" if isinstance(exc, core.Fail) else "error",
                          "detail": f"{type(exc).__name__}: {exc}", "metrics": {},
                          "failure_category": getattr(exc, "category", None)}
            ended = time.time()
            status = result.get("status") if result.get("status") in ("pass", "fail", "skip") else "error"
            if result.get("failure_category") == core.StateProbeIncomplete.category and not core.is_state_loss(result):
                status = "error"
            with self._recovery_lock:
                check = self.recovery["checks"].setdefault(cid, {"pass": 0, "fail": 0, "skip": 0, "error": 0,
                                                                "observations": []})
                check[status] += 1
                check["observations"].append({"status": status, "t": [started, ended],
                                              "wall_ms": result.get("wall_ms"), "metrics": result.get("metrics") or {},
                                              "detail": result.get("detail", ""),
                                              "reported_status": result.get("status"),
                                              "failure_category": result.get("failure_category")})
            self.rd.event("check", phase="recovery", check=cid, status=status, completed=ended)
            if status == "error" or ended >= deadline:
                return

    def _recovery_workflow(self, ctx, cc, row, deadline):
        idle = None
        try:
            if cc.ROWS[row][0] == "window":
                started = time.time()
                idle = cc.IdleBoxes(ctx, max(3, self.spec["reps"]))
                idle.setup()
                if time.time() >= deadline or self.stop.is_set():
                    return
                reps = idle.finish()
                ended = time.time()
                for rep in reps:
                    rep.setdefault("t", [started, ended])
                with self._recovery_lock:
                    self.recovery["repetitions"][row] = reps
                return
            for _ in range(max(3, self.spec["reps"])):
                if time.time() >= deadline or self.stop.is_set():
                    return
                started = time.time()
                rep = cc.run_episodic(ctx, row) if cc.ROWS[row][0] == "episodic" else cc.long_lived_agent(ctx)
                rep["t"] = [started, time.time()]
                with self._recovery_lock:
                    self.recovery["repetitions"].setdefault(row, []).append(rep)
        except Exception as exc:  # noqa: BLE001
            with self._recovery_lock:
                self.recovery["repetitions"].setdefault(row, []).append(
                    {"status": "fail" if isinstance(exc, core.Fail) else "error",
                     "detail": f"{type(exc).__name__}: {exc}", "t": [started, time.time()],
                     "failure_category": getattr(exc, "category", None)})
        finally:
            if idle:
                try:
                    idle.teardown()
                except Exception as exc:  # noqa: BLE001
                    with self._recovery_lock:
                        self.recovery["worker_errors"].append(f"{row} teardown: {type(exc).__name__}: {exc}")

    def _prepare_case(self, ctx):
        """Only registered correctness cases use transport-level admission.

        Native bank fixtures receive the same budget directly; load generators and
        measured workflow/victim, load-category and performance clients never inherit it.
        """
        import dynamic_cases
        if ctx.check.kind != "correctness" or ctx.check.category in ("load", "continuity"):
            return self.tap.wrap(ctx, "case")
        deadline = (time.monotonic() + max(0, ctx.deadline - time.time())
                    if ctx.deadline is not None else float("inf"))
        ctx._case_guard = dynamic_cases.Guard(deadline, ctx.stop, request_timeout=float("inf"))
        ctx._case_local = threading.local()
        ctx._case_mutation_admission = self.case_mutation_admission
        ctx._case_cleanup_guard = lambda timeout=None: dynamic_cases.Guard(
            time.monotonic() + (120 if timeout is None else timeout), request_timeout=float("inf"))
        return self.tap.wrap(ctx, "case")

    def _checks_loop(self, ctx, end):
        ids = self.spec["checks"]
        if not ids:
            return
        i = 0
        reserve = {}
        while time.time() < end and not self.stop.is_set():
            cid = ids[i % len(ids)]
            check = core.REGISTRY[cid]
            remaining = end - time.time()
            if (check.kind == "correctness" and check.category not in ("load", "continuity")
                    and cid in reserve and remaining < reserve[cid]):
                self.rd.event("check_admission", check=cid, status="insufficient_repeat_budget",
                              remaining_s=remaining, observed_headroom_s=reserve[cid])
                return
            i += 1
            st = self.checks.setdefault(cid, {"pass": 0, "fail": 0, "skip": 0, "error": 0, "last_fail": None})
            started = time.time()
            clock0 = time.monotonic()
            try:
                r = core.run_check(core.REGISTRY[cid], ctx.t, self.id, deadline=end, stop=self.stop,
                                   prepare=self._prepare_case)
            except Exception as exc:  # noqa: BLE001
                st["error"] += 1
                st["last_error"] = f"{type(exc).__name__}: {exc}"[:300]
                st.setdefault("observations", []).append({"status": "error", "t": [started, time.time()],
                                                         "wall_ms": None, "metrics": {}})
                self.worker_errors.append(f"check {cid}: {st['last_error']}")
                return
            ended = time.time()
            reserve[cid] = max(reserve.get(cid, 0), 2 * (time.monotonic() - clock0))
            key = r["status"] if r["status"] in ("pass", "skip", "fail") else "error"
            st[key] += 1
            st.setdefault("observations", []).append({"status": key, "t": [started, ended],
                                                     "wall_ms": r.get("wall_ms"), "metrics": r.get("metrics") or {},
                                                     "detail": r.get("detail", ""),
                                                     "failure_category": r.get("failure_category")})
            if key == "fail":
                st["last_fail"] = r["detail"][:300]
            if key == "error":
                st["last_error"] = r["detail"][:300]
            if core.is_state_loss(r):
                self.state_loss.append(f"{cid}: {r.get('detail', '')[:200]}")
                self.rd.event("state_loss", check=cid, detail=r.get("detail", "")[:200])
            self.live_ep[cid] = {"ok": key == "pass" if key != "skip" else None, "pass": st["pass"], "fail": st["fail"]}
            self.rd.event("check", check=cid, status=r["status"], wall_ms=r["wall_ms"],
                          **({"detail": r["detail"][:300]} if key != "pass" else {}))
            if key == "skip" and st["pass"] == 0 and st["fail"] == 0 and st["skip"] >= 2:
                ids = [x for x in ids if x != cid]
                if not ids:
                    return

    def _dynamic_loop(self, ctx, end):
        from dataclasses import replace
        import dynamic_cases
        policy = self.spec["dynamic_cases"]
        definitions = dynamic_cases.catalog()
        ids = [row["case_id"] for row in definitions] if policy["selection"] == "all" else policy["case_ids"]
        records, counts, executed = [], dict.fromkeys(("pass", "fail", "skip", "error"), 0), 0
        progress_lock = threading.Lock()
        self.dynamic_cases = {"case_set_id": policy["case_set_id"], "case_set_sha256": policy["case_set_sha256"],
                              "results": records, "cleanup": {"status": "error", "failure_categories": ["unfinished_worker"]}}

        def progress(result):
            nonlocal executed
            with progress_lock:
                records.append(result)
                self.rd.event("dynamic_case", result=result)
                if result.get("status") in counts:
                    counts[result["status"]] += 1
                executed += result.get("executed") is True
                self.dynamic_progress = {"defined": len(definitions), "observed": len(records),
                                         "executed": executed, "oracle_pass": counts["pass"], "failed": counts["fail"],
                                         "unproven": len(definitions) - counts["pass"] - counts["fail"],
                                         "scope": "observed oracle outcomes; final cleanup and full load/runtime qualification still required"}
                self.rd.set(dynamic_progress=self.dynamic_progress)

        try:
            if ctx.t.run_budget is not None:
                raise ValueError("native bank requires an independently owned context budget")
            import concurrent.futures as futures
            target = replace(ctx.t, budget_sandboxes=min(ctx.t.budget_sandboxes, self.spec["case_sandbox_budget"]),
                             run_budget=self.spec["case_sandbox_budget"], run_created=0)
            selected = set(ids)
            families = {}
            for definition in definitions:
                if definition["case_id"] in selected:
                    families.setdefault(dynamic_cases.fixture_family(definition["family"]), []).append(definition["case_id"])
            completed = []

            def run_family(case_ids):
                case_ctx = self.tap.wrap(core.Ctx(target, self.id), "case")
                remaining = self.run_clock0 + self.spec["duration_s"] - time.perf_counter()
                if remaining <= 0:
                    raise ValueError("no remaining independent load window")
                return dynamic_cases.run_cases(
                    case_ctx, case_ids, deadline_s=remaining, per_case_s=policy["per_case_s"],
                    cleanup_s=policy["cleanup_s"], cancel=self.stop, request_timeout=policy["request_timeout_s"],
                    on_result=progress, mutation_admission=self.case_mutation_admission)

            with futures.ThreadPoolExecutor(max_workers=policy["family_concurrency"]) as executor:
                pending = [executor.submit(run_family, case_ids) for case_ids in families.values()]
                for future in futures.as_completed(pending):
                    try:
                        completed.append(future.result())
                    except Exception as exc:  # noqa: BLE001 — other independent owned families still clean up
                        self.worker_errors.append(f"dynamic family: {type(exc).__name__}")
            cleanups = [result["cleanup"] for result in completed]
            verified = len(completed) == len(families) and all(
                c.get("status") == "pass" and c.get("remaining_sandboxes") == 0 and c.get("remaining_snapshots") == 0
                and not c.get("pending_operations") and not c.get("quarantined") for c in cleanups)
            cleanup = {"status": "pass" if verified else "error",
                       "failure_categories": [] if verified else ["family_cleanup_unproven"],
                       "remaining_sandboxes": sum(c["remaining_sandboxes"] for c in cleanups)
                           if len(cleanups) == len(families) and all(type(c.get("remaining_sandboxes")) is int for c in cleanups) else None,
                       "remaining_snapshots": sum(c["remaining_snapshots"] for c in cleanups)
                           if len(cleanups) == len(families) and all(type(c.get("remaining_snapshots")) is int for c in cleanups) else None,
                       "pending_operations": [operation for c in cleanups for operation in c.get("pending_operations", [])],
                       "quarantined": any(c.get("quarantined") for c in cleanups)}
            self.dynamic_cases = {**self.dynamic_cases, "results": records, "cleanup": cleanup,
                                  "coverage": {"selected": len(ids), "completed": len(records),
                                               "family_concurrency": policy["family_concurrency"],
                                               "shared_create_budget": self.spec["case_sandbox_budget"],
                                               "creates_reserved": target.run_created}}
        except Exception as exc:  # noqa: BLE001 — no invented completion or clean ownership
            self.worker_errors.append(f"dynamic bank: {type(exc).__name__}")
        finally:
            try:
                self.rd.write("dynamic-cases.json", self.dynamic_cases)
                self.dynamic_progress = lm_metrics.dynamic_case_evidence(self.spec, self.dynamic_cases, self.t_run0, self.t_run1 or end)
                self.rd.set(dynamic_progress=self.dynamic_progress)
            except Exception as exc:  # noqa: BLE001 — durable evidence is part of admission
                self.worker_errors.append(f"dynamic evidence persistence: {type(exc).__name__}")

    def _episodic_loop(self, ctx, rows, end):
        import checks_continuity as cc
        if not rows:
            return
        overrides = self.spec.get("journey_reps") or {}
        started = self.t_run0 or time.time()
        clock0 = self.run_clock0 if self.run_clock0 is not None else time.perf_counter()
        schedule = []
        for index, row in enumerate(rows):
            count = lm_metrics.workflow_repetitions(self.spec, row)
            for repetition in range(count):
                offset = repetition * (end - started) / count if row in overrides else 0
                schedule.append((offset, repetition * len(rows) + index, row, repetition))
        for offset, _, row, repetition in sorted(schedule):
            release_clock = clock0 + offset
            if self.stop.wait(max(0, release_clock - time.perf_counter())) or time.time() >= end:
                return
            scheduled = started + offset
            self.live_ep[row] = {**self.live_ep.get(row, {}), "running": True, "rep": repetition + 1}
            wall0, call_clock = time.time(), time.perf_counter()
            try:
                rep = cc.run_episodic(ctx, row) if cc.ROWS[row][0] == "episodic" else cc.long_lived_agent(ctx)
            except Exception as exc:  # noqa: BLE001 — observed failures cannot become missing rows
                self.worker_errors.append(f"workflow {row}: {type(exc).__name__}: {exc}"[:300])
                rep = {"status": "fail" if isinstance(exc, core.Fail) else "error", "steps": {},
                       "detail": f"{type(exc).__name__}: {exc}"[:300]}
            wall1, finished_clock = time.time(), time.perf_counter()
            rep["t"] = [scheduled if row in overrides else wall0, wall1]
            lag = max(0, call_clock - release_clock) if row in overrides else 0
            rep["wall_ms"] = (finished_clock - call_clock + lag) * 1000
            if row in overrides:
                from loadlab_decision import JOURNEY_SCOPE
                mapped_end = scheduled + rep["wall_ms"] / 1000
                timing_verified = abs(wall1 - mapped_end) <= .01
                rep["t"] = [scheduled, mapped_end]
                rep.update(scheduled_at=scheduled, dispatch_lag_ms=lag * 1000,
                           sample_id=f"{row}:{repetition}", includes_retries_and_waits=True, executed=True,
                           scope=JOURNEY_SCOPE if timing_verified else None, timing_verified=timing_verified,
                           actual_completed_at=wall1, oracle_verified=rep.get("status") == "pass",
                           **(self.journey_definition or {}))
            self.ep_reps.setdefault(row, []).append(rep)
            ok = rep["status"] == "pass"
            self.live_ep[row] = {"ok": ok if rep["status"] != "skip" else None,
                                 "running": False, "rep": repetition + 1, "last": rep["status"]}
            self.rd.event("workflow", row=row, rep=repetition + 1, status=rep["status"],
                          **({"detail": rep.get("detail", "")[:300]} if not ok else {}),
                          steps={s: round(v) for s, v in (rep.get("steps") or {}).items() if lm_metrics.number(v)})
            if core.is_state_loss(rep):
                self.state_loss.append(f"{row} rep {repetition + 1}: {rep.get('detail', '')[:160]}")
                self.rd.event("state_loss", row=row, detail=rep.get("detail", "")[:200])

    # ---- summary
    def _evidence(self, repetitions, rep_grades, kinds, generators=None):
        with self.tap.lock:
            scopes = {source: {key: list(value) if isinstance(value, list) else value
                               for key, value in records.items()}
                      for source, records in self.tap.scopes.items()}
        result = lm_metrics.build_evidence(self.spec, scopes, repetitions, rep_grades, kinds,
                                          self.checks, self.t_run0, self.t_run1, generators)
        result["source"]["baseline_identity"] = self.baseline_identity
        result["source"]["instrument_sha256"] = instrument_fingerprint()
        result["source"].update(scenarios.scenario_identity(self.spec))
        result["source"]["product_identity"] = self.product_identity
        result["source"]["product_observation"] = product_observer.stability(self.product_start, self.product_end)
        if self.spec.get("benchmark_profile"):
            result["source"]["benchmark_profile"] = self.spec["benchmark_profile"]
            result["source"]["catalog_sha256"] = self.spec["benchmark_profile"]["catalog_sha256"]
        if self.spec.get("benchmark_profile") or self.spec.get("expected_runtime_identity") is not None:
            result["source"]["source_sha256"] = os.environ.get("GIGA_SOURCE_SHA256")
            result["source"]["expected_runtime_identity"] = self.spec.get("expected_runtime_identity")
        if self.spec.get("recovery_s", 0):
            result["recovery"] = self._recovery_evidence()
        return result

    def _summary(self, cc, base, cont_reps, gstats, cleanup, tm):
        # A generator that did not run (setup or a round skipped) leaves the victims graded under a
        # lighter load than asked for: say so, or a ✓ reads as a pass under that load.
        for gid, st in (gstats or {}).items():
            if isinstance(st, dict) and st.get("skipped"):
                n = st.get("rounds") or 0
                how = "never ran" if not n else f"stopped after {n} round(s)"
                msg = f"generator {gid} {how}: {str(st['skipped'])[:160]} — grades are not under the load asked for"
                if msg not in self.suspect:
                    self.suspect.append(msg)
            for loss in st.get("state_lost") or []:
                detail = f"{gid}: {loss}"
                if detail not in self.state_loss:
                    self.state_loss.append(detail)
        grades, why, rep_grades = {}, {}, {}
        for r in self.spec["workflows"]:
            reps = cont_reps.get(r) or self.ep_reps.get(r) or []
            graded = []
            for rep in reps:
                gr, w, sev = cc.grade_rep(r, rep, base.get(r) or {})
                if not _qualified_workflow_timing(rep, r, [self.t_run0, self.t_run1]):
                    w = [*w, ("dormant observation did not bracket the running window"
                              if cc.ROWS[r][0] == "window" else "repetition did not complete inside the running window")]
                    if gr != "✗":
                        gr = "?"
                graded.append({"grade": gr, "why": w})
                if sev and not any(x.startswith(r) for x in self.state_loss):
                    self.state_loss.append(f"{r}: {(w or [''])[0]}")
            grades[r] = cc.grade_cell(graded, required_reps=max(3, lm_metrics.workflow_repetitions(self.spec, r)))
            rep_grades[r] = [x["grade"] for x in graded]
            reasons = sorted({x for g in graded for x in (g.get("why") or [])})[:5]
            if not base.get(r):
                reasons.append("no healthy matching baseline")
                if grades[r] != "✗":
                    grades[r] = "?"
            if reasons:
                why[r] = reasons
        t0, t1 = self.t_run0 or 0, self.t_run1 or time.time()
        allpts = []
        try:
            with open(self.rd.path("series.jsonl")) as source:
                for line in source:
                    allpts.append(json.loads(line))
        except (OSError, ValueError):
            pass
        # Latency over every successful request of the running window, not the max of 10 s p99s:
        # one 26 s request among ~60 in a window interpolated to an 11.5 s "p99" (Dev, 2026-10-17).
        with self.tap.lock:
            reqs = [r for r in self.tap.scopes.get("load", {}).get("logical", [])
                    if self.t_run0 is not None and t0 <= r[0] < t1]
        n = len(reqs)
        shed = sum(_shed(r[2]) for r in reqs)
        err = sum(_err(r[2]) for r in reqs)
        lat = {}
        for record in reqs:
            op, code, ms = record[1], record[2], record[3]
            if 200 <= code < 300:
                lat.setdefault(op, []).append(ms)
        slow = sorted((r for r in reqs if r[3] >= Tap.SLOW_MS), key=lambda r: -r[3])
        # Peaks over the whole series.jsonl (setup through cooldown), per host. A target without host
        # access has no host peak (None), not a 0 that reads as "idle".
        hpk = {}
        for p in allpts:
            for h, v in (p.get("host") or {}).items():
                d = hpk.setdefault(h, {})
                for k in ("cpu", "mem_used", "iowait", "disk_busy", "vms"):
                    if isinstance(v.get(k), (int, float)):
                        d[k] = max(d.get(k, v[k]), v[k])
        cpus = [d["cpu"] for d in hpk.values() if "cpu" in d]
        host_cpu = round(max(cpus), 3) if cpus else None
        health_samples = [p["cp"].get("health_ms") for p in allpts if isinstance((p.get("cp") or {}).get("health_ms"), (int, float))]
        health_peak_ms = max(health_samples) if health_samples else None
        dur = max(1.0, t1 - t0) if t0 else 1.0
        evidence = self._evidence({r: cont_reps.get(r) or self.ep_reps.get(r) or []
                                   for r in self.spec["workflows"]},
                                  rep_grades, {r: cc.ROWS[r][0] for r in self.spec["workflows"]}, gstats)
        return {
            "id": self.id, "target": self.spec["target"], "label": self.spec.get("label"),
            **scenarios.scenario_identity(self.spec),
            **({"recovery": evidence["recovery"]} if "recovery" in evidence else {}),
            "grades": grades, "why": why, "rep_grades": rep_grades,
            "baselines": base,
            "evidence": evidence,
            "host_health": self.host_health, "suspect": self.suspect,
            "checks": {cid: self.checks.get(cid) or {"pass": 0, "fail": 0, "skip": 0, "error": 0, "last_fail": None}
                       for cid in self.spec["checks"]},
            "load": {"achieved_ops_s": round(n / dur, 2),
                     "measured_requests": n,
                     "request_scope": "load-source tapped Ctx.req logical calls completing in running [start,end); excludes case/victim and untapped traffic; raw file/edge transfers are accounted by generator evidence",
                     "p50_ms": {op: lk.pct(v, 50) for op, v in sorted(lat.items())},
                     "p99_ms": {op: lk.pct(v, 99) for op, v in sorted(lat.items())},
                     "max_ms": {op: round(max(v), 1) for op, v in sorted(lat.items())},
                     "n": {op: len(v) for op, v in sorted(lat.items())},
                     "slow": [{"t": round(r[0], 1), "op": r[1], "code": r[2], "ms": round(r[3]),
                               "attempt_ms": round(r[4]) if r[4] is not None else None,
                               "client_wait": (residual_ms >= 1400
                                               if (residual_ms := lm_metrics.client_wait_ms(r[3], r[4])) is not None else None)} for r in slow[:10]],
                     "shed_pct": round(100.0 * shed / max(1, n), 2), "err_pct": round(100.0 * err / max(1, n), 3),
                     "generators": gstats},
            "host_access": self.host_access,
            "host_note": self.rd.status.get("host_note"),
            "peaks": {"host_cpu": host_cpu, "cp_health_ms": health_peak_ms, "hosts": hpk, "window": "whole run"},
            "state_loss": len(self.state_loss), "state_loss_detail": self.state_loss[:10],
            "leaked": (cleanup or {}).get("leaked"),
            "cleanup": cleanup,
            "running_s": round(t1 - t0) if t0 else 0, "stopped_by": self.stopped_by,
            "running_window": [self.t_run0, self.t_run1],
            "worker_errors": self.worker_errors,
            **({"dynamic_cases": lm_metrics.dynamic_case_evidence(self.spec, self.dynamic_cases, self.t_run0, self.t_run1),
                "load_evidence": lm_metrics.load_window_evidence(self.spec, allpts, self.t_run0, self.t_run1, gstats)}
               if self.spec.get("benchmark_profile") else {}),
            "telemetry": (tm.summarize() if tm else {}),
        }

    def _giga_rows(self, summary):
        """giga result rows (one per workflow + one per check + the run), so giga.py report reads a run."""
        rows = [{"run": self.id, "target": self.spec["target"], "header": True,
                 "checks": [f"loadlab.workflow.{r}" for r in summary["grades"]] + list(summary["checks"]) + ["loadlab.run"], "ts": time.time()}]
        for r, g in summary["grades"].items():
            qualified = _qualified_workflow_count(summary, r) >= max(3, lm_metrics.workflow_repetitions(self.spec, r))
            rows.append({"run": self.id, "target": self.spec["target"], "check": f"loadlab.workflow.{r}", "category": "loadlab",
                         "kind": "perf", "cost": "heavy", "status": "fail" if g == "✗" else ("pass" if g in ("✓", "~") and qualified else "skip"),
                         "detail": "; ".join(summary["why"].get(r, []))[:600], "wall_ms": 0, "timings": {}, "metrics": {"grade": g},
                         "notes": [], "sandboxes": 0, "calls": [], "ts": time.time()})
        for cid, st in summary["checks"].items():
            qualified = _qualified_check_success(st, summary.get("running_window"))
            rows.append({"run": self.id, "target": self.spec["target"], "check": cid, "category": "loadlab-check",
                         "kind": "correctness", "cost": "light", "status": "fail" if st["fail"] else ("pass" if qualified and not st.get("error") else "skip"),
                         "detail": st.get("last_fail") or st.get("last_error") or "", "wall_ms": 0, "timings": {}, "metrics": st,
                         "notes": [], "sandboxes": 0, "calls": [], "ts": time.time()})
        rows.append({"run": self.id, "target": self.spec["target"], "check": "loadlab.run", "category": "loadlab",
                     "kind": "correctness", "cost": "light",
                     "status": "pass" if summary["verdict"] == "PASS" else "fail",
                     "detail": "; ".join(f"{r['code']}: {r['detail']}" for r in summary["verdict_reasons"])[:1200],
                     "wall_ms": 0, "timings": {}, "metrics": {"verdict": summary["verdict"]},
                     "notes": [], "sandboxes": 0, "calls": [], "ts": time.time()})
        lk.save_rows(rows, self.rd.path("giga.jsonl"))


def _f(v, div):
    return round(v / div, 3) if isinstance(v, (int, float)) else None


def _short(s):
    return {"grades": s.get("grades"), "shed_pct": (s.get("load") or {}).get("shed_pct"),
            "err_pct": (s.get("load") or {}).get("err_pct"), "achieved_ops_s": (s.get("load") or {}).get("achieved_ops_s"),
            "state_loss": s.get("state_loss"), "leaked": s.get("leaked"), "suspect": s.get("suspect") or [],
            "verdict": s.get("verdict"), "verdict_reasons": s.get("verdict_reasons") or [],
            "evidence": s.get("evidence"),
            **{key: s.get(key) for key in ("scenario_id", "configuration_signature", "nominal_configuration_signature", "customized")},
            **({"recovery": s["recovery"]} if "recovery" in s else {}),
            "checks": {k: {"pass": v["pass"], "fail": v["fail"]} for k, v in (s.get("checks") or {}).items()}}


def main(spec_path, rid):
    spec = json.load(open(spec_path))
    try:
        clean, warn = validate(spec)
    except SpecError as e:
        rd = RunDir(rid)
        rd.set(state="failed", ended=time.time(), error=f"invalid spec: {e}")
        rd.event("error", message=f"invalid spec: {e}")
        rd.close()
        return 2
    run = Run(clean, rid)
    if warn:
        run.rd.event("note", warnings=warn)
    return run.run()
