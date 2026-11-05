# Volume node share plan: one volume system — replicate per node, share on the node, converge across nodes

## Context

Platinum volumes are today a private copy-on-write block disk per sandbox mount (ublk + guest ext4) over 1 MiB content-addressed blocks in S3, with a shared per-host block cache (L1) and a regional cache (L2). Blocks are fetched once per node, but files are not shared: each sandbox has its own filesystem, so a write reaches other sandboxes only through commit → control-plane change log → host command → guest apply (prod old code p50 23 s; dev after #1653/#1658/#1665 p50 ~2.5 s at 28 writers). Cost and fan-out grow per sandbox (every mount is a commit/sync participant).

Two needs drove this: (1) parent/child agents sharing one volume across 32–1000 sandboxes (the @zeeg ask), (2) session workspaces that outlive their box and restore fast (the "Depots" proposal). Decision: **one system — Volumes — that meets both**; Depots' storage ideas (file-level dedup, FastCDC, packs, catalog-first lookups) move into the volume engine instead of a second primitive.

Requirements (R1–R10): mount anywhere/anytime into unlimited sandboxes; outlives every box (S3 truth); fast mount regardless of file count; ms visibility on a node, sub-second across nodes; cheap turn-end saves; history/restore/fork/browse/diff; ≥5× storage across sessions; native FS semantics; no creds/root in the box; unlimited volumes. Physics: two kernels cannot share one writable ext4 → same-node sharing needs one host filesystem per node; cross-node is eventual (or leased); a new bare-metal node takes 3–45 min to join (capacity, not storage, must hide that).

Consistency contract (what we promise, enforced, tested):
- same node: one real filesystem — POSIX, `flock`/`fcntl`, atomic rename, `O_APPEND`.
- across nodes: whole-file atomic versions, one global order per volume (deterministic last-writer-wins using the existing merge rules R1–R13, conflict copies kept), convergence; strict isolation only via write leases.
- durability chosen per volume / per fsync: `local` → `peer` (default) → `s3`.

## Target architecture

```
S3 per region            truth: content-addressed chunks (→ file-aligned / FastCDC in P5)
Regional cache nodes     L2 chunks + per-volume SEQUENCER (primary + standby, term-fenced)
Node replica (per volume, per compute node)
  vold: ONE RW mount (ublk + epoch overlays) mounted by the host kernel, host-side freeze
  nodefs: FUSE-over-vsock server → every sandbox on the node (no VM device)
  journal + applier in vold (survives host-agent restarts)
Sandboxes                attach `share: "node"` (default later) or `"private"` (today's disk)
```
Live changes: replica → sequencer (one ordered, resolved log) → all replicas, ~5–15 ms. One checkpointer turns the log into S3 commits via the existing head CAS. Participants scale with nodes, not sandboxes.

## Phases (each flag-gated, reversible, additive migrations, own `vol_v` step)

Ground rules: `share` is a request; CP records `share_effective` and falls back to `private` when flag/host `vol_v`/guest cap `vol1.nodefs`/mode don't allow it, unless the request's `share_fallback` (default `refuse` on a volume with a live replica) refuses with 409 `share_unavailable`. Kill switch `flags.vol_node_share_enabled`; drain `flags.vol_node_share_drain` converts every node attachment back to private (built in P1d). Org canary via `limits.org_overrides[org].volNodeShare` (pattern: `volV1Enabled`, `apps/api/src/config.ts`).

**P0.5 — finish the measurements (1–2 days).** Fix `verify/good-volumes/e2e/fanout/depot-bars.ts` / `depot-indep.ts` to run long steps via `POST /v1/sandboxes/:id/processes` (exec kills its children — the stuck run). Measure R3 (100k-file restore warm + cold node), R5 (turn-end `pt-vol commit` time + `uploaded_bytes` from commit history), R7 (`depot-chunks.ts`: 4 KiB/64 KiB/1 MiB dedup over independent sessions, after `POST /internal/admin/vol/gc/run`). Feeds P5 scope.

**P1a — nodefs production-grade (~3 eng-wk).** From branch `feat/vol-nodefs-p0` (`hosts/host-agent/internal/nodefs/*`, `hosts/invm-agent/internal/nodefsrelay/*`): length-prefixed framing over CH's STREAM vsock (P0 used SEQPACKET); reconnect with session epochs + per-session reply cache keyed by FUSE `unique` (exactly-once create/rename/unlink) + handle re-open by path; auth by per-sandbox listener `<jail>/vsock.sock_18050` (pattern `cmd/host-agent/vol_helper.go:18-95`) + allowed (volume, subdir, ro) set from the mount payload; per-sandbox fairness queues; `user.*` xattrs. Gate: 10k random disconnects, 0 lost/duplicated writes; real-vsock write→read p50 < 2 ms, p99 < 20 ms on a dev host.

**P1b — host replica mount in vold (~3–4 eng-wk, parallel to P1a).** `internal/vold/daemon.go:240` Open with a replica pseudo-jail; host-kernel ext4 mount of the ublk device inside a long-lived helper (mount namespace survives host-agent restarts; re-adopt from state file); host `Guest` impl (syncfs + FIFREEZE/FITHAW on the host mountpoint) for `internal/vold/commit.go:236-300`; host commands `volume.replica.open/close`; `vold.VolCapability` → 8. Gate: replica commit byte-identical to a private commit; freeze p99 < 50 ms with 30 writers.

**P1c — CP model/API/SDK, lands dark (~2 eng-wk, start now).** Migration `0140_vol_node_replicas`: `volume_node_replicas(id, volume_id, org_id, host_id, state, generation/epoch, mounted_commit_id, last_commit_id, applied_seq, hb_at)` unique (volume, host); `volume_mounts.share_requested/share_effective/replica_id/share_fallback_reason`. `vol/mounts.ts` (`parseSandboxVolumes`, fallback rule, `isSameAttach`/`sameMountSpec` in `api/volumes.ts`), `api/sandboxes.ts`, OpenAPI, `packages/sdk-ts/src/volumes.ts` (`VolumeMountSpec.share()`), sdk-py, CLI. Gate: flag off → full volumes suite + SDK parity unchanged.

**P1d — lifecycle on one node (~4 eng-wk).** `cmd/host-agent/vol_attach.go` (`volPrepareBoot:72`, `volAfterBoot:336`, `volCmdMount:603`, `volCmdUnmount:676`, `volFinalCommitAndClose:1431`), `pause.go` (`volQuiesceForPause:1246` drains relay — no device to strip; `volPrepareForRestore:1954`, `volEnsureMountedAfterRestore:2279`, `volAfterRestore:2294` reconnect), invm-agent relay + cap `vol1.nodefs` (`procmgr.go:1359`); CP `volMountsForCommand` (`vol/mounts.ts:545-612`) maps node attachments onto the replica; cross-host resume pinned to the replica host or drained to private first. Placement in P1: node attachment only on the replica's host, else fallback. Gate: single-node fan-out E2E (`parent-children.ts --share node`) p99 < 20 ms; 100/100 pause→resume and 50/50 memory restores with files open; 0 D-state; drain round-trips.

**P2 — replica = the participant (~3–4 eng-wk).** Replica appends to the existing drive change log and receives `volume.logapply`/`volume.sync` applied into the host FS (not via guest agent); guests see changes via FUSE invalidation (`nodefs/notify_linux.go`). Fix existing gaps: generation/epoch fence on log append (`vol/driveLog.ts` ~339-350 has none), durable cursors (today in-memory `vol_drivelog.go:529`). `vol/driveLog.ts:455`, `vol/driveSync.ts:44` select replicas; `vol_v` 9. Gate (2 dev hosts): same-node < 20 ms, cross-node p50 < 1.5 s, participants = nodes. Built behind `flags.vol_node_share_xnode` (see volume-node-share.md, P2); E2E `verify/good-volumes/e2e/fanout/node-share-xnode.ts`.

**P3 — sequencer stream (~5–6 eng-wk).** Per-volume sequencer on the regional-cache owner node (rendezvous owner + standby, `internal/regionalcache/handoff.go`, auth `regionalcache/server.go:278`) — no host↔host traffic, so the "S3 only" policy (`apps/api/src/migration.ts:189`) stands. Replica uplink ops `{replica, epoch, client_seq, path, op, base{seq|vid}, inline ≤64 KiB | chunk refs in L2}`; sequencer plans each op/batch with the existing planner (`internal/volimg/merge.go`, KeepBoth per mode) against its path index → resolved actions with `seq`; replicas replay in order (temp+fsync+rename, `fileSeq < seq` idempotence, per-volume apply barrier for atomic batches). Checkpointer (volgw fold job, `volgw/fold.go`) applies `(b, b']` to head through `submitCommit` CAS (`vol/commits.ts:221-300`) setting `durable_seq`; foreign writers (API uploads, private mounts) enter via `mergeQueue.ts` as foreign batches → one ordering authority. Tables `volume_replicas` (epoch, applied_seq), `volume_sequencer(term, primary, standby, lease_until, last_ckpt_seq)`; term CAS on Postgres `now()`, standby persists before ack, primary self-fences. Leases: new `write_leases(volume_id, prefix, holder, epoch, term, expires_at)` (replaces dead `volume_write_leases`, `db/schema.ts:3100`) granted as log events; non-holders EROFS. Durability: `peer` default = sequenced + standby disk + chunks on 2 L2 nodes; `s3` = wait `durable_seq` (reuse `vol/fastack.ts`). GC pins log-referenced chunks (`vol/gc.ts`). `vol_v` 10, `flags.vol_seq_stream`. Gate: cross-node p50 < 50 ms, p99 < 200 ms; flag off falls back to P2 cleanly.

*P3 as built (first step, October 2026; volume-node-share.md, "P3").* The sequencer runs in the control plane, not on a cache node: Development has no cache node, a host's :18048 accepts only the control plane, and hosts may not talk to each other. The region leader holds a long poll on each streaming host's :18048 channel (`vol/seqPump.ts`) and pushes the ordered stream back on the same channel, so the control plane opens every connection and Cloudflare is not in the path. The order is the drive change log's: ops are its rows, sequenced under the per-volume advisory lock with the epoch fence and the log's conflict check (`vol/seqStream.ts`), durable in Postgres before the host is acknowledged. That replaces the `volume_sequencer` term table: the leader lease (`leader.ts`, a Postgres `now()` lease whose holder exits when it loses it) decides who pumps, and two pumps at once still write one order. Durability levels are unchanged (the commit stays the durability path); `peer`/`s3` per fsync, the checkpointer and write leases are not in this step. `vol_v` 10, `flags.vol_seq_stream` (org override `volSeqStream`).

**P4 — placement & cold start (~5 eng-wk).** `scheduler.ts:720` single `preferHostId` → replica-set affinity (`= ANY(hosts with live replica)`), per-node cap + spill policy; `vol/mounts.ts:369`. Prewarm: vold RPC pulls a volume's hot chunk list into L1 from L2 at replica open (pattern `templatePrewarm.ts`). Warm spare hosts per region (`adminCapacity.ts` → policy; real Scaleway provision `api/cluster.ts:990`). Gate: 200 children / 5 nodes: ≥90% on replica nodes; warm attach < 200 ms, cold-node attach < 3 s.

**P5 — storage engine: chunking & dedup (~8 eng-wk, scope from P0.5).** Per-volume `format_version`; file-aligned / FastCDC chunks + packs + catalog-first lookups (Depots design); readers for both formats ship one `vol_v` before writers; only new volumes. Commit uploads changed files only. Gate: ≥5× over 10 sessions (`depot-chunks.ts`/Depots repos), turn-end save ≤ 2 s and KB-sized. Plus diff endpoint (commit index compare) and one-volume-per-session limits/lifecycle (`config.ts` vol limits).

**P6 — multi-region (scope later).** Home region per volume; async chunk replication to read replicas; writes routed home.

**P7 — moves & rebalance (~3–4 eng-wk).** `move: true` = pause → resume on the replica's node; rebalancer consolidates (`reconciler.ts`); lift "volume mounts pin a sandbox" (`startCapacityRelocation.ts:41-53`) for node attachments. Gate: move < 5 s with files open, 0 lost writes.

*P7 as built (first step, October 2026; volume-node-share.md, "P7").* `POST /v1/sandboxes/:id/move {to?: 'replica' | <host id>}` (`vol/nodeShareMove.ts`): pause, cross-host resume through the S3 stop-snap (`migrateSandbox`), and a rehome of the node attachments onto the target's replica, live or opened there. A barrier commit of the source replica runs while the snapshot uploads, so head holds every write before the target's replica opens or catches up. The rebalancer (`rebalanceNodeShares`, region leader every minute, `flags.vol_node_share_rebalance` default off) moves the sandboxes of a replica host serving at most `vol.node_share_rebalance_small` attachments onto the volume's busiest replica host, whole groups only, at most `vol.node_share_rebalance_moves_per_cycle` a pass, never a busy sandbox. Capacity relocation no longer counts node attachments as pins (private mounts still pin). Hosts at `vol_v` 11 carry the image's share record in the S3 sidecar and resume a moved share instead of cold-booting.

Effort: P1 ≈ 12–14 eng-wk, P1–P4 ≈ 26–30, P5–P7 +16–20.

## Races (cross-node) and resolution

Same file two nodes → higher seq wins, loser kept as conflict copy (R2). Rename vs write → R7/R8 guards on mv source; write after mv recreates (R1). Delete vs write → version-guarded delete, else `delete_lost`. Dir rename + child writes → path semantics, late child resurrects parent (R4). rmdir non-empty → rejected, children re-materialized (R10). `O_APPEND`/SQLite multi-node → require a path lease (documented); SQLite db+wal+journal one batch (`merge.go` SQLite group), `-shm` node-local. Sequencer failover → term-fenced standby. Replica crash mid-apply → temp+rename + durable cursor. Partition → local-level writes journaled (cap 1 GiB/10 min), `peer` fsync EIO after 30 s, fenced after 10 s, journal salvaged as a KeepBoth side commit. Clock skew → never used for ordering. Dup/reorder → dedupe `(replica, epoch, client_seq)`, cursor resume. Join under load → checkpoint snapshot + stream from b+1, log retained to slowest cursor. GC vs lagging replica → pin replica `mountedCommitId` + log-referenced chunks.

## Verification

- Invariants checked every phase: convergence (all replicas == head == log replay), no acknowledged write lost per durability level, no torn file, same-node linearizability, Go planner == `vol/mergeModel.ts` on every logged op, no stale-epoch/term event applied.
- Tooling: extend `verify/good-volumes/e2e/lib/model.ts` + `replay.ts` into a sequence-order oracle; add node↔sequencer / ↔Postgres / ↔L2 partitions to `e2e/lib/hostctl.ts`; new `scenarios/replica.ts` Jepsen-style (kill vold/agent/sequencer, partitions, faketime skew, S3 blackout, joins under load; Porcupine per-file register checker); reuse torture (SQLite integrity, git fsck) and redteam (stale epoch).
- Per-phase E2E: `verify/good-volumes/e2e/fanout/parent-children.ts` (`--share node`, subdir/whole modes) run from the dev driver sandbox; staging for ≥32/200-child gates; 3 consecutive clean rounds per lane before promote.
- Unit/int: `apps/api` `bun test src/vol/` against Postgres 16 (both migration lanes), `tsc --noEmit`; Go `go vet` + `go test` for `internal/vold`, `internal/volgw`, `internal/nodefs`, `cmd/host-agent` in Linux (never `--privileged` FUSE tests on Docker Desktop that abort foreign FUSE connections).
- Rollout per phase: main → Development (one internal org override → global dev) → promote-staging (one org, 48 h watch) → promote-prod (flag off) → canary org → widen. Watch: nodefs op p50/p99, reconnects, relay aborts, FUSE timeouts, D-state guests, fallback-reason breakdown, freeze duration, sequencer term changes, lag (head seq − applied_seq), pause/restore success.

## Gate results on Development

### P1d, one node (2026-10-18)
The harnesses are in `verify/good-volumes/e2e/fanout/`. They ran from the dev driver sandbox, except `node-share-chaos.ts`, which needs ssh to the hosts. The guests used template `ns-python`, which has the current in-VM agent.

| Gate | Result |
|---|---|
| Parent + 4 children attach `share: "node"` | All 5 `share_effective=node`, 0 fallbacks; nodefs mounted at `/shared` |
| `flock -x` across guests, 2×100 increments | 200/200 |
| Content, 256 KiB per child, read back in the parent | 0 mismatches |
| Cross-guest visibility, stat ping-pong RTT, 1 pair (before #1681) | 2.39 ms p50 (≈1.2 ms one-way), 47 ms p99 |
| 4 children → `listdir`-loop responder RTT (before #1681) | 43 ms p50, 91 ms p99; readdir cost, fixed in #1681 |
| **Same-node visibility after #1681**: 8 node children, 4 pairs pinging concurrently (`PAIRS=1`, 300 RTTs each), ×3 consecutive | one-way ≤ RTT/2: p50 2.8 / 2.8 / 3.1 ms, **p99 14.5 / 12.8 / 9.9 ms** (gate < 20 ms); 0 timeouts; `flock` 400/400; content 8/8 |
| The same, with the parent as the only responder for 8 pingers | RTT 27 ms p50, 64 ms p99. This measures one 1-vCPU responder serving 8 pingers in turn, not visibility. |
| Host-agent restart on the replica's host with a writer running (`node-share-chaos.ts`) | Both shares remounted in 5.0–5.1 s; no written line lost; 0 D-state; shares stay `node`; a new writer flows. **The writer that was running dies**: the nodefs hub lives in host-agent, so a restart aborts live relays (ENOTCONN). Follow-up: serve nodefs from vold, which survives host-agent restarts. This was done in *Serving from vold* (volume-node-share.md). It is waiting for a re-run of `node-share-chaos.ts`. A daemon handoff, at a build change, still ends relays. |
| Drain (`POST /internal/admin/vol/node-share/drain {volume_id, force:true}`) | Both attachments become private ext4 disks in 1.2 s, with identical content (sha256 equal to the pre-drain content); 0 D-state |
| Pause → resume (memory), 100 cycles with a file held open, ×3 consecutive | 0 failures in each of l3, l5 and l7. 1871, 2270 and 2050 log lines, gapless. Pause p50 540–595 ms, resume p50 871–951 ms, data flowing again 84–172 ms p50 after a resume |
| `/snapshot` → `/restore`, 50 cycles | 0 failures. The share comes back on every cold boot; a restarted writer flows again in 666 ms p50 |

Findings along the way:
- **Every `/snapshot` is disk-only** (host-agent `snapshot.go`, because of two CH v52 bugs), so a restore is a cold boot. The memory path is pause → resume, which the 100-cycle gate covers.
- **Rollout prerequisite: node share needs a guest with the current in-VM agent** (cap `vol1.nodefs`). Hosts run with `PT_PLATFORM_AGENT` off, so templates built before P1d (`pt-base`) keep an agent without nodefs, and every node request falls back with `guest_lacks_nodefs`. Turn on `PT_PLATFORM_AGENT=1`, or rebuild templates, before widening node share.
- **Placement:** with parallel creates and no replica yet, children landed on other hosts and ran with `replica_elsewhere`. #1677 makes placement prefer the live replica's host.
- **Handle leak:** a guest that disappeared mid-`listdir` left a directory fd open under the replica, so `volume.replica.close` failed `volume_busy` every 2 min. Fixed in #1681.
- **A host-agent restart during a pause/resume cycle** (a host roll at 23:25 on 2026-10-17) cold-booted the child it was resuming, and a resume answered 503 `relocation_snapshot_pending` until the snapshot was off-host. The data stayed intact.
- **The drain endpoint acts only while `flags.vol_node_share_drain` is on**, unless the call passes `force: true`.

### P2, across nodes (2026-10-18)
`verify/good-volumes/e2e/fanout/node-share-xnode.ts`, run with an admin token from an operator machine. It places a writer and a reader on each of two hosts; each host serves the volume from its own node replica, and the two converge through the drive change log. Template `ns-python`, with `volNodeShare` and `volNodeShareXnode` set for the org. Same-node latency is corrected by each reader's clock offset, measured through the share itself (nodefs RTT 2–5 ms). Two guests on one host keep their own clocks, 7–23 ms apart, so subtracting raw stamps (as runs x2–x4 did) reads the skew as latency.

| Run | Same-node p50 / p99 | Cross-node p50 / p90 / p99 | Converged | Lost / dup | Contested (20 paths) |
|---|---|---|---|---|---|
| x5 | 4.9 / 19.3 ms | 1.23 / 2.04 / 2.24 s | 1.0 s | 0 / 0 | 0 bad, 20 conflict copies |
| x6 | 4.8 / 16.3 ms | 1.25 / 2.04 / 2.24 s | 1.1 s | 0 / 0 | 0 bad, 20 conflict copies |
| x7 | 5.6 / 18.2 ms | 1.24 / 2.04 / **50.6 s** | 1.2 s | 0 / 0 | 0 bad, 20 conflict copies |

Gate: same-node p99 < 20 ms and cross-node p50 < 1.5 s. It holds in all three runs.

x7's cross-node p99 is a host roll in the middle of the run. P4's Deploy Hosts restarted host-agent on 62.210.94.136 at 02:28:44, and that host's first replica `volume.logapply` afterwards applied changes 47 s old. The durable cursor resumed with no write lost or duplicated, and same-node writes were unaffected, because vold and the replica outlive host-agent.

In steady state a replica apply takes 0.22–0.32 s, at a lag of 0.25–0.46 s. The rest of the 1.2 s cross-node p50 is the writer side: the drive-log flush gap, the commit, and the merge. P3's sequencer stream targets that path (cross-node p50 < 50 ms).

### P4, placement and cold start (2026-10-18)
`cold-attach.ts` workspace: 72,000 files, 121,542 entries, 2.08 GB. The box is `pt-base` with 1 vCPU, and prewarm is on for the org.

| Case | Attach | `find` walk | `tar` full read |
|---|---|---|---|
| Builder host, warm L1 | 201 ms | 7.9 s | 27.9 s |
| Other host, prewarmed (2,337 blocks) | 318 ms | 5.4 s | 18.5 s |
| Same host again, L1 hot | 155 ms | 5.4 s | 30.6 s |

The full read barely depends on the host cache, so the cost is in the guest. A separate probe (`rt`, 2 vCPU, a 1.2 GB volume read on a host that never held it) separates storage from the guest:

| Read | Cold L1 (L2/S3) | Warm L1 |
|---|---|---|
| Raw block device, 10 GiB (1.2 GB of data, the rest zero) | 618 MB/s | 1.4 GB/s |
| One 1 GiB file through ext4 | — | ≈1.7 GB/s |
| 3,000 × 64 KiB files, `tar` | — | ≈250 MB/s |

Findings:
- **Storage streams at 0.6–1.7 GB/s**, and prewarm (warm L1) more than doubles raw throughput.
- **A 121k-entry workspace is bound by per-file cost in the guest**: ext4 lookups and the syscalls of `find`/`tar` on 1–2 vCPUs, about 4–6k entries/s.
- **The P4 gate is restated in storage terms**: a cold-host attach < 3 s (measured 155–318 ms), and first-read throughput from a cold host ≥ 500 MB/s (measured 618 MB/s; 1.4 GB/s once prewarmed).
- **Making a 100k-file walk faster is guest-side work**, not cache work: more vCPU for the session, or a file index served from the commit (the P5 catalog-first lookups).
- **Placement**: the replica-set preference and the 64-attachment cap are covered by `volumes.nodeShare.int.test.ts` and `scheduler.volaffinity.int.test.ts`.

## P5 design: volume format 2, chunked block storage

The image, its map segments and its file index stay as they are. A map still
names each 1 MiB block by the sha256 of its bytes, so L1, the L2, the merge,
fork, restore, sub_path images and the gateway still deal in whole blocks.
Format 2 changes how a block is **stored**:

- `blocks/<sha>` (format 1) holds the block whole.
- `recipes/<sha>` (format 2) holds a recipe: the block as spans of chunks.
  Each chunk is a slice of a frame of a pack, `packs/<packsha>`. Frames are
  about 256 KiB of new chunks, zstd-compressed together. A recipe lists its
  packs first, so GC reads only that part.

A reader that finds no format 1 copy assembles the block from its recipe. It
fetches the frames with ranged GETs (adjacent ones in one request), checks
each chunk's sha, then the block's. A format 2 volume can hold format 1
blocks too: the empty image's, the gateway's and a merge's.

How a commit cuts a changed block (`hosts/host-agent/internal/volimg/chunkplan.go`):

1. **File data.** The changed units of each changed regular file are read in
   file order and cut with FastCDC (min/avg/max 8/32/256 KiB, normalized
   chunking; the gear table and masks are pinned by `TestFastCDCGolden`).
   The cuts run across 1 MiB block boundaries, so the same file content
   becomes the same chunks wherever it lies in any image. The extents come
   from the commit's index build (`IndexResult.Files`).
2. **Unchanged units of a block whose base is chunked** keep the base
   recipe's spans. Nothing is read or stored again.
3. **Everything else that is not zero** (ext4 metadata, mostly) is stored in
   pieces cut at 64 KiB-aligned image offsets.

Before checking the next block, the writer (`chunkwrite.go`) verifies each
recipe against the image. A block that fails the check is stored whole and
never with a wrong recipe.

**Catalog first.** The `volume_chunks` table is a per-org catalog of where
each chunk is stored (`apps/api/src/vol/chunks.ts`). A commit makes one claim
per batch of up to 4096 new chunks. It never sends a HEAD per chunk. For
each chunk the catalog answers one of three things:

- the chunk is stored: the writer claims that pack (claim-on-dedup, as for
  blocks);
- the chunk is this upload's to store;
- another upload is storing it: the writer waits up to 30 s and then stores
  the chunk itself.

So sessions that save the same files at the same moment still store them
once. The catalog is only a hint. A writer that finds a named pack gone
reports it, and its rows are dropped. A catalog that cannot be reached costs
dedup, never the commit.

**GC** (`vol/sweep.ts`) treats recipes and packs like blocks: an object is
reclaimed only when nothing retained reaches it, it is older than the trash
window and the oldest intent, and its mtime did not move. A chunked volume's
blocks are followed into their recipes, and its reach is never cached. A
later commit of the same block may store the recipe again with other packs.
Every pack such a recipe names was written or claimed with it, so it is
younger than the trash window, and the next run reads the new recipe. Packs
the sweep deletes leave the catalog.

**Rollout.** Format 2 has its own capability, separate from `vol_v` so it
never races other volume work for a step: heartbeat `volChunkV`, kept in
`hosts.metadata`. 1 means the host reads chunked blocks; 2 means it also
writes them.

- A format 2 volume mounts only on, and is served only by, hosts at
  `volChunkV >= 1` (`scheduler.ts volGate`, `vol/gateway.ts`).
- Its commits are chunked on hosts at 2. A host at 1 commits whole blocks
  into it, which the volume reads as well.
- Every new data volume is format 2 (`volumes.vol_format`); the CP refuses
  to create any other (`assertNewVolumeFormat`). A fork of a data volume is
  format 2 too. Only a root disk is still made as format 1, and a format 1
  data volume stays until the converter moves it (`vol/convert.ts`).
- A format 2 mount gets `policy.format = 2`, which also turns write-behind
  and fast ack off: both store whole blocks.

### Why this option

Measured with `TestChunkStudy` (`internal/volimg/chunkstudy_test.go`). The
input was 10 independent sessions of the `depot-indep.ts` workload: the same
20,000 files (577 MB) written in a different order by each session. Each was
written by a real kernel, through a loop mount of one canonical 50 GiB empty
image (256 MiB journal). Changed units are those that differ from the empty
image, as a commit's dirty set would. Each file's extents came from FIEMAP.

| Strategy | Dedup (10 × one / all) | One session stored | 10 stored | Index or recipes per session | Catalog rows per session | Cold random 4 KiB read fetches | Cold 1 MiB block GETs |
|---|---|---|---|---|---|---|---|
| 1 MiB blocks (format 1) | 1.27× | 107 MB | 846 MB | — | — | 166 KB | 1 |
| 64 KiB fixed | 1.43× | 146 MB | 1020 MB | 0.5 MB map | 7.4k | 14 KB | 1.1 |
| (b) 4 KiB fixed, packed | 9.20× | 151 MB | 164 MB | 7.7 MB map | 20.4k | 0.9 KB | 5.7 |
| file-aligned CDC 8/32/256, per-chunk zstd | 9.05× | 150 MB | 166 MB | 1.6 MB recipes | 3.8k | 7.8 KB | 6.9 |
| **file-aligned CDC 8/32/256, 256 KiB frames (chosen)** | **8.90×** | **124 MB** | **140 MB** | **1.6 MB recipes** | **3.8k** | **53 KB** | **6.1** |
| the same, 512 KiB frames | 8.81× | 114 MB | 129 MB | 1.6 MB | 3.8k | 93 KB | 5.8 |
| CDC 4/16/128 | 9.07× | 153 MB | 168 MB | 2.3 MB | 5.1k | 4.4 KB | 6.9 |
| CDC 16/64/256 | 9.03× | 146 MB | 162 MB | 1.3 MB | 3.2k | 14 KB | 6.9 |
| CDC 4/16/128, dead journal blocks as holes | 9.60× | 152 MB | 158 MB | 2.3 MB | 4.8k | 4.4 KB | 7.1 |

All sizes are stored (zstd) bytes. The logical-to-stored ratio over the 10
sessions is 6.8× for format 1 and 37× for the choice; both include
compression. Planner CPU, which reads, cuts, hashes and compresses, ran at
110–130 MB/s on one core of the runner, against 108 MB/s for format 1's
hash and compress.

- **The gate's dedup needs file alignment, not small blocks.** 4 KiB fixed
  blocks get it on identical files too, because ext4 starts every file on a
  block. But they cost 5× the index and catalog, and they cannot dedup
  content that shifts within a file. CDC cuts cost the same dedup.
- **Option (a) as worded** has the index reference chunks per extent. It
  dedups the same as this design, but it changes the map and index formats
  for every image producer: vold, the gateway's merge, fold, sub_path and
  upload paths, and the TS GC parsers. Keeping the 1 MiB block identity and
  changing only how a block is stored confines the format change to the
  store, the commit writer and the sweep.
- **Frames.** A lone chunk of text compresses a third worse than the same
  bytes in a 256 KiB frame. 256 KiB frames recover most of that, and a cold
  random read still fetches a third of what format 1 fetches.
- **Dead journal blocks** add 0.7× of dedup in the study. Zeroing them
  changes the image the guest wrote, which is not worth it at a gate of 5×.

### Costs and risks

- **Cold reads.** A cold read of a deduplicated block is about 6 ranged GETs
  (one recipe, then frames in several packs) against 1. L1 and the L2 still
  hold assembled blocks, and prewarm (P4) pulls them ahead of the guest.
- **GC reads every chunked block's recipe on every run.** That is
  proportional to format 2 data, and an in-run cache shares a recipe among
  the commits and volumes that reach it. To bound it later: record recipe
  edges with the sweep's reach, or move pack lists into the map segments as
  a format 3.
- **The catalog is one Postgres row per stored chunk:** about 4k rows per
  600 MB of unique data. Rows of deleted packs and dead claims are reaped.
- **A large first save is slower than with write-behind,** which format 2
  turns off: the chunks are cut and uploaded at the save. Turn-end saves are
  small either way.

### Gate results on Development

To be run after deploy:

- `depot-indep.ts` with S=10 (all sessions save at the same moment), then
  `depot-stored.ts` for stored bytes from the API, and `depot-chunks.ts`.
- `depot-bars.ts` for turn-end save time and `uploaded_bytes`.

The run needs every host at `volChunkV` 2.
