-- The ledger recorded the RECOVERABLE case and missed the UNRECOVERABLE one.
--
-- Measured on prod 2026-08-14:
--   trg_record_sandbox_deletion fires AFTER UPDATE OF deleted_at only
--   ledger rows 972 | tombstoned sandboxes 2 666 | ledger rows with had_backup 186
--
-- A tombstoned row is still reachable — POST /:id/restore-from-backup exists for
-- exactly those. A HARD-DELETED row leaves its S3 object with nothing to restore
-- onto, and that is how the orphaned objects the bucket audit found (99 backups /
-- 230.28 GiB and 3 archives / 8.32 GiB, per that audit, not re-measured here)
-- were created. They are unattributable precisely because no ledger row exists:
-- the failed-start purge's RETURNING clause captures `id` and nothing else, so it
-- mints orphans by construction.
--
-- Three statements hard-delete sandboxes today, all invisible:
--   reconciler.ts:415   30/90-day tombstone purge  (RETURNING keys -> reapS3Keys)
--   reconciler.ts:1733  failed-start TTL, never-held-data  (RETURNING id ONLY)
--   reconciler.ts:1752  retained-with-data bound, 30 d / 200 rows
-- and a fourth that is not in the codebase at all: an operator at a prod psql
-- prompt typing DELETE FROM sandboxes. That is the case migration 0038 was
-- written for, and it is the one case 0038 cannot see.

-- The keys AT TIME OF DEATH. This single change is what would have made those
-- orphans attributable: an orphaned S3 object can now be joined back to the
-- sandbox and the org that owned it, months after the row is gone.
--
-- IT DOES NOT WORK BACKWARDS. Rows already hard-deleted are gone; there is no
-- pg_ column, no WAL retention and no audit_events entry that can reconstruct
-- them, so nothing is backfilled and no row is invented. From this migration
-- forward, only.
--
-- Captured on BOTH paths, not only DELETE. The tombstone's keys are equally
-- useful (the 30-day purge reaps exactly these objects) and one INSERT that
-- covers both is one INSERT that cannot drift between them.
--
-- All six are metadata-only adds: nullable, or a non-volatile DEFAULT, which
-- Postgres 11+ stores in pg_attribute rather than rewriting the heap. See the
-- lock note at the bottom.
ALTER TABLE "sandbox_deletions" ADD COLUMN IF NOT EXISTS "hard_deleted" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "sandbox_deletions" ADD COLUMN IF NOT EXISTS "archive_s3_key" text;--> statement-breakpoint
ALTER TABLE "sandbox_deletions" ADD COLUMN IF NOT EXISTS "backup_s3_key" text;--> statement-breakpoint
ALTER TABLE "sandbox_deletions" ADD COLUMN IF NOT EXISTS "snap_refs_rootfs_key" text;--> statement-breakpoint
ALTER TABLE "sandbox_deletions" ADD COLUMN IF NOT EXISTS "snap_refs_mem_key" text;--> statement-breakpoint
ALTER TABLE "sandbox_deletions" ADD COLUMN IF NOT EXISTS "snap_refs_sidecar_key" text;--> statement-breakpoint

-- Same function, now reached by two triggers. CREATE OR REPLACE rather than a
-- second function so the two paths cannot capture different things — the whole
-- failure being fixed is a ledger that covers one path and not the other.
CREATE OR REPLACE FUNCTION record_sandbox_deletion() RETURNS trigger AS $$
DECLARE
  -- A DELETE has no NEW row, and touching NEW in a DELETE trigger raises
  -- "record new is not assigned yet". Binding ONE alias to the row that died
  -- keeps a single INSERT, so UPDATE-path and DELETE-path capture cannot drift.
  r "sandboxes"%ROWTYPE;
BEGIN
  IF TG_OP = 'DELETE' THEN r := OLD; ELSE r := NEW; END IF;
  INSERT INTO sandbox_deletions (
    sandbox_id, org_id, deleted_at, prev_state, new_state, error_message,
    had_backup, last_backup_at, hard_deleted,
    archive_s3_key, backup_s3_key,
    snap_refs_rootfs_key, snap_refs_mem_key, snap_refs_sidecar_key,
    db_user, application, client_addr, backend_pid, txid, statement_start, query
  ) VALUES (
    r.id, r.org_id,
    -- NOT NULL, and a hard-deleted row need never have been tombstoned: the
    -- failed-start purge keys off COALESCE(deleted_at, stopped_at, created_at)
    -- and those rows deliberately carry deleted_at NULL so they stay visible.
    -- For them the death IS now. For a purge of an existing tombstone this stays
    -- the original tombstone time, which is what makes the alert below able to
    -- tell "we destroyed a live box" from "retention expired 30 days later"
    -- without a second predicate.
    COALESCE(r.deleted_at, statement_timestamp()),
    -- OLD exists on both paths, so prev_state means the same thing on both:
    -- the state the row was in when it died.
    OLD.state,
    -- There is no next state for a hard delete — the row is gone. NULL says
    -- that; 'deleted' would be a lie, because 'deleted' is a row you can still
    -- SELECT and still restore. hard_deleted below is the unambiguous flag.
    CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE r.state END,
    r.error_message,
    -- Unchanged: the same pair /:id/restore-from-backup and sweepFailedSandboxes()
    -- key off, frozen here because once the S3 object expires it is unanswerable.
    (r.backup_s3_key IS NOT NULL AND r.backup_state = 'completed'),
    r.last_backup_at,
    (TG_OP = 'DELETE'),
    r.archive_s3_key, r.backup_s3_key,
    -- Manifests only, matching what reapS3Keys() actually deletes: the CAS
    -- chunks they point at are shared across sandboxes and are GC'd by refcount.
    r.snap_refs_rootfs_key, r.snap_refs_mem_key, r.snap_refs_sidecar_key,
    current_user,
    current_setting('application_name', true),
    inet_client_addr()::text,
    pg_backend_pid(),
    txid_current(),
    statement_timestamp(),
    left(current_query(), 2000)
  );
  RETURN NULL;   -- AFTER trigger: return value is ignored
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint

-- A SECOND trigger, not a widened first one, and that is forced by Postgres:
--
--   CREATE TRIGGER … AFTER UPDATE OF deleted_at OR DELETE … FOR EACH ROW
--     WHEN (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL)
--   ERROR:  DELETE trigger's WHEN condition cannot reference NEW values
--
-- (measured on PostgreSQL 15.3, 2026-08-14). Covering both events with one
-- trigger therefore means giving up 0038's WHEN clause and re-testing the edge
-- inside plpgsql — which moves the hot-path guard from a cheap expression the
-- executor evaluates to a full plpgsql invocation on every UPDATE that merely
-- MENTIONS deleted_at. 0038's WHEN clause is why this ledger is free on the hot
-- path, so it stays exactly as it is and the DELETE gets its own trigger.
--
-- No WHEN clause here, deliberately: every hard delete is recorded, whoever ran
-- it and whatever state the row was in. A hard delete has no benign form — the
-- row and its S3 objects are gone — so there is nothing to filter out. That
-- also makes "cannot silently drop a row" structural rather than a property to
-- be argued: FOR EACH ROW with no condition fires once per row deleted.
--
-- ── COST, measured. A ledger that stalls the reconciler is not acceptable ────
--
-- This runs inside every delete transaction, including a bulk purge. Measured on
-- PostgreSQL 15.3, fsync=on, VACUUM FULL between runs, using EXPLAIN ANALYZE's
-- own per-trigger attribution against the real `sandboxes` table:
--
--   N=750    trigger 12.2 / 13.9 / 18.3 ms   whole DELETE 25.5 / 28.1 / 32.3 ms
--   N=5000   trigger 81.2 / 88.7 ms          whole DELETE 391.2 / 396.9 ms
--
-- ≈16–24 µs per row, flat in N. Two things put that in proportion:
--
--   1. It is not the expensive trigger on this statement. The pre-existing
--      self-referential FK check sandboxes_parent_id costs 268.7 / 270.5 ms at
--      N=5000 — 54 µs/row, ~3× the ledger — and it is already there today.
--   2. 750 is not an arbitrary N: it is the largest single-day tombstone cohort
--      on prod (750 rows on 2026-07-21), so it is the biggest batch
--      purgeSoftDeletedSandboxes() can ever hand this trigger in one statement.
--      The cost at that size is 12–18 ms.
--
-- And the purge's steady state is nothing at all: prod holds 2 666 tombstoned
-- sandboxes and 0 past 30 days (2026-08-14), so the statement deletes 0 rows per
-- reconciler pass and fires this trigger 0 times.
--
-- The UPDATE path is unchanged and was re-measured to confirm it: 5 000 lifecycle
-- UPDATEs that do not touch deleted_at print no trigger line at all, because
-- 0038's WHEN clause still gates it.
--
-- Self-reference note: purgeSoftDeletedSandboxes' DELETE reads sandbox_deletions
-- in its own WHERE (SYSTEM_DESTROYED), and this trigger INSERTs into it. Safe by
-- construction — AFTER ROW triggers are queued and fired once the statement has
-- finished scanning, against the statement's fixed snapshot, so the rows this
-- writes can never feed back into the predicate that selected them.
DROP TRIGGER IF EXISTS trg_record_sandbox_hard_delete ON "sandboxes";--> statement-breakpoint
CREATE TRIGGER trg_record_sandbox_hard_delete
  AFTER DELETE ON "sandboxes"
  FOR EACH ROW
  EXECUTE FUNCTION record_sandbox_deletion();

-- ── LOCKS, stated plainly: this runs against live prod carrying customer traffic
--
--   ALTER TABLE sandbox_deletions ADD COLUMN ×6
--       ACCESS EXCLUSIVE on sandbox_deletions. NOT on sandboxes. That table is
--       written only by this trigger and read only by admin/incident queries, so
--       the blast radius is a delete that waits microseconds. Nullable columns
--       and a constant DEFAULT are catalog-only in PG 11+ — no heap rewrite, so
--       the duration does not scale with the 972 rows already there.
--
--   CREATE OR REPLACE FUNCTION
--       No table lock at all. Row-level lock on the pg_proc entry; sessions
--       already executing the old body run to completion.
--
--   DROP TRIGGER + CREATE TRIGGER on sandboxes
--       ACCESS EXCLUSIVE ON sandboxes, AND THAT BLOCKS THE CP. Every read and
--       write of sandboxes queues behind it. The work is catalog-only (no scan,
--       no rewrite, independent of row count) so the lock is held for
--       milliseconds — but ACQUIRING it is the risk, not holding it: the lock
--       waits for every in-flight statement on sandboxes to finish, and while it
--       waits it queues new ones behind itself. One slow query turns a
--       millisecond migration into an outage.
--
--       That risk is already bounded and NOT re-solved here: src/db/migrate.ts
--       issues `SET LOCAL lock_timeout` (PT_MIGRATE_LOCK_TIMEOUT, default 10s)
--       as the first statement of the wrapping transaction, and turns 55P03 into
--       an abort with the blocker query printed. Failing to get the lock leaves
--       0038 exactly as it was — the ledger keeps working, minus this fix — which
--       is the correct way to lose. Adding a second lock_timeout here would just
--       be a knob that disagrees with that one.
--
--       The migrator runs the whole pending batch in ONE transaction, so the
--       lock is held from CREATE TRIGGER to COMMIT. This is the last statement of
--       the last migration for exactly that reason. It also means DROP+CREATE is
--       atomic: no delete can slip through the gap between them, which is the
--       only way this change could itself lose the record it exists to add.
