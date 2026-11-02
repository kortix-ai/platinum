# Auto-engineering loop — tracker

A 24/7 loop that improves Platinum, scored by a benchmark it cannot cheat, driven by an agnostic
optimizer.

➤ **[`FRAMEWORK.md`](./FRAMEWORK.md)** — the unified buildable spec. **But read
[`RED-TEAM.md`](./RED-TEAM.md) first** — the adversarial review that says *don't build the full loop
yet*. The five docs below are the evidence base:
- [`benchmark-design.md`](./benchmark-design.md) — **what we score** (metric, 7 gates, workloads).
- [`optimizer-core.md`](./optimizer-core.md) — **how we search** (algorithm zoo, agnostic core, swarm).
- [`code-evolution-engine.md`](./code-evolution-engine.md) — **the hardest net-new piece** (AlphaEvolve-style code-diff evolution).
- [`live-experimentation-and-safety.md`](./live-experimentation-and-safety.md) — **optimizing a live prod platform** (decision stats, switchback, causal attribution, safety envelope).
- [`prior-art-systems-ml.md`](./prior-art-systems-ml.md) — **don't repeat their mistakes** (ML-for-systems, config-autotuning, surrogates).
- [`RED-TEAM.md`](./RED-TEAM.md) — **the reality check** (6 adversarial attacks + swarm theory; the go/no-go).
- [`phase-a-baseline.md`](./phase-a-baseline.md) — **what we actually build** (leak map + the boring honest tuner).
- [`ascent/`](./ascent/) — **the general engine, built & running** — a domain-agnostic optimization/hill-climbing SDK + CLI (stdlib-only, Platinum is a future adapter).

**Phase:** 0 — design + red-team complete (4 research swarms, ~29 agents, ~145 primary sources).
**Verdict: NO-GO on the full autonomous loop; build the baseline first.** **Updated:** 2026-10-13.

---

## Next action (one thing)

**Task A1:** flip the nightly `perf-probe` from advisory to a **blocking `--fail-under` regression
gate** (`perf-probe.ts` already runs in `nightly.yml:127`; only liveness hard-fails today). Smallest
slice, ships an always-on safety net, no infra change. Then A2 dashboard → A3 knob-importance → A4
the quarterly BO sweep. Full plan + verified leak map: [`phase-a-baseline.md`](./phase-a-baseline.md).

*(Leak note: verification found the S3/chunk-cache/snapshot leaks are **already fixed** — only guest
fstrim remains. The baseline tuner, not leak-fixing, now carries most of Phase A's value.)*

---

## Decided

- **North-star metric:** `$ / 1,000 verified agent-tasks` on Golden Replay, external billing
  cost, counted only when all invariant gates are green. ↑`tasks/$` = good.
- **Anti-cheat = 7 hard gates** (capability parity, driver manifest, isolation, resume
  correctness, durability, SLO budget, security). A red gate = reward −∞. Loop can't edit them.
- **Benchmark lives outside Kortix**; loop runs *on* Kortix as a tenant. Kortix breaks → log it
  as a finding, don't abort.
- **Promotion ladder = the verifier ladder:** isolated Scaleway → dev → staging → prod. Each
  rung is a stronger, more independent judge.
- **Traces rotate monthly** (no frozen set — avoids SWE-bench-style overfit/contamination).
- **Cost + metrics are external truth**, never self-reported.

## Open decisions (blocking)

1. Task unit: sandbox-second (simple) vs. agent-task (realistic). *Lean: sandbox-second first.*
2. ✅ ~~Map each metric/gate to the real code signal~~ — done, see design §2/§3/§5.
3. Isolated-Scaleway deploy shape (separate account/CP? trace source?).
4. Owner + write-isolation of the external benchmark repo/service.

## Build items (new code; rest reuses existing guards)

1. Spawn/resume latency **histograms** — `/metrics` has none today (blocks percentile climb).
2. **Clock-drift ppm probe** for resume-correctness gate.
3. **External cost numerator** (Scaleway rental+storage → `C_host_sec`; billingMeter = price, not cost).
4. **Trace capture + replay** (train/test split, monthly rotation).
5. **Adversarial canaries** (W7) + **transfer-gap** meta-metric.

## Reuse (already shipped — benchmark wraps these)

`guestkmod.go` can't-cut-drivers guard · `capabilities.go verifyRuntimeCapabilities` ·
`l2iso.go` + tenant-isolation e2e · `alert-cron.ts` SLO predicates (verbatim) ·
`stability-report.ts` success-rate · `perf-probe.ts`/`pt_stress.py`/`zdt-probe` harnesses.

## Optimizer (decided — see optimizer-core.md)

- **Agnostic = 4 decouplings:** optimizer⊥evaluator (ask/tell), optimizer⊥search-space (typed),
  strategy⊥core (pluggable backends), decision⊥execution (swarm). Keystone: a **portfolio bandit
  (OpenTuner AUC-bandit) allocates the swarm's eval budget across strategies** — not one algorithm.
- **Backends:** local = LAHC/noisy-SA · bandit/budget = **ASHA** + non-stationary Thompson ·
  numeric = TPE→**qNEHVI(+constraints)**→TuRBO/SCBO · code-diffs = **AlphaEvolve-style island +
  MAP-Elites**. Multi-objective = Pareto + hypervolume; **constraints = Deb feasibility-first**
  (a gate is never traded). Credit = Morris→Sobol→fANOVA.
- **Swarm exec:** ASHA async early-stop · pending-aware ask (async TS / constant-liar) ·
  spot-safe checkpoint+resume · shared RDB study store.
- **Build vs reuse:** write only (a) code-diff engine, (b) portfolio bandit, (c) trials table,
  (d) canary-ramp. Reuse: Optuna+BoTorch substrate, and Platinum's `REGISTRY` (=search space),
  `setConfig` (=apply), perf-probe/stability-report (=reward), `leader.ts` (=loop host),
  promote-*.yml (=promotion). **No optimizer exists in-repo today — confirmed.**
- **Shape:** standalone **Python** service (CP is TS/Go) → matches brief's isolated deployment.

## Deep-research decisions (round 2)

- **Ship frozen diffs, not an online-learning policy** (MLGO blueprint) — the optimizer searches
  offline/in-isolation; prod gets a reviewed, revertable change via the normal pipeline. The one
  ML-for-systems pattern that reached prod.
- **Prune to the vital-few knobs first** (OtterTune Lasso) — don't open all 81 `REGISTRY` keys;
  rank importance, tune ~10. Confirms starting with `overcommit.*`. Frame objective as
  resource-min-under-SLO (ResTune).
- **Multi-fidelity ladder is mandatory:** rung-0 learned surrogate over `aec_*` telemetry (rank
  thousands free) → rung-1 short sandbox run → rung-2 full eval on ASHA promotees. Guard: random
  control arm to full fidelity to catch rank-inversion.
- **Decision gate:** sequential always-valid test (mSPRT) on a CUPED-adjusted OEC + pre-registered
  guardrails + FDR control; 3 trust checks (SRM, guardrail non-inferiority, A/A).
- **Experiment unit = host × time-window switchback** (per-host A/B is impossible — interference),
  balanced within diurnal blocks, burn-in after each flip, cluster-robust SEs on host.
- **Attribution:** CausalImpact/BSTS on a canary vs held-back fleet; PELT changepoints cross-checked
  against deploy/Scaleway events to reject exogenous shifts (don't credit/blame the loop).
- **Safety envelope:** CMDP with SLO budgets in staging/prod, SafeOpt-certified knob probes, canary
  auto-abort-to-zero, blast-radius 1 node/region, out-of-band kill-switch (loop can't evade),
  **human approval mandatory staging→prod.**
- **Code-evolution engine:** MAP-Elites + islands DB, SEARCH/REPLACE diffs, evaluation cascade,
  fast+strong LLM ensemble; **independently re-verify every new best on fresh sandboxes** (DGM/STOP
  both fabricated results — gate-gaming is existential on a live system).

## Workloads (Golden Replay)

W1 spawn storm · W2 resume churn · W3 density soak · W4 docker-in-sandbox · W5 inference load ·
W6 failure injection · W7 adversarial canaries (hidden). Detail in benchmark-design §4.

---

## Decisions log

- **2026-10-13 (pm8)** — Built the **modeling layer** + full stats pipeline in `ascent/`, all verified
  (8/8 self-tests): a from-scratch **Gaussian process** (RBF, Cholesky, mean+variance, EI) =
  `model.py`; **real Bayesian optimization** on it + `prescreen` rung-0 = `surrogate.py`; the
  **switchback → burn-in → seasonality → e-value** live-experiment layer = `experiment.py` (demo
  accepts a true effect, holds on null, and reproduces the carryover bias when burn-in is skipped);
  a safe Platinum adapter; and `selftest`/`experiment`/`decision` CLI demos. The GP is the "modeling
  software" — the model the optimizer queries instead of burning real evals (microVM = confirmation
  oracle). Remaining: BoTorch backend for scale, surrogate tuning (TPE still beats it on the sim),
  CausalImpact for the single-flip case.
- **2026-10-13 (pm7)** — Confirmed language choice (Python: the BO + LLM ecosystem lives there, and
  the orchestrator is eval-bound so speed is moot; Platinum *baseline* tuner would be TS-in-CP).
  Then built the **full backend set** in `ascent/` and verified each: **TPE** model-based search
  (beats random, combined obj 10.4 vs 13.5), **pending-aware runner** (constant-liar), **RGPE
  transfer** (warm-start hit cost 72 vs cold 126 at 40 trials), **e-BH anytime-valid decision gate**
  (ships 8/8 true at FDR 0 while naive p-peeking false-ships 17/32 nulls), and a **safe Platinum
  adapter** (simulator encoding the RAM→ENOSPC gate; live-apply stubbed+gated). Remaining TODO:
  GP/BoTorch backend, surrogate pre-screen rung, switchback/CausalImpact layer.
- **2026-10-13 (pm6)** — Built the **general engine** as real code: `ascent/` — a domain-agnostic
  optimization/hill-climbing SDK + CLI (stdlib-only). Core = symbolic typed+conditional search space,
  ask/tell pluggable backends (RandomSearch, LAHC), **AUC-bandit portfolio** meta-optimizer,
  feasibility-first + Pareto, median/ASHA pruner, durable SQLite study, concurrent swarm runner.
  Runs end-to-end on a synthetic multi-objective+gated+noisy problem (400 trials, 245 pruned, 11-pt
  Pareto front). Platinum is a future `Evaluator` adapter, not wired.
- **2026-10-13 (pm5)** — Wrote `phase-a-baseline.md` (the build plan) + verified leak state vs HEAD.
  Correction: the deterministic leaks my notes flagged (267 TB S3 reaper, 8.7 TiB pin-forever cache,
  stopped snaps) are **already fixed/wired** — cas-gc has OOM mitigation, reaper runs in the
  reconciler, chunk cache has a 30/14/7/3/1-day eviction ladder. Only **guest fstrim/discard** is
  genuinely open. Logged the correction in RED-TEAM §5 (weakens the opportunity-cost attack, verdict
  still holds). First task = A1 (make nightly perf-probe a blocking gate; it's advisory today).
- **2026-10-13 (pm4)** — Red-team: 6 adversarial agents attacked the design + 2 researched swarm
  theory. Findings that change the plan: modeled `$/task` is a fiction on sunk hardware + below the
  noise floor; "re-verify on fresh sandboxes" certifies reproducible benchmark-reality overfits
  (KILLS the honesty claim); peeked-BH over a 24/7 stream doesn't control FDR → use **e-BH**; code-
  evolution over real microVMs is unaffordable by 2–3 orders; both prod guardrails (auto-rollback,
  1-node blast cap) have 2025 counterexamples + kill-switch evasion is empirically real; and the
  flagship comparable (OtterTune) shut down 2024. **Verdict: NO-GO on the full loop (~10–15%); build
  the baseline (~70%) + fix deterministic leaks first.** Swarm theory: ~20–50 diverse async workers,
  cull at η≈3–4, measure inter-agent correlation not headcount.
- **2026-10-13 (pm3)** — Capstone: wrote FRAMEWORK.md (the unified buildable spec) + a 4-agent gap
  swarm — generality (NFL→portfolio + PyGlove symbolic search space), 24/7 orchestration (Temporal
  durable-execution + Vizier always-on-study pattern), transfer (RGPE weighted-ensemble, the
  compounding flywheel), and isolated-Scaleway recon. Found Platinum is already lane-structured with
  an isolation gate (`env.sh cmd_check`) that refuses cross-lane DB/secret/storage sharing; a 4th
  "sandbox-opt" lane + a trace→workload replay translator + an anonymization pipeline are the net-new
  pieces. Framework design is now end-to-end complete; P0 is buildable.
- **2026-10-13 (pm2)** — Second deep-research swarm (9 agents): AlphaEvolve/FunSearch internals,
  LLM-as-optimizer (OPRO/ADAS/DGM), online-experiment stats (Kohavi/mSPRT/CUPED/FDR), switchback
  under host interference, causal attribution (CausalImpact/PELT), safe exploration (CMDP/SafeOpt/
  canary), ML-for-systems prior art (Decima/MLGO/Park), config-autotuning (OtterTune/CherryPick/
  SelfTune/ResTune), surrogates/multi-fidelity. Produced 3 new docs. Key reframe: loop ships frozen
  diffs via the normal pipeline (MLGO), not an online policy; multi-fidelity ladder mandatory;
  host×time switchback; existential gate-gaming defense via independent re-verification.
- **2026-10-13 (pm)** — Optimizer-core design done via an 8-agent research swarm (local search,
  bandits, Bayesian, evolutionary, framework survey, swarm execution, multi-objective/constraints,
  repo recon). Chose the agnostic 4-decoupling architecture with a portfolio-bandit keystone;
  mapped every primitive to real Platinum code (`REGISTRY`=search space, `setConfig`=apply,
  perf-probe/stability-report=reward, `leader.ts`=loop host). Confirmed no optimizer exists in
  repo → build 2 net-new engines on an Optuna+BoTorch substrate as a standalone Python service.
- **2026-10-13 (am)** — Initiative opened. External research done (hill-climbing/autotuning,
  reward-hacking, noisy-benchmark stats, microVM numbers, SWE-bench contamination). North-star
  metric, 7 gates, promotion ladder, and 7 workloads drafted & validated. Repo scan reconciled
  every metric/gate to real code anchors; found 2 instrumentation gaps (no latency histograms,
  no clock-drift metric) → now build items. 4 gates already exist as shipped guards.
