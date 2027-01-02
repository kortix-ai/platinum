-- Apps: the commands an app runs on a schedule, and what became of each time one was due (src/apps/cron.ts).
--
-- Expand-only: two new tables. Code from before this migration reads neither.
-- Bounded: at most 10 jobs an app; of a job's runs the newest 50, none older than 30 days, and at most one more whose VM has
-- not ended. So at most 510 runs an app, each with up to 16 KiB of output: about 9 MB at the worst.
CREATE TABLE IF NOT EXISTS "app_cron_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"cron_id" text NOT NULL,
	"app_id" text NOT NULL,
	"org_id" text NOT NULL,
	"deployment_id" text,
	"release" integer,
	"status" text DEFAULT 'running' NOT NULL,
	"scheduled_at" timestamp with time zone NOT NULL,
	"timeout_s" integer NOT NULL,
	"command" jsonb,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"claim" integer DEFAULT 0 NOT NULL,
	"look_at" timestamp with time zone,
	"sandbox_id" text,
	"sent_at" timestamp with time zone,
	"process" text,
	"finished_at" timestamp with time zone,
	"exit_code" integer,
	"error" text,
	"output" text,
	"times" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "app_cron_runs_app_id_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."apps"("id") ON DELETE cascade ON UPDATE no action
);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "app_crons" (
	"id" text PRIMARY KEY NOT NULL,
	"app_id" text NOT NULL,
	"org_id" text NOT NULL,
	"name" text NOT NULL,
	"schedule" text NOT NULL,
	"timezone" text DEFAULT 'UTC' NOT NULL,
	"command" jsonb NOT NULL,
	"timeout_s" integer DEFAULT 300 NOT NULL,
	"next_run_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "app_crons_app_id_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."apps"("id") ON DELETE cascade ON UPDATE no action
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "app_cron_runs_cron_idx" ON "app_cron_runs" USING btree ("cron_id","id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "app_cron_runs_app_idx" ON "app_cron_runs" USING btree ("app_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "app_cron_runs_one_uniq" ON "app_cron_runs" USING btree ("cron_id") WHERE "app_cron_runs"."look_at" is not null;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "app_cron_runs_look_idx" ON "app_cron_runs" USING btree ("look_at") WHERE "app_cron_runs"."look_at" is not null;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "app_cron_runs_sandbox_idx" ON "app_cron_runs" USING btree ("sandbox_id") WHERE "app_cron_runs"."sandbox_id" is not null;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "app_cron_runs_created_idx" ON "app_cron_runs" USING btree ("created_at");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "app_crons_app_name_uniq" ON "app_crons" USING btree ("app_id","name");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "app_crons_due_idx" ON "app_crons" USING btree ("next_run_at") WHERE "app_crons"."next_run_at" is not null;
