# vold flush durability (internal)

A block volume's flush level decides what a guest `fsync` or FUA write waits
for. It is off by default: every mount is `commit`, exactly as before.

| Level | A flush returns after | Survives |
|---|---|---|
| `commit` (default) | nothing: it schedules a commit | host loss only for committed data (RPO = commit cadence) |
| `node` | the epoch overlays and bitmaps holding blocks dirtied since the last flush are fdatasynced, and `state.json` when its epochs changed | nothing more than `commit` yet: `Recover` still discards an open mount's state from an earlier boot, and a vold crash keeps the page cache anyway |
| `peer` | `node`, plus those blocks and a flush manifest are on the regional L2 (S3 when there is no L2 or it fails) | host loss, for flushed data, once something replays the manifests (S2, not built) |

Code: `hosts/host-agent/internal/vold/flushdur.go`. Tests:
`flushdur_test.go`, `flushgolden_test.go`.

## Turn it on

| Where | How |
|---|---|
| One mount | `Policy.Durability`: `"commit"`, `"node"` or `"peer"` (not sent by the control plane yet) |
| One host | `PT_VOL_FLUSH_DURABILITY=node\|peer` on host-agent: the level of every mount whose policy names none |
| Flush deadline | `PT_VOL_FLUSH_TIMEOUT_MS` (default 30000). Past it the flush fails with EIO |

Read-only mounts and views are always `commit`. `peer` uses the L2 only when
`Policy.L2` is on and the host has one.

## How a flush works

1. Writes mark their 1 MiB blocks in the mount's dirty-since-flush bitset,
   after the bytes land in the overlay.
2. A flush takes the set, then pins the layer set. The first flush of a
   `Mount` also takes every block of the uncommitted epochs (the set is in
   memory, so this covers a daemon restart and a policy changed at reopen).
3. `node` and `peer`: fdatasync and msync the epochs holding those blocks.
4. `peer`: read each block as the guest sees it and put it on the L2,
   pinned for an hour like a fast-acked commit block. Holes and blocks equal
   to the base are not copied.
5. `peer`: put the manifest on the L2 and write its sha, fsynced, to
   `<data>/flushmf/<mount>.g<generation>.json`.
6. Flushes that arrive while one runs share the next one.

A failed flush returns EIO and puts its blocks back for the next one.

The flush a commit's own freeze sends still does not schedule a commit. Under
`node` and `peer` it is made durable like any other, because the block layer
may have merged a guest `fsync` into it.

## The manifest

A content-addressed JSON object (key = sha256 of its bytes):

```json
{"v":1,"volumeId":"vol_…","mountId":"vm_…","generation":3,"seq":7,"epoch":12,
 "epochs":{"11":"vc_…"},"baseCommitId":"vc_…","prev":"<sha of seq 6>",
 "blocks":{"40":"<sha>","41":""},"parts":["<sha>"]}
```

- `blocks`: each block written since the previous flush, as of this flush.
  `""` is a hole.
- `epoch`: the active epoch when the flush took its blocks. A commit of any
  lower epoch holds nothing the manifest needs.
- `epochs`: the uncommitted epochs and the commit ids they will commit as.
- `parts`: more `blocks` when a flush has over 8192 (the L2 caps an object
  at 2 MiB).

The image the last flush acknowledged is the generation's newest commit (made
from epoch E) plus the manifests with `epoch > E`, oldest first
(`LoadFlushManifests`, `RebuildFromFlushes`).

## The chain in object storage and the replay (milestone A)

Hosts at vol_v 15 keep a `peer` mount's chain in object storage
(`flushchain.go`), and a fresh open replays the previous generation
(`replay.go`, `docs/internal/shared-volumes.md` §4.4):

- Every durable flush creates a link, create-only, at
  `vol/<org>/<volume>/flushchain/<mount>/g<gen>/<seq>`. The flush is
  acknowledged only after it lands.
- Before a commit is submitted, the mount records its epoch at
  `…/g<gen>/c/<commitId>` (create-only). A replay then always knows which
  epoch the head commit holds.
- A start of an fsync-class mount (`volumes.durability = 'fsync'`, a single
  writer, a host at 15) carries `replay`: the previous generation. That is
  the `sandbox.create` boot of a root disk or exclusive mount
  (`rootVolume.ts` re-points them first) and a memory resume's re-point
  (`mounts.ts withReplay`).
- The generation before a start is not always the one holding the flushes:
  a start that failed before its host opened it leaves it empty. So `replay`
  carries a `floor` (at or below the last generation of this mount that
  committed), and vold seals each generation from the one before down to the floor,
  and replays the newest whose chain holds a flush. It looks at every one, 32
  at a time after the first: a walk that runs out of time refuses the open,
  and the next start tries again. A chain with only a seal counts as empty: a replay that crashed before its own
  durable flush left the one below it unconsumed. A chain a later generation
  already committed is never laid again (the head is not one of its commits).
  Tests: `TestReplayAfterHostLossAndFailedStartsKeepsEveryAckedFlush`,
  `TestReplayWalkNeverReappliesACommittedChain`.
- The new generation records the chains its replay sealed (`sealedChains` in
  its state). Once one of its commits is head, it prunes them in the
  background: an empty generation entirely, the chain it took over down to
  its seal. That one object per host loss keeps the lost host refused; a
  failed prune is retried after the next commit. The new
  host seals that chain (a link at the next seq), loads its manifests, lays
  every acknowledged block the head lacks into the new generation's first
  epoch, and runs one durable flush at `peer` before the guest boots.
- An open that cannot have every acknowledged flush is refused
  (`replay_incomplete`, alert `vold.replay_refused`; hosts from vol_v 18): the
  store keeps no chains, or, with `replay.strict`, the newest chain has flushes
  past the mount's last commit (`replay.lastCommit`), does not belong to the
  head, and no later generation made the head. The chain is kept.
  To get out: start on a host that can read the chain; restore the volume to a
  version, which starts at that version without the flushes; or fork it, which
  copies the head and leaves this volume as it is.
- The old host's next flush cannot create its link, fails with EIO and
  alerts `vold.flush_sealed`.
- A retired generation's chain is deleted in the background.

## Not done yet

- The host-kill drill (zero acknowledged fsyncs lost) on Development.
- Flush blocks are pinned on the L2 for one hour and never unpinned early.
  If commits stall longer, the copies can be evicted.
- A flush that cannot reach the L2 or S3 within `PT_VOL_FLUSH_TIMEOUT_MS`
  fails with EIO. `commit` never fails a flush; under `node` and `peer` an
  ext4 or xfs guest treats a failed flush as a journal error and may remount
  read-only. A commit freeze (held for 10 s) also waits on its own durable
  flush, so a slow L2 can make the freeze fail and the commit retry.
- `<data>/flushmf/<mount>.g<gen>.json` is removed when the mount is retired.
  A mount lost to a host reboot keeps its head file (the only local pointer
  to its chain) until S2 consumes it.
- The ublk device does not advertise FUA. The guest's FUA writes arrive as a
  write followed by a FLUSH, which works but costs a second request.
