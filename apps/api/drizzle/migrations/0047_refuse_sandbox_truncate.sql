-- 0046 shipped a claim that was false, and this is the migration that makes it true.
--
-- 0046's header says, of trg_record_sandbox_hard_delete:
--
--     "every hard delete is recorded, whoever ran it and whatever state the row
--      was in ... FOR EACH ROW with no condition fires once per row deleted"
--
-- The second sentence is what makes the first one false. A FOR EACH ROW trigger
-- cannot see TRUNCATE: TRUNCATE removes rows without producing row events at all,
-- so it fires no row trigger and writes no ledger row. Measured here on
-- PostgreSQL 15.3 against the real migrated schema, 3 running sandboxes each
-- carrying backup_state='completed':
--
--     DELETE FROM sandboxes WHERE id = 'sbx_trunc_1'   -> 1 ledger row, hard_deleted=t
--     TRUNCATE sandboxes CASCADE  (2 rows still live)  -> 0 ledger rows, 0 rows left
--
-- Two restorable sandboxes destroyed, nothing on record. That is the one statement
-- an operator reaches for when DELETE is slow, and it is the statement 0046's
-- header tells the next person not to bother checking. A comment that overstates
-- coverage is worse than a known gap, because it stops the search.
--
-- 0046 cannot be edited — .github/workflows/db-migrations.yml `immutability`
-- rejects any modification of a merged migration, correctly, since the migrator
-- tracks checksums. So the claim is fixed the only way left: make the world match
-- it. After this migration TRUNCATE is not a reachable hard-delete path, and
-- "every hard delete is recorded" is true of every path that remains.
--
-- ── REFUSE, not record. This was the actual decision, and it was close ───────
--
-- Recording it IS possible, and I built it before rejecting it: BEFORE TRUNCATE
-- ... FOR EACH STATEMENT still sees the rows, so `INSERT INTO sandbox_deletions
-- SELECT ... FROM sandboxes` captures all 3 of 3 (measured). Three things killed
-- it:
--
--   1. IT IS SELF-DEFEATING. sandbox_deletions is a separate table, so it is
--      reachable in the same statement:
--          TRUNCATE sandboxes, sandbox_deletions CASCADE  -> 0 surviving ledger rows
--      The record is written and then destroyed by the statement it was recording
--      (measured). A refusal aborts the whole statement instead, multi-table form
--      included, so the failure mode does not exist.
--   2. It removes the only reason to type TRUNCATE. Recording it means writing one
--      ledger row per sandbox, which is what DELETE already does — so it would be
--      a DELETE with no WHERE clause and worse semantics. Nothing is left for it
--      to be good at.
--   3. Emptying `sandboxes` is never a correct production operation. Every row is
--      a live customer VM; the bounded retention purges (reconciler.ts:415, :1733,
--      :1752) are all DELETE ... WHERE. `grep -rniI truncate` over the whole tree
--      finds no SQL TRUNCATE of any table, so refusing breaks no existing path.
--
-- This is a speed bump, not a wall, and that is the intended strength. A superuser
-- can still get through, two ways, both measured:
--     ALTER TABLE sandboxes DISABLE TRIGGER trg_refuse_sandbox_truncate
--     SET session_replication_role = 'replica'
-- Neither is something anyone types by accident, which is the whole point: the
-- guard converts "DELETE was slow so I typed TRUNCATE" into a deliberate act, and
-- the deliberate act is itself the record of intent that the ledger could not
-- have captured. The HINT below deliberately names only DELETE. Someone resetting
-- a dev database will find the override by reading this file; a rushed operator on
-- prod should be handed the recorded path, not the override.
--
-- BEFORE, not AFTER. Both refuse identically — measured, rows survive and
-- pg_relation_filenode('sandboxes') is unchanged (17691) either way, because the
-- aborted transaction rolls the swap back. BEFORE is chosen because a veto that
-- runs before the work is correct on its own, where the AFTER form is correct only
-- because something else undoes it afterwards.
CREATE OR REPLACE FUNCTION refuse_truncate() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION
    'TRUNCATE on % is refused: it fires no row trigger, so every row would be destroyed with no sandbox_deletions record',
    TG_TABLE_NAME
    USING HINT = 'DELETE FROM ' || TG_TABLE_NAME || ' WHERE ... is recorded row by row. See migration 0047.';
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint

-- FOR EACH STATEMENT is not a choice: FOR EACH ROW is rejected outright on a
-- TRUNCATE trigger ("TRUNCATE FOR EACH ROW triggers are not supported"), which is
-- the same Postgres rule that opened this hole.
--
-- This also closes the INDIRECT route, which is the one that would have been
-- missed by reading only the statement an operator typed. `sandboxes.template_id`
-- references `templates`, so TRUNCATE templates CASCADE empties `sandboxes` as
-- collateral — measured, and it fires this trigger, and the abort rolls back
-- `templates` too. The guard therefore sits on the table being protected rather
-- than on the tables someone might name.
DROP TRIGGER IF EXISTS trg_refuse_sandbox_truncate ON "sandboxes";--> statement-breakpoint
CREATE TRIGGER trg_refuse_sandbox_truncate
  BEFORE TRUNCATE ON "sandboxes"
  FOR EACH STATEMENT
  EXECUTE FUNCTION refuse_truncate();--> statement-breakpoint

-- The ledger itself, for the same reason and by the same measurement. The
-- multi-table form above is already refused because `sandboxes` is named in it,
-- but `TRUNCATE sandbox_deletions` alone is not, and it erases the forensic layer
-- under #628's firewall and #633's alert without leaving anything behind — the
-- 2026-08-12 workspace loss was attributable only because a ledger row existed.
-- Pruning the ledger on age is still DELETE ... WHERE recorded_at < ...; emptying
-- it wholesale is not an operation this system has.
DROP TRIGGER IF EXISTS trg_refuse_ledger_truncate ON "sandbox_deletions";--> statement-breakpoint
CREATE TRIGGER trg_refuse_ledger_truncate
  BEFORE TRUNCATE ON "sandbox_deletions"
  FOR EACH STATEMENT
  EXECUTE FUNCTION refuse_truncate();

-- ── LOCKS ────────────────────────────────────────────────────────────────────
--
--   CREATE OR REPLACE FUNCTION
--       No table lock. Row lock on the pg_proc entry.
--
--   DROP/CREATE TRIGGER on sandboxes
--       ACCESS EXCLUSIVE on `sandboxes`, WHICH BLOCKS THE CP — every read and
--       write queues behind it. Catalog-only work (no scan, no rewrite, no
--       dependence on row count), so it is held for milliseconds; the risk is
--       ACQUIRING it, because the lock waits for every in-flight statement and
--       queues new ones behind itself while it waits. Identical in kind to 0046,
--       already bounded by the same mechanism and NOT re-solved here:
--       src/db/migrate.ts issues SET LOCAL lock_timeout as the first statement of
--       the wrapping transaction and turns 55P03 into an abort with the blocker
--       printed. Failing to acquire it leaves the ledger exactly as 0046 left it —
--       working, minus this guard — which is the correct way to lose.
--
--   DROP/CREATE TRIGGER on sandbox_deletions
--       ACCESS EXCLUSIVE on `sandbox_deletions`. That table is written only by
--       record_sandbox_deletion() and read only by admin/incident queries, so the
--       blast radius is a delete that waits microseconds.
--
-- Ordering note: the two triggers are the last statements of the last migration,
-- so the `sandboxes` ACCESS EXCLUSIVE is held from CREATE TRIGGER to COMMIT and
-- no further migration work extends it.
