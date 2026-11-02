CREATE TABLE IF NOT EXISTS "sandbox_spawn_admissions" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "sandbox_spawn_admissions_org_expires_idx" ON "sandbox_spawn_admissions" USING btree ("org_id","expires_at");--> statement-breakpoint
-- The per-org in-flight gate for a create that skips the sbx-spawn advisory
-- lock (limits.spawn_skip_lock_unlimited_orgs). Counting provisioning/starting
-- rows inside the create transaction cannot see the creates that are still
-- running their own transactions, so without that lock every concurrent create
-- passed. This function admits a create, or refuses it, in one statement:
--
--   lock the org's admission key, count its provisioning/starting sandboxes
--   plus its unexpired admissions, and record one more admission if that count
--   is below the cap.
--
-- It is called on its own (autocommit), never inside the create transaction,
-- so the lock is held only for the count and the insert, server side, with no
-- network round trip inside it. VOLATILE under READ COMMITTED gives each
-- statement here a fresh snapshot, so the count taken after the lock sees
-- every admission and every sandbox row committed before it. The create's own
-- transaction deletes the admission in the same commit that inserts the
-- sandbox, so the slot passes from one row to the other without a gap or a
-- double count.
--
-- synchronous_commit is off for this transaction only: the lock is released at
-- commit, and an admission is seconds-long soft state, so waiting for the WAL
-- flush (and a replica) inside the lock would serialize the org's creates on
-- commit latency for nothing. A crash can lose the last few admissions, which
-- briefly under-counts; it cannot over-count.
--
-- Expired admissions (a create that crashed before giving its slot back) stop
-- counting at expires_at and are deleted here, for this org, without waiting on
-- a row a create transaction is deleting at the same moment.
CREATE OR REPLACE FUNCTION sandbox_spawn_admit(p_id text, p_org text, p_cap integer, p_ttl_s integer)
RETURNS TABLE (admitted boolean, inflight integer)
LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  n integer;
BEGIN
  PERFORM set_config('synchronous_commit', 'off', true);
  PERFORM pg_advisory_xact_lock(hashtext('sbx-admit:' || p_org));
  DELETE FROM sandbox_spawn_admissions
   WHERE id IN (SELECT a.id FROM sandbox_spawn_admissions a
                 WHERE a.org_id = p_org AND a.expires_at <= now()
                   FOR UPDATE SKIP LOCKED);
  SELECT (SELECT count(*) FROM sandboxes s
           WHERE s.org_id = p_org AND s.deleted_at IS NULL
             AND s.state IN ('provisioning', 'starting'))
       + (SELECT count(*) FROM sandbox_spawn_admissions a
           WHERE a.org_id = p_org AND a.expires_at > now())
    INTO n;
  IF n >= p_cap THEN
    RETURN QUERY SELECT false, n;
    RETURN;
  END IF;
  INSERT INTO sandbox_spawn_admissions (id, org_id, expires_at)
       VALUES (p_id, p_org, now() + make_interval(secs => p_ttl_s));
  RETURN QUERY SELECT true, n;
END $$;
