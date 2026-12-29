-- A host's room given back by a delete's report and not yet folded into its counters (hosts.capacity_giveback_setwise,
-- scheduler.ts foldCapacityGivebacks). Expand-only: a new table nothing reads until the setting is on for an org.
CREATE TABLE "host_capacity_givebacks" (
	"command_id" text PRIMARY KEY NOT NULL,
	"host_id" text NOT NULL,
	"cpu" integer NOT NULL,
	"ram_mb" integer NOT NULL,
	"disk_gb" integer NOT NULL,
	"gpus" integer DEFAULT 0 NOT NULL,
	"at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "host_capacity_givebacks_host_idx" ON "host_capacity_givebacks" USING btree ("host_id");