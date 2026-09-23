// THE capacity gate for a Volume, whichever engine is behind it.
//
// One resolver, one assertion, every caller. HTTP, the SDKs and the CLI all
// reach the same function, so "how big may a Volume be" has exactly one answer
// and no client-side check can be the thing that enforces it.
//
// UNITS. GiB means 2^30 bytes, everywhere, without exception. The wire field is
// `size_gb` and has always carried GiB (juicefsVolumeQuota.JUICEFS_GIB and
// sharedVolumeQuota.GIB are both 1024**3); the name is frozen for
// compatibility. Every field introduced here spells its own unit: `*_gib` is
// 2^30 bytes, `*_bytes` is bytes. There is no decimal gigabyte in this product.
//
// WHAT IS ENFORCED, AND WHEN. Create, and resize UPWARDS. Nothing else. A
// maximum lowered below an existing volume's declared capacity must not shrink
// it, break its mounts, or make it unreadable — the volume keeps working, stays
// attachable and detachable, and may still be resized DOWN to any legal value.
// That asymmetry is the whole design: this is an admission control, not a quota
// the platform retroactively imposes on data a tenant already wrote.
//
// WHERE IT RUNS. Twice, on purpose:
//
//   * at the top of the create and resize routes, before any driver branch, so
//     every engine is covered by one call and the caller gets a structured,
//     actionable error rather than an engine-specific refusal; and
//   * inside each product's admission transaction, under the per-org advisory
//     lock that transaction already holds, so the decision is serialized with
//     the row it admits. An internal caller that bypasses the route, or a
//     configuration change that lands between the route check and the insert,
//     still meets the fence.
//
// Neither call takes a NEW lock. Reusing the org lock each admission path
// already holds keeps the existing lock order intact — a second lock namespace
// here would be a deadlock waiting for two products to be created at once.

import { effectiveVolumeCapacityLimits, type VolumeCapacityLimits } from './config';

/** 2^30 bytes. The only gibibyte in this file, so nothing can drift from it. */
export const VOLUME_CAPACITY_GIB_BYTES = 1024 ** 3;

/** GiB → bytes, for every field that publishes a byte count. */
export function volumeCapacityBytes(gib: number): number {
  return gib * VOLUME_CAPACITY_GIB_BYTES;
}

/**
 * A refusal a caller can act on: what they asked for, what the ceiling is, and
 * the unit both are expressed in. 413 rather than 400 because the request is
 * well formed — the payload it describes is simply larger than policy allows,
 * which is what every other capacity refusal in this codebase returns.
 */
export class VolumeCapacityLimitError extends Error {
  constructor(
    readonly code: 'volume_capacity_above_max',
    message: string,
    readonly requestedGib: number,
    readonly maxGib: number,
    readonly status: 413 = 413,
  ) {
    super(message);
    this.name = 'VolumeCapacityLimitError';
  }
}

export type VolumeCapacityErrorBody = {
  error: string;
  code: 'volume_capacity_above_max';
  requested_gib: number;
  max_gib: number;
  unit: 'GiB';
};

/** Map the error to its HTTP shape. Returns null for anything else. */
export function volumeCapacityLimitResponse(
  error: unknown,
): { status: number; body: VolumeCapacityErrorBody } | null {
  if (!(error instanceof VolumeCapacityLimitError)) return null;
  return {
    status: error.status,
    body: {
      error: error.message,
      code: error.code,
      requested_gib: error.requestedGib,
      max_gib: error.maxGib,
      unit: 'GiB',
    },
  };
}

/**
 * The one admission decision.
 *
 * `currentGib` is what makes the rule non-retroactive. Pass it on a resize and
 * a request that does not GROW the volume is admitted whatever the maximum now
 * says — an existing 50 GiB volume under a 5 GiB maximum can still be resized
 * to 20, or to 50 again, and only a request above 50 meets the ceiling. Omit it
 * on create, where every byte is new.
 */
export function assertVolumeCapacityWithinMax(
  orgId: string,
  requestedGib: number,
  options: { currentGib?: number } = {},
): VolumeCapacityLimits {
  const limits = effectiveVolumeCapacityLimits(orgId);
  const current = options.currentGib;
  // Not growing: the declared capacity already exists and this policy never
  // reaches backwards to take it away.
  if (typeof current === 'number' && Number.isFinite(current) && requestedGib <= current) return limits;
  if (requestedGib > limits.maxGib) {
    throw new VolumeCapacityLimitError(
      'volume_capacity_above_max',
      `volume capacity of ${requestedGib} GiB exceeds the ${limits.maxGib} GiB maximum for this organization`,
      requestedGib,
      limits.maxGib,
    );
  }
  return limits;
}

export { effectiveVolumeCapacityLimits };
export type { VolumeCapacityLimits };

/**
 * Effective policy plus what the organization is actually holding, for the
 * operator surface. Computed with the SAME resolver admission calls, so the
 * panel can never show a number the API would not honour.
 *
 * `overLimitCount` is the one that matters after a maximum is lowered: it says
 * how many existing volumes are now larger than new ones may be. Those volumes
 * are untouched and keep working — the count exists so an operator sees the
 * consequence of the change instead of discovering it from a support ticket.
 */
export async function volumeCapacityUsage(orgId: string): Promise<{
  limits: VolumeCapacityLimits;
  volumeCount: number;
  totalDeclaredGib: number;
  largestGib: number;
  overLimitCount: number;
}> {
  const { db } = await import('./db/client');
  const { sql } = await import('drizzle-orm');
  const limits = effectiveVolumeCapacityLimits(orgId);
  // Live rows only. A volume whose backing storage the host has confirmed gone
  // is not capacity anybody is holding.
  const rows = await db.execute(sql`
    SELECT count(*)::int AS volume_count,
           COALESCE(SUM(size_gb), 0)::bigint AS total_declared_gib,
           COALESCE(MAX(size_gb), 0)::int AS largest_gib,
           COALESCE(SUM(CASE WHEN size_gb > ${limits.maxGib} THEN 1 ELSE 0 END), 0)::int AS over_limit_count
      FROM volumes
     WHERE org_id = ${orgId}
       AND deleted_at IS NULL
       AND deletion_completed_at IS NULL
  `) as Array<{ volume_count: number; total_declared_gib: string | number; largest_gib: number; over_limit_count: number }>;
  const r = rows[0];
  return {
    limits,
    volumeCount: Number(r?.volume_count ?? 0),
    totalDeclaredGib: Number(r?.total_declared_gib ?? 0),
    largestGib: Number(r?.largest_gib ?? 0),
    overLimitCount: Number(r?.over_limit_count ?? 0),
  };
}
