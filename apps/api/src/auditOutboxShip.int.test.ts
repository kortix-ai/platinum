// A sync audit on a regional control plane commits locally and ships globally.
// On a single-database deployment nothing changes: the row goes straight to
// audit_events and no outbox row is created.
import { expect, afterAll } from 'bun:test';
import { sql } from 'drizzle-orm';
import { dbTest } from './test/integration';
import { db } from './db/client';
import { GLOBAL_DB_IS_SEPARATE } from './db/global';
import { auditRaw } from './audit';
import { shipAuditOutbox, stopAuditOutboxShipperForTests } from './auditOutboxShip';

// audit_events.org_id has a foreign key to the organisation table, so the
// fixture is org-less: what this suite checks is the DELIVERY path, not
// attribution. A unique action string identifies the rows instead.
const TAG = `test.audit_outbox_${process.pid}_${Date.now()}`;

afterAll(async () => {
  stopAuditOutboxShipperForTests();
  await db.execute(sql`DELETE FROM audit_outbox WHERE payload->>'action' LIKE ${TAG + '%'}`).catch(() => {});
  await db.execute(sql`DELETE FROM audit_events WHERE action LIKE ${TAG + '%'}`).catch(() => {});
});

dbTest('a sync audit is durable immediately, and reaches audit_events', async () => {
  const action = `${TAG}.sync`;
  await auditRaw({ orgId: null, action, actorType: 'system', status: 'ok' }, { sync: true });

  if (GLOBAL_DB_IS_SEPARATE) {
    const waiting = await db.execute(sql`
      SELECT id FROM audit_outbox WHERE payload->>'action' = ${action}
    `) as Array<{ id: string }>;
    expect(waiting.length).toBe(1);          // committed HERE before the response
    const r = await shipAuditOutbox();
    expect(r.failed).toBe(0);
    const left = await db.execute(sql`
      SELECT count(*)::int AS n FROM audit_outbox WHERE payload->>'action' = ${action}
    `) as Array<{ n: number }>;
    expect(left[0].n).toBe(0);               // cleared once it is global
  }

  const events = await db.execute(sql`
    SELECT action, status FROM audit_events WHERE action = ${action}
  `) as Array<{ action: string; status: string }>;
  expect(events.length).toBe(1);
  expect(events[0].action).toBe(action);
});

dbTest('shipping is idempotent: a re-run after a crash cannot duplicate the event', async () => {
  // Only meaningful where the global database is a separate one; on a single
  // database the shipper is inert by design, which this asserts instead.
  const id = `aud_dup_${process.pid}_${Date.now()}`;
  const action = `${TAG}.idempotent`;
  const payload = {
    id, orgId: null, action, actorType: 'system', status: 'ok',
    metadata: {}, createdAt: new Date().toISOString(),
  };
  await db.execute(sql`INSERT INTO audit_outbox (id, payload) VALUES (${id}, ${JSON.stringify(payload)}::jsonb)`);
  const first = await shipAuditOutbox();
  if (!GLOBAL_DB_IS_SEPARATE) {
    expect(first).toEqual({ shipped: 0, failed: 0 });
    await db.execute(sql`DELETE FROM audit_outbox WHERE id = ${id}`);
    return;
  }
  // Simulate the crash window: the global row exists, the local row came back.
  await db.execute(sql`INSERT INTO audit_outbox (id, payload) VALUES (${id}, ${JSON.stringify(payload)}::jsonb) ON CONFLICT DO NOTHING`);
  const second = await shipAuditOutbox();
  expect(first.failed + second.failed).toBe(0);
  const rows = await db.execute(sql`SELECT count(*)::int AS n FROM audit_events WHERE id = ${id}`) as Array<{ n: number }>;
  expect(rows[0].n).toBe(1);
});
