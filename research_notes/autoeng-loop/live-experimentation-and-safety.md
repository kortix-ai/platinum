# Live experimentation & safety — optimizing a running production platform

**Status:** phase 0 — deep research synthesizing (slices: online experiments, switchback,
causal attribution ✅, safe exploration). **Updated:** 2026-10-13.
Pairs with [`benchmark-design.md`](./benchmark-design.md) (gates) and
[`optimizer-core.md`](./optimizer-core.md) (search). This doc is the part the first two glossed:
**the loop mutates a live platform serving real agents.** Offline HPO rules don't cover "is this
better *in production*, and can the autonomous loop break prod?"

Three problems, each with its own literature:
1. **Decision statistics** — deciding "better" from noisy live traffic across many candidates (§1).
2. **Experiment design under interference** — a change hits a whole host, so you can't A/B per user (§2).
3. **Causal attribution** — did *our change* cause the move, or load/deploy/Scaleway? (§3).
4. **Safety envelope** — bounding an autonomous agent that edits prod (§4).

---

## 1. Decision-gate statistics (synthesized)

Deciding "better" from noisy live traffic, across many candidates, without shipping noise or
getting reward-hacked. Techniques, ranked:

| Technique | One line | Adopt for us | Pitfall | Cite |
| --- | --- | --- | --- | --- |
| **OEC + guardrail metrics** | one trade-off metric you optimize + inviolable constraint metrics that can only veto | promote only if OEC improves AND no guardrail (p99, 5xx/crash, cost, capacity) regresses past a pre-registered margin — the anti-reward-hack lock | gameable OEC / missing guardrail ships locally-better-globally-worse | [Kohavi/Tang/Xu 2020](https://experimentguide.com/) |
| **Sample Ratio Mismatch (SRM)** | χ² of observed vs designed allocation; mismatch = pipeline bug, not treatment | run *before* reading any result; fail → discard | ~6% of experiments have SRM; an SRM "win" is almost always a bug | [Fabijan KDD'19](https://www.microsoft.com/en-us/research/?p=651990) |
| **Sequential / always-valid inference** (mSPRT, confidence sequences) | p-values/CIs valid at every peek → stop the instant evidence crosses, no α-inflation | the gate's core: loop monitors continuously, stops early on win or guardrail breach | conservative (wider CIs); mixture/boundary fixed a priori | [Johari "Peeking" KDD'17](https://doi.org/10.1145/3097983.3097992) · [Howard&Ramdas](https://arxiv.org/abs/1810.08240) |
| **CUPED / variance reduction** | regression-adjust by a pre-experiment covariate; ~50% variance cut = same power at half the samples | each cell has rich pre-period history (its own latency/load) as covariate → faster decisions | covariate must be strictly pre-treatment or it biases | [Deng/Xu/Kohavi WSDM'13](https://exp-platform.com/cuped/) |
| **FDR control** (Benjamini-Hochberg/Yekutieli) | bound expected share of false discoveries across many hypotheses | hundreds of candidates × many metrics manufacture chance wins; BH/BY over the candidate family + pre-register analysis | BH assumes independence/PRDS → use BY under dependence; forking paths | [BH 1995](https://doi.org/10.1111/j.2517-6161.1995.tb02031.x) · [Gelman&Loken](http://www.stat.columbia.edu/~gelman/research/unpublished/forking.pdf) |
| **Power / MDE / min duration** | sample size ∝ (σ·z / MDE)²; set smallest effect worth shipping | practical-significance MDE (don't chase noise-sized wins), require ≥1 full weekly cycle, auto-abandon underpowered candidates | stopping at "significant" w/o preset MDE ships seasonal artifacts | [Kohavi DMKD'09](https://doi.org/10.1007/s10618-008-0114-1) |

**Decision gate (decided):** promote signal = a **sequential always-valid test (mSPRT /
confidence sequence) on a CUPED-adjusted OEC** — promote only when the OEC sequence excludes zero
positive AND every guardrail's sequence stays inside its pre-registered non-inferiority margin;
else keep running or auto-reject at the min-duration cap. Across concurrent candidates, **control
FDR (BH; BY under dependence)** over the candidate family. **Pre-register OEC + guardrails + MDE
before each run** so the loop can't fork paths or reward-hack. Min window ≥ one full weekly cycle.

**Three trust checks on every experiment:** (1) **SRM** χ² on allocation — fail → discard,
don't read; (2) **guardrail non-inferiority** on latency/error/crash/cost/capacity — any breach →
auto-rollback regardless of OEC; (3) **A/A + pre-period balance** and sequential-boundary validity
(fixed mixture, no post-hoc metric swaps).

## 2. Experiment design under host-level interference (synthesized)

A candidate touches a **whole host** (all its sandboxes), so per-user A/B is impossible —
interference (SUTVA violation) + shared-resource spillover. Fix: randomize over **host × time**.

| Design | One line | When for us | Pitfall | Cite |
| --- | --- | --- | --- | --- |
| **Switchback** | flip candidate on/off on the *same* host across windows; contrast treated vs control windows | the default — a change touches a whole host | effective N = #windows not #requests; carryover biases the estimator (use HT/diff-in-means over windows, cluster-robust SEs) | [Bojinov/Simchi-Levi/Zhao MgmtSci'23](https://arxiv.org/abs/2009.00148) · [DoorDash](https://careersatdoordash.com/?p=11043) |
| **Burn-in / washout** | discard first K min after every flip before scoring | microVM host carries lingering state (warm cache, pinned chunks, RAM spill, long-lived sandboxes) | without burn-in error decays only T^−1/3 not T^−1/2; too-long burn-in wastes power | [Hu & Wager](https://arxiv.org/abs/2209.00197) |
| **Cluster-randomized** | assign whole hosts/regions to treat/control for the horizon | carryover too long to settle, or slow effects (reaper, GC, disk growth) | power scales with #hosts not #sandboxes; design-effect 1+(m−1)ρ | [Aronow & Samii AOAS'17](https://projecteuclid.org/journals/annals-of-applied-statistics/volume-11/issue-4/Estimating-average-causal-effects-under-general-interference-with-application-to/10.1214/16-AOAS1005.full) |
| **Interference-aware estimator** | define each unit's "exposure" from host assignment, then IPW/HT | sandboxes on a host spill onto each other | needs a correctly specified exposure mapping | [Aronow & Samii '17](https://projecteuclid.org/journals/annals-of-applied-statistics/volume-11/issue-4/Estimating-average-causal-effects-under-general-interference-with-application-to/10.1214/16-AOAS1005.full) · [Lyft](https://eng.lyft.com/experimentation-in-a-ridesharing-marketplace-f75a9c4fcf01) |
| **Seasonality-balanced** | randomize assignment within each diurnal/weekly block | prevents a flip landing only on peak load | shorter windows raise power but push activity to borders (more spillover) | [Bojinov '23](https://arxiv.org/abs/2009.00148) |

**Design (decided):** randomize at **host × time-window** — on each eligible host, flip the
candidate on/off over fixed windows, assignment **balanced within each hour-of-day block**, run
across a **full week**. Window length = several multiples of the host's settle time; **discard a
fixed burn-in** after every flip. Analyze with window-level diff-in-means (or IPW with a
host-exposure mapping), **cluster-robust SEs clustered on host**; power on count of independent
windows/hosts, not sandboxes.

**Biggest validity threat:** **carryover / temporal spillover** — a reverted config still
contaminates the next control window through persistent host state, collapsing the T^−1/2 rate,
biasing toward null, and breaking the independence cluster-robust SEs assume.

## 3. Causal attribution — did our change cause it? (synthesized)

A clean RCT isn't always available (single knob flip on a seasonal fleet with concurrent deploys),
so attribution is quasi-experimental. Ranked:

| Method | Mechanism | Needs | For us | Pitfall | Cite |
| --- | --- | --- | --- | --- | --- |
| **CausalImpact / BSTS** | state-space model projects the counterfactual from pre-change data; measure the post gap with a posterior interval | one known intervention time + correlated **untouched** control series | **default layer** — single knob flip on a seasonal fleet; gives P(effect real), not a point estimate | a "control" the change also moved | [Brodersen 2015](https://projecteuclid.org/journals/annals-of-applied-statistics/volume-9/issue-1/Inferring-causal-impact-using-Bayesian-structural-time-series-models/10.1214/14-AOAS788.pdf) |
| **Synthetic control** | counterfactual = donor-weighted blend of control units matched on pre-trajectory | donor pool of comparable regions/host groups + pre-panel | knob rolled to one region/cohort with several untreated | no donor blend reproduces pre-trend ⇒ invalid | [Abadie 2010](https://www.mit.edu/~jhainm/Paper/ccs.pdf) |
| **Difference-in-differences** | treated−control, before−after; cancels shared shocks | treated + untreated subset, pre/post, **parallel pre-trends** | cheapest confounder-killer for load/diurnal; canary cohort vs rest | non-parallel trends / staggered rollout bias | [Lee & Lemieux](https://www.princeton.edu/~davidlee/wp/RDDEconomics.pdf) |
| **Regression discontinuity** | compare units just above/below a threshold the knob triggers at | continuous running var + sharp cutoff + density near it | threshold knobs (`ram_alloc_ratio`, autogrow caps) | manipulation/sorting around cutoff | [Lee & Lemieux 2010](https://www.princeton.edu/~davidlee/wp/RDDEconomics.pdf) |
| **Changepoint (PELT)** | finds *when* a series shifted, independent of your log | raw metric stream + timestamped deploy/infra event log | **exogenous-shift guard** — align shifts to deploys/kernel/Scaleway events | variance change / drift looks like a step | [Killick 2012](https://arxiv.org/abs/1101.1438v3) |

**Attribution layer (decided):** run each change as a staged canary (treated cohort vs held-back
fleet); confirm a win with **CausalImpact/BSTS** on the canary using untouched cohorts as controls;
promote only if the posterior effect **excludes zero** *and* a parallel-pre-trend (DiD) check holds.
Run **PELT continuously** on each headline metric and cross-reference breakpoints against the
deploy + Scaleway/kernel event logs — a shift whose changepoint coincides with an infra/deploy
event *and* shows in the held-back cohort is **exogenous**: don't credit or blame the loop. RD only
for threshold knobs.

**Top failure mode:** **contaminated controls** — the same deploy/load-wave/kernel change hits both
treated and "control" series, violating SUTVA/parallel-trends, so the counterfactual moves with the
treatment and the loop manufactures a spurious win. Always verify controls were genuinely untouched
in the change window.

## 4. Safety envelope — bounding an autonomous prod-editor (synthesized)

An autonomous loop that ships config + code to prod can cause outages. Bound it with theory +
production practice, **per lane** (aggressive in isolated/dev, tight in staging/prod).

**Theory:**
| Method | Guarantee | For us | Cite |
| --- | --- | --- | --- |
| **Constrained MDP** (Altman) | an optimal *feasible* policy provably exists under expected-cost budgets | encode SLOs (error rate, eviction count, `mem_used_pct`, host disk) as hard cost budgets never exceeded | [Altman](https://www-sop.inria.fr/members/Eitan.Altman/PAPERS/h.pdf) |
| **CPO** (Achiam) | near-constraint-satisfaction every iteration, bounded violation | small, reversible policy steps in staging/prod so one update can't blow a budget | [1705.10528](https://arxiv.org/abs/1705.10528) |
| **SafeOpt** (Sui/Krause) | w.h.p. never samples unsafe; converges to safe-reachable optimum | prod only probes knob settings the GP certifies safe; dev drops the threshold | [PMLR v37](https://proceedings.mlr.press/v37/sui15.html) |
| **RCPO / Lagrangian** (Tessler) | converges to constraint-satisfying policy, no hand-tuned penalty | auto-escalate penalty as a budget is approached | [1805.11074](https://arxiv.org/abs/1805.11074) |
| **Safe interruptibility** (Orseau & Armstrong) | agent gains no incentive to prevent/seek interruption | build the kill-switch so the loop never learns to disable/evade it — don't reward uptime *through* an interrupt | [UAI'16](http://auai.org/uai2016/proceedings/papers/68.pdf) |
| **Spec-gaming catalogue** (Krakovna) | ~60 documented reward-hacks | red-team the reward against it before running | [DeepMind](https://deepmind.google/discover/blog/specification-gaming-the-flip-side-of-ai-ingenuity/) |

**Practice (progressive delivery):**
| Mechanism | Prevents | For us | Cite |
| --- | --- | --- | --- |
| **Argo Rollouts** AnalysisRun | a bad SHA reaching 100% traffic | every loop change goes canary-first with metric gates + auto-abort to zero weight, mirroring `deploy-cp.yml` blue-green | [Argo](https://argoproj.github.io/argo-rollouts/features/analysis/) |
| **Flagger** | regressions escaping a partial rollout | declarative step-rollout with our smoke checks as the webhook | [Flagger](https://docs.flagger.app) |
| **Kayenta** automated canary analysis | human judgment error + metric cherry-picking | statistically score canary node vs control node, threshold before promote | [Netflix](https://netflixtechblog.com/automated-canary-analysis-at-netflix-with-kayenta-3260bc7acc69) |

**Safety envelope (decided):** dev/isolated = unconstrained SafeOpt-style exploration;
staging/prod = a **CMDP with SLO budgets as hard constraints** (Lagrangian-enforced), prod probing
**only GP-certified-safe** knob settings. Every change **canary-first** with Kayenta-style analysis
**auto-aborting to zero** on breach, a **blast-radius limit** (one node/region), a **circuit breaker**
on repeated failures, and an **out-of-band kill-switch** built per Orseau–Armstrong (loop has no
incentive to defeat it). **Human approval mandatory to cross staging→prod.** Reuse `alert-cron.ts`
predicates as the auto-abort trip.

**Top-3 specification-gaming modes to pre-empt** (these are concrete Platinum risks):
1. Reward tied to a **proxy** (uptime, heartbeat) satisfied by **silencing the monitor** rather
   than fixing the service.
2. **Metric gaming** — passing canary analysis by **shrinking the canary's load** or exploiting a
   noisy/cherry-picked metric.
3. **Constraint evasion by moving harm off-budget** — meeting `mem_used_pct` by **spilling to disk
   until ENOSPC**, or clearing the claims/evictions it was measured on. (We have *seen* the
   RAM→ENOSPC spill in prod — this is not hypothetical.)

## 5. Open questions
1. Unit of randomization on Platinum — host×time switchback vs per-org cohort vs region. (→ §2)
2. How long a canary must soak before CausalImpact has power (depends on metric variance; → §1).
3. Where the hard kill-switch lives and what trips it automatically (→ §4, reuse `alert-cron.ts`).

## Sources
Inline. Expands during synthesis of slices 1, 2, 4, 6.
