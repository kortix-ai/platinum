# Unified Volumes benchmark — bounded test plan

Written **before** execution. Nothing in this plan has been executed. Every number this
harness has not produced is `NOT MEASURED`.

## 0. The one rule this harness exists to enforce

> Treat latency numbers as unverified until measured with equivalent durability.

A local, asynchronous acknowledgement and a synchronous remote durable write are not the
same event. Comparing them produces a number that is arithmetically correct and
operationally meaningless. Therefore:

- Every latency sample carries the **durability rung** it reached.
- Every configuration declares `close_implies`: the highest rung that has been reached by
  the time `close()` returns to the application.
- The report generator **refuses** to emit a head-to-head latency table across
  configurations whose `close_implies` differ, or where the rung being compared is not
  `measured` in every configuration in the table. That refusal is a code path
  (`assertComparable` in `report/rungs.ts`) with tests, not a caveat sentence.

## 1. The durability ladder

| Rung | Name | Observed when |
|---|---|---|
| `D0` | `guest-cached` | `write(2)` returned inside the sandbox guest. Page cache only. Survives nothing. |
| `D1` | `node-durable` | `fsync(2)` returned on the serving storage layer's local disk. Survives a guest crash, not a node loss. |
| `D2` | `replica-durable` | Bytes are on **N independent failure domains**. Survives the loss of one domain. |
| `D3` | `s3-durable` | The S3-compatible durable tier returned a success for the object/part. |
| `V1` | `visible-cross-sandbox` | A *different* sandbox on a *different* compute host can read the new bytes. |
| `V2` | `visible-api` | The external Platinum API (`GET /v1/volumes/:id/files/download`) returns the new bytes. |

Rules for the ladder:

- `D2` requires **independent** failure domains. Two disks in one chassis are one domain.
  A RAID1 mirror therefore reports `D2: unavailable` with reason `same-chassis`, **not**
  `D2 = D1`.
- A rung that a configuration cannot reach is reported as `unavailable` with a reason.
  A rung a configuration *could* reach but this run did not observe is `not_measured`.
  Neither is ever rendered as `0`, omitted, or silently folded into a neighbouring rung.
- Rungs are measured from a single monotonic timestamp taken immediately before the
  first byte of the operation is submitted. All rung latencies for one operation share
  that `t0`, so `D0 <= D1 <= D3` holds within an operation and the deltas are meaningful.

## 2. Configurations under test

Every configuration is a JSON file in `configs/`. The harness reads `close_implies` and
the per-rung availability from that file; it never infers them.

| Config id | Storage under test | `close_implies` | D2 | Notes |
|---|---|---|---|---|
| `local-xfs` | Local Volume on host NVMe/XFS (kalam, `/mnt/bench-local`) | `D1` | unavailable — single node, no replica | Fastest by construction. Comparing it to anything at `D3` is the exact error this harness blocks. |
| `virtiofs-share` | virtiofs share (carson, `/mnt/bench-file`) | `D1` | unavailable — **backend not verified** | `failure-domain: UNVERIFIED`. Every output row for this config carries that label. |
| `nfs-raid1` | NFS export from midday-hot-storage, RAID1 | `D1` | unavailable — `same-chassis` | RAID1 survives a disk, not a domain. Reporting it as `D2` would be the durability inflation this harness exists to prevent. |
| `juicefs-s3-writethrough` | Shared Volume, JuiceFS, S3 tier, no writeback | `D3` | unavailable unless a second region/tier is configured | `close()` implies the object store accepted the chunk. |
| `juicefs-s3-writeback` | Shared Volume, JuiceFS, S3 tier, writeback cache on | `D1` | unavailable | `close()` returns on the *local staging* write. D3 is reached asynchronously and is measured separately by polling. |

`juicefs-s3-writethrough` and `juicefs-s3-writeback` are the only pair in this table that
may appear in the same head-to-head table — and only for rungs both measured. They differ
in `close_implies` (`D3` vs `D1`), so a `close()`-latency table across them is refused;
a `D3`-rung table across them is permitted because both reach D3 and both measure it.

## 3. Workloads

### 3.1 API / SDK facing (`k6/`)
| id | Operations |
|---|---|
| `api-lifecycle` | volume create, get, list, attach, detach, delete |
| `api-files` | `PUT /v1/volumes/:id/files`, `GET .../files/download`, `GET .../files/stat`, `GET .../files` |
| `api-sync` | poll volume state + `GET /:id/attachments` until the write is visible — this is the V2 probe |
| `api-checkpoint` | `POST /:id/snapshots`, poll to ready, `POST /:id/snapshots/:sid/restore` |

`POST /v1/volumes/:id/barriers` and `GET /v1/volumes/:id/sync` now exist, but they do
**not** replace this probe and the harness still polls. The barrier is a *verification*
primitive, not a flush: an acknowledged `close()`/`fsync()` is already accepted by the
durable store, so the receipt proves WHAT IS COVERED and cannot be timed as "how long
until the bytes are safe" — that interval is zero by construction and measuring it would
produce a number that means nothing.

Visibility is a different question with a real latency, and only polling answers it. The
metric therefore stays `v2_visible_api_ms (polled)` and still does not claim to be a
barrier measurement. A barrier rung would measure control-plane round-trip time, which
belongs in the API ladder, not in the durability ladder.

### 3.2 In-sandbox filesystem (`fsload/`)
Runs **inside** a sandbox against a mounted volume. An HTTP benchmark is not a mounted
filesystem benchmark; these are the cases only the mount can answer.

| id | Shape |
|---|---|
| `meta-small` | create / stat / rename / delete at scale (10k entries, 4 KiB) |
| `agent-docs` | 1 KiB – 1 MiB mixed documents and source files, the realistic agent shape |
| `seq-large` | >= 256 MiB sequential write then read |
| `cold-vs-warm` | same read set twice, cache dropped between where permitted |
| `read-heavy` / `write-heavy` / `mixed` | 90/10, 10/90, 50/50 |
| `concurrent-edit` | N writers on distinct files in one directory |
| `burst` | idle, then a synchronous burst of writes |

`fsload` observes `D0` (write returned) and `D1` (fsync returned) locally with
`CLOCK_MONOTONIC`. It **cannot** observe D2/D3/V1/V2 from inside the guest and emits those
as `not_measured` with reason `not observable from guest`. The API side fills them in.

### 3.3 Raw device characterization (`fio/`)
Sequential write, sequential read, 4k random read, 4k random write, and `--fsync=1`
variants of each write profile for true device durability latency.

These are **not end-to-end numbers**. They go in their own report section, and the report
prints, verbatim, that they are not comparable to end-to-end results. A device that does
4k `fsync` writes in 80 µs tells you nothing about what a Shared Volume write costs.

## 4. Concurrency ladder

`1, 4, 16, 32` — and adaptive after observed capacity: the ladder stops climbing when a
step shows error rate > 1%, p99 > 4x the p99 of the `1` step, or throughput fails to
improve by >= 10% over the previous step. A step that is not run is reported `SKIPPED`
with its reason, never dropped.

## 5. Repeats, warm-up, discard

- Every (config, workload, concurrency) cell: **5 repeats**.
- Warm-up: 30 s or 200 ops, whichever first. Warm-up samples are **discarded**, and the
  discarded count is printed in the report. They are not merged into the steady state.
- Reported statistic per cell: median of the 5 repeats' p50/p95/p99; the spread across
  repeats is printed next to it. A cell whose repeat spread exceeds 2x is flagged
  `UNSTABLE` and is not used in any head-to-head table.
- Soak: 60 min at concurrency 4 per candidate configuration, with the correctness checker
  running throughout.

## 6. Abort thresholds

The run aborts immediately, tears down, and reports `FAILED` when any holds:

| Condition | Threshold |
|---|---|
| Error rate | > 5% over any 60 s window |
| Any participating host root filesystem free | < 15% or < 20 GiB, whichever is larger |
| Benchmark filesystem free | < 10% |
| Host load average (1 min) | > 2x core count |
| Correctness checker | **any** lost write, torn read, or silently resolved conflict |
| `/proc/mdstat` on the storage host | shows `resync`/`recovery`/`check` in progress |
| Sandbox count not created by this harness | changes during the run |

## 7. Protecting unrelated services

These are hard rules in `lib/safety.sh`, not guidance.

1. **Every resource this harness creates is named `uvbench-<runid>-…`.** Volumes,
   sandboxes, snapshots, directories, S3 keys. No exception.
2. **The harness only ever deletes resources matching its own prefix**, and only for its
   own `runid`. `uvbench_owns()` is the single gate; teardown calls nothing else.
3. **Never fill a shared compute host root disk.** Benchmark data is written only to the
   dedicated benchmark filesystem on each host, never to `/`, `/var`, or `/opt`. The
   free-space floor in §6 is checked before the run and every 30 s during it.
4. **Never touch sandboxes not created by this harness.** The pre-run inventory is
   captured and compared at teardown; a mismatch fails the run.
5. **Object storage is confined to `s3://platinum-storage-bench-disposable/uvbench/<runid>/`.**
   `platinum-local-storage` is never referenced by this harness, in any code path.
6. **Compute hosts `allen-metal` (100.85.91.114) and `pt-jfs-b` / em-trusting-jang
   (100.84.113.65) currently serve another rig.** They are listed in `configs/hosts.json`
   with `"enabled": false` and the harness refuses to target a disabled host.
7. **fio refuses to run while a RAID resync is in progress** on the target host, and says
   why. Benchmarking a degraded array produces a number that describes the resync.
8. Credentials are read from the environment or SSH agent and are never echoed, never
   placed in a command argument, never written to `results/`.

## 8. Components

| Path | What it is |
|---|---|
| `run.sh` | the only entry point: `--config --workload --concurrency --duration --runid --dry-run`; refuses to start without `--runid`; ends with an explicit PASSED/FAILED/SKIPPED ledger |
| `configs/*.json` | the declared durability contract per configuration, including `close_implies` and per-rung availability with reasons |
| `configs/hosts.json` | host inventory; `enabled:false` is a refusal, and both compute hosts are disabled while they serve another rig |
| `configs/thresholds.json` | per-config, per-rung p99 ceilings that FAIL a run; provisional, and not measurements |
| `lib/safety.sh` | runid validation, `uvbench_owns` (the only teardown gate), bucket and key confinement, disk floors, host enable gate |
| `lib/guards.sh` | `/proc/mdstat` parsing and the fio refusal |
| `k6/volumes-api.js` | the API/SDK workload; records only on rungs the configuration declares measurable |
| `fsload/` | the in-sandbox mount workload; observes D0 and D1 with monotonic clocks, emits NDJSON |
| `fio/` | raw device profiles, gated on the resync guard, reported in their own section |
| `correctness/` | `uvcheck` plus one documented contract per configuration in `correctness/contracts/` |
| `collect/` | read-only SSH sampling and the abort floors |
| `report/` | `REPORT.md` + `summary.json`; `assertComparable` is the refusal |
| `tests/run-all.sh` | every unit test, plus the dry-run entry point |

### On the conflict probe

`uvcheck -conflict` deliberately writes one shared path from several writers. For a
configuration documented as `one-writer`, the documented result is that the platform
refuses the second writer. If instead both writes are acknowledged and only one survives,
the checker reports `silent_conflict_resolution` and fails: a discarded acknowledged
write that nobody was told about is the exact failure this harness exists to catch.

## 9. What must be true before a real run

- [ ] Compute hosts freed from the other rig, or a dedicated host provisioned.
- [ ] `configs/hosts.json` flipped to `"enabled": true` for the hosts actually used.
- [ ] midday-hot-storage RAID1 resync complete (`/proc/mdstat` clean).
- [ ] carson's virtiofs backend traced to physical media, so `failure-domain` can move off
      `UNVERIFIED` — or the config is dropped from the comparison.
- [ ] A second compute host confirmed available, otherwise `V1` stays `not_measured`.
- [ ] `PT_API_URL` / `PT_TOKEN` for a benchmark organization (not a production org).
- [ ] `platinum-storage-bench-disposable` bucket reachable with a scoped credential.
