CREATE TABLE IF NOT EXISTS "volume_directory" (
	"volume_id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"name" text NOT NULL,
	"region" text NOT NULL,
	"storage_fingerprint" text,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_directory_org_name_idx" ON "volume_directory" USING btree ("org_id",lower("name")) WHERE "volume_directory"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_directory_region_idx" ON "volume_directory" USING btree ("region") WHERE "volume_directory"."deleted_at" is null;