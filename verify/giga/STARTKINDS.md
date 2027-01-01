# Start kinds

Every way a user waits for a sandbox, timed to the **first command** (TTFC): from
the call that starts the operation until an `exec` in the guest returns. Every
sample is also checked. A resume must bring back the same machine:

- the RAM bytes written before the stop;
- a process started before the stop;
- the clock within 2.5 s.

A cold boot posing as a resume **fails** instead of counting as a fast start.

Run them with `giga.py run --target <t> --category startkind`.

| check | cost | what it measures | prod analogue | prod metric |
|---|---|---|---|---|
| `create.hot_template` | light | create from a template already prepared on the host | the common create | `prod_tail.py` create p50/p90; `prod_effect.py --metric create` |
| `create.shape_small` | light | 1 vCPU / 1 GB create | small agent boxes | same, filtered by shape |
| `create.shape_large` | heavy | 4 vCPU / 8 GB create | large agent boxes | same |
| `create.cold_template` | destructive | first create after the host lost the prepared template: CAS materialize plus the one-time template jobs | a new template or a new host | `prod_tail.py` cold_fetch / boot_ladder causes |
| `create.burst4` | heavy | 4 creates at the same instant | ~13% of prod creates overlap another | `prod_tail.py` slow-create causes (clone_gate, hot_gate_wait) |
| `create.under_churn` | heavy | hot creates while 4 boxes stop/start in a loop | most prod creates run beside backups, snapshot saves and resumes | create p90 on busy hosts |
| `resume.local_fresh` | light | stop, then start within seconds | a quick re-open | `prod_effect.py --metric restore` (`stop_snapshot_resume`) |
| `resume.local_aged_2min` | light | stop, 2 min, start: the image may have left page cache | a re-open within minutes | `restore`; guest-ready-0216.md |
| `resume.local_aged_10min` | heavy | stop, 10 min, start: still kept locally at the 15-min TTL | a re-open within the keep | `restore` |
| `resume.remote` | destructive | stop; wait until the snapshot publishes; evict the local stop-snap as prod's evictor does; start. The snapshot is assembled through CAS | **~88% of prod resumes** at the 15-min keep (exam-v5) | `prod_effect.py --metric fetch` / `warm` / `rootfs` |
| `resume.disk_only` | heavy | a stopped box resized, so it cold-boots from its kept disk. The disk must survive; RAM is gone by contract | resize of a stopped box; a disk-only stop | `[resume-timing]` mode `disk_only` |
| `unarchive` | heavy | archive (disk to cold storage), then start. Docs: archive keeps memory and processes, so the state check applies | auto-archived boxes coming back | archive/unarchive commands; restore |
| `fork` | heavy | fork a running box: the child cold-boots from the parent's disk and must see its files; the parent keeps running | agent branching | fork/clone create timings |
| `snapshot_clone` | heavy | snapshot, then clone from it: the clone sees the snapshot's disk, not later writes | point-in-time branching | same |

## Reading a result

- `<kind>_ttfc`: what the user waited, one sample per cycle.
- `<kind>_api`: the create call alone.
- With host access (`meta.host_ssh`), `metrics.<kind>_host_p50` holds the host-agent's own phases for the same sandboxes:
  - for creates: `materialize`, `cloneRootfs`, `setupTAP`, `startVM`, `waitGuestReady`, `host_total` (the `[perf]` lines);
  - for resumes: `fetch_*` and `resume_*`, the `[resume-timing]` v2 phases, e.g. `fetch_memory_pagecache_warm` and `resume_guest_ready`.
- TTFC minus the host total is the API, polling and exec overhead.

## Rules the checks follow

- **Remote resume evicts only after the agent logs `snap → S3 elapsed=`.** Evicting an unpublished snapshot deletes the only complete copy and forces a lossy cold boot (twin, 2026-10-16). An unpublished cycle is skipped and noted, never timed.
- **Resumes reuse one sandbox for all their cycles.** Creates make a fresh one per sample.
- **Prod-light runs at most 4 sandboxes:** one sample per create kind, 2 fresh resume cycles and one 2-min aged cycle on single sandboxes.

## Bench vs prod: what differs (as of 2026-10-16 14:10 UTC)

The bench twin is NOT prod's stack, so bench-vs-prod TTFC comparisons carry these differences:

| | bench twin | prod hosts |
|---|---|---|
| host kernel | 6.8.0-124-generic (kernel-upgrade validation) | 6.8.0-88-generic |
| cloud-hypervisor | `62a417226433` = v52 + uffd patch 0005, since 13:36:08 UTC (before that, `633a124b0341`) | `f3bd0ce07581` / `69cda6d7c491`, v52 without 0005 |
| template | kortix-twin, minimum 4 vCPU / 8 GB (meta.min_shape) | many; pt-base for prod-light |
| host load | empty except the eval | 30–50 running VMs, heavy I/O |

Record the twin's `uname -r` and CH sha with every bench run you compare against prod. Bench numbers rank changes; they do not predict prod's absolute latency. prod_effect.py does that.

## First bench results (2026-10-16, twin, prod's host-agent 3a38a3d2ccce, samples=3)

Kernel 6.8.0-124 throughout. The CH column says which cloud-hypervisor each kind ran on:
- **old** = `633a124b0341`, before the 13:36:08 swap;
- **+0005** = `62a417226433`.

`local_aged_2min` and `local_aged_10min` first ran while another fork swapped CH and restarted the agent (13:36–13:53). Those samples were discarded and re-run (run `20261016T141746-2502b1`), along with `disk_only`, whose first 18 ms sample timed a no-op start.

| start kind | TTFC p50 | p90 | n | host phases (p50) | CH |
|---|---|---|---|---|---|
| resume.local_fresh | **348 ms** | 376 | 3 | resume_total 286, guest_ready 146 | old |
| resume.local_aged_10min | 348 ms | 348 | 2 | resume_total 262, guest_ready 162 | +0005 |
| resume.local_aged_2min | 368 ms | 368 | 2 | resume_total 279, guest_ready 171 | +0005 |
| clone (from snapshot) | 1,468 ms | — | 1 | — | +0005 |
| create.shape_small (template min 4c/8G) | 1,473 ms | 1,479 | 3 | host 1,429: cloneRootfs 382, waitGuestReady 1,003 | old |
| create.hot_template | 1,480 ms | 1,493 | 3 | host 1,434: cloneRootfs 383, waitGuestReady 1,005 | old |
| create.shape_large (8c/16G) | 1,766 ms | 1,766 | 3 | host 1,717: waitGuestReady 1,294 | old |
| resume.disk_only (stopped resize, cold boot) | 1,770 ms | — | 1 | — | +0005 |
| create.under_churn | 1,909 ms | 2,030 | 3 | host 1,842: cloneRootfs 500, waitGuestReady 1,245 | +0005 |
| create.cold_template | 2,013 ms | — | 1 | host 1,968: materialize 522 | old |
| fork | 2,080 ms | — | 1 | — | +0005 |
| create.burst4 | 2,264 ms | 2,610 | 4 | — | +0005 |
| unarchive | 2,679 ms | — | 1 | fetch 2,266 (page-cache warm 2,172), resume 292 | +0005 |
| resume.remote | **2,734 ms** | 2,852 | 3 | fetch 2,418 (**page-cache warm 2,125**, memory 258, rootfs 489), resume 262 | +0005 |

Every sample passed its correctness check: resumes and unarchive came back with the same RAM, process and clock; fork and clone saw the right disk; disk_only kept the disk.

**Reading it:**
- **Remote resume's 2.7 s is mostly the page-cache warm of the memory image**, which #1595 cuts (twin rating: −58% resume_remote).
- **A create is ~1.0 s of guest boot after the clone.**
- **A local resume of any age is ~350 ms** on the empty twin. Prod's cold-cache tail is not visible here (guest-ready-0216.md; #1607).
