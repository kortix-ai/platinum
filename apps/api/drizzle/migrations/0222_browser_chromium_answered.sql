-- browsers.chromium_answered_at: when Chromium first answered on its CDP endpoint
-- (browsers/service.ts). A restored create hands a browser out before Chromium answers; until it
-- does, inside the create's own Chromium wait, a failed probe reads `starting` rather than
-- `unresponsive`. Expand-only: a nullable column with no default is a catalog-only ADD COLUMN.
-- Existing rows stay null; their ready_at is past that wait, so they read as they do today.
-- browsers is regional.
ALTER TABLE "browsers" ADD COLUMN IF NOT EXISTS "chromium_answered_at" timestamp with time zone;
