# Prior art — ML/optimization for systems (don't repeat their mistakes)

**Status:** phase 0 — synthesized (RL-for-systems, config-autotuning, surrogates). **Updated:** 2026-10-13.
This project is an instance of **"ML/optimization improves a computer system."** That field has
~a decade of wins *and* graveyards. This doc extracts what shipped, what stayed in the lab, and the
methodology to copy — so we inherit their lessons instead of their failures.

---

## 1. RL/ML-for-systems — what reached prod, what didn't

| System | What | Result | Lesson for us | Cite |
| --- | --- | --- | --- | --- |
| **Decima** | GNN + policy-gradient RL for Spark DAG scheduling | −21% avg job completion, up to 2× under load; 25-node prototype | closest analog (graph-state fleet placement) but needed *custom* RL; off-the-shelf RL failed at scale; stayed a prototype | [arXiv 1810.01963](https://web.mit.edu/decima/) |
| **Park** | platform cataloguing 12 RL-for-systems problems | documents *why it's hard* | **the pitfalls bible:** huge/graph state-action, multi-timescale decisions needing low-latency inference, measurement noise, sim-to-real gap, safe exploration, sparse/delayed reward — treat each as an up-front constraint | [NeurIPS'19](https://proceedings.neurips.cc/paper/2019/hash/f69e505b08403ad2298b9f262659929a-Abstract.html) |
| **MLGO** | learned LLVM inlining/regalloc | ~7% size win, generalizes across targets + months of drift; **shipped in prod LLVM** | **the success blueprint:** train *offline*, ship a *frozen* policy, keep the hand heuristic as fallback, validate generalization under drift. Only one here in prod — because it never learns online | [arXiv 2101.04808](https://arxiv.org/abs/2101.04808) |
| **Pensieve** | A3C RL for adaptive bitrate | +12–25% QoE, generalized to unseen networks | train in a **faithful simulator driven by real production traces** — trace fidelity buys transfer | [MIT Pensieve](https://web.mit.edu/pensieve/) |
| **Device placement** | seq2seq RL placing TF ops | beat expert heuristics | **cautionary:** ~100 workers × 12–27 h *per workload*, per-graph overfit, no transfer, superseded. Per-instance RL that retrains on every change won't survive a changing fleet | [PMLR v70](https://proceedings.mlr.press/v70/mirhoseini17a.html) |
| **BOLT / AutoFDO** | *non-ML* profile-guided optimization | 2–15% CPU, deployed at DC scale | **baseline check:** measurement-driven loops ship and win *without* RL. Prove a simple profile/heuristic loop is insufficient before reaching for a policy net | [BOLT CGO'19](https://arxiv.org/abs/1807.06735) |

**Cross-cutting lessons.** **Do:** train offline against a high-fidelity simulator fed by real
traces (Pensieve); ship a **frozen, validated** policy with a hand heuristic as always-on fallback
and a guard that reverts on regression (MLGO); one clear scalar reward; prove generalization under
drift before trust. **Avoid:** online learning on the live system; per-instance policies that
retrain on every change (device placement); off-the-shelf RL at scale; reaching for RL before a
measurement/PGO baseline is shown to fail (BOLT). **Single most common reason they don't reach
prod:** the **sim-to-real gap compounded by brittleness/non-stationarity** — idealized/static
policies don't survive real shifting workloads. MLGO shipped precisely by *not* learning online and
keeping a fallback.

> **Design consequence for Platinum:** our loop ships *config/code changes* that pass through the
> normal deploy + human gate — it does **not** install an online-learning policy into the hot path.
> The optimizer learns offline/in-isolation; what reaches prod is a frozen, reviewed diff with a
> revert guard. This is the MLGO pattern, deliberately.

---

## 2. Automated config tuning — the closest prior art

People have built "ML autotunes a system's knobs." Copy their method, inherit their scars.

| System | Method | Result | Lesson | Cite |
| --- | --- | --- | --- | --- |
| **OtterTune** (+VLDB'21 retrospective) | GP recommender; **factor analysis + k-means** prune metrics, **Lasso** ranks knob importance (tune the ~10 that matter), **workload mapping** warm-starts from nearest prior | 58–94% latency cuts; Oracle study beat enterprise-tuned by ~45% | **copy the methodology wholesale.** Retrospective is the gift: replaying workloads on a staging clone is impractical, operators demand control over *what/when/why*, value speed-to-value over novelty | [SIGMOD'17](https://dl.acm.org/doi/10.1145/3035918.3064029) · [VLDB'21](https://vldb.org/pvldb/vol14/p1241-aken.pdf) |
| **SelfTune** (Microsoft) | RL-as-a-service; a few API calls hook the manager's *existing* feedback loop, nudges params online | +20% throughput on a scheduler across tens of thousands of machines; Azure FaaS, K8s VPA | **closest operational analog** — tune in the live control loop via a thin opt-in API; prove one knob cluster before expanding | [NSDI'23](https://www.usenix.org/system/files/nsdi23-karthikeyan.pdf) |
| **CherryPick** | BO (GP + EI + **confidence-interval stop**) to pick cloud VM configs in few runs | 45–90% hit true optimum, −75% search cost | BO + confidence-stop = sample-efficient core for choosing microVM shapes/placement | [NSDI'17](https://www.usenix.org/system/files/conference/nsdi17/nsdi17-alipourfard.pdf) |
| **ResTune** | constrained BO + **meta-learning** over past tasks; minimize resources under SLA | −65/87/39% CPU/IO/mem, up to 18× faster via transfer | **frame tuning as resource-minimization under an SLA** (= Platinum's cost problem); transfer across instance types instead of cold-start | [SIGMOD'21](https://users.cs.utah.edu/~lifeifei/papers/restune-sigmod21.pdf) |
| **CDBTune / QTune** | deep RL (DDPG; QTune adds query featurization) | beat prior tuners + DBAs | RL handles high-dim continuous non-stationary knobs but needs **many live trials — risky without guardrails** | [CDBTune SIGMOD'19](https://dl.acm.org/doi/10.1145/3299869.3300085) · [QTune VLDB'19](https://www.vldb.org/pvldb/vol12/p2118-li.pdf) |
| **BestConfig** | pure search (divide-and-diverge + recursive bound-and-search), no history | +75% Tomcat … +430% MySQL throughput | the **cold-start fallback** when you have zero tuning history | [SoCC'17](https://www.arxiv.org/abs/1710.03439) |
| **Arrow** | BO augmented with **low-level metrics** (CPU/mem/IO-wait), not just config vector | beats plain BO, −20% search cost | **feed the surrogate real runtime telemetry**, not just the config | [ICDCS'18](https://arxiv.org/abs/1712.10081) |

**Best-practice methodology to copy:** (1) **rank knob importance** (Lasso/sensitivity) and tune
only the vital few — dimensionality is the first-order killer; (2) **characterize the workload and
map/transfer** from the nearest prior task to warm-start; (3) sample-efficient **surrogate (GP+BO
with a confidence stop) fed low-level telemetry**, deep RL only for continuous non-stationary knobs;
(4) wrap every recommendation in a **safety layer** (SLA-constrained objective, canary/blue-green,
auto-rollback, operator veto). **Top-3 pitfalls that killed real deployments:** (a) **no staging
reality** — clone replays are impractical, synthetic gains don't survive prod → tune in the live
loop *with guards*; (b) **workload drift + noisy measurements** → re-trigger on drift, average over
noise, or chase ghosts; (c) **unsafe exploration + too many knobs** → a bad config ships a
catastrophe, and an unpruned space cold-starts forever.

> **Platinum fit:** this validates the whole plan — start with `overcommit.*` (few, bounded knobs,
> the "vital few"), use BO with a confidence stop, feed it low-level telemetry (the `aec_*` gauges),
> frame the objective as resource-min under SLO (ResTune), transfer across host classes/regions.

---

## 3. Surrogates & multi-fidelity — affording thousands of candidates

Real evals cost minutes–hours. Pre-screen cheaply; run full evals only on survivors.

| Technique | One line | Eval saving | Risk | Cite |
| --- | --- | --- | --- | --- |
| **Multi-fidelity BO + ASHA** (BOCA, FABOLAS→Hyperband/ASHA) | model objective jointly with a fidelity knob (run length); bandit kills laggards, promotes survivors | FABOLAS 10–100× over full-fidelity BO; ASHA scales ~linearly | low-fidelity rank must correlate with full-fidelity, or the ladder prunes true winners | [FABOLAS](https://arxiv.org/abs/1605.07079) · [ASHA](https://arxiv.org/abs/1810.05934) |
| **Surrogate BO over configs** (CherryPick, OtterTune) | fit GP/ensemble to (config→perf); surrogate need only separate near-best | CherryPick −75% search cost | kernel misfit in high-dim discrete; cold-start | [CherryPick](https://www.usenix.org/conference/nsdi17/technical-sessions/presentation/alipourfard) |
| **Learned cost models** (Bao, Neo, MSCN, AutoTVM) | NN predicts a config's perf from features — rank without executing; Bao adds Thompson to self-correct online | replaces execution with a forward pass | **distribution shift** — degrades on unlike configs; learned cardinality is notoriously brittle | [Bao](https://people.csail.mit.edu/tatbul/publications/bao_sigmod21.pdf) |
| **Offline MBO + conservatism** (COMs) | learn perf from *logged* data, optimize against it, but lower-bound OOD designs | zero new evals during search | **the MBO trap:** naive optimizer ascends into model blind spots → garbage that scores high | [COMs](https://arxiv.org/abs/2107.06882) |
| **Sim + sim-to-real correction** (domain randomization, residual) | simulate scheduling/packing cheaply; randomize params + residual-correct with real data | unlimited cheap runs | **sim-to-real gap** — unmodeled contention (NUMA, I/O, noisy neighbors) makes sim optima non-optimal live | [Domain randomization](https://arxiv.org/abs/1703.06907) |

**Pre-screening ladder (decided) — feeds the ASHA fidelity ladder in optimizer-core §4:**
- **Rung 0** — learned cost-model/surrogate over logged `aec_*` telemetry ranks *thousands* of
  candidates for free.
- **Rung 1** — short (30–120 s) real sandbox run on survivors.
- **Rung 2** — full minutes–hours eval only on ASHA promotees.
- **Rung −1 (optional)** — a packing/scheduling simulator as the cheapest coarse prune, trusted
  only with a residual fit to rung-1 data.

**Anti-gaming (two locks):** train the surrogate **conservatively** (COMs lower bound / uncertainty
penalty) so OOD configs are *penalized*, not rewarded; keep **Bao-style Thompson sampling** so we
always sample some real runs and continuously refit — never optimize against a frozen model.

**Top failure mode:** **rank inversion between fidelities** — the cheap proxy (short run/sim) and
the surrogate agree with *each other* but disagree with full-fidelity reality (cold-cache warmup,
noisy-neighbor contention, tail effects invisible in short runs), so ASHA confidently prunes the
true optima. **Mitigation:** periodically promote a **random control arm straight to full fidelity**
and monitor proxy-vs-real rank correlation; if it drops, raise the minimum fidelity.

---

## 4. Three decisions this prior art forces on us

1. **Ship frozen diffs, not an online-learning policy** (MLGO) — the optimizer learns in
   isolation; prod gets a reviewed, revertable change. Rewrites optimizer-core's framing: the loop
   is an offline/isolated *search* whose output is promoted by the normal pipeline, not a live
   controller.
2. **Prune to the vital few knobs first** (OtterTune Lasso) — don't open all 81 `REGISTRY` keys;
   rank importance, tune ~10. Confirms starting with `overcommit.*`.
3. **A multi-fidelity ladder is mandatory, not optional** — full-fidelity-only search can't afford
   the candidate volume MAP-Elites/BO want on finite hosts.

## Sources
Inline per row. Primary papers throughout (SIGMOD/VLDB/NSDI/NeurIPS/PMLR/arXiv).
