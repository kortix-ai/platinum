-- Drizzle regenerates these six columns because schema.ts declares them.
-- 0044_hard_delete_ledger.sql ALREADY added them, with IF NOT EXISTS, because the
-- trigger it installs in the same batch reads them. This file therefore has to be
-- idempotent too, or a fresh database runs 0044's create and then 0045's duplicate
-- and aborts the whole migration batch on "column already exists".
-- Kept rather than deleted so the drizzle snapshot stays the source of truth and the
-- drift check keeps passing; the DDL is a no-op on any database 0044 has touched.

ALTER TABLE "sandbox_deletions" ADD COLUMN IF NOT EXISTS "hard_deleted" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "sandbox_deletions" ADD COLUMN IF NOT EXISTS "archive_s3_key" text;--> statement-breakpoint
ALTER TABLE "sandbox_deletions" ADD COLUMN IF NOT EXISTS "backup_s3_key" text;--> statement-breakpoint
ALTER TABLE "sandbox_deletions" ADD COLUMN IF NOT EXISTS "snap_refs_rootfs_key" text;--> statement-breakpoint
ALTER TABLE "sandbox_deletions" ADD COLUMN IF NOT EXISTS "snap_refs_mem_key" text;--> statement-breakpoint
ALTER TABLE "sandbox_deletions" ADD COLUMN IF NOT EXISTS "snap_refs_sidecar_key" text;