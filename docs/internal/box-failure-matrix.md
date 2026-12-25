# Every way a box can wedge: detection, remedy, bound, data, what the user sees

Scope: a PTXP box (root-volume machine, `/work` and home volumes) on a
Platinum host. Platform side only (host-agent, vold, CP reconciler and heal);
the windows and the CLI are `ptxp/` (each new window falls back locally within
6 s, an open window leaves on Ctrl-C twice: `ptxp/CONTEXT.md`, "A box that does
not answer").

RPO by volume: root disk is a cadence commit (about 1 min); `/work` is 60 s or
less; home is the same as `/work`. "Crash-consistent" means everything that
reached the guest's block device is kept, and what was only in guest RAM is
lost.

Where it is decided: `apps/api/src/boxRestart.ts` (the one state machine).
The host side is `vol_root.go` and `pause.go` (the stop), the stuck-exit
watchdog, and vold's `devreap.go` (orphan ublk devices).

Drill: `verify/experience/chaos/run.py` for guest-side cases and
`box-chaos-drill.yml` for host-side cases (Development and Staging only).

## Before (origin/main at f88d8b6e0, 2026-11-04)

| Case | Detection | Remedy | Bound | Data | `ptxp status` |
|---|---|---|---|---|---|
| Guest kernel hang | host ping misses, `agent_ready=false` after 2 misses (~60 s) | heal: restart after 5 min silent | stop spent ~1 min on sync+freeze of a dead guest; a stop that never finished waited the 20 min restart deadline, then failed | crash-consistent | "not answering since … restarts by itself in ~N min" |
| Guest OOM | none needed (OOM killer) | none | n/a | none lost | answering |
| Guest agent dead | as kernel hang | as kernel hang | as kernel hang | crash-consistent | as kernel hang |
| fs frozen (thaw lost) | vold freeze errors; heal waits 15 min ("storm") | heal at 15 min | as kernel hang | crash-consistent | "not answering" |
| Write storm | `guest_writing_hard`; no freeze (#2615) | none needed | commits fall back to crash-consistent | RPO bounded | answering |
| Disk full (guest) | `vmDisk` usedPct; autogrow at 90 % | grow live up to 500 GB, housekeeping | minutes | none | warns |
| Disk full (host) | disk_pressure_cordon | no new placement | n/a | a commit can fail; `vol_live_save_stalled` pages | answering |
| Host disk/IO stall, ublk server stall | none for the device | **none**: STOP_DEV unbounded; a device whose delete timed out was abandoned for good; its CH stuck exiting forever (.126, since 2026-10-30) | **unbounded** | volumes closed crash-consistently on the next agent start | box archived; nobody told |
| CAS/S3 outage during commit | commit errors; `vol_live_save_stalled` pages at 10–15 min | retries; a stop keeps the overlay | until S3 is back | nothing lost while the host lives | "saving" |
| vsock exhaustion / CH fd limit | `ch_nofile` alert, `guest_unreachable` | LimitNOFILE 1M plus live prlimit (#2490/#2493) | 30 s guard | none | "not answering" while it lasted |
| fd/thread limits (host-agent) | none specific | systemd restart | n/a | none | n/a |
| Network partition host↔CP | host silent → `lost` at 5 min | at 10 min: **failed-start**, and the root mount stays "mounted" on that host forever: every start refused `root_volume_busy` | **unbounded** | intact on the dead host; unreachable | "failed" |
| CP down | none (hosts keep running) | none needed | n/a | none | CLI cannot reach API |
| Host-agent restart mid-op | `heldCommands` and redelivery | commands redelivered; volumes of a VM that died while it was down closed crash-consistently | seconds | crash-consistent for a VM that died | none |
| Double heal/reconcile race | `driving` set; idempotent requestRestart | one restart | n/a | n/a | n/a |
| Clock skew | heartbeats carry CP-stamped times; `statsAt` is CP time | none needed for heal (CP clock only) | n/a | n/a | n/a |
| Wedged/dead host | host `lost` or still beating with a CH stuck | none for root-volume boxes (see partition) | **unbounded** | as partition | "failed" |

## After (this change: #2650 vold, the host-agent PR, #2651 CP)

| Case | Detection | Remedy | Bound | Data | `ptxp status` |
|---|---|---|---|---|---|
| Guest kernel hang | as before (~60 s), and host-local `guestHung` | heal at 5 min; the stop is told `guestHung`: no sync, no freeze, CH killed first, NoFreeze commit | host stop ≤ 45 s; if it still has not finished, **FENCE at 180 s** and start elsewhere | crash-consistent (host says `saved: crash_consistent`) | "not answering since …", then "healed at …: everything written to disk is kept" |
| Guest OOM | unchanged | unchanged | n/a | none | answering |
| Guest agent dead | as kernel hang | as kernel hang | as kernel hang | crash-consistent | as kernel hang |
| fs frozen | as before | heal at 15 min, then fast stop | as kernel hang | crash-consistent | as before |
| Write storm | unchanged (#2615) | unchanged | unchanged | RPO bounded | answering |
| Disk full (guest) | unchanged | unchanged | unchanged | none | warns |
| Disk full (host) | unchanged | unchanged | unchanged | unchanged | unchanged |
| Host disk/IO stall, ublk server stall | `vold.ublk_stop_stuck`, `vold.ublk_orphan_stuck`, CH watchdog `chStuckExits` + host event; `ch_stuck_exit` pages critical only past 5 min (`CH_STUCK_EXIT_CRIT_MIN`) | `Device.Stop` cancels requests first, fails held tags with EIO after 5 s, bounds STOP_DEV/DEL_DEV; orphan reaper STOP_DEVs any device no mount owns (seen twice, rechecked) so the opener's I/O ends with EIO and CH exits; the box is listed wedged, so its next start goes elsewhere | stop ≤ ~55 s; reaper ≤ 60 s after the orphan appears | crash-consistent | restart/heal record; "moved to another host" |
| CAS/S3 outage during commit | unchanged | unchanged | unchanged | unchanged | unchanged |
| vsock exhaustion / CH fd limit | unchanged | unchanged | unchanged | unchanged | unchanged |
| Network partition host↔CP (> 10 min) | host `lost` | **host_lost**: the box is fenced off the host (stopped, billed to now), its mounts released at their last commits without asking the dead host, and it is started on another host by itself; the next mount generation fences any late commit from the old host, and the old host reaps the VM when it returns (stale list) | 10 min grace + a start | `lost` since the last commit (`losses` with `saved_at`), RPO root ~1 min, work ≤ 60 s | restart record reason `host_lost`: "moved to another host; changes after HH:MM:SS were lost" |
| Network partition (< 10 min) | host silent | none (boxes keep running) | n/a | none | unchanged |
| CP down | unchanged | unchanged | unchanged | unchanged | unchanged |
| Host-agent restart mid-op | as before, plus the startup scan registers dying CHs as stuck exits | as before | as before | as before | as before |
| Double heal/reconcile race | one record; the fence is one guarded UPDATE; a late completion of a fenced stop is not causally owned (the row is no longer `stopping` on that host) | one remedy | n/a | n/a | n/a |
| Clock skew | all heal/fence clocks are the CP's (`requested_at`, `statsAt`, `last_heartbeat`) | n/a | n/a | n/a | n/a |
| Wedged host (beating, CH cannot exit) | `chStuckExits`, `wedgedSandboxes` | restart → FENCE at 180 s → start elsewhere | ≤ ~4 min after the heal starts | crash-consistent, or `lost` since the last commit if the host held unsaved writes | as above |

Open (not changed here): an alert for host-side disk-full on the vold data
filesystem specifically; non-PTXP root-volume sandboxes on a lost host go
`failed-start` as before (their mounts are now released, so a manual start
works), because restarting a tenant's machine by itself is a product decision.

## Evidence

Filled in by the drills (run ids and results): see the PR descriptions and
the section below.
