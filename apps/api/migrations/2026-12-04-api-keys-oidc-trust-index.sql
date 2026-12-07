-- The keys an OIDC trust minted (oidc/service.ts: revoked together when the
-- trust is deleted). Partial, so it holds only OIDC keys. drizzle
-- 0245_oidc_trusts added the column and records this index in its snapshot.
--
-- api_keys exists (src/db/lint-migrations.ts): CONCURRENTLY, so this lives
-- here, applied by psql outside any transaction after db:migrate, after
-- dropping an INVALID copy an interrupted build would leave. IDEMPOTENT +
-- expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('api_keys_oidc_trust_id_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS api_keys_oidc_trust_id_idx
    ON api_keys (oidc_trust_id)
 WHERE oidc_trust_id IS NOT NULL;
