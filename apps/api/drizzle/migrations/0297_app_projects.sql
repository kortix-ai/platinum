-- Apps: projects, which group an organization's apps, and the project an app is
-- in (src/apps/schema.ts).
--
-- Expand-only: a new table, and a column that may be null with no default, so
-- the ADD is catalog-only and code from before this migration keeps working.
-- Bounded by what writes it: at most 50 projects an organization
-- (src/apps/projects.ts), each row deleted with its project.
CREATE TABLE IF NOT EXISTS "app_projects" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"name" text NOT NULL,
	"runtime_env" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"build_env" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "app_projects_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "app_projects_org_name_uniq" ON "app_projects" USING btree ("org_id",lower("app_projects"."name"));--> statement-breakpoint
ALTER TABLE "apps" ADD COLUMN IF NOT EXISTS "project_id" text;
