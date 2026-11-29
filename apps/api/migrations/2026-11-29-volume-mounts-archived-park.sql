-- Park the mount rows of archived sandboxes still marked as held by a device
-- (vol/mounts.ts parkArchivedMountsSql: the same statement, which the control
-- plane's reaper also runs hourly for rows this misses).
--
-- An archived sandbox's mount rows stay open (unmounted_at NULL) on purpose:
-- its next start re-points every open row at head, so a closed row would boot
-- the box without its volume. 'parked' is the state they must be in. Rows
-- left 'lost' (a lost host took parked rows to lost before markHostMountsLost
-- left them alone) or 'mounted' (a park that never ran, a late mounted report)
-- read as live devices.
--
-- Data only, expand-only: 'parked' is a state every running control plane
-- already writes and reads. Outside a transaction (hand lane, psql
-- autocommit): one statement, row locks only, and SKIP LOCKED so it never
-- waits on a row a host report is writing (the reaper takes that one later).
-- Capped at 20000 rows; the reaper parks any remainder in batches. Idempotent:
-- a rerun finds nothing to park.
WITH stray AS MATERIALIZED (
  SELECT m.id FROM volume_mounts m JOIN sandboxes s ON s.id = m.sandbox_id
   WHERE m.unmounted_at IS NULL AND s.state = 'archived' AND s.deleted_at IS NULL
     AND COALESCE(s.archived_at, s.stopped_at, 'epoch'::timestamptz) < now() - interval '10 minutes'
     AND m.updated_at < now() - interval '10 minutes'
     AND (m.state = 'lost'
       OR ((m.state IN ('mounted', 'pulling', 'unmounting') OR (m.state = 'pending' AND m.retry_at IS NULL))
           AND m.mount_path <> '/' AND NOT m.exclusive AND m.dirty_bytes = 0))
   ORDER BY m.id LIMIT 20000
   FOR NO KEY UPDATE OF m SKIP LOCKED)
UPDATE volume_mounts m SET state = 'parked', updated_at = now()
  FROM stray WHERE m.id = stray.id AND m.unmounted_at IS NULL;
