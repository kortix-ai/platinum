CREATE TABLE IF NOT EXISTS "host_cas_tier_cursor" (
	"host_id" text PRIMARY KEY NOT NULL,
	"agent_instance_id" text NOT NULL,
	"materializes" bigint DEFAULT 0 NOT NULL,
	"l1" bigint DEFAULT 0 NOT NULL,
	"l2" bigint DEFAULT 0 NOT NULL,
	"s3" bigint DEFAULT 0 NOT NULL,
	"trash" bigint DEFAULT 0 NOT NULL,
	"zeroed" bigint DEFAULT 0 NOT NULL,
	"l2_attempts" bigint DEFAULT 0 NOT NULL,
	"l2_misses" bigint DEFAULT 0 NOT NULL,
	"l2_timeouts" bigint DEFAULT 0 NOT NULL,
	"l2_errors" bigint DEFAULT 0 NOT NULL,
	"s3_attempts" bigint DEFAULT 0 NOT NULL,
	"s3_errors" bigint DEFAULT 0 NOT NULL,
	"bytes_l2" bigint DEFAULT 0 NOT NULL,
	"bytes_s3" bigint DEFAULT 0 NOT NULL,
	"bytes_trash" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "host_cas_tier_hourly" (
	"host_id" text NOT NULL,
	"hour" timestamp with time zone NOT NULL,
	"materializes" bigint DEFAULT 0 NOT NULL,
	"l1" bigint DEFAULT 0 NOT NULL,
	"l2" bigint DEFAULT 0 NOT NULL,
	"s3" bigint DEFAULT 0 NOT NULL,
	"trash" bigint DEFAULT 0 NOT NULL,
	"zeroed" bigint DEFAULT 0 NOT NULL,
	"l2_attempts" bigint DEFAULT 0 NOT NULL,
	"l2_misses" bigint DEFAULT 0 NOT NULL,
	"l2_timeouts" bigint DEFAULT 0 NOT NULL,
	"l2_errors" bigint DEFAULT 0 NOT NULL,
	"s3_attempts" bigint DEFAULT 0 NOT NULL,
	"s3_errors" bigint DEFAULT 0 NOT NULL,
	"bytes_l2" bigint DEFAULT 0 NOT NULL,
	"bytes_s3" bigint DEFAULT 0 NOT NULL,
	"bytes_trash" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "host_cas_tier_hourly_host_id_hour_pk" PRIMARY KEY("host_id","hour")
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "host_cas_tier_cursor" ADD CONSTRAINT "host_cas_tier_cursor_host_id_hosts_id_fk" FOREIGN KEY ("host_id") REFERENCES "public"."hosts"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "host_cas_tier_hourly" ADD CONSTRAINT "host_cas_tier_hourly_host_id_hosts_id_fk" FOREIGN KEY ("host_id") REFERENCES "public"."hosts"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "host_cas_tier_hourly_hour_idx" ON "host_cas_tier_hourly" USING btree ("hour");