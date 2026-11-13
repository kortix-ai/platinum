// A resident claim and its authoritative read are separate ordered statements.
// A data-modifying CTE would read placement facts from the snapshot BEFORE a
// blocked claim completed; READ COMMITTED takes a fresh snapshot for this read.
import { eq, getTableColumns, sql, type SQL } from 'drizzle-orm';
import { db } from './db/client';
import { sandboxes, hosts, volumeMounts, volumes, sandboxSecretBindings } from './db/schema';
import { pipelinedTransaction } from './db/pipeline';
import { SECRETS_WIRE_VERSION } from './orgSecrets/lease';
import { MAX_MOUNTS_PER_SANDBOX } from './vol/mounts';

const { envVars: _env, ...columns } = getTableColumns(sandboxes);
export function residentStartFacts(tx: typeof db, id: string) {
  return tx.select({
    taken: columns,
    minSecretPolicyV: sql<number>`CASE WHEN EXISTS (SELECT 1 FROM ${sandboxSecretBindings} b WHERE b.sandbox_id = ${sql.raw('"sandboxes"."id"')} AND b.revoked_at IS NULL) THEN ${SECRETS_WIRE_VERSION} ELSE 0 END`.mapWith(Number),
    placementRows: sql<Array<{ fp: string | null; format: number | null }>>`(SELECT coalesce(json_agg(p), '[]'::json) FROM
      (SELECT v.storage_config_fingerprint AS fp, v.vol_format AS format FROM ${volumeMounts} m
       JOIN ${volumes} v ON v.id = m.volume_id WHERE m.sandbox_id = ${sql.raw('"sandboxes"."id"')} AND m.unmounted_at IS NULL LIMIT ${MAX_MOUNTS_PER_SANDBOX}) p)`,
    rootSandbox: sql<boolean>`EXISTS (SELECT 1 FROM ${volumeMounts} m WHERE m.sandbox_id = ${sql.raw('"sandboxes"."id"')} AND m.mount_path = '/' AND m.unmounted_at IS NULL)`,
    sourceHost: sql<{ id: string; state: string; lastHeartbeat: string | null; secretPolicyV: number | null; volV: number | null; volConfigFingerprint: string | null; family: string | null; metadata: Record<string, unknown> } | null>`(
      SELECT json_build_object('id', h.id, 'state', h.state, 'lastHeartbeat', h.last_heartbeat,
        'secretPolicyV', h.secret_policy_v, 'volV', h.vol_v, 'volConfigFingerprint', h.vol_config_fingerprint, 'family', h.family,
        'metadata', jsonb_strip_nulls(jsonb_build_object('wedgedSandboxes', h.metadata->'wedgedSandboxes',
          'volChunkV', h.metadata->'volChunkV', 'cordoned', h.metadata->'cordoned',
          'cpuFeatures', h.metadata->'cpuFeatures', 'kernelRelease', h.metadata->'kernelRelease')))
      FROM ${hosts} h WHERE h.id = ${sql.raw('"sandboxes"."host_id"')})`,
    neighbour: sql<boolean>`EXISTS (SELECT 1 FROM ${sandboxes} n WHERE n.host_id = ${sql.raw('"sandboxes"."host_id"')}
      AND n.internal_ip = ${sql.raw('"sandboxes"."internal_ip"')} AND n.id <> ${sql.raw('"sandboxes"."id"')} AND n.deleted_at IS NULL
      AND n.state IN ('running', 'starting', 'resuming', 'restoring', 'stopping', 'migrating'))`,
  }).from(sandboxes).where(eq(sandboxes.id, id)).limit(1);
}
export type ResidentStartFacts = Awaited<ReturnType<typeof residentStartFacts>>[number];

// No application work runs between claim and read. Errors in either statement
// roll back both; the caller registers its claim guard immediately on return.
// Pool reads and booking stay AFTER this batch's COMMIT.
export async function claimResidentStart(id: string, claim: SQL, afterCommitFacts = false, publication?: (token: string) => SQL | Promise<SQL>): Promise<{ claimed: any[]; facts: ResidentStartFacts | undefined; ready?: ResidentReady; publication?: PromiseSettledResult<any[]> }> {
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
    return { ...result, ready: reply?.status === 'fulfilled' ? reply.value[0] as ResidentReady | undefined : undefined,
      publication: publication ? replies[afterCommitFacts ? 1 : 0] : undefined };
  });
}

export type ResidentReady = {
  metadata: unknown; envVersion: number; hostId: string; cpu: number; ramMb: number; diskGb: number;
  vsockCid: number | null; hasLiveSecrets: boolean; hasVolMounts: boolean; secretPolicyV: number | null;
  usedCpu: number; usedRam: string; usedDisk: number;
  heldMounts: unknown; noScratch: boolean; secretsEpoch: number; gpus: number;
};
// A guarded, read-only tail. A failed COMMIT cannot authorize it; tail read
// failure only loses the optimization, never the acknowledged claim.
function residentReadySQL(id: string, token: string): SQL {
  return sql`SELECT s.metadata, s.env_version AS "envVersion", s.host_id AS "hostId",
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
    (SELECT coalesce(sum(ram_mb), 0)::bigint FROM sandboxes WHERE org_id = s.org_id AND id <> s.id
      AND deleted_at IS NULL AND state NOT IN ('failed-start', 'archived', 'archiving', 'stopped', 'deleted')) AS "usedRam",
    (SELECT coalesce(sum(disk_gb), 0)::int FROM sandboxes WHERE org_id = s.org_id AND id <> s.id
      AND deleted_at IS NULL AND state NOT IN ('failed-start', 'archived', 'archiving', 'stopped', 'deleted')) AS "usedDisk"
    FROM sandboxes s LEFT JOIN hosts h ON h.id = s.host_id WHERE s.id = ${id}
      AND current_setting('pt.committed_audit', true) = ${token}`;
}
