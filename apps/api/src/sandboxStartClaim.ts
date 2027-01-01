// A resident claim and its authoritative read are separate ordered statements.
// A data-modifying CTE would read placement facts from the snapshot BEFORE a
// blocked claim completed; READ COMMITTED takes a fresh snapshot for this read.
import { eq, getTableColumns, sql, type SQL } from 'drizzle-orm';
import { db } from './db/client';
import { sandboxes, hosts, volumeMounts, volumes, sandboxSecretBindings, orgSecrets } from './db/schema';
import { pipelinedTransaction } from './db/pipeline';
import { SECRETS_PLACEHOLDER_WIRE_VERSION, SECRETS_WIRE_VERSION } from './orgSecrets/lease';
import { MAX_MOUNTS_PER_SANDBOX } from './vol/mounts';

const { envVars: _env, ...columns } = getTableColumns(sandboxes);
function residentStartFacts(tx: typeof db, id: string) {
  return tx.select({
    taken: columns,
    // The same floor requiredSecretPolicyVForSandbox computes (scheduler.ts):
    // a live placeholder-mode binding needs a v3 host, any other a v2 one.
    minSecretPolicyV: sql<number>`CASE
      WHEN EXISTS (SELECT 1 FROM ${sandboxSecretBindings} b JOIN ${orgSecrets} s ON s.id = b.secret_id
                    WHERE b.sandbox_id = ${sql.raw('"sandboxes"."id"')} AND b.revoked_at IS NULL AND s.mode = 'placeholder')
        THEN ${SECRETS_PLACEHOLDER_WIRE_VERSION}
      WHEN EXISTS (SELECT 1 FROM ${sandboxSecretBindings} b WHERE b.sandbox_id = ${sql.raw('"sandboxes"."id"')} AND b.revoked_at IS NULL)
        THEN ${SECRETS_WIRE_VERSION}
      ELSE 0 END`.mapWith(Number),
    placementRows: sql<Array<{ fp: string | null; format: number | null; sfs: boolean }>>`(SELECT coalesce(json_agg(p), '[]'::json) FROM
      (SELECT v.storage_config_fingerprint AS fp, v.vol_format AS format, (v.fs_type = 'sharedfs' AND m.required) AS sfs FROM ${volumeMounts} m
       JOIN ${volumes} v ON v.id = m.volume_id WHERE m.sandbox_id = ${sql.raw('"sandboxes"."id"')} AND m.unmounted_at IS NULL LIMIT ${MAX_MOUNTS_PER_SANDBOX}) p)`,
    rootSandbox: sql<boolean>`EXISTS (SELECT 1 FROM ${volumeMounts} m WHERE m.sandbox_id = ${sql.raw('"sandboxes"."id"')} AND m.mount_path = '/' AND m.unmounted_at IS NULL)`,
    sourceHost: sql<{ id: string; state: string; lastHeartbeat: string | null; secretPolicyV: number | null; volV: number | null; volConfigFingerprint: string | null; family: string | null; metadata: Record<string, unknown> } | null>`(
      SELECT json_build_object('id', h.id, 'state', h.state, 'lastHeartbeat', h.last_heartbeat,
        'secretPolicyV', h.secret_policy_v, 'volV', h.vol_v, 'volConfigFingerprint', h.vol_config_fingerprint, 'family', h.family,
        'metadata', jsonb_strip_nulls(jsonb_build_object('wedgedSandboxes', h.metadata->'wedgedSandboxes',
          'volChunkV', h.metadata->'volChunkV', 'sharedfsV', h.metadata->'sharedfsV', 'cordoned', h.metadata->'cordoned',
          'cpuFeatures', h.metadata->'cpuFeatures', 'kernelRelease', h.metadata->'kernelRelease')))
      FROM ${hosts} h WHERE h.id = ${sql.raw('"sandboxes"."host_id"')})`,
    neighbour: sql<boolean>`EXISTS (SELECT 1 FROM ${sandboxes} n WHERE n.host_id = ${sql.raw('"sandboxes"."host_id"')}
      AND n.internal_ip = ${sql.raw('"sandboxes"."internal_ip"')} AND n.id <> ${sql.raw('"sandboxes"."id"')} AND n.deleted_at IS NULL
      AND n.state IN ('running', 'starting', 'resuming', 'restoring', 'stopping', 'migrating'))`,
  }).from(sandboxes).where(eq(sandboxes.id, id)).limit(1);
}
type ResidentStartFacts = Awaited<ReturnType<typeof residentStartFacts>>[number];

// No application work runs between claim and read. Errors in either statement
// roll back both; the caller registers its claim guard immediately on return.
// Pool reads and booking stay AFTER this batch's COMMIT.
// retryLockMs: how long the one retry of a publication that lost a lock race (55P03) waits for that lock. A hot
// resume's (hotPause.ts) waits longer: the lock it most likely lost to is its pause's end report, a short
// transaction, and its start must then still go out in place, as /resume's own handler would send it.
export async function claimResidentStart(id: string, claim: SQL, afterCommitFacts = false, publication?: (token: string) => SQL | Promise<SQL>, retryLockMs = 100): Promise<{ claimed: any[]; facts: ResidentStartFacts | undefined; ready?: ResidentReady; publication?: PromiseSettledResult<any[]> }> {
  let tail: Promise<PromiseSettledResult<any>[]> | undefined;
  const token = crypto.randomUUID();
  const publicationSQL = publication ? await publication(token) : undefined;
  return pipelinedTransaction(db, async tx => {
    // The pool MUST be read after COMMIT: two concurrent claims must both be
    // visible before either evaluates usage. Never put this inside the claim
    // transaction, even though its other authoritative facts live there.
    if (afterCommitFacts || publication) tail = tx.setCommitTail(token, [
      ...(afterCommitFacts ? [residentReadySQL(id, token)] : []),
      ...(publicationSQL ? [publicationSQL] : []),
    ]);
    // Set ownership only from the rows THIS claim actually changed. A losing
    // claim cannot borrow a prior request's session marker, even on pool reuse.
    const ownedClaim = publication ? sql`WITH start_owned AS (${claim}) SELECT *,
      set_config('pt.start_claim', ${token} || ':' || claim_token, false) FROM start_owned` : claim;
    const [claimed, rows] = await tx.send([ownedClaim, residentStartFacts(tx as unknown as typeof db, id)], { commit: true });
    return { claimed, facts: rows[0] as ResidentStartFacts | undefined };
  }).then(async result => {
    const replies = tail ? await tail : [];
    const reply = afterCommitFacts ? replies[0] : undefined;
    let published = publication ? replies[afterCommitFacts ? 1 : 0] : undefined;
    // NOWAIT can lose to a competing claim UPDATE that ultimately changes no
    // row. Its autocommit publication rolled back, but our claim is durable.
    // Retry once with an exact-owner lock, THEN a fresh statement snapshot:
    // waiting inside the publication itself would reuse pre-lock side reads.
    // A fresh random marker cannot borrow any prior checkout's session state.
    if (publication && result.claimed.length && published?.status === 'rejected'
        && published.reason?.code === '55P03') {
      const retryToken = crypto.randomUUID();
      try {
        const retrySQL = await publication(retryToken);
        const rows = await pipelinedTransaction(db, async tx => {
          const answers = await tx.send([
            sql`SELECT set_config('lock_timeout', ${`${Math.max(1, Math.round(retryLockMs))}ms`}, true)`,
            sql`WITH owned AS MATERIALIZED (SELECT id, lifecycle_claimed_at FROM sandboxes
              WHERE id = ${id} AND state = 'starting' AND deleted_at IS NULL
                AND extract(epoch from lifecycle_claimed_at)::text = ${result.claimed[0].claim_token}
              FOR UPDATE)
              SELECT set_config('pt.committed_audit', ${retryToken}, true),
                set_config('pt.start_claim', ${retryToken} || ':' || extract(epoch from lifecycle_claimed_at)::text, true)
              FROM owned`,
            retrySQL,
          ], { commit: true });
          return answers[2];
        });
        published = { status: 'fulfilled', value: rows };
      } catch (reason) { published = { status: 'rejected', reason }; }
    }
    return { ...result, ready: reply?.status === 'fulfilled' ? reply.value[0] as ResidentReady | undefined : undefined,
      publication: published };
  });
}

export type ResidentReady = {
  metadata: unknown; envVersion: number; hostId: string; cpu: number; ramMb: number; diskGb: number;
  vsockCid: number | null; hasLiveSecrets: boolean; hasVolMounts: boolean; secretPolicyV: number | null;
  usedCpu: number; usedRam: string; usedDisk: number;
  heldMounts: unknown; noScratch: boolean; secretsEpoch: number; gpus: number;
  // The org: its own disk limits and NIC cap ride on the start (hostCommandPolicy withVmLimits).
  orgId?: string | null;
};
// A guarded, read-only tail. A failed COMMIT cannot authorize it; tail read
// failure only loses the optimization, never the acknowledged claim.
function residentReadySQL(id: string, token: string): SQL {
  return sql`SELECT s.metadata, s.env_version AS "envVersion", s.host_id AS "hostId", s.org_id AS "orgId",
    s.cpu, s.ram_mb AS "ramMb", s.disk_gb AS "diskGb", s.vsock_cid AS "vsockCid",
    s.secrets_epoch AS "secretsEpoch", coalesce(s.gpus, 0) AS gpus,
    NOT EXISTS (SELECT 1 FROM sandbox_scratch_disks d WHERE d.id = s.id AND d.state <> 'deleted') AS "noScratch",
    (SELECT coalesce(jsonb_agg(to_jsonb(m) ORDER BY m.created_at, m.mount_path, m.id), '[]'::jsonb)
       FROM volume_mounts m WHERE m.sandbox_id = s.id AND m.unmounted_at IS NULL) AS "heldMounts",
    h.secret_policy_v AS "secretPolicyV",
    EXISTS (SELECT 1 FROM sandbox_secret_bindings b WHERE b.sandbox_id = s.id AND b.revoked_at IS NULL) AS "hasLiveSecrets",
    EXISTS (SELECT 1 FROM volume_mounts m WHERE m.sandbox_id = s.id AND m.unmounted_at IS NULL) AS "hasVolMounts",
    (SELECT coalesce(sum(cpu), 0)::int FROM sandboxes WHERE org_id = s.org_id AND id <> s.id
      AND deleted_at IS NULL AND state NOT IN ('failed-start', 'archived', 'archiving', 'stopped', 'deleted')) AS "usedCpu",
    -- The guests' RAM (scheduler.ts GUEST_RAM_SQL): a burst RAM sandbox's burst_ram_mb above its ram_mb.
    (SELECT coalesce(sum(GREATEST(ram_mb, coalesce(burst_ram_mb, 0))), 0)::bigint FROM sandboxes WHERE org_id = s.org_id AND id <> s.id
      AND deleted_at IS NULL AND state NOT IN ('failed-start', 'archived', 'archiving', 'stopped', 'deleted')) AS "usedRam",
    (SELECT coalesce(sum(disk_gb), 0)::int FROM sandboxes WHERE org_id = s.org_id AND id <> s.id
      AND deleted_at IS NULL AND state NOT IN ('failed-start', 'archived', 'archiving', 'stopped', 'deleted')) AS "usedDisk"
    FROM sandboxes s LEFT JOIN hosts h ON h.id = s.host_id WHERE s.id = ${id}
      AND current_setting('pt.committed_audit', true) = ${token}`;
}
