-- Restricted CDP kept current in existing browsers (browsers/service.ts keepRestrictedCurrent):
-- the filter generation a restricted browser's guest was last proven to run
-- (guest/cdp-filter.cjs GENERATION), the upgrades in place that failed in a row since, and when
-- the last one did (an hour later the count starts over). A paused browser recorded current gets
-- its CDP URL without a resume; one recorded stale is not woken by a connection
-- (api/sandboxes.ts restrictedStartRefusal) until its own resume upgrades it.
--
-- browsers is regional. Expand-only: restricted_cdp_version and restricted_upgrade_failed_at are
-- nullable with no default (a null version = full access, or a restricted browser set up before
-- it was recorded, which counts as stale), catalog-only ADD COLUMNs; restricted_upgrade_failures
-- has a constant default, also catalog-only on Postgres 11 and later.
--
-- Numbered 0232 behind 0231 (#3923, which merges first): renumber if another migration lands first.
ALTER TABLE "browsers" ADD COLUMN IF NOT EXISTS "restricted_cdp_version" integer;--> statement-breakpoint
ALTER TABLE "browsers" ADD COLUMN IF NOT EXISTS "restricted_upgrade_failures" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "browsers" ADD COLUMN IF NOT EXISTS "restricted_upgrade_failed_at" timestamp with time zone;
