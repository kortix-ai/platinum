# Phase A — the baseline (the thing actually worth building)

**Status:** phase A planning; leak state verified vs HEAD `ad77cbbbe`. **Updated:** 2026-10-13.
This is the red-team-endorsed path ([`RED-TEAM.md`](./RED-TEAM.md) §9, ~70% success): **not** the
autonomous loop. Fix the deterministic cost leaks, ship a boring honest tuner, let it *earn* each
step toward the full [`FRAMEWORK.md`](./FRAMEWORK.md).

> ✅ **Verified against HEAD `ad77cbbbe` (2026-10-13).** My Sept/Oct leak notes were **stale — most
> are already fixed.** The team already did this work. Only **one** deterministic leak is genuinely
> open. This is why you verify before recommending.

---

## 1. Deterministic leaks — verified state (most already fixed)

| # | Leak (noted size) | Verified state | Evidence |
| --- | --- | --- | --- |
| L1 | Prod S3 ~267 TB | ✅ **FIXED / wired** — `casGC.ts` runs daily under the global leader (`startCasChunkGc`, `server.ts:2641`) with OOM mitigation (`sweepMemoryAbort`, 12h cap, batched/streamed `quarantineInBatches`, compact `ShaPrefixSet`, 48h safety window). Shared-volume S3 reaper wired in `reconciler.ts` (`reapDeletedSharedVolumes`). ⚠️ my "unwired + OOM" note is **contradicted**. | `apps/api/src/casGC.ts`, `reconciler.ts:683` |
| L2 | Chunk cache ~8.7 TiB/host "pin-forever" | ✅ **FIXED / capped** — CP-controlled `PinLocal` + age-eviction ladder **30/14/7/3/1-day** (`disk_reclaim.go coldChunkAgeLadder`) + disk-pressure reclaim at ~85%. "Uncapped" is **contradicted**. | `host-agent/.../disk_reclaim.go`, `gc.go` |
| L3 | Stopped snaps ~5.5 TiB/host | ✅ **FIXED / wired** — `snapshot_orphan_sweep.go snapshotOrphanSweep()` periodic + under pressure, CP-authoritative. | `host-agent/.../snapshot_orphan_sweep.go` |
| L4 | **Guest garbage ~0.9 TiB/host** | 🔴 **STILL OPEN** — **no `fstrim`/`FITRIM`/`discard`/`blkdiscard` path anywhere** in `hosts/` or `apps/`. Thin-provisioned guest ext4 frees blocks inside the guest that are never returned to the host disk. **The one real remaining deterministic leak.** | (absence confirmed across repo) |
| — | Orphan-*backup* reaper | ⚪ **manual by design** — admin-route only (`admin.ts` `/orphan-backups/reap`), deliberately never automated (wrong backup delete is unrecoverable). **Do not auto-reap.** | `apps/api/src/orphanBackups.ts` |
| L5 | Cheaper/faster baremetal (CI/runners) | 🟡 **open** — external; analysis already in `reports/*baremetal*`. | `reports/Faster clock baremetal...` |

**Revised conclusion:** the big S3/disk leaks the red-team's opportunity-cost argument leaned on are
**already closed** — that argument rested on my stale numbers (correction logged in RED-TEAM §5). The
deterministic-win pool is **smaller than claimed**, which *strengthens* the relative case for the
tuner. The one clear leak worth a Phase A fix is **L4 guest fstrim** (verify live size first via the
`scanDiskUsage` categories, then add a TRIM-on-pause/stop path). L5 (cheaper hardware) stands on its
own analysis.

## 2. The baseline tuner (honest stats, human-run, no autonomy)

A deliberately boring tuner that captures the config win without the red-teamed risks.

**Scope — the vital few knobs** (OtterTune lesson: rank importance, tune ~10, don't open all 81).
Verified in `config.ts` with their live bounds: `overcommit.ram_alloc_ratio` (0.8, min 0.5 max 1.5),
`overcommit.cpu_alloc_ratio` (1.0, 1–16), `overcommit.host_cpu_refuse_pct` (85, 1–100),
`overcommit.host_ram_refuse_pct` (90, 1–100), `warmpool.spare_multiplier` (0, 0–8) (+ a few from
importance analysis). **The min/max are the search space** — the tuner physically can't propose
out-of-bounds. Rank with fANOVA/Lasso over logged telemetry first.

**North-star — physical, not modeled** (red-team §1): cells-per-host at SLO / achieved `mem_used_pct`
headroom / realized **hosts powered off** — confirmed over a multi-week holdout. Never a modeled
`$/task` delta.

**Measurement — the honest apparatus** (red-team §3):
- **Same-hardware randomized-interleave A/B** (or host×time switchback with pre-registered burn-in +
  Hu-Wager bias correction), pre-registered MDE above measured CoV.
- **CUPED** variance reduction with each host's own pre-period as covariate.
- **e-values + e-BH** for FDR (not peeked Benjamini-Hochberg) — valid under dependence + optional stopping.
- CausalImpact **falsification-only** (placebo-in-time / negative-control fleets), never positive sign-off.

**Guards (reuse):** `alert-cron.ts` predicates as the kill-signal; the `mem_used_pct` refuse-gate in
`scheduler.ts` (the RAM→disk-ENOSPC spill lesson); apply via `setConfig` (live, no deploy), revert via
`resetConfig`; **every rollout human-approved**; changes audited in `audit_events` (`config.set`).

**Cadence:** human-run **quarterly** BO sweep (CherryPick-style GP + confidence stop) + a **nightly
`perf-probe` regression gate** as the always-on safety net. A script, not a 24/7 service.

## 3. Build steps (concrete, verified anchors)

| Step | What | Verified anchor / gap | Ships value |
| --- | --- | --- | --- |
| A1 | **Make the nightly perf-probe a real gate** — it already runs (`nightly.yml:127` `perf-probe.ts --compare`) but is **advisory only** (only liveness hard-fails). Add a `--fail-under`-style threshold so perf regressions block. | `apps/api/scripts/perf-probe.ts` + `perf-baseline.json`; `nightly.yml:127-135` | immediately; smallest slice |
| A2 | **Cost/overcommit dashboard** — no single view exists; **compose** from the JSON endpoints + gauges that do | `/internal/admin/capacity.json` + `/profitability.json` + `/config.json`; gauges `aec_host_mem_used_pct`/`aec_host_cpu_alloc_ratio`; disk via `scanDiskUsage` categories (templates/cas-chunks/vms/snapshots/volumes/builds/logs) | makes headroom + L4/L5 visible |
| A3 | **Knob-importance analysis** — fANOVA/Lasso over logged `status_samples`/host telemetry → pick the ~10 | logged telemetry tables | shrinks search to the vital few |
| A4 | **Quarterly BO sweep script** — Optuna/CherryPick GP over the ~10 knobs, apply via `setConfig`/admin config API (in-CP-network), same-hardware A/B, e-BH decision, human approve, revert via `resetConfig` | `config.ts setConfig`/`resetConfig`; `/internal/admin/config/:key` | the actual tuner |
| A0 | **(optional) L4 guest-fstrim fix** — the one open deterministic leak; add TRIM-on-pause/stop; verify live size first via `scanDiskUsage` | `host-agent/.../presence.go scanDiskUsage`; pause/stop path | one-shot disk reclaim |

**Inventory recipe (verified building blocks, no one-shot yet):** host disk composition via
`presence.go scanDiskUsage` (categories on heartbeat → `/capacity.json` / `/topology.json`; raw
`du -shx /var/platinum/data/*`); S3 would-reclaim via `runCasChunkGc({dryRun:true})` + `scanOrphanBackups`.

## 4. The earn-autonomy gate

Promote to a **reduced automated loop** (BO over a fixed knob set, human-approved rollouts, **no
code-evo to prod**) **only if** the baseline beats the dashboard for **two straight quarters**. Then
add, in order, the survivors from FRAMEWORK: loop-isolated fail-closed rollback authority → rotating
reality-anchored gates → surrogate-driven pre-screen (microVM = confirmation oracle). Code-evolution
stays **isolated/dev research only**, forever gated by a human-authored prod version.

## Open / next
- ✅ leak state verified; ✅ A1–A4 anchors confirmed.
- **Recommended first task: A1** — flip the nightly perf-probe from advisory to a blocking
  `--fail-under` gate. Smallest slice, ships an always-on safety net, needs no infra changes. (L1/L2/L3
  are already fixed; L4 guest-fstrim is the one real leak but needs live sizing + a host-agent change.)
- Then A2 dashboard (compose existing endpoints) → A3 knob-importance → A4 the sweep script.
