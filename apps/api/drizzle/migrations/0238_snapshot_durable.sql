-- Durable snapshots (src/snapshotsDurable.ts). Expand-only.
--
-- snapshots.durable: a user snapshot that outlives its sandbox (an org's
-- durableSnapshots setting). A constant default, so a catalog-only ADD COLUMN:
-- false for every existing row, nothing rewritten.
--
-- snapshots.host_id: the host whose disk holds the snapshot. Nullable, no
-- default: null for existing rows, whose sandbox's host_id is the fallback.
ALTER TABLE "snapshots" ADD COLUMN IF NOT EXISTS "durable" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "snapshots" ADD COLUMN IF NOT EXISTS "host_id" text;
