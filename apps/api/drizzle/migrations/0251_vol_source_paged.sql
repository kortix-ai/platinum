ALTER TABLE "volume_s3_objects" ADD COLUMN "origin" text;--> statement-breakpoint
ALTER TABLE "volume_source_objects" ADD COLUMN "file_fp" text;--> statement-breakpoint
ALTER TABLE "volume_source_objects" ADD COLUMN "content_type" text;--> statement-breakpoint
ALTER TABLE "volume_source_objects" ADD COLUMN "content_disposition" text;--> statement-breakpoint
ALTER TABLE "volume_source_runs" ADD COLUMN "checkpoint" jsonb;--> statement-breakpoint
ALTER TABLE "volume_source_runs" ADD COLUMN "scanned" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "volume_source_runs" ADD COLUMN "scanned_bytes" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "volume_source_runs" ADD COLUMN "summary" jsonb DEFAULT '{}'::jsonb NOT NULL;