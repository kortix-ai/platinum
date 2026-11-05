-- An old archive stops pinning its guest-RAM image in S3 (archiveMemoryDrop.ts,
-- flags.archive_drop_memory, OFF by default).
--
-- archived_at: when the latest archive completed. The drop measures an
-- archive's age as GREATEST(archived_at, stopped_at); NULL (every archive
-- older than this column) reads as its stop.
--
-- snap_refs_mem_dropped_*: the memory manifest a DISK-ONLY generation no longer
-- references, kept so a drop can be undone while its chunks still exist, and
-- the generation it was dropped from (the row is disk-only only while that
-- equals snap_refs_generation).
--
-- Expand-only: nullable, no default (metadata-only on Postgres), no index
-- here; the drop pass's partial index is a hand-lane CONCURRENTLY build
-- (migrations/2026-11-05-sandboxes-archived-mem-drop-index.sql).
ALTER TABLE "sandboxes" ADD COLUMN "archived_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "sandboxes" ADD COLUMN "snap_refs_mem_dropped_key" text;--> statement-breakpoint
ALTER TABLE "sandboxes" ADD COLUMN "snap_refs_mem_dropped_size" bigint;--> statement-breakpoint
ALTER TABLE "sandboxes" ADD COLUMN "snap_refs_mem_dropped_gen" text;--> statement-breakpoint
ALTER TABLE "sandboxes" ADD COLUMN "snap_refs_mem_dropped_at" timestamp with time zone;
