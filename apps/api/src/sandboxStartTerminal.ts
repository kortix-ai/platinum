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
import { HOT_PAUSE_HOLD_MAX_S, hotPauseHeld } from './hotPause';
import { LIFETIME_KEY } from './browsers/lifetimeKey';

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

/**
 * The same publication for a hot-paused box's resume (hotPause.ts; flags.hot_resume_fast), which books NOTHING:
 * its pause still holds its room on its host (a hold the recomputes count, given back at the end report or taken
 * over by this start), so a booking here would count the box twice, exactly why /resume's own handler books
 * nothing for it either. What the booking's eligibility would have judged, the guard judges instead: the box on
 * its own host, that host ready and heard from within 30 s and reachable, no live neighbour on its address, no
 * volume, secret binding or scratch disk, not wedged, the CPU features its last image needs, the org pool. Any
 * miss publishes nothing, and the caller gives its claim back and hands the resume to /resume's own handler.
 *
 * The claim itself (not this) takes the box only while it is still hot-paused (hotResumeClaimSql): an end report
 * that landed before it gave the room back, so this start must not go out unbooked. One landing after the claim
 * finds the row starting and gives nothing back (endHotPause): the start takes the booking over, as on /resume's
 * own handler, so the mark is the one column this publication does not hold unchanged.
 */
export async function prepareHotResidentTerminal(s: typeof sandboxes.$inferSelect & { envByRef: boolean; heldStartOpening?: HeldStartOpening }): Promise<((token: string) => Promise<SQL>) | undefined> {
  if (!hotPauseHeld(s) || !s.hostId || s.worker || s.gpus || s.relocationOriginHostId || s.heldStartOpening?.mounts.length
      || startAdmissionEnabled() || isGuestIpConflict(s.errorMessage)) return;
  // A browser's claim restarts its lifetime clock in metadata (browsers/lifetimeKey.ts clockRestartSql), which
  // this publication holds unchanged: it could never go out, so a browser goes /resume's own way before any claim.
  if (s.metadata && typeof (s.metadata as Record<string, unknown>)[LIFETIME_KEY] === 'object') return;
  const pool = effectiveOrgPool(s.orgId, await regionSupply());
  const ready: ResidentReady = { metadata: s.metadata, envVersion: s.envVersion,
    hostId: s.hostId, cpu: s.cpu, ramMb: s.ramMb, diskGb: s.diskGb, vsockCid: s.vsockCid,
    hasLiveSecrets: false, hasVolMounts: false, secretPolicyV: 0,
    usedCpu: 0, usedRam: '0', usedDisk: 0, heldMounts: [], noScratch: true,
    secretsEpoch: s.secretsEpoch, gpus: s.gpus };
  // The refs as /start sends them: only those of the current stop (a hot pause uploads none, so normally none).
  const refs = hasCompleteImmutableResumeRefs(s) && snapRefsFreshForCurrentStop(s) ? {
    rootfsManifestKey: s.snapRefsRootfsKey!, rootfsSizeBytes: s.snapRefsRootfsSize ?? 0,
    memManifestKey: s.snapRefsMemKey!, memSizeBytes: s.snapRefsMemSize ?? 0,
    sidecarS3Key: s.snapRefsSidecarKey ?? '', sidecarSizeBytes: s.snapRefsSidecarSize ?? 0,
    s3Bucket: s.snapRefsBucket ?? '', descriptorKey: s.snapRefsDescriptorKey ?? '',
    descriptorETag: s.snapRefsDescriptorEtag ?? '', generation: s.snapRefsGeneration ?? '', captureToken: s.snapCaptureToken ?? '',
  } : null;
  // No `ip`, as /resume's own handler sends none for this box: the address is the paused VM's own.
  const prepared = prepareHostCommand({ hostId: s.hostId, sandboxId: s.id, op: 'sandbox.start',
    payload: { sandboxId: s.id, runtime: s.runtime, orgId: s.orgId, ...startEnvPayloadOfRow(s),
      ...(refs ? { snapRefs: refs } : {}) },
  }, { readOnlyStart: true, residentReady: ready });
  const cols = getTableColumns(sandboxes);
  const unchanged = and(...Object.entries(cols).filter(([key]) =>
    !['state', 'lifecycleClaimedAt', 'billableSince', 'envVars', 'hotPausedUntil'].includes(key)).map(([key, col]) => {
      const value = s[key as keyof typeof s];
      return value == null ? isNull(col) : value instanceof Date
        ? sql`date_trunc('milliseconds', ${col}) = ${value.toISOString()}::timestamptz` : eq(col, value as any);
    }))!;
  const guard = (token: string) => sql`${unchanged} AND state = 'starting' AND deleted_at IS NULL
    AND current_setting('pt.committed_audit', true) = ${token}
    AND current_setting('pt.start_claim', true) = ${token} || ':' || extract(epoch from lifecycle_claimed_at)::text
    AND NOT EXISTS (SELECT 1 FROM sandbox_scratch_disks WHERE id = ${s.id} AND state <> 'deleted')
    AND NOT EXISTS (SELECT 1 FROM volume_mounts WHERE sandbox_id = ${s.id} AND unmounted_at IS NULL)
    AND NOT EXISTS (SELECT 1 FROM sandbox_secret_bindings WHERE sandbox_id = ${s.id} AND revoked_at IS NULL)
    AND NOT EXISTS (SELECT 1 FROM sandboxes n WHERE n.host_id = ${s.hostId} AND n.internal_ip = ${s.internalIp}
      AND n.id <> ${s.id} AND n.deleted_at IS NULL AND n.state IN ('running','starting','resuming','restoring','stopping','migrating'))
    AND EXISTS (SELECT 1 FROM hosts h WHERE h.id = ${s.hostId} AND h.state = 'ready'
      AND h.last_heartbeat > NOW() - interval '30 seconds' AND h.proxy_reachable IS DISTINCT FROM false
      AND NOT coalesce(h.metadata->'wedgedSandboxes', '[]'::jsonb) @> jsonb_build_array(${s.id}::text)
      AND ${cpuFeaturesGate(cpuFeaturesOf({ cpuFeatures: s.stopCpuFeatures }), sql`h.metadata`)})
    AND (SELECT coalesce(sum(cpu),0) + ${s.cpu} <= ${pool.maxTotalCpu}
      AND coalesce(sum(GREATEST(ram_mb, coalesce(burst_ram_mb, 0))),0) + ${guestRamMb(s)} <= ${pool.maxTotalRamMb}
      AND coalesce(sum(disk_gb),0) + ${s.diskGb} <= ${pool.maxTotalDiskGb}
      FROM sandboxes u WHERE u.org_id = ${s.orgId} AND u.id <> ${s.id} AND u.deleted_at IS NULL
      AND u.state NOT IN ('failed-start','archived','archiving','stopped','deleted'))`;
  return token => prepared.terminalStartSQL(sql`EXISTS (SELECT 1 FROM terminal_owner)`, null,
    sql`terminal_owner AS MATERIALIZED (SELECT id FROM sandboxes WHERE id = ${s.id}
      AND ${guard(token)} FOR UPDATE NOWAIT)`);
}

/** The claim's own condition for a hot-paused box's fast resume: still hot-paused, as hotPauseHeld reads a row. */
export function hotResumeClaimSql(): SQL {
  return sql`hot_paused_until IS NOT NULL AND hot_paused_until + make_interval(secs => ${HOT_PAUSE_HOLD_MAX_S}) > NOW()`;
}
