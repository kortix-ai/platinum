-- Static sites: the files of an uploaded site, and the release that serves them (src/apps/siteStore.ts).
--
-- Expand-only: two new tables and one nullable column, read and written only by static releases.
CREATE TABLE "app_site_files" (
	"site_id" text NOT NULL,
	"path" text NOT NULL,
	"sha256" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"content_type" text NOT NULL,
	CONSTRAINT "app_site_files_site_id_path_pk" PRIMARY KEY("site_id","path")
);
--> statement-breakpoint
CREATE TABLE "app_sites" (
	"id" text PRIMARY KEY NOT NULL,
	"app_id" text NOT NULL,
	"org_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app_deployments" ADD COLUMN "site_id" text;--> statement-breakpoint
ALTER TABLE "app_site_files" ADD CONSTRAINT "app_site_files_site_id_app_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."app_sites"("id") ON DELETE cascade ON UPDATE no action;
