-- HOST POOLS (src/hostPools.ts).
--
-- hosts.pool: 'general' is the shared fleet; any other value is a DEDICATED
-- pool (e.g. 'fast' for the Ryzen 9950X hosts) that only a create naming it is
-- placed into. A dedicated column, not hosts.metadata: the heartbeat rewrites
-- metadata from a host-asserted payload every 5 s, and the pool is an operator
-- decision. Every existing host lands in 'general', so placement is unchanged
-- until an operator moves a host.
--
-- host_bootstrap_tokens.pool: the pool a host joins at its first register.
--
-- sandboxes.pool / pool_fallback: what the create asked for, re-used by the
-- relocation paths. sandboxes.placed_pool: the pool of the host it landed on.
-- All three nullable without a default, so ADD COLUMN on sandboxes is a
-- catalogue-only change. Existing rows keep placed_pool NULL (placed before
-- pools existed, i.e. on the general fleet); no backfill of the hot table.
ALTER TABLE "host_bootstrap_tokens" ADD COLUMN "pool" text;--> statement-breakpoint
ALTER TABLE "hosts" ADD COLUMN "pool" text DEFAULT 'general' NOT NULL;--> statement-breakpoint
ALTER TABLE "sandboxes" ADD COLUMN "pool" text;--> statement-breakpoint
ALTER TABLE "sandboxes" ADD COLUMN "pool_fallback" text;--> statement-breakpoint
ALTER TABLE "sandboxes" ADD COLUMN "placed_pool" text;--> statement-breakpoint
-- placed_pool is stamped by a trigger, not by application code, for the same
-- reason billable_since is (0102): host_id is written from dozens of sites —
-- create, start relocation, resume auto-migrate, failover, phantom restore,
-- boot retry — several of them raw SQL, and a stamp one site forgets reports a
-- spillover as a pool hit. Fires only when host_id is set or changes; a row
-- whose host_id is cleared keeps the pool it last ran in.
CREATE OR REPLACE FUNCTION sandbox_stamp_placed_pool() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.host_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.host_id IS DISTINCT FROM OLD.host_id) THEN
    NEW.placed_pool := COALESCE((SELECT h.pool FROM hosts h WHERE h.id = NEW.host_id), NEW.placed_pool);
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER trg_sandbox_placed_pool
  BEFORE INSERT OR UPDATE OF host_id ON "sandboxes"
  FOR EACH ROW
  EXECUTE FUNCTION sandbox_stamp_placed_pool();
