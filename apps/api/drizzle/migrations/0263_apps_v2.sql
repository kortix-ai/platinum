-- Apps: the deploy queue, release retention and live health (src/apps/).
--
-- Expand-only. The new columns have constant defaults or are nullable, so each ADD is catalog-only, and code
-- from before this migration keeps working on the same tables.
--
-- The queue's two indexes on app_deployments are built CONCURRENTLY, in
-- migrations/2026-12-19-app-deployments-queue-indexes.sql.
CREATE TABLE "app_deployment_logs" (
	"deployment_id" text PRIMARY KEY NOT NULL,
	"build_log" text DEFAULT '' NOT NULL,
	"app_log" text
);
--> statement-breakpoint
CREATE TABLE "app_runtime" (
	"app_id" text PRIMARY KEY NOT NULL,
	"health" text DEFAULT 'unknown' NOT NULL,
	"detail" text,
	"checked_at" timestamp with time zone,
	"healthy_since" timestamp with time zone,
	"unhealthy_since" timestamp with time zone,
	"restarts" integer DEFAULT 0 NOT NULL,
	"next_restart_at" timestamp with time zone,
	"metrics" jsonb DEFAULT '[]'::jsonb NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app_deployments" ADD COLUMN "build_env" jsonb;--> statement-breakpoint
ALTER TABLE "app_deployments" ADD COLUMN "config" jsonb;--> statement-breakpoint
ALTER TABLE "app_deployments" ADD COLUMN "build_key" text;--> statement-breakpoint
ALTER TABLE "app_deployments" ADD COLUMN "trigger" text DEFAULT 'manual' NOT NULL;--> statement-breakpoint
ALTER TABLE "app_deployments" ADD COLUMN "commit" jsonb;--> statement-breakpoint
ALTER TABLE "app_deployments" ADD COLUMN "rollback_of" text;--> statement-breakpoint
ALTER TABLE "app_deployments" ADD COLUMN "steps" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "app_deployments" ADD COLUMN "error" jsonb;--> statement-breakpoint
ALTER TABLE "app_deployments" ADD COLUMN "started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app_deployments" ADD COLUMN "finished_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app_deployments" ADD COLUMN "switching_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app_deployments" ADD COLUMN "run_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app_deployments" ADD COLUMN "lease_owner" text;--> statement-breakpoint
ALTER TABLE "app_deployments" ADD COLUMN "lease_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app_deployments" ADD COLUMN "attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "app_deployments" ADD COLUMN "vm_retired_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app_deployments" ADD COLUMN "template_deleted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "apps" ADD COLUMN "health_allow_auth" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "apps" ADD COLUMN "current_seq" integer;--> statement-breakpoint
ALTER TABLE "apps" ADD COLUMN "auto_deploy" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "apps" ADD COLUMN "auto_deploy_hold" text;--> statement-breakpoint
ALTER TABLE "apps" ADD COLUMN "stopped_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "templates" ADD COLUMN "app_id" text;--> statement-breakpoint
ALTER TABLE "app_deployment_logs" ADD CONSTRAINT "app_deployment_logs_deployment_id_app_deployments_id_fk" FOREIGN KEY ("deployment_id") REFERENCES "public"."app_deployments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_runtime" ADD CONSTRAINT "app_runtime_app_id_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."apps"("id") ON DELETE cascade ON UPDATE no action;
