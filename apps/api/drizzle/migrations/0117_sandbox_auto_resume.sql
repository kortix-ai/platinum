-- Per-sandbox auto-resume: whether an inbound preview request may wake a
-- stopped or archived sandbox. Expand-only: every existing sandbox keeps
-- today's behavior (true); a caller opts out at create or with PATCH.
-- A constant default makes this a catalog-only change on PG 11+, so the
-- rewrite-free ADD COLUMN is safe on the hot sandboxes table.
ALTER TABLE "sandboxes" ADD COLUMN IF NOT EXISTS "auto_resume" boolean DEFAULT true NOT NULL;
