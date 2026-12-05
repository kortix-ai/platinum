-- Browser warm pool (browsers/warmPool.ts, grant browserWarmPool, browsers.warm_pool_size).
--
-- browsers.pool_key: set while a browser waits in its org's warm pool, cleared by the create that
-- claims it (once; it never goes back). Null for every existing row and every browser a caller made:
-- a nullable column with no default is a catalog-only ADD. Expand-only.
-- The partial index serves the claim and the keeper: only pooled, undeleted rows are in it, so it
-- stays a few rows per org whatever the table's size.
-- browsers is regional.
--
-- Numbered 0238 behind wave 3's 0237 (auto mode), stamped after it: renumber and restamp if another lands first.
ALTER TABLE "browsers" ADD COLUMN IF NOT EXISTS "pool_key" text;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "browsers_org_pool_idx" ON "browsers" USING btree ("org_id","pool_key") WHERE "browsers"."pool_key" is not null and "browsers"."deleted_at" is null;
