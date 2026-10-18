# Optimizer core — the agnostic optimization framework

**Status:** phase 0 — design complete (all 8 research slices synthesized). **Updated:** 2026-10-13.
Pairs with [`benchmark-design.md`](./benchmark-design.md) (what we score) — this is **how we search**.

The benchmark answers *"is candidate X better?"*. This answers *"which X next, and how do we
spend a swarm of parallel evaluators to find a winner fast without being fooled by noise or
drift?"* Design goal: **agnostic** — one core drives config-knob tuning, scheduler heuristics,
and LLM-proposed code diffs, with any search algorithm plugged in behind one interface.

---

## 1. Thesis: what "agnostic" actually means

Four decouplings, each a hard interface:

1. **Optimizer ⊥ evaluator** — the `ask/tell` protocol. `ask()` → candidate; the benchmark
   evaluates it; `tell()` returns the result. Universal across Optuna, Ax, Nevergrad, skopt,
   SMAC3, Vizier — we adopt it verbatim.
2. **Optimizer ⊥ search space** — a typed schema (continuous / int / categorical / **conditional**
   / permutation / **code-diff**) every backend reads generically.
3. **Search strategy ⊥ core** — pluggable backends (local-search / bandit / BO / evolutionary)
   behind one interface, **plus a portfolio meta-optimizer that bandit-allocates the swarm's eval
   budget across strategies** (OpenTuner's AUC-bandit). This is what makes it agnostic, not "a BO
   wrapper."
4. **Decision ⊥ execution** — a swarm executor runs trials in parallel on ephemeral sandboxes;
   the optimizer sees only async, out-of-order results and the set of pending trials.

```
          ┌──────────────────── STUDY STORE (durable RDB, resumable, concurrent-safe) ─────────────────┐
          │  trials · result = {objective vector, per-gate feasibility, intermediate values, eval cost} │
          │  pending set · provenance/seeds (replay log) · heartbeat/liveness                            │
          └───────▲────────────────────────────────────────────────────────────────────▲───────────────┘
            tell()│                                                               ask(q) │
   ┌──────────────┴─────┐  budget   ┌───────────────────────┐   typed    ┌──────────────┴───────────────┐
   │ PORTFOLIO META-OPT │◀─────────▶│ OPTIMIZER BACKENDS     │ candidates │ SWARM EXECUTOR               │
   │ AUC-bandit over     │  (ASHA /  │ • local: LAHC / noisy-SA│───────────▶│ N ephemeral sandboxes = N    │
   │ strategies; alloc   │  credit)  │ • BO: TPE→qNEHVI→TuRBO  │            │ trials; ASHA async early-stop│
   │ eval budget to what │           │ • EA: island+MAP-Elites │◀──result───│ pending-aware; spot-safe     │
   │ is working          │           │ • bandit: non-stat TS   │            │ checkpoint/resume; replay    │
   └─────────────────────┘           └──────────┬────────────┘            └──────────────┬───────────────┘
                                        reads    │                             runs       │
                                      ┌──────────▼───────────┐            ┌───────────────▼──────────────┐
                                      │ SEARCH-SPACE SCHEMA   │            │ BENCHMARK (gates + reward,    │
                                      │ (typed, conditional,  │            │ external to Kortix)           │
                                      │  incl. CodeDiff kind) │            └───────────────────────────────┘
                                      └───────────────────────┘
```

---

## 2. The algorithm zoo — one core, many backends (synthesized + cited)

For our setting: **expensive, noisy (non-i.i.d.), hard-constrained (gates = void), multi-objective,
massively parallel, drifting baseline.** Verdicts below are the swarm's.

### 2.1 Local search & annealing — *per-worker polish*
Ranked: **LAHC** (late-acceptance HC — one param L, scale-invariant, L-step lag damps noise) is
the best single-solution engine; **random-restart** wrapper makes it the natural swarm driver;
**geometric-cooling noisy-SA** (resample, not the provable log schedule) for deeper escape;
**Hooke-Jeeves/GPS** for pure-continuous refinement. **Drop Nelder-Mead** (stalls at non-stationary
points, degenerates under noise). Tabu optional for categorical-only.
_Role:_ cheap local exploitation around a known-good incumbent on each worker; weak alone.
Cites: [LAHC Stirling TR192](https://www.cs.stir.ac.uk/~kjt/techreps/pdf/TR192.pdf) ·
[Hajek SA cooling](https://pubsonline.informs.org/doi/fpi/10.1287/moor.13.2.311) ·
[Kolda/Lewis/Torczon GPS](https://users.cs.utah.edu/~tch/notes/LTL/Kolda2003.pdf) ·
[McKinnon (why not NM)](https://www.ime.unicamp.br/~sandra/MT853/handouts/Ref5(McKinnon1998).pdf)

### 2.2 Multi-armed bandits — *the eval-budget allocator*
This is **pure-exploration under non-stationarity**, not regret minimization. Two layers:
**ASHA** as the budget allocator/early-stopper (promote a config to more eval resource only once
it beats its rung; async → scales to 500+ workers, kills losers cheaply), and a **non-stationary
sampler** picking rung survivors — **Thompson sampling** (cleanest batch/parallel allocator: N
posterior draws = N parallel assignments) over **sliding-window / discounted-UCB + a
change-detector (CUSUM/M-UCB)** so platform drift resets stale stats instead of poisoning
rankings. Gate failures are **hard voids** (discarded), never low reward. KL-UCB for bounded
pass-rate metrics; EXP3 only as adversarial-drift fallback.
Cites: [ASHA](https://arxiv.org/abs/1810.05934) · [Hyperband](https://arxiv.org/abs/1603.06560) ·
[SW/discounted-UCB](https://arxiv.org/abs/0805.3415) · [CUSUM-UCB](https://arxiv.org/abs/1711.03539) ·
[Thompson](https://papers.nips.cc/paper/2011/hash/e53a0a2978c28872a4505bdb51db06dc-Abstract.html) ·
[KL-UCB](https://arxiv.org/abs/1102.2490)

### 2.3 Bayesian / model-based — *sample-efficient numeric workhorse*
Two-tier: **TPE / SMAC** for cheap exploration of conditional/categorical spaces and warm-start
→ **qNEHVI with outcome-constraint gates** as the exploitation workhorse (noisy + multi-objective
+ batch in one) → wrap in **TuRBO / SCBO** trust regions once live knob count exceeds ~15–20.
Always use the **LogEI family** (fixes vanishing-gradient flatlines, strictly dominates raw EI).
Default swarm proposer = **Thompson-sampling or constant-liar batches**. Cost-aware (EI-per-cost)
because our eval costs vary wildly (short vs long runs).
Cites: [qNEHVI](https://arxiv.org/abs/2105.08195) · [SCBO](https://arxiv.org/abs/2002.08526) ·
[TPE tutorial](https://arxiv.org/abs/2304.11127) · [SMAC](https://www.cs.ubc.ca/~hutter/papers/11-LION5-SMAC.pdf) ·
[TuRBO](https://arxiv.org/abs/1910.01739) · [LogEI](https://arxiv.org/abs/2310.20708) ·
[constrained-EI](https://arxiv.org/abs/1403.5607) · [cost-aware CArBO](https://arxiv.org/abs/2003.10870)

### 2.4 Evolutionary / population / swarm — *native swarm idiom + the only path for code diffs*
Outer engine = **AlphaEvolve / FunSearch pattern**: LLM proposes code edits (and config genomes),
the gate+cost benchmark scores them, an **island + MAP-Elites database** feeds top performers back
as prompts. Inside each island, **NSGA-II (≤3 obj) / NSGA-III (more)** carries the
cost/latency/density Pareto front with constraint-aware dominance. **CMA-ES / PBT** for the
continuous-knob sub-space. All natively population-parallel → match the swarm. Noise handled by
**adaptive re-evaluation / resampling** + QD-diversity (dampens noise-driven collapse).
Cites: [AlphaEvolve](https://deepmind.google/blog/alphaevolve-a-gemini-powered-coding-agent-for-designing-advanced-algorithms/) ·
[FunSearch](https://pmc.ncbi.nlm.nih.gov/articles/PMC10794145) ·
[NSGA-II](https://www.cse.unr.edu/~sushil/class/gas/papers/nsga2.pdf) ·
[MAP-Elites](https://arxiv.org/pdf/1504.04909) · [PBT](https://arxiv.org/pdf/1711.09846)

---

## 3. Core abstractions the framework must expose

Synthesized from the framework survey + every family's "must-have primitive." These are the spine.

1. **Ask/Tell protocol** — `ask(q) → candidates`, `tell(candidate, result)`; the only coupling
   between optimizer and evaluator. [Optuna ask/tell](https://optuna.readthedocs.io/en/stable/tutorial/20_recipes/009_ask_and_tell.html)
2. **Typed, conditional SearchSpace** — continuous / int / categorical / log-scaled /
   conditional-tree, plus a **`CodeDiff` param kind**; both declarative and define-by-run.
3. **Rich Result model** — **not a scalar**: `{objective vector, per-gate feasibility flags,
   intermediate/partial values, measured noise/variance, eval cost}`. This one object makes noise,
   hard gates, multi-objective, early-stopping, and cost-awareness all first-class.
4. **Durable Study store** — concurrent-safe RDB (not file/in-memory across nodes), with
   **resume, warm-start, cross-study transfer**, atomic trial claim, heartbeat/liveness +
   stale-trial re-queue. [OSS-Vizier](https://arxiv.org/pdf/2207.13676) · [Optuna RDB](https://optuna.readthedocs.io/en/stable/tutorial/10_key_features/004_distributed.html)
5. **Pruner / early-stopping interface** — consumes intermediate values, returns
   STOP/PAUSE/CONTINUE (ASHA/median/threshold), decoupled from the sampler. [Ray schedulers](https://docs.ray.io/en/latest/tune-schedulers.html)
6. **Perturbation + population operators** — neighbor op (local search), mutation+crossover over
   **both** config genomes **and** code ASTs/diffs (evolutionary), swappable acceptance predicate
   (greedy / late-acceptance / Metropolis). [DEAP Toolbox](https://jmlr2020.csail.mit.edu/papers/volume13/fortin12a/fortin12a.pdf)
7. **Pluggable OptimizerBackend** — one interface, many samplers behind it (TPE, BoTorch, CMA-ES,
   LAHC…). [SMAC3 facades](https://www.jmlr.org/beta/papers/v23/21-0888.html)
8. **Portfolio meta-optimizer** — bandit over backends, budget by AUC credit (OpenTuner) or routed
   by problem features (Nevergrad NGOpt). [OpenTuner](https://commit.csail.mit.edu/papers/2014/ansel-pact14-opentuner.pdf) ·
   [NGOpt](https://arxiv.org/pdf/2209.04412)
9. **Searcher ⊥ Scheduler** — separate "suggest" (searcher) from "stop/pause/promote"
   (scheduler), each keyed by trial_id. [Ray Tune](https://docs.ray.io/en/latest/tune/getting-started.html)
10. **Replay log** — promotion/scheduling order + seeds for deterministic re-run under async.

---

## 4. Swarm execution layer

N candidates = N ephemeral sandboxes, async. Design:
- **ASHA async early-stop over a shared RDB study** — reclaim swarm slots from losers instantly,
  no synchronization barrier (beats synchronous Hyperband at scale).
- **Pending-trial-aware ask** so in-flight trials don't bias proposals: **async Thompson sampling**
  (posterior draws decorrelate naturally — no fake values), fallback **constant-liar /
  local-penalization** when wrapping a non-Bayesian backend.
- **Spot/preemption survival** — heartbeat + stale detection + bounded re-queue (Optuna
  `RetryHeartbeatStaleTrialCallback` pattern); trials checkpoint and resume (Ray `Tuner.restore`
  pattern). Fits isolated-Scaleway spot.
- **PBT** only where trials are long, warm-startable runs; otherwise ASHA.
Cites: [async TS](https://arxiv.org/pdf/1705.09236) · [Optuna retry](https://optuna.readthedocs.io/en/latest/reference/generated/optuna.storages.RetryHeartbeatStaleTrialCallback.html) ·
[Ray fault tolerance](https://docs.ray.io/en/latest/tune/tutorials/tune-fault-tolerance.html) ·
[local penalization](https://proceedings.mlr.press/v51/gonzalez16a.html)

---

## 5. Keystone decision — build on substrate, don't reinvent

**Recommendation: compose mature parts; write only the two things nobody ships.**

| Layer | Use | Why |
| --- | --- | --- |
| Substrate (study store, ask/tell, ASHA pruner, RDB, heartbeat re-queue, conditional spaces) | **Optuna** (study store on Platinum Postgres) | has every §3/§4 primitive already, battle-tested, distributed |
| Numeric / multi-objective sampler | **BoTorch/Ax** (qNEHVI + outcome constraints, TuRBO/SCBO) behind an Optuna sampler | best constrained-MO-batch BO in OSS |
| Local polish backend | **LAHC / noisy-SA** (small bespoke) | trivial, few params, per-worker |
| **Code-diff engine** (write this) | bespoke **AlphaEvolve-style island + MAP-Elites**, LLM proposer, **same study store** | nothing OSS does verifiable code-evolution against our gates |
| **Portfolio meta-optimizer** (write this) | **OpenTuner-style AUC-bandit** over {BO, EA, local} | the agnostic keystone; not packaged anywhere turnkey |
| Executor | swarm of ephemeral sandboxes + the benchmark (external) | §4 |

Net new code = **two components** (code-diff evolutionary engine + portfolio bandit); everything
else is wiring proven libraries to the benchmark and the Platinum config store.

---

## 6. Multi-objective, constraints & credit assignment (synthesized)

**Constraints — feasibility-first, one comparator.** Wrap every objective comparison in
**Deb's feasibility rules**: feasible always beats infeasible; among infeasible, least violation
wins. No penalty coefficient to tune, and a gate can **never** be traded for an objective — the
one place all ranking flows through. Expensive gate surrogates use **SCBO** (trust region centered
on best *feasible* point) or **constrained-EI** (`EI × ∏P(feasible)`). Death-penalty (discard) only
if the feasible region is large. Ties to benchmark-design §3.
[Deb rules](https://arxiv.org/pdf/1504.04421) · [SCBO](https://arxiv.org/abs/2002.08526) ·
[cEI Gardner 2014](https://proceedings.mlr.press/v32/gardner14.html)

**Multi-objective — Pareto, hypervolume as the promotion metric.** Optimize {cost/task, spawn
p95, resume p95, density, reliability} with **qNEHVI** (differentiable, batch, noise-robust — its
sweet spot is ≤3 objectives, so cluster to a primary 3 + constraints, or fall back to **NSGA-II**
when evals are cheap or objectives exceed ~4). Track **hypervolume** vs a fixed reference point as
the single promotion-gate scalar + regret signal. Surface the human a Pareto front with an
auto-flagged **knee point** (best-compromise default). Use **augmented Chebyshev** (not weighted-sum
— it misses non-convex front regions) when a scalar reduction is needed.
[qNEHVI/HV botorch](https://botorch.readthedocs.io/en/latest/_modules/botorch/acquisition/multi_objective/monte_carlo.html) ·
[NSGA-II](https://arxiv.org/pdf/1908.06232) · [Chebyshev](https://arxiv.org/pdf/1904.05760) ·
[knee-point](https://arxiv.org/pdf/2005.11600)

**Credit assignment — which knob/diff actually won.** Cheap **Morris** screening to prune the knob
set → **Sobol** indices to confirm the few that matter → per-study **fANOVA** over the full `tell()`
history for variance share + interactions. Required before promoting anything to prod (benchmark-
design demands attribution). **Meta-learning warm-start** transfers surrogate/best-configs across
host generations and regions (watch for negative transfer / scale mismatch).
[fANOVA](https://www.cs.ubc.ca/~kevinlb/papers/2014-ICML-FunctionalANOVA.pdf) ·
[Morris](https://arxiv.org/pdf/2507.15642) · [warm-start Perrone 2018](https://proceedings.neurips.cc/paper_files/paper/2018/file/14c879f3f5d8ed93a09f6090d77c2cc3-Paper.pdf)

This sharpens the **Result model (§3.3)**: `tell()` must carry **vector objectives + per-constraint
violation margins + boolean feasible flag** (not a scalar), and the core needs a **Pareto/front
store** (HV + reference-point + knee extraction), an **importance hook** (fANOVA/Sobol/Morris
pluggable, keyed by knob/diff), **per-objective normalization + reference point** config, and a
**warm-start interface**.

## 7. Map to Platinum (synthesized from repo recon)

**No optimizer/experiment/A-B/bandit framework exists today — confirmed.** But every piece of
plumbing the framework needs already ships; we wire it together + write two net-new engines (§5).

| Framework need | Reuse this real Platinum code | Note |
| --- | --- | --- |
| **Search space (§3.2)** | **`apps/api/src/config.ts` `REGISTRY`** (`CfgDef{type,default,min,max,category,validate}`) + `K` map (81 keys, e.g. `K.RAM_ALLOC_RATIO`='overcommit.ram_alloc_ratio' dflt 0.8 / min 0.5 / max 1.5) | **The `min`/`max`/`validate` ARE the search domain** — auto-generate the typed SearchSpace from `REGISTRY`; the optimizer physically can't propose an out-of-bounds config |
| **Apply a candidate** | `setConfig(key,val,by)` / `mergeJsonConfig` / `resetConfig`; admin API `PUT /internal/admin/config/:key` | live, no deploy, fleet-wide in ~20s. `/internal` is **edge-blocked** → optimizer calls it from inside the CP network (same path the RAM-overcommit lever already uses) |
| **Provenance (§3 replay)** | `audit_events` rows `config.set {old,new}` via `auditRaw` | every change already audited for free. (Caveat: `app_config` is last-writer-wins, no row history — serialize optimizer writes) |
| **Reward signals (evaluator → `tell()`)** | `perf-probe.ts` (p50/p95/p99 + baseline-diff, `REGRESS_FACTOR` 2×) · `stability-report.ts` (customer-success % SLI, `--fail-under`) · `alert-cron.ts` (guardrail **kill-signal**) | these are the scalars/vectors the benchmark feeds the optimizer; alert-cron doubles as the live-safety abort |
| **24/7 loop host** | `leader.ts` `runAsLeader` (DB-lease leader election) + registration site `server.ts:2639` + `reconciler.ts` setInterval/row-claim pattern | exactly-once singleton — the natural home for the loop driver |
| **Trials / study store (§3.4)** | **net-new** drizzle migration (repo at 0069); copy the append-only `status_samples` / `*UsageEvidenceSamples` outbox pattern | Platinum has no Prometheus (confirms benchmark-design gap); results go in Postgres |
| **Promotion ladder** | `promote-staging.yml` / `promote-prod.yml` + `deploy-cp.yml` + `cp-swap.sh` blue-green | matches isolated→dev→staging→prod 1:1 |

**Net-new vs reuse (final):** write (a) the code-diff evolutionary engine, (b) the portfolio
bandit, (c) a trials table, (d) percentage/canary-ramp + variant-vs-control (no ramp primitive
exists — only per-org allow-lists). Everything else is wiring.

**Language boundary — decides the deployment shape.** Platinum CP is TypeScript/Go; the best
optimizer libs (Optuna, BoTorch/Ax) are Python. So the optimizer is a **standalone Python
service** (matches the brief's "separate Scaleway, standalone deployment"): it reads the search
space from `REGISTRY` (exported as JSON), applies candidates via the admin config API from inside
the CP network, pulls rewards from the perf/stability harness outputs, and owns its own study
store. It never links into the CP process — clean isolation, promote when proven.

---

## 8. Open questions
1. One multi-objective study (lean yes — Pareto/qNEHVI) vs. many scalarized studies.
2. Config-knob and code-diff studies: same core, two backends, one shared store (lean yes).
3. ~~Build on existing vs bespoke~~ → **resolved §5: Optuna + BoTorch substrate; write only the
   code-diff engine + portfolio bandit.**
4. ~~Study store backend~~ → **resolved §7: standalone Python optimizer service owns its own
   Postgres study store (Optuna RDB); trials mirrored to a Platinum `experiments` table via a new
   drizzle migration for dashboarding.**
5. Drift-tracking window/discount rate for the non-stationary bandit — tune empirically.
6. First target sub-problem to prove the loop end-to-end — lean the `overcommit.*` knobs
   (`ram_alloc_ratio`/`cpu_alloc_ratio`/refuse-pcts): small, bounded, live-tunable, high-value,
   and the density soak workload (benchmark-design W3) already exercises them.

## Sources
Inline per section above. Framework docs: Optuna, Ax/BoTorch, Nevergrad NGOpt, OpenTuner
AUC-bandit, Ray Tune, OSS-Vizier, SMAC3, HyperOpt, DEAP, Dragonfly, scikit-optimize gp_hedge.
