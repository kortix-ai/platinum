# Chunk catalog: the refs table, and retiring `volume_chunks`

Code: `apps/api/src/vol/chunks.ts`, migration `0211_vol_chunk_refs`.

**Status (2026-12-05).** On prod `volume_chunks` has been renamed and dropped, and the CP logged `[vol] chunk catalog: volume_chunks is gone; claims ask volume_chunk_refs alone` with no errors. The CP code no longer reads, writes, copies or checks for `volume_chunks`; the copy job (`chunkCatalogCopy.ts`) and the legacy filter are deleted. Other databases (staging, US, local) may still hold the table: nothing touches it. The one step left is the schema follow-up (see the runbook, step 6).

## Why

On 2026-11-25, `volume_chunks` was 89 GB of the 128 GB prod database: a 55 GB heap, a 32 GB PK on `(org_id, sha)` and 159 M rows. It ran about 6.1 M inserts and 5.45 M deletes a day, and its pages were most of the catalog's full-page writes.

Here is where the churn comes from, reading the code:

- **Deletes.** `forgetPacks` runs when the sweep deletes a pack from the trash (`sweep.ts`, `gonepacks`). It deletes every row that names the pack. Until 2026-11-22 the catalog wrote one row per chunk, so a swept 8 MiB pack deleted ~256 rows. Each delete dirties a heap page. Vacuum then rewrites a random leaf of the 32 GB PK, which costs a full page after each checkpoint. Every vacuum pass also reads the whole PK. Pending→stored transitions and sampling add almost nothing: claims stopped writing pending rows on 2026-11-09.
- **Inserts.** Before 2026-11-22 every reported chunk was inserted. Since #3585 the control plane keeps only the sample (`catalogKeep`: hooks, one chunk in 64, plus an anchor per pack). The heap file does not shrink, though, and the legacy rows are deleted pack by pack at the old per-chunk rate for as long as old packs keep being swept.
- **Duplicate reports.** `INSERT ... ON CONFLICT DO UPDATE ... WHERE state = 'pending'` locks every existing row it meets. That is a heap write per chunk two writers reported, done to resolve pending rows that nothing writes any more.
- **Claims (386k / 19.5 h) outnumber reports (252k) and commits.** A commit claims once per 32 MiB batch, in calls of at most 256 chunks (`volimg.catalogClaimMax`). A sampled host makes up to two rounds per call (hooks, then run breaks: `catalogcache.go`), the registrar lane claims what the planner skipped, and pending chunks are polled every 300 ms. Claims write nothing except the gone-pack delete. They cost reads, not WAL.

## The design

| | per day (prod-scaled) | WAL / day | full pages / day | size |
|---|---|---|---|---|
| per-chunk rows (before 11-22) | 6.10 M ins, 5.45 M del | 53.2 GB | 9.0 M | 89 GB, +4 GB/day |
| main today (sampled inserts, legacy deletes) | 118 k ins, 5.45 M del | 14.8 GB | 2.85 M | 89 GB file |
| **refs table, legacy retired** | 117 k ins, 102 k del | **1.65 GB** | 268 k | **~1.0 GB** |

The model is `chunkbench/bench.ts` (scratch): a 1/40 copy of prod with 3.98 M legacy rows and 256 chunks a pack. One day is 288 checkpoints, with the day's pack writes and sweeps spread over them and a 10% duplicate-report share. It ran on PG 16 with `wal_compression=off`, and the numbers above are ×40. At 1/40 scale the legacy table is 1,771 MB (660 MB of it PK) and the refs table holding the same sample is 24.6 MB (9.2 MB PK).

- **`volume_chunk_refs`.** It has `bytea` shas and only the ref: no state, owner or `updated_at`. A report inserts `ON CONFLICT DO NOTHING`, which locks nothing. A row is never updated, only deleted with its pack.
The next three bullets describe the transition, which is over (see Status):

- **`volume_chunks`.** It was read beside the refs table, through its own filter (its old snapshot file), until it was retired. Nothing inserted into it. `forgetPacks` and gone packs deleted from both tables.
- **The copy job.** It ran on the region leader, 30 min after start. Each batch, on the volume reapers' client (never the request pool), copies one 256-page range of the legacy table's sample (hooks, plus each pack's first chunk by `(frame_off, frame_at)`) and moves a cursor (`volume_chunk_copy`) in the same transaction. So it is resumable, and two processes never copy the same range. Prod: ~27 k batches, ~3.1 M rows, ~2.1 GB of WAL once, a few hours at a pace of at most a fifth of one connection.
- **Retiring.** `ALTER TABLE volume_chunks RENAME` takes no time and can be undone. A later `DROP` writes no WAL per row (the bench measured 94 KB). Calls notice through `to_regclass` (checked at most once a minute, never on a request's path) or through a statement failing with 42P01, which is retried once without the table.

These alternatives were weighed and not built:

- **Delete the legacy non-sample rows in place.** That is ~150 M deletes and ~90 GB of WAL through two synchronous standbys, and the 89 GB file stays.
- **Hash partitions by sha.** They do not change full pages per random insert (one leaf a row whatever the partition), and they are not needed at ~3 M rows.
- **Time partitions with drops.** GC goes by pack, not by age, and every claim would probe every partition.
- **A hash index or a sha-prefix key.** Hash indexes cannot be unique, so `ON CONFLICT` needs the btree. A prefix collision would hand a writer another chunk's ref.
- **A per-host "known stored" set.** Hosts already have one (`CatalogCache` plus pack footers). It cuts claims, which are reads.

## What bounds its size

A refs row exists only for a hook (1 chunk in 64) or the anchor of a pack. It is deleted when the sweep deletes the pack. So the table is proportional to live, unique, stored data, not to time: ~646 k rows, ~207 MB per TB of unique data (320 B a row with its indexes, measured). Kortix's 6.25 TB of unique data comes to ~1.3 GB.

Projected size:

| | today's rate: 30 d | 90 d | 365 d | 10×: 30 d | 90 d | 365 d |
|---|---|---|---|---|---|---|
| `volume_chunks` at +4 GB/day | 209 GB | 449 GB | 1.55 TB | 1.29 TB | 3.69 TB | 14.7 TB |
| refs table (net +15 k rows, ~4.8 MB a day) | 1.1 GB | 1.4 GB | 2.8 GB | 2.4 GB | 5.3 GB | 18.5 GB |

At +4 GB/day, `volume_chunks` alone fills the 128 GB database in about 10 days.

Two leaks remain, and both are left to a follow-up:

- A `forgetPacks` that fails after the sweep has deleted its packs.
- An org whose packs are never swept again.

The follow-up is a reconcile: per org, the sweep already lists every pack, so it can delete the refs rows whose `pack_sha` is not listed, in batches. That makes the bound exact, and it can go further with a per-org row cap (a hint lost past it, never data). At ~2 GB the catalog does not need its own database. If it ever does, the same rows key an object-store index by sha prefix.

## Invariants (tests: `chunkCatalogRefs.int.test.ts`, `chunks.int.test.ts`, `sweepChunked.test.ts`)

1. There is at most one refs row per `(org, sha)`, and the first report wins. This holds under two control planes writing at once.
2. A refs row names the pack its writer reported, and a claim answers with that ref.
3. Once `forgetPacks(pack)` returns, no refs row names the pack.
4. (Retired with the copy job: every kept legacy pack's hooks and anchor reached the refs table.)
5. The catalog decides nothing GC keeps or deletes. The sweep's live set comes from the recipes that retained commits, shared volumes and pending intents reach. A writer claims every pack it reuses in the object store (`claimPack`) before a recipe names it. A stale row costs an upload, never data.

## Prod runbook

Run each step only on Allen's go. Steps 1-5 are done on prod (rename and drop on 2026-12-05); step 6 is left.

1. **Migrate before deploy.** Run `bun run db:migrate`, which applies `0211_vol_chunk_refs`: two new empty tables and one index, no lock on `volume_chunks`.
2. **Deploy the CP.** Claims read both tables, and reports go to the refs table. Old hosts need nothing: the routes and bodies are unchanged.
3. **Watch the copy.** Logs show `[vol] chunk catalog copy: at page N of M` every 200 batches, then `done`. The state is `SELECT next_page, copied, done_at FROM volume_chunk_copy;`.
4. **Retire.** Do this when the copy is done and every ready host runs a host-agent with the sampled catalog (#3585: claims ask hooks and run breaks and read pack footers). Hosts older than that claim every chunk, and would lose the legacy table's non-sample hits.
   `SET lock_timeout = '5s'; ALTER TABLE volume_chunks RENAME TO volume_chunks_retired;`
   Every CP stops using it within a minute. To undo, rename it back.
5. **Drop.** A few days later, with no dedup regression in the `[vol] catalog:` lines (`already stored`): `DROP TABLE volume_chunks_retired;`. That frees 89 GB with ~no WAL. Done on prod 2026-12-05. The legacy code (claims, `forgetPacks` and the reaper on the old table, the legacy filter, the copy job) is then removed; that change works whether or not the table exists.
6. **Schema follow-up (left).** Once the code-removal change is deployed everywhere, one PR removes `volumeChunks` and `volumeChunkCopy` from `schema.ts` and their entries from `db/ownership.ts`, and adds a migration with `DROP TABLE IF EXISTS volume_chunks, volume_chunk_copy` (and `volume_chunks_retired` where a rename was left behind). The hand-written `apps/api/migrations/2026-11-22-volume-chunks-autovacuum.sql` runs an unguarded `ALTER TABLE volume_chunks`, so it fails on a database without the table; guard or retire it in the same PR.

**Rollback.** There is no rollback to the legacy table any more: the CP no longer reads it, and a CP before the code removal would find it gone and use the refs table alone.
