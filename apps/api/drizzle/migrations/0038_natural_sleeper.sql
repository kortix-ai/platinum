CREATE TABLE IF NOT EXISTS "sandbox_deletions" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"sandbox_id" text NOT NULL,
	"org_id" text,
	"deleted_at" timestamp with time zone NOT NULL,
	"prev_state" text,
	"new_state" text,
	"error_message" text,
	"had_backup" boolean NOT NULL,
	"last_backup_at" timestamp with time zone,
	"db_user" text NOT NULL,
	"application" text,
	"client_addr" text,
	"backend_pid" integer NOT NULL,
	"txid" bigint NOT NULL,
	"statement_start" timestamp with time zone NOT NULL,
	"query" text,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "sbx_del_sandbox_idx" ON "sandbox_deletions" USING btree ("sandbox_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "sbx_del_txid_idx" ON "sandbox_deletions" USING btree ("txid","statement_start");--> statement-breakpoint
-- Every sandbox tombstone gets a record, whoever wrote it.
--
-- THE GAP (found 2026-08-01). Attributing a bulk delete meant grouping
-- sandboxes.deleted_at by exact microsecond to guess which rows died in one
-- statement, then hunting for a matching audit_events row. Three of five bulk
-- deletes matched a sweep. Two did not:
--
--   2026-07-21 20:49:41.048625   742 rows, nothing in audit_events
--   2026-07-22 15:20:22.291909     5 rows, nothing — and all 5 restorable
--
-- Both sat inside incident windows with an operator on prod psql. No application
-- code can record that: audit_events is written by request handlers and a
-- hand-run UPDATE never reaches one. The reconciler's own bulk tombstones are
-- equally invisible — system paths, no request, no actor.
--
-- The one place that sees every writer is the database.
CREATE OR REPLACE FUNCTION record_sandbox_deletion() RETURNS trigger AS $$
BEGIN
  INSERT INTO sandbox_deletions (
    sandbox_id, org_id, deleted_at, prev_state, new_state, error_message,
    had_backup, last_backup_at,
    db_user, application, client_addr, backend_pid, txid, statement_start, query
  ) VALUES (
    NEW.id, NEW.org_id, NEW.deleted_at, OLD.state, NEW.state, NEW.error_message,
    -- The same pair /:id/restore-from-backup and sweepFailedSandboxes() key off,
    -- so "had_backup" and "a restore would have worked" cannot disagree. Frozen
    -- here because once the S3 object expires it is unanswerable, and "was this
    -- data loss?" is the first question asked.
    (NEW.backup_s3_key IS NOT NULL AND NEW.backup_state = 'completed'),
    NEW.last_backup_at,
    current_user,
    -- true = don't error when unset. The app pool sets application_name; psql
    -- does not, which is itself the tell.
    current_setting('application_name', true),
    inet_client_addr()::text,
    pg_backend_pid(),
    txid_current(),
    -- Identical for every row of ONE statement, which is what groups a bulk
    -- delete. clock_timestamp() differs per row and would lose exactly that.
    statement_timestamp(),
    -- Drizzle/postgres.js send parameterised SQL, so this is the statement TEXT
    -- with $1 placeholders — no argument values are captured. A hand-run psql
    -- statement is captured literally, which is the case this exists for.
    left(current_query(), 2000)
  );
  RETURN NULL;   -- AFTER trigger: return value is ignored
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint

-- AFTER, so a rolled-back delete leaves no phantom record.
--
-- The WHEN clause keeps this off the hot path: `sandboxes` is written on every
-- lifecycle transition and every reconciler pass, and almost none of those touch
-- deleted_at. Only the NULL -> NOT NULL edge fires, so a row is recorded once no
-- matter how often it is updated afterwards. Un-delete then re-delete IS recorded
-- twice, on purpose: that is the 2026-08-01 recovery path, and the ledger must
-- keep covering exactly the rows we care most about.
DROP TRIGGER IF EXISTS trg_record_sandbox_deletion ON "sandboxes";--> statement-breakpoint
CREATE TRIGGER trg_record_sandbox_deletion
  AFTER UPDATE OF "deleted_at" ON "sandboxes"
  FOR EACH ROW
  WHEN (OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL)
  EXECUTE FUNCTION record_sandbox_deletion();
