CREATE TABLE IF NOT EXISTS "orphan_backups" (
	"s3_key" text PRIMARY KEY NOT NULL,
	"sandbox_id" text NOT NULL,
	"bucket" text,
	"size_bytes" bigint NOT NULL,
	"org_id" text,
	"object_modified_at" timestamp with time zone,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"adopted_at" timestamp with time zone,
	"reaped_at" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "orphan_backup_sandbox_idx" ON "orphan_backups" USING btree ("sandbox_id");