-- Volume sync mode: 'drive' mounts sync both ways on their own and keep both
-- versions of a file two writers changed; 'git' is explicit commit and pull.
-- Expand-only: every existing volume keeps today's behavior ('git'); new
-- volumes choose at create.
ALTER TABLE "volumes" ADD COLUMN IF NOT EXISTS "sync_mode" text DEFAULT 'git' NOT NULL;
