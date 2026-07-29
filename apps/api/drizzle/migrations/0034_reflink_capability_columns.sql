ALTER TABLE "hosts" ADD COLUMN "reflink_supported" boolean;--> statement-breakpoint
ALTER TABLE "hosts" ADD COLUMN "reflink_probe_error" text;--> statement-breakpoint
ALTER TABLE "hosts" ADD COLUMN "auto_rootfs_sizing" boolean;--> statement-breakpoint
ALTER TABLE "templates" ADD COLUMN "rootfs_size_bytes" bigint;