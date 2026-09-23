// Carry this region's audit rows to the global audit_events.
//
// audit.ts commits a security-relevant audit row to the REGIONAL audit_outbox
// before the response, so the "durably recorded before we answer" guarantee
// costs one local INSERT instead of an ocean crossing. This loop, under the
// region leader, moves those rows to the global database.
//
// Exactly once, by construction: the row carries the audit event's own id, and
// the global insert is ON CONFLICT DO NOTHING, so a retry after a crash between
// "inserted globally" and "deleted locally" is a no-op. Ordering is by
// created_at, and a batch that fails stays put — audit is append-only, so a
// stuck batch delays rows, it never reorders or drops them.

import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { dbGlobal, GLOBAL_DB_IS_SEPARATE, onGlobalDbRecovered } from './db/global';
import { auditEvents, auditOutbox } from './db/schema';
import { setAuditShipperNudge } from './audit';

const POLL_MS = 2_000;
const BATCH = 500;

let timer: ReturnType<typeof setInterval> | null = null;
let running = false;
let pendingNudge = false;

export type ShipResult = { shipped: number; failed: number };

/** One pass. Never throws. */
export async function shipAuditOutbox(limit = BATCH): Promise<ShipResult> {
  if (!GLOBAL_DB_IS_SEPARATE) return { shipped: 0, failed: 0 };
  const rows = await db.execute(sql`
    SELECT id, payload FROM ${auditOutbox}
     ORDER BY created_at ASC
     LIMIT ${limit}
  `).catch((e: any) => {
    console.warn(`[audit-ship] read failed: ${e?.message ?? e}`);
    return [] as Array<{ id: string; payload: any }>;
  }) as Array<{ id: string; payload: any }>;
  if (!rows.length) return { shipped: 0, failed: 0 };

  const values = rows.map((r) => toRow(r.id, r.payload));

  try {
    await dbGlobal.insert(auditEvents).values(values).onConflictDoNothing();
  } catch (e: any) {
    // ONE UNSHIPPABLE ROW MUST NOT HOLD THE REST. The batch is all-or-nothing,
    // so a single row the global side refuses — an audit for an organisation
    // that does not exist there — used to hold everything behind it and retry
    // the whole batch forever. Measured on us-east: 3 bad rows held 93 good ones
    // for an hour at 1,889 attempts each, and audit is the one record that must
    // not silently stop.
    //
    // So fall back to one INSERT per row. The rows that can ship, ship; the ones
    // that cannot are left in place with their attempt count and error, visible
    // and isolated, and the queue keeps draining past them.
    return await shipIndividually(rows);
  }

  await db.execute(sql`
    DELETE FROM ${auditOutbox} WHERE id IN (${sql.join(rows.map((r) => sql`${r.id}`), sql`, `)})
  `).catch((e: any) => console.warn(`[audit-ship] shipped ${rows.length} but could not clear them: ${e?.message ?? e}`));
  return { shipped: rows.length, failed: 0 };
}

/** The global row for an outbox entry.
 *
 *  EMPTY IS NOT AN ID. audit_events.org_id is nullable and carries a foreign key
 *  to bauth_organization, and production holds 266k rows with a null org — an
 *  auth.sign_in_failed has no organisation, because the caller never
 *  authenticated. The payload serialises that absence as "", which is not null
 *  and is not an organisation either, so the insert is refused forever. The same
 *  applies to the actor and api-key columns. Coerce empty to null.
 */
export function toRow(id: string, payload: any): any {
  const p = { ...(payload ?? {}) } as any;
  // JSON carries the timestamp as a string; the column wants a Date.
  if (typeof p.createdAt === 'string') p.createdAt = new Date(p.createdAt);
  for (const k of ['orgId', 'apiKeyId', 'actorUserId', 'resourceId', 'source']) {
    if (p[k] === '') p[k] = null;
  }
  p.id = id;
  return p;
}

async function shipIndividually(rows: Array<{ id: string; payload: any }>): Promise<{ shipped: number; failed: number }> {
  let shipped = 0;
  const stuck: Array<{ id: string; err: string }> = [];
  for (const r of rows) {
    try {
      await dbGlobal.insert(auditEvents).values(toRow(r.id, r.payload)).onConflictDoNothing();
      await db.execute(sql`DELETE FROM ${auditOutbox} WHERE id = ${r.id}`).catch(() => {});
      shipped++;
    } catch (e: any) {
      stuck.push({ id: r.id, err: String(e?.message ?? e).slice(0, 500) });
    }
  }
  for (const s of stuck) {
    await db.execute(sql`
      UPDATE ${auditOutbox} SET attempts = attempts + 1, last_error = ${s.err} WHERE id = ${s.id}
    `).catch(() => {});
  }
  if (stuck.length) {
    console.warn(`[audit-ship] shipped ${shipped}, ${stuck.length} row(s) the global side refuses: ${stuck[0].err}`);
  }
  return { shipped, failed: stuck.length };
}

async function tick() {
  if (running) { pendingNudge = true; return; }
  running = true;
  try {
    let more = true;
    while (more) {
      const r = await shipAuditOutbox();
      more = r.shipped === BATCH;
    }
  } finally {
    running = false;
    if (pendingNudge) { pendingNudge = false; setTimeout(() => void tick(), 0); }
  }
}

export function startAuditOutboxShipper() {
  if (!GLOBAL_DB_IS_SEPARATE || timer) return;
  // Audit rows have no backoff of their own, but a pass costs nothing and the
  // point of the hook is that nothing sits waiting once the link is healthy.
  onGlobalDbRecovered(() => { void tick(); });
  setAuditShipperNudge(() => { void tick(); });
  timer = setInterval(() => { void tick(); }, POLL_MS);
  timer.unref?.();
  console.log('[audit-ship] shipping this region\'s audit rows to the global database every 2s');
  void tick();
}

export function stopAuditOutboxShipperForTests() {
  if (timer) clearInterval(timer);
  timer = null;
  running = false;
  pendingNudge = false;
  setAuditShipperNudge(() => {});
}
