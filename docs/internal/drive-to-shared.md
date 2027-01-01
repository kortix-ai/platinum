# Drive to shared: moving drive volumes onto shared volumes, live

Status: built (`apps/api/src/vol/driveToShared.ts`), proven on rig3585. Not run on prod.

A *drive* is a block volume in drive mode: `volumes.fs_type = 'block'`, `sync_mode = 'drive'`
(ext4 on vold, every writable mount committing in the background and merged into one head).
A *shared volume* is `fs_type = 'sharedfs'` (metad + a per-host client, node share into the
guest). This converter moves a drive onto a shared volume **in place**: same row, same id, same
name, same size, same mount paths, with running sandboxes switched without a restart.

## 1. Design, twice

**A (built): control-plane orchestration over the two file APIs.** The control plane lists the
drive's head commit (the gateway's listing of that commit's `index.bin`), lists the shared
namespace of the same id (metad file API), plans the difference (`planTree`, a pure function),
and applies it: bytes stream from the drive's gateway into the file API's `PUT`. Passes repeat
until small; the running mounts are fenced and detached; a last pass; one transaction flips
`fs_type` and gives every sandbox a shared attachment at the same path. No host-agent or guest
agent change, so no host roll. Every step is a reconcile, so it is idempotent and resumable.

**B (not built): a host command.** A new host-agent op would open the drive's commit with
`volimg.LoadIndex` and `volgw.Gateway.Read`, write with `client2`'s `Lib*` calls in-process, and
could publish format 2 chunk lists without moving bytes. Faster per byte, but it is a new host op,
a host roll, a second copy engine beside the file API's, and the fence and flip still have to be
control-plane transactions. Picked A: one owner (the control plane already owns mounts, flips
and both file APIs), nothing new on the hosts, and the content seam below keeps B's only real
advantage (no byte copy) reachable.

## 2. Same row, `fs_type` flipped in place

Every reader branches on the row's `fs_type` (`api/volumes.ts`, `vol/mounts.ts` boot entry at
the `shareEffective === 'node' && fsType === 'sharedfs'` branch, `sharedfsMeter.ts`,
`service.ts`). metad names a volume by `volumes.id`. So flipping the one column in place moves
every path at once, and `/v1/volumes/:id`, the name, `PUT /v1/volumes/{name} {sync_mode:'drive'}`
(the open CompanyOS uses: the row keeps `sync_mode 'drive'`, so no `sync_mode_mismatch`), mount
specs and audit history stay valid. A new row taking over the name would change the id that
callers store, and the unique index `(org_id, lower(name))` would need the old row renamed first.

What a caller sees change: `type` reads `sharedfs`. The history does not change shape: `/commits`
lists the shared commits made since the flip and then the drive's block commits, as one timeline
(see §6), and every old commit id still reads, resolves and restores.

## 3. One volume, forward (`convertDrive`)

1. **Copy.** Pass from the head `H0` while the sandboxes write. A run's first pass lists both
   trees and copies what differs (type, size, mtime, mode, link target), so a rerun resumes
   whatever an earlier run left.
2. **Catch up.** Pass again from each newer head. These passes plan from the drive's commit diff
   alone (`diffCommits(prev, head)`, compared on the gateway from the two indexes), since the
   shared side already holds `prev`: their cost, and the pause's, is what changed, not the size
   of the drive. Until a pass copies ≤ 200 files (at most 4 passes).
3. **Seal.** For each running sandbox with the drive mounted, make the directory *under* the
   mount immutable through the guest exec (`mount --bind` of the parent's file system, then
   `chattr +i`, else a python3 or perl `FS_IOC_SETFLAGS`). Nothing sees it while the drive is
   mounted. Once the drive comes off, a create at the mount path fails with `EPERM` instead of
   landing on the root disk, where the shared mount would later hide it. The guest agent does the
   same for its own share mount points (`invm-agent volshare.go volShareSeal`) and unseals when a
   share comes off. **A mount that cannot be sealed is not switched live**: the volume answers
   `busy` and converts when that sandbox stops.
4. **Fence.** `volume.unmount` with its final commit for each of those mounts (the same op the
   detach API sends). Busy (a process holds a file or its cwd there) refuses: the mounts that did
   come off are put back as block mounts and the volume answers `busy`.
5. **Settle and final pass** from the head after the final commits (no merge or intent left), from
   the commit diff.
6. **Flip**, one transaction: the head is still the one copied, no row holds a device and no
   sandbox with a mount of it is coming up (its row is held first, so a start goes before the flip
   and is seen here, or waits for it and mounts the new type);
   `fs_type = 'sharedfs'`; every live row (parked by a stopped sandbox, held optional) gets the
   node-share columns, so its next boot mounts the shared volume (one parked in a running sandbox,
   which had no room for the disk, names no host until that boot); each detached sandbox gets a
   new shared attachment row at the same path, sub path, read-only and `required` flags, with its
   `volume.share.attach`.
7. **Attach.** If any attach fails, the volume is rolled back at once (§5): a sandbox without its
   drive is worse than a drive not moved.

While a mount is off, a detach of it answers 503 `volume_converting` (retryable): ended there, it
would come back. So does an attach at its path: with another mount there it could not be put back.
Once it is back, the detach also takes it off the journal (`leaveMove`), so no later pass of the
same move puts it back again; an attach that takes the path of one that waits does so too.

The writers' pause is step 4 to step 7's answer. During it a write fails (`EPERM`, retried by a
well-behaved writer); none is silently lost.

## 4. The content seam

`driveContent(drive, at, entry)` is the one function that produces a file's content for metad.

- **Primary path, once shared volumes are on format 2** (`feat/sharedfs-format2`, #3685, Allen's
  sign-off 2026-11-22): metadata only. #3685's file API takes
  `POST /v1/volumes/{vol}/adopt?path&org&mtime_ms&mode` with `{size, refs: [{sha, pack, off,
  stored, frame_raw, at, raw}], spans: [{off, len, ref, ref_off}]}` and stores only recipes. This
  function then returns that body for a file and the sink calls adopt instead of `PUT`; no byte is
  read or written. **Missing piece:** nothing produces that body for a drive file today, neither
  main nor #3685. It needs a gateway read (host-agent `volgw`) that maps a file at a commit to its
  pieces: index extents (`volimg.Entry.Extents`), the commit's image blocks (`LoadImage`,
  `BlockSHA`), each block's format 2 recipe, and the pieces' pack locations (`volume_chunks`).
  That is a host-agent endpoint and a host roll; until it exists the converter uses the fallback.
- **Fallback, and the only path today:** a shared volume stores its own 1 MiB chunks
  (`hosts/sharedfs/internal/wire/wire.go` `ChunkSize`), so the content is the bytes, streamed from
  the drive's gateway into the file API, which chunks them.

The tree (`planTree`), the passes, the fence, the flip and the rollback do not change between the
two. The rig proof (§8) used the byte-copy fallback.

## 5. Rollback (`rollbackDrive`)

Per volume, the reverse flip: detach the shared attachments (resealing each mount path at
once), write back what changed on the shared side since the flip (files newer than the drive's
head commit or missing on the drive; folders the drive lacks; paths the shared side removed),
flip `fs_type` back to `block`, and give each sandbox its block mount at the head again.

- Zero loss for writes made after the flip, with two gaps, both measured or bounded: the instant
  between the guest agent unsealing a share's mount point and the reseal (one exec), and a files
  API write to the shared volume between the write-back and the flip.
- Links made on the shared side are not carried back (the block file API makes none); the
  outcome counts them. Files written back get a new mtime (the block file write sets none).
- Each file written back is one block commit; a rollback is meant for the window right after a
  conversion, not for weeks of shared writes.
- metad keeps the shared namespace after a rollback; a later forward run reconciles it.

## 6. History, quota, billing, usage

- **History, one timeline** (`vol/sharedfsHistory.ts`, the CompanyOS calls in brackets):
  - kept on the block side: `head_commit_id` keeps naming the drive's last commit, and its commits
    stay in `volume_commits` and S3, retained by the normal retention pass (`gc.ts retainVolume`
    reads every `vold` volume, `fs_type` aside) and kept reachable by the block sweep;
  - `GET /commits` (Files versions, artifact history) lists the shared commits, newest first, then
    the block commits; `before` pages across the two; the oldest shared commit's `parent_id` is
    the drive's last block commit. A volume made shared has no head commit and lists as before;
  - `GET /commits/:id` with an old id answers the block commit (`blockRef`);
  - `files`, `files/stat`, `files/content` with `at=<old id>` (file versions, artifacts by old
    commit id) read the block commit through its gateway, as on the drive;
  - `POST /restore {to: <old id>}` writes that commit's tree into the shared volume (the
    converter's reconcile pass: what differs, removals included) between a `pre-restore`
    automatic commit and a `restore` commit, so it shows as a restore and can be undone. Whole
    volume only (a `path` restore to an old id is a 422).
- **New versions** (`vol/sharedfsCheckpoint.ts`): every 5 s the leader reads, in one file-API
  usage batch, the head of each shared volume with a live read/write mount, a noted files-API
  write, or a change not yet versioned. A volume gets a commit once its head stands still for
  10 s, or 60 s into continuous writes; kind `api` (author `api_key`: CompanyOS's edit by the
  drive) when a files-API write was noted, else `sync` (author `sandbox`: a session's sync). Today's
  drives make about 13 commits an hour per active drive; this makes one per burst and at most 60
  an hour, and retention bounds what is kept. A state a commit already names (a restore) gets none.
- **Billing:** the block sweep bills `fs_type = 'block'` only (`service.ts`, the `unmoved`
  predicate), and the shared meter bills `fs_type = 'sharedfs'` (`sharedfsMeter.ts`), so the
  flip hands the bill over. The retained block history is not billed while the volume is shared.
- **Quota:** the meter pushes `max_bytes` to metad every minute (`sharedfsQuota`); the row's size
  and limits are unchanged. Writer cap 100 per shared volume (`admitSharedfsWriter`) applies.
- **Usage:** `logical_bytes` / `file_count` come from metad's counters on the next meter pass.

## 7. Load

- **Postgres (prod, 65/100 connections):** the converter runs inside the CP process and uses its
  pools; nothing holds a transaction across a copy. Measured on the rig: at most 1 to 2 busy CP
  connections during a run (the CP's own background work included). The flip is one short
  transaction per volume.
- **metad (on the same Postgres):** each file is a few metad transactions through the file API's
  one writer client per volume. Bounded by `parallel` (volumes at once, default 2, max 8) times
  `copy_parallel` (files in flight per volume, default 8, max 16).

## 8. Measured on rig3585 (2026-11-22)

Mac CP (:3592) to allen-metal over Tailscale, 158 ms RTT, ~1 MB/s Mac uplink: every op is a
long round trip and every byte crosses the Mac twice, so these are rig-bound upper figures.

| Scenario | Result |
|---|---|
| idle drive, 4 files in 4 folders (files API) | converted in 4.9 s; listing and bytes equal; PUT open, files API, history after: OK |
| live drive, writer appending every 20 ms | converted, pause 2.2 s; 843 writes ok, 96 refused (EPERM) in the pause, **0 lost**; tree (types, modes, links, md5) equal |
| 10k files + 128 MiB, mounted | 10,004 files / 137 MB first pass 883 s (11 files/s, link-bound); final pass from the diff 0.3 s; pause 4.8 s; tree with md5 of every file equal |
| CompanyOS-style attach (`share:'node'`, `subdir`), two hosts | both switched live, pause 1.6 s; subtree equal; writes land in the subdir |
| failAt copy | failed at copy, still block, sandbox's drive untouched |
| failAt attach | rolled back on its own (pause 1.0 s), block mount back, tree equal |
| rollback after shared writes | pause 3.2 s; creates, edits, removals, modes all on the drive |

## 9. Runbook (prod)

Not run. Prereqs, in order:

1. #3585 deployed with its migrations (0196–0198, hand lane) and shared volumes **on** for the
   target orgs: metad running next to the CP with this branch's file API (it adds
   `POST …/symlink` and `mode`/`mtime_ms` on `POST …/mkdir`), the CP's
   `PT_SHAREDFS_FILES_URL` / `PT_SHAREDFS_FILES_TOKEN` set, every host reporting `sharedfsV ≥ 1`.
2. This branch's CP deployed. No host roll, no migration.

Per org (Allen's `org_01KVEAMYBS9HKQJVM3D39B68QT`, then `org_01KVJSRFEQQQK4G1XGXT9SXKPT`, then
Kortix `org_01KVE121TXMT2H3JW4RAETZ3FV`, then the rest):

```bash
A="authorization: Bearer $ADMIN_TOKEN"; U=$CP/internal/admin/vol/drive-to-shared
curl -sH "$A" -XPOST $U -d '{"org_ids":["<org>"],"dry_run":true}'                    # what it would take
curl -sH "$A" -XPOST $U -d '{"org_ids":["<org>"],"max":5,"parallel":1}'              # canary: 5 smallest
curl -sH "$A" $U/<run_id>                                                             # outcomes
curl -sH "$A" -XPOST $U -d '{"org_ids":["<org>"],"parallel":2,"copy_parallel":8}'    # the org
curl -sH "$A" -XPOST $U/<run_id>/stop                                                 # stop after in-flight
curl -sH "$A" -XPOST $U -d '{"volumes":["vol_…"],"rollback":true}'                   # one back
```

Watch while it runs: `pg_stat_activity` count, metad latency, the shared meter, the outcomes'
`pauseMs`. Rerun an org until only `busy` is left; `busy` ones convert as their sandboxes stop.
A drive with its own `retention` is never moved: an org's listing leaves it out, and a dry run
that names it in `volumes` lists it with `blocked: "own_retention"`. `max` counts only the drives a
run will try, so a named blocked one never takes a slot. A move that stops after its copy because a
`PATCH` gave the volume a retention removes that copy, every root entry of it (the outcome's detail
says how many; a partial failure says how many failed and how many remain).

One move of a volume at a time, across control planes: a move holds a lease row in `leader_lease`
(scope `drive-to-shared:<volume id>`, 10 min TTL, renewed every minute) from its first step to its
outcome. A second move, or a rollback, meanwhile answers `busy` at `check` ("another run is moving
it"); a rollback holds the same lease. A control plane that dies mid-move frees the volume one TTL
later.

A lost lease stays lost. A renew only extends the run's own row while it is live (`holder` is the
run and `expires_at > now()`); it never re-creates a row that lapsed, was released, or that
another run claimed. The run records the loss (a renew that found no live row, or no successful
renew for 480 s by its own clock: 120 s before the row can lapse, so one missed renew is harmless
and a write checked just before the limit still lands before the row lapses) and checks that
record before each step that writes: each copy pass, each attempt of each file write (a retry
after a 503 is checked again), the seal, each detach, the final pass, the flip and each attempt of
each remove of a stopped move's copy. Recording the loss aborts the file API calls in flight. The
limit that remains: metad can still apply an aborted call after another run claimed the volume. A
request it received in full completes. An aborted streaming put without a declared size is
published with the bytes metad received, possibly none (an empty or truncated file); the copy pass
declares every file's size, metad refuses a short body, and its aborted puts leave nothing. The next
holder's first pass is a full compare and rewrites what differs. Only a fencing token that metad
checks on each write closes this. A run that finds the lease lost stops (`failed`, the detail says "this run
no longer holds the move lease") and the volume stays block. A stopped move renews the lease
first, then reads `fs_type` and `retention`, and removes its copy only when the volume is still
block, has a retention, and the run still holds the lease (checked again before each remove).
Before the flip the run reads the shared copy's head stamp (outside the transaction, so no row is
locked across the file API call) and compares it with the stamp after the final pass; the flip's
transaction then checks that the lease row is still its own (`FOR UPDATE`). Since a lost lease is
never held again, a row the run still holds there was held without a break, so no other move ran
between the head read and the flip. Either check failing is `failed` at `flip`.

## 10. Open decisions

- Billing of the kept block history: not billed while the volume is shared (the sweep bills
  `fs_type 'block'` only). Retention keeps the newest 50 block commits for the volume's life, so
  this is up to about the drive's size per volume. Either bill it (the sweep records the block
  side's bytes for a converted row, and the shared meter bills metad's stored bytes plus those),
  or let the block side age out after the 7-day window once a volume is shared.
- Live switch of a sandbox whose image lacks chattr, python3 and perl: today it waits for the
  stop. A guest agent verb that seals (or a share mount that replaces a hold) would remove that
  wait, at the price of a guest agent change that reaches a sandbox at its next boot.
