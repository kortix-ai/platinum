#!/usr/bin/env python3
"""Load Lab API (LOADLAB.md) on the bench CP: :8090, bearer token from /etc/giga/loadlab.token.

  python3 loadlab.py [--port 8090]        (systemd: verify/giga/deploy/giga-loadlab.service)
  python3 loadlab.py --read-only --bind 127.0.0.1 --port 8093
    (existing GIGA_LOADLAB_DIR evidence and GIGA_LOADLAB_TOKEN_FILE; no recovery or scheduler)

Runs are started with systemd-run (unit giga-loadlab-<id>), so they outlive this process; the
scheduler starts the oldest queued run of a target once no other run of that target is active.
The panel backend holds the token and proxies; the browser never sees it.

Recovery (recover_once, at startup and every 30 s): a finished run whose runner unit is gone is
swept once more (engine.reap_run: every org it could reach, its tagged and recorded boxes),
whatever ended it — a clean finish (stragglers), a SIGKILL after TimeoutStopSec, an OOM, a
reboot, or this API dying while it ran. The result is the run's status.after_exit.
"""
from __future__ import annotations

import argparse
import glob
import hmac
import json
import os
import re
import secrets
import subprocess
import sys
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import loadlab_engine as eng  # noqa: E402
import loadlab_scenarios as scenarios  # noqa: E402
import benchmark_plan  # noqa: E402
import benchmark_receipts  # noqa: E402
import dynamic_cases  # noqa: E402
import loadlab_variations as variations  # noqa: E402

ROOT = eng.ROOT
TOKEN_FILE = os.environ.get("GIGA_LOADLAB_TOKEN_FILE", "/etc/giga/loadlab.token")
AUDIT = os.path.join(ROOT, "audit.jsonl")
GIGA = os.path.join(os.path.dirname(os.path.abspath(__file__)), "giga.py")
ACTIVE = ("launching", "waiting", "warmup", "running", "cooldown", "recovering")
FINAL = ("done", "failed", "stopped")
SCHED_LOCK = threading.Lock()
READ_ONLY = False
BENCHMARK_PROBE_LOCK = threading.Lock()

PRESETS = [
    {"id": "prod-mix-2x-interactive", "name": "prod mix 2× + terminal/preview/log victims",
     "spec": {"target": "lane", "duration_s": 600, "label": "prod mix 2× vs terminal / preview / log",
              "load": [{"gen": "mix", "rate_x": 2.0}], "workflows": ["W5", "W6", "W7"], "checks": ["exec.rtt"], "reps": 3}},
    {"id": "resume-storm-vs-everything", "name": "resume storm vs everything",
     "spec": {"target": "lane", "duration_s": 900, "label": "resume storm vs every workflow",
              "load": [{"gen": "C2", "intensity": 1.0}],
              "workflows": ["W1", "W5", "W6", "W7", "W8", "W9", "W12", "W16"], "checks": ["lifecycle.create_exec_delete"], "reps": 3,
              # 1 GB boxes: C2 'large' is 40 boxes, and at kortix-twin's 4 vCPU that is 160 vCPU on a lane
              # of 2 x 40, so 23 were refused and the victims graded the lane being full (2026-10-18).
              "template": "pt-base"}},
    {"id": "cp-deploy-under-load", "name": "CP deploy under load (lane only)",
     "spec": {"target": "lane", "duration_s": 600, "label": "CP blue-green under the prod mix",
              "load": [{"gen": "C16", "intensity": 1.0}, {"gen": "mix", "rate_x": 1.0}],
              "workflows": ["W5", "W6", "W7"], "checks": ["lifecycle.create_exec_delete"], "reps": 3}},
    {"id": "noisy-neighbour-vs-interactive", "name": "noisy neighbour vs interactive",
     "spec": {"target": "twin", "duration_s": 600, "label": "CPU noisy neighbour vs terminal / preview",
              "load": [{"gen": "C14", "intensity": 1.0}], "workflows": ["W1", "W5", "W6"], "checks": ["exec.rtt"], "reps": 3}},
    {"id": "release-continuity-subset", "name": "release continuity subset",
     "spec": {"target": "twin", "duration_s": 900, "label": "release subset: create/resume/stop storms + tenant flood",
              "load": [{"gen": "C1", "intensity": 1.0}, {"gen": "C2", "intensity": 1.0}, {"gen": "C3", "intensity": 1.0},
                       {"gen": "C6", "intensity": 1.0}],
              "workflows": ["W1", "W5", "W6", "W7", "W8"], "checks": [], "reps": 3}},
    {"id": "durability-io-under-load", "name": "File durability under I/O and stop churn",
     "spec": {"target": "lane", "template": "pt-base", "duration_s": 900,
              "label": "file durability under I/O and stop churn", "reps": 3,
              "load": [{"gen": "C11", "intensity": 0.6}, {"gen": "C3", "intensity": 0.4}],
              "workflows": ["W5", "W6", "W7"],
              "checks": ["wf.files.stop_start", "wf.files.fork_isolation", "wf.files.snapshot_clone"]}},
    {"id": "durability-mixed-under-load", "name": "File durability under mixed traffic and tenant flood",
     "spec": {"target": "lane", "template": "pt-base", "duration_s": 1200,
              "label": "file durability under mixed traffic and tenant flood", "reps": 3,
              "load": [{"gen": "mix", "rate_x": 1.0}, {"gen": "C6", "intensity": 0.4}],
              "workflows": ["W5", "W6", "W7", "W8"],
              "checks": ["wf.files.stop_start", "wf.files.fork_isolation", "wf.files.snapshot_clone"]}},
]


# ============================================================================= storage

def _read(path, default=None):
    try:
        with open(path) as source:
            return json.load(source)
    except (OSError, ValueError):
        return default


def _write(path, obj):
    if READ_ONLY:
        raise PermissionError("read-only API cannot write evidence")
    tmp = path + ".tmp"
    with open(tmp, "w") as fh:
        json.dump(obj, fh, default=str)
    os.replace(tmp, path)


def run_dir(rid):
    if not rid or "/" in rid or rid.startswith("."):
        return None
    d = os.path.join(ROOT, rid)
    return d if os.path.isdir(d) else None


def status_of(rid):
    d = run_dir(rid)
    if not d:
        return None
    st = _read(os.path.join(d, "status.json"), {}) or {}
    st.setdefault("id", rid)
    # a launched run whose unit is gone without a final state died: say so instead of "running" forever
    state = st.get("state")
    if state in ACTIVE:
        grace = state == "launching" and time.time() - (st.get("launched") or 0) < 60
        if not grace and not _unit_active(rid):
            st.update(state="failed", error=st.get("error") or "runner exited without a final state (see runner.log)",
                      ended=st.get("ended") or time.time())
            if not READ_ONLY:
                _write(os.path.join(d, "status.json"), st)
    return st


def summary_of(rid, status=None):
    """Every response carries a verdict, including a runner that never wrote its summary."""
    d = run_dir(rid)
    if not d:
        return None
    st = status if status is not None else status_of(rid) or {}
    spec = _read(os.path.join(d, "spec.json"), {}) or {}
    summary = _read(os.path.join(d, "summary.json")) or {
        **(st.get("summary") or {}), "partial": True,
        "id": rid, "target": spec.get("target"), "label": spec.get("label")}
    # A runner can die before finalizing its bank. Retain observed failures,
    # but never use progress as proof of bank completion or successful cleanup.
    progress = st.get("dynamic_progress") or {}
    if progress.get("failed", 0):
        dynamic = summary.get("dynamic_cases") or {}
        summary["dynamic_cases"] = {
            **dynamic, "observed_failures": max(dynamic.get("observed_failures", 0), progress["failed"])}
    for key in ("cleanup", "after_exit"):
        if st.get(key):
            summary[key] = st[key]
    return eng.apply_verdict(summary, spec, st.get("state"), st.get("error"))


def _unit_active(rid):
    r = subprocess.run(["systemctl", "is-active", f"giga-loadlab-{rid}.service"], capture_output=True, text=True)
    return r.stdout.strip() in ("active", "activating", "deactivating")


def _coordinator_active(unit):
    """A missing owner cancels its queue; a failed observation must not invent cancellation."""
    try:
        result = subprocess.run(["systemctl", "is-active", unit], capture_output=True, text=True, timeout=5)
    except (OSError, subprocess.TimeoutExpired):
        return None
    state = result.stdout.strip()
    if result.returncode not in (0, 3, 4):
        return None
    if state in ("active", "activating", "reloading"):
        return True
    if state in ("inactive", "failed", "deactivating", "maintenance", "unknown"):
        return False
    return None


def _run_record(rid):
    d = run_dir(rid)
    if not d:
        return None
    st = status_of(rid) or {}
    spec = _read(os.path.join(d, "spec.json"), {}) or {}
    return {"id": rid, "label": spec.get("label"), "target": spec.get("target"), "state": st.get("state"),
            "created": st.get("created"), "started": st.get("started"), "ended": st.get("ended"),
            "summary": eng._short(summary_of(rid, st) or {}), "error": st.get("error")}


def list_runs(limit=50):
    ds = sorted((d for d in glob.glob(os.path.join(ROOT, "ll-*")) if os.path.isdir(d)), reverse=True)[:limit]
    return [r for d in ds if (r := _run_record(os.path.basename(d))) is not None]


def _campaign_coverage(plan, records):
    """Count unique checks, not repetitions; any failure dominates a passing observation."""
    selected = set(plan["selection"]["selected"])
    run_ids = {j["id"] for j in plan["jobs"] if j.get("id")}
    by_id = {r["id"]: r for r in records if r}
    observed, failed, proven = set(), set(), set()
    states, verdicts = {}, {}
    for rid in run_ids:
        r = by_id.get(rid) or {}
        state = r.get("state") or "missing"
        states[state] = states.get(state, 0) + 1
        summary = r.get("summary") or {}
        if state in FINAL:
            verdict = summary.get("verdict") or "UNPROVEN"
            if verdict == "PASS" and state != "done":
                verdict = "UNPROVEN"
            verdicts[verdict] = verdicts.get(verdict, 0) + 1
        if state in ("queued", "missing"):
            continue
        for cid, result in (summary.get("checks") or {}).items():
            if cid not in selected:
                continue
            if result.get("pass", 0) or result.get("fail", 0):
                observed.add(cid)
            if result.get("fail", 0):
                failed.add(cid)
            if state == "done" and summary.get("verdict") == "PASS" and result.get("pass", 0):
                proven.add(cid)
    proven -= failed
    return {"planned_runs": len(plan["jobs"]), "accepted_runs": len(run_ids),
            "unconfirmed_runs": len(plan["jobs"]) - len(run_ids), "states": states, "verdicts": verdicts,
            "selected_checks": sorted(selected), "excluded_checks": plan["selection"]["excluded"],
            "observed_checks": sorted(observed), "proven_checks": sorted(proven),
            "failed_checks": sorted(failed), "unproven_checks": sorted(selected - proven - failed)}


def _campaign_inventory():
    paths = sorted(glob.glob(os.path.join(ROOT, "nightly", "*-manifest.json")), reverse=True)
    if not paths:
        return None
    plan = _read(paths[0])
    try:
        selection = plan["selection"]
        if (not isinstance(selection["selected"], list) or not isinstance(selection["excluded"], list)
                or not isinstance(plan["jobs"], list)
                or any(not isinstance(cid, str) for cid in selection["selected"])):
            raise ValueError("invalid selection")
        ids = {j["id"] for j in plan["jobs"] if j.get("id")}
        if any(not isinstance(rid, str) or "/" in rid or rid.startswith(".") for rid in ids):
            raise ValueError("invalid run receipt")
        result = _campaign_coverage(plan, [_run_record(rid) for rid in ids])
        return {"available": True, "manifest": os.path.basename(paths[0]), **result}
    except (KeyError, TypeError, ValueError, AttributeError):
        return {"available": False, "manifest": os.path.basename(paths[0]),
                "error": "Latest campaign manifest is unreadable or incomplete; coverage is unproven"}


def _measurement_inventory(records=None):
    """Latest receipts, never the latest *passing* receipts or pooled incompatible runs."""
    records = list_runs(50) if records is None else records
    finished = [r for r in records if r.get("state") in FINAL]
    measured = [r for r in finished
                if isinstance((r.get("summary") or {}).get("evidence"), dict)
                and r["summary"]["evidence"].get("version") == 1]
    measured.sort(key=lambda r: r.get("ended") or r.get("created") or 0, reverse=True)
    return {"available": bool(measured),
            "scope": "Latest 50 run directories; completed instrumented receipts, not pooled campaign statistics",
            "legacy_or_unavailable_runs": len(finished) - len(measured),
            "runs": measured[:3]}


def tail_jsonl(path, since, key="t", max_items=3600):
    out = []
    try:
        with open(path) as fh:
            for line in fh:
                try:
                    r = json.loads(line)
                except ValueError:
                    continue
                if r.get(key, 0) > since:
                    out.append(r)
    except OSError:
        return []
    return out[-max_items:]


def audit(**kv):
    if READ_ONLY:
        raise PermissionError("read-only API cannot write audit records")
    os.makedirs(ROOT, exist_ok=True)
    with open(AUDIT, "a") as fh:
        fh.write(json.dumps({"ts": time.time(), **kv}, default=str) + "\n")


# ============================================================================= catalog

_CATALOG = {"t": 0, "v": None}


def benchmark_runtime(target="lane"):
    if target != "lane":
        raise ValueError("native benchmark runtime is restricted to the isolated lane")
    if not BENCHMARK_PROBE_LOCK.acquire(blocking=False):
        raise ValueError("a bounded runtime observation is already in progress")
    try:
        try:
            ctx = eng.core.Ctx(eng.core.Target.load(eng.TARGETS[target][0]), "benchmark-runtime-observation")
        except SystemExit as exc:
            raise ValueError("configured lane runtime access is unavailable") from exc
        runtime = eng.product_observer.observe(ctx)
        import benchmark_catalog
        bank = dynamic_cases.metadata()
        return {"runtime_identity": eng.product_observer.signature(runtime), "runtime": runtime,
                "source": {"catalog_sha256": benchmark_catalog.describe()["catalog_sha256"],
                           "instrument_sha256": benchmark_plan.instrument_sha256(),
                           "source_sha256": os.environ.get("GIGA_SOURCE_SHA256"),
                           "case_set_id": bank["id"], "case_set_sha256": bank["case_set_sha256"]},
                "admission": {"minimum_interval_s": 1 / WRITES.rate,
                              "scope": "control API run-queue POST admission only; not scenario load or measured journey pacing"},
                "scope": "bounded read-only configured endpoint/host observation; not continuous or fleet-wide attestation"}
    finally:
        BENCHMARK_PROBE_LOCK.release()


def catalog():
    if _CATALOG["v"] and time.time() - _CATALOG["t"] < 300:
        cat = dict(_CATALOG["v"])
    else:
        reg = eng._load_all()
        import checks_continuity as cc
        gens = eng.generators()
        wfs = [{"id": r, "name": eng.WORKFLOW_NAMES.get(r, r), "kind": v[0],
                "gap_budget_ms": v[3], "latency_budget_x": v[2],
                "what": (", ".join(v[1]) if isinstance(v[1], list) else v[1])} for r, v in cc.ROWS.items()]
        all_checks = [{"id": cid, "category": c.category, "kind": c.kind, "cost": c.cost,
                       "what": (c.doc or "").split("\n")[0][:160], "serial": c.serial}
                      for cid, c in sorted(reg.items())]
        chks = [c for c in all_checks if c["category"] not in ("load", "continuity")]
        by_kind = {}
        for c in all_checks:
            by_kind[c["kind"]] = by_kind.get(c["kind"], 0) + 1
        cat = {"generators": gens, "workflows": wfs, "checks": chks,
               "presets": PRESETS + scenarios.scenario_presets(), "scenario_matrix": scenarios.scenario_catalog(),
               "inventory": {"registered_checks": len(all_checks), "by_kind": by_kind, "checks": all_checks},
               "limits": {"max_duration_s": eng.MAX_DURATION_S, "max_warmup_s": eng.MAX_WARMUP_S, "max_wait_s": eng.MAX_WAIT_S,
                          "max_recovery_s": eng.MAX_RECOVERY_S,
                          "max_generators": 6, "max_workflows": 8, "max_checks": 10, "reps": [1, 5],
                          "intensity": "0.1–1.0: ≥0.75 the target's own level, 0.4–0.75 one level below, <0.4 small"}}
        _CATALOG.update(t=time.time(), v=cat)
    targets = []
    for name, (tname, lock, owner, level, max_rx) in eng.TARGETS.items():
        cfg = eng._target_cfg(name)
        meta = cfg.get("meta") or {}
        try:
            with open(owner) as source:
                holder = source.read().strip() or None
        except OSError:
            holder = None
        busy = holder is not None
        if name == "twin":
            g = eng._release_gate_waiting()
            if g and not holder:
                holder = f"release gate queued ({g})"
        hosts = len(meta.get("hosts_ssh") or []) or (1 if (meta.get("host_ssh") or meta.get("twin_host")) else 0)
        targets.append({"id": name, "giga_target": tname, "scale": level, "lock": lock, "holder": holder, "busy": busy,
                        "hosts": hosts, "cpus_note": {"twin": "1 host, 8 CPU, prod build", "lane": "2 hosts + own CP, prod build",
                                                      "dev": "Development, 2 hosts, shared with the team: small scale only"}[name],
                        "max_mix_rate_x": max_rx,
                        "queued": sum(1 for r in list_runs(200) if r["target"] == name and r["state"] in ("queued",) + ACTIVE)})
    cat["targets"] = targets
    cat["read_only"] = READ_ONLY
    cat["campaign"] = _campaign_inventory()
    cat["measurements"] = _measurement_inventory()
    import benchmark_inventory
    cat["benchmark"] = benchmark_inventory.inventory(ROOT, eng._load_all())
    return cat


# ============================================================================= scheduler

STOP_TIMEOUT_S = 600   # SIGINT -> cooldown + teardown + reap; SIGKILL after this (recovery reaps then)


def launch(rid, spec):
    if READ_ONLY:
        raise PermissionError("read-only API cannot launch runs")
    d = os.path.join(ROOT, rid)
    rt = (int(spec.get("wait_s", 1800)) + eng.MAX_BASELINE_S + int(spec.get("warmup_s", 30))
          + int(spec["duration_s"]) + int(spec.get("recovery_s", 0)) + 900)
    here = os.path.dirname(GIGA)   # the runner runs THIS checkout's code (a second instance runs its own)
    coordinator = spec.get("coordinator_unit")
    cmd = ["systemd-run", f"--unit=giga-loadlab-{rid}", "--collect",
           "--property=EnvironmentFile=-/etc/bench-suite.env",
           f"--setenv=GIGA_TARGETS={os.environ.get('GIGA_TARGETS', '/opt/giga/targets.json')}",
           "--setenv=GIGA_LOAD=1", "--setenv=PYTHONUNBUFFERED=1",
           f"--setenv=GIGA_LOADLAB_DIR={ROOT}",
           *([f"--setenv=GIGA_SOURCE_SHA256={os.environ['GIGA_SOURCE_SHA256']}"] if os.environ.get("GIGA_SOURCE_SHA256") else []),
           f"--property=RuntimeMaxSec={rt}", "--property=KillSignal=SIGINT", f"--property=TimeoutStopSec={STOP_TIMEOUT_S}",
           f"--property=WorkingDirectory={here}",
           *([f"--property=BindsTo={coordinator}", f"--property=After={coordinator}"] if coordinator else []),
           f"--property=StandardOutput=append:{d}/runner.log", f"--property=StandardError=append:{d}/runner.log",
           *(["/usr/bin/env", f"GIGA_SDK_DIR={os.environ['GIGA_SDK_DIR']}"] if os.environ.get("GIGA_SDK_DIR") else []),
           "/usr/bin/python3", "-u", GIGA, "loadlab-run", "--spec", f"{d}/spec.json", "--id", rid]
    r = subprocess.run(cmd, capture_output=True, text=True, timeout=30)
    st = _read(os.path.join(d, "status.json"), {}) or {}
    if r.returncode != 0:
        st.update(state="failed", error=f"systemd-run: {r.stderr.strip()[:300]}", ended=time.time())
    else:
        st.update(state="launching", launched=time.time())
    _write(os.path.join(d, "status.json"), st)


# Runs the scheduler has seen finished. A run never leaves done/failed/stopped, so a pass reads only the runs still
# queued or active. 2026-11-16 (the bench): every 2 s pass built a full record (status, spec, summary of the results)
# for each of the 300 newest runs, ~260 of them finished, and the PR-benchmark service burned 0.8 of a core idle (no
# run queued since 11-01) on the 4-vCPU box that drives every lane run.
_SCHED_FINAL = set()


def sched_runs(limit=300):
    """The newest `limit` runs not known finished, oldest first: {id, state, target, spec}. Finished ones are
    remembered and never read again."""
    ds = sorted((d for d in glob.glob(os.path.join(ROOT, "ll-*")) if os.path.isdir(d)), reverse=True)[:limit]
    out = []
    for d in reversed(ds):
        if d in _SCHED_FINAL:         # by path: a run id is unique only within its ROOT
            continue
        rid = os.path.basename(d)
        state = (status_of(rid) or {}).get("state")
        if state in FINAL:
            _SCHED_FINAL.add(d)
            continue
        spec = _read(os.path.join(ROOT, rid, "spec.json"), {}) or {}
        out.append({"id": rid, "state": state, "target": spec.get("target"), "spec": spec})
    return out


def schedule_once():
    if READ_ONLY:
        return
    with SCHED_LOCK:
        runs = sched_runs(300)  # oldest first, finished runs left out
        active = {r["target"] for r in runs if r["state"] in ACTIVE}
        coordinators = {}
        for r in runs:
            if r["state"] != "queued":
                continue
            spec = r["spec"]
            if not spec:
                continue
            coordinator = spec.get("coordinator_unit")
            if coordinator:
                if coordinator not in coordinators:
                    coordinators[coordinator] = _coordinator_active(coordinator)
                if coordinators[coordinator] is False:
                    path = os.path.join(ROOT, r["id"], "status.json")
                    status = _read(path, {}) or {}
                    if status.get("state") == "queued":
                        status.update(state="stopped", ended=time.time(),
                                      error="coordinator ended before this run started")
                        _write(path, status)
                    continue
                if coordinators[coordinator] is not True:
                    continue
            if r["target"] not in active:
                launch(r["id"], spec)
                active.add(r["target"])


# ============================================================================= recovery

RECOVER_EVERY_S, RECOVER_RETRY_S = 30, 600


def _owner_stale(rid, owner):
    """Drop the target's owner file if it still names this run's dead runner (a SIGKILLed runner
    never ran release(); the kernel freed its flock, the file kept saying 'held by')."""
    try:
        txt = open(owner).read().strip()
    except OSError:
        return
    if not txt.startswith(f"loadlab-{rid} "):
        return
    try:
        os.kill(int(txt.split("pid=")[1].split()[0]), 0)
        return   # the runner is still alive
    except ProcessLookupError:
        pass     # dead: the file lies
    except (IndexError, ValueError, PermissionError):
        return
    try:
        os.remove(owner)
    except OSError:
        pass


def recover_once(now=None):
    """Sweep, once more, every finished run whose runner has exited and that no post-exit sweep
    has proven clean yet (status.after_exit.done). Covers each end path: a runner that finished
    its own cleanup (stragglers its daemon threads made), a stop that outran TimeoutStopSec, a
    SIGKILL / OOM / reboot (status_of turns such a run 'failed'), and runs that were in flight
    while this API was down. A run that never created anything is marked clean without a call."""
    if READ_ONLY:
        return []
    now = now or time.time()
    done = []
    for r in list_runs(300):
        rid, state = r["id"], r["state"]
        if state not in FINAL:
            continue
        d = run_dir(rid)
        st = _read(os.path.join(d, "status.json"), {}) or {}
        ae = st.get("after_exit") or {}
        if ae.get("done") or (ae and now - (ae.get("at") or 0) < RECOVER_RETRY_S):
            continue
        if _unit_active(rid):
            continue   # the runner is still in its own cooldown/cleanup
        spec = _read(os.path.join(d, "spec.json"), {}) or {}
        tgt = eng.TARGETS.get(spec.get("target") or st.get("target") or "")
        if tgt:
            _owner_stale(rid, tgt[2])
        if not st.get("org_keys") and not st.get("started"):
            st["after_exit"] = {"by": "recovery", "at": round(now, 1), "leaked": 0, "swept": 0, "done": True,
                                "note": "never started: nothing was created"}
            _write(os.path.join(d, "status.json"), st)
            summary = summary_of(rid, st)
            _write(os.path.join(d, "summary.json"), summary)
            st["summary"] = eng._short(summary)
            _write(os.path.join(d, "status.json"), st)
            continue
        try:
            res = eng.reap_run(d, by="recovery", settle_s=300)
        except Exception as e:  # noqa: BLE001 — retried after RECOVER_RETRY_S
            st["after_exit"] = {"by": "recovery", "at": round(now, 1), "error": f"{type(e).__name__}: {str(e)[:200]}",
                                "attempts": int(ae.get("attempts") or 0) + 1}
            st["after_exit"]["done"] = st["after_exit"]["attempts"] >= 3
            _write(os.path.join(d, "status.json"), st)
            summary = summary_of(rid, st)
            _write(os.path.join(d, "summary.json"), summary)
            st["summary"] = eng._short(summary)
            _write(os.path.join(d, "status.json"), st)
            continue
        audit(action="recover", id=rid, state=state, leaked=res.get("leaked"), swept=res.get("swept"))
        print(f"[loadlab] recovered {rid} ({state}): swept {res.get('swept')}, leaked {res.get('leaked')}", flush=True)
        done.append((rid, res))
    return done


def recoverer():
    while True:
        try:
            recover_once()
        except Exception as e:  # noqa: BLE001 — never let recovery die
            print(f"[loadlab] recovery: {type(e).__name__}: {e}", flush=True)
        time.sleep(RECOVER_EVERY_S)


def scheduler():
    while True:
        try:
            schedule_once()
        except Exception as e:  # noqa: BLE001 — never let the scheduler die
            print(f"[loadlab] scheduler: {type(e).__name__}: {e}", flush=True)
        time.sleep(2)


def new_id():
    return time.strftime("ll-%Y%m%dT%H%M%S", time.gmtime()) + "-" + secrets.token_hex(2)


# ============================================================================= compare

def compare(a, b):
    states = [status_of(rid) or {} for rid in (a, b)]
    sa = summary_of(a, states[0])
    sb = summary_of(b, states[1])
    if not sa or not sb:
        return None
    la, lb = sa.get("load") or {}, sb.get("load") or {}
    delta = {"achieved_ops_s": _d(la.get("achieved_ops_s"), lb.get("achieved_ops_s")),
             "shed_pct": _d(la.get("shed_pct"), lb.get("shed_pct")), "err_pct": _d(la.get("err_pct"), lb.get("err_pct")),
             "host_cpu_peak": _d((sa.get("peaks") or {}).get("host_cpu"), (sb.get("peaks") or {}).get("host_cpu")),
             "cp_health_ms_peak": _d((sa.get("peaks") or {}).get("cp_health_ms"), (sb.get("peaks") or {}).get("cp_health_ms")),
             "state_loss": _d(sa.get("state_loss"), sb.get("state_loss"))}
    ops = set(la.get("p99_ms") or {}) | set(lb.get("p99_ms") or {})
    delta["p99_ms"] = {op: _d((la.get("p99_ms") or {}).get(op), (lb.get("p99_ms") or {}).get(op)) for op in sorted(ops)}
    wf = set(sa.get("grades") or {}) | set(sb.get("grades") or {})
    delta["grades"] = {r: [(sa.get("grades") or {}).get(r), (sb.get("grades") or {}).get(r)] for r in sorted(wf)}
    records = [{"id": rid, "state": state.get("state"),
                "spec": _read(os.path.join(run_dir(rid), "spec.json"), {}) if run_dir(rid) else {},
                "summary": summary} for rid, state, summary in zip((a, b), states, (sa, sb))]
    return {"a": sa, "b": sb, "delta": delta,
            "comparison": scenarios.comparison_eligibility(records)}


def _d(x, y):
    return round(y - x, 3) if isinstance(x, (int, float)) and isinstance(y, (int, float)) else None


# ============================================================================= HTTP

class Bucket:
    def __init__(self, rate, burst):
        self.rate, self.burst = rate, burst
        self.state = {}
        self.lock = threading.Lock()

    def take(self, key, n=1.0):
        now = time.time()
        with self.lock:
            tokens, t = self.state.get(key, (self.burst, now))
            tokens = min(self.burst, tokens + (now - t) * self.rate)
            if tokens < n:
                self.state[key] = (tokens, now)
                return False
            self.state[key] = (tokens - n, now)
            return True


READS = Bucket(20.0, 60.0)
WRITES = Bucket(6 / 60.0, 6.0)


class Handler(BaseHTTPRequestHandler):
    server_version = "giga-loadlab/1"
    token = ""

    def log_message(self, fmt, *args):  # quiet: the audit log records writes
        pass

    def _send(self, code, obj, extra=None):
        body = json.dumps(obj, default=str).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def _ip(self):
        return self.client_address[0]

    def _auth(self):
        h = self.headers.get("Authorization", "")
        ok = h.startswith("Bearer ") and Handler.token and hmac.compare_digest(h[7:].strip(), Handler.token)
        if not ok:
            self._send(401, {"error": "unauthorized", "code": "unauthorized"})
        return ok

    def _route(self):
        u = urllib.parse.urlparse(self.path)
        return u.path.rstrip("/") or "/", {k: v[-1] for k, v in urllib.parse.parse_qs(u.query).items()}

    def do_GET(self):  # noqa: N802
        path, q = self._route()
        if path == "/health":
            return self._send(200, {"ok": True})
        if not self._auth():
            return
        if not READS.take(self._ip()):
            return self._send(429, {"error": "rate_limited", "code": "rate_limited"}, {"Retry-After": "1"})
        try:
            if path == "/v1/catalog":
                return self._send(200, catalog())
            if path == "/v1/benchmark/plan":
                return self._send(200, benchmark_plan.plan([f for f in q.get("feature", "").split(",") if f]))
            if path == "/v1/benchmark/runtime":
                if READ_ONLY:
                    return self._send(403, {"error": "read-only viewer never probes the SUT", "code": "read_only"})
                return self._send(200, benchmark_runtime(q.get("target", "lane")))
            if path in ("/v1/benchmark/variations", "/v1/benchmark/cases"):
                offset, limit = max(0, int(q.get("offset", 0))), min(100, max(1, int(q.get("limit", 32))))
                if path.endswith("/variations"):
                    return self._send(200, {"catalog": variations.catalog(), "variations": list(variations.iter_variations(start=offset, stop=min(variations.PAYLOAD_COUNT, offset + limit))),
                                            "offset": offset, "limit": limit, "total": variations.PAYLOAD_COUNT})
                rows = dynamic_cases.catalog()
                features = set(filter(None, q.get("feature", "").split(",")))
                if features:
                    rows = [row for row in rows if row["feature_id"] in features]
                return self._send(200, {"case_set": dynamic_cases.metadata(), "cases": rows[offset:offset + limit],
                                        "offset": offset, "limit": limit, "total": len(rows)})
            if path.startswith("/v1/benchmark/pins/"):
                pin = benchmark_receipts.load_pin(ROOT, path.rsplit("/", 1)[1])
                return self._send(200, {**{key: value for key, value in pin.items() if key != "reference"},
                                        "submissions": benchmark_receipts.submissions(ROOT, pin)})
            if path.startswith("/v1/benchmark/decisions/"):
                identifier = path.rsplit("/", 1)[1]
                if not re.fullmatch(r"bd-[0-9]{20}-[0-9a-f]{8}", identifier):
                    raise ValueError("invalid recorded decision ID")
                record = _read(os.path.join(ROOT, "benchmarks", "decisions", identifier + ".json"))
                return self._send(200, record) if record else self._send(404, {"error": "decision unavailable", "code": "not_found"})
            if path == "/v1/runs":
                return self._send(200, {"runs": list_runs(min(200, int(q.get("limit", 50))))})
            if path == "/v1/compare":
                c = compare(q.get("a", ""), q.get("b", ""))
                return self._send(200, c) if c else self._send(404, {"error": "both runs need a summary", "code": "not_found"})
            parts = path.split("/")
            if len(parts) >= 4 and parts[1] == "v1" and parts[2] == "runs":
                rid = parts[3]
                d = run_dir(rid)
                if not d:
                    return self._send(404, {"error": "no such run", "code": "not_found"})
                since = float(q.get("since", 0) or 0)
                if len(parts) == 4:
                    st = status_of(rid) or {}
                    return self._send(200, {**st, "spec": _read(os.path.join(d, "spec.json")),
                                            "summary": summary_of(rid, st)})
                if len(parts) == 5 and parts[4] == "cases":
                    bank = _read(os.path.join(d, "dynamic-cases.json"))
                    return self._send(200, bank) if bank else self._send(404, {"error": "native case evidence unavailable", "code": "not_found"})
                if parts[4] == "series":
                    return self._send(200, {"id": rid, "points": tail_jsonl(os.path.join(d, "series.jsonl"), since),
                                            "state": (status_of(rid) or {}).get("state"), "now": time.time()})
                if parts[4] == "events":
                    return self._send(200, {"id": rid, "events": tail_jsonl(os.path.join(d, "events.jsonl"), since),
                                            "now": time.time()})
            return self._send(404, {"error": "no such route", "code": "not_found"})
        except ValueError as e:
            return self._send(400, {"error": str(e), "code": "invalid_request"})
        except Exception as e:  # noqa: BLE001
            return self._send(500, {"error": f"{type(e).__name__}: {str(e)[:200]}", "code": "internal"})

    def do_POST(self):  # noqa: N802
        path, _ = self._route()
        if not self._auth():
            return
        if READ_ONLY:
            return self._send(403, {"error": "API is read-only", "code": "read_only"})
        if not WRITES.take(self._ip()):
            return self._send(429, {"error": "rate_limited", "code": "rate_limited"}, {"Retry-After": "10"})
        try:
            n = int(self.headers.get("Content-Length") or 0)
            if n > 64 * 1024:
                return self._send(413, {"error": "spec too large", "code": "payload_too_large"})
            body = json.loads(self.rfile.read(n) or b"{}") if n else {}
        except ValueError:
            return self._send(400, {"error": "body must be JSON", "code": "bad_request"})
        if not isinstance(body, dict):
            return self._send(400, {"error": "body must be a JSON object", "code": "bad_request"})
        try:
            if path == "/v1/benchmark/pins":
                runtime = benchmark_runtime()
                if not runtime["runtime_identity"] or runtime["runtime_identity"] != body.get("candidate_runtime_identity"):
                    raise ValueError("candidate pin must match the currently observed configured runtime")
                pin = benchmark_receipts.create_pin(ROOT, body.get("reference_run_ids"), body.get("candidate_runtime_identity"), body.get("feature_ids", []))
                return self._send(201, {key: value for key, value in pin.items() if key != "reference"})
            if path == "/v1/benchmark/decisions":
                return self._send(201, benchmark_receipts.decide(ROOT, body.get("pin_id"), body.get("manifest_sha256"), body.get("candidate_run_ids")))
            if path == "/v1/runs":
                try:
                    clean, warn = eng.validate(body)
                except eng.SpecError as e:
                    audit(ip=self._ip(), action="start", ok=False, error=str(e), target=(body or {}).get("target"))
                    return self._send(400, {"error": str(e), "code": "invalid_spec"})
                rid = new_id()
                try:
                    benchmark_receipts.claim_submission(ROOT, clean, rid)
                except FileExistsError:
                    return self._send(409, {"error": "this pinned load already has its immutable candidate attempt; inspect stored submissions", "code": "cohort_already_submitted"})
                d = os.path.join(ROOT, rid)
                os.makedirs(d, exist_ok=True)
                _write(os.path.join(d, "spec.json"), clean)
                _write(os.path.join(d, "status.json"), {"id": rid, "state": "queued", "created": time.time(), "warnings": warn,
                                                         "target": clean["target"]})
                audit(ip=self._ip(), action="start", ok=True, id=rid, target=clean["target"], label=clean.get("label"),
                      load=[e["gen"] for e in clean["load"]], workflows=clean["workflows"], checks=clean["checks"])
                threading.Thread(target=schedule_once, daemon=True).start()
                return self._send(201, {"id": rid, "state": "queued", "warnings": warn, "spec": clean})
            parts = path.split("/")
            if len(parts) == 5 and parts[1] == "v1" and parts[2] == "runs" and parts[4] == "stop":
                rid = parts[3]
                d = run_dir(rid)
                if not d:
                    return self._send(404, {"error": "no such run", "code": "not_found"})
                # Serialize cancellation with the scheduler's queued snapshot
                # and launch. An accepted queued stop must not launch afterward.
                with SCHED_LOCK:
                    st = status_of(rid) or {}
                    state = st.get("state")
                    audit(ip=self._ip(), action="stop", id=rid, state=state)
                    if state == "queued":
                        state = "stopped"
                        st.update(state=state, ended=time.time(), error="stopped before it started")
                        _write(os.path.join(d, "status.json"), st)
                if state in FINAL:
                    return self._send(200, {"id": rid, "state": state})
                subprocess.run(["systemctl", "kill", "--signal=SIGINT", f"giga-loadlab-{rid}.service"],
                               capture_output=True, text=True, timeout=30)
                return self._send(202, {"id": rid, "state": "stopping"})
            return self._send(404, {"error": "no such route", "code": "not_found"})
        except ValueError as e:
            return self._send(400, {"error": str(e), "code": "invalid_request"})
        except Exception as e:  # noqa: BLE001
            return self._send(500, {"error": f"{type(e).__name__}: {str(e)[:200]}", "code": "internal"})


def ensure_token():
    if READ_ONLY:
        with open(TOKEN_FILE) as source:
            token = source.read().strip()
        if not token:
            raise ValueError("read-only API requires a nonempty existing token file")
        return token
    if not os.path.exists(TOKEN_FILE):
        os.makedirs(os.path.dirname(TOKEN_FILE), exist_ok=True)
        fd = os.open(TOKEN_FILE, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w") as fh:
            fh.write(secrets.token_urlsafe(32) + "\n")
    os.chmod(TOKEN_FILE, 0o600)
    with open(TOKEN_FILE) as source:
        return source.read().strip()


def main():
    global READ_ONLY
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=int(os.environ.get("GIGA_LOADLAB_PORT", "8090")))
    ap.add_argument("--bind", default=os.environ.get("GIGA_LOADLAB_BIND", "0.0.0.0"))
    ap.add_argument("--read-only", action="store_true", help="serve existing evidence without writes, scheduling or recovery")
    a = ap.parse_args()
    READ_ONLY = a.read_only
    if READ_ONLY:
        if not os.path.isdir(ROOT):
            ap.error("read-only API requires an existing GIGA_LOADLAB_DIR")
    else:
        os.makedirs(ROOT, exist_ok=True)
    Handler.token = ensure_token()
    if not READ_ONLY:
        threading.Thread(target=recoverer, daemon=True).start()   # first pass at startup: runs that died with us
        threading.Thread(target=scheduler, daemon=True).start()
    srv = ThreadingHTTPServer((a.bind, a.port), Handler)
    srv.daemon_threads = True
    print(f"[loadlab] listening on {a.bind}:{a.port}, runs in {ROOT}", flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()
