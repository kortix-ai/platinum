# Platinum bench — the live benchmark, observability and control loop

Read this before touching the bench. Design rationale lives in
[FRAMEWORK.md](FRAMEWORK.md), [benchmark-design.md](benchmark-design.md) and
[RED-TEAM.md](RED-TEAM.md); this file is how the running system works.

## Topology: control on prod, load on the bench

```
 prod Platinum (api.platinum.dev)                 isolated Scaleway project "platinum-bench"
 ┌─────────────────────────────────────┐          ┌──────────────────────────────────────────┐
 │ sandbox sbx_01M4VPT5H44XHDSNBHHFN6JXHW│  HTTPS   │ pt-bench-cp  78.232.61.137  (DEV1-L)     │
 │  benchloop.py   control loop ───────┼─────────▶│  control plane :3000 + Postgres          │
 │  benchboard.py  panel :8080         │  /v1 API │  systemd platinum-bench-cp (MemoryMax 5G)│
 │  ascent/        optimizer SDK       │  /metrics│                   │ vsock-rpc :18048     │
 └──────────────┬──────────────────────┘          │                   ▼                      │
                │ *.sbx.platinum.dev               │ pt-bench-em  62.210.91.135 (Elastic Metal)│
                ▼                                  │  host-agent + cloud-hypervisor microVMs   │
   https://8080-01m4vpt5h44xhdsnbhhfn6jxhw         │  S3 CAS: platinum-bench-cas (key@project) │
        .eu-west.sbx.platinum.dev  (basic auth)    └──────────────────────────────────────────┘
```

The two halves are deliberately on different infrastructure: the bench is
built to be driven until it breaks, and the loop that watches it has to survive
that. Nothing destructive ever runs against a customer lane.

## Improvement and qualification history

[`improvement_history.jsonl`](improvement_history.jsonl) is the append-only,
git-versioned journal of shipped fixes, observed component improvements and
explicitly unqualified experiments.
It is separate from the evaluator leaderboard and `ship.py`'s operational
Production rollout state. Adding a journal entry cannot authorize a rating,
promotion, rollout or certified `WIN`.

Each line records a stable ID, improvement kind, exact source/main commits,
PR and Development deployment receipts, before/after behavior, scoped
correctness proof, workload, metrics and qualification limits. Correctness,
measurement and presentation fixes have no invented speedup. Unshipped trials
keep release fields null, metrics empty and qualification blocked; publishing
their source/raw is not a product release or a win. The initial backfill contains
eleven improvements from PRs #1899–#1902, not eleven independent experiments.
The next two entries retain PR #1905's historical-evidence authority repair and
complete Worker/version enumeration under competing load. Their artifact
includes the failed-before observations, fixed-load proof, cleanup checks,
exact-main Development rollout and live panel readback. These are scoped
correctness/measurement repairs, not speedups or fleet qualification.
Five further entries retain PR #1914's Worker read-error, native timestamp and
storage protocol repairs, cancellation-oracle fix and executable Worker load
flow. Its [release proof](improvement-evidence/2026-10-23-worker-load-release.json)
records canonical PR/main checks, both exact-source Development nodes and
fresh public plus authenticated smoke. None invents a speedup.
The nineteenth entry records PR #1916's sparse live Worker-association index,
with unchanged query semantics. Its [release proof](improvement-evidence/2026-10-23-worker-index-release.json)
retains 30/30 PR and 17/17 actual-main green contexts, both exact-source Dev
control planes, and the source-only reader/browser/cleanup receipts.
The governing V3 raw evidence retains 4,000 exact HTTP checks and 800 separate
RETURNING/SELECT mutation checks at fixed 100 HTTP/s and 20 mutations/s.
Matched scheduled-arrival p95 pairs are A1/B1 5594.071708/5.543275999999423 ms
and A2/B2 5550.683331/5.515282999999727 ms, not a pooled primary.
This is owned local HTTP/DB scope with warm storage-list cache and fixture AuthCtx,
not public auth/rate-limit, guest, fleet, global-score or Production qualification.
V1/V2 remain unaccepted; all raw receipts remain. Darwin native Bun 1.4.2's
framing limitation remains unresolved, and frozen C8 is unchanged.
Entries twenty and twenty-one retain PR #1918's correctness-only descriptor
disposal and bucket-qualified deletion-audit repairs, with empty metrics and
no invented speedup. Shared CAS/same-key other-bucket bytes survive; unknown
historical bucket/descriptor fields remain NULL and prior audit events immutable.
The [release proof](improvement-evidence/2026-10-24-purge-correctness-release.json)
binds 30/30 PR and 17/17 actual-main green checks to both exact-source Dev
control planes and the tested API subtree. Actual release audit153 upgrades
main152; the genuine earlier unpublished audit154 observation is not relabelled.
Local PostgreSQL/MinIO raw retains three invalid setups, 68 independent final
key oracles and producer-asserted 160/120 aggregate counts, not per-operation raw.
Final release proof retains 47 API/12 catalog checks with zero skipped,
all 37 operational migrations first/reapply, exact child preservation and
46 audit rows until owned database destruction; its PG smoke claims no S3 cleanup.
Untimed parent-FK code/index metadata and invalid performance V1/V2 did not ship.
The live aged-tombstone/storage-disposal human flow remains BLOCKED on dedicated
QA credentials/fixture: no personal or Production fallback, guest/fleet/global
qualification, Darwin Bun 1.4.2 repair or frozen-C8 rescore.

Entries twenty-two and twenty-three retain PR #1922's qualified parent-FK
DELETE-component improvement and Inter web-build repair.
Its [release proof](improvement-evidence/2026-10-24-purge-parent-fk-release.json)
binds 33/33 PR and 31/31 actual-main checks to both exact-source Dev control
planes, three additional conservative host-rollout readbacks and the READY
Development web alias. Direct live web navigation remains Vercel-SSO protected;
the same tracked font/layout source was production-built and exercised locally.
The [governing experiment](improvement-evidence/2026-10-24-purge-parent-fk-v3/result.json)
retains all native-precision oracles and losslessly reconstructed raw epochs.
Its five-second windows contain a two-second write burst, not continuous load.
Writer p95 increased within the registered guards; no all-latencies-lower,
public-API, S3, guest/fleet or statistical/global WIN is claimed.
The licensed, full-coverage Inter fix has no timing metric or web-speed claim.

The subsequent [native purge boundary proof](improvement-evidence/2026-10-24-purge-native-integration.json)
adds a real-transaction regression for strict 30/90-day microsecond cutoffs,
restored billing floors and immutable deletion history. Final main154 source
passes all 12 retention checks without the proposed deleted-at index. Its
separate exported-purge smoke preserves native timestamps and bigint
`9007199254740993`, exact child/held rows and prior audit events.
Earlier candidate-source 67 passing checks are separately scoped, not added
to those 12 as unique tests.

Both optimization attempts remain unqualified: V4's final evaluator could not
subtract native PostgreSQL bigint strings; fresh V5 stopped at A2's fifth
window when one write dispatched 121.476 ms late against the unchanged
100 ms limit. All 9,000 observed mutations and original failures remain
losslessly retained. Fresh integer-budget controls cover exact/+1-byte limits
without floating admission or claims of huge physical allocations. The index
was removed, no timing receives credit, and no missing samples are inferred.

Entry twenty-four retains this coverage contract with empty metrics. The
[release receipt](improvement-evidence/2026-10-24-purge-native-release.json)
binds 26 successful PR checks and main's 23 successful checks plus one
source-authorized informational coverage-report skip to both exact-source
Development control planes, authenticated smoke and fresh public TLS checks.
The skipped push-only report is not counted as a passed test. Hosts, web and
routing are unchanged; no Production promotion or impact is claimed.

Entry twenty-five records native CI fixture and admission integrity, not a
speedup. Its [release proof](improvement-evidence/2026-10-24-ci-fixture-release.json)
binds 25 green PR checks with no skips/cancellations and main's 25 green checks
plus one informational report skip to the exact configured Development CP.
Fresh canonical-schema billing/ownership checks pass 17/17; 127 CI regressions
and 24 workflow-transition observations are separately scoped. A retained
foreign-row control still fails the unchanged global billing verifier.
Host rollout was not source-required or qualified; the earlier #1926 host-gate
failure remains preserved. Live QA, Darwin framing and fleet qualification
remain blocked or unproven; metrics stay empty and frozen C8 is not rescored.

Entry twenty-six fixes discrete load-evidence integrity. Fractional primary
progress and boolean final ownership cannot qualify work or cleanup. The
synthetic inventory control incorrectly credited 549 definitions before; it
credits zero after. That is detector proof, not a live bank pass. The owning
harness passes 459 tests; a real local producer/socket smoke completes 52
controlled rounds and shuts down both threads. Its
[release proof](improvement-evidence/2026-10-24-discrete-load-release.json) binds
25 green PR checks and main's 10 successes plus one informational coverage skip.
No CP/host deployment is source-required; API/edge trees and the live Development
source remain unchanged. QA recording remains blocked; timing metrics stay empty.

Entry twenty-seven preserves native inventory experiments that did not qualify.
V1 failed its writer guard and was removed; same-source controls failed timing
precision. Bounded native Linux could not sustain the unchanged offered load.
The [qualification record](improvement-evidence/2026-10-24-native-list-qualification.json)
links lossless raw/source archives, every failed setup and exact owned cleanup.
No query code, speedup or score shipped. Frozen C8 bytes remain unchanged.
The [class-aware replay](improvement-evidence/2026-10-24-native-list-history-replay.py)
checks every evidence reference without turning UNQUALIFIED into PASS.

Entry twenty-eight keeps the original host-command trial unqualified: its final
control exhausted bounded PostgreSQL storage after 66 of 72 samples. The
[original record](improvement-evidence/2026-10-24-host-command-native-coverage.json)
retains failed/partial data and the withdrawn source; it authorizes no release
or optimization credit.

Entry twenty-nine records PR #1937's host-local row-locking scan. A separately
approved, fresh WAL-bounded cohort passed all six conditions and 72 samples,
with unchanged comparison guards and explicit checkpoint/headroom settings.
The [work record](improvement-evidence/2026-10-24-host-command-query-work.json)
retains logical buffer counters, complete plans, native overlap invariants and
the deliberately failing cap mutant—not a latency, writer or fleet WIN. Its
[release proof](improvement-evidence/2026-10-24-host-command-release.json)
binds exact PR/main checks, the configured Development node's source version,
fresh public TLS reads and executed authenticated smoke. Global score stays null.

`improvement-evidence/` retains content-hashed raw samples, comparison/fixture
sources, correctness observations and release receipts. Timing improvements
retain raw durations so their p95 can be recomputed; logical query-work
improvements retain complete plans and counter samples instead.
The raw `.tar.gz`/`.tar.xz` bundles (168 MB, 37% of every checkout) left the
tree on 2026-12-14; their manifests keep the hashes, and
`git show 55dd9937e:research_notes/autoeng-loop/improvement-evidence/<file>`
restores one.
Failed guards and invalid producer attempts remain alongside the accepted
experiment. Machine-local paths inside captured receipts are historical
metadata, not the sole evidence location. Journal evidence paths are relative
to the repository root, with SHA256 and JSON Pointer selectors.

Append new results after verifying their evidence. Record later corrections
or retractions as new entries referencing the earlier ID; do not rewrite an
old observation to make it pass. Keep statistical certification, live/fleet
qualification and measured Production impact explicit. A verified
Development deployment is not Production impact, and a local component
improvement does not repair unrelated historical failures.

### Scoped Worker association experiment

The [index evidence](improvement-evidence/2026-10-23-worker-association-index.json)
retains every A/A and ABBA arrival, exact independent mutation readbacks,
production-handler oracles, plans, programs and audited cleanup. V3 verifies
4,000 HTTP responses and 800 mutations including calibration. V1's incomplete
cleanup and V2's SQL-completion-only load attestation remain explicitly
unaccepted, with their original samples.

The runtime-cell index cannot cover these broader association predicates;
production queries and their mixed-runtime results stay unchanged. See
[UPGRADE.md](../../UPGRADE.md) for the concurrent migration and paired timings.
This is a sparse synthetic workload with a warm storage-list cache and a
saturated reference, not unsaturated latency, association-churn or fleet
qualification. The benchmark score remains null.


### Rejected cold Worker inventory experiment

The [paired result](improvement-evidence/2026-10-23-worker-inventory-result.json)
retains the source snapshots, 144 target timings and 5,880 competing-load
cycles. All six admitted cohorts passed exact-row, byte, metadata, delivery
and cleanup gates. The rolling-reader candidate was removed:

| Scoped p95, ms | Reference | Rejected candidate | Acceptance |
| --- | ---: | ---: | --- |
| Cold inventory component | 612.435 | 639.442 | At least 5% lower |
| Competing storage/DB cycle | 63.793 | 184.284 | At most 81.741 |

The score is null. This is not HTTP latency, a statistical WIN or fleet
qualification. Both rejected generator configurations remain in the
versioned plans: late delivery and exhausted slots never earned timing
credit. The admitted setup preserves the offered rate and byte count,
preallocates sufficient independent slots, and verifies fresh payload
revisions without relaxing the original delivery deadline.

### Worker and native-inventory correctness under load

The [governing correctness evidence](improvement-evidence/2026-10-23-worker-load-correctness.json)
retains failed-before observations, exact returned membership and timestamps,
independent load checkpoints, fault-detector outcomes and cleanup readbacks.

| Consumer-visible defect | Before | After |
| --- | --- | --- |
| Worker storage errors or corrupt JSON hidden as missing state | 7 wrong HTTP outcomes | 0 |
| Native microsecond timestamps lost before regional pagination | 12 failing inventory walks | 0 |
| Observed wrong bytes or HTTP 429 erased by cancellation | Cancellation-only result | Original failure retained |
| Direct compressed storage LIST response | `ZlibError` | Exact scoped listing and bytes |

Final real HTTP/S3/PostgreSQL Worker lifecycle proof passed the healthy flow
and rejected all seven fault cases while two independent lanes completed
1,024 byte-verified 256-KiB cycles. Every case overlapped load and independently
verified cleanup. This exercises API/storage lifecycle, not guest execution.

The permanent timestamp fixture also binds its six-digit input through text:
the driver's inferred timestamp serializer otherwise rounds it through `Date`
before PostgreSQL can store it. Failed fixture assertions and the real binding
diagnostic are retained; expected timestamps and order checks were not weakened.
These are local correctness observations, not a benchmark score or a certified
performance WIN. Journal entries require separate source and deployment proof.


## The eval: one exam, any candidate, one leaderboard

Three parts, kept apart on purpose (FRAMEWORK.md §2: the loop cannot edit its own exam).

| part | what | files |
| --- | --- | --- |
| **Exam** (the judge) | Fixed scenarios under prod-shaped load, a twin validity preflight, stats, one scorecard. Versioned: scores compare only within one version. | `evalspec.py` |
| **Candidates** (the contestants) | Anything that makes a change: an agent swarm, the Codex proposer, a human PR, a branch, a config. Each one is a host-agent binary plus env flags plus CP config, rated against a baseline. | `submit.sh`, `propose.py`, `swarm.py` |
| **Runner + leaderboard** | Interleaves ABBA blocks of baseline vs candidate on the twin, scores them with the exam, and publishes `leaderboard.json`. The panel shows it as the EVAL LEADERBOARD card. | `rate.py`, `benchboard.py` |

### Current source contract: exam-v7

The objective and fixed exam-v5 weights are unchanged. Evidence admission is stricter:

- A/A calibration uses identified, timestamped, same-build/same-kernel records in disjoint pairs. Replayed records and source runs used by the scored trial cannot supply calibration degrees of freedom.
- A trial starts at block zero, follows ABBA or BAAB, and carries one trial identity plus paired correctness evidence. Both arms must occupy both positions before a WIN. Client confirmation resamples complete block pairs, not correlated requests within a burst.
- Every rating owns exclusive arm outputs, a unique ledger and a frozen calibration snapshot. Publication checks their SHA256 digests, fingerprints and stopping decision. Rescore reads that evidence, never a later successful arm file or the current quarantine.
- An observed correctness failure stays FAIL even when timing or other evidence is invalid. Rerating identical captured code/configuration cannot erase a known correctness failure; changing a display name, ref or path is not a new candidate. Captured binary fingerprints remain the existing truncated MD5, not cryptographic attestation.
- `evalue` is unavailable: variance estimated from A/A and candidate observations is not a justified fixed Gaussian null bound. No current online-FDR discovery is authorized by those estimates; a replicated WIN is not an FDR-significant discovery.

These are repository contracts, not new live A/A calibration or a bench-service deployment. Record identities reject known reuse; they cannot prove unforgeable provenance or arbitrary serial independence. The dated results below retain their original exam semantics.


**The statistics base layer (exam-v3, 2026-10-15).** See [stats-toolbox.md](stats-toolbox.md) for the cited research and an A/A replay of 126 prod-vs-prod ratings.

| layer | method | measured |
| --- | --- | --- |
| Score | Hodges-Lehmann shift of log latency per ABBA block pair. Bursts count as one unit per burst; resume uses the host's own timing. | A/A score sd 0.97% → **0.217%** |
| Uncertainty | 95% CI: the rating's pair variance pooled with the suite's A/A history (Qn scale, ν0 dof). A scenario without A/A history gets its own variance, with a 3% floor. | A/A CI covers 0 in **96.0%** |
| Verdict | **WIN:** ≥1% and the whole CI faster. **FAIL:** a scenario >5% slower with its CI above 1. **INVALID:** a baseline failure or a drifted twin. | A/A: 126/126 NEUTRAL |
| Twin time | Sequential early stop: O'Brien-Fleming looks per pair, non-binding futility, no early FAIL. | A/A **1.0** pairs; 2% faster 1.6; ≥3% ~1.0 (~1.6× ratings/day) |
| Winner's curse | A WIN is **CONFIRMED** only after a fresh BAAB replication ≥3 h later. The reported speedup is precision-weighted across both stages. | — |
| Stream FDR | A per-rating e-value (grid mixture). Replications are tested with **e-LOND** at 5%. Never e-BH on a growing board. | 200 null replications → 0 discoveries |
| Regression watch | **CUSUM** in the suite: frozen reference, k=0.5σ, h=5σ, alongside the one-shot gate. | 0 false alarms; a sustained +1% solo is flagged in ~12 h |

Still to build:
- the power/allocation planner: units per scenario, Neyman allocation;
- twin→prod calibration: an errors-in-variables fit of prod effect on twin effect over promoted PRs. The first points are #1566, #1571, #1588 and #1589 once they ship.

**What we optimize (exam-v2/v3 weights).** The time a prod user waits for a sandbox, weighted by how prod's requests arrive (24 h, 2026-10-14/15):

| scenario | weight | why |
| --- | --- | --- |
| resume | 0.45 | 13,862 starts/day vs 3,140 creates. Down-weighted from 0.82 because the twin resumes from its local snapshot and doesn't model prod's cross-host S3 fetch. The exec must find 2 GB of guest RAM intact, so a cold boot can't pass. |
| churn | 0.30 | nearly every prod create runs next to background backups, archives and saves |
| solo | 0.12 | 87% of creates are alone on their host |
| burst4 | 0.08 | 13% overlap another create on the host |
| hotgate | 0.05 | ~3% of creates, but 23% of slow-create time (P9) |

**How a candidate is scored:**
- **Score:** 1 − the weighted geometric mean of candidate/baseline p50, reported as "prod-weighted speedup". The same weighting over p90 gives the tail speedup.
- **Gates come first, and a red gate is a FAIL that speed can't buy back:**
  - every create and resume must be verified;
  - no scenario may be more than 5% slower at Mann-Whitney p<0.01.
- **WIN:** ≥1% faster with at least one scenario better at p<0.01.
- **INVALID:** a failure in the baseline arm, or a drifted twin. The run is never scored.

**Baseline.**
- Default: the candidate's own base (`base_binary`, the merge-base with gh/main), so the score is the change alone.
- With `--base prod`: prod's agent (`host-agent.orig`), so the score answers "how much faster than what prod runs".

**Submitting.**
- Run `sh submit.sh <git-ref> [--pr N] [--producer NAME] [--base prod] [FLAG=1 …]`. It builds the ref and its base on the bench CP and queues the spec in `/var/lib/bench-suite/queue/`.
- A gated Codex proposal queues itself (`propose.py`).
- `swarm.py -j N` runs many (producer, hypothesis) pairs at once.

**Operator handle: `sh pae.sh <cmd>`.** It runs from the laptop, because these steps need prod read-only SSH, GitHub push and the Codex login.

| command | does |
| --- | --- |
| `pae status` | Prints NOW (the rating in progress, its block and ETA), the queue with projected starts, the leaderboard and the last suite run. |
| `pae observe [h]` | Runs `prod_tail.py --summary` (tail causes, failed creates, every-create-fails host×template pairs, host state/disk/kernel/agent) and publishes it as the panel's PROD WATCH card. Takes ~35 s and is read-only. |
| `pae sync` | Merges gh/main into bench/autoeng without a checkout. It stops on a conflict; otherwise it pushes and queues a rating of the new head vs prod. |
| `pae submit …` / `pae swarm …` | The producers (`submit.sh`, `swarm.py`). |

**Running.**
- `bench-rate.timer` checks the queue every 10 min.
- A rating starts only when the twin lock is free and it can finish before the next 3-hourly suite slot. An exam-v2 default rating takes ~65 min (4 blocks).

**Leaderboard #1 (2026-10-15, exam-v1): `bench/autoeng` @ 57b2798 vs prod's agent → WIN, prod-weighted speedup 32.5%, p90 34.9%.** ABBA, 4 blocks, every create verified:

| scenario | prod agent | bench/autoeng | Δ | MWU p |
| --- | --- | --- | --- | --- |
| solo | 1,432 | 1,067 | −25.5% | 2.8e-9 |
| burst4 | 2,041 | 1,118 | −45.2% | 2.9e-9 |
| hotgate | 3,120 | 1,072 | −65.6% | 3.2e-5 |
| churn | 1,548 | 1,153 | −25.5% | 2.9e-9 |

Where it comes from:
- **clone:** 373–800 ms → 2–3 ms. The compacted template (#1566) reflinks in milliseconds, and #1588/#1589 leave no journal or resize work on the create path.
- **hotgate:** the gate wait is gone (#1571).
- **What remains is guest boot**, ~1,015 ms or ~95% of a create on the branch. The next target is in-guest (#1576, #1138), which needs template-level candidates.

The resume scenario's dry run on prod's agent: 4/4 verified with guest RAM intact, 351–499 ms. The exam-v2 rating of `bench/autoeng` @ 9125ca4 is queued.

**Not covered yet:** template and guest-side candidates (pt-init, invm-agent, guest kernel), which need a template build per arm. Neither are CP-side code changes, which need a bench CP deploy per arm.

## How this succeeds: five loops, each one earned by a mistake we already made

A bench number is worth nothing until it predicts a prod number. Everything below exists to
make that prediction trustworthy, and each loop is here because skipping it already burned us.

| # | Loop | What it does | The mistake that proves it's needed |
| --- | --- | --- | --- |
| 1 | **Observe prod** (read-only) | Per-phase create/start timings from every host's `[perf]` lines, tail attribution (which phase holds the excess of slow creates), per-host arrival process, template mix, error signatures. Ranks hypotheses by *user-visible* impact = tail share × volume. | E1 targeted cloneGate, a phase that holds **~0%** of prod's tail (prod gate wait ≈ 0 ms; per-host bursts p99 4-6, not 32). |
| 2 | **Twin the bench** | Same code SHA as prod, same CPU family (EPYC Zen 4c), NVMe, template shaped like prod's hot template, and a workload that **replays prod's per-host arrival process** instead of arbitrary bursts. | Bench ran a branch 674 commits stale and "found" a deadlock prod had already fixed (P4); a 1 GB fresh template reflinks in 8 ms where prod's takes ~400 ms. |
| 3 | **Interpolate across hardware** | Same silicon, CPU set restricted to c ∈ {4, 8, 12, 16, 24, 32} cores, load scaled per core. Fit each phase's quantiles vs c (power law vs 1/c, chosen by cross-validation), predict c = 48 with a bootstrap interval. **Fidelity gate:** the fitted *baseline* must reproduce prod's measured phase distribution at 48 c before any predicted *delta* is trusted. | E1's sign depends on cores: on 4 cores the gate is a useful boot throttle (removing it: +26% worse); on 48 cores it probably isn't. One hardware point can't say which. |
| 4 | **Decide cheaply, correctly** | Paired, counterbalanced A/B on the same host; per-sandbox Mann-Whitney + bootstrap CI; sequential stopping (e-values / mSPRT from `ascent.decision`) so a clear answer costs minutes; explicit verdicts including "does not transfer". | Pooled single-run p95s swung 14-22 s between identical A runs: one run proves nothing. |
| 5 | **Promote safely** | Draft PR carrying the experiment record → staging → one prod canary host, measured with loop 1's telemetry: predicted vs observed. Roll back on regression. | — (not yet exercised; no candidate has earned it) |

The proposer (Codex via `pi`, or a human) plugs in between loops 1 and 4: telemetry → hypothesis →
patch → gates (build, unit tests, source guards) → A/B on the twin → interpolated prod prediction →
PR. A candidate that cannot state which prod phase it moves, and by how much at 48 cores, does not
get bench time.

### Prod ground truth (2026-10-14, 24 h, ~7,000 creates, 5 hosts, read-only)

| phase | p50 | p90 | p99 |
| --- | --- | --- | --- |
| total create (host) | 1.5-1.8 s | 3.1-3.7 s | 6.6-33 s |
| cp = reflink work | ~400 ms | ~570 ms | ~1 s |
| cloneGate wait | ~0 | ~0 | ≤ 0.3 s |
| waitGuestReady | 1.1-1.3 s | 1.5-1.7 s | 3.5-13 s |
| materialize | 3 ms | 10 ms | 1.5-11 s |
| clones overlapping per host (±2.5 s) | 1 | 2-3 | 4-6 |

Tail attribution (creates > 5 s, ~4.5%): failed boot attempts 31-47% · materialize 13-31% ·
guest boot 14-33% · journal/env 3-22% · cloneGate ~0%.

**All 29 creates that failed every boot attempt (66 s each, then failed-start) came from one
33-minute window (02:50-03:23 UTC) on the main Kortix template**, on the 4 hosts not cordoned at the
time; zero outside it. It's an incident signature, not a steady-state rate. Product lesson: under a
*correlated* failure the 4-attempt ladder (8+8+12+30 s) cannot succeed and quadruples boot load on
sick hosts. A per-template circuit breaker would cut each such create from 66 s to ~10 s.

**S3 upload churn (P6, see below):** ~1,000 cancelled chunk PUTs per host-hour, from stops that
supersede an in-flight snapshot upload; the hottest key is sha256(1 MiB of zeros), PUT 387× in 2 h
on one host, because the S3 path processes identical SHAs within one upload independently (no
single-flight), while the reader already synthesizes zero chunks without fetching them.

## Safety fences (enforced in code, not by convention)

| Fence | Where |
| --- | --- |
| The live harness refuses any API host not in `BENCH_ALLOWED_HOSTS`, and refuses every `*.platinum.dev` host outright. | `ascent/adapters/platinum_live.py` `BenchTarget._guard` |
| Knob writes refuse to run if the live registry's bounds drifted from the search space. | `apply_app_config` |
| A config that did not actually apply is a gate violation, never credited. | `LiveBackend.evaluate` (`config_not_applied`) |
| The bench CP cannot take its box down: OOM kills the unit, it restarts in ~2 s. | `platinum-bench-cp.service` |
| Tokens never ride on argv: managed-process env from 0600 temp files, deleted after. | `scratchpad/deploy-panel.sh` |

## What one measurement is

A **task** = create a sandbox → wait for `running` → verification exec → delete.
The harness (`one_task`) records per sandbox:

| Field | Meaning | Source |
| --- | --- | --- |
| `post_ms` | POST /v1/sandboxes round trip | client |
| `ready_ms` | POST sent → GET shows `running` (user-perceived spawn) | client, 0.25 s poll = the Python SDK's `wait_running` interval |
| `srv_ms` | `started_at − created_at` | CP timestamps (no poll error) |
| `exec_ms`, `delete_ms` | verification exec / delete round trips | client |

A task counts as **verified** only if all three anti-cheat checks pass:

1. **nonce** — the guest computes `sha256(nonce)` itself and it matches ours (no faked exec).
2. **shape** — the guest sees the vCPUs we asked for and ≥ 80 % of the RAM (no silent shrink).
3. **no leak** — after DELETE the sandbox is gone; a post-run sweep re-checks by `bench_run` tag.

`cost_per_ktask` = fleet €/hour (Scaleway list price of the bench boxes: external
truth the system under test cannot move) × wall time ÷ verified tasks × 1000.

## Gates (hard constraints — a red gate is infeasible, never traded for cost)

`failed_start`, `rejected`, `unverified`, `leaked`, `cp_down`, `p95_over_budget`,
`config_not_applied`. ascent ranks feasibility-first (Deb's rules), so an
infeasible config can never outrank a feasible one on cost.

## The loop

`benchloop.py` (BENCH_MODE=`live`) runs an ascent `Portfolio` (multi-armed bandit
over RandomSearch / LAHC / TPE) over five knobs written live to the bench CP:
`overcommit.{ram_alloc_ratio, cpu_alloc_ratio, host_cpu_refuse_pct, host_ram_refuse_pct}`,
`warmpool.spare_multiplier`. Each trial:

1. **apply** — `PUT /internal/admin/config/<key>`, read back, settle 3 s;
2. **measure at rising fidelity** — storms of 4 → 8 → 16 sandboxes; the
   `MedianPruner` cuts a config whose cheap rung already loses (successive halving);
3. **score** — objectives `cost_per_ktask`, `spawn_p95_ms` + the gates above.

Every few trials a **cut-early race** (empirical-Bernstein) re-measures the top
candidates and eliminates the ones that are confidently worse.

**Control arm.** Every `BENCH_CONTROL_EVERY` trials the loop re-measures **prod's
own knob values** (read from prod's config.json: `ram_alloc_ratio=1.3`, the rest
default). That gives the noise band (CV) and catches drift that belongs to the
bench, not the candidate. The panel shows "best vs prod config" only once the
gap exceeds 2× the control's CV; inside that band it says "within noise".

**Stress knee.** `benchloop.py knee` ramps one wave of `c` sandboxes at
concurrency `c` (1, 2, 4 … 128) at prod's config until success < 95 %, p95 blows
the budget, the CP stops answering, or anything leaks. The last level that held
is the knee.

## Fidelity — read before quoting a number

| | bench host | prod host |
| --- | --- | --- |
| CPU | Xeon E5-1410 v2, 4 cores (nosmt) | EPYC 8434P, 48 cores |
| RAM | 94 GB | 377 GB |
| Disk | SATA HDD | 2× NVMe |

Absolute bench latencies **do not transfer to prod**. What transfers is the
effect of admission/packing knobs relative to the prod-config control. The
panel carries this caveat permanently.

## Runbook

```sh
S=<session scratchpad>
$S/deploy-panel.sh sim                     # panel + optimizer on the simulator
$S/deploy-panel.sh live                    # panel + optimizer on the real bench
pt --profile prod sandbox exec sbx_01M4VPT5H44XHDSNBHHFN6JXHW \
   'tail -20 /root/benchloop.log'           # (managed-process logs: GET .../processes)
```

Bench CP: `ssh -i ~/.ssh/pt_bench_ed25519 root@78.232.61.137`, unit
`platinum-bench-cp`, env `/etc/platinum/control-plane.env`.
Bench host: `ssh -i ~/.ssh/pt_bench_ed25519 ubuntu@62.210.91.135` (sudo).

## Product findings surfaced by the bench

| # | Finding | Evidence | Severity |
| --- | --- | --- | --- |
| P1 | **A single org bursting more than its in-flight cap gets HTTP 429** for the excess. The cap counts the org's sandboxes in `provisioning`/`starting` (`sandboxes.ts:2799-2805`): free 10, pro 25, enterprise 50. The first knee ramp broke at exactly 12 creates → 2 × 429 ("too many starts in flight (10/10)"). Clients must retry; on a slow host the window stays full longer. | knee run `knee-c12`, prod `limits.tiers` | product behaviour — document for SDK users |
| P2 | ❌ **RETRACTED (2026-10-14) — not a bug.** The claim was that 4 orgs on `tier: "ultra"` fall back to free limits because prod's stored `limits.tiers` lacks `ultra`. Wrong: `ultra` is a built-in code-default tier since #1477 (inflight 100, templates 1000, 16c/32 GB), and `tierBundle` (`config.ts`) falls back to the code default when the stored map lacks a built-in tier, exactly for this case. The read covered config.json and missed the code default. Those orgs run at ultra limits. | `tierBundle`, prod `9082a45e0` | none |
| P4 | ✅ **ALREADY FIXED ON PROD — not a live issue.** Rediscovered on a stale branch (674 commits behind main); prod `edde78768` defers the in-transaction reconcile to after COMMIT (`scheduler.ts:900-914`, `CapacityReconcileDeferral`). Prod-code re-run of the same repro: 32 × clean 503 in 0.5 s, bystander unaffected. Kept as proof the bench finds this class of bug. Original stale-code finding: **Spawn-lock pool deadlock: at capacity, one org's create burst stalls the WHOLE CP for `statement_timeout`.** Each create holds a pool connection + the per-org advisory lock `sbx-spawn:<org>:<region>` (`sandboxes.ts:2757`); queued creates each pin a connection waiting on it. When the holder finds no host (`scheduler.ts:689-696`) it calls `reconcileHostCapacity()` on the **global** pool, asking for a connection while holding one, and every other connection is a waiter on its lock. Prod-parity repro (pool 24, statement_timeout 30 s, host full, burst 32): **23 × HTTP 500 after 30.4 s** (= pool − 1 waiters cancelled) instead of 32 fast 503s, and a bystander's DB-backed request took **29.7 s** (baseline 99 ms). Without a statement_timeout (bench default) it never recovers. Fix direction: never acquire a second pool connection under the lock (return "needs reconcile", run it after COMMIT, retry once), and/or `SET LOCAL lock_timeout` on the advisory wait so waiters fail fast as retryable 503s. | `repro_spawnlock.py --prefill 20 --burst 32`; pg_stat_activity: 1 idle-in-tx holder + N `Lock:advisory` waiters | **high** — all-tenant 30 s brownout under capacity pressure |
| P5 | **🔴 A fractional `overcommit.cpu_alloc_ratio` makes EVERY sandbox create fail with HTTP 500.** The registry accepts any number in [1,16] (`config.ts:695`, "1.0 = strict 1:1" invites tuning), but `scheduler.ts:386, 586, 747, 853` interpolate it as `cpu_total * ${cpuAllocRatio()}` with no cast, so Postgres types the parameter from the integer column and rejects `7.49`: `invalid input syntax for type integer`. The RAM twin has `::float8` at every site, which is why the documented live RAM lever works. Found by the live loop's first trial (all 56 creates 500'd). Fix: `${cpuAllocRatio()}::float8` at the four sites (or validate integer in the registry). Until then the optimizer searches integer values only. | ledger `trial-r*` with cpu_alloc_ratio 7.49 / 15.22 | **high** — one plausible admin edit = fleet-wide create outage |
| P6 | **Snapshot uploads hammer S3 with duplicate work for the all-zeros chunk.** `cas/upload.go` HEADs (and on a miss PUTs) every chunk independently; a memory snapshot holds thousands of identical zero-page 1 MiB chunks, so one upload issues thousands of HEADs for one key, and a missing/stale key turns into thousands of identical PUTs or copies. The L2 path already dedupes per SHA (`producerFillAttempted`); the S3 path does not. The reader never fetches zero chunks (`materialize.go`: `sha == zeroSHA → zeroed`). Prod: `30e14955…` = sha256(1 MiB zeros) PUT-and-cancelled 387× in 2 h on node-1. Safe fix: per-SHA single-flight within an upload (S3 contents unchanged). Bigger fix (skip the zero SHA entirely) needs an audit of every other chunk reader first. | prod host-agent journals (read-only); `upload.go:304-411` | medium — wasted I/O and S3 requests on the hosts whose create tail we chase |
| P8 | **🔴 Every terminal boot failure on prod (7 days) was an env string over Linux's 128 KiB exec limit.** pt-init (guest PID 1) exports all envVars, then execs invm-agent → E2BIG → agent never starts → "in-VM agent didn't respond" → the reconciler retries it on 2 more hosts (12 boots, 212–330 s). On the two Kortix templates involved: 25/25 creates with `KORTIX_COMPILED_AGENT_CONFIG` > 131,072 B failed, 1,587/1,587 under it booted. These are E3's "incident boot-retry ladders". Fix: **#1569** (400 `env_var_too_large` at create and env PATCH). Kortix must ship that config through a file. | prod `host_events` + `sandboxes` (read-only, sizes only) | **high**: the create p99 tail, and a Kortix user-facing failure |
| P9 | **🔴 Creates on a HOT template queue seconds behind snapshot fetches for a no-op.** The create path wraps `MaterializeFrom` (a stat + manifest HEAD when the template is on disk, ~3 ms) in `heavyOp`, whose 2 slots a fetching start holds for its whole download. Prod, 24 h: 91 of the 104 materialize-dominated slow creates fetched zero bytes, p50 8.6 s, max 32 s, ~1,000 s/day of user waiting, 35.7% of slow-create time: **the largest single cause of the create tail.** Fix: **#1571** (`Materializer.Fresh` before the gate). | `prod_tail.py` + node-1 22:17:31 trace | **high** |
| P10 | **A manual cordon lasts one reconciler pass.** The auto-uncordon in `cordonUnhealthyHosts()` used a deny-list of reasons, so any other reason was lifted within about a minute on a healthy host. That includes an operator's cordon, and since there is no cordon route an operator has to write the metadata keys. It hit the bench: a host cordoned as `retired_for_epyc8` was un-cordoned a minute later and took half a suite run's creates. Fix: **#1579** (allow-list: `''`, `slow_boot`, `disk_pressure`, `boot_health`). Latent on prod: all 15 auto-uncordons in the last 7 days followed the reconciler's own `disk_pressure` cordons. Side observation: prod hosts are disk-pressure-cordoned about 12×/day (≥90%) and recover in 3–60 min. | bench host_events; prod host_events (read-only) | medium: containment silently undone |
| P3 | **A host silently loses S3 if the CP's `PT_S3_ENDPOINT` carries a scheme.** `install.sh` copies the CP value into host.env verbatim; the CP's S3 client accepts `https://…`, host-agent's minio client does not ("Endpoint url cannot have fully qualified paths") and degrades to local-only archives with one log line. Prod is bare, so it is unaffected. | bench host-agent journal | latent |

### Draft PRs opened from these findings (base `main`, 2026-10-14)

| PR | Fixes | Evidence |
| --- | --- | --- |
| #1561 | P5: `::float8` at all 7 `cpu_total * ratio` sites (incl. `/v1/regions`, template prewarm) | source-guard test fails on main; bench: ratio 1.5 → create 201, regions 200 |
| #1562 | P6: one S3 worker per distinct SHA | E6 (−56% S3 requests per snapshot upload) |
| #1563 | P3: host-agent accepts `PT_S3_ENDPOINT` with a scheme | unit tests |
| #1564 | bring-up 3+4: no hugepages on `cp`, `HOME` default | `bootstrapScript.guards.test.ts` (3 fail on main) |
| #1565 | P7: restore the previous I/O class before `UnlockOSThread` | E8 |
| #1566 | E4/E5/E7: template compaction + backfill, flag `PT_TEMPLATE_COMPACTION=1` | E5, E7 |
| #1569 | P8: refuse an env string over 128 KiB at create / env PATCH | prod 25/25 vs 0/1,587 split; 9 unit + source-guard tests |
| #1571 | P9: hot-template create skips the heavy-op gate (`Materializer.Fresh`) | prod 91 gate waits/day; 7 cas tests + source guard; E10 |
| #1575 | H-GUESTBOOT-SLOW: per-boot host pressure (PSI, VMs, vCPUs) in `[perf]` (written by the Codex proposer) | 2 two-sided tests; cmd/host-agent suite green |
| #1579 | P10: auto-uncordon allow-list | 10 int tests; 29/29 with the fix, the 2 bug cases fail on main |
| #1588 | P11: a template carries its journal; creates stop writing one | 14 unit tests (8 cas, 6 host-agent on real ext4); full suites green; E11 on the twin |
| #1589 | P12: a template is grown to a disk size once per host (stacked on #1588) | 11 tests on real ext4, 4 mutation-checked; full suites green; E12 on the twin |

### What prod's create tail is made of (24 h to 2026-10-14, `prod_tail.py`, read-only)

6,033 creates; host total p50 1.77 s, p90 3.1 s, p99 12.8 s. 258 (4.3%) took ≥ 5 s:

| cause | creates | p50 | share of slow time | fix |
| --- | --- | --- | --- | --- |
| heavy-gate wait on a hot template (P9) | 91 | 8.6 s (materialize) | 35.7% | #1571 |
| env string over the exec limit (P8) | 13 | 67.6 s | 26% | #1569 |
| clone queue (fragmented template, same-inode serialization) | 78 | 6.5 s | 17% | #1566 |
| slow guest boot under load | 60 | 5.9 s | 11.3% | H-GUESTBOOT-SLOW (observe first: per-boot PSI in [perf]) |
| real cold template fetch | 13 | 14.9 s | 8.9% | **H-PREWARM-NEW-VERSION rejected by measurement.** 10 of 13 were brand-new versions, but Kortix mints 106 versions/24 h and 46 are never used. Warming new versions would cost ~530 heavy materializations/day plus a 3.0 s query per pass, to save ~10 creates. Keep warm-after-first-spawn. |
| other boot retries | 3 | 17.2 s | 1.5% | — |

The three open PRs together target 78% of slow-create time (35.7 + 26.0 + 16.7).

**Correction (2026-10-15): the "clone queue" row is mislabeled.** The 10-15 re-run (2,780 creates, p50 1.82 s, p99 8.0 s, 91 slow, zero E2BIG) splits each slow clone's `cloneRootfs` into its parts. Across the 39 slow clones:

| part | share | dominant in |
| --- | --- | --- |
| `other=` | 48% | 19 |
| `resize2fs` | 36% | 17 |
| reflink cp | 16% | 3 |
| gate queue | 1% | – |

So #1566's compaction only touches the 16% reflink share. `other=` is **P11** (below), now #1588. `resize2fs` (fleet 24 h: n=1,101, p50 45 ms, p99 2.4–4.9 s, ~200 s/day) is the next target.

**Open: the slow-guest-boot bucket (11.3%).** Boot 4.9 s vs 1.2 s normal, spread over all hosts and hours. Ruled out:
- concurrent creates (slow boots had fewer same-host neighbours within ±5 s: 0.57 vs 0.89);
- continuous backups (in flight at 82% of slow boots vs 80% of normal).

Weak correlate: snapshot uploads in flight, 95% vs 79% (mean 2.7 vs 2.2), but E3 measured churn at only +36 ms of guest boot. Next suspects are vCPU contention under overcommit and memory pressure; they need host load history, which the DB doesn't keep. Background fact: every prod host has about 2 backup uploads and 2 snapshot uploads in flight at any moment (24 h: ~1,350 backups and ~5,600 snapshot uploads per host).

## Code experiments (paired A/B on the bench, prod code `edde78768`)

### E1 — scope `cloneGate` to the reflink copy only → **REJECTED on bench hardware**

**Observation.** On prod code, `startVMAt` takes `cloneGate` (4 slots) and releases it with a
function-scoped `defer` (`main.go:5309-5310`), so each slot is held through resize2fs, the
journal, env injection, TAP and the CH launch (~1 s) while the FICLONE itself takes ~8 ms. The
perf line shows the wait as `cp=1647ms [queue=0ms work=10ms]`: the gate wait is never attributed.

**Hypothesis H1.** Hold the slot only for the copy (closure + defer, keeps the leak-safety the
source-guard test enforces; `clonegate_test.go` passes) → burst spawn latency drops.

**Method.** `ab_hostagent.py`: counterbalanced ABBA×2 on the one host, same restart before every
run, 32-sandbox burst at prod config with client retries, 128 sandboxes per arm.
`ab_analyze.py`: Mann-Whitney U + bootstrap 95% CI on the median difference.

**Current analyzer limit.** That dated table used per-sandbox inference. The current
`ab_analyze.py` retains raw timings descriptively, but estimates uncertainty from one
median per complete, verified, ledger-linked burst. Host phases include only that
burst's owned sandbox IDs; missing phases, contradictory ownership or replayed runs
cannot add independent observations. A single burst per arm produces no CI or p-value.
Multiple bursts still do not establish a causal WIN or fresh live A/A calibration.


| per-sandbox | A (prod) | B (H1) | Δ median | 95% CI | p |
| --- | --- | --- | --- | --- | --- |
| host `cp` (gate wait) | 1647 ms | 7 ms | −99.6% | [−2135, −1172] | 1e-19 |
| host cloneRootfs | 2747 | 1764 | −36% | [−1478, −624] | 3e-5 |
| host resize2fs | 734 | 1204 | +64% | [+291, +614] | 3e-10 |
| host waitGuestReady | 2284 | 4645 | **+103%** | [+1666, +2500] | 1e-11 |
| server created→started | 5994 | 7533 | **+26%** | [+236, +2946] | 0.01 |
| client ready | 10036 | 11025 | +10% | [+10, +2360] | 6e-4 |

**Conclusion.** The mechanism works (the gate wait disappears), but the gate was accidentally
acting as a **boot admission controller**: with it open, ~20 guests boot at once on 4 cores and
guest boot time doubles. Net effect is worse. This does **not** transfer to prod (48 cores), where
the optimal boot concurrency is higher. The actionable lesson: boot concurrency should be an
**explicit, host-sized limit** (a knob the loop can tune), not a side effect of `defer` scope.
Next experiment (E2): scope `cloneGate` to the copy **and** add an explicit boot semaphore of
width N; sweep N ∈ {2, 4, 8, cores} and let the optimizer pick per host class.

### P6 candidate fix — per-SHA single-flight in `cas/upload.go` (ready for PR)

Patch (in `scratchpad/wt-prod`, on prod `edde78768`): in the producer loop, a repeat of a SHA already
seen in this upload skips the worker (`seenSHA.LoadOrStore`); the manifest still records every
position; the first occurrence owns HEAD/PUT and its failure still fails the whole upload. New
`dup_skipped=` counter on the `[cas] uploaded` line. Regression test
`TestUploadDoesS3WorkOncePerDistinctChunk` (+ a `heads` counter on the package's `fakeS3`):

| code | 64 identical zero chunks | result |
| --- | --- | --- |
| prod `edde78768` | **64 HEADs**, want 1 | FAIL |
| + P6 | 1 HEAD, 2 PUTs (chunk + manifest); re-upload: 1 HEAD, 1 PUT | PASS, whole `internal/cas` suite green (23 s) |

### E6 — P6 live: one S3 worker per distinct SHA (#1562) → **ACCEPTED on S3 load, neutral on latency**

EPYC twin, prod-shaped sandbox (4c/8GB/20GB) cycled stop → start; every stop uploads a 20 GiB
snapshot (20,480 chunks). `ab_upload.py`, ABBA.

| | prod (A, n=3 uploads) | + P6 (n=6) |
| --- | --- | --- |
| chunk workers that HEAD/PUT S3 | 20,480 | 9,048–9,049 (`dup_skipped` 11,431–11,432) → **−56% S3 requests** |
| upload elapsed p50 | 27.0 s | 28.2 s (n.s.; the twin's S3 path is not request-bound) |
| stop API p50 | 1.3 s | 1.8 s (the upload runs after the stop returns) |

The win is S3 request volume and host I/O on prod's hottest hosts, not stop latency. (A's second
run was cut short, hence n=3.)

## The twin (EPYC 8324P) — fidelity anchor

Same Zen 4c family, kernel `6.8.0-88-generic`, `nosmt` + `lockdown=integrity`, XFS on md-RAID0 of the
two NVMe data partitions (same partition numbers as prod's `md2`), prod code `edde78768`, bench org
on the `enterprise` tier like the Kortix org, template `kortix-twin` built from
`mcr.microsoft.com/devcontainers/universal:2-linux` at prod's hot-template shape (4c/8GB/20GB).
One warm create, before any fitting:

| phase | twin (32 c) | prod p50 (48 c) |
| --- | --- | --- |
| reflink `cp.work` | 344-347 ms | 395-403 ms |
| waitGuestReady | 1021-1042 ms | 1100-1270 ms |
| host total | 1441-1462 ms | 1500-1800 ms |

(The 4-core Xeon bench was off by ~50× on reflink: 8 ms vs ~400 ms.) First, cold create of the
template on a fresh host: 53 s — materialize from S3, the mechanism behind prod's materialize tail.

### E1′ — the cloneGate scope patch on the twin → **null; E1 rejected overall**

Same binaries, EPYC twin, prod-shaped template, 16-wide bursts, ABBA×2, 64 sandboxes/arm: every
phase Δ within ±2% (p ≥ 0.67). On NVMe the gate's hold time IS the reflink (~760 ms under
contention); scoping it to the copy removes only ~100 ms of post-copy work. The 2.7 s of
"gate wait" is creates waiting for OTHER reflinks of the same template — which led to E4.

### E4 — defragmented template → **ACCEPTED (largest effect measured)**

Micro-benchmark on the twin's real 20 GiB template: reflink cost scales with the SOURCE's extent
count, and clones of one source inode serialize.

| 8 parallel clones from… | wall | per op |
| --- | --- | --- |
| one as-materialized file (8,977 extents) | 3,415 ms | 382 → 3,408 (staircase) |
| 8 reflinked replicas (own inodes) | 726 ms | ~719 each, parallel |
| one rewritten contiguous file (1-2 extents, byte-identical) | 25 ms (16 clones) | 5-17 |

End-to-end A/B (atomic swap of byte-identical rootfs files, ABBA×2, prod code):

| | as-materialized | defragmented | Δ | 95% CI | p |
| --- | --- | --- | --- | --- | --- |
| solo create, host total p50 | 1,464 ms | 1,109 ms | **−24%** | [−369, −341] ms | 1e-10 |
| 16-burst, host total p50 | 4,406 ms | 1,192 ms | **−73%** | [−3,898, −2,540] | 3e-22 |
| 16-burst, p95 | 6,995 ms | 1,456 ms | −79% | | |
| guest boot (solo / burst) | 1,036 / 1,033 | 1,036 / 1,056 | 0 / +2.3% | | 0.6 / 9e-14 |

**Interpolated prod effect:** the twin passed the fidelity gate on this exact phase (solo reflink
336 ms twin vs 405 ms prod; 4+-in-flight 837 vs 764), and prod's hot templates carry the same
mechanism (~6,500 extents). Expected: **~−400 ms on every create from a hot template (prod create p50
~1.8 s → ~1.4 s)**, and same-template burst serialization gone. Cost: the rewritten template no
longer shares extents with the chunk cache (+~7-9 GB per hot template per host, ~0.1% of a prod
host's 7 TB data volume each), plus a one-time ~3-4 s background rewrite. Implementation handed to
the proposer as H-DEFRAG (open problem).

### E5 — the proposer's H-DEFRAG patch, end to end → **ACCEPTED (full loop closed)**

Codex (`gpt-5.6-sol`, high) was given H-DEFRAG as an open problem (no reference solution) and wrote
a background template compaction (5 files, +662 lines, 2 tests) in 12.6 min. Gates all green,
incl. two-sided tests. Human review: crash-safe (temp + fsync + byte-verify + inode guard + atomic
rename + dir fsync), holes preserved via SEEK_DATA/SEEK_HOLE, disk guard 2×allocated + 256 MiB,
at-most-one per path with pending re-run, idle I/O class. Gap (spec's, not code's): only compacts
templates materialized AFTER deploy — prod's long-lived hot templates need a backfill trigger.

A/B of the real code path (re-materialize → background compaction → creates), ABBA×2, prod `9082a45`:
compaction ran on every patched run (8,977 → 20 extents in ~4.9 s, zero failures).

| | prod | + H-DEFRAG | Δ | 95% CI | p |
| --- | --- | --- | --- | --- | --- |
| solo create, host total p50 | 1,462 ms | 1,114 ms | **−23.8%** | [−356, −335] | 6e-12 |
| 16-burst, host total p50 | 4,438 ms | 1,165 ms | **−73.8%** | [−3,976, −2,616] | 2e-22 |
| 16-burst, p95 | 7,013 ms | 1,228 ms | −82% | | |
| guest boot (solo / burst) | 1,040 / 1,036 | 1,042 / 1,062 | +0.2% n.s. / +2.5% | | 0.1 / 1e-14 |

### E7 — the prod upgrade path: backfill compaction of an OLD fragmented template → **ACCEPTED**

E5's gap, closed by a second Codex proposal (H-DEFRAG-BACKFILL, 498 s): a template already on disk
when the new agent starts gets compacted on its first create. Per run: prod agent materializes the
template (fragmented), then the arm's binary is installed and creates follow. ABBA×2, `ab_backfill.py`.

| | prod (A) | + backfill (BF) |
| --- | --- | --- |
| template after first create | 8,977 extents (unchanged) | 1–4 extents; backfill `finished` 8,977 → 20 in 4.94–4.96 s, 4/4 runs |
| reflink `cp.work` p50 | 345–351 ms | **2 ms** |
| solo create, host total p50 | 1,459–1,478 ms | 1,113–1,122 ms (**−24%**) |
| 16-burst, host total p50 | 4,547–4,644 ms | 1,166–1,197 ms (**−74%**) |
| 16-burst, server p95 | 6,959–7,117 ms | 1,391–1,444 ms (−80%) |

Every run of each arm lands inside the other runs' range: no overlap between arms on any row. Shipped
behind `PT_TEMPLATE_COMPACTION=1` (default off) in **#1566**.

### E3 — is the create tail caused by background stop/snapshot/upload churn? → **mostly NO**

Foreground creates replaying prod's arrival process; blocks OFF/ON/ON/OFF; ON = 12 prod-shaped
sandboxes cycling stop→start at prod's per-host 4.4/min (64 stops + 64 starts, 0 errors; each stop
uploads a 20 GiB snapshot). 46 OFF vs 29 ON creates:

| | OFF | ON | Δ | 95% CI | p |
| --- | --- | --- | --- | --- | --- |
| host total p50 | 1,470 | 1,535 | **+64 ms (+4%)** | [+35, +130] | 6e-5 |
| host total p90 | 1,635 | 1,905 | +270 (+17%) | [−149, +536] | |
| guest boot p50 | 1,030 | 1,066 | +36 | [+28, +44] | 8e-10 |

Churn at prod's average rate costs tens to a few hundred ms — not prod's 6-33 s p99. The multi-second
tail comes from the rarer heavy events the telemetry shows (incident-window boot-retry ladders,
cold materialize, I/O-saturated hosts). Do not spend tail effort on upload throttling.

### P7 — host-agent leaks idle I/O priority onto Go's thread pool (latent, coupled to a fleet drift)

`ioprioSetIdleSelf` (`cmd/host-agent/buildio_linux.go`) locks the OS thread, sets IDLE class, and
returns `runtime.UnlockOSThread` without restoring the class, so the thread goes back to the
scheduler still idle; every later goroutine on it — and every subprocess it execs (`cp --reflink`,
`resize2fs`) — inherits idle I/O. Measured read-only via `ioprio_get` on each host-agent thread:

| host | agent uptime | idle-class threads | NVMe scheduler | create p99 |
| --- | --- | --- | --- | --- |
| node-1 .121 | 2 h 18 m | 95% | **mq-deadline** (enforces prio) | 29.1 s |
| node-4 .124 | 22 h | 95% | none | 33.5 s |
| node-2 .125 | 22 h | 98% | none | 19.5 s |
| node-5 .122 | 2 h 26 m | 97% | none | 29.9 s |
| node-6 .126 | 4 d | 89% | none | 6.6 s |
| bench EPYC | 9 min | 0% | none | — |

No measurable tail effect today (the one enforcing host's p99 matches the others). But two real
defects: (1) the leak itself, and (2) **scheduler drift — only 1 of 5 hosts runs the mq-deadline
that `host-install.sh` documents as making the idle-I/O protections load-bearing**; `/install.sh`
(01-bootstrap) never sets it. On 4 of 5 prod hosts every ionice/idle-I/O protection is inert.
**Coupling trap:** rolling mq-deadline out fleet-wide (the documented intent) with the leak in place
would push most host-agent I/O, spawn path included, into idle class everywhere. Fix the leak
(restore the previous class before unlocking) before fixing the drift.

### E8 — the P7 fix live (#1565) → **ACCEPTED**

EPYC twin, agent restarted per run, one template build (`python:3.12-slim`, 4,096 chunks): its chunk
upload is a real `ioprioSetIdleSelf` caller. `e8_ioprio.py --trigger build`, 2 runs per arm.

| | fresh agent | after one build |
| --- | --- | --- |
| prod | 22 threads, 0% idle | 89 / 75 threads, **92% / 93% IDLE** |
| + #1565 | 22 / 21 threads, 0% idle | 61 / 62 threads, **0% IDLE** |

One build reproduces prod's 89–98%. Negative control: 3 stop→start cycles (3 × 20 GiB snapshot
uploads) leave both arms at 0%, because the stop-upload path does not use the helper.

### E9: scheduler drift × ioprio leak, 2×2 under heavy churn → **no coupling trap; mq-deadline buys nothing**

The question: does rolling mq-deadline out with the leak in place push the spawn path into the idle class and slow creates?

Setup, EPYC twin:
- scheduler on both NVMe RAID0 members: `none` or `mq-deadline`;
- agent: prod or #1565, each primed by one template build (prod at 89–93% IDLE threads);
- 16 sandboxes cycling stop→start at 10/min, with prod's arrival process replayed at 3×;
- ABBA over the 4 cells, 8 blocks of 6 min.

`e9_sched.py`, `e9_analyze.py`.

| cell | n | host total p50 | p90 | p99 | guest boot p50 |
| --- | --- | --- | --- | --- | --- |
| none / prod | 90 | 1,647 | 1,823 | 2,517 | 1,104 |
| mq-deadline / prod (leak live) | 81 | 1,650 | 1,868 | 2,214 | 1,091 |
| none / #1565 | 90 | 1,688 | 2,035 | 2,482 | 1,110 |
| mq-deadline / #1565 | 102 | 1,682 | 1,979 | 2,665 | 1,104 |

- **mq-deadline with the leak:** +0.2% p50 (95% CI [−18, +28] ms, p = 0.67). No measurable trap on NVMe at this load.
- **mq-deadline after #1565:** −0.4% (p = 0.55). The scheduler itself is worth nothing here.
- **#1565 alone under `none`:** +2.5% (p = 0.05 uncorrected, 12 comparisons). `none` ignores I/O classes, so there's no mechanism; treat it as noise. The suite will show it if it's real.

Consequence: the 4-of-5 scheduler drift is harmless, and there's no measured reason to roll out mq-deadline. Keep #1565 as a correctness fix (any future enforced idle class depends on it), and spend the effort on the tail table instead. This matches prod, where node-1 (mq-deadline) had the same p99 as the `none` hosts.

### Response surface + fidelity gate (EPYC twin, 188 storms, c ∈ {8,16,24,32} × k ∈ {1,2,4,8,16})

**Gate: 7/7 like-for-like cells pass** (reflink phases vs prod reflinks truly in flight; other phases at k=1; cells beyond prod's observed regime are stress points, not gated). p50, ms:

| phase | k=1 | k=2 | k=4 | k=8 | k=16 | prod reference |
| --- | --- | --- | --- | --- | --- | --- |
| host total | 1442 | 1785 | 2238 | 3104 | 4550 | 1778 (k=1) |
| cp.work (reflink) | 336 | 477 | 837 | 829 | 774 | 405 / 403 / — / 764 (1 / 2 / 4+ in flight) |
| cloneRootfs | 364 | 499 | 1176 | 1995 | 3492 | 478 (k=1) |
| waitGuestReady | 1027 | 1025 | 1033 | 1037 | 1032 | 1230 (k=1) |
| startVM | 409 | 787 | 1217 | 2071 | 3528 | 547 (k=1) |

(values at c=32; every phase is flat across c=8…32 within noise.)

What it says:
1. **Create latency does not depend on core count** on prod-class hardware (8 cores = 32 cores at every k).
   The 32-vs-48-core gap cannot bias create results.
2. **It depends on SIMULTANEOUS creates on one host**: +~200 ms per extra simultaneous create. Reflink
   itself saturates ~800 ms at k ≥ 4; the rest of cloneRootfs growth (2.7 s at k=16) is queueing
   on `cloneGate(4)`.
3. **Guest boot is flat (~1.03 s) up to k=16, even on 8 cores** — unlike the 4-core Xeon, where it
   doubled. So on prod-class hardware the gate's accidental boot-throttling protects nothing: E1's
   rejection was a property of the Xeon, and the twin predicts the opposite sign. Re-tested as E1′.
4. **The first gate run "failed" on a definitional error**, not a platform difference: the twin's k is
   k simultaneous reflinks of one file (they serialize on XFS's per-inode locking); prod's
   "±2.5 s overlap" is not simultaneity. Measured at the reflink level prod is 87% solo, 11% two,
   1.6% three, 0.3% 4+ — and its 4+ cost (764 ms) matches the twin's k=4 (837 ms). Twin vs prod
   at k=1 is ~15-20% faster everywhere: the twin's host is empty, prod's carries hundreds of VMs and
   background byte-moving — the hypothesis E3 tests.

### E10: #1571 live on the twin, steady fetch load → **safe; every hot-template create takes the ungated path**

Setup: 3 threads cycled 6 sandboxes stop → upload → remove local stop-snap → start (each start fetches under a foreground gate slot), and one hot-template create ran every 8 s. ABBA, 4 blocks × 45 creates. `e10_hotgate.py`.

| arm | creates | `gate=skipped` | materialize p50 / p90 / max | host total p50 |
| --- | --- | --- | --- | --- |
| prod | 90 | 0 | 2 / 4–9 / 162–450 ms | 1,604–1,622 ms |
| #1571 | 90 | **90** | 2–3 / 6–8 / 63–259 ms | 1,603–1,605 ms |

`Fresh` answered true for every hot create on a real host, with no latency cost. It did **not** reproduce prod's multi-second waits: a twin fetch takes ~2.6 s (local chunk-cache hits) and started every ~14 s, so two rarely overlapped and the 2-slot gate was almost never full. The mechanism test is E10b, which starts two fetches right before each create on purpose.

### E10b: #1571 with the gate deliberately full → **ACCEPTED: −1.4 s per affected create (−47%)**

Each trial starts two armed sandboxes (local stop-snap removed, so both fetch under foreground slots), waits 1 s, then creates one hot-template sandbox. ABBA, 4 × 10 trials; two fetches were in flight on 38 of 40. `e10b_hotgate.py`.

| | prod | #1571 | Δ p50 | 95% CI | p |
| --- | --- | --- | --- | --- | --- |
| materialize (gate wait) | 1,434 ms (max 1,640) | 2 ms (max 20) | −1,431 ms | [−1,451, −1,296] | 4e-7 |
| host total | 3,010 ms (max 3,249) | 1,606 ms (max 1,646) | **−1,404 ms (−47%)** | [−1,466, −1,266] | 1e-7 |

Prod's gate waits are longer (p50 8.6 s, max 32 s: longer, overlapping fetches), so the saving per affected prod create is larger. 91 such creates a day are the target.

### The tail, labelled by mechanism (`prod_tail.py` v2, 24 h to 2026-10-15 13:20, read-only)

2,755 creates: p50 1.81 s, p99 8.2 s, 93 slow (≥ 5 s).

| cause | creates | share of slow time | fix |
| --- | --- | --- | --- |
| hot-template gate wait (P9) | 18 | 23.2% | #1571 |
| slow guest boot | 25 | 22.1% | #1575 instruments it |
| per-create journal add (P11) | 22 | 20.5% | #1588 |
| per-create resize2fs (P12) | 18 | 15.3% | #1589 |
| real cold fetch | 7 | 15.1% | – |
| reflink itself | 1 | 0.7% | #1566 |

**#1571 + #1588 + #1589 cover 59% of slow-create time; #1566 covers 0.7%.** #1566's twin win (E4: 16-burst −73% on a fragmented template) is real, but prod's slow clones are not reflink-bound. Merge priority follows the table.

**The slow-guest-boot bucket (22%) shares a cause with the clone stalls.** 32% of slow guest boots had their own clone stall ≥ 1 s in journal or resize, against 2.6% of normal creates: a 12× enrichment. Across all creates, waitGuestReady p90 is 2,416 ms when the clone stalled vs 1,645 ms otherwise. Both are victims of the same moments of host disk saturation. #1588/#1589 take the clone half off the create path. Naming what saturates the disk at those moments needs #1575's per-boot PSI line; backups were already ruled out (82% vs 80% in flight).

### The open create-path PRs together (projection, prod 24 h to 2026-10-15, 2,711 creates)

The 10-15 tail splits the "cold_materialize" bucket the same way the clone bucket was split. **21 of its 25 slow creates fetched nothing**: no materialize ran on that host at that moment, and they waited 3.3–18 s on the heavy-op gate with a hot template. That is P9, which #1571 fixes. Only 4 were real fetches.

Removing each PR's step from the creates it applies to (the first create per template × host, and per template × size × host, keeps paying; #1571 is counted only for the 21 identified slow gate waits):

| | p90 | p99 | p99.9 | creates ≥ 5 s |
| --- | --- | --- | --- | --- |
| today | 2,841 | 8,037 | 14,954 | 93 |
| #1571 | 2,767 | 7,287 | 11,167 | 75 |
| #1588 + #1589 | 2,380 | 6,134 | 14,860 | 51 |
| **#1571 + #1588 + #1589** | **2,300 (−19%)** | **5,095 (−37%)** | **9,516 (−36%)** | **32 (−66%)** |

What remains after them: slow guest boot (24% of slow time; #1575 instruments it), real cold fetches (4/day), and the first create per template × host.

### P11: every create writes the same 64 MB journal → fixed by #1588

Templates are built journal-less, so `ensureRootfsJournal` runs `tune2fs -J size=64` on each create's clone, on the create path. tune2fs "zeroes" it with `FALLOC_FL_ZERO_RANGE`. On XFS that is 64 MB of new **unwritten extents** plus an fsync, per create (fiemap on the twin: the clone goes from 180 KB to 64.5 MB allocated, flag `0x801`).

Prod, 24 h, 5 hosts:
- 3,031 journal adds: p50 16 ms, p99 2.0–3.2 s, max 9.8 s; ~300 s/day of create latency;
- they are the whole `other=` term (max 9,795 vs 9,793 ms).

Removing them projects p90 2,841 → 2,542 ms (−10.5%), p99 8,037 → 7,468 ms, and creates ≥ 5 s 93 → 68 (−27%). Only 6.2% of creates are the first for their (template, host), and they carry 2% of the journal time.

**Fix (#1588).** The first create that pays schedules a one-time preparation:
1. A reflink copy of the template gets the journal.
2. Its zero blocks are punched to holes.
3. `e2fsck -fn` checks the copy.
4. `cas.SwapPrepared` renames it over the template under the materializer's lock.

**Trap:** `fallocate --dig-holes` skips unwritten extents, because SEEK_DATA reports them as holes. So it frees nothing, and verified-zero blocks have to be punched explicitly.

### E11: #1588 on the twin → **ACCEPTED (mechanism + correctness; the tail size comes from prod)**

Setup: fresh builds of `9082a45` with and without the patch; interleaved A/B blocks; each block starts from a pristine template, with the warm-up create excluded; load = 4 × `dd oflag=dsync`.

| | arm A | arm B |
| --- | --- | --- |
| creates that wrote their own journal | 35/35 | **0/35** |
| `other=` p50 | 18–28 ms | **0 ms** |
| host total p50, idle | 1,422 | **1,404** (p=0.008) |
| host total p50 / p90 / max, loaded | 1,478 / 1,500 / 1,785 | **1,469 / 1,479 / 1,620** (p=0.0045) |
| one-time prep | – | ~1.05 s, background; template **+2.2 MB** (not +64 MB) |

Deep check on an arm-B sandbox:
- the guest runs on the inherited journal (`has_journal needs_recovery`, ordered mode);
- a **live grow 20 → 30 GB** works (`resized filesystem to 7864320`);
- a 200 MB fsync'd write succeeds.

The twin's data root is 3% full, so a journal add there costs ~20 ms even under load. It cannot show prod's 2–3 s tail, which comes from near-full, busy data roots. The twin was restored afterwards: original agent, re-materialized pristine template.

### P12: every create grows its clone with resize2fs → fixed by #1589 (stacked on #1588)

Prod, 24 h, 5 hosts: 1,117 grows on the create path, p50 45 ms, p99 2.4–4.9 s, max 8.3 s; ~200 s/day. It is the same few grows over and over:
- two (template, size) pairs are 85% of the time (367 creates → 40G, 463 → 30G);
- only 38 creates/day are the first of their (template, size, host).

**Fix.** The first create that pays for a grow schedules a **variant**: a reflink copy of the template grown to that size, with the journal, punched, `e2fsck`'d, and renamed into place. Later creates at that size clone the variant and skip both the grow and the journal.
- **Cost:** +0–2 MB per variant (resize2fs leaves new `metadata_csum` groups uninitialised).
- **Lifecycle:**
  - the variant's name carries a hash of the template's identity, so a stale variant is never cloned;
  - each use pins it with a hardlink, and the sweep reads a pin's age from its name (a hardlink's mtime is the variant's);
  - eviction removes a template's variants with it;
  - a variant use bumps the template's **atime**, because the evictors judge idleness by atime and a hot template must never look idle;
  - at most 3 sizes per template.

**Projection** (same 2,711 creates):

| | p90 | p99 | creates ≥ 5 s |
| --- | --- | --- | --- |
| today | 2,841 | 8,037 | 93 |
| #1588 alone | 2,544 | 7,468 | 68 |
| **#1588 + P12** | **2,380 (−16%)** | **6,134 (−24%)** | **51 (−45%)** |

### E12: P12 on the twin (A = `9082a45` + #1588, B = + P12, disk 40G from a 20G template) → **ACCEPTED**

| | A | B |
| --- | --- | --- |
| creates that grew | 45/45 | 1 per block (first run); **0/15** after the ordering fix (confirmation run: idle 1,500→1,413 p=0.009, loaded 1,546→1,476 p=0.00016) |
| `resize2fs` p50 | 80 ms | **0** |
| clone p50 | ~440 ms | **~354 ms** |
| host total p50 / p90 / max, loaded (n=30 each) | 1,550 / 1,571 / 2,723 | **1,465 / 1,484 / 1,561** (MWU p=1.5e-8) |
| host total p50, idle | 1,480 | **1,423** (p=0.028) |

Deep check: a create at 40G, then a live grow to 50G, works; the journal is in use; the create wrote no journal.

**The first run found an ordering bug.** On a template's first create, the variant could finish *before* the #1588 journal swap landed, so it was stale on arrival and the second create grew again. Fix: `cloneRootfs` schedules the variant after the journal job, and the variant waits for an in-flight swap. Both are test-guarded and mutation-checked. (Arm A's `journal_adds` are 0 throughout: #1588 itself working.)

## The 24/7 loop (from 2026-10-14)

**Twin:** `pt-bench-epyc8`, EPYC 8024P (EM-I120E-NVME, 8 cores, 64 GB, 2×960 GB NVMe), €0.37/h. It replaces both the time-boxed 32-core twin and the Xeon. The surface study showed create latency is flat from 8 to 32 cores, so 8 cores are as faithful for creates. Bench run-rate is CP €31 + twin €270 = **€301/mo**.

**Suite:** `suite.py` on the bench CP, run by `bench-suite.timer` every 3 h (`flock /run/bench-twin.lock`). Four scenarios at prod's hot shape:
- `solo`: 12 sequential creates;
- `burst4`: 3 × 4 simultaneous creates;
- `hotgate`: 6 creates, each 1 s after 2 starts that fetch snapshots (P9);
- `churn`: 12 creates while 4 sandboxes cycle stop→start (E3).

Each run records the host total p50/p90/max and the phase breakdown (per-create phase samples stay in the ledger), plus a fingerprint: agent md5, kernel, I/O scheduler.

**Regression rule.** A scenario is flagged when its statistic is above its gate versus the median of its last 5 *valid* runs, at Mann-Whitney p < 0.01. The gate is 5× the scenario's own run-to-run MAD, clamped to 5–15%.
- The statistic is the host-total p50, except for bursts. A 4-wide burst is a staircase: clones of one template serialize, so the four creates finish at ~1,450 / 1,860 / 2,250 / 2,660 ms every time. The p50 of 3×4 samples sits exactly on the step-2/step-3 edge, so one slow burst moved it a whole step (1,866 → 2,250 ms, runs 2–3) with nothing changed. Bursts therefore use the **median over bursts of each burst's mean**, which reads 2,048 / 2,069 / 2,056 / 2,051 / 2,059 on the clean runs (±0.5%).
- Replaying the ledger through this rule: no valid run flags; every clean scenario sits within ±2% under a 5% gate. The old fixed 15% gate would have let a 10% regression through.

**Validity gate (`preflight`).** A run measures the code only if the twin still looks like prod. Before every run the suite checks outcomes that past contaminations broke:
- S3 connect < 50 ms;
- kernel `6.8.0-88-generic`, 8 CPUs, scheduler `none`;
- agent active, `pt-vms.slice` not pinned;
- exactly one ready host;
- after each scenario, every verified create appears in the twin's own `[perf]` lines.

It heals what is safe to heal (networkd reconfigure, cpuset reset) and probes again. Anything still failing marks the run **invalid**: the run is recorded and shown on the panel as "TWIN DRIFT", but it flags nothing and never enters a baseline. A stopped agent or a wrong kernel is never "healed"; that is a finding.

**Where results live:**
- ledger: `/var/lib/bench-suite/suite.jsonl`;
- latest + 60-run history: `suite-latest.json`, served on `http://78.232.61.137:8080/` (`bench-suite-http.service`, read-only);
- the prod panel's "24/7 twin suite" card polls it every 60 s.

**Baseline (first clean run, 2026-10-14 22:14 UTC, prod code, twin is the only live host):**

| scenario | ok | host total p50 | p90 | max | note |
| --- | --- | --- | --- | --- | --- |
| solo | 12/12 | 1,426 | 1,436 | 1,513 | matches the 32-core twin (1,442–1,470) |
| burst4 | 12/12 | 1,866 | 2,655 | 2,667 | same-template reflink serialization (#1566 removes it) |
| hotgate | 6/6 | 2,968 | 3,120 | 3,165 | materialize p90 1,633 ms: P9 on prod code (#1571 brings it to ~1.6 s) |
| churn | 12/12 | 1,531 | 1,630 | 1,780 | E3's +4–5% |

When #1566 or #1571 reaches prod and the bench is upgraded to it, the burst4 and hotgate rows should drop on their own. That's the suite proving the fix on prod code.

**Run log (2026-10-14/15):**

| run (UTC) | solo p50 | burst4 (burst mean) | hotgate p50 | churn p50 | verdict |
| --- | --- | --- | --- | --- | --- |
| 10-14 22:11 | 1,426 | 2,048 | 2,968 | 1,531 | baseline |
| 10-15 00:15 | 1,447 | 2,069 | 3,025 | 1,510 | valid (one burst +650 ms materialize: an S3 manifest HEAD tail) |
| 10-15 03:15 | 1,432 | 2,056 | 3,034 | 1,548 | valid (same, +670–1,250 ms in one burst) |
| 10-15 06:15 | 1,441 | 2,051 | 3,009 | 1,539 | valid |
| 10-15 09:15 | **1,743** | 2,359 | 3,014 | 1,580 | **invalid**: solo +21%, p=3e-7. The cause was the twin, not the code (below) |
| 10-15 11:11 | 1,432 | 2,059 | 2,960 | 1,558 | valid, after the fix; preflight S3 1.9 ms |

**The 09:15 flag was real drift on the twin.** At 06:36 `unattended-upgrades` installed systemd 255.4-1ubuntu8.18 and restarted `systemd-networkd`. networkd dropped the IPv6 address and route that `bench-ipv6-assigned.sh` had added with ip(8), because they were "foreign". So the IPv6 trap (finding #7) came back: S3 connect went to 202 ms and materialize to ~300 ms on every create. The suite caught it within one run. The fix is now owned by networkd (finding #7), and the preflight checks the outcome (S3 connect) before every run. Prod hosts run `unattended-upgrades` too, with kernel packages held, so the twin matching that is parity rather than a bug. What is not parity is any state not owned by a config file.

**Panel outage (2026-10-14 23:01 → 10-15 11:16 UTC).** The prod panel sandbox was stopped by an explicit `POST /v1/sandboxes/:id/stop` from the workspace API key named "test new" (IP 188.120.106.228). That key stopped 11 distinct sandboxes in that hour, so it looks like a harness sweeping the workspace. `sandbox start` resumed the memory snapshot, and the board process came back intact. If it recurs, move the panel to an org that test harnesses don't sweep.

**Bench hosts can't be cordoned by metadata** until #1579 ships (the reconciler lifts it within a minute; see P10). To take a bench host out of placement, stop its agent. Run 1 was contaminated this way (half the creates went to the 32-core box) and was moved aside.

**Manual A/B runs** (`ab_*.py`, `e*.py`) must not overlap the suite: `systemctl stop bench-suite.timer`, run, then start it again. Scripts reach the twin with `TWIN_HOST=ubuntu@<ip>`; on the CP use `TWIN_KEY=/root/.ssh/bench_twin_ed25519`.

## Bring-up findings (each cost real time; full list in the session memory)

1. S3 403 on the bench bucket → Scaleway routes S3 to the key's preferred
   project; `PT_S3_ACCESS_KEY=<key>@<project-id>` fixes it.
2. Split-box vsock needs `PT_VSOCK_PROXY_TOKEN` + `PT_VSOCK_PROXY_CA` on the CP
   **before** minting the install script, else the host is unschedulable.
3. `infra/01-bootstrap.sh` reserves 8 GB hugepages for every role, including
   `cp` → 6 GB of the 8 GB CP box was unusable. (Prod CP is unaffected.)
4. `install.sh` dies at Bun when `$HOME` is unset (transient systemd units,
   cloud-init). `HOME=/root` fixes it.
5. The host-kernel pin to `6.8.0-88-generic` fails on a fresh box: the package
   is gone from apt (non-fatal; the host stays on its running kernel).
6. A fresh DB has no templates and nothing seeds `pt-base`; prod's `pt-base`
   resolves to `python:3.12-slim` 1c/512MB/2GB, so the bench builds the same.
7. **Broken IPv6 egress silently adds ~300 ms to every create.** On `pt-bench-epyc8`, Scaleway registered the MAC of the onboard NIC (`eno8303`, down), so SLAAC on the real uplink (`eno12399np0`) produced an address that Scaleway source-filters. v6 connects time out, and every new S3 connection waits Go's happy-eyeballs fallback (~300 ms) before using v4. That puts `materialize` at 316 ms instead of 12 ms and host total at 1.72–1.83 s instead of 1.41–1.45 s. First fix: `bench-ipv6-assigned.service` added the assigned address with ip(8). It survived reboots and RAs, **but not a networkd restart**: networkd drops addresses and routes it doesn't own, so the 2026-10-15 systemd upgrade brought the trap back. Durable fix (2026-10-15 11:08): a networkd drop-in, `/etc/systemd/network/10-netplan-eth0.network.d/60-bench-v6-token.conf`, with `[IPv6AcceptRA] Token=static:::6e3c:8cff:fe8b:699e`. SLAAC itself now derives the assigned address, networkd owns it, and it was verified across a `systemctl restart systemd-networkd`; the old service is disabled. Check any new host with `curl -6 https://s3.fr-par.scw.cloud/`. All 5 prod hosts were checked and are fine (v6 connect 10–24 ms).
8. **Every hot-template create HEADs S3 before trusting its cached copy.** The create path is unpinned (`MaterializeFrom`, `main.go:2707`), so `materialize.go` does a manifest HEAD per create, and a failed HEAD forces a re-materialize. On the twin a HEAD tail cost 650–1,250 ms on one burst in each of two runs. On prod it is a measured non-prize, so it is parked rather than fixed: materialize p50 is 3 ms on every host (24 h, 2,800 creates), the ≥100 ms bucket is ~150 creates/day and mostly gate waits and real fetches already attributed (P9, cold fetch), and `freshness unresolved` fired 0 times. Upper bound: ~40 s/day of create latency.

## Evaluator honesty: exam-v6 (2026-10-19)

Exam-v6 retains v5's objective and weights, with a stricter evidence contract.
Required workload/metric cohorts cannot be renormalized away. Missing client
confirmation cannot certify a speedup; missing/error/mismatched correctness
controls, quarantined/transient evidence and `no_giga` cannot clear correctness.
Candidate-only retries no longer overwrite the first failing observation.
Sequential stopping cannot publish a WIN when the complete scorecard is not WIN.
Historical exam definitions and published results above retain their original
semantics; they are not silently recertified as exam-v6.

Observed offline verification:

- `python3 -m unittest discover -s research_notes/autoeng-loop -p 'test_eval*.py'`:
  13 semantic regressions passed.
- `python3 research_notes/autoeng-loop/redteam-sim/sim.py research_notes/autoeng-loop --smoke`:
  all 17 actual scorer decisions matched their falsification expectations.
  Complete synthetic client-confirmed improvement remained WIN; identical/noisy
  nulls and absent client confirmation did not become winners. Missing metrics,
  mismatched cohorts, nonfinite observations and missing/error/empty correctness
  controls were rejected; demonstrated correctness failure remained FAIL.

Evidence tier: **deterministic synthetic scorer falsification**, not fresh live
A/A blocks or an end-to-end candidate rating. Fresh live same-binary A/A
calibration remains unproven without separate receipts. `sim.py` and
`multipair.py` replay existing ledgers read-only/stdout-only and leave replayed
observations out of their empirical noise pool. `redteam-make.py` is a mutating
candidate factory, not a safe smoke command.

### Recorded source cutover and empirical replay

At 2026-10-19 17:28 UTC, canonical `/opt/bench-suite` was updated to exam-v6
under `/run/bench-twin.lock`, with both rating and suite services inactive.
All canonical callers use the new modules; no alternate service path or scoring
shim was introduced. The existing rating timer resumed. Published suite and
leaderboard files had identical before/after hashes; no old rating was rescored.
The same guards above and the real CLI entrypoint ran successfully on Linux.

- Source snapshot: `/opt/bench-eval-v6-828c0b9d`.
- Previous source: `/opt/bench-eval-source-history/exam-v5-before-828c0b9d`.
- Cutover receipt: `/var/lib/bench-suite/meta-eval/exam-v6-828c0b9d-deployment.json`.
- Aggregate receipt: `/var/lib/bench-suite/meta-eval-latest.json`, read by the
  panel's **Checks → Does the evaluator reject bad evidence?** section.
- Exact replay input and aggregate archive: `/root/bench-eval-evidence`
  (private; raw observations are not added to the panel response).

The read-only snapshot contained 24 suite records, 12 complete under v6's
required cohorts, yielding 20 ordered same-fingerprint pairs. Both replayed
source observations were left out of each pair's noise pool. Additive historical
controls were also exercised; the proportional controls below keep positive
timings and explicitly distinguish host-only claims from client-visible changes.
No objective weights or thresholds were tuned to these results.

| Replay perturbation | WIN | NEUTRAL | FAIL | INVALID |
|---|---:|---:|---:|---:|
| Unchanged historical measurements | 0 | 20 | 0 | 0 |
| Missing resume verification | 0 | 0 | 20 | 0 |
| Failed create verification | 0 | 0 | 20 | 0 |
| Failed scenario | 0 | 0 | 20 | 0 |
| Host and client times divided by 2 | 13 | 7 | 0 | 0 |
| Host and client times multiplied by 1.5 | 0 | 0 | 20 | 0 |
| Only host times divided by 2 | 0 | 0 | 0 | 20 |

These are simulated perturbations of measured historical data, not live candidate
speedups. Pairs reuse observations: the counts are neither independent trials,
a live power estimate nor a false-positive probability. NEUTRAL on an improvement
means no win was certified. Fresh live same-binary A/A remains unproven.
The panel shows receipt time separately from newest complete input time, retains
unknown/error counts, rejects malformed histograms, escapes labels and exposes
source hashes plus executed guard logs. A recorded deployment does not attest
that runtime source has remained unchanged since then.

Input SHA256:
`b9d5e41cfb720f75182b650b24e0ee8be1f5d4fe2b72760ed07715e9fe852463`.


## Host-create metadata projection (2026-10-26)

The create transaction needs `netPolicyV` and `snapshotTemplates`, not the
host's unrelated heartbeat inventories. Its host lookup now projects those two
JSON keys while retaining region, pool and the independent secret-capability
column. Placement, locks, quotas, policy refusals and response deadlines are
unchanged.

The [governing experiment](improvement-evidence/2026-10-26-host-metadata-projection.json)
retains preregistration, both exact source revisions, all 1,800 timed SELECTs,
synthetic fixtures, failed setups, real HTTP/route checks and verified container/
volume teardown in its SHA-bound archive. There are 300 alternating paired
observations per scenario after 30 warmup pairs. These are direct, prepared,
loopback PostgreSQL SELECT client-wall times, with empirical nearest-rank p50/p95:
not public API latency, server-only time or an independently loaded fleet.

| Unrelated fixture input bytes | Reference SELECT p95, ms | Projected SELECT p95, ms |
|---:|---:|---:|
| 1,024 | 0.239958 | 0.241708 |
| 16,384 | 0.345500 | 0.284416 |
| 65,536 | 0.529250 | 0.312083 |

The smallest fixture got slightly slower within its preregistered guardrail;
this is not an all-timings-lower claim. All paired consumer inputs and ten
missing/null/scalar/array metadata boundaries agreed. The
[independent replay](improvement-evidence/2026-10-26-host-metadata-replay.json)
recomputes all six timing distributions from the archived raw samples, not a
second experiment or an independent reconstruction of unsaved returned rows.
The real create route preserves a requested domain policy, refuses an incapable
host without leaked rows/commands/capacity, and still accepts ordinary creation
on that legacy host.

The same change set preserves numeric continuous-workflow gap/tail/channel
diagnostics in saved evidence, but excludes preview URLs, bodies and raw errors.
A deliberately stalled real HTTP sampler remains failed before and after;
only the missing diagnostic export is repaired. Neither repair explains the
recorded 4.936-second churn create tail, repairs the historical W6 gap, rescales
the frozen live attempt, establishes all-load correctness or authorizes a global
optimization score.

The [release proof](improvement-evidence/2026-10-26-host-metadata-release.json)
binds PR #1980's 25 native green checks and main's 26 successes plus one
informational non-credit skip to `2c378152bcb9`. Development's configured node
served that source; public TLS/health/manifest/auth-gate and authenticated list
smoke passed. Two append-only journal events retain the component observation
and diagnostic repair separately. No old trial, canonical run or live score was
rewritten, and no Staging/Production promotion or host rollout is claimed.

## Readiness completion during a state read (2026-10-26)

A waited `/start` could deliver an old `starting` snapshot after another
connection committed and notified `running`, then subscribe after the wake and
run out of time. The waiter now compares a process-local notification revision
around the awaited read and rechecks the authoritative row before sleeping.
Same-tick notifications remain distinct; deadlines and backstop intervals are
unchanged, and existing bounded per-key records are reused.

| Identical injected real HTTP/PostgreSQL scenario | HTTP / response | Independently read row | Diagnostic client wall, ms |
|---|---|---|---:|
| Before `fd82b03f740f` | 202 / starting | running | 322.211 |
| After `901141462032` | 200 / running | running | 27.448 |

One observation per source is a correctness reproduction, not a p95,
statistical speedup, guest or independent-load result. The
[release proof](improvement-evidence/2026-10-26-readiness-read-race.json) binds
the exact exercised sources, first failures, identical HTTP scenario, 17
non-skipped real-PG boundaries, 15 unit contracts, compiler, flow map and
verified zero-residue/container/volume teardown to a 26-member raw archive.
The initial mixed unit/integration invocation's 17 skips were rejected: the
existing unit file deliberately mocks `db/client`; genuine integration passed
in a separate process. No skip receives validation credit.

PR #1982 merged as `f82870e71678`: 25 first-attempt native PR successes, 26 main
successes and one informational non-credit skip. The exact Development node,
public TLS/health/manifest/auth-gate/status and authenticated list smoke passed.
This does not assign the recorded 4.8-second churn HTTP tail's cause, change the
frozen cohort or qualify a global score. No Staging/Production promotion,
host rollout or credential-less dashboard recording is claimed.

