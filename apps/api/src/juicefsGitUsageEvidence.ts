// Development-only evidence for the hidden canonical Git bare repository.
//
// This is intentionally separate from juicefsUsageEvidence: Git projects are
// org-scoped system directories, not volume-owned worktrees.  Nothing here
// settles a wallet, prices bytes, reads object allocation/cache state, or
// learns a host filesystem coordinate.

import { and, eq, lt, sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import {
  juicefsGitUsageEvidenceOutbox,
  juicefsGitUsageEvidenceSamples,
  juicefsGitUsageEvidenceWatermarks,
} from './db/schema';
import { dbControl as db } from './db/client';
import { juicefsBillingEvidenceEnabled } from './config';
import { auditRaw } from './audit';

const MAX_SAFE = Number.MAX_SAFE_INTEGER;

export type VerifiedJuicefsGitUsageEvidence = {
  orgId: string;
  projectId: string;
  sourceOperationId: string;
  observedAt: Date;
  logicalBytes: number;
  logicalInodes: number;
  declaredQuotaBytes: number;
  declaredQuotaInodes: number;
  usageDriftBytes: number;
  usageDriftInodes: number;
};

export type JuicefsGitEvidenceWrite =
  | { kind: 'recorded'; sampleId: string; reconciliationGeneration: number }
  | { kind: 'replayed' | 'disabled' | 'invalid' };

function safeInteger(value: unknown, nonnegative = false): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^-?\d+$/.test(value) ? Number(value) : NaN;
  return Number.isSafeInteger(n) && Math.abs(n) <= MAX_SAFE && (!nonnegative || n >= 0) ? n : null;
}

function validEvidence(input: VerifiedJuicefsGitUsageEvidence): boolean {
  return input.orgId.length > 0 && input.projectId.length > 0 && input.sourceOperationId.length > 0
    && Number.isFinite(input.observedAt.getTime())
    && [input.logicalBytes, input.logicalInodes].every((value) => safeInteger(value, true) !== null)
    && [input.declaredQuotaBytes, input.declaredQuotaInodes].every((value) => safeInteger(value, true) !== null && value > 0)
    && [input.usageDriftBytes, input.usageDriftInodes].every((value) => safeInteger(value) !== null);
}

/**
 * Exactly one `usageOperationId` is admitted for a project at a time, and the
 * caller has already compared that fence before calling this routine.  That
 * makes reconciliation generation—not receipt timestamp—the monotonic order:
 * a late same-operation replay returns `replayed`, and a newer operation
 * cannot be concurrently accepted.  `observedAt` is retained solely as a
 * fact timestamp for an operator; it never orders competing receipts.
 */
export async function recordVerifiedJuicefsGitUsageEvidence(tx: any, input: VerifiedJuicefsGitUsageEvidence): Promise<JuicefsGitEvidenceWrite> {
  if (!juicefsBillingEvidenceEnabled(input.orgId)) return { kind: 'disabled' };
  if (!validEvidence(input)) return { kind: 'invalid' };

  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${'juicefs-git-evidence:' + input.orgId + ':' + input.projectId}, 0))`);
  const [source] = await tx.select({ id: juicefsGitUsageEvidenceSamples.id }).from(juicefsGitUsageEvidenceSamples)
    .where(eq(juicefsGitUsageEvidenceSamples.sourceOperationId, input.sourceOperationId)).limit(1).for('update');
  if (source) return { kind: 'replayed' };

  const [watermark] = await tx.select().from(juicefsGitUsageEvidenceWatermarks).where(and(
    eq(juicefsGitUsageEvidenceWatermarks.projectId, input.projectId),
    eq(juicefsGitUsageEvidenceWatermarks.orgId, input.orgId),
  )).limit(1).for('update');
  const reconciliationGeneration = (watermark?.reconciliationGeneration ?? 0) + 1;
  const sampleId = `jfguse_${ulid()}`;
  const now = new Date();
  await tx.insert(juicefsGitUsageEvidenceSamples).values({
    id: sampleId,
    orgId: input.orgId,
    projectId: input.projectId,
    sourceOperationId: input.sourceOperationId,
    reconciliationGeneration,
    observedAt: input.observedAt,
    logicalBytes: input.logicalBytes,
    logicalInodes: input.logicalInodes,
    declaredQuotaBytes: input.declaredQuotaBytes,
    declaredQuotaInodes: input.declaredQuotaInodes,
    usageDriftBytes: input.usageDriftBytes,
    usageDriftInodes: input.usageDriftInodes,
  });
  await tx.insert(juicefsGitUsageEvidenceOutbox).values({
    id: `jfguseo_${ulid()}`,
    sampleId,
    orgId: input.orgId,
    projectId: input.projectId,
    state: 'pending',
  });
  if (watermark) {
    await tx.update(juicefsGitUsageEvidenceWatermarks).set({
      reconciliationGeneration,
      lastObservedAt: input.observedAt,
      lastSourceOperationId: input.sourceOperationId,
      lastSampleId: sampleId,
      updatedAt: now,
    }).where(and(eq(juicefsGitUsageEvidenceWatermarks.projectId, input.projectId), eq(juicefsGitUsageEvidenceWatermarks.orgId, input.orgId)));
  } else {
    await tx.insert(juicefsGitUsageEvidenceWatermarks).values({
      projectId: input.projectId,
      orgId: input.orgId,
      reconciliationGeneration,
      lastObservedAt: input.observedAt,
      lastSourceOperationId: input.sourceOperationId,
      lastSampleId: sampleId,
    });
  }
  return { kind: 'recorded', sampleId, reconciliationGeneration };
}

/** A future host `git_project_delete` receipt may call this after it proves
 * canonical bare-repository absence and quota release. Until then, retention
 * stays unconfirmed rather than silently removing project evidence. */
export async function markJuicefsGitEvidenceCleanupConfirmed(tx: any, input: { orgId: string; projectId: string; at?: Date }): Promise<void> {
  const at = input.at ?? new Date();
  // A project may be deleted before its first verified usage observation.
  // Retain a zero-generation watermark in that case so cleanup is an
  // auditable host receipt fact rather than silently absent evidence.
  await tx.insert(juicefsGitUsageEvidenceWatermarks).values({
    projectId: input.projectId, orgId: input.orgId, cleanupConfirmedAt: at,
  }).onConflictDoUpdate({
    target: juicefsGitUsageEvidenceWatermarks.projectId,
    set: { cleanupConfirmedAt: at, updatedAt: new Date() },
  });
}

type PendingDelivery = { outboxId: string; orgId: string; projectId: string; sampleId: string; reconciliationGeneration: number };

/** Observe-mode durable outbox acknowledgement. There is no external billing
 * sink or monetary side effect; `sample_id` is the sole future exporter key. */
export async function reconcileJuicefsGitUsageEvidenceOutbox(limit = 50): Promise<number> {
  const staleDeliveringBefore = new Date(Date.now() - 5 * 60_000);
  await db.update(juicefsGitUsageEvidenceOutbox).set({ state: 'pending', lastError: 'delivery_retry', updatedAt: new Date() })
    // Keep Date serialization on the typed Drizzle path. Raw SQL
    // interpolation passed a Date to postgres-js and crashed the reconciler
    // before it could make either volume or Git evidence progress.
    .where(and(eq(juicefsGitUsageEvidenceOutbox.state, 'delivering'), lt(juicefsGitUsageEvidenceOutbox.updatedAt, staleDeliveringBefore)));

  const delivered: PendingDelivery[] = [];
  for (let i = 0; i < Math.min(Math.max(limit, 0), 100); i++) {
    const item: (PendingDelivery & { skipped?: boolean }) | null = await db.transaction(async (tx) => {
      const rows = await tx.execute(sql`
        -- Same defect as the volume outbox: tx.execute returns raw driver
        -- rows, so unaliased columns arrive snake_case while the cast below
        -- promises camelCase. Every field read was undefined, and the one that
        -- reached a bind parameter killed the whole reconciler cycle.
        SELECT o.id AS "outboxId", o.org_id AS "orgId", o.project_id AS "projectId",
               o.sample_id AS "sampleId", s.reconciliation_generation AS "reconciliationGeneration"
          FROM ${juicefsGitUsageEvidenceOutbox} o
          JOIN ${juicefsGitUsageEvidenceSamples} s ON s.id = o.sample_id
         WHERE o.state = 'pending' AND o.available_at <= NOW()
         ORDER BY o.created_at
         FOR UPDATE OF o SKIP LOCKED
         LIMIT 1
      `) as Array<PendingDelivery>;
      const next = rows[0];
      if (!next) return null;
      if (!juicefsBillingEvidenceEnabled(next.orgId)) {
        await tx.update(juicefsGitUsageEvidenceOutbox).set({ availableAt: new Date(Date.now() + 60_000), updatedAt: new Date() })
          .where(and(eq(juicefsGitUsageEvidenceOutbox.id, next.outboxId), eq(juicefsGitUsageEvidenceOutbox.state, 'pending')));
        return { ...next, skipped: true };
      }
      const transitioned = await tx.update(juicefsGitUsageEvidenceOutbox).set({ state: 'delivered', attempt: sql`${juicefsGitUsageEvidenceOutbox.attempt} + 1`, lastError: null, deliveredAt: new Date(), updatedAt: new Date() })
        .where(and(eq(juicefsGitUsageEvidenceOutbox.id, next.outboxId), eq(juicefsGitUsageEvidenceOutbox.state, 'pending')))
        .returning({ id: juicefsGitUsageEvidenceOutbox.id });
      if (transitioned.length !== 1) return null;
      return next;
    });
    if (!item) break;
    if (!item.skipped) delivered.push(item);
  }
  for (const item of delivered) await auditRaw({
    orgId: item.orgId,
    action: 'juicefs.git_billing_evidence.observed',
    resourceType: 'juicefs_git_usage_evidence',
    resourceId: item.sampleId,
    actorType: 'system',
    status: 'ok',
    metadata: { mode: 'observe', reconciliation_generation: item.reconciliationGeneration },
  });
  return delivered.length;
}
