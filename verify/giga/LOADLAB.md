# Load Lab: start any load, see what breaks, live

From the panel, a user:
1. picks a target, one or more load generators (a mix) and any set of user workflows / checks to run under that load;
2. presses Start;
3. watches live graphs of the load and the platform, plus a pass/fail board for every workflow and check, as it runs.

When the run ends it is saved and comparable with earlier runs.

Building blocks that already exist:
- `loadkit.py`: OpenLoop/ClosedLoop, Telemetry, Orgs, sweep.
- `aggressors.py`: C1–C20 as context managers.
- `checks_continuity.py`: victim workflows W1–W16 and grading.
- `checks_load_*.py`: the scenarios.

The Load Lab is a **runner + API on the bench CP** and **a page in the panel**.

## PR live and benchmark feedback

Deploy the intended full commit to the isolated lane with `lane-roll.sh <sha>`,
then label its PR `test-live` or `benchmark`. For a merged PR, the requested
source is its merge commit; otherwise it is the PR head. The observed lane
manifest must report that full SHA before any work starts. Labels never deploy
code, promote branches, or run mutating workloads against Production.
The request also pins the trusted workflow's instrument SHA, covering runner
and oracle modules, the catalog and the stable-check selection policy. A stale
backend or an older completed report cannot qualify current defaults.

Every admitted run, including registered-check batches without a native case
profile, receives the observed `expected_runtime_identity`. A missing, changed
or mismatched runtime aborts before fixture/generator setup; recorded before/
after observations must also enclose measurement and recovery. A standalone
runtime pin grants no native fixture, budget or benchmark-reference permissions.
Once the explicit context is verified, the runner does not query moving
Production as a second reference. Unpinned legacy runs keep their Production
parity guard; host health, correctness, workload and cleanup gates remain active
for both modes. Existing failed or invalid records are never rescored by adding
a pin later. Runtime identity alone does not qualify an optimization score.


- `test-live` selects all eight fixed native loads with the entire dynamic bank,
  plus every fixture-safe check selected by the existing correctness battery.
  Account-wide, destructive and operator-only exclusions remain explicit.
  Native families and registered correctness checks share one fixed 8/s mutation
  admission budget across JSON and both raw HTTP transports. Cleanup uses the
  same budget with independent, bounded, thread-local guards. Load/continuity
  generators, performance checks and measured W1/victim clients are not paced.
  Admission consumes the caller's request and case deadlines; waiting remains
  in wall time and `mutation_admission_wait_ms`, never extra HTTP operations.
  Actual native HTTP errors still fail; admission adds no retries or forgiveness.
  Waiting callers are FIFO: a later request cannot steal the next slot from an
  earlier waiter. Cancelled or expired waiters leave the queue without consuming
  a future slot; late wake-ups never create catch-up bursts. This fixes local
  admission starvation, not a retrospective pass for an already failed live run.
  The transport regression checks the causal 8/s grant-capacity envelope from
  before client launch, including deliberately delayed HTTP ingress. Network
  delay may bunch received packets; an adjacent server-arrival gap is not a
  valid admission-rate oracle. Disabling admission must fail the capacity bound.
  Before repeating a registered correctness probe, the scheduler reserves twice
  its longest observed elapsed span. If that headroom no longer fits, it records
  `insufficient_repeat_budget` and leaves generators running for their full
  declared window. This is an estimate, not a timeout guarantee: initial missing
  coverage, actual failures and overruns remain unqualified/nonpassing. No
  observations are discarded or relabeled to make the gate green.
- `benchmark` includes that correctness work and requires a preregistered,
  qualified eight-run reference in the protected worker configuration.
  Without one, correctness observations may run but the metric remains
  unavailable. An eligible worst-load journey-p95 ratio above `1` fails the
  observed nonregression gate; no statistical or causal win is inferred.
- Failed, skipped, missing, partial or wrong-source evidence cannot pass.
  One attempt is reserved per PR/source. Label toggles, duplicate events and a
  later benchmark label do not rerun or rescore that attempt.
  During paced queue submission, the worker observes at most one unfinished
  native run per submission so known failures need not wait for the entire
  queue. Planned tail jobs remain unfinished, not submission errors.
  Positive persisted native failure progress fails immediately, even before
  the final bank exists; aggregate observations never invent qualified IDs or
  passing counts. Once post-exit recovery is final, missing or malformed artifacts
  finish `INVALID`/`FAIL` rather than waiting until the coordinator deadline.
- Every PR job carries its exact `coordinator_unit` as operational metadata,
  outside the workload fingerprint. Engine units use `BindsTo` and `After`: an
  owner stop, failure or exit stops its children through the existing cleanup
  path. An inactive owner cancels only its queued runs; unavailable manager
  state leaves them queued without dispatch. The manager also checks the
  immutable execution claim before starting an owner, preventing late
  dependencies from re-entering a claimed attempt. Unowned manual runs are
  unchanged; normal completion still requires final post-exit cleanup evidence.
- The bounded worker outlives GitHub's job; scheduled collection updates one
  source-specific PR comment and commit statuses. Old-source results never
  bless a new PR head. The comment links the exact Actions evidence.
  Periodic label reconciliation also admits a labeled request whose original
  GitHub event was replaced in the concurrency queue; an existing attempt is
  never replayed.
  The compact comment puts the live verdict, regression decision and
  passed/failed/unproven coverage first, followed by the W1/client end-to-end
  p95 image with milliseconds, actual sample counts and source identity.
  Correctness and regression are separate: a missing or unqualified reference
  means UNKNOWN, never measured nonregression. A qualified chart uses both arms'
  counts and p95 from the same immutable decision, not a reference paired with a
  different live capture's candidate or median. Failed/partial captures stay
  diagnostic; missing loads or references are absent, never zero. Exact
  reference/candidate p95 and sample counts, per-operation client-wall tables,
  source proof and blockers stay collapsed. Operation observations remain
  separate by load/source, never pooled or scored as W1 or correctness goodput.
  GitHub renders the metric charts as inline images without an external image
  host or publishing credential. Plot availability never changes native check
  verdicts.
  Saved continuous-workflow repetitions also retain bounded numeric gap times,
  latency/sample counts, WebSocket channel coverage and failed-probe HTTP statuses.
  W6 also records `ws_max_gap_socket` (0–3) and `ws_max_gap_at`, the client wall
  time where that socket's longest in-window silence began, including window edges.
  These locate the observation, not a server ingress timestamp or a proven cause.
  Preview URLs, bodies and raw error strings are not exported. These diagnostics
  neither regrade failures nor establish correctness goodput; absent old fields
  remain unavailable rather than reconstructed zeroes.
  Case RPC wall is not whole native-operation wall: native fixture admission runs
  before its tapped `Ctx.req`, while registered-case admission can run inside it.
  Neither is server-only latency; use recorded attempt/wait evidence and keep
  whole-workflow W1 timing separate when selecting an optimization.

Label reconciliation reads GitHub's repository Issues API, which includes
pull requests. Keep `issues: read` in the controller workflow: `pull-requests:
write` permits PR comments but does not authorize that repository-wide list.
A failed publication does not restart the durable workload attempt.

`pr-benchmark.yml` runs trusted workflow code only, refuses forks, and uses
the dedicated command-restricted `PR_BENCH_SSH_KEY` secret with the pinned
`PR_BENCH_SSH_HOST` and `PR_BENCH_KNOWN_HOSTS` variables. The bridge accepts
only validated JSON submit/status/list requests, not a shell or file transfer.
Its frozen instrument, private API/root and target configuration are separate
from the panel, canonical evidence and existing timers. A source mismatch,
unavailable bridge, missing fixture or failed reference is visible as
`INVALID`/error rather than an empty green check.

Set `GIGA_SDK_DIR` to an isolated copy of the pinned SDK dependencies for the PR
worker. SDK checks generate scripts there; owned run processes inherit this
directory at exec, so the shared environment file cannot redirect their writes
into canonical SDK scratch.

## Safety rules (hard)

- **Targets:** `twin`, `lane` and `dev` (small scale) only. **Never `prod`**: the API rejects it, and the runner refuses it again.
- **Locks:** every run takes its lane's lock (`twin-run` / `lane-run`) with a bounded wait. It never preempts a rating, the suite or another run. A queued run shows as `waiting for <lock holder>`. On the lane a waiting run registers in `/run/giga-lane.waiters`, so background plans yield to it between their items, as they do for any `lane-run` caller.
- **Duration:** load is capped at 30 min; optional recovery adds at most 5 min. The systemd runtime allowance includes lock wait, baseline, warmup, load, recovery and cleanup. Its stop signal is SIGINT, then SIGKILL after `TimeoutStopSec=600`; every ordinary exit attempts teardown and the sweep.
- **Cleanup (leave nothing behind):**
  - every create is tagged `metadata.giga_run=<run id>` and named `<run id>-<8 hex>` (`core.tag_create`, in `Ctx.req` itself, so no helper can skip it). A fork child cannot be tagged (the API sets its metadata to `{forkedFrom, snapshotId}`), so every box id the run is handed back goes to `born.jsonl`, and a box forked from a run box is the run's too;
  - before its first create the run records every org it can reach in `status.json` (`org_keys`: the target's own key, `meta.org_key_files`, `meta.other_key_file`, as key *files*);
  - on every end (done, stopped, failed, an exception) the runner lists each of those orgs, deletes the run's boxes, waits until no list shows them and records `leaked` (boxes still alive) and `cleanup` in the summary, while it still holds the lane lock;
  - a runner that never got that far (a SIGKILL after `TimeoutStopSec`, OOM, a reboot, or the API down while it ran) is swept by the API once its unit is gone, at the API's startup too (`loadlab.py recover_once`, every 30 s): the result is `after_exit` in the status and the summary. Every finished run gets that post-exit sweep once, so a straggler a daemon thread made after the runner's own sweep is caught too;
  - a delete the API refuses (429 while C6 holds the org at its write limit) keeps the box on the books and is retried. On 2026-10-18 two lane runs left 62 boxes up (C6 churn and C1 creates whose DELETE drew 429 six times); the old end-of-run sweep only asserted, so it named them in a string and deleted nothing.
  - Chaos faults (C15–C20) restore the environment in `finally`.
- **Guard:** the nightly lists every org of the target and fails on any box of a finished run still up 10 min after the run ended (`loadlab_nightly.py --leak-check` runs it alone).
- **Intensity:** bounded per target (`scale`: small for Dev, normal for the twin, large for the lane). The API clamps it.
- **Auth:** a bearer token from `/etc/giga/loadlab.token` (mode 600) on the bench CP. The panel backend holds it and proxies; the browser never sees it. Requests are rate-limited, and every start/stop is written to an audit log (`/var/lib/giga/loadlab/audit.jsonl`).

## Run spec (what the panel POSTs)

```json
{
  "target": "lane",
  "duration_s": 600,
  "label": "resume storm + tenant flood vs terminal",
  "load": [
    {"gen": "C2", "intensity": 1.0},
    {"gen": "C6", "intensity": 0.5},
    {"gen": "mix", "rate_x": 2.0}
  ],
  "workflows": ["W1", "W5", "W6", "W7", "W8"],
  "checks": ["lifecycle.create_exec_delete", "exec.rtt"],
  "reps": 3,
  "warmup_s": 30
}
```

- **`load[].gen`:**
  - any aggressor `C1`–`C20` (CONTINUITY.md columns);
  - `mix`: the prod-mix open loop (L3), sized by `rate_x` × prod's average rate;
  - `scenario:<id>`: any `load.*` check run as a generator.

  Several generators run **at the same time**: that is how a mixed load is made.
- **Pressure inputs:** `rate_x` and `intensity` must be finite numbers; numeric
  form strings remain accepted, booleans and nonfinite values are rejected.
  Numeric and string zero rates both clamp to `0.1`, never default to full-rate
  load. The pressure tier uses the published rounded intensity, so revalidating
  a saved payload preserves its executable identity and resource tier.
- **`workflows`:** victims W1–W16, graded ✓ / ~ / ✗ / ? against a healthy no-load baseline. `?` is unproven, never a pass. A cell needs at least three completed repetitions (or all requested repetitions if more), with no skipped/missing evidence; a proven ✗ still dominates missing evidence.
- **Baseline cache:** reused for at most 2 h only with the same effective API, template ready-row identity, shape, target metadata/config, observed CP version, configured host kernels/boot IDs, host-agent service generations and executable digests, and exact instrument source/data fingerprint. Unknown or changed runtime/fixture/instrument identity disables reuse. C0 itself needs at least three healthy repetitions; W16 measures its own no-load resume fixture. A fresh measurement remains usable in its own run even if cache identity cannot be established.
- **`checks`:** any giga correctness check id, repeated in a loop while the load runs. Every requested id appears in the result even if never reached. Zero passing observations, skip-only execution or runner exceptions cannot produce PASS.
- **`template`** (optional): the victims' and aggressors' template, e.g. `"pt-base"` (1 vCPU / 1 GB boxes; `meta.continuity_template` in targets.json is the target's default). Without it the lane's boxes are kortix-twin at 4 vCPU / 8 GB, and a `large` C2 storm (40 boxes) alone outgrows the lane's 2 × 40 allocatable vCPU, so victims are refused for capacity the aggressor took.
- **`recovery_s`** (optional): integer 0–300, default 0. After requested generators have stopped and stress workers have joined, continuous victims remain alive for a distinct `recovering` window. Fresh checks and workflow repetitions have independent counters/grades; they cannot backfill stress evidence or erase an earlier FAIL. Missing/late probes, incomplete workers, zero continuous samples, unverified shutdown or unavailable C0 make recovery INVALID; demonstrated mismatches remain FAIL.
- **`scenario_id`** (optional): a known reviewed scenario starting point. Actual normalized configuration, not its label, is SHA256-fingerprinted. Workflow/check/generator order is preserved because startup and sequential probe order affect admission and finite-window coverage. Edited settings are explicitly `customized`; legacy/incomplete configurations have unavailable identity, not invented defaults.

### Worker lifecycle under declared load

Select `workers.lifecycle_under_load` in the existing `checks` array, for
example with `load: [{"gen": "C6", "intensity": 0.5}]` on a permitted target.
It is a registered heavy correctness check, not a new workflow/case model,
native-bank row, achieved-load generator, or performance comparison. The
target must permit heavy checks and provide Worker object storage. Missing or
refused operations fail rather than being retried, reduced, or scored as passes.

Each repetition validates a random `giga-wl-<run digest>-<128-bit nonce>` name,
requires GET/versions/list absence and an independently signed empty storage
LIST before ownership, and touches only that namespace. It uploads nonempty,
deterministic A and B bundles with different metadata, computes each expected
version as SHA256(bundle)[:16], and independently reads exact bundle bytes,
the complete celld manifest, version index and both activation pointers through
the public Worker-scoped storage credential endpoint. It checks active GET/list
identity and the exact ordered versions listing, proves uploading B leaves A
active, activates B, and requires the exact eight-object namespace inventory.
JSON comparisons preserve number/boolean types; index timestamps must be valid
UTC millisecond timestamps and cannot change without another upload.

Multipart uploads and SigV4 reads use `Ctx.req` and its attempt observer, not
the legacy raw helper. Timed stress/recovery checks receive the engine's stop
event and deadline, and their requests are tapped under the existing `case`
source, never added to achieved load-source RPS. No credential or authorization
header is retained in the payload-free request evidence. A storage endpoint
on a different API-issued origin receives its own signature, not the bearer
token. Every request is single-attempt, bounded by 15 seconds and the
120-second lifecycle/engine deadline.

Cleanup has an independent 30-second budget, still runs after cancellation or
a failed/lost acknowledgement, and DELETEs only the preflight-owned name.
GET, versions, enumeration and signed storage LIST must independently prove
absence. A lost upload/activation acknowledgement also needs its final storage
write barrier (version index/root pointer) before cleanup can be certified:
an empty instantaneous listing cannot disprove a future in-flight write.
Unproved late writes, refused deletion, residue or malformed absence evidence
remain failures with the owned name retained in result metrics/diagnostics.
Cleanup cannot erase an earlier failure or turn interrupted work into a pass.
Abrupt process death is not certified: the existing sandbox sweep does not
claim to recover Worker namespaces after SIGKILL.

This is the complete reachable **deployment API/storage tier**. It creates no
cell and does not claim celld polling/adoption, live requests on A/B, Durable
Object migrations, guest persistence, or fleet correctness. Those require real
Worker guests and the dedicated Development QA/fleet tier; no public REST route
alone proves them. No fake celld, execution response or guest success is used.

Local 2026-10-23 HTTP smoke used the real Hono Worker and Worker-storage
handlers, pinned Linux Bun 1.4.2, private PostgreSQL 16 with both migration
lanes (35 operational SQL files, excluding `bauth_cutover.sql`), and an
authenticated verified MinIO bucket on an owned disk volume, with no published
ports. Two independent lanes completed 1,024 256-KiB S3 write/read and exact
DB write/read rounds. All eight lifecycle/fault windows overlapped completed
load checkpoints: healthy, wrong version, wrong bundle, false activation,
lost upload ACK, cancellation after upload, wrong bytes received during
cancellation, and request deadline. Only the healthy case passed (51 observed
requests); all seven faults failed, all eight proved owned cleanup, and a
non-owned sentinel retained SHA256
`1d28a08fc87464f263be9d8fc2506583149048a948d782181a19911c6e749f35`.
These finite detector receipts do not qualify a live guest/fleet or lower times.

Permanent focused detector command (run by the integration owner):

```bash
cd verify/giga
python3 -m unittest test_workers_lifecycle test_loadlab_attempts test_loadlab_metrics test_loadlab_recovery test_loadlab_verdict
```

### Distinct bounded stress and recovery conditions

`loadlab_scenarios.py` supplies eight lane-only `pt-base` starting points in
`catalog.scenario_matrix`: API reads, file I/O, stop/snapshot churn, ten-second
create bursts, state-checked resume bursts, coupled CPU/I/O contention,
cross-tenant write contention and mixed open arrivals/read/file pressure.
Each declares its resource hypothesis, measured quantities, positive evidence
needed, safety bounds and unproven coverage. These are executable definitions,
not eight passing observations. Configured intensity does not certify achieved
pressure; completed operations, refusals, generator/driver failures, victim
samples and cleanup remain independent evidence.

The short-recovery defaults use bounded victims. Long idle/autowake and long-lived
agent journeys remain separate experiments rather than being forced into a
recovery window too short for their required repetitions. These presets perform
no Production load, host restarts, network fault injection or disk-full tests.

`summary.recovery` and `evidence.recovery` retain the actual post-shutdown window,
shutdown evidence, fresh check outcomes, workflow repetitions/grades, file-oracle
counters and worker errors. `first_observed_full_check_success_delay_s` is the first
observed time by which every selected check had an individually passing result;
it is not a simultaneous transaction, interpolated recovery time or proof that
the whole system recovered. Unavailable remains unavailable, never zero.


## API (bench CP, `loadlab.py`, HTTP on :8090, bearer token)

For an independent evidence-only viewer, point `GIGA_LOADLAB_DIR` at the existing campaign
root and `GIGA_LOADLAB_TOKEN_FILE` at an existing nonempty dedicated viewer token file
(for example `/etc/giga/loadlab-view.token`), then run
`python3 loadlab.py --read-only --bind 127.0.0.1 --port 8093`. Keep the loopback binding
unless a remote panel proxy requires network access; then restrict that access and use
the dedicated viewer token rather than sharing the writable service's token. The catalog reports
`read_only: true`; authenticated GETs read current on-disk evidence, including concurrent
runner updates. A dead runner is still reported as failed and verdicts are recomputed,
but inferred statuses and fallback summaries are never persisted. This mode starts no
scheduler or recovery worker, sends no tenant cleanup or unit-stop requests, and changes
no campaign, audit, owner, or token files. Every POST returns 403 (`code: "read_only"`)
after authentication (401 without a valid token), before parsing its body or applying
write rate limits. Without `--read-only`, the existing writable service and its recovery
behavior are unchanged.

| method | path | returns |
|---|---|---|
| GET | `/v1/catalog` | targets with their scale and lock; generators (id, name, what it does, intensity range); workflows (id, name, kind, gap budget); checks (id, category, cost) |
| POST | `/v1/runs` | body: run spec → `{id, state: "queued"}`. 400 if the spec is invalid or targets prod |
| GET | `/v1/runs?limit=50` | runs: id, label, target, state (`queued`/`waiting`/`warmup`/`running`/`cooldown`/`recovering`/`done`/`failed`/`stopped`), started, ended, summary |
| GET | `/v1/runs/{id}` | spec, state, lock holder if waiting, timestamps, summary (see Results) |
| GET | `/v1/runs/{id}/series?since=<ts>` | live time series since `ts`, 1 point per second (see Series), for polling every 2 s |
| GET | `/v1/runs/{id}/events?since=<ts>` | discrete events: workflow step done/failed, check pass/fail, shed bursts, fault injected/restored, phase changes |
| POST | `/v1/runs/{id}/stop` | graceful stop: SIGINT → cleanup |
| GET | `/v1/compare?a=<id>&b=<id>` | side-by-side summaries, observed deltas and explicit identity/evidence comparison eligibility |

### Series (one point per second)

```json
{"t": 1792200000,
 "load":   {"ops_s": 41.2, "by_op": {"create": 0.4, "start": 2.1, "exec": 30.5, "get": 8.2},
            "p50_ms": {"exec": 11, "start": 520}, "p99_ms": {"exec": 240, "start": 2100},
            "shed_s": {"429": 0.3, "503": 1.1}, "err_s": 0.0},
 "host":   {"<host>": {"cpu": 0.86, "mem_used": 0.71, "iowait": 0.12, "disk_busy": 0.4, "net_rx_mbs": 120, "net_tx_mbs": 30, "vms": 31}},
 "cp":     {"health_ms": 4, "rss_mb": 610, "db_conns": 18, "req_s": 55},
 "victims":{"W5": {"ok": true, "gap_ms": 120}, "W6": {"ok": true, "ttfb_p99_ms": 41}}}
```

### Results (run summary)

```json
{"verdict": "FAIL",
 "verdict_reasons": [{"outcome": "FAIL", "code": "workflow_failure", "scope": "W7", "detail": "gap exceeded budget"}],
 "grades": {"W1": "~", "W5": "✓", "W6": "✓", "W7": "✗", "W8": "✓"},
 "why":    {"W7": ["gap 1.6 s > 1 s budget at 12:03:41 (host cpu 0.99)"]},
 "checks": {"exec.rtt": {"pass": 41, "fail": 0}, "lifecycle.create_exec_delete": {"pass": 18, "fail": 2, "last_fail": "..."}},
 "load":   {"achieved_ops_s": 40.8, "p99_ms": {...}, "shed_pct": 2.7, "err_pct": 0.0},
 "peaks":  {"host_cpu": 0.99, "cp_health_ms": 38},
 "state_loss": 0, "leaked": 0,
 "cleanup": {"by": "runner", "swept": 3, "leaked": 0, "left": [], "unverified": [],
             "orgs": {"lane:lane-org-04.key": {"swept": 2, "left": 0}}, "created_by_org": {"lane:lane-org-04.key": 41}}}
```

- `leaked`: boxes of this run still alive after its sweep (an integer; `null` if the sweep itself failed). `cleanup.swept` counts the boxes the sweep had to delete because a generator or workflow left them: not a leak, but a sign of a refused delete.
- `after_exit`: the API's post-exit sweep (same shape, plus `attempts`, `done`); after a SIGKILL it is the only cleanup the run had.
- **Overall outcome:** `verdict` is `PASS`, `FAIL` or `INVALID`, independent of process state (`done` means execution finished, not correctness passed). `verdict_reasons` is an array of `{outcome, code, scope, detail}`. A demonstrated correctness/interruption failure, state loss or observed cleanup residue is **FAIL**, even alongside invalid evidence, a stopped run or a later clean sweep. Otherwise missing evidence is **INVALID**: missing/unhealthy C0, insufficient reps, no passing requested check, generator startup/round/teardown failure or skip, unfinished worker, driver saturation above 1%, unverified cleanup, stopped/braked/partial or short run. Only complete evidence with no failure is PASS. `~` remains a proven acceptable degraded workflow grade, not an invalidity.
- Recorded `dynamic_progress.failed` retains a native correctness failure when the runner exits before finalization or a saved summary is stale. Readers merge failure counts only: progress pass counts and completion hints cannot replace final case, runtime, load or cleanup evidence, and never qualify an optimization.
- `load.generators` records **every requested generator**, with `status` (`not_started`, `starting`, `started`, `skipped`, `startup_failed`), startup/stop errors and available stats. Unexpected round exceptions invalidate the experiment; explicit correctness failures remain FAIL. Mix wrong-output/state-loss evidence is retained separately from harness inability to offer load.
- A pre-run unhealthy host, zombie VM, or known reference-build drift in `suspect` makes otherwise-green evidence INVALID. Actual wrong results still dominate as FAIL. Mixed generators share tenant credentials but never resource-ownership lists: stopping one must not delete another's boxes. Per-request taps are applied to those isolated clients before setup/load begins.
- `baselines` retains C0 medians and `_reps` provenance for each workflow. `rep_grades`, per-check pass/fail/skip/error counts and `worker_errors` retain incompleteness rather than erasing it. Specs requesting only one or two workflow reps may run diagnostically, but cannot prove a passing cell.
- `giga.jsonl` contains nonpassing workflow/check rows for missing/skip-only evidence plus a `loadlab.run` correctness gate. That gate is nonpassing for both INVALID and FAIL, with the distinction preserved in `metrics.verdict`. The runner also exits nonzero for either outcome.

### Measurement evidence v1

New full and short summaries include `evidence.version=1`. Older summaries do not
gain fabricated observations when viewed with a newer panel. `source` records the
actual baseline identity and SHA256 of the instrument's non-test Python modules and declarative benchmark catalog when present.
Each receipt stands alone; different products, instruments and load windows are
not pooled into a fleet-wide percentile.

| Evidence | Measurement and denominator |
|---|---|
| `requests` | Completed, tapped load-generator `Ctx.req` logical calls in the half-open running window `[start,end)`; includes calls begun during warmup that finish inside it, excludes drain completions. Raw file/edge transfers and untapped check requests are outside this sample. |
| Logical outcome cohort | Terminal 2xx, other 4xx, 429, 503, other 5xx, transport failures and other responses. A terminal HTTP200 can still have earlier HTTP429/503 attempts. |
| Latency distributions | Pooled recorded wall times for all, successful and failed responses, plus last-attempt and residual client-wait times. Residual waiting includes earlier attempts, backoff and overhead; it is not pure backoff or server time. |
| `requests.attempts` | Each completed `urlopen` invocation, independently selected by its own completion in `[start,end)`, including attempts belonging to a still-running logical call. Not packets or urllib-internal redirects. Legacy/partial observer coverage remains unavailable/partial, never inferred zero. |
| `requests.retries` | Actual retry decisions after refused attempts; requested and monotonic-measured sleeps completing in the window, plus completed-wait overlap clipped to the window. Sum across clients is not wall utilization. Unfinished waits receive no credit. Logical and invocation cohorts are not divided to invent a retry percentage. |
| Sparse tails | Sample p50/p95/p99/max always carry sample counts. p95 below 20 observations and p99 below 100 are marked sparse. These are rank-resolution labels, not confidence intervals or SLA certification. |
| Open-loop load | Configured nominal arrivals/s, achieved arrivals/s, sent/admitted/completed counts and rates, and driver saturation. Rates use the generator's scored arrival-cohort span, not the engine completion window. Harness share includes warmup; scored harness count has a different denominator. |
| Closed-loop load | Configured intensity, actual completed rounds/operations and generator state. Independently scheduled offered RPS is unavailable, never inferred from completions. |
| Workflows | All observed pass/fail/skip/error/unknown repetitions and step distributions remain recorded. `timing_cohorts` separates before, enclosed, crossing, after, bracketed-dormancy and unavailable observations; continuous slices are not completed transactions. |
| File verification | Fully successful checkpoint counts, logical bytes/read/path/absence comparisons, and distinct verification/read/mismatch failures emitted by the independent oracle. Earlier successful checkpoints remain measured if a later checkpoint fails. |

Timing denominators are independent per metric and response cohort. Missing wall
time does not discard a valid last attempt. An attempt exceeding wall time remains
a last-attempt sample but contributes no residual wait. Invalid timing never
removes a completed response from its outcome counts.

Qualified W1 journeys require the emitted `actual_completed_at`, enclosed by
the actual load window and consistent with mapped timing. A late completion
cannot qualify just because its mapped endpoint appears inside. Native bank
rows also require their pinned feature identity and explicit passing prior
oracle outcome; contradictory oracle failures remain failures.

The dynamic client oracle compares a complete response before honoring
cancellation that arrived in flight: received wrong bytes, invalid headers or
HTTP refusals remain known failures, not merely `cancelled` errors. A healthy
response cannot authorize another case request after cancellation, and the final
case guard prevents interrupted work from passing. Independent bounded cleanup
still runs. Socket/transport failures remain unproven rather than fabricated
byte mismatches.

Achieved-load progress uses distinct actual checkpoint timestamps. An increment
visible only between duplicate timestamps cannot prove progress over time.
Discrete primary progress counters (`response_2xx`, `verified_file_roundtrips`,
`completed`, `ops`) must be native nonnegative integers at every checkpoint.
Boolean, fractional, negative, missing and nonfinite values are unavailable,
not measured zero or achieved work. A valid measured zero stays visible but
cannot prove load. Finite fractional timestamps and continuous measurements keep
their existing validation.
Long-running worker plateaus remain recorded; this does not invent per-checkpoint
throughput requirements or certify continuous physical resource pressure.

Declared checks and ordinary workflow successes need authoritative in-window
observations before the run or exported Giga row can pass. Untimed aggregate
counts and drain completions remain diagnostics, not stress correctness credit.
Live startup/stress threads prevent both recovery and verified-shutdown claims.

W16 retains its declared before/after dormant journey rather than receiving
invented stress timestamps. `dormant_window` observations record stop-state
confirmation, resume initiation and actual state-verification completion.
Only declared window workflows can qualify a bracket enclosing stress with
resume initiated after load ends. The `brackets_window` cohort is distinct from
ordinary enclosed samples; a post-load idle cycle can have known enclosed timing
without proving the stress bracket. This is endpoint-bracketed dormancy
observation, not continuous VM-stop attestation.

File checkpoint and logical-byte rates use the complete recorded check-observation
envelope, including drain/cleanup outside the running window. Repeated comparisons
are not unique persisted bytes, fixture size is not verified coverage, and a
checkpoint is not a completed lifecycle. Missing counters or observation times
leave their rates unavailable. HTTP 2xx/s is successful-response throughput, not
oracle-verified request goodput. Whole-workflow correctness goodput also remains
unavailable without a recorded whole-workflow oracle count.

The bounded file journeys additionally prove logical sparse holes/extents and EOF,
fsynced atomic replacement, nested-directory rename, deletion and same-path
recreation across stop/start, fork isolation and named snapshot rollback. They do
not certify physical sparse allocation, power-loss/crash consistency or throughput.

`wf.files.atomic_visibility` adds one real API writer and two readers sharing a
guest. Every body must be one complete client-generated 128-KiB+17-byte A/B
pattern, never empty, partial, mixed or unexpected. Passing requires at least
eight valid reads overlapping at least four successful write request intervals
and at least two observations of each pattern. Workers must join before a distinct
final C payload is written, file/directory-fsynced, independently verified and
verified again after stop/start. Transport errors, HTTP refusals, missing overlap
and byte violations have separate counters; a timed-out write may have committed
and is not silently replayed. This proves finite client request-interval overlap,
not server syscall simultaneity, universal atomicity or crash consistency.

Readers spend their bounded request budgets around admitted writer-dispatch
generations, not while the writer is waiting for a mutation slot. The writer
never waits for readers. Only actual HTTP I/O intervals count toward overlap;
admission and dispatch-notification work are excluded, while wall timing retains
them. Limits remain 24 writes, 96 reads per reader, 30 seconds and 8 seconds per
request; changing offer scheduling does not relax any oracle threshold.

A file-service 404 is not independently confirmed data loss: the API can also
return 404 for guest/proxy read failures. A non-200 read remains a typed request
failure with no verified-checkpoint credit. Independent missing-path inventory
or a successful response containing wrong bytes still proves a preservation failure.

C11 additionally records only complete upload/guest-SHA/client-download-length/SHA
verified roundtrips and their upload/download logical payload bytes. Those counters
span the generator lifetime, including warmup/drain; partial transfers are excluded.
They are neither unique persisted bytes nor wire bytes, and are not divided by the
different engine running window to invent a throughput rate.

Regression comparison requires compatible actual configuration, target,
instrument, baseline and observed runtime identity plus complete passing
stress/recovery evidence. Before/after observations record the CP manifest version
and each configured host's kernel, boot UUID, host-agent invocation/PID,
executable stat and SHA256; generation/stat matches avoid rehashing unchanged
binaries. Collection intervals must enclose the actual measurement/recovery
window. Raw snapshots are recomputed: claimed stability flags cannot override
changes, errors, missing hosts or collection times.
The saved stress interval must be finite, satisfy the requested duration and
agree with its declared elapsed time. Recovery must be a finite distinct later
interval; a stale PASS, overlapping recovery or NaN duration cannot substitute
for those clocks. An exact stress-end/recovery-start handoff needs no idle gap.

This is endpoint observation of configured machines, not continuous, fleet-wide
or cryptographic attestation. Missing legacy identity or any failed/incomplete
observation disables regression interpretation, not side-by-side inspection.
Current failures remain failures even when no comparable previous receipt exists.
No API/panel comparison pools percentiles or claims a causal/statistical win.

A read-only native observer smoke collected complete before/after identities
from both configured hosts with no changes or probe errors and a valid enclosing
interval. Product: `git:c48504921870`; proof:
`/var/lib/giga/runtime-identity-readonly-20261019.json`. No load or deployment was
performed by this metadata smoke.




## API response shapes (as built)

All times are unix seconds (float). Every error is a JSON object `{"error": "...", "code": "..."}`:
`unauthorized` (401), `not_found` (404), `invalid_spec` (400), `rate_limited` (429, with
`Retry-After`), `payload_too_large` (413), `internal` (500). `GET /health` needs no token.

- `GET /v1/catalog` returns:
  - `targets`: `[{id, giga_target, scale, lock, holder, busy, hosts, cpus_note, max_mix_rate_x, queued}]`.
    `holder` is who holds the lane's lock, or `"release gate queued (…)"` on the twin.
  - `generators`: `[{id, name, what, kind (load|fault|scenario), needs_host, dangerous, targets, intensity{min,max,default} | rate_x{min,default,max{target:x}}}]`.
  - `workflows`: `[{id, name, kind, gap_budget_ms, latency_budget_x, what}]`.
  - `checks`: `[{id, category, kind, cost, serial, what}]`; `serial` marks disruptive/standalone checks excluded by the optional correctness battery.
  - `presets`: `[{id, name, spec}]`.
  - `scenario_matrix`: reviewed hypotheses, measurable requirements and explicit unproven coverage.
  - `limits`: the caps, including `max_recovery_s` (absence means this producer cannot measure recovery).
- `POST /v1/runs` → 201 `{id, state: "queued", warnings: [...], spec: <the clean, clamped spec>}`.
- `GET /v1/runs?limit=50` → `{runs: [{id, label, target, state, created, started, ended, summary, error}]}`, newest first.
  Here `summary` is the short form: `{verdict, verdict_reasons, grades, shed_pct, err_pct, achieved_ops_s, state_loss, leaked, checks{id:{pass,fail}}, evidence}`. List, detail and compare responses recompute the verdict against current execution/cleanup status; a vanished runner or missing summary is not implicitly green. `evidence` is absent/unavailable for legacy runs.
- `GET /v1/runs/{id}` → the status (`id, state, phase, holder, created, launched, started, running_since, ended, warnings, error, target, host_access, hosts, host_note`) plus `spec` and the full `summary` once done.
  - `host_access` is `false` on a target without host SSH from the bench CP (Dev): `host_note` then says `"no host access: …"`, the series' `host` is `{}` and `peaks.host_cpu` is `null`. Show the note, not an idle host.
- The full summary, beyond the Results example above:
  - `load.p50_ms`/`p99_ms`/`max_ms`/`n` per op: over every successful request of the running window (not the series' 10 s windows).
  - `load.slow`: up to 10 requests of ≥ 5 s, `{t, op, code, ms, attempt_ms, client_wait}`. `attempt_ms` is the last attempt alone; `client_wait: true` identifies substantial time outside that attempt, including earlier attempts, retry waits and client overhead. It does not isolate backoff or prove a server-side bottleneck.
  - `peaks`: `{host_cpu, cp_health_ms, hosts: {host: {cpu, mem_used, iowait, disk_busy, vms}}, window: "whole run"}`, maxima over every series point, setup through cooldown.
  - `host_access`, `host_note`: as in the status.
  - `rep_grades`: `{row: ["✓", "✗", "✓"]}`, each repetition's grade (the cell grade is ✗ if any is).
  - `host_health`: `{host: {ch, zombie_ch, load1, cpus, blocked, uptime_s}}`, read at setup without ps/pgrep.
  - `suspect`: why this run's grades may not be the platform's, e.g. a host with a cloud-hypervisor stuck in `exit_mm`
    (a zombie VM keeps a kvm kworker spinning one of the lane's 8 CPUs per host). The 2026-10-18 nightly ran on two such hosts.
- `GET /v1/runs/{id}/series?since=<t>` → `{id, state, now, points: [<Series>]}`: every point with `t > since`, at most 3600 per call.
- `GET /v1/runs/{id}/events?since=<t>` → `{id, now, events: [{t, type, ...}]}`.
  - `type` is one of: `phase`, `generator`, `baseline`, `workflow`, `check`, `shed_burst`, `fault`, `state_loss`, `brake`, `note`, `error`, `slow_request`.
  - `slow_request`: one request of ≥ 5 s, `{source (load|victim), op, code, ms, attempt_ms, backoff_ms, started}`.
- `POST /v1/runs/{id}/stop` → 202 `{id, state: "stopping"}` for a running run; 200 `{id, state: "stopped"}` for a queued one.
- `GET /v1/compare?a=&b=` → `{a: <summary>, b: <summary>, delta: {...}, comparison: {eligible, reasons, identities, side_by_side, pooled_percentiles: false, statistical_performance_win: false, causal_performance_win: false}}`. Deltas are observed differences, not evidence of an improvement.

**States:** `queued` → `launching` (the API handed the run to systemd; a few seconds) → `waiting` (for the lock; `holder` says why) → `warmup` → `running` → `cooldown` (stop pressure) → optional `recovering` → `done` | `failed` | `stopped`.
- `phase` during `warmup` is one of:
  - `setup`: continuous victims start;
  - `baseline`: C0 is measured;
  - `load`: generators start, then the warm-up wait.
- A run whose runner unit vanished without writing a final state is reported as `failed`.

**Series fields, as built:**
- `load`: the generators' requests in that second.
  - These are completed, tapped `Ctx.req` calls from the generators, not all platform traffic. Every generator has separate ownership clients and those clients retain the request tap. Raw file/edge helpers are accounted by their generator evidence, not this request-rate series. `load.request_scope` states this boundary and `load.measured_requests` retains the running-window count. Requested traffic with no independently captured request completions makes the run INVALID even if a generator self-reports successful rounds.
  - `by_op` keys are `create, start, stop, exec, get, list, expose, fork, process, files, delete, template, read, other`.
  - `p50_ms`/`p99_ms` are over the trailing 10 s of successful requests.
  - `shed_s` is keyed by status code; `err_s` counts code 0 and 5xx other than 503.
- `host`: per host, from the target's own hosts only (the lane has 2, the twin 1, Dev none). `cpu`, `mem_used`, `iowait` and `disk_busy` are fractions 0..1; `vms` is the running VM cgroups.
- `host_access`: `false` when the target has no host SSH (Dev), so `host: {}` means "not measured", not "idle".
- `cp`:
  - `health_ms`: client `GET /health` round-trip, including network, API scheduling and a cached or live DB probe; not an independent event-loop delay measurement. Whole-run peak is `peaks.cp_health_ms`; comparison delta is `cp_health_ms_peak`. Old misnamed fields are not reconstructed or aliased into this metric.
  - `rss_mb`, `db_conns`, `cpu_pct`, `hb_age_s`: when the CP box is reachable (twin: local; lane: `cp_ssh`; Dev: `/health` only);
  - `req_s`: the requests *this run* sent that second, not CP-wide traffic.
- `victims`:
  - W5/W7: `{ok, gap_ms}`.
  - W6: `{ok, ttfb_p99_ms, gap_ms, ws_ok}`.
  - Episodic workflows: `{ok, running, rep, last}`.
  - Checks: `{ok, pass, fail}`, keyed by check id.
- `phase`: the run's state at that second.

**Intensity:** 0.1–1.0. At ≥ 0.75 a generator runs at the target's own level (Dev small, twin knee, lane large); 0.4–0.75 is one level below; below 0.4 is small. `mix` takes `rate_x` instead, capped per target: Dev 0.5, twin 4, lane 8.

**Where generators may run:**
- Faults C15–C20 and the dangerous C12/C13: twin or lane only.
- C16 and C18 (they need the target's own CP box): lane only.
- C12/C13 and the memory/disk `scenario:` generators also need `"dangerous": true` in the spec.
- `scenario:<id>`: twin or lane only.

**Checks under load:** any check outside the `load` and `continuity` categories whose cost the target allows (light and heavy on Dev; everything on the twin and the lane). Perf checks such as `exec.rtt` are allowed.

## Nightly battery (`deploy/loadlab_nightly.py`, 02:30 UTC)

- Every preset runs on **one target, the lane** (`--target`). The twin presets run there at the knee (intensity 0.6): the twin's rating queue nearly always holds a priority ≤ 0 release gate, and the engine never takes the twin while one waits, so on 2026-10-18 both twin presets ended `failed` after 30 min without starting.
- A night is compared with the previous night of the same preset **on the same target**, but a current FAIL is always nonpassing even if yesterday already failed. INVALID/missing/stopped runs are also nonpassing; they are experiment invalidity, not a fabricated product regression.
- `latest.json` includes each run's `verdict`/structured `verdict_reasons`, plus battery `verdict` and reason strings. Any run FAIL or proven leak makes the battery FAIL; otherwise any invalid/unfinished/empty battery or failed leak-guard observation makes it INVALID. `why` still describes workflow ✗ and failed execution in plain language; unhealthy hosts remain `SUSPECT`.
- `--rebuild <date> [--suspect "…"]` re-derives a night's report from its runs without alerting.
- **Leak guard:** after the battery (and at least 10 min after its last run ended), every org giga holds a key for on the target is listed; any box of a finished run (tagged with its id, named after it, in its `born.jsonl`, or forked from one of those) still up 10 min after the run ended is a regression, whatever that run's summary says. An `ll-` box of a run the API does not list counts once its id is 6 h old. `leaked > 0` in a summary is a regression for every run state, not only `done`.
- Durability presets run on the lane with `pt-base`: `durability-io-under-load` combines C11 at 0.6 with C3 at 0.4 for 900 s; `durability-mixed-under-load` combines mix 1× with C6 at 0.4 for 1200 s. Both continuously sample terminal/preview/log workflows while repeating `wf.files.stop_start`, `wf.files.fork_isolation` and `wf.files.snapshot_clone`; the mixed preset also includes W8. Every check must produce passing evidence and any state-loss evidence survives the run-level grade.
- `--correctness-battery --target lane` adds 900 s stable-feature correctness jobs beside the presets. Catalog checks are grouped by category in batches of at most four, under C8 reads plus C11 I/O (both intensity 0.3), using `pt-base` and no workflow baseline. Only light/heavy, nonserial correctness checks in the reviewed fixture-scoped tier are selected. Load/continuity, perf/destructive/serial checks, operator/host changes and account-level mutation checks without separate fixture proof are explicitly excluded; selected/excluded IDs and reasons are saved. This is bounded stable-feature coverage, not a claim that excluded features were tested.
- Before the first submission, a timestamped `nightly/*-manifest.json` records the **entire** planned campaign with each spec and requested check ID. Atomic, flushed updates record submission intent and each returned run ID before waiting. A crash during an ambiguous POST leaves `submitting`, not a fabricated receipt or a silently repeated mutation. `latest.json` links that manifest; submission failures invalidate the battery.
- Reports expose `coverage.requested`, `observed`, `passed_under_valid_load`, `failed` and `unproven` ID lists. A skip, missing result or pass observed without valid load evidence stays unproven; no synthetic 100% coverage is emitted. The default nightly preset selection is unchanged unless the flag is supplied.



## Verified foundation smoke (2026-10-19)

These runs used the isolated lane at `git:c48504921870`, `pt-base`, and the
continuation harness snapshot. They are bounded smoke evidence, not a claim that
every feature/load combination passes.

| Run | Concurrent load | Load window | Durability journeys passed | Tracked API completions | Result |
| --- | --- | --- | --- | --- | --- |
| `ll-20261019T010513-bd43` | C8 reads + C11 file I/O, small | 120 s | 18 | 2,618 | PASS |
| `ll-20261019T010514-d4f2` | C3 stops + C11 file I/O, small | 60 s | 9 | 793 | PASS |

The first run also kept W5 terminal, W6 preview/four WebSockets and W7 log stream
uninterrupted in all three repetitions, against three healthy C0 repetitions.
Both runs recorded zero generator errors, detected state losses, and leaked
sandboxes. C3 verified 256 MiB of dirty RAM per round across its four guests.
The no-load file lifecycle smoke also passed all three journeys.

The first mixed-load smoke failed correctly: generators shared clients' resource
lists, so stopping C8 deleted a C11 guest. Ownership is now per generator. A replay
exposed lost request taps on those new clients; the fix retains the taps and makes
absent request evidence INVALID. Keep those earlier artifacts as failed/unproven
instrument evidence, not passing platform benchmarks.

`giga-harness` passed 96 detector regressions; 24 controlled campaign-shell
executions proved failure/timeout/invalid verdicts survive successful cleanup.
The Load Lab page was browser-checked with explicit invalid/skipped/unknown-cleanup
fixtures. Those checks prove the harness/UI, separately from the live runs above.

The follow-up instrument passed 136 detector/security regressions, including real
HTTP read-only/source-authorization checks. Native smoke
`state-capacity-smoke-20261019-1792406032` on the same pinned product proved the
original 64 MiB RAM checksum and PID across local stop/start; five replacements
kept the pool at one guest; C3 completed four stops and four starts with 256 MiB
of verified dirty RAM. C6 ran two independent fixture orgs for 60.30 s at the
unchanged requested 25 arrivals/s/org: 2,996 operations, 2,460 successes, 536 real
429 refusals and no other errors; churn attempted 37 creates per org.
These are native scenario/calibration proofs, not a claim of victim continuity
during that C6 run.

A controlled six-second native clock command remained a latency failure, not
state loss; deliberate corruption of only the owned guest's RAM was detected as
`StateLoss`. The original oracle remained intact until deletion. All 69 owned
IDs returned API 404; physical reclamation was not asserted. The artifact is
`/var/lib/giga/state-capacity-smoke-20261019.json`; its source archive SHA256 is
`9f1c2d65cce7e6493481aeaec7b6f73804a402e3879b355f781ee4bde4f64bbc`.

The deep campaign uses existing systemd-backed execution, not a chat cron:
`giga-deep-campaign-20261019.service` drives the private loopback API
`giga-loadlab-continuation-20261019.service` on port 8091. Evidence lives under
`/var/lib/giga/loadlab-continuation-20261019/`, including `campaign.log`,
`nightly/*-manifest.json`, per-run evidence, and the eventual `nightly/latest.json`.
The plan has 187 selected correctness checks in 56 batches plus seven presets;
49 catalog checks are explicitly excluded. Its configured load windows total
15.58 h, excluding setup/cleanup/lock waits. Submission and running are not PASS;
consult the final verdict and `coverage.unproven`.

This isolated snapshot does not promote application branches or replace the
canonical harness/rating queue. Its transient systemd services survive laptop/chat
disconnects, not a bench-machine reboot. The saved manifest preserves submission
intent and receipts; do not blindly resubmit an ambiguous POST after interruption.

## Native nominal receipt batch (2026-10-19)

These are completed native experiments, not definition counts. Product remained
`git:c48504921870`, instrument
`c6ed07e035aac293d9eaedd825481fc105626eab42a07983203fc0b3368108df`.
The exact receipts and ownership proof are recorded in
`/var/lib/giga/scenario-recovery-20261019T160543Z/proof.json`.

| Condition | Stress | Separate recovery | Recorded failure |
|---|---|---|---|
| API reads | PASS | PASS | — |
| Create burst | PASS | PASS | — |
| Resume burst | PASS | PASS | — |
| File I/O | PASS | PASS | — |
| Tenant contention | PASS | PASS | — |
| CPU/I/O contention | FAIL | PASS | Owned file journey restart refused with HTTP503 capacity |
| Stop/snapshot churn | FAIL | PASS | Fork/clone capacity refusals; generator restart lifecycle also incomplete |
| Mixed arrivals/read/file | FAIL | PASS | Generator GET returned HTTP404; this observation alone does not establish data loss or its cause |

Every receipt recorded zero API-visible owned sandbox leftovers and no unverified
cleanup. Both original frozen campaign process IDs were unchanged. Recovery
success does not erase stress failures. These short-run receipts predate
host-identity collection and cannot acquire that provenance retroactively or
certify a new larger case bank.

## Shared baseline, additive features and correctness-first objective

`benchmark_catalog.json` is the strict, dependency-free declarative entry point.
The common baseline inherits existing offline suites and eval-honesty references;
feature entries add existing flow, suite, check and scenario references. Commands,
recorders and measured results are not copied into the catalog. Files and
snapshots are worked examples; selecting them does not duplicate the baseline.

```sh
python3 verify/giga/giga.py benchmark plan files snapshots
python3 verify/giga/deploy/loadlab_nightly.py \
  --benchmark-profile baseline --feature files --feature snapshots --dry-run
```

The bounded discovery domain defines **10,752 distinct executable payloads**.
These are configurations, not completed runs. The current native bank defines
**549 consumed-input oracle cases**: the original 528 boundary cases plus
**21 curated multi-step recipes**, not another Cartesian grid. Six publication
recipes cover pinned old descriptors, atomic visibility, rollback and deletion;
nine process pipelines cover partial failure, last-good artifact preservation,
new input consumption and complete recovery; six checkpoint histories cover
old/middle snapshot selection, divergent branches, rollback and resume.
Other feature entries expose their existing executable references; zero native
definitions never means that feature is certified.

All recipes reuse the existing byte/metadata oracle, owned lifecycle and cleanup
contracts. Related recipes run serially through the existing mutations,
execution and snapshot fixture workers: no extra scheduler, daemon or active
guest allowance. Catalog construction describes patterns/operations without
materializing payload bodies. A real local worker smoke executed all 21 recipes
and 216 checkpoints while independent API-read and fsync pressure continued.
That proves detector/workload execution, not live Platinum lifecycle behavior,
full-bank qualification or a performance win.

The 2026-10-21 oracle hardening requires native integer execution exits and
independent mode/optional-length validation on successful range responses.
Committed fork/clone responses need their snapshot identity; missing identity
quarantines further work while reconciliation still discovers owned cleanup.
Named clones now prove historical selection after a same-size parent overwrite,
then independently changing post-clone writes. Distinct deterministic bytes
separate those three generations. This changes the semantic identities of the
48 clone/clone-cycle definitions and the current bank SHA, not the 528-case
count. Historical receipts keep their original identities and instrument;
neither this cutover nor its loopback detector tests recertifies frozen C8.

The optimization cohort is separate from the larger discovery domain: all eight
canonical nominal loads, each with a fixed 1,800-second running window, the
complete bank, and twenty scheduled W1 journeys. Ordinary C0 and independent
recovery retain their original repetition counts. Native admission requires an
explicitly isolated, heavy-enabled, non-Production lane and its configured
resource allowance. The bank declares a shared cumulative budget of **83 creates**
and at most **six active owned sandboxes**, using five fixture groups for eight
oracle families. The six additional creates are the historical clones; file and
process recipes reuse existing guests. Planning never increases permissions or
target budgets.

Every required case must pass under every fixed load: **4,392 case/load
observations per arm**. Fail, skip, error, duplicate, missing, out-of-window,
unknown identity or unverified cleanup cannot earn a metric. Independent
generator progress must cover the measured window; C11 credits verified file
roundtrips, not generic operations or lifetime byte totals.
Aggregate valid-case coverage is unique by `(load_id, case_id, rep)` within
each arm. Distinct stored run IDs for one load retain separate raw observations
but cannot multiply cohort coverage. Duplicate or missing loads remain invalid
and unscored.

The lower-is-better descriptive objective is the maximum, across all eight
loads, of candidate W1 p95 divided by pinned-reference W1 p95. Each load needs
at least twenty homogeneous, oracle-verified, client end-to-end samples;
scheduled dispatch wait, retries and backoff remain in the journey latency.
No C0 renormalization, missing-load reweighting, pooled heterogeneous requests,
or statistically certified WIN is inferred from this scalar.

Cleanup qualification requires explicit list-shaped `left` and `unverified`
inventories for every recorded `cleanup`/`after_exit` sweep, plus final dynamic
ownership counts (native integer zero, never boolean `false` or float `0.0`),
failure/pending-operation lists and `quarantined: false`.
Absent or malformed authority never means an empty inventory. A later clean
sweep cannot erase earlier unqualified proof; both pinned arms need complete
cleanup authority. Even a faster candidate remains unscored when it is missing.
Positive measured final-bank sandbox or snapshot residue remains FAIL even when
the summary or other acquisition metadata is unavailable. Reusable per-case
family guests are not final residue; unmeasured cleanup remains unproven rather
than an invented failure.

For live work, the nightly runner first reads `/benchmark/runtime` and binds its
actual source/archive and configured CP/host identity. Reference cohorts omit
`--pin-id`; `giga.py benchmark pin` commits eight actual stored reference run IDs
and the observed candidate identity. Candidate nightly cohorts require that
existing `--pin-id`. The server binds one immutable attempt to each pinned load
before queueing: a failed attempt cannot be replaced by a later green retry.
`giga.py benchmark decide` reads eight stored candidate IDs and the independently
obtained manifest SHA256; it persists every decision, including FAIL/INVALID.
Client-supplied passing receipts are never accepted.

Authenticated `/benchmark/plan`, `/benchmark/variations`, `/benchmark/cases`,
`/benchmark/pins/{id}`, `/benchmark/decisions/{id}` and `/runs/{id}/cases`
expose definitions or actual stored evidence. Definition pages are capped at
100 rows. The read-only viewer refuses runtime probes and every POST; its
catalog only reads disk. Before this expansion, an API/CLI plan smoke observed
all then-current definitions, zero recorded new-bank cases, 528 unproven cases,
and a null objective. That historical observation is not a pass for the expanded
bank. Frozen C8 keeps its original bank, source identities and receipts.

### Native C7 diagnostic evidence (2026-10-19)

The first full-bank attempt under API-read pressure, `ll-20261019T213153-2ce8`,
recorded 102 executed cases: 32 local passes and 70 failures; 426 cases remained
raw per-run unproven. Final case-fixture cleanup proved zero owned sandboxes and
snapshots. This does not certify the full load window or any of the other loads.
The immutable producer was backend commit `682d8eb22`, source archive
`5c2bbc2ae33fbb9d8b757134a901c6cff8ba67b9ec9d0f4cbf2ce8c6450407fd`.

Inspection established two harness contract defects: empty exec streams may be
omitted by the guest agent, and streamed HTTP responses need not send
Content-Length. Their corrections retain mandatory exit-code, independent
byte/size/mode/range/EOF oracles and validate Content-Length when present.
Historical headers/statuses were not retained, so not every old failure can be
assigned a cause. A separate saved workflow observation explicitly recorded
HTTP429 `org_mutation`, 20/s sustained; this alone is not a product bug or proof
that every refused operation had that status. No retry, throttling or load/count
reduction was introduced. Failed C7 evidence remains retained; its own cohort
was interrupted to replace the faulty oracle protocol, not to claim a green retry.
New failure records retain bounded safe request status/code/framing comparisons,
not guest output or arbitrary response dumps.

The live baseline source reads persisted partial banks before terminal summary
creation. Known failures appear immediately; passing credit still requires all
eight qualified loads. This partial bank has `executed=102`, `passed=0`,
`failed=70` and `unproven=458`: its 32 local passes remain unproven across the
other required loads. Missing or malformed source data is unavailable, not zero.
Historical journey identity is reconstructed from the recorded producer
instrument; upgrading a viewer does not silently bind old samples to its code.

The benchmark catalog keeps current executable definitions separate from the
selected saved cohort. `case_set`, family definition counts and feature definition
counts describe the current reader. `coverage.definitions_scope` is `current` or
`historical` for available evidence; `coverage.current_defined_cases` always names
the reader's count. Historical `coverage.defined_cases` is the consistently saved
whole-selection count, not a claim that those definitions were recovered.
`coverage.membership` and `case_inventory.membership` report the saved case-set
identity, `required_cases`, `recovered_case_ids`, membership `availability`, and
`definitions_availability: "unavailable"`.

Historical membership must agree across the manifest source, each embedded and
persisted all-case spec, and available banks, including selection accounting.
Recorded IDs, including retired IDs and failures, remain visible even when absent
from today's bank. An explicitly linked, integrity-checked immutable pin can recover
the entire original `required_cases` membership; a bank hash or numeric count alone
cannot recover missing IDs or definitions. Sparse history exposes only recovered
IDs. Those case rows have null family/feature, inputs and oracle descriptions,
never today's parameters borrowed by ID. Saved statuses remain unqualified facts;
per-load `passed_cases` is null, cohort passing credit is zero, and current-family
and feature execution measurements are null rather than mixed with old results.
Historical blocker diagnostics remain unavailable under the current instrument.
Missing, malformed or conflicting authority makes measurements unavailable, not
a fabricated zero or a fallback to the current bank.

A standalone read-only viewer against the owned 74-file frozen-C8 subset
previously substituted the current 549-case bank and showed 213 observed/57 failed.
With saved authority it reports the original 528 selected cases, 242 recovered
and observed IDs, 59 failures, 469 unproven, zero qualified loads/case passes, and
a null optimization metric. The other 286 IDs and all historical definitions are
unavailable in that subset. Both catalog requests left all 74 source files
unchanged; this is a reader regression proof, not the full frozen-tree hash proof
or a new native qualification.

Status-only progress is provisional: local reported outcomes may be shown, but
unique cohort totals remain unavailable until their per-case IDs are persisted.
Missing or duplicate required-load intent makes the cohort unavailable while
retaining known failure diagnostics. Malformed evidence clears affected
measurement fields; it never becomes a healthy zero. A stored older eligible
score cannot clear a different, failed or unproven latest native cohort.

C7 declared eight load jobs but only six were admitted: the control API refused
the last two submissions with HTTP429. These are control-queue submission errors,
separate from the target's `org_mutation` quota. The benchmark runner now reads
the producer's `admission.minimum_interval_s` and spaces each one-time queue POST
accordingly. It does not replay an ambiguous submission. This setup admission
spacing changes neither the declared scenario pressure, case concurrency,
running duration nor measured journey timing.

The corrected producer (`f4f700765`, archive
`c0c95466ed16ad753e97ab614a804d031e50ae70dfce9e94a886860026b24644`)
actually admitted all eight declared jobs without submission errors; the
minimum observed admission gap was 10.104 seconds. Its wrong-context negative
control again recorded zero births and zero cleanup residue. Admission is not
execution, a full-bank pass, or an optimization verdict.

The first corrected API-read run (`ll-20261019T221722-45da`) persisted 12
executed cases: four local passes, six failures and two errors. All six failure
receipts explicitly recorded HTTP429 `rate_limited`. This proves refusal, not
file corruption or a new platform bug. Family quarantine still blocks cleanup
qualification despite zero reported remaining sandboxes and snapshots.
The observed cohort therefore has zero all-load passes, six failed cases and
522 unproven cases; it is not a 528-case pass. The default native panel source
now follows this corrected cohort; the earlier C7 diagnostic remains retained
through the separate campaign evidence source.

Catalog evidence also exposes the five case families, all eight load rows,
bounded actual failure examples and typed diagnostic metric rows. Every metric
states its unit, measured window, meaning and qualification. Request completion
rate is not correctness goodput; intermediate refused attempts are not the final
logical-call failure count; retry wait sums are not wall utilization. Only the
separately eligible pinned objective can be used as an optimization score.

### Traffic scope and cleanup blockers

New run evidence records `request_scopes` separately for actually wrapped
`load`, `case` and `victim` clients. `requests` remains the load-only population
used by existing load measurements; a zero there says nothing about case
refusals. Raw file/stream traffic, standalone checks, episodic workflows and
requests before wrapping are not covered. Missing historical scope maps are
unavailable, never reconstructed from bounded case diagnostics.

Each scope keeps logical completions, transport invocations, retry decisions
and measured completed-wait overlap separate. Context-support counts describe
run-wide wrapper registrations, not continuous window coverage. Mixed observer
support yields partial lower bounds; no attempt/request retry-rate fraction or
all-traffic correctness goodput is inferred.

`benchmark.case_blockers`, load rows and oracle-family rows expose unique-ID
error, skip, unexecuted and explicit cleanup-blocked sets. These sets overlap:
they must not be summed to reconstruct unproven cases. Unexecuted counts require
authoritative terminal ledgers for every source; partial ledgers leave them
unavailable. Malformed status/verification flags, duplicate or mismatched IDs
cannot publish authoritative zero blockers.

New cases bind an explicit `oracle_outcome` into their observation digest before
cleanup can invalidate the final result. Final `status` and `oracle_verified`
remain strict: a prior oracle pass plus failed cleanup is not correctness
credit. Identity contradictions remain failures. Older records without that
prior outcome remain unknown, even when their cleanup failure is explicit.

New incomplete sandbox inventories retain bounded `failure_evidence` describing
the rejected page contract, regional availability, duplicate/invalid IDs, total
mismatch or missing pagination progress. Only structural types and counts are
recorded, never raw rows or unrelated resource metadata. That evidence is bound
into the observation digest; the case remains an error with no passing credit.
Older HTTP200 inventory failures without these facts cannot be retroactively
assigned an exact pagination cause.

The real loopback transport smoke observed one terminal case HTTP429 separately
from zero load refusals, and a victim HTTP503 followed by HTTP200 as two attempts
but one logical success, including its measured retry wait. This proves the
recorder path, not a native product pass. Native read-only replay exposed at
least 91 error cases and 96 cleanup-blocked cases while retaining unknown
historical prior-oracle results and a blocked optimization score.


## Storage

Each run lives under `/var/lib/giga/loadlab/<id>/`:
- `spec.json`, `status.json` (with `org_keys`, `cleanup`, `after_exit`);
- `born.jsonl`: every box id the run was handed back (create, fork, clone, restore), with its org;
- `series.jsonl`: one line per second, the shape above;
- `events.jsonl`, `summary.json`;
- `giga.jsonl`: raw result rows, so `giga.py report` works on a run.

## Benchmaxxer panel

The shared terminal shell uses a pure-black canvas and neutral high-contrast
tables. Matte purple identifies navigation and actions; orange identifies
observed coverage, not qualified passes. Green, coral and amber distinguish
qualified passes, failures and unproven results. Restrained backgrounds separate
status labels and case identifiers without coloring entire rows. Plain 240px
navigation replaces ASCII tree decorations. Normal-width self-hosted Ioskeley
Mono (regular/semibold) keeps dense data readable, without gradients or color glow.
Font files are unmodified from the [v2.1.0 web release](https://github.com/ahatem/IoskeleyMono/releases/tag/v2.1.0),
distributed with their SIL OFL notice in `research_notes/autoeng-loop/assets/`.
No runtime font CDN is required.

Surfaces use square terminal-style corners; selected navigation has a quiet
background, not a colored edge rail. Refresh has a static beveled border and an
immediate pressed state without movement. There are no animated transitions,
smooth scrolling or scroll snapping, and evidence refresh does not jump the page.
Overview tables grow to fit complete rows and captions rather than subtracting
an arbitrary height. Table headers remain below the fixed topbar during both
page and inner-table scrolling. Numeric rails and card rows align across panes.
Failure-excerpt columns stay bounded by their card; family labels can wrap
without widening the page or discarding receipt data.
Coverage gauges use whole discrete blocks and one-decimal percentages, both
truncated rather than rounded up to complete; exact counts remain authoritative.
Missing counts remain unmeasured. Time-series charts use stepped traces,
square samples and monospace axes while preserving missing-data gaps.
Fixed-width gauge rails show missing counts as `n/a`, with full unavailable
labels in their titles; missing data is never rendered as measured zero.
The case atlas is one Tab stop, with arrow-key and Home/End navigation to every
case; selection and focus survive evidence repaint.

Default views prioritize controls, data and qualification. Method paragraphs,
raw case IDs and historical protocols sit behind closed disclosures; IDs remain
searchable and inspectable. The sidebar shows one source/mode row, with exact
cohort and definition context available on demand rather than a manifest dump.

- **Overview (`/#overview`):** exact cohort counts, eight load outcomes, bounded
  saved failure excerpts, individual case atlas and gated optimization readiness.
  Atlas cells link to source-aware case searches; excerpts are not a complete ledger.
- **Tests (`/#tests`):** opens **By feature**, with one expandable row per
  product area: what it checks, available load cases and feature checks, and the
  selected saved load result. Different catalogs are not added into a test total.
  Failed cases take precedence; passed means every required load, not merely an
  observed attempt. Feature checks without linked receipts say **No run results**,
  never borrow native passing credit, and are not claimed to have run.
  Expanding a feature exposes direct family/category links; ungrouped additions
  remain visible. Search includes underlying test IDs and behavior.
  **Individual load cases**, **Feature checks** and **Run commands** retain
  searchable, filterable, paginated technical inventories. Exact `test_query`
  links open matching load cases directly. Narrow screens retain descriptions,
  counts and result labels. `catalog.checks` is only the advanced-builder subset,
  not the full feature-check registry. Commands retain POSIX argument quoting.
  `case_inventory` uses the same exact-manifest sets as aggregate coverage:
  failures dominate, missing historical outcomes remain unknown, and a local
  pass cannot qualify a case across all required loads. Missing ledgers do not
  establish that a case was unexecuted.
  When the current bank differs from saved authority, historical selection
  counts and recovered IDs are shown separately from current definitions.
  Sparse history exposes only recovered IDs and recorded outcomes: no invented
  placeholders, family links or oracle descriptions. The table omits the
  uniformly unavailable input column; evidence details retain the qualification
  limit. Current-definition browsing retains its ordinary family/input controls.
- **End-to-end (`/#e2e`):** `journey_inventory` comes from the credential-free
  `bun --no-env-file tests/test.ts inventory` export, cached by source/tool identity.
  It includes canonical surfaces, suites, fixture gaps and actual recorder steps.
  Definitions are not live certification. `workflow_inventory` separately exposes
  W1–W16 definitions and recorded per-load repetitions; repetitions do not certify
  an entire product journey. Export failure is unavailable, never an empty pass.
- **Loads (`/loadlab`):** eight required conditions keep attempt state, local
  outcomes, qualification and exact run links separate. Configuration-library
  counts are definitions, not executed workload totals. Source-aware selections
  open saved run evidence below the sticky header; refresh does not move the reader.
  Construction and stop controls remain unavailable on read-only datasets.
  An explicit saved-run anchor is revealed once after its measurements load.
  Background or manual evidence refresh preserves the viewport and anchor.
  Selected-run narration and metadata are in **Run details / scope**. Failed
  state stays visible; **Diagnostics** exposes complete recorded strings and
  structured probe evidence in full on demand, rather than as a default text wall.
- **Metrics (`/#eval`):** opens directly on recorded-run axis plots, not progress
  bars or synthetic history reconstructed from whole-window summaries. Select
  one of the source's recorded loads to inspect request rate, per-operation
  response latency, refusals/errors and control-plane delay; RSS and database
  connections appear only when finite samples were recorded.
  Source, selected load, sample count, UTC date and saved verdict remain visible.
  Exact run/source IDs and UTC trace/run/running-measurement endpoints are in
  **Run evidence** and its source-aware receipt. Those windows never substitute
  for the ledger's independent summary windows.
  Metrics and Load Lab share `panel_charts.py`: square frames/samples, stepped
  traces, UTC axes and raw-sample hover. Compact log/mean/max indicators stay
  visible; full captions, denominators, log floors and display-bucket semantics
  are inside keyboard/touch-accessible **[?]** methods. Legends and raw-sample
  hover retain recorded numeric values without rounding or `k` abbreviation;
  only axis labels use compact rounding. Method expansion and summary focus
  survive redraw/resize. Hover values appear
  only inside the data rectangle, never over axes, plot padding, legends or
  method controls. Missing samples break
  curves and measured zero stays zero. Only the primary chart labels shared
  event marks; all marker lines and full metadata remain available.
  Recorded-run GETs are source-aware and deduplicated; finished runs are cached.
  A late response cannot relabel or overwrite a newer selected run's curves.
  Timeline selection preserves the independent ledger's page and filters.
  Below the graphs, the qualified worst-load candidate/reference objective
  remains blocked without 100% required correctness. Diagnostic metric rows
  retain unit, direction, exact window, meaning, qualification and saved receipt.
  HTTP completion is not verified goodput. Historical evaluator replay and paired
  ratings remain separate, not native qualification or proof of live A/A
  calibration, statistical power or an optimization win.

Search/filter/page state survives catalog refresh, including focused input and
caret. Ctrl/Meta-K opens navigation. `/` closes the mobile drawer before focusing
the current inventory search, or refocuses the query in an open palette without
clearing it. Escape dismisses navigation. Palette dismissal takes precedence over the
Operations menu and returns focus to a visible opener. Narrow-screen navigation
is an immediate, focus-contained drawer; closed Operations links are excluded
from its tab cycle.
Observer updates do not migrate, overwrite or re-certify frozen receipts.
The fingerprint algorithm and receipt-qualification gates are unchanged. Adding
observer modules changes the current instrument hash; it does not validate older
receipts under that new identity.

- **Operations:** existing health, findings, changes, test-machine views and
  operational detail deep links remain accessible outside the primary evidence story.
  Its menu opens only on request, not on route changes; Escape dismisses it and
  returns keyboard focus to the menu summary.
  Health indicators require valid observation time, non-empty counts and the
  source's own freshness bound: 180 minutes for the hourly start snapshot,
  45 minutes for quick production smoke and 150 minutes for journey smoke.
  Both required smoke sources must be fresh and complete; skipped probes are
  not passes. Empty samples, missing/invalid timestamps, future clocks and
  unsupported counters never become healthy zeros. Stale snapshot values remain
  available as historical observations, not current fleet-health claims.
- **Campaign coverage:** `catalog.campaign` reads the latest recorded manifest and
  its exact run receipts, not a truncated history page. It separates planned/accepted
  runs, distinct selected/excluded checks, and proven/failed/unproven check IDs.
  Repeated attempts do not inflate inventory; any failed attempt dominates a valid
  pass elsewhere. Queued, skipped and invalid-load observations cannot prove coverage.
  Missing/malformed latest manifests are unavailable, never silently replaced by old results.
- **Measured receipts:** `catalog.measurements` selects the latest completed versioned
  receipts from the latest 50 run directories, not only passing runs. Each receipt
  retains its verdict, target, timestamp, instrument identity and explicit sampling
  windows. The overview and detailed run page share one evidence renderer.
  Legacy/unavailable measurements never become healthy zeros.
  File-journey pass/fail/skip/error observations are shown separately from successful
  checkpoint counters: a refused fork/clone can fail a journey without a byte mismatch.
- **Production smoke:** the small production probe subset retains its own label.
  Its pass ratio is not the total test catalog or campaign coverage.

- **Evidence sources:** `GET /loadlab/api/sources` advertises configured datasets without
  exposing engine URLs or credentials. Requests use `/loadlab/api/source/<id>/<path>`.
  `canonical` retains its original history and controls. Setting `LOADLAB_CAMPAIGN_URL`
  adds a separate `campaign` view, default when no native baseline is configured; its dedicated
  `LOADLAB_CAMPAIGN_TOKEN_FILE` defaults to `/root/.loadlab-campaign-token`.
  Campaign writes are refused by both the panel proxy and the independent read-only API.
  `LOADLAB_BASELINE_URL` adds the read-only `baseline` source and selects it by default;
  `LOADLAB_BASELINE_TOKEN_FILE` defaults to `/root/.loadlab-baseline-token`.
  Supply `.loadlab-baseline-token` in the private deployment scratch directory.
  Baseline mutations and live runtime probes are refused by both proxy and viewer.
  The source selector reloads the page and preserves source-specific run selections.
  Existing historical receipts are never rewritten or erased during a panel update.
  Newly produced independent native receipts may be published unchanged alongside
  them; the original campaign manifest still defines its exact coverage scope.
- **Board-only deployment:** `PANEL_SCRATCH=<private-dir> LOADLAB_CAMPAIGN_URL=<viewer-v1-url>
  sh research_notes/autoeng-loop/deploy-panel.sh board` stages a separate board release
  before stopping the prior board; the loop's code and working directory are untouched.
  Supply `.loadlab-campaign-token` inside the private scratch directory. Keep the viewer
  network-restricted to the panel proxy; a hostname/IP change requires updating that allowlist.

- **Builder:**
  - a target picker;
  - generators as add-able cards, each with an intensity slider, so several make a mix;
  - workflow and check multi-selects with the catalog descriptions;
  - duration and reps;
  - Start, which is disabled while the target lock is busy and shows the holder.
- **Live view:**
  - stacked time-series graphs, refreshed every 2 s:
    1. load: ops/s by op, sheds and errors;
    2. latency: p50/p99 per op;
    3. host: CPU, memory, iowait, disk and network per host;
    4. CP: `/health` round-trip and DB connections;
  - a workflow/check board, one row each, with a live status dot and a timeline strip of passes/fails and gaps;
  - an event log;
  - a Stop button.
- **Runs:** a history table with grades, and Compare for any two runs.
- **Presets:** one-click specs, e.g.:
  - "prod mix 2× + terminal/preview/log victims";
  - "resume storm vs everything";
  - "CP deploy under load";
  - "noisy neighbour vs interactive";
  - "the release continuity subset".
