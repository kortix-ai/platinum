#!/usr/bin/env python3
"""Nightly Load Lab battery: run every catalog preset through the Load Lab API, then compare
each with the previous night's run of the same preset.

  python3 loadlab_nightly.py            # submit all presets, wait, compare, alert
  python3 loadlab_nightly.py --dry-run  # show what would be submitted

A preset is a regression when, compared with its previous night:
  - any workflow grade got worse (✓ -> ~ or ✗, ~ -> ✗);
  - state_loss > 0, or leaked > 0 (always, regardless of the previous night, whatever the run's state);
  - a check's fail rate went up by more than 5 percentage points.

The leave-nothing-behind guard (leak_check, also `--leak-check` alone): after the battery, list
EVERY org giga holds a key for on each target a finished run used, and count the boxes still
tagged with a finished run's id (metadata.giga_run, the <run id>-<hex> name, or a fork of one)
more than 10 min after that run ended. Any such box is a regression: it reads the platform, not
the run's own summary, so a broken sweep cannot vouch for itself (2026-10-18: two finished runs
held 62 of the lane's 80 vCPU while their summaries said "left behind" in a string nobody read).
A regression raises a Better Stack event (same DSN as the prod synthetic, /etc/giga/alert.dsn);
every night writes /var/lib/giga/loadlab/nightly/<date>.json (served next to the panel data).
Runs queue on their target's lock in the engine; nothing here preempts anything.

Every preset runs on ONE target (--target, default the lane), so a night compares with the
previous night of the same preset on the same target. The twin presets move to the lane at the
knee (intensity 0.6, the twin's own level): on 2026-10-18 both twin presets ended `failed`
without starting, each after a 30 min wait, because the twin's rating queue always holds a
priority <= 0 release gate and the engine never takes the twin while one waits.

Each ✗ and each failed run carries a plain-language `why`, and `suspect` names a host that was
unhealthy when the run started (a zombie cloud-hypervisor: the engine's host_health()).
"""
from __future__ import annotations

import argparse
import math
import json
import os
import re
import time
import sys
import urllib.error
import urllib.request

API = os.environ.get("LOADLAB_API", "http://127.0.0.1:8090/v1")
TOKEN_FILE = os.environ.get("LOADLAB_TOKEN_FILE", "/etc/giga/loadlab.token")
OUT_DIR = os.environ.get("LOADLAB_NIGHTLY_DIR", "/var/lib/giga/loadlab/nightly")
GIGA_DIR = os.environ.get("GIGA_DIR", os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
RANK = {"✓": 0, "~": 1, "✗": 2}
TERMINAL = {"done", "failed", "stopped"}
LEAK_GRACE_S = 600          # a finished run's boxes must be gone 10 min after it ended
UNKNOWN_RUN_GRACE_S = 6 * 3600   # an ll- box of a run the API does not list: past any run's length


def outcome(run):
    if GIGA_DIR not in sys.path:
        sys.path.insert(0, GIGA_DIR)
    import loadlab_engine as eng
    summary = dict(run.get("summary") or {})
    spec = run.get("spec") or {}
    if not spec:
        summary["partial"] = True
    return eng.apply_verdict(summary, spec, run.get("state"), run.get("error"))


def comparison(now, prev):
    if GIGA_DIR not in sys.path:
        sys.path.insert(0, GIGA_DIR)
    from loadlab_scenarios import comparison_eligibility
    records = [{**run, "summary": outcome(run)} for run in (prev, now) if run]
    return comparison_eligibility(records) if prev else {
        "eligible": False, "side_by_side": True, "pooled_percentiles": False,
        "statistical_performance_win": False, "causal_performance_win": False,
        "reasons": [{"code": "no_previous_receipt", "detail": "No earlier receipt; regression comparison unavailable."}]}


def report_verdict(report):
    outcomes = [r.get("verdict", "INVALID") for r in report.get("runs") or []]
    reasons = [f"{r.get('preset')}: {r.get('verdict', 'INVALID')}" for r in report.get("runs") or []
               if r.get("verdict") != "PASS"]
    for run in report.get("runs") or []:
        if run.get("verdict") == "PASS" and run.get("regressions"):
            outcomes.append("FAIL")
            reasons.append(f"{run.get('preset')}: " + "; ".join(run["regressions"]))
    if report.get("submission_errors"):
        outcomes.append("INVALID")
        reasons.append("some planned jobs were not submitted")
    if report.get("correctness_battery") and not (report.get("selection") or {}).get("selected"):
        outcomes.append("INVALID")
        reasons.append("correctness battery selected no safely runnable checks")
    if not outcomes or report.get("unfinished"):
        outcomes.append("INVALID")
        reasons.append("battery is empty or unfinished")
    for leak in report.get("leaks") or []:
        outcomes.append("INVALID" if leak.get("error") else "FAIL")
    reasons += leak_lines(report.get("leaks") or [])
    report["verdict"] = "FAIL" if "FAIL" in outcomes else "INVALID" if "INVALID" in outcomes else "PASS"
    report["verdict_reasons"] = reasons
    requested = set((report.get("selection") or {}).get("selected") or [])
    observed, passed, failed = set(), set(), set()
    for run in report.get("runs") or []:
        requested.update(run.get("requested_checks") or [])
        valid_load = not any(reason.get("outcome") == "INVALID" for reason in run.get("verdict_reasons") or [])
        for cid, check in (run.get("checks") or {}).items():
            if check.get("pass", 0) or check.get("fail", 0):
                observed.add(cid)
            if check.get("fail", 0):
                failed.add(cid)
            elif check.get("pass", 0) and not check.get("error") and valid_load:
                passed.add(cid)
    report["coverage"] = {"requested": sorted(requested), "observed": sorted(requested & observed),
                          "passed_under_valid_load": sorted((requested & passed) - failed),
                          "failed": sorted(requested & failed),
                          "unproven": sorted(requested - passed - failed)}
    return report


def call(method, path, body=None, timeout=60):
    tok = open(TOKEN_FILE).read().strip()
    for attempt in range(6):
        req = urllib.request.Request(API + path, method=method, data=json.dumps(body).encode() if body is not None else None,
                                     headers={"Authorization": f"Bearer {tok}", "Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.loads(r.read() or b"null")
        except urllib.error.HTTPError as e:
            if method != "GET" or e.code != 429 or attempt == 5:  # never replay an ambiguous write
                raise
            time.sleep(float(e.headers.get("Retry-After") or 10))


def unwrap(x, key):
    return x.get(key, x) if isinstance(x, dict) else x


def previous(preset_id, before_id, target):
    """The latest finished nightly run of this preset on the same target that is not tonight's
    (a twin night against a lane night compares two different machines)."""
    runs = unwrap(call("GET", "/runs?limit=200"), "runs") or []
    for r in runs:
        if r.get("id") == before_id or r.get("state") != "done" or r.get("target") != target:
            continue
        if (r.get("preset") or (r.get("spec") or {}).get("preset")) == preset_id or (r.get("label") or "").startswith(f"[nightly {preset_id}]"):
            return r["id"]
    return None


def _twin_template():
    """The twin's continuity template (targets.json bench.meta.continuity_template, pt-base today)."""
    try:
        return (json.load(open(os.environ.get("GIGA_TARGETS", "/opt/giga/targets.json")))["bench"].get("meta") or {}).get("continuity_template")
    except (OSError, ValueError, KeyError):
        return "pt-base"


def correctness_plan(catalog, target):
    """Conservative fixture-scoped tier; explicit exclusions are part of the evidence."""
    if target != "lane":
        raise ValueError("--correctness-battery requires --target lane")
    categories = {"archive", "compat", "concurrency", "env", "errors", "exec", "files", "flow",
                  "integrity", "isolation", "journey", "lifecycle", "meta", "network", "oauth",
                  "snapshot", "template", "volume", "workflow"}
    readonly = {"auth.identity_and_org_reads", "account.platform_reads", "billing.reads_consistent",
                "workers.read_contract"}
    disruptive = {"relocation.exposure_survives_move", "meta.install_bundle_with_bootstrap_token"}
    selected, excluded, groups = [], [], {}
    for check in sorted(catalog.get("checks") or [], key=lambda c: c["id"]):
        cid, category = check["id"], check.get("category")
        reason = None
        if category in ("load", "continuity"):
            reason = "load/continuity are generators or separate experiments"
        elif check.get("kind") != "correctness":
            reason = "not a correctness check"
        elif check.get("cost") not in ("light", "heavy"):
            reason = "destructive or unreviewed cost tier"
        elif "serial" not in check:
            reason = "catalog lacks required serial safety metadata"
        elif check["serial"]:
            reason = "serial/disruptive operation"
        elif cid in disruptive:
            reason = "operator/host mutation"
        elif category not in categories and cid not in readonly:
            reason = "account-level mutation or unreviewed category; separate fixture proof required"
        if reason:
            excluded.append({"id": cid, "reason": reason})
        else:
            selected.append(cid)
            groups.setdefault(category, []).append(cid)
    jobs = []
    for category, checks in sorted(groups.items()):
        for start in range(0, len(checks), 4):
            batch = checks[start:start + 4]
            name = f"correctness-{category}-{start // 4 + 1:02d}"
            jobs.append({"id": name, "spec": {"target": "lane", "template": "pt-base", "duration_s": 900,
                         "reps": 3, "warmup_s": 30, "workflows": [], "checks": batch,
                         "load": [{"gen": "C8", "intensity": 0.3}, {"gen": "C11", "intensity": 0.3}],
                         "label": "stable correctness under read and I/O load: " + category}})
    return jobs, {"selected": selected, "excluded": excluded, "policy": "fixture-scoped light/heavy, nonserial correctness"}


def save_manifest(path, manifest):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    temporary = path + ".tmp"
    with open(temporary, "w") as fh:
        json.dump(manifest, fh, indent=1, ensure_ascii=False)
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(temporary, path)


def for_target(spec, target):
    """The preset's spec on the nightly target. A twin preset keeps the twin's level on the lane
    (intensity 0.6 = one below the lane's own 'large' = the twin's 'knee') and the twin's small
    continuity template: with the lane's 4 vCPU / 8 GB kortix-twin boxes its four storms plus the
    victims outgrow the lane's 2 × 40 allocatable vCPU, and the victims are graded on refusals."""
    spec = dict(spec)
    if spec.get("target") != target:
        if spec.get("target") == "twin" and target == "lane":
            spec["load"] = [{**e, "intensity": min(float(e.get("intensity", 1.0)), 0.6)} if e.get("gen") != "mix" else e
                            for e in spec.get("load") or []]
            tpl = _twin_template()
            if tpl and not spec.get("template"):
                spec["template"] = tpl
        spec["target"] = target
    return spec


def _secs(ms):
    return f"{int(ms) / 1000:.1f} s"


def plain(reason):
    """One engine reason in words a person reads at 9 am. None drops it (bookkeeping notes)."""
    r = reason.strip()
    if r.startswith("no baseline"):
        return None
    m = re.match(r"gap (\d+) ms > (\d+) ms budget(.*)", r)
    if m:
        return f"went silent for {_secs(m.group(1))} (budget {_secs(m.group(2))}){m.group(3)}"
    if "no capacity" in r:
        kinds = sorted(set(re.findall(r"'reason': '([a-z_]+)'", r)))
        return ("a create was refused: 503 no capacity" + (f" (hosts excluded: {', '.join(kinds)})" if kinds else "")
                + " — the client's retries (~22 s) ran out")
    if "host saturated" in r:
        what = "fork" if "fork" in r else "start/resume"
        return f"a {what} was refused: 503 host saturated — the client's retries (~22 s) ran out"
    m = re.search(r"no 200 with '[^']+' in (\d+)s", r)
    if m:
        return f"waking the stopped box through its preview URL got no answer in {m.group(1)} s"
    m = re.match(r"([\w:.]+) (\d+) ms vs C0 (\d+) ms \(> ([\d.]+)×\)", r)
    if m:
        return f"{m.group(1)} took {_secs(m.group(2))} vs {_secs(m.group(3))} with no load (> {m.group(4)}×)"
    m = re.match(r"latency p99 (\d+) ms vs C0 (\d+) ms", r)
    if m:
        return f"p99 latency {m.group(1)} ms vs {m.group(2)} ms with no load"
    return r[:180]


def explain(row, name, grade, reasons, reps, suspect):
    """'W5 interactive terminal ✗ in 3 of 3 reps: went silent for 2.1 s (budget 1.0 s) …'."""
    groups = {}   # the same kind of reason from several reps collapses to its worst instance, ×n
    for x in reasons or []:
        p = plain(x)
        if not p:
            continue
        key = re.sub(r"\s+", " ", re.sub(r"\(hosts excluded[^)]*\)", "", re.sub(r"\d+(\.\d+)?", "#", p))).strip()
        num = float((re.findall(r"\d+(?:\.\d+)?", p) or ["0"])[0])
        best, n, bnum = groups.get(key, (p, 0, -1.0))
        if num > bnum or (num == bnum and len(p) > len(best)):
            best, bnum = p, num
        groups[key] = (best, n + 1, bnum)
    words = [b + (f" (×{n})" if n > 1 else "") for b, n, _ in groups.values()]
    # what interrupted the user first, then what only slowed them down
    hard = ("refused", "silent", "no answer", "wrong", "without an echo", "never echoed", "lost", "failed")
    words.sort(key=lambda w: 0 if any(h in w for h in hard) else 1)
    n_bad = sum(1 for g in reps or [] if g == grade)
    head = f"{row} {name} {grade}" + (f" in {n_bad} of {len(reps)} reps" if reps else "")
    text = head + (": " + "; ".join(words[:3]) if words else "")
    if suspect:
        text += " — SUSPECT: " + "; ".join(suspect)[:400]
    return text


def failed_why(r):
    err = r.get("error") or ""
    m = re.match(r"gave up waiting (\d+)s for (\w+): (.*)", err)
    if m:
        return (f"never started: waited {int(m.group(1)) // 60} min for the {m.group(2)} and it never came free "
                f"({m.group(3)}) — a scheduling outcome, not a platform result")
    return "the run itself failed: " + (err[:300] or "no error recorded (see runner.log)")


def leaked_of(s):
    """A summary's leaked count as a regression line, or None. Older runs wrote the sweep's Fail
    message (a string) there, and `str > 0` raised TypeError: the leak crashed the report."""
    v = (s or {}).get("leaked")
    if isinstance(v, str) and v:
        return f"leaked: {v[:200]}"
    if isinstance(v, (int, float)) and v > 0:
        return f"leaked {int(v)} sandbox(es) after the run's own sweep"
    return None


def regressions(now, prev):
    out = []
    s, p = outcome(now), outcome(prev) if prev else {}
    if s["verdict"] != "PASS":
        detail = "; ".join(f"{r['scope']}: {r['detail']}" for r in s["verdict_reasons"])
        out.append(f"run {s['verdict']}: {detail[:800]}")
    if (s.get("state_loss") or 0) > 0:
        out.append(f"state_loss {s['state_loss']}")
    if leaked_of(s):
        out.append(leaked_of(s))
    eligible = comparison(now, prev)["eligible"]
    for w, g in (s.get("grades") or {}).items():
        pg = (p.get("grades") or {}).get(w)
        if prev is None and g == "✗":   # the first night of a preset on a target: a ✗ is still a contract break
            out.append(f"{w} ✗ (no earlier night to compare)")
        if eligible and pg in RANK and g in RANK and RANK[g] > RANK[pg]:
            out.append(f"{w} {pg} -> {g}: {'; '.join((s.get('why') or {}).get(w) or [])[:160]}")
    for c, v in (s.get("checks") or {}).items():
        pv = (p.get("checks") or {}).get(c) or {}
        def rate(x):
            n = (x.get("pass") or 0) + (x.get("fail") or 0)
            return (x.get("fail") or 0) / n if n else 0.0
        if eligible and pv and rate(v) - rate(pv) > 0.05:
            out.append(f"check {c} fail rate {rate(pv):.0%} -> {rate(v):.0%}")
    return out


def leak_check(runs, now=None):
    """[{target, org, run, state, ended, n, boxes}]: boxes still up of a finished run more than
    LEAK_GRACE_S after it ended (or of an ll- run the API does not list, UNKNOWN_RUN_GRACE_S after
    its id's timestamp). Lists every org giga holds a key for on each target (loadkit.key_files),
    with each org's own key read inside this process, never printed."""
    import sys
    if GIGA_DIR not in sys.path:
        sys.path.insert(0, GIGA_DIR)
    import loadkit as lk
    import loadlab_engine as eng
    now = now or time.time()
    known = {str(r.get("id", "")).lower(): r for r in runs}
    targets = sorted({r.get("target") for r in runs if r.get("target") in eng.TARGETS} | {"lane"})
    out = []
    for target in targets:
        cfg = eng._target_cfg(target)
        if not cfg.get("api") or "api.platinum.dev" in cfg["api"]:
            continue   # never prod
        for label, c in lk.clients(cfg["api"], lk.key_files(cfg, eng.TARGETS[target][0]), "leak-check"):
            rows, code = lk._list_all(c, "/v1/sandboxes")
            if code != 200:
                out.append({"target": target, "org": label, "error": f"list HTTP {code}: cannot prove this org is clean"})
                continue
            live = [x for x in rows if x.get("state") != "deleted"]
            tagged = {str(lk.run_of(x)).lower() for x in live if str(lk.run_of(x) or "").lower().startswith("ll-")}
            # every finished run this API lists (its born.jsonl finds an untagged fork child too),
            # plus any ll- run seen on a box that the API does not list (a deleted run dir)
            for run in sorted(tagged | {k for k, r in known.items() if r.get("target") == target}):
                r = known.get(run)
                if r is None:
                    t0 = lk.run_started(run)
                    if t0 is None or now - t0 < UNKNOWN_RUN_GRACE_S:
                        continue
                    r = {"id": run, "state": "unknown (not listed by the API)", "ended": None}
                elif r.get("state") not in TERMINAL or now - float(r.get("ended") or now) < LEAK_GRACE_S:
                    continue   # still running, or ended < 10 min ago: its own sweep may be on it
                mine = lk.run_boxes(live, run, born=eng.born_of(os.path.join(eng.ROOT, r["id"])))
                if mine:
                    out.append({"target": target, "org": label, "run": r["id"], "state": r.get("state"),
                                "ended": r.get("ended"), "n": len(mine),
                                "boxes": [f"{x.get('id')}:{x.get('state')}" for x in mine[:10]]})
    return out


def leak_lines(leaks):
    lines = []
    for x in leaks:
        if x.get("error"):
            lines.append(f"leak guard: {x['target']} {x['org']}: {x['error']}")
            continue
        when = time.strftime("%H:%M UTC", time.gmtime(x["ended"])) if x.get("ended") else "?"
        lines.append(f"leak: {x['n']} sandbox(es) of {x['run']} ({x['state']}, ended {when}) still up in "
                     f"{x['org']} on {x['target']} — LOADLAB.md promises nothing is left behind ({', '.join(x['boxes'][:3])})")
    return lines


def guard(runs_hint=(), wait=True):
    """Run leak_check over every run the API lists, first waiting (at most LEAK_GRACE_S) until the
    newest of runs_hint has been over for LEAK_GRACE_S, so tonight's runs are covered too."""
    if wait:
        ends = [float(r.get("ended") or 0) for r in runs_hint]
        pause = min(LEAK_GRACE_S, max(0.0, max(ends, default=0.0) + LEAK_GRACE_S + 5 - time.time()))
        if pause:
            print(f"[nightly] leak guard waits {int(pause)} s (10 min after the last run's end)", flush=True)
            time.sleep(pause)
    runs = unwrap(call("GET", "/runs?limit=200"), "runs") or []
    return leak_check(runs)


def alert(title, body):
    """Better Stack via the prod synthetic's sender (/opt/giga/alert.py send(), DSN in /etc/giga/alert.dsn)."""
    import sys
    sys.path.insert(0, "/opt/giga")
    try:
        import alert as giga_alert
        giga_alert.send(title, level="error", tags={"kind": "loadlab-nightly"}, extra={"detail": body[:4000]})
    except Exception as e:  # noqa: BLE001 — a failed alert must not hide the report
        print(f"[nightly] alert failed: {e}", flush=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--wait-h", type=float, default=10.0)
    ap.add_argument("--target", default=os.environ.get("LOADLAB_NIGHTLY_TARGET", "lane"),
                    help="run every preset here (default lane); 'preset' keeps each preset's own target")
    ap.add_argument("--rebuild", metavar="DATE", help="re-derive that night's report from its runs (no alert)")
    ap.add_argument("--suspect", action="append", default=[], help="with --rebuild: a confounder to attach to every finished run")
    ap.add_argument("--leak-check", action="store_true", help="only the leave-nothing-behind guard: exit 1 on a leak")
    ap.add_argument("--no-alert", action="store_true", help="report, do not raise a Better Stack event")
    profile = ap.add_mutually_exclusive_group()
    profile.add_argument("--benchmark-profile", choices=["baseline"],
                         help="exact fixed eight-load correctness-first cohort (lane only)")
    ap.add_argument("--feature", action="append", default=[], help="additive benchmark feature ID; repeatable")
    ap.add_argument("--pin-id", help="existing immutable candidate pin (64 lowercase hex; benchmark profile only)")
    profile.add_argument("--correctness-battery", action="store_true",
                    help="add conservative stable-feature correctness batches under load (lane only)")
    a = ap.parse_args()
    if a.correctness_battery and a.target != "lane":
        ap.error("--correctness-battery requires --target lane")
    if a.feature and not a.benchmark_profile:
        ap.error("--feature requires --benchmark-profile baseline")
    if a.pin_id is not None:
        if not a.benchmark_profile:
            ap.error("--pin-id requires --benchmark-profile baseline")
        if not re.fullmatch(r"[0-9a-f]{64}", a.pin_id):
            ap.error("--pin-id must be a complete 64-character lowercase hexadecimal stored pin ID")
    if a.benchmark_profile and (a.target != "lane" or a.rebuild or a.leak_check):
        ap.error("--benchmark-profile requires --target lane and cannot rebuild or run only leak checks")
    if a.rebuild:
        return rebuild(a.rebuild, a.suspect)
    if a.leak_check:
        leaks = guard(wait=False)
        verdict = "FAIL" if any(not leak.get("error") for leak in leaks) else "INVALID" if leaks else "PASS"
        print(json.dumps({"verdict": verdict, "verdict_reasons": leak_lines(leaks), "leaks": leaks}, indent=1, ensure_ascii=False))
        if leaks and not a.no_alert:
            alert(f"giga Load Lab: {len(leaks)} leak(s)", "\n".join(leak_lines(leaks)))
        return 1 if leaks else 0
    compiled = None
    runtime = None
    admission_interval = None
    if a.benchmark_profile:
        if GIGA_DIR not in sys.path:
            sys.path.insert(0, GIGA_DIR)
        import benchmark_plan
        try:
            compiled = benchmark_plan.plan(a.feature)
        except ValueError as exc:
            ap.error(str(exc))
        payloads = compiled["native"]["payloads"]
        if len(payloads) != 8:
            ap.error("benchmark compiler did not produce the complete eight-load cohort")
        presets = [{"id": load_id, "spec": spec} for load_id, spec in payloads.items()]
        cat = {}
        if not a.dry_run:
            runtime = call("GET", "/benchmark/runtime?target=lane")
            identity = runtime.get("runtime_identity")
            source = runtime.get("source")
            if not isinstance(identity, str) or not re.fullmatch(r"sha256:[0-9a-f]{64}", identity):
                ap.error("benchmark runtime has no complete actual runtime identity")
            if not isinstance(source, dict) or any(
                not isinstance(source.get(key), str) or not re.fullmatch(r"(?:sha256:)?[0-9a-f]{64}", source[key])
                for key in ("catalog_sha256", "instrument_sha256", "source_sha256")
            ):
                ap.error("benchmark runtime lacks producer/source authority")
            if source["catalog_sha256"].removeprefix("sha256:") != compiled["selection"]["catalog_sha256"].removeprefix("sha256:"):
                ap.error("local compiler and producer catalog authority differ")
            admission = runtime.get("admission") or {}
            interval = admission.get("minimum_interval_s")
            if type(interval) not in (int, float) or not math.isfinite(interval) or not 0 < interval <= 600:
                ap.error("producer has no bounded run-queue admission policy; no cohort has been submitted")
            admission_interval = interval + .1
            if a.pin_id is not None:
                pin = call("GET", f"/benchmark/pins/{a.pin_id}")
                pinned = pin.get("manifest") if isinstance(pin, dict) else None
                if not isinstance(pinned, dict) or pin.get("pin_id") != a.pin_id:
                    ap.error("stored benchmark pin is unavailable or malformed")
                if pinned.get("feature_ids") != compiled["selection"]["feature_ids"]:
                    ap.error("stored benchmark pin features differ from the resolved profile")
                candidate = (pinned.get("arms") or {}).get("candidate") or {}
                if candidate.get("product_identity") != identity:
                    ap.error("stored benchmark pin candidate identity differs from the actual runtime")
    else:
        cat = unwrap(call("GET", "/catalog"), "catalog")
        presets = cat.get("presets") or []
    selection = {"selected": [], "excluded": []}
    if a.correctness_battery:
        extra, selection = correctness_plan(cat, a.target)
        presets = [*presets, *extra]
    names = {w["id"]: w.get("name", w["id"]) for w in cat.get("workflows") or []}
    date = time.strftime("%Y-%m-%d", time.gmtime())
    jobs = []
    manifest_path = os.path.join(OUT_DIR, time.strftime("%Y-%m-%dT%H%M%SZ", time.gmtime()) + f"-{os.getpid()}-manifest.json")
    manifest = {"date": date, "target": a.target, "correctness_battery": a.correctness_battery,
                "selection": selection, "jobs": [], "state": "submitting"}
    if compiled is not None:
        manifest.update(cohort_kind="correctness-first-tail-v1",
                        benchmark_profile=next(iter(payloads.values()))["benchmark_profile"])
        if runtime is not None:
            manifest.update(expected_runtime_identity=runtime["runtime_identity"],
                            benchmark_source=runtime["source"])
            if a.pin_id is not None:
                manifest["benchmark_pin_id"] = a.pin_id
        elif a.pin_id is not None:
            manifest["prerequisites"] = [
                f"Before submission, stored pin {a.pin_id} must exist and match resolved features and actual candidate runtime."
            ]
    for p in presets:
        spec = dict(p["spec"]) if compiled is not None else for_target(
            p["spec"], p["spec"]["target"] if a.target == "preset" else a.target)
        if runtime is not None:
            spec["expected_runtime_identity"] = runtime["runtime_identity"]
            if a.pin_id is not None:
                spec["benchmark_pin_id"] = a.pin_id
        spec["label"] = f"[nightly {p['id']}] " + spec.get("label", p["id"])
        spec["preset"] = p["id"]
        spec["wait_s"] = max(int(spec.get("wait_s") or 0), 3600)   # the engine's cap: outwait a lane plan item
        entry = {"preset": p["id"], "target": spec["target"], "spec": spec,
                 "requested_checks": list(spec.get("checks") or []), "state": "planned"}
        if p["spec"]["target"] != spec["target"]:
            entry["note"] = f"preset target {p['spec']['target']}, run on {spec['target']}"
        manifest["jobs"].append(entry)
    if a.dry_run:
        print(json.dumps(manifest, indent=1, ensure_ascii=False))
        return 0
    save_manifest(manifest_path, manifest)
    print(f"[nightly] manifest {manifest_path} ({len(manifest['jobs'])} planned jobs)", flush=True)
    last_admission = None
    for entry in manifest["jobs"]:
        if admission_interval is not None and last_admission is not None:
            time.sleep(max(0, last_admission + admission_interval - time.monotonic()))
        spec = entry["spec"]
        entry["state"] = "submitting"
        entry["submission_started_at"] = time.time()
        save_manifest(manifest_path, manifest)
        last_admission = time.monotonic()
        try:
            r = unwrap(call("POST", "/runs", spec), "run")
        except Exception as exc:  # noqa: BLE001 — retain an ambiguous submission, never silently retry a POST
            entry.update(state="submission_error", error=f"{type(exc).__name__}: {exc}"[:300])
            save_manifest(manifest_path, manifest)
            continue
        job = {"preset": entry["preset"], "id": r["id"], "target": spec["target"],
               "requested_checks": list(spec.get("checks") or []),
               **({"note": entry["note"]} if entry.get("note") else {})}
        jobs.append(job)
        entry.update(id=r["id"], state="submitted")
        save_manifest(manifest_path, manifest)
        print(f"[nightly] {entry['preset']} -> {r['id']} ({spec['target']})", flush=True)
    manifest["state"] = "waiting"
    save_manifest(manifest_path, manifest)
    deadline = time.time() + a.wait_h * 3600
    pending = {j["id"] for j in jobs}
    while pending and time.time() < deadline:
        for rid in list(pending):
            r = unwrap(call("GET", f"/runs/{rid}"), "run")
            if r.get("state") in TERMINAL:
                pending.discard(rid)
        time.sleep(60)
    report, bad = build_report(date, jobs, names)
    report["selection"] = selection
    report["correctness_battery"] = a.correctness_battery
    report["manifest"] = manifest_path
    for key in ("cohort_kind", "benchmark_profile", "expected_runtime_identity", "benchmark_source", "benchmark_pin_id"):
        if key in manifest:
            report[key] = manifest[key]
    report["submission_errors"] = [entry for entry in manifest["jobs"] if entry["state"] != "submitted"]
    if pending:
        report["unfinished"] = sorted(pending)
        bad.append(f"{len(pending)} run(s) did not finish within {a.wait_h} h")
    try:
        tonight = [unwrap(call("GET", f"/runs/{j['id']}"), "run") for j in jobs]
        leaks = guard(tonight)
    except Exception as e:  # noqa: BLE001 — a guard that cannot look is itself a finding
        leaks = [{"target": a.target, "org": "?", "error": f"leak guard failed: {type(e).__name__}: {str(e)[:200]}"}]
    report["leaks"] = leaks
    bad += leak_lines(leaks)
    report_verdict(report)
    if report["verdict"] != "PASS" and not bad:
        bad += report["verdict_reasons"]
    write_report(report, date)
    manifest["state"] = "finished"
    manifest["verdict"] = report["verdict"]
    manifest["ended"] = time.time()
    save_manifest(manifest_path, manifest)
    if bad and not a.no_alert:
        alert(f"giga Load Lab nightly: {len(bad)} regression(s) {date}", "\n".join(bad))
    return 1 if bad or report["verdict"] != "PASS" else 0


def build_report(date, jobs, names, extra_suspect=None):
    report = {"date": date, "ts": time.time(), "runs": []}
    bad = []
    for j in jobs:
        r = unwrap(call("GET", f"/runs/{j['id']}"), "run")
        prev_id = previous(j["preset"], j["id"], j["target"])
        prev = unwrap(call("GET", f"/runs/{prev_id}"), "run") if prev_id else None
        if extra_suspect and r.get("state") == "done":
            summary = r.get("summary") or {}
            r = {**r, "summary": {**summary,
                 "suspect": (summary.get("suspect") or r.get("suspect") or []) + list(extra_suspect)}}
        s = outcome(r)
        suspect = s.get("suspect") or r.get("suspect") or []
        why = {}
        if r.get("state") == "done":
            regs = regressions(r, prev)
            for w, g in (s.get("grades") or {}).items():
                if g == "✗":
                    why[w] = explain(w, names.get(w, ""), g, (s.get("why") or {}).get(w), (s.get("rep_grades") or {}).get(w), suspect)
            if suspect and not why:
                why["run"] = "no ✗, but SUSPECT: " + "; ".join(suspect)[:400]
        else:
            regs = [f"run {s['verdict']}: ended {r.get('state')}"] + ([leaked_of(s)] if leaked_of(s) else [])
            why["run"] = failed_why(r)
        report["runs"].append({**{k: v for k, v in j.items() if k in ("preset", "id", "target", "note", "requested_checks")},
                               "state": r.get("state"), "previous": prev_id,
                               "verdict": s["verdict"], "verdict_reasons": s["verdict_reasons"],
                               "grades": s.get("grades"), "checks": s.get("checks"),
                               "comparison": comparison(r, prev),
                               "why": why, "suspect": suspect, "regressions": regs})
        if regs:
            bad.append(f"{j['preset']} ({j['id']} vs {prev_id}): " + "; ".join(regs)
                       + ("".join(f"\n  {t}" for t in why.values())))
    return report_verdict(report), bad


def write_report(report, date):
    os.makedirs(OUT_DIR, exist_ok=True)
    with open(f"{OUT_DIR}/{date}.json", "w") as handle:
        json.dump(report, handle, indent=1, ensure_ascii=False)
    with open(f"{OUT_DIR}/latest.json", "w") as handle:
        json.dump(report, handle, indent=1, ensure_ascii=False)
    print(json.dumps(report, indent=1, ensure_ascii=False)[:6000])


def rebuild(date, extra_suspect):
    """Refresh receipt details without erasing the original battery's unfinished disposition."""
    with open(f"{OUT_DIR}/{date}.json") as handle:
        old = json.load(handle)
    cat = unwrap(call("GET", "/catalog"), "catalog")
    names = {w["id"]: w.get("name", w["id"]) for w in cat.get("workflows") or []}
    jobs = [{k: r[k] for k in ("preset", "id", "target", "note", "requested_checks") if k in r} for r in old.get("runs") or []]
    report, _ = build_report(date, jobs, names, extra_suspect)
    report["ts"] = old.get("ts", report["ts"])
    report["rebuilt"] = time.time()
    report["leaks"] = old.get("leaks") or []
    for key in ("selection", "manifest", "submission_errors", "unfinished", "correctness_battery",
                "cohort_kind", "benchmark_profile", "expected_runtime_identity", "benchmark_source", "benchmark_pin_id"):
        if key in old:
            report[key] = old[key]
    report_verdict(report)
    if extra_suspect:
        report["suspect_note"] = list(extra_suspect)
    write_report(report, date)
    return 0 if report["verdict"] == "PASS" else 1


if __name__ == "__main__":
    raise SystemExit(main())
