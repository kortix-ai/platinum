CREATE TABLE IF NOT EXISTS "volume_upload_parts" (
	"session_id" text NOT NULL,
	"part_number" integer NOT NULL,
	"size_bytes" integer NOT NULL,
	"sha256" text NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "volume_upload_parts_session_id_part_number_pk" PRIMARY KEY("session_id","part_number")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "volume_upload_sessions" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"volume_id" text NOT NULL,
	"path" text NOT NULL,
	"size_bytes" bigint NOT NULL,
	"part_size" integer NOT NULL,
	"part_count" integer NOT NULL,
	"expected_sha256" text,
	"result_sha256" text,
	"host_id" text,
	"host_generation" integer DEFAULT 1 NOT NULL,
	"lease_id" text,
	"state" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"deadline_at" timestamp with time zone NOT NULL,
	"completed_at" timestamp with time zone,
	"cleaned_at" timestamp with time zone
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "volume_upload_parts" ADD CONSTRAINT "volume_upload_parts_session_id_volume_upload_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."volume_upload_sessions"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "volume_upload_sessions" ADD CONSTRAINT "volume_upload_sessions_volume_id_volumes_id_fk" FOREIGN KEY ("volume_id") REFERENCES "public"."volumes"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "volume_upload_sessions" ADD CONSTRAINT "volume_upload_sessions_host_id_hosts_id_fk" FOREIGN KEY ("host_id") REFERENCES "public"."hosts"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_upload_sessions_volume_state_idx" ON "volume_upload_sessions" USING btree ("volume_id","state");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_upload_sessions_org_volume_path_idx" ON "volume_upload_sessions" USING btree ("org_id","volume_id","path");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_upload_sessions_open_expires_idx" ON "volume_upload_sessions" USING btree ("expires_at") WHERE state IN ('active', 'completing');--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_upload_sessions_state_cleaned_idx" ON "volume_upload_sessions" USING btree ("state","cleaned_at");