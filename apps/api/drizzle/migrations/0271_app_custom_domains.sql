-- Custom domains for apps (src/apps/domains.ts): one row per hostname a customer
-- adds to an app, pending until DNS proves it, and checked again for as long as
-- it serves (src/apps/domainChecks.ts). Expand-only: a new table, its indexes
-- built on zero rows. At most one verified or active row per hostname.
CREATE TABLE "app_custom_domains" (
	"id" text PRIMARY KEY NOT NULL,
	"app_id" text NOT NULL,
	"org_id" text NOT NULL,
	"hostname" text NOT NULL,
	"verification_token" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"verified_at" timestamp with time zone,
	"checked_at" timestamp with time zone,
	"next_check_at" timestamp with time zone,
	"failing_since" timestamp with time zone,
	"failures" integer DEFAULT 0 NOT NULL,
	"check_code" text,
	"check_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "app_custom_domains" ADD CONSTRAINT "app_custom_domains_app_id_apps_id_fk" FOREIGN KEY ("app_id") REFERENCES "public"."apps"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "app_custom_domains" ADD CONSTRAINT "app_custom_domains_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "app_custom_domains_hostname_app_uniq" ON "app_custom_domains" USING btree ("hostname","app_id");--> statement-breakpoint
CREATE UNIQUE INDEX "app_custom_domains_verified_hostname_uniq" ON "app_custom_domains" USING btree ("hostname") WHERE "app_custom_domains"."status" in ('verified', 'active');--> statement-breakpoint
CREATE INDEX "app_custom_domains_app_idx" ON "app_custom_domains" USING btree ("app_id");--> statement-breakpoint
CREATE INDEX "app_custom_domains_due_idx" ON "app_custom_domains" USING btree ("next_check_at") WHERE "app_custom_domains"."next_check_at" is not null;