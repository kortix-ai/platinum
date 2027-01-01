# Stats toolbox: the statistical base layer for rate / suite / ascent

**Status:** design, 2026-10-15.

**Evidence:**
- the code, cited as `file.function`;
- an A/A replay of the suite ledger (`/var/lib/bench-suite/suite.jsonl`: 9 valid prod-code runs,
  10-14 22:11 → 10-15 18:30, read-only).

Reference keys such as [HL63] point to the list at the end. Every entry was verified on 2026-10-15
(authors, year, title, venue, link), and the list is excluded from the word count.

## 0. What the A/A replay says (read this first)

**Method.** All 126 time-ordered sets of 4 runs, labelled A B B A, are scored the way `evalspec.score` does,
with exam-v2 weights minus resume, renormalized. Every comparison is A/A, so any "effect" is noise.

**Caveat.** The runs are 3 h apart, while blocks are ~15 min apart; with 9 runs, σ is only good to ±25 %.

| # | Finding | Number | Consequence |
|---|---|---|---|
| F1 | Score noise is as large as the WIN bar | A/A sd of the score (ratio of medians) = **0.97 %**; 95 % range 0.982–1.015 | it cannot resolve the 1 % bar |
| F2 | A log-scale Hodges-Lehmann (HL) shift fixes most of it | same replay with HL: sd **0.32 %** | 3× tighter, worth about 9× the samples |
| F3 | burst4 is broken in the exam | A/A ratio of medians ranges **0.907–1.107**. The pooled median of 24 sits between the 2nd and 3rd 400 ms clone step. `suite.burst_stat` (run sd 0.37 %) exists, but `evalspec.score` ignores it | at weight 0.08, burst4 alone moves the score ±0.8 % |
| F4 | Pooled-sample MWU is anti-conservative | solo rejects at p<0.01 in **7.1 %** of A/A ratings (nominal 1 %). Its run-median sd is 2.0× the iid expectation | the 1 %/5 % practical thresholds kept A/A false WIN/FAIL at 0/126, not the p-values |
| F5 | Power sits in one scenario | P(p<0.01 \| true 2 % shift): solo 0.87, churn 0.02, burst4 0.00, hotgate 0.00. At 5 %: hotgate 0.13, burst4 0.00 | "one scenario better at p<0.01" is in practice a solo test |
| F6 | Variance components differ by scenario | solo: between-block σ_b≈0.36 %, within σ_w≈0.79 % per create. churn and hotgate: σ_w 3.2 % and 3.8 %, σ_b≈0 | solo needs more blocks; churn and hotgate need more creates or variance reduction |
| F7 | resume noise has never been measured | no A/A history. `rate._state` polls every 0.1 s, so quantization alone has sd ≥29 ms, ≈7 % of a ~425 ms resume. The dry run spans 351–499 ms | at w=0.45 with 8 samples per block, resume probably dominates exam-v2 noise |
| F8 | A control variate exists | churn: within-run corr(total, waitGuestReady) = 0.85, so 1−ρ² = 0.28 | up to 3.6× fewer churn samples if the candidate does not touch guest boot |

**Honest MDE today.** The block-level σ of the score is ≈0.4 %. The 4-block exam therefore certifies about
1 % + 2.49×0.4 % ≈ **2 %** (one-sided α=0.05, 80 % power), not 1 %.

## 1. Map of roles to methods

P marks a practitioner source.

### a. Scoring a candidate (effect size and uncertainty)

| Method | Mechanism | Assumes | Cost | Ref |
|---|---|---|---|---|
| HL shift on log latency | median of all pairwise log y − log x; exp() is the ratio estimate. Distribution-free CI by inverting MWU | shift on the log scale; the CI needs iid samples | n_A·n_B differences, trivial | [HL63] [Bau72] |
| Ratio of medians with CI | asymptotic CI for med_B/med_A without equal shapes. Fieller for a ratio of means | iid, continuous (steps break it) | trivial | [PB02] [Fie54] |
| Shift function / quantile treatment effects | Δ(q)=F_B⁻¹(q)−F_A⁻¹(q) per decile with a band. Shows whether the body or the tail moved | n≳50 per arm for deciles | light | [Dok74] [Fir07]; P [SA22] |
| Bootstrap (percentile, BCa) | resample and recompute; BCa corrects bias and skew | the resampled unit must be the independent unit | 2k–10k reps | [Efr79] [Efr87] |
| Block, cluster and wild-cluster bootstrap | resample blocks, or sign-flip cluster residuals | ≥5–10 clusters. At 2 blocks per arm there are only 3 distinct draws per arm | light | [Kün89] [FW07] [CGM08] |
| Hierarchical Bayes across scenarios and blocks | log y = μ_s + θ_s·B + u_block + ε, with θ_s ~ N(θ, τ²). Pools noisy scenarios toward the common effect | scenarios exchangeable; priors on τ and the block variance | MCMC or empirical Bayes | [Rub81] [BDA13] |
| Weighted geometric mean with delta-method CI | log S = Σ w_s θ_s, Var = Σ w_s² Var θ_s (+ covariances) | the geometric mean is the correct mean of normalized ratios | trivial | [FW86]; P [KJ13] [CR16] [GBE07] |
| Crossover (ABBA) analysis | period and carry-over terms. In AB/BA, carry-over is aliased with treatment×period | per-block reset washes carry-over out | trivial | [JK14] |

### b. Spending less twin time per rating

| Method | Mechanism | Assumes | Cost | Ref |
|---|---|---|---|---|
| Group-sequential designs (O'Brien-Fleming, Pocock, Lan-DeMets spending) and futility | test at planned looks (each ABBA pair); OBF spends almost no α early. Stop for futility when conditional power is low | statistic roughly normal; look times do not depend on the data | ~1–2 % max-n inflation (OBF) | [Poc77] [OF79] [LD83] [JT00] [LSH82] |
| mSPRT, always-valid p, confidence sequences | mixture likelihood ratio, valid at any stopping time | (sub-)Gaussian or bounded increments | wider than fixed-n when n is small | [Wal45] [Rob70] [JKPW17] [JKPW22] [HRMS21] [WS+24] |
| e-values, safe testing, betting | nonnegative supermartingale under H0; reject at E ≥ 1/α. Products and averages stay valid, which allows optional continuation | a correct null bound (σ) | trivial | [Sha21] [VW21] [GHK24] [RGVS23] [WSR24] |
| Sequential nonparametric two-sample tests | bet on a witness function (stochastic order or MMD) | iid | light | [SR24]; P [LSS22] |
| CUPED, regression adjustment, post-stratification, control variates | Y − θ(X − X̄) with a pre-treatment or treatment-invariant X; variance falls by (1−ρ²) | X is not affected by treatment | trivial | [DXKW13] [Lin13] [MSY13] [LHTB26] [Nel90]; P [LTB20] |
| Pairing, CRN, blocking | Var(d) = Var A + Var B − 2Cov | positive correlation within a block | design only | [NM95] [KJ13] |
| Power and allocation | MWU sample size; how to split effort between blocks and creates | variance components | trivial | [Noe87] [KJ13] [KTX20] |

### c. Choosing which candidate gets the twin next

| Method | Mechanism | Assumes | Cost | Ref |
|---|---|---|---|---|
| Successive halving, Hyperband, ASHA, BOHB | run everything at 1 ABBA pair, keep the top 1/η, raise the budget. Brackets hedge the choice of η. Fat-tailed idea quality favors many cheap screens | ranks at rung 1 correlate with final ranks | trivial | [KKS13] [JT16] [Li18] [Li20] [FKH18] [Aze20] |
| LUCB, Track-and-Stop, KN++ | sample the most ambiguous pair, or track the optimal proportions and stop by a Chernoff rule | stationary arms | light | [KTAS12] [GK16] [KN01] |
| Successive rejects, OCBA | drop the empirical worst each phase; allocate ∝ σ²/gap² | as above | trivial | [ABM10] [Che00] |
| Thompson and top-two TS | sample the posterior, then measure the sampled best or a challenger. A batch is N draws | a posterior model (Beta per producer, Normal per score) | trivial | [Tho33] [Rus20] |
| Knowledge gradient | measure where the expected gain in the best posterior mean is largest | Gaussian beliefs | light | [FPD08] [WF16] |
| Cost-aware acquisition | EI per second (here, per twin-minute) | a cost model | light | [SLA12] [LPAS20] |
| Racing (F-race, irace, Hoeffding races) | eliminate by Friedman rank tests with blocks as instances | blocks exchangeable | light | [BSPV02] [LI16] [MM94] |
| Multi-fidelity | high = ρ·low + δ (AR(1) GP); multi-fidelity GP-UCB | measured correlation between fidelities | heavy | [KO00] [Kan16] [SSA13]; P [Aki19] |

### d. Ranking and leaderboards under uncertainty

| Method | Mechanism | Assumes | Cost | Ref |
|---|---|---|---|---|
| Bradley-Terry, Elo, TrueSkill | latent θ_i with P(i beats j)=σ(θ_i−θ_j); TrueSkill keeps a Gaussian belief | head-to-head results, transitivity | trivial | [BT52] [Elo78] [HMG07] |
| Rank confidence sets | m-out-of-n bootstrap (n-out-of-n is inconsistent for ranks); simultaneous rank sets from pairwise CIs | estimates with SEs | light | [HM09] [MRSW24] |
| Offline FDR | BH (independence or PRDS), BY (any dependence), e-BH (e-values, any dependence) | a fixed family | trivial | [BH95] [BY01] [WR22] |
| Online FDR | α-wealth is spent per test and earned back on discoveries: α-investing, LORD++, SAFFRON, ADDIS. e-LOND works with e-values under any dependence | the stream order and γ are fixed in advance | trivial | [FS08] [JM18] [RYWJ17] [RZWJ18] [TR19] [XR24] [ZRJ21] [RWR23]; P [RWJK19] |
| Winner's-curse correction | Tweedie: E[μ\|z] = z + σ²(log f)′(z). Also James-Stein, median-unbiased inference on the selected winner, and re-estimation on a fresh sample | many comparable estimates, or fresh data | trivial–light | [JS61] [EM75] [Efr11] [AKM24] [CC19]; P [LS18] |

### e. Regression and drift monitoring (the suite and prod)

| Method | Mechanism | Assumes | Cost | Ref |
|---|---|---|---|---|
| CUSUM / Page-Hinkley | S_t = max(0, S_{t−1}+z_t−k), alarm when S_t>h. Asymptotically optimal delay at a fixed false-alarm rate | in-control μ0, σ0; independent runs | trivial | [Pag54] [Hin71] [Lor71] |
| EWMA | z_t = λx_t + (1−λ)z_{t−1}, with limits from ARL tables | same | trivial | [Rob59] [LS90] [Mon19] |
| BOCPD | recursive posterior over the run length; hazard 1/λ | conjugate predictive | light | [AM07] |
| PELT, E-divisive (offline) | exact penalized segmentation in about linear time; E-divisive is nonparametric | a penalty choice | light | [KFE12] [MJ14]; P [Daly20] [Fle23] |
| Rank CPM, e-detectors | online Mann-Whitney/Mood statistics; e-detectors are sums of e-processes with nonasymptotic ARL control | iid per segment (CPM); none (e-detectors) | light | [RTA11] [Ros15] [SRR24] |
| Robust baselines | median+MAD (37 % Gaussian efficiency) vs Sn/Qn (58 %/82 %); Hampel identifier | none | trivial | [Ham74] [RC93] |
| Seasonality | STL decomposition; S-H-ESD | ≥2 periods of history | light | [CCMT90] [HVK17] |

### f. Search over configs and code (the optimizer)

| Method | Mechanism | Assumes | Cost | Ref |
|---|---|---|---|---|
| GP-BO (EI, LogEI, noisy EI, qNEHVI), TuRBO, SCBO, constrained EI | GP posterior plus an acquisition function; trust regions above ~15–20 dims; P(feasible) for constraints | a smooth objective; a noise model | heavy | [JSW98] [Ame23] [LKOB19] [DBB21] [Eri19] [EP21] [Gar14]; P [Bal20] |
| TPE | density ratio l(x)/g(x) | tens to hundreds of evaluations | light | [BBBK11] [Aki19] |
| CMA-ES | adapts the full covariance of the search distribution | continuous knobs, ≳10·d evaluations | light | [HO01] |
| MAP-Elites, LLM program search | an archive of elites per behavior cell; an LLM mutates code that an evaluator scores | a cheap evaluator | LLM calls | [MC15] [RP24] [Nov25] |
| Bandits over operators and backends | UCB restarted by Page-Hinkley (DMAB); AUC credit (OpenTuner) | non-stationary credit | trivial | [DFSS08] [Ans14] |
| Feasibility first | feasible beats infeasible; infeasible ranked by violation; no penalty weight | binary gates | trivial | [Deb00] |

### g. Multi-objective

| Method | Mechanism | Assumes | Cost | Ref |
|---|---|---|---|---|
| Pareto front / NSGA-II | non-dominated sort plus crowding | ≤3 objectives is practical | light | [Deb02] |
| Hypervolume | volume dominated relative to a reference point; one scalar for "the front improved" | normalized objectives, fixed reference | light | [ZT99] [DBB21] |
| ε-constraint | optimize one objective and bound the rest (this is the exam's gate structure) | known bounds | trivial | [HLW71] |
| ParEGO | Chebyshev scalarization with fresh random weights each step | none | light | [Kno06] |
| Chance constraints, risk measures | require P(p90 ratio > 1.05) ≤ ε; VaR/CVaR or MVaR under noise | a per-candidate noise model | light–heavy | [CC59] [CAFZ20] [Dau22] |

### h. Twin→prod transfer and causal validation

| Method | Mechanism | Assumes | Cost | Ref |
|---|---|---|---|---|
| Switchback with burn-in, design-based CS | alternate windows per host; burn-in restores T^−1/2 under geometric mixing | bounded carry-over | design | [BSZ23] [HW22] [HLTB26] |
| Interleaving | serve both arms inside one unit; 1–2 orders of magnitude less data in search | the unit can host both arms | design | [CJRY12] |
| DiD, staggered rollout | (treated − control)_post − (treated − control)_pre, with host and hour fixed effects | parallel trends | light | [CK94] [XABI24] |
| Synthetic control, SDID, CausalImpact | counterfactual from weighted untreated hosts, or a BSTS model | donors untouched by the change | light–heavy | [ADH10] [Ark21] [Bro15] |
| Transportability | formal conditions for carrying an effect from one population to another | a graph of how twin and prod differ | analysis | [PB14] |
| Surrogate validation across past experiments | regress the true effect on the surrogate effect across trials (trial-level R²); proxy choice; surrogate index | ≥5–10 paired effects | light | [Buy00] [ACIK19] [Tri24] |
| Model discrepancy | prod = ρ·twin(x) + δ(x) + ε, with δ a GP | many design points | heavy | [KO01] |
| Errors-in-variables | a noisy x attenuates the OLS slope by Var θ/(Var θ+s²) | known SEs | trivial | [Ful87] |
| Canary analysis | per-metric MWU CI classed Pass/High/Low; sequential canary tests | a fresh baseline host | light | P [GS18] [LSS22] |

### i. Tail latency

| Method | Mechanism | Assumes | Cost | Ref |
|---|---|---|---|---|
| Harrell-Davis (and its trimmed variant) | Beta-weighted average of all order statistics, with lower variance at small n | near-continuous data | trivial | [HD82] [Aki24]; P [DB13] (why tails matter) |
| Order-statistic CI | [x_(r), x_(s)] with exact binomial coverage | iid | trivial | [Tho36]; P [SA22] |
| m-out-of-n bootstrap | m<n repairs inconsistency at the extremes | iid | light | [BGvZ97] |
| EVT: POT/GPD, Hill | fit a GPD to exceedances over u and extrapolate p99.9 | ≥50–100 exceedances, stationarity | light | [Pic75] [DS90] [Col01] [Hil75] |
| Conformal prediction | a finite-sample interval from calibration residuals; CQR when noise is heteroskedastic | exchangeability, n_cal ≥ 1/α − 1 | trivial | [LGRTW18] [RPC19] [AB23] |

### j. Anti-gaming and Goodhart

| Method | Mechanism | Assumes | Cost | Ref |
|---|---|---|---|---|
| Goodhart taxonomy, reward hacking, overoptimization | the gap between proxy and target grows with optimization pressure | none | none | [Str97] [MG18] [SHKK22] [GSH23]; P [Kra20] |
| Reusable holdout, Ladder, fresh exams | answer holdout queries through noise (Thresholdout); update the leaderboard only past a step threshold; re-collect the exam and measure the drop | adaptive analysts | trivial to one re-run | [Dwo15] [BH15] [Rec19] |
| Data-snooping correction | bootstrap reality check on the best of N; deflate by E[max of N] | dependence across candidates | light | [Whi00] [BLdP14] |
| Setup randomization | randomize irrelevant setup so its bias becomes noise | none | design | [Myt09] [CB13] |

## 2. Inventory: what exists today

Current source uses `exam-v7`; the dated simulations elsewhere retain their original
exam semantics. V7 uses disjoint identified A/A records and complete paired-block
client bootstrap. No fresh live calibration is implied, and estimated noise does not
authorize a Gaussian e-value or online-FDR discovery.


| Role | Method | Status | Where |
|---|---|---|---|
| a | MWU (normal approximation, tie correction) | yes | `evalspec.mwu`; `ab_analyze.mwu` (used by `suite.regressions`) |
| a | ratio of medians, weighted geo-mean, p90 tail ratio | yes, no CI | `evalspec.score`, `evalspec.q` |
| a | percentile bootstrap on a difference of medians | unit-aware: burst medians in the analyzer; paired blocks for v7 client confirmation | `ab_analyze.analyze`; `evalspec._boot_block_median_diff` |
| a | bootstrap interval for core-count extrapolation, LOO choice of form | yes | `twin.fit`, `twin._loo` |
| a | HL log shift and paired-block CI | yes; A/A and candidate variance estimates, not a fixed null variance bound | `evalspec.score_hl` |
| a | quantile treatment effects, hierarchical model | not implemented | none |
| b | ABBA order, warm-ups, fresh template per block | yes | `rate.rate`, `rate.fresh_template` |
| b | Gaussian e-value (fixed λ), `SequentialABTest` | partial: not wired in | `ascent/decision.py` `evalue_mean_positive`, `SequentialABTest` |
| b | group-sequential looks | implemented; a nonwinning card cannot stop as WIN, and v7 needs both block positions | `evalspec.interim`; `rate.rate` |
| b | confidence sequences, CUPED, power planner | not established by these changes | — |
| c | FIFO queue that waits for the suite slot | yes, no priority | `rate.queue_once`, `rate.next_suite_slot` |
| c | empirical-Bernstein racing + CRN + δ_t union bound | yes, knob loop only | `ascent/selection.race`; `benchloop.run_race` |
| c | median pruner (a light successive halving) | partial: no η, no brackets | `ascent/pruner.MedianPruner` |
| c | TS, KG, cost-aware acquisition | no (`Result.cost` is recorded but unused) | `ascent/types.Result` |
| d | versioned leaderboard with uncertainty and immutable trial authority | yes; same-candidate correctness failures survive retry/rescore | `rate.publish`, `rate.rebuild`, `rate._qualify_publication` |
| d | e-BH | partial: offline, not wired in | `ascent/decision.ebh` |
| d | online FDR | historical e-LOND implementation; v7 e-value unavailable without a justified null bound | `evalspec.elond`, `evalspec.score_hl` |
| d | rank CIs, BT/TrueSkill, shrinkage | not implemented | none |
| e | median of last 5 valid runs, 5×MAD gate clamped to 5–15 %, MWU | yes | `suite.regressions` |
| e | preflight with healing, INVALID runs excluded | yes | `suite.preflight`, `suite._failures` |
| e | burst-mean statistic | yes, suite only | `suite.burst_stat` |
| e | control-arm CV noise band | yes, knob loop only | `benchloop._cv`, `CONTROL_EVERY` |
| e | CUSUM, EWMA, BOCPD, PELT, seasonality | no | none |
| f | Random, LAHC, TPE (constant liar) | yes | `ascent/optimizer.py` |
| f | GP with fixed hyperparameters, EI × kNN P(feasible), prescreen | yes | `ascent/model.GPModel`, `expected_improvement`; `ascent/surrogate.SurrogateBackend`, `prescreen` |
| f | portfolio bandit; Deb rules; bounded warm start | yes | `ascent/portfolio.Portfolio`; `ascent/feasibility.deb_key`; `ascent/transfer.WarmStart` |
| f | qNEHVI, TuRBO, CMA-ES, MAP-Elites, LLM evolution | no (designed in `optimizer-core.md` §2) | none |
| g | Pareto front | yes | `ascent/feasibility.pareto_front`, `ascent/study.Study.pareto` |
| g | hypervolume, chance constraints, p90 gate | no | none |
| h | switchback with burn-in and e-value | partial: simulation only | `ascent/experiment.run_switchback` |
| h | twin→prod fidelity gate (baseline only) | partial | `twin.fit` |
| h | DiD, synthetic control, CausalImpact, calibration model | no | none |
| i | p90 as a floor-index order statistic | partial | `evalspec.q`, `suite.q` |
| i | Harrell-Davis, EVT, conformal | no | none |
| j | nonce, shape and leak checks; exam versioning; producers blind to the exam; two-sided test gate | yes | `platinum_live.one_task`, `leak_sweep`; `evalspec.EXAM_VERSION`; `swarm.py`; `propose.py` |
| j | held-out and randomized scenarios, A/A and spike-in canaries | no | none |

## 3. Ranked build plan: the top 8 by expected value

Items 2–4 reuse item 1's estimator; items 3, 6 and 7 reuse item 2's variance. d_j is the weighted log-score
difference (B−A) of ABBA pair j, and n_p is the number of pairs.

### 1. HL shift per scenario, on the correct unit
**Change:** `evalspec.score`; `rate.run_scenario` (store `units`); `rate.resume_scenario`. Bump to exam-v3.

**Algorithm:**
- Unit = one create; for burst*, one burst mean (`suite.burst_stat` already groups them).
- h_sj = median{log b − log a : a ∈ A_j, b ∈ B_j}; θ̂_s = mean_j h_sj; S = exp(Σ w_s θ̂_s / Σ w_s).
- p50 and Harrell-Davis p90 stay as descriptive columns, out of the verdict.
- Time resume host-side, the way the other scenarios read `[perf]`, or poll every 10 ms.

**Gain:** A/A score sd 0.97 % → ~0.3–0.45 %; burst4 A/A sd 6.8 % → ~0.4 %. Worth about 5–9× the samples.

**Risk:** a tail-only fix is under-credited. Keep a decile shift function as a diagnostic, plus item 2's p90 gate.

### 2. Block-level CI on the weighted score, calibrated on A/A
**Change:** new `evalspec.score_ci`; new `suite.aa_pairs`.

**Algorithm:**
- **A/A pool.** Take consecutive valid runs with the same fingerprint: P = {Σ w_s HL_log(run_{t+1}, run_t)},
  σ0 = Qn(P), ν0 = |P| − 1.
- **Interval.** σ̂² = (ν0 σ0² + (n_p−1) s_r²)/(ν0+n_p−1), where s_r² is the variance of the rating's own d_j.
  CI = mean d_j ± t_{ν0+n_p−1}·σ̂/√n_p. The suite supplies the degrees of freedom that 2 pairs cannot.
- **Nonparametric check.** Resample n_p values from the median-centered P 10⁴ times;
  CI = [L̂ − q.975, L̂ − q.025]. This keeps heavy tails such as a slow-S3 burst.
- **Drift flag.** If s_r²/σ0² > F_.99(n_p−1, ν0), mark the rating "noisier than A/A", then extend it or
  mark it INVALID.
- **Verdicts.**
  - WIN: upper bound of S < 1 and Ŝ ≤ 0.99.
  - FAIL: some scenario has ratio > 1.05 with lower bound > 1.
  - Add a p90 non-inferiority gate built the same way, on Harrell-Davis p90 per block.

**Gain:** the nominal α becomes real. The 126-set A/A replay should reject ≤1 % at α=0.01 (solo rejects 7 %
today). Every leaderboard row gets a CI.

**Risks:** rating blocks restart the agent and suite runs do not; the F-flag catches the difference. Add
`resume` to `suite.py --only` so it gets its own pool.

### 3. Sequential early stop
**Change:** `rate.rate` (decide after each pair); `ascent/decision.py` (add `gs_boundary` and a grid-mixture e-value).

**Algorithm:** set x_j = −d_j − ln(1/0.99), the speedup above the WIN bar, and z_k = Σ_{j≤k} x_j/(σ̂√k).
- **Default: Lan-DeMets O'Brien-Fleming over K planned pairs.** For K=2 and one-sided α=0.05, WIN when
  z ≥ 2.38 after pair 1 or z ≥ 1.68 after pair 2 (c√(K/k), c≈1.68, simulated).
  - Non-binding futility: stop as NEUTRAL when z_1 ≤ 0.
  - Per-scenario ">5 % slower" uses the same boundaries at α=0.01 and stops as FAIL.
- **Always-valid mode.** For unplanned looks: a pause across a suite slot, a replaced INVALID block,
  extending past plan, or stage-2 evidence for item 7.
  - E_k = mean over Δ ∈ {0.5,1,2,4} % of exp(λΣx_j − kλ²σ̂²/2), λ = Δ/σ̂². This is
    `evalue_mean_positive` averaged over Δ.
  - Stop for WIN at E ≥ 1/α; for futility, mirror the process at α_f = 0.2.
  - Use σ̂ at its upper 80 % χ² bound.

**Gain** (simulated, σ_pair = 0.57 %, max 2 pairs):

| true speedup | −3 % | 0 % | 1.5 % | 2 % | 3 % |
|---|---|---|---|---|---|
| OBF: mean pairs (power) | 1.0 | 1.04 | 1.74 (0.33) | 1.70 (0.78) | 1.13 (1.00) |
| e-process: mean pairs (power) | 1.0 | 1.67 | 1.97 (0.06) | 1.86 (0.37) | 1.25 (0.98) |

- Fixed 2 pairs has 0.80 power at 2 %.
- A stream that is 50 % null, 25 % clear and 25 % borderline averages ~1.2 pairs instead of 2: about
  **1.6× ratings/day** (~16 → ~26).
- A 30-minute pair fits between suite slots.

**Risks:** heavy-tailed d_j, so calibrate σ̂ with item 2's bootstrap. If look times depend on the data,
GS validity breaks; use the e-process.

### 4. Power and sample-size planner
**Change:** new `suite.variance_components`; new `evalspec.plan`; `rate.estimate_min` calls it.

**Algorithm:**
- **Inputs** (last 30 same-fingerprint runs): σ_w,s = Qn of within-run log units;
  σ_b,s² = robust Var(run stat) − c σ_w,s²/m_s, where c = π/3 for HL and π/2 for a median.
- **Pair variance:** σ_D² = 2 Σ_s w_s² (σ_b,s² + c σ_w,s²/m_s).
- **Pairs needed:** n_p = ((z_α+z_β)σ_D/Δ)² × 1.01 (OBF, K=2), where Δ = target − bar.
- **Allocation.** Across scenarios (Neyman): m_s ∝ w_s σ_w,s/√(minutes per unit). Between blocks and units:
  m_s* = (σ_w,s/σ_b,s)·√(c·C_block/C_unit) [KJ13].
- The leaderboard header states "exam-vN certifies ≥X % at 80 % power".

**Gain:**
- At equal minutes (resume excluded), solo/churn/hotgate at 3/24/3 units instead of 12/12/6 cuts the
  within-block score variance by **37 %**.
- solo's m* ≈ 7, so it gets more blocks instead of more creates.
- It flags infeasible asks: a 1.5 % effect needs ~8 pairs.

**Risks:** σ from 9–30 runs is only good to ±15–25 %. Reallocation is an exam change and needs a version bump.

### 5. CUSUM and changepoint dating in the suite
**Change:** `suite.regressions`, `suite.main` (persist S⁺/S⁻ per scenario).

**Algorithm:**
- **Reference,** per fingerprint segment: μ0 = median log stat of 20 in-control runs, frozen so flagged runs
  never enter it. σ0 = max(Qn, 0.3 %).
- **Statistic:** z_t = clip((log stat_t − μ0)/σ0, ±4); S⁺_t = max(0, S⁺_{t−1}+z_t−0.5); alarm when S⁺ > 5.
  Mirror it as S⁻ to confirm a shipped fix.
- Today's one-shot gate stays as the Shewhart arm for large jumps.
- **On alarm:** date the change τ with PELT or BOCPD (hazard 1/200) over 60 runs.
  - Fingerprint (md5, kernel, cp_version) changed at τ: CODE.
  - Otherwise: TWIN, like the 10-15 networkd case.
- **Deliberate fingerprint change:** test 3 runs against the old reference with item 2's interval, then
  reset μ0.

**Gain** (simulated):
- In-control ARL ≈ 930 runs: ~116 days per scenario, ~23 days across all 5.
- Delay ≈ 10 runs at 1σ and ≈ 4 runs at 2σ, so a sustained 1 % solo regression (σ0 0.46 %) flags in about
  12 h.
- Today's 5 % floor never flags it, and the median-of-5 baseline absorbs any shift within 3 runs.

**Risks:** autocorrelation shortens ARL0. If lag-1 autocorrelation is above 0.2, use EWMA on AR(1)
residuals. Add hour-of-day terms (STL) after 2 weeks, because S3 is diurnal.

### 6. Winner's-curse re-verify
**Change:** `rate.queue_once` (auto-queue the confirmation), `rate.publish`, `rate.rebuild`.

**Algorithm:**
- **Stage 1** is item 3 at local α=0.05 and returns SHORTLIST, NEUTRAL or FAIL.
- **Stage 2** re-rates each SHORTLIST and each new #1: fresh template and blocks, starting BA, at least 3 h
  later, same md5s. Only its estimate is published; fresh data is unbiased given the selection [CC19].
- **Ranking value:** shrink stage 1 toward a prior fitted on all stage-1 scores, then combine with stage 2
  by precision weighting.
  - n < 50: μ̂ = ȳ + τ̂²/(τ̂²+s_i²)(y_i−ȳ), with τ̂² = max(0, Var y − mean s²).
  - n ≥ 50: Tweedie, μ̂ = y + s²(log f̂)′(y), with f̂ a KDE [Efr11].
- **Promote** only if all hold: stage 2 passes item 7, its CI excludes 0, gates are green twice, and
  per-scenario signs agree.

**Gain:** the daily best of 16 null candidates shows E[max] ≈ 1.77σ ≈ **0.7 % fake speedup**; re-verify
removes it. Cost: ~10–30 % more twin time.

**Risk:** time-of-day-dependent effects fail to replicate. That is a finding.

### 7. Online FDR for the leaderboard stream
**Change:** new `ascent/decision.elond`; `rate.rebuild` assigns WIN.

**Algorithm:**
- The stream is stage-2 confirmations in arrival order, one stream per exam version.
- α_t = α·γ_t·(R_{t−1}+1); WIN when E_t ≥ 1/α_t (e-LOND, FDR ≤ α under any dependence) [XR24].
- Fix γ in advance: flat 1/N over a planned horizon N, or LORD's
  γ_t = 0.0772·log(max(t,2))/(t·e^{√log t}) [JM18] [RWJK19].
- If independence across ratings is acceptable, LORD++ or SAFFRON on p-values gains power.
- Never run `decision.ebh` over the growing board. Its K/(αk) threshold rises with K, so past WINs flip.

**Gain:** the false-WIN share stays ≤ α over the whole stream. By contrast, a 1 % per-candidate error over
~5,800 ratings a year means ~58 false WINs if most candidates are null. With α=0.05 and N=200 the threshold
is E ≥ 4000/(R+1): a 3 % speedup clears it in ~2 pairs, a 2 % one in ~4 pairs after ~10 WINs.

**Risk:** small wins lose power. Pre-register α, γ and the per-exam resets.

### 8. Twin→prod calibration
**Change:** new `twin.calibrate` with `transfer.jsonl`; new `prod_tail.effect`; `evalspec.score` gains `pred_prod`.

**Algorithm:**
- **Data:** per promoted PR i and scenario family s, the twin estimate θ̂_is (SE s, item 2) and the prod
  estimate y_is (SE t).
- **Prod effect.** The canary host against the other 4, over 7 days before and after. Fit log per-create
  totals ~ host + hour + day + β·canary×post, with SEs clustered by host-day and CUPED on each host's
  pre-period [DXKW13] [CK94].
- **Errors-in-variables model:** θ̂ ~ N(θ, s²); y ~ N(a_s + b_sθ, t² + τ_s²).
  Priors: b ~ N(1, 0.5²), a ~ N(0, 1 %²), τ ~ HalfN(2 %). Fit by grid or Gibbs [Buy00] [Ful87].
- **Outputs.**
  - b_s (transfer), τ_s (sim-to-real gap) and trial-level R².
  - P(prod faster) from N(a + bθ̂, b²s² + t̄² + τ²).
  - The resume weight becomes prod volume × b_resume instead of a hand-cut.
  - From 19 PRs on, a split-conformal 95 % interval [LGRTW18].

**Gain:** a twin WIN becomes a predicted prod gain with an interval, and non-transferring scenarios (b≈0)
show up. The first data points are #1566, #1571, #1588 and #1589.

**Risks:**
- With few PRs the prior dominates, and the board says so.
- Prod confounders (deploy waves, load) need untouched control hosts.
- Calibrating only promoted PRs attenuates the slope.

## 4. Pitfalls specific to our data

1. **The unit is the block, not the create.** Creates in a block share template state, page cache and S3
   regime, so pooled-sample tests over-reject (F4).
2. **Two pairs is almost no data.** Block-level sign-flip tests have 4 outcomes (min one-sided p = 0.25). The
   cluster bootstrap has 3 distinct draws per arm, and cluster-robust SEs over-reject [CGM08]. The external
   A/A variance (item 2) is mandatory.
3. **Steps and ties.** The ~400 ms clone staircase moves p50 by a whole step (F3), and MWU keeps its size but
   loses its power (F5). Use burst units, and never gate a quantile that sits on a step edge.
4. **Small n hides the tail.**
   - At n=24, no distribution-free 95 % upper bound for p90 exists (0.9²⁴ = 0.08; it needs n ≥ 29). The max
     of 24 ≈ p96, and at n=12 `evalspec.q` returns the 10th of 12.
   - p99 needs n ≥ 299, so tail claims come from prod journals (14k starts a day), via Harrell-Davis with
     order-statistic CIs or POT/GPD.
5. **The twin is shared.** ABBA cancels only linear drift. A step change mid-rating (networkd,
   unattended-upgrades) contaminates one pair; item 2's F-flag and the suite CUSUM mark ratings to redo.
6. **Many metrics.** "Any of 5 scenarios at p<0.01" is a union of 5 tests. Keep one primary (S) and treat
   each scenario as a non-inferiority gate at α/5.
7. **Weight × noise.** Var S = Σ w_s²σ_s², so resume (w=0.45, unmeasured, F7) probably dominates it. A
   weight cut by fiat hides the transfer question that item 8 measures.
8. **Peeking and resubmission.** Stopping at the first p<0.01 inflates error [JKPW17]; resubmitting variants
   until one wins is the same mistake across candidates. Count every submission in item 7, dedup by
   normalized-diff hash, and display Ladder-style [BH15].
9. **Post-treatment covariates.** Phases used as control variates (F8) bias the estimate if the candidate
   moves them. Require TOST equivalence on the covariate first.
10. **Baseline hygiene.** The suite's last-5 median mixes fingerprints and absorbs a regression within 3
    runs (item 5).
11. **Goodhart.** Cheap audits:
    - hidden, randomized scenario parameters (burst spacing, pool, dirty_gb);
    - a rotating held-out scenario;
    - weekly A/A canaries (prod's binary resubmitted) to measure the false-WIN rate;
    - spike-in candidates (+3 % delay) to measure power.

## References

Checked 2026-10-15. Where a link is not a DOI, it is the proceedings or author page.

**a. Scoring**
- [HL63] Hodges, Lehmann (1963). Estimates of location based on rank tests. Ann. Math. Stat. 34(2). https://doi.org/10.1214/aoms/1177704172
- [Bau72] Bauer (1972). Constructing confidence sets using rank statistics. JASA 67(339). https://doi.org/10.1080/01621459.1972.10481279
- [PB02] Price, Bonett (2002). Distribution-free confidence intervals for difference and ratio of medians. J. Stat. Comput. Simul. 72(2). https://doi.org/10.1080/00949650212140
- [Fie54] Fieller (1954). Some problems in interval estimation. JRSS B 16(2). https://doi.org/10.1111/j.2517-6161.1954.tb00159.x
- [Dok74] Doksum (1974). Empirical probability plots and statistical inference for nonlinear models in the two-sample case. Ann. Stat. 2(2). https://doi.org/10.1214/aos/1176342662
- [Fir07] Firpo (2007). Efficient semiparametric estimation of quantile treatment effects. Econometrica 75(1). https://doi.org/10.1111/j.1468-0262.2007.00738.x
- [SA22] Schultzberg, Ankargren (2022). Resampling-free bootstrap inference for quantiles. arXiv:2202.10992 (Spotify). https://arxiv.org/abs/2202.10992
- [Efr79] Efron (1979). Bootstrap methods: another look at the jackknife. Ann. Stat. 7(1). https://doi.org/10.1214/aos/1176344552
- [Efr87] Efron (1987). Better bootstrap confidence intervals. JASA 82(397). https://doi.org/10.1080/01621459.1987.10478410
- [Kün89] Künsch (1989). The jackknife and the bootstrap for general stationary observations. Ann. Stat. 17(3). https://doi.org/10.1214/aos/1176347265
- [FW07] Field, Welsh (2007). Bootstrapping clustered data. JRSS B 69(3). https://doi.org/10.1111/j.1467-9868.2007.00593.x
- [CGM08] Cameron, Gelbach, Miller (2008). Bootstrap-based improvements for inference with clustered errors. REStat 90(3). https://doi.org/10.1162/rest.90.3.414
- [Rub81] Rubin (1981). Estimation in parallel randomized experiments. J. Educ. Stat. 6(4). https://doi.org/10.3102/10769986006004377
- [BDA13] Gelman, Carlin, Stern, Dunson, Vehtari, Rubin (2013). Bayesian Data Analysis, 3rd ed. CRC. https://doi.org/10.1201/b16018
- [FW86] Fleming, Wallace (1986). How not to lie with statistics: the correct way to summarize benchmark results. CACM 29(3). https://doi.org/10.1145/5666.5673
- [KJ13] Kalibera, Jones (2013). Rigorous benchmarking in reasonable time. ISMM. https://doi.org/10.1145/2464157.2464160
- [CR16] Chen, Revels (2016). Robust benchmarking in noisy environments. HPEC / arXiv:1608.04295. https://arxiv.org/abs/1608.04295
- [GBE07] Georges, Buytaert, Eeckhout (2007). Statistically rigorous Java performance evaluation. OOPSLA. https://doi.org/10.1145/1297027.1297033
- [JK14] Jones, Kenward (2014). Design and Analysis of Cross-Over Trials, 3rd ed. CRC. https://doi.org/10.1201/b17537

**b. Sequential testing and variance reduction**
- [Wal45] Wald (1945). Sequential tests of statistical hypotheses. Ann. Math. Stat. 16(2). https://doi.org/10.1214/aoms/1177731118
- [Rob70] Robbins (1970). Statistical methods related to the law of the iterated logarithm. Ann. Math. Stat. 41(5). https://doi.org/10.1214/aoms/1177696786
- [JKPW17] Johari, Koomen, Pekelis, Walsh (2017). Peeking at A/B tests: why it matters, and what to do about it. KDD. https://doi.org/10.1145/3097983.3097992
- [JKPW22] Johari, Koomen, Pekelis, Walsh (2022). Always valid inference: continuous monitoring of A/B tests. Oper. Res. 70(3). https://doi.org/10.1287/opre.2021.2135
- [HRMS21] Howard, Ramdas, McAuliffe, Sekhon (2021). Time-uniform, nonparametric, nonasymptotic confidence sequences. Ann. Stat. 49(2). https://doi.org/10.1214/20-AOS1991
- [WS+24] Waudby-Smith, Arbour, Sinha, Kennedy, Ramdas (2024). Time-uniform central limit theory and asymptotic confidence sequences. Ann. Stat. 52(6). https://doi.org/10.1214/24-AOS2408
- [WSR24] Waudby-Smith, Ramdas (2024). Estimating means of bounded random variables by betting. JRSS B 86(1). https://doi.org/10.1093/jrsssb/qkad009
- [Sha21] Shafer (2021). Testing by betting: a strategy for statistical and scientific communication. JRSS A 184(2). https://doi.org/10.1111/rssa.12647
- [VW21] Vovk, Wang (2021). E-values: calibration, combination and applications. Ann. Stat. 49(3). https://doi.org/10.1214/20-AOS2020
- [GHK24] Grünwald, de Heide, Koolen (2024). Safe testing. JRSS B 86(5). https://doi.org/10.1093/jrsssb/qkae011
- [RGVS23] Ramdas, Grünwald, Vovk, Shafer (2023). Game-theoretic statistics and safe anytime-valid inference. Stat. Sci. 38(4). https://doi.org/10.1214/23-STS894
- [SR24] Shekhar, Ramdas (2024). Nonparametric two-sample testing by betting. IEEE TIT 70(2). https://doi.org/10.1109/TIT.2023.3305867
- [LSS22] Lindon, Sanden, Shirikian (2022). Rapid regression detection in software deployments through sequential testing. KDD (Netflix). https://doi.org/10.1145/3534678.3539099
- [LHTB26] Lindon, Ham, Tingley, Bojinov (2026). Anytime-valid inference in linear models with applications to regression-adjusted causal inference. JASA (online; preprint arXiv:2210.08589, 2022). https://doi.org/10.1080/01621459.2026.2692052
- [Poc77] Pocock (1977). Group sequential methods in the design and analysis of clinical trials. Biometrika 64(2). https://doi.org/10.1093/biomet/64.2.191
- [OF79] O'Brien, Fleming (1979). A multiple testing procedure for clinical trials. Biometrics 35(3). https://doi.org/10.2307/2530245
- [LD83] Lan, DeMets (1983). Discrete sequential boundaries for clinical trials. Biometrika 70(3). https://doi.org/10.1093/biomet/70.3.659
- [JT00] Jennison, Turnbull (2000). Group Sequential Methods with Applications to Clinical Trials. CRC. https://doi.org/10.1201/9780367805326
- [LSH82] Lan, Simon, Halperin (1982). Stochastically curtailed tests in long-term clinical trials. Commun. Stat. C 1(3). https://doi.org/10.1080/07474948208836014
- [DXKW13] Deng, Xu, Kohavi, Walker (2013). Improving the sensitivity of online controlled experiments by utilizing pre-experiment data. WSDM. https://doi.org/10.1145/2433396.2433413
- [LTB20] Li, Tang, Bauman (2020). Improving experimental power through control using predictions as covariate (CUPAC). DoorDash Engineering. https://careersatdoordash.com/blog/improving-experimental-power-through-control-using-predictions-as-covariate-cupac/
- [Lin13] Lin (2013). Agnostic notes on regression adjustments to experimental data: reexamining Freedman's critique. AoAS 7(1). https://doi.org/10.1214/12-AOAS583
- [MSY13] Miratrix, Sekhon, Yu (2013). Adjusting treatment effect estimates by post-stratification in randomized experiments. JRSS B 75(2). https://doi.org/10.1111/j.1467-9868.2012.01048.x
- [Nel90] Nelson (1990). Control variate remedies. Oper. Res. 38(6). https://doi.org/10.1287/opre.38.6.974
- [NM95] Nelson, Matejcik (1995). Using common random numbers for indifference-zone selection and multiple comparisons in simulation. Mgmt. Sci. 41(12). https://doi.org/10.1287/mnsc.41.12.1935
- [Noe87] Noether (1987). Sample size determination for some common nonparametric tests. JASA 82(398). https://doi.org/10.1080/01621459.1987.10478478
- [KTX20] Kohavi, Tang, Xu (2020). Trustworthy Online Controlled Experiments. Cambridge UP. https://doi.org/10.1017/9781108653985

**c. Allocation and selection**
- [KKS13] Karnin, Koren, Somekh (2013). Almost optimal exploration in multi-armed bandits. ICML. https://proceedings.mlr.press/v28/karnin13.html
- [JT16] Jamieson, Talwalkar (2016). Non-stochastic best arm identification and hyperparameter optimization. AISTATS. https://proceedings.mlr.press/v51/jamieson16.html
- [Li18] Li, Jamieson, DeSalvo, Rostamizadeh, Talwalkar (2018). Hyperband. JMLR 18(185). https://jmlr.org/papers/v18/16-558.html
- [Li20] Li et al. (2020). A system for massively parallel hyperparameter tuning. MLSys. https://proceedings.mlsys.org/paper_files/paper/2020/hash/a06f20b349c6cf09a6b171c71b88bbfc-Abstract.html
- [FKH18] Falkner, Klein, Hutter (2018). BOHB: robust and efficient hyperparameter optimization at scale. ICML. https://proceedings.mlr.press/v80/falkner18a.html
- [KTAS12] Kalyanakrishnan, Tewari, Auer, Stone (2012). PAC subset selection in stochastic multi-armed bandits. ICML. https://cs.utexas.edu/~shivaram/papers/ktas_icml_2012.pdf
- [GK16] Garivier, Kaufmann (2016). Optimal best arm identification with fixed confidence. COLT. https://proceedings.mlr.press/v49/garivier16a.html
- [KN01] Kim, Nelson (2001). A fully sequential procedure for indifference-zone selection in simulation. ACM TOMACS 11(3). https://doi.org/10.1145/502109.502111
- [ABM10] Audibert, Bubeck, Munos (2010). Best arm identification in multi-armed bandits. COLT. https://www.learningtheory.org/colt2010/papers/59Audibert.pdf
- [Che00] Chen, Lin, Yücesan, Chick (2000). Simulation budget allocation for further enhancing the efficiency of ordinal optimization. DEDS 10(3). https://doi.org/10.1023/A:1008349927281
- [Tho33] Thompson (1933). On the likelihood that one unknown probability exceeds another in view of the evidence of two samples. Biometrika 25(3-4). https://doi.org/10.1093/biomet/25.3-4.285
- [Rus20] Russo (2020). Simple Bayesian algorithms for best-arm identification. Oper. Res. 68(6). https://doi.org/10.1287/opre.2019.1911
- [FPD08] Frazier, Powell, Dayanik (2008). A knowledge-gradient policy for sequential information collection. SIAM J. Control Optim. 47(5). https://doi.org/10.1137/070693424
- [WF16] Wu, Frazier (2016). The parallel knowledge gradient method for batch Bayesian optimization. NeurIPS. https://proceedings.neurips.cc/paper/2016/hash/18d10dc6e666eab6de9215ae5b3d54df-Abstract.html
- [SLA12] Snoek, Larochelle, Adams (2012). Practical Bayesian optimization of machine learning algorithms. NeurIPS. https://proceedings.neurips.cc/paper/2012/hash/05311655a15b75fab86956663e1819cd-Abstract.html
- [LPAS20] Lee, Perrone, Archambeau, Seeger (2020). Cost-aware Bayesian optimization. arXiv:2003.10870. https://arxiv.org/abs/2003.10870
- [BSPV02] Birattari, Stützle, Paquete, Varrentrapp (2002). A racing algorithm for configuring metaheuristics. GECCO. https://cs.ubc.ca/labs/algorithms/Courses/CPSC536H-10/Materials/BirEtAl02.pdf
- [LI16] López-Ibáñez, Dubois-Lacoste, Pérez Cáceres, Birattari, Stützle (2016). The irace package: iterated racing for automatic algorithm configuration. Oper. Res. Perspect. 3. https://doi.org/10.1016/j.orp.2016.09.002
- [MM94] Maron, Moore (1994). Hoeffding races: accelerating model selection search for classification and function approximation. NIPS 6. https://proceedings.neurips.cc/paper/1993/hash/02a32ad2669e6fe298e607fe7cc0e1a0-Abstract.html
- [KO00] Kennedy, O'Hagan (2000). Predicting the output from a complex computer code when fast approximations are available. Biometrika 87(1). https://doi.org/10.1093/biomet/87.1.1
- [Kan16] Kandasamy, Dasarathy, Oliva, Schneider, Póczos (2016). Gaussian process bandit optimisation with multi-fidelity evaluations. NeurIPS. https://proceedings.neurips.cc/paper/2016/hash/605ff764c617d3cd28dbbdd72be8f9a2-Abstract.html
- [SSA13] Swersky, Snoek, Adams (2013). Multi-task Bayesian optimization. NeurIPS. https://proceedings.neurips.cc/paper/2013/hash/f33ba15effa5c10e873bf3842afb46a6-Abstract.html
- [Aki19] Akiba, Sano, Yanase, Ohta, Koyama (2019). Optuna: a next-generation hyperparameter optimization framework. KDD. https://doi.org/10.1145/3292500.3330701

**d. Ranking, FDR and shrinkage**
- [BT52] Bradley, Terry (1952). Rank analysis of incomplete block designs: I. The method of paired comparisons. Biometrika 39(3/4). https://doi.org/10.1093/biomet/39.3-4.324
- [Elo78] Elo (1978). The Rating of Chessplayers, Past and Present. Arco. https://openlibrary.org/isbn/0668047216
- [HMG07] Herbrich, Minka, Graepel (2007). TrueSkill: a Bayesian skill rating system. NIPS 19. https://papers.nips.cc/paper_files/paper/2006/hash/f44ee263952e65b3610b8ba51229d1f9-Abstract.html
- [HM09] Hall, Miller (2009). Using the bootstrap to quantify the authority of an empirical ranking. Ann. Stat. 37(6B). https://doi.org/10.1214/09-AOS699
- [MRSW24] Mogstad, Romano, Shaikh, Wilhelm (2024). Inference for ranks with applications to mobility across neighbourhoods and academic achievement across countries. REStud 91(1). https://doi.org/10.1093/restud/rdad006
- [BH95] Benjamini, Hochberg (1995). Controlling the false discovery rate: a practical and powerful approach to multiple testing. JRSS B 57(1). https://doi.org/10.1111/j.2517-6161.1995.tb02031.x
- [BY01] Benjamini, Yekutieli (2001). The control of the false discovery rate in multiple testing under dependency. Ann. Stat. 29(4). https://doi.org/10.1214/aos/1013699998
- [WR22] Wang, Ramdas (2022). False discovery rate control with e-values. JRSS B 84(3). https://doi.org/10.1111/rssb.12489
- [FS08] Foster, Stine (2008). α-investing: a procedure for sequential control of expected false discoveries. JRSS B 70(2). https://doi.org/10.1111/j.1467-9868.2007.00643.x
- [JM18] Javanmard, Montanari (2018). Online rules for control of false discovery rate and false discovery exceedance. Ann. Stat. 46(2). https://doi.org/10.1214/17-AOS1559
- [RYWJ17] Ramdas, Yang, Wainwright, Jordan (2017). Online control of the false discovery rate with decaying memory. NeurIPS. https://papers.nips.cc/paper/2017/hash/7f018eb7b301a66658931cb8a93fd6e8-Abstract.html
- [RZWJ18] Ramdas, Zrnic, Wainwright, Jordan (2018). SAFFRON: an adaptive algorithm for online control of the false discovery rate. ICML. https://proceedings.mlr.press/v80/ramdas18a.html
- [TR19] Tian, Ramdas (2019). ADDIS: an adaptive discarding algorithm for online FDR control with conservative nulls. NeurIPS. https://papers.nips.cc/paper_files/paper/2019/hash/1d6408264d31d453d556c60fe7d0459e-Abstract.html
- [XR24] Xu, Ramdas (2024). Online multiple testing with e-values. AISTATS. https://proceedings.mlr.press/v238/xu24a.html
- [ZRJ21] Zrnic, Ramdas, Jordan (2021). Asynchronous online testing of multiple hypotheses. JMLR 22(33). https://jmlr.org/papers/v22/19-910.html
- [RWR23] Robertson, Wason, Ramdas (2023). Online multiple hypothesis testing. Stat. Sci. 38(4). https://doi.org/10.1214/23-STS901
- [RWJK19] Robertson, Wildenhain, Javanmard, Karp (2019). onlineFDR: an R package to control the false discovery rate for growing data repositories. Bioinformatics 35(20). https://doi.org/10.1093/bioinformatics/btz191 (default γ: https://bioc.r-universe.dev/onlineFDR/doc/theory.html)
- [JS61] James, Stein (1961). Estimation with quadratic loss. Proc. 4th Berkeley Symp. 1. https://projecteuclid.org/euclid.bsmsp/1200512173
- [EM75] Efron, Morris (1975). Data analysis using Stein's estimator and its generalizations. JASA 70(350). https://doi.org/10.1080/01621459.1975.10479864
- [Efr11] Efron (2011). Tweedie's formula and selection bias. JASA 106(496). https://doi.org/10.1198/jasa.2011.tm11181
- [AKM24] Andrews, Kitagawa, McCloskey (2024). Inference on winners. QJE 139(1). https://doi.org/10.1093/qje/qjad043
- [CC19] Coey, Cunningham (2019). Improving treatment effect estimators through experiment splitting. WWW. https://doi.org/10.1145/3308558.3313452
- [LS18] Lee, Shen (2018). Winner's curse: bias estimation for total effects of features in online controlled experiments. KDD (Airbnb). https://doi.org/10.1145/3219819.3219905
- [Aze20] Azevedo, Deng, Montiel Olea, Rao, Weyl (2020). A/B testing with fat tails. JPE 128(12). https://doi.org/10.1086/710607

**e. Drift and change-points**
- [Pag54] Page (1954). Continuous inspection schemes. Biometrika 41(1-2). https://doi.org/10.1093/biomet/41.1-2.100
- [Hin71] Hinkley (1971). Inference about the change-point from cumulative sum tests. Biometrika 58(3). https://doi.org/10.1093/biomet/58.3.509
- [Lor71] Lorden (1971). Procedures for reacting to a change in distribution. Ann. Math. Stat. 42(6). https://doi.org/10.1214/aoms/1177693055
- [Rob59] Roberts (1959). Control chart tests based on geometric moving averages. Technometrics 1(3). https://doi.org/10.1080/00401706.1959.10489860
- [LS90] Lucas, Saccucci (1990). Exponentially weighted moving average control schemes: properties and enhancements. Technometrics 32(1). https://doi.org/10.1080/00401706.1990.10484583
- [Mon19] Montgomery (2019). Introduction to Statistical Quality Control, 8th ed. Wiley. https://www.wiley.com/en-us/Introduction+to+Statistical+Quality+Control%2C+8th+Edition-p-9781119399308
- [AM07] Adams, MacKay (2007). Bayesian online changepoint detection. arXiv:0710.3742. https://arxiv.org/abs/0710.3742
- [KFE12] Killick, Fearnhead, Eckley (2012). Optimal detection of changepoints with a linear computational cost. JASA 107(500). https://doi.org/10.1080/01621459.2012.737745
- [MJ14] Matteson, James (2014). A nonparametric approach for multiple change point analysis of multivariate data. JASA 109(505). https://doi.org/10.1080/01621459.2013.849605
- [Daly20] Daly, Brown, Ingo, O'Leary, Bradford (2020). The use of change point detection to identify software performance regressions in a continuous integration system. ICPE (MongoDB). https://doi.org/10.1145/3358960.3375791
- [Fle23] Fleming et al. (2023). Hunter: using change point detection to hunt for performance regressions. ICPE (DataStax). https://doi.org/10.1145/3578244.3583719
- [RTA11] Ross, Tasoulis, Adams (2011). Nonparametric monitoring of data streams for changes in location and scale. Technometrics 53(4). https://doi.org/10.1198/TECH.2011.10069
- [Ros15] Ross (2015). Parametric and nonparametric sequential change detection in R: the cpm package. JSS 66(3). https://doi.org/10.18637/jss.v066.i03
- [SRR24] Shin, Ramdas, Rinaldo (2024). E-detectors: a nonparametric framework for sequential change detection. NEJSDS 2(2). https://doi.org/10.51387/23-NEJSDS51
- [Ham74] Hampel (1974). The influence curve and its role in robust estimation. JASA 69(346). https://doi.org/10.1080/01621459.1974.10482962
- [RC93] Rousseeuw, Croux (1993). Alternatives to the median absolute deviation. JASA 88(424). https://doi.org/10.1080/01621459.1993.10476408
- [CCMT90] Cleveland, Cleveland, McRae, Terpenning (1990). STL: a seasonal-trend decomposition procedure based on loess. J. Off. Stat. 6(1). https://www.scb.se/contentassets/ca21efb41fee47d293bbee5bf7be7fb3/stl-a-seasonal-trend-decomposition-procedure-based-on-loess.pdf
- [HVK17] Hochenbaum, Vallis, Kejariwal (2017). Automatic anomaly detection in the cloud via statistical learning. arXiv:1704.07706 (Twitter). https://arxiv.org/abs/1704.07706

**f–g. Search and multi-objective**
- [JSW98] Jones, Schonlau, Welch (1998). Efficient global optimization of expensive black-box functions. J. Glob. Optim. 13(4). https://doi.org/10.1023/A:1008306431147
- [Ame23] Ament, Daulton, Eriksson, Balandat, Bakshy (2023). Unexpected improvements to expected improvement for Bayesian optimization. NeurIPS. https://doi.org/10.52202/075280-0904
- [LKOB19] Letham, Karrer, Ottoni, Bakshy (2019). Constrained Bayesian optimization with noisy experiments. Bayesian Anal. 14(2). https://doi.org/10.1214/18-BA1110
- [DBB21] Daulton, Balandat, Bakshy (2021). Parallel Bayesian optimization of multiple noisy objectives with expected hypervolume improvement. NeurIPS. https://arxiv.org/abs/2105.08195
- [Eri19] Eriksson, Pearce, Gardner, Turner, Poloczek (2019). Scalable global optimization via local Bayesian optimization. NeurIPS. https://arxiv.org/abs/1910.01739
- [EP21] Eriksson, Poloczek (2021). Scalable constrained Bayesian optimization. AISTATS. https://arxiv.org/abs/2002.08526
- [Gar14] Gardner, Kusner, Xu, Weinberger, Cunningham (2014). Bayesian optimization with inequality constraints. ICML. https://proceedings.mlr.press/v32/gardner14.html
- [Bal20] Balandat et al. (2020). BoTorch: a framework for efficient Monte-Carlo Bayesian optimization. NeurIPS. https://arxiv.org/abs/1910.06403
- [BBBK11] Bergstra, Bardenet, Bengio, Kégl (2011). Algorithms for hyper-parameter optimization. NeurIPS. https://proceedings.neurips.cc/paper/2011/hash/86e8f7ab32cfd12577bc2619bc635690-Abstract.html
- [HO01] Hansen, Ostermeier (2001). Completely derandomized self-adaptation in evolution strategies. Evol. Comput. 9(2). https://doi.org/10.1162/106365601750190398
- [MC15] Mouret, Clune (2015). Illuminating search spaces by mapping elites. arXiv:1504.04909. https://arxiv.org/abs/1504.04909
- [RP24] Romera-Paredes et al. (2024). Mathematical discoveries from program search with large language models. Nature 625. https://doi.org/10.1038/s41586-023-06924-6
- [Nov25] Novikov et al. (2025). AlphaEvolve: a coding agent for scientific and algorithmic discovery. arXiv:2506.13131. https://arxiv.org/abs/2506.13131
- [DFSS08] DaCosta, Fialho, Schoenauer, Sebag (2008). Adaptive operator selection with dynamic multi-armed bandits. GECCO. https://doi.org/10.1145/1389095.1389272
- [Ans14] Ansel et al. (2014). OpenTuner: an extensible framework for program autotuning. PACT. https://doi.org/10.1145/2628071.2628092
- [Deb00] Deb (2000). An efficient constraint handling method for genetic algorithms. CMAME 186(2-4). https://doi.org/10.1016/S0045-7825(99)00389-8
- [Deb02] Deb, Pratap, Agarwal, Meyarivan (2002). A fast and elitist multiobjective genetic algorithm: NSGA-II. IEEE TEC 6(2). https://doi.org/10.1109/4235.996017
- [ZT99] Zitzler, Thiele (1999). Multiobjective evolutionary algorithms: a comparative case study and the strength Pareto approach. IEEE TEC 3(4). https://doi.org/10.1109/4235.797969
- [HLW71] Haimes, Lasdon, Wismer (1971). On a bicriterion formulation of the problems of integrated system identification and system optimization. IEEE TSMC 1(3). https://doi.org/10.1109/TSMC.1971.4308298
- [Kno06] Knowles (2006). ParEGO: a hybrid algorithm with on-line landscape approximation for expensive multiobjective optimization problems. IEEE TEC 10(1). https://doi.org/10.1109/TEVC.2005.851274
- [CC59] Charnes, Cooper (1959). Chance-constrained programming. Mgmt. Sci. 6(1). https://doi.org/10.1287/mnsc.6.1.73
- [CAFZ20] Cakmak, Astudillo, Frazier, Zhou (2020). Bayesian optimization of risk measures. NeurIPS. https://arxiv.org/abs/2007.05554
- [Dau22] Daulton, Cakmak, Balandat, Osborne, Zhou, Bakshy (2022). Robust multi-objective Bayesian optimization under input noise. ICML. https://arxiv.org/abs/2202.07549

**h. Transfer and causal**
- [BSZ23] Bojinov, Simchi-Levi, Zhao (2023). Design and analysis of switchback experiments. Mgmt. Sci. 69(7). https://doi.org/10.1287/mnsc.2022.4583
- [HW22] Hu, Wager (2022). Switchback experiments under geometric mixing. arXiv:2209.00197. https://arxiv.org/abs/2209.00197
- [HLTB26] Ham, Lindon, Tingley, Bojinov (2026). Design-based confidence sequences: a general approach to risk mitigation in panel experiments. Mgmt. Sci. (online). https://doi.org/10.1287/mnsc.2024.08235
- [CJRY12] Chapelle, Joachims, Radlinski, Yue (2012). Large-scale validation and analysis of interleaved search evaluation. ACM TOIS 30(1). https://doi.org/10.1145/2094072.2094078
- [CK94] Card, Krueger (1994). Minimum wages and employment: a case study of the fast-food industry in New Jersey and Pennsylvania. AER 84(4). https://www.jstor.org/stable/2118030
- [XABI24] Xiong, Athey, Bayati, Imbens (2024). Optimal experimental design for staggered rollouts. Mgmt. Sci. 70(8). https://doi.org/10.1287/mnsc.2023.4928
- [ADH10] Abadie, Diamond, Hainmueller (2010). Synthetic control methods for comparative case studies. JASA 105(490). https://doi.org/10.1198/jasa.2009.ap08746
- [Ark21] Arkhangelsky, Athey, Hirshberg, Imbens, Wager (2021). Synthetic difference-in-differences. AER 111(12). https://doi.org/10.1257/aer.20190159
- [Bro15] Brodersen, Gallusser, Koehler, Remy, Scott (2015). Inferring causal impact using Bayesian structural time-series models. AoAS 9(1). https://doi.org/10.1214/14-AOAS788
- [PB14] Pearl, Bareinboim (2014). External validity: from do-calculus to transportability across populations. Stat. Sci. 29(4). https://doi.org/10.1214/14-STS486
- [Buy00] Buyse, Molenberghs, Burzykowski, Renard, Geys (2000). The validation of surrogate endpoints in meta-analyses of randomized experiments. Biostatistics 1(1). https://doi.org/10.1093/biostatistics/1.1.49
- [ACIK19] Athey, Chetty, Imbens, Kang (2019). The surrogate index. NBER WP 26463. https://doi.org/10.3386/w26463
- [Tri24] Tripuraneni, Richardson, D'Amour, Soriano, Yadlowsky (2024). Choosing a proxy metric from past experiments. KDD. https://doi.org/10.1145/3637528.3671543
- [KO01] Kennedy, O'Hagan (2001). Bayesian calibration of computer models. JRSS B 63(3). https://doi.org/10.1111/1467-9868.00294
- [Ful87] Fuller (1987). Measurement Error Models. Wiley. https://doi.org/10.1002/9780470316665
- [GS18] Graff, Sanden (2018). Automated canary analysis at Netflix with Kayenta. Netflix Tech Blog. https://netflixtechblog.com/automated-canary-analysis-at-netflix-with-kayenta-3260bc7acc69

**i. Tails**
- [HD82] Harrell, Davis (1982). A new distribution-free quantile estimator. Biometrika 69(3). https://doi.org/10.1093/biomet/69.3.635
- [Aki24] Akinshin (2024). Trimmed Harrell-Davis quantile estimator based on the highest density interval of the given width. Commun. Stat. Simul. Comput. 53(3). https://doi.org/10.1080/03610918.2022.2050396
- [Tho36] Thompson (1936). On confidence ranges for the median and other expectation distributions for populations of unknown distribution form. Ann. Math. Stat. 7(3). https://doi.org/10.1214/aoms/1177732502
- [BGvZ97] Bickel, Götze, van Zwet (1997). Resampling fewer than n observations: gains, losses, and remedies for losses. Stat. Sinica 7(1). https://www3.stat.sinica.edu.tw/statistica/j7n1/j7n11/j7n11.htm
- [Pic75] Pickands (1975). Statistical inference using extreme order statistics. Ann. Stat. 3(1). https://doi.org/10.1214/aos/1176343003
- [DS90] Davison, Smith (1990). Models for exceedances over high thresholds. JRSS B 52(3). https://doi.org/10.1111/j.2517-6161.1990.tb01796.x
- [Col01] Coles (2001). An Introduction to Statistical Modeling of Extreme Values. Springer. https://doi.org/10.1007/978-1-4471-3675-0
- [Hil75] Hill (1975). A simple general approach to inference about the tail of a distribution. Ann. Stat. 3(5). https://doi.org/10.1214/aos/1176343247
- [LGRTW18] Lei, G'Sell, Rinaldo, Tibshirani, Wasserman (2018). Distribution-free predictive inference for regression. JASA 113(523). https://doi.org/10.1080/01621459.2017.1307116
- [RPC19] Romano, Patterson, Candès (2019). Conformalized quantile regression. NeurIPS. https://arxiv.org/abs/1905.03222
- [AB23] Angelopoulos, Bates (2023). Conformal prediction: a gentle introduction. FnT ML 16(4). https://doi.org/10.1561/2200000101
- [DB13] Dean, Barroso (2013). The tail at scale. CACM 56(2). https://doi.org/10.1145/2408776.2408794

**j. Anti-gaming**
- [Str97] Strathern (1997). 'Improving ratings': audit in the British University system. Eur. Rev. 5(3). https://doi.org/10.1002/(SICI)1234-981X(199707)5:3%3C305::AID-EURO184%3E3.0.CO;2-4
- [MG18] Manheim, Garrabrant (2018). Categorizing variants of Goodhart's law. arXiv:1803.04585. https://arxiv.org/abs/1803.04585
- [SHKK22] Skalse, Howe, Krasheninnikov, Krueger (2022). Defining and characterizing reward hacking. NeurIPS. https://doi.org/10.52202/068431-0687
- [GSH23] Gao, Schulman, Hilton (2023). Scaling laws for reward model overoptimization. ICML. https://proceedings.mlr.press/v202/gao23h.html
- [Kra20] Krakovna et al. (2020). Specification gaming: the flip side of AI ingenuity. DeepMind blog. https://deepmind.google/discover/blog/specification-gaming-the-flip-side-of-ai-ingenuity/
- [Dwo15] Dwork, Feldman, Hardt, Pitassi, Reingold, Roth (2015). The reusable holdout: preserving validity in adaptive data analysis. Science 349(6248). https://doi.org/10.1126/science.aaa9375
- [BH15] Blum, Hardt (2015). The Ladder: a reliable leaderboard for machine learning competitions. ICML. https://proceedings.mlr.press/v37/blum15.html
- [Rec19] Recht, Roelofs, Schmidt, Shankar (2019). Do ImageNet classifiers generalize to ImageNet? ICML. https://proceedings.mlr.press/v97/recht19a.html
- [Whi00] White (2000). A reality check for data snooping. Econometrica 68(5). https://doi.org/10.1111/1468-0262.00152
- [BLdP14] Bailey, López de Prado (2014). The deflated Sharpe ratio: correcting for selection bias, backtest overfitting, and non-normality. J. Portf. Mgmt. 40(5). https://doi.org/10.3905/jpm.2014.40.5.094
- [Myt09] Mytkowicz, Diwan, Hauswirth, Sweeney (2009). Producing wrong data without doing anything obviously wrong! ASPLOS. https://doi.org/10.1145/1508244.1508275
- [CB13] Curtsinger, Berger (2013). STABILIZER: statistically sound performance evaluation. ASPLOS. https://doi.org/10.1145/2451116.2451141
