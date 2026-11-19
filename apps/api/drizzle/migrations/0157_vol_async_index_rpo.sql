-- ptxp-v2 P1 (docs/internal/ptxp-v2.md): the file index off the save path,
-- and the enforced work RPO.
--
-- volume_commits.index_sha may be NULL: a single-writer mount (a root disk;
-- an exclusive work volume) under flags.vol_async_index_enabled commits
-- without its file index, and the host reports it afterwards
-- (vol/hostApi.ts hostCommitIndexed). Existing rows keep theirs. A metadata
-- change only; no row is rewritten. Rolling the control plane back past this
-- while NULL rows exist would hand older code a commit with no index: turn
-- the flag off and let the hosts report their backlog first.
--
-- volume_mounts.unsaved_since / backpressure: the age of the oldest write the
-- host holds for a single-writer mount and has not committed, and whether the
-- host is slowing its writes, from the heartbeat's volSave
-- (flags.vol_rpo_enabled). Nullable / defaulted: no backfill.
ALTER TABLE "volume_commits" ALTER COLUMN "index_sha" DROP NOT NULL;--> statement-breakpoint
--
-- volume_commits_index_pending_idx is declared in schema.ts (and so in this
-- snapshot) but built CONCURRENTLY by
-- migrations/2026-10-27-volume-commits-index-pending.sql: a plain CREATE INDEX
-- here would block every commit's insert for the whole build.
ALTER TABLE "volume_commits" ALTER COLUMN "index_sha" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "volume_mounts" ADD COLUMN "unsaved_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "volume_mounts" ADD COLUMN "backpressure" boolean DEFAULT false NOT NULL;
