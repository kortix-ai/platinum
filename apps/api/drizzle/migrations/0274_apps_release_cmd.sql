-- Apps: a command each release runs before it serves (src/apps/worker.ts).
--
-- Expand-only. Every column is nullable with no default, so each ADD is
-- catalog-only, and code from before this migration keeps working.
ALTER TABLE "apps" ADD COLUMN IF NOT EXISTS "release_cmd" jsonb;--> statement-breakpoint
ALTER TABLE "app_deployments" ADD COLUMN IF NOT EXISTS "release_sandbox_id" text;--> statement-breakpoint
ALTER TABLE "app_deployments" ADD COLUMN IF NOT EXISTS "release_sent_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "app_deployments" ADD COLUMN IF NOT EXISTS "restore_of" text;
