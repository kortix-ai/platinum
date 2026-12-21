-- Apps: the VMs an app runs on, one row each (src/apps/vms.ts), and how many
-- its owner wants, 1 to 10. Every app has one, as before this migration; no route sets
-- more yet.
--
-- Expand-only: two columns with constant defaults, one with a check that reads
-- the small apps table once, and a new table.
-- While an app has one VM, code from before this migration can look after it:
-- what decides about it stays where that code has it, and its row follows.
ALTER TABLE "apps" ADD COLUMN IF NOT EXISTS "replicas" integer DEFAULT 1 NOT NULL CONSTRAINT "apps_replicas_ck" CHECK ("apps"."replicas" between 1 and 10);--> statement-breakpoint
ALTER TABLE "app_runtime" ADD COLUMN IF NOT EXISTS "per_vm" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "app_vms" (
	"id" text PRIMARY KEY NOT NULL,
	"app_id" text NOT NULL,
	"deployment_id" text NOT NULL,
	"sandbox_id" text,
	"state" text DEFAULT 'starting' NOT NULL,
	"state_at" timestamp with time zone DEFAULT now() NOT NULL,
	"drain_until" timestamp with time zone,
	"error" text,
	"delete_failures" integer DEFAULT 0 NOT NULL,
	"health" text DEFAULT 'unknown' NOT NULL,
	"detail" text,
	"restart" text,
	"checked_at" timestamp with time zone,
	"healthy_since" timestamp with time zone,
	"unhealthy_since" timestamp with time zone,
	"restarts" integer DEFAULT 0 NOT NULL,
	"next_restart_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "app_vms_app_id_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."apps"("id") ON DELETE cascade ON UPDATE no action
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "app_vms_app_idx" ON "app_vms" USING btree ("app_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "app_vms_deployment_idx" ON "app_vms" USING btree ("deployment_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "app_vms_sandbox_uniq" ON "app_vms" USING btree ("sandbox_id") WHERE "app_vms"."sandbox_id" is not null;
