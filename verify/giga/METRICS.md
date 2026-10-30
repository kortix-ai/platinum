# Metrics

The giga eval's scoreboard: every number we optimise, how it is defined, which check
measures it, where prod's own value comes from, and how it could be gamed.

The ranking follows **user impact**. A metric ranks high when it covers a large share
of measured prod user wait, or when breaking it loses users outright. The share of
user wait comes from `research_notes/autoeng-loop/prod_weights.py`, frozen into
exam-v5 (`evalspec.py`).

## Conventions

- **TTFC**, time to first command, runs from the call that starts an operation
  until an `exec` in the guest returns. It is what a user waits for, so it is the
  latency unit everywhere below.
- **p50, p90 and p99** are taken over samples within one run. Prod values are
  host-hour medians unless marked otherwise.
- **Where the client sits matters.**
  - The bench client runs on the bench CP (`127.0.0.1:3000`), so it adds no network.
  - The dev and prod synthetic clients run on the bench CP too, but reach the API over
    the internet, through Cloudflare: about 40 to 120 ms more per call than prod's
    CP-side timings.
- **The bench twin** is one host: an AMD EPYC 8024P with 8 CPUs and 64 GB of RAM, plus
  the bench CP. Its absolute capacity numbers describe that host, not prod's fleet.
  Ratios such as knee/solo and slowdown carry over; absolute rates per second do not.
- **Loadlab client waiting** is the logical-call wall duration minus its returned
  last-attempt duration, in milliseconds. Both must be finite, nonnegative, and
  the attempt cannot exceed its containing call. Inconsistent or missing pairs
  contribute no residual sample: they are not clamped to a measured zero and
  cannot increase the p95/p99 rank-resolution sample count. A genuine equal
  wall/attempt pair still measures zero. Independently valid wall/attempt samples,
  failed outcomes and raw evidence remain visible; this residual does not certify
  correctness or isolated retry backoff. Slow-request events and summary flags
  use the same unavailable rule.

## Headline scoreboard

The table is ranked by user impact. The **bench** column comes from the twin on
2026-10-16 unless noted. The **prod** column comes from the read-only prod tools.

| # | metric | definition | giga check | prod source | bench | prod | guardrail |
|---|---|---|---|---|---|---|---|
| 1 | **Remote resume TTFC** | `/start` of a box whose snapshot left the host, to the first exec | `startkind.resume.remote` | `prod_effect.py --metric fetch/warm/rootfs`; weight .863 in exam-v5 | host phases 2.86 to 3.20 s | canary .122 (#1595): p50 0.97 s / p90 3.24 s. Control: 2.8 to 3.3 / 6.3 to 8.0 s. DiD −62% [−69.4, −58.8] | RAM, process and clock come back (otherwise it is a cold boot, and the check fails) |
| 2 | **Start reliability** | share of `POST /start` answered 503; give-ups per day | `lifecycle.*`; `load.sustained_prod_mix` (`restart:503`) | `prod_cp_metric.py --metric start503`; CP journal | under the prod mix, `503 host saturated` (code `capacity`) still failed 10 of 232 restarts after 6 retries (run 1) and 1 of 89 (run 2), with host CPU averaging 42 to 49% | 25.6% → 15.6% after #1596. About 3,400 give-ups per day. 39 `/start` timeouts per day, 38 of them from zombie boxes | no new 5xx class; the share must not rise |
| 3 | **Local resume TTFC** | stop, then start on the same host, to the first exec | `startkind.resume.local_fresh`, `_aged_2min`, `_aged_10min` | `prod_effect.py --metric restore`; weight .062 | host 340 to 360 ms. Under the prod mix: p50 493 / p90 2,368 / p99 6,224 ms | synthetic local fresh resume: 885 ms TTFC | same state check as #1 |
| 4 | **Create TTFC** | `POST /v1/sandboxes` (wait) to the first exec, hot template | `startkind.create.hot_template`, `.shape_*`; `load.ramp_create` c=1 | `prod_tail.py` (create p50/p90 plus cause attribution); `prod_effect.py --metric create` | solo 905 ms p50 (pt-base 1c). Suite solo: 1,440 ms (kortix-twin 4c) | synthetic 1,713 ms; hot 1,677 ms. One run had a 5.7 to 7.1 s tail | a create answered 2xx must be running (`flow.*` `make()` enforces this) |
| 5 | **Create tail under contention** | TTFC when creates overlap each other or run beside stop/start churn | `startkind.create.burst4`, `.under_churn`; `load.create_storm` | `prod_tail.py`: hot-gate wait 36%, env E2BIG 26%, clone queue 17% | burst4 2,060; churn 1,550; hotgate 3,000 ms. Storm of 50 in 10 s: 40 admitted with p99 854 to 1,451 ms; 10 refused (`cpu_allocation_limit`: 40 vCPU on 8 CPUs) | about 13% of prod creates overlap another | p99/p50 ≤ 2.5 at ≤8 concurrent creates |
| 6 | **Create pickup** | create accepted until a host-agent claims it | (inside create TTFC) | `prod_cp_metric.py --metric create_pickup` | not separable on bench | p90 12.4 s → 0.83 s after #1598 | |
| 7 | **Exec RTT** | `POST /exec` `true`, round trip | `exec.exit_code_and_streams` (`exec_rtt`); `load.sustained_prod_mix` (`exec`) | CP journal request timings | about 4 to 6 ms in-guest RTT (victim, solo). Through the API under the prod mix: p50 9.5 to 10.8 ms; p90 about 830 ms and p99 about 2.2 s, all of it 429 retries (the org write limit, 20/s sustained) | p50 about 44 ms on the CP side; 127 ms from the synthetic client. CP→DB 14.4 ms × about 3 round trips | p90 must stay under 2× p50 when no shed happens |
| 8 | **Edge first byte** | first 200 through the public preview URL after expose | `network.expose_public_reachable_and_unexpose` (`preview_first_200`); `flow.*` `edge_first_200` | Caddy/edge logs | n/a: the bench's own sandbox edge was not in this run | dev: 19 to 36 ms warm; 660 ms waking a stopped box (`flow.long_lived_autostop_wake`) | a 502 `upstream unreachable` fails the check, with the guest eth0 state attached |
| 9 | **Fork / clone TTFC** | fork of a running box, to the first exec in the child | `startkind.fork`, `startkind.snapshot_clone`; `flow.fork_fanout_5` | fork/clone create timings | | dev: 5 parallel forks running in 1.5 to 3.1 s; one fork 1.45 to 3.0 s | the child sees the parent's files; siblings and the parent do not see each other's writes |
| 10 | **File throughput** | MB/s through the files API | `files.binary_10mib_roundtrip` (`put_10mib`/`get_10mib`); `flow.data_job_200mb` | | | dev, 200 MB: up 68 MB/s (14 × 15 MiB parts, because one PUT is capped at 16 MiB); down 56 MB/s in one GET | sha-exact end to end |
| 11 | **Capacity: create knee** | lowest concurrency where TTFC p50 doubles over solo, or more than 1% of cycles fail | `load.ramp_create` | none in prod; peak hour from `prod_weights.py` | knee c=16 (p50 1,929 vs 905 ms). Max below the knee: 5.74 create cycles/s at c=8. Peak 6.46/s at c=16 | prod averages 0.03 creates/s per day; peak-hour rate not yet extracted | the knee must not move left |
| 12 | **Capacity: sustained prod mix** | closed loop at prod's per-create mix (1 create : 7 starts : 95 execs : 400 GETs : 118 exposes); achieved rate as a multiple of prod's daily average | `load.sustained_prod_mix` | `prod_weights.py` per-day mix | 33.3 ops/s over 600 s and 23.9 ops/s over 180 s (1.85× and 1.33× prod's daily average), from 8 boxes in one org. **Bound by the per-org write limit (20/s sustained), not by the host:** 1,300 to 2,400 429 sheds per run. Hard errors 0.19% and 0.01% | about 18 ops/s on average, fleet-wide across all orgs | hard errors ≤ 1%; measure the platform with N orgs, or with the bench org's limit raised |
| 13 | **Efficiency** | host CPU-s, CP CPU-ms and host disk MB per operation | every `load.*` (`cost`) | host `/proc` via `platinum-host-disk-composition` recipes | create: 1.35 host CPU-s net per create (storm), 40 to 75 CP CPU-ms, 1.2 to 2.7 MB of host writes. Prod mix: 0.06 host CPU-s net per op (after subtracting the twin's 1.9 idle cores), 5.7 to 6.6 CP CPU-ms per op, about 165 MB of host writes per stop | | net of the host's idle burn (`Meter.baseline`) |
| 14 | **Isolation** | victim slowdown while neighbours spin every host core and rewrite their disks | `load.noisy_neighbour` | none | 2 × 4 vCPU neighbours at 99.7 to 99.8% host CPU: CPU loop 1.14 to 1.24×, fsync'd 256 MB write 1.28 to 1.51×, exec RTT within noise. A create during the saturation was refused **503 no capacity (`cpu_saturated`)** after 27.7 s of retries, in both runs | | CPU loop ≤ 1.5×; a create on a saturated host gets placed elsewhere or fails fast |
| 15 | **Correctness pass rate** | passing checks / applicable checks per target | all `kind=correctness` | `giga-prod.timer` every 15 min | see `giga.py summary` | prod-light: 4 boxes per run | 100% on prod-light; a regression blocks promotion |
| 16 | **Real-flow pass rate** | user journeys passing end to end | `flow.*` | | | dev: 7/7 pass on a healthy template; `flow.agent_quick_session` FAILS on dev's default `pt-base` (eth0 down) | 100% |
| 17 | **API coverage** | public operations exercised by a passing check | `giga.py coverage` | `api.platinum.dev/openapi.json` (311 public ops) | | dev, all runs: 311/311 (100%, 2026-10-18; the last 16 are the CP's own meta, OAuth, install-bundle, E2B v2 and sweep-failed routes in `checks_meta.py` and friends) | must not fall |

## Flow step timings (dev, 2026-10-16)

| flow | result | steps (ms) |
|---|---|---|
| `agent_quick_session` | pass on pt-celld in 5.2 s; **fail** on pt-base | create→exec 1,792 · write+run 130 · serve+expose 1,252 · edge 19 · stop 660 · start 1,188 · edge after resume 59 |
| `agent_coding_session` | pass in 18 s | create→exec 10,061 (first 2c/2 GB create of that template on the host) · pip install 2,006 · server 754 · expose 91 · edge 36 · stop 786 · start 3,045 · edge after resume 22. The server process survives the resume |
| `ci_job` | pass in 20.6 s | create 840 · apt git 11,065 · clone 785 · pip deps 5,106 · 297 tests 1,320 · pack 59 · download 54 |
| `data_job_200mb` | pass in 20.8 s | upload 2,950 (68 MB/s) · sha + gzip 7,264 · download 3,547 (56 MB/s, one GET) |
| `long_lived_autostop_wake` | pass in 75 s | idle → stopped 70,431 (setting: 1 min) · wake through the edge 660. The process survives |
| `fork_fanout_5` | pass in 4 to 9 s | all 5 forks running 1,533 to 3,071 · per fork 1,454 to 3,068 |
| `docker_in_sandbox` | pass in 24 s | apt docker.io 17,246 · dockerd 1,419 · `docker run hello-world` 3,309 |

## Load curve (bench twin, pt-base 1c/1 GB, create → first exec → delete)

| concurrency | TTFC p50 | p90 | p99 | cycles/s | errors | sheds (429/503) | CP CPU ms/cycle |
|---|---|---|---|---|---|---|---|
| 1 | 905 | 936 | 1,024 | 1.05 | 0 | 0 | 73 |
| 2 | 979 | 1,022 | 1,050 | 2.00 | 0 | 0 | 53 |
| 4 | 1,106 | 1,167 | 1,215 | 3.43 | 0 | 0 | 48 |
| 8 | 1,100 | 1,588 | 1,629 | 5.74 | 0 | 0 | 40 |
| **16 (knee)** | 1,929 | 2,348 | 2,516 | 6.46 | 0 | 0 | 44 |
| 32 | 3,900 | 6,131 | 6,198 | 5.35 | 1 (first exec 429) | 44 | 48 |

Past c=8, throughput stops rising. Past c=16, the CP sheds creates instead of
queueing them. A user then sees a 429/503 that their SDK must retry.

**Sustained prod mix** (8 workers × 600 s, per-op p50 / p90 / p99 ms):

| op | p50 | p90 | p99 |
|---|---|---|---|
| GET | 7.9 | 14.4 | 30.4 |
| expose | 12.5 | 820 | 2,147 |
| exec | 9.5 | 818 | 2,141 |
| stop | 526 | 1,315 | 2,573 |
| restart (local resume) | 493 | 2,368 | 6,224 |
| recreate | 1,661 | 4,454 | 15,079 |

- 2,356 sheds: 1,334 on expose, 1,022 on exec. Run 2 shows they are all
  `429 rate_limited`: "too many write requests for this org (20/s sustained)".
  They are what makes the p90 of millisecond operations about 800 ms.
- Hard errors: 44 of 23,101 (0.19%).
  - exec 409 ×14 and expose 409 ×15, on a box the worker had just seen
    running. Run 1 kept no bodies, and run 2 (180 s) did not reproduce them, so
    the cause is unexplained.
  - start 503 `host saturated` ×10 after 6 retries;
  - first-exec 429 ×4 and expose 429 ×1. Since then the check retries 429 as a shed.

## Gaming risks and countermeasures

| metric | how it could be gamed | countermeasure in the eval |
|---|---|---|
| resume TTFC | cold-boot fast and call it a resume | state check: RAM bytes, a live process and the clock within 2.5 s. A miss **fails** the check, it does not count as a fast start |
| remote resume | never evict, so every resume is local | the check evicts only after `snap → S3 elapsed=` and reads the host's `[resume-timing]` mode |
| create TTFC | answer 2xx before the box can run, or hand out boxes that later fail-start | TTFC ends at a real exec. `make()` fails a 2xx create whose box is not `running` |
| create tail / storm | shed with 429/503 so that admitted creates look fast | sheds and capacity refusals are reported next to the latency. The knee counts errors; the storm counts admitted boxes |
| exec RTT | cache `true` | flows run real commands (pip, pytest, gzip, docker) and check their output |
| edge first byte | answer from a cache or a stale route | the body must carry a per-run marker the guest wrote |
| file throughput | accept the bytes and drop them | the sha is checked in the guest and again after download |
| sustained mix | skip the expensive ops | the op mix is weighted from prod, and the achieved per-op counts are reported |
| efficiency | report gross host CPU on an idle host | `Meter.baseline()` subtracts the host's idle burn; the CP process and the CP box are both reported |
| isolation | throttle neighbours so the victim looks good | the neighbours' measured host CPU (99.8%) is reported beside the slowdown |
| coverage | call endpoints without asserting anything | only a **passing** check counts an operation as covered |
| any | tune to the twin | twin results are promoted only through the bench→prod loops (`bench-to-prod-interpolation`): canary DiD on prod with `prod_effect.py` |

## Deviations and gaps

- `load.sustained_prod_mix` replays starts as **local** resumes. Prod's are 88%
  fetch-resumes, whose cost lives in `startkind.resume.remote`.
- The bench twin is one host, so the absolute capacity numbers (40 concurrent 1c
  boxes, 6.5 creates/s) are that host's limits, not the fleet's.
- `load.noisy_neighbour` covers only host-level isolation. Control-plane fairness
  across orgs needs a second org's key (`GIGA_NEIGHBOUR_KEY_FILE`); without it, that
  half reports "not run".
- Prod's peak-hour create rate is not extracted yet, so the knee has no prod line to
  compare against.

## CAS materialization phase benchmark

`hosts/host-agent/internal/cas/materialize_sparse_bench_test.go` exercises the
actual materializer with a local object endpoint, a fresh output file on every
iteration, and warm data chunks. Run from `hosts/host-agent`:

```sh
go test ./internal/cas -run '^$' -bench '^BenchmarkMaterializeSparse/' -benchmem
```

All fixtures contain 10,240 chunks of 4 KiB: all zero (`dataEvery0`), one data
chunk per 64 (`dataEvery64`, 98.4% zero), or all data (`dataEvery1`). Data chunks
share a digest deliberately: this measures cached dispatch and assembly, not
unique-object fetch throughput. The reduced chunk size bounds fixture storage;
it does not reproduce a 10 GiB image's disk or network cost.

The producer recognizes length-exact zero digests before launching chunk workers.
Skipped chunks require neither worker allocation, concurrency slots nor background
I/O-priority thread pinning; data chunks keep the same fetch and local-I/O budgets.

For a numeric metric from the repository root:

```sh
python3 verify/bench/cas-materialize-metric.py 64 bytes
python3 verify/bench/cas-materialize-metric.py 64 cpu
python3 verify/bench/cas-materialize-metric.py 1 cpu
python3 verify/bench/cas-materialize-metric.py decode ns
python3 verify/bench/cas-materialize-metric.py prod-zero bytes
python3 verify/bench/cas-materialize-metric.py zero-hash ns
```

The adapter fixes `GOMAXPROCS=2`, runs three 500 ms benchmark samples and prints
their median. `cpu` is process user plus system CPU time per materialization,
reported separately from wall time; `bytes` measures allocated bytes, not RSS.

`decode` isolates `DecodeManifest` and its full validation using 10,240
production-size chunk digests, excluding object and filesystem I/O. It diagnoses
parser CPU cost without weakening or replacing the full materialization controls.

The standard JSON decoder receives a digest-slice capacity hint derived from
input bytes rather than the untrusted declared chunk count. This avoids repeated
slice growth without changing JSON parsing or manifest validation.

`prod-zero` uses the same materialization fixture with the production-default
1 MiB chunks: a 10 GiB entirely sparse output, not 10 GiB of physical zero writes.
The unchanged disk preflight still requires free space for the nominal size plus
its safety margin. `zero-hash` separately measures retrieval of the default
zero-chunk digest against an independently computed SHA-256. These instruments
expose per-restore fixed-format allocation and hashing, not unique-object
throughput or a fleet-performance result.

The exact 1 MiB zero identity is precomputed rather than allocating and hashing
a new 1 MiB buffer for every lookup. Other positive lengths retain SHA-256
computation. A full-sized tail reuses the full-chunk digest; only a genuinely
short tail needs a separate length-exact digest.

Canonical SHA validation reuses a fixed stack decode buffer rather than allocating
discarded digest bytes per manifest chunk. Length, lowercase and invalid-hex
refusals remain unchanged.

Manifest reads start the existing GET before consulting its cached length, then
allocate known-size bodies once. This adds no HEAD request. Unknown-length
responses retain bounded streaming; incomplete and oversized objects are refused.

The existing `TestE2EChunkUploadAndMaterializeRoundTrip` additionally verifies
real Object Storage with `PT_TEST_S3_*` settings supplied through the environment.
It uploads unique random chunks including a short tail, materializes into a fresh
local cache, compares the complete SHA-256, exercises repeated materialization,
and removes its objects. L2 is optional: without both `PT_TEST_CACHE_CONFIG_FILE`
and `PT_TEST_CACHE_ENDPOINT`, no producer-cache interface is passed. Use an
isolated object prefix and data directory; a single passing roundtrip is
correctness evidence, not a fleet-performance improvement.

Use time and allocations to diagnose restore CPU/dispatch overhead, with the
dense fixture as a nonregression control and existing CAS integrity tests as a
guard. These phase measurements do not establish sandbox TTFC, fixed-load
capacity, efficiency per user operation, tenant isolation, or a fleet win.


See also: `STARTKINDS.md` (start-kind definitions),
`research_notes/autoeng-loop/wait-budget-0216.md` (the user-wait budget: about 31.5
user-hours/day now, about 23.2 projected after the full fetch-resume roll), and
`research_notes/autoeng-loop/evalspec.py` (exam-v5 weights: resume_remote .863,
resume .062, churn .059, burst4 .009, hotgate .007).
