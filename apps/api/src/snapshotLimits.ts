// How many user snapshots (POST /v1/sandboxes/:id/snapshot) a sandbox and an
// org may hold.
//
// A user snapshot is a memory + disk image kept on the host and billed by the
// hour until it is deleted (snapshotMetering.ts). The per-sandbox rate limit
// (burst 5, then 1/s) bounds how fast they are taken, never how many pile up,
// so a loop at 1/s grew host disk without end. Prod, 2026-11-15: at most 10 per
// sandbox and 10 per org, so 32 and 256 sit far above real use.
//
// Counted inside the capture transaction, after it locks the sandbox row, so
// two concurrent POSTs on one sandbox see each other: the per-sandbox figure
// includes captures already queued for the host (their row is only written when
// the host reports done, in the same transaction that marks the command done,
// so a capture is counted exactly once whichever side of that it is on).
// Deleted snapshots do not count: DELETE /:id/snapshots/:snapId removes the row.
// Neither do snapshots of a deleted sandbox: its snapshot directory goes with
// it (op sandbox.delete) and billing stops at its deleted_at.

import { sql } from 'drizzle-orm';

export const SNAPSHOTS_PER_SANDBOX_DEFAULT = 32;
export const SNAPSHOTS_PER_ORG_DEFAULT = 256;

function positiveInt(raw: string | undefined, dflt: number): number {
  if (raw === undefined || raw.trim() === '') return dflt;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : dflt;
}

/** PT_SNAPSHOTS_PER_SANDBOX_MAX; unset, empty, non-numeric or < 1 → 32. Read per call. */
export function snapshotsPerSandboxMax(env: NodeJS.ProcessEnv = process.env): number {
  return positiveInt(env.PT_SNAPSHOTS_PER_SANDBOX_MAX, SNAPSHOTS_PER_SANDBOX_DEFAULT);
}

/** PT_SNAPSHOTS_PER_ORG_MAX; unset, empty, non-numeric or < 1 → 256. Read per call. */
export function snapshotsPerOrgMax(env: NodeJS.ProcessEnv = process.env): number {
  return positiveInt(env.PT_SNAPSHOTS_PER_ORG_MAX, SNAPSHOTS_PER_ORG_DEFAULT);
}

export type SnapshotLimitBody = {
  error: string;
  code: 'snapshot_limit';
  limit: number;
  used: number;
  scope: 'sandbox' | 'org';
};

/** The 409 body when another snapshot would pass a cap, or null. The sandbox cap is judged first. */
export function snapshotLimitRefusal(
  used: { sandbox: number; org: number },
  limits: { sandbox: number; org: number } = { sandbox: snapshotsPerSandboxMax(), org: snapshotsPerOrgMax() },
): SnapshotLimitBody | null {
  if (used.sandbox >= limits.sandbox) {
    return {
      error: `this sandbox already holds ${used.sandbox} snapshots, the most it may keep (${limits.sandbox}); delete one (DELETE /v1/sandboxes/:id/snapshots/:snapshot_id) first`,
      code: 'snapshot_limit', limit: limits.sandbox, used: used.sandbox, scope: 'sandbox',
    };
  }
  if (used.org >= limits.org) {
    return {
      error: `this organization already holds ${used.org} snapshots, the most it may keep (${limits.org}); delete some first`,
      code: 'snapshot_limit', limit: limits.org, used: used.org, scope: 'org',
    };
  }
  return null;
}

/** Thrown inside the capture transaction; the route answers 409 with `body`. */
export class SnapshotLimitError extends Error {
  constructor(readonly body: SnapshotLimitBody) { super(body.error); }
}

type Executor = { execute: (q: any) => Promise<any> };

/**
 * One round trip: the sandbox's user snapshots plus its queued or running user
 * captures, and the org's user snapshots on live sandboxes. Run on the capture
 * transaction, after the sandbox row is locked.
 */
export async function countUserSnapshots(tx: Executor, sandboxId: string, orgId: string): Promise<{ sandbox: number; org: number }> {
  return userSnapshotCounts(await tx.execute(userSnapshotCountQuery(sandboxId, orgId)));
}

/** countUserSnapshots' statement, for a caller that sends it in order behind the row lock (inOrder). */
export function userSnapshotCountQuery(sandboxId: string, orgId: string) {
  return sql`
    SELECT
      (SELECT count(*) FROM snapshots WHERE sandbox_id = ${sandboxId} AND kind = 'user')
      + (SELECT count(*) FROM host_commands
          WHERE sandbox_id = ${sandboxId} AND op = 'sandbox.snapshot'
            AND status IN ('pending', 'in_progress') AND payload->>'snapshotKind' = 'user') AS sandbox_used,
      -- A durable snapshot outlives its sandbox (snapshotsDurable.ts) and still
      -- holds disk and a bill, so it counts until it is deleted itself.
      (SELECT count(*) FROM snapshots s JOIN sandboxes sb ON sb.id = s.sandbox_id
          WHERE sb.org_id = ${orgId} AND (sb.deleted_at IS NULL OR s.durable) AND s.kind = 'user') AS org_used`;
}

/** The counts in userSnapshotCountQuery's answer. */
export function userSnapshotCounts(rows: any): { sandbox: number; org: number } {
  const r = (Array.isArray(rows) ? rows[0] : rows?.rows?.[0]) ?? {};
  return { sandbox: Number(r.sandbox_used ?? 0), org: Number(r.org_used ?? 0) };
}

// ── Every snapshot, whatever its kind: the fork cap ──
//
// POST /:id/fork takes a snapshot too (kind NULL: never billed, never counted
// above), and the fork route had neither the rate bucket nor a cap, so nothing
// bounded how many snapshots a fork loop left on the host. The fork path checks
// this cap, on snapshots of ALL kinds, inside its capture transaction after it
// locks the sandbox row, exactly as the user cap is checked. Prod, 2026-11-15:
// at most 32 snapshots of any kind per sandbox (20 of them fork snapshots) and
// 736 per org, so 64 and 2048 sit well above real use.

export const ALL_SNAPSHOTS_PER_SANDBOX_DEFAULT = 64;
export const ALL_SNAPSHOTS_PER_ORG_DEFAULT = 2048;

/** PT_ALL_SNAPSHOTS_PER_SANDBOX_MAX; unset, empty, non-numeric or < 1 → 64. Read per call. */
export function allSnapshotsPerSandboxMax(env: NodeJS.ProcessEnv = process.env): number {
  return positiveInt(env.PT_ALL_SNAPSHOTS_PER_SANDBOX_MAX, ALL_SNAPSHOTS_PER_SANDBOX_DEFAULT);
}

/** PT_ALL_SNAPSHOTS_PER_ORG_MAX; unset, empty, non-numeric or < 1 → 2048. Read per call. */
export function allSnapshotsPerOrgMax(env: NodeJS.ProcessEnv = process.env): number {
  return positiveInt(env.PT_ALL_SNAPSHOTS_PER_ORG_MAX, ALL_SNAPSHOTS_PER_ORG_DEFAULT);
}

/** The 409 body when a fork's snapshot would pass the all-kinds cap, or null. */
export function allSnapshotLimitRefusal(
  used: { sandbox: number; org: number },
  limits: { sandbox: number; org: number } = { sandbox: allSnapshotsPerSandboxMax(), org: allSnapshotsPerOrgMax() },
): SnapshotLimitBody | null {
  return snapshotLimitRefusal(used, limits);
}

/**
 * One round trip, as countUserSnapshots but for every kind: the sandbox's
 * snapshots plus its queued or running captures, and the org's snapshots on
 * live sandboxes. Run on the capture transaction, after the sandbox row is locked.
 */
export async function countAllSnapshots(tx: Executor, sandboxId: string, orgId: string): Promise<{ sandbox: number; org: number }> {
  const rows = await tx.execute(sql`
    SELECT
      (SELECT count(*) FROM snapshots WHERE sandbox_id = ${sandboxId})
      + (SELECT count(*) FROM host_commands
          WHERE sandbox_id = ${sandboxId} AND op = 'sandbox.snapshot'
            AND status IN ('pending', 'in_progress')) AS sandbox_used,
      (SELECT count(*) FROM snapshots s JOIN sandboxes sb ON sb.id = s.sandbox_id
          WHERE sb.org_id = ${orgId} AND sb.deleted_at IS NULL) AS org_used`) as any;
  const r = (Array.isArray(rows) ? rows[0] : rows?.rows?.[0]) ?? {};
  return { sandbox: Number(r.sandbox_used ?? 0), org: Number(r.org_used ?? 0) };
}
