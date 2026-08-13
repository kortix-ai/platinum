ALTER TABLE "sandboxes" ADD COLUMN "snap_refs_sidecar_size" bigint;--> statement-breakpoint
ALTER TABLE "sandboxes" ADD COLUMN "snap_refs_descriptor_key" text;--> statement-breakpoint
ALTER TABLE "sandboxes" ADD COLUMN "snap_refs_descriptor_etag" text;--> statement-breakpoint
ALTER TABLE "sandboxes" ADD COLUMN "snap_refs_generation" text;--> statement-breakpoint
ALTER TABLE "sandboxes" ADD COLUMN "snap_capture_token" text;