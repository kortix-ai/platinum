# Volume format 1 to 2 conversion

Re-chunks the head image of one format 1 volume into format 2 (FastCDC chunks in
packs, a recipe per block, deduplicated through the chunk catalog) and flips
`volumes.vol_format` once the result verifies. Admin only; one volume at a time.

```
POST /internal/admin/vol/convert
{"volume": "<name or id>", "org_id": "...", "wait": true}
   -> 200 {"state": "done", "vol_format": 2, "result": {...}}      converted
   -> 200 {"state": "converted"}                                    already format 2 (idempotent)
   -> 202 {"state": "queued" | "running", "command_id": ...}        started or joined
   -> 409 volume_mounted | root_disk_not_supported | head_not_durable | no_head
   -> 503 unavailable                                               no host with volConvertV >= 1
```

Optional: `host_id` (pin the host), `verify_only` (store nothing, flip nothing, report
which blocks have a valid recipe), `allow_root`, `batch_blocks`, `parallel`.

## How it works

The commit (image.json, map segments, index) is the same in both formats: a block is named by
the sha of its bytes whichever way it is stored. So converting never touches a commit.

1. The CP sends `volume.gateway.convert` to a host that advertises `volConvertV` and
   `volChunkV` (the volume's own gateway host first). The host (volgw/convert.go) reads the head
   image, cuts each block along the files that own it (the commit's own index gives their
   extents; a full walk of the image if it has none), claims and reuses chunks the org already
   stores, stores the rest, and writes every block's recipe. It takes no volume lock and
   writes no commit.
2. It then verifies each distinct block: assembled from its recipe alone (read fresh, past every
   cache), checked against the sha the map names, and compared byte for byte with the whole copy
   under `blocks/<sha>`. A block that fails is converted once more; one that fails again leaves
   `verified: false`.
3. On a `done` result with `verified: true` for the commit that was converted, the CP flips in one
   statement (vol/convert.ts `flipVolumeFormat`): still format 1, head unchanged and durable, no
   live mount or node replica. A head that moved is not flipped; the next round (up to 3)
   converts only what the new head changed.

## Safety

- Nothing is deleted. The whole blocks stay reached by the commits that name them and leave only
  through the sweep, after no retained commit reaches them and the 48 h trash floor.
- Every reuse of a chunk claims its pack (the writer's own rule). A block the host's journal
  skips was stored at most 6 h ago; `TestConvertJournalKeepsTheGCMargin` pins that
  6 h + `PackTrustedFor` + the 4 h command window stays under the floor.
- Recipes of the converted blocks exist before the flip; the sweep reaches packs through the
  recipes of `vol_format >= 2` volumes. Before the flip the packs are unreached but younger than
  the trash window; a conversion abandoned there leaves garbage the sweep removes.
- Idempotent and resumable: a converted volume answers `converted`; a running conversion is
  joined; one that verified but was never flipped (the CP restarted) is flipped by asking again;
  a host that died resumes from the recipes it stored.
- A mount that opens in the window between the flip's check and its commit runs format 1
  commits on a format 2 row. That is valid (readers of both formats read both, and the sweep
  treats absent recipes as whole blocks); its next mount takes format 2.

## Root disks

Every new volume is format 2 (vol/service.ts `NEW_VOLUME_FORMAT`): data volumes, temporary
ones, root disks and forks, whatever the flags, the org's override or the source's format. A
fork of a format 1 volume is format 2 from its first commit. Its head shares the source's whole
blocks without recipes (unlike a converted volume's), which a format 2 read finds after its
recipe lookup misses; what it writes from then on is chunked. A volume that exists keeps its
format until it is converted. Without fast ack (the L2 and flags.vol_fast_commit_ack, both off by
default) a format 2 root writes its chunks before the save is acknowledged, so a large install
saves several times slower than a format 1 root's did. A format 2 root keeps the fast ack and the RPO of a
format 1 root, and its host saves it when its file index cannot be built (vold `softIndexOK`).
Existing format 1 roots are refused here unless `allow_root`: the flip needs the box stopped, and
converting one is a decision of its own.

## Throughput

See the PR for the measured numbers. `TestConvertLive` (gated on `PT_CONVERT_LIVE=1`) builds
volumes from a directory on a real object store and reports each phase.

## Bulk runner

`apps/api/scripts/vol-convert-bulk.ts` (library: `vol/convertBulk.ts`) walks the eligible format 1
volumes and feeds them to the same conversion a few at a time. It writes `host_commands` directly, so
run it where the control plane's `DATABASE_URL` is; the flip still happens in the control plane when the
host answers. Dry run is the default.

```
bun scripts/vol-convert-bulk.ts --vulcan-org <id|slug> --kortix-org <id|slug>              # plan with sizes
bun scripts/vol-convert-bulk.ts --vulcan-org ... --kortix-org ... --execute \
    --max-per-host 2 --max-in-flight 4 --budget-gib-per-hour 200 --state-file /var/tmp/bulk.json
```

- Order: Vulcan sticky-disk sources (non-fork volumes of the Vulcan orgs), then Kortix drive-mode
  volumes. `--include` adds `vulcan_fork`, `kortix_other`, `other`; nothing else is touched. Within a class
  the smallest volumes go first.
- Eligible: still format 1, head durable, no live mount or node replica, not a root disk (unless
  `--allow-root`), no conversion in flight, fewer than `--max-attempts` (2) failed or unverified
  conversions in the last 24 h. Dry run prints the skipped counts by reason.
- Limits: per-host and global in-flight counts, and a rolling-hour byte budget (the volume's logical
  bytes, else its image size; a volume bigger than the budget starts alone in an empty hour). All three
  are read from `host_commands`, so a restart or a second runner sees the same load.
- Failures are reported (`host_failed`, `not_verified`, `stuck`, `not_flipped`) and skipped; the failed
  command is the record, so there is no state to lose. Refusals that clear on their own (mounted,
  head not durable) are skipped for the run and picked up by the next one.
- Resume: run it again. Converted volumes are no longer candidates, in-flight ones are joined and counted
  against the caps. `--state-file` is only a progress snapshot for the operator. SIGINT/SIGTERM stop
  starting new ones; started conversions finish on their own.
