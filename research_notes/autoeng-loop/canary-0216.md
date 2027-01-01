# Canary 2026-10-16: 51.158.248.122 on host-agent a35360a0 (interim, +5 h)

**Build:** trains 1+2.
- **Trains:** #1595 warm-data-only, #1566/#1571/#1588/#1589 create path, #1594 fetched-snap IP claim, #1562 upload dedupe, #1563/#1565/#1593.
- **Rolled:** 02:53 UTC by `deploy-hosts.yml hosts=51.158.248.122`.
- **Controls:** .121, .124, .125, .126, still on their old builds.

**Release gate:** `release-prod-a35360a`, WIN +44.88% [27.18, 58.28] exam-v4.

**Verdict: SAFE so far.**
- **Correctness:** no correctness signal is worse than the controls.
- **Effect:** the dominant user-wait path, fetch-resume, is 62% faster on prod.
- **Not yet passing the +2% gate:** restore and create. Both are underpowered, not regressions; see "Gate power" below.

All reads are read-only. Journals were read with `nice -n 19`, the DB under `BEGIN READ ONLY`.

## 1. Correctness since 02:53 (canary vs controls)

`research_notes/autoeng-loop/canary_counts.sh` ran per host (`ssh host "bash -s <since>" < canary_counts.sh`); the counters are below.

| host | resumes | fetch ok/fail | resume-timing failures | creates | relaunch | failed-start | clock FAILED | tmp-migrate err | refresh_errs | panic / OOM / hung | agent restarts |
|---|---|---|---|---|---|---|---|---|---|---|---|
| **.122** | 874 | 718/0 | **1 (1.1/1k)** | 76 | 0 | 0 | 0 | 0 | **0** | 0/0/0 | 1 (the roll) |
| .121 | 1667 | 1168/0 | 0 (0/1k) | 0 | 0 | 0 | 0 | 0 | 11 | 0/0/0 | 0 |
| .124 | 798 | 672/0 | 5 (6.3/1k) | 73 | 0 | 0 | 0 | 0 | 5 | 0/0/0 | 0 |
| .125 | 715 | 715/0 | 11 (15.4/1k) | 86 | 0 | 0 | 0 | 0 | 1 | 0/0/0 | 0 |
| .126 | 777 | 667/0 | 10 (12.9/1k) | 61 | 0 | 0 | 0 | 0 | 1 | 0/0/0 | 0 |

The upload signals per upload are in the controls' range:
- `l2_producer_errors`: 2.7 on .122, 0.9–3.6 on the controls.
- S3 PUT attempt-1 failures: 0.25 on .122, 0.19–0.77 on the controls.

**Guest-IP refusals** (`is already reserved on this host`, the #1594 signature): 0 on every host since 02:53, and 0 on .121 back to 10-15 08:00. #1594's target event has no current baseline, so its effect can't be measured right now.

**Fleet-wide, not canary-specific:** cloud-hypervisor `The VM could not resume: … Failed to resume migratable components` appears in ~70% of `ch.log`s touched since 02:53, on every host:

| host | `ch.log` with the error / touched |
|---|---|
| .122 | 117/166 |
| .124 | 117/165 |
| .126 | 109/148 |
| .125 | 104/158 |

It's worth a look on its own; it's probably a second resume call on an already-running VM.

## 2. Effect so far: early DiD (`prod_effect.py --treated 51.158.248.122 --at "2026-10-16 02:55" --hours 5`)

Negative = faster. The 95% CI is a cluster bootstrap over host-days.

| metric | DiD | 95% CI | events/host |
|---|---|---|---|
| **fetch** (stop_snapshot_fetch total) | **−62.0%** | [−69.4, −58.8] | ~1.2–1.8k |
| **warm** (memory_pagecache_warm) | **−76.7%** | [−79.3, −76.3] | ~1.2–1.8k |
| rootfs (rootfs_materialize) | +8.0% | [−10.1, +15.6] | ~1.2–1.8k |
| restore (stop_snapshot_resume) | +0.6% | [−30.6, +6.0] | ~1.4–2.3k |
| create (first boot total) | −4.5% | [−14.9, +10.8] | 111–185 |

**Twin → prod calibration.**
- fetch: the twin's resume_remote said −60.3% (ratio 0.397) and prod says −62.0%.
- restore (local resume): the twin hinted at +33% (CI [−9, +95], the transient guest_ready slow mode). Prod shows +0.6%, so the slow mode does not reproduce on prod.

**Gate power.** The canary gate requires the 95% CI upper bound ≤ +2% on fetch, warm, restore and create.
- fetch and warm pass already.
- restore and create can't pass at +5 h with one treated host: the bootstrap has only a handful of host-day clusters.
- create has only ~150 events per host per 5 h, and the CI width is dominated by host-day clustering. 24 h may still not reach +2%.

**Options, for the parent:**
- (a) Gate restore/create on non-inferiority at a powered margin, e.g. +5%.
- (b) Canary a second host.
- (c) Extend the soak to 48 h.

## 3. Data integrity of #1595 (warms data extents only)

| host | resumes followed by an exec ≤120 s | first exec 5xx | any exec 5xx ≤10 min (/1k) |
|---|---|---|---|
| **.122** | 836 | **0** | 105 |
| .121 | 1697 | 0 | 37 |
| .124 | 755 | 0 | 62 |
| .125 | 714 | 0 | 53 |
| .126 | 699 | 0 | 104 |

- **No first exec after a resume failed on any host.** A guest that came back with corrupt or zero memory would fail exactly there.
- **The later 5xx are exec 504 timeouts** (60 s, user commands still running). Fleet-wide since 02:53 the exec codes are 200: 54,483, 409: 4,217, 504: 319, 503: 4. The canary's rate sits inside the control range (.126 is the same).
- **No kernel faults found:** 0 host-agent journal matches for oops/panic/segfault on any host, and guest serial consoles aren't persisted (only `ch.log`).

## 4. Resource cost on .122

**Disk read (sar -b, 512-byte blocks), before 00–02 h vs after 03–08 h:**

| host | read MB/s before → after |
|---|---|
| **.122** | 845 → 1,001 (×1.19) |
| .124 | ×1.05 |
| .125 | ×0.99 |
| .126 | ×1.05 |
| .121 | ×1.41 (its resume surge: 1,667 resumes, twice the others) |

- **Shape on .122:** reads climb steadily from 772 to 1,113 MB/s, not a one-time spike at the roll.
- **Template jobs after the upgrade:** 2 pregrows plus 17 pregrown clones, which is minor.
- **Net:** about +13% reads relative to the median control. It could be #1595 moving memory reads from the warm step into later demand faults. Watch it at 24 h. It's not a concern at today's levels.
- **I/O pressure `some avg300`:** .122 32.7% vs controls 13.7–60.3%. Memory and CPU pressure are ~0 everywhere.
- **Memory:** 143 GB used / 213 GB buff-cache of 377, in line with the controls.

## Outside this canary, for the parent

**.121 has taken 0 creates since 02:53.**
- Its RAM allocation is 125.4%, against an overcommit ceiling of 130%, and it did 1,667 resumes in 5 h, twice any other host.
- After #1596, resident resumes may use the overcommit headroom, so .121 filled with resumed boxes and has no room for an 8 GB create. Measured memory use is 43.8%.
- Creates still land on the other hosts (78–98% allocated).
- **Consequence:** create capacity now concentrates on fewer hosts as resumes fill the others.
