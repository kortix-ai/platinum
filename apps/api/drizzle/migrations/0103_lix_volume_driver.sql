-- EXPERIMENTAL fourth volume storage backend: `driver = 'lix'`.
--
-- Expand-only and strictly additive. Nothing here narrows, retypes or
-- re-defaults an existing column, and the two CHECK constraints are only
-- WIDENED: every row that satisfied the old predicate satisfies the new one,
-- so local / object_fuse / juicefs semantics are unchanged.
--
-- The driver enum is enforced in FOUR places, not two: the two CHECK
-- constraints below AND the two BEFORE-INSERT/UPDATE trigger functions added
-- by 0066. A migration that widens only the constraints would still have every
-- `driver = 'lix'` insert rejected by `volume_driver_default()` with
-- "volume driver does not match volume type". Both functions are therefore
-- replaced here, with the rest of their bodies byte-identical to 0066.

ALTER TABLE "volumes" ADD COLUMN IF NOT EXISTS "lix_repo_id" text;
ALTER TABLE "volumes" ADD COLUMN IF NOT EXISTS "lix_branch_id" text;
ALTER TABLE "volumes" ADD COLUMN IF NOT EXISTS "lix_head_commit_id" text;
ALTER TABLE "volumes" ADD COLUMN IF NOT EXISTS "lix_last_proven_commit_id" text;
ALTER TABLE "volumes" ADD COLUMN IF NOT EXISTS "lix_last_proven_at" timestamp with time zone;
ALTER TABLE "volumes" ADD COLUMN IF NOT EXISTS "lix_server_url" text;

ALTER TABLE "volumes" DROP CONSTRAINT IF EXISTS "volumes_driver_ck";
ALTER TABLE "volumes" ADD CONSTRAINT "volumes_driver_ck"
  CHECK (
    "driver" IS NULL OR
    ("type" = 'local' AND "driver" = 'local') OR
    ("type" = 'shared' AND "driver" IN ('object_fuse', 'juicefs', 'lix'))
  ) NOT VALID;

ALTER TABLE "volume_snapshots" DROP CONSTRAINT IF EXISTS "volume_snapshots_driver_ck";
ALTER TABLE "volume_snapshots" ADD CONSTRAINT "volume_snapshots_driver_ck"
  CHECK ("driver" IS NULL OR "driver" IN ('local', 'object_fuse', 'juicefs', 'lix')) NOT VALID;

-- Identical to 0066 except for the widened shared-driver list.
CREATE OR REPLACE FUNCTION volume_driver_default()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.driver IS NULL THEN
    NEW.driver := CASE WHEN NEW.type = 'local' THEN 'local' ELSE 'object_fuse' END;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.driver IS DISTINCT FROM OLD.driver THEN
    RAISE EXCEPTION 'volume driver is immutable' USING ERRCODE = '23514';
  END IF;
  IF (NEW.type = 'local' AND NEW.driver <> 'local')
     OR (NEW.type = 'shared' AND NEW.driver NOT IN ('object_fuse', 'juicefs', 'lix')) THEN
    RAISE EXCEPTION 'volume driver does not match volume type' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

-- Identical to 0066 except for the widened shared-driver list.
CREATE OR REPLACE FUNCTION volume_snapshot_driver_default()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent_driver text;
BEGIN
  SELECT driver INTO parent_driver FROM volumes WHERE id = NEW.volume_id;
  IF parent_driver IS NULL THEN
    RAISE EXCEPTION 'volume snapshot parent driver missing for %', NEW.volume_id USING ERRCODE = '23514';
  END IF;
  IF NEW.driver IS NULL THEN NEW.driver := parent_driver; END IF;
  IF TG_OP = 'UPDATE' AND NEW.driver IS DISTINCT FROM OLD.driver THEN
    RAISE EXCEPTION 'volume snapshot driver is immutable' USING ERRCODE = '23514';
  END IF;
  IF NEW.driver <> parent_driver THEN
    RAISE EXCEPTION 'volume snapshot driver does not match parent volume' USING ERRCODE = '23514';
  END IF;
  IF (NEW.type = 'local' AND NEW.driver <> 'local')
     OR (NEW.type = 'shared' AND NEW.driver NOT IN ('object_fuse', 'juicefs', 'lix')) THEN
    RAISE EXCEPTION 'volume snapshot driver does not match snapshot type' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
