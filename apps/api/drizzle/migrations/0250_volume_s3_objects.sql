-- The volume S3 API's per-object record (vol/s3Objects.ts): the Content-Type, headers, user metadata
-- and flexible checksum an object was written with, for the file version it was written as, and when S3
-- wrote it (lifecycle ages an object by that). REGIONAL (db/ownership.ts), beside volumes. One row per
-- object written through S3; rows of deleted volumes and of files changed or removed outside S3 are
-- removed by the region leader's bounded GC (api/volumeS3.ts gcS3Objects).
-- A new table: expand-only.
CREATE TABLE IF NOT EXISTS "volume_s3_objects" (
	"volume_id" text NOT NULL,
	"path" text NOT NULL,
	"version" text NOT NULL,
	"content_type" text,
	"headers" jsonb,
	"checksum_algo" text,
	"checksum" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "volume_s3_objects_pkey" PRIMARY KEY("volume_id","path")
);
--> statement-breakpoint
-- A volume's S3 bucket configuration (vol/s3Config.ts): CORS, lifecycle and upload limits. NULL, none,
-- for every existing row: a nullable column with no default is a catalog-only ADD COLUMN.
ALTER TABLE "volumes" ADD COLUMN IF NOT EXISTS "s3_config" jsonb;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "volume_s3_objects" ADD CONSTRAINT "volume_s3_objects_volume_id_volumes_id_fk" FOREIGN KEY ("volume_id") REFERENCES "public"."volumes"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
-- The lifecycle sweep's lookup: a volume's S3 objects last written before a cutoff. The table is new
-- and empty when this runs, so a plain CREATE INDEX takes no time.
CREATE INDEX IF NOT EXISTS "volume_s3_objects_volume_updated_idx" ON "volume_s3_objects" USING btree ("volume_id","updated_at");
