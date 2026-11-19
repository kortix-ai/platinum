#!/usr/bin/env python3
"""benchloop — the control loop. A continuous ascent optimization over the
Platinum overcommit knobs, writing live state the panel renders: the multi-armed
bandit (which search strategy is winning), the empirical-Bernstein cut-early
race, the convergence curve, the Pareto front, and study stats.

  python3 benchloop.py            optimize (BENCH_MODE=sim default | live)
  python3 benchloop.py knee       stress-to-break ramp on the bench, then exit

BENCH_MODE=live drives REAL sandboxes on the isolated bench lane through
ascent.adapters.platinum_live (host allowlist; *.platinum.dev refused). It needs
BENCH_API, BENCH_API_KEY, BENCH_ADMIN_TOKEN (knob writes) and BENCH_TEMPLATE.
Runs off-bench (in the prod observability sandbox), never on the bench itself.
"""
from __future__ import annotations

import json
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # ascent/ sits alongside

from ascent import LAHC, TPE, MedianPruner, Portfolio, RandomSearch, Study, race
from ascent.adapters.platinum import PlatinumEvaluator, platinum_space
from ascent.feasibility import scalarize
from ascent.types import Pruned

STATE = os.environ.get("BENCH_STATE", "/root/benchstate.json")
DB = os.environ.get("BENCH_DB", "/root/benchloop.db")
KNEE = os.environ.get("BENCH_KNEE", "/root/kneestate.json")
PACE = float(os.environ.get("BENCH_PACE", "0.4"))
MODE = os.environ.get("BENCH_MODE", "sim")
# A live evaluation is a real storm (minutes), so the race re-measures fewer
# candidates, fewer times, and less often than on the simulator.
RACE_EVERY = int(os.environ.get("BENCH_RACE_EVERY", "25" if MODE == "sim" else "8"))
RACE_ROUNDS = int(os.environ.get("BENCH_RACE_ROUNDS", "40" if MODE == "sim" else "4"))
RACE_TOP = int(os.environ.get("BENCH_RACE_TOP", "6" if MODE == "sim" else "3"))
# The control arm: prod's live knob values (read from prod's config.json,
# 2026-10-14). Re-measured every CONTROL_EVERY trials, it gives the noise band
# (CV) a candidate must beat, and catches drift that is the bench's, not the
# candidate's (benchmark-design.md §5 rule 4).
PROD_BASELINE = {"overcommit.ram_alloc_ratio": 1.3, "overcommit.cpu_alloc_ratio": 1.0,
                 "overcommit.host_cpu_refuse_pct": 85.0, "overcommit.host_ram_refuse_pct": 90.0,
                 "warmpool.spare_multiplier": 0.0}
CONTROL_EVERY = int(os.environ.get("BENCH_CONTROL_EVERY", "0" if MODE == "sim" else "5"))
_controls: list = []


def _cv(xs):
    xs = [x for x in xs if x is not None]
    if len(xs) < 2:
        return None
    m = sum(xs) / len(xs)
    return (sum((x - m) ** 2 for x in xs) / (len(xs) - 1)) ** 0.5 / m if m else None


def run_control(ev):
    try:
        res = ev.evaluate(dict(PROD_BASELINE))
    except Exception as e:
        print(f"control errored: {e!r}", flush=True)
        return
    _controls.append({"ts": time.time(), "cost": res.objectives.get("cost_per_ktask"),
                      "p95": res.objectives.get("spawn_p95_ms"), "feasible": res.feasible})
    del _controls[:-60]


def _atomic_write(path, obj):
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(obj, f)
    os.replace(tmp, path)


def run_race(study, ev, weights):
    tops = [c for c, _ in study.top(RACE_TOP)]
    if len(tops) < 2:
        return None
    winner, info = race(tops, lambda c, seed: scalarize(ev.evaluate(c), weights),
                        rounds=RACE_ROUNDS, delta=0.2, B=200.0, min_samples=min(4, RACE_ROUNDS))
    return {"n": len(tops), "survivors": info["survivors"], "cuts": info["cut_log"],
            "winner_index": info["winner_index"], "samples": info["samples"],
            "means": {str(k): (round(v, 1) if v is not None else None) for k, v in info["means"].items()}}


_last_write = [0.0]


def write_state(study, opt, ev, last_race, force=False):
    # The panel polls every 2 s; rescanning the study more often than once a
    # second only steals time from the trials.
    if not force and time.time() - _last_write[0] < 1.0:
        return
    _last_write[0] = time.time()
    hist = study.history()
    conv, best = [], None
    for h in hist:
        if h["feasible"] and (best is None or h["scalar"] < best):
            best = h["scalar"]
        conv.append(best if best is not None else (hist[0]["scalar"] if hist else 0))
    feas = sum(1 for h in hist if h["feasible"])
    b = study.best()
    ctl = [c for c in _controls if c["feasible"]]
    ctl_cost = sorted(c["cost"] for c in ctl)
    ctl_med = ctl_cost[len(ctl_cost) // 2] if ctl_cost else None
    best_cost = b[2].objectives.get("cost_per_ktask") if b else None
    _atomic_write(STATE, {
        "ts": time.time(),
        "mode": MODE,
        "objectives": list(ev.objectives),
        "counts": {"done": study.count("done"), "pruned": study.count("pruned")},
        "feasible_pct": (100.0 * feas / len(hist)) if hist else 0.0,
        "cost": study.total_cost(),
        "convergence": [round(x, 3) for x in conv[-150:]],
        "pareto": [[round(r.objectives.get(o, 0), 3) for o in ev.objectives] for _, r in study.pareto()],
        "best": ({"objectives": {k: round(v, 3) for k, v in b[2].objectives.items()},
                  "config": {k: (round(v, 3) if isinstance(v, float) else v) for k, v in b[1].items()}}
                 if b else None),
        "bandit": opt.report(),
        "race": last_race,
        "control": {"baseline": PROD_BASELINE, "runs": _controls[-30:],
                    "cv_cost": _cv([c["cost"] for c in ctl]), "cv_p95": _cv([c["p95"] for c in ctl]),
                    "median_cost": ctl_med,
                    # negative = cheaper than prod's config; only claimed once it beats the noise band
                    "best_vs_prod": ((best_cost - ctl_med) / ctl_med) if (best_cost and ctl_med) else None},
    })


def make_evaluator():
    if MODE != "live":
        return PlatinumEvaluator()
    from ascent.adapters.platinum import REGISTRY_SNAPSHOT
    from ascent.adapters.platinum_live import (BenchTarget, Ledger, LiveBackend, apply_app_config,
                                               reap_bench_sandboxes)
    target = BenchTarget()
    reaped = reap_bench_sandboxes(target)
    if reaped:
        print(f"janitor: deleted {len(reaped)} abandoned bench sandboxes", flush=True)
    rungs = tuple((int(x), int(x)) for x in os.environ.get("BENCH_RUNGS", "8,16,32").split(","))
    backend = LiveBackend(target, lambda t, c: apply_app_config(t, c, bounds=REGISTRY_SNAPSHOT),
                          os.environ.get("BENCH_TEMPLATE", "pt-base"),
                          rungs=rungs, ledger=Ledger(),
                          retries=int(os.environ.get("BENCH_RETRIES", "8")),
                          p95_budget_ms=float(os.environ.get("BENCH_P95_BUDGET_MS", "30000")))
    return PlatinumEvaluator(backend=backend)


def knee():
    from ascent.adapters.platinum import REGISTRY_SNAPSHOT
    from ascent.adapters.platinum_live import BenchTarget, Ledger, apply_app_config, find_knee
    levels = tuple(int(x) for x in os.environ.get("BENCH_KNEE_LEVELS", "1,2,4,8,12,16,20,24,32,48,64").split(","))
    target = BenchTarget()
    # The knee is a property of a config: measure it at prod's knob values.
    applied = apply_app_config(target, dict(PROD_BASELINE), bounds=REGISTRY_SNAPSHOT)
    print(f"knee at prod config: {applied}", flush=True)
    time.sleep(5)
    t0 = time.time()

    def on_level(rows, kn):
        _atomic_write(KNEE, {"ts": time.time(), "started": t0, "done": False, "knee": kn,
                             "rows": [{k: r.get(k) for k in ("concurrency", "n", "verified", "success_rate",
                                                             "ready_p50", "ready_p95", "srv_p95", "cp_ok",
                                                             "broke", "outcomes", "errors")} for r in rows]})

    rows, kn = find_knee(target, os.environ.get("BENCH_TEMPLATE", "pt-base"), levels=levels,
                         p95_budget_ms=float(os.environ.get("BENCH_KNEE_P95_BUDGET_MS", "30000")),
                         ledger=Ledger(), on_level=on_level)
    on_level(rows, kn)
    st = json.load(open(KNEE))
    st["done"] = True
    _atomic_write(KNEE, st)
    print(f"knee = {kn}  (levels run: {[r['concurrency'] for r in rows]})", flush=True)


def main():
    space = platinum_space()
    ev = make_evaluator()
    weights = {o: 1.0 for o in ev.objectives}
    study = Study(DB, list(ev.objectives), weights)
    opt = Portfolio([RandomSearch(space, weights, seed=1), LAHC(space, weights, seed=2),
                     TPE(space, weights, seed=3)], weights, seed=7)
    pruner = MedianPruner()
    last_race = None
    i = 0
    print(f"benchloop[{MODE}] → {STATE} (db {DB})", flush=True)
    write_state(study, opt, ev, last_race, force=True)  # the panel shows this mode at once, not a stale file
    if CONTROL_EVERY:
        run_control(ev)  # anchor the noise band before the first candidate
    while True:
        i += 1
        if CONTROL_EVERY and i % CONTROL_EVERY == 0:
            run_control(ev)
        tid = study.new_trial_id()
        cfg = opt.ask(tid)
        study.record_ask(tid, cfg, producer="portfolio")
        try:
            res = ev.evaluate(cfg, report=lambda r, v: pruner.report(r, v))
        except Pruned:
            study.record_pruned(tid)
            write_state(study, opt, ev, last_race)
            time.sleep(PACE)
            continue
        except Exception as e:  # a live trial can die (CP restart, network): log, back off, keep looping
            print(f"trial {tid} errored: {e!r}", flush=True)
            study.record_pruned(tid)
            write_state(study, opt, ev, last_race)
            time.sleep(10)
            continue
        opt.tell(tid, cfg, res)
        study.record_result(tid, res)
        if i % RACE_EVERY == 0:
            last_race = run_race(study, ev, weights)
        write_state(study, opt, ev, last_race, force=(MODE == "live"))
        time.sleep(PACE)


if __name__ == "__main__":
    knee() if sys.argv[1:] == ["knee"] else main()
