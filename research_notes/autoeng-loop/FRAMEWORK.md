# The framework — Platinum Auto-Engineering (PAE)

**Status:** phase 0 — capstone spec complete (synthesizes all 5 research docs + 4 gap slices).
**Updated:** 2026-10-13. **Read this first**; the other docs are its evidence base.

> ⚠️ **Read [`RED-TEAM.md`](./RED-TEAM.md) before acting on this.** Adversarial review verdict:
> **NO-GO on building the full autonomous loop now** (~10–15% it pays off) — build the baseline
> tuner + fix the deterministic cost leaks first, and let the design *earn* each step toward
> autonomy. This doc is the blueprint to build *into*, not the thing to build first.

> **One sentence:** PAE is a general, cheat-resistant, hill-climbing loop that proposes changes
> (config, code, or heuristics), funnels them through a cheap→expensive evaluation gauntlet on an
> isolated swarm, proves the survivors are *causally* better and *safe*, and promotes frozen,
> reviewed diffs through dev→staging→prod — getting smarter every study.

The five evidence docs:
[`benchmark-design`](./benchmark-design.md) (score + gates) ·
[`optimizer-core`](./optimizer-core.md) (search) ·
[`code-evolution-engine`](./code-evolution-engine.md) (code diffs) ·
[`live-experimentation-and-safety`](./live-experimentation-and-safety.md) (live prod) ·
[`prior-art-systems-ml`](./prior-art-systems-ml.md) (lessons).

---

## 1. The generality principle (synthesized)

**Why generality can't come from one clever algorithm.** No-Free-Lunch (Wolpert & Macready 1997)
proves that, averaged over all objective functions, every optimizer — including random — has
identical expected performance; being better on one problem class is paid back exactly on its
complement. So a general optimizer **cannot** be a monolithic hill-climber. Generality must come
from **matching algorithm bias to per-instance structure** — exactly Rice's Algorithm Selection
Problem (1976): learn problem-features → best-algorithm (SATzilla operationalizes it; hyper-
heuristics generalize it to *searching over heuristics*). **This is the formal justification for the
portfolio meta-optimizer** (§2/§4): a portfolio + a meta-level selector is the principled core, not
a monolith. [NFL](https://ieeexplore.ieee.org/document/585893) ·
[Rice](https://www.sciencedirect.com/science/article/abs/pii/S0065245808605203) ·
[SATzilla](https://www.jair.org/index.php/jair/article/view/10556) ·
[hyper-heuristics](https://www.cs.stir.ac.uk/~goc/papers/HHSurveyJORS2013.pdf)

**The single abstraction that makes PAE general — a symbolic, typed, conditional search space over
arbitrary objects (PyGlove-style `pg.hyper` tree).** Everything we optimize compiles into one tree:

| Target | Representation in the tree | Cite |
| --- | --- | --- |
| config knobs | Vizier-style **typed + conditional** nodes (DOUBLE/INT/DISCRETE/CATEGORICAL; a knob exists only when its enabling flag is on) | [Vizier KDD'17](https://research.google/pubs/google-vizier-a-service-for-black-box-optimization/) |
| code diffs / heuristics / sysctl DSLs | **CFG grammar → derivation subtree**, so every candidate is syntactically valid by construction | [grammar-based GP](https://link.springer.com/article/10.1007/s10710-010-9109-y) |
| any Python object | **PyGlove symbolic programming** — makes any object a mutable symbolic tree; space declared inline, decoupled from the algorithm | [PyGlove NeurIPS'20](https://papers.neurips.cc/paper_files/paper/2020/file/012a91467f210472fab4e11359bbfef6-Paper.pdf) |

This cleanly separates **space** (universal, symbolic) from **search** (swappable backends chosen by
the meta-layer) — the decoupling PyGlove demonstrates and NFL demands. A config vector is just a
degenerate (constant) program; "everything is a program" (Koza GP) unifies all four target types.

## 2. Architecture — the whole system on one page

```
                            ┌───────────────────────────────────────────────────────────────┐
                            │                    PAE CONTROL PLANE (standalone Python svc)     │
                            │                                                                  │
  ┌─────────────┐  study    │  ┌────────────────┐    ask(q)   ┌─────────────────────────────┐ │
  │ TRANSFER DB │◀─────────▶│  │ PORTFOLIO      │───────────▶ │ BACKENDS (pluggable)        │ │
  │ (prior      │  warm-start│ │ META-OPT       │             │ BO(qNEHVI/TuRBO) · EA(island│ │
  │  studies →  │           │  │ AUC-bandit over│◀──tell()─── │ +MAP-Elites) · bandit(ASHA) │ │
  │  priors)    │           │  │ backends       │   result    │ · local(LAHC/SA) · code-evo │ │
  └─────────────┘           │  └───────┬────────┘             └──────────────┬──────────────┘ │
        ▲                    │          │ candidate (symbolic search space)  │                 │
        │ enrich             │          ▼                                     ▼                 │
  ┌─────┴───────┐            │  ┌──────────────────────── THE FUNNEL (§3) ───────────────────┐ │
  │ STUDY STORE │◀───────────┼─▶│ 0 surrogate → 1 cheap → 2 ASHA → 3 full bench → 4 re-verify │ │
  │ (trials,    │  durable    │ │   → 5 live switchback experiment → 6 causal confirm → 7 promote│
  │  results,   │  RDB        │ └──────────────┬──────────────────────────────────┬──────────┘ │
  │  provenance)│            │                 │ runs on                          │ promotes    │
  └─────────────┘            └─────────────────┼──────────────────────────────────┼─────────────┘
                                               ▼                                  ▼
                      ┌────────────────────────────────────┐   ┌──────────────────────────────────┐
                      │ SWARM: N ephemeral sandboxes =       │   │ PLATINUM lanes (reuse):            │
                      │ N trials on ISOLATED Scaleway (§7)   │   │ isolated → dev → staging → prod    │
                      │ running the EXTERNAL BENCHMARK       │   │ via deploy-cp.yml / promote-*.yml  │
                      │ (gates + reward, untouchable)        │   │ + canary auto-abort + human gate   │
                      └────────────────────────────────────┘   └──────────────────────────────────┘
```

**Separation of powers (the anti-cheat spine):** the benchmark, gates, canaries, cost accounting,
and transfer/study DBs live *outside* the thing being optimized. The loop runs *on* Kortix/Platinum
as a tenant and proposes diffs; it **cannot edit its own exam**.

## 3. The control loop — the funnel (this is "how we hill-climb")

Every candidate flows through stages that get **more expensive and more trustworthy**. Each stage
is both a **fidelity rung** (prior-art §3) and a **gate** (benchmark-design §3). Most candidates die
cheaply; only causally-proven, safe wins reach prod.

| # | Stage | Cost | What happens | Kills candidate if… |
| --- | --- | --- | --- | --- |
| 0 | **Propose** | ~free | portfolio picks a backend; backend `ask()`s a candidate over the symbolic space; **dedup by normalized-diff hash** | duplicate / trivially invalid |
| 1 | **Surrogate pre-screen** (rung 0) | ~free | learned cost model over logged `aec_*` telemetry predicts objective + feasibility; **conservative (COMs)** so OOD is penalized | predicted-bad or predicted-infeasible |
| 2 | **Cheap eval** (rung 1) | 30–120 s | one short sandbox run; static + unit + **capability smoke** (the evaluation cascade) | crashes, times out, or fails a hard gate |
| 3 | **ASHA** (rung 2) | mins | survivors get progressively longer evals; async successive halving reclaims slots; non-stationary Thompson picks among survivors | loses its rung |
| 4 | **Full benchmark** (rung 3) | mins–hrs | Golden Replay W1–W7 + all **7 invariant gates** + adversarial canaries + **held-out transfer check** → objective vector + feasibility + eval cost | any gate red; transfer gap positive (reward-hacking) |
| 5 | **Independent re-verify** | mins–hrs | new best? re-run on **fresh sandboxes + fresh seeds**; distrust non-reproducing jumps | doesn't reproduce (fabricated/lucky) |
| 6 | **Live switchback experiment** (dev→staging) | hrs–days | **host×time switchback**, CUPED-adjusted OEC, **mSPRT sequential test** + guardrails + SRM; then **CausalImpact vs held-back + PELT exogenous guard** | OEC not causally > 0, or guardrail breach, or exogenous shift |
| 7 | **Promote** | — | **canary auto-abort** + Kayenta analysis + blast-radius 1 node/region + **human gate staging→prod**; ship **frozen diff** via `deploy-cp.yml`/`promote-*.yml` | canary analysis fails → auto-rollback |
| 8 | **Learn** | ~free | record trial to study store; refit surrogate; **enrich transfer DB**; **fANOVA** credit-assigns the win | — |

**Feasibility-first everywhere:** at every stage a red gate is an instant `−∞` (Deb rule) — never
scalarized, never traded. Multi-objective {cost/task, spawn p95, resume p95, density, reliability}
is a **Pareto front**; hypervolume is the promotion scalar; a knee point is the default human pick.

## 4. Core interfaces (the agnostic contract)

```python
# The symbolic search space — expresses config knobs, code diffs, and heuristics uniformly (§1).
SearchSpace = Symbolic(                 # auto-generated from Platinum config.ts REGISTRY for knobs
    knobs = {k: Range(min, max) | Choice(...) for k in REGISTRY},   # typed, bounded, conditional
    code  = CodeDiff(module="scheduler.ts", format="SEARCH/REPLACE"),# optional; code-evo backend
)

candidate = optimizer.ask(q=batch_size, pending=in_flight_trials)   # pending-aware, batched

result = Result(
    objectives = {cost_per_ktask, spawn_p95, resume_p95, density, reliability},  # vector, not scalar
    feasible   = bool,                              # Deb feasibility-first
    violations = {gate: margin, ...},               # per-gate violation margin
    partials   = [(rung, value), ...],              # intermediate values → ASHA/pruner
    noise      = measured_variance,                 # non-i.i.d.-aware
    cost       = eval_dollars_and_seconds,          # cost-aware acquisition
    provenance = {seeds, versions, host, order},    # replay; proposer CANNOT write this
)
optimizer.tell(candidate, result)                   # idempotent on trial_id
```

Backends behind one interface: `BO`, `EA(island+MAP-Elites)`, `bandit(ASHA)`, `local(LAHC/SA)`,
`code-evo`. The **portfolio meta-optimizer** (OpenTuner AUC-bandit / Nevergrad NGOpt) allocates the
swarm's eval budget across them by credit — the keystone that makes PAE general, not a BO wrapper.

## 5. Build vs reuse (decided)

**Write (net-new):** (1) code-diff evolutionary engine (MAP-Elites+islands, SEARCH/REPLACE, cascade,
re-verify); (2) portfolio meta-optimizer; (3) trials/experiments store; (4) host×time switchback
runner + causal-confirm layer; (5) the conservative surrogate pre-screen; (6) a 4th isolated lane.
**Reuse:** Optuna (ask/tell, study RDB, ASHA, heartbeat) + BoTorch/Ax (qNEHVI/TuRBO/constraints) as
substrate; Platinum `REGISTRY` (=search space), `setConfig` (=apply), `perf-probe`/`stability-report`
(=reward), `alert-cron` (=guardrail/kill), `leader.ts` (=loop host), `deploy-cp`/`promote-*.yml`,
`cp-swap.sh` (=promotion). **Shape:** standalone Python service; CP stays TS/Go. **Ships frozen
diffs through the normal pipeline — never installs an online-learning policy in the hot path** (MLGO).

## 6. 24/7 orchestration & operation (synthesized)

**Loop driver = Temporal** (durable execution: event-sourced history + deterministic replay). The
loop *is* a long-running stateful program — Temporal replays its history to resume exactly after a
worker/service crash or spot preemption; signals give the human-in-the-loop step, child workflows
give dynamic fan-out, retries/timeouts are built in. ([Temporal](https://docs.temporal.io/encyclopedia/event-history);
runners-up: Metaflow `resume`+versioned artifacts, Prefect dynamic flows, Flyte lineage; Airflow is
a batch scheduler → poor fit.)

**Always-on study + stateless worker pool** (the Vizier pattern): one durable **shared study store**
is the single source of truth for every trial + status; many **fungible stateless workers** loop
{ask suggestion → evaluate on a sandbox → tell measurement}. Workers may die/restart freely because
no state lives in them. Realize with **Optuna `RDBStorage`** (`create_study(..., load_if_exists=True)`,
same script every node) or Ray Tune persistent storage + `Tuner.restore`.
([Vizier](https://research.google/pubs/google-vizier-a-service-for-black-box-optimization/) ·
[Optuna distributed](https://optuna.readthedocs.io/en/stable/tutorial/10_key_features/004_distributed.html))

**Record per trial (audit + reproducibility):** immutable trial id + parent study/generation;
proposal provenance (which generator + inputs); fully-resolved config; **all RNG seeds**; lib/
framework versions; **code commit SHA + container image digest**; input/trace artifact version +
hash; metrics (objective + guardrails, intermediate + final, timestamped); output artifact by hash;
hardware/sandbox id; **decision record** (promote/prune verdict + policy version). Backed by MLflow
registry / W&B artifact-graph lineage.

**Biggest months-long failure mode → prevention:** **unbounded orchestrator-state growth +
determinism drift** — the driver's history/DB bloats or replay breaks when code/deps shift under it,
wedging the whole loop. Prevent with: periodic **`continue-as-new`** to cap history; **pin + version
code/deps/image per trial** behind workflow versioning; keep **workers stateless** (truth only in the
store); make **trials idempotent keyed by trial id** so retries never corrupt results.

## 7. Isolated environment + trace replay (synthesized from repo recon)

The brief's "separate Scaleway, standalone deployment, promoted into dev/staging/prod when ready" is
**already the repo's native model** — Platinum is lane-structured (dev/staging/prod), each its own
Scaleway deployment with isolated DB/secrets/storage. We add a **4th lane** (`sandbox-opt`) as the
loop's playground.

**Reuse (exists):**
| Need | Anchor |
| --- | --- |
| lane engine | `.github/workflows/deploy-cp.yml` (branch→GitHub-Environment map; reads `CP_HOSTS`/`CP_KNOWN_HOSTS`/`DOTENV_PRIVATE_KEY` per env) |
| per-lane secrets/config | `infra/env.sh` (dotenvx profiles) + `apps/api/.env.{dev,staging,prod}` + `docs/env-management.md` |
| **isolation gate** | `infra/env.sh` `cmd_check` — **already refuses to share** `DATABASE_URL`/auth-secrets/`PT_S3_*`/JuiceFS namespaces across lanes. This is the safety property that keeps the loop off prod data. |
| standalone bring-up | `infra/01-bootstrap.sh` (`PT_HOST_ROLE`), `providers/scaleway.sh` + `host-install.sh`, `cp-swap.sh` (blue-green), `deploy-bundle.sh`, `migrate.sh` |
| Scaleway/DNS/TLS | `providers/scaleway.sh` (`SCW_*`, `fr-par-2`), `docs/prod-rollout-scaleway.md` (LB→CP→hosts, Managed PG, Object Storage), `infra/caddy/Caddyfile` (wildcard TLS) |
| **trace capture tables** | `host_commands` (every sandbox op + full payload), `audit_events`, `host_events`, `billing_events`, `status_samples` — the raw material for Golden Replay |
| synthetic drivers | `infra/scripts/pt_stress.py`, `suna_spawn.py`, `_loadtest_templates.sh`, `perf-probe.ts` |
| isolation primitives | `org_id` tenancy; egress (`egressCidr.ts`, `egresspolicy/`, `l2iso/`, `netguard/`); per-org creds (`org_provider_credentials`, AEAD) |

**Net-new (build items):**
1. **4th-lane extensions** — a 4th lane is *not* pure config: extend the hardcoded three-lane triple
   in `env.sh` (`profile_file`/`profile_host`/`cmd_check` + the "distinct in dev/staging/prod"
   assertions + per-lane URL table), `deploy-cp.yml` (branch→env `case`), `smoke.yml`,
   `secret-scan.yml`; add `apps/api/.env.sandbox-opt` (own keypair), a new GitHub Environment, and a
   **separate Scaleway account/project/bucket/DNS zone**.
2. **Trace→workload translator** — nothing today reads `host_commands`/`billing_events` and replays
   them as load (existing "replay" code is operational idempotency, not traffic playback). The
   *capture* side exists; the replay driver is new. This builds Golden Replay (benchmark-design §4).
3. **Anonymization / synthetic-seed pipeline** — cloning a populated env with PII/secrets scrubbed
   is net-new (only in-stream build-log redaction + config-value non-printing exist). Required before
   real traces enter the isolated lane.

> Note: the Scaleway provision *API endpoint* is a 501 stub (`docs/SCALEWAY-INTEGRATION.md`); the
> working provisioning path is the CLI scripts — use those for standing up `sandbox-opt`.

## 8. Transfer across studies (the compounding engine, synthesized)

This is what makes PAE get *smarter* instead of cold-starting every study — the flywheel's core.

**Mechanism = RGPE (ranking-weighted GP ensemble) on top of a meta-learned initial design.** Keep
one surrogate per prior study; combine them by **rank-based weights fit on the new study's own early
observations**, so similar studies dominate and dissimilar ones fade automatically — the weighting
*is* the negative-transfer guard, and it scales **linearly** in #studies (not one giant cubic GP).
Pick candidate priors by meta-feature similarity (host class / region / workload / knob family) to
keep the ensemble small, but let the **data-driven weights, not the similarity heuristic**, set final
influence. ([RGPE Feurer/Letham/Bakshy](https://arxiv.org/abs/1802.02219) ·
[Vizier stacked priors](https://dl.acm.org/doi/10.1145/3097983.3098043) ·
[ABLR](https://proceedings.neurips.cc/paper_files/paper/2018/file/14c879f3f5d8ed93a09f6090d77c2cc3-Paper.pdf) ·
[FSBO](https://arxiv.org/abs/2101.07667) · [meta-init Feurer'15](https://papers.nips.cc/paper/5872-efficient-and-robust-automated-machine-learning))

**Store per study** (in the transfer DB): metadata (host class, region, workload, knob family +
ranges/units), every evaluated config with objective(s), and the fitted surrogate (or its
hyperparameters) — keyed to seed initial designs *and* rebuild base models. **Normalize before any
transfer:** z-score objectives, map each knob to the unit cube, to kill scale/units mismatch across
host classes and regions.

**Single biggest failure mode — negative transfer under silent drift:** a host-class/region/kernel
change makes prior optima actively misleading, and any method that fixes prior influence *a priori*
(static task weights, a frozen meta-prior) steers the new study wrong and converges *slower* than
cold-start. **Prior influence must be adaptive and bounded, never assumed** — which is exactly why
RGPE's data-fit weights are the right default.

## 9. Cross-cutting law — the invariants PAE may never violate

1. **7 hard gates** (capability/driver-manifest/isolation/resume/durability/SLO/security) — red = −∞.
2. **The loop cannot edit the benchmark, gates, canaries, cost accounting, or study/transfer DBs.**
3. **Cost + metrics are external truth** (billing/inventory), never self-reported.
4. **Every new best is independently re-verified** on fresh sandboxes before it's believed.
5. **Human approval is mandatory to cross staging→prod.**
6. **Out-of-band kill-switch** the loop has no incentive to defeat (safe-interruptibility).
7. **A win must be causally confirmed** (CausalImpact + exogenous-shift guard), not benchmark-only.

## 10. Phased build roadmap

| Phase | Goal | Proves | Rough size |
| --- | --- | --- | --- |
| **P0 Walking skeleton** | Python svc: SearchSpace from `REGISTRY` (`overcommit.*`), Optuna study, one backend (BO), apply via `setConfig`, reward from `perf-probe`, run in **isolated lane** only | the ask→apply→score→tell loop closes end-to-end | ~1–2 wks |
| **P1 First real hill-climb** | add the funnel stages 1–4 (surrogate pre-screen, cheap eval, ASHA, full benchmark W3 density soak) + 7 gates; tune `overcommit.*` for $/task | a cheat-resistant config win in isolation | ~3–4 wks |
| **P2 Live proof** | switchback experiment + causal confirm + canary auto-abort; promote one config win isolated→dev→staging with human gate | a win survives *live* and promotes safely | ~3–4 wks |
| **P3 Portfolio + transfer** | add EA/local backends + AUC-bandit; add transfer DB; expand to more knob families | generality + compounding across studies | ~1–2 mo |
| **P4 Code evolution** | code-diff engine on one owned module (e.g. scheduler packing fn), human review mandatory pre-staging | the AlphaEvolve-shaped capability, gated | ~2–3 mo |

Gate between phases: each must pass its "proves" column on real runs before the next starts.

## 11. Why this "really kills" — the flywheel

Not a one-shot win — a compounding one (AlphaEvolve's 0.7%-of-fleet heuristic ran >1 yr). Each
promoted change lowers $/task; each *study* (win or loss) enriches the transfer DB and refits the
surrogate, so the next study starts smarter and the pre-screen prunes harder. The gates + causal
confirm + re-verify mean the wins are **real and durable**, not benchmark mirages — so they stack
instead of regressing. Single-digit-% wins that stick, compounding monthly, on a platform this size,
is the target. No 10× stunt; a machine that makes Platinum permanently and safely cheaper, forever.

## Sources
Each evidence doc carries its citations (~90 primary sources across benchmark-design, optimizer-core,
code-evolution-engine, live-experimentation-and-safety, prior-art-systems-ml). Slices A–D fill §1/6/7/8.
