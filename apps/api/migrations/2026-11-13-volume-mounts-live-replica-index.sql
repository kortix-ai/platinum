-- volume_mounts: a node replica's live attachments.
--
-- Every read of a replica's attachments filters replica_id and live rows:
-- placement (mounts.ts affinitySnapshot, volumeAffinityHosts; nodeReplicas.ts
-- replicaAttachments), release on every detach (releaseReplica), the idle
-- replica reaper (reapIdleReplicas), moves and the rebalance pass
-- (nodeShareMove.ts), and the open-failed / replica-lost writers. With no
-- index on replica_id each of them walked every live mount of the volume
-- through volume_mounts_live_volume_idx and filtered: one volume with 10,000
-- live node attachments over 100 replicas, about 350 buffers per replica
-- read, 23,838 for the affinity read in each create that mounts it.
--
-- Partial on live rows with a replica: private mounts (replica_id NULL) and
-- ended rows are never asked for, so they stay out of the index.
--
-- `volume_mounts` is an existing table (src/db/lint-migrations.ts):
-- CONCURRENTLY, so it lives here, applied by psql outside any transaction,
-- after dropping an INVALID copy an interrupted build would leave.
-- IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('volume_mounts_live_replica_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS volume_mounts_live_replica_idx
    ON volume_mounts (replica_id)
 WHERE unmounted_at IS NULL AND replica_id IS NOT NULL;
