# Node share: one hot copy of a volume per compute node

Status: proposal, October 2026. Follows [volume-fanout-plan.md](volume-fanout-plan.md),
whose fixes brought child → parent visibility on one volume from p50 23 s to
~2 s. This document is about the next order of magnitude: milliseconds for
sandboxes on the same node.

## Why it is seconds today, even on one node

The blocks of a volume are already on the node (the host L1 cache is shared by
every mount). The files are not. Each sandbox mounts its own ext4 over its own
copy-on-write block device, and two kernels cannot share one read/write block
device: ext4 is not a cluster filesystem. So a child's write lives in the
child's filesystem until it is committed, logged on the control plane, fanned
out as a host command, picked up by the parent's host and applied into the
parent's guest file by file. Every hop is a control-plane round trip, the same
on one node as across two.

Milliseconds need one filesystem per node that every sandbox on that node
talks to at the file level.

## What we already learned (the virtio-fs era, #759 → #1268)

Platinum served shared volumes into guests through virtio-fs (virtiofsd,
vhost-user) for two months. The device itself, not JuiceFS behind it, caused:

- restores wedged: CH cannot snapshot a vhost-user handshake; a stale fs device aborts restore; prod resumes 36/38 → 1/13 once the share was hot-plugged (f4e8c6883);
- ghost PCI devices after `--restore`: 8/8 memory restores wedged (82b61ecfa);
- single-connection virtiofsd killing CH at boot (1eba0b0c6, c97d7aea4), starvation by builds (24035d8a1);
- D-state pileups on a degraded mount (1139 stuck processes in one guest, 3a7ad7bda);
- no `flock`/`fcntl` across guests: virtiofsd negotiates neither lock capability (511517d16);
- a symlink TOCTOU from guest to host paths (5c5b1f8e3).

Pause, resume, memory snapshots and cross-host resume are core to Platinum.
A design that adds a vhost-user device to a running VM repeats all of the
above. The node share therefore uses no new VM device.

## Design

```text
                       S3 (blocks, images, commits)  ◄── source of truth
                                  ▲
                    commit (one participant per node) │ lazy block fetch, prewarm
                                  │                    ▼
  node ┌──────────────────────────────────────────────────────────────────────┐
       │ vold: ONE read/write mount of volume V  (ublk + epochs, as today)    │
       │ host kernel ext4 at /var/platinum/vol/V/<gen>   ← the node replica   │
       │                                                                      │
       │ nodefs server (host-agent): file ops on the replica, per-guest       │
       │   channels over vsock, RESOLVE_BENEATH, per-node locks, O_APPEND,    │
       │   invalidation pushed to every guest that caches a path              │
       └───────▲──────────────────▲──────────────────▲───────────────────────┘
          vsock│             vsock│             vsock│   (existing per-VM channel)
       ┌───────┴──────┐  ┌────────┴─────┐  ┌─────────┴────┐
       │ parent VM    │  │ child VM     │  │ child VM     │
       │ FUSE /agents │  │ FUSE /out    │  │ FUSE /out    │   invm-agent serves
       │ (whole vol)  │  │ (children/a) │  │ (children/b) │   FUSE, no new device
       └──────────────┘  └──────────────┘  └──────────────┘
```

**The node replica.** For each (volume, node) with at least one share
attachment, vold opens one read/write mount of the head, exactly as it opens
a sandbox mount today (lazy 1 MiB blocks from L1 → L2 → S3, epochs, commits),
and the host kernel mounts it. A new node's cold start is opening the image and
faulting blocks (256 MiB read cold in ~0.8 s measured), plus an optional
prewarm of the volume's hot blocks.

**Into the guest: FUSE over vsock, not virtio-fs.** invm-agent mounts a FUSE
filesystem at the requested path and forwards each op over the guest's
existing vsock channel to the nodefs server on the host. Nothing is
hot-plugged into the VM, so there is no device for a snapshot to capture or a
restore to wedge on. Across pause, resume, snapshot and cross-host resume the
channel reconnects as invm-agent's channels already do, and handles are
re-walked by path (a node's replica of the same volume has the same paths, not
the same inode numbers). Expected cost per op: a FUSE round trip plus a vsock
round trip, tens of microseconds.

**Coherence on a node.** Every guest on the node reads and writes the same host
page cache. The server pushes `FUSE_NOTIFY_INVAL_*` to guests caching a path
another guest changed, so guests may cache attributes and data and still see a
sibling's write at once. `O_APPEND` writes go to the host fd with `O_APPEND`
(the server, not a client's cached size, picks the offset: the lost-append
class from the JuiceFS era cannot occur). `flock` and `fcntl` locks are held by
the server, so they work across sandboxes on the node.

**Subdirectories and read-only.** A subdir attachment is the server rooting
that channel at `children/<name>` with `openat2(RESOLVE_BENEATH)`; no sub_path
image is ever derived. A read-only attachment is a channel that refuses writes.

**Durability and versions.** The node replica is one mount on the control plane.
Commits freeze the host filesystem (FIFREEZE on the host mount: milliseconds,
no guest RPC, so the guest-freeze stall in volume-fanout-plan.md is gone),
upload as today, and move head. A guest `fsync` reaches the host ext4 and
schedules a commit, as a FLUSH does today. History, tags, restore, fork and
file access with no sandbox are unchanged.

**Across nodes.** Replicas on different nodes converge exactly as two mounts do
today (merge, per-file last-writer-wins, the drive change log, `volume.sync`),
but the participants are nodes, not sandboxes, and changes are applied into the
host filesystem directly instead of through each guest's agent. 40 children on
2 nodes are 2 sync participants, not 41. The semantics a user sees:

| Where | Visibility | Locks | Conflicts |
|---|---|---|---|
| same node | immediate (one filesystem) | `flock`, `fcntl` | POSIX |
| across nodes | ~1-2 s (change log), merge as backstop | none | per-file last writer wins |

**Colocation.** The scheduler places a sandbox that will use V on a node with a
live replica of V and room, and spills to a new node (one cold start) when none
has room:

- at create, from `volumes` or from a mount-free hint (`affinity: {volumes: ["results"]}`), so a caller that decides mount paths after boot still lands next to the data;
- on hot attach to a sandbox elsewhere: a replica opens on its node (cold start, always correct); with `move: true` the sandbox is instead paused and resumed on the replica's node (memory snapshot + cross-host resume, seconds of pause), which a vsock channel survives and a virtio-fs device would not;
- the rebalancer consolidates paused and stopped sandboxes onto their volumes' nodes.

True live migration (CH send/receive-migration, rootfs moving with it) is not
needed for any of this and stays out of scope until a workload needs zero-pause moves.

**Two modes, one volume.** `share: "node"` (this document) for data several
sandboxes use together; `share: "private"` (today's per-mount CoW ext4) for
heavy local I/O, builds, SQLite, where a native disk beats any FUSE path. A
volume can be attached both ways at once; both are commit participants.

## Plan

| Phase | What | Gate |
|---|---|---|
| P0 | Hop timestamps on today's path (commit, append, fan-out, pickup, apply); a nodefs spike: one host server, FUSE client in a guest, two guests on a dev host | same-node write → read p50 < 2 ms, p99 < 20 ms; pause/resume with a file open keeps working |
| P1 | Node replica in vold + nodefs server + invm-agent FUSE client, behind `share: "node"`; locks, `O_APPEND`, invalidation, RESOLVE_BENEATH, per-org channel auth by vsock CID | fan-out E2E on one node: p99 < 20 ms; fsx/locking/append torture; pause/resume/snapshot with open files |
| P2 | Control plane: `volume_node_replicas`, attachments without devices, one commit/sync participant per node, cross-node apply into the host filesystem | fan-out E2E across 2 nodes: same node < 20 ms, cross node p50 < 1.5 s |
| P3 | Placement: affinity at create, replica-on-attach, prewarm of hot blocks, spill to a new node | 200 children, 5 nodes: ≥ 90% land on a replica node; cold node attach < 3 s, warm < 200 ms |
| P4 | `move: true` (pause → resume on the replica's node), rebalancer consolidation | move < 5 s with files open; no lost writes |
| P5 | Default `share: "node"` for drive volumes attached by more than one sandbox | 3 consecutive clean E2E rounds in both modes on staging, then prod |

Rollout follows the release lanes: Development → Staging → Production, each
gated by the fan-out E2E (`verify/good-volumes/e2e/fanout/parent-children.ts`).

## Risks

- **FUSE metadata cost.** Small-file-heavy work (git, npm) is slower over any FUSE than on a local ext4; `share: "private"` stays for it. P0 measures it.
- **Host server as a new failure point.** It runs inside host-agent's restart handoff like vold; a server restart is a channel reconnect, never a guest hang (no D-state: the guest FUSE daemon answers `EIO`/retries on a timeout, it does not block forever).
- **Cross-node semantics stay eventual.** Same-node is strong; across nodes it is still per-file last-writer-wins. Placement makes the strong case the common one.
