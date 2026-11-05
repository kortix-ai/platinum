-- The stored-bytes measure (vol/service.ts growthSinceSweep) sums every
-- commit's stats.uploadedBytes since its volume's last sweep. Read from
-- volume_commits that is one heap page per commit (the rows are wide and
-- interleaved across volumes): prod 2026-11-01, GET /v1/volumes/limits for one
-- org read ~11.6k pages, 7-30 s, and hit the 30 s statement timeout under I/O
-- pressure (503, SQLSTATE 57014). volume_commit_uploads keeps the same numbers
-- in a narrow table whose index (volume_id, created_at, uploaded_bytes) answers
-- the sum from index pages alone.
--
-- Row triggers on volume_commits keep it exact for every writer, old code or
-- new: a commit that uploaded anything gets a row on insert, and a later change
-- of its stats, created_at or volume follows it. The table is created empty, so its index and
-- foreign key cost nothing here; the triggers lock volume_commits only until
-- this migration commits, and wait for that lock at most 2 s.
--
-- The commits already in volume_commits are copied by the hand lane
-- (migrations/2026-11-02-volume-commit-uploads-backfill.sql) after this commits,
-- outside any transaction and with the triggers already live, so no commit is
-- missed and no writer waits on the copy. Expand-only: older code never reads
-- the table.
-- The foreign key and the triggers take SHARE ROW EXCLUSIVE on volume_commits,
-- held until the batch commits. Behind an open writer (the reaper's DELETE, an
-- anti-wraparound vacuum) every commit insert would queue behind this wait, so
-- it is bounded at 2 s here instead of the migrator's PT_MIGRATE_LOCK_TIMEOUT.
-- A timeout is 55P03: the batch rolls back and src/db/migrateRetry.ts retries
-- it. The migrator's value is put back after the last lock below.
SELECT set_config('pt.migrate_lock_timeout', current_setting('lock_timeout'), true);
--> statement-breakpoint
SET LOCAL lock_timeout = '2s';
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "volume_commit_uploads" (
	"commit_id" text PRIMARY KEY NOT NULL,
	"volume_id" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"uploaded_bytes" bigint NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "volume_commit_uploads" ADD CONSTRAINT "volume_commit_uploads_commit_id_volume_commits_id_fk" FOREIGN KEY ("commit_id") REFERENCES "public"."volume_commits"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_commit_uploads_volume_created_idx" ON "volume_commit_uploads" USING btree ("volume_id","created_at","uploaded_bytes");
--> statement-breakpoint
-- One commit's uploaded bytes, the number the measure always read:
-- stats.uploadedBytes, else stats.uploaded_bytes, else 0. A value that is not
-- an integer counts as absent instead of failing the commit's insert.
CREATE OR REPLACE FUNCTION vol_commit_uploaded(stats jsonb) RETURNS bigint LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT COALESCE(
    CASE WHEN stats->>'uploadedBytes' ~ '^-?[0-9]{1,18}$' THEN (stats->>'uploadedBytes')::bigint END,
    CASE WHEN stats->>'uploaded_bytes' ~ '^-?[0-9]{1,18}$' THEN (stats->>'uploaded_bytes')::bigint END,
    0)
$$;
--> statement-breakpoint
-- SECURITY DEFINER: the trigger writes volume_commit_uploads as its owner (the
-- migrating role), so an application role with grants only on volume_commits
-- (a regional database's per-table grants, docs/multi-region-db.md) can still
-- save a commit; without it every such save would fail 42501.
CREATE OR REPLACE FUNCTION volume_commit_uploads_apply() RETURNS trigger LANGUAGE plpgsql
  SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  u bigint := vol_commit_uploaded(NEW.stats);
BEGIN
  IF u = 0 THEN
    DELETE FROM volume_commit_uploads WHERE commit_id = NEW.id;
  ELSE
    INSERT INTO volume_commit_uploads (commit_id, volume_id, created_at, uploaded_bytes)
      VALUES (NEW.id, NEW.volume_id, NEW.created_at, u)
    ON CONFLICT (commit_id) DO UPDATE
      SET volume_id = EXCLUDED.volume_id, created_at = EXCLUDED.created_at, uploaded_bytes = EXCLUDED.uploaded_bytes;
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS volume_commit_uploads_ins ON "volume_commits";
--> statement-breakpoint
CREATE TRIGGER volume_commit_uploads_ins AFTER INSERT ON "volume_commits"
  FOR EACH ROW WHEN (vol_commit_uploaded(NEW.stats) <> 0) EXECUTE FUNCTION volume_commit_uploads_apply();
--> statement-breakpoint
DROP TRIGGER IF EXISTS volume_commit_uploads_upd ON "volume_commits";
--> statement-breakpoint
CREATE TRIGGER volume_commit_uploads_upd AFTER UPDATE OF stats, created_at, volume_id ON "volume_commits"
  FOR EACH ROW WHEN (vol_commit_uploaded(OLD.stats) IS DISTINCT FROM vol_commit_uploaded(NEW.stats)
                     OR OLD.created_at IS DISTINCT FROM NEW.created_at OR OLD.volume_id IS DISTINCT FROM NEW.volume_id)
  EXECUTE FUNCTION volume_commit_uploads_apply();
--> statement-breakpoint
SELECT set_config('lock_timeout', current_setting('pt.migrate_lock_timeout'), true);
