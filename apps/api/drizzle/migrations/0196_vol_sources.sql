CREATE TABLE IF NOT EXISTS "volume_source_objects" (
	"source_id" text NOT NULL,
	"key" text NOT NULL,
	"etag" text,
	"size" bigint,
	"last_modified" timestamp with time zone,
	"file_size" bigint,
	"file_mtime" bigint,
	"synced_commit_id" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "volume_source_objects_pkey" PRIMARY KEY("source_id","key")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "volume_source_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"source_id" text NOT NULL,
	"org_id" text NOT NULL,
	"volume_id" text NOT NULL,
	"direction" text NOT NULL,
	"state" text DEFAULT 'queued' NOT NULL,
	"lease_owner" text,
	"lease_expires_at" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"copied" integer DEFAULT 0 NOT NULL,
	"copied_bytes" bigint DEFAULT 0 NOT NULL,
	"unchanged" integer DEFAULT 0 NOT NULL,
	"skipped" integer DEFAULT 0 NOT NULL,
	"conflicts" integer DEFAULT 0 NOT NULL,
	"failed" integer DEFAULT 0 NOT NULL,
	"problems" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"error" jsonb,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "volume_sources" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"volume_id" text NOT NULL,
	"provider" text NOT NULL,
	"endpoint" text NOT NULL,
	"region" text NOT NULL,
	"bucket" text NOT NULL,
	"prefix" text DEFAULT '' NOT NULL,
	"keys_enc" jsonb,
	"watermark_commit_id" text,
	"pending_batch" jsonb,
	"last_import_at" timestamp with time zone,
	"last_export_at" timestamp with time zone,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"disconnected_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "volume_source_objects" ADD CONSTRAINT "volume_source_objects_source_id_volume_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."volume_sources"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "volume_source_runs" ADD CONSTRAINT "volume_source_runs_source_id_volume_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."volume_sources"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "volume_sources" ADD CONSTRAINT "volume_sources_volume_id_volumes_id_fk" FOREIGN KEY ("volume_id") REFERENCES "public"."volumes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "volume_source_runs_volume_active_uniq" ON "volume_source_runs" USING btree ("volume_id") WHERE "volume_source_runs"."state" IN ('queued', 'running');--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_source_runs_source_idx" ON "volume_source_runs" USING btree ("source_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "volume_sources_volume_live_uniq" ON "volume_sources" USING btree ("volume_id") WHERE "volume_sources"."disconnected_at" IS NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_sources_org_idx" ON "volume_sources" USING btree ("org_id");