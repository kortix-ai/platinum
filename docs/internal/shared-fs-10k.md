# Shared FS 10k: one filesystem for every box of a user or team

Status: design, October 2026. Owner: Marko. Read against platinum origin/main
022f790c4. Nothing below is built unless it says "today". Every number marked
*derived* is arithmetic from measured figures, not a measurement; phase F0
exists to replace them.

Amended 2026-11-04 against origin/main 8b75c9803: the sequencer's engine
rules E1–E12 ([volseqd engine](#volseqd-engine)), taken from Enroute's storage
engine, and every place in this plan they change (one Raft group per cell,
followers as stream sources, truncation decoupled from subscriber cursors,
`peer` durability on two L2 nodes, never-reused pack names, Jepsen + Elle +
LazyFS). The same engine serves `shared-volumes.md` §4.3 (PR #2688), where a
shard is a group.

PTXP's state model (`ptxp.md` "State model", R4, R24, R27, "Swarm
benchmarks") points here. This page decides how `/work` and `/home/dev` become
one live filesystem for 6 sessions of one user and for 10,000 agents of a team,
sharing everything that is sensible.

## Problem

Today a volume is one guest-formatted ext4 image over content-addressed S3
blocks. Node share (P1d) gives one host-kernel replica per (volume, host) and
serves every box on that host over nodefs (FUSE over vsock): one real POSIX
filesystem per node. Across nodes, replicas converge through commit → serial
merge → drive log → logapply/sync (P2, ~1.2 s p50) or the P3 stream (small
closed files only, 16 ms p50, never `.git`). Every flag is off in every lane.

What breaks at 10k agents (≈157 hosts at 64 boxes, plan 200–300):

| Ceiling (origin/main) | Where | At 10k |
|---|---|---|
| One merge batch in flight per volume, ≤64 side commits, one gateway host | `commits.ts:406-427`, `mergeQueue.ts:9`, `volgw/merge.go:135` | 300 replicas × ~1 commit/s into a pipe that does tens/s |
| One Postgres row lock per head move | `commits.ts:221` | every commit, merge, restore |
| Drive log / stream ordered under one advisory lock, leader-process pump, N-1 HTTPS pushes per op | `driveLog.ts:489`, `seqStream.ts:217`, `seqPump.ts:193` | ~150 hand-overs/s per volume; ~300k pushes/s needed |
| Fan-out per head move to every participant; truncating LIMITs with no stable order | `driveLog.ts:634/676`, `driveSync.ts:62/99`, `mounts.ts:481`, `seqStream.ts:271` | replicas past 200 silently skipped |
| `.git`, SQLite, links, renames, files >64 KiB, files open >2 s never stream | `vol_drivelog.go:680-691`, `volseq/wire.go:43` | git across nodes is seconds + LWW on refs/index/packed-refs |
| Producer observes paths and re-reads them | `volseq/producer.go:394-424` | races writers, loses renames/links/open files |
| One ext4 image per volume: 100 GiB, 256 MiB walk cap | `docs/volumes.md:395`, `volimg/walkcap.go` | 10k worktrees are terabytes |
| No cross-node locks, no write leases | `volume-node-share.md:103-106, 739` | PTXP leases a worktree to one box |
| inotify in a guest never fires for another box's write | nodefs | dev servers miss peer edits, even on one node |

Largest real run with node share: 8 boxes on one host, 2 hosts cross-node,
21 attachments (PR #1722). Baselines file is `{}`.

## Targets

| | 1 user × 6 sessions | team × 10,000 agents |
|---|---|---|
| Placement | all on one node (affinity) | 157–300 hosts, ≤64 boxes each |
| Semantics | one machine: POSIX, flock, atomic rename/append, git native | same on a node; across nodes per kind of file (below); git correct with no lease |
| Tooling | git status, install, typecheck, dev server, HMR ≤1.5× local disk | same |
| Visibility | same node p50 ≤3 ms | across nodes p50 ≤30 ms, p99 ≤250 ms |
| Durability | acked fsync survives the node | same; RPO 0 for acked fsync under any single failure |
| Control-plane load | ~0 | O(nodes) and O(cells), never O(agents) per op |

## Decision

**Evolve node share into a log-ordered, cell-structured workspace.** Keep the
parts that are built and hardened (node replica + nodefs Hub in vold, guest
relay, format-2 chunks, L1/L2, fencing by epoch, the R1–R12 merge rules, P7
moves). Change three things:

1. **Authority: an ordered op log per cell, not a merge per volume.** Every
   node replica is a materialized view of a prefix of its cells' logs. The
   sequencer decides conflicts when it orders an op (same R1–R12 rules,
   deterministic), so nothing is ever merged afterwards. S3 images become
   checkpoints. Healthy cells never side-commit; the merge FIFO leaves the hot
   path and stays only as the degraded fallback and for foreign writers.
2. **Cells: the namespace is composed of volumes by kind.** A workspace is a
   mount table of cells; each cell is an ordinary format-2 volume (head,
   history, tags, fork, GC unchanged). A worktree is its own cell, single
   writer in practice, so its checkpoint is always a fast append and its churn
   reaches only the nodes that look at it. The repo's `.git` common dir, the
   home, and generic folders are multi-writer cells that every member node
   carries. This removes the 100 GiB image cap and the "one mirror hydrates
   everything" hotspot.
3. **Classes: each path gets the cheapest consistency that is still
   correct.** Git's own lock protocol is made linearizable fleet-wide; objects
   and content-addressed stores are union; session logs are ordered appends;
   build outputs stay on the node.

Sequencer: start in Postgres (today's drive log + group commit, good to ~1–2k
agents *derived*), and move to **volseqd**, a quorum-NVMe Go service on the
regional cache nodes, in phase F6. That move is planned, not optional: 10k
needs it. volseqd runs **one Raft group per cell** on a shared engine (one log
store and one group commit per node, quiet idle groups, hosts fed by
followers): rules E1–E12 below.

Grafted from the other proposals: OpCapture in the Hub and the
`setxattr(user.pt.notify)` watch replay, worktree-as-fork and the bulk `jump`
op, per-node packed checkpoints, Merkle digest checks, emulated subscriber
hosts (cells); erofs dependency layers keyed by lockfile, keyed-JSON merge for
`~/.claude.json`, per-box SQLite redirect, the FS-op census as a kill gate,
per-host batched commits (territories); holder attr caching with a generation
bump on overflow, recipe-level `copy_file_range`, a TLA+/simulation model
before protocol code (PTFS); a land service, an upstream mirror, a ref drift
audit, the "run it on today's layout" lost-update bench (git fabric).

## Architecture

```
                         S3 (per org, content-addressed)
             chunks/packs/recipes · cell checkpoints (image + index) · history
                                    ▲  per-node packs, ~2 PUT/node/min
 ┌──────────────────────────────────┴──────────────────────────────────────┐
 │ Regional cache nodes                                                    │
 │   L2 chunk cache (2nd NVMe copy before ack)                             │
 │   SEQUENCER per cell: order · fence · lock table · conflict rule        │
 │     F2–F5: API shard in Postgres (group commit 5 ms)                    │
 │     F6+:   volseqd (one Raft group per cell, 3 of 3–5 nodes; followers  │
 │            serve host streams; E1–E12)                                  │
 └──────▲───────────────────────────────┬──────────────────────────────────┘
        │ Submit / Lock (gRPC, mTLS)    │ one multiplexed pull stream per host
        │                               ▼ (filtered by cell subscription)
 ┌──────┴──────────────────────────────────────────────────────────────────┐
 │ Compute host (×157–300)          vold                                   │
 │   cell replicas: ublk+epoch, host ext4, one per (cell, host) of interest│
 │     gitdir cell  /work/<repo>/.git          (every member host)         │
 │     home cell    /home/dev                  (every member host)         │
 │     worktree cells /work/<repo>/<wt>        (owner host + viewers)      │
 │   node class   /work/.pt-node  node_modules .next dist + pnpm store     │
 │   dep layers   erofs by lockfile hash (read-only lower, one per host)   │
 │   nodefs Hub: mount table · OpCapture · StrongOps · classes ·           │
 │               WatchRouter · ChangeJournal (fsmonitor) · attr leases     │
 │   applier: log → host ext4 (guarded) → Hub.Changed → INVAL + events     │
 └──────▲──────────────────────────────────────────────────────────────────┘
        │ FUSE over vsock :18050 (exactly-once frames, unchanged)
 ┌──────┴────────────┐ ┌───────────────────┐
 │ box: invm-agent   │ │ box ... (≤64)     │  root volume per box (forked
 │ nodefsrelay       │ │                   │  from the reference), /tmp and
 │ watch-set + replay│ │                   │  sockets on box-local disk
 │ pt-fsmonitor      │ │                   │
 └───────────────────┘ └───────────────────┘
```

Write path, cross-node, shared class: guest write → nodefs → host ext4 (peers
on the node see it at close-to-open) → OpCapture coalesces per inode (on
RELEASE/FSYNC, 50 ms quiet, or 1 s while open) → data ≤64 KiB inline, larger
as format-2 chunk recipe staged on L1 + L2 → Submit → sequencer orders and
decides, group window 5 ms → stream frame to every subscribed host → applier
installs over the exact base version → Hub.Changed → FUSE INVAL + watch event
in every interested guest.

### Volume layout (replaces the PTXP state table)

| State | Lives on | Shared how |
|---|---|---|
| You: sessions, logins, memory, settings, history | **home cell** `/home/dev` | every box, live; per-class rules below |
| Repo history: objects, packs, refs, packed-refs, config | **gitdir cell** `/work/<repo>/.git` | every box, live; git-correct across nodes |
| Work: a worktree's files, index, HEAD, uncommitted changes | **worktree cell** (admin dir `.git/worktrees/<n>` routed into it) | every box, live; owner node writes at local speed, others subscribe on first look |
| Other project files | **workspace cell** `/work` (generic) | every box, live |
| Package stores, content-addressed build caches (turbo, ccache) | `cas` class over the org chunk store, plus the node store | everyone, by hash, no ordering |
| Dependencies (`node_modules`) | **erofs dep layer** keyed by lockfile, overlay upper in node class | one copy per host; a matching install is a no-op |
| Build outputs (`.next`, `dist`, `target`, `*.tsbuildinfo`) | **node class** | every box on the node, live; rebuilt on another node |
| Machine: OS, tools | root volume per box, forked from the reference | per box (reference shareable as a read-only layer later) |
| `/tmp`, sockets, docker/podman data, tool SQLite | **box class** (box-local disk, or nodefs per-box redirect) | per box |

## Consistency model

One total order per cell: the sequencer seq. A node replica equals the log
prefix up to its applied seq plus its own not-yet-sequenced writes. Ops from
one (replica, epoch, boot) are sequenced in clientSeq order. Readers see a
prefix-consistent view of each cell. There is no order across cells except
the strong-op drain below, which covers every cell on the node.

**Same node, every class: one host filesystem.** POSIX as measured today:
0 stale reads in 2000 rounds, flock 400/400, atomic `O_APPEND`, close-to-open
validated at open. Unchanged.

**Across nodes, per kind of file.** Classes come from `volumes.fs_policy`, a
versioned glob → class table (first match wins), compiled into a trie and
shipped with the replica. A policy change is itself a sequenced op.

| Kind | Paths (default policy) | Class | Guarantee across nodes |
|---|---|---|---|
| Git objects | `.git/objects/**` (loose, `tmp_pack_*` → `pack-*`) | **immutable** | union: same name means same bytes (verified; mismatch is quarantined and paged). Ordered before any ref the same node publishes later. Deletes only from the repo's maintenance owner |
| Refs, index, locks | `.git/{HEAD,refs/**,packed-refs,config,shallow,FETCH_HEAD,ORIG_HEAD,MERGE_*,gc.pid}` and every `*.lock` under `.git` | **lock** | lock grant is linearizable; reads under a lock see the latest version; publish (rename) is atomic and causal. Unlocked reads are prefix-consistent (stale by ≤ visibility lag) |
| Worktree files | everything in a worktree cell | **shared LWW** | whole-file versions in seq order; a write from a stale base wins the path and the overwritten version is kept as `x (conflict …)` (≤3 per path). Delete loses to modify (R8); dir delete keeps unseen children (R10) |
| Agent sessions, histories | `**/*.jsonl`, `.zsh_history`, `.bash_history`, `.git/logs/**` | **append** | each `O_APPEND` write is an append op, atomic, same order on every node; concurrent appenders from two nodes are serialized, never torn, never a conflict copy. A whole-file rewrite falls back to shared LWW |
| Config rewritten whole | `~/.claude.json`, `~/.config/**`, editor state | **keyed-JSON / silent LWW** | 3-way merge per top-level key (and `projects.*`); non-JSON or conflicting key → LWW by seq, loser to history, no conflict-copy litter |
| Tool SQLite | `~/.codex/*.sqlite*`, opencode and similar | **box** (per-box redirect `/.pt/box/<box>/…`) | not shared, never conflicts |
| Shared SQLite (opt-in path) | `*.db` families listed in policy | **single-node lease** | first writer's node holds it; other nodes' writable opens wait ≤5 s then `EBUSY` |
| Caches | pnpm/bun store, turbo/nx cache, ccache | **cas** | idempotent by hash; best effort |
| Build outputs, `node_modules` | see layout | **node** | POSIX within the node; never sent; another node rebuilds (dep layers make it seconds) |
| Ephemeral | `/tmp`, `*.sock`, FIFOs, docker data | **box** | none |

**Optimistic local apply.** A writer applies locally first. If its op loses at
sequencing, the winner replaces it on the writer's node too and its bytes
survive as the conflict copy. Strong (lock) paths are never optimistic: they
block for the grant.

**Not offered.** Cross-node `flock`/`fcntl` outside the lock class (node-local
as today; promotion to sequencer whole-file leases is an open question).
Cross-node `MAP_SHARED` write coherence. Cross-node SQLite WAL. Live
cross-node writes without conflict rules: that is what the classes are for.

**Durability levels** (per cell, default `peer`):

| Level | Ack means |
|---|---|
| `node` | on the host ext4 (caches) |
| `peer` (default) | op in the sequencer's durable log (Postgres commit in F2–F5; 2 of 3 volseqd NVMe logs in F6+) and its chunks fsynced on **two L2 nodes** (the journal of `shared-volumes.md` §4.4). The writer's L1 is a cache, never a durable copy (E8) |
| `s3` | chunks in S3 before hand-over (+100–300 ms) |

A guest `fsync` waits for `peer` for that inode's ops. Lock publishes are always
at least `peer`. Cell checkpoints reach S3 every 5 s (multi-writer cells) or
60 s (worktree cells). Losing both L2 copies of a chunk before the S3 PUT
loses that file version: the sequencer emits a revert to the prior vid on
every node and pages, the same class as today's fast-ack rewind. Losing the
writer's host never does (E8).

**Fencing.** Every op carries (replica, epoch, boot); lock and append ops also
carry the lease epoch. Stale epochs are refused inside the sequencer
transaction (`fenceDecision`, 409 `mount_fenced`). Leases are held by node
replicas (not boxes), sticky, TTL 10 s, renewed in one batch per host every
2 s, validity measured on the holder's monotonic clock from the renew send
minus 1 s. A holder past validity returns `EIO` on lock-class writes rather
than diverge.

**Placeholders.** By-ref files may sit dehydrated on a receiving host only as a
vold-owned state for immutable-class packs and files over 1 MiB; nodefs
hydrates by byte range on open/read. Invariant enforced in the commit index
build: no placeholder ever enters a commit; any host-side reader that bypasses
nodefs (fallback commit, P7 barrier, sync scripts) hydrates first or fails.

## volseqd engine

Amendment 2026-11-04. Source: Enroute (`github.com/enroute-sh/enroute`,
Apache-2.0, v0.3.0, `docs/internals/{consensus,ledger-and-compute,
write-path,maintenance,jepsen}.md`), a Git server that keeps one Raft log per
repository over immutable layers in S3 and checks clients' histories with a
Jepsen suite. We take its engine rules, not the product: Enroute is a Git
remote that never puts `.git` on a disk, and our problem is the working copy.
Enroute's figures are its own and unverified here. Each rule says what it
replaces in this plan, its phase, and its gate.

**E1. One Raft group per cell.** Group id = (cell, incarnation). This replaces
"64–256 raft groups" with cells hashed into them. We promise order per cell
only, so a shared group buys nothing and couples unrelated cells:
- log truncation is per group, so one cell's stuck checkpointer or slow S3
  PUT pins the log of every cell hashed with it;
- a hot gitdir cell (560 ops/s, all hosts subscribed) shares its leader's
  apply thread and fsync queue with random worktree cells.

A 10k-agent team is ≈10–12k groups: ~10k worktree cells plus a gitdir per
repo, the home and the workspace (*derived*). Each group has 3 replicas
placed over the 3–5 nodes and moves like a CockroachDB range, as
`shared-volumes.md` §4.3 places shards. Not every node votes in every group:
Enroute's ledger "scales up, not out", and ours must scale out. Phase F6.
Gate: a cell driven at 20k ops/s moves the p99 of the other cells on its
nodes by ≤10%.

**E2. One log store per node, one group commit across all groups.** One event
loop drives every group. Each round it:
1. takes the inputs (proposals, peer batches, read barriers, ticks);
2. collects the ready work of the groups it touched;
3. sends leader appends before its own fsync, as Raft allows;
4. hands committed entries to the apply thread;
5. persists the whole round with one log-store write and one fsync;
6. then sends the messages that need durability (append acks, votes).

Inputs that arrive during the fsync go into the next round. fsyncs per second
on a node count rounds, not active groups. Without this, 10k small logs
destroy group commit, and the `fsync` targets (p50 ≤1.5 ms, p99 ≤4 ms) rest
on group commit. Phase F6. Gate: fsyncs/s per node flat from 10 to 10k
active groups at equal op rate.

**E3. One batched stream per peer pair.** Raft messages for every group
between two nodes travel in one call per batch on one HTTP/2 connection.
Heartbeats are coalesced into one per peer pair per tick (CockroachDB).
Phase F6.

**E4. Quiet groups, no leader leases.**
- A group ticks only while it has real traffic (proposals, appends, votes);
  heartbeats do not count.
- Leaders keep heartbeating longer than followers keep their election timers,
  with pre-vote on, so a group goes quiet without a spurious election.
- A quiet group keeps its leader, and a proposal to it just resumes ticking.
  A node that does not know the leader sends a *wake* frame. The node that
  creates a cell campaigns at once, so the first op waits for no election
  timeout.
- Quiet after 2 s idle. A worktree cell at 0.2 ops/s is then quiet ~60% of
  the time (*derived*).
- A quiet leader cannot know it was deposed. So the `latestSeq` that a lock
  reply carries (see Git and worktrees) comes from the lock's own log entry
  or a ReadIndex confirmed by a quorum, never from a leader lease.

Phase F6. Gate: 10k idle groups on 3 nodes exchange 0 messages and use no
CPU. Memory is the state store's fixed budget, not a cost per group.

**E5. The state store has no WAL of its own.** The state store is Pebble
(the MVCC store of `shared-volumes.md` §4.3) with its WAL disabled: the Raft
log is the WAL.
- Apply runs on its own thread. Each run of entries is one batch, preceded
  by one multi-get of every key the run touches.
- The store syncs every 100 ms and reports its durably applied index.

Rules:
- a group's log is truncated only up to that index, and never past
  unflushed inline bytes (E8);
- a snapshot is durable in the state store before the log is reset to it;
- a restart replays the committed entries after the applied index;
- a state behind the start of its log refuses to start.

Phase F6.

**E6. Hosts subscribe; they are not learners.** A host follows a cell from
any of its replicas, because followers apply committed entries too. It keeps
one multiplexed stream per (host, volseqd node). Why not learners:
- a learner joining or leaving is a membership change in every cell it
  follows;
- a learner needs a durable log of its own;
- the leader alone would feed every learner.

Followers replace the "~5 relays" up to ~1,000 hosts. At 300 hosts the
gitdir's 50 MB/s splits over 3 replicas, ≈17 MB/s each (*derived*). Two
rules:
- **Lag cap.** A subscriber more than 256 batches or 64 MiB behind is dropped.
  It resubscribes from the cell's last checkpoint plus the log tail
  (ReadRange). Log truncation is gated on the checkpoint seq only, never on a
  subscriber cursor. This replaces "min(checkpoint seq, slowest cursor)",
  under which one partitioned host could pin a hot cell's log.
- **Monotonic per host.** A resubscribe names the host's applied seq. A
  replica behind it waits ≤1 s for its apply to pass it, or else refuses, and
  the host tries another. A host never applies an older state than one it
  already served.

These rules hold for the F2 host-pull streams on the Postgres sequencer too:
drive-log partitions drop when a checkpoint covers them, not when the last
cursor passes. Phases F2 (rules) and F6 (followers). Gate: a host partitioned
for 30 min leaves no retained log beyond the checkpoint bound, and on rejoin
it resyncs with 0 regressions in its served seq.

**E7. An incarnation ends only by a tombstone.**
- Every op names (cell, incarnation), and the state machine refuses ops for
  any other.
- An incarnation ends only through a tombstone entry in its own log (cell
  delete), never by a timeout.
- A new incarnation starts on recreate, or when an operator recovers from a
  checkpoint after a majority was lost. It is never automatic.
- A node's Raft identity is its log-store id. A node that lost its disk
  rejoins as a new id.
- A node restored from an older copy of its disk must never start, because it
  would forget votes and acknowledgements. volseqd refuses a log store whose
  (store id, last persisted index) is behind the one recorded for it, and
  refuses a store id that another address registered live.

This is the sequencer-side counterpart of the writer epochs (replica, epoch,
boot), which stay as they are. Phase F6.

**E8. Durable in two places, no third.**
- A byte is durable either inline in the replicated log (≤64 KiB here, ≤4 KiB
  in `shared-volumes.md` §4.4), or as chunks fsynced on two L2 nodes until a
  checkpoint in S3 covers them.
- The writer's L1 is a cache, never the durable copy. That changes `peer`
  from "chunks on writer L1 + L2" to "two L2 nodes", the same journal as
  `shared-volumes.md` §4.4 and its milestone A: one component.
- Inline bytes pin log truncation until a checkpoint covers them. Each cell
  is capped at 64 MiB of pinned inline bytes and min(4 GiB, 60 s) of journal.
  Past the cap, producers stage by reference first, then get M0's
  proportional backpressure.

This replaces "an S3 outage hour at peak ≈ 300 GB on sequencer NVMe" with a
bound per cell. Phases F2 (`peer` definition) and F6. Gate: power off the
writer's host mid-write, then lose one L2 node, and 0 acked fsyncs are lost.

**E9. Names that are not content addresses are never reused.**
- Per-node packs (F4) and checkpoint images and indexes get keys
  `<prefix>/<128-bit random hex>-<upload gen>`. The random part comes first,
  so deletes spread over prefixes.
- The cell state machine accepts a reference to a pack only if the pack's
  generation is at least the cell's upload generation − 2. A publish older
  than that is refused as stale, and is copied in the store under the
  current generation and proposed again.
- A sweep deletes a pack only when all three hold:
  1. the live cell manifest does not name it, and its generation is out of
     the window;
  2. the last checkpoint commit does not name it;
  3. it has gone unnamed for 6 h by the object store's clock (the
     LastModified of the sweep record).

These are facts about the log. A skewed or lagging sweeper can delay a
delete, but never remove a file that something names. Content-addressed
chunks in the org store keep today's protocol: trash quarantine, refresh on a
dedup hit, `TrashWireVersion` and the 48 h floor
(`hosts/host-agent/internal/cas/upload.go:52-110`), because dedup across
cells needs content addresses. Packs are cell-local and need none of it.
Phase F4. Gate: the sweep runs every 5 min during the swarm ladder with
`sweep_retention` cut to 1 min, and 0 reads of a missing pack.

**E10. Maintenance is correct without its lease.**
- Every checkpoint, pack merge and compaction lands as one compare-and-swap
  entry in the cell log. A merge or compaction removes and adds against the
  manifest version it read; a checkpoint commits against (incarnation, base
  seq).
- The checkpointer lease and the maintenance lease only stop two nodes doing
  the same work. Two at once waste a merge and never lose data.
- The node doing the work keeps its inputs marked in flight until its own
  applied state shows the swap.

This covers "any replica becomes checkpointer" and the gitdir maintenance
owner. Checkpoint timing: each one fires at a random point between "the cell
went quiet", "1000 entries" and the bound (5 s for multi-writer cells, 60 s
for worktree cells), with ≤8 running at once per node, so a restart or a
leader change does not burst S3. Phase F3 (rule), F6 (on volseqd). Gate: two
checkpointers forced on one cell for 10 min, and its Merkle digests are
equal.

**E11. Object-store manners.**
- ≤64 concurrent S3 requests per node. Uncapped bursts of TLS connects time
  out.
- Deletes in bulk requests of 200 keys, 200 ms apart (S3 throttles bursts of
  deletes against one prefix with `503 SlowDown`).
- Retry 405 like a 5xx (Scaleway, `shared-volumes.md` §4.4).
- An `AbortIncompleteMultipartUpload` lifecycle rule on the bucket.

Phase F2.

**E12. Proven with Jepsen + Elle + LazyFS.** The suite checks recorded
histories, not only end-state invariants.
- gitdir refs: each branch is a list (its first-parent chain), a commit
  appends to it, and `for-each-ref` reads every list. Elle checks reads that
  take a lock or a read barrier as `:strict-serializable`, and unlocked reads
  per host as `:strong-session-serializable`.
- Append class: each `O_APPEND` record is a list append to its file (Elle
  list-append).
- Lock class: a counter incremented under `x.lock` equals the number of
  increments.

Faults:
- partitions between volseqd nodes: one node alone, majority and minority,
  ring, bridge;
- a host that can reach only a lagging replica;
- SIGKILL of volseqd nodes and hosts on LazyFS, so that a kill also drops
  unsynced writes. This is the only honest test of "RPO 0 for acked fsync";
  a plain `kill -9` keeps the page cache;
- SIGSTOP of a cell's leader;
- kill and pause of vold.

Phases F3 (against the Postgres sequencer, with LazyFS under the vold
journal) and F6 (volseqd). Gate: 0 Elle anomalies, 0 lost acked writes.

**Not taken.**
- Every node voting in every group.
- Node registry and membership in S3: the control plane holds them, and
  neither is on the F6 data path.
- Enroute as a component: no on-disk `.git`, one contributor, v0.3.0.

## Git and worktrees

**Layout.** `/work/<repo>/.git` is the gitdir cell. Each worktree is a cell
whose admin dir `.git/worktrees/<n>/` (HEAD, index, ORIG_HEAD, logs/HEAD,
rebase/sequencer state, refs/bisect, refs/worktree) is routed by the Hub's
mount table into the worktree cell. Index and HEAD churn never touch the shared
cell. The shared cell sees objects, refs, packed-refs, config, reflogs.

**Why git is correct across 300 nodes without a worktree lease.** git
serializes every ref, config and index update with `lockfile.c`:
`O_CREAT|O_EXCL` on `X.lock`, write, `rename(X.lock, X)`. The Hub makes these
three calls strong inside any `.git`:

1. `create X.lock O_EXCL` → Lock(cell, X). The reply carries `latestSeq(X)`;
   the node applies up to it before the create returns, so git's read of `X`
   under its lock is current. Real contention answers `EEXIST`, which git
   already retries or reports ("cannot lock ref"), exactly as on one machine.
   A lock held idle by another node is transferred: revoke → flush → grant.
2. `rename(X.lock, X)` → producer drain (every earlier op from this node is
   sequenced first, so objects land before the ref naming them), then a
   synchronous sequenced publish-and-release. Returns after `peer`.
3. `unlink(X.lock)` → release.

There are no read leases: unlocked readers (`git log`, `for-each-ref`) are
prefix-consistent, and any stale read that leads to a write is caught when the
write takes its lock. Per-ref CAS falls out of git's own check under the lock,
so a lost ref update is impossible; the worst case is git's normal error.
A node that dies holding a lock: lease expires at 10 s, the sequencer removes
the `*.lock` it created and logs `lock_broken_node_lost`.

**Operations.**

| Operation | Across nodes |
|---|---|
| `git commit` | objects (immutable) + index lock (worktree cell, local owner) + ref lock/publish + reflog append. +~5–10 ms vs local *derived* (2 strong ops at 1–3 ms in region; F2–F5 Postgres path ~20–60 ms) |
| Two agents, same ref | one gets `EEXIST` / "cannot lock ref"; no lost update |
| `fetch`, clone | packs stream by reference (chunks), receivers hydrate ranges on mmap/read; `refs/remotes/*`, `FETCH_HEAD` take locks |
| `push` | network only, unchanged |
| `git worktree add` | works raw: creates admin dir + checkout as writes in the gitdir/workspace cell (correct, per-file stream; uses `jump` past 5k ops or 64 MiB in 2 s) |
| `pt wt add` / `ptxp worktree create` / `pnpm worktree create` | new worktree cell as a **fork of a checkout image** keyed by (repo, tree sha), then `git read-tree`/refresh; 20k files in ≤2 s, no write storm; the admin dir is routed in |
| `git worktree move` | API cell rename. A plain `mv` across cells returns `EXDEV` (tools fall back to copy) |
| Branch checked out elsewhere | git reads other worktrees' HEAD through the mount table; prefix-consistent |
| `gc`, `repack`, `prune`, `pack-refs` | `gc.auto=0`, `maintenance.auto=false` on shared repos; one maintenance owner (the gitdir cell's checkpointer host) runs `git maintenance run --task=loose-objects,incremental-repack,commit-graph,pack-refs` hourly under `gc.pid` (lock class). Its deletes are the only deletes the immutable class accepts. A pack deleted under another node's mmap keeps working (host holds the inode) |
| `git status` | `core.fsmonitor=pt-fsmonitor` (protocol v2, answered from the Hub's per-cell change journal, token `<cell>:<seq>:<boot>`), `core.untrackedCache=true`, `feature.manyFiles=true`. Cost is O(changed paths) |
| Shared-ref lands (`main`) | land service (F7): server-side `git merge-tree --write-tree` against the gitdir, batched lock+publish onto the shared ref, so 10k agents do not retry-storm `main` |

Repo config written by `ptxp` at clone/migration:
`core.fsmonitor=/opt/pt/bin/pt-fsmonitor`, `core.untrackedCache=true`,
`feature.manyFiles=true`, `index.threads=true`, `core.preloadIndex=true`,
`gc.auto=0`, `maintenance.auto=false`, `fetch.writeCommitGraph=false`,
`core.refStorage=files` (reftable compacts by deleting tables; unsupported).

**The PTXP worktree lease** becomes UX and a speed hint: `ptxp` shows who is
in a worktree, and the holder node gets long attr caching and checkpoint
ownership. It is no longer the safety mechanism. Two boxes in one worktree on
different nodes behave like two terminals on one laptop for git, and per-file
LWW + conflict copies for source edits.

**Not guaranteed.** Tools that rewrite git control files without lock files,
concurrently from two nodes, get sequenced LWW. libgit2 and jgit use `.lock`
files; isomorphic-git and IDE libraries are in the test matrix. A ref drift
audit (vold diffs each node's refs against the log every 60 s) alerts on any
mismatch.

## File watching across boxes

Today inotify in a guest fires only for that guest's own writes. Fix, no
kernel patch required:

1. invm-agent scans `/proc/*/fdinfo` of inotify fds every 250 ms and sends the
   watch set (ino list on the nodefs mount) on the relay control channel.
2. The Hub's WatchRouter sends `EVT(ino, name, kind)` only to sessions whose
   watch set covers the inode or its parent. Sources: other guests on the node
   (already published as evInode/evEntry) and remote applies (Hub.Changed).
3. The guest replays each event as `setxattr(path, "user.pt.notify")` (on the
   parent dir for a delete) through the FUSE mount; the Hub swallows it. The
   guest kernel fires a real `IN_ATTRIB`, which chokidar (vite), watchpack
   (next/webpack), @parcel/watcher, watchman, `tsc --watch`, `fs.watch` and
   watchdog treat as a change.
4. Optional `pt_fsnotify.ko` on the existing pt-kmod disk gives exact
   `IN_MODIFY`/`CREATE`/`DELETE`/`MOVED` masks.

Events are at-least-once and coalesced. A paused guest gets one "rescan root"
event on resume. Missing an event never means stale data: the next stat/open
is validated as today.

## Performance

**Holder attr caching.** The node that owns a worktree cell (all ops since the
last checkpoint came from it) gets entry/attr timeouts of 30 s for that cell;
every write to a path a holder cached is invalidated synchronously by the Hub
before it is acked. An overflowed invalidation queue (`Session.Dropped > 0`)
bumps the session generation, so every nodeid answers `ESTALE` and the guest
re-walks: correct, at a cost to warmth. Other sessions keep timeout 0.
Immutable-class paths cache 60 s everywhere.

**Dependency layers.** `node_modules` for a lockfile is an immutable erofs
image keyed by sha256(lockfile, package-manager version, node ABI/platform,
install-script and patch shas), stored as format-2 chunks, assembled once per
host into L1, mounted read-only as an overlay lower under the node-class
upper. A matching `pnpm install` is a no-op; one page-cache copy per host. A
changed lockfile installs into the upper and publishes a new layer
asynchronously. `copy_file_range` (FUSE_COPY_FILE_RANGE) is a recipe copy, so
`cp`, `fs.copyFile` and pnpm's copy fallback share chunks.

**Opt-in exclusive mode.** If the F1 bench shows a build-heavy owner box above
1.5× local even with the above, a worktree cell can be mounted as a guest block
device on its owner (native ext4, today's private-mount path), with other boxes
reading its last checkpoint. Off by default; it gives up live sharing.

**Targets** (local = same box on local ext4; suna/platinum-class repo,
20k–100k tracked files):

| Metric | Target | Derivation |
|---|---|---|
| Same-node write → peer read | p50 ≤3 ms, p99 ≤15 ms | measured P1d 2.8–3.1 / 9.9–14.5 ms; path unchanged |
| Cross-node write-close → visible, small file | p50 ≤30 ms, p99 ≤250 ms | debounce 1–5 + group window 5 + txn/quorum 1–3 + stream 1–2 + apply 1–2 ≈ 10–17 ms; P3 measured 15.7–16.8 ms p50 |
| Cross-node, large file (≤64 MiB) | p50 ≤400 ms | chunk staging + L2 fetch at ~1 GB/s |
| `fsync` (`peer`) | p50 ≤5 ms, p99 ≤20 ms (Postgres); p50 ≤1.5, p99 ≤4 ms (volseqd) | Postgres statement ~1 ms × group commit; raft NVMe fsync 0.1–0.3 ms + 2 in-region RTT |
| Lock acquire (held locally) | ≤0.5 ms | host `O_EXCL` |
| Lock transfer from idle holder | p50 ≤15 ms, p99 ≤60 ms | 2 RTT to sequencer + holder drain + one window |
| Lock publish (rename) | p50 ≤10 ms, p99 ≤50 ms | drain + one sequenced write at `peer` |
| `git status` warm, holder, fsmonitor | ≤1.2× local | 10–100 changed paths × 65 µs + index read from page cache |
| `git status` cold / non-holder, fsmonitor | ≤3 s / ≤2.5× local | 100k lstat × 65 µs ÷ 8 preload threads ≈ 0.8 s + lazy dir blocks |
| `pnpm install`, layer hit | ≤2 s | layer mount + `.modules.yaml` match |
| `pnpm install`, changed lockfile | ≤1.5× local, else C4 moves box-local | ~100k links × 0.3–0.45 ms ÷ 16 ≈ +2–3 s on local 3–5 s |
| `tsc --noEmit` warm | ≤1.2× local | KEEP_CACHE page cache after first open |
| Dev server start | ≤1.3× local | watch setup is guest-local |
| HMR from another box: same node / other node | p50 ≤10 ms / ≤50 ms | visibility + 0.1 ms setxattr round trip |
| `pt wt add`, 20k files | ≤2 s | fork of cached checkout image (~1 s) + index refresh |
| Cell cold attach on a new host | ≤300 ms | measured 155–318 ms |
| Sequencer failover stall | ≤7 s (Postgres shard lease), ≤3 s (raft) | lease TTL 5 s + reload; raft election ~1 s |
| Merge queue depth, healthy cells | 0 | no side commits |

## Scale math

*Derived; F0's census replaces the inputs.* N = 10,000 agents, H = 300 hosts
(≈33/host; 157 at full packing). Participants are replicas (≤ one per cell per
host), never boxes; attachment rows (10k) get no fan-out.

**Per active agent:** 1 source edit / 10 s (own worktree cell), 1 commit /
3 min (~11 objects + 1 ref lock/publish + 1 reflog append + index lock in its
cell ≈ 15 ops, ~10 shared), session JSONL append ~1/s (home, append class),
`git status` / 30 s (index refresh, own cell), ~0.05/s misc home writes.
Builds and installs are node class: 0 ops.

| Stream | Rate | Fan-out | Load |
|---|---|---|---|
| gitdir cell | 10k ÷ 180 s × 10 ≈ 560 ops/s; ~56 lock publishes/s | all 300 hosts | 560 × 300 × ~300 B ≈ 50 MB/s from the sequencer tier, via ~5 relays; ≈0.17 MB/s per host |
| home cell, appends | 10k/s raw → ~3.3k rows/s after 50 ms coalescing per path | owner node + subscribers of that session file (size/vid notice to the rest) | ~2× |
| home cell, other | ~500 ops/s | all hosts | ~0.5 MB/s fleet per host-side share, trivial |
| worktree cells | 10k × ~0.2 ops/s ≈ 2k ops/s over 10k cells | owner + ~1 viewer | ~4k deliveries/s |
| **Team total** | **~6.4k ops/s steady**, burst 50k (mass `worktree add` uses fork/`jump`, not per-file) | | |

**Sequencer.** Postgres phase: 5 ms group commit → ≤200 txns/s per cell
regardless of op rate; ~6.4k rows/s per team at ~1 KiB inline ≈ 6–10 MB/s WAL.
One team fits; several 10k teams per region, or a far database, do not. Hence
volseqd: one Raft group per cell (E1), ≈10–12k groups per team over 3–5 cache
nodes, ≥150k ops/s, ≥20× headroom. At most ~40% of groups tick at once
(worktree cells quiet between ops, E4); their heartbeats travel coalesced, one
per peer pair per tick (E3). Log retained before checkpoint: 5 min × 6.4k ×
1.7 KB ≈ 3 GB. During an S3 outage each cell is capped (64 MiB pinned inline,
min(4 GiB, 60 s) journal, E8), so a peak hour no longer means ≈300 GB of
sequencer NVMe: writers get backpressure instead.

**Fan-out.** Hosts pull one multiplexed stream per volseqd node, from any
replica of the cells they follow (E6). Each replica encodes a cell batch once
(zstd) and writes the same bytes to every subscriber. Adaptive window: 20 ms
for receivers with nothing urgent, flush at once for lock publishes. The
gitdir's 50 MB/s is split over 3 replicas, ≈17 MB/s each; 300 hosts × 50
frames/s = 15k frame writes/s per node (*derived*). Relays come back only past
~1,000 hosts. Today's design needs 560 × 299 ≈ 170k HTTPS pushes/s from one
Bun process for the gitdir alone.

**Checkpoints.** Worktree cells: owner block commit every 60 s while dirty,
batched per host (`POST /v1/vol/commits:batch`, one transaction per host per
5 s) → ~60 Postgres txns/s; objects of all cells on a host per minute in one
pack + one manifest → 300 × 2 ÷ 60 ≈ 10 S3 PUT/s. Multi-writer cells (gitdir,
home, workspace): one checkpointer per cell applying log → image every 5 s, a
fast append (it is the only head writer): 17,280 commits/day per cell, thinned
by the existing 10-minute buckets. Today: ~2,000 side commits/s offered into a
merge that does tens/s, ~170M side-commit rows/day.

**Placement.** placeReplica per cell serializes on one advisory lock: 300
placements × ~5 ms (after `mayReplicateOn` is one query) ≈ 1.5 s. 10k
`share.attach` at ~10 ms CP time ≈ 100 s of CP time across a burst; measured
in the Burst bench.

**Storage.** Worktree cells fork from cached checkouts: ~50 MB unique each →
~500 GB; objects shared in the gitdir; format 2 measured 37× logical/stored for
10 sessions. Host NVMe: ~64 worktrees × 200 MB × 30% hydrated + node store and
layers ≈ 10–20 GB per host. Dep layers: one 300 MB working set per host instead
of 64 guest copies.

**Cost per agent-month** *derived*: volseqd 3 × €250 ≈ €0.08; relays on
existing L2 nodes ≈ €0.02; S3 storage + requests ≈ €0.01. ≈ €0.10–0.15; bar
≤ €0.25. For 1 user × 6 sessions: one node, ~3 ops/s, no cross-node traffic
beyond durability.

## Failure modes

| Failure | Behaviour | Recovery / bound |
|---|---|---|
| Box crash | its session ends; captured ops are submitted; locks drop after Linger 60 s or on VM destroy | as local crash |
| Host loss | acked ops are in the log, chunks on two L2 nodes (E8); unsequenced ops (~10–50 ms, plus files open and never closed) lost; node-class outputs lost by design | its cells re-home after lease TTL 10 s from checkpoint + log; RTO ≤15 s per cell; stale `*.lock` broken and logged |
| Host partitioned from sequencer | same-node POSIX continues; lock-class writes `EIO` after validity; shared ops queue | on rejoin, stale-epoch ops become conflict copies, never silent loss; append ops past a lost owner lease become `x.jsonl (offline <node>)` |
| Sequencer shard / raft leader loss | shared ops queue in producers (20k ops / 64 MiB per cell); lock ops and `fsync` block | ≤7 s (Postgres lease) / ≤3 s (raft); two owners cannot fork the order (term checked in the txn) |
| Sequencer tier down, or Postgres down (F2–F5) | **degraded**: nodes journal on NVMe, `fsync` acks on the node journal, attachment marked `degraded`, PTXP shows it; replicas side-commit into today's merge (P2) | replay with original (epoch, clientSeq) on recovery; contested ops → conflict copies |
| Control plane down (F6+) | data path (Hub, volseqd, L2, S3) does not need it; new attaches and cells stop | log retained longer (~30 GB/h steady) |
| L2 node loss | the second copy covers it; un-checkpointed chunks are re-replicated to another L2 node; writers re-stage | big-file `fsync` falls back to a sync S3 PUT (+50–150 ms) until two L2 copies are possible again |
| S3 slow or down | checkpoints queue; each cell's pinned inline bytes and journal grow to their caps (E8), then that cell's writers get backpressure | alert at 50% of a cell's cap; no node-wide log budget to exhaust |
| Checkpointer host loss | that cell's log keeps growing up to its cap | any replica becomes checkpointer; checkpoints are CAS entries, so two at once are safe (E10); truncation is gated on the checkpoint seq only (E6) |
| Subscriber lags or is partitioned | it is dropped past 256 batches or 64 MiB behind; the log is not held for it | resubscribe from checkpoint + tail, from any replica not behind its applied seq (E6) |
| One cell's checkpointer stuck | only that cell's log grows (one group per cell, E1) | other cells unaffected; alert at 50% of its cap |
| volseqd node restored from an old disk copy | refused at start (store id and last persisted index behind the record, E7) | rejoin as a new store id; Raft catches it up |
| vold daemon handoff (host roll) | relays end with `ENOTCONN` and remount (as today); leases survive (replica epoch unchanged); in-flight publish retried by op id | F7: pass FUSE fds over SCM_RIGHTS so relays survive |
| Missed or overflowed invalidations | generation bump → `ESTALE` re-walk | correctness kept |
| Poison op | rejected at Submit (path limits, class rules) | apply failure marks the cell `diverged`, reopens from checkpoint + log |
| Replica divergence | per-directory Merkle digests at each checkpoint seq, compared between nodes and the checkpointer | mismatch pages and reopens the cell |
| Policy misclassification | a control file in shared LWW races as today | bench flags any conflict copy under `.git` or other control dirs as a policy bug |
| Runaway agent (`rm -rf`, create storm) | per-attachment op-rate buckets by tier, per-cell inode quota | undo through history / restore |

Every new piece has a kill switch that falls back to shipped, measured code:
stream off → P2 side commits; classes off → shared LWW; cells off → one
workspace volume; volseqd off → Postgres sequencer.

## Changes per component

| Component | Change | Reused as is |
|---|---|---|
| **nodefs Hub** (`hosts/host-agent/internal/nodefs`, in vold) | mount table of cell roots (RESOLVE_NO_XDEV relaxed only at registered cell roots); **OpCapture** of every mutating FUSE op (CREATE, WRITE off/len, SETATTR, TRUNCATE, UNLINK, RMDIR, RENAME(2), LINK, SYMLINK, SETXATTR, MKDIR, FALLOCATE, COPY_FILE_RANGE) with per-inode coalescing; **StrongOps** for `.git` lock protocol; class trie; per-box redirect; WatchRouter; ChangeJournal (1M entries/cell, overflow = "everything changed"); holder attr timeouts + generation bump; FSYNC waits for `peer`; range hydration of placeholders | sessions, exactly-once frames, openat2 confinement, guard_linux, fairness, O_APPEND handling, OFD locks, open-time stamp validation, notify groups |
| **vold** | replica per (cell, host); placeholder state (vold-only) + commit invariant; owner checkpoint (fast append, a CAS entry, E10) and per-host batched commits; per-node packs under never-reused `<random>-<gen>` keys (E9); `peer` stages chunks on two L2 nodes, L1 is cache only (E8); ≤64 concurrent S3 requests (E11); `jump` (swap a cell to a block commit under the mount, as pull/sync does); dep-layer assembly into L1; lease client with batched renew; incremental `adopt.json` (PR #1746 follow-up, prerequisite) | ublk + epoch overlays, freezeSwitch, commitEpoch delta index build, L1/L2/S3 read path, fast-ack bookkeeping |
| **volseq** (producer/applier) | input from OpCapture, not observe + re-read; ops put (inline ≤64 KiB or by-ref recipe), del, mv (incl. trees), link, symlink, chmod/chown, append, lock/publish/release, jump; producer drain before strong ops; applier installs sequencer conflict decisions and placeholders; transport: pull stream that resubscribes with its applied seq and never applies an older state (E6) | dedupe keys (replica, epoch, boot, clientSeq), guarded apply over exact base, AdoptEntry, cursor keyed by boot id, Hub.Changed |
| **volimg** | sequencing function (R1–R12 + KeepBoth, append, keyed-JSON) in Go, property-tested against `mergeModel.ts`; pack format gains index pages as members | format 2 FastCDC/packs/recipes/ranged reads, merge planner, pt-volfs (checkpointer apply) |
| **invm-agent** | watch-set scanner + event replay; `pt-fsmonitor` binary; system gitconfig for `/work`; `pt wt add`; dep-layer resolver and publisher; box-class bind mounts | nodefsrelay, FS_IMMUTABLE seal, reconnect window |
| **guest kernel** | optional `pt_fsnotify.ko` on the pt-kmod disk | Platinum 6.8 guest kernel |
| **API** (`apps/api/src/vol`) | `volume_cells` (workspace mount table, kind, owner host, lease epoch, seq group, checkpoint seq), `volumes.fs_policy`, `volume_path_leases`, `layers`, `seq_terms`; sequencer sharding + group commit in `seqStream.ts`; `seqPump` → host-pull stream server; sequencer conflict decisions instead of "contested, never served"; checkpoint commit kind with log seq; `POST /v1/vol/commits:batch`; drive-log partition by (cell hash, hour), drop instead of DELETE once a checkpoint covers it, never held for a cursor (E6); per-cell upload generation and the three-condition pack sweep with paced bulk deletes (E9, E11); held-recipe GC roots; remove or paginate LIMITs with stable ORDER BY; `mayReplicateOn` as one query; land service + upstream mirror (F7) | submitCommit fast append, commit.json, retention, tags, sweep safety rules (48 h floor, trash, mtime), fenceDecision, epochs, vol_v gating, org override chains |
| **Scheduler / placement** | affinity: cell owner host first (an agent lands where its worktree is, or the worktree's ownership moves with it), then home/gitdir replica hosts, then capacity; per-cell owner lookup replaces `volumeAffinityHosts` LIMIT 64 | soft preference model, replica cap as a hint, P7 moves + rebalancer (toward cell owners) |
| **volseqd** (new, F6, `hosts/`) | Go, etcd-io/raft, one group per cell (E1) on one engine per node: shared log store with group commit (E2), batched per-peer transport with coalesced heartbeats (E3), quiet groups and wake frames (E4), Pebble state store without its own WAL on a separate apply thread (E5), follower-served subscriptions with lag cap and per-host monotonic resubscribe (E6), incarnations and store-id fencing (E7), per-cell inline and journal caps (E8); path index, lock table, dedupe, ReadRange catch-up | regionalcache auth and handoff, :18048 channel identity |
| **ptxp** | worktree create/open/close via cells; `ptxp who`; repo defaults; bench suites below; state-model table replaced by the layout above | |

New `vol_v` steps: 12 OpCapture + full op set, 13 classes + locks,
14 cells, 15 pull streams, 16 volseqd. New flags, each with an org override
chained after `volSeqStream`: `flags.vol_fs_classes`, `flags.vol_fs_cells`,
`flags.vol_dep_layers`, `flags.vol_seqd`.

Retired for cell volumes only (kept for git-mode and drive-mode block volumes
and private mounts): merge FIFO on the hot path, driveSync fan-out,
leader-push seqPump, replica logapply, flush-gap pacing, `volLogNeverFast`,
InlineMax as a limit. Dropped: the dead `volume_write_leases` idea.

## Phases

Each phase ships behind its flag, has a kill switch, and is promoted
Development → Staging → Production only on a green bench for the exact SHA.
No lane is called live from flag state. Production flag changes need the
author's go-ahead.

| Phase | Ships | Gate (bench) | Effort |
|---|---|---|---|
| **F0 Measure and unclip** | FS-op census of real Claude Code/Codex + deterministic agent (eBPF in guest + Hub counters, by class); remove/paginate LIMITs; `mayReplicateOn` one query; incremental `adopt.json`; group commit in `sequenceStream`; host simulator (one process = K fake hosts speaking replica/stream/commit protocols); baselines; take existing node share (P1d/P2/P3/P7) through Development and Staging | census within 3× of the scale-math inputs, or re-scope; `baselines.json` filled per lane; sequencer ≥200 txns/s per volume; 300 simulated hosts run; existing swarm green on Staging | 3–4 eng-wk |
| **F1 Same-node product** | watch replay; `pt-fsmonitor` + ChangeJournal; holder attr caching; box/node classes + per-box SQLite redirect; repo git config | 6 sessions on one node: git status, tsc, dev start ≤1.5× local; HMR from another box p50 ≤10 ms; 0 missed watch events in 10k changes; no same-node regression | 4 eng-wk |
| **F2 Capture and stream everything** | OpCapture; full op set incl. `.git`, links, renames, big files by reference; placeholders + commit invariant; sequencer decides conflicts; host-pull streams with lag cap, checkpoint resync and per-host monotonic seq (E6); `peer` on two L2 nodes (E8); S3 manners (E11) | xnode gate on 10 hosts: cross-node p50 ≤30 ms, p99 ≤250 ms; 0 lost, 0 duplicated; conflict copies = contested writes; 1 GB pack visible cross-node by range; host partitioned 30 min retains no log past the checkpoint bound and resyncs with 0 seq regressions | 6–8 eng-wk |
| **F3 Classes and git** | TLA+/P model of locks, drain, fencing first; fs_policy presets; lock class; append; keyed-JSON; immutable; single-node SQLite; checkpointer for multi-writer cells as CAS entries (E10); replicas stop side-committing; maintenance owner; Jepsen + Elle + LazyFS harness against the Postgres sequencer (E12) | git consistency suite (below) 0 violations on 2 and 10 hosts incl. chaos; 0 Elle anomalies; merge queue depth 0; lock publish p50 ≤60 ms on the Postgres path; two forced checkpointers 10 min, equal Merkle digests | 7–9 eng-wk |
| **F4 Worktree cells** | `volume_cells`, admin-dir routing, `pt wt add` from cached checkout images, owner checkpoints batched per host, per-node packs under never-reused names with the generation window and three-condition sweep (E9), `jump`, cell subscriptions, owner-first placement, Merkle digests | `pt wt add` ≤2 s for 20k files; 640 agents on 10 hosts and 2,000 on ~32 meet visibility gates; ≤200 Postgres txns/s; ≤1k S3 PUT/s; sweep at 5 min with 1 min retention, 0 reads of a missing pack | 5–6 eng-wk |
| **F5 Dependency layers** (parallel to F2–F4) | erofs layer builder, resolver, publisher; overlay with node-class upper; recipe `copy_file_range` | install on layer hit ≤2 s; `rm -rf node_modules && pnpm install` correct; layer storage ≤1.2× unique | 4 eng-wk |
| **F6 volseqd** | the engine E1–E8 and E10 on cache nodes: one group per cell, shared log store and group commit, batched transport, quiet groups, Pebble without WAL, follower-served subscriptions, incarnations and store-id fencing, per-cell caps; interest routing, degraded mode, group moves; Jepsen + Elle + LazyFS against volseqd (E12) | 10k emulated agents on 300 simulated + 20 real hosts: cross-node p99 ≤250 ms, fsync p99 ≤4 ms, fan-out within 2× of scale math; chaos RPO 0 for acked fsync on LazyFS; 10k idle groups on 3 nodes send 0 messages; fsyncs/s per node flat from 10 to 10k active groups; a 20k ops/s cell moves others' p99 ≤10%; 0 Elle anomalies | 9–11 eng-wk |
| **F7 Swarm features and rollout** | land service, upstream mirror, ref drift audit, SCM_RIGHTS fd handoff on vold roll, public docs per kind of file | 1,000+ real agents on 16+ hosts on Staging; 10k-agent run; per-lane receipts | 4–5 eng-wk |

Total ≈ 42–51 engineer-weeks (≈10–13 engineer-months; the 2026-11-04
amendment adds the Jepsen harness to F3 and the engine gates to F6), ≈5–6 calendar months
with 3 engineers (host/Go, sequencer/API, bench/guest). Critical path
F0 → F2 → F3 → F4 → F6. F1 and F5 deliver value to today's node share in the
first two months. The useful milestone (one user × 6 sessions native, a few
hundred agents with git correct across nodes) lands after F4 on the Postgres
sequencer; 10k needs F6.

**Start now: F0**, with F1's watch replay and fsmonitor prototypes in
parallel. F0 costs little, unblocks everything, and its census is a kill gate
for the hot-set assumptions above.

## Benchmark

`ptxp bench --suite workspace` (tools), `--suite swarm` (scale), new
`--suite gitfs` (git correctness) and `--suite fs10k` (all, at a host count).
Results are events per lane like every other bench; the hill-climb loop
tracks them; `verify/bench/baselines.json` gets real entries. Every run
records SHA, lane, flags, host versions and host count.

**Layouts compared** (workspace suite, suna and platinum): (a) local disk,
(b) today's node share + xnode + stream, (c) this design, (d) this design with
exclusive worktree mode. Default layout = fastest within 1.5× of (a).

| # | Scenario | Measures | Gate | Phase |
|---|---|---|---|---|
| 1 | Primitives, 64 boxes on one host | Hub ops/s (stat, create, link, read, write), same-node visibility, fsync, lock round trip, watch latency per watcher library, cold cell attach | ≥300k ops/s and ≥2 GB/s per host; targets table | F0, F1 |
| 2 | Tools | install (cold store, warm store, layer hit), git status (warm/cold, ±fsmonitor), typecheck, tests, dev start, HMR from same box / same node / other node, `pt wt add` vs `git worktree add`, commit/fetch | targets table | F1, F5 |
| 3 | Cross-node files | write-close → visible for 1 KiB, 64 KiB, 1 MiB, 64 MiB and `.git` paths; conflict copies vs contested writes | p50 ≤30 ms, p99 ≤250 ms; 0 lost, 0 duplicated, 0 bad copies | F2 |
| 4 | Git consistency (gitfs) | N agents per repo across nodes: commit on own branches, rebase, `update-ref refs/heads/shared <new> <old>` CAS, pack-refs, fetch from a local bare remote, worktree add/remove, scheduled maintenance. After: `git fsck --full` clean on every node; every ref resolves everywhere; every acked commit reachable; CAS successes = commits on the shared branch; failures only genuine lock contention. Also run on layout (b) to record its lost updates and packed-refs conflict copies | 0 violations at 10 and 50 hosts and under chaos | F3 |
| 5 | Shared home | N agents append sessions and memory into one home, rewrite `~/.claude.json`, use tool SQLite | 0 lost appends; resume on another node shows the latest tail; integrity_check ok; 0 conflict copies of JSON config | F3 |
| 6 | Swarm ladder | PTXP scenarios (fan-out, shared home, build farm, burst, long run) at 64/1, 640/10, 2,000/32 real; 10k as 2,500 boxes × 4 agent processes + emulated subscriber hosts to 300 | per-class op rates, visibility p50/p99/p99.9, sequencer txns/s and rows/s, frame writes/s, bytes per host, Postgres CPU/WAL, S3 PUT/s, hydration hit rates, checkpoint duration, merge queue depth (0), placement time for 10k attachments, € per agent-hour | F4, F6 |
| 7 | Chaos (during 4 and 6) | kill -9 vold and volseqd **on LazyFS** (unsynced writes lost too); power off a host, then lose one L2 node; kill the checkpointer host; force two checkpointers; kill sequencer owner, then 2 of 3 volseqd; SIGSTOP a cell's leader; pause Postgres 20 s; partition a host 30–60 s and 30 min; partition volseqd nodes (lone, majority/minority, ring, bridge); a host that reaches only a lagging replica; start a volseqd node from an old disk copy; L2 node loss; S3 +2 s and 15 min down; vold handoff; P7 move mid-write | RPO 0 for acked fsync; RTO per failure table; 0 git violations; 0 served-seq regressions per host; old-copy node refused; degraded banner shown and cleared | F3, F6 |
| 8 | Census | every swarm run re-measures the op mix by class | drift >3× from the model reopens scale math | all |
| 9 | Histories (Jepsen + Elle, E12) | gitdir branches as first-parent lists (strict-serializable under lock or barrier, strong-session per host unlocked); `O_APPEND` records as list appends; counter under `x.lock`; run under the faults of 7 | 0 Elle anomalies; every acked push and append present at the end; no read returns a value no client wrote | F3, F6 |
| 10 | Engine (E1–E4) | 10k idle groups on 3 nodes; 10 → 10k active groups at equal op rate; one cell at 20k ops/s beside 1k ordinary cells | 0 messages and 0 CPU idle; fsyncs/s per node flat; others' p99 moves ≤10% | F6 |

Invariant checker for 3–7: per-agent sequence ledger of every acked write
checked against the final checkpoints; Merkle digests equal on every node at
the final seq; every JSONL byte-identical to what its writer wrote.

## Rejected alternatives

- **Central metadata service on FoundationDB (PTFS, format 3):** best
  semantics, but a new distributed filesystem (70–90 eng-weeks plus FDB
  operations) that writes off P2/P3/P7; its delegation idea is kept as holder
  caching.
- **Git Fabric (object pool + refd + per-worktree overlays):** owned-ref
  write-behind loses acked commits on node loss, remote worktrees are proxied
  per op, and home stays on LWW lanes; its land service and mirror are kept.
- **Territories (exclusive worktrees + snapshots):** fastest, but other boxes
  see 60 s snapshots, which fails "10k agents on the same files"; kept as an
  opt-in mode and for dependency layers.
- **Cells with volseqd first:** best authority model, adopted as F4 and F6, but
  starting with a Raft service and 10k child volumes is the wrong first step.
- **virtio-fs:** wedged restores, the reason nodefs exists.
- **Keep the merge and add lanes (fanout plan D4):** parallel merges for
  disjoint subdirs still put every commit through head CAS and O(N) sync.
- **Cells hashed into 64–256 Raft groups** (this plan's first volseqd shape):
  truncation and leader load are per group, so one stuck or hot cell drags
  every cell hashed with it; replaced by one group per cell on a shared engine
  (E1–E4).
- **Enroute as our Git server or storage layer:** a Git remote over S3 with no
  on-disk `.git`, so it cannot serve a working copy; one contributor, v0.3.0,
  no SSH, no collection of unreachable objects. Its engine rules are taken
  (E1–E12).

## Open questions

1. Real op mix: commits, appends, installs and cross-worktree reads per agent
   (F0 census). Orchestrator agents that edit many worktrees could defeat the
   holder model.
2. Is the FUSE metadata tax (stat 65 µs, create ~30× native, no FUSE
   passthrough on 6.8) inside 1.5× for pnpm and cold `git status` with layers
   and fsmonitor, or does exclusive mode become the default for owner boxes?
3. Does `setxattr` replay fire every watcher we care about, and do any filter
   on `IN_CLOSE_WRITE` only? Is an unsigned `pt_fsnotify.ko` acceptable?
4. Cross-node `flock`/`fcntl`: promote to sequencer whole-file leases once a
   second node writes a file, or keep node-local and document it?
5. Bun throughput for the shard stream server in F2–F5, and whether volseqd
   should move ahead of F4 if F0 shows the Postgres ceiling below ~1k agents.
6. `packed-refs` with 10k branches (~1 MB rewrites, serialized) and ~3M loose
   objects/hour: maintenance cadence, and whether reftable support is worth a
   class of its own.
7. Session logs in a team home: one home cell with per-file subscriptions, or
   per-agent session cells?
8. Quotas and billing for 10k cells per workspace: count cells outside the
   25-volume org limit; attribute the shared base by cell, not to the oldest
   volume (`gc.ts:87-98`).
9. Mixed volumes: a private mount on a cell volume needs the merge; refuse it,
   or route it through the checkpointer?
10. Sequencer placement must stay in region; what is the latency budget if the
    database moves (PlanetScale)?
11. Quiet threshold and tick (E4): 2 s idle and coalesced 500 ms heartbeats
    are guesses; F0's census of per-cell op gaps sets them. Too short wastes
    elections on wake, too long keeps ~10k worktree groups ticking.
12. Inline size: 64 KiB here, 4 KiB in `shared-volumes.md` §4.4. One volseqd
    should have one cap. Larger inline saves an L2 round trip per file but
    multiplies log and fan-out bytes for the gitdir (every host subscribes).
13. Pack-level dedup (E9): a recipe in one cell referencing a chunk that lives
    only in another cell's pack would bypass the generation window. Keep
    cross-cell dedup in the content-addressed org store only, or let a cell
    pin another cell's pack?
