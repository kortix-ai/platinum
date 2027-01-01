# Continuity: which user workflows stay uninterrupted under load

[LOAD.md](LOAD.md) measures the platform under load: throughput, sheds, cost. This file
asks the question a user asks: **while other tenants hammer the platform, does *my*
workflow keep working, and how much slower does it get?**

The answer is a matrix. Each row is a real workflow, run as a *victim* in its own org.
Each column is a *load condition* from LOAD.md, run as an *aggressor* in other orgs,
alongside the victim. Each cell is graded:

| grade | meaning |
|---|---|
| ✓ **uninterrupted** | every step correct; no step error; no gap above the workflow's gap budget; every step's latency ≤ its budget × the no-load baseline |
| ~ **degraded** | every step correct and nothing interrupted, but at least one step took longer than its latency budget |
| ✗ **interrupted** | any of: a step failed or returned a wrong result; a continuous workflow had a gap over its gap budget; state was lost (RAM, process, files, clock); the workflow could not start (shed past the client's retry budget) |
| ? **unproven** | missing/invalid baseline, samples, timings, repetitions or achieved load evidence; not a pass |
| — | not applicable (e.g. a fault that cannot reach the victim's host) |

A cell needs at least 3 repetitions, and every requested repetition:
- ✗ if any repetition is interrupted, even without a baseline or with other missing evidence;
- ? if any repetition was skipped/unproven, fewer than `max(3, requested)` were recorded,
  or the aggressor did not establish the requested load;
- ~ if any repetition is degraded;
- ✓ only if every repetition is correct, measured and within budget.

C0 must itself have complete, correct sampling and at least `max(3, requested)` healthy
repetitions. A wrong answer or over-budget gap in C0 invalidates that baseline; it is
never admitted merely because its wrapper says `status=pass`. Baselines record `_reps`;
old caches without that provenance cannot prove a pass. A missing baseline does not hide
a proven interruption. Missing timing keys (including renamed steps) are unproven, not
zero-cost operations. The evidence (step timings, gaps, error bodies) is kept per cell.

## Victim workflows

Each workflow is a sequence of real steps, each verified. **Continuous** workflows run
the whole time the aggressor runs, at the cadence listed below. Their gap budget includes
both window edges: a sampler that falls silent before the end cannot pass on earlier data.

| id | workflow | steps (each verified) | kind | gap budget | latency budget |
|---|---|---|---|---|---|
| **W1** | agent quick session | create → exec → write file → run → serve on a port → expose → fetch through the edge → stop → start → fetch again | episodic | — | 1.5× per step |
| **W2** | coding session | create 2c/2 GB → pip install → start dev server → expose → stop → start → server still serving, same PID | episodic | — | 1.5× |
| **W3** | CI job | create → apt install git → clone → install deps → run 300 tests → pack artifact → download | episodic | — | 1.5× |
| **W4** | data job | upload 200 MB in parts → sha + gzip in guest → download → sha matches | episodic | — | 1.5× (MB/s ≥ 0.66× baseline) |
| **W5** | interactive terminal | PTY: type a line every 200 ms, the echo must come back; run `top` streaming | **continuous** | 1 s | echo p99 ≤ 2× |
| **W6** | live preview app | a guest web app answers 20 req/s through the edge; 4 WebSockets echo every 500 ms | **continuous** | 2 s (HTTP), 1 s (WS) | TTFB p99 ≤ 2× |
| **W7** | log stream | a process prints a numbered line every 50 ms; the client follows the stream and checks no number is missing or out of order | **continuous** | 1 s | — |
| **W8** | long-lived agent | a process holds 1 GB of state in RAM and ticks a counter. The box is stopped and resumed 3 times while the aggressor runs; the counter and the RAM sha survive every resume | episodic | — | resume ≤ 2× |
| **W9** | fork fan-out | parent with a 1 GB working set forks 5 children; each sees the parent's files and runs a job | episodic | — | 2× |
| **W10** | snapshot to template | snapshot a configured box → template → create 3 from it → each has the config | episodic | — | 2× |
| **W11** | docker in sandbox | dockerd up → `docker run` a small image → container output correct | episodic | — | 2× |
| **W12** | autostop and wake | box idles until autostop → a preview request wakes it → the process survives | episodic | — | wake ≤ 2× |
| **W13** | shared volume | two boxes mount one volume; one writes and the other reads it after commit/pull | episodic | — | 2× |
| **W14** | secrets over TLS | exec `curl https://echo` through the egress proxy with a secret binding; the header is injected, and TLS verifies | episodic | — | 2× |
| **W15** | compat SDKs | the real E2B and Daytona SDKs: create → run code → files → kill | episodic | — | 2× |
| **W16** | idle box stays idle | a stopped box is untouched for the whole run; afterwards it resumes with its state | episodic | — | resume ≤ 2× |

## Aggressor conditions (columns)

The aggressors come from LOAD.md, run in ≥4 other orgs.
- **Placement:**
  - *Same host*: the victim is pinned to the aggressor's host. This is the twin, and the worst case.
  - *Fleet*: placement decides. This is the 2-host load lane, where placement *should* protect the victim.
- **Intensity:** each aggressor runs at the level where LOAD.md shows it reaching the host's knee: storms at their burst size, floods at their limit.

| col | aggressor | from |
|---|---|---|
| C0 | none (baseline) | — |
| C1 | create storm | L2 |
| C2 | resume storm (remote + local) | L5 |
| C3 | stop storm (snapshot uploads) | L6 |
| C4 | fork storm | L11 |
| C5 | cold template wave | L20 |
| C6 | tenant flood at org limits | L8 |
| C7 | stream / stdin firehose | L7 |
| C8 | API read saturation | L9 |
| C9 | template build storm | L10 |
| C10 | network saturation | L12 |
| C11 | file I/O saturation | L13 |
| C12 | memory pressure up to the guard | L14 |
| C13 | disk pressure up to the guard | L15 |
| C14 | CPU noisy neighbour | L4 |
| C15 | host-agent restart | L17a |
| C16 | CP blue-green deploy | L17b |
| C17 | S3 latency / errors | L17d |
| C18 | DB latency | L17e |
| C19 | host↔CP link drop for 30 s | L17f |
| C20 | host-agent upgrade roll | L22 |

## Expected matrix (the contract)

What we promise, to be proven cell by cell.

- **Every cell must be ✓ or ~, except:**
  - C12 and C13 on the *same host*, where a victim whose own create is refused fast with a code counts as ✓;
  - C15–C19, where the per-cell rule in LOAD.md L17 applies: in-flight steps either complete or fail with a retryable code, and the workflow completes on retry.
- **No cell may ever lose state.** A W8 or W16 cell that loses RAM, the process or files is a **SEVERITY-1 ✗** regardless of column.
  State-loss severity requires a completed proof, carried as `failure_category:
  state_loss` (or an explicit `metrics.state_loss` proof count), never inferred
  from diagnostic text. Wrong/missing RAM bytes and a confirmed absent or dead pre-stop
  process qualify. A clock sample qualifies only when finite and more than 2.5 s
  outside its full request interval, with no observer wall-clock step. Slow execs
  with an in-interval timestamp remain latency FAILs without state-loss severity.
  Failed/throttled HTTP probes, failed commands and malformed samples remain
  FAILs with incomplete state evidence; they never re-arm the original oracle.
  Linux process presence includes a live `/proc/<pid>/stat` state: a zombie or
  dead process cannot qualify just because `kill -0` succeeds. This presence
  probe does not attest PID generation/reuse or continuous process progress.
  W8 counter nonprogress is not loss proof; a valid observed rollback is.
- **Continuous workflows W5, W6 and W7 under C16 (CP deploy) must be ✓.** A deploy that drops users' terminals, previews or streams is a release blocker.

## How it runs

- **Code:**
  - `checks_continuity.py`: the victims, grading and the two checks.
  - `aggressors.py`: one adapter per column, C1–C20, built on the LOAD.md scenario helpers.
  - `loadkit.aggressor(col, ctx)`: runs an adapter's rounds in a background thread, in the target's *other* orgs (`meta.org_key_files`, else `meta.other_key_file`).
- **Checks:**
  - `continuity.matrix`: `GIGA_CONT_ROWS`, `GIGA_CONT_COLS` and `GIGA_CONT_REPS` pick the matrix. The default is the release subset: W1, W5, W6, W7, W8 × C1, C2, C3, C6, 3 reps.
  - `continuity.cell`: `GIGA_CONT_CELL=W5:C2`, for debugging one cell.
  - Both are opt-in (`GIGA_CONTINUITY=1`) and cost `heavy`.
  - Intensity is `small` on Dev (≤6 aggressor boxes), `knee` on the twin and `large` on the lane (`GIGA_CONT_INTENSITY` overrides it).
- **One column = one window:**
  1. The continuous victims (W5, W6, W7) start their boxes and samplers, and W16 parks its stopped boxes.
  2. The aggressor starts and warms up for 30 s (`GIGA_CONT_WARMUP_S`).
  3. Each repetition runs the episodic rows one after another (W1, W8, …) and lasts at least `GIGA_CONT_SLICE_S`: 30 s on Dev, 60 s elsewhere. That time slice is the continuous rows' repetition.
  4. The aggressor stops, W16 resumes its boxes, and everything is deleted.
  5. C0 (no aggressor) always runs first in the same run, and every budget compares against it.
- **Remote snapshot eviction:** an S3 upload-completion line is only the first prerequisite: the host posts snapshot refs to the CP afterward. Storm eviction also requires `snap_refs_uploaded_at >= stopped_at` for every uploaded sandbox in the eviction batch, checked in one CP read per poll. A missing row, stale or missing timestamp, unacknowledged refs or unavailable CP proof leaves the batch's local copies intact and invalidates remote staging; it cannot become a local substitute or manufacture a state-loss verdict.
- **Victims:**
  - Episodic rows run the existing giga check as the workflow (`core.run_check`); its step timings are the steps.
  - Row mapping:
    - W1 `flow.agent_quick_session`
    - W2 `flow.agent_coding_session`
    - W3 `flow.ci_job`
    - W4 `flow.data_job_200mb`
    - W9 `flow.fork_fanout_5`
    - W10 `snapshot.clone_from_snapshot`: a template from a snapshot is admin-only, so the user-facing snapshot→clone path stands in.
    - W11 `flow.docker_in_sandbox`
    - W12 `flow.long_lived_autostop_wake`
    - W13 `volume.deep.mounts_rw_ro_two_sandboxes`
    - W14 `secrets.binding_injects_on_egress`
    - W15 `compat.e2b_py_sdk` + `compat.daytona_py_sdk`
  - W8 is its own sequence: RAM sha, a live process and a ticking counter through 3 stop/resume cycles.
  - Continuous rows sample every 100–500 ms:
    - **W5:** PTY stdin → exact `E:<n>` echo over the process stream. Complete lines are consumed once; malformed, untyped, duplicate and reordered echoes fail. Echoes after a slice ends cannot fill that slice's silence.
    - **W6:** `GET /continuity/hello` through the edge from 4 workers (20 req/s), plus 4 `/continuity/ws` WebSockets answering every 500 ms. Each Preview instance gets a unique app marker, even within the same run. Every request has a fresh random client challenge; the exact response must be `giga-preview:<server app marker>:<challenge>`. HTTP sends only the challenge in `X-Giga-Preview-Challenge`; WebSocket data sends only a socket/sequence/challenge, never the expected app marker. Another app, a generic echo, an extra-body substring match or a stale reply fails. Ordinary network `/hello` and `/ws` contracts remain unchanged. Every socket needs observed answers; a missing socket is not inferred healthy from the other three. Handshake acceptance and text/binary data opcodes are checked. Control frames are not answers: a ping is answered, a pong ignored, and a server close is a drop the client reconnects from at once. Only the reconnect time counts against the 1 s budget; a wrong answer is always a failure and later success cannot erase it.
    - **W5 gap cause:** a gap over budget says which leg it was spent in: the stdin write (`POST …/stdin`, the typer waits for it) or the echo stream (SSE).
    - **W7:** numbered lines starting at zero over the process stream; malformed, missing, duplicated or reordered lines fail. SSE IDs are consecutive within a connection, and byte offsets remain contiguous across reconnects (each new connection restarts event IDs, not stdout offsets). Dropped bytes, offset jumps/replays and early process exit are interruption evidence for both W5 and W7, attributed to their observed slice.
- **Grading noise floor:** a measured step is degraded only if it is over budget × its C0 median **and** more than `SLACK_MS` (150 ms) over it. A 40 ms step going to 70 ms is noise. W12 compares the actual `idle_to_autostop` / `wake_on_edge_request` timing keys; one slow wake cannot be diluted by two fast repetitions. Checks with no named step timing use measured `_wall`, not an untimed pass.
- **Output:**
  - **Result row:** the check's row carries `metrics.continuity`: grades, reasons, C0 baselines, the aggressors' achieved intensity (rounds, ok/shed/errors), SEVERITY-1 items and a log. `metrics.continuity_text` is the rendered matrix.
  - **Evidence:** per-repetition evidence (steps, gaps, latency distributions) goes to `$GIGA_LOAD_DIR/<run>/continuity.jsonl`. A write failure leaves the matrix unproven (unless an interruption was already proved), with `evidence_error`; it cannot quietly discard its receipts and pass.
  - **Report and diff:** `giga.py report` renders every non-green reason, including `?`. The diff lists lost proof as `CONTINUITY WORSE`, alongside latency degradation and interruption, against the latest earlier matrix of the same check and intensity.
- **Schedule:**
  - **After every Dev deploy:** devwatch runs the reduced matrix W1, W5, W6, W7, W8 × C0, C1, C2, C6 in the same run (`--continuity`). A cell that turns ✗ raises a Better Stack alert like a regressed check.
  - **Twin:** `deploy/continuity-plan.sh` (unit `giga-continuity-plan`) runs one column per twin window (W1, W5, W6, W7, W8 × C1, C2, C3, C6, C14), following storm-plan's rules: release gates first, ≤30 min, no suite slot within 35 min.
  - **Lane:** the fleet matrix (C1, C2, C3, C6, C7, C8, C14) runs once `lifecycle.create_exec_delete` passes on the lane.
- **Release gate:** `rate.py` runs the release subset once per arm. Turning a ✓ or ~ cell into ✗, or any state loss on the candidate, fails the rating (`evalspec`: scenario `giga_continuity`). Unproven or missing cells, an unavailable runner and a missing matrix make the gate INVALID, never passing; a proven candidate interruption retains failure precedence. It is off until its twin wall time is measured: enable it with `GIGA_CONTINUITY_GATE=1` in `/etc/bench-suite.env`. The time budget is `GIGA_CONT_MIN` per arm, default 20.
- **Offline regressions:** `cd verify/giga && python3 -m unittest test_continuity test_preview_identity` exercises real sampler parsing/slicing and grading with deterministic frames and event times, plus independent loopback HTTP/WebSocket identity boundaries. `python3 -m unittest test_preview_identity.PreviewIdentity.test_real_guest_workers_under_local_pressure` runs all eight actual preview workers against the real guest handler while two local HTTP/hash pressure threads run. Neither command contacts a platform or proves live edge continuity.
- **Eviction regressions:** `python3 -m unittest test_generator_lifecycle.EvictionAcknowledgementTests` executes the freshness predicate against isolated persisted rows and actual temporary snapshot-file deletions. It covers mixed readiness, stale refs, missing rows/timestamps, unavailable CP access and fresh refs. This is offline staging-safety evidence, not S3 or physical-VM continuity certification.
- **Admission-clock isolation:** real-HTTP admission fixtures replace only `dynamic_cases.time`, not Python's shared `time` module. A child that closes stdout/stderr before exiting must not spend the client's virtual admission deadline in `subprocess.wait`; the HTTP operation count, pacing and runtime deadlines remain unchanged.

## Results

### Dev, 2026-10-16 21:15 UTC (run `20261016T211524-9997f0`, 12 min, small intensity, 3 reps, 36 sandboxes)

The reduced matrix. The aggressor is org B on Dev's 2 hosts.

**Caveat: C0 was not idle.** Devwatch's full Dev run (203 checks, 4 at a time, version 4cd2bf06a) ran from 21:10 for the whole matrix, so every column, C0 included, ran beside it. Inside devwatch (`--continuity`) the matrix runs after the checks, never beside them. Run a manual Dev matrix under `flock /run/giga-devwatch.lock`.

|    | C0 | C1 create storm | C2 resume storm | C6 tenant flood |
|---|---|---|---|---|
| W1 agent quick session | ✓ | ~ | ~ | ✓ |
| W5 interactive terminal | ✗ | ✓ | ✓ | ✓ |
| W6 live preview + WebSockets | ✓ | ✓ | ✓ | ✓ |
| W7 log stream | ✗ | ✓ | ✓ | ✓ |
| W8 long-lived agent (3 resumes) | ✓ | ~ | ~ | ✓ |

- **C0 baselines:**
  - **W1:** create→first exec 928 ms, stop 616 ms, start 810 ms, edge after resume 29 ms.
  - **W5:** echo p99 197 ms. **W6:** TTFB p99 39 ms, WebSocket RTT p99 15 ms.
  - **W8:** resume 1.3–3.0 s.
- **W5 and W7 × C0 are ✗ in one of 3 reps** (with devwatch's run going, see the caveat). In the same no-load slice (21:15:32–21:16:02), both process streams went silent for 1.6 s at once, against a 1 s budget. That slice began with W1 creating its box; the cause is unknown (giga-findings). The harness now records when each longest gap began (`max_gap_at`), so the next one can be lined up with what ran then.
- **C1 (6 creates per 10 s from another org) and C2 (4 boxes resuming at once) degrade W1 and W8:**
  - creates 1.9–7.8 s (C0: 0.93 s);
  - resumes 6.6–12.9 s (C0: 1.3–3.0 s);
  - stops up to 13 s.

  Nothing was interrupted and nothing lost state.
- **C6 isolates well:** org B ran 4,403 writes in 3 min, of which 808 were shed with 429, and every victim cell stayed ✓.
- **Aggressors as run:** C1 108/108 create cycles ok; C2 10 storms, 37 of 40 starts ok, 3 shed (503); C6 shed 808 of 4,403 at org B's limit.
