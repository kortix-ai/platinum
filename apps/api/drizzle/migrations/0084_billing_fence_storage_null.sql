-- THE STORAGE ARM DID NOT FIRE WHEN IT HAD NEVER BEEN SET.
--
-- storage_billed_through is nullable. The WHEN clause compared
-- `NEW.storage_billed_through > OLD.storage_billed_through`, and with OLD NULL
-- that is NULL, not false -- so `(false OR NULL) AND ...` is NULL and the
-- trigger does not fire at all. The sampler's own write is
-- `GREATEST(COALESCE(w.storage_billed_through, w.billed_through), v.next_storage)`
-- (billing.ts), so advancing a NULL arm is a perfectly ordinary settlement: an
-- old build does it, debits the GiB-hours, and the fence records nothing.
-- Measured on Postgres 16 against the 0082 trigger: storage advanced from NULL
-- to a real timestamp, unstamped, with zero evidence rows.
--
-- Every INSERT site sets the column today, so no row in a migrated database is
-- currently exposed -- but nothing ENFORCES that, and the readiness gate now
-- treats this fence as proof rather than as a helpful extra. A fence with a
-- reachable hole cannot be the thing that replaces the deploy-window wait.
--
-- COALESCE to -infinity rather than adding NOT NULL: it mirrors the writer's own
-- coalescing exactly, needs no backfill, and cannot itself fail on a row some
-- older path left null. NULL -> NULL stays false (no advance); NULL -> a real
-- timestamp is now an advance, which is what it always was in the ledger.
--
-- The evidence row also gains the storage arm. A storage-only refusal used to be
-- logged with old and new COMPUTE watermarks, which are equal on that path, so
-- the record of a refused storage settlement read as a no-op.
ALTER TABLE "billing_writer_fence_hits"
  ADD COLUMN IF NOT EXISTS "old_storage_billed_through" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "billing_writer_fence_hits"
  ADD COLUMN IF NOT EXISTS "new_storage_billed_through" timestamp with time zone;--> statement-breakpoint

CREATE OR REPLACE FUNCTION billing_refuse_unstamped_settlement() RETURNS trigger AS $$
DECLARE
  v_boundary text;
  v_mode     text;
BEGIN
  SELECT btrim(btrim(coalesce(value #>> '{}', ''), '"'))
    INTO v_boundary
    FROM app_config
   WHERE key = 'billing.compact_read_from';

  IF v_boundary IS NULL OR v_boundary = '' THEN
    RETURN NEW;
  END IF;

  SELECT btrim(btrim(coalesce(value #>> '{}', ''), '"'))
    INTO v_mode
    FROM app_config
   WHERE key = 'billing.write_mode';

  INSERT INTO billing_writer_fence_hits (
    sandbox_id, old_billed_through, new_billed_through,
    old_storage_billed_through, new_storage_billed_through,
    seg_writer_at, terminal, boundary, write_mode,
    db_user, application, client_addr, client_port, backend_pid, txid,
    statement_start, query
  ) VALUES (
    NEW.sandbox_id, OLD.billed_through, NEW.billed_through,
    OLD.storage_billed_through, NEW.storage_billed_through,
    OLD.seg_writer_at, (NEW.finalized_at IS NOT NULL),
    v_boundary, v_mode,
    current_user,
    current_setting('application_name', true),
    inet_client_addr()::text,
    inet_client_port(),
    pg_backend_pid(),
    txid_current(),
    statement_timestamp(),
    left(current_query(), 2000)
  );

  RETURN NULL;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint

DROP TRIGGER IF EXISTS trg_billing_refuse_unstamped_settlement ON "sandbox_billing_watermark";--> statement-breakpoint
CREATE TRIGGER trg_billing_refuse_unstamped_settlement
  BEFORE UPDATE ON "sandbox_billing_watermark"
  FOR EACH ROW
  WHEN ((NEW.billed_through > OLD.billed_through
         OR COALESCE(NEW.storage_billed_through, '-infinity'::timestamptz)
          > COALESCE(OLD.storage_billed_through, '-infinity'::timestamptz))
        AND OLD.finalized_at IS NULL
        AND NEW.seg_writer_at IS NOT DISTINCT FROM OLD.seg_writer_at)
  EXECUTE FUNCTION billing_refuse_unstamped_settlement();--> statement-breakpoint

-- Recreating the trigger resets tgenabled to 'O'. Re-arm it, or 0083's whole
-- point is undone by the next migration that touches the fence.
ALTER TABLE "sandbox_billing_watermark"
  ENABLE ALWAYS TRIGGER trg_billing_refuse_unstamped_settlement;
