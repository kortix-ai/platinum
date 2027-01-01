// One org's slow receivers do not hold every other org's webhook retries.
//
// Before: a retry cycle claimed up to 100 due rows oldest first and delivered
// them one after another, each up to 5 s, and the DNS lookup ran outside that
// 5 s deadline. One org with tarpit hooks (or manual retries that kept its rows
// at the front) delayed every org's retries for minutes per cycle. Now the
// claim takes at most 5 rows per org, the cycle delivers 16 at a time, and the
// lookup ends with the deadline.
//
// The database is mocked: the claim's SQL is pinned by shape here, and run
// against Postgres by webhookEmitter.fence.int.test.ts and
// webhookEmitter.fairclaim.int.test.ts.
// Run: `bun test src/webhookEmitter.retryfair.test.ts`
import { test, expect, mock, afterAll, beforeEach } from 'bun:test';
import { PgDialect } from 'drizzle-orm/pg-core';

process.env.PT_WEBHOOK_ALLOW_PRIVATE = '1';   // read at module load: loopback receiver

const dialect = new PgDialect();
const statements: Array<{ sql: string; params: unknown[] }> = [];
let claim: any[] = [];
let hooks: any[] = [];
mock.module('./db/client', () => ({
  db: {
    execute: async (q: any) => {
      const r = dialect.sqlToQuery(q);
      statements.push(r);
      return /row_number\(\)/.test(r.sql) ? claim : [];
    },
    select: () => ({ from: () => ({ where: async () => hooks }) }),
  },
  url: 'postgres://mock',
}));
const outcomes: Array<{ id: string; to: string; at: number }> = [];
mock.module('./webhookDeliveryState', () => ({
  recordDeliveryOutcome: async (fence: { id: string }, to: string) => { outcomes.push({ id: fence.id, to, at: performance.now() }); return true; },
}));

const emitter = await import('./webhookEmitter');

let inFlight = 0;
let maxInFlight = 0;
const srv = Bun.serve({
  hostname: '127.0.0.1', port: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      if (path === '/tarpit') await Bun.sleep(1_500);
      if (path === '/hold') await Bun.sleep(150);
      return new Response('ok');
    } finally { inFlight--; }
  },
});
afterAll(() => { srv.stop(true); emitter.__setDnsLookupForTests(null); emitter.__setRequestTimeoutForTests(null); });

const hook = (id: string, orgId: string, path: string) =>
  ({ id, orgId, url: `http://127.0.0.1:${srv.port}${path}`, secret: 'retry-fair-secret-00001', secretEnc: null, enabled: true });
const row = (id: string, orgId: string, webhookId: string) =>
  ({ id, webhook_id: webhookId, org_id: orgId, event: 'ping', payload: {}, attempt: 1, lease: '2026-11-15 00:00:00.123456+00' });

beforeEach(() => { statements.length = 0; outcomes.length = 0; claim = []; hooks = []; inFlight = 0; maxInFlight = 0; });

test('the claim ranks each org\'s due rows and takes at most 5 per org, 100 in all, under the same lock and lease', async () => {
  await emitter.__retryDueOnceForTests();
  const q = statements.find((s) => /row_number\(\)/.test(s.sql));
  expect(q).toBeDefined();
  const s = q!.sql.replace(/\s+/g, ' ');
  // The lease is the only thing a claim writes.
  expect(s).toContain('UPDATE "webhook_deliveries" SET next_retry_at = now() + $1::interval WHERE id IN (');
  expect(q!.params).toEqual(['60 seconds']);
  // The fair share: a per-org rank over the due rows, manual retries first,
  // then round robin across the org's hooks (each hook's oldest first), so one
  // hook's backlog cannot take every slot of its org.
  expect(emitter.MANUAL_RETRY_TAG).toBe(' [manual retry]');
  const manualFirst = "(error_message LIKE '% [manual retry]') IS TRUE DESC";
  expect(s).toContain('row_number() OVER (PARTITION BY webhook_id ORDER BY next_retry_at ASC, id ASC) AS hook_rank');
  expect(s).toContain(`row_number() OVER (PARTITION BY org_id ORDER BY ${manualFirst}, hook_rank ASC, next_retry_at ASC, id ASC) AS org_rank`);
  expect(s).toContain('WHERE ranked.org_rank <= 5 )');
  // Lock level: re-checks due, manual retries then oldest first, the cycle cap, skips other claimers' rows.
  expect(s).toContain(`) AND status = 'failed' AND next_retry_at IS NOT NULL AND next_retry_at <= now() ORDER BY ${manualFirst}, next_retry_at ASC LIMIT 100 FOR UPDATE SKIP LOCKED )`);
  // Both the ranking and the lock level select only due failed rows.
  expect(s.match(/status = 'failed' AND next_retry_at IS NOT NULL AND next_retry_at <= now\(\)/g)?.length).toBe(2);
  // FOR UPDATE is not on the window function's level (Postgres refuses that).
  const lockLevel = s.slice(s.indexOf(') ranked'));
  expect(lockLevel).toContain('FOR UPDATE SKIP LOCKED');
  expect(lockLevel).not.toContain('row_number');
  expect(s).toContain('RETURNING id, webhook_id, org_id, event, payload, attempt, next_retry_at::text AS lease');
  expect(emitter.RETRY_PER_ORG_PER_CYCLE).toBe(5);
  expect(emitter.RETRY_CYCLE_MAX).toBe(100);
});

test('an org whose receiver tarpits does not delay another org\'s delivery in the same cycle', async () => {
  hooks = [hook('wh_slow', 'org_slow', '/tarpit'), hook('wh_fast', 'org_fast', '/fast')];
  // The slow org's five rows are claimed first; the other org's one row last.
  claim = [
    ...Array.from({ length: 5 }, (_, i) => row(`whd_slow_${i}`, 'org_slow', 'wh_slow')),
    row('whd_fast', 'org_fast', 'wh_fast'),
  ];
  const t0 = performance.now();
  await emitter.__retryDueOnceForTests();
  const fast = outcomes.find((o) => o.id === 'whd_fast')!;
  const slow = outcomes.filter((o) => o.id.startsWith('whd_slow_'));
  expect(fast.to).toBe('success');
  expect(slow.map((o) => o.to)).toEqual(Array(5).fill('success'));
  // Delivered one at a time, the fast row waited 5 x 1.5 s.
  expect(fast.at - t0).toBeLessThan(1_000);
  expect(Math.min(...slow.map((o) => o.at - t0))).toBeGreaterThanOrEqual(1_400);
  expect(fast.at).toBeLessThan(Math.min(...slow.map((o) => o.at)));
}, 20_000);

test('a cycle runs at most 16 deliveries at once and still delivers every claimed row', async () => {
  hooks = Array.from({ length: 8 }, (_, o) => hook(`wh_${o}`, `org_${o}`, '/hold'));
  claim = Array.from({ length: 40 }, (_, i) => row(`whd_${i}`, `org_${i % 8}`, `wh_${i % 8}`));
  const t0 = performance.now();
  await emitter.__retryDueOnceForTests();
  expect(maxInFlight).toBe(16);
  expect(outcomes.length).toBe(40);
  expect(new Set(outcomes.map((o) => o.id)).size).toBe(40);
  expect(outcomes.every((o) => o.to === 'success')).toBe(true);
  // 40 rows / 16 lanes = 3 rounds of 150 ms; one at a time it was 6 s.
  expect(performance.now() - t0).toBeGreaterThanOrEqual(400);
  expect(performance.now() - t0).toBeLessThan(3_000);
}, 20_000);

test('a deleted or disabled hook is dead-lettered without a request, as before', async () => {
  hooks = [{ ...hook('wh_off', 'org_a', '/fast'), enabled: false }];
  claim = [row('whd_gone', 'org_a', 'wh_gone'), row('whd_off', 'org_a', 'wh_off')];
  await emitter.__retryDueOnceForTests();
  expect(outcomes.map((o) => [o.id, o.to]).sort()).toEqual([['whd_gone', 'dead_letter'], ['whd_off', 'dead_letter']]);
  expect(maxInFlight).toBe(0);
});

test('a lookup that never answers ends with the delivery deadline', async () => {
  let asked = '';
  emitter.__setDnsLookupForTests((host) => { asked = host; return new Promise(() => {}); });
  emitter.__setRequestTimeoutForTests(300);
  try {
    const t0 = performance.now();
    const r = await emitter.__deliverForTests('wh_dns', 'whd_dns', 'https://tarpit-dns.example/hook', 'retry-fair-secret-00001', 'ping', '{}');
    const ms = performance.now() - t0;
    expect(asked).toBe('tarpit-dns.example');
    expect(r).toEqual({ ok: false, code: null, body: '', err: 'timeout after 300ms' });
    expect(ms).toBeGreaterThanOrEqual(290);
    expect(ms).toBeLessThan(1_500);
  } finally {
    emitter.__setDnsLookupForTests(null);
    emitter.__setRequestTimeoutForTests(null);
  }
});

test('a lookup that answers in time is used as before', async () => {
  emitter.__setDnsLookupForTests(async () => [{ address: '127.0.0.1' }]);
  try {
    // ALLOW_PRIVATE skips pinning, so the request itself still dials the literal.
    const r = await emitter.__deliverForTests('wh_ok', 'whd_ok', `http://127.0.0.1:${srv.port}/fast`, 'retry-fair-secret-00001', 'ping', '{}');
    expect(r.ok).toBe(true);
    const addrs = await emitter.assertDeliverableUrl('https://resolves.example/hook');
    expect(addrs).toEqual(['127.0.0.1']);
  } finally {
    emitter.__setDnsLookupForTests(null);
  }
});
