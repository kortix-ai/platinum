#!/usr/bin/env python3
"""Rate a candidate through the exam (evalspec.py) and put it on the leaderboard.

A candidate is a spec, whoever produced it (an agent swarm, the Codex proposer,
a human, a branch):

  {"id": "bench-autoeng-57b2798", "producer": "claude", "ref": "bench/autoeng",
   "sha": "57b2798…", "pr": null, "binary": "/root/cand/<id>/host-agent",
   "env": {"PT_TEMPLATE_COMPACTION": "1"}, "app_config": {}, "note": "…"}

`binary` is a host-agent built on the bench CP (submit.sh does that from a git
ref); `env` goes into a systemd drop-in, and `app_config` into the bench CP's live
config, both for arm B only. `template_overlay` ({guest path: file on the CP},
e.g. /sbin/pt-init and /usr/local/bin/invm-agent) is written into the twin's
template for arm B, `base_template_overlay` for arm A: guest-side candidates. Arm A is prod's agent
(/usr/local/bin/host-agent.orig) with nothing set, or, when the spec names a
`base_binary`, the candidate's own base: then the score is the patch alone,
not the patch plus whatever its base differs from prod by.

Blocks run ABBA… under the exam's profile. Each block starts from a pristine
template plus warm-up creates (so one-time template work lands before measuring)
and runs the twin preflight; a drifted twin makes the whole rating INVALID rather
than a wrong number. At the end prod's agent, config and template are restored.

  python3 rate.py rate --spec queue/<id>.json [--profile default] [--blocks 4]
  python3 rate.py queue            # rate the oldest queued spec if the twin is free
  python3 rate.py import-ab /root/ab_branch.jsonl --spec spec.json
  python3 rate.py rebuild          # re-sort leaderboard.json from leaderboard.jsonl
"""
from __future__ import annotations

import argparse
import calendar
import datetime as dt
import fcntl
import glob
import hashlib
import json
import math
import os
import re
import shutil
import subprocess
import sys
import time
import uuid

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "ascent"))
sys.path.insert(0, HERE)
from ascent.adapters.platinum_live import BenchTarget, apply_app_config, one_task, read_app_config, wait_idle  # noqa: E402
import evalspec  # noqa: E402
import suite  # noqa: E402
import twin  # noqa: E402

STATE = os.environ.get("RATE_STATE", "/var/lib/bench-suite")
LB_JSONL, LB_JSON = f"{STATE}/leaderboard.jsonl", f"{STATE}/leaderboard.json"
SUITE_LEDGER = os.environ.get("SUITE_LEDGER", f"{STATE}/suite.jsonl")


def suite_rows():
    try:
        with open(SUITE_LEDGER) as source:
            return [json.loads(line) for line in source if line.strip()]
    except OSError:
        return []
QUEUE = f"{STATE}/queue"
STATUS = f"{STATE}/rate-status.json"  # what the runner is doing right now (the panel's "now" line)
LOCK = "/run/bench-twin.lock"
TPL_FILE = "/var/platinum/data/templates/kortix-twin/rootfs.ext4"
DROPIN = "/etc/systemd/system/platinum-host-agent.service.d/bench-arm.conf"
CAND_BIN = "/usr/local/bin/host-agent.cand"
BASE_BIN = "/usr/local/bin/host-agent.base"  # the candidate's own base, when the spec names one
# Minutes per scenario on the twin, for the "will this collide with the suite" check.
EST_MIN = {"solo": 1.7, "burst4": 1.5, "hotgate": 3.0, "churn": 2.7, "burst6": 1.8, "churn2x": 3.0, "resume": 4.5, "resume_remote": 9.0}
SUITE_HOURS = range(0, 24, 3)  # bench-suite.timer: *-*-* 00/3:15:00
ENV_KEY = re.compile(r"^[A-Z][A-Z0-9_]{0,63}$")
ENV_VAL = re.compile(r"^[A-Za-z0-9_.,:/=+-]{0,256}$")


def sh(cmd, timeout=180):
    return twin.ssh("epyc", cmd, timeout=timeout)


GIGA_SLOTS = ((1, 5), (7, 5), (13, 5), (19, 5))  # giga-bench.timer: the full giga eval twin run (verify/giga)


def next_suite_slot(now):
    """The next time the twin is reserved: a suite run (00/3:15) or a giga eval run
    (01/07/13/19:05). A rating starts only if a block pair fits before it."""
    slots = []
    for d in range(2):
        day = (now + dt.timedelta(days=d)).date()
        slots += [dt.datetime(day.year, day.month, day.day, h, 15, tzinfo=dt.timezone.utc) for h in SUITE_HOURS]
        slots += [dt.datetime(day.year, day.month, day.day, h, m, tzinfo=dt.timezone.utc) for h, m in GIGA_SLOTS]
    nxt = sorted(s for s in slots if s > now)
    return nxt[0] if nxt else now + dt.timedelta(hours=3)


SUITE_MAX_GAP_H = 9    # the A/A suite runs every 3 h; 3 missed slots in a row = starved
GIGA_MAX_GAP_H = 12    # the giga twin run is every 6 h; 2 missed = starved


def starved_runs(now):
    """The twin's own regression runs that fix ratings have crowded out for too long."""
    out = []
    try:
        last = json.loads(open(SUITE_LEDGER).read().strip().splitlines()[-1]).get("ts") or 0
        if (now.timestamp() - last) / 3600 > SUITE_MAX_GAP_H:
            out.append(f"suite last ran {(now.timestamp() - last) / 3600:.0f} h ago")
    except (OSError, IndexError, ValueError):
        pass
    try:
        run = json.load(open(f"{STATE}/giga-report-bench.json"))["scorecard"]["run"]
        t0 = calendar.timegm(time.strptime(run[:15], "%Y%m%dT%H%M%S"))
        if (now.timestamp() - t0) / 3600 > GIGA_MAX_GAP_H:
            out.append(f"giga bench last ran {(now.timestamp() - t0) / 3600:.0f} h ago")
    except (OSError, KeyError, ValueError, TypeError):
        pass
    return out


META_EVAL_EVERY_H = 24


def meta_eval_due():
    """True when no red-team rating has been published in the last META_EVAL_EVERY_H hours."""
    last = 0.0
    try:
        for line in open(LB_JSONL):
            try:
                e = json.loads(line)
            except ValueError:
                continue
            if str(e.get("id", "")).startswith("redteam-"):
                last = max(last, float(e.get("ts") or 0))
    except OSError:
        return False
    return time.time() - last > META_EVAL_EVERY_H * 3600


def estimate_min(profile, blocks):
    giga = (2 * GIGA_MIN + (2 * CONT_MIN if GIGA_CONT else 0.0)) if os.path.exists(GIGA) else 0.0  # one giga pass per arm
    return blocks * (sum(EST_MIN[s] for s in evalspec.PROFILES[profile]) + 1.5) + 3 + giga


def check_spec(spec):
    if not re.match(r"^[a-z0-9][a-z0-9._-]{0,63}$", spec.get("id", "")):
        raise ValueError(f"bad candidate id {spec.get('id')!r}")
    for k, v in (spec.get("env") or {}).items():
        if not ENV_KEY.match(k) or not ENV_VAL.match(str(v)):
            raise ValueError(f"bad env {k}={v!r}")
    for key in ("binary", "base_binary"):
        if spec.get(key) and not os.path.isfile(spec[key]):
            raise ValueError(f"{key} {spec[key]} not found on the bench CP")
    for key in ("template_overlay", "base_template_overlay"):
        for dst, src in (spec.get(key) or {}).items():
            if not os.path.isfile(src):
                raise ValueError(f"{key} {dst} <- {src} not found on the bench CP")


def arm_on(t, arm, spec, saved_cfg):
    if arm == "A":
        base = BASE_BIN if spec.get("base_binary") else "/usr/local/bin/host-agent.orig"
        sh(f"sudo -n rm -f {DROPIN} && sudo -n systemctl daemon-reload && "
           f"sudo -n install -m755 {base} /usr/local/bin/host-agent")
        if spec.get("app_config"):
            apply_app_config(t, {k: saved_cfg[k] for k in spec["app_config"]})
    else:
        binary = CAND_BIN if spec.get("binary") else "/usr/local/bin/host-agent.orig"
        env = spec.get("env") or {}
        body = "[Service]\\n" + "".join(f"Environment={k}={v}\\n" for k, v in env.items())
        sh(f"sudo -n mkdir -p {os.path.dirname(DROPIN)} && printf '{body}' | sudo -n tee {DROPIN} >/dev/null && "
           f"sudo -n systemctl daemon-reload && sudo -n install -m755 {binary} /usr/local/bin/host-agent")
        if spec.get("app_config"):
            apply_app_config(t, spec["app_config"])
    sh("sudo -n systemctl restart platinum-host-agent")
    time.sleep(12)
    wait_idle(t, timeout_s=120)
    return sh("md5sum /usr/local/bin/host-agent | cut -c1-12").strip()


def apply_overlay(files):
    """Write guest files into the twin's template rootfs (a guest-side candidate:
    pt-init, invm-agent, …). The template is idle here (warm-ups done, no create in
    flight), clones are reflinks so existing ones are untouched, and the next
    create sees a new template identity, so the one-time template jobs (journal,
    pre-grown variant) redo themselves. Returns {guest path: written sha matches}."""
    import hashlib
    sh("sudo -n rm -rf /tmp/ratetpl && mkdir -p /tmp/ratetpl")
    want, cmds = {}, []
    for i, (dst, src) in enumerate(sorted(files.items())):
        if not re.match(r"^/[A-Za-z0-9._/-]+$", dst) or ".." in dst:
            raise ValueError(f"bad overlay path {dst!r}")
        want[dst] = hashlib.sha256(open(src, "rb").read()).hexdigest()
        subprocess.run(["scp", "-q", "-i", twin.KEY, src, f"{twin.HOSTS['epyc']}:/tmp/ratetpl/f{i}"], check=True)
        cmds.append(f"install -D -m 0755 /tmp/ratetpl/f{i} /mnt/ratetpl{dst}")
    sh("sudo -n sh -c 'set -e; mkdir -p /mnt/ratetpl; mount -o loop " + TPL_FILE + " /mnt/ratetpl; "
       + "; ".join(cmds) + "; sync; umount /mnt/ratetpl' && rm -rf /tmp/ratetpl", timeout=300)
    got = {}
    for dst, sha in want.items():
        out = sh(f"sudo -n debugfs -R 'cat {dst}' {TPL_FILE} 2>/dev/null | sha256sum | cut -c1-64").strip()
        got[dst] = out == sha
    if not all(got.values()):
        raise RuntimeError(f"template overlay did not land: {got}")
    return got


def fresh_template(t, label, overlay=None):
    sh(f"sudo -n sh -c 'rm -f {TPL_FILE} {TPL_FILE}.manifest-etag {TPL_FILE}.manifest-sha256 "
       f"{TPL_FILE}.prepared.tmp {TPL_FILE}.grown-* {TPL_FILE}.compact*'")
    outs, landed = [], None
    w = one_task(t, suite.TPL, *suite.SHAPE, f"rate-{label}-warm0", hold_s=1.0, ready_timeout=240.0, retries=8)
    outs.append(w.get("outcome"))
    time.sleep(25)  # one-time template jobs (compaction, journal, variant) land after the first create
    if overlay:
        wait_idle(t)
        landed = apply_overlay(overlay)
        for i in (1, 2):  # the overlaid template's own one-time jobs
            w = one_task(t, suite.TPL, *suite.SHAPE, f"rate-{label}-warmov{i}", hold_s=1.0, ready_timeout=240.0, retries=8)
            outs.append(w.get("outcome"))
            time.sleep(15)
    w = one_task(t, suite.TPL, *suite.SHAPE, f"rate-{label}-warm1", hold_s=1.0, ready_timeout=240.0, retries=8)
    outs.append(w.get("outcome"))
    time.sleep(5)
    return outs if overlay is None else {"warm": outs, "overlay": landed}


GIGA = os.environ.get("GIGA_PY", "/opt/giga/giga.py")
GIGA_MIN = 10.0  # minutes per giga correctness pass (light + heavy), counted once per arm in estimate_min


def _reserve_arm_file(path):
    """Each invocation owns new evidence; a retry cannot replace an observation."""
    os.makedirs(STATE, exist_ok=True)
    try:
        with open(path, "x"):
            pass
    except FileExistsError:
        return "arm evidence already exists; refusing to reuse or overwrite it"
    return None


def _arm_results(path):
    """Read one declared run, retaining failures even in incomplete/duplicate output."""
    records, errors = [], []
    try:
        with open(path) as source:
            for line in source:
                if not line.strip():
                    continue
                try:
                    row = json.loads(line)
                    if not isinstance(row, dict):
                        raise ValueError("record is not an object")
                    records.append(row)
                except ValueError as e:
                    errors.append(f"malformed arm record: {e}")
    except OSError as e:
        return {}, [f"arm results unavailable: {e}"]
    headers = [r for r in records if r.get("header")]
    if len(headers) != 1:
        errors.append("arm output must contain exactly one run header")
    header = headers[0] if headers else {}
    checks = header.get("checks")
    if (not header.get("run") or header.get("target") != "bench"
            or not isinstance(checks, list) or not checks
            or any(not isinstance(c, str) or not c for c in checks)
            or len(set(checks)) != len(checks)):
        errors.append("missing or invalid bench run/check identity")
        checks = []
    results = {}
    for row in records:
        if row.get("header"):
            continue
        check = row.get("check")
        if not isinstance(check, str) or not check:
            errors.append("arm result has no check identity")
            continue
        if row.get("run") != header.get("run") or check not in checks:
            errors.append(f"unexpected run/check identity: {check}")
            continue
        if row.get("status") not in ("pass", "fail", "error", "skip"):
            errors.append(f"invalid check status: {check}")
        if check in results:
            errors.append(f"duplicate check result: {check}")
            if results[check].get("status") in ("fail", "error"):
                continue
        results[check] = row
    missing = set(checks) - results.keys()
    if missing:
        errors.append("missing declared checks: " + ", ".join(sorted(missing)))
    return results, errors


def giga_correctness(label, checks=None):
    """Run once against the installed arm; incomplete evidence never clears a gate."""
    if not os.path.exists(GIGA):
        return {"_error": "giga correctness runner is not installed"}
    out = f"{STATE}/giga-{label}.jsonl"
    error = _reserve_arm_file(out)
    if error:
        return {"_error": error}
    try:
        sel = ["--check", ",".join(checks)] if checks else []
        completed = subprocess.run(
            ["python3", GIGA, "run", "--target", "bench", "--only", "correctness", "--cost", "light,heavy",
             "--parallel", "2", *sel, "--out", out], timeout=2400, capture_output=True, text=True)
        if completed.returncode:
            error = f"giga correctness runner exited {completed.returncode}"
    except subprocess.TimeoutExpired:
        error = "giga correctness timed out (40 min)"
    except OSError as e:
        error = f"giga correctness runner unavailable: {e}"
    result = giga_arm_file(label)
    if error:
        result["_error"] = "; ".join(filter(None, (result.get("_error"), error)))
    return result


def _clip(d, head=140, tail=200):
    """Head AND tail: a traceback's last line is where the cause is (an SDK's '-> 503 no capacity'
    sat past a 300-char head cut, so a capacity refusal read as a broken check, #1651)."""
    return d if len(d) <= head + tail + 5 else d[:head] + " … " + d[-tail:]


def giga_arm_file(label):
    """Read a single immutable arm observation, never select a later successful run."""
    rows, errors = _arm_results(f"{STATE}/giga-{label}.jsonl")
    result = {check: {"status": row.get("status"), "detail": _clip(str(row.get("detail") or ""))}
              for check, row in rows.items()}
    if errors:
        result["_error"] = "; ".join(errors)
    return result




# Continuity release gate (verify/giga/CONTINUITY.md): the release subset of the workflow × load
# matrix, once per arm. Off until its wall time on the twin is measured (GIGA_CONTINUITY_GATE=1).
GIGA_CONT = os.environ.get("GIGA_CONTINUITY_GATE") == "1"
CONT_MIN = float(os.environ.get("GIGA_CONT_MIN", "20"))
CONT_ROWS = os.environ.get("GIGA_CONT_GATE_ROWS", "W1,W5,W6,W7,W8")
CONT_COLS = os.environ.get("GIGA_CONT_GATE_COLS", "C1,C2,C3,C6")


def _continuity_cells():
    rows = [r.strip() for r in CONT_ROWS.split(",") if r.strip()]
    cols = ["C0"] + [c.strip() for c in CONT_COLS.split(",") if c.strip() and c.strip() != "C0"]
    return {f"{r}|{c}" for r in rows for c in cols}


def giga_continuity(label):
    """{cell: grade} of the continuity release subset on the twin as it is now (this arm), plus
    "_severity1" (state losses) and "_error". An unavailable enabled gate is unproven."""
    if not os.path.exists(GIGA):
        return {"_error": "continuity gate requested but giga is not installed"}
    out = f"{STATE}/giga-cont-{label}.jsonl"
    error = _reserve_arm_file(out)
    if error:
        return {"_error": error}
    completed = None
    env = dict(os.environ, GIGA_CONTINUITY="1", GIGA_CONT_ROWS=CONT_ROWS, GIGA_CONT_COLS=CONT_COLS,
               GIGA_CONT_REPS=os.environ.get("GIGA_CONT_GATE_REPS", "3"),
               GIGA_CONT_SLICE_S=os.environ.get("GIGA_CONT_GATE_SLICE_S", "30"))
    try:
        completed = subprocess.run(["python3", GIGA, "run", "--target", "bench", "--check", "continuity.matrix", "--cost", "heavy",
                                   "--out", out], timeout=CONT_MIN * 60 * 1.5, capture_output=True, text=True, env=env)
    except subprocess.TimeoutExpired:
        error = f"continuity matrix timed out ({CONT_MIN * 1.5:.0f} min)"
    except OSError as e:
        error = f"continuity runner unavailable: {e}"
    results, errors = _arm_results(out)
    try:
        result = results["continuity.matrix"]
        m = result["metrics"]["continuity"]
        got = {k: v.get("grade", "?") for k, v in m["cells"].items()}
    except (KeyError, TypeError, AttributeError) as e:
        return {"_error": f"continuity produced no valid matrix: {e}"}
    for cell in _continuity_cells():
        got.setdefault(cell, "?")
    got["_severity1"] = m.get("severity1") or []
    got["_reasons"] = {k: (v.get("reasons") or [])[:2] for k, v in m["cells"].items()}
    if not completed or completed.returncode or result.get("status") != "pass":
        errors.append(f"continuity runner/check did not pass (exit {getattr(completed, 'returncode', None)}, status {result.get('status')})")
    if error:
        errors.append(error)
    if errors:
        got["_error"] = "; ".join(errors)
    return got


def continuity_row(i, a, b):
    """Only complete evidence can clear the gate. A proven candidate failure stays visible
    even when its baseline or another cell is unproven."""
    cells = sorted(_continuity_cells() | {c for c in a.keys() | b.keys() if not c.startswith("_")})
    broke = [c for c in cells if b.get(c) == "✗" and a.get(c) != "✗"]
    pre = [c for c in cells if b.get(c) == "✗" and a.get(c) == "✗"]
    sev = list(b.get("_severity1") or [])
    why = b.get("_reasons") or {}
    unproven = [f"{arm}:{c.replace('|', '×')}" for arm, result in (("A", a), ("B", b))
                for c in cells if result.get(c) not in ("✓", "~", "✗")]
    errors = [str(result["_error"]) for result in (a, b) if result.get("_error")]
    invalid = errors + (["unproven continuity cells: " + ", ".join(unproven)] if unproven else [])
    if not cells:
        invalid.append("no continuity cells requested")
    return {"block": i, "arm": "B", "scenario": "giga_continuity", "n": len(cells),
            "verified": sum(b.get(c) in ("✓", "~") for c in cells),
            "continuity_broken": [{"cell": c.replace("|", "×"), "baseline": a.get(c), "why": why.get(c)} for c in broke],
            "continuity_preexisting": [c.replace("|", "×") for c in pre], "continuity_severity1": sev,
            "continuity_unproven": unproven, "giga_error": "; ".join(errors) or None,
            "units": [], "samples": [], "stat": None,
            "invalid": "; ".join(invalid) if invalid and not (broke or sev) else None}


GIGA_FLAKY = os.environ.get("GIGA_FLAKY", "/var/lib/giga/flaky-bench.json")


def giga_flaky():
    """Checks quarantined as flaky on the bench target: `giga.py report --flaky-out`, written after
    every scheduled bench run from the bench history plus the BASELINE arms of ratings (never a
    candidate arm, so a candidate cannot launder its own breakage into the quarantine)."""
    try:
        return set((json.load(open(GIGA_FLAKY)).get("checks") or {}).keys())
    except (OSError, ValueError):
        return set()


# Checks that describe the DEPLOYMENT, not the candidate's behaviour: they say whether the
# fleet runs what we ship, so any candidate that ships a guest fix "breaks" them on a
# template built before it (release-prod-e4ebc8c, 2026-10-17). Reported, never gated.
GIGA_NOT_GATED = {
    "guest.target_template_runs_current_agent": "deployment state: pre-built templates boot the agent they were built with (#1633 / PT_PLATFORM_AGENT close it on the fleet)",
}
# Curated quarantine on top of the measured one: a check with documented flakiness and a
# finding logged, until its fix lands. Each entry names its evidence.
GIGA_QUARANTINE: dict = {
    # volume.deep.two_writers_merge left 2026-10-17: the flake was the check's race with vold's
    # background cadence commit, fixed in the check (feat/giga-eval 333f6b7c6, 10/10 on dev).
}


# A refused request does not prove a broken contract, but it also does not prove
# correctness. Keep it unproven/INVALID rather than charging a product failure or
# overwriting the first observation with a candidate-only retry.
import re as _re
TRANSIENT = _re.compile(r"-> (503|429)\b|HTTP (503|429)\b|retry in a moment|apply is in progress|host saturated|'code': 'capacity'|rate_limited")


def transient(detail):
    return bool(TRANSIENT.search(detail or ""))


def giga_row(i, a, b, flaky=None, strict=True):
    """Paired correctness evidence. Proven new failures FAIL; missing, flaky,
    transient or mismatched controls are unproven, never a cleared gate.
    strict=False preserves the historical exam-v1..v5 row contract."""
    bad = ("fail", "error")
    flaky = (giga_flaky() if flaky is None else set(flaky)) | set(GIGA_QUARANTINE)
    broke = sorted(c for c, v in b.items() if not c.startswith("_") and v["status"] in bad and a.get(c, {}).get("status") == "pass")
    ng = [c for c in broke if c in GIGA_NOT_GATED]
    broke = [c for c in broke if c not in GIGA_NOT_GATED]
    tr = [c for c in broke if transient(b[c].get("detail"))]
    broke = [c for c in broke if c not in tr]
    new = [c for c in broke if c not in flaky]
    fl = [c for c in broke if c in flaky]
    pre = sorted(c for c, v in b.items() if not c.startswith("_") and v["status"] in bad and a.get(c, {}).get("status") in bad)
    n = len([c for c in b if not c.startswith("_")])
    checks = sorted((set(a) | set(b)) - GIGA_NOT_GATED.keys())
    unproven = [c for c in checks if not c.startswith("_")
                and (a.get(c, {}).get("status") != "pass" or b.get(c, {}).get("status") != "pass")]
    errors = [f"{arm}: {res['_error']}" for arm, res in (("A", a), ("B", b)) if res.get("_error")]
    if not [c for c in checks if not c.startswith("_")]:
        errors.append("no correctness checks measured")
    if unproven:
        errors.append("unproven paired correctness checks: " + ", ".join(unproven))
    return {"block": i, "arm": "B", "scenario": "giga", "n": n, "verified": n - len(new),
            "giga_failed": [{"check": c, "detail": b[c]["detail"]} for c in new], "giga_preexisting": pre,
            "giga_flaky": [{"check": c, "detail": b[c]["detail"]} for c in fl],
            "giga_not_gated": [{"check": c, "detail": b[c]["detail"], "why": GIGA_NOT_GATED[c]} for c in ng],
            "giga_transient": [{"check": c, "detail": b[c]["detail"]} for c in tr],
            "giga_error": ("; ".join(errors) or None) if strict else (b.get("_error") or a.get("_error")),
            "units": [], "samples": [], "stat": None,
            "invalid": ("giga correctness: " + "; ".join(errors)) if strict and errors and not new else None}




def run_scenario(t, name):
    if name in ("solo", "burst4", "hotgate", "churn", "resume", "resume_remote"):
        return suite.scenario(t, name)
    wait_idle(t)
    bg = None
    if name == "burst6":
        plan = [(i * 45.0, 6) for i in range(2)]
    elif name == "churn2x":
        bg = twin.Churn(t, suite.TPL, suite.SHAPE, pool=4, stops_per_min=12.0)
        bg.start()
        plan = [(i * 8.0, 1) for i in range(12)]
    else:
        raise ValueError(name)
    since = twin.ssh("epyc", "date '+%Y-%m-%d %H:%M:%S'").strip()
    try:
        recs, ids = suite.run_creates(t, name, plan)
    finally:
        if bg:
            bg.stop()
    time.sleep(3)
    p = suite.perf_for(since, ids)
    verified = sum(1 for r in recs if r.get("outcome") == "verified")
    out = {"n": len(recs), "verified": verified, "phases": {k: v for k, v in p.items() if not k.startswith("_")},
           "samples": p["_total_samples"], "bg": getattr(bg, "ops", None)}
    if max(n for _, n in plan) > 1:
        out["stat"] = {"name": "burst_mean_p50", "value": suite.burst_stat(recs, p["_per"])}
        out["units"] = suite.burst_units(recs, p["_per"])
    else:
        out["units"] = p["_total_samples"]
    if p["total"]["n"] < verified:
        out["invalid"] = f"{verified - p['total']['n']}/{verified} verified creates not on the twin"
    return out


def status(**kw):
    try:
        tmp = STATUS + ".tmp"
        json.dump({"ts": time.time(), **kw}, open(tmp, "w"))
        os.replace(tmp, STATUS)
        rebuild()
    except Exception:
        pass  # status is a convenience; a rating never fails on it


def _digest(path):
    with open(path, "rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def _store_calibration(path, calibration):
    with open(path, "x") as destination:
        json.dump(calibration, destination)
    return _digest(path)


def _candidate_config(spec):
    config = {key: spec.get(key) or {} for key in ("env", "app_config")}
    try:
        config["template_overlay_sha256"] = {dst: _digest(src) for dst, src in (spec.get("template_overlay") or {}).items()}
    except OSError:
        pass  # Unavailable content cannot prove that a candidate is different.
    return config


def rate(t, spec, profile="default", blocks=4, ledger=None):
    check_spec(spec)
    if type(blocks) is not int or blocks not in (2, 4, 6, 8):
        raise ValueError("blocks must be an even number from 2 through 8")
    trial_id = uuid.uuid4().hex
    exam = evalspec.EXAM_VERSION
    calibration = suite_rows()
    candidate_config = _candidate_config(spec)
    os.makedirs(STATE, exist_ok=True)
    ledger = os.fspath(ledger or f"{STATE}/rate-{spec['id']}-{trial_id}.jsonl")
    with open(ledger, "x"):
        pass
    calibration_file = ledger + ".calibration.json"
    calibration_sha256 = _store_calibration(calibration_file, calibration)
    t0 = time.time()
    est = estimate_min(profile, blocks)
    status(state="rating", id=spec["id"], producer=spec.get("producer"), profile=profile, blocks=blocks,
           block=0, scenario="setup", started=t0, eta=t0 + est * 60)
    scen = evalspec.PROFILES[profile]
    for key, dest in (("binary", CAND_BIN), ("base_binary", BASE_BIN)):
        if spec.get(key):
            subprocess.run(["scp", "-q", "-i", twin.KEY, spec[key], f"{twin.HOSTS['epyc']}:/tmp/host-agent.up"], check=True)
            sh(f"sudo -n install -m755 /tmp/host-agent.up {dest} && rm -f /tmp/host-agent.up")
    saved_cfg = {}
    if spec.get("app_config"):
        live = read_app_config(t)
        # Restore to the live value, or the registry default when the key was never set.
        saved_cfg = {k: (live.get(k) or {}).get("value", (live.get(k) or {}).get("default")) for k in spec["app_config"]}
    label = f"{spec['id']}-{trial_id}"
    rows, md5s, looks, giga, cont = [], {}, [], {}, {}
    order = (("B", "A", "A", "B", "B", "A", "A", "B") if spec.get("order") == "BAAB"
             else ("A", "B", "B", "A", "A", "B", "B", "A"))[:blocks]
    K = blocks // 2  # planned looks: one per ABBA block pair
    try:
        with open(ledger, "a") as led:
            if spec.get("no_giga"):
                row = giga_row(0, {}, {"_error": "correctness disabled by no_giga"}, flaky=set())
                row["trial_id"] = trial_id
                rows.append(row)
                led.write(json.dumps(row) + "\n")
                led.flush()
            for i, arm in enumerate(order):
                md5s[arm] = arm_on(t, arm, spec, saved_cfg)
                overlay = spec.get("template_overlay") if arm == "B" else spec.get("base_template_overlay")
                warm = fresh_template(t, f"{spec['id']}-{arm}{i}", overlay)
                pf = suite.preflight(t)
                for name in scen:
                    status(state="rating", id=spec["id"], producer=spec.get("producer"), profile=profile, blocks=blocks,
                           block=i + 1, arm=arm, scenario=name, started=t0, eta=t0 + est * 60)
                    try:
                        res = run_scenario(t, name)
                    except Exception as e:  # noqa: BLE001
                        # A scenario that cannot run is a result. On the candidate it is a FAIL
                        # (it broke what the scenario needs: a create, an exec, the probe); on
                        # the baseline the rating is INVALID. It used to abort the whole rating
                        # into queue/failed with no card (red-team FLAKY, 2026-10-16).
                        res = {"n": 1, "verified": 0, "samples": [], "units": [], "client_samples": [],
                               "phases": {"total": {"p50": None}}, "errors": [f"{name} raised {e!r}"[:300]]}
                        if arm == "A":
                            res["invalid"] = f"baseline arm: {name} raised {e!r}"[:200]
                    inv = res.get("invalid") or ("; ".join(pf["invalid"]) if pf.get("invalid") else None)
                    row = {"block": i, "arm": arm, "md5": md5s[arm], "scenario": name, "warm": warm,
                           "kernel": pf["probe"].get("kernel"), "trial_id": trial_id,
                           "n": res.get("n"), "verified": res.get("verified"), "samples": res.get("samples") or [],
                           "units": res.get("units"), "client_samples": res.get("client_samples"),
                           "stat": (res.get("stat") or {}).get("value") or res["phases"]["total"]["p50"],
                           "phases": res.get("phases"), "invalid": inv, "bg": res.get("bg"),
                           "errors": res.get("errors")}  # an unverified trial's reason: without it an INVALID is undiagnosable
                    rows.append(row)
                    led.write(json.dumps(row) + "\n")
                    led.flush()
                    print(f"[rate {spec['id']}] block {i} {arm} {name:8s} {row['verified']}/{row['n']} stat {row['stat']}"
                          f"{' INVALID ' + inv if inv else ''}", flush=True)
                # Release gate: giga correctness once per arm (on the twin with that arm installed);
                # the row lands with the first pair, before the sequential look can stop the rating.
                if arm not in giga and not spec.get("no_giga"):
                    status(state="rating", id=spec["id"], producer=spec.get("producer"), profile=profile, blocks=blocks,
                           block=i + 1, arm=arm, scenario="giga", started=t0, eta=t0 + est * 60)
                    # A control is an observation from THIS trial, never a previous candidate's
                    # cached baseline with an incomplete environment/template fingerprint.
                    giga[arm] = giga_correctness(f"{label}-{arm}")
                    if "A" in giga and "B" in giga:
                        row = giga_row(i, giga["A"], giga["B"])
                        row.update(trial_id=trial_id, controls={"A": giga["A"], "B": giga["B"]})
                        rows.append(row)
                        led.write(json.dumps(row) + "\n")
                        led.flush()
                        print(f"[rate {spec['id']}] giga correctness: {row['verified']}/{row['n']} on the candidate"
                              f"{' NEW FAILURES ' + ','.join(f['check'] for f in row['giga_failed']) if row['giga_failed'] else ''}"
                              f"{' (pre-existing: ' + ','.join(row['giga_preexisting']) + ')' if row['giga_preexisting'] else ''}"
                              f"{' (flaky, not charged: ' + ','.join(f['check'] for f in row['giga_flaky']) + ')' if row['giga_flaky'] else ''}", flush=True)
                if GIGA_CONT and arm not in cont and not spec.get("no_giga"):
                    status(state="rating", id=spec["id"], producer=spec.get("producer"), profile=profile, blocks=blocks,
                           block=i + 1, arm=arm, scenario="giga_continuity", started=t0, eta=t0 + est * 60)
                    cont[arm] = giga_continuity(f"{label}-{arm}")
                    if "A" in cont and "B" in cont:
                        row = continuity_row(i, cont["A"], cont["B"])
                        row.update(trial_id=trial_id, controls={"A": cont["A"], "B": cont["B"]})
                        rows.append(row)
                        led.write(json.dumps(row) + "\n")
                        led.flush()
                        print(f"[rate {spec['id']}] giga continuity: {row['verified']}/{row['n']} cells kept on the candidate"
                              f"{' NEWLY INTERRUPTED ' + ','.join(f['cell'] for f in row['continuity_broken']) if row['continuity_broken'] else ''}"
                              f"{' SEVERITY-1 ' + '; '.join(row['continuity_severity1']) if row['continuity_severity1'] else ''}"
                              f"{' UNPROVEN ' + row['invalid'] if row['invalid'] else ''}", flush=True)
                if i % 2 == 1 and evalspec.EXAMS[exam].get("method") == "hl" and not spec.get("no_early_stop"):
                    card = evalspec.score(rows, profile, exam, calibration)
                    look = {**evalspec.interim(card, (i + 1) // 2, K), "verdict": card["verdict"]}
                    looks.append(look)
                    print(f"[rate {spec['id']}] look {look}", flush=True)
                    if look["decision"].startswith("STOP"):
                        break
    finally:
        arm_on(t, "A", spec, saved_cfg)
        fresh_template(t, "restore")
        sh(f"sudo -n rm -f {CAND_BIN} {BASE_BIN}")
    # A stopping decision owns its exact card; do not rescore it against a newer A/A pool.
    if not looks or not looks[-1]["decision"].startswith("STOP"):
        card = evalspec.score(rows, profile, exam, calibration)
    if looks:
        card["sequential"] = {"looks": looks, "planned_pairs": K, "pairs_run": len({r["block"] for r in rows}) // 2,
                              "stopped": looks[-1]["decision"] if looks[-1]["decision"].startswith("STOP") else None}
    card["authority"] = {"trial_id": trial_id, "id": spec["id"], "exam": exam, "profile": profile,
                         "verdict": card["verdict"], "ledger": os.path.abspath(ledger),
                         "ledger_sha256": _digest(ledger), "calibration": os.path.abspath(calibration_file),
                         "calibration_sha256": calibration_sha256, "continuity_required": GIGA_CONT,
                         "planned_blocks": blocks, "md5": dict(md5s), "candidate_config": candidate_config}
    entry = publish(spec, card, md5s, len({r["block"] for r in rows}), time.time() - t0)
    status(state="idle", last=spec["id"], last_verdict=entry["verdict"])
    return entry


CONFIRM_AFTER_S = 3 * 3600  # a replication at another time of day, with fresh blocks and template


def queue_confirmation(spec):
    """Winner's curse: the best of many near-null candidates looks faster than it is
    (E[max of 16 nulls] ~ 0.7 % here). A stage-1 WIN is re-rated from scratch, BAAB,
    3 h later; only a replicated WIN is CONFIRMED (stats-toolbox.md item 6)."""
    conf = {k: v for k, v in spec.items() if k not in ("order", "not_before")}
    conf.update(id=f"{spec['id'][:56]}-confirm", confirm_of=spec["id"], order="BAAB", not_before=time.time() + CONFIRM_AFTER_S)
    os.makedirs(QUEUE, exist_ok=True)
    path = f"{QUEUE}/{dt.datetime.now(dt.timezone.utc):%Y%m%dT%H%M%S}-{conf['id']}.json"
    with open(path, "w") as destination:
        json.dump(conf, destination)
    return conf["id"]


def _stored_evidence(authority):
    for field in ("ledger", "calibration"):
        path = authority[field]
        if _digest(path) != authority[field + "_sha256"]:
            raise ValueError(f"stored {field} digest does not match rating authority")
    with open(authority["ledger"]) as source:
        rows = [json.loads(line) for line in source if line.strip()]
    with open(authority["calibration"]) as source:
        calibration = json.load(source)
    return rows, calibration


def _qualify_publication(spec, card, md5s, blocks):
    """A WIN must be the exact qualified verdict of the pinned, complete trial."""
    if not evalspec.EXAMS[card["exam"]].get("independent_evidence") or card.get("verdict") != "WIN":
        return card
    authority = card.get("authority") or {}
    try:
        rows, calibration = _stored_evidence(authority)
        if any(authority.get(k) != v for k, v in
               (("id", spec["id"]), ("exam", card["exam"]), ("profile", card["profile"]), ("md5", md5s))):
            raise ValueError("rating identity/fingerprints differ from stored authority")
        if not authority.get("trial_id") or any(r.get("trial_id") != authority["trial_id"] for r in rows):
            raise ValueError("rating rows do not belong to one stored trial")
        timed = [r for r in rows if r.get("scenario") in evalspec.EXAMS[card["exam"]]["profiles"][card["profile"]]]
        if len({r["block"] for r in timed}) != blocks or any(r.get("md5") != md5s.get(r.get("arm")) for r in timed):
            raise ValueError("published blocks/fingerprints differ from the stored trial")
        if authority.get("continuity_required") and not any(r.get("scenario") == "giga_continuity" for r in rows):
            raise ValueError("required continuity gate has no stored observation")
        sequential = card.get("sequential") or {}
        stopped = sequential.get("stopped")
        if stopped and (stopped != "STOP_WIN" or not sequential.get("looks")
                        or sequential["looks"][-1].get("verdict") != "WIN"):
            raise ValueError("nonwinning stopping decision cannot publish a WIN")
        if blocks < authority["planned_blocks"] and stopped != "STOP_WIN":
            raise ValueError("unfinished planned trial cannot publish a WIN")
        scored = evalspec.score(rows, card["profile"], card["exam"], calibration)
        if scored["verdict"] != "WIN":
            return {**scored, "authority": authority, **({"sequential": sequential} if sequential else {})}
        if authority.get("verdict") != "WIN":
            return {**card, "verdict": authority.get("verdict") if authority.get("verdict") in
                    ("FAIL", "INVALID", "NEUTRAL") else "INVALID",
                    "publication_invalid": ["stored nonwinning verdict cannot be promoted to a WIN"]}
    except (OSError, ValueError, KeyError, TypeError) as e:
        return {**card, "verdict": "INVALID", "invalid": [f"publication authority: {e}"]}
    return card


def _candidate_fingerprint(entry):
    """Only captured code/config values distinguish candidates, never IDs or paths."""
    authority = entry.get("authority") or {}
    config = authority.get("candidate_config") or {}
    fingerprint = {key: config[key] if key in config else entry[key]
                   for key in ("env", "app_config") if key in config or key in entry}
    agent = (authority.get("md5") or entry.get("md5") or {}).get("B")
    if agent:
        fingerprint["agent_md5"] = agent
    if "template_overlay_sha256" in config:
        fingerprint["template_overlay_sha256"] = config["template_overlay_sha256"]
    return fingerprint


def _correctness_gates(entry):
    return [gate for gate in entry.get("gates") or [] if isinstance(gate, str)
            and (gate.startswith(("giga correctness:", "giga continuity"))
                 or re.search(r"\bblock \d+ arm B: \d+/\d+ verified\b", gate))]


def _preserve_correctness(entry, history):
    """A fresh trial cannot erase a known break in the same immutable candidate."""
    if entry.get("verdict") != "WIN":
        return entry
    fingerprint = _candidate_fingerprint(entry)
    for prior in history:
        gates = _correctness_gates(prior)
        if prior.get("exam") != entry.get("exam") or not gates:
            continue
        previous = _candidate_fingerprint(prior)
        # Missing identity is not evidence of a new candidate. A captured code or
        # config change is; performance-only failures never enter this authority.
        if any(previous[key] != fingerprint[key] for key in previous.keys() & fingerprint.keys()):
            continue
        authority = {"id": prior.get("id"), "trial_id": (prior.get("authority") or {}).get("trial_id"),
                     "exam": prior.get("exam"), "ts": prior.get("ts"), "fingerprint": previous, "gates": gates}
        return {**entry, "verdict": "FAIL", "gates": list(entry.get("gates") or []) + gates, "evalue": None,
                "correctness_authority": authority}
    return entry


def publish(spec, card, md5s, blocks, secs):
    card = _qualify_publication(spec, dict(card), md5s, blocks)
    history = []
    if os.path.exists(LB_JSONL):
        with open(LB_JSONL) as source:
            history = [json.loads(line) for line in source if line.strip()]
    entry = {"id": spec["id"], "ts": time.time(), "producer": spec.get("producer"), "ref": spec.get("ref"),
             "confirm_of": spec.get("confirm_of"),
             "sha": spec.get("sha"), "pr": spec.get("pr"), "env": spec.get("env") or {},
             "app_config": spec.get("app_config") or {}, "note": spec.get("note"),
             "md5": md5s, "blocks": blocks, "duration_min": round(secs / 60, 1), **card}
    entry["candidate_fingerprint"] = _candidate_fingerprint(entry)
    entry = _preserve_correctness(entry, history)
    if entry.get("verdict") == "WIN" and not spec.get("confirm_of") and spec.get("binary"):
        entry["confirmation"] = queue_confirmation(spec)
    os.makedirs(STATE, exist_ok=True)
    with open(LB_JSONL, "a") as f:
        f.write(json.dumps(entry) + "\n")
    rebuild()
    print(f"[rate {spec['id']}] {entry['verdict']} prod-weighted speedup {entry.get('speedup_pct')}% "
          f"CI {entry.get('ci_pct')} certifies {entry.get('certifies_pct')}% gates {entry.get('gates')}", flush=True)
    return entry


def _power():
    try:
        return evalspec.plan(suite_rows(), evalspec.WEIGHTS["default"])
    except Exception as e:  # the header is a convenience
        return {"error": repr(e)[:200]}


def rebuild():
    rows = []
    if os.path.exists(LB_JSONL):
        with open(LB_JSONL) as source:
            rows = [json.loads(line) for line in source if line.strip()]
    history = rows
    latest = {}
    for r in rows:  # a re-score under the same exam replaces the older row
        latest[(r.get("id"), r.get("exam"))] = r
    rows = [_preserve_correctness(r, history) for r in latest.values()]
    conf = {r["confirm_of"]: r for r in rows if r.get("confirm_of")}
    for r in rows:
        c = conf.get(r.get("id"))
        if r.get("verdict") == "WIN" and not r.get("confirm_of"):
            if not c:
                if r.get("confirmation"):  # only when a replication was actually queued
                    r["status"] = "awaiting confirmation"
            elif c.get("verdict") == "WIN":
                r["status"] = "CONFIRMED"
                if r.get("se") and c.get("se"):  # precision-weighted log score of both stages
                    w1, w2 = 1 / r["se"] ** 2, 1 / c["se"] ** 2
                    L = (w1 * r["log_score"] + w2 * c["log_score"]) / (w1 + w2)
                    r["combined_speedup_pct"] = round(100 * (1 - math.exp(L)), 2)
            else:
                r["status"] = f"NOT REPLICATED ({c.get('verdict')})"
    # Online FDR over the stream of replications, per exam version, in arrival order:
    # a CONFIRMED win is an FDR-controlled discovery only if e-LOND accepts its
    # replication's e-value (fresh data, so the selection does not bias it).
    for ex in {r.get("exam") for r in rows}:
        stream = sorted((r for r in rows if r.get("confirm_of") and r.get("exam") == ex), key=lambda r: r.get("ts", 0))
        for r, (hit, a_t) in zip(stream, evalspec.elond([r.get("evalue") for r in stream])):
            r["fdr"] = {"discovery": hit, "alpha_t": a_t, "e_needed": round(1 / a_t)}
    for r in rows:
        c = conf.get(r.get("id"))
        if r.get("status") == "CONFIRMED" and c and c.get("fdr"):
            r["fdr_discovery"] = c["fdr"]["discovery"]
            if not c["fdr"]["discovery"]:
                r["status"] = "CONFIRMED (not yet FDR-significant)"
    rows = [r for r in rows if not r.get("confirm_of")] + [r for r in rows if r.get("confirm_of")]
    rank = {"WIN": 0, "NEUTRAL": 1, "FAIL": 2, "INVALID": 3}
    rows.sort(key=lambda r: (r.get("exam") != evalspec.EXAM_VERSION, rank.get(r.get("verdict"), 9), r.get("score") or 9))
    queued = []
    for path in glob.glob(f"{QUEUE}/*.json"):
        with open(path) as source:
            queued.append(json.load(source) | {"_f": os.path.basename(path)})
    queued.sort(key=lambda q: (q.get("priority", 5), q["_f"]))
    try:
        with open(STATUS) as source:
            now_status = json.load(source)
    except Exception:
        now_status = {"state": "idle"}
    now = dt.datetime.now(dt.timezone.utc)
    t_free = dt.datetime.fromtimestamp(now_status["eta"], dt.timezone.utc) if now_status.get("state") == "rating" else now
    plan = []
    for qd in queued:  # the queue's projected starts: each waits for a window that ends before a suite slot
        if now_status.get("state") == "rating" and qd.get("id") == now_status.get("id"):
            continue  # the one being rated right now (its spec leaves the queue when it finishes)
        need_pair = estimate_min(qd.get("profile", "default"), 2)
        expect = need_pair * 1.3  # sequential stop: ~1.3 pairs on a mixed stream
        start = max(t_free, now, dt.datetime.fromtimestamp(qd.get("not_before") or 0, dt.timezone.utc))
        for _ in range(16):
            slot = next_suite_slot(start)
            if start + dt.timedelta(minutes=need_pair + 5) <= slot:
                break
            start = slot + dt.timedelta(minutes=30)  # after that suite run
        plan.append({"id": qd.get("id"), "start": start.timestamp(), "minutes": round(expect)})
        t_free = start + dt.timedelta(minutes=expect)
    out = {"exam": evalspec.EXAM_VERSION, "weights": evalspec.WEIGHTS, "profiles": evalspec.PROFILES,
           "now": now_status, "next_suite": next_suite_slot(now).timestamp(), "plan": plan,
           "power": _power(),
           "gates": {"regression_tol": evalspec.REGRESSION_TOL, "regression_p": evalspec.REGRESSION_P,
                     "win_score": evalspec.WIN_SCORE, "win_p": evalspec.WIN_P},
           "entries": rows, "queue": [{k: q.get(k) for k in ("id", "producer", "ref", "pr", "note")} for q in queued
                                      if not (now_status.get("state") == "rating" and q.get("id") == now_status.get("id"))],
           "updated": time.time()}
    tmp = LB_JSON + ".tmp"
    with open(tmp, "w") as destination:
        json.dump(out, destination)
    os.replace(tmp, LB_JSON)


def _own_twin(label):
    """Record who holds /run/bench-twin.lock (twin-run's convention), so nobody guesses."""
    try:
        with open("/run/bench-twin.owner", "w") as f:
            f.write(f"{label} pid={os.getpid()} since={time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())}\n")
        import atexit
        atexit.register(lambda: os.path.exists("/run/bench-twin.owner") and os.remove("/run/bench-twin.owner"))
    except OSError:
        pass


def queue_once(t, force=False, profile="default", blocks=4):
    specs = sorted(glob.glob(f"{QUEUE}/*.json"))
    if not specs:
        return None
    # Order: priority (lower first; default 5), then arrival. The highest expected
    # value gets the scarce twin first.
    specs = sorted(specs, key=lambda p: (json.load(open(p)).get("priority", 5), os.path.basename(p)))
    ready = [p for p in specs if (json.load(open(p)).get("not_before") or 0) <= time.time()]
    if not ready:
        print("[rate] queue holds only confirmations that are not due yet", flush=True)
        return None
    now = dt.datetime.now(dt.timezone.utc)
    # The meta-eval keeps its daily turn: a red-team rating (a candidate that is slow, gamed,
    # broken, flaky, or correctness-broken, each with a known right answer) proves every day that
    # the rater still catches it. They sat at priority 2 behind fix ratings for days (2026-10-18).
    # One goes ahead of fix ratings once 24 h passed without one; release gates still go first.
    if json.load(open(ready[0])).get("priority", 5) >= 0 and meta_eval_due():
        red = [p for p in ready if os.path.basename(p).split("-", 1)[-1].startswith("redteam-")]
        if red:
            ready = [red[0]] + [p for p in ready if p != red[0]]
            print(f"[rate] meta-eval due: {os.path.basename(red[0])} goes first", flush=True)
    # Start when ONE block pair fits before the next suite slot: the sequential
    # stop decides most ratings after one pair (A/A, clear wins). A rating that
    # needs its second pair runs on, and that one suite run is skipped (the suite
    # takes the twin lock non-blocking) — throughput over a 3-hourly A/A point.
    need = estimate_min(profile, 2)
    slot = next_suite_slot(now)
    # A release gate or fix rating (priority <= 0) outranks a 3-hourly A/A suite point: it may
    # start over a suite/giga slot and that one run is skipped (the suite takes the lock non-
    # blocking). Without this, slots every 1-3 h left no 76-min window and the twin sat idle
    # with 4 fix ratings queued (2026-10-17 02:09).
    prio = json.load(open(ready[0])).get("priority", 5)
    urgent = prio <= 0
    # ... but not forever: on 2026-10-18 fix ratings had pre-empted every slot for 22 h, so the
    # 3-hourly A/A suite (the regression baseline) and the 6-hourly giga correctness run had not
    # run since 10-17 15:15 / 13:05. Once either is starved, only a release gate (priority < 0)
    # may still take its slot; a fix rating waits for that one run.
    starved = starved_runs(now)
    if not force and urgent and prio >= 0 and starved and now + dt.timedelta(minutes=need + 5) > slot:
        print(f"[rate] waiting: {', '.join(starved)}; the {slot:%H:%M} UTC slot is theirs", flush=True)
        return None
    if not force and not urgent and now + dt.timedelta(minutes=need + 5) > slot:
        print(f"[rate] waiting: next suite run {slot:%H:%M} UTC is closer than the {need:.0f} min a rating needs", flush=True)
        return None
    lock = open(LOCK, "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        _own_twin("rate")
    except BlockingIOError:
        print("[rate] the twin is busy (lock held)", flush=True)
        return None
    path = ready[0]
    spec = json.load(open(path))
    os.makedirs(f"{QUEUE}/done", exist_ok=True)
    os.makedirs(f"{QUEUE}/failed", exist_ok=True)
    try:
        entry = rate(t, spec, spec.get("profile", profile), spec.get("blocks", blocks))
        shutil.move(path, f"{QUEUE}/done/{os.path.basename(path)}")
        return entry
    except Exception as e:
        print(f"[rate] {spec.get('id')} errored: {e!r}", flush=True)
        shutil.move(path, f"{QUEUE}/failed/{os.path.basename(path)}")
        raise
    finally:
        rebuild()


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("rate")
    r.add_argument("--spec", required=True)
    r.add_argument("--profile", default="default", choices=sorted(evalspec.PROFILES))
    r.add_argument("--blocks", type=int, default=4)
    qp = sub.add_parser("queue")
    qp.add_argument("--force", action="store_true")
    im = sub.add_parser("import-ab")
    im.add_argument("ledger")
    im.add_argument("--spec", required=True)
    im.add_argument("--profile", default="default")
    im.add_argument("--exam", default=evalspec.EXAM_VERSION, choices=sorted(evalspec.EXAMS))
    sub.add_parser("rebuild")
    rs = sub.add_parser("rescore", help="re-score original stored observations under their original exam")
    rs.add_argument("--id", required=True)
    rs.add_argument("--why", required=True, help="the reason for replaying the stored rating (kept on the card)")
    a = ap.parse_args()
    if a.cmd == "rebuild":
        return rebuild()
    if a.cmd == "rescore":
        old = []
        with open(LB_JSONL) as source:
            for line in source:
                if line.strip():
                    entry = json.loads(line)
                    if entry.get("id") == a.id:
                        old.append(entry)
        if not old:
            raise SystemExit(f"no card for {a.id}")
        prev = old[-1]
        authority = prev.get("authority")
        if authority:
            rows, calibration = _stored_evidence(authority)
        else:
            if evalspec.EXAMS[prev["exam"]].get("independent_evidence"):
                raise SystemExit("rating has no immutable evidence authority")
            # Historical exams retain their original scorer and every observed gate row.
            # Old ledgers did not freeze calibration; never claim otherwise.
            with open(f"{STATE}/rate-{a.id}.jsonl") as source:
                rows = [json.loads(line) for line in source if line.strip()]
            calibration = suite_rows()
        card = evalspec.score(rows, prev.get("profile") or "default", prev["exam"], calibration)
        if authority:
            card["authority"] = authority
        if prev.get("sequential"):
            card["sequential"] = prev["sequential"]
        card["rescored"] = {"why": a.why, "ts": time.time(), "previous_verdict": prev.get("verdict"), "previous_gates": prev.get("gates")}
        spec = {k: prev.get(k) for k in ("id", "producer", "ref", "confirm_of", "sha", "pr", "env", "app_config", "note")}
        return publish(spec, card, prev.get("md5") or {}, prev.get("blocks") or len({r["block"] for r in rows}), (prev.get("duration_min") or 0) * 60)
    if a.cmd == "import-ab":
        spec = json.load(open(a.spec))
        rows = [json.loads(x) for x in open(a.ledger)]
        calibration = suite_rows()
        timed = [r for r in rows if r.get("scenario") in evalspec.EXAMS[a.exam]["profiles"][a.profile]]
        md5s = {r["arm"]: r.get("md5") for r in timed}
        blocks = len({r["block"] for r in timed})
        card = evalspec.score(rows, a.profile, a.exam, calibration)
        if evalspec.EXAMS[a.exam].get("independent_evidence"):
            os.makedirs(STATE, exist_ok=True)
            ledger = f"{STATE}/rate-{spec['id']}-import-{uuid.uuid4().hex}.jsonl"
            with open(ledger, "x") as destination:
                for row in rows:
                    destination.write(json.dumps(row) + "\n")
            calibration_file = ledger + ".calibration.json"
            calibration_sha256 = _store_calibration(calibration_file, calibration)
            trial_ids = {r.get("trial_id") for r in rows}
            card["authority"] = {"trial_id": next(iter(trial_ids)) if len(trial_ids) == 1 else None,
                                 "id": spec["id"], "exam": a.exam, "profile": a.profile, "verdict": card["verdict"],
                                 "ledger": os.path.abspath(ledger), "ledger_sha256": _digest(ledger),
                                 "calibration": os.path.abspath(calibration_file), "calibration_sha256": calibration_sha256,
                                 "continuity_required": GIGA_CONT, "planned_blocks": blocks, "md5": dict(md5s),
                                 "candidate_config": _candidate_config(spec)}
        return publish(spec, card, md5s, blocks, 0)
    t = BenchTarget()
    if a.cmd == "rate":
        with open(LOCK, "w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            _own_twin("rate")
            rate(t, json.load(open(a.spec)), a.profile, a.blocks)
    else:
        queue_once(t, a.force)


if __name__ == "__main__":
    main()
