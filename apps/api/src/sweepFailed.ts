// "Clear failed" — bulk-tombstone failed-start sandboxes.
//
// THE INCIDENT (2026-08-01 14:40 UTC). node-2 hard-reset. The phantom reaper
// marked the VMs it had been running `failed-start` — deliberately NOT deleted,
// because that state is meant to be inspectable. Three minutes later a platform
// admin clicked "Clear failed" from their OWN workspace, and this ran:
//
//     const where = auth.role === 'admin'
//       ? sql`state = 'failed-start' AND deleted_at IS NULL`                     // every org
//       : sql`state = 'failed-start' AND deleted_at IS NULL AND org_id = ${auth.orgId}`;
//
// One click tombstoned 10 sandboxes across 4 organizations. FOUR of them had
// complete, minutes-old backups in S3 and were fully restorable. One had been
// alive for a week and belonged to a different person entirely.
//
// Two independent defects, and each alone was enough to cause the loss:
//
//   1. ADMIN SILENTLY MEANT FLEET-WIDE. The operator is looking at one org; the
//      button says "clear failed"; the query ignored the org entirely. Being an
//      admin should widen what you MAY do, never what you DID without asking.
//
//   2. "CAN'T BE REVIVED" WAS FALSE. The route's comment justified skipping the
//      host-side delete with "they never had IPs allocated and can't be revived".
//      That describes a pool row that failed to boot. It is not true of a
//      phantom-reaped row, which is a HEALTHY sandbox whose host went away — and
//      which restore-from-backup can bring back verbatim.
//
// So the sweep now refuses to touch anything that can be restored, and stays
// inside one org unless the caller explicitly says otherwise.

import { sql } from 'drizzle-orm';
import { db } from './db/client';
// THE predicate. It used to be defined right here, and eleven days later the
// reconciler destroyed a customer sandbox holding a completed 4.87 GB backup
// because a local const protects exactly one function. It now lives in ONE
// place that every destructive path is required to reach for — see
// destruction.ts and destructivePaths.guard.test.ts.
import { RESTORABLE } from './destruction';

export type SweepResult = {
  /** Rows tombstoned. */
  swept: string[];
  /** Rows deliberately left alone because a restore would bring them back. */
  kept: { id: string; org_id: string; reason: string }[];
};

/**
 * Tombstone failed-start sandboxes.
 *
 * @param orgId   the org whose rows to sweep. Required — there is no "sweep
 *                whatever the caller happens to be" mode.
 * @param allOrgs opt IN to a fleet-wide sweep. Callers must be admin AND ask;
 *                admin-ness alone no longer widens the blast radius. Even then,
 *                restorable rows are still kept.
 */
export async function sweepFailedSandboxes(
  { orgId, allOrgs = false }: { orgId: string | null; allOrgs?: boolean },
): Promise<SweepResult> {
  // No org and no explicit fleet-wide request ⇒ sweep nothing. Fail closed: the
  // alternative (treat a missing org as "all") is precisely the bug above.
  if (!allOrgs && !orgId) return { swept: [], kept: [] };

  const orgFilter = allOrgs ? sql`TRUE` : sql`org_id = ${orgId}`;

  // Report what was spared BEFORE deleting, in the same predicate, so the count
  // the operator sees is the count that was actually protected.
  const keptRows = await db.execute(sql`
    SELECT id, org_id FROM sandboxes
     WHERE state = 'failed-start' AND deleted_at IS NULL
       AND ${orgFilter}
       AND (${RESTORABLE} OR archive_s3_key IS NOT NULL)
  `);

  // DESTROY(sweep-failed-start): guarded by `AND NOT RESTORABLE` — this is the
  // 2026-08-01 fix. See destruction.ts. A row holding an archive tarball is kept
  // too: /start unarchives a failed-start row that has one (api/sandboxes.ts
  // needsUnarchive), and storageLeakReap.ts reaps the backup of an archived box
  // that holds one, so the tarball can be its only copy.
  const sweptRows = await db.execute(sql`
    UPDATE sandboxes SET deleted_at = NOW(), state = 'deleted'
     WHERE state = 'failed-start' AND deleted_at IS NULL
       AND ${orgFilter}
       AND NOT ${RESTORABLE}
       AND archive_s3_key IS NULL
    RETURNING id
  `);

  const rows = (r: any) => (Array.isArray(r) ? r : r?.rows ?? []) as any[];
  return {
    swept: rows(sweptRows).map((r) => r.id as string),
    kept: rows(keptRows).map((r) => ({
      id: r.id as string,
      org_id: r.org_id as string,
      reason: 'restorable — from a completed backup (POST /v1/sandboxes/:id/restore-from-backup), or from its stop-snapshot in the CAS or its archive tarball (POST /v1/sandboxes/:id/start); or DELETE it explicitly',
    })),
  };
}
