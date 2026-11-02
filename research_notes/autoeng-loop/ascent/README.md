# ascent — a general optimization / hill-climbing SDK + CLI

A domain-agnostic engine for hill-climbing anything you can score. One core;
point it at a new problem by writing **one `Evaluator`**. Config knobs today,
code diffs / grammars later (add a `Param` subclass). Dependency-free core
(stdlib only) so it runs anywhere; heavier backends (BoTorch/Optuna) plug in
behind the same interface as an optional extra.

Reference implementation of `../FRAMEWORK.md` §3–§4. Platinum is just a future
adapter (see bottom). `ascent` is a placeholder name — rename freely.

## Run it (works right now, no install)

```bash
cd research_notes/autoeng-loop/ascent
python3 -m ascent.cli run --example synthetic --trials 400 --workers 8 --prune --db /tmp/study.db
python3 -m ascent.cli pareto --db /tmp/study.db
python3 -m ascent.cli best   --db /tmp/study.db
```

The synthetic example exercises every part at once: a typed + **conditional**
search space, **multi-objective** (f1/f2), a **hard gate** (feasibility-first),
and **noise that shrinks across fidelity rungs** (so the pruner sees noisy early
reads). A real run prunes most trials cheaply and returns a Pareto front.

## The SDK (what you implement)

```python
from ascent import SearchSpace, Float, Categorical, Evaluator, Result, Study, run
from ascent import RandomSearch, LAHC, Portfolio, MedianPruner

space = SearchSpace(
    {"lr": Float(1e-4, 1e-1, log=True), "mode": Categorical(["a", "b"])},
    conditions={},                       # a param can be conditional on earlier ones
)

class MyEval(Evaluator):
    objectives = ["cost", "latency"]     # all MINIMIZED (negate to maximize)
    def evaluate(self, config, report=None):
        # ... run the thing ...
        if report and report(rung=0, value=cheap_estimate):   # early-stop hook
            from ascent import Pruned; raise Pruned()
        return Result(objectives={"cost": c, "latency": l},
                      feasible=gate_ok, violations={"slo": margin}, cost=secs)

weights = {o: 1.0 for o in MyEval.objectives}
study = Study("study.db", objectives=MyEval.objectives, weights=weights)
opt = Portfolio([RandomSearch(space, weights), LAHC(space, weights)], weights)
run(space, MyEval(), study, opt, pruner=MedianPruner(), n_trials=500, workers=16)
print(study.best()); print(study.pareto())
```

## Architecture (the agnostic contract)

| Module | Role |
| --- | --- |
| `space.py` | symbolic **typed + conditional** search space (universal representation) |
| `types.py` | `Result` (objective vector + feasibility + violations + partials + cost), `Pruned` |
| `feasibility.py` | **Deb feasibility-first** comparator (a gate is never traded) + Pareto |
| `optimizer.py` | `ask/tell` backends: `RandomSearch`, `LAHC`, **`TPE`** (model-based, density-ratio, pending-aware constant-liar) |
| `portfolio.py` | **AUC-bandit over backends** — the keystone that makes it general (No-Free-Lunch) |
| `pruner.py` | median / ASHA-style early-stop (the cheap→expensive ladder) |
| `study.py` | durable SQLite trial store — resumable, auditable, fleet-shareable (→ Postgres) |
| `runner.py` | the swarm: W concurrent workers, **pending-aware** ask→evaluate→tell, evaluation unlocked |
| `transfer.py` | **RGPE-style warm-start** across prior studies (the compounding flywheel; bounded influence = negative-transfer guard) |
| **`model.py`** | **the modeling layer** — a from-scratch **Gaussian process** (RBF, Cholesky, mean+variance) + KNN fallback + feature encoder + Expected Improvement. The *model of the system* the optimizer queries for free instead of running real evals. |
| **`surrogate.py`** | **real Bayesian optimization** on the model (fit GP → propose max-EI, feasibility-weighted) + `prescreen` (rung-0: rank a big pool cheaply, send top-k to real eval) |
| **`experiment.py`** | **live-experiment layer** — switchback (host×time) + burn-in + seasonality → paired diffs → e-value decision (the honest "better in prod?" pipeline, red-team §2–3) |
| `decision.py` | **e-values + e-BH** anytime-valid decision gate — FDR control under peeking+dependence (red-team §3) |
| `dashboard.py` | **live observability** — `watch` (terminal: counts, best, convergence sparkline, Pareto scatter) + `report` (self-refreshing HTML with inline-SVG convergence + Pareto charts) |
| `selftest.py` | dependency-free test suite (`ascent selftest`), 8/8 green |
| `evaluator.py` | the ONE thing a user implements per domain |
| `adapters/platinum.py` | Platinum adapter — space from `config.ts` REGISTRY; **safe simulator** backend (encodes the ENOSPC gate); live-apply stubbed+gated |

Decoupling: the optimizer never runs an evaluation; the evaluator never knows
the algorithm. Space is universal, search is swappable — exactly what NFL demands.

### Verified working (run them)
```
python3 -m ascent.cli selftest                                                   # 8/8 pass
python3 -m ascent.cli run --example synthetic    --optimizer tpe       --trials 250
python3 -m ascent.cli run --example platinum_sim --optimizer surrogate --trials 90   # GP Bayesian opt
python3 -m ascent.cli run --example platinum_sim --trials 40 --transfer PRIOR.db     # warm-start
python3 -m ascent.cli decision       # e-BH: 8/8 true, FDR 0 vs naive peeking 17/32 false-ships
python3 -m ascent.cli experiment     # switchback -> e-value; carryover bias reproduced
python3 -m ascent.cli watch  --db study.db        # live terminal dashboard
python3 -m ascent.cli report --db study.db --html out.html   # live HTML diagram
```
Observed: TPE combined objective 10.4 vs random 13.5; transfer hit cost 72 vs cold 126 at 40 trials;
the GP models the objective shape with narrowing uncertainty near data; switchback accepts a true
+0.40 effect (e-value 1.6M) and holds on a null, and skipping burn-in biases +0.40→+0.20.

## Not yet (honest TODO)

1. **BoTorch backend** behind `Model`/`Optimizer` (qNEHVI + outcome constraints, TuRBO) for when the
   eval count outgrows a pure-python O(n^3) GP — the `bo` extra. (The stdlib GP already does real BO.)
2. **Tune the surrogate** — EI + a KNN feasibility weight is conservative; on `platinum_sim` TPE still
   beats it. Try trust regions / less-cautious feasibility handling / lengthscale fitting.
3. **CausalImpact/BSTS** alongside switchback in `experiment.py` for the confounded single-flip case.
4. **Persistent-worker async** (today: ThreadPool + pending-aware ask; fine for eval-bound swarms).

Done: TPE, pending-aware runner, RGPE transfer, e-BH gate, **GP modeling layer + surrogate BO +
prescreen**, **switchback live-experiment layer**, Platinum adapter (sim), self-test suite.

## The Platinum adapter (future)

A Platinum tuner is just an `Evaluator`:
- `space` = generated from `apps/api/src/config.ts` `REGISTRY` (`min`/`max` are the bounds).
- `evaluate(config)` = apply via `setConfig` (in-CP-network), run the benchmark workloads,
  check the 7 gates, return a `Result` whose objectives come from `perf-probe` / `stability-report`
  and whose `feasible` is the gate verdict.
- Promotion, safety envelope, live-experiment stats: see `../FRAMEWORK.md` and `../RED-TEAM.md`.
  Per the red-team, the Platinum adapter is **Phase A** work gated behind human approval — this SDK
  is the general engine, not a license to auto-tune prod.
