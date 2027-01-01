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

## P0 results (October 2026)

The nodefs spike exists as a library with tests. It is not yet wired into
vold, the control plane or mount commands.

- Guest: `hosts/invm-agent/internal/nodefsrelay`. It mounts `fuse.nodefs`
  on the guest's own `/dev/fuse` and copies FUSE messages 1:1 to a
  `SOCK_SEQPACKET` socket, with 4 copiers per direction. Notifications get a
  writer of their own. A lost channel aborts the connection through fusectl,
  so callers get `ENOTCONN` and never hang.
- Host: `hosts/host-agent/internal/nodefs`. It runs on go-fuse v2.11.0
  (`fuse.NewServer` with the magic mountpoint `/dev/fd/N` serves a socket
  as-is, with splice and passthrough off). The node type is ours; file
  handles are go-fuse's `LoopbackFile`.
- Tests run the real relay against the real server over an `AF_UNIX`
  seqpacket socketpair (the same message semantics as vsock seqpacket) in a
  privileged container. They are `go test ./internal/nodefs/`
  (`NODEFS_BENCH=1` for the numbers) and `go test ./internal/nodefsrelay/`.
  Result: 18 + 4 tests, green 15× in a row and 5× under `-race`.

**What works, tested between two guests on one root:**

- write+close → open+read visibility: 0 stale reads in 2000 rounds, with
  same-size rewrites, growing files, rename-over and delete/recreate.
- `O_APPEND` from 8 writers across 2 guests: no lost or torn lines.
- `flock`, `F_GETLK`, `F_SETLK`, `F_SETLKW` conflict across guests.
- A vanished guest's locks are released.
- A read-only root refuses 12 kinds of change with `EROFS`.
- A subdir root survives a hostile raw-FUSE client: `..`, names containing
  `/`, walking or opening through symlinks, a directory swapped for a
  symlink, a bind mount under the root, device `MKNOD`, opening a FIFO,
  `LINK` of a forged nodeid.
- New files are owned by the calling guest uid.

**Numbers.** These come from Docker Desktop on an Apple-silicon Mac (arm64,
12 vCPU, kernel 6.10) over a unix socketpair, not vsock on a node, so treat
them as the transport-free cost:

| Measure (n = 2000 unless noted) | p50 | p99 |
|---|---|---|
| A write+close 200 B → B open+read sees it | 0.81 ms | 2.0–2.3 ms |
| B `stat` (file attrs never cached) | 66 µs | 110 µs |
| A create+write 200 B+close a new file | 0.43–0.48 ms | 0.7–1.4 ms |
| B open+read 1 MiB+close (n = 200) | 1.25 ms (~790 MiB/s) | 3.2–3.6 ms |
| B sequential read 64 MiB | ~1.8–1.9 GiB/s | |
| A sequential write 64 MiB | 0.55–0.93 GiB/s | |

The P0 gate is p50 < 2 ms and p99 < 20 ms, and both pass before vsock is
added. Against the host file system directly, small-file create is about
30× slower and stat goes from about 1 µs to about 65 µs. That is the FUSE
metadata cost the Risks section predicts; `share: "private"` stays for
git and npm.

**What P0 learned and fixed:**

- **Notification deadlock in the relay.** `FUSE_NOTIFY_INVAL_INODE` waits
  for the page lock of a READ in flight. With every copier blocked in a
  notification, that READ's reply could never be delivered. Notifications
  now get a writer of their own.
- **No `AUTO_INVAL_DATA`.** With file attrs uncached, it sent a GETATTR
  before every `read(2)`, which made 1 MiB reads take 8 ms instead of
  1 ms. Close-to-open holds without it.
- **Inode numbers are recycled at once.** go-fuse merges nodes by
  (ino, gen), so the node's generation is the inode's birth time.
- **go-fuse substitutes handles.** For a GETATTR that carries no file
  handle, go-fuse fills in any handle that is still open. That made a
  just-deleted file stat as present while its RELEASE was still in flight.
  Such GETATTRs are now answered by path.
- **Test-only self-deadlock.** Go's `os.Open` of a FUSE file issues a FUSE
  POLL from non-preemptible runtime code. In one process that is both
  client and server, a GC stop-the-world then deadlocks. The tests use raw
  syscalls on mounts. Guest programs talk to a server on another machine,
  so production cannot hit this.

**Open issues (P1 and later):**

- **Reconnect after pause/resume or a host-agent restart.** The relay
  aborts today. P1 must keep `/dev/fuse` open and reconnect, re-walking
  nodes by path on the new session. The tree is path-based already and
  holds no host fds, so a node survives a reconnect as long as its path
  exists. Open file handles must be reopened by path, and locks are lost,
  so they need a policy.
- **Inode identity across hosts.** Replicas of one volume on two nodes
  have the same paths but different inode numbers and birth times. Moving a
  guest (cross-host resume) therefore means nodeids go stale, which ESTALE
  plus re-lookup handles for names but not for open handles. Within a host,
  a recycled inode number inside one coarse clock tick still aliases.
  ext4's `FS_IOC_GETVERSION` fixes that but costs an open per lookup.
- **Invalidations are asynchronous.** Correctness does not depend on them
  (attrs uncached, ESTALE re-walks). A reader that keeps a file open sees an
  in-place rewrite once the notification lands (≤ 3 ms in tests). A paused
  guest's queue (4096) drops entries; the count is exposed as
  `Session.Dropped`.
- **`fstat(2)` of a file another guest deleted.** While this guest has the
  file open, `fstat` returns `ESTALE`, as on NFS without silly rename. The
  kernel sends no handle for `stat` or `fstat`, so the server cannot tell
  them apart. Reads and writes through the fd keep working.
- **Locks are OFD locks on the host fd.** Two opens of a file in one guest
  process conflict, whereas POSIX locks would not. Closing one fd does not
  drop the locks taken through another. A guest `F_SETLKW` that gets
  interrupted keeps the host thread waiting until the lock is granted.
- **Hardening still missing:** xattrs are not served (ENOSYS, which also
  saves a GETXATTR per write); no per-org channel auth by CID; no limit on
  inodes or handles per guest; go-fuse prints "Short read" to the global
  logger on every channel close.
- **The first `POLL`** of each mount costs a guest Go program one
  non-preemptible round trip (the server answers ENOSYS once, and the
  kernel remembers).

## P1a results (October 2026)

nodefs is now built for a real node. It is still a library; the
per-sandbox listener, vold and the control plane come in P1b to P1d.

**Transport.** Cloud Hypervisor's hybrid vsock is stream-only, so every FUSE
message now travels in a nodefswire frame: a 24-byte versioned header
(length, type, seq, ack) and then the message. The two modules each carry a
byte-identical copy (`hosts/invm-agent/internal/nodefswire`,
`hosts/host-agent/internal/nodefs/nodefswire`), and
`TestGuestRelayCopyIsCurrent` checks that they still match. go-fuse still
reads one message at a time, from an internal seqpacket pair per session.
After the handshake, both ends switch the socket to blocking calls on their
own threads. Through Go's netpoller, every frame cost a park and a wakeup
that had to wait for a free P. On a 2-vCPU node that added about 200 µs per
round trip (stat took 255 µs instead of 60 µs).

**Reconnect, exactly once.** A session outlives its connections:

- Every request has a Seq. The server owns a request as soon as it reads
  it, and it acknowledges it.
- The relay keeps every request that is not yet acknowledged. After a
  reconnect it resends only what follows the server's Seq in WELCOME, and
  the server drops duplicates.
- Replies work the same way in the other direction: the server keeps them
  until the relay acknowledges them. These kept replies are the reply cache.
- So no request reaches go-fuse twice. That covers CREATE, RENAME, UNLINK,
  MKDIR, an O_APPEND WRITE, and FORGET, which has no reply.
- A lost connection never fails a call. The relay redials with backoff for
  `ReconnectWindow` (default 30 s). After that, or as soon as the server
  refuses the session, it aborts the mount: callers get ENOTCONN.

**What a guest keeps across a disconnect:**

- Within `Linger` (default 60 s), everything: nodes, open handles, locks,
  and files that a peer deleted while this guest had them open.
- After `Linger` the session goes dormant. Its host fds close, which
  releases its locks. On the next use, each open file is reopened by the
  node's current path, and only if that path still names the same inode
  (number and birth time). A file that was deleted or replaced in the
  meantime answers ESTALE from then on. Locks are not reacquired, as after an
  NFS server reboot without lock recovery.
- After `DormantTTL` (default 24 h), or when the server restarts, the session
  is gone. A resume is then refused and the relay aborts the mount, so P1d
  must remount.

**Auth.** `Config.Authorize(peer)` returns the attachments a peer may use,
as (id, root, subdir, read-only). The peer label is whatever the caller
says the connection is: in P1d, the per-sandbox listener it arrived on. The
guest never supplies it. The HELLO names an attachment id, and anything not
granted is refused. A resume must come from the same peer, with the
session's 128-bit token, and must still be authorized. A changed grant ends
the session.

**Fairness.** At most `MaxInFlight` (default 64) requests per session are
with go-fuse at once. The rest wait in the session's queue, which holds up
to `MaxQueued` (8 MiB); past that, the guest's connection is not read. Under
a flood of 64 readers from guest A with a limit of 4, A peaked at 4 in
flight, and B's stat stayed answered (p50 3 ms, p99 under 120 ms on a
2-vCPU VM where both guests share the CPU).

**xattrs.** Only `user.*` is served, on files and directories. Every other
namespace answers EOPNOTSUPP. The relay answers a GETXATTR outside `user.*`
itself, so the security.capability query the kernel makes before every
write costs no round trip.

**Found and fixed:**

- **go-fuse panics on a short request.** A request shorter than its
  opcode's struct, or a READ or xattr request asking for a multi-GiB reply
  buffer, crashed host-agent (`slice bounds out of range` in
  `handleRequest`). It also crashed every other guest's session with it.
  `guard_linux.go` checks each opcode's size and caps before go-fuse sees
  the request. The framing fuzz found this bug.
- **A created file's handle belonged to its directory's node** (P0). Its
  invalidations named the directory, and a reopen would have opened the
  directory's path.

**Tests** (`go test ./internal/nodefs/...`, real FUSE in a VM):

- All P0 tests pass over the stream framing. With the new tests, that is
  27 tests and a fuzz seed corpus (plus the latency bench), and 8 in
  nodefsrelay.
- The suite passed 3× in a row and once under `-race`.
- Disconnect fuzz: 4 workers ran create O_EXCL, pwrite, append, rename
  NOREPLACE, unlink, mkdir, rmdir and fsync while the connection was cut at
  random points from either side, including mid-handshake and mid-frame.
  At **10 000 disconnects** (`NODEFS_FUZZ_DISCONNECTS=10000`; the default
  is 300), the result was 10 649 ops, 0 lost, 0 duplicated, and no hung
  caller. The host tree matched the model.
- Framing fuzz: 300 hostile connections. Each one ended only its own
  session. The server and a good guest on the same hub carried on.

**Numbers.** These come from a 2-vCPU dev sandbox VM (kernel 6.8) over an
AF_UNIX stream socketpair. P0's code was run on the same VM for comparison.
The VM is noisy: runs vary by about 1.5×.

| Measure | P1a stream p50 / p99 | P0 seqpacket p50 / p99 |
|---|---|---|
| A write+close 200 B → B open+read sees it | 1.25–1.9 ms / 2.3–3.3 ms | 1.0 ms / 1.9–2.2 ms |
| B stat | 69–121 µs / 260–280 µs | 50–80 µs / 180–230 µs |
| A create+write 200 B+close | 0.63–0.96 ms / 1.4–2.0 ms | 0.47–0.49 ms / ~1.0 ms |
| B open+read 1 MiB | 165–210 MiB/s | 240–260 MiB/s |
| B sequential read 64 MiB | 390–510 MiB/s | 730–790 MiB/s |
| A sequential write 64 MiB | 310–400 MiB/s | 460–610 MiB/s |

The P1a gate is write→read p50 < 2 ms and p99 < 20 ms on real vsock. This
VM passes it over a socketpair. Each round trip now costs two more thread
hops than P0: server reader to go-fuse, and go-fuse to the reply pump. That
is most of the remaining gap, and the throughput cost too.

**Not done in P1a:**

- The real vsock listener per sandbox. `Hub.Serve(ln, peer)` exists; the
  wiring is P1d.
- Measuring on a real vsock node.
- Pause handling. A paused guest whose connection stays open never
  detaches, so it holds its locks until resume.
- Session state does not survive a server restart.
- No keepalive. A peer that is wedged but still connected is not noticed.
- An INTERRUPT queued behind a full `MaxQueued` waits.
- go-fuse still prints "Short read" to the global logger when a session
  ends.

## P1d: lifecycle on one node (October 2026, not yet deployed)

P1d wires P1a (nodefs) and P1b (vold replicas) into the control plane and
the host. It is behind `flags.vol_node_share_enabled` and the org override
`volNodeShare`, both off by default.

**Control plane** (`apps/api/src/vol/nodeReplicas.ts`). An attach whose
share rule allows node places the volume's replica on the sandbox's host,
in the attach transaction: the live replica there, the same replica row
reopened one epoch on, or a new row at epoch 1, with `volume.replica.open`
enqueued. The attachment is a `volume_mounts` row with `share_effective
'node'`, `replica_id` and no device, and the host is told
`volume.share.attach`. The last attachment to end closes the replica
(`volume.replica.close {commit: true}`); an idle reaper closes any that the
immediate paths missed. The replica is the commit participant: its intents,
commits, reports, head waits, metadata reads and drive log appends arrive
under its replica id with its epoch as the generation, and are authorized by
`volume_node_replicas` (host, epoch, live). A stale epoch, another host or a
closed replica gets `409 mount_fenced`.

**A replica commit is judged by what its epoch was given** (`vol/commits.ts`
`givenOf`, `givenBase`, `givenRemovedCopies`, migration 0156), as a private
mount's is by its row. A merge applies Diff(base, side) to head, so a base
newer than anything the replica held deletes every file it never saw. The
control plane records, for the current epoch only (a reopen resets all of
it): the commit the open was dispatched at (`open_commit_id`, written with
the epoch), the head its syncs moved it to (`mounted_commit_id`), the newest
head a head read handed its host (`synced_head_seq`), the newest change-log
row a log read or a sequencer push handed it (`drive_log_read_seq`), and its
own commits of this epoch (`volume_commits.generation`). A named base that is
none of those and newer than all of them (another replica's commit, a head
it never synced to, its own commit of an earlier epoch) is merged against the
newest one it was given, never fast-forwarded; with nothing recorded the
commit is `409 base_not_given` (retryable). A removed copy is kept only for a
version it made at this epoch, that reached head by what it was given, or
that the log handed it; the rest are dropped and the files stay.

Command and payload contracts:

| Command | Payload | Result |
|---|---|---|
| `volume.replica.open` | `{replica: {replicaId, volumeId, orgId, epoch, commit, baseCommitId, s3Prefix, policy}}` | `{replicaId, epoch, mountpoint, mountedCommitId}` |
| `volume.replica.close` | `{replicaId, epoch, commit: true}` | `{commit}` |
| `volume.share.attach` | `{sandboxId, attachmentId, replicaId, volumeId, mountPath, subPath, readOnly}` | `{attachmentId}` |
| `volume.share.detach` | `{sandboxId, attachmentId, mountPath, convert?}` | `{}` |
| boot `volMounts` entry | `{share: 'node', mountId, attachmentId, replicaId, volumeId, orgId, mountPath, subPath, readOnly, generation}` | |
| guest `vol_share_mount` | `{attachment_id, mount_path, read_only}` | `{ok}` |
| guest `vol_share_unmount` | `{attachment_id, mount_path}` | `{ok}`, or `busy` with holders |

**Placement rule (P1).** A volume is node-shared on at most one host at a
time. A node request on another host runs private
(`share_fallback_reason: replica_elsewhere`), and so does one next to a
replica that is closing (`replica_closing`).

**No silent fallback at attach or create.** The request's `share_fallback`
(`refuse` | `private`) decides whether a node request that would run private
mounts at all. `refuse` answers 409 `share_unavailable` with `reason` and
rolls the transaction back (no mount row, no command, no replica). Without
the field, a volume with a live replica refuses and any other volume falls
back (`nodeShare.ts` `enforceShareFallback`); `flag_off`, `draining` and
`not_implemented` never refuse by default, so the kill switch and a drain
never turn into failed attaches or creates. The policy is not stored on
the row: a later boot or move that converts the row (below) still falls back
silently, and drain converts every attachment regardless.

**Moves.** A boot on the replica's host lists the attachment as a share and
never re-points it. A boot anywhere else places the attachment again: it
opens a replica on the new host when the volume has no live replica
elsewhere, and otherwise the row becomes private in place
(`replica_elsewhere`) and mounts as a private disk. The old replica closes
through the idle reaper. Every memory image records the shares its guest has
mounted (`vol-shares.json` next to `vol-meta.json`). An image with a share
that this boot no longer serves exactly (detached, drained, or on another
replica) cold-boots, so a guest never comes back with a FUSE mount that
nothing serves at a path that a private disk now needs.

**Host** (`hosts/host-agent/cmd/host-agent/vol_share.go`). There is one
`nodefs.Hub` per host and one listener per sandbox at
`<jail>/vsock.sock_18050`, both in the volume daemon since the hub moved
there (see *Serving from vold* below). The listener path is the peer label, and the
authorizer gives that sandbox only its own attachments, rooted at
`<replica mnt root>/<volumeId>/mnt` and its subdir. The share registry is
written to `<dataRoot>/vol-shares.json` on every change. Each boot's
`volMounts` replaces that sandbox's set, and attach and detach change one
entry. The host handles each stage this way:

- Cold boot: it closes the old VM's sessions and mounts every share after the guest is up. A share that cannot be mounted refuses the boot, like a disk.
- Pause: the shares stay registered and their sessions linger, then go dormant.
- Memory resume on the same host: the relay resumes its session. Three seconds later the host re-issues `vol_share_mount`, which does nothing when the relay is alive and replaces it when it was aborted.
- Agent restart: the daemon keeps serving, so relays, sessions and the processes writing through them carry on (see *Serving from vold*). The new agent reloads the registry, pushes it to the daemon and re-issues each guest mount, which finds the relay alive and does nothing.
- Daemon restart (a build handoff or a crash): the sessions go with the daemon. The agent gives the new daemon the registry and sockets and remounts every guest; relays' resumes are refused, their mounts abort, and processes that held files there get `ENOTCONN`.
- Replica close: the daemon first ends every session still rooted on the replica, dormant ones included, so the unmount is not busy.
- Delete: the host ends the sandbox's sessions and drops it from the registry.

**Guest** (`hosts/invm-agent/cmd/invm-agent/volshare.go`). The guest dials
vsock CID 2, port 18050, and mounts with `nodefsrelay.Mount`. It refuses the
same protected paths that `vol_mount` refuses, refuses to overlap a volume
disk or another share, and never unmounts a share that a process still
holds. It advertises `vol1.nodefs` only when `/dev/fuse` exists.

**Drain.** When `flags.vol_node_share_drain` is on, the region leader
converts node attachments back to private every 15 s
(`POST /internal/admin/vol/node-share/drain {volume_id?, force?}` runs one
pass on demand). On a running sandbox it first detaches the share in the
guest (`convert: true`), then turns the same row private and mounts it at
head once the replica's final commit is in. On a settled stopped sandbox it
converts the row in place, and the next start mounts it as a disk.

**Not in P1d.** The replica does not apply other writers' changes (P2). A
private mount's commits reach node attachments only after the replica
closes and reopens. Placement does not prefer the replica's host (P4).
A parked attachment, one whose sandbox is stopped, keeps its replica open.
An upgrade of the in-guest agent ends the relays that the old agent process
held.

## P1d latency and handle fixes (October 2026)

Measured on Development (two 1-vCPU guests sharing a node volume): a
300-entry `listdir` took 18 ms, and simple ops had a p99 of 25–47 ms
against a p50 of 0.2–2.5 ms. `volume.replica.close` also failed
`volume_busy` for good after its sandboxes were deleted.

**Leaked directory fds.** A guest's open directory was go-fuse's loopback
dir stream, which is closed only on RELEASEDIR. A guest that goes away
never sends one, and session teardown closed only regular files. So
`CloseRoot`, `ClosePeer` and `CloseAttachment` left a directory fd under
the replica mount. Directory handles now belong to the session
(`dir_linux.go`): teardown closes them, dormancy releases them, and the
next READDIR reopens them by path at the same offset. Test:
`TestAnEndedSessionHoldsNoFdUnderItsRoot`.

**Readdir.** READDIRPLUS did a host lookup and made an inode for every
entry. About 22 entries fit a 4 KiB page, so 300 entries took OPENDIR plus
14 READDIRPLUS. It saves nothing here: file attributes are never cached,
so `ls -l` costs one GETATTR per entry either way. It is off, and a
listing is now 4 READDIR pages. Listings and file pages are also cached
in the guest and validated by the host at every open (`cache_linux.go`):
`FOPEN_KEEP_CACHE` / `FOPEN_CACHE_DIR` are set only if the object's
(size, mtime, ctime) stamp equals the one recorded when the cache was
filled. That stamp must have been settled, meaning the coarse clock had
passed its ctime, and no older handle may be open. Otherwise the open
drops the cache. So close-to-open coherence does not depend on
notifications. The cache tests run with notifications off, and a mutant
that trusts unsettled stamps fails them.

**Round trips.** Read-only opens set `FOPEN_NOFLUSH`. Locks are OFD locks
released at RELEASE, so FLUSH did nothing. open+read of a small file is
now GETATTR (`may_open`), OPEN, GETATTR, GETATTR when the file is
unchanged, against 6 trips before. FUSE_NOTIFY_INVAL_ENTRY is no longer
sent for a name the peer never looked up. The kernel ignores it, but
first takes the directory's `i_rwsem` exclusively, which stalls the
peer's lookups.

**The tail.** Nothing on the request/reply path waits on a timer. Acks
ride on requests and replies; the 1 ms ack coalescers only free retained
messages. A guest's relay runs in invm-agent with GOMAXPROCS=1. In
`TestNodefsGuestCPU`, each guest's relay and workload are processes pinned
to one CPU. A busy agent (GC-heavy load,
`NODEFS_GUEST_CHURN=1`) reproduces Development's tail exactly: stat p99
4.9 ms, create p99 25 ms, open+read p99 16 ms, ping-pong p99 45 ms. The
idle relay alone does not. Under 10% CPU bursts, raising the relay's
GOMAXPROCS to 2–4 cut ping-pong p99 only from 7.9 to about 5.5 ms, so it
is not changed. Fewer round trips per op is what reduces the exposure.

| Runner (2 vCPU, kernel 6.8), in process | before p50 / p99 | after p50 / p99 |
|---|---|---|
| listdir 300, unchanged | 4.6–4.9 / 7.4–10.4 ms | 0.28–0.30 / 0.55–0.93 ms |
| listdir 300, changed each time | 5.6–5.8 / 9.4–11.7 ms | 0.86–0.94 / 3.9–4.4 ms |
| open+read 1 B | 0.57–0.58 / 1.8–1.9 ms | 0.45–0.66 / 1.8–2.2 ms |
| 4 children → listdir-loop parent RTT | 48–50 / 149–150 ms | 9.8–10.3 / 28 ms |
| ping-pong RTT | 1.9 / 3.7–3.8 ms | 1.6–1.7 / 3.3–3.6 ms |

## P2: the replica is the participant (October 2026, not yet deployed)

P2 closes the P1 gap: a node replica now receives other writers' changes
while it is open, and a volume can be node-shared on several hosts at once,
one replica per host. It is behind `flags.vol_node_share_xnode` (org
override `volNodeShareXnode`), off by default, and needs every host involved
at `vol_v` 9. No migration: `volume_node_replicas` already allowed one live
row per (volume, host) and had `applied_seq`.

**Participants are nodes.** A replica already appended its own commits'
changes to the drive change log (P1d). Now the control plane also sends each
open replica on a `vol_v` 9 host the same commands a private drive mount gets:

| Command | Payload | Result |
|---|---|---|
| `volume.logapply` | `{replicaId, mountId: replicaId, epoch, from, cursor?}` | `{applied, kept, skipped, cursor}` |
| `volume.sync` | `{replicaId, mountId: replicaId, epoch}` | `{mountedCommitId, applied, conflicts}` |

`vol/driveLog.ts` `fanOutLogApply` and `vol/driveSync.ts` `enqueueStale`
select replicas beside private mounts. Node attachments still get neither:
they show their replica. 40 children on 2 nodes are 2 participants. A
logapply completion records the replica's `applied_seq`, and the next logapply
names it as `cursor`, where a host that lost its own cursor resumes. A sync
completion (and the sync's mount report) moves `mounted_commit_id`.

**Applied into the host filesystem.** The host runs the mount's own
`volCmdLogApply` / `volCmdSync` with the replica's owner id
(`vold.ReplicaOwner`) as the sandbox, so the planner, the folds, the guarded
renames and the adoption records are unchanged. Where a mount's verbs go to
the guest agent, a replica's run on the host
(`cmd/host-agent/vol_replica_local.go`):

- `stat_file`, `delete_path`, `mkdir`, `write_file`, `replace_file`,
  `stage_files` natively, every path resolved beneath the replica's
  mountpoint with `openat2(RESOLVE_BENEATH)`, and the folders of a write
  with `RESOLVE_NO_SYMLINKS`, as the guest agent does with `req.Root`.
- `exec` (the sync's shell scripts) in a jail: the host-agent binary re-run
  as `__vol-jail` in a new mount namespace that pivots into a read-only tmpfs
  with read-only binds of `/usr` (and `/bin`, `/lib*` or their symlinks), a
  private `/dev/null`, and the replica bound at its own path (nosuid, nodev,
  noexec). The host's other mounts are detached before the command starts. A
  tenant's symlink resolves inside that root, so it can reach the read-only
  system files at most. A jailed exec costs 10 to 20 ms.

A replica's applies and its close never overlap: `volume.replica.close`
cancels them and waits for them (up to 30 s) before the daemon unmounts, and
a command for an epoch the host no longer holds is skipped
(`replica_fenced`).

**Guests see host-side changes** through nodefs. After a verb changes paths,
`nodefs.Hub.Changed(root, paths)` pushes `FUSE_NOTIFY_INVAL_INODE` and
`FUSE_NOTIFY_INVAL_ENTRY` to every session of that root whose guest caches
them, the same notifications a peer session's change sends. Correctness does
not depend on them, as before: attributes are not cached, a replaced inode
answers `ESTALE`, and an open validates the guest's cache.

**Fixed gaps:**

- *Append fence.* An append names the generation that made its commit
  (`DriveLogReq.Generation`, a replica's epoch). The control plane checks it
  inside the append transaction with the writer's row locked `FOR SHARE`:
  a replica must be live at exactly that epoch (a `vol_v` 9 host must name
  one), a mount must not have moved past it. Otherwise `409 mount_fenced`,
  which vold never retries, and nothing reaches the log.
- *Durable cursors.* A mount's change-log cursor is kept in
  `<dataRoot>/vol-sync/<mount>.logcursor.json`, never past an entry a run
  deferred, so an agent restart resumes where it was. It is removed when the
  mount ends; files untouched for 7 days are swept.

**Placement.** `placeReplica` opens a replica on the attachment's host when
the volume has live replicas elsewhere only if `mayReplicateOn`: the flag is
on for the org and this host and every other replica's host are at `vol_v`
9. Otherwise the P1 rule stands (`replica_elsewhere`). `volumeAffinityHost`
still prefers the most recently active replica's host (P4 turns it into
replica-set affinity).

**Turning it off.** With the flag off, no new second-host replica opens and
replicas stop receiving applies. Replicas already open on several hosts
then diverge until they close, so a full revert is the flag off plus a
forced drain pass (`POST /internal/admin/vol/node-share/drain {force: true}`).

**Tests.** `apps/api/src/api/volumes.nodeShareXnode.int.test.ts` (placement,
fan-out, fence, sync and cursor recording), `vol/driveLog.test.ts` (the
fence rule), `cmd/host-agent/vol_replica_local_test.go` (the native verbs,
symlink escapes, the jail running the sync's scripts and confining symlinks,
the close drain, durable cursors) and `internal/nodefs/hostchange_linux_test.go`.
The cross-node gate is `verify/good-volumes/e2e/fanout/node-share-xnode.ts`
on Development.

## P3: the sequencer stream (October 2026, not yet deployed)

P2 brings a replica's change to the other nodes through the writer's next
commit. In steady state on Development that is 1.2 s at p50, and the
receiver's apply is only 0.22–0.32 s of it. The rest is on the writer's side:
the drive-log flush gap, the commit's index, the append, then a host command,
a log read through the edge and a jailed apply. The stream takes the commit out
of the path for every change that is safe to replay path by path, and leaves
the commit and the merge as the authority. It is behind `flags.vol_seq_stream`
(org override `volSeqStream`, which needs `volNodeShareXnode`), and a volume
streams only while every host with a live replica of it is at `vol_v` 10.

**What streams.** A guest change on a node replica that becomes one of these
ops once the path settles:

- a put of a regular file of at most 64 KiB, with its bytes, mode, owner and
  mtime, once no guest of the node holds it open for writing;
- a removal of a file the host knows the version of;
- an empty folder made, or a folder removed.

A big file, a link, a hard link, a type change, a tree moved in whole, a SQLite
database or one of its sidecars, `.git`, and a file that is still open after
2 s are not streamed. The commit carries them as before.

**Writer side** (`internal/volseq` Producer, `cmd/host-agent/vol_seq.go`):

- nodefs reports each change and each writable handle's close
  (`nodefs.Observer`), and counts writable handles per inode (`Hub.Writing`).
  The hub runs in the volume daemon, so the producer hears both over the
  daemon's RPC (see *Serving from vold*).
- The producer reads a path 1 ms after its last change, and at most 5 ms after
  its first.
- Each op is a version of its own (a ULID made on the host). It names the
  version it replaced: the host's own table first, then the change log's
  record, then the replica's committed index. When none of these knows, the
  change is not streamed.
- Flushes serialize filesystem snapshots through queue publication. An older,
  paused read cannot queue after a newer read or break its base-version chain.
  Guest notes do not wait for snapshot reads or remote ownership RPCs.
- A guest note resnapshots regular-file bytes even if inode, size and mtime
  match the previous version. A same-size rewrite within one timestamp tick,
  or an in-place tool restoring mtime, must not disappear behind cached metadata.
- Incoming copies, removals and linked-commit relabels leave a reported guest
  change alone while it is debounced or being snapshotted. The applier uses that
  replica's producer and shared version table, not a separately wired table.
- A per-path generation is checked again after the ownership RPC. A snapshot
  published during that RPC invalidates the earlier decision even when size
  and mtime match. The short producer state lock covers the final guarded
  metadata operation and version publication, not the RPC or file snapshot.
- Resident version records are reused under the table's mutex; every update
  still advances its generation. Forgetting, evicting or recreating a watched
  path invalidates an older placement decision.
- Ops are keyed by (replica, epoch, boot, clientSeq) and stay queued until the
  control plane acknowledges them.

**Transport and order** (`vol/seqPump.ts`, `vol/seqStream.ts`). The control
plane opens every connection, on the :18048 channel it already dials (bearer,
TLS). No host talks to another, and Cloudflare is not in the path. The region
leader:

1. holds one long poll per streaming host (`POST /v1/vol-seq/pull`). The host
   answers as soon as a replica has ops.
2. sequences each hand-over as rows of the volume's drive change log. One
   transaction takes the per-volume advisory lock, applies the replica's epoch
   fence (`mount_fenced`), dedupes by op id, runs the log's conflict check
   (`contestedBy`) and inserts.
3. polls again at once. That poll carries the acks.
4. pushes the served rows (`POST /v1/vol-seq/push`) to every other streaming
   replica of the volume. Pushes are serialized per replica, in seq order.

A contested op is recorded and never served: the merge decides it. Stream rows
also reach the P2 participants (private drive mounts, replicas that do not
stream) through `volume.logapply`, like any other row.

A push names what the replica's previous push covered (`prev`):

- A replica that already has a row skips it (its durable cursor,
  `<dataRoot>/vol-seq/<replica>.cursor`).
- A replica that sees a push start past its cursor reads the gap from the log.
  This covers a failed push, a pump that started over, and two control planes
  at once.

**Receiver side** (`internal/volseq` Applier). Entries are applied in seq
order, natively into the replica's host filesystem, under the rules of the
replica's change-log runs:

- An entry is applied only over exactly the version it was based on. A path a
  guest here changed meanwhile is kept for the merge.
- Files go through a temp file (no fsync, see below), are recorded with vold
  first, and then go in with a guarded rename.
- Every copy is noted in the replica's synced files and log records, so the
  replica's sync and its next commit treat it as the host's copy, never as the
  guest's.
- The replica's guests are told (`volShareInvalidate`).
- A stream apply takes no file gate (see "The file gate" below).

**Linked commits.** The writer's commit later appends the same change under the
commit's version. When that commit row has exactly the bytes and metadata of
the stream row its writer appended last at the path, the log links them:
`base_vid` and `stream_vid` (migration 0143) name the stream version. A later
change based on either version is then not a race. A receiver that holds the
stream version only relabels its copy (`AdoptEntry` under the commit's vid, no
write), in the stream applier and in the P2 log run alike. When the content
differs (the file was frozen before or after the stream read it), the rows
stay separate versions, and the sync brings head's in the end.

**Why the control plane and not a cache node.** The plan placed the sequencer
on the regional-cache owner node. Development has no cache node. A host's
:18048 is firewalled to the control plane, and host-to-host traffic is not
allowed. On the other hand, the drive change log already is a per-volume order
with a fence, a conflict check and durable rows.

The cost of this placement is that the control plane and Postgres sit in the
hot path: one transaction per hand-over, about six statements. On Development
a statement costs about a millisecond. A database tens of milliseconds away
(PlanetScale from a far region) would put the gate at risk; that is the reason
to move the sequencer next to the hosts later.

Failover is the leader lease. A Postgres `now()` lease with a 30 s TTL is
handed over within about one renew on a graceful swap, and a holder that loses
it exits. The lease takes the place of the plan's term table. While the stream
is down, changes take the P2 path, and nothing is lost.

**Durability and what is not in this step.**

- An op's acknowledgement means it is in Postgres. The guest's `fsync` is
  unchanged: it reaches the host ext4, and vold schedules a commit. The commit
  is still what makes a change durable.
- Not in this step: per-fsync durability levels (`peer`/`s3`), the
  checkpointer that would fold the stream into head, and write leases.

**Tests.**

- `vol/seqStream.test.ts`: parse and plan. A random multi-replica property
  test checks three things. Every served op is one the merge model
  (`vol/mergeModel.ts`) applies to the log's head without deciding anything.
  The sequencer is never looser than the merge. With no race, every replica
  ends at the log's replay. The cases it generates are the fixture
  `internal/volimg/testdata/seqagree.json`, which the Go planner is checked
  against (`seqagree_test.go`).
- `vol/seqStream.int.test.ts`: dedupe on a resend, stale epoch and closed
  replica fenced, refusals, serving and compaction, the link, two sequencers at
  once with no lost or duplicated acknowledged op, two pumps at once, the P2
  fan-out, and which volumes stream.
- `vol/seqPump.test.ts`: poll, ack, push chains, order with two writers, a
  failed push, fencing, leadership.
- `internal/volseq`: hand-over to apply on real directories, idempotent and
  restart-safe pushes, gap reads, races left to the merge, folders, open
  files, relabel, random disjoint histories converging to the log replay, and
  `RESOLVE_BENEATH`.
- `internal/nodefs/observe_linux_test.go`: the observer on real FUSE mounts.
- `cmd/host-agent/vol_seq_test.go`: handlers, long poll, acks, fencing, the
  gate order, and the stat-line form.

**On Development.** The gate is `verify/good-volumes/e2e/fanout/node-share-xnode.ts`
with `GATE=p3`: cross-node p50 < 50 ms and p99 < 200 ms, plus the P2 checks.
A share ping-pong syncs the clocks, because an exec round trip is too coarse
at these numbers.

**First runs on Development, and the fsync.** Three gate runs gave a
cross-node p50 of 15.7–16.8 ms and a p99 of 198.8, 276.6 and 199.5 ms. The
p99 failed once and passed twice only just. 0 lost, 0 duplicated, all
converged. The tail was the apply itself: pushes over 50 ms took 104 ms at
p50 and 229 ms at most, spent in the fsync of each copy. On a replica that
fsync goes ext4 → ublk → vold's epoch overlay → NVMe.

The fsync bought nothing:

- vold acknowledges a flush at once, because a volume's durability is its S3
  commit.
- A daemon or agent restart keeps the host's page cache, so a renamed copy is
  whole afterwards.
- A host reboot drops the replica's uncommitted state altogether. vold
  discards a mount from an earlier boot (`daemon.go`, "state from an earlier
  boot"), and the replica reopens at its committed head under a new epoch.

So copies now go in without it. The cursor is kept in step with what can
survive: it is stamped with the kernel boot id and keyed by the replica's
epoch, so after a reboot it is not taken, and the stream starts again at the
next push.

Replay never trusts a path it cannot vouch for. A copy the reboot took away,
left older, or left torn (empty) does not hold the base the next entry names.
The applier leaves such a path to the change log and the sync, which bring
head's version, and never hands it over as the replica's own, because no
guest touched it (`TestCrashReplayWithoutFsync`).

The host's share of a cross-node change on the runner's ext4 disk went from
12 / 54 ms (p50 / p99) to 1.6 / 6.2 ms (`TestStreamHostShareLatency`).
The current opt-in benchmark verifies all 300 destination payloads byte-for-byte
before reporting p50/p90/p95/p99/max. It measures the local host component,
not network, control-plane, guest, or fleet latency; one wrong payload fails it.

The version-table update was measured separately at 20,000 offered updates/s,
with four concurrent readers, 512 resident paths and 4,096 varying complete
versions. A/B/B/A arms each acknowledged and validated 60,000 updates, checked
every concurrent reader snapshot and every final path, and dropped no updates.
Allocation is the primary component objective; service p95 is a pooled local
observation, not a statistical API/VM/fleet WIN.

| Component measurement | Reference | Reused resident records |
|---|---:|---:|
| Allocated bytes / validated update | 128.2155 | 0.2428 |
| Version update + exact readback service p95 (ns) | 875 | 666 |

The small residual allocation includes runtime bookkeeping; this is not a claim
of zero allocation for the whole producer. A separate real-HTTP/file pressure
cohort checked all twelve put/removal/relabel timing transitions, retained every
local byte and handoff base, and drained both tenants' queues. A no-acknowledgement
cohort that filled the bounded queue was rejected, not relabelled as passing;
the valid fixture persisted and validated operations before acknowledging them.
These fixtures do not qualify live vold, guests or the eight required fleet loads.


**The commit hold.** The tail stayed after the fsync went (cross p99 212–352
ms; single-entry pushes taking 105–456 ms, one 2.5 s). The cause was the
commit hold each apply takes so that no commit freezes the replica between a
copy's record and its rename. A new hold waited for the commit in flight to
end (vold `HoldFor` locked `commitMu`), and a replica commits about once a
second: index, block upload and submit, 100–500 ms. A push that landed during
a commit waited for all of it.

The step only needs a commit that can still freeze to be out of the way. A
commit past its epoch switch freezes nothing any more. A commit that has not
reached its switch either waits for the step (`awaitCopySteps`) or, a cadence
commit, sees the hold and stops. So a stream holder (`StreamHolderPrefix`)
waits on `switchMu`, which a commit holds only until its switch is done (guest
thawed). Every other holder (a sync's, a change-log batch's) still waits for
the whole commit. Each push's `[perf]` line now names its stages: admit,
lock, gate, hold, stat, write, record, rename, placed, notify, unhold,
cursor, read.

Rollback: turn the flag off. The pump then holds no connection. A host's
producers stop at its next poll, or after 90 s with no poll at all. The P2
path is untouched throughout.

## P7: moves and rebalance (October 2026, not yet deployed)

A sandbox with node attachments can now leave its host. Its attachments come
back on the target's replica of the same volume: the live one there, or one
the target's boot opens (one per host, P2). Code: `apps/api/src/vol/nodeShareMove.ts`.

**API.** `POST /v1/sandboxes/:id/move {to?: "replica" | <host id>}`.

- `"replica"` (the default) picks the busiest other host with an open replica
  of the sandbox's node volumes, below the replica cap (`NODE_SHARE_REPLICA_CAP`, 64, in `vol/mounts.ts`).
- Naming a host is an operator action (admin token), as for `/migrate`.
- The response is held until the move ends, at most about 55 s (`?wait=0`
  answers 202 at once). The outcome and its phases are in
  `metadata.nodeShareMove`.
- Refusals, checked before anything changes: `volume_mounts_pin` (a private
  mount), `no_node_attachments`, `no_replica_elsewhere`, `target_too_old`
  (below `vol_v` 11), `target_cannot_share` (another host serves the volume
  and node share across nodes is off), `sandbox_not_movable`, `target_full`.

**Move.** A running sandbox is paused, its stop-snap goes to the target
through S3 (`migrateSandbox`), its attachments are rehomed, and it resumes
there. A stopped one moves the same way and stays stopped. A failed move rolls
back to the source like any migration. The rehome runs in this order:

1. While the snapshot uploads, each source replica commits (`volume.commit`
   with the replica id as the mount, waiting for the merge). Head then holds
   everything the paused guest wrote.
2. The attachments point at the target's live replica, or at none. In that
   case the boot on the target places one (`nodeBootEntry`), at a head that
   holds the barrier.
3. A source replica left with no attachment is released and closes with a
   final commit.
4. A live target replica is given up to 5 s to catch up, so the guest reads
   its own writes when it resumes. It counts as caught up when the source's
   rows have stopped arriving for 1.5 s, the barrier commit's own rows are in
   (a drive-log append trails its commit), and its change-log cursor
   (`applied_seq`) is at the volume's newest row. A target behind it is sent
   a logapply of its own: stream pushes do not move the cursor. Its
   `mounted_commit_id` does not count, because a replica's own merged commit
   reports head as mounted while its files lack the other side's changes.
   Resuming on a stale copy lost one acknowledged append in 10 moves on
   Development (#1732 and its follow-up).
5. Without node share across nodes, the target may open a replica only once
   the source's has closed, so the move waits for that close (up to 30 s).

**The lost first append (guest).** The P7 gate lost one acknowledged
append every few moves, always the writer's first successful one after the
move. Each lost line went to another inode: the root disk's own `/shared/log`.
The relay that was refused on the new host was taken off before its
replacement mounted, and for that moment `/shared` was a plain directory on the
root disk. An `open(O_CREAT|O_APPEND)` there succeeded, so the next append went
back to the share without the line. The in-VM agent now seals the mount point
directory (`FS_IMMUTABLE_FL`) before the share mounts and unseals it when the
share is unmounted for good. A write in the gap fails with `EPERM`, and a
writer that retries reaches the share once it is back. The same gap existed
on a same-host resume and after a host-agent restart. The control-plane
catch-up conditions (#1732, #1740) stay. The settle wait of #1745, which
assumed a sync landing after the resume, is reverted.

**Host (`vol_v` 11).**

- The image's share record (`vol-shares.json`) travels in the S3 sidecar.
  Before this, a cross-host resume could not see which shares the image held.
- A share served from another replica of the same volume, at the same path,
  subdir and mode, is not a reason to cold-boot.
- The relay's session stayed in the old host's hub, so it is refused at its
  first redial. The host mounts the share again at 250 ms, 1 s and 3 s, not
  after the 3 s settle of a same-host resume.
- Processes keep running. A file a process held open through the share
  across the move answers `ENOTCONN`, and new opens see the target replica.
  Moving a session's open handles between hubs is not in this step.
- A sidecar with the record is refused by a host below 11 (unexpected tar
  entry). Moves of sandboxes with shares go only to hosts at 11, and a
  failed fetch rolls back, but a dead-host relocation onto an older host
  during the host roll fails its fetch.

**Capacity relocation.** A `/start` refused for capacity relocates a box
with node attachments only. Private mounts still pin it. The target must be
at `vol_v` 11 and prefers the volume's replica hosts. The attachments are
rehomed after the host flip, and in the background path after a slow fetch.

**Rebalancer.** It is off by default (`flags.vol_node_share_rebalance`). The
region leader runs a pass every minute; `POST
/internal/admin/vol/node-share/rebalance {volume_id?, dry_run?, force?}` runs
one on demand. For each volume served from two or more replica hosts (and
node share across nodes on for its org):

- The sink is the replica host with the most attachments that accepts moves:
  ready, fresh heartbeat, not cordoned, `vol_v` 11, and with the
  sandboxes' microarchitecture and pool.
- A replica host with between 1 and `REBALANCE.small`
  (4, `vol/nodeShareMove.ts`) attachments, and no more than the sink's, moves whole. It
  moves only when the sink has CPU, RAM and disk for all of its sandboxes
  and stays within the replica cap, so its replica closes.
- At most `REBALANCE.movesPerCycle` (2) moves a pass.
- A sandbox is busy, and its host's group stays, when:
  - it is not running;
  - it had API activity within `REBALANCE.idleS` (600 s);
  - it moved within `REBALANCE.cooldownS` (3600 s);
  - a host command for it is in flight;
  - it has a private mount or node attachments of several volumes;
  - it has a running managed process, or its process list cannot be read.

**Tests.**

- `vol/nodeShareMove.test.ts`: the replica-host choice and the rebalance
  planner.
- `vol/nodeShareMove.int.test.ts`: move planning and refusals, the rehome
  (barrier, release, catch-up, close wait, a replica opened by the target's
  boot), the rebalancer's decisions and limits, and the relocation inputs.
- `startCapacityRelocation.test.ts`.
- `cmd/host-agent/vol_share_test.go`: a moved image resumes, a changed share
  cold-boots, the record travels in the sidecar, prompt remounts.

The Development gate is `verify/good-volumes/e2e/fanout/node-share-move.ts`.

**The file gate.** With the commit hold fixed, the stage timings showed the
next tail under parallel P2 traffic (the P7 move gate on the same hosts):
`gate=` 0.1–3.1 s on single-entry pushes, cross p99 0.25–7.2 s. The stream
took the replica's file gate, which a change-log run or a sync holds through
whole steps: jailed shell renames, index loads, guest staging. The stream
does not need it:

- every write on either side is guarded (a rename lands only over exactly
  the version it was decided against);
- a sync in progress still learns which paths the stream wrote
  (`volLogTouch`) and leaves them alone;
- the replica's synced files are the gate holder's map, so the stream's notes
  for it wait and go in whenever anyone next takes the gate
  (`volSyncedTake`); until then a sync takes a stream copy for the guest's
  and leaves it, the safe way round;
- the host's other writers' copies are mirrored into the stream's own table
  as they are placed (`volSeqHostPut`, `volSeqHostGone`), so the stream reads
  neither the synced files nor, for a path with nothing on it, the index.

vold's placement report moved off the path too (it only decides whether a
copy a guest later removes is carried as a removal). vold rewrites the
mount's whole record files (`adopt.json`, the log-applied records) under its
record lock on every record, placement and settled commit. Under the write
load of a commit's upload, that write is what a `record=7572` push waited
behind. The record before the rename stays on the path: it is what keeps the
copy out of the replica's next commit.

## Serving from vold (October 2026)

On Development, a host-agent restart on the replica's host killed the guest
process that was writing through a node share. The data was intact and the
share was mounted again 5 s later, but the hub lived in host-agent, so the
restart aborted every relay and their callers got `ENOTCONN`.

The hub, the per-sandbox sockets and the grants now live in the volume
daemon (`internal/vold/shares.go`). The daemon already outlives agent
restarts: the unit uses `KillMode=process` and the daemon runs in its own
session. So a guest's connection is never cut by an agent restart, and the
writer does not notice it.

Host-agent stays the authority and drives the daemon over its RPC:

| Route | Body | What it does |
|---|---|---|
| `POST shares/grants` | `{grants: {<socket>: [{id, root, subdir, readOnly}]}}` | Replaces every socket's grants. A socket left with no grant stops listening. |
| `POST shares/listen` | `{socket}` | Serves a socket that has a grant. If the socket is already served and its file is there, it is kept, with its connections. If the file is gone (the jail was recreated), the socket is served anew. |
| `POST shares/unlisten` | `{socket}` | Stops serving the socket (the VM is down). The sessions stay. |
| `POST shares/close` | `{peer, attachment?}` or `{root}`, `waitMs` | Ends sessions: a cold boot, a delete, a detach, a replica close. |
| `POST shares/changed` | `{root, paths}` | Host-side change notifications (`Hub.Changed`): a P2 sync or change-log apply, and a P3 stream apply. |
| `GET shares/observe` | | A stream of JSON lines `{events: [{root, path}]}`: what guests changed or closed after writing (`nodefs.Observer`), for the P3 producers. The first line is empty and means the listener is in place. A newer listener replaces the older one. |
| `POST shares/writing` | `{dev, ino}` | `{writing}`: whether a guest holds that inode open for writing (`Hub.Writing`), the P3 producers' busy check. |
| `GET shares` | | `{sessions, listening, peers}` |

- Grants are pushed whole after every registry change and before every guest mount, and the supervisor pushes them again every minute. Nothing is pushed until the agent has read `vol-shares.json`. An empty registry would otherwise strip the grants that the daemon kept serving through the restart.
- A grant is checked on every HELLO, a resume included, so a guest whose connection drops while no agent runs still resumes its session.
- The daemon's replica unmount (`CloseReplica`, and the retirement of an epoch) ends the sessions on that root itself, before it unmounts.
- The P3 producers stay in host-agent and hear the daemon's hub through `shares/observe` (`volShareObserve`), which follows the daemon the supervisor holds and listens again when the stream ends. A listener that falls behind keeps each path once, up to 65,536 paths; past that a change is dropped and the replica's next commit carries it, as it does for what guests change while no agent listens. A busy check the daemon does not answer counts as busy.
- A daemon that the agent starts afresh (after a handoff to another build, a changed `host.env`, a crash or a wedge) holds no grant, socket or session. The agent runs `volShareResync`: it pushes the grants, listens for every running VM that has a share, and remounts each guest, as an agent restart did before.

**Still open:** sessions do not survive the daemon itself. A deploy that
changes the agent build hands the daemon off, so a host roll to a new build
still ends live relays, and a process writing through a share gets
`ENOTCONN`. The data is still not lost, and the share is mounted again
within seconds. To close that gap, session state (go-fuse's node and handle
tables, the reply cache, in-flight requests) must be handed to the new
process, or nodefs must run in a process that is versioned apart from the
agent build.

**Tests** (`cmd/host-agent/vol_share_test.go`, real FUSE and the real relay,
on the runner):

- `TestVolShareWriterSurvivesAnAgentRestart`: a guest process keeps one file open on a share and appends numbered lines. The test drops all of the agent's in-memory share state and its daemon client, and cuts the guest's connection while no agent runs. Then it starts the agent again (`volShareStartup`). Result: no write error and every line on the host once, in order. The relay reconnected once and resumed, and the new agent's remount left it in place.
- `TestVolShareNewDaemonGetsTheRegistryAndRemounts`: the daemon is replaced, the agent resyncs, and the guest is mounted again and writes.
- `internal/vold/shares_test.go`: grant validation; a socket is served only while it has a grant; a second listen keeps the socket; a socket whose file went is served anew. The observe stream delivers each change once a listener is in place, and a newer listener ends the older stream.

## The drive index check (October 2026)

A drive merge trusts each side commit's index for what the mount changed,
and the head's index for what the next sync sends. `BuildDelta` keys index
objects by `(inode, i_generation)` so a path deleted and recreated on a
reused inode stays in the index (`TestMergeFoldDeleteThenRecreate`).

As a signal that an index lost a path anyway, the gateway checks a sample
of drive merges (`hosts/host-agent/internal/volgw/indexcheck.go`). It
compares each side index and the merged index with a full walk of the image.

| Host env | Default | Effect |
| --- | --- | --- |
| `PT_VOL_INDEX_CHECK_EVERY` | `0` (= 1 in 32) | One drive merge in N is checked, chosen by its new commit id; `-1` turns the check off. |
| `PT_VOL_INDEX_CHECK_MAX_ENTRIES` | `0` (= 200,000) | Heads with more entries are never checked. |
| `PT_VOL_INDEX_CHECK_ENFORCE` | off | `1` fails a diverged merge with `index_diverged` (the job blamed). |

By default the check only reports and never blocks. A full walk costs what
the whole volume holds, so it runs as an audit after the merge has
published, outside the volume's lock: the merged commit and the last
applied drive side commit, loaded from the store and walked. One audit runs
at a time per gateway, and a volume is audited at most once per 10 minutes;
other samples are dropped. A difference is logged
(`[volgw] <vol> index_diverged: …`), a difference the head already had is
logged as `inherited`, and an audit that cannot run is logged and skipped.
Each audit writes a `[perf] volgw <vol> index audit of merge …` line.

Under `PT_VOL_INDEX_CHECK_ENFORCE=1` the check runs inside the sampled merge
instead: every side and the result are walked before it publishes, the
merge's stats say so (`index_checked`, `index_diverged`), and a difference
fails it. That walk is what the merge then costs: on a 70k-file drive
volume, about a minute per image on prod, so a checked batch of 30 side
commits held the volume for up to an hour. Enforcing is opt-in for that
reason and another: the CP mints a new commit id for each dispatch, so the
retry of a refused merge is sampled afresh and most likely publishes anyway.
The only lasting effect of a refusal would be a parked drive.
