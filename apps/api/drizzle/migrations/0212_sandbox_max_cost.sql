-- Per-sandbox spend cap (max_cost_usd), in micro-dollars over the sandbox's life. Expand-only:
-- null means no cap, which every existing sandbox keeps. A nullable column with no default is
-- a catalog-only ADD COLUMN, safe on the hot sandboxes table.
ALTER TABLE "sandboxes" ADD COLUMN IF NOT EXISTS "max_cost_micros" bigint;
