-- The expiry sweep's scan (src/sandboxTtl.ts reapExpiredSandboxes): live
-- sandboxes with a hard lifetime, by when it ends. Partial, so it holds only the
-- rows that set ttl_seconds. drizzle 0221_sandbox_expires_at added the column and
-- records this index in its snapshot.
--
-- sandboxes exists (src/db/lint-migrations.ts): CONCURRENTLY, so this lives
-- here, applied by psql outside any transaction after db:migrate, after
-- dropping an INVALID copy an interrupted build would leave. IDEMPOTENT +
-- expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('sandboxes_expires_at_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS sandboxes_expires_at_idx
    ON sandboxes (expires_at)
 WHERE expires_at IS NOT NULL AND deleted_at IS NULL;
