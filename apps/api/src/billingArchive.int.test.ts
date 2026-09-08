// The archival run against real rows: what it refuses, what it takes, that the
// accounting balances across the move, and that a restore actually restores.
//
// Every test owns its own organization and deletes only ids it wrote. The
// destructive half runs ONLY with PT_BILLING_ARCHIVE_ALLOW_DELETE=1, which the
// tests set for their own process — the point of the switch is that it cannot be
// on by accident, not that it cannot be on.
import { test, expect, afterAll, beforeEach } from 'bun:test';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, cleanupOrg } from './test/factories';
import { inventory, runArchive, restoreArchive, verifyArchive, ArchiveWriter } from './billingArchive';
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

// THE FENCE WAS A LIE, SO THERE IS NO FENCE. A pending batch lives in process
// memory and requestBuffer.sweep() never drops a stream that still has one, so
// no cutoff — not seven days, not ten years — proves the retry that needs this
// receipt has stopped coming. The class is export-only at every cutoff.
dbTest('request receipts are never deleted, at any cutoff, and still export', async () => {
  const orgId = await makeOrg(pg);
  const receiptId = `req_${ulid()}`;
  try {
    const { db } = await import('./db/client');
    await pg`INSERT INTO billing_request_watermarks
      (id, org_id, sandbox_id, user_id, ts, unit_price_micros, rows_enabled, quantity, accumulators_enabled, enforced)
      VALUES (${receiptId}, ${orgId}, ${'sbx_arch_receipt'}, NULL, now() - interval '400 days',
              7, true, 5, true, false)`;
    process.env.PT_BILLING_ARCHIVE_ALLOW_DELETE = '1';

    // Ten years old, with deletion explicitly enabled: still refused.
    for (const days of [3650, 1]) {
      const s = sink();
      const res = await runArchive(db, s.write, s.read, {
        class: 'request_receipts', olderThanDays: days, deleteAfterArchive: true, actor: 'test' });
      expect(res.stoppedBecause, `${days}d must be refused`).toBe('refused');
      expect(res.deleted).toBe(0);
      expect(res.refusals.join(' ')).toContain('replay');
      const [live] = await pg`SELECT count(*)::int AS n FROM billing_request_watermarks
                               WHERE id = ${receiptId}` as any[];
      expect(Number(live.n), 'the receipt must still be there').toBe(1);
    }

    // The inventory says the same thing, with the receipts' own reason and not
    // the ledger's.
    const inv = await inventory(db, { olderThanDays: 3650 });
    const receipts = inv.classes.find((c) => c.class === 'request_receipts')!;
    expect(receipts.deletable).toBe(false);
    expect(receipts.refusals.length).toBeGreaterThan(0);
    expect(receipts.refusals.join(' ')).toContain('replay protection');
    expect(receipts.refusals.join(' ')).not.toContain('wallet balance');

    // Export-only still WORKS — the point is that the rows leave in a file, not
    // that the class is untouchable.
    const s = sink();
    const exported = await runArchive(db, s.write, s.read, {
      class: 'request_receipts', olderThanDays: 365, actor: 'test' });
    expect(exported.stoppedBecause).not.toBe('refused');
    expect(exported.verify.ok).toBe(true);
    expect(exported.deleted).toBe(0);
    const ids = new Set(s.text.trimEnd().split('\n').slice(1, -1).map((l) => JSON.parse(l).id));
    expect(ids.has(receiptId), 'the export must contain the receipt').toBe(true);
  } finally {
    await pg`DELETE FROM billing_request_watermarks WHERE org_id = ${orgId}`;
    await cleanupOrg(pg, orgId);
  }
});

// A delete without a transaction has no bounds at all: SET LOCAL outside one
// silently does nothing, so the timeouts this module advertises would not exist.
dbTest('a delete refuses an executor that cannot open a transaction', async () => {
  const orgId = await makeOrg(pg);
  try {
    const { db } = await import('./db/client');
    await seedUsage(orgId, 3, 400);
    process.env.PT_BILLING_ARCHIVE_ALLOW_DELETE = '1';
    const s = sink();
    const res = await runArchive({ execute: db.execute.bind(db) }, s.write, s.read, {
      class: 'usage_events', olderThanDays: 365, deleteAfterArchive: true, actor: 'test' });
    expect(res.stoppedBecause).toBe('refused');
    expect(res.deleted).toBe(0);
    expect(res.refusals.join(' ')).toContain('transaction');
    expect((await countFor(orgId)).rows).toBe(3);
  } finally {
    await pg`DELETE FROM billing_events WHERE org_id = ${orgId}`;
    await cleanupOrg(pg, orgId);
  }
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

// THE SUBTLER VERSION OF THE SAME FAILURE. A corrupt readback is easy; a
// readback that is a perfectly good archive of somebody else's rows is not.
// verifyArchive passes it — its hash, its totals and its row count all agree —
// and the delete then runs off the ORIGINAL selection's ids, destroying rows
// whose only copy is a file nobody has.
dbTest('a different valid archive of the same size does not license the delete', async () => {
  const orgId = await makeOrg(pg);
  try {
    const { db } = await import('./db/client');
    await seedUsage(orgId, 4, 400);
    process.env.PT_BILLING_ARCHIVE_ALLOW_DELETE = '1';

    // Re-serialise what was written, with one quantity changed, through a fresh
    // writer carrying the SAME header — so the substitute is self-consistent
    // and only differs where a field-by-field comparison can see it.
    let substitute = '';
    const res = await runArchive(db,
      async (text) => {
        const lines = text.trimEnd().split('\n');
        const rows = lines.slice(1, -1).map((l) => JSON.parse(l));
        rows[0].quantity += 1;
        const w = new ArchiveWriter(JSON.parse(lines[0]));
        for (const r of rows) w.add(r, { quantity: r.quantity, micros: r.quantity * r.unit_price_micros });
        substitute = w.finish().text;
      },
      async () => substitute,
      { class: 'usage_events', olderThanDays: 365, deleteAfterArchive: true, actor: 'test' });

    // The substitute really is a valid archive of the same size — that is the
    // whole point of the test.
    const asFile = verifyArchive(substitute);
    expect(asFile.ok).toBe(true);
    expect(asFile.rows).toBe(res.archived);

    expect(res.deleted).toBe(0);
    expect(res.verify.ok).toBe(false);
    expect(res.parity!.problems.join(' ')).toContain('not the archive that was written');
    expect((await countFor(orgId)).rows).toBe(4);      // nothing lost
  } finally {
    await pg`DELETE FROM billing_events WHERE org_id = ${orgId}`;
    await cleanupOrg(pg, orgId);
  }
});

// LOCK CONTENTION IS THE DESIGNED OUTCOME, NOT A CRASH. The timeouts only exist
// so this job can never sit in front of the sampler's settlement; before they
// were real (the SET was in an unreferenced CTE, so Postgres never evaluated it)
// this run would have blocked for the full lock hold. And when it does stop
// short, the cursor has to name what was DELETED, not what was archived —
// otherwise --after steps over the archived-but-undeleted rows for ever.
test.skipIf(!DB_READY)('a locked row bounds the delete instead of parking it, and the cursor names what was actually deleted', async () => {
  const orgId = await makeOrg(pg);
  let holder: Promise<unknown> | undefined;
  try {
    const { db } = await import('./db/client');
    const ids = (await seedUsage(orgId, 3, 400)).sort();
    process.env.PT_BILLING_ARCHIVE_ALLOW_DELETE = '1';

    // A concurrent transaction holding a row lock for far longer than the
    // delete's lock_timeout.
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => { locked = r; });
    holder = pg.begin(async (tx) => {
      await tx`SELECT id FROM billing_events WHERE id = ${ids[1]} FOR UPDATE`;
      locked();
      await tx`SELECT pg_sleep(6)`;
    });
    await isLocked;

    const s = sink();
    const t0 = Date.now();
    const res = await runArchive(db, s.write, s.read, {
      class: 'usage_events', olderThanDays: 365, batchSize: 1, deleteLockTimeoutMs: 300,
      deleteAfterArchive: true, actor: 'test' });
    const elapsed = Date.now() - t0;

    // Bounded: it gave up on the lock instead of waiting out the holder.
    expect(elapsed, 'the delete must not wait for the lock holder').toBeLessThan(3_000);
    expect(res.deleted).toBe(1);
    expect(res.stoppedBecause).toBe('delete_timeout');
    expect(res.parity!.ok).toBe(false);
    expect(res.parity!.problems.join(' ')).toContain('55P03');
    // The cursor is the last COMMITTED chunk. trailer.lastId would be ids[2],
    // and resuming there would skip ids[1] and ids[2] permanently.
    expect(res.lastId).toBe(ids[0]);
    expect((await countFor(orgId)).rows).toBe(2);
  } finally {
    await holder?.catch(() => {});
    await pg`DELETE FROM billing_events WHERE org_id = ${orgId}`;
    await cleanupOrg(pg, orgId);
  }
}, { timeout: 15_000 });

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
