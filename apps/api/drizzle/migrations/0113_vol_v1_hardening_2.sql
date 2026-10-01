-- Every statement here is metadata-only or builds an index on a volume table
-- that is still small. The migrator runs the file in one transaction under
-- SET LOCAL lock_timeout (src/db/migrate.ts, PT_MIGRATE_LOCK_TIMEOUT), so an
-- ALTER queued behind a long transaction on hosts or templates aborts the
-- deploy instead of stalling sandbox creates. CREATE INDEX CONCURRENTLY cannot
-- run inside that transaction; if these tables are ever large when this is
-- applied, build the indexes CONCURRENTLY by hand first (IF NOT EXISTS makes
-- the statements below no-ops then).
ALTER TABLE "hosts" ADD COLUMN "vol_l1_max_bytes" bigint;--> statement-breakpoint
ALTER TABLE "hosts" ADD COLUMN "vol_overlay_bytes" bigint;--> statement-breakpoint
ALTER TABLE "templates" ADD COLUMN "guest_caps_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "volume_commit_intents" ADD COLUMN "pending_bytes" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "volume_commit_intents" ADD COLUMN "upload_id" text;--> statement-breakpoint
ALTER TABLE "volume_commits" ADD COLUMN "sub_path" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "volume_merge_jobs" ADD COLUMN "superseded_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_commit_intents_upload_idx" ON "volume_commit_intents" USING btree ("upload_id") WHERE "volume_commit_intents"."upload_id" is not null;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_commit_intents_pending_idx" ON "volume_commit_intents" USING btree ("org_id","volume_id") WHERE "volume_commit_intents"."pending_bytes" > 0;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_merge_jobs_failed_idx" ON "volume_merge_jobs" USING btree ("volume_id") WHERE "volume_merge_jobs"."state" = 'failed' and "volume_merge_jobs"."superseded_at" is null;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_mounts_unflushed_idx" ON "volume_mounts" USING btree ("updated_at") WHERE "volume_mounts"."state" = 'unflushed' and "volume_mounts"."unmounted_at" is null;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_tags_commit_idx" ON "volume_tags" USING btree ("commit_id");