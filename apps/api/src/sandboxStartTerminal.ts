// Speculate a no-mount or all-held optional resident publication. Any changed opening input,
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
import { guestRamMb } from './scheduler';
import { startEnvPayloadOfRow } from './hostCommandEnv';
import { isGuestIpConflict } from './buildRetry';
import type { HeldStartOpening } from './sandboxStartOpening';
import { residentHeldStartContext, mountPlacementForRows } from './vol/mounts';
import type { ResidentReady } from './sandboxStartClaim';

export async function prepareResidentTerminal(s: typeof sandboxes.$inferSelect & { envByRef: boolean; heldStartOpening?: HeldStartOpening }): Promise<((token: string) => Promise<SQL>) | undefined> {
  if (s.state !== 'stopped' || !s.hostId || s.worker || s.gpus || s.relocationOriginHostId
      || startAdmissionEnabled() || !startRelocateOnCapacity() || isGuestIpConflict(s.errorMessage)
      || !snapRefsFreshForCurrentStop(s) || !hasCompleteImmutableResumeRefs(s)) return;
  const pool = effectiveOrgPool(s.orgId, await regionSupply());
  const opening = s.heldStartOpening;
  const ready: ResidentReady = { metadata: s.metadata, envVersion: s.envVersion,
    hostId: s.hostId, cpu: s.cpu, ramMb: s.ramMb, diskGb: s.diskGb, vsockCid: s.vsockCid,
    hasLiveSecrets: false, hasVolMounts: !!opening?.mounts.length, secretPolicyV: 0,
    usedCpu: 0, usedRam: '0', usedDisk: 0, heldMounts: opening?.mounts ?? [], noScratch: true,
    secretsEpoch: s.secretsEpoch, gpus: s.gpus };
  const held = opening?.mounts.length ? residentHeldStartContext(s.id, ready) : undefined;
  // A mount-bearing opening may only use the existing all-held optional
  // policy. Devices, required/root mounts and incomplete layouts fall back.
  if (opening?.mounts.length && (!held || opening.mounts.some(m => !opening.placement.some(p => p.id === m.volume_id)))) return;
  const volNeeds = held ? mountPlacementForRows(opening!.placement) : undefined;
  const prepared = prepareHostCommand({ hostId: s.hostId, sandboxId: s.id, op: 'sandbox.start',
    payload: { sandboxId: s.id, runtime: s.runtime, orgId: s.orgId, ...startEnvPayloadOfRow(s),
      ...(s.internalIp ? { ip: s.internalIp } : {}), snapRefs: {
        rootfsManifestKey: s.snapRefsRootfsKey!, rootfsSizeBytes: s.snapRefsRootfsSize!,
        memManifestKey: s.snapRefsMemKey!, memSizeBytes: s.snapRefsMemSize!,
        sidecarS3Key: s.snapRefsSidecarKey!, sidecarSizeBytes: s.snapRefsSidecarSize!,
        s3Bucket: s.snapRefsBucket!, descriptorKey: s.snapRefsDescriptorKey!,
        descriptorETag: s.snapRefsDescriptorEtag!, generation: s.snapRefsGeneration!, captureToken: s.snapCaptureToken ?? '',
      } },
  }, { readOnlyStart: true, ...(held ? { heldReady: ready } : { residentReady: ready }) });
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
    ${held ? sql`AND (SELECT coalesce(jsonb_agg(jsonb_build_object('id', v.id, 'fp', v.storage_config_fingerprint, 'format', v.vol_format,
        'sfs', v.fs_type = 'sharedfs' AND EXISTS (SELECT 1 FROM volume_mounts r WHERE r.volume_id = v.id
          AND r.sandbox_id = ${s.id} AND r.unmounted_at IS NULL AND r.required)) ORDER BY v.id), '[]'::jsonb)
      FROM volumes v WHERE v.id IN (SELECT m.volume_id FROM volume_mounts m WHERE m.sandbox_id = ${s.id} AND m.unmounted_at IS NULL))
      = ${JSON.stringify(opening!.placement)}::jsonb` : sql``}
    AND NOT EXISTS (SELECT 1 FROM sandboxes n WHERE n.host_id = ${s.hostId} AND n.internal_ip = ${s.internalIp}
      AND n.id <> ${s.id} AND n.deleted_at IS NULL AND n.state IN ('running','starting','resuming','restoring','stopping','migrating'))
    AND EXISTS (SELECT 1 FROM hosts h WHERE h.id = ${s.hostId}
      AND NOT coalesce(h.metadata->'wedgedSandboxes', '[]'::jsonb) @> jsonb_build_array(${s.id}::text)
      AND ${cpuFeaturesGate(cpuFeaturesOf({ cpuFeatures: s.stopCpuFeatures }), sql`h.metadata`)})
    AND (SELECT coalesce(sum(cpu),0) + ${s.cpu} <= ${pool.maxTotalCpu}
      -- The guests' RAM, this one's too (scheduler.ts GUEST_RAM_SQL, guestRamMb).
      AND coalesce(sum(GREATEST(ram_mb, coalesce(burst_ram_mb, 0))),0) + ${guestRamMb(s)} <= ${pool.maxTotalRamMb}
      AND coalesce(sum(disk_gb),0) + ${s.diskGb} <= ${pool.maxTotalDiskGb}
      FROM sandboxes u WHERE u.org_id = ${s.orgId} AND u.id <> ${s.id} AND u.deleted_at IS NULL
      AND u.state NOT IN ('failed-start','archived','archiving','stopped','deleted'))`;
  // Build before the claim, but send only on its owned post-COMMIT checkout.
  // Wrapping the existing atomic statement adds a NOWAIT owner lock without
  // inventing a second implementation of capacity or command policy.
  return token => prepared.terminalStartSQL(sql`EXISTS (SELECT 1 FROM terminal_owner)`, {
    cpu: s.cpu, ramMb: guestRamMb(s), diskGb: s.diskGb, gpus: 0, minSecretPolicyV: 0, ...volNeeds,
  }, sql`terminal_owner AS MATERIALIZED (SELECT id FROM sandboxes WHERE id = ${s.id}
    AND ${guard(token)} FOR UPDATE NOWAIT)`);
}
