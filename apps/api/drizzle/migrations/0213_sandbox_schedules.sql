CREATE TABLE IF NOT EXISTS "sandbox_schedules" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"sandbox_id" text NOT NULL,
	"cron" text NOT NULL,
	"cmd" jsonb NOT NULL,
	"timeout_s" integer DEFAULT 3600 NOT NULL,
	"stop_after" boolean DEFAULT true NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"next_run_at" timestamp with time zone NOT NULL,
	"lease_until" timestamp with time zone,
	"run_handle" text,
	"run_started_at" timestamp with time zone,
	"run_resumed" boolean DEFAULT false NOT NULL,
	"last_run_at" timestamp with time zone,
	"last_status" text,
	"last_exit_code" integer,
	"last_duration_ms" integer,
	"last_error" text,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "sandbox_schedules_due_idx" ON "sandbox_schedules" USING btree ("next_run_at") WHERE "sandbox_schedules"."enabled" AND "sandbox_schedules"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "sandbox_schedules_running_idx" ON "sandbox_schedules" USING btree ("run_started_at") WHERE "sandbox_schedules"."run_handle" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "sandbox_schedules_sandbox_idx" ON "sandbox_schedules" USING btree ("sandbox_id") WHERE "sandbox_schedules"."deleted_at" IS NULL;