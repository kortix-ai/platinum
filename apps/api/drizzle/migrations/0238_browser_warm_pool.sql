-- Browser warm pool (browsers/warmPool.ts, grant browserWarmPool, browsers.warm_pool_size).
--
-- browsers.pool_key: set while a browser waits in its org's warm pool, cleared by the create that
-- claims it (once; it never goes back). Null for every existing row and every browser a caller made:
-- a nullable column with no default is a catalog-only ADD. Expand-only. Its index over the pooled rows
-- is built CONCURRENTLY in migrations/2026-12-05-browsers-warm-pool-index.sql, after this lane.
-- browsers is regional.
--
-- Numbered 0238 behind wave 3's 0237 (auto mode), stamped after it: renumber and restamp if another lands first.
ALTER TABLE "browsers" ADD COLUMN IF NOT EXISTS "pool_key" text;
