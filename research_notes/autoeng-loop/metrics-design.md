# Metrics design: what makes a metric good to hill-climb

**Status:** design, 2026-10-15. **Scope:** the exam (`evalspec.py`) that rates every candidate, and the prod
metrics that judge what it promotes.

**Evidence:**
- the code, cited as `file.function`;
- prod reads already in this folder: [BENCH.md](BENCH.md) (tail tables), `prod_profile.json`, `prod_tail.py`;
- [stats-toolbox.md](stats-toolbox.md) §0 (A/A replay).

Numbers marked ≈ are derived here; the derivation sits next to them. Reference keys such as [DS16] point to
the list at the end. Every entry was verified on 2026-10-15 (authors, year, title, venue, link), and the
list is excluded from the word count.

## 0. Three findings first

| # | Finding | Derivation | Consequence |
|---|---|---|---|
| M1 | **exam-v3 measures ≈15 % of the time prod users wait.** | Prod user-wait-seconds/day (§4.2): resume ≈73k (13,862/day × ≈5.3 s), create host ≈7k, create CP transaction ≈4.7k. The twin measures all host create phases (≈7k) plus resume's *restore* phases (13,862 × ≈0.4 s ≈ 5.5k) → 12.5k / 85k. The fetch that dominates a prod resume (stop-snap pulled from L2/S3, p50 ≈3.5–4 s) is never exercised: `suite.resume_scenario` resumes from the local stop-snap. | The exam can't see what moves ≈85 % of prod wait. |
| M2 | **The log-ratio score is scale-free, so it overstates local-resume work 13–22×.** | H-RESUME-CLOCKSYNC: clock-sync is ≈170 ms of a 371 ms twin resume. Removing it gives ln(201/371) = −0.61, × w=0.45 → **24 % "prod-weighted speedup"**. On prod, clock-sync is 66 ms p50 (p90 292) of a ≈5.3 s mean resume: 13,862 × 66–110 ms (p50 to an estimated mean) ≈ **1.1–1.8 %** of prod wait-seconds. | Estimate on the log scale, but decide in prod seconds (§1.2, §7.1). |
| M3 | **The system under test writes its own stopwatch.** | `suite.resume_scenario` scores the host-agent's `resumed from stop-snap in N ms` line; creates score the agent's `[perf] total=`. Both are emitted by the candidate binary (`main.go:2626`, `pause.go:1581`). | Any diff that moves the log line, defers work past it, or drops a step inside it is an unaudited win (§6). |

## 1. Properties of a good optimization metric

### 1.1 Property → test on our data

| Property | Meaning | Test we can run | Today |
|---|---|---|---|
| **Directionality** [DS16][DW16][GM22] | The metric moves the way the real goal moves. Deng & Shi validate a metric against a corpus of past experiments with high-confidence good/bad labels. | Label every twin experiment with its prod outcome (E1 rejected; E4/E5/E7, E8, E10b, E11, E12 accepted; #1566/#1571/#1588/#1589 once shipped). Sign agreement between the twin score and the prod canary delta ≥90 % over ≥8 points. | The corpus exists only as prose in BENCH.md. Cautionary point: #1566 wins burst4 −45 % on the twin, but reflink is 0.7 % of prod's slow-create time. |
| **Sensitivity / MDE** [DS16][KTX20][DXKW13] | P(detect | true effect δ). MDE = (z₁₋α + z₁₋β)·SE. | A/A replay plus per-scenario power (stats-toolbox §0). Spike-in candidates (+3 % sleep) measure realized power. | MDE ≈2 %. Power at 2 %: solo 0.87, churn 0.02, burst4/hotgate ≈0 (F5). |
| **Attributability / decomposability** [KTX20] | The metric is a sum of parts that map to code, so a move can be explained. | Critical-path phases must sum to the total: Σphases/total ∈ [0.95, 1.05] per op. A candidate's total effect must equal the sum of its per-phase effects within CI. | The create `[perf]` phases and the resume recorder (`resume_timing.go`) exist. CP spawn-tx time has no phase on the twin. |
| **Alignment with the north star** [KTX20][Tri24] | Weight on each cost equals that cost's share of the true objective. | **Coverage** = share of prod wait-seconds whose phases the exam measures. | ≈15 % (M1). |
| **Surrogate validity** [Pre89][ACIK19][Buy00][CGJ07][FD96] | Prentice: given the surrogate, the true endpoint is independent of treatment. The surrogate index combines several proxies under that assumption. Paradox: the treatment raises the surrogate, the surrogate predicts the outcome, and the outcome still falls (CAST). | Per phase: regress the prod canary Δ on the twin Δ across promoted changes. Report trial-level R² and slope [Buy00], with errors-in-variables correction. A phase whose slope CI covers 0 is not a surrogate. | 0 calibrated points. M2 is a Prentice failure: clock-sync's effect on the twin's resume does not carry to prod's resume. |
| **Goodhart resistance** [MG18][Str97] | The proxy–target gap stays bounded under optimization pressure [GSH23]. | Transfer gap = exam Δ − held-out-exam Δ; adversarial canary pass rate; the exam's recall on a red-team patch set (§6). | No held-out exam, no red-team set. |
| **Stationarity** [Mar18][Dup20] | The same code scores the same over time. | Suite CUSUM (exists), preflight (exists), weekly A/A canary, and a σ trend per scenario. | One drift caught (networkd IPv6, solo +21 %). |
| **Right aggregation scale** [FW86][Smi88] | The scale composes the way the cost composes. | Table 1.2. | Log scale everywhere, which is the cause of M2. |

### 1.2 Aggregation scale

| Scale | Composes over phases | Across scenarios or hosts | Twin sensitivity | Alignment with user-seconds | Use |
|---|---|---|---|---|---|
| Mean (seconds) | Exact: E[ΣX] = ΣE[X] | Volume-weighted sum is exact; Little: L = λW [Lit61] | Low: the tail dominates the variance | Exact | The **unit of the OEC**: computed for prod, never estimated from 12 twin samples |
| Median | No | No | High | Partial (ignores the tail) | Per-phase diagnostics |
| p90 / p99 | No: p99(X+Y) ≠ p99X + p99Y, and quantiles can't be averaged across hosts (merge histograms instead) | — | A distribution-free bound needs n ≥ 29 (p90) or n ≥ 299 (p99) | The tail | Prod SLOs; a twin guardrail at p90 only |
| Log shift (HL, geometric mean) | Multiplicative | Weighted geometric mean of ratios [FW86] | Highest (latency is roughly log-normal) | **None**: scale-free (M2) | **Estimation** on the twin, then converted to seconds |

Rule: **estimate in log, decide in seconds.** This is Smith's point [Smi88]: total time weighted by the real
workload is the only mean proportional to the cost.

## 2. OEC design: a scalar, a vector, or an order

| Practice | Primary | Guardrails | Decision rule | Source |
|---|---|---|---|---|
| Microsoft ExP | One OEC per product: a single, possibly weighted metric that predicts long-term goals | Data quality (SRM). Guardrails such as page-load time: small degradations are tolerated, large ones are not allowed | Metrics are vetted against an experiment corpus; metric properties are STEDII | [KLSH09][KTX20][DS16][DW16][DGKV17][GM22] |
| LinkedIn | Feature-level (Tier-3) metrics chosen by the owner | Tier-1 (company-wide, owned centrally) and Tier-2 (product) metrics, computed for every experiment | Significance level set by expected impact: 0.05, 0.01 or 0.001 | [XCFSB15] |
| Netflix | Retention is the goal; engagement is the correlated proxy | PlayDelay distribution and successful play starts in canaries | Anytime-valid sequential tests of stochastic order | [GUH15][LSS22][GS18] |
| Booking.com | Conversion is the business metric | Real-time monitoring of business and system health on every experiment; anyone can stop an experiment | Metrics and their expected direction are registered before launch | [KPV17][BME19] |
| Spotify | Success metrics | Guardrails with non-inferiority margins | Ship iff ≥1 success metric is significantly superior AND every guardrail is significantly non-inferior. Success metrics use α/S, guardrails unadjusted α; all are powered at 1 − β/(G+1) | [SAF24] |

| Design | How | Failure mode | Ours |
|---|---|---|---|
| Single scalar | weighted sum of everything | the weights trade a correctness loss for speed | no |
| Vector + Pareto / hypervolume [ZT99] | keep the non-dominated set | no unique winner; needs a human pick | **cost/density study only**, where latency and density really trade |
| Lexicographic [Ehr05] | optimize level k only among ties at level k−1 | brittle if "tie" isn't defined | yes, with ties defined by non-inferiority margins |
| Feasibility-first [Deb00] | feasible beats infeasible; infeasible ranked by violation | none for binary gates | yes (already in `ascent`) |
| ε-constraint [HLW71] | optimize one objective subject to bounds on the rest | bound choice | guardrails = the ε bounds |

**Decision:** validity → correctness → reliability → guardrails (ε-bounds) → **one** objective (§7.1). One
objective, because a swarm needs a single gradient; everything else is a constraint, as at Spotify and
LinkedIn.

## 3. Systems-performance metrics

### 3.1 Tail latency: what to climb and what to gate

A fan-out of N independent ops reaches at least one p99 event with probability 1 − 0.99ᴺ: 9.6 % at N=10,
18 % at 20, 63 % at 100 [DB13]. A session that issues 20 sandbox ops therefore sees a per-op p99 event
18 % of the time. Quantiles also don't add along the critical path, and can't be averaged across hosts.

| Metric | Twin role | Prod role | Why |
|---|---|---|---|
| Per-phase HL shift (log) | **hill-climb**, via transfer to seconds | diagnostic | sensitive and attributable |
| Mean wait-seconds | OEC (transferred) | OEC (canary) | aligned and additive |
| Scenario p90 | guardrail (n ≥ 29 pooled) | SLO | estimable on the twin |
| p99 / p99.9 | **not estimable** (n < 299) | SLO + error budget | composes badly and needs volume |
| Mechanism scenarios (hotgate, stopwave, dirtydisk) | **hill-climb**: latency given a stressor × the stressor's prod frequency | tail attribution (`prod_tail.py`) | turns a tail into a mean of a conditional, which is what the twin can estimate |
| Failure rate | gate: 0 in n bounds the rate at 3/n (rule of three); 100 ops → 3 % | error budget | rare event |

### 3.2 Coordinated omission and open vs closed load

Coordinated omission: a generator that waits for a slow response doesn't send the requests that would have
seen the stall, so the tail is under-sampled [Ten15][wrk2][HdrH]. Closed systems are far less sensitive
to load and service variability than open ones [SWH06]. Treadmill found closed-loop testers under-reporting
p99 by more than 2× at 80 % load [ZMMT16]. Prod arrivals are open (independent users). Audit of our harness:

| Scenario | Arrivals | Risk | Fix |
|---|---|---|---|
| solo, burst4 | scheduled times on a 16-thread pool (open) | none until the pool saturates | log schedule lag; INVALID if > 1 s |
| churn background (`twin.Churn`) | timer, pool of 4, **skips sandboxes still mid-cycle** | partly closed: a candidate with slower stop/start skips cycles, gets less interference, and looks *faster* on churn | gate achieved stops/min within ±10 % of plan with `skipped_busy` = 0; size the pool ≥ 2·λ·W_cycle (Little) |
| hotgate | scripted (2 starts, create +1 s) | deterministic | — |
| resume | closed: one stop→start at a time, on an idle host | never sees a stop wave, prod's 73 s tail | add `stopwave` (§7.2) |
| knee (`benchloop.py`) | closed waves of c | measures a concurrency limit, not throughput at an SLO | ramp an open Poisson λ; report the λ at the SLO |
| client timing | 0.1–0.25 s polls | quantization (F7) | exec-retry every 25 ms (§7.2) |

### 3.3 Throughput at SLO, Little, Kingman

- **Capacity knee / goodput.** Goodput = the highest arrival rate at which a target fraction of requests
  meet the SLO [Zho24]. MLPerf's server scenario reports the highest Poisson QPS that meets a tail bound
  [Red20]. Leverich & Kozyrakis define max load as the highest load that keeps p95 ≤ 500 µs [LK14];
  Heracles keeps the latency SLO while it raises effective machine utilization [Lo15]. For us:
  **density_SLO** = max sandboxes per host (or creates/s per host) at create/resume p95 ≤ SLO and failure ≤
  budget.
- **Little's law** [Lit61], L = λW, as a harness check: mean in-flight ops measured from logs must equal
  planned λ × measured W within 10 %. A mismatch means the generator closed the loop or dropped samples.
- **Kingman's heavy-traffic approximation** [Kin61][HB13]: E[W_q] ≈ ρ/(1−ρ) · (c_a² + c_s²)/2 · E[S].
  Two consequences for us:
  1. Variance is a first-class lever. The heavy-op gate (2 slots) mixes 3 ms freshness checks with
     multi-second fetches. At a 5–20 % fetch mix with 8 s fetches, c_s² ≈ 19–4, so waits run 10–2.5× an
     exponential-service queue at the same utilization. P9 was a variance problem. #1571 removes the no-op
     from the queue, which is exactly the Kingman remedy.
  2. The curve is convex. Cutting the service time S of a shared resource buys more at prod's ρ than on
     an idle twin, so an idle-twin latency exam *underprices* changes that cut contention. That is why
     the knee belongs in the cost study.

### 3.4 Cost-normalized metrics, goodput, SLOs

| Metric | Definition | Where |
|---|---|---|
| € per sandbox-hour | host €/h (TCO [BHR18]) ÷ mean running sandboxes per host | prod (billing truth) |
| € per 1k verified tasks | the north star (benchmark-design §1) | prod |
| density_SLO | §3.3 | twin knee for one host class; prod realized |
| Resource per op | host CPU-s (host-agent + CH cgroups), data-disk bytes read and written, disk GB retained, RSS overhead, S3 requests | **twin**, per block |
| Goodput | verified ops/s meeting the SLO | twin knee, prod |
| SLO / error budget | SLI = fraction of ops with TTFU ≤ T; budget = 1 − SLO; page on burn rate [BJPM16][BMRKT18] | prod promotion gate |

The local stop-snap TTL (15 min) is a keep-alive policy. Climb it on the Pareto of remote-resume share vs
retained disk GB-hours, the same frontier serverless cold-start policies trade on [Sha20].

Resource per op is how cost enters the latency exam. Without it, "move the work to the background" is free:
E4's compaction costs +7–9 GB per hot template per host, and P6 ran 20,480 S3 chunk workers per 20 GiB
snapshot (E6). Neither shows up in latency.

## 4. User-perceived latency

### 4.1 What a user actually waits for

| Journey | The wait runs from → to | Measured today | Gap |
|---|---|---|---|
| Create | POST /v1/sandboxes → first successful exec (**TTFU**, time to first useful response) | host `[perf] total` | CP spawn transaction (p90 13 s under DB load, 2026-10-14) is not on the twin; the exec isn't timed |
| Resume | POST start (or edge auto-resume) → first exec | host `resumed from stop-snap` line | the fetch; first-touch page faults after a lazy restore; the auto-resume edge |
| Time-to-interactive | → the in-guest app port answers (Kortix :8000) | none | the "VM up, :8000 dead" class |

TTFU is the sandbox analogue of time-to-first-token, which LLM-serving SLOs are written on [Zho24].

### 4.2 Weighting: volume × impact

Impact is set in seconds, because Little's law makes total wait additive: users waiting = λ·W [Lit61].

| Class | V/day | Prod mean wait | User-s/day | Share |
|---|---|---|---|---|
| resume (all) | 13,862 | ≈5.3 s (p50 3.5–4, p90 10–12; log-normal fit) | ≈73k | ≈86 % |
| create, host phases | 3,140 | ≈2.2 s (p50 1.81, p99 8.2; log-normal fit) | ≈7k | ≈8 % |
| create, CP transaction | 3,140 | ≈1.5 s | ≈4.7k | ≈6 % |

**Volume vs user weighting.** Request weighting is effectively weighting by one org (Kortix dominates
volume). Keep volume in the OEC, because it is load and revenue. Add segment guardrails (top org vs the rest,
template class, host) so that an aggregate win cannot hide a segment loss.

**Apdex** [Sev05] = (satisfied + tolerating/2)/N, where satisfied ≤ T and tolerating ≤ 4T. It suits prod
reporting with T = 2 s, justified by the 0.1 / 1 / 10 s limits [Nie93][Mil68], and it counts a failure as
frustrated. It is **bad to climb**: its gradient is zero between thresholds, so 1.5 s → 1.0 s scores nothing.

**Abandonment.** Latency changes user behaviour at a few hundred ms:
- +100–400 ms cut Google searches per user by 0.2–0.6 % [Bru09];
- Bing measured 0.6 % of revenue per 100 ms [KDLX14];
- at Booking, +30 % latency cost ≈0.5 % conversion [BME19];
- users rarely notice an added delay under 500 ms, and usually notice one over 1 s [ABC14].
Test on prod: P(the client deletes, stops or re-issues before ready | latency bucket) gives the empirical
abandonment curve u(W). Until it is measured, use linear seconds plus a failure charge (a failure costs
its timeout plus the retry ladder: 66 s on prod's 8+8+12+30 s ladder).

## 5. The metric tree for Platinum

Taxonomy after [KTX20] ch. 6 (goal → driver → guardrail → diagnostic) and HEART's goals→signals→metrics [RHF10].
**T** = hill-climbable on the twin, **G** = twin gate or guardrail, **P** = prod only, **D** = diagnostic.

```
North star: € per 1k verified tasks                                              P (monthly, billing truth)
├─ Cost: host €/h ÷ density_SLO                                                  P
│   ├─ density_SLO (open-loop knee, one host class)                              T (cost study)  P realized
│   └─ resource per op: CPU-s, disk r/w bytes, retained GB, RSS, S3 req          G (non-inferiority)
├─ OEC v4: prod user-wait-seconds/day (ΔPWS)                                      T via transfer  P canary
│   ├─ resume ≈86 %
│   │   ├─ CP start tx + placement / relocation (flap guard)                    P
│   │   ├─ fetch: stop_snapshot_fetch (cas_tiered) ≈79 %                        T (new resume_remote)
│   │   │   └─ L2 hit rate, tier mix                                             P (capacity)
│   │   ├─ restore: stop_snapshot_resume ≈6.5 %                                  T
│   │   │   metadata_read → network_setup [tap-ready] → snapshot_config →
│   │   │   hypervisor_spawn [ch-spawned] → api_ready → hypervisor_resume
│   │   │   [ch-resumed] → guest_ready (+ clock-sync) → post_ready
│   │   └─ first exec after resume (lazy-restore page faults)                    T (client TTFU)
│   └─ create ≈14 %
│       ├─ CP spawn tx (advisory lock, schedule, ~10 round trips)                P (or a CP twin)
│       ├─ wake / pickup (69 ms p50)                                             P
│       ├─ materialize (incl. heavy-op gate wait)                                T (hotgate)
│       ├─ cloneRootfs: cp.queue, cp.work, journal (other=), resize2fs           T (+ dirtydisk for the tail)
│       ├─ startVM: setupTAP, CH launch                                          T
│       ├─ waitGuestReady: kernel → pt-init → vsock                              T (template candidates)
│       └─ first exec                                                            T (client TTFU)
├─ Reliability (lexicographic gate)
│   ├─ failed-start (ladder exhausted, E2BIG), rejected (429/503)                G 0-in-n · P rate
│   ├─ degraded resume: disk_only fallback = RAM lost                            G (counts as failure)
│   ├─ unverified: nonce, shape, RAM sha256, clock, env, egress, process         G
│   └─ leaked                                                                    G
└─ Diagnostics: per-phase quantiles, per-boot PSI (#1575), overlap k,            D
   gate occupancy, bytes fetched, session-level tail
```

## 6. Anti-gaming for agent-produced candidates

**What the literature says about evaluators for code-optimizing agents.**
- **FunSearch and AlphaEvolve** keep the evaluator fixed and outside the search, and score each program on a
  set of inputs. FunSearch evolved bin-packing heuristics on generated instances and tested them on the
  OR1–OR4 sets. AlphaEvolve adds an evaluation cascade (cheap tests first) and several metrics. Its Borg
  heuristic (0.7 % of fleet compute recovered) was selected in a simulator built from historical snapshots,
  checked on an unseen recent test set, and chosen partly because it was interpretable [RP24][Nov25].
- **Stopwatch exploits are the documented failure in performance agents:**
  - in CUDA-L1, 32.8 % of RL kernels launched extra CUDA streams that KernelBench's timer missed, for a fake
    18× speedup [CL25];
  - METR saw o3 disable CUDA synchronization and lift the grader's precomputed answer [METR25];
  - the AI CUDA Engineer's headline speedups came partly from a memory exploit that skipped the correctness
    check [SAK25];
  - removing loophole tasks cut a reported mean speedup from 3.13× to 1.49× [LRS25].
  - Correctness-gated scoring is the field's response: KernelBench's fast_p counts only tasks that are
    correct *and* faster than p× [OSA+25]. M3 is the same exposure: work moved off the stopwatch.
- **There is no paper titled "Measuring and Mitigating Reward Hacking".** The measuring literature is
  ImpossibleBench (cheating rate = pass rate on tasks that only a test exploit can pass) [IMP25], METR's
  field reports [METR25], and monitoring work [Bak25]. Theory and scaling: proxy optimization raises the true
  reward and then lowers it [GSH23]; non-trivial unhackable proxies essentially don't exist [SHKK22].
- Fresh held-out data exposes overfitting to a reused test set [Rec19][Dwo15].

| Goodhart variant [MG18] | Platinum instance | Defense |
|---|---|---|
| Regressional (selecting on noise) | best of N noisy ratings → winner's curse | BAAB re-verify and e-LOND (both exist) |
| Extremal (out of regime) | the twin's data root is 3 % full vs prod's 83–90 %: the journal add costs 20 ms there vs 2–3 s p99 on prod, and background I/O is free | dirtydisk + stopwave; resource guardrails |
| Causal (intervening on a non-causal proxy) | local resume and clock-sync (M2) | resume_remote; phase transfer |
| Adversarial (the agent games the judge) | the SUT writes its own timing (M3); deferring work past the log line; skipping clock-sync (`pause.go:1568`) or the egress-policy re-apply on resume (`pause.go:1409`); special-casing `kortix-twin`; detecting the 8-CPU twin; slowing stops to thin churn (§3.2) | an external stopwatch; a path guard on measurement code; correctness gates; randomized templates and shapes; a churn-rate validity check; exam mutation tests |

**Controls.**
1. **Held-out workloads.** A weekly rotating pool of templates (kortix-twin, `pt-base` slim, node,
   docker-heavy) and shapes from 1c/0.5 GB to 8c/16 GB. The confirmation replication runs on a variant the
   producer never saw.
2. **Randomized exam parameters**: burst width 2–6, spacing, dirty RAM 0.5–4 GB.
3. **Exam mutation tests (canaries for the judge).** A frozen set of known-cheat patches that must score FAIL:
   - drop clock-sync;
   - skip the egress re-apply;
   - log `resumed` before guest-ready;
   - a lazy restore with a size-only check;
   - a template-name special case.
   Exam recall must be 100 %. The idea parallels ImpossibleBench, which measures how often a model exploits
   tests on tasks that can only be "solved" by cheating [IMP25].
4. **Verify gates** (§7.1, step 2).
5. **Prod canary**: one host vs a fresh baseline host, compared with sequential tests [LSS22][GS18].

## 7. Recommendation

### 7.1 OEC v4

**Objective (the only thing climbed): ΔPWS**, prod user-wait-seconds per day saved:

```
ΔPWS = Σ_phase-groups g  V_g · m_g · (r̂_g − 1)        (user-s/day; < 0 is better)
```

- V_g = prod daily volume of the ops that pass through g;
- m_g = prod mean seconds of g (7-day read, frozen per exam version);
- r̂_g = exp(the twin's HL log-shift on g in the scenario that models it), or 1 when the twin doesn't measure
  g (and that share is reported as "uncovered").

The CI comes from the per-ABBA-pair ΔPWS with exam-v3's pooled-variance machinery. A candidate claiming an
uncovered phase is routed to a CP twin or a prod canary.

| Phase group | V/day | m (prod) | Weight ≈ V·m share | Twin scenario |
|---|---|---|---|---|
| resume.fetch (L2/S3) | f_r·13,862 (f_r assumed ≈0.9; measure from `platinum.host_resume_timing`, op `stop_snapshot_fetch`) | ≈5.4 s | **≈0.79** | **new** `resume_remote` |
| resume.restore | 13,862 | ≈0.4 s | ≈0.065 | `resume`, `resume_remote` |
| create.host, busy host | ≈0.84·3,140 | ≈2.2 s | ≈0.068 | `churn` |
| create.host, overlap k≥2 | ≈0.13·3,140 | ≈2.4 s | ≈0.012 | `burst4` |
| create.host, hot gate | ≈0.03·3,140 | +8.6 s excess (pre-#1571) | ≈0.010 | `hotgate` |
| create.cp_tx | 3,140 | ≈1.5 s | ≈0.055, **uncovered** | — |
| solo | — | — | **0** | rung-1 screening only: most sensitive, least aligned [Tri24] |

**Decision rule (lexicographic, feasibility-first):**

| Step | Requirement | On failure |
|---|---|---|
| 1. Valid | Baseline verified; preflight green; achieved offered load within ±10 % of plan with `skipped_busy` = 0; Little check; client and host timing agree (median offset shift between arms < 20 ms) | INVALID |
| 2. Correct | nonce, shape, no leak (exist), plus on resume: sha256 of the dirty RAM (not its size), \|guest − host clock\| ≤ 1 s, env restored, a blocked egress destination stays blocked, a pre-stop process survives, no `disk_only` fallback; one rotating capability smoke per rating (docker run, kmod, fuse) | FAIL |
| 3. Reliable | 0 candidate failed-start / rejected / unverified where the baseline had 0 | FAIL |
| 4. Guardrails (one-sided 95 % non-inferiority) | each scenario: HL ≤ +5 % (exists) and pooled p90 ≤ +10 %. Per op: host CPU-s ≤ +10 %, disk bytes ≤ +10 %, retained disk ≤ +1 GB per template per host, RSS overhead ≤ +5 %, S3 requests per stop ≤ +10 %, stop and delete latency ≤ +10 % | FAIL |
| 5. Objective | the whole ΔPWS 95 % CI < 0 and \|ΔPWS\| ≥ 0.5 % of total prod wait; the bar is re-derived from the MDE once coverage changes | WIN / NEUTRAL |

Also report, unweighted, resource per op and the mechanism-scenario deltas.

### 7.2 What the twin needs

| Add | How | Why |
|---|---|---|
| `resume_remote` | stop → upload → evict the local stop-snap (`e10b_hotgate.arm`) → start; S3-direct now, an L2 tier when the twin gets a cache node. S3 sits in the path, so measure its A/A σ before freezing the weight; until then it takes the 3 % floor | ≈79 % of prod wait (M1) |
| `stopwave` | resume and create while N stop uploads run (open Poisson at prod's per-host stop rate, ×1 and ×3) | the 73 s resume tail; Kingman under real ρ |
| `dirtydisk` | data root filled to 85–90 % with fragmented files | journal/resize tails (35.8 % of slow-create time) were invisible at 3 % full (E11) |
| Client TTFU | exec-retry every 25 ms after the POST; the nonce must match; optional in-guest HTTP probe | the external stopwatch (M3) |
| Resource accounting | cgroup `cpu.stat` and `io.stat`, `df`, RSS, S3 counters snapshotted per block | step-4 guardrails |
| Offered-load ledger | achieved λ, schedule lag, `skipped_busy`, in-flight count | step-1 validity |
| Template/shape pool | seeded rotation | held-out (§6) |

### 7.3 Prod-canary-only metrics

| Metric | Why not the twin |
|---|---|
| L2 hit rate and fetch tier mix | capacity: 7.7 TB of cache against an ≈85 TB working set |
| CP spawn transaction | prod DB shape (69k rows, 85 % archived) and pool saturation |
| Failure rate at 0.1 % resolution | 0.1 → 0.2 % at 80 % power needs ≈23.5k ops per arm: ~7 days on one canary host |
| p99 / p99.9, session-level tail, error-budget burn | n ≥ 299 per estimate; prod has ~17k ops/day |
| Realized density, € per sandbox-hour, disk-pressure cordons per day | fleet mix, billing truth |
| Abandonment curve, segment guardrails | user behaviour and the tenant mix |
| Long-run leaks and wedges | need multi-day soaks (W3) |

### 7.4 Eight changes, ranked by expected value

| # | Change | Files | Expected value |
|---|---|---|---|
| 1 | `resume_remote` scenario; measure f_r and per-phase prod means | `suite.py` (`resume_scenario`, reuse `e10b_hotgate.arm`), `prod_tail.py` (`--weights` from `host_resume_timing`) | Coverage ≈15 % → ≈90 %; the exam starts seeing ≈79 % of prod wait |
| 2 | Score ΔPWS by phase transfer; exam-v4 with weights frozen from a 7-day read | `evalspec.py` (`score_v4`, `EXAMS["exam-v4"]`) | Ranks by user-hours per day. H-RESUME-CLOCKSYNC drops from 24 % to ≈1–2 %: the swarm stops chasing local-resume milliseconds |
| 3 | External stopwatch (client TTFU) plus a path guard: a diff touching `[perf]`, `resumed from stop-snap` or `resume_timing.go` goes to human review | `twin.py` (`one_task`), `suite.py` (`_state` → exec-retry), `propose.py`, `submit.sh` | Closes the self-timing channel (M3) before the swarm scales |
| 4 | Resume correctness gates plus an exam mutation-test set | `suite.py` (`resume_scenario`), `evalspec.py` gates, new `exam_redteam/` | Blocks the cheapest fake wins (dropped clock-sync, skipped egress re-apply, lazy restore); exam recall measured |
| 5 | Resource-per-op guardrails | `twin.py` (cgroup/io snapshot per block), `rate.py` rows, `evalspec.py` | Prices background work (E4's +7–9 GB per template per host, P6's S3 storm) that latency can't see |
| 6 | `dirtydisk` + `stopwave`; churn becomes open-loop with achieved-rate validity | `suite.py`, `twin.py` (`Churn`) | Puts ≈36 % of slow-create time and the resume stop-wave tail on the twin; removes churn's self-throttling bias |
| 7 | Twin→prod calibration ledger plus the directionality test | `rate.py` (`publish` → `calibration.jsonl`), `prod_tail.py` canary mode | After ≥8 promoted changes: per-phase R² and slope; phases that don't transfer drop out of ΔPWS |
| 8 | Held-out rotation and a transfer-gap meta-metric | `evalspec.py` (seeded parameters, template pool), `rate.py` (`queue_confirmation` on a held-out variant) | Detects overfitting to kortix-twin/4c-8G-20G. A persistently positive gap freezes that producer |

## References

Checked 2026-10-15. Where a link is not a DOI, it is the proceedings, arXiv or author page. Corrections
found during checking are folded in: Spotify's paper is arXiv-only; the NeurIPS title of [SHKK22] says
"Gaming"; [MB16] (SIGIR'16) could not be verified, so [GM22] replaces it.

**a. Metric quality and OEC practice**
- [DS16] Deng, Shi (2016). Data-driven metric development for online controlled experiments: seven lessons learned. KDD. https://doi.org/10.1145/2939672.2939700
- [DW16] Dmitriev, Wu (2016). Measuring metrics. CIKM. https://doi.org/10.1145/2983323.2983356
- [GM22] Gupta, Machmouchi (2022). STEDII properties of a good metric. Microsoft Research ExP blog. https://www.microsoft.com/en-us/research/articles/stedii-properties-of-a-good-metric/
- [DGKV17] Dmitriev, Gupta, Kim, Vaz (2017). A dirty dozen: twelve common metric interpretation pitfalls in online controlled experiments. KDD. https://doi.org/10.1145/3097983.3098024
- [KTX20] Kohavi, Tang, Xu (2020). Trustworthy Online Controlled Experiments (ch. 5 speed, ch. 6 metric taxonomy, ch. 7 OEC). Cambridge UP. https://doi.org/10.1017/9781108653985
- [KLSH09] Kohavi, Longbotham, Sommerfield, Henne (2009). Controlled experiments on the web: survey and practical guide. Data Min. Knowl. Discov. 18(1). https://doi.org/10.1007/s10618-008-0114-1
- [KDLX14] Kohavi, Deng, Longbotham, Xu (2014). Seven rules of thumb for web site experimenters. KDD. https://doi.org/10.1145/2623330.2623341
- [XCFSB15] Xu, Chen, Fernandez, Sinno, Bhasin (2015). From infrastructure to culture: A/B testing challenges in large scale social networks. KDD (LinkedIn). https://doi.org/10.1145/2783258.2788602
- [GUH15] Gomez-Uribe, Hunt (2015). The Netflix recommender system: algorithms, business value, and innovation. ACM TMIS 6(4). https://doi.org/10.1145/2843948
- [LSS22] Lindon, Sanden, Shirikian (2022). Rapid regression detection in software deployments through sequential testing. KDD (Netflix). https://doi.org/10.1145/3534678.3539099
- [GS18] Graff, Sanden (2018). Automated canary analysis at Netflix with Kayenta. Netflix Tech Blog. https://netflixtechblog.com/automated-canary-analysis-at-netflix-with-kayenta-3260bc7acc69
- [KPV17] Kaufman, Pitchforth, Vermeer (2017). Democratizing online controlled experiments at Booking.com. arXiv:1710.08217 (CODE@MIT). https://arxiv.org/abs/1710.08217
- [BME19] Bernardi, Mavridis, Estevez (2019). 150 successful machine learning models: 6 lessons learned at Booking.com. KDD. https://doi.org/10.1145/3292500.3330744
- [SAF24] Schultzberg, Ankargren, Frånberg (2024). Risk-aware product decisions in A/B tests with multiple metrics. arXiv:2402.11609 (Spotify). https://arxiv.org/abs/2402.11609
- [DXKW13] Deng, Xu, Kohavi, Walker (2013). Improving the sensitivity of online controlled experiments by utilizing pre-experiment data. WSDM. https://doi.org/10.1145/2433396.2433413
- [RHF10] Rodden, Hutchinson, Fu (2010). Measuring the user experience on a large scale: user-centered metrics for web applications. CHI. https://doi.org/10.1145/1753326.1753687
- [Tri24] Tripuraneni, Richardson, D'Amour, Soriano, Yadlowsky (2024). Choosing a proxy metric from past experiments. KDD. https://doi.org/10.1145/3637528.3671543

**b. Surrogates and Goodhart**
- [Pre89] Prentice (1989). Surrogate endpoints in clinical trials: definition and operational criteria. Stat. Med. 8(4). https://doi.org/10.1002/sim.4780080407
- [ACIK19] Athey, Chetty, Imbens, Kang (2019; journal 2026). The surrogate index: combining short-term proxies to estimate long-term treatment effects more rapidly and precisely. NBER WP 26463; Rev. Econ. Stud. 93(4). https://doi.org/10.1093/restud/rdaf087
- [FD96] Fleming, DeMets (1996). Surrogate end points in clinical trials: are we being misled? Ann. Intern. Med. 125(7). https://doi.org/10.7326/0003-4819-125-7-199610010-00011
- [CGJ07] Chen, Geng, Jia (2007). Criteria for surrogate end points. JRSS B 69(5). https://doi.org/10.1111/j.1467-9868.2007.00617.x
- [Buy00] Buyse, Molenberghs, Burzykowski, Renard, Geys (2000). The validation of surrogate endpoints in meta-analyses of randomized experiments. Biostatistics 1(1). https://doi.org/10.1093/biostatistics/1.1.49
- [MG18] Manheim, Garrabrant (2018). Categorizing variants of Goodhart's law. arXiv:1803.04585. https://arxiv.org/abs/1803.04585
- [Str97] Strathern (1997). 'Improving ratings': audit in the British University system. Eur. Rev. 5(3). https://doi.org/10.1002/(SICI)1234-981X(199707)5:3%3C305::AID-EURO184%3E3.0.CO;2-4
- [GSH23] Gao, Schulman, Hilton (2023). Scaling laws for reward model overoptimization. ICML. https://proceedings.mlr.press/v202/gao23h.html
- [SHKK22] Skalse, Howe, Krasheninnikov, Krueger (2022). Defining and characterizing reward hacking (proceedings title: "…reward gaming"). NeurIPS. https://arxiv.org/abs/2209.13085

**c. Evaluators for code-optimizing agents**
- [RP24] Romera-Paredes et al. (2024). Mathematical discoveries from program search with large language models. Nature 625. https://doi.org/10.1038/s41586-023-06924-6
- [Nov25] Novikov et al. (2025). AlphaEvolve: a coding agent for scientific and algorithmic discovery. arXiv:2506.13131. https://arxiv.org/abs/2506.13131
- [OSA+25] Ouyang, Guo, Arora, et al. (2025). KernelBench: can LLMs write efficient GPU kernels? ICML. https://proceedings.mlr.press/v267/ouyang25a.html
- [CL25] Li, Wang, Wang, Li, Shum (2025). CUDA-L1: improving CUDA optimization via contrastive reinforcement learning. arXiv:2507.14111. https://arxiv.org/abs/2507.14111
- [SAK25] Lange, Prasad, Sun, et al. (2025). The AI CUDA Engineer: agentic CUDA kernel discovery, optimization and composition. Sakana AI report, with its 2025-02-21 correction. https://pub.sakana.ai/static/paper.pdf
- [LRS25] Lange, Sun, Prasad, et al. (2025). Towards robust agentic CUDA kernel benchmarking, verification, and optimization. arXiv:2509.14279. https://arxiv.org/abs/2509.14279
- [METR25] Von Arx, Chan, Barnes (2025). Recent frontier models are reward hacking. METR blog. https://metr.org/blog/2025-06-05-recent-reward-hacking
- [IMP25] Zhong, Raghunathan, Carlini (2025). ImpossibleBench: measuring LLMs' propensity of exploiting test cases. arXiv:2510.20270 (ICLR 2026). https://arxiv.org/abs/2510.20270
- [Bak25] Baker, Huizinga, Gao, et al. (2025). Monitoring reasoning models for misbehavior and the risks of promoting obfuscation. arXiv:2503.11926. https://arxiv.org/abs/2503.11926
- [Rec19] Recht, Roelofs, Schmidt, Shankar (2019). Do ImageNet classifiers generalize to ImageNet? ICML. https://proceedings.mlr.press/v97/recht19a.html
- [Dwo15] Dwork, Feldman, Hardt, Pitassi, Reingold, Roth (2015). The reusable holdout: preserving validity in adaptive data analysis. Science 349(6248). https://doi.org/10.1126/science.aaa9375

**d. Systems performance**
- [DB13] Dean, Barroso (2013). The tail at scale. CACM 56(2). https://doi.org/10.1145/2408776.2408794
- [Ten15] Tene (2015). How NOT to measure latency. QCon SF (talk). https://www.infoq.com/presentations/latency-response-time/
- [wrk2] Tene. wrk2: a constant-throughput, correct-latency-recording HTTP benchmark (README). https://github.com/giltene/wrk2
- [HdrH] Tene et al. HdrHistogram (coordinated-omission correction APIs). https://github.com/HdrHistogram/HdrHistogram
- [SWH06] Schroeder, Wierman, Harchol-Balter (2006). Open versus closed: a cautionary tale. NSDI. https://www.usenix.org/conference/nsdi-06/open-versus-closed-cautionary-tale
- [ZMMT16] Zhang, Meisner, Mars, Tang (2016). Treadmill: attributing the source of tail latency through precise load testing and statistical inference. ISCA. https://doi.org/10.1109/ISCA.2016.47
- [Lit61] Little (1961). A proof for the queuing formula: L = λW. Oper. Res. 9(3). https://doi.org/10.1287/opre.9.3.383
- [Kin61] Kingman (1961). The single server queue in heavy traffic. Math. Proc. Camb. Phil. Soc. 57(4). https://doi.org/10.1017/S0305004100036094
- [HB13] Harchol-Balter (2013). Performance Modeling and Design of Computer Systems: Queueing Theory in Action. Cambridge UP. https://doi.org/10.1017/CBO9781139226424
- [Zho24] Zhong, Liu, Chen, et al. (2024). DistServe: disaggregating prefill and decoding for goodput-optimized large language model serving. OSDI. https://www.usenix.org/conference/osdi24/presentation/zhong-yinmin
- [Red20] Reddi, Cheng, Kanter, et al. (2020). MLPerf inference benchmark. ISCA. https://doi.org/10.1109/ISCA45697.2020.00045
- [LK14] Leverich, Kozyrakis (2014). Reconciling high server utilization and sub-millisecond quality-of-service. EuroSys. https://doi.org/10.1145/2592798.2592821
- [Lo15] Lo, Cheng, Govindaraju, Ranganathan, Kozyrakis (2015). Heracles: improving resource efficiency at scale. ISCA. https://doi.org/10.1145/2749469.2749475
- [BJPM16] Beyer, Jones, Petoff, Murphy (eds.) (2016). Site Reliability Engineering (ch. 3 Embracing Risk, ch. 4 Service Level Objectives). O'Reilly. https://sre.google/sre-book/service-level-objectives/
- [BMRKT18] Beyer, Murphy, Rensin, Kawahara, Thorne (eds.) (2018). The Site Reliability Workbook (ch. 2 Implementing SLOs, ch. 5 Alerting on SLOs). O'Reilly. https://sre.google/workbook/alerting-on-slos/
- [BHR18] Barroso, Hölzle, Ranganathan (2018). The Datacenter as a Computer, 3rd ed. (ch. 6 Modeling Costs). Morgan & Claypool. https://doi.org/10.2200/S00874ED3V01Y201809CAC046
- [Sha20] Shahrad, Fonseca, Goiri, et al. (2020). Serverless in the wild: characterizing and optimizing the serverless workload at a large cloud provider. USENIX ATC. https://www.usenix.org/conference/atc20/presentation/shahrad
- [Mar18] Maricq, Duplyakin, Jimenez, Maltzahn, Stutsman, Ricci (2018). Taming performance variability. OSDI. https://www.usenix.org/conference/osdi18/presentation/maricq
- [Dup20] Duplyakin, Uta, Maricq, Ricci (2020). In datacenter performance, the only constant is change. CCGrid. https://doi.org/10.1109/CCGrid49817.2020.00-56
- [FW86] Fleming, Wallace (1986). How not to lie with statistics: the correct way to summarize benchmark results. CACM 29(3). https://doi.org/10.1145/5666.5673
- [Smi88] Smith (1988). Characterizing computer performance with a single number. CACM 31(10). https://doi.org/10.1145/63039.63043

**e. User-perceived latency**
- [Sev05] Sevcik (2005). Defining the application performance index. Business Communications Review, March 2005. https://www.apdex.org/docs/Defining_The_Application_Performance_Index.pdf
- [Nie93] Nielsen (1993). Response times: the 3 important limits (from Usability Engineering, ch. 5). NN/g. https://www.nngroup.com/articles/response-times-3-important-limits/
- [Mil68] Miller (1968). Response time in man-computer conversational transactions. AFIPS FJCC. https://doi.org/10.1145/1476589.1476628
- [ABC14] Arapakis, Bai, Cambazoglu (2014). Impact of response latency on user behavior in web search. SIGIR. https://doi.org/10.1145/2600428.2609627
- [Bru09] Brutlag (2009). Speed matters for Google web search. Google. https://services.google.com/fh/files/blogs/google_delayexp.pdf

**f. Multi-objective decision rules**
- [Deb00] Deb (2000). An efficient constraint handling method for genetic algorithms. CMAME 186(2-4). https://doi.org/10.1016/S0045-7825(99)00389-8
- [Ehr05] Ehrgott (2005). Multicriteria Optimization, 2nd ed. Springer. https://doi.org/10.1007/3-540-27659-9
- [HLW71] Haimes, Lasdon, Wismer (1971). On a bicriterion formulation of the problems of integrated system identification and system optimization. IEEE TSMC 1(3). https://doi.org/10.1109/TSMC.1971.4308298
- [ZT99] Zitzler, Thiele (1999). Multiobjective evolutionary algorithms: a comparative case study and the strength Pareto approach. IEEE TEC 3(4). https://doi.org/10.1109/4235.797969
