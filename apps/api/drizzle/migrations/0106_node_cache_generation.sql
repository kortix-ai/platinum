-- The cache generation a node is vouched for.
--
-- Issued to the node on every heartbeat, and the only thing that makes a
-- JuiceFS metadata restore safe: `juicefs load` REGRESSES the slice counter,
-- so after one the same object key can legitimately hold different bytes. Any
-- change to this number retires that node's whole cache at once, which is why
-- it has to be a real, settable value rather than a constant the control plane
-- happens to send.
--
-- Per node, so one node can be cold-started without cold-starting the fleet.
-- Starts at 1 because 0 is the agent's reserved "nobody has told me which
-- generation I serve", under which it caches nothing and proxies everything.
--
-- cache_nodes gets the same column: it has been declared in schema.ts since
-- the regional cache landed and no migration ever created it, so every
-- generated diff has been carrying it. Adding it here is expand-only and
-- closes that drift.

ALTER TABLE "cache_nodes" ADD COLUMN "cache_generation" bigint DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "storage_nodes" ADD COLUMN "cache_generation" bigint DEFAULT 1 NOT NULL;