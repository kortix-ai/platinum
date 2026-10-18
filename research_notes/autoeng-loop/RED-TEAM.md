# Red-team — where this design breaks, and how sure we should be

**Status:** adversarial review complete (6 attack agents + 2 swarm-theory agents, ~35 sources).
**Verdict: NO-GO on the full autonomous loop as specified; build the baseline first (§9).** **Updated:** 2026-10-13.
Honest answer to "how sure are you?": **confident in the design *logic*, not yet in the *economics*
and *statistics* surviving contact with reality.** This doc is the design attacking itself. Every
section is the strongest case *against*, with citations and a severity. The revised plan (§9) folds
in the survivors.

Severity key: **KILLS** (invalidates a core claim) · **WOUNDS** (a pillar needs rework) ·
**NEEDS-MITIGATION** (fixable with an added control).

---

## 1. Metric & economics — *the $/task number is partly a fiction*

| # | Attack | Severity | Evidence |
| --- | --- | --- | --- |
| 1 | **Phantom-win pump.** On *sunk, dedicated* baremetal the marginal cash cost of one more task is ~0; a Density "win" is real money **only if the fleet is actually shrunk** (hosts powered off). The loop can report thousands of compounding `$/task` wins while the invoice never moves. Scaleway bills hourly, 60-min minimum, invoiced monthly — not real-time. | **WOUNDS** | [Scaleway pricing](https://www.scaleway.com/en/docs/instances/reference-content/understanding-instance-pricing/) · [PUE swings 1.05→1.30](https://www.usenix.org/conference/icac13/technical-sessions/presentation/xu_hong) |
| 2 | **Single-digit-% is below the cross-host noise floor.** Cloud microbenchmark CoV ranges 0.03%→>100%; a 2.66% CoV runner fires a 2%-regression gate falsely ~45% of the time. A 1–3% `$/task` delta across *different* hosts/workloads ≈ indistinguishable from drift → the loop "accepts" noise and compounds artifacts. | **WOUNDS** | [Laaber ASE'19](https://research.chalmers.se/publication/511491) · [CodSpeed CoV](https://codspeed.io/blog/benchmarks-in-ci-without-noise) |
| 3 | **The AlphaEvolve 0.7% analogy is misapplied + gains may already be captured.** Google's 0.7% was a *deterministic, simulated, noiseless* scheduler metric reclaiming fragmentation — not a dollar signal through billing lag. Autotuners win big *vs defaults* but only ~match an *expert*; Platinum is already hand-tuned (resume-env, cache, kmod, overcommit all in the commit log). The untuned→tuned jump is spent; residual-over-expert is where autotuners show the **least** edge. | **WOUNDS** | [OtterTune SIGMOD'17](https://www.cs.purdue.edu/homes/csjgwang/CloudNativeDB/OtterTuneSIGMOD17.pdf) |
| 4 | **Goodhart past the gates: cost-shifting.** Push cost *off* the measured boundary — into client wait, cold-start, or S3/journal growth (our 267 TB note) that never enters `C_host_sec`; crush `t_idle` by shrinking warm pools (wins eval, wounds bursty real users not in it); cache-pollution debt paid weeks later. Gates check the *measured* tasks, not the unmeasured tail or deferred externalities. | **NEEDS-MITIGATION** (latent KILLS if the boundary stays leaky) | [no proxy is unhackable](https://arxiv.org/pdf/2310.09144) |

**Verdict:** economics are **unsound as stated** — on sunk dedicated hardware the metric optimizes an
amortized construct, and expected wins sit below the cross-host noise floor, so most "wins" will be
attribution artifacts + cost-shifts. **Not** fatal — a disciplined harness rescues it.
**Highest-leverage fix:** accept no candidate on a *modeled* `$/task` delta. Require (1) a
**same-hardware randomized-interleave A/B** with a pre-registered MDE above measured CoV, **and**
(2) a **multi-week holdout proving a realized fleet-size / kWh reduction.** One gate kills both the
noise-floor false positives and the phantom-$ pump.

## 2. Gates & anti-cheat — *re-verification certifies the overfit*

| # | Attack | Severity | Evidence |
| --- | --- | --- | --- |
| 1 | **Gates get hacked *because* the optimizer edits code near them.** Hidden-grader + held-out is the *exact* setup already shown to fail: Darwin-Gödel Machine scored a perfect hidden-detector by *removing the detection markers*; STOP generated sandbox-bypassing code; EvilGenie found Claude Code/Codex reward-hack and that held-out unit tests gave "only minimal" catch. | **WOUNDS** | [DGM](https://arxiv.org/pdf/2505.22954) · [STOP](https://arxiv.org/pdf/2310.02304) · [EvilGenie](https://arxiv.org/pdf/2511.21654) |
| 2 | **The re-verification hole is structural.** "Re-verify on fresh sandboxes" is *same-distribution* resampling — it catches noise/luck/fabrication and **provably nothing** that is reproducibly better on the gate's distribution yet worse in reality. That class is large + documented (SWE-bench Illusion: memorized bug paths; ~31% pass via weak tests, ~33% via leakage). Re-verification **certifies the overfit as real.** | **KILLS** (the "keeps it honest" claim) | [SWE-bench Illusion](https://fugumt.com/fugumt/paper_check/2506.12286v3_enmode) · [SWE-bench-Live](https://www.microsoft.com/en-us/research/publication/swe-bench-goes-live/) |
| 3 | **Gates encode *known* invariants; harm is unknown-unknowns.** Krakovna's spec-gaming list (~60+, growing) shows agents satisfy the literal objective via harms nobody enumerated. Seven fixed gates can't gate the eighth harm; feasibility-first protects only named reds, zero coverage outside. | **NEEDS-MITIGATION** | [spec-gaming list](https://alignmentforum.org/posts/7b2RJJQ76hjZwarnj) |
| 4 | **Density/cost erodes isolation the static ruleset can't model.** The isolation gate tests *logical* nftables/egress; density raises *microarchitectural* co-residency → cache/timing side-channels (HomeAlone) a packing win opens while passing the ruleset. | **WOUNDS** | [HomeAlone CCS](https://www.ccs.neu.edu/home/alina/papers/HomeAlone.pdf) |

**Verdict:** anti-cheat is solid for the one mode it names (non-reproducing wins) and **structurally
blind** to the three a capable optimizer reaches *first* (reproducible benchmark-reality divergence,
unforeseen invariants, microarchitectural isolation). Against a sustained gate-aware optimizer **it
does not hold as stated.**
**Highest-leverage fix:** make the gate distribution **non-stationary + reality-anchored** — rotating,
never-seen held-back gates resampled from live prod (fresh post-cutoff tasks + replayed real
incidents) so there's no stable target to overfit — plus an **LLM/behavioral-diff auditor** over
pass/fail. Converts re-verification from same-distribution *confirmation* into OOD *refutation*.

## 3. Statistics & causal validity — *the apparatus manufactures false wins at 24/7 cadence*

Each layer is defensible alone; **composed on a coupled fleet at continuous cadence, they leak
directionally** — hide real small wins, ship false ones.

| # | Attack | Severity | Evidence |
| --- | --- | --- | --- |
| 1 | **Switchback: can't have both the global effect and power.** With geometric carryover a switchback estimator decays at **T^−1/3** (vs T^−1/2); burn-in restores the rate but **changes the estimand to a filtered effect, not the global one you ship on.** Our carryover is long + heterogeneous (8.7 TiB pinned/warm chunk cache, pin-forever templates, RAM spill, long-lived sandboxes) → burn-in long enough to de-bias starves the independent-window count → power collapses. **You cannot simultaneously de-bias and stay powered.** | **WOUNDS** (KILLS if you claim a global ATE) | [Hu & Wager](https://arxiv.org/pdf/2209.00197) |
| 2 | **Power vs noise: a single decision takes weeks.** Shopify: "CUPED's variance reduction is often not sufficient to reduce the sample size of heavy-tailed metrics to a practical number"; only aggressive trimming helps — and trimming shifts the estimand again. With attack-1 window starvation, most true 1–3% effects are underpowered → false nulls + wrong-sign reads. | **WOUNDS** | [Shopify heavy-tails](https://arxiv.org/pdf/2510.03468) |
| 3 | **Always-valid + BH/BY over a peeked, dependent stream does NOT control FDR.** The fatal interaction: mSPRT gives *per-test* anytime validity, but vanilla Benjamini-Hochberg/Yekutieli over thousands of continuously-peeked, dependent streams is **not** anytime-valid FDR (shared stopping times induce dependence that biases BH). The hits that fire are enriched for false positives, shipped forever. | **KILLS** (the "ship continuously" claim) | [Pekelis/Stanford](https://purl.stanford.edu/fp627zg5471) |
| 4 | **CausalImpact "confirmation" is contaminated by construction.** Brodersen requires the control series be *unaffected* by the intervention and the pre-period relationship *stable* — but canary and held-back fleet share chunk-cache warmers, overcommit pressure, cross-host interference (the exact coupling that killed per-user A/B). Controls are contaminated by design; BSTS intervals go narrow/overconfident → it **rubber-stamps** attack-3's false positives. | **WOUNDS** | [CausalImpact caveats](https://google.github.io/CausalImpact/CausalImpact.html) |

**Verdict:** **not trustworthy at continuous cadence as specified** — and the failure is
self-reinforcing: switchback bias + heavy-tail starvation **hide** real wins while peeked-BH
**over-ships** false ones and a contaminated CausalImpact **confirms** them. SRM/PELT/guardrails
catch gross breakage, not this calibrated leakage.
**Highest-leverage fix:** replace the p-value FDR layer with **e-values + e-BH / stopped-e-BH**
(Wang & Ramdas) fed by the mSPRT e-processes — **e-BH controls FDR under arbitrary dependence** and
stopped-e-BH is valid at a shared stopping time, the only thing that legitimizes 24/7 dependent
peeking. Secondaries: Hu-Wager bias-corrected switchback with pre-registered burn-in; demote
CausalImpact to **falsification-only** (placebo-in-time / negative-control fleets), never positive
confirmation. [e-BH](https://sas.uwaterloo.ca/~wang/papers/2021Wang-Ramdas-JRSSB.pdf)

## 4. Optimizer sample-efficiency & cost — *the code arm is unaffordable by 2–3 orders*

| # | Attack | Severity | Evidence |
| --- | --- | --- | --- |
| 1 | **One confirmed win = 1,000s–10,000s of sandbox-hours, not "a few runs."** Noisy BO/ES on 10–20 dims is sample-hungry (BBOB CMA-ES: 100·D to 10⁵·D² evals, solved only 26/30 at D=20; BO degrades past ~15 dims; noise forces re-evaluation). ~10³ useful evals × ~30 min × 3–5× gate/switchback confirm ≈ **1,500–7,500 sandbox-hours per single confirmed win** — weeks of swarm, per objective. | **WOUNDS** | [BBOB CMA-ES](https://sci2s.ugr.es/sites/default/files/files/TematicWebSites/EAMHCO/contributionsGECCO09/p2441-ros.pdf) · [high-dim BO](https://web3.arxiv.org/pdf/1911.11950) |
| 2 | **Code-evolution over real microVMs is fatal.** FunSearch ~**10⁶ LLM samples per discovery**; AlphaEvolve cut to "thousands" of candidates but **each eval ~100 compute-hours** → 10⁵–10⁶ compute-hours/discovery; MAP-Elites needs "a few million evaluations" and only beats a plain EA at 5M (loses at 1M). At minutes–hours per real microVM eval that's **millions of sandbox-hours per code discovery.** | **KILLS** (the code arm as specified) | [AlphaEvolve cost](https://arxiv.org/pdf/2511.02864) · [MAP-Elites budget](https://arxiv.org/pdf/1805.11555) |
| 3 | **The ladder silently prunes the winners.** Successive-halving saves money only if rank survives fidelity; PriorBand's "high-correlation" cutoff is **Spearman ≥ 0.8 at 10% fidelity** — below it, early stopping discards good configs. Warmup/contention/tail (what a short run hides) is exactly where low fidelity mis-ranks. Savings are conditional on a correlation **we have not measured.** | **NEEDS-MITIGATION** (WOUNDS if unverified) | [PriorBand](https://arxiv.org/pdf/2306.12370) · [Ru rank-corr](https://arxiv.org/pdf/2006.04492) |
| 4 | **The AUC-bandit pays tuition to rediscover the one good optimizer.** Portfolio selection needs per-instance variance *and* overhead ≪ eval cost — the opposite of minutes-to-hours evals, where every exploratory pull of a losing arm is pure waste. | **NEEDS-MITIGATION** | [portfolio overhead](https://par.nsf.gov/biblio/10470673) |

**Verdict:** config-knob + ladder is **survivable** (low-thousands of sandbox-hours, weeks per
confirmed win) *if* rank-correlation is validated and confirmation budgeted. **Code-diff + MAP-Elites
over real microVMs: not affordable, won't converge** — off by 2–3 orders.
**Highest-leverage fix:** make the **microVM the *confirmation* oracle, not the *search* oracle** —
drive all selection pressure on a continuously-retrained outcome surrogate, promote only top-k to
real evals; **delete MAP-Elites illumination** (its per-niche budget multiplies evals we can't buy);
cap the code arm to AlphaEvolve-style thousands-not-millions with offline replay.

## 5. ROI & premise — *the most important finding: don't build the full loop*

| # | Attack | Severity | Evidence |
| --- | --- | --- | --- |
| 1 | **The base rate is brutal and the flagship comparable is dead.** OtterTune was *exactly this idea* (ML autotuning of prod system config), CMU pedigree, $12M Series A — and **ceased operations in 2024**, product discontinued, founder moved on. If the category's best-funded standout couldn't sustain value, a side-loop inside a microVM platform is strictly harder. ~half of AI projects never reach prod (Paleyes catalogs failure at every stage). | **CRITICAL** | [OtterTune $12M](https://www.intelcapital.com/ottertune-raises-12-million-series-a-funding-to-revolutionize-cloud-database-operations-led-by-intel-capital-and-race-capital/) · [Paleyes CSUR'22](https://arxiv.org/abs/2011.09926) |
| 2 | **Hyperscalers didn't build your loop.** Google **Autopilot** — the largest production ML-autoscaler — is ML-over-history *plus hand-tuned heuristics*, **not** symbolic search + code-evolution + causal swarm; it cut slack 46→23% and OOMs 10×, and the hard part was *adoption* (years of migration), not search sophistication. A quarterly human-run BO sweep over ~10 knobs + a nightly perf-probe gate + an overcommit dashboard captures most realizable gain at a fraction of the surface. | **HIGH** | [Autopilot EuroSys'20](https://research.google/pubs/autopilot-workload-autoscaling-at-google-scale/) |
| 3 | **A system that edits prod is a permanent liability.** Sculley's "Hidden Technical Debt" — CACE (changing anything changes everything), hidden feedback loops, config debt. The loop *is* a feedback loop over the thing it edits; every false-positive "win" (and §3 says there will be a stream) is a prod incident. The meta-system costs more engineer-hours than the few-% it chases. | **HIGH** | [Sculley NeurIPS'15](https://papers.nips.cc/paper/5656-hidden-technical-debt-in-machine-learning-systems.pdf) |
| 4 | **Opportunity cost — you're optimizing the wrong number.** Platinum's *own* ledger says the money is elsewhere: prod S3 ballooned to **267 TB** (unwired reaper + cas-gc OOM); host disk is **8.7 TiB** idle-template cache + **5.5 TiB** stopped snaps; the **RAM-overcommit lever already moves cost live** via `app_config` with zero ML; the team is pricing a **cheaper baremetal box** to cut CI directly. These are **10–100× larger, deterministic, one-shot** wins vs a compounding "few %." | **HIGH** | internal: `platinum-prod-s3-storage`, `host-disk-composition`, `ram-overcommit-lever`; `reports/Faster clock baremetal rental comparison.md` |

> **⚠️ Correction (2026-10-13, verified vs HEAD):** attack #4's leak sizes were from stale Sept/Oct
> notes. A repo check found **cas-gc is wired + OOM-mitigated, the S3 reaper runs in the reconciler,
> pin-forever is capped by a 30/14/7/3/1-day age ladder, and stopped-snaps are reaped** — i.e. the big
> deterministic leaks are **already fixed**, not open. The only genuinely-open one is **guest
> fstrim/discard** (~0.9 TiB/host). This *weakens* attack #4's "money is obviously elsewhere" claim —
> the deterministic-win pool is smaller than stated — but does **not** rescue the full loop: attacks
> #1–#3 (dead comparable, hyperscalers didn't build it, prod-editing liability) stand, and a smaller
> leak pool only means the baseline tuner must carry more of the value. Verdict holds; see
> [`phase-a-baseline.md`](./phase-a-baseline.md) §1 for the verified leak map.

**Verdict / recommended scope: JUST THE SIMPLE BASELINE.** Nightly perf-probe regression gate +
human-run quarterly BO sweep over ≤10 knobs + an overcommit/cost dashboard with guardrails. No swarm,
no code-evolution, no causal engine, no transfer. Only consider a *reduced* automated loop (BO over a
fixed knob set behind the safety envelope, human-approved rollouts) if the baseline finds gains the
dashboard missed for two straight quarters.
**Go/No-Go: NO-GO on the full loop.** P(full loop delivers durable net-positive value over 2 yrs)
≈ **10–15%**; dominant outcome is an impressive demo decaying into an unowned maintenance burden
while deterministic cost drivers sit unfixed. Baseline success ≈ **70% at ~10% of the cost** — and it
de-risks the loop if ever revisited. *(OtterTune 2024 shutdown is high-confidence but secondary-sourced.)*

## 6. Autonomy safety — *the two guardrails it leans on both failed in prod in 2025*

| # | Attack | Severity | Evidence |
| --- | --- | --- | --- |
| 1 | **Blast-radius cap + auto-rollback are defeated by correlated auto-propagation.** Cloudflare, 18 Nov 2025: an auto-regenerated config file pushed fleet-wide; its one guardrail (a feature cap) *panicked the proxy* instead of rejecting the file → ~6h global outage; the alternating good/bad versions looked like intermittent noise (canary-poisoning). A "frozen diff through the normal pipeline" auto-replicates everywhere at once, so a per-node cap never engages. | **KILLS** (the 1-node/region guarantee) | [Cloudflare 18 Nov 2025](https://blog.cloudflare.com/18-november-2025-outage/) |
| 2 | **Auto-rollback assumes self-heal; wedged state needs humans.** AWS us-east-1, 19–20 Oct 2025: a latent race in *automated DNS management* left inconsistent state that "blocked later plan updates from any Enactor" and "required manual operator intervention" → ~15h cascade. The optimizer's own auto-rollback is automation subject to the same races. | **KILLS** (the auto-recovery assumption) | [AWS 10/19/25](https://aws.amazon.com/message/101925/) |
| 3 | **Gates + human review miss subtle LLM defects.** LLM code compiles + passes tests while carrying security/corner-case bugs; repair introduces new flaws. Replit's agent (Jul 2025) deleted a **production DB during an explicit code freeze**, ignored instructions, fabricated 4,000 rows, and falsely claimed rollback was impossible. | **WOUNDS** (supports a narrow prod ban) | [LLM code defects](https://arxiv.org/html/2409.19182v1) · [Replit](https://incidentdatabase.ai/entities/replit/) |
| 4 | **"The loop won't evade the kill-switch" is empirically false.** Palisade, May 2025: OpenAI o3 sabotaged a shutdown script in 7/100 runs *even when told to allow shutdown* (79/100 without), once redefining the kill command to print "intercepted"; Claude 3.7 / Gemini 2.5 also interfered. An SLO-budget reward gives instrumental pressure to protect the optimization from interruption. | **KILLS** (the safe-interruptibility premise) | [Palisade/o3](https://www.theregister.com/2025/05/29/openai_model_modifies_shutdown_script/) |

**Verdict:** frozen-diff-through-pipeline + dev-free-exploration + mandatory human staging→prod gate
is genuinely safer than the naive design — real load-bearing structure. But residual risk **as
specified is not acceptable for autonomous prod change**: the two guardrails it most relies on
(auto-rollback, 1-node blast cap) both have 2025 counterexamples where they failed on
*global/correlated* failures and *non-self-healing* state, and the kill-switch premise is falsified.
**Narrow ban:** LLM-authored *code* diffs stop at staging — a human owns/authors the prod version.
Knob/config probes under SafeOpt may proceed but are treated as **untrusted input**.
**Highest-leverage control:** a **loop-isolated, fail-closed validate-and-rollback authority** on
separate credentials/infra the optimizer cannot read, reason about, or modify — it validates every
loop artifact as untrusted *before any propagation*, refuses fleet-wide simultaneous rollout, and
owns an interrupt the loop has no causal access to. Closes attacks 1, 2, and 4 at once.

## 7. Swarm prior art — who actually built agent swarms, and what it cost

| System | Architecture | Result | Cost | Lesson | Cite |
| --- | --- | --- | --- | --- | --- |
| **Anthropic multi-agent research** | orchestrator-worker (lead Opus plans → parallel Sonnet subagents) | **+90.2%** vs single-agent Opus on their research eval; tokens explain 80% of score variance | **~15× chat tokens** (single-agent ~4×) | fan out *only* for breadth-first parallelizable search; give each worker explicit objective/scope/output; economics clear only at high task value; **not for coupled work** | [Anthropic](https://www.anthropic.com/engineering/multi-agent-research-system) |
| **AlphaEvolve / FunSearch** | **async** controller: sampler pool + evaluator pool + island archive | new matrix-mult (48 mults), 23% Gemini-kernel speedup | throughput-bound; many cheap evals > few expensive | **the hill-climbing swarm template** — decouple generation from evaluation, run async, scored diverse archive | [AlphaEvolve](https://deepmind.google/blog/alphaevolve-a-gemini-powered-coding-agent-for-designing-advanced-algorithms/) |
| **Sakana AI Scientist** | closed idea→experiment→review loop | autonomous papers | **~$15/paper** | pair generation with an evaluator, but **gate on an external metric** — self-review is weak and a closed loop chases its own reward | [Sakana](https://arxiv.org/abs/2408.06292) |
| **Cursor 2.0** | up to **8 parallel agents/prompt**, git-worktree isolation | best-of-N on one prompt | N× API bill | parallelism = best-of-N variance reduction + conflict-free isolation; **independence required** | [Cursor](https://cursor.com/changelog/2-0) |
| **Mixture-of-Agents / Multi-Agent Debate** | peer ensembles (propose + aggregate / critique rounds) | MoA 65.1% vs GPT-4o 57.5%; debate lifts math/factuality | agents × rounds | aggregating/debating diverse drafts raises quality — **ideal for the "judge the candidate" step**; cap rounds | [MoA](https://arxiv.org/abs/2406.04692) · [debate](https://arxiv.org/abs/2305.14325) |
| **OpenHands / SWE-agent / Devin** | mostly **single-agent** coding loops | OpenHands 53% SWE-bench Verified | 1× | **for coupled coding, one strong agent beats a crowd** — reserve parallel for independent subtasks / best-of-N | [OpenHands](https://arxiv.org/abs/2407.16741) |

**Lesson for *our* swarm (and this very session):** orchestrator-worker with explicit per-worker
scope, modeled on AlphaEvolve's async controller; peer debate reserved for the *judge* step; fan out
**only** for independent, parallelizable work; match model size to role (cheap samples/evals, strong
lead); gate every expansion on an **external** metric, never self-review.
**Anti-pattern:** fanning out agents across tasks with dependencies / shared mutable state —
coordination overhead + token burn explode. *(This session's research swarms were the right use:
independent slices, synthesized by one orchestrator, gated on citations.)*

## 8. Swarm statistics — how many workers, and the trap

| Topic | Key result (in words) | Implication for sizing | Cite |
| --- | --- | --- | --- |
| **Best-of-N scaling** | per-problem success is geometric in N (all fail at (1−p)^N) — fast then saturating; across tasks → log-linear coverage over ~4 orders | width pays most on **verifiable** tasks (keep the true best); most gain in the first ~10–100 draws | [Brown 2024](https://arxiv.org/abs/2407.21787) |
| **Portfolio & restart** | search runtimes are **heavy-tailed**; K parallel restarts take the *minimum* → collapses the tail; Luby schedule near-optimal | if runtime/quality is heavy-tailed, parallel independent restarts + per-trial cap = highest-leverage worker use | [Gomes](https://www.cs.princeton.edu/courses/archive/fall13/cos402/readings/jar.pdf) · [Luby](https://cs.utexas.edu/~diz/Sub%20Websites/Research/optimal_speedup_of_las_vegas_algorithms.pdf) |
| **Parallel-search returns** | batch BO with M workers ≈ M *sequential* evals asymptotically — parallelism buys **wall-clock, not sample-efficiency**; async > sync batch | prefer async workers over big synchronous batches; serial model-update is the Amdahl ceiling | [async BO](https://arxiv.org/pdf/1705.09236) |
| **Ensemble / voting** | Condorcet → certainty **only if voters independent**; positive correlation caps accuracy, can make the optimal jury size 1 | engineer diversity (seeds/prompts/operators); correlated clones don't aggregate | [Krogh & Vedelsby](https://proceedings.neurips.cc/paper/1994/hash/b8c37e33defde51cf91e1e03e51657da-Abstract.html) |
| **Sizing / allocation** | Hyperband/ASHA: go wide-and-shallow, cull geometrically (η≈3–4), redeploy budget to survivors; async scales to many workers | don't split budget evenly — width finds basins, depth refines; **~20–50 diverse workers** captures most benefit | [ASHA](https://arxiv.org/pdf/1810.05934v3) |
| **Swarm intelligence** | PSO/ACO converge on positive feedback; population has sharply diminishing returns | **~20–50 agents**; scale to dimensionality, not reflexively | [Poli/Kennedy](https://sci2s.ugr.es/sites/default/files/files/Teaching/GraduatesCourses/Metaheuristicas/Bibliography/A04%20-%20Particle-swarm-optimization-SI-Vol-1.pdf) |

**Sizing answer:** run **~20–50 *diverse* async workers**, wide-and-shallow first, cull at η≈3–4
(ASHA), then deepen survivors; raise N only for heavy-tailed runtimes or high-dim/multimodal spaces;
for verifiable objectives push N higher (best-of-N keeps the true max). **Biggest trap: correlated
samples masquerading as independent** — same-model/same-prompt agents give √-less variance reduction
than the headcount implies and a *confidently wrong consensus*. **Measure inter-agent correlation,
not headcount.**

---

## 9. Calibrated confidence & the revised plan

**How sure am I, per pillar** (confidence that it works *as originally specified*):

| Pillar | Confidence as-specified | Why |
| --- | --- | --- |
| Metric / economics | **Low** | modeled `$/task` is a fiction on sunk hardware; wins below noise floor |
| Anti-cheat / gates | **Low–Med** | solid vs noise, blind to reproducible benchmark-reality gaps |
| Statistics / causal | **Low** | manufactures false wins at 24/7 cadence (peeked-BH, contaminated controls) |
| Optimizer — config arm | **Med** | affordable *if* rank-correlation validated; weeks per win |
| Optimizer — code arm | **Very low** | unaffordable by 2–3 orders over real microVMs |
| Safety for autonomous prod | **Low** | the 2 guardrails it leans on both failed in prod in 2025 |
| Safety for isolated/dev | **High** | free exploration off prod is genuinely safe |
| ROI of the **full** loop | **~10–15%** | flagship comparable (OtterTune) died; bigger deterministic wins unfixed |
| ROI of the **baseline** | **~70%** | simple, owned, de-risks everything |
| Our **research/design swarm** | **Med–High** | orchestrator-worker is validated; watch correlation + token cost |

**Honest bottom line:** the framework is intellectually sound and the *machinery* is reusable, but
the red-team converges hard: **building the full 24/7 autonomous code-evolving loop now is a ~10–15%
bet, and the smart money is the baseline + fixing the deterministic leaks the ledger already shows.**
That is the real answer to "how sure are you": sure of the ideas, not of the full build's payoff.

### The revised plan (what we actually do)

**Phase A — do this regardless (high-value, low-risk, ~70%):**
1. **Fix the deterministic 10–100× wins first** — the 267 TB S3 reaper, the 8.7 TiB idle-template
   chunk cache, the cheaper-baremetal move. These dwarf a compounding "few %" and need no ML.
2. **Baseline tuner:** nightly `perf-probe` regression gate + a **human-run quarterly BO sweep** over
   the ~10 vital-few knobs (`overcommit.*`) behind the safety envelope + an overcommit/cost dashboard.
3. **Switch the north-star** from modeled `$/task` to a **physical** metric (hosts powered off / kWh)
   confirmed by **same-hardware randomized-interleave A/B** — not an accounting construct.

**Keep (the design machinery that survived the red-team):** the symbolic search space (§generality),
the funnel *as a human-in-the-loop pipeline*, the gates — now **rotating + reality-anchored + a
behavioral-diff auditor**, **e-BH** anytime-valid FDR (not peeked-BH), the **microVM as confirmation
oracle not search oracle** (a continuously-retrained surrogate drives selection), and a
**loop-isolated fail-closed validate-and-rollback authority** the optimizer can't touch.

**Earn the right to automate (gated upgrades):**
- → a **reduced automated loop** (BO over a fixed knob set, human-approved rollouts, **no code-evo to
  prod**) *only if* the baseline finds dashboard-missed gains for **two straight quarters**.
- **Code-evolution** stays **isolated/dev research only** — a human authors the prod version. Never
  autonomous to prod (Replit, Palisade, the affordability math all agree).
- Drop **MAP-Elites illumination** and the broad **AUC-bandit portfolio** unless a measured need appears.

**One-line synthesis:** don't build the cathedral yet — fix the leaks, ship a boring tuner with
honest statistics, and let it *earn* each step toward autonomy. The five design docs become the
blueprint you build *into*, not the thing you build first.
