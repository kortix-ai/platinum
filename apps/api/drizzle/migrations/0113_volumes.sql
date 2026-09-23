CREATE TABLE IF NOT EXISTS "volume_batch_upload_files" (
	"upload_id" text NOT NULL,
	"path" text NOT NULL,
	"size_bytes" bigint NOT NULL,
	"part_size" integer NOT NULL,
	"part_count" integer NOT NULL,
	"sha256" text,
	"completed_at" timestamp with time zone,
	CONSTRAINT "volume_batch_upload_files_upload_id_path_pk" PRIMARY KEY("upload_id","path")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "volume_batch_upload_parts" (
	"upload_id" text NOT NULL,
	"path" text NOT NULL,
	"part_number" integer NOT NULL,
	"size_bytes" integer NOT NULL,
	"sha256" text NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "volume_batch_upload_parts_upload_id_path_part_number_pk" PRIMARY KEY("upload_id","path","part_number")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "volume_batch_uploads" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"volume_id" text NOT NULL,
	"force" boolean DEFAULT false NOT NULL,
	"lease_id" text,
	"host_id" text,
	"host_generation" integer DEFAULT 1 NOT NULL,
	"state" text DEFAULT 'open' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"deadline_at" timestamp with time zone NOT NULL,
	"closed_at" timestamp with time zone,
	"cleaned_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "volume_snapshots" ADD COLUMN "name" text;--> statement-breakpoint
ALTER TABLE "volumes" ADD COLUMN "gateway_op" jsonb;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "volume_batch_upload_files" ADD CONSTRAINT "volume_batch_upload_files_upload_id_volume_batch_uploads_id_fk" FOREIGN KEY ("upload_id") REFERENCES "public"."volume_batch_uploads"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "volume_batch_upload_parts" ADD CONSTRAINT "volume_batch_upload_parts_upload_id_volume_batch_uploads_id_fk" FOREIGN KEY ("upload_id") REFERENCES "public"."volume_batch_uploads"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "volume_batch_uploads" ADD CONSTRAINT "volume_batch_uploads_volume_id_volumes_id_fk" FOREIGN KEY ("volume_id") REFERENCES "public"."volumes"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "volume_batch_uploads" ADD CONSTRAINT "volume_batch_uploads_host_id_hosts_id_fk" FOREIGN KEY ("host_id") REFERENCES "public"."hosts"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_batch_uploads_volume_state_idx" ON "volume_batch_uploads" USING btree ("volume_id","state");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_batch_uploads_open_expires_idx" ON "volume_batch_uploads" USING btree ("expires_at") WHERE state IN ('open', 'closing');--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_batch_uploads_state_cleaned_idx" ON "volume_batch_uploads" USING btree ("state","cleaned_at");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "volume_snapshots_volume_live_name_uq" ON "volume_snapshots" USING btree ("volume_id",lower("name")) WHERE "volume_snapshots"."deleted_at" is null and "volume_snapshots"."name" is not null;