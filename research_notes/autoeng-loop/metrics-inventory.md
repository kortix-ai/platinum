# Metrics inventory: what Platinum emits, measured on prod (read-only, 2026-10-15)

**Sources.** Data is read-only, through ~19:30 UTC 2026-10-15:
- 72 h of host-agent journals from the 5 EU hosts (545k events);
- 72 h of `host_commands` and `host_events`, plus a live snapshot of `hosts` and `sandboxes`;
- 48 h of the control plane's `[req]` request log (5.27M requests).

Raw files are in the session scratchpad (`metrics/`). The theory lives in `metrics-design.md`; this file is the data.

**Day boundaries.** 10-12 and 10-15 are partial days. "CV" is the coefficient of variation of the daily p50 or p90 across the 72 h, i.e. day-to-day noise.

## 1. User-facing latency

| metric | source | volume/day | p50 | p90 | p99 | daily CV p50 / p90 | twin? |
|---|---|---|---|---|---|---|---|
| **Resume, local memory snapshot** (host) | `[resume-timing]` `operation=stop_snapshot_resume`, `total_ms` | 16.5k | **537 ms** | 3.5 s | 11.7 s | 4.5 % / 23.5 % | yes (exam-v2 `resume`) |
| **Snapshot fetch before resume** (host) | `[resume-timing]` `operation=stop_snapshot_fetch` | **10.2k** (62 % of resumes) | **7.1 s** | 15.4 s | 47 s | 9.9 % / 3.4 % | **no**: the twin's resume finds its snapshot locally |
| Start, CP command (created→finished) | `host_commands op=sandbox.start` | 12–22k | 4.0 s | 13.5 s | 33 s | 18 % / 5 % | partial |
| Cold boot, create (host, attempt 1) | `[perf] … waitGuestReady=… total=… (attempt 1/n)` | 5.8k | **1.79 s** | 3.85 s | 16.5 s | 4.3 % / 21 % | yes (solo/burst/churn) |
| Guest boot inside it | same line, `waitGuestReady` | 5.8k | 1.25 s | 1.82 s | 6.8 s | 5.2 % / 14 % | yes |
| Create, CP command (created→finished) | `host_commands op=sandbox.create` | 2.5–8.6k | 3.96 s | 20.1 s | 71 s* | 19 % / 38 % | partial (no pickup wait) |
| **Create pickup wait** (queued → host picks it up) | `host_commands picked_at-created_at` | same | 1.4 s | **12.5 s** | 26.6 s | — | **no** (one host, always polling) |
| Create, API client view | `[req] POST /v1/sandboxes` | 2.6k (API) | 3.6 s | 16.6 s | 32 s | — | no |
| Stop, CP command | `host_commands op=sandbox.stop` | 14–28k | 4.1 s | 12.3 s | 23 s | 7 % / 15 % | partial (churn bg) |
| Stop save (pause + memory snapshot) | `paused+saved in N ms` | 21k | 3.0 s | 7.0 s | 16.8 s | 7.8 % / 15 % | partial (twin guests are idle; prod saves ~3 GB) |
| Stop snapshot upload to S3 | `snap → S3 elapsed=` | 15.6k | 99 s | 286 s | 467 s | 11 % | yes |
| Archive (command) | `op=sandbox.archive` | 4.8k (16k on 10-13) | 202 s | 500 s | 781 s | — | no (no archive scenario) |
| Unarchive | `op=sandbox.unarchive` | 0–1k | 40 s | 90 s | 280 s | — | no |
| Exec (API, includes the user's command run time) | `[req] POST …/exec` | 177k | 39 ms | 0.8 s | 36 s | — | partial |
| GET sandbox (API) | `[req] GET /v1/sandboxes/:id` | 1.04M | 32 ms | 58 ms | 1.2 s | — | yes (CP) |
| Expose (API) | `[req] POST …/expose` | 472k | 105 ms | 139 ms | 396 ms | — | yes |
| Admin capacity.json | `[req]` | 155 | 10.8 s | 22.7 s | 30 s | — | no |
| tcp-bindings poll (edge) | `[req] POST /internal/hosts/self/tcp-bindings` | 66k | 0.75 s | 7.4 s | 14.5 s | — | no (fix: #1592) |

\* 10-15 includes the wrong-kernel host incident (12:50–16:01).

**Where users' waiting time goes.** Host side, 72 h, sum of durations:

| | sum (72 h) | share |
|---|---|---|
| **snapshot fetch before resume** | 273k s | **70 %** |
| resume itself | 73k s | 19 % |
| cold boot (create) | 46k s | 12 % |

CP side, per day (count × mean):

| | wait per day |
|---|---|
| start | ~85k s |
| stop | ~78k s |
| create | ~25–33k s, of which pickup p90 is 12.5 s |
| exec platform overhead | ~7k s (p50-based) |

**Resume, not create, is where prod users wait.** And resume time is dominated by the snapshot fetch.

## 2. Why 62 % of resumes fetch (the largest single finding)

**Where the start happens.**
- In 6 h of starts, **3,284 of 3,320 (99 %) ran on the same host** where the sandbox last stopped. The median time stopped was 3.0 h.
- **Cause:** not cross-host placement.

**What the agent reports.**
- The host logs `stop snapshot source=fetch reason=local-missing-or-invalid local(token="" generation="")` on **~94 %** of starts on .121 and .125 in 24 h. Only ~6 % report `source=local reason=same-capture`.
- In other words, the host wrote the snapshot, uploaded it, and then no longer has it. The resume re-assembles it through CAS.

**What the fetch costs.**
- Tiers: 7.3k L1 clones, plus L2 and S3 hits.
- Bytes: **44 TB from S3 and 10.7 TB from L2 in 72 h, ~15 TB a day**. L2 serves only 20 % of fetched bytes.
- Phases:

| phase | p50 | p90 |
|---|---|---|
| memory materialize | 4.7 s | 10.5 s |
| rootfs materialize | 2.3 s | 8.7 s |
| page-cache warm | 2.2 s | 2.9 s |

**Hypothesis to verify.** Local stop-snapshots are deleted after upload or reclaimed under disk pressure (cas-gc of stopped-sandbox snapshots, plus the ≥85 % archive valve). Prod disks sat at 79–92 % until 10-15 16:16.
- **The lever:** keep the memory snapshot locally for the first N hours after a stop. A resume would then fall from p50 7.6 s (fetch + resume) to 0.54 s, at the cost of ~3 GB per stopped box per host. This is a disk ↔ resume-latency trade-off, and it should be a hill-climb axis.

**Sensitivity check.** Compare the 6 h before and after the archive cap was raised (10-15 16:16):

| | resumes that fetched | fetch p50 | fetch p90 |
|---|---|---|---|
| before | 64 % | 6.5 s | 16.0 s |
| after | 73 % | 3.5 s | 11.2 s |

Confounded by time of day. More archiving means more fetches, but less concurrent I/O makes each fetch faster.

## 3. Reliability

| metric | source | 72 h value | daily trend | twin? |
|---|---|---|---|---|
| Start failure (host command) | `host_commands op=sandbox.start status=failed` | 2,705 / 52.3k | 8.2 % (10-13) → 4.5 % → **1.4 %** (10-15) | partial |
| ↳ "guest IP already reserved" | error class | 2,381 + 291 | 10-13 storm (fix: #1594) | no |
| Resume failures (host) | `[resume-timing] outcome=failure` | 2,399 of 52k (4.6 %) | — | partial |
| **`/start` answered 503** (API) | `[req] POST …/start 503` | **13,268 / 48.2k (27.5 %)** in 48 h | 6.3–7.0k a day | no |
| ↳ 503 retry storms | same | **672 sandboxes, 2,965 503s in 6 h**; the worst one got 165 (every ~2 min) | — | no |
| Create failure | `op=sandbox.create status=failed` | 162 / 17.6k (0.9 %); 124 on 10-15 (the kernel incident) | 0 → 38 → 124 | yes (verified gate) |
| Boot retries (>1 attempt) | `[perf] (attempt k/n)` | 69 / 17.4k (0.40 %) | — | yes |
| Template materialize failure | `op=template.materialize` | 416, all from the lost S3 chunk (repaired 10-15) | — | no |
| Backup failure | `op=sandbox.backup` | 70 / 15.9k (0.44 %) | — | no |
| Exec 5xx (API) | `[req] …/exec 5xx` | 811 / 354k (0.23 %) | — | partial |
| GET sandbox 5xx (API) | `[req]` | 1,798 / 2.07M (0.09 %) | — | yes |
| Disk-pressure cordons | `host_events disk_pressure_cordon` | 17 / 14 / 8 a day | falling | no |
| Forced archives | `host_events disk_pressure_archive` | 526 / 923 / 80 a day | **−91 %** after 10-15 16:16 | no |

**What the 503s mean.** The API answers 503 for capacity, host saturation, enqueue failure, spawn busy and body budget. The `[req]` log does not record the `code`, so the 27.5 % cannot be split by reason. **Gap:** log the error code in `[req]`.

## 4. Capacity, cost, host pressure (snapshot 19:30 UTC)

| host | vCPU alloc / total | RAM alloc / total GB | cpu used | mem used | **io PSI** | load1 | disk | running | stopped |
|---|---|---|---|---|---|---|---|---|---|
| .121 | 156 / 240 | 314 / 377 | 51 % | 41 % | 1.5 | 59 | 69.8 % | 33 | 1,901 |
| .122 | 135 / 240 | 268 / 377 | 25 % | 39 % | 25.8 | 17 | 70.0 % | 34 | 1,669 |
| .124 | 141 / 240 | 276 / 377 | 43 % | 41 % | **80.4** | 66 | 60.4 % | 41 | 1,550 |
| .125 | 198 / 240 | **393 / 377** (ratio 1.3) | 48 % | 41 % | 29.2 | 99 | 59.0 % | 43 | 1,748 |
| .126 | 163 / 240 | 335 / 377 | 46 % | 44 % | 40.6 | 70 | 76.9 % | 42 | 1,631 |
| 45.81.254.124 | 0 / 80 | 0 / 186 | 1 % | 6 % | 0 | 0.2 | 20.9 % | 0 | 0 |

**Density, cost and pressure.**
- **Density:** ~40 running and ~1,700 stopped sandboxes per host. Running RAM is ~250–330 GB per host. Stopped boxes cost disk, not RAM.
- **Cost:** `hosts.price_per_hour_cents` is set only on .121 (83 ¢/h). A $/sandbox-hour metric needs prices on every host.
  - With 5 hosts at ~83 ¢/h and ~200 running sandboxes, that's ≈ **2 ¢ per running-sandbox-hour**, excluding S3. S3 egress of ~15 TB/day of fetches (§2) is probably the larger variable cost.
- **Pressure:** I/O PSI ("some avg10") ranges 1.5–80 % across hosts at the same moment. It is the host-health signal most likely to explain tail latency.
  - #1575's per-boot pressure line is **not deployed**: 0 `boot-pressure` lines in 72 h.

## 5. Control plane

| metric | source | value | trend / evidence |
|---|---|---|---|
| **Create pickup wait p90** | `host_commands picked_at` | **1.6 s → 12.5 s** | jumped between 10-13 18:00 and 10-14 00:00 and stayed; the missed command wake (creates bin-pack onto a busy host that isn't long-polling). Fix: #1542 (MAX_POLL_WAIT 25→8 s) |
| Archive pickup p90 | same, `op=sandbox.archive` | 165–374 s | queued behind backups in host slots |
| DB statement timeouts | CP journal "statement timeout" | 1,685 / 48 h | the pool-starvation signature (§ /admin, #1592) |
| DB connect timeouts | CP journal "connect_timeout" | 669 / 48 h | — |
| Server time by route | `[req]`, sum of ms | exec 580k s, **tcp-bindings 321k s**, GET sandbox 194k s, expose 157k s / 48 h | tcp-bindings returns nothing (0 direct-TCP sandboxes) |

## 6. Twin coverage: what the exam can and cannot see

| prod wait share | mechanism | in exam-v3? |
|---|---|---|
| ~70 % of host wait | resume **with fetch** (local snapshot missing) | **no**: the `resume` scenario resumes locally, measuring the 537 ms path, not the 7.6 s one |
| ~19 % | resume from a local snapshot | yes |
| ~12 % | cold-boot create | yes |
| large share of create p90 | CP pickup wait | no (one host, always polling) |
| 27 % of `/start` calls | 503 retry storms | no |

**Consequence.** The exam's 0.45 resume weight currently scores the minority path. Add a **`resume_fetch`** scenario, e.g. drop the local stop-snap before start, as the hotgate "arm" step already does, and weight resume by real prod path shares: fetch 0.62, local 0.38.

## 7. Metric tree (proposal)

```
NORTH STAR: time a user waits for a usable sandbox, per request, at fixed reliability and cost
│
├─ OEC components (prod; per day; weights = volume × mean wait)
│   ├─ W_resume  = start→ready (fetch + resume)     16.5k/day  p50 ~0.5 s local / 7.6 s with fetch   prod-only for the fetch path
│   ├─ W_create  = API create→ready (incl. pickup)  2.6-8.6k/day  p50 3.6 s p90 16.6 s              partial (twin has no pickup)
│   └─ W_exec    = platform overhead per exec        177k/day  p50 39 ms                              partial
│
├─ HILL-CLIMB TARGETS (twin-measurable, low noise)
│   ├─ resume_local_ms     p50 537   daily CV 4.5 %   twin: yes
│   ├─ resume_fetch_ms     p50 7.1 s daily CV 9.9 %   twin: ADD scenario (drop local snap)
│   ├─ create_boot_ms      p50 1.79 s daily CV 4.3 %  twin: yes (solo/churn)
│   ├─ guest_boot_ms       p50 1.25 s daily CV 5.2 %  twin: yes
│   └─ stop_save_ms        p50 3.0 s  daily CV 7.8 %  twin: partial (dirty-RAM guests)
│
├─ PROD-ONLY TARGETS (canary/switchback, not the twin)
│   ├─ local_snapshot_hit_rate   ~6 % today        ← biggest lever on W_resume
│   ├─ create_pickup_p90         12.5 s            ← #1542
│   └─ start_503_rate            27.5 %            ← needs the error code logged
│
├─ GUARDRAILS (never trade against speed)
│   ├─ start failure rate        1.4 % (10-15)   max 2 %
│   ├─ create failure rate       ≤0.5 % outside incidents
│   ├─ boot retry rate           0.40 %
│   ├─ resume correctness        RAM intact (exam gate)
│   ├─ host disk                 <85 % (cordon at 90)
│   ├─ host io PSI p90           TBD (no history kept today)
│   ├─ DB statement timeouts     <100/day (today ~840/day)
│   └─ S3 egress TB/day          ~15 (cost guardrail)
│
└─ DIAGNOSTICS (explain movement, never optimized)
    resume phases (memory/rootfs materialize, page-cache warm, guest_ready, network_setup),
    create phases (materialize, clone journal/resize/reflink, startVM, waitGuestReady),
    L2 hit share (20 % of fetched bytes), stopped boxes per host, running per host, overcommit.
```

**Noise to plan with.**
- Host-side p50s move 4–10 % day to day; p90s move 3–24 %.
- Use p50 on the twin (exam-v3 HL), and p90 with CUSUM in prod.
- A prod p90 change under ~25 % day over day is not distinguishable from noise without a control group (switchback or canary).
