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

  const values = rows.map((r) => {
    const p = { ...(r.payload ?? {}) } as any;
    // JSON carries the timestamp as a string; the column wants a Date.
    if (typeof p.createdAt === 'string') p.createdAt = new Date(p.createdAt);
    p.id = r.id;
    return p;
  });

  try {
    await dbGlobal.insert(auditEvents).values(values).onConflictDoNothing();
  } catch (e: any) {
    // Record the attempt so a poison batch is visible rather than silent, and
    // leave the rows in place for the next pass.
    await db.execute(sql`
      UPDATE ${auditOutbox}
         SET attempts = attempts + 1, last_error = ${String(e?.message ?? e).slice(0, 500)}
       WHERE id IN (${sql.join(rows.map((r) => sql`${r.id}`), sql`, `)})
    `).catch(() => {});
    console.warn(`[audit-ship] ${rows.length} row(s) held in the outbox: ${e?.message ?? e}`);
    return { shipped: 0, failed: rows.length };
  }

  await db.execute(sql`
    DELETE FROM ${auditOutbox} WHERE id IN (${sql.join(rows.map((r) => sql`${r.id}`), sql`, `)})
  `).catch((e: any) => console.warn(`[audit-ship] shipped ${rows.length} but could not clear them: ${e?.message ?? e}`));
  return { shipped: rows.length, failed: 0 };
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
