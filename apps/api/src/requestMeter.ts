// REQUESTS, COUNTED WHERE THEY ARRIVE. Every external request to a sandbox's
// exposed port — a microVM's or a cell's — passes through the control plane's
// sandbox proxy, so this is the one place a request can be counted for every
// runtime alike, with no guest involvement and nothing a Worker could
// under-report. It is what Cloudflare bills a Worker on.
//
// Counts accumulate in memory and are flushed on the billing sampler's 60 s
// cycle as `sandbox.requests` billing events (size_class 'requests', priced by
// pricing.requests_micros — 0 until an operator sets it). A flush moves the
// counter to a row exactly once; a crash between flushes loses at most one
// cycle of requests, never double-bills them. The sampler's write-mode gate
// applies: `disabled` counts nothing.
import { ulid } from 'ulid';
import { eq } from 'drizzle-orm';
import { db } from './db/client';
import { billingEvents, sandboxes } from './db/schema';
import { billingSinks, cfgNumber, K } from './config';

const counts = new Map<string, number>();

/** One external request reached this sandbox. O(1); never throws. */
export function bumpRequests(sandboxId: string): void {
  if (!billingSinks().metering) return;
  counts.set(sandboxId, (counts.get(sandboxId) ?? 0) + 1);
}

/** For tests and diagnostics: what has not been flushed yet. */
export function pendingRequests(): ReadonlyMap<string, number> { return counts; }

/**
 * Write every pending count as one billing event per sandbox and clear it.
 * A sandbox that no longer exists (or never did) drops its count: there is
 * no org to bill. Returns the rows written.
 */
export async function flushRequestUsage(now: Date = new Date()): Promise<Array<{ sandboxId: string; quantity: number }>> {
  if (counts.size === 0) return [];
  const snapshot = [...counts.entries()];
  counts.clear();
  if (!billingSinks().rows) return [];
  const unit = Math.max(0, Math.round(cfgNumber(K.REQUESTS_PRICE)));
  const written: Array<{ sandboxId: string; quantity: number }> = [];
  for (const [sandboxId, quantity] of snapshot) {
    if (quantity <= 0) continue;
    const [row] = await db.select({ orgId: sandboxes.orgId, createdBy: sandboxes.createdBy }).from(sandboxes).where(eq(sandboxes.id, sandboxId)).limit(1);
    if (!row) continue;
    await db.insert(billingEvents).values({
      id: `bill_${ulid()}`,
      orgId: row.orgId,
      sandboxId,
      userId: row.createdBy ?? null,
      eventType: 'sandbox.requests',
      sizeClass: 'requests',
      storageTier: null,
      quantity,
      unitPriceMicros: unit,
      ts: now,
    });
    written.push({ sandboxId, quantity });
  }
  return written;
}
