-- Volume durability (docs/internal/shared-volumes.md, milestone A): 'async'
-- loses at most the RPO on a host loss (M0); 'fsync' keeps every
-- acknowledged fsync on a single-writer mount, on hosts at vol_v >= 15.
-- Expand-only: every existing volume keeps today's behavior ('async').
ALTER TABLE "volumes" ADD COLUMN IF NOT EXISTS "durability" text DEFAULT 'async' NOT NULL;
