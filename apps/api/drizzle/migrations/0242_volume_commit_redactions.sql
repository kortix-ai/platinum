-- Redaction of a block volume's versions (vol/redact.ts, POST /v1/volumes/{v}/redactions).
--
-- volume_commits.redacted_at: set with expired_at and purged_at when a version is redacted;
-- the row stays as the tombstone the history lists. Nullable with no default: a catalog-only
-- ADD COLUMN, NULL for every existing row. Expand-only.
--
-- volume_commit_redactions: one row per redaction (who asked, why, the plan, the outcome).
-- REGIONAL, as every volume table (db/ownership.ts). A new, empty table: its indexes are
-- built here, in the migration's transaction, on no rows.
CREATE TABLE IF NOT EXISTS "volume_commit_redactions" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"volume_id" text NOT NULL,
	"state" text DEFAULT 'running' NOT NULL,
	"dry_run" boolean DEFAULT false NOT NULL,
	"commits" jsonb NOT NULL,
	"reason" text NOT NULL,
	"api_key_id" text,
	"user_id" text,
	"command_id" text,
	"host_id" text,
	"plan" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"removed_paths" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"pending" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"error" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "volume_commit_redactions_state_ck" CHECK ("volume_commit_redactions"."state" in ('running','cleaning','done','failed'))
);
--> statement-breakpoint
ALTER TABLE "volume_commits" ADD COLUMN IF NOT EXISTS "redacted_at" timestamp with time zone;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "volume_commit_redactions" ADD CONSTRAINT "volume_commit_redactions_volume_id_volumes_id_fk" FOREIGN KEY ("volume_id") REFERENCES "public"."volumes"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_commit_redactions_volume_idx" ON "volume_commit_redactions" USING btree ("volume_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "volume_commit_redactions_one_open_uq" ON "volume_commit_redactions" USING btree ("volume_id") WHERE "volume_commit_redactions"."state" in ('running','cleaning');--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_commit_redactions_cleaning_idx" ON "volume_commit_redactions" USING btree ("created_at") WHERE "volume_commit_redactions"."state" = 'cleaning';
