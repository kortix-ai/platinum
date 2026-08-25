-- Remove the temporary sentinel used by an earlier Shared Volumes draft.
-- A BEFORE INSERT trigger receives NULL for an omitted column before the
-- NOT NULL check runs, so legacy writers remain compatible without reserving
-- a string that a user is otherwise allowed to choose as a real volume name.
ALTER TABLE "volumes" ALTER COLUMN "name" DROP DEFAULT;

CREATE OR REPLACE FUNCTION volume_legacy_name_default()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.name IS NULL THEN
    NEW.name := 'local-' || NEW.id;
  END IF;
  RETURN NEW;
END;
$$;
