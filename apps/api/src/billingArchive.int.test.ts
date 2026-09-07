// The archival run against real rows: what it refuses, what it takes, that the
// accounting balances across the move, and that a restore actually restores.
//
// Every test owns its own organization and deletes only ids it wrote. The
// destructive half runs ONLY with PT_BILLING_ARCHIVE_ALLOW_DELETE=1, which the
// tests set for their own process — the point of the switch is that it cannot be
// on by accident, not that it cannot be on.
import { expect, afterAll, beforeEach } from 'bun:test';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, cleanupOrg } from './test/factories';
import { inventory, runArchive, restoreArchive, verifyArchive, RECEIPT_REPLAY_FENCE_DAYS } from './billingArchive';
import { ulid } from 'ulid';

const pg = intPg(2);
afterAll(async () => { await pg.end(); });

beforeEach(() => { delete process.env.PT_BILLING_ARCHIVE_ALLOW_DELETE; });

/** An in-memory archive sink, so no test writes to the filesystem. */
function sink() {
  let text = '';
  return { write: async (t: string) => { text = t; }, read: async () => text, get text() { return text; } };
}

async function seedUsage(orgId: string, n: number, ageDays: number, quantity = 60, price = 10) {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const id = `bill_${ulid()}`;
    ids.push(id);
    await pg`INSERT INTO billing_events
      (id, org_id, sandbox_id, user_id, event_type, size_class, storage_tier, quantity, unit_price_micros, ts)
      VALUES (${id}, ${orgId}, ${'sbx_arch_' + i}, NULL, 'sandbox.uptime', 'cpu', NULL,
              ${quantity}, ${price}, now() - (${ageDays} || ' days')::interval)`;
  }
  return ids;
}

const countFor = async (orgId: string) => {
  const [r] = await pg`SELECT count(*)::int AS n, COALESCE(SUM(quantity * unit_price_micros),0)::bigint AS m
                         FROM billing_events WHERE org_id = ${orgId}` as any[];
  return { rows: Number(r.n), micros: Number(r.m) };
};

// ── what it refuses ────────────────────────────────────────────────────────

dbTest('there is no default cutoff — retention is a product decision, not a default', async () => {
  const { db } = await import('./db/client');
  for (const bad of [undefined, null, 0, -1, 1.5, '30']) {
    let msg = '';
    try { await inventory(db, { olderThanDays: bad as any }); }
    catch (e: any) { msg = String(e?.message ?? e); }
    expect(msg, `cutoff ${JSON.stringify(bad)} must be refused`).toContain('explicit cutoff');
  }
});

dbTest('the financial record is refused for deletion, at inventory and at run', async () => {
  const { db } = await import('./db/client');
  const inv = await inventory(db, { olderThanDays: 3650 });
  const ledger = inv.classes.find((c) => c.class === 'credit_ledger')!;
  expect(ledger.deletable).toBe(false);
  expect(ledger.refusals.join(' ')).toContain('never deleted by this tool');

  process.env.PT_BILLING_ARCHIVE_ALLOW_DELETE = '1';
  const s = sink();
  const res = await runArchive(db, s.write, s.read, {
    class: 'credit_ledger', olderThanDays: 3650, deleteAfterArchive: true, actor: 'test' });
  expect(res.stoppedBecause).toBe('refused');
  expect(res.deleted).toBe(0);
  expect(res.refusals.join(' ')).toContain('financial record');
});

dbTest('receipts are refused for deletion inside the replay fence', async () => {
  const { db } = await import('./db/client');
  process.env.PT_BILLING_ARCHIVE_ALLOW_DELETE = '1';
  const s = sink();
  const res = await runArchive(db, s.write, s.read, {
    class: 'request_receipts', olderThanDays: RECEIPT_REPLAY_FENCE_DAYS - 1,
    deleteAfterArchive: true, actor: 'test' });
  expect(res.stoppedBecause).toBe('refused');
  expect(res.refusals.join(' ')).toContain('replay fence');
  // And it is allowed once past it.
  const s2 = sink();
  const ok = await runArchive(db, s2.write, s2.read, {
    class: 'request_receipts', olderThanDays: RECEIPT_REPLAY_FENCE_DAYS,
    deleteAfterArchive: true, actor: 'test' });
  expect(ok.stoppedBecause).not.toBe('refused');
});

dbTest('deletion is off unless the environment says otherwise, per invocation', async () => {
  const orgId = await makeOrg(pg);
  try {
    const { db } = await import('./db/client');
    await seedUsage(orgId, 3, 400);
    const s = sink();
    const res = await runArchive(db, s.write, s.read, {
      class: 'usage_events', olderThanDays: 365, deleteAfterArchive: true, actor: 'test' });
    expect(res.stoppedBecause).toBe('refused');
    expect(res.refusals.join(' ')).toContain('PT_BILLING_ARCHIVE_ALLOW_DELETE');
    expect((await countFor(orgId)).rows).toBe(3);
  } finally {
    await pg`DELETE FROM billing_events WHERE org_id = ${orgId}`;
    await cleanupOrg(pg, orgId);
  }
});

// ── what it does ───────────────────────────────────────────────────────────

dbTest('an archive-only run writes a verifiable file and deletes nothing', async () => {
  const orgId = await makeOrg(pg);
  try {
    const { db } = await import('./db/client');
    await seedUsage(orgId, 5, 400);
    const s = sink();
    const res = await runArchive(db, s.write, s.read, {
      class: 'usage_events', olderThanDays: 365, actor: 'test' });
    expect(res.deleted).toBe(0);
    expect(res.verify.ok).toBe(true);
    expect(res.archived).toBeGreaterThanOrEqual(5);
    expect((await countFor(orgId)).rows).toBe(5);
  } finally {
    await pg`DELETE FROM billing_events WHERE org_id = ${orgId}`;
    await cleanupOrg(pg, orgId);
  }
});

dbTest('rows inside the cutoff are never selected', async () => {
  const orgId = await makeOrg(pg);
  try {
    const { db } = await import('./db/client');
    await seedUsage(orgId, 4, 400);           // old
    await seedUsage(orgId, 3, 5);             // recent — must survive
    process.env.PT_BILLING_ARCHIVE_ALLOW_DELETE = '1';
    const s = sink();
    const res = await runArchive(db, s.write, s.read, {
      class: 'usage_events', olderThanDays: 365, deleteAfterArchive: true, actor: 'test' });
    expect(res.parity!.ok).toBe(true);
    const after = await countFor(orgId);
    expect(after.rows).toBe(3);
    const [r] = await pg`SELECT MIN(ts) AS oldest FROM billing_events WHERE org_id = ${orgId}` as any[];
    expect(Date.now() - new Date(r.oldest).getTime()).toBeLessThan(30 * 86_400_000);
  } finally {
    await pg`DELETE FROM billing_events WHERE org_id = ${orgId}`;
    await cleanupOrg(pg, orgId);
  }
});

// THE INVARIANT. Every unit and every µ$ that left the table is in the file.
dbTest('the accounting balances exactly across the move', async () => {
  const orgId = await makeOrg(pg);
  try {
    const { db } = await import('./db/client');
    await seedUsage(orgId, 6, 400, 90, 7);
    const before = await countFor(orgId);
    expect(before.micros).toBe(6 * 90 * 7);

    process.env.PT_BILLING_ARCHIVE_ALLOW_DELETE = '1';
    const s = sink();
    const res = await runArchive(db, s.write, s.read, {
      class: 'usage_events', olderThanDays: 365, deleteAfterArchive: true, actor: 'test' });

    expect(res.parity!.ok).toBe(true);
    expect(res.parity!.problems).toEqual([]);
    expect(res.parity!.remainingRows).toBe(0);
    expect(res.deleted).toBe(res.archived);
    // The file holds this org's money, and the table no longer does.
    const rows = verifyArchive(s.text);
    expect(rows.ok).toBe(true);
    expect((await countFor(orgId)).rows).toBe(0);
    const mine = JSON.parse('[' + s.text.trimEnd().split('\n').slice(1, -1).join(',') + ']')
      .filter((r: any) => r.org_id === orgId);
    expect(mine).toHaveLength(6);
    expect(mine.reduce((a: number, r: any) => a + r.quantity * r.unit_price_micros, 0)).toBe(before.micros);
  } finally {
    await pg`DELETE FROM billing_events WHERE org_id = ${orgId}`;
    await cleanupOrg(pg, orgId);
  }
});

// RESTORATION PROOF. "Archived" only means something if the file goes back.
dbTest('an archive restores the rows it holds, and restoring twice is a no-op', async () => {
  const orgId = await makeOrg(pg);
  try {
    const { db } = await import('./db/client');
    const ids = await seedUsage(orgId, 4, 400, 45, 3);
    const before = await countFor(orgId);

    process.env.PT_BILLING_ARCHIVE_ALLOW_DELETE = '1';
    const s = sink();
    await runArchive(db, s.write, s.read, {
      class: 'usage_events', olderThanDays: 365, deleteAfterArchive: true, actor: 'test' });
    expect((await countFor(orgId)).rows).toBe(0);

    const r1 = await restoreArchive(db, s.text);
    expect(r1.verify.ok).toBe(true);
    const restored = await countFor(orgId);
    expect(restored).toEqual(before);                  // rows AND money
    for (const id of ids) {
      const [x] = await pg`SELECT count(*)::int AS n FROM billing_events WHERE id = ${id}` as any[];
      expect(Number(x.n), `${id} must come back`).toBe(1);
    }

    // Idempotent: a second restore inserts nothing rather than duplicating.
    const r2 = await restoreArchive(db, s.text);
    expect(r2.inserted).toBe(0);
    expect(await countFor(orgId)).toEqual(before);
  } finally {
    await pg`DELETE FROM billing_events WHERE org_id = ${orgId}`;
    await cleanupOrg(pg, orgId);
  }
});

dbTest('a corrupt archive stops the delete rather than losing the rows', async () => {
  const orgId = await makeOrg(pg);
  try {
    const { db } = await import('./db/client');
    await seedUsage(orgId, 4, 400);
    process.env.PT_BILLING_ARCHIVE_ALLOW_DELETE = '1';
    // The file that comes back is not the file that was written.
    const res = await runArchive(db,
      async () => {}, async () => 'garbage that is not an archive\n',
      { class: 'usage_events', olderThanDays: 365, deleteAfterArchive: true, actor: 'test' });
    expect(res.verify.ok).toBe(false);
    expect(res.deleted).toBe(0);
    expect(res.parity!.problems.join(' ')).toContain('failed verification');
    expect((await countFor(orgId)).rows).toBe(4);      // nothing lost
  } finally {
    await pg`DELETE FROM billing_events WHERE org_id = ${orgId}`;
    await cleanupOrg(pg, orgId);
  }
});

// STOP AND RESUME. A run is bounded and repeatable, not exhaustive.
dbTest('a bounded run stops, reports where, and the next run continues from there', async () => {
  const orgId = await makeOrg(pg);
  try {
    const { db } = await import('./db/client');
    await seedUsage(orgId, 10, 400);
    const first = sink();
    const a = await runArchive(db, first.write, first.read, {
      class: 'usage_events', olderThanDays: 365, maxRows: 4, actor: 'test' });
    expect(a.archived).toBe(4);
    expect(a.stoppedBecause).toBe('max_rows');
    expect(a.more).toBe(true);
    expect(a.lastId).toBeTruthy();

    const second = sink();
    const b = await runArchive(db, second.write, second.read, {
      class: 'usage_events', olderThanDays: 365, after: a.lastId, actor: 'test' });
    // No row appears in both files: the cursor is exclusive.
    const idsOf = (t: string) => new Set(t.trimEnd().split('\n').slice(1, -1).map((l) => JSON.parse(l).id));
    const A = idsOf(first.text), B = idsOf(second.text);
    for (const id of A) expect(B.has(id), `${id} appears in both runs`).toBe(false);
    expect(A.size + B.size).toBeGreaterThanOrEqual(10);
    expect(verifyArchive(first.text).ok).toBe(true);
    expect(verifyArchive(second.text).ok).toBe(true);
  } finally {
    await pg`DELETE FROM billing_events WHERE org_id = ${orgId}`;
    await cleanupOrg(pg, orgId);
  }
});

dbTest('the inventory changes nothing', async () => {
  const orgId = await makeOrg(pg);
  try {
    const { db } = await import('./db/client');
    await seedUsage(orgId, 3, 400);
    const before = await countFor(orgId);
    const inv = await inventory(db, { olderThanDays: 365 });
    expect(inv.classes.map((c) => c.class).sort())
      .toEqual(['credit_ledger', 'request_receipts', 'usage_events']);
    expect(await countFor(orgId)).toEqual(before);
    const usage = inv.classes.find((c) => c.class === 'usage_events')!;
    expect(usage.selected).toBeGreaterThanOrEqual(3);
    expect(usage.totalBytes).toBeGreaterThan(0);
  } finally {
    await pg`DELETE FROM billing_events WHERE org_id = ${orgId}`;
    await cleanupOrg(pg, orgId);
  }
});
