# Load: what we test under load, and why

Correctness checks (the rest of `verify/giga`) answer *does it work?*. This file is the
spec for the other question: **does it still work, and how fast, when many things happen
at once?** Every scenario below exists because prod either hurt users that way already,
or would if a number moved. [METRICS.md](METRICS.md) defines the metric names used here.
[STARTKINDS.md](STARTKINDS.md) covers single-operation latency.

Status: **built** = a check in `checks_load.py` (or the named file) runs today; **spec** =
defined here, not yet built.

---

## 1. Principles (apply to every scenario)

1. **Correctness under load is part of the result.** Every operation a load scenario
   issues is verified: an exec's output, a file's sha, a resume's RAM/process/clock.
   A fast wrong answer is counted as an error, never as a fast answer. A 2xx create
   that never reaches `running` is an error.
2. **Open loop for latency, closed loop for capacity.** A closed loop (N workers, each
   waits for its last op) slows down when the platform slows down, so it hides
   latency: this is *coordinated omission*.
   - Latency scenarios drive **open-loop** Poisson arrivals at a target rate. Each
     op's latency runs from its *intended* start time, not from when a worker got
     free.
   - Capacity scenarios (knee, max sustained rate) may use closed loops, and say so.
3. **Sheds are reported, never hidden.** A 429/503 is a *shed*: the platform refused,
   and a client must retry. Each scenario reports, separately:
   - admitted-op latency;
   - shed counts by code;
   - hard errors: anything else that isn't the promised contract.
   A scenario cannot look fast by refusing work.
   - Open-loop timings include retry/backoff and client queueing from the intended arrival.
     Focused checks using `core.clock()` exclude 429 backoff and report it separately;
     those timings are not interchangeable with end-to-end load latency.
   - Org rate limits are a feature under test only in L19. Everywhere else, the
     scenario spreads load over enough orgs that the per-org limit (20 writes/s
     sustained) is not what it measures.
4. **Warm-up, steady state, repeats.**
   - The first 60 s (or the first 10% of ops) are warm-up and not scored.
   - A sustained scenario is scored only once its rolling p50 has stopped trending
     (slope under 2% per minute).
   - Every scenario runs ≥2 times, and the report gives the spread. One run is
     never a result.
   - Sample quantiles keep their interpolation and rounding and never reorder the
     caller's observations. Compute a distribution from one owned sorted copy.
     Aggregation/replay CPU time is harness cost, not a faster Platinum operation.
5. **Telemetry with every run.** Each scenario samples once per second:
   - **Host:** CPU, memory, disk and IO.
   - **CP:** `/health` round-trip, RSS, DB pool in-use/wait, request rate, shed rate.
   - **DB:** active connections, slow queries.
   - **S3:** ops and bytes.

   A latency regression without the telemetry that explains it is half a finding.
   A rolling point selects one completion snapshot for its half-open one-second
   counters and ten-second success tails. Late appends cannot mix cohorts within
   that point; out-of-order completion timestamps remain eligible. Reuse one
   distribution per operation without changing interpolation or rounding.
   Lower observer CPU is harness overhead reduction, never a faster SUT or
   permission to rescore an old run.
6. **Net of idle.** Host and CP cost per op subtract the idle burn measured just before
   the run (`Meter.baseline`).
7. **Leave nothing behind.**
   - Every sandbox carries `giga_run`, and the run sweeps it.
   - A scenario that leaves a sandbox, template, key, volume or IP allocated fails,
     even if every op passed.

### Measurement validity and independent correctness

Load and correctness are separate evidence streams. Aggressor request counts alone do
not prove a workflow works: independent victim probes must verify its response/state
while the aggressors run. A missing fixture, skipped check, dead sampler, incomplete
repetition set, stale baseline, or failed generator is **unproven**, not a pass.
Load Lab exposes `verdict: PASS | FAIL | INVALID` with structured `verdict_reasons`.
A proved wrong result or state loss remains FAIL even if other measurements are invalid.

Resume state proofs use typed failures, not error-message matching. `state_loss`
(SEVERITY-1) requires a successful probe proving missing/different RAM bytes, a
missing pre-stop process, or a finite guest clock more than 2.5 s outside the
observer's complete request interval; an observer wall-clock step invalidates that
clock proof. Midpoint skew from a slow exec whose timestamp is inside that interval
is `state_probe_latency`, still FAIL, not clock loss. HTTP 429/503, transport errors,
nonzero probe exits and malformed/empty responses are `state_probe_incomplete`,
also FAIL with their original error retained, never corruption evidence. Neither
incomplete nor slow probes replace/re-arm the original RAM/process oracle. A
stalled counter is an availability failure; a successfully sampled counter
rollback is state-loss evidence.

`OpenLoop` retains every intended arrival. `client_saturated` and unclassified worker
exceptions are harness rows; they do not inflate platform errors or disappear from
offered load. Consumers must reject generator-invalid measurements before interpreting
latency/rate guardrails, retaining independently observed product failures.
Completed futures are drained during arrival generation rather than retained
until the load ends. Future tracking is bounded by active/between-dispatch
completions; the complete result ledger still grows with offered arrivals.
Worker aborts must propagate during dispatch or the final joined drain, never
return a partial batch that surviving operations could make look successful.
A missing joined completion invalidates the entire invocation, including a
handoff exception that the standard Future callback mechanism logs and suppresses.

Open arrivals and closed-loop capacity deadlines use monotonic time; an observer
wall-clock correction cannot compress or extend the declared load. Wall samples
are bracketed by monotonic reads. A divergence over 1 ms beyond those sampling
intervals records `clock_step_s` and invalidates the whole timing cohort, including
a transient fault seen only by a worker. Raw timestamps remain unchanged: negative
or inflated wall durations are evidence, not scoreable latency. Verified wrong
responses/state loss still produce FAIL, not INVALID. Solo-control rows are saved
before generator qualification and filtering, so an incomplete or clock-skewed
control cannot silently become the benchmark baseline.

The scored counters are operation cohorts, not HTTP attempt counts:

| Field | Meaning |
| --- | --- |
| `offered_n` | All scored intended arrivals, including unsent/harness arrivals |
| `sent_n`, `completed_n` | Non-harness terminal operation rows |
| `admitted_n` | Terminal HTTP 2xx; not a correctness verdict |
| `completed_in_window_n` | Non-harness operations whose raw completion falls inside the offered window |
| `harness_n` | Scored arrivals the generator could not measure correctly |
| `achieved_offered_per_s` | Scored offered arrivals divided by the scored offered window |
| `completed_per_s` | Completions inside that window divided by its duration |

Warmup is cut on intended arrivals, never on slow drain time or after filtering out
harness rows. `raw_end`, `raw_ms`, and `raw_service_ms` retain verification/post-work
that is excluded from operation latency. Legacy `ok_per_s` includes drain time;
`run_mix.offered_per_s` remains the configured target, not achieved throughput.
`run_mix.harness_share` covers the whole run; `harness_n` covers scored arrivals.

`wf.files.stop_start`, `wf.files.fork_isolation`, and `wf.files.snapshot_clone`
provide bounded correctness victims for Load Lab's `checks` list. Expected bytes and
metadata originate in the client, not a guest checksum file that could be corrupted
with the data. They check binary/empty/text/Unicode paths, modes and supported links,
overwrite/append/truncate/fsync, resume, independent fork writes, named snapshot clone
and rollback. State loss is explicit. They prove API cleanup, not physical reclamation;
they do not claim archive, remote eviction, shared-volume, sparse-file, xattr or
crash-consistency coverage. Those need their own fixtures and saved load evidence.

`wf.files.atomic_visibility` joins every started worker before classifying its
observations. An authoritative coordinator stop remains nonpassing incomplete
execution, including when its wire-overlap stage finished but its durability
checkpoints did not. `atomic_worker_cancellations` records cancelled workers
separately from `atomic_worker_failures`. Observed wrong bytes, HTTP/transport
failures and unexpected worker faults take precedence over cancellation; request
and admission deadlines remain failures. Cancellation never earns overlap or
durability credit, forgives cleanup failure, or reclassifies saved historical runs.

Create/flood aggressors require both exact exec output and exit code zero.
The stop-storm aggressor verifies that its RAM fixture was actually written before
stopping any guest; dirty bytes are capped at a quarter of the guest's RAM and
recorded as `dirty_memory_mb`. A failed preparation makes that load unproven,
not a successful storm over untouched memory.
After a failed stop/start cycle, C3 retains every stop/start result and its real
shed/error counts in `generator_invalid.lifecycle_failed`, then stops as INVALID.
It never dirties a guest its own failed start left stopped or labels the resulting
expected exec 409 a product error. Failed victim operations remain failures.
C2 requires a confirmed stop for every member before offering a resume burst.
A failed or timed-out stop invalidates the whole burst before publication,
eviction or start; real errors and admission sheds remain recorded separately,
with no successful-resume credit. Remote rounds require publication for every
member and never substitute local resumes for missing remote evidence.
An observed partial, failed or empty-memory upload is terminal for that
publication window: a later SID-only completion cannot authorize eviction.
This journal proof is window-scoped, not generation attestation. Missing
publication is invalid generator evidence, not proof of RAM/process loss;
independently observed state loss still fails.
Arming a RAM/process proof clears the previous probe's PID publication before
launching its replacement. A stale PID file cannot satisfy readiness for a new
process; a failed reset or unpublished replacement remains failed preparation.
This does not forgive a previously observed RAM or process loss.
C6 rotates create/delete churn independently of its every-40th-arrival selector;
otherwise 2/8-box rounds concentrate every churn request in one tenant.

Run `bun tests/test.ts run giga-harness` for detector regressions. A passing detector
suite is not a live platform result. `giga.py run` exits 1 for any failed/error check,
including `kind=perf` load checks; 2 for empty, excluded, or explicitly skipped work.
The campaign shell launchers preserve measurement failure through cleanup and exit
nonzero when any attempted item or its cleanup fails.


## 2. Where load runs

| lane | what it is | used for | limits |
|---|---|---|---|
| **twin** | bench CP + one Elastic Metal host (8 CPU / 64 GB, prod kernel + CH), `/run/bench-twin.lock` | single-host capacity, storms, interference, pressure; release gating | one host, so nothing placement-related. Shared with ratings and the suite, so load runs only in windows (`twin-run --wait`) |
| **load lane** | its own CP + 2 Elastic Metal hosts, isolated from the twin | multi-host: placement, fairness across hosts, relocation, remote resume across hosts, chaos, long soaks | shared by load campaigns; take the lane lock and record the actual build/config |
| **dev** | Development lane, 2 hosts | small-scale multi-host behaviour after every deploy (devwatch) | shared with the team, so ≤4 concurrent boxes from giga |
| **prod** | synthetic only: pulse + journey | measuring running prod from outside; **never load** | ≤10 boxes per hour, Kortix-owned workspace |

## 3. Scenario catalogue

Each scenario lists:
- **Why:** the prod incident or prod data it answers to.
- **Load:** the workload shape and scale.
- **Measure:** the metrics, beyond the per-op latency/shed/error triple every scenario reports.
- **Pass:** the guardrail. Breaking it is a FAIL in the report; in the release gate it is
  a FAIL when the candidate breaks it and the baseline does not.

### A. Capacity and throughput

**L1 `load.ramp_create`, create knee** (built)
- **Why:** how many creates at once before users feel it.
- **Load:** closed loop, concurrency 1, 2, 4, 8, 16 and 32 of create → first exec → delete, pt-base 1c/1 GB.
- **Measure:**
  - TTFC p50/p90/p99 per step;
  - cycles/s;
  - the knee, the first concurrency where p50 is ≥2× solo or ≥1% of cycles fail;
  - CP CPU ms per cycle.
- **Pass:** the knee does not move left. Throughput at c=8 doesn't drop by more than 10%.
- **Twin, 2026-10-16:** knee c=16, 5.74 cycles/s at c=8.

**L2 `load.create_storm`, burst admission** (built)
- **Why:** agent fleets start dozens of boxes at once. 13% of prod creates overlap another.
- **Load:** 50 creates arriving in 10 s.
- **Measure:** admitted count, p99, refusal codes, time to refusal.
- **Pass:** every refusal is a fast 429/503 with a machine code (<2 s), never a timeout. Admitted p99 ≤ 2.5× solo.

**L3 `load.sustained_prod_mix`, prod's own mix** (built; to extend)
- **Why:** prod's daily mix per create is 1 create : 7 starts : 95 execs : 400 GETs : 118 exposes (`prod_weights.py`).
- **Load:** 8 boxes for 600 s.
- **Extensions:**
  1. **Open-loop arrivals** at 1×, 2× and 4× prod's average rate.
  2. **Spread across ≥8 orgs**, so the per-org limit isn't what is measured.
  3. **Starts become remote resumes in prod's proportion (88%)**, with evicted snapshots.
- **Measure:** per-op p50/p90/p99, hard errors, sheds per code, cost per op.
- **Pass:** hard errors ≤0.1%. At 1× and 2×, every op's p99 is within 1.5× its solo value.
- **Extensions built as `load.prod_mix_open`** (`checks_load.py` + `loadmix.py`; opt-in `GIGA_LOAD=1`):
  - **Pool:** boxes spread round-robin over the target's orgs (bench: 10 load orgs, `meta.org_key_files`). Each box is armed with RAM and a live process, so every resume is verified.
    Recreates claim the old running box before creating its replacement, so the new
    box cannot be selected instead and silently grow the pool. No replaceable box
    is harness under-delivery. The stopped-box reserve is fixture availability,
    not a reservation of host CPU/RAM for victims; concurrent churn can exhaust
    real allocation limits, and refused victims stay failed.
  - **Arrivals:** `loadkit.OpenLoop` at 1×, 2× and 4× of 17.96 ops/s (prod's daily average); each op is drawn from the mix.
  - **Starts take an already-stopped box.** A background stopper keeps a reserve. For 88% of slots it waits for the host's `snap → S3 elapsed=` line (one journal follower per host), then evicts the stop snapshot like prod's evictor, so those starts fetch. Start latency runs from the intended start to the first exec; `verify_state` runs after it and is taken back out (`post_ms`).
  - **Solo baseline first:** get ×20, exec ×20, expose ×10, local and remote resumes ×4 each, create ×3.
  - **Harness rows:** an arrival with no ready box is a harness row, not a platform error. Above 1%, the run is INVALID (skip with the reason).
  - **Deviation:** expose is verified by its response (a URL), not fetched through the edge; L12 owns the edge.
- **Results, load lane, 2026-10-16** (run `20261016T212708-795f40`): prod code e4ebc8cd8, 2 hosts, 11 orgs, 88% remote starts, 10 min per level. **FAIL** on the remote resume tail.

  | level | ok ops/s | hard errors | create p50 / p99 (sheds) | remote resume p50 / p99 (sheds) | local resume p99 | exec p99 | GET p99 |
  |---|---|---|---|---|---|---|---|
  | solo | — | 0 | 928 / 932 | 418 / 465 | 385 | 20 | 18 |
  | 1× (18/s) | 18.1 | 0 | 820 / 851 (3/15 × 503) | 454 / **2,993** (16/108 × 503) | 575 | 25 | 21 |
  | 2× (36/s) | 35.7 | 0 | 823 / 1,099 (0) | 476 / 1,031 (0) | 467 | 24 | 23 |
  | 4× (72/s) | 71.8 | 1 / 38,926 | 893 / 1,082 (15/61 × 503) | 633 / **8,785** (81/366 × 503) | 1,764 | 45 | 43 |

  - **The remote resume tail is the only guardrail break:** p99 is 6.4× solo at 1× and 2.2× at 2×. It is prod's most-weighted start kind (exam weight .863).
  - **Cause (host `[resume-timing]`):** the restore itself stays under 0.65 s. The tail is the S3 fetch's `memory_materialize` phase, whose slowest fetches cluster at 8.2–8.6 s on both hosts. A fixed stall, likely a chunk-GET timeout plus retry (giga-findings.md).
  - **503 sheds on starts:**
    - 15% of remote resumes at 1× (the first level, just after the pool filled);
    - 0 at 2×;
    - 22% at 4×.

    Prod's `/start` 503 share is 15.6% (#1596).
  - **Everything else:**
    - exec, GET and expose stay ≤1.3× solo at 1× and 2×;
    - local resume p99 is 4.6× at 4×;
    - hard errors: 1 in about 68k ops.

**L4 `load.noisy_neighbour`, host contention** (built)
- **Why:** one tenant must not slow another on the same host.
- **Load:** 2 × 4 vCPU neighbours spin every core and rewrite their disks; a victim measures.
- **Measure:** the victim's CPU-loop slowdown, fsync'd-write slowdown and exec RTT, plus a create on the saturated host.
- **Pass:** CPU ≤1.5×, fsync ≤2×. The create is placed elsewhere or refused fast (<2 s).
- **Known bug:** it was refused only after 27.7 s of retries.

### B. Start and stop storms (the 88% of prod starts that are resumes)

**L5 `load.resume_storm`** (built, `checks_load_storms.py`; opt-in `GIGA_LOAD=1`)
- **Why:**
  - after a host restart, a deploy or the morning rush, many stopped boxes start at once;
  - 88% of prod starts are fetch-resumes whose cost is the S3 fetch;
  - the L2 cache is undersized.
- **Load:**
  1. Stop N boxes (twin: 24; lane: 60) holding 256 MB of dirty RAM and a live process each.
  2. Evict their local snapshots for the remote variant.
  3. `/start` them all within 5 s.
  4. Run the local and remote variants, and a 50/50 mix.
- **Measure:**
  - TTFC distribution;
  - S3 GET MB/s and the request count;
  - the L2 cache hit rate;
  - host fetch phase vs warm phase (`[resume-timing]`);
  - first and last box running;
  - the state check on **every** box.
- **Pass:** 0 state losses (a cold boot counts as a failure). Remote p99 ≤ 3× solo remote. No box is left in a transitional state after 120 s.

- **Results:**
  - Dev smoke 2026-10-16 (4 boxes, local only, `GIGA_LOAD_SMOKE=1`): PASS, TTFC ~1.1 s, 0 state losses.
  - **twin** (`bench`, 1 host × 8 CPUs, 24 × 1c/1 GB boxes, 256 MB dirty RAM each), run `20261017T140938-f99e85`: **PASS**.
    - **Local:** 24/24 running on the first try. TTFC p50 339 ms, p99 908 ms. Last box running 5.7 s after the first `/start`.
    - **Remote** (published, local copy evicted): 24/24. TTFC p50 915 ms, p99 1,235 ms (solo remote 794 ms). Host fetch p50 541 ms.
    - 0 state losses; host CPU peak 86%. The solo first resume after create is slower (p50 1,056 ms) than storm resumes.
  - **lane** (`lane`, 2 hosts × 8 CPUs, 36 boxes), run `20261017T124145-3d5e95`, local: **FAIL**.
    - **Started (22):** p50 900 ms, p99 1,259 ms, against 294 ms solo; 0 state losses.
    - **Refused (14):** `503 host saturated` (`capacity`, `cpu_saturated`). Host CPU peaked at 98%, and they were still refused after ~22 s of client retries.
    - Same mechanism as prod's `/start` 503s (giga-findings.md). That run predates the shed-aware harness; reruns retry sheds up to 120 s.
  - **lane**, run `20261017T125041-dad6a4`, remote: **PASS**. 36/36 on the first try; TTFC p50 477 ms, p99 562 ms (solo 532 ms). Host fetch p50 149 ms on the lane's NVMe hosts, against the twin's 541 ms. 0 state losses.
  - **lane**, run `20261017T221154-51e8f6`, mix (18 local + 18 remote): **PASS**. 36/36 on the first try; TTFC local p50 389 / p99 551 ms, remote p50 512 / p99 766 ms; fetch p50 164 ms; 0 state losses; host baseline 13% CPU.
  - **lane, round 2** (idle lane, 13% baseline; harness retries sheds like an SDK):
    - **local** `20261017T221629-9c5ece`: PASS on the rules, but **13 of 36 starts shed** (52 × `capacity`).
      - First-try starts: p50 760 ms, p99 1,084 ms.
      - **Shed starts reached running only after ~40.5 s.**
    - **remote** `20261017T221902-df4ecb`: PASS, 36/36 first try, p50 527 / p99 986 ms, fetch p50 169 ms.
    - **mix** `20261017T223642-572ba2`: PASS, 36/36 first try, p50 465 / p99 660 ms.

**L6 `load.stop_storm`, snapshot upload storm** (built, `checks_load_storms.py`; opt-in `GIGA_LOAD=1`)
- **Why:**
  - every stop writes a snapshot locally (~165 MB of host writes per stop), then publishes it to S3;
  - #1560 (ionice) and #1602 (stop-snap TTL + disk guard) exist because stop I/O starved the host;
  - the 2026-10-11 migration spilled to disk and hit ENOSPC.
- **Load:** M running boxes (twin: 24) with dirty RAM (512 MB each) stop at once, while a victim box runs an exec/file loop and a create loop on the same host.
- **Measure:**
  - stop latency;
  - time until each snapshot is published (`snap → S3 elapsed`);
  - host disk peak and IO wait;
  - the victim's exec p99 and create TTFC during the storm.
- **Pass:**
  - every snapshot is published within 5 min;
  - the host data disk never crosses its guard;
  - the victim's exec p99 ≤ 3× solo and create TTFC ≤ 2× solo;
  - a resume of each box afterwards passes the state check.

- **Results:**
  - Dev smoke 2026-10-16 (3 boxes, 512 MB dirty RAM each): stop p50 **13.3 s**; victim create p50 715 → 1,884 ms (2.6×, 3 samples); after resume, **one guest clock was 2.82 s off** (state check limit 2.5 s).
  - **twin**, run `20261017T142703-a45e0d`: **FAIL** on the victim's exec tail.
    - **Stops:** 20 × 1c/2 GB with 512 MB dirty RAM each. Stop p50 3.5 s; all stopped in 4.7 s.
    - **Victim exec:** p50 6.0 → 6.4 ms; **p99 20.3 → 216.5 ms (10.7×)**.
    - **Victim create:** p50 816 → 916 ms (1.12×, passes).
    - **Host:** disk write 3,024 MB/s, busiest disk 98%, iowait 82%, 6.5 GB dirty.
    - **Publication:** p50 120 s, max 143 s (all ≤ 5 min), at a 256 MB/s upload ceiling.
    - **After:** every box resumed as the same machine. Finding in giga-findings.md (#1560 is still open).
  - **lane**, run `20261017T215215-f793c4`: **FAIL**, the same stall at 32 boxes.
    - **Stops:** p50 4.3 s.
    - **Victim exec:** p99 16.4 → 215.5 ms (13.1×), max 618 ms.
    - **Victim create:** 792 → 793 ms.
    - **Host:** busiest disk 99.9%, 3.0 GB/s writes, 7.1 GB dirty.
    - **Publication:** p50 118 s, max 211 s.
  - **lane, round 2**, run `20261017T222411-2762f6`: **FAIL** again on an idle lane.
    - **Victim exec:** p99 19.7 → 215.4 ms (10.9×).
    - **Stops:** p50 2.5 s.
    - **Publication:** p50 115 s, max 148 s.

**L11 `load.fork_storm`** (built, `checks_load_storms.py`; opt-in `GIGA_LOAD=1`)
- **Why:** agents fan out: `flow.fork_fanout_5` takes 1.5–3.1 s for 5 forks.
- **Load:** one 1c/2 GB pt-base parent with a working set on disk (twin 512 MiB, lane 768 MiB) forks 5, 10, 20 (and 36 on the lane) children at once.
- **Measure:**
  - TTFC per child, ending at a trivial `echo ttfc`, and its phases: the fork call (`post_ms`: the parent's snapshot plus admission) and time to `running`;
  - the working-set hash per child, checked AFTER the clock (`hash_ms`);
  - host disk used per child (reflink/CoW sharing);
  - parent exec latency during the fan-out.
- **Pass:**
  - each child sees the parent's files, and siblings don't see each other's writes;
  - per-child disk ≤10% of the parent's;
  - no fork shed (a 503 is not retried: it is reported as a shed);
  - child p99 at 20 ≤ 1.5× a single fork (was 3×).

- **Results:**
  - Dev smoke 2026-10-16: a single fork succeeded; 3 forks at once were all refused 503 `host saturated`, reported as sheds.
  - **twin**, run `20261017T143836-c3a904`: **PASS**. Parent 1c/2 GB with a 512 MB working set on disk.
    - **TTFC p50:** 2.6 s at 5 children, 3.6 s at 10, 6.7 s at 20, growing ~0.3 s per extra child, so children are served one after another.
    - **Disk:** 2.7–3.3 MB per child (reflink sharing).
    - **Parent and isolation:** parent exec p99 ≤ 57 ms; siblings isolated.
    - **Baseline:** its single fork (11.7 s) was the parent's FIRST fork, which also pays the first memory snapshot, so the 3× rule passed trivially. Fixed in `5c27904fe`: the first fork is timed apart and a warm single fork is the baseline.
  - **lane**, run `20261017T220358-03d59a`: **FAIL** on the 3× rule.
    - **Warm single fork:** 3.28 s.
    - **Fan-out TTFC p50:** 3.55 s at 5, 5.16 s at 10, 10.05 s at 20 (p99 10.92 s = 3.3×), 15.4 s at 36. About **190 ms per extra child**, so forks are serialised (giga-findings.md).
    - **Sheds:** 6 of 36 shed `503 host saturated — cannot place fork`.
    - **Disk:** 3–4 MB per child; isolation held.
  - **lane, round 2**, run `20261017T222927-81bc62`: **FAIL** again.
    - **Warm single fork:** 3.26 s.
    - **Fan-out TTFC p50 / p99:** 3.56 / 3.61 s at 5; 4.87 / 5.54 s at 10; 9.89 / **10.89 s (3.34×)** at 20; 15.1 / 16.7 s at 36.
    - **Serialisation:** 152–241 ms per extra child.
    - **Sheds:** 6 at 36.
  - **Those two runs timed the wrong thing.** Their TTFC ended after `sha256sum` of the 768 MiB working set in every child at once: 20 children read 15 GiB through the parent host's disk at ~2.1 GB/s while its 8 cores were saturated. Fixed 2026-10-17: TTFC ends at `echo ttfc`, and the hash is checked after the clock (the same fix L20 needed).
  - **lane, corrected harness, prod build**, run `20261017T223445-1d3409`:
    - **Single fork:** 955 ms (call 93 ms, running at 945 ms).
    - **TTFC p99:** 1.02 s at 5, 1.64 s at 10, **3.56 s at 20 (3.73×)**, 4.74 s at 36. Hashing the working set afterwards took 2.3 s alone and 3.0 s p50 at 20.
    - **Where a child's time went at 20:**
      - the fork call, p99 1.0 s. The parent's 20 snapshot commands ran one after another behind the per-source mutex, finishing over 0.95 s.
      - the cold boot, 2.4 s p50 per clone vs 0.75 s alone. A pt-base child burns ~0.81 CPU-s to `running` (its VM scope's cpu.stat; ~0.47 s of that inside the guest). 20 of them are 16 CPU-s on the parent host's 8 cores, which ran at 100%. No lock is involved: the clones run concurrently.
    - **Sheds at 36:** 6, refused at the raw RAM line (31 × 2 GB of 63.6 GB) on a host a create could fill to 1.3×.
  - **lane A/B, 2026-10-17 23:09–23:20**: arms A B B A, where A is the prod build and B is prod + #1679 (forks share one snapshot capture) + #1680 (fork RAM headroom = a create's). Runs `…230929-57b6b4`, `…231224-6e2926`, `…231530-aed454`, `…231841-1d615f`:

    | | A (prod) | B (fix) |
    |---|---|---|
    | single fork | 991 / 953 ms | 979 / 952 ms |
    | n=20 fork call p99 | 1147 / 1093 ms | **492 / 438 ms** |
    | n=20 TTFC p99 | 3402 / 3244 ms (3.4×) | 3371 / 3570 ms (3.4–3.75×) |
    | n=36 placed / shed | 30 / 6, 30 / 6 | **36 / 0, 36 / 0** |
    | n=36 fork call p99 | 2000 / 1993 ms | **646 / 558 ms** |
    | n=36 TTFC p99 | 4835 / 4809 ms (30 children) | 5614 / 5605 ms (36 children) |
    | isolation, disk per child | held, 3.8 MB | held, 3.8 MB |

    - **Fixed:** the snapshot serialisation (fork call p99 at 20: −0.65 s; at 36: −1.4 s) and the sheds (0 of 36).
    - **Not fixed:** the 1.5× rule at 20 still fails. The children's cold boots are CPU-bound on the parent's host: 20 × 0.81 CPU-s on 8 cores is ≥ 2.0 s before any overhead, about 2.1× the single fork. The fix only moved the clones' start earlier; the last child is ready when the host's CPU finishes all 20 boots.
    - **Levers:** a cheaper guest boot (the generic 6.8 guest kernel spends ~0.4 s before init: ftrace, kprobes, the W+X check, the serial probe), or spreading the children over hosts. Spreading needs the parent's disk on the other host. The only cross-host path is the S3 CAS upload, which reads and hashes the whole 20 GB rootfs serially, slower than the contended local boot.

**L20 `load.cold_template_wave`** (built, `checks_load_storms.py`; opt-in `GIGA_LOAD=1`)
- **Why:**
  - the first create of a new or updated template on a host fetches every chunk;
  - the hot-template gate is 36% of the prod create tail;
  - the idle-template chunk cache is 8.7 TiB.
- **Load:**
  1. Publish a fresh 2 GB template.
  2. Create 16 boxes from it at once on a host with a cold cache.
  3. Repeat with a warm cache.
- **Measure:**
  - TTFC cold vs warm;
  - hot-gate wait;
  - chunk fetch MB/s;
  - how many creates waited on one fetch (dedup).
- **Pass:** cold p99 ≤ 3× warm p99. Exactly one fetch per chunk per host. No create fails.

- **Results:**
  - Dev smoke 2026-10-16 (3 creates, 64 MB blob): PASS, cold p99 2,380 ms vs warm 1,575 ms. On Dev the cache can't be emptied (no host access), so this is API-only.
  - **lane**, run `20261017T220700-b99a0e`: **invalid** as a latency result. Its TTFC timed a 2 GB `sha256sum` in 32 guests (fixed in `94b6b56ba`; rerun queued).
    - Valid from that run: materialize p50 10.2 s cold vs 4 ms warm; no hot-gate wait; 32/32 created with the right bytes; 4.6 GB pulled over 2 hosts for a 2 GB template (~1 fetch per host).
  - **lane, round 2**, run `20261017T223230-b00529`: **invalid**, because the cache was not cold.
    - **Symptoms:** a 35 s build, 18 MB fetched, materialize 59 ms. The identical spec was served from round 1's build.
    - **Measured anyway:** cold p50 2.48 s vs warm 2.29 s.
    - **Fix (`ab539bc7c`):** a per-run unique spec, and the cold rules report "not measured" unless the hosts really pulled the template.
  - **lane, valid ×2** (provably cold: each host pulled the template once):
    - `20261017T224603-1de988`: **FAIL**. Cold TTFC p50 10.4 s / p99 12.2 s vs warm 2.30 / 3.09 s (**4.0×**). Materialize p50 8.8 s cold vs 4 ms warm. rx 2.32 GB per host.
    - `20261017T225027-3364af`: **FAIL**. Cold p50 12.8 s / p99 15.9 s vs warm 2.39 / 2.99 s (**5.3×**). Materialize p50 9.5 s (p99 13.3 s). rx 2.11 / 2.29 GB per host.
    - Every create had the right bytes. One fetch per host held (peak 437–467 MB/s). The cost is the ~9–13 s materialize that every create in the wave waits for (giga-findings.md).
  - Twin: queued.

### C. Fairness, limits and the control plane

**L8 `load.tenant_fairness`** (built, `checks_load_cp.py`)
- **Why:**
  - found 2026-10-16: one tenant saturating a host's CPU makes it refuse creates and starts for everyone (503 after ~28 s);
  - a prod workspace took 937 write-limit 429s in 7 days.
- **Load:** org A floods at its limits (creates, execs, stdin). Org B, C and D run the journey.
- **Measure:**
  - the journey latency of B, C and D vs solo;
  - their error and shed counts;
  - where B's boxes were placed.
- **Pass:**
  - B, C and D's journey p90 ≤ 1.3× solo and 0 errors;
  - on ≥2 hosts, B's creates are placed off A's saturated host;
  - on one host, B gets a fast refusal, never a 28 s hang.
- **As built:**
  - Org A spins every core: twin 2 × 4 vCPU, small 2 × 2 vCPU. It also floods writes at 1.5× its limit.
  - Victims run create → exec → 64 KiB file round trip → stop → start → exec → delete, 3 rounds each.
  - The baseline is the same journeys at the same concurrency without A.
  - Every create refusal is timed on its first attempt, with no client retry.
  - **The "28 s hang" may be a harness artifact.** `load.noisy_neighbour`'s create loop itself retries a 503 ten times (0.5 → 4.5 s back-off, about 22.5 s plus request time). The twin run of L8 times the platform's own first refusal and settles it.
- **Results:**
  - Dev small, 2026-10-16: 1 victim journey, 2 × 2 vCPU flooder. No refusals and 0 errors. Create p90 1,422 vs 753 ms is one sample per step, so the small version now runs 2 rounds. Flooder org: 25.6 ok/s, 34 sheds.
  - **Load lane, 2026-10-18 (prod code, 2 × 8-CPU hosts):**
    - **Runs 1–2:** victims' p90 within 1.0x of baseline on every step, 0 errors, 0 refusals. These ran with the first flood design, which saturated neither host (~50% CPU), so they are not a saturation result.
    - **Redesign:** managed busy loops, a whole-host flooder and per-host CPU sampling.
    - **Verify run `20261018T10…`:** the flooder host was at 99.8–100%. Victims' start p90 was 684 vs 498 ms (1.37x, FAIL), with 0 errors and 0 refusals.
    - **Placement not judged:** the second host (.233) was itself 70–85% busy from a spinning kernel worker (giga-findings "lane: host … kworker").
  - **Twin:** queued.

**L19 `load.rate_limits`** (built, `checks_load_cp.py`)
- **Why:** limits are a contract. Every SDK's retry logic depends on their shape.
- **Load:** drive each limit just past its threshold, then stop:
  - per-org write 20/s;
  - per-sandbox exec flood;
  - create concurrency;
  - the upload spool.
- **Measure:**
  - the threshold where shedding starts vs the documented limit;
  - the 429 body (code, `Retry-After`);
  - how fast service recovers after the burst.
- **Pass:**
  - shedding starts within ±10% of the documented limit;
  - every 429 has a code and a `Retry-After`;
  - full service returns within `Retry-After` + 1 s;
  - other orgs are unaffected.
- **As built, the documented limits:**
  - Per-org writes: 20/s, burst 60 (OPS.md, read live from `/metrics`). Probe: `DELETE` of a well-formed unknown id, which the limiter counts and nothing else touches.
    - burst: 2.5× the burst, fired at once;
    - sustained: 2× open loop, scored after the burst drains;
    - 0.8×: must shed nothing;
    - the 429 shape;
    - recovery;
    - another org at 5/s beside the flood.
  - Per-sandbox exec guard: 50/s, burst 100. Driven at 70/s; the check records which limiter answered.
  - With `GIGA_LOAD_SPAWN=1` (bench, admin, restored after), the per-org spawn bucket (20/s, burst 100) and the in-flight cap are tested together. 40 simultaneous `wait:false` creates go against an in-flight cap of 20. The check asserts:
    - admitted ≤ cap;
    - every refusal is coded;
    - every refusal is under 2 s.
  - Per-IP spawn (`PT_SPAWN_RATE_PER_S`) is not driven: bench's env sets it to 1000 and changing it takes a CP restart.
- **Results, Dev small, 2026-10-16: PASS**

  | Item | Measured | Documented |
  |---|---|---|
  | Burst | ≈61 admitted | 60 |
  | Sustained | 20.08/s | 20/s |
  | At 0.8× | 0 sheds | — |
  | Recovery | 0.03 s | within `Retry-After` + 1 s |
  | Other org | 0 sheds, p99 unaffected | — |

  - Every 429 carried `code: rate_limited` and `Retry-After` (1–3 s).
  - **The exec guard never answers.** At 70/s on one box, all 564 refusals came from the org write limit (20/s). The per-sandbox exec guard (50/s) is unreachable for an API key while the org limit is 20/s. By the same arithmetic, the per-org spawn bucket (20/s, burst 100) sits behind the write limit (20/s, burst 60).
  - **Twin, 2026-10-17 (`20261017T140531`): PASS**
    - burst 60.3, sustained 19.95/s, 0 sheds at 0.8x, recovery 0.0 s;
    - other org p99 9.4 → 18.8 ms, under the 20 ms floor;
    - exec flood all refused by the org limit;
    - spawn probe: 40 at once gave 20 admitted and 20 coded 429 "too many starts in flight (20/20)" in ≤ 349 ms.
  - **Load lane, 2026-10-18, 3 runs:**
    - **Core write limit:** burst 58.9–59.0, sustained 19.91–19.95/s, recovery ≤ 0.02 s, other org untouched.
    - **Fails on #1657's process-I/O contract:** not deployed on the lane yet. Stdin is shed by `org_mutation`.
    - **In-flight cap bypassed:** 39–40 of 40 admitted, and the sampled peak in flight was **40 against a cap of 20**. Prod runs with `limits.spawn_skip_lock_unlimited_orgs=true`, which drops the lock the cap depends on (giga-findings).

**L7 `load.stream_firehose`** (built, `checks_load_cp.py`)
- **Why:** agents stream: stdin writes, process output streams, PTY. One prod process wrote stdin 3,831 times in 7 days and was shed 937 times.
- **Load:** 32 processes across 8 boxes, each:
  - writing 50 stdin chunks per second;
  - streaming 1 MB/s of output;
  - with 8 PTYs echoing.
- **Measure:**
  - bytes in = bytes out per stream (sha);
  - stream gap/stall count;
  - CP CPU per MB;
  - `/health` round-trip and excess over idle;
  - other ops' latency.
- **Pass:**
  - no lost or reordered byte;
  - no stall over 1 s;
  - `/health` p99 minus idle p50 under 50 ms;
  - unrelated GET p99 ≤ 1.5× solo.
- **As built:** one box per org, so the write limit isn't what is measured. Per box:
  - 2 output streams of 100-byte numbered lines (twin 1 MB/s each, small 256 KB/s), read over SSE (`/processes/:h/stream`). The sha is checked against the regenerated expected stream, and ring `dropped` is checked too.
  - A `sha256sum` stdin sink fed ordered random chunks (twin 8/s × 4 KiB). A 429 re-sends the same chunk, so order holds.
  - A PTY `cat` echoing the words it is sent.
  - The 50/s write budget becomes 10 writes/s per org. That is the gap a stdin-heavy agent hits on prod.
  - `health_excess_p99_ms` is `/health` p99 minus its idle p50. It includes changes in network, request handling and the cached-or-live DB probe, not an independently measured event-loop delay.
- **Results:**
  - Dev small, 2026-10-16, 1 box, 30 s:
    - 15.4 MB streamed, byte-exact;
    - 0 dropped, max gap 0.32 s;
    - stdin sha matched (95 chunks);
    - 47/47 PTY echoes back;
    - unrelated GET p99 258 vs 248 ms solo, across the internet.

    The first run's absolute /health threshold failed on network latency, not the CP (60 ms idle from the bench to Dev). It now uses excess health round-trip over idle.
  - **Twin, 2026-10-17, FAIL (real):**
    - Each 1 MB/s stream arrived at 38.5 of 60 MB; the rest was `dropped` by the guest ring. The cause is a ~640 KB/s per-stream SSE ceiling: 64 KiB per poll plus a 100 ms nap (fixed on main by #1690).
    - `/health` excess p99 155 ms (previously misnamed event-loop lag); unrelated GET p99 15 → 43 ms.
    - Stdin (409 chunks per box) and PTY were exact.
  - **Load lane, 2026-10-18, 2 runs, same failure:** 613 MB moved, `/health` excess p99 246–326 ms, unrelated GET p99 2.0–2.5x. Correcting the metric's name does not change these historical verdicts.

**L9 `load.api_read_saturation`** (built, `checks_load_cp.py`)
- **Why:**
  - dashboards and SDKs poll;
  - 2026-10-14: a `lower(id)` seq-scan on `sandboxes` exhausted the DB pool and every request slowed;
  - the prod DB is 14.4 ms away, at ~3 round trips per request.
- **Load:** 200 req/s open loop of list, get, usage, metrics and capacity reads from 20 keys in 10 orgs, while a light write mix runs.
- **Measure:**
  - read and write p99;
  - DB pool wait;
  - slow queries (seq scans);
  - CP RSS and `/health` round-trip.
- **Pass:**
  - write p99 ≤ 1.5× solo under the read load;
  - no seq scan on a hot table;
  - pool wait p99 under 20 ms.
- **As built:**
  - The read mix: get 40%, list 25%, usage 15%, metrics 10%, capacity 10%. Each org reads its own box, and list/get must return it.
  - Writes are exec and expose at 4/s from another org.
  - Before and after, `pg_stat_user_tables` deltas are taken on hot tables. Rows scanned sequentially per request fail when they exceed half the table.
  - Admin `/metrics` deltas of `platinum_ratelimit_denied_total` show what pre-auth *would* deny (log mode).
  - The CP exposes no pool-wait metric, so `db_active` (Telemetry) stands in. DB and admin reads happen only when the runner sits on the target's CP box; a remote target never gets the bench CP's token.
- **Results:**
  - Dev small, 2026-10-16 (30 reads/s × 60 s): PASS. 0 read errors, 29.97 ok/s, read p99 60–74 ms (internet). Write p99: exec 69 → 75 ms, expose 61 → 92 ms.
  - **Twin, 2026-10-17: FAIL.**
    - Reads: 198.3 ok/s at 200 offered, 0 errors, p99 21–34 ms.
    - Writes: exec p99 15 → 29 ms, expose p99 23 → 66.5 ms.
    - CP CPU mean 52% (one thread). DB active connections max 3, so the DB is not the cause.
    - Pre-auth would deny 27,248 of these requests in enforce mode (one IP at 200/s).
  - **Load lane, 2026-10-18, 2 runs: PASS.** Writes: exec 16.6 → 35.0 / 16.8 → 22.1 ms, expose 17.5 → 35.6 / 15.6 → 33.0 ms. Read p99 21–37 ms.

**L10 `load.template_build_storm`** (built, `checks_load_cp.py`)
- **Why:**
  - Kortix builds 1,306 templates in 30 days;
  - default-image builds take 66 s p50 / 146 s p90;
  - after a guest-contract bump (#1633) every org's default template rebuilds.
- **Load:** 8 concurrent from-image builds while creates run from existing templates.
- **Measure:**
  - build time distribution;
  - create TTFC from existing templates during the builds;
  - host CPU and IO;
  - hot-gate interaction.
- **Pass:**
  - creates from existing templates stay within 1.5× solo;
  - builds finish ≤2× solo;
  - no build failure from contention.
- **As built:**
  - Builds use `from-spec` on `debian:12-slim`, each with a unique `run` step (it writes its own name plus a 64 MB random blob), so none can be served from a cache. The twin runs 8, the small version 2.
  - One org keeps doing create → exec → delete from the existing template throughout.
  - Afterwards, each new template's first and second create are timed, and the box must carry its build step.
- **Results:**
  - Dev small, 2026-10-16: PASS. Solo build 18.3 s; 2 concurrent builds 24.4 s each (1.33×). Creates during the builds: p90 914 vs 1,355 ms solo. New templates' first create 9.9 s / 1.6 s; second 1.9 / 1.6 s. The 9.9 s first create is cold placement off the build host.
  - **Load lane, 2026-10-18, 2 runs: FAIL (real).**
    - Solo build 12.1 s; 8 concurrent: p50 24–27 s, p90 36–38 s (3x) while hosts sat at ~30% CPU. Builds queue for slots, they don't contend.
    - Creates from existing templates unaffected (p90 810 vs 800, 993 vs 886 ms). Each new template's first create ~1.0 s.
  - **Twin:** queued.

### D. Resource pressure

**L12 `load.network`** (built: `checks_load_pressure.py`, opt-in `GIGA_LOAD=1`; twin results below)
- **Why:**
  - previews are the product for agent apps;
  - #1474: a dead HTTP/2 connection to Cloudflare wedged a healthy host's link to the CP;
  - prod has an IPv6 egress hole.
- **Load:** 16 boxes at once, each:
  - downloading 500 MB egress;
  - serving a preview at 50 req/s, with 8 WebSockets held open;
  - fetching through the edge.
- **Measure:**
  - edge TTFB p50/p99;
  - preview error rate;
  - egress MB/s per box and aggregate;
  - WebSocket drops;
  - host-agent→CP heartbeat gaps.
- **Pass:**
  - preview error rate under 0.1%;
  - TTFB p99 ≤ 3× solo;
  - no heartbeat gap over 5 s;
  - per-box egress within ±30% of the fair share.

- **Twin, 2026-10-17 00:09:**
  - **Load:** 8 boxes × 50 req/s open loop for 120 s, 64 WebSockets, 8 × 500 MB egress.
  - **Preview, admitted:** p50 5.6 ms, p99 117 ms (solo p99 18 ms).
  - **WebSockets:** 0 of 64 dropped; echo p99 497 ms.
  - **Egress:** 11–47 MB/s per box, 224 MB/s aggregate. Source-limited: speedtest.tele2.net; the speed.cloudflare.com fallback failed.
  - **Heartbeat:** age ≤ 4.8 s.
  - **Error rate INVALID (client):** 54% `http 0`. The generator opened up to 2,048 keep-alive sockets under a 1,024-FD soft limit; Caddy and the CP logged 0 errors, and the failures were spread evenly across boxes. Since fixed: bounded per-host pool + RLIMIT_NOFILE.
  - **The bench CP is also the preview hop** (Caddy + Bun on 4 vCPU, `/health` p99 341 ms under load). Loaded p99 measures that topology, not a prod host edge.

**L13 `load.file_io`** (built: `checks_load_pressure.py`, opt-in `GIGA_LOAD=1`; twin results below)
- **Why:** the files API carries agents' code and data. The upload spool refuses at <1 GiB free disk (seen on bench 2026-10-16). The single PUT cap is 128 MiB less 4 KiB on prod; `files.deep.upload_cap_and_throughput` reads it from the API.
- **Load:** 16 concurrent clients, each uploading 200 MB in parts and downloading it back, across 8 boxes.
- **Measure:**
  - MB/s per client and aggregate;
  - spool refusals;
  - CP RSS;
  - p99 part latency;
  - the sha of every file.
- **Pass:**
  - every sha matches;
  - aggregate ≥ 70% of a single client's MB/s × min(clients, CP cores);
  - CP RSS stays bounded (no growth with bytes);
  - refusals are 503 with a code and later succeed.

- **Isolated read calibration:** from `hosts/host-agent`, run
  `go test ./internal/volgw -run '^TestRead' -bench '^BenchmarkRead(ZeroImage|SparseImageBlock)$' -benchmem`.
  Mixed stored data, omitted all-zero image blocks, true file holes and range/EOF
  boundaries must remain byte-exact; output errors stop the read. The discard
  benchmark measures allocation/dispatch cost, **not download throughput**.
  It does not replace real HTTP or live under-load correctness evidence.
  Sparse-read `block-get/op` counts immutable-block fetches: file holes must not
  evict a block reused by the next mapped piece. Check block-zero and nonzero
  image offsets, data/hole crossings and hole-only ranges without changing the
  bounded read-ahead window.
- **Twin:** pending. The 2026-10-17 00:13 runs are INVALID: every create was refused `cpu_saturated` right after L12. A settle gate is now in. **Dev smoke:** 2 clients × 20 MB, up 24 MB/s solo / 52 MB/s aggregate, every sha correct.

**L14 `load.memory_pressure`** (built: `checks_load_pressure.py`, opt-in `GIGA_LOAD=1`; twin results below)
- **Why:**
  - prod overcommits RAM at 1.3×, safe only because of the measured `mem_used_pct` guard;
  - a RAM bump spilled to disk and hit ENOSPC on 2026-10-11.
- **Load:** fill the host to its committed ratio with boxes, then have the guests touch their RAM (each guest writes 90% of its RAM).
- **Measure:**
  - host memory and swap;
  - which creates or starts get refused, and with what;
  - guest OOM kills;
  - host OOM;
  - snapshot sizes;
  - stop latency under pressure.
- **Pass:**
  - **no host OOM, ever**;
  - the guard refuses new placements before host memory reaches its limit;
  - a guest OOM kills only inside that guest;
  - stops still publish.

- **Twin, run 20261017T002319-aaedc9:**
  - **Phase A:** the CP admitted boxes 1–7 at host 16→86% used (the CP's view lagged by ≤1 beat), correct below the 90% line. The harness then stopped asking at its own margin, so the 90% edge was not tested; the re-run asks past it.
  - **Phase B:** 8 boxes were admitted idle, then all touched 90% of their RAM. pt-vms.slice logged **204k MemoryHigh events** and **every exec returned 504/409**. Host MemAvailable fell to **2.0 GB with the slice at 52 GB, under its 57 GB MemoryMax**, because the twin's 8 GiB hugetlb reservation sits outside the slice. The scenario's brake killed the VMMs; the API then reported them `failed-start`, which is honest.
  - **Verdict for prod:** SEVERITY-2 latent, PR #1654 (giga-findings.md).

**L15 `load.disk_pressure`** (built: `checks_load_pressure.py`, opt-in `GIGA_LOAD=1`; twin results below)
- **Why:**
  - live disk autogrow (#1470) and its journal credits (#1473);
  - stop snapshots fill the host disk (5.5 TiB of stopped snaps on prod).
- **Load:**
  1. Guests fill their disks, which triggers autogrow.
  2. The host data disk is driven to its guard with stop snapshots.
- **Measure:**
  - autogrow latency;
  - guest ENOSPC events;
  - host guard behaviour (creates refused, snapshots pruned);
  - fsck/consistency of guest filesystems afterwards.
- **Pass:**
  - autogrow keeps up with a 200 MB/s writer;
  - the host never hits 100%;
  - no filesystem corruption;
  - refusals carry codes.

### E. Time and failure

- **Twin, phase A (run 76da96):**
  - `dd` hit ENOSPC cleanly: 10 GB at 403 MB/s.
  - exec still answered (13 ms).
  - **A files PUT on the full disk returned 500 `internal`** (finding: wanted a 4xx with a code).
  - Files survived removal and a restart.
  - Phases B and C were INVALID (harness: data-dir commands without sudo, now fixed).

**L16 `load.soak`** (built, `checks_load_time.py`; opt-in `GIGA_LOAD=1`)
- **Why:**
  - leaks only show over hours;
  - zombie VMs accumulate at ~2/day on prod;
  - guest clocks drifted 14 ppm before #1439;
  - the CP has OOM-bricked a box before.
- **Load:** L3's prod mix at 1× for 6 h (lane: 24 h), with the full lifecycle (create, use, stop, resume, delete).
- **Measure:** hourly slope of:
  - CP RSS and heap;
  - CP FDs;
  - host-agent RSS and goroutines;
  - DB connections;
  - S3 object count vs live boxes;
  - zombie VMMs (`zombie_vms.sh`);
  - guest clock skew;
  - leaked IPs and allocations.

  Latency per op per hour.
- **Pass:**
  - no monotonic growth (slope CI excludes 0) in any resource beyond what live boxes explain;
  - p99 in hour 6 ≤ 1.2× hour 1;
  - 0 zombies;
  - clock skew under 1 s on every box.
- **How it is built:**
  - **Load:** L3's pool and open loop at 1×.
  - **Sampler (every 60 s):**
    - CP: RSS, threads, FDs, and heap from its own `[mem]` journal line; DB connections;
    - per host: host-agent and edge-proxy RSS, threads, FDs; cloud-hypervisor count and D-state pids; VM dirs; taps;
    - guest clock skew on 3 boxes;
    - VMM scopes (`pt-vm-<sid>-*`, no ps/pgrep) vs the CP's rows;
    - every 10th sample, the S3 objects still under `<prefix>/vms/<sid>/` for boxes deleted ≥5 min earlier.
  - **Leak test:** least squares `y = a + b·t + c·live`. A leak is b's 95% CI above 0 AND growth over the run above a floor (RSS 64 MB, FDs 32, threads 8–16, DB connections 4, any S3 object).
  - **Zombie:** a VMM in D state in two samples a minute apart.
  - **Gaps:**
    - the host-agent exposes no goroutine count, so threads + RSS + FDs stand in. Fix: put `runtime.NumGoroutine()` in the heartbeat.
    - its `usedIPs` set is not observable, so IP health is VMM-vs-row agreement plus duplicate guest IPs.
  - **Scale:** twin 20 min, lane 6 h.

**L17 `load.chaos`** (built, `checks_load_time.py` + `chaos.py`; opt-in `GIGA_LOAD=1`)
- **Why:**
  - a restarted host-agent kept its predecessor's claims in_progress (2026-09-26 wedge);
  - a blue-green CP deploy must not fail requests;
  - a Scaleway S3 object that HEADs OK but GETs 0 bytes (2026-10-15).
- **Load:** run L3 at 1×, then inject one fault per run:
  - (a) restart host-agent;
  - (b) blue-green CP deploy;
  - (c) SIGKILL one VMM;
  - (d) +500 ms latency / 5% errors on S3 for 5 min;
  - (e) +20 ms DB latency;
  - (f) drop the host↔CP link for 30 s.
- **Measure:**
  - user-visible errors during and after;
  - time to full recovery;
  - orphaned claims;
  - boxes left stuck;
  - data integrity of boxes resumed after the fault.
- **Pass:**
  - (b) **0 failed user requests**;
  - (a)(f) in-flight ops either complete or fail with a retryable code, and nothing stays stuck after 2 min;
  - (c) that one box is marked failed and the rest are untouched;
  - (d)(e) degraded but correct: no state loss, and errors are retryable codes.
- **How it is built:** every fault is a reversible injector.
  - It runs a read-only `preflight()` first, so faults that can't run here are skipped before any load.
  - It schedules a **dead-man restore** on the machine it touches (`systemd-run --on-active`) before injecting. A lost ssh session or a killed runner still restores.
  - It restores in `finally`. `chaos.restored()` then proves the environment is back, after each phase and at the end:
    - agents active, heartbeats under 30 s old;
    - exactly one CP process on :3000, no green unit;
    - no netem qdisc, no `inet giga_chaos` table, no dead-man timer.
- **The faults:**
  - (a) `systemctl restart platinum-host-agent`. Then the predecessor's `in_progress` claims, 2 min later.
  - (b) a real double swap on the bench CP, the same mechanism as `infra/cp-swap.sh`:
    1. GREEN starts as a transient unit (same env, health :3002) and is gated;
    2. BLUE stops (SIGTERM drain);
    3. hold;
    4. BLUE restarts (health :3001 via a runtime drop-in) and is gated;
    5. GREEN stops.
  - (c) `systemctl kill -s SIGKILL` of one box's `pt-vm-<sid>-*` scope, timing until the CP stops calling it running.
  - (d) tc prio + netem `delay 500ms loss 5%` on each host's uplink, filtered to the S3 endpoint's v4/v6 addresses. TCP turns the loss into stalls; it is not HTTP 5xx.
  - (e) tc netem +20 ms on `lo`, filtered to `dport 5432`.
  - (f) an nft table that drops host↔CP traffic except ssh.
- **Validated on the real bench (2026-10-16), against harmless targets:**
  - netem on lo for an unused port;
  - an nft table matching only TEST-NET;
  - the green unit's environment, working dir and health port;
  - all 6 preflights pass.
- **Time:** each phase is 60 s before, the fault, 120 s after. On the twin it runs in three windows: a,c,f; then b,e; then d.
- **Results, load lane, 2026-10-16** (run `20261016T215939-421d55`, prod code e4ebc8cd8, L3 mix at 1×, 36 min). The environment was fully restored after every phase (`restored_final` all ok).

  | fault | verdict | user ops in the fault window | notes |
  |---|---|---|---|
  | (a) host-agent restart | ✓ | 0 errors / 92 | 0 orphaned claims, nothing stuck |
  | (b) CP blue-green swap | ✓ | **0 failed / 1,351** across the swap | the release-blocker cell holds |
  | (c) VMM SIGKILL | harness | — | `systemctl kill` on the pt-vm scope is refused on these hosts ("auxiliary processes: Invalid argument"); now falls back to SIGKILL of the scope's pids |
  | (d) S3 +500 ms / 5% loss | ~ | 1 GET 404 / 5,327 | likely the harness retiring a box under the GET |
  | (e) DB +20 ms | ✓ | 0 / 3,187 | |
  | (f) host↔CP cut 30 s | ✗ | 25 errors / 421; 9 after | 20 retryable 504s; **13 × 409 `sandbox_not_running` (state `starting`)** on boxes `/start` had just reported running (giga-findings.md); 1 cold-booted resume caused by the HARNESS evicting an unacked snapshot (fixed, `loadmix.refs_acked`) |

  Rerun with the harness fixes is queued first in the time-plan.

**L18 `load.lifecycle_churn`** (built, `checks_load_time.py`; opt-in `GIGA_LOAD=1`)
- **Why:**
  - the state machine is where silent damage hides;
  - the guest-IP allocator leaked (resume flap);
  - billing counters must stay consistent.
- **Load:** 64 boxes for 2 h, each looping create → use → stop → resume → pause → resume → fork → delete with random think time.
- **Measure:**
  - invariant violations, checked every minute:
    - no box in a transitional state over 120 s;
    - IPs allocated = live boxes;
    - billing seconds ≈ wall seconds of running boxes (±1%);
    - every deleted box's storage reclaimed;
  - per-transition latency.
- **Pass:** 0 invariant violations and 0 leaked resources at the end.
- **How it is built:**
  - **Each box loops:** create → use (a token written by exec, read back through the files API) → stop → resume (`verify_state`) → pause (an alias of stop) → resume (`verify_state`) → fork (the child must see the token) → delete the child → delete. Think time is 1–5 s.
  - **Every 15 s:** this run's rows; a box in one transitional state for more than 120 s is stuck.
  - **Every minute:** VMM scopes vs rows (leaked VMM, phantom running, duplicate guest IP). A violation counts only if seen in two checks in a row.
  - **At the end:**
    - **billing:** billed running seconds (`billing_events` `sandbox.uptime` cpu-seconds ÷ cpu) vs the client's observed running seconds, once the watermarks are finalized, within 1% + 3 s per transition;
    - **reclaim**, after a 5 min grace (lane 10 min): each deleted box's VM dir on every host, and its objects under `<prefix>/vms/<sid>/` in S3.
  - **Scale:** twin 8 boxes × 15 min, lane 64 × 2 h.
- **Known before the first run:** deleted boxes keep their S3 snapshot objects. On bench, 6 boxes deleted 30 min–6 h earlier still own 4–16 objects each under `cas/vms/<sid>/`. Expect the reclaim guardrail to FAIL until something deletes them (giga-findings.md).
- **Run plan:** `deploy/time-plan.sh` runs L3, L16, L17 and L18 twice each. It uses the lane when targets.json has one; otherwise twin windows of ≤30 min behind the release gates. Started on the bench CP as `giga-time-plan` on 2026-10-16 at 19:22 UTC.

### F. More scenarios (spec)

**L21 `continuity.matrix`, workflows under load**
- **Why:** a user doesn't care about throughput; they care whether *their* terminal, preview or job keeps working while others load the platform.
- **What:** every real workflow runs as a victim while every scenario above runs as an aggressor. The full spec, grades and contract are in [CONTINUITY.md](CONTINUITY.md).
- **Pass:** the contract in CONTINUITY.md: no state loss anywhere, and W5, W6 and W7 stay ✓ through a CP deploy.

**L22 `load.host_upgrade_roll`**
- **Why:** `deploy-hosts` restarts the host-agent and swaps binaries (and CH, `ch=patched`) on live hosts. Running VMs must not notice.
- **Load:** run L3 at 1×, then roll the host-agent (and CH) on the host(s) mid-run, the way deploy-hosts does.
- **Measure:**
  - user-visible errors;
  - running VMs' continuity (W5, W6 and W7 as probes);
  - claims orphaned by the restart;
  - time until the new agent serves.
- **Pass:** 0 running VMs disturbed, 0 failed user requests beyond retryable codes, and nothing stuck after 2 min.

**L23 `load.density`**
- **Why:** the host-agent heartbeat has taken 17 s to build under the VM-list lock (`vmsMu`), and reconcile cost grows with the box count.
- **Load:** 300 stopped and 60 idle running boxes per host (lane), then the L3 mix on top.
- **Measure:**
  - heartbeat build time and gap;
  - reconcile duration;
  - host-agent CPU and RSS;
  - CP-side per-host query cost;
  - op latency vs the same mix at low density.
- **Pass:** heartbeat build under 1 s; op p99 ≤ 1.3× low density.

**L24 `load.long_connections`**
- **Why:** previews hold WebSockets and SSE for hours, through the edge and Caddy.
- **Load:** 2,000 concurrent WebSockets plus 500 SSE streams across 20 boxes for 30 min, with 5% reconnect churn.
- **Measure:**
  - drops;
  - message latency p99;
  - edge and Caddy memory and FDs;
  - new-connection TTFB during the hold.
- **Pass:** 0 unexpected drops; edge memory bounded; new-connection TTFB ≤ 1.5× baseline.

**L25 `load.thundering_herd`**
- **Why:** after a CP restart or a network blip, every host-agent reconnects and every SDK retries at once. The h2 wedge (#1474) was a reconnect bug.
- **Load:** cut the CP for 20 s while L3 runs with SDK-like retry clients (exponential backoff, jitter), then restore.
- **Measure:**
  - time to full service;
  - peak CP `/health` round-trip;
  - DB pool saturation;
  - shed counts;
  - reconnects per host.
- **Pass:** full service within 30 s of restore; no host stays disconnected; no retry storm that keeps the CP saturated.

**L26 `load.s3_saturation`**
- **Why:** remote resumes (88% of prod starts) and stop snapshot uploads share the hosts' S3 bandwidth, and the Scaleway S3 GET-0-bytes lost object (2026-10-15) shows S3 can misbehave.
- **Load:** L5 remote resume storm and L6 stop storm at the same time on all hosts.
- **Measure:**
  - fetch and upload MB/s per host;
  - resume TTFC tail;
  - publish time;
  - S3 error and retry counts;
  - integrity of every resumed box.
- **Pass:** 0 state losses; remote resume p99 ≤ 3× solo; every snapshot published within 10 min.

**L27 `load.fragmentation`**
- **Why:** mixed shapes fragment hosts. A 16 GB create can be refused although the fleet has 40 GB free, in 4 GB holes.
- **Load:** fill hosts with random shapes (1–8 vCPU, 1–16 GB), delete a random half, then ask for large shapes.
- **Measure:**
  - large-shape refusal rate vs total free capacity;
  - `/v1/capacity` truthfulness (does `maxOneHost` match what is admitted?);
  - placement spread.
- **Pass:** `/v1/capacity` predicts admission exactly (#1623). A refusal says *why* (`ram_allocation_limit`, …) with the largest shape that would fit.

**L28 `load.drain_under_load`**
- **Why:** hosts are cordoned for kernel upgrades (the 6.8.0-124 plan) and host recovery while users keep creating and resuming.
- **Load:** run L3, then cordon a host and drain it (relocate its stopped boxes) mid-run.
- **Measure:**
  - creates or resumes placed on the cordoned host (must be 0);
  - relocation time per box;
  - resumes of relocated boxes (state kept);
  - user errors.
- **Pass:** 0 placements on the cordoned host; 0 state loss; drain completes; no user error beyond retryable codes.

**L29 `load.autostop_wake_cycles`**
- **Why:** agent boxes idle and wake all day. Every wake is a resume, and every idle is a stop snapshot.
- **Load:** 100 boxes with a 1-min autostop, woken by preview requests on a random 2–5 min cycle, for 1 h.
- **Measure:**
  - wake latency p50/p99;
  - failed wakes;
  - process survival across wakes;
  - snapshot count and disk churn.
- **Pass:** 0 failed wakes; 0 lost processes; wake p99 ≤ 2× solo.

**L30 `load.clock_and_timers`**
- **Why:** guest clocks froze on resume and drifted 14 ppm before #1439. Timers and cron in guests must survive stop and resume.
- **Load:** 50 boxes running cron-like timers, through repeated stop/resume cycles and memory pressure.
- **Measure:**
  - clock skew after every resume;
  - missed or doubled timer firings;
  - monotonic clock jumps.
- **Pass:** skew under 1 s after every resume; no doubled firing; no backwards monotonic jump.

## 4. Which scenarios gate what

| gate | scenarios | how |
|---|---|---|
| **release gate** (every twin rating) | L1 at c=1, 8 and 16; L2; L5 (24 local + 8 remote); L6 (12) | candidate vs baseline arm, same twin, back-to-back; a guardrail broken by the candidate only is a FAIL |
| **nightly, twin** | L1–L7, L11, L13, L14, L15, L19, L20 | report + diff vs the last 5 nights; a guardrail break pages |
| **nightly, load lane** | L3 (open loop, 8 orgs), L8, L9, L10, L12, L17 (one fault per night, rotating), L18 | same |
| **weekly, load lane** | L16 24 h soak | same |
| **after every Dev deploy** (devwatch) | small versions: L2 with 8, L5 with 4, L8 with 2 orgs; the reduced continuity matrix (CONTINUITY.md) | regression diff vs the previous deploy |
| **release gate, continuity** | W1, W5, W6, W7 and W8 × C1, C2, C3 and C6 on the twin (CONTINUITY.md) | a candidate that turns a ✓/~ cell into ✗ FAILs |
| **nightly, load lane, continuity** | the full matrix, rotating columns so every cell runs ≥3× a week; L22–L30 | report + diff; any ✗ pages; a state-loss ✗ is SEVERITY-1 |

## 5. Output

Each scenario writes giga result rows:
- `kind=perf` with timings;
- metrics: shed counts, cost, telemetry summaries;
- `status=fail` when a guardrail or a correctness assertion broke.

`giga.py report` folds them into the scorecard. Every scenario's per-second telemetry is
kept next to its result (`/var/lib/giga/load/<run>/<scenario>.jsonl`) so a regression
can be explained after the fact.
