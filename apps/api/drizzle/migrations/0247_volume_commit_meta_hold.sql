-- Inline commit metadata is held after its flush until the bucket has shown it back (vol/meta.ts verifyHeldMeta).
--
-- Before this, a row of volume_commit_meta was deleted the moment its commit's flush was confirmed (a HEAD of
-- each object), so the bucket held the only copy. Object storage then lost acknowledged writes (2026-12-03,
-- 16 map segments of one org), and nothing else held them. Now the flush only stamps flushed_at and check_at;
-- the verifier reads each stored object back and rehashes it about 1 h and 24 h after the flush, writes the
-- held bytes back when the object is missing or wrong (lost_at), and drops the row 48 h after the flush.
--
-- Four nullable or constant-default columns (catalog-only). The two partial indexes on them (the rows a check
-- is due for, the rows a check found lost) are recorded in this migration's snapshot but built CONCURRENTLY by
-- the hand migration apps/api/migrations/2026-12-07-volume-commit-meta-hold-indexes.sql, applied after
-- db:migrate. Expand-only and idempotent; apply both before the code that reads the columns.
ALTER TABLE "volume_commit_meta" ADD COLUMN IF NOT EXISTS "flushed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "volume_commit_meta" ADD COLUMN IF NOT EXISTS "check_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "volume_commit_meta" ADD COLUMN IF NOT EXISTS "checks" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "volume_commit_meta" ADD COLUMN IF NOT EXISTS "lost_at" timestamp with time zone;
