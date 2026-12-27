-- Apps: what an owner chose for the previews of an app's pull requests, which app
-- and pull request a preview is of, and those pull requests, with what is to be
-- done for each (src/apps/schema.ts). Nothing writes any of it yet.
--
-- Expand-only: four columns that may be null, one with a check that reads the
-- small apps table once, and a new table. The indexes on apps come from
-- migrations/2026-12-27-apps-previews-indexes.sql.
-- Bounded by what will write it: at most 1,000 pull requests an organization and
-- 20,000 in all, each gone at most a day after it has closed.
CREATE TABLE IF NOT EXISTS "app_pull_requests" (
	"repository_id" bigint NOT NULL,
	"number" integer NOT NULL,
	"org_id" text NOT NULL,
	"installation_id" bigint NOT NULL,
	"gone" boolean DEFAULT false NOT NULL,
	"gen" integer DEFAULT 1 NOT NULL,
	"done_gen" integer DEFAULT 0 NOT NULL,
	"event_at" timestamp with time zone,
	"next_at" timestamp with time zone,
	"lease_token" text,
	"lease_until" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"said" jsonb,
	"said_at" timestamp with time zone,
	"apps" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"comment" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "app_pull_requests_repository_id_number_org_id_pk" PRIMARY KEY("repository_id","number","org_id")
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "app_pull_requests_due_idx" ON "app_pull_requests" USING btree ("next_at") WHERE "app_pull_requests"."next_at" is not null;--> statement-breakpoint
ALTER TABLE "apps" ADD COLUMN IF NOT EXISTS "previews" jsonb;--> statement-breakpoint
ALTER TABLE "apps" ADD COLUMN IF NOT EXISTS "preview_of" text;--> statement-breakpoint
ALTER TABLE "apps" ADD COLUMN IF NOT EXISTS "preview_repository" bigint;--> statement-breakpoint
ALTER TABLE "apps" ADD COLUMN IF NOT EXISTS "preview_number" integer CONSTRAINT "apps_preview_ck" CHECK (num_nonnulls("apps"."preview_of", "apps"."preview_repository", "apps"."preview_number") in (0, 3) and ("apps"."preview_of" is null or "apps"."previews" is null));
