# Local-resume `guest_ready` tail — 2026-10-16

## 1. What `guest_ready` measures (gh/main, `pause.go` memory-snapshot path)

`timing.begin("guest_ready")` (pause.go:2244) is set right after `ch-remote resume` returns,
and the next phase, `post_ready`, begins only after ALL of this, in order:

1. `waitForGuestReady(sbx, 30s)` (vsockclient.go:195): dial the in-VM agent over vsock and
   `ping` it until it answers. Logs `[perf] <sbx> guestReadyPoll dials=… firstAnswer=… ready=…ms`.
2. `volEnsureMountedAfterRestore` (vol_attach.go:1572) — volumes only.
3. `thawGuestFS` (stop_quiesce.go:101), only when the stop froze the fs (`meta.FsFrozen`).
4. `volAfterRestore` (vol_attach.go:1591).
5. **`guestSyncClock(sbx)` — synchronous** (snapshot.go: `syncGuestClock(sbx, 0)`): a second
   vsock dial, then `exec sh -lc <clockSyncScript>` — a LOGIN shell (profile scripts run;
   kortix-twin prints /opt/conda/bin/xz), `date -s @N` with whole seconds, and a read-back.
   Read timeout 3 s.

Then the keepalive, tmp-migrate and baseline run in goroutines (off the path), and
`post_ready` is ~0. **So `guest_ready` = agent-ready wait + thaw + volume restore +
login-shell clock sync.** The disk-only path (pause.go:2038) is a cold boot, a different
population.

Per resume, `guest_ready − guestReadyPoll.ready` isolates steps 2–5.

## 2. Prod measurement (.121, 3 h to 11:10 UTC, 698 `stop_snapshot_resume` successes)

| part | p50 | p90 | p99 | mean |
|---|---|---|---|---|
| guest_ready | 515 ms | 3,694 | 17,709 | 1,716 |
| agent ready (guestReadyPoll) | 390 | 2,584 | 16,664 | 1,341 (78%) |
| … vsock first answer | 22 | 459 | 13,195 | 476 |
| … ping reply after connect | 368 | 1,657 | 6,774 | 865 |
| rest = thaw + vol + clock sync | 108 | 819 | 4,031 | 375 (22%) |

98% of resumes thaw a frozen fs. The clock sync succeeded 683/683.

**Time since the stop separates fast from slow, against the cold-cache intuition:**

| stop age | n | guest_ready p50 | p90 | mean |
|---|---|---|---|---|
| < 60 s (a local resume right after a stop) | 131 | **2,354** | **7,874** | **4,022** |
| 5–15 min | 21 | 554 | 1,929 | 1,735 |
| 15–60 min (post-fetch restores) | 381 | 423–599 | 2.6–4.3 k | 1,252–1,402 |
| > 60 min | 158 | 427 | 1,436 | 736 |

- **The just-written image is cold.** mincore on memory-ranges: 91 s and 383 s after the stop → **0% of the data resident**; 12–15 min old images (warmed by a resume/fetch) → 55–81%.
- CH writes memory-ranges buffered and sparse (vmm/src/memory_manager.rs send(), no O_DIRECT), charged to the VM's own memcg (pt-vm-*.scope, MemoryHigh = 2×RAM+192 MiB, cgroup.go:305). That memcg is collected when CH exits, and the cache goes with it. pt-vms.slice memory.events: high 6.9 M, max 8,240, pgsteal 60 G pages.
- The fetch path warms synchronously (`memory_pagecache_warm`) BEFORE the guest runs. Its restores are fast.
- The local path only issues async `FADV_WILLNEED` (warmStopSnapMemoryAsync, pause.go:2181) and resumes at once. The guest then faults its working set 4 KB at a time through CH's single UFFD handler thread (patch 0003: one pread + UFFDIO_COPY per fault, interleaved with one-page prefaults), racing its own 2.6–12 GB readahead on a disk at 50–85% util.
- Correlation per 10 min: max disk util vs mean guest_ready **r = 0.72**; read MB/s vs guest_ready r = 0.07. It's queueing, not bandwidth.
- Extreme case: sbx_01M4VSZTW695ZV3SV6M1FV0SYK, an 8 GiB dense image resumed 10 s after a 16.3 s stop (all 16 upload slots busy). The vsock first answered after 31.4 s; total 42.5 s.
- Dense images (≤2 extents, n=44) are slow at any age: p50 2.6 s, mean 4.6 s.

**The post-ready part, split (n=677):** thaw p50 14 / p90 57 / mean 83 ms; volume restore + **clock sync p50 71 / p90 553 / mean 223 ms**.

## 3. Causes ranked (user-s/day on .121 alone; the fleet is a multiple of this, .121 is the busiest host)

1. **Cold image on resumes right after a stop: ~2,600 user-s/day.** 131 per 3 h ≈ 1,050/day, at mean 4.0 s against ~1.4 s once warm. Fix: **PR #1607** (`perf/resume-sync-warm`, 16ce751a6). A bounded synchronous sequential warm of the data extents before CH starts, only when under 80% resident (mincore). Default budget 3 s, `PT_RESUME_SYNC_WARM_MS`.
2. **Synchronous login-shell clock sync: ~1,250 user-s/day.** 223 ms mean × ~5,600 memory-snapshot resumes/day. H-RESUME-CLOCKSYNC (the queued Codex patches) makes it async. That would help on prod, but the user's first command could then read the frozen-at-stop clock. Better: H-RESUME-CLOCK-PRECISE (hypotheses.json). Keep it synchronous, but set the clock through a native invm-agent op with nanoseconds: no fork, no login shell, ~ms. Its tail is also cold-page bound, so #1607 trims it too.
3. **Disk queueing at any age.** Buckets at ≥79% device util: mean guest_ready 1.9–3.4 s; ≤56%: 0.7–1.4 s. Host-level levers: #1595's fleet roll (data-only warm on the fetch path, −77% warm on the canary), upload concurrency (16 push slots, the stop that took 16.3 s), and dense images (n=44, mean 4.6 s).
4. **Thaw:** 83 ms mean. Leave it.
