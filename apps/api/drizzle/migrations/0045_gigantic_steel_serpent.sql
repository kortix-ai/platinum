ALTER TABLE "sandbox_deletions" ADD COLUMN "hard_deleted" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "sandbox_deletions" ADD COLUMN "archive_s3_key" text;--> statement-breakpoint
ALTER TABLE "sandbox_deletions" ADD COLUMN "backup_s3_key" text;--> statement-breakpoint
ALTER TABLE "sandbox_deletions" ADD COLUMN "snap_refs_rootfs_key" text;--> statement-breakpoint
ALTER TABLE "sandbox_deletions" ADD COLUMN "snap_refs_mem_key" text;--> statement-breakpoint
ALTER TABLE "sandbox_deletions" ADD COLUMN "snap_refs_sidecar_key" text;