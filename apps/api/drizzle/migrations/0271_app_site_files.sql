-- Static sites: the files of each static release (src/apps/staticSites.ts).
--
-- Expand-only: one new table, read and written only by static releases.
-- Bounded: at most 10,000 rows per release, kept for the newest releases of an
-- app (apps/worker.ts drops the rest), and deleted with their release.
CREATE TABLE "app_site_files" (
	"deployment_id" text NOT NULL,
	"path" text NOT NULL,
	"sha256" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"content_type" text NOT NULL,
	CONSTRAINT "app_site_files_deployment_id_path_pk" PRIMARY KEY("deployment_id","path")
);
--> statement-breakpoint
ALTER TABLE "app_site_files" ADD CONSTRAINT "app_site_files_deployment_id_app_deployments_id_fk" FOREIGN KEY ("deployment_id") REFERENCES "public"."app_deployments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "app_site_files_sha256_idx" ON "app_site_files" USING btree ("sha256");
