-- Coalesce the host-wide, idempotent CAS sweep without coalescing any other op.
--
-- Existing incidents may have left more than one live row per host. Keep the
-- oldest live row (its command id and retry history remain authoritative) and
-- remove only redundant pending/in_progress cas.gc queue rows. host_commands is
-- a queue, not the audit log; terminal rows are intentionally retained.
WITH ranked AS (
  SELECT id,
         row_number() OVER (
           PARTITION BY host_id
           ORDER BY created_at ASC, id ASC
         ) AS n
    FROM host_commands
   WHERE op = 'cas.gc'
     AND status IN ('pending', 'in_progress')
)
DELETE FROM host_commands c
 USING ranked r
 WHERE c.id = r.id
   AND r.n > 1;

-- host_commands is hot. This migration is run by the hand-applied migration
-- lane, outside a transaction, so CONCURRENTLY avoids blocking dispatch.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS host_commands_cas_gc_live_host_uq
  ON host_commands (host_id)
  WHERE op = 'cas.gc' AND status IN ('pending', 'in_progress');
