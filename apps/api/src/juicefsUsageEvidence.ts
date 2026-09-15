// Development-only JuiceFS logical-usage evidence.
//
// This module deliberately has no pricing, wallet, credit, physical-object
// allocation, cache, bucket, path, filename, or sandbox-rootfs dependency.
// It is an observe-only, replay-safe record of facts already verified by the
// JuiceFS lifecycle receipt fence.

import { and, eq, isNull, lt, sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import {
  juicefsUsageEvidenceOutbox,
  juicefsUsageEvidenceSamples,
  juicefsUsageEvidenceWatermarks,
  volumeSnapshots,
} from './db/schema';
import { dbControl as db } from './db/client';
import { juicefsBillingEvidenceEnabled } from './config';
import { auditRaw } from './audit';

const MAX_SAFE = Number.MAX_SAFE_INTEGER;

export type VerifiedJuicefsUsageEvidence = {
  orgId: string;
  volumeId: string;
  sourceOperationId: string;
  volumeGeneration: number;
  observedAt: Date;
  liveLogicalBytes: number;
  liveLogicalInodes: number;
  declaredQuotaBytes: number;
  declaredQuotaInodes: number;
  usageDriftBytes: number;
  usageDriftInodes: number;
  quotaDriftBytes: number;
  quotaDriftInodes: number;
};

export type JuicefsEvidenceWrite =
  | { kind: 'recorded'; sampleId: string; reconciliationGeneration: number }
  | { kind: 'replayed' | 'stale' | 'disabled' | 'invalid' };

function safeInteger(value: unknown, nonnegative = false): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^-?\d+$/.test(value) ? Number(value) : NaN;
  return Number.isSafeInteger(n) && Math.abs(n) <= MAX_SAFE && (!nonnegative || n >= 0) ? n : null;
}

export function juicefsEvidenceObservationIsNewer(previous: Date | null | undefined, observed: Date): boolean {
  return Number.isFinite(observed.getTime()) && (!previous || observed.getTime() > previous.getTime());
}

function validEvidence(input: VerifiedJuicefsUsageEvidence): boolean {
  return input.orgId.length > 0 && input.volumeId.length > 0 && input.sourceOperationId.length > 0
    && Number.isSafeInteger(input.volumeGeneration) && input.volumeGeneration >= 1
    && Number.isFinite(input.observedAt.getTime())
    && [input.liveLogicalBytes, input.liveLogicalInodes, input.declaredQuotaBytes, input.declaredQuotaInodes].every((n) => safeInteger(n, true) !== null)
    && [input.usageDriftBytes, input.usageDriftInodes, input.quotaDriftBytes, input.quotaDriftInodes].every((n) => safeInteger(n) !== null);
}

/**
 * Persist a single logical-storage observation in the same transaction that
 * accepts a verified usage receipt. The watermark is row/advisory locked, so
 * a response replay or two CP workers cannot make two samples/outbox rows.
 * Disabled mode does not write or alter any pre-existing evidence.
 */
export async function recordVerifiedJuicefsUsageEvidence(tx: any, input: VerifiedJuicefsUsageEvidence): Promise<JuicefsEvidenceWrite> {
  if (!juicefsBillingEvidenceEnabled(input.orgId)) return { kind: 'disabled' };
  if (!validEvidence(input)) return { kind: 'invalid' };

  // The watermark row does not exist for a first sample. Lock a stable hash
  // before checking it so two first observations serialize too.
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${'juicefs-evidence:' + input.orgId + ':' + input.volumeId}, 0))`);

  const [source] = await tx.select({ id: juicefsUsageEvidenceSamples.id }).from(juicefsUsageEvidenceSamples)
    .where(eq(juicefsUsageEvidenceSamples.sourceOperationId, input.sourceOperationId)).limit(1);
  if (source) return { kind: 'replayed' };

  const [watermark] = await tx.select().from(juicefsUsageEvidenceWatermarks)
    .where(eq(juicefsUsageEvidenceWatermarks.volumeId, input.volumeId)).limit(1).for('update');
  if (watermark && watermark.orgId !== input.orgId) return { kind: 'invalid' };
  if (watermark?.lastObservedAt && !juicefsEvidenceObservationIsNewer(watermark.lastObservedAt, input.observedAt)) {
    return { kind: 'stale' };
  }

  // Snapshot facts are read only from ready JuiceFS clone rows. They never use
  // bucket listing, S3 allocation, cache data, or a host-provided path.
  const aggregate = await tx.execute(sql`
    SELECT COALESCE(SUM(${volumeSnapshots.logicalBytes}), 0) AS snapshot_logical_bytes,
           COALESCE(SUM(${volumeSnapshots.inodeCount}), 0) AS snapshot_logical_inodes
      FROM ${volumeSnapshots}
     WHERE ${volumeSnapshots.volumeId} = ${input.volumeId}
       AND ${volumeSnapshots.driver} = 'juicefs'
       AND ${volumeSnapshots.state} = 'ready'
       AND ${isNull(volumeSnapshots.deletedAt)}
  `) as Array<{ snapshot_logical_bytes: number | string; snapshot_logical_inodes: number | string }>;
  const snapshotLogicalBytes = safeInteger(aggregate[0]?.snapshot_logical_bytes ?? 0, true);
  const snapshotLogicalInodes = safeInteger(aggregate[0]?.snapshot_logical_inodes ?? 0, true);
  if (snapshotLogicalBytes === null || snapshotLogicalInodes === null) return { kind: 'invalid' };

  const reconciliationGeneration = (watermark?.reconciliationGeneration ?? 0) + 1;
  const sampleId = `jfuse_${ulid()}`;
  const now = new Date();
  await tx.insert(juicefsUsageEvidenceSamples).values({
    id: sampleId,
    orgId: input.orgId,
    volumeId: input.volumeId,
    sourceOperationId: input.sourceOperationId,
    volumeGeneration: input.volumeGeneration,
    reconciliationGeneration,
    observedAt: input.observedAt,
    liveLogicalBytes: input.liveLogicalBytes,
    liveLogicalInodes: input.liveLogicalInodes,
    snapshotLogicalBytes,
    snapshotLogicalInodes,
    // Git bare repositories are a separate hidden system namespace. No
    // verified project quota/status contract exists yet, so availability is
    // deliberately NULL rather than silently treating it as zero.
    gitLogicalBytes: null,
    gitLogicalInodes: null,
    declaredQuotaBytes: input.declaredQuotaBytes,
    declaredQuotaInodes: input.declaredQuotaInodes,
    usageDriftBytes: input.usageDriftBytes,
    usageDriftInodes: input.usageDriftInodes,
    quotaDriftBytes: input.quotaDriftBytes,
    quotaDriftInodes: input.quotaDriftInodes,
  });
  await tx.insert(juicefsUsageEvidenceOutbox).values({
    id: `jfueo_${ulid()}`,
    sampleId,
    orgId: input.orgId,
    volumeId: input.volumeId,
    state: 'pending',
  });
  if (watermark) {
    await tx.update(juicefsUsageEvidenceWatermarks).set({
      reconciliationGeneration,
      lastObservedAt: input.observedAt,
      lastSourceOperationId: input.sourceOperationId,
      lastSampleId: sampleId,
      updatedAt: now,
    }).where(and(eq(juicefsUsageEvidenceWatermarks.volumeId, input.volumeId), eq(juicefsUsageEvidenceWatermarks.orgId, input.orgId)));
  } else {
    await tx.insert(juicefsUsageEvidenceWatermarks).values({
      volumeId: input.volumeId,
      orgId: input.orgId,
      reconciliationGeneration,
      lastObservedAt: input.observedAt,
      lastSourceOperationId: input.sourceOperationId,
      lastSampleId: sampleId,
    });
  }
  return { kind: 'recorded', sampleId, reconciliationGeneration };
}

/** Deletion does not erase evidence. It only records that a verified JuiceFS
 * delete receipt completed, allowing retention/investigation without keeping
 * a writable live resource alive after an ambiguous cleanup. */
export async function markJuicefsEvidenceCleanupConfirmed(tx: any, input: { orgId: string; volumeId: string; at?: Date }): Promise<void> {
  const at = input.at ?? new Date();
  // A delete can be the first verified observation. Insert the tenant-bound
  // zero-generation watermark rather than losing its cleanup proof because no
  // periodic usage sample happened before the volume was removed.
  await tx.insert(juicefsUsageEvidenceWatermarks).values({
    volumeId: input.volumeId, orgId: input.orgId, cleanupConfirmedAt: at,
  }).onConflictDoUpdate({
    target: juicefsUsageEvidenceWatermarks.volumeId,
    set: { cleanupConfirmedAt: at, updatedAt: new Date() },
  });
}

type PendingEvidenceDelivery = {
  outboxId: string;
  orgId: string;
  volumeId: string;
  sampleId: string;
  reconciliationGeneration: number;
};

/**
 * Observe-only outbox convergence. There is intentionally no pricing or
 * third-party settlement side effect. A durable sample is transitioned once
 * to delivered and then emits a bounded internal audit record. A process loss
 * between claim and completion merely reclaims the local row; it cannot add a
 * second evidence sample because `source_operation_id` and `sample_id` are
 * both unique.
 */
export async function reconcileJuicefsUsageEvidenceOutbox(limit = 50): Promise<number> {
  const staleDeliveringBefore = new Date(Date.now() - 5 * 60_000);
  await db.update(juicefsUsageEvidenceOutbox).set({ state: 'pending', lastError: 'delivery_retry', updatedAt: new Date() })
    // Do not interpolate a Date into raw sql: postgres-js serializes that
    // fragment as a string/buffer and throws inside the reconciler loop. The
    // typed operator carries the timestamp codec through Drizzle instead.
    .where(and(eq(juicefsUsageEvidenceOutbox.state, 'delivering'), lt(juicefsUsageEvidenceOutbox.updatedAt, staleDeliveringBefore)));

  const delivered: PendingEvidenceDelivery[] = [];
  for (let i = 0; i < Math.min(Math.max(limit, 0), 100); i++) {
    const item: (PendingEvidenceDelivery & { skipped?: boolean }) | null = await db.transaction(async (tx) => {
      const rows = await tx.execute(sql`
        -- Alias to the exact camelCase keys PendingEvidenceDelivery declares.
        -- tx.execute returns raw driver rows, so a bare "o.org_id" arrives as
        -- org_id and every read of next.orgId / next.outboxId is undefined --
        -- which the as Array<PendingEvidenceDelivery> cast below cannot
        -- catch. The undefined then reached the UPDATE's WHERE as a bind
        -- parameter, postgres-js refused it with UNDEFINED_VALUE, and because
        -- cycle() is a flat await chain that throw took out every reconciler
        -- step after this one, on every tick that found a pending row.
        SELECT o.id AS "outboxId", o.org_id AS "orgId", o.volume_id AS "volumeId",
               o.sample_id AS "sampleId", s.reconciliation_generation AS "reconciliationGeneration"
          FROM ${juicefsUsageEvidenceOutbox} o
          JOIN ${juicefsUsageEvidenceSamples} s ON s.id = o.sample_id
         WHERE o.state = 'pending' AND o.available_at <= NOW()
         ORDER BY o.created_at
         FOR UPDATE OF o SKIP LOCKED
         LIMIT 1
      `) as Array<PendingEvidenceDelivery>;
      const next = rows[0];
      if (!next) return null;
      if (!juicefsBillingEvidenceEnabled(next.orgId)) {
        // A later globally-disabled/non-granted row must not starve another
        // tenant's enabled outbox. Retain it untouched in observe mode and
        // defer its next eligibility probe without pretending delivery.
        await tx.update(juicefsUsageEvidenceOutbox).set({ availableAt: new Date(Date.now() + 60_000), updatedAt: new Date() })
          .where(and(eq(juicefsUsageEvidenceOutbox.id, next.outboxId), eq(juicefsUsageEvidenceOutbox.state, 'pending')));
        return { ...next, skipped: true };
      }
      // No external sink is configured in observe mode. This transaction is
      // the delivery acknowledgement; a future exporter must consume this
      // durable outbox and retain the same sample-id idempotency key.
      const transitioned = await tx.update(juicefsUsageEvidenceOutbox).set({ state: 'delivered', attempt: sql`${juicefsUsageEvidenceOutbox.attempt} + 1`, lastError: null, deliveredAt: new Date(), updatedAt: new Date() })
        .where(and(eq(juicefsUsageEvidenceOutbox.id, next.outboxId), eq(juicefsUsageEvidenceOutbox.state, 'pending')))
        .returning({ id: juicefsUsageEvidenceOutbox.id });
      if (transitioned.length !== 1) return null;
      return next;
    });
    if (!item) break;
    if (!item.skipped) delivered.push(item);
  }
  // Audit after the delivery transaction. It contains only opaque IDs and
  // counters; a lost best-effort audit never changes durable billing evidence.
  for (const item of delivered) await auditRaw({
    orgId: item.orgId,
    action: 'juicefs.billing_evidence.observed',
    resourceType: 'juicefs_usage_evidence',
    resourceId: item.sampleId,
    actorType: 'system',
    status: 'ok',
    metadata: { mode: 'observe', reconciliation_generation: item.reconciliationGeneration },
  });
  return delivered.length;
}
