-- A TOMBSTONED ARCHIVED BOX KEEPS ITS ARCHIVED-SINCE.
--
-- Archived storage is settled every ARCHIVED_SETTLE_SECS, so a delete owes the
-- tail since the last settlement, priced at the archived rate and floored at
-- the instant the box became archived. That instant is billable_since, and
-- 0102's trigger overwrote it with now() on the delete itself (archived is not
-- one of the states it treats as billed), so a close-out that only sees the
-- tombstone floored the tail at the delete and billed nothing. The request and
-- retention deletes worked around it by reading the value before their UPDATE;
-- an operator purge or a hand-run UPDATE could not.
--
-- Only the tombstone keeps it. Any other exit from 'archived' still re-stamps:
-- billable_since is also the compute floor, and a box leaving the archive for a
-- live state must not have its archived span read as billable.
CREATE OR REPLACE FUNCTION sandbox_stamp_billable_since() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.state NOT IN ('running', 'stopping', 'stopped')
     AND NOT (OLD.state = 'archived' AND NEW.deleted_at IS NOT NULL) THEN
    NEW.billable_since := now();
  END IF;
  RETURN NEW;
END;
$$;
