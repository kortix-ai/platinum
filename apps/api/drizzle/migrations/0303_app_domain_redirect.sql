-- Apps: the domain of the same app that a custom domain sends its visitors to (src/apps/schema.ts appCustomDomains).
--
-- Expand-only. Nullable with no default, so the ADD is catalog-only, and code from before this migration keeps
-- working: it serves the app on the domain, as it did. The key has nothing to check yet, on a table of at most 10 rows
-- an app. One id a domain, so nothing grows.
ALTER TABLE "app_custom_domains" ADD COLUMN IF NOT EXISTS "redirect_to" text;--> statement-breakpoint
ALTER TABLE "app_custom_domains" ADD CONSTRAINT "app_custom_domains_redirect_to_app_custom_domains_id_fk" FOREIGN KEY ("redirect_to") REFERENCES "public"."app_custom_domains"("id") ON DELETE set null ON UPDATE no action;
