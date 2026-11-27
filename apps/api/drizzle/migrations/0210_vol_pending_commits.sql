-- Fast-acked commits' pending blocks, one row per (commit, writer) with the
-- block shas in an array, instead of one row per block (volume_pending_blocks:
-- ~400 inserts and ~450 deletes a second on prod, 82% of all row writes, 208 MB
-- of indexes over a 3.8 MB heap). Expand only: the legacy table stays, and is
-- read through volume_pending_rows with this one until a later cleanup drops it.
CREATE TABLE IF NOT EXISTS "volume_pending_commits" (
	"commit_id" text NOT NULL,
	"host_id" text NOT NULL,
	"org_id" text NOT NULL,
	"volume_id" text NOT NULL,
	"l2_node" text,
	"shas" text[] NOT NULL,
	"nodes" text[],
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lost_at" timestamp with time zone,
	CONSTRAINT "volume_pending_commits_commit_id_host_id_pk" PRIMARY KEY("commit_id","host_id")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_pending_commits_volume_idx" ON "volume_pending_commits" USING btree ("volume_id") WHERE "volume_pending_commits"."lost_at" is null;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_pending_commits_host_idx" ON "volume_pending_commits" USING btree ("host_id") WHERE "volume_pending_commits"."lost_at" is null;--> statement-breakpoint
-- A partial flush rewrites only shas and nodes, which no index covers: room on
-- the page keeps that update heap-only.
ALTER TABLE "volume_pending_commits" SET (fillfactor = 70);--> statement-breakpoint
-- One row per pending block, from both tables. Every reader of pending blocks
-- goes through this view, so legacy rows written before the switch keep
-- holding durable_seq, the sweep and the merge gate until they flush.
CREATE OR REPLACE VIEW "volume_pending_rows" AS
  SELECT b.commit_id, b.sha, b.org_id, b.volume_id, b.host_id, b.l2_node, b.created_at, b.lost_at
    FROM "volume_pending_blocks" b
  UNION ALL
  SELECT p.commit_id, u.sha, p.org_id, p.volume_id, p.host_id, COALESCE(u.node, p.l2_node) AS l2_node, p.created_at, p.lost_at
    FROM "volume_pending_commits" p CROSS JOIN LATERAL unnest(p.shas, p.nodes) AS u(sha, node);
