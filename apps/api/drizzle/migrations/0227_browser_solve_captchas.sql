-- solve_captchas on the browser (browsers/service.ts): reads and the list show it, the org's hourly
-- cap (config browsers.solve_captchas_per_hour) counts the browsers created with it, deleted ones
-- included, and a handoff holds the solver of one that has it (browsers/live.ts).
--
-- browsers is regional. NOT NULL with a constant default is a catalog-only ADD COLUMN (no table
-- rewrite): false for every existing browser. Expand-only. The cap's index is an index on an
-- existing table, so it is built CONCURRENTLY in the hand lane
-- (migrations/2026-12-04-browsers-solve-captchas-index.sql), after this.
ALTER TABLE "browsers" ADD COLUMN IF NOT EXISTS "solve_captchas" boolean DEFAULT false NOT NULL;
