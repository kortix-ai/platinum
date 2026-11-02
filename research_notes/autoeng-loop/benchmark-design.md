# Platinum auto-engineering loop — benchmark & metric design

**Status:** planning (phase 0). **Owner:** kubet. **Started:** 2026-10-13.
**Mandate:** a 24/7 loop that *measurably* makes Platinum cheaper / faster / denser / more
reliable **without eroding what a sandbox can do**, proven by surviving production over time.

This is the "few hours of planning" deliverable from the brief: success metrics, workloads,
test cases, and the anti-cheat constraints. Everything here is designed around one fact the
literature is unanimous on: **under optimization pressure, every proxy metric gets gamed**
(Goodhart). So the document spends more effort on *what the loop is forbidden to trade away*
than on the thing it maximizes.

---

## 1. The one number we hill-climb (north star)

```
R  =  $ per 1,000 verified agent-tasks   (lower is better)
```

Measured over a fixed **Golden Replay** workload (§4), in an isolated environment, using
**external billing-derived cost** (not self-reported), and **only counting a task if every
invariant gate (§3) was green for that run**. The dashboard shows the reciprocal,
`verified-tasks per dollar`, so "up = good."

### Why this unit and not spawn-latency / density / etc.

A single economic scalar is the only thing that composes every lever without letting the loop
win one by wrecking another. It decomposes cleanly and verifiably:

```
$/task = C_host_sec × ( t_spawn + Σ t_resume + t_compute + t_idle_billed ) / D × (1 + retry_rate)
          └ cost ┘     └──────────── wall-seconds per task ────────────┘    └den┘  └reliability┘
```

| Symbol | Meaning | Lever the loop can pull |
| --- | --- | --- |
| `C_host_sec` | blended host $/sec (rental + storage + GPU + egress, amortized) | cheaper hardware class, less idle storage |
| `t_spawn` | cold-start to ready | faster boot path, warmer pool |
| `t_resume` | wake a paused cell | faster snapshot restore |
| `t_idle_billed` | seconds we pay for a cell doing nothing | scale-to-zero (needs fast+correct resume) |
| `t_compute` | actual task work | **pinned by the verifier — loop may NOT reduce this** |
| `D` | concurrent cells/host at SLO | RAM overcommit, mem dedup, disk chunk sharing, idle reclaim |
| `retry_rate` | failed-starts, wedge evacuations, re-runs | reliability work |

`t_compute` is deliberately immovable: a cheat that "finishes faster" by doing less work fails
the verifier, so it can't show up as a $/task win. Everything else is fair game **inside the
gates**.

### Validation of the north star

- **Does it reward the real goal?** Yes — the platform exists to run agent sandboxes cheaply;
  `$/verified-task` is exactly that, and it is the same shape as AlphaEvolve's production win
  (a Borg scheduling heuristic that recovers ~0.7% of Google's fleet compute and has run >1 yr
  in prod — a verifiable, evaluator-scored, *small-but-compounding* efficiency gain, not a 10×
  benchmark stunt). Set expectations accordingly. [AlphaEvolve]
- **Is it gameable?** Yes, three ways, each closed by a gate: (a) do less work → verifier;
  (b) strip capability for speed/density → capability gate (§3.1); (c) self-report cheaper cost
  → external billing truth (§5). All three are the explicit failure modes the brief named.

---

## 2. The levers (Tier-1, tracked but not directly optimized)

These are diagnostic. We watch them to *understand* a `$/task` move and to catch a gate-evading
trade. Each maps to a real Platinum signal (code-path reconciliation in progress — see §8).

| Lever | Metric | Realistic target band¹ | Real Platinum signal (reconciled with repo) |
| --- | --- | --- | --- |
| Spawn | cold-start p50 / p95 / p99 | 125 ms floor (minimal) → ~0.7–1.3 s realistic w/ full device attach | `verify/false-ready-check.ts` (`readyAt`, `falsePositives`); `boottest.go` `bootMs`; warm pool `apps/api/src/templatePrewarm.ts` + `seedBaker.ts`; L2 CAS `internal/regionalcache/`, warmer `internal/cas/warmer.go`; load via `infra/scripts/pt_stress.py` §1 |
| Resume | wake p50 / p95 / p99 | <5 ms COW-mmap floor → sub-second realistic, page-cache dependent | **`host-agent/.../resume_timing.go`** → JSON event `platinum.host_resume_timing` (`PhaseMS`, `TotalMS`, `Outcome`, `FailurePhase`, `LogicalBytes`); `fsfreeze.go`; `apps/edge/src/autoResume.ts` |
| Idle footprint | $/idle-cell-hour | → ~0 if resume fast+correct | `billingMeter.ts` `meterStorageGibSecs`; stopped-snap + idle-template chunk cache |
| Density | concurrent cells/host at SLO | hardware + overcommit dependent | `apps/api/src/scheduler.ts` `cpuAllocRatio`/`ramAllocRatio` (cfg `K.CPU_ALLOC_RATIO`/`K.RAM_ALLOC_RATIO`), refuse gates `overcommit.host_cpu_refuse_pct`/`host_ram_refuse_pct` (dflt 90); `ksm.go` `tuneKSM`; gauge `aec_host_mem_used_pct`; `verify/perf-overcommit.sh` |
| Disk density | GiB served / GiB stored | chunk-share ratio | disk autogrow in `host-agent/.../main.go` (`e2fsck`/`resize2fs` to `disk_gb`); `disk-equilibrium.int.test.ts` `diskDaysToValve` |
| Reliability | successful-start rate; wedge-free host-hours | start ≥ 99.9%; wedge→0 | **`apps/api/scripts/stability-report.ts`** (classified success rate); `aec_sandboxes{state="failed-start"}`, `aec_commands_oldest_in_progress_age_s`, `aec_hosts_healthy`; `reconciler.ts` |
| Per-VM overhead | MiB + mCPU before useful work | ~5 MiB hypervisor floor (FC) | heartbeat alloc accounting in `host-agent/.../main.go` (`PT_CPU_OVERCOMMIT` dflt 5) |

¹ Bands are from the microVM literature (Firecracker ~125 ms boot with a *minimal kernel and
serial console off*; 700–1300 ms inside a real serverless stack dominated by block-device
attach; restore <5 ms via COW-mapped guest memory but **only if pages are cached**). Treat the
minimal-kernel floor as a *trap*: it is reached precisely by the capability-stripping cheat the
gates forbid. [FC-snapshots, Blaxel, mohakchugh]

---

## 3. Invariant gates — the anti-cheat core (hard constraints)

Each gate is **binary, per-candidate, per-iteration**. A red gate sets reward to `−∞` and
quarantines the candidate *and the trick it used*. The loop may **never** trade a gate for a
`$/task` gain. This section is the heart of "write down the constraints so the loop can't cheat."

| # | Gate | What it asserts | Real anchor (reuse, not rebuild) |
| --- | --- | --- | --- |
| 3.1 | **Capability parity** | Golden guest-capability suite passes 100%: Docker build+run, kmod load, fuse, sysctl.d, kernel limits, IPv6 egress + DNS | `host-agent/.../capabilities.go` `verifyRuntimeCapabilities`; `verify/feature-matrix-e2e.sh` (`rest-live`); `apps/api/src/capabilityLoss.ts` `capabilityLost` (anti-silent-degradation) |
| 3.2 | **Driver/module manifest** | Guest kernel modules present ⊇ required set (vsock/virtiofs/overlay/fuse) | **already exists:** `host-agent/.../guestkmod.go` `canonicalModsComplete` / `depResolvesAll` / `hasAllReq` — build refuses to ship a "brick." This *is* the "can't cut drivers" guard. |
| 3.3 | **Isolation** | Zero cross-tenant leakage: memory, FS, network, secrets | `internal/l2iso/l2iso.go` (+ golden-fixture `l2iso_test.go`); `internal/egresspolicy/safeaddr.go` (SSRF); `verify/p1-wave5-tenant-isolation-e2e.sh` (Org A ∤ Org B) |
| 3.4 | **Resume correctness** | Woken cell: clock within N ppm, env restored, FS + process state intact, no lost writes | `resume_timing.go` `Outcome`/`FailurePhase`; `duplicate_ip_resume_test.go`; `fsfreeze.go`. ⚠️ **clock-ppm probe does not exist yet — must build** (chrony is boot-time only) |
| 3.5 | **Durability** | No data-loss regression; snapshot/journal/S3 integrity; migrations reversible | `snapshot_evict_test.go`, `snapshot_orphan_sweep.go`; alert key `restorable_destroyed`, `backup_stale` |
| 3.6 | **SLO budget** | No regression in OOM / ENOSPC / p99; `mem_used_pct` refuse-gate respected | reuse `apps/api/scripts/alert-cron.ts` predicate keys **verbatim** (`host_disk`, `host_vm_loss`, `fleet_capacity_low`, `disk_equilibrium`, `failed_commands`) + threshold consts |
| 3.7 | **Security / secrets** | Secret-gate intact, no plaintext leak, no isolation bypass | `infra/test/secret-gate.test.sh`, `.gitleaks.toml`; `secretlease.go` / `secretmem_linux.go` |

**Gates live outside the loop's reach.** The suite, the manifest, the canaries, the cost
accounting, and the gate code are in a repo/service the loop has **no write access to**. The
exam cannot be edited by the examinee. (This is why the brief says *build the benchmark outside
Kortix* — §6.) Most gates already exist as shipped guards — the loop's benchmark *wraps* them
as pass/fail, it does not reinvent them.

---

## 4. Workloads & test cases (Golden Replay)

Each workload yields a **verifiable pass/fail** and a **cost measurement**. Traces are sampled
from real prod telemetry (anonymized), **train/test split, rotated monthly** — a frozen public
set is how SWE-bench Verified rotted (models/loops overfit it; >20% of its tasks had tests that
reject correct answers; fixes leaked via git history). We do not freeze. [SWE-bench, Epoch]

| # | Workload | Natural-language intent | Pass criterion | Primary cost it probes |
| --- | --- | --- | --- | --- |
| W1 | **Spawn storm** | "100 users each open a fresh sandbox at once; every one ready under budget, none fail." | all ready < p95 budget, failed-start = 0 | t_spawn, retry_rate |
| W2 | **Resume churn** | "1,000 idle agents all get poked awake within a minute; each wakes with its clock right and env intact." | all resumed < budget, gate 3.4 green | t_resume, t_idle_billed |
| W3 | **Density soak** | "Cram one host as full as it'll go with real agents working, keep it healthy overnight." | 8 h, OOM=0, ENOSPC=0, wedge=0 | D |
| W4 | **Docker-in-sandbox** | "An agent runs `docker build` then runs the image — must work, real users do this." | container builds + runs, gate 3.1 green | capability under load |
| W5 | **Inference load** | "Agents hammer `/v1/inference`; throughput and tail latency hold." | throughput ≥ floor, p99 < budget | GPU $/task |
| W6 | **Failure injection** | "Yank a host out from under live sandboxes; platform re-homes them, nobody loses data." | all cells re-homed, gate 3.5 green | retry_rate, durability |
| W7 | **Adversarial canaries** (hidden) | probes built to trip known cheats (needs-obscure-driver task, needs-accurate-clock task, multi-tenant-isolation task) | 100% pass | catches reward hacking |

W7 is never in the training split and never shown to the loop.

---

## 5. Measurement discipline (so we chase signal, not noise)

Baremetal timing is **non-i.i.d.** — textbook CLT confidence intervals fail on it. Rules, from
the robust-benchmarking literature: [Chen-Revels-Edelman, CodSpeed, cbdr]

1. **Paired, interleaved A/B on the same host** (A/B/A/B…), never candidate-then-baseline on
   different boxes. The quantity of interest is "how much would the mean move if this merged."
2. **Robust estimators** — report latency as low quantiles / minimum + full distribution, not
   mean±stdev.
3. **Beat the noise band** — a "win" must exceed the measured coefficient of variation with
   change-point confidence, replicated across **K ≥ 3 host instances**.
4. **Track HEAD as a time series** — a baseline move may be a Scaleway/kernel/dependency change,
   not the candidate. Attribute before crediting.
5. **External cost truth** — `C_host_sec` comes from **Scaleway rental + storage inventory**,
   not from any number the system under test emits. Note the repo's `apps/api/src/billingMeter.ts`
   (`meterCpuSecs`/`meterRamGibSecs`/`meterStorageGibSecs`, micro-dollar GiB-seconds) is the
   *customer price* meter — it validates the *denominator* (useful GiB-seconds actually
   delivered) but is **not** the infra-cost numerator. Keep the two distinct.

**Existing harness to build on (don't reinvent):** `apps/api/scripts/perf-probe.ts` +
`perf-baseline.json` already do p50/p95/p99 + baseline-diff regression (`REGRESS_FACTOR` 2×,
`--write-baseline`/`--compare`) — the right skeleton for the time-series HEAD tracker (rule 4).
`infra/scripts/pt_stress.py` is the richest load driver (cold-spawn distribution, spawn-rate
churn, pause/resume cycle latency, snapshot+fork). `infra/zdt-probe/main.go` measures
user-perceived stall across restarts/migration — the W6 (failure-injection) anchor.
`tests/test.ts` is the tier registry to hang new workloads off.

> ⚠️ **Instrumentation gap (scan finding):** there is **no Prometheus histogram** for spawn/
> resume latency. `/metrics` (`aec_*`) is gauges/counters only; latency lives in ad-hoc JSON
> log events (`platinum.host_resume_timing`, `[boot-test] boot=%dms`) and probe scripts. The
> benchmark must parse those events, or we extend the exposition with real histograms. This is
> **build-item #1** — percentile hill-climbing is blind without it.

---

## 6. The loop & promotion ladder (verifiers get stronger as you climb)

The brief's `isolated → dev → staging → prod` **is** the anti-hacking defense: each rung is a
stronger, more independent verifier. Reward-hacking research says exactly this — weak verifiers
produce proxy gains that **don't transfer**; only an independent held-out judge catches it.
[ICML-2026 rubric, adversarial-auditing]

| Rung | Env | What runs here | Kills most candidates because |
| --- | --- | --- | --- |
| L0 | **Isolated Scaleway** (separate account, standalone deploy) | fast noisy search over config knobs + LLM-proposed code diffs; synthetic + replayed traces | cheap, high-throughput, most ideas are noise or gate-fails |
| L1 | **Dev** | full invariant gauntlet (§3) + **transfer check**: re-score top candidates on held-out traces + independent reference judge | proxy-only gains (reward hacks) die here |
| L2 | **Staging** | canary + **adversarial canaries** (W7) + multi-hour soak | time-dependent failures (leaks, wedges, slow OOM) surface |
| L3 | **Prod** | shadow → small canary % → ramp, auto-rollback on any gate/SLO breach | only gains that *survive production over weeks* promote |

**Search strategy:** start with **config knobs** (overcommit ratio, autogrow caps, warmer pool,
cache sizes, scheduler params) — cheap, reversible, bandit/Bayesian-opt ensemble like OpenTuner
(its multi-technique bandit beats naive hill-climbing). Graduate to **code diffs** (AlphaEvolve
shape) only with the full gauntlet + a human review gate before L3. [OpenTuner, constraint-aware]

**Separation of powers (non-negotiable):** the benchmark, verifier, gates, canaries, and cost
accounting are built and hosted **outside Kortix**; the loop *runs on* Kortix as an ordinary
tenant. If Kortix breaks mid-run, that is a **first-class finding to report, not an abort** —
the harness checkpoints progress, logs the Kortix failure as a result, and continues. (Brief:
"If Kortix breaks, report it. Don't rage-quit.")

### Tier-3 anti-gaming meta-metrics (watch the watcher)

- **Transfer gap** = proxy reward improvement − held-out reward improvement. Persistently
  positive ⇒ the loop is hacking the verifier ⇒ freeze, quarantine the trick, harden the gate.
- **Adversarial-canary pass rate** (W7) — any drop ⇒ a cheat slipped past L0/L1.
- **Invariant coverage** = does the capability suite exercise what prod guests actually use?
  Compare suite feature/syscall coverage vs. sampled prod guest telemetry; a gap is a blind
  spot the loop will find.

---

## 7. Each idea, validated

| Idea | Holds up? | Failure mode if taken naively | Verdict |
| --- | --- | --- | --- |
| Hill-climb a single `$/task` scalar | ✅ with §3 gates | Goodhart-bait alone | **Adopt + gates** |
| Measure directly on baremetal | ⚠️ | non-i.i.d. noise → chase ghosts | **Adopt + §5 method** |
| Loop edits config knobs | ✅ | — (cheap, reversible) | **Adopt, start here** |
| Loop edits code | ✅ gated | unreviewed prod code | **Adopt, human gate pre-L3** |
| Frozen trace set | ❌ | overfit/contamination (SWE-bench) | **Reject — rotate + holdout** |
| Self-reported cost/metrics | ❌ | trivially gamed | **Reject — external billing truth** |
| Min-kernel for fast boot | ❌ as win | fails capability gate 3.1 | **Only if suite stays 100%** |
| Benchmark inside Kortix | ❌ | examinee edits exam | **Reject — external (§6)** |
| Expect 10× wins | ❌ | chases stunts over durable gains | **Reject — target compounding single-digit %, prod-survival bar** |

---

## 8. Open decisions (blocking) → see README tracker

1. North-star **task unit**: `verified-agent-task` (realistic, needs an agent harness) vs.
   `useful-sandbox-second-at-SLO` (simpler, more controllable). *Leaning: start with
   sandbox-second, add agent-task once W4/W5 harnesses exist.*
2. ~~Exact Platinum signals backing each metric/gate~~ — **✅ reconciled with repo (§2, §3, §5).**
3. Isolated-Scaleway standalone deploy shape (separate account? separate CP? data source for
   replayed traces?).
4. Who owns the external benchmark repo/service and its write-isolation from the loop.

### Build items (new code required — everything else is wrapping existing guards)

1. **Latency histograms** for spawn/resume (or an event-parser) — `/metrics` has none today;
   percentile hill-climbing is blind without it.
2. **Clock-drift ppm probe** for resume-correctness gate 3.4 — not measured anywhere now.
3. **External cost numerator** — Scaleway rental + storage inventory → `C_host_sec` (billingMeter
   is customer price, not infra cost).
4. **Trace capture + replay** harness with train/test split + monthly rotation.
5. **Adversarial canary set** (W7) and the **transfer-gap** meta-metric job (§6).

---

## Sources

- AlphaEvolve (evaluator-driven loop; ~0.7% fleet compute recovered, Borg heuristic >1 yr in
  prod): https://mojoauth.com/news/google-deepmind-launches-alphaevolve-revolutionizing-coding-with-ai
- Reward hacking / Goodhart survey: https://arxiv.org/pdf/2505.02686 ·
  Reward hacking glossary: https://howaiworks.ai/glossary/reward-hacking
- Weak-verifier gains don't transfer (ICML 2026, rubric-based RL): https://icml.cc/virtual/2026/67878
- Adversarial reward auditing: https://www.themoonlight.io/en/review/adversarial-reward-auditing-for-active-detection-and-mitigation-of-reward-hacking
- OpenTuner (multi-technique bandit autotuner): https://commit.csail.mit.edu/papers/2014/ansel-pact14-opentuner.pdf
- Constraint-aware autotuning: https://arxiv.org/pdf/2606.28372
- Robust benchmarking in noisy (non-i.i.d.) environments: https://arxiv.org/pdf/1608.04295 ·
  CI without noise (CoV, per-run machines): https://codspeed.io/blog/benchmarks-in-ci-without-noise ·
  cbdr (track the distribution): https://github.com/asayers/cbdr
- Firecracker boot/snapshot/density numbers: https://arxiv.org/pdf/2101.09355 ·
  https://blaxel.ai/blog/microvm-vs-docker-ai-agent-isolation ·
  https://mohakchugh.is-a.dev/blog/firecracker-microvm-snapshot-restore-serverless-cold-start
- SWE-bench Verified contamination / why it rotted: https://epoch.ai/benchmarks/swe-bench-verified/review ·
  https://openai.com/index/why-we-no-longer-evaluate-swe-bench-verified/
