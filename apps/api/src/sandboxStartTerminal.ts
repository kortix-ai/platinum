// Speculate only a no-mount resident publication. Any changed opening input,
// contended lock or policy/capacity miss discards the speculation. The ordinary
// route still owns all refusals and relocation; nothing is admitted before its
// auth and credit gates or before its independent durable claim COMMIT.
import { and, eq, getTableColumns, isNull, sql, type SQL } from 'drizzle-orm';
import { sandboxes } from './db/schema';
import { startAdmissionEnabled } from './startAdmission';
import { startRelocateOnCapacity } from './startCapacityRelocation';
import { hasCompleteImmutableResumeRefs, snapRefsFreshForCurrentStop } from './migration';
import { cpuFeaturesGate, cpuFeaturesOf } from './cpuFeatures';
import { effectiveOrgPool, regionSupply } from './orgPool';
import { prepareHostCommand } from './hostCommandPolicy';
import { startEnvPayloadOfRow } from './hostCommandEnv';
import { isGuestIpConflict } from './buildRetry';

export async function prepareResidentTerminal(s: typeof sandboxes.$inferSelect & { envByRef: boolean }): Promise<((token: string) => Promise<SQL>) | undefined> {
  if (s.state !== 'stopped' || !s.hostId || s.worker || s.gpus || s.relocationOriginHostId
      || startAdmissionEnabled() || !startRelocateOnCapacity() || isGuestIpConflict(s.errorMessage)
      || !snapRefsFreshForCurrentStop(s) || !hasCompleteImmutableResumeRefs(s)) return;
  const pool = effectiveOrgPool(s.orgId, await regionSupply());
  const prepared = prepareHostCommand({ hostId: s.hostId, sandboxId: s.id, op: 'sandbox.start',
    payload: { sandboxId: s.id, runtime: s.runtime, orgId: s.orgId, ...startEnvPayloadOfRow(s),
      ...(s.internalIp ? { ip: s.internalIp } : {}), snapRefs: {
        rootfsManifestKey: s.snapRefsRootfsKey!, rootfsSizeBytes: s.snapRefsRootfsSize!,
        memManifestKey: s.snapRefsMemKey!, memSizeBytes: s.snapRefsMemSize!,
        sidecarS3Key: s.snapRefsSidecarKey!, sidecarSizeBytes: s.snapRefsSidecarSize!,
        s3Bucket: s.snapRefsBucket!, descriptorKey: s.snapRefsDescriptorKey!,
        descriptorETag: s.snapRefsDescriptorEtag!, generation: s.snapRefsGeneration!, captureToken: s.snapCaptureToken ?? '',
      } },
  }, { readOnlyStart: true, residentReady: { metadata: s.metadata, envVersion: s.envVersion,
    hostId: s.hostId, cpu: s.cpu, ramMb: s.ramMb, diskGb: s.diskGb, vsockCid: s.vsockCid,
    hasLiveSecrets: false, hasVolMounts: false, secretPolicyV: 0, usedCpu: 0, usedRam: '0', usedDisk: 0,
    heldMounts: [], noScratch: true, secretsEpoch: s.secretsEpoch, gpus: s.gpus } });
  // Compare the complete opening, except fields intentionally changed by the
  // claim and env bytes (env_version fences those). This also fences refs,
  // stop epoch, CPU image requirements, placement, errors and archive flags.
  const cols = getTableColumns(sandboxes);
  const unchanged = and(...Object.entries(cols).filter(([key]) =>
    !['state', 'lifecycleClaimedAt', 'billableSince', 'envVars'].includes(key)).map(([key, col]) => {
      const value = s[key as keyof typeof s];
      return value == null ? isNull(col) : value instanceof Date
        ? sql`date_trunc('milliseconds', ${col}) = ${value.toISOString()}::timestamptz` : eq(col, value as any);
    }))!;
  // The final read is fresh AFTER claim COMMIT. NOWAIT prevents a newly
  // committed attach/policy edit from being judged with a pre-wait snapshot.
  const guard = (token: string) => sql`${unchanged} AND state = 'starting' AND deleted_at IS NULL
    AND current_setting('pt.committed_audit', true) = ${token}
    AND current_setting('pt.start_claim', true) = ${token} || ':' || extract(epoch from lifecycle_claimed_at)::text
    AND NOT EXISTS (SELECT 1 FROM sandbox_scratch_disks WHERE id = ${s.id} AND state <> 'deleted')
    AND NOT EXISTS (SELECT 1 FROM sandboxes n WHERE n.host_id = ${s.hostId} AND n.internal_ip = ${s.internalIp}
      AND n.id <> ${s.id} AND n.deleted_at IS NULL AND n.state IN ('running','starting','resuming','restoring','stopping','migrating'))
    AND EXISTS (SELECT 1 FROM hosts h WHERE h.id = ${s.hostId}
      AND NOT coalesce(h.metadata->'wedgedSandboxes', '[]'::jsonb) @> jsonb_build_array(${s.id}::text)
      AND ${cpuFeaturesGate(cpuFeaturesOf({ cpuFeatures: s.stopCpuFeatures }), sql`h.metadata`)})
    AND (SELECT coalesce(sum(cpu),0) + ${s.cpu} <= ${pool.maxTotalCpu}
      AND coalesce(sum(ram_mb),0) + ${s.ramMb} <= ${pool.maxTotalRamMb}
      AND coalesce(sum(disk_gb),0) + ${s.diskGb} <= ${pool.maxTotalDiskGb}
      FROM sandboxes u WHERE u.org_id = ${s.orgId} AND u.id <> ${s.id} AND u.deleted_at IS NULL
      AND u.state NOT IN ('failed-start','archived','archiving','stopped','deleted'))`;
  // Build before the claim, but send only on its owned post-COMMIT checkout.
  // Wrapping the existing atomic statement adds a NOWAIT owner lock without
  // inventing a second implementation of capacity or command policy.
  return token => prepared.terminalStartSQL(sql`EXISTS (SELECT 1 FROM terminal_owner)`, {
    cpu: s.cpu, ramMb: s.ramMb, diskGb: s.diskGb, gpus: 0, minSecretPolicyV: 0,
  }, sql`terminal_owner AS MATERIALIZED (SELECT id FROM sandboxes WHERE id = ${s.id}
    AND ${guard(token)} FOR UPDATE NOWAIT)`);
}
