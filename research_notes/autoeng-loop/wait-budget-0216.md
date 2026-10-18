# Prod user-wait budget after the 10-16 release (read-only)

**Window:** 2026-10-16 03:00–08:15 UTC (5.25 h). It starts after both control-plane trains (train 1 at 00:41, train 2 at 01:05) and inside the host-agent canary (.122 on `a35360a0` since 02:53). The other four EU hosts still run the old agents; they are the control.

**Scaling:** per-day figures = window × 4.57. The window is EU night/morning, so absolute daily totals are a lower bound for busier hours; the shares are the useful part.

## Sources (all read-only)

| what | how |
|---|---|
| host timing | `journalctl -u platinum-host-agent` on .121/.122/.124/.125/.126, filtered to `[resume-timing]`, `[perf]`, `stop snapshot source=`, start/stop commands |
| CP commands | `host_commands` (create/start/stop/archive/unarchive): created, picked, finished, status, error |
| API | CP `[req]` log: `POST /v1/sandboxes`, `…/start`, `…/exec`, `…/stop` (70k lines) |
| config / hosts | `hosts`, `sandboxes`, `app_config` |

- **Not reachable:** 45.81.254.124 (the key is refused). It had no creates or starts in the window.
- **Analysis:** `scratchpad/wb0216/budget.py`.

## 1. Budget: user-seconds per day

| path | now (s/day) | share | projected: all hosts on the canary build | share |
|---|---|---|---|---|
| **Resume: snapshot fetch** (fetch-resumes, 79% of starts) | **54,171** | 47.7% | **27,524** | 32.9% |
| **Resume: restore** (`stop_snapshot_resume`) | 22,768 | 20.1% | 19,572 | 23.4% |
| **Start hangs to the visibility timeout** (2 boxes, 13 attempts) | 18,170 | 16.0% | 18,170 | 21.7% |
| Exec platform overhead (238k execs/day × p50 44 ms) | ~10,455 | 9.2% | ~10,455 | 12.5% |
| `/start` 503 → quick retry → 2xx | 3,493 | 3.1% | 3,493 | 4.2% |
| Create, accept → ready | 3,421 | 3.0% | 3,421 | 4.1% |
| Start pickup + host overhead | 1,059 | 0.9% | 1,059 | 1.3% |
| **total** | **~113.5k** (31.5 user-h) | | **~83.7k** (23.2 user-h) | |

**Not in the seconds:**
- **2,889 start attempts/day are deferred or abandoned** after a 503: no 2xx within 60 s. About half come back 40–50 min later. Their real cost is a failed wake, not a measurable wait.
- **Exec 504s:** 15.5k s/day, 303 in the window, mean 11 s. These are the user's own `timeout_ms` expiring, not platform time.

### Starts by host group

| | canary .122 (new agent) | control (4 hosts, old agents) |
|---|---|---|
| starts / fetch share | 862 / 82% | 3,854 / 78% |
| start command, created → finished: p50 / p90 | **1.67 / 3.68 s** | 3.22 / 6.75 s |
| fetch: p50 / p90 / mean | **0.98 / 3.24 / 1.62 s** | 2.82 / 6.33 / 3.55 s |
| ↳ memory_materialize p50 / p90 | 0.27 / 1.69 | 0.30 / 1.59 |
| ↳ **memory_pagecache_warm** p50 / p90 | **0.49 / 0.87** | 2.29 / 3.46 |
| ↳ rootfs_materialize p50 / p90 | 0.69 / 1.98 | 0.73 / 2.07 |
| restore (all starts): p50 / p90 / mean | 0.43 / 2.02 / 0.91 | 0.46 / 2.53 / 1.09 |
| ↳ guest_ready p50 / p90 / mean | 0.277 / 1.754 / 0.683 | 0.302 / 2.207 / 0.864 |
| pickup p50 | 0.02 s | 0.02 s |

**What the canary changed:**
- **Warm:** #1595 cut the page-cache warm by ~1.8 s p50. Everything else in the fetch is unchanged.
- **Restore:** it is 17% lower on the canary (mean 0.91 vs 1.09 s), mostly in the `guest_ready` tail.

### Creates

| | value |
|---|---|
| creates in the window | 294 (none on .121; no failures, no multi-attempt boots) |
| create command, created → finished | p50 2.36 s, p90 3.33 s |
| **pickup** | **p50 0.43 s, p90 0.84 s**. Before #1598 (10-15): p50 1.45 s, p90 12.41 s. The create-pickup fix works. |
| guest boot (`waitGuestReady`) | p50 1.14 s, p90 1.46 s |

### /start answers

| | value |
|---|---|
| calls / 503s | 8,790 / 1,167 = **13.3%**. Before #1596: 21.8% (6 h, 10-15) and 28.6% (30 h). |
| who gets them | **one org** (`org_01KVE121TXMT2H3JW4RAETZ3FV`), 236 sandboxes; **180 live on .121** |
| what follows a 503 | 476 retries < 10 s, 66 < 20 s, **544 at 40–50 min**, 61 never in the window |

### Failed starts (42)

| cause | count | cost |
|---|---|---|
| `reconcile: in_progress past visibility_timeout` | 13 (**2 boxes**) | **~300 s each**: 18k s/day |
| `guest IP … already reserved` | 20 (3 boxes bouncing across .124/.125/.126) | instant; #1594 is in the canary build |

## 2. The next five levers (ranked by user-s/day after the projection)

### 1. Keep the local stop snapshot for 60 min, not 15 — saves ~22k s/day (≈ 6 user-h/day), more than the whole remaining fetch cost on the canary

- **Mechanism.** `hosts/host-agent/cmd/host-agent/stopsnap_evict.go:50` has `const stopSnapLocalTTL = 15 * time.Minute`. The evictor deletes `stop-snap/` 15 min after the push, so any start after that rebuilds the snapshot through CAS (`main.go:4450`: "local stop-snap is missing or from another capture").
- **Prod measurement.** Each fetch-resume's `refs generation` is the capture time of the snapshot it fetched.
  - The box had been stopped p10 0.38 h, **p50 0.57 h, p90 0.89 h**.
  - Only 3.6% of fetches came within the current 15-min window, **90.9% within 1 h**, 95% within 2 h.
  - The traffic is stop–wake cycles of 30–55 min; the same ~45-min period shows in the 503 retries.

| TTL | fetches turned local | fetch-s/day avoided (old agent / canary agent) | mean extra kept snapshot per host (vs 15 min) |
|---|---|---|---|
| 30 min | 38.6% | 20.6k / 9.6k | +60–115 GiB |
| **60 min** | **90.9%** | **43.9k / 22.2k** | **+105–115 GiB (+210 on .121)**, fleet +650 GiB |
| 90 min | 95% | 46.7k / 23.3k | +120–250 GiB |

- **Cost.** Simulated from this window's stops, starts and memory-snapshot sizes (median 2.6 GiB data).
  - Hosts have ~6.9 TB data volumes: .121 is at 71% with 2.0 TB free, .124 at 61% with 2.8 TB free.
  - 60 min adds ~3 points on the busiest host, well under the ≥85% archive valve.
- **How to rate it.** It's a host-agent change, so the eval can rate it. The twin's `resume` vs `resume_remote` split is exactly this trade.
  - It also makes #1597 (fix 2) largely moot: a local resume needs no rootfs rebuild.

### 2. Fix the starts that hang 5 min on a meta-only stop snapshot — 18k s/day, 2 unstartable boxes

- **Mechanism.** `apps/api/src/api/hosts.ts:727-733` documents it. An agent from before staged publication untars `stop-meta.json` straight into the live `stop-snap/` and never removes it on failure. The next start sees it, skips the fetch, and resumes over missing files.
- **On prod.**
  - `sbx_01M4YDTYDN7ACVHFRG75CSPSE2` on .126 (agent `7e0be4e5`) has a `stop-snap/` that holds **only `stop-meta.json`**, dated 10-15 00:32.
  - Every start logs `op=sandbox.start` and then nothing until the reconciler fails it at the visibility timeout. That happened 7 times in 5.25 h, about every 45 min.
  - `sbx_01M4ZAFRJEWHC42B52ADC6QDZY` on .124 (agent `b0b40280`) is the same, 6 times.
- **Fix.**
  - A staging agent (the canary build) prevents new ones.
  - For the existing ones: an agent-side check that treats a `stop-snap/` without memory/state files as missing, so it fetches. Or a one-time operator cleanup of those two directories; that's a prod mutation and needs authorization.
  - The CP should also fail such a start fast, not after the visibility timeout.

### 3. Shrink the restore `guest_ready` tail — ~7–10k s/day

- **Mechanism.** `guest_ready` spans `hosts/host-agent/cmd/host-agent/pause.go:2038` and `:2244`.
  - p50 is 0.28–0.30 s, but the mean is 0.68–0.86 s and p90 1.75–2.21 s.
  - The tail, not the median, is ~60% of restore time.
- **Candidates to test, not assumed.**
  - Synchronous clock-sync over a login shell (H-RESUME-CLOCKSYNC, H-RESUME-CLOCK-PRECISE).
  - Cold page-cache faults on a local restore. The canary's warm already trims the p90 by 0.45 s.
  - vsock agent reconnect.
- **Next step.** Split `guest_ready` into sub-phases in `[resume-timing]` v3, then take the tail.

### 4. Lift the /start 503s on .121 — ~2.9k deferred wakes/day plus 3.5k s/day of quick-retry waits

- **Mechanism.**
  - All 503s come from one org; 180 of the 236 boxes live on .121.
  - .121's `ram_allocated_mb` is 484,352. That's exactly its running (410,624), starting and unarchiving boxes; stopped ones don't count. Against `ram_total_mb` 386,303 that's **1.25× of 1.3×**.
  - Measured memory is **45%**: the declared 8 GB per box is ~2.8× real use.
  - #1596 lets a resident start use the overcommit headroom, but the headroom itself is gone.
- **Lever.** `overcommit.ram_alloc_ratio` (`apps/api/src/config.ts:591`, live, max **1.5**) from 1.3 to 1.5. That gives .121 +77 GB of allocation room (~9 boxes).
  - The measured guard (`host_ram_refuse_pct`) still protects.
  - Projected measured memory at 1.5× is about 45% × 1.5/1.25 = 54%.
- **Structural fix.** Spread this org's boxes; .121 holds 1,259 stopped boxes, the others 662–1,171.

### 5. Exec platform overhead — ~10k s/day

- **Size.** 238k successful execs/day at p50 44 ms. This is a per-call RTT (CP → host → guest), and the exec p90 of 11 s is the user's own command time.
- **Next step.** Split CP routing vs host agent vs guest exec (no prod trace yet). It's the largest path with no twin scenario.

**Done and verified on prod:**
- **#1598 create pickup:** p90 12.4 → 0.84 s.
- **#1596:** 503 share 28.6% → 13.3%, but see lever 4.

## 3. Exam weights

exam-v4 weights are resume_remote .70, resume .19, churn .087, burst4 .013, hotgate .010.

Twin-covered paths after the full canary roll (fetch-resumes 79% of starts; the restore split by kind):

| | s/day | share → proposed exam-v5 |
|---|---|---|
| resume_remote (fetch + restore of fetch-resumes) | ~43.0k | **.85** |
| resume (local) | ~4.1k | **.08** |
| creates (churn / burst4 / hotgate) | ~3.4k | **.07** (.054 / .008 / .006) |

**Recommendation.**
- **Now:** exam-v4 under-weights resume_remote (.70 vs .85) and over-weights local resume (.19 vs .08) and creates. Move to the v5 weights above once the canary build is on every host.
- **But lever 1 flips the mix:**
  - With a 60-min TTL, ~93% of starts become local. The covered budget becomes ~25k s/day: resume (local) .71, resume_remote .15, creates .13.
  - So the weights must follow the eviction policy. Derive them weekly from `prod_tail.py` instead of hard-coding them.
- **Gaps:** start hangs (lever 2), CP 503s (lever 4) and exec overhead (lever 5) have no twin scenario. They're 38% of the projected budget and need CP-side or correctness scenarios.

## Commands

```bash
# host timing (per host)
sudo nice -n 19 journalctl -u platinum-host-agent --since '2026-10-16 03:00' --until '2026-10-16 08:15' -o short-unix \
  | grep -E '\[resume-timing\]|\[perf\]|stop snapshot source=|resumed from stop-snap|op=sandbox\.(create|start|stop)'
# CP requests
sudo nice -n 19 journalctl -u 'platinum-control-plane@*' --since … --until … -o short-unix \
  | grep -E '\[req\] (POST /v1/sandboxes [0-9]|POST /v1/sandboxes/[^/ ]+/(start|exec|stop) [0-9])'
# commands (read-only)
SELECT c.op, h.public_ip, c.sandbox_id, c.status, extract(epoch from c.created_at), extract(epoch from c.picked_at),
       extract(epoch from c.finished_at), c.attempts, left(coalesce(c.error_message,''),80)
  FROM host_commands c LEFT JOIN hosts h ON h.id = c.host_id
 WHERE c.created_at >= '2026-10-16 03:00' AND c.created_at < '2026-10-16 08:15';
```

**Time since stop.** The `refs(token=… generation="<capture ms>-…")` field of `stop snapshot source=fetch` gives each fetch-resume's capture time; the time since stop is `start_ts − generation/1000`.
