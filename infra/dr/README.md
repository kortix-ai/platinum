# infra/dr: independent disaster-recovery backup (v1)

A second, independent copy of one region's object storage and Postgres in a DR
bucket at another provider, with restore points that say exactly what they
cover, and a drill that proves a restore point restores.

**Status: OFF by default and not deployed.** No timer, unit, workflow or cron
runs it. Every command that writes refuses to start without `PT_DR_ENABLED=1`.
Everything here was tested only against local MinIO and Postgres containers.

| File | What it is |
| --- | --- |
| `dr-sync.ts` | Mirrors one region's bucket into `<PT_DR_S3_PREFIX>/<region>/<key>` by the rules file; writes the restore point `runs/<UTC ts>.json`. Also `--direction restore` (DR -> an empty bucket). |
| `db-export.sh` | `pg_dump -Fc` of the region's Postgres into `db/<UTC ts>.dump` + `.dump.json` sidecar (sha256, size, snapshot window, versions). |
| `restore-drill.ts` | Restores a restore point's dump into a scratch Postgres, samples stopped sandboxes, templates and volume head commits, verifies every object their rows reference in the DR bucket, prints a pass/fail table. |
| `rules.default.json` | Default rules (immutable / mutable / exclude per prefix), each with its justification and code citations. |
| `lib/` | `creds.ts` (0600 credential files, guarded clients, retries, rate limits, UTF-8 key order), `rules.ts`, `list.ts` (sharded streaming merge-join), `copy.ts` (ETag-preserving copies), `decide.ts` (the rule table), `ageledger.ts`, `etag.ts`, `runfile.ts` (restore point + seal rule), `formats.ts` (manifest/volume formats), `pgurl.ts`, `dbupload.ts`. |
| `test/` | `unit/` (bun test, offline), `e2e.sh` (two MinIO), `pg-e2e.sh` (MinIO + two Postgres). |

The listing, retry and credential code is ported from the Wasabi -> OVH
migration tooling (`differ.ts`, `lib/creds.ts`, `lib/rawcopy.ts`) with its
safety properties kept: 0600 credential files only, secrets never in argv or
logs, retries with full jitter on 503/429/5xx/network, a rate limiter per side,
UTF-8 order assertions on every LIST stream with abort on disorder, flat memory.

## Running it

```bash
cd infra/dr && bun install
# 1. the dump first (its snapshot must precede the sync, see "Consistency")
SIDECAR=$(PT_DR_ENABLED=1 DATABASE_URL=... ./db-export.sh --region eu --target-env /etc/platinum/dr-eu.env)
# 2. then the objects, binding the dump into the restore point
PT_DR_ENABLED=1 bun dr-sync.ts --region eu --source-env /etc/platinum/dr-source-eu.env \
    --target-env /etc/platinum/dr-eu.env --db-dump "$SIDECAR"
# 3. prove it (any time later; scratch Postgres only)
PT_DR_SCRATCH_DATABASE_URL=postgres://...@127.0.0.1/scratch bun restore-drill.ts --region eu --run 20261221T040000Z
```

Credentials: source `PT_S3_{ENDPOINT,REGION,BUCKET,ACCESS_KEY,SECRET_KEY,PREFIX}`
(the control plane's names) and DR `PT_DR_S3_{...}`, from the environment or a
0600 `KEY=value` file (`--source-env`, `--target-env`; the s3-migrate short
names `S3_*` work too). The database URL comes from `PT_DR_DATABASE_URL` /
`DATABASE_URL` or one line on stdin (`--database-url-stdin`), never argv:
`lib/pgurl.ts` turns it into libpq variables plus a 0600 pgpass file, so
`pg_dump`, `psql` and `pg_restore` run with no connection string in argv.

The source client can only LIST/HEAD/GET (`GuardedS3`, a command allowlist); the
DR client can never send a delete. dr-sync refuses to run when source and target
are the same bucket, when the DR bucket is unversioned (`--allow-unversioned-target`
overrides), or when the source has a top-level prefix named `db/`, `runs/` or
`state/` (the DR's own files live there).

Useful options: `--dry-run` (lists and decides, writes action lists, copies
nothing; needs no `PT_DR_ENABLED`), `--prefix P` (a sub-tree; status `partial`),
`--concurrency` (shards), `--copy-concurrency`, `--src-rps` / `--dst-rps`
(requests/s per side), `--src-mbps` (read bandwidth from production),
`--byte-budget-mib` (bytes in flight), `--resume` / `--abandon` (an unfinished
run), `--write-actions` (TSV action lists in the state dir).

Resumability: the shard list is persisted at discovery; a shard is marked done
(with its counts and deferrals) only after its copies finished. A killed run
refuses to restart until `--resume` or `--abandon`. A resumed run IS the
original run: same run id, cutoff, rules, `--prefix` and `--db-dump` (other
values are refused), and the failures of the shards it finished before still
count. Re-running from scratch is also safe: a key already in DR with the same
size and ETag is `same`.

Status: `complete` only when every key was listed, every copy succeeded and no
eligible immutable object changed or vanished between listing and copy;
otherwise `complete-with-failures` (exit 1), `partial` (`--prefix`), `aborted`
(exit 3). Only `complete` runs count towards sealing a restore point. A failed
upload of the run file or the age ledger also exits 1.

The age ledger is never silently reset: if the local copy is missing or
unusable and the DR copy cannot be read, the run refuses
(`--reset-age-ledger` starts the record over; deferred keys then wait one more
min-age).

Outputs: one JSON line on stdout; in `state/<region>/runs/<id>/` the run file,
`failures.jsonl`, deferrals, action lists; in the DR bucket
`runs/<id>.json` (the restore point) and `state/age-ledger.bin`.
Exit: 0 complete, 1 complete with copy failures, 2 refused/usage, 3 aborted.

## Rules

Ordered, first match wins, last rule is the catch-all. `{P}` = `PT_S3_PREFIX`
(`prod`), `*` = one path segment (deliberately no `**`, so a rule can never
reach into a customer's own folder that happens to be called `trash/`).

| Class | Behaviour |
| --- | --- |
| `immutable` | copy if missing; **never overwrite** (a differing source is counted `immutable-differs`; every write, single PUT, streamed PUT or multipart completion, carries `If-None-Match: *`, and a refusal is settled by reading the target's ETag); age gate applies |
| `mutable` | copy when missing or size/ETag differ; overwrites the current DR version, **DR versioning keeps the old one**; no age gate |
| `exclude` | never copied; whole excluded prefixes are not even listed |

Nothing is ever deleted from the DR bucket (v1). Keys gone from the source are
only counted (`gone-from-source`).

Defaults (`rules.default.json` has the full citations):

| Prefix | Class | Why |
| --- | --- | --- |
| `{P}/chunks-trash/`, `{P}/gc-state/`, `{P}/vol/_trash/`, `{P}/vol/*/trash/`, `{P}/sharedfstrash/`, `trash/`, `{P}/trash/`, `build-contexts/`, `{P}/build-contexts/`, `migration/`, `{P}/migration/`, `bench-tmp/`, `{P}/bench-tmp/` | exclude | GC quarantines, GC state, transient build inputs, migration markers, bench scratch |
| `{P}/chunks/` | immutable | key = sha256 of the raw chunk, HEAD-dedupe, a refresh is a same-bytes self-copy (`cas/upload.go`) |
| `{P}/vol/*/blocks/`, `maps/`, `idx/` | immutable | content-addressed by sha256 of the raw bytes (`volimg/ids.go ObjectKey`, `volimg/store.go putObject`); "Commit roots, map segments and index pages are immutable and content addressed" (`apps/api/src/vol/sweep.ts`). A re-PUT (PutFresh, small metadata) carries the same raw bytes, maybe enveloped differently; readers verify the sha, so any stored version is valid |
| `{P}/vol/*/packs/` | immutable | `PutPack` refuses a body that does not hash to its name (`volimg/chunkstore.go`) |
| `{P}/vol/*/recipes/` | **mutable** | not write-once: keyed by the block sha but **replaced** when a later write or pack compaction stores the block over other packs (`PutRecipe` "always writes"; sweep.ts "A block's recipe ... is mutable") |
| `{P}/vol/` (rest) | mutable | `commits/<id>/commit.json` is rewritten by the reconciler; `index.bin` of a recorded commit has been overwritten in production and `indexRepair.ts` then re-points the row to the stored bytes, so commit files are not provably write-once; `tags.json`, sub_path caches, flush chains, `_platform` seeds |
| `{P}/sharedfspacks/` / `{P}/sharedfsrecipes/` | immutable / mutable | the legacy shared-volume base store (`metad` `objKey = Prefix + kind + "/"`); the `sharedfs` prefix value is **inferred** from the bucket listing |
| `{P}/vms/*/generations/` | immutable | one directory per stop: generation = unix ms + 128 random bits, objects written before the immutable descriptor whose ETag the row pins; only the leak reaper deletes old ones (`snapshot_s3.go`, `storageLeakReap.ts`) |
| `{P}/vms/` (legacy fixed manifests), `{P}/templates/`, `{P}/backups/`, `{P}/archives/` | mutable | rewritten in place; rows pin ETag or sha256 |
| `orgs/`, root `backups/`, `data/`, `platinum-preservation-v1/`, everything else | mutable | until the writing code proves write-once; nothing unknown is silently excluded |

## The age gate, and why it needs a ledger

Immutable objects first observed less than `--min-age` (default 24h) ago are
deferred. LastModified alone cannot measure age here: a dedupe hit refreshes a
chunk by a metadata-replacing self-copy (same bytes and ETag, LastModified =
now), and small map segments and index pages are simply PUT again on every
use. A hot object's LastModified is always young, so a gate on it would defer
it **forever** (the e2e proves the ledger fixes this: a refreshed chunk with a
1 s old LastModified is copied). The age ledger keeps, per deferred key, the
earliest LastModified any run observed (12 bytes per key: a 64-bit key hash and
the time; ~60 MB for 5 M deferred keys), locally and in the DR bucket
(`state/age-ledger.bin`). An object is eligible when
`min(observed LastModified, ledger) <= run start - min-age`. A complete run
replaces the ledger; a partial or aborted one merges it (min), so no key loses
its earliest sighting.

## Consistency and RPO

**1. What a DB snapshot at T references.** Rows name S3 objects: a stopped
sandbox's `snap_refs_descriptor_key` + `snap_refs_descriptor_etag` (the
descriptor names the rootfs/memory manifests with their sha256 and the sidecar
with its sha256; manifests name chunks by sha256), `backup_s3_key/etag`,
`archive_s3_key/etag`; a template's `manifest_s3_key` + `manifest_sha256`; a
volume commit's `image_sha`/`index_sha` (commit dir), which name map segments,
blocks or recipes -> packs, and index pages by sha256. Writers make an object
durable before the row that names it commits ("Chunks, manifests, and the
sidecar are durable before this object appears", `snapshot_s3.go`; a commit's
files before its intent), so **every object a snapshot at T references existed
at T**.

**2. Why immutable objects copied after T suffice.** An immutable key's bytes
never change, so a copy taken at any time after T holds exactly what the row
meant. The only question is whether the object still exists when it is copied.
GC moves an object only when it is unreferenced **and** its LastModified is at
least W = 48 h old (`casGC.ts SAFETY_WINDOW_MS`; the volume sweep's trash window
is "at least 48 h", `metad/recipes.go`). So every object stays in its live
prefix for at least W after its last LastModified.

**3. Capture latency.** With the ledger an immutable object is copied by the
first run that starts at least A (= min-age) after the start of the first run
that listed it. With runs every Δ and a listing that takes d, the worst-case
latency is **L = A + Δ + d**. Hence:

- **L < W** (e.g. A = 24 h, Δ = 12 h, d < 12 h): every immutable object ever
  written is in DR before GC can take it. No dump ever has a hole. The price:
  no garbage filtering at all (see cost).
- **L >= W**: objects that die between W and L are never copied: garbage (the
  intent) **and** objects a dump referenced and that were dereferenced soon
  after (a hole in that dump). S3 metadata cannot tell the two apart.

So **a 24 h gate filters almost no chunk garbage**: GC keeps every object at
least 48 h, so a daily run sees it at an age of 24 to 48 h and copies it. The
gate only delays. To actually skip garbage, A must exceed W plus the GC cadence
(daily at 04:00 UTC, runs up to 12 h): A ≈ 96 h, and then a restore point is
whole only for objects that survive to capture. The clean way to get both is
L < W plus a DR-side GC (v2) that deletes DR objects no retained dump references.

**4. Sealing.** Order per run: dump (snapshot inside `[startedAt, finishedAt]`
of the sidecar), then sync, mutable-heavy shards first. Restore point R (dump D)
is **sealed** by the first complete run R_k with `start(R_k) - A >= start(R_1)`,
R_1 being the first run after D finished, with no failed or aborted run and an
unbroken ledger chain in between (`lib/runfile.ts evaluateSeal`). With A = 24 h,
Δ = 12 h the newest sealed restore point is about 24-36 h old. The drill reports
`sealed`, `sealed-gap-risk` (some run in the window had L >= W, or no complete
run in the 24 h before the dump), `pending` or `broken`.

**5. Mutable keys: the exact gap.** The DR has a version of key K iff some run
listed K while that version was current. A dump at T references the version v
current at T. v is missing iff it was written after the previous run listed K
**and** replaced again before this run lists K (after T): the window is
(previous listing of K, T) for the write and (T, this listing of K) for the
replacement; dump-first plus mutable-first keeps the second short (dump time +
time to reach K). DR versioning keeps every version a run copied; the drill
finds the row's version by ETag or sha256 among noncurrent versions (the
pg e2e checks a backup that changed after the dump this way). Mutable keys no
row pins (`commit.json`, `tags.json`, legacy `vms/*` manifests, cell objects)
restore to the latest copied version, which may be newer than T.

**6. RPO.** Postgres: Δ (one logical dump per run; no point-in-time recovery).
Immutable objects: nothing beyond the dump's, once sealed (A + Δ after the dump).
Mutable objects pinned by rows: the window above. Running sandboxes: their last
continuous backup (`backup_interval_min`, 60 min) plus Δ.

## Postgres export

`pg_dump --format=custom --compress=zstd:3 --lock-wait-timeout=60s` (gzip 6 on
pg_dump < 16), no connection arguments. What it does to production, verified
on the test server's statement log (`log_statement=all`):

- `SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`: one consistent
  snapshot; nothing is written.
- `LOCK TABLE <every table> IN ACCESS SHARE MODE`, held for the whole dump.
  ACCESS SHARE does not block INSERT/UPDATE/DELETE or readers. It conflicts
  only with ACCESS EXCLUSIVE (ALTER/DROP/TRUNCATE/VACUUM FULL): a migration that
  starts mid-dump waits, and the migrator gives up after its `lock_timeout`
  (10 s, `apps/api/src/db/migrate.ts`) and retries instead of queueing the app
  behind it. `--lock-wait-timeout` is pg_dump's own `SET statement_timeout = '60s'`
  around that LOCK: if a DDL already holds a table, the dump fails fast.
- `SET statement_timeout = 0`: the app role's 30 s role-level timeout
  (`db/client.ts`) does not cut the dump off (tested with such a role).
- A long transaction holds the xmin horizon: vacuum cannot remove rows deleted
  during the dump, for the dump's duration.

PlanetScale specifics (what I am sure of, and not):

- Use a **direct** connection, not the PSBouncer transaction pooler the app
  uses (`docs/prod-bringup-runbook.md`): pg_dump needs one session for its
  transaction and SET commands. *Unsure*: the exact direct host/port/user form
  for these databases; check the console.
- Use a dedicated role: `pg_read_all_data` (PostgreSQL 14+), no write grants,
  `ALTER ROLE ... SET statement_timeout = 0` (belt and braces).
- A replica would take the load off the primary. *Unsure*: whether a PlanetScale
  replica is addressable for a client session and how `hot_standby_feedback` /
  `max_standby_streaming_delay` are set; on a standby a long dump can be cancelled
  ("conflict with recovery"). The sidecar records `pg_is_in_recovery()`.
- The dump includes the `pt_global` publication/subscription objects and GRANTs;
  the drill restores with `--no-owner --no-acl --no-publications --no-subscriptions`.
  An extension the scratch server lacks makes pg_restore report ignored errors
  (the drill shows a WARN, not a pass).
- pg_dump must be at least the server's major version (checked).
- The dump holds everything the DB holds, secrets included (encrypted columns
  and hashes). The DR bucket must be protected like the database. The keys that
  decrypt those columns (the dotenvx private keys) are **not** in the dump: escrow
  them separately, or a restored database cannot decrypt org secrets.

## Restore drill

`restore-drill.ts --region R --run <id | runs/<id>.json | local file>`:

1. Seal state of the restore point (all run files in `runs/`).
2. Downloads the dump, checks sha256 and size against the run file, restores it
   into `PT_DR_SCRATCH_DATABASE_URL`. Refused when that URL equals
   `DATABASE_URL`/`PT_DR_DATABASE_URL`, is a PlanetScale host, is not loopback
   (unless `--allow-remote-scratch`), or the database already holds tables.
3. Samples (deterministic per `--seed`) stopped/archived sandboxes, ready
   templates, volume head commits, and checks: descriptor ETag (current or a
   noncurrent version), descriptor fields vs row, manifests by sha256 from the
   descriptor, chunks (`--chunks` per manifest) downloaded, decoded and hashed,
   sidecar sha256, backup/archive ETags, `image.json`/`index.bin` against
   `image_sha`/`index_sha` (stored or decoded bytes), map segments, blocks
   (hashed) or recipe + packs, index pages. Rows naming another bucket are WARN
   (another region's DR covers them).
4. Prints `RESULT KIND ID CHECK DETAIL`; `--out` writes JSON; exit 0 iff no FAIL.

The drill only reads the DR bucket (read-only client).

## Restoring for real

1. Pick the newest restore point the drill calls `sealed` and that drills clean.
2. Objects: `PT_DR_ENABLED=1 bun dr-sync.ts --direction restore --region eu
   --target-env DR.env --restore-env NEW_BUCKET.env` copies the DR's current
   versions into an empty bucket with the same keys and ETags (multipart layout
   reproduced again), never overwriting, dropping the `dr-*` metadata, skipping
   `db/ runs/ state/`. Rows whose pinned ETag is only in a noncurrent DR version
   (the drill lists them) need that version copied by hand (`--version-id`).
3. Database: `pg_restore` the dump, as the drill does.
4. Rows store bucket names (`snap_refs_bucket`, `backup_s3_bucket`, ...): restore
   into a bucket of the same name, or rewrite those columns.
5. Shared volumes: restore the FoundationDB metadata from its DR backup (below).

## Not covered

- **Running sandboxes' unflushed state**: RAM and disk writes since the last
  stop snapshot. A running sandbox restores to its last continuous backup.
  A volume mount's writes not yet in a commit (flush chains are copied, but
  replaying a mid-flight mount is not a supported restore).
- **Shared-volume metadata in FoundationDB**: file bytes are in
  `vol/<org>/{packs,recipes}` (covered), but the namespace lives in FDB. Its
  continuous backup (`infra/fdb/fdb-backup.sh`, `docs/internal/sharedfs-fdb-runbook.md`)
  writes `data/<name>/` and `backups/<name>` at the root of its own bucket (a
  blobstore URL takes no key prefix). Direct a second backup at the DR side:
  a bucket of its own at the DR provider, its key added to
  `/etc/foundationdb/blob-credentials.json`, and
  `fdbbackup start -C /etc/foundationdb/fdb.cluster -t dr -d 'blobstore://<dr-key>@<dr-host>/platinum-sfs-eu-dr?bucket=<dr-fdb-bucket>&region=<r>' -s 86400`
  (a second tag; restore with `fdb-restore.sh` pointed at that URL). The US
  bucket's `data/` and `backups/prod-fdb-backup-us*` are copied as mutable
  objects, but a byte copy of a live FDB container is not a consistent FDB backup.
- **Cell storage `orgs/`**: copied object by object (mutable), which is not a
  crash-consistent snapshot of a live celld fleet; cross-object consistency
  needs celld's own backup.
- **Quarantined but referenced chunks**: production readers fall back to
  `chunks-trash/` for a chunk swept while referenced and copy it back to
  `chunks/` on that read; until then it is not in DR (the drill shows a missing
  chunk). Trash is excluded on purpose (mostly garbage).
- Objects in another region's bucket (templates replicated from their home
  region): that region's DR.
- No point-in-time recovery for Postgres (PlanetScale's own backups stay the
  first line; this is the independent copy).

## Recommended DR bucket settings

- Another provider and region than production (EU on Scaleway nl-ams -> e.g.
  OVH; US on OVH us-east-va -> another provider).
- **Versioning ON** (dr-sync refuses otherwise).
- **Object Lock, COMPLIANCE mode**, default retention N days (14-30): no key,
  root included, can delete or overwrite a locked version before it expires.
  Needs versioning and usually bucket creation with lock enabled; PUTs must
  carry Content-MD5 (dr-sync sends it on every PUT and part).
- **Noncurrent version expiration** >= the lock retention, shorter for the
  churny `.../prod/backups/` prefix (or `NewerNoncurrentVersions`), so mutable
  history is bounded.
- Lifecycle: abort incomplete multipart uploads after 7 days; move immutable
  prefixes (`chunks/`, `vol/*/{blocks,maps,idx,packs}`) to an infrequent-access
  class after 30 days if the provider has one (v1 never deletes, so the 30-day
  minimum is never hit); expire `db/` dumps after the retention you want
  (longer than the seal delay).
- Keys: the sync key may Put/Get/List the DR bucket and nothing else (deny
  `s3:DeleteObject*` by policy); a separate read-only key for drills; the
  source key read-only (List/Get) on production.
- Encryption at rest on; TLS endpoints only.

## Cost model

Parameters: S = DR storage price per TiB-month; Scaleway egress
€0.01/GB after 75 GB/month; OVH egress free; 1 TiB = 1,099.5 GB.

| Item | EU (Scaleway source) | US (OVH source) |
| --- | --- | --- |
| first copy | chunks ~44.7 TiB if the 51 TiB includes the 6.3 TiB trash, else 51 TiB: **~€490-560 egress** once, + €11/TiB for the other prefixes | ~2.27 TiB (2.43 minus 164 GiB trash): **€0 egress** |
| first copy requests | 222.8 M PUTs (free on Scaleway/OVH; at $0.005/1000 elsewhere ≈ $1,100) | 16.1 M PUTs |
| ongoing chunks, L < W (no hole, no garbage filter) | ~1 TiB/day ≈ 30 TiB/month: **~€334/month egress**, and the DR grows **~30 TiB/month** (v1 never deletes): month k ≈ (45 + 30k) x S | new chunks x 0 egress; growth x S |
| ongoing chunks, A ≈ 96 h (garbage skipped, holes possible) | egress and growth ≈ the live set's net growth only | same |
| mutable churn per run | changed mutable bytes (backups/archives/manifests) x €0.01/GB, kept as versions until noncurrent expiration | up to `backups/` (252 GiB) per run if every running sandbox's backup changed, kept x (runs within the noncurrent window): bound it with a short noncurrent rule on `backups/` |
| listing per run | ~223 k LIST source + ~223 k target | ~16 k + ~16 k |
| storage at rest | (live copy + garbage copied + mutable versions + dumps) x S | same |

The dominant v1 cost is copied chunk garbage (~30 TiB/month in EU). Options:
accept it until a DR-side GC exists (v2: delete DR objects no retained dump
references, from the dumps themselves), or raise `--min-age` toward 96 h and
accept the holes described in "Consistency".

## Later: egress-free capture (not implemented)

An async **tee** in the host S3 transport: after a successful PUT of a chunk,
block, pack, manifest or descriptor to the primary bucket, the host agent
enqueues the same bytes (already in memory, already compressed) for a PUT to
the DR bucket. Properties it must have: never on the primary path (bounded
queue, spill to local disk, drop + count when full; the primary PUT and the
DB commit never wait for DR); a write-only DR key on hosts (PutObject only,
Object Lock, no List/Delete), so a compromised host cannot hurt the DR copy;
content-addressed keys make duplicates harmless; dr-sync stays as the
reconciler that copies whatever the tee dropped and as the producer of restore
points. It moves the copy cost from metered object-storage egress to the
hosts' (mostly unmetered) uplinks: ~1 TiB/day in EU is ~100 Mbit/s averaged over
the fleet. It copies garbage as fast as data, so it needs the DR-side GC too.

## Known limits (v1)

- Not verified against Scaleway or OVH: HEAD `?partNumber=` (used to read a
  multipart object's exact part sizes; without it dr-sync guesses known part
  sizes and proves the guess before completing, at the cost of a re-read per
  wrong guess) and `If-None-Match` on PUT and CompleteMultipartUpload
  (`--no-if-none-match` turns it off for a store that rejects it). Run the
  s3-migrate gate (`gate.ts`, tests b and c) against the DR bucket first.
- A `CreateMultipartUpload` whose answer is lost and retried leaves an orphan
  upload: the DR bucket's abort-incomplete-uploads lifecycle rule reclaims it.
- `--byte-budget-mib` bounds bytes in flight, but one part larger than the
  budget is still read whole.
- Every run lists both buckets in full (EU: ~223 k LIST pages per side). A DR
  inventory kept by the tool would halve that (v2).
- No DR-side garbage collection (see the cost model).

## Tests

```bash
cd infra/dr && bun install
./node_modules/.bin/tsc -p .     # typecheck (strict)
bun test test/unit                # offline: rules, rule table, age ledger, ETags/layouts, key order, guards, creds, pgurl, formats, seal
bash test/e2e.sh                  # two MinIO (127.0.0.1:19111/19112), ~2 min
bash test/pg-e2e.sh               # MinIO + two Postgres 18 (127.0.0.1:15441/15442), ~1 min
bash test/minio.sh stop; docker rm -f ptdr-pg-prod ptdr-pg-scratch
```

`e2e.sh` seeds a fake region (chunks, trash, GC state, build contexts, a
template, a stop generation, legacy manifests, multipart backups at 5 MiB,
64 MiB, non-uniform and one-part layouts, a 12 MiB single PUT streamed past
`--buffer-mib 8`, volume CAS/commit/recipe/trash objects, cell objects,
UTF-8 corner-case keys, a directory marker), then: refusals (off by default,
0644 credential file, unversioned DR bucket), a dry run that writes nothing,
run 1 (exact key set, every ETag, metadata, young objects deferred), run 2
(copies 0), mutations (mutable overwrite -> both versions kept; immutable
overwrite -> not propagated; source deletes -> kept in DR; a refreshed hot
chunk copied thanks to the ledger; new young chunks deferred), out-of-order
listing abort, reserved-name abort, crash + `--resume`, a crashed `--prefix`
run resumed bare (stays `partial`, ledger not replaced; another `--prefix`
refused), a copy failure before a crash still failing the resumed run,
restore DR -> empty
bucket with every ETag equal, and after every phase: no delete marker, no
DR version ever lost.

`pg-e2e.sh` seeds rows mimicking `sandboxes.snap_refs_*`, templates and volume
commits plus the objects they reference, runs dr-sync, db-export (dry run, and
real with the URL on stdin), dr-sync `--db-dump`, changes a backup after the
dump, then drills: restore into scratch, every reference verified (the changed
backup found as a noncurrent DR version), a removed chunk FAILs, and the scratch
guards refuse production/PlanetScale/non-empty databases. It also checks that
no database password ever appears in an argv (shims record every
pg_dump/psql/pg_restore invocation) and what pg_dump ran on the server.
