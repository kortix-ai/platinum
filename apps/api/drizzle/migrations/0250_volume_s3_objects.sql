-- The volume S3 API's per-object record (vol/s3Objects.ts): the Content-Type, headers, user metadata
-- and flexible checksum an object was written with, for the file version it was written as. REGIONAL
-- (db/ownership.ts), beside volumes. One row per key written through S3; a row whose version no longer
-- matches its file is ignored and replaced on the next S3 write.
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
END $$;
