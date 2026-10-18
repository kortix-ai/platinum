"""ascent CLI.

  python -m ascent.cli run   --example synthetic --trials 300 --workers 8 --db study.db
  python -m ascent.cli run   --space mypkg.mod:space --evaluator mypkg.mod:Eval --db study.db
  python -m ascent.cli best  --db study.db
  python -m ascent.cli pareto --db study.db
  python -m ascent.cli status --db study.db

A target is either the built-in `--example NAME` or a user `--space mod:attr`
plus `--evaluator mod:attr` (attr may be a build() returning (space, evaluator),
an instance, or a class).
"""
from __future__ import annotations

import argparse
import importlib
import json

from .optimizer import LAHC, TPE, RandomSearch
from .portfolio import Portfolio
from .pruner import MedianPruner
from .runner import run
from .study import Study
from .surrogate import SurrogateBackend
from .transfer import WarmStart, Warmstarted


def _load(ref: str):
    mod_name, _, attr = ref.partition(":")
    mod = importlib.import_module(mod_name)
    return getattr(mod, attr)


def _resolve_target(args):
    if args.example:
        mod = importlib.import_module(f"ascent.examples.{args.example}")
        return mod.build()
    if not (args.space and args.evaluator):
        raise SystemExit("provide --example NAME, or both --space mod:attr and --evaluator mod:attr")
    space_obj = _load(args.space)
    space = space_obj() if callable(space_obj) and not hasattr(space_obj, "params") else space_obj
    ev = _load(args.evaluator)
    evaluator = ev() if isinstance(ev, type) else ev
    return space, evaluator


def _build_optimizer(kind, space, weights):
    if kind == "random":
        return RandomSearch(space, weights, seed=1)
    if kind == "lahc":
        return LAHC(space, weights, seed=2)
    if kind == "tpe":
        return TPE(space, weights, seed=4)
    if kind == "surrogate":
        return SurrogateBackend(space, weights, seed=5)
    # default: portfolio bandit over the cheap-to-run backends
    return Portfolio(
        [RandomSearch(space, weights, seed=1), LAHC(space, weights, seed=2),
         TPE(space, weights, seed=4)],
        weights, seed=3,
    )


def cmd_run(args):
    space, evaluator = _resolve_target(args)
    weights = {o: 1.0 for o in evaluator.objectives}
    study = Study(args.db, objectives=list(evaluator.objectives), weights=weights)
    optimizer = _build_optimizer(args.optimizer, space, weights)
    if args.transfer:
        priors = [Study(p, objectives=list(evaluator.objectives), weights=weights)
                  for p in args.transfer]
        warm = WarmStart(space, priors)
        optimizer = Warmstarted(optimizer, warm, n_seed=args.seed_from_priors)
        print(f"warm-start: {len(warm.priors)} prior studies, {args.seed_from_priors} seed trials")
    pruner = MedianPruner() if args.prune else None
    run(space, evaluator, study, optimizer, pruner=pruner,
        n_trials=args.trials, workers=args.workers)
    print(f"done: {study.count('done')} evaluated, {study.count('pruned')} pruned, "
          f"total cost {study.total_cost():.1f}")
    if hasattr(optimizer, "credit_report"):
        print("portfolio credit:", {k: round(v, 3) for k, v in optimizer.credit_report().items()})
    _print_best(study)


def _print_best(study: Study):
    b = study.best()
    if not b:
        print("no feasible-or-any completed trial yet")
        return
    tid, cfg, res = b
    print(f"best trial {tid[:8]}  feasible={res.truly_feasible}  "
          f"objectives={ {k: round(v,3) for k,v in res.objectives.items()} }")
    print("  config:", json.dumps({k: (round(v, 3) if isinstance(v, float) else v)
                                    for k, v in cfg.items()}))


def cmd_best(args):
    _print_best(Study(args.db, objectives=[], weights={}))


def cmd_pareto(args):
    study = Study(args.db, objectives=[], weights={})
    # objectives come from stored rows; infer from first done row
    front = study.pareto()
    print(f"pareto front: {len(front)} non-dominated trials")
    for tid, r in sorted(front, key=lambda x: sorted(x[1].objectives.items())):
        print(f"  {tid[:8]}  { {k: round(v,3) for k,v in r.objectives.items()} }  "
              f"feasible={r.truly_feasible}")


def cmd_selftest(args):
    from .selftest import run as run_selftest
    raise SystemExit(run_selftest())


def cmd_watch(args):
    from .dashboard import watch
    watch(args.db, interval=args.interval, once=args.once)


def cmd_report(args):
    from .dashboard import render_html, snapshot
    study = Study(args.db, objectives=[], weights={})
    out = args.html or "ascent-report.html"
    with open(out, "w") as f:
        f.write(render_html(snapshot(study), args.db, interval=args.interval))
    print(f"wrote {out}  (open in a browser; it self-refreshes every {args.interval}s)")


def cmd_status(args):
    study = Study(args.db, objectives=[], weights={})
    print(f"trials: {study.count()} total | {study.count('done')} done | "
          f"{study.count('running')} running | {study.count('pruned')} pruned | "
          f"cost {study.total_cost():.1f}")


def main(argv=None):
    p = argparse.ArgumentParser(prog="ascent", description="general optimization / hill-climbing SDK")
    sub = p.add_subparsers(dest="cmd", required=True)

    r = sub.add_parser("run", help="run an optimization study")
    r.add_argument("--example")
    r.add_argument("--space")
    r.add_argument("--evaluator")
    r.add_argument("--db", default="study.db")
    r.add_argument("--trials", type=int, default=300)
    r.add_argument("--workers", type=int, default=8)
    r.add_argument("--optimizer", choices=["portfolio", "tpe", "surrogate", "lahc", "random"],
                   default="portfolio")
    r.add_argument("--prune", action="store_true", help="enable the median (ASHA-style) pruner")
    r.add_argument("--transfer", nargs="*", default=None, metavar="PRIOR_DB",
                   help="warm-start from one or more prior study DBs (RGPE-style)")
    r.add_argument("--seed-from-priors", type=int, default=10, dest="seed_from_priors")
    r.set_defaults(fn=cmd_run)

    for name, fn in (("best", cmd_best), ("pareto", cmd_pareto), ("status", cmd_status)):
        s = sub.add_parser(name)
        s.add_argument("--db", default="study.db")
        s.set_defaults(fn=fn)

    d = sub.add_parser("decision", help="demo the e-BH anytime-valid decision gate")
    d.set_defaults(fn=lambda a: __import__("ascent.decision", fromlist=["_demo"])._demo())

    e = sub.add_parser("experiment", help="demo the switchback -> e-value live-experiment layer")
    e.set_defaults(fn=lambda a: __import__("ascent.experiment", fromlist=["_demo"])._demo())

    t = sub.add_parser("selftest", help="run the dependency-free test suite")
    t.set_defaults(fn=cmd_selftest)

    wt = sub.add_parser("watch", help="live terminal dashboard of a running study")
    wt.add_argument("--db", default="study.db")
    wt.add_argument("--interval", type=float, default=2.0)
    wt.add_argument("--once", action="store_true", help="render once and exit (no loop)")
    wt.set_defaults(fn=cmd_watch)

    rp = sub.add_parser("report", help="write a live-refreshing HTML dashboard (inline SVG)")
    rp.add_argument("--db", default="study.db")
    rp.add_argument("--html", default=None)
    rp.add_argument("--interval", type=int, default=3)
    rp.set_defaults(fn=cmd_report)

    args = p.parse_args(argv)
    args.fn(args)


if __name__ == "__main__":
    main()
