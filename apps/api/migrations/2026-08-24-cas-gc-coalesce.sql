-- Coalesce the host-wide, idempotent CAS sweep without coalescing any other op.
--
-- Existing incidents may have left more than one live row per host. Keep an
-- already-running row when there is one, otherwise the oldest pending row.
-- Finalize redundant rows instead of deleting them: host_commands is also the
-- command history, and a late completion from a host must remain an idempotent
-- duplicate rather than referring to a missing row.
WITH ranked AS (
  SELECT id,
         row_number() OVER (
           PARTITION BY host_id
           ORDER BY CASE WHEN status = 'in_progress' THEN 0 ELSE 1 END,
                    created_at ASC, id ASC
         ) AS n
    FROM host_commands
   WHERE op = 'cas.gc'
     AND status IN ('pending', 'in_progress')
)
UPDATE host_commands c
   SET status = 'done',
       finished_at = COALESCE(c.finished_at, NOW()),
       error_message = COALESCE(c.error_message, 'coalesced duplicate cas.gc command during migration')
  FROM ranked r
 WHERE c.id = r.id
   AND r.n > 1;

-- host_commands is hot. This migration is run by the hand-applied migration
-- lane, outside a transaction, so CONCURRENTLY avoids blocking dispatch.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS host_commands_cas_gc_live_host_uq
  ON host_commands (host_id)
  WHERE op = 'cas.gc' AND status IN ('pending', 'in_progress');
