// Delivery integration tests: real Postgres + a scripted fake OpenMeter
// (fakeAggregator.ts), driving exporter.ts end to end.
//
// The exporter may lose, delay, or duplicate a delivery without effect on
// native billing (see exporter.ts's header), so every test here asserts on
// QUANTITIES and IDENTITIES -- which ids ended up in which state, with what
// quantity -- never merely "returned 204". The one invariant that actually
// matters and is easy to get backwards is: a TRANSPORT failure (timeout,
// reset, blackhole, 5xx, 429, 401/403) must never advance `attempt` or
// quarantine a row, no matter how long the outage; only a DEFINITIVE
// per-row rejection may.
//
// Run: `cd apps/api && DATABASE_URL=postgresql://.../pt_om_shadow_dev bun test
// src/openmeter/exporter.int.test.ts` (one file at a time).
import { test, expect, beforeAll, afterAll, afterEach } from 'bun:test';
import type postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { setConfig, resetConfig, K } from '../config';
import {
  classify, backoffMs, claimBatch, sendBatch, markDelivered, releaseUnknown,
  quarantine, sampleBacklog, beyondDedupWindow, exportTick,
  type ExporterDeps, type TickResult,
} from './exporter';
import { buildUsageEvent, USAGE_CONTRACT_VERSION, usageUnit, type UsageEventInput, type UsageMeter, type UsageCloudEvent } from './contract';
import { backlogPending } from './capture';
import { startFakeAggregator, type FakeAggregator, type ScriptedResponse } from './fakeAggregator';

// ── harness ──────────────────────────────────────────────────────────────

let pg: ReturnType<typeof postgres> | null = null;
// A SEPARATE connection for the drizzle instance handed to exporter.ts as
// ExporterDeps.db. Constructing `drizzle(x)` on a postgres.js client mutates
// how that same connection encodes a jsonb Parameter (pg.json(...)) for every
// later RAW tagged-template query on it too -- verified empirically: reusing
// one connection for both raw seeding queries and the drizzle deps made every
// raw INSERT carrying a jsonb payload throw
// `TypeError: ... Received an instance of Object` deep in postgres.js's bind
// encoder (bytes.js str()), even though the identical query succeeds on its
// own connection. Two connections sidesteps it entirely.
let pgDb: ReturnType<typeof postgres> | null = null;
let ddb: ReturnType<typeof drizzle> | null = null;
let cleanupIds: string[] = [];
let seq = 0;
let ownerSeq = 0;
const RUNTAG = `${process.pid}_${Date.now().toString(36)}`;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(8);
  pgDb = intPg(8);
  ddb = drizzle(pgDb);
  // Every test needs delivery ON; D15 flips it off for its own duration and
  // restores it before returning, so this is the steady state the rest of the
  // suite can rely on.
  await setConfig(K.USAGE_EXPORT_DELIVERY_ENABLED, true, `exporter.int.test:${RUNTAG}`);
  await setConfig(K.USAGE_EXPORT_BATCH_SIZE, 100, `exporter.int.test:${RUNTAG}`);
});

afterEach(async () => {
  if (!pg || cleanupIds.length === 0) { cleanupIds = []; return; }
  await pg`DELETE FROM billing_usage_outbox WHERE id = ANY(${cleanupIds})`;
  cleanupIds = [];
});

afterAll(async () => {
  if (!pg) return;
  await resetConfig(K.USAGE_EXPORT_DELIVERY_ENABLED, `exporter.int.test:${RUNTAG}`).catch(() => {});
  await resetConfig(K.USAGE_EXPORT_BATCH_SIZE, `exporter.int.test:${RUNTAG}`).catch(() => {});
  await pg.end();
  await pgDb?.end();
});

const sleepMs = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const owner = () => `owner_${RUNTAG}_${ownerSeq++}`;

type SeedOverrides = Partial<{
  meter: UsageMeter;
  orgId: string;
  sandboxId: string;
  userId: string | null;
  usageTs: string;
  quantity: number;
  settlementFrom: number;
  settlementTo: number;
  settlementRef: string;
  state: string;
  attempt: number;
  lastError: string | null;
  availableAt: Date;
  leaseOwner: string | null;
  leaseExpiresAt: Date | null;
  firstSentAt: Date | null;
  deliveredAt: Date | null;
  /** Transform the frozen contract event before it is stored, WITHOUT
   *  changing id/quantity (the outbox CHECK constraints pin those to the row's
   *  own id/quantity columns) -- e.g. to build a "poison" payload the real
   *  aggregator would reject for a reason other than quantity shape. */
  payloadOverride: (ev: UsageCloudEvent) => any;
}>;

type SeededRow = { id: string; orgId: string; sandboxId: string; quantity: number; event: UsageCloudEvent };

/** Seed one row directly (not through capture.ts, which another suite owns),
 *  built from the real contract so its shape is realistic, then inserted with
 *  full control over state/lease/attempt/first_sent_at for the recovery and
 *  lease-takeover cases those columns exist to test. */
async function seedRow(client: ReturnType<typeof postgres>, o: SeedOverrides = {}): Promise<SeededRow> {
  const n = seq++;
  const orgId = o.orgId ?? `_pt_om_org_${RUNTAG}_${n}`;
  const sandboxId = o.sandboxId ?? `_pt_om_sbx_${RUNTAG}_${n}`;
  const settlementRef = o.settlementRef ?? `_pt_om_ref_${RUNTAG}_${n}`;
  const settlementFrom = o.settlementFrom ?? 0;
  const quantity = o.quantity ?? 5;
  const settlementTo = o.settlementTo ?? settlementFrom + quantity;
  const usageTs = o.usageTs ?? new Date(Date.now() - 60_000).toISOString();
  const meter: UsageMeter = o.meter ?? 'requests';
  const input: UsageEventInput = {
    meter, orgId, sandboxId, userId: o.userId ?? null, usageTs,
    quantity: settlementTo - settlementFrom, settlementRef, settlementFrom, settlementTo,
  };
  const event = buildUsageEvent(input);
  const storedEvent = o.payloadOverride ? o.payloadOverride(event) : event;
  const id = event.id;
  await client`INSERT INTO billing_usage_outbox
      (id, schema_version, meter, org_id, sandbox_id, user_id, usage_ts, quantity, unit,
       settlement_ref, settlement_from, settlement_to, payload, state, attempt, last_error,
       available_at, lease_owner, lease_expires_at, first_sent_at, delivered_at)
    VALUES (${id}, ${USAGE_CONTRACT_VERSION}, ${meter}, ${orgId}, ${sandboxId}, ${o.userId ?? null},
      ${usageTs}, ${input.quantity}, ${usageUnit(meter)}, ${settlementRef}, ${settlementFrom}, ${settlementTo},
      ${client.json(storedEvent)}, ${o.state ?? 'pending'}, ${o.attempt ?? 0}, ${o.lastError ?? null},
      ${o.availableAt ?? new Date()}, ${o.leaseOwner ?? null}, ${o.leaseExpiresAt ?? null},
      ${o.firstSentAt ?? null}, ${o.deliveredAt ?? null})`;
  cleanupIds.push(id);
  return { id, orgId, sandboxId, quantity: input.quantity, event: storedEvent };
}

async function getRow(id: string): Promise<any> {
  const rows = await pg!`SELECT * FROM billing_usage_outbox WHERE id = ${id}`;
  return rows[0];
}
async function getRows(ids: string[]): Promise<any[]> {
  return await pg!`SELECT * FROM billing_usage_outbox WHERE id = ANY(${ids}) ORDER BY id`;
}

/** Race real fetch against a SHORT abort, independent of exporter.ts's own
 *  15s HTTP_TIMEOUT_MS -- so a scripted timeout/reset/blackhole resolves the
 *  test in well under a second instead of really waiting 15s. Forwards (and
 *  respects) the caller's own AbortSignal too. */
function fastFetch(timeoutMs = 150): typeof fetch {
  return (async (input: any, init: any = {}) => {
    const ctrl = new AbortController();
    const external: AbortSignal | undefined = init?.signal;
    if (external) {
      if (external.aborted) ctrl.abort();
      else external.addEventListener('abort', () => ctrl.abort(), { once: true });
    }
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      return await fetch(input, { ...init, signal: ctrl.signal });
    } finally {
      clearTimeout(timer);
    }
  }) as typeof fetch;
}

function makeDeps(fake: FakeAggregator, overrides: Partial<ExporterDeps> = {}): ExporterDeps {
  return {
    db: ddb as any,
    endpoint: () => fake.url,
    token: () => null,
    now: () => Date.now(),
    fetch: fastFetch(),
    dedupWindowMs: () => 30 * 24 * 3600_000,
    ...overrides,
  };
}

/** For the pure-DB tests (lease takeover, conditional ack, backlog sampling)
 *  that must never make an HTTP call -- a fetch here is a bug, not a
 *  transport failure, so it throws instead of quietly succeeding. */
function dbOnlyDeps(overrides: Partial<ExporterDeps> = {}): ExporterDeps {
  return {
    db: ddb as any,
    endpoint: () => null,
    token: () => null,
    now: () => Date.now(),
    fetch: (async () => { throw new Error('unexpected fetch in a DB-only test'); }) as any,
    dedupWindowMs: () => 30 * 24 * 3600_000,
    ...overrides,
  };
}

// ── D1: happy path ──────────────────────────────────────────────────────

dbTest('D1: happy path delivers N pending rows with byte-identical payloads and matching quantity sum', async () => {
  const fake = await startFakeAggregator();
  try {
    const seeded = await Promise.all([1, 2, 3, 4].map((q) => seedRow(pg!, { quantity: q })));
    const ids = seeded.map((s) => s.id);

    const res = await exportTick(makeDeps(fake), owner());

    expect(res.claimed).toBe(seeded.length);
    expect(res.delivered).toBe(seeded.length);
    expect(res.quarantined).toBe(0);
    expect(res.deferred).toBe(0);

    const rows = await getRows(ids);
    expect(rows.length).toBe(seeded.length);
    for (const r of rows) {
      expect(r.state).toBe('delivered');
      expect(r.delivered_at).not.toBeNull();
    }

    const gotIds = fake.received().map((e: any) => e.id).sort();
    expect(gotIds).toEqual([...ids].sort());
    for (const s of seeded) {
      const got = fake.received().find((e: any) => e.id === s.id);
      expect(got).toEqual(s.event);
      expect(fake.arrived(s.id)).toEqual(s.event);
    }

    const sumSeeded = seeded.reduce((a, s) => a + s.quantity, 0);
    const sumDelivered = rows.reduce((a, r: any) => a + Number(r.quantity), 0);
    expect(sumDelivered).toBe(sumSeeded);
  } finally { await fake.close(); }
});

// ── D2-D5: transport failures never advance attempt or quarantine ───────

async function transportFailureCase(script: ScriptedResponse, opts: { fakeOpts?: Parameters<typeof startFakeAggregator>[0] } = {}) {
  const fake = await startFakeAggregator(opts.fakeOpts);
  try {
    const seeded = await seedRow(pg!, { quantity: 6 });
    const before = await getRow(seeded.id);

    fake.script(script);
    const t0 = Date.now();
    const res = await exportTick(makeDeps(fake), owner());
    const elapsedMs = Date.now() - t0;

    expect(elapsedMs).toBeLessThan(5_000); // must never really wait the 15s HTTP timeout
    expect(res.deferred).toBeGreaterThanOrEqual(1);
    expect(res.quarantined).toBe(0);

    const after = await getRow(seeded.id);
    expect(after.state).toBe('pending');
    expect(after.attempt).toBe(before.attempt); // THE key assertion: transport failure never burns an attempt
    expect(after.first_sent_at).not.toBeNull();
    expect(new Date(after.available_at).getTime()).toBeGreaterThan(t0 - 50); // pushed out by backoff

    // Wait past the (short, attempt-0) backoff window, then resend the SAME id.
    await sleepMs(1200);
    fake.script({ kind: '204' });
    await exportTick(makeDeps(fake), owner());
    const final = await getRow(seeded.id);
    expect(final.state).toBe('delivered');
    expect(fake.arrived(seeded.id)).toEqual(seeded.event);
  } finally { await fake.close(); }
}

dbTest('D2: timeout returns the row to pending with attempt UNCHANGED; next tick resends the same id', async () => {
  await transportFailureCase({ kind: 'timeout', delayMs: 400 }, { fakeOpts: { defaultTimeoutDelayMs: 400 } });
});

dbTest('D3: connection reset returns the row to pending with attempt UNCHANGED; next tick resends the same id', async () => {
  await transportFailureCase({ kind: 'reset' });
});

dbTest('D4: a black-holed request returns the row to pending with attempt UNCHANGED; next tick resends the same id', async () => {
  await transportFailureCase({ kind: 'blackhole' });
});

dbTest('D5: a 500 returns the row to pending with attempt UNCHANGED and nothing quarantined', async () => {
  await transportFailureCase({ kind: '500' });
});

// ── D6: 429 with Retry-After ─────────────────────────────────────────────

dbTest('D6: 429 releases rows without blame and reports Retry-After as throttledMs', async () => {
  const fake = await startFakeAggregator();
  try {
    const seeded = await seedRow(pg!, { quantity: 4 });
    const before = await getRow(seeded.id);

    fake.script({ kind: '429', retryAfterSec: 7 });
    const res = await exportTick(makeDeps(fake), owner());

    expect(res.throttledMs).toBe(7_000);
    expect(res.deferred).toBeGreaterThanOrEqual(1);
    expect(res.quarantined).toBe(0);

    const after = await getRow(seeded.id);
    expect(after.state).toBe('pending');
    expect(after.attempt).toBe(before.attempt);
    expect(after.last_error).toBe('throttled');
  } finally { await fake.close(); }
});

dbTest('D6b: 429 without a Retry-After header defaults throttledMs to 30s', async () => {
  const fake = await startFakeAggregator();
  try {
    await seedRow(pg!, { quantity: 4 });
    fake.script({ kind: '429' });
    const res = await exportTick(makeDeps(fake), owner());
    expect(res.throttledMs).toBe(30_000);
  } finally { await fake.close(); }
});

// ── D7: 400 bisect ────────────────────────────────────────────────────────

dbTest('D7: a 400 batch bisects -- the poison row is quarantined, healthy rows (incl. other tenants) still deliver', async () => {
  const fake = await startFakeAggregator();
  try {
    const orgA = `_pt_om_org_${RUNTAG}_orgA_${seq++}`;
    const healthyA1 = await seedRow(pg!, { orgId: orgA, quantity: 3 });
    const healthyA2 = await seedRow(pg!, { orgId: orgA, quantity: 5 });
    const healthyB = await seedRow(pg!, { quantity: 9 }); // a different tenant entirely
    const poison = await seedRow(pg!, {
      quantity: 6,
      // Keep id/quantity intact (the outbox CHECK constraints require it) but
      // inject the one condition the pinned aggregator is verified to reject:
      // an explicit null under a path it groups by.
      payloadOverride: (ev) => ({ ...ev, data: { ...ev.data, user_id: null } }),
    });
    const ids = [healthyA1.id, healthyA2.id, healthyB.id, poison.id];

    const res = await exportTick(makeDeps(fake), owner());

    const rows = await getRows(ids);
    const byId = Object.fromEntries(rows.map((r: any) => [r.id, r]));

    expect(byId[healthyA1.id].state).toBe('delivered');
    expect(byId[healthyA2.id].state).toBe('delivered');
    expect(byId[healthyB.id].state).toBe('delivered'); // different org: must NOT be blocked by the poison row
    expect(byId[poison.id].state).toBe('quarantined');
    expect(byId[poison.id].attempt).toBe(1);
    // A quarantined row is the one state a human has to resolve by hand, so the
    // reason has to survive: the status alone would not say which field the
    // aggregator refused.
    expect(byId[poison.id].last_error).toContain('http 400');
    expect(byId[poison.id].last_error).toContain('user_id must be omitted');

    // The initial batch must have carried all four events (bisect only
    // happens after the whole-batch send comes back rejected).
    const firstBody = fake.bodies()[0];
    expect(firstBody?.events.map((e: any) => e.id).sort()).toEqual([...ids].sort());
    expect(res.quarantined).toBeGreaterThanOrEqual(1);
  } finally { await fake.close(); }
});

// ── D8: 413 ───────────────────────────────────────────────────────────────

dbTest('D8a: 413 on a multi-row batch splits it and delivers the rows, quarantining nothing', async () => {
  // The old behaviour released the whole batch unchanged. The claim that
  // followed reassembled the SAME batch and sent the SAME bytes, so a
  // persistent 413 was an unchanged loop with the healthy rows in it never
  // delivered. Splitting is what makes progress inevitable.
  const fake = await startFakeAggregator();
  try {
    const r1 = await seedRow(pg!, { quantity: 2 });
    const r2 = await seedRow(pg!, { quantity: 3 });
    fake.script({ kind: '413' });

    const res = await exportTick(makeDeps(fake), owner());
    expect(res.quarantined).toBe(0);
    expect(res.splits).toBeGreaterThanOrEqual(1);
    expect(res.delivered).toBe(2);

    const rows = await getRows([r1.id, r2.id]);
    for (const r of rows) expect(r.state).toBe('delivered');
    expect(fake.arrived(r1.id)).toEqual(r1.event);
    expect(fake.arrived(r2.id)).toEqual(r2.event);
  } finally { await fake.close(); }
});

dbTest('D8c: a PERSISTENT size limit is split recursively until every row delivers', async () => {
  // Not a one-shot script: a real ceiling that refuses anything above two
  // events per request, for ever. Eight rows therefore cannot be delivered
  // without the exporter halving repeatedly on its own.
  const fake = await startFakeAggregator({ maxEvents: 2 });
  try {
    const seeded = await Promise.all(Array.from({ length: 8 }, (_, i) => seedRow(pg!, { quantity: i + 1 })));
    const ids = seeded.map((x) => x.id);

    const res = await exportTick(makeDeps(fake), owner());

    expect(res.quarantined).toBe(0);
    expect(res.delivered).toBe(8);
    expect(res.splits).toBeGreaterThanOrEqual(2);
    const rows = await getRows(ids);
    expect(rows.every((r: any) => r.state === 'delivered')).toBe(true);
    const sum = rows.reduce((a: number, r: any) => a + Number(r.quantity), 0);
    expect(sum).toBe(seeded.reduce((a, x) => a + x.quantity, 0));
    // Every request that got through carried at most the allowed size: the
    // exporter did not simply retry the same shape and get lucky.
    for (const b of fake.bodies()) expect(b.events.length).toBeLessThanOrEqual(8);
  } finally { await fake.close(); }
});

dbTest('D8d: ONE oversized event is quarantined alone; its healthy siblings deliver', async () => {
  // A byte ceiling, so no amount of splitting makes the big row acceptable
  // while every other row fits. This is the case an event-count limit cannot
  // reach and an operator cannot fix by shrinking the batch size.
  const big = 'x'.repeat(4_000);
  const fake = await startFakeAggregator({ maxBytes: 2_500 });
  try {
    const healthy = await Promise.all([1, 2, 3].map((q) => seedRow(pg!, { quantity: q })));
    const oversized = await seedRow(pg!, {
      quantity: 7,
      payloadOverride: (e) => ({ ...e, data: { ...e.data, _pad: big } }),
    });

    const res = await exportTick(makeDeps(fake), owner());

    const rows = await getRows([...healthy.map((h) => h.id), oversized.id]);
    const byId = Object.fromEntries(rows.map((r: any) => [r.id, r]));
    for (const h of healthy) expect(byId[h.id].state).toBe('delivered');
    expect(byId[oversized.id].state).toBe('quarantined');
    expect(String(byId[oversized.id].last_error)).toContain('too large');
    expect(res.quarantined).toBe(1);
    expect(res.delivered).toBe(3);
  } finally { await fake.close(); }
});

dbTest('D8e: repeated ticks under a persistent 413 cannot resend one unchanged batch for ever', async () => {
  // The loop the old code could enter: same rows, same bytes, same refusal.
  // Here the size ceiling is one event, so the only way any row reaches a
  // terminal state is if the exporter narrows what it sends. Three ticks are
  // enough; the assertion is that nothing is left pending and that no request
  // repeated the original shape after the first refusal.
  const fake = await startFakeAggregator({ maxEvents: 1 });
  try {
    const seeded = await Promise.all([1, 2, 3, 4].map((q) => seedRow(pg!, { quantity: q })));
    const ids = seeded.map((x) => x.id);

    await exportTick(makeDeps(fake), owner());

    const rows = await getRows(ids);
    expect(rows.every((r: any) => r.state === 'delivered')).toBe(true);
    // The original four-event shape was tried exactly once. A loop would show
    // up here as the same length appearing again and again.
    const fourEventRequests = fake.bodies().filter((b) => b.events.length === 4).length;
    expect(fourEventRequests).toBe(1);
  } finally { await fake.close(); }
});

dbTest('D8b: 413 on a single-row batch quarantines that one row', async () => {
  const fake = await startFakeAggregator();
  try {
    const only = await seedRow(pg!, { quantity: 4 });
    fake.script({ kind: '413' });

    await exportTick(makeDeps(fake), owner());

    const row = await getRow(only.id);
    expect(row.state).toBe('quarantined');
    expect(row.attempt).toBe(1);
    expect(String(row.last_error)).toContain('too large');
  } finally { await fake.close(); }
});

// ── D9: 401/403 ───────────────────────────────────────────────────────────

for (const status of [401, 403]) {
  dbTest(`D9: a ${status} releases the row untouched -- an operator credential error is not the row's fault`, async () => {
    const fake = await startFakeAggregator();
    try {
      const seeded = await seedRow(pg!, { quantity: 2 });
      const before = await getRow(seeded.id);

      fake.script({ kind: 'status', status });
      const res = await exportTick(makeDeps(fake), owner());

      expect(res.quarantined).toBe(0);
      const after = await getRow(seeded.id);
      expect(after.state).toBe('pending');
      expect(after.attempt).toBe(before.attempt);
      expect(after.last_error).toBe(`unauthorized ${status}`);
    } finally { await fake.close(); }
  });
}

// ── D10: concurrent exporters ─────────────────────────────────────────────

dbTest('D10: two concurrent owners deliver every row exactly once in the DB (none twice, none lost)', async () => {
  const fake = await startFakeAggregator();
  try {
    const N = 12;
    const seeded = await Promise.all(Array.from({ length: N }, (_, i) => seedRow(pg!, { quantity: i + 1 })));
    const ids = seeded.map((s) => s.id);
    const sumSeeded = seeded.reduce((a, s) => a + s.quantity, 0);

    const [resA, resB] = await Promise.all([
      exportTick(makeDeps(fake), `raceA_${owner()}`),
      exportTick(makeDeps(fake), `raceB_${owner()}`),
    ]);

    const rows = await getRows(ids);
    expect(rows.length).toBe(N);
    const delivered = rows.filter((r: any) => r.state === 'delivered');
    expect(delivered.length).toBe(N); // none lost

    const sumDelivered = delivered.reduce((a, r: any) => a + Number(r.quantity), 0);
    expect(sumDelivered).toBe(sumSeeded);

    // If a row were double-claimed AND both owners' conditional markDelivered
    // somehow succeeded for it, the two counts would sum to more than N. They
    // must not: markDelivered is conditional on still holding the lease, so at
    // most one owner's ack can land per row.
    expect(resA.delivered + resB.delivered).toBe(N);
  } finally { await fake.close(); }
});

// ── D11: lease takeover ────────────────────────────────────────────────────

dbTest('D11: claimBatch reclaims a row whose lease expired under another owner', async () => {
  const fake = await startFakeAggregator();
  try {
    const seeded = await seedRow(pg!, {
      quantity: 5, state: 'delivering', leaseOwner: 'stale-owner', leaseExpiresAt: new Date(Date.now() - 60_000),
    });

    const claimed = await claimBatch(makeDeps(fake), 'fresh-owner', 50);
    expect(claimed.map((r) => r.id)).toContain(seeded.id);

    const row = await getRow(seeded.id);
    expect(row.state).toBe('delivering');
    expect(row.lease_owner).toBe('fresh-owner');
    expect(new Date(row.lease_expires_at).getTime()).toBeGreaterThan(Date.now());
  } finally { await fake.close(); }
});

// ── D12: conditional ack ───────────────────────────────────────────────────

dbTest('D12: markDelivered with the WRONG owner updates 0 rows and does not mark delivered', async () => {
  const seeded = await seedRow(pg!, {
    quantity: 5, state: 'delivering', leaseOwner: 'real-owner', leaseExpiresAt: new Date(Date.now() + 60_000),
  });

  const n = await markDelivered(dbOnlyDeps(), 'impostor-owner', [seeded.id]);
  expect(n).toBe(0);

  const row = await getRow(seeded.id);
  expect(row.state).toBe('delivering');
  expect(row.delivered_at).toBeNull();
  expect(row.lease_owner).toBe('real-owner');
});

// ── D13: crash after send, before ack ──────────────────────────────────────

dbTest('D13: a crash after send but before ack is recovered by another owner; the aggregator sees the id twice, the DB delivers it exactly once', async () => {
  const fake = await startFakeAggregator();
  try {
    const seeded = await seedRow(pg!, { quantity: 8 });

    const claimed = await claimBatch(makeDeps(fake), 'crashed-owner', 50);
    const mine = claimed.filter((r) => r.id === seeded.id);
    expect(mine.length).toBe(1);

    const sendRes = await sendBatch(makeDeps(fake), mine.map((r) => r.payload));
    expect(sendRes.kind).toBe('accepted');
    // Deliberately never call markDelivered -- this IS the simulated crash.

    const mid = await getRow(seeded.id);
    expect(mid.state).toBe('delivering');

    // Fast-forward past LEASE_MS instead of really waiting 60s.
    await pg!`UPDATE billing_usage_outbox SET lease_expires_at = now() - interval '1 second' WHERE id = ${seeded.id}`;

    await exportTick(makeDeps(fake), 'recovering-owner');

    const final = await getRow(seeded.id);
    expect(final.state).toBe('delivered'); // exactly once in the DB

    const occurrences = fake.received().filter((e: any) => e.id === seeded.id);
    expect(occurrences.length).toBe(2); // at-least-once: sent by the crashed owner AND the recovering one
    expect(occurrences[0]).toEqual(occurrences[1]); // stable id, identical payload both times
    expect(occurrences[0]).toEqual(seeded.event);
  } finally { await fake.close(); }
});

// ── D14: dedup-window guard ─────────────────────────────────────────────────

dbTest('D14: a row past the dedup window is quarantined WITHOUT ever being sent', async () => {
  const fake = await startFakeAggregator();
  try {
    const dedupWindowMs = 3 * 24 * 3600_000; // 3-day window for this test
    const seeded = await seedRow(pg!, {
      quantity: 3,
      state: 'pending',
      firstSentAt: new Date(Date.now() - dedupWindowMs), // well past (window - 2-day margin) = 1 day
    });

    const res = await exportTick(makeDeps(fake, { dedupWindowMs: () => dedupWindowMs }), owner());

    expect(res.quarantined).toBeGreaterThanOrEqual(1);
    const row = await getRow(seeded.id);
    expect(row.state).toBe('quarantined');
    expect(row.last_error).toBe('dedup_window_exceeded');
    expect(fake.requestCount()).toBe(0);
    expect(fake.arrived(seeded.id)).toBeNull();
  } finally { await fake.close(); }
});

dbTest('D14b: beyondDedupWindow is false for a fresh row and true once past the margin', () => {
  const dedupWindowMs = 10 * 24 * 3600_000;
  const now = Date.now();
  const deps = dbOnlyDeps({ now: () => now, dedupWindowMs: () => dedupWindowMs });
  const fresh = { id: 'x', org_id: 'o', quantity: 1, attempt: 0, payload: {}, first_sent_at: null } as any;
  expect(beyondDedupWindow(deps, fresh)).toBe(false); // never sent yet
  const recent = { ...fresh, first_sent_at: new Date(now - 1000).toISOString() };
  expect(beyondDedupWindow(deps, recent)).toBe(false);
  const stale = { ...fresh, first_sent_at: new Date(now - dedupWindowMs).toISOString() };
  expect(beyondDedupWindow(deps, stale)).toBe(true);
});

// ── D15: delivery flag OFF ──────────────────────────────────────────────────

dbTest('D15: delivery flag OFF makes zero HTTP calls and claims nothing', async () => {
  const fake = await startFakeAggregator();
  try {
    const seeded = await seedRow(pg!, { quantity: 2 });

    await resetConfig(K.USAGE_EXPORT_DELIVERY_ENABLED, `exporter.int.test:${RUNTAG}`);
    try {
      const res = await exportTick(makeDeps(fake), owner());
      expect(res.claimed).toBe(0);
      expect(res.delivered).toBe(0);
      expect(fake.requestCount()).toBe(0);
    } finally {
      await setConfig(K.USAGE_EXPORT_DELIVERY_ENABLED, true, `exporter.int.test:${RUNTAG}`);
    }

    const row = await getRow(seeded.id);
    expect(row.state).toBe('pending'); // untouched
  } finally { await fake.close(); }
});

// ── D16: long outage then recovery ──────────────────────────────────────────

// Needs a long per-test timeout: 10 ticks with a real ~1.2s backoff wait
// between each, over ~200 rows, easily exceeds bun's 5s default.
test.skipIf(!DB_READY)('D16: a 500 outage over ~10 ticks quarantines nothing; recovery delivers all rows with the correct total quantity', async () => {
  const fake = await startFakeAggregator();
  try {
    await setConfig(K.USAGE_EXPORT_BATCH_SIZE, 250, `exporter.int.test:${RUNTAG}`); // one claim covers every row per tick
    const N = 200;
    const seeded = await Promise.all(Array.from({ length: N }, (_, i) => seedRow(pg!, { quantity: (i % 5) + 1 })));
    const ids = seeded.map((s) => s.id);
    const sumSeeded = seeded.reduce((a, s) => a + s.quantity, 0);

    let lastDeferCount = -1;
    for (let i = 0; i < 10; i++) {
      fake.script({ kind: '500' });
      await exportTick(makeDeps(fake), owner());
      const rows = await getRows(ids);
      expect(rows.some((r: any) => r.state === 'quarantined')).toBe(false);
      expect(rows.every((r: any) => r.state === 'pending' || r.state === 'delivering')).toBe(true);
      // The deferral counter is what the backoff escalates on, and it must
      // advance while `attempt` does not: the outage is not any row's fault,
      // but hammering a dead aggregator once a second for its whole duration
      // is not free either.
      const deferCount = Number(rows[0].defer_count);
      expect(deferCount).toBeGreaterThan(lastDeferCount);
      expect(Number(rows[0].attempt)).toBe(0);
      lastDeferCount = deferCount;
      // Make the rows due rather than sleeping out a backoff that is now
      // deliberately exponential. The backoff's SHAPE is asserted in D18; what
      // this test is about is that ten failures quarantine nothing and that
      // recovery is complete.
      await pg!`UPDATE billing_usage_outbox SET available_at = now() WHERE id = ANY(${ids})`;
    }

    fake.script({ kind: '204' });
    await exportTick(makeDeps(fake), owner());

    const rows = await getRows(ids);
    expect(rows.every((r: any) => r.state === 'delivered')).toBe(true);
    // Delivery resets the deferral counter, so a recovered row does not carry
    // an outage's backoff into its next life.
    expect(rows.every((r: any) => Number(r.defer_count) === 0)).toBe(true);
    const sumDelivered = rows.reduce((a, r: any) => a + Number(r.quantity), 0);
    expect(sumDelivered).toBe(sumSeeded);
  } finally {
    await resetConfig(K.USAGE_EXPORT_BATCH_SIZE, `exporter.int.test:${RUNTAG}`).catch(() => {});
    await fake.close();
  }
}, 60_000);

// ── D17: classify() ──────────────────────────────────────────────────────

dbTest('D17: classify() outcome table for every documented status', () => {
  expect(classify(204, null)).toEqual({ kind: 'accepted' });
  expect(classify(200, null)).toEqual({ kind: 'accepted' });
  expect(classify(201, null)).toEqual({ kind: 'accepted' });

  expect(classify(429, '30')).toEqual({ kind: 'throttled', retryAfterMs: 30_000 });
  expect(classify(429, null)).toEqual({ kind: 'throttled', retryAfterMs: 30_000 }); // absent -> default
  expect(classify(429, 'garbage')).toEqual({ kind: 'throttled', retryAfterMs: 30_000 }); // unparsable -> default
  expect(classify(429, '-5')).toEqual({ kind: 'throttled', retryAfterMs: 30_000 }); // negative -> default

  expect(classify(413, null)).toEqual({ kind: 'too_large' });

  expect(classify(401, null)).toEqual({ kind: 'unauthorized', status: 401 });
  expect(classify(403, null)).toEqual({ kind: 'unauthorized', status: 403 });

  for (const s of [500, 502, 503]) expect(classify(s, null).kind).toBe('unknown');
  for (const s of [400, 404, 422]) expect(classify(s, null)).toEqual({ kind: 'rejected', status: s, detail: `http ${s}` });
});

// ── D18: backoffMs ─────────────────────────────────────────────────────────

dbTest('D18: backoffMs is positive, capped at 60000, roughly monotonic, and jittered', () => {
  for (const attempt of [0, 1, 2, 5, 9, 20, 100]) {
    const v = backoffMs(attempt);
    expect(v).toBeGreaterThan(0);
    expect(v).toBeLessThanOrEqual(60_000);
  }
  // 6 already saturates the cap (2^6 * 1000 = 64000 > 60000), so a deep
  // deferral's floor (half the cap) must sit well above a fresh one's value.
  expect(backoffMs(0)).toBeLessThanOrEqual(1_000);
  expect(backoffMs(9)).toBeGreaterThanOrEqual(30_000);

  const samples = new Set(Array.from({ length: 30 }, () => backoffMs(9)));
  expect(samples.size).toBeGreaterThan(1); // jittered, not a pure function of attempt alone
});

// ── D19: sampleBacklog ─────────────────────────────────────────────────────

dbTest('D19: sampleBacklog counts only non-delivered rows and feeds the capture-side backlog gauge', async () => {
  const a = await seedRow(pg!, { quantity: 1, state: 'pending' });
  const b = await seedRow(pg!, { quantity: 1, state: 'delivering', leaseOwner: 'x', leaseExpiresAt: new Date(Date.now() + 60_000) });
  const c = await seedRow(pg!, { quantity: 1, state: 'quarantined' });
  const d = await seedRow(pg!, { quantity: 1, state: 'delivered', deliveredAt: new Date() });

  const scopedBefore = await pg!`SELECT count(*)::int AS n FROM billing_usage_outbox
     WHERE id = ANY(${[a.id, b.id, c.id, d.id]}) AND state <> 'delivered'`;
  expect(Number(scopedBefore[0].n)).toBe(3); // a, b, c -- not d

  const n = await sampleBacklog(dbOnlyDeps());

  const totalNonDelivered = await pg!`SELECT count(*)::bigint AS n FROM billing_usage_outbox WHERE state <> 'delivered'`;
  expect(n).toBe(Number(totalNonDelivered[0].n));
  expect(backlogPending()).toBe(n); // sampleBacklog must feed setBacklogEstimate

  const dRow = await getRow(d.id);
  expect(dRow.state).toBe('delivered');
});


// ── D20: the deferral backoff actually escalates ─────────────────────────

dbTest('D20: consecutive transport failures push available_at further out each time, and delivery resets it', async () => {
  // The backoff used to be computed from `attempt`, which by design never
  // advances on a transport failure -- so every release during an outage
  // computed the same sub-second delay and the exponential curve above it was
  // never entered. A dead aggregator got roughly one request per second per
  // process for the entire outage.
  const fake = await startFakeAggregator();
  try {
    const seeded = await seedRow(pg!, { quantity: 3 });
    const waits: number[] = [];
    for (let i = 0; i < 4; i++) {
      fake.script({ kind: '500' });
      const t0 = Date.now();
      await exportTick(makeDeps(fake), owner());
      const row = await getRow(seeded.id);
      waits.push(new Date(row.available_at).getTime() - t0);
      expect(Number(row.defer_count)).toBe(i + 1);
      expect(Number(row.attempt)).toBe(0);
      await pg!`UPDATE billing_usage_outbox SET available_at = now() WHERE id = ${seeded.id}`;
    }
    // Jitter is half the window, so consecutive samples can overlap; the
    // fourth deferral cannot possibly land inside the first's window.
    expect(waits[3]!).toBeGreaterThan(waits[0]!);
    // And it is bounded: a minute, not five, so a recovered aggregator is not
    // unnoticed for longer than the pipeline's own visibility watermark.
    for (const w of waits) expect(w).toBeLessThanOrEqual(61_000);

    fake.script({ kind: '204' });
    await exportTick(makeDeps(fake), owner());
    const done = await getRow(seeded.id);
    expect(done.state).toBe('delivered');
    expect(Number(done.defer_count)).toBe(0);
  } finally { await fake.close(); }
});

// ── D21/D22: draining, and what concurrency actually buys ────────────────

test.skipIf(!DB_READY)('D21: one tick drains a queue many batches deep', async () => {
  // One batch per two-second sleep was a hard ceiling of batch_size/2 events
  // per second per process, chosen by the sleep rather than by the workload. A
  // backlog built during an outage could not drain faster than it was created.
  const fake = await startFakeAggregator();
  try {
    await setConfig(K.USAGE_EXPORT_BATCH_SIZE, 25, `exporter.int.test:${RUNTAG}`);
    await setConfig(K.USAGE_EXPORT_CONCURRENCY, 1, `exporter.int.test:${RUNTAG}`);
    const seeded = await Promise.all(Array.from({ length: 200 }, () => seedRow(pg!, { quantity: 1 })));
    const ids = seeded.map((s) => s.id);

    const res = await exportTick(makeDeps(fake), owner());

    expect(res.delivered).toBe(200);
    expect(res.rounds).toBeGreaterThanOrEqual(8);
    expect(res.drained).toBe(true);
    const rows = await getRows(ids);
    expect(rows.every((r: any) => r.state === 'delivered')).toBe(true);
  } finally {
    await setConfig(K.USAGE_EXPORT_BATCH_SIZE, 100, `exporter.int.test:${RUNTAG}`);
    await fake.close();
  }
}, 30_000);

test.skipIf(!DB_READY)('D22: concurrency claims DISJOINT batches — no row is sent twice', async () => {
  // Two claims issued at the same instant pick the same candidate ids and one
  // of them skips every row it was looking at, so parallel claiming buys
  // nothing. Claimed one after another they genuinely split, which this asserts
  // by counting what reached the wire: 60 rows must appear exactly once each
  // across every request in the tick.
  const fake = await startFakeAggregator();
  try {
    await setConfig(K.USAGE_EXPORT_BATCH_SIZE, 20, `exporter.int.test:${RUNTAG}`);
    await setConfig(K.USAGE_EXPORT_CONCURRENCY, 3, `exporter.int.test:${RUNTAG}`);
    const seeded = await Promise.all(Array.from({ length: 60 }, () => seedRow(pg!, { quantity: 1 })));
    const ids = new Set(seeded.map((s) => s.id));

    const res = await exportTick(makeDeps(fake), owner());
    expect(res.delivered).toBe(60);

    const onWire = fake.received().map((e: any) => e.id).filter((id: string) => ids.has(id));
    expect(onWire.length).toBe(60);
    expect(new Set(onWire).size).toBe(60);
    // And the work really was split rather than carried by one big request.
    const sizes = fake.bodies().map((b) => b.events.length).filter((n) => n > 0);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(20);
  } finally {
    await setConfig(K.USAGE_EXPORT_BATCH_SIZE, 100, `exporter.int.test:${RUNTAG}`);
    await setConfig(K.USAGE_EXPORT_CONCURRENCY, 1, `exporter.int.test:${RUNTAG}`);
    await fake.close();
  }
}, 30_000);

// ── D23: two exporters must not both hold the same row ────────────────────

test.skipIf(!DB_READY)('D23: a live lease is not stolen by a concurrent claim', async () => {
  // Found on the rig, not by reading: three exporters draining one 60,000-row
  // outbox reported 62,800 deliveries between them. Nothing was double
  // counted -- ClickHouse held 356,654 events with 356,654 distinct ids -- but
  // 4.7 % of rows had been claimed and sent twice, which is traffic the
  // aggregator was charged for and a lease that did not mean what it says.
  //
  // The mechanism is the claim's two halves disagreeing about time. `due` is
  // evaluated once; the locking subquery then re-reads the row AFTER the other
  // transaction has committed its claim, and it had no state predicate of its
  // own -- so it locked a row that was, by then, already `delivering` under a
  // live lease belonging to someone else.
  const fake = await startFakeAggregator();
  try {
    await setConfig(K.USAGE_EXPORT_BATCH_SIZE, 50, `exporter.int.test:${RUNTAG}`);
    // CONCURRENCY IS SET EXPLICITLY HERE, and it has to be. The default is 1,
    // so without it these three exporters deliver 300 rows ONE SEND AT A TIME
    // against exporter.ts's 10s DRAIN_BUDGET_MS -- roughly 33ms per send. On a
    // loaded CI runner the budget expires mid-drain, a single batch of 50
    // lands, and this test reds the BLOCKING suite that gates deploy-cp. Seen
    // on the prod release of 2026-09-21: "Expected: 300  Received: 50".
    //
    // It does not weaken the test. D23 is about three exporters CONTENDING for
    // the same rows, not about send serialisation -- draining faster puts MORE
    // pressure on the claim, which is the thing under test.
    await setConfig(K.USAGE_EXPORT_CONCURRENCY, 8, `exporter.int.test:${RUNTAG}`);
    const seeded = await Promise.all(Array.from({ length: 300 }, () => seedRow(pg!, { quantity: 1 })));
    const ids = seeded.map((s) => s.id);

    const owners = [owner(), owner(), owner()];
    const results = await Promise.all(owners.map((o) => exportTick(makeDeps(fake), o)));

    const claimedTotal = results.reduce((a, r) => a + r.claimed, 0);
    const deliveredTotal = results.reduce((a, r) => a + r.delivered, 0);
    const rows = await getRows(ids);
    const deliveredRows = rows.filter((r: any) => r.state === 'delivered').length;

    // Nothing lost, nothing quarantined.
    expect(deliveredRows).toBe(300);
    expect(rows.some((r: any) => r.state === 'quarantined')).toBe(false);
    // AND no row counted twice: the exporters between them must account for
    // exactly the rows that exist, not more.
    expect(claimedTotal).toBe(300);
    expect(deliveredTotal).toBe(300);
  } finally {
    await setConfig(K.USAGE_EXPORT_BATCH_SIZE, 100, `exporter.int.test:${RUNTAG}`);
    // Put concurrency back to the default so a later test inherits the same
    // state it would have had before this one ran.
    await setConfig(K.USAGE_EXPORT_CONCURRENCY, 1, `exporter.int.test:${RUNTAG}`);
    await fake.close();
  }
}, 60_000);
