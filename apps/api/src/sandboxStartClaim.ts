// A resident claim and its authoritative read are separate ordered statements.
// A data-modifying CTE would read placement facts from the snapshot BEFORE a
// blocked claim completed; READ COMMITTED takes a fresh snapshot for this read.
import { eq, getTableColumns, sql, type SQL } from 'drizzle-orm';
import { db } from './db/client';
import { sandboxes, hosts, volumeMounts, volumes, sandboxSecretBindings } from './db/schema';
import { pipelinedTransaction } from './db/pipeline';
import { SECRETS_WIRE_VERSION } from './orgSecrets/lease';
import { LANDING_ERROR, MAX_MOUNTS_PER_SANDBOX } from './vol/mounts';

const { envVars: _env, ...columns } = getTableColumns(sandboxes);
export function residentStartFacts(tx: typeof db, id: string) {
  return tx.select({
    taken: columns,
    minSecretPolicyV: sql<number>`CASE WHEN EXISTS (SELECT 1 FROM ${sandboxSecretBindings} b WHERE b.sandbox_id = ${sql.raw('"sandboxes"."id"')} AND b.revoked_at IS NULL) THEN ${SECRETS_WIRE_VERSION} ELSE 0 END`.mapWith(Number),
    placementRows: sql<Array<{ fp: string | null; format: number | null }>>`(SELECT coalesce(json_agg(p), '[]'::json) FROM
      (SELECT v.storage_config_fingerprint AS fp, v.vol_format AS format FROM ${volumeMounts} m
       JOIN ${volumes} v ON v.id = m.volume_id WHERE m.sandbox_id = ${sql.raw('"sandboxes"."id"')} AND m.unmounted_at IS NULL LIMIT ${MAX_MOUNTS_PER_SANDBOX}) p)`,
    rootSandbox: sql<boolean>`EXISTS (SELECT 1 FROM ${volumeMounts} m WHERE m.sandbox_id = ${sql.raw('"sandboxes"."id"')} AND m.mount_path = '/' AND m.unmounted_at IS NULL)`,
    // Match sandboxLandingMounts on the post-claim snapshot. The route still
    // waits for these final stop commits before making its placement decision.
    landingMounts: sql<string[]>`(SELECT coalesce(json_agg(m.id), '[]'::json) FROM ${volumeMounts} m
      WHERE m.sandbox_id = ${sql.raw('"sandboxes"."id"')} AND m.state = 'unflushed'
        AND m.error = ${LANDING_ERROR} AND m.unmounted_at IS NULL)`,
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
export function claimResidentStart(id: string, claim: SQL): Promise<{ claimed: any[]; facts: ResidentStartFacts | undefined }> {
  return pipelinedTransaction(db, async tx => {
    const [claimed, rows] = await tx.send([claim, residentStartFacts(tx as unknown as typeof db, id)], { commit: true });
    return { claimed, facts: rows[0] };
  });
}
