import { afterAll, beforeAll, expect } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { inArray } from 'drizzle-orm';
import type { AuthCtx } from '../auth';
import type { AdminUserAgentsPage } from '../adminUserAgents';
import { url } from '../db/client';
import { dbGlobal, GLOBAL_DB_IS_SEPARATE } from '../db/global';
import { userAgents } from '../db/schema';
import { DB_READY, dbTest, isDisposableTestDatabaseUrl } from '../test/integration';
import { z } from 'zod';
import { adminUserAgentsRoute } from './adminUserAgents';

// Only owned synthetic rows are selected or removed. The fixed timestamps make
// every page boundary deterministic, including a large set of tied last_seen.
const fixture = `AdminUserAgentFixture-${randomUUID()}`;
const firstSeen = new Date('2026-10-31T12:00:00.000Z');
const lastSeen = new Date('2026-11-05T12:00:00.000Z');
const long = `${fixture} Bot/1.0 (${'opaque '.repeat(10_000)}contact: Operator+Admin@Example.COM)`;
const differentCase = long.toLowerCase();
const special = "%_\\[.*]'+?";
const ordinary = `${fixture} Mozilla/5.0 (ordinary opaque client)`;
const rawValues = [
  ordinary,
  long,
  differentCase,
  `${fixture} Literal/${special}`,
  // Would also match an unescaped SQL LIKE pattern containing %_.
  `${fixture} Literal/AB\\[.*]'+?`,
  `${fixture} not-an-email@localhost`,
  `${fixture} contact: owner@sub.example.org`,
  ...Array.from({ length: 101 }, (_, index) => `${fixture} Opaque/${String(index).padStart(3, '0')}`),
];
const fingerprintOf = (raw: string) => createHash('sha256').update(raw).digest('hex');
const rows = rawValues.map((rawUserAgent) => ({
  fingerprint: fingerprintOf(rawUserAgent),
  rawUserAgent,
  firstSeen,
  lastSeen,
  observationCount: rawUserAgent === long ? 9007199254740993n : 1n,
}));
const older = {
  fingerprint: fingerprintOf(`${fixture} Older/1.0`),
  rawUserAgent: `${fixture} Older/1.0`,
  firstSeen,
  lastSeen: new Date('2026-11-01T12:00:00.000Z'),
  observationCount: 2n,
};
const fingerprints = [...rows.map((row) => row.fingerprint), older.fingerprint];
const expectedOrder = [...rows.map((row) => row.fingerprint).sort().reverse(), older.fingerprint];
const disposable = isDisposableTestDatabaseUrl(url) && !GLOBAL_DB_IS_SEPARATE;
const app = new Hono<{ Variables: { auth: AuthCtx } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'admin', userId: 'usr_admin_test', orgId: 'org_test', apiKeyId: null });
  await next();
});
app.route('/internal/admin', adminUserAgentsRoute);

const pageSchema = z.object({
  rows: z.array(z.object({
    fingerprint: z.string(),
    rawUserAgent: z.string(),
    firstSeen: z.string().datetime(),
    lastSeen: z.string().datetime(),
    observationCount: z.string().regex(/^[0-9]+$/),
  })),
  offset: z.number().int().nonnegative(),
  limit: z.number().int().positive(),
  has_more: z.boolean(),
  total: z.number().int().nonnegative(),
  total_exact: z.literal(false),
});

async function page(params: Record<string, string> = {}): Promise<AdminUserAgentsPage> {
  const query = new URLSearchParams({ q: fixture, ...params });
  const response = await app.request(`/internal/admin/user-agents.json?${query}`);
  expect(response.status).toBe(200);
  return pageSchema.parse(await response.json());
}

beforeAll(async () => {
  if (!DB_READY) return;
  expect(disposable).toBe(true);
  await dbGlobal.insert(userAgents).values([...rows, older]);
});
afterAll(async () => {
  if (DB_READY && disposable) await dbGlobal.delete(userAgents).where(inArray(userAgents.fingerprint, fingerprints));
});

dbTest('default all-header listing includes ordinary values; email=0 is identical', async () => {
  const all = await page({ q: ordinary });
  expect(all.rows.map((row) => row.rawUserAgent)).toEqual([ordinary]);
  expect(all.limit).toBe(50);
  expect(all.offset).toBe(0);
  expect(all.has_more).toBe(false);
  expect(all.total).toBe(1);
  expect(all.total_exact).toBe(false);
  expect(await page({ q: ordinary, email: '0' })).toEqual(all);
  expect((await page({ q: ordinary, email: '1' })).rows).toEqual([]);
});

dbTest('full long case-distinct headers and bigint counts survive JSON without truncation or rounding', async () => {
  const result = await page({ q: `${fixture.toUpperCase()} BOT/1.0 (` });
  expect(result.rows).toHaveLength(2);
  const exact = result.rows.find((row) => row.fingerprint === fingerprintOf(long));
  expect(exact).toEqual({
    fingerprint: fingerprintOf(long), rawUserAgent: long,
    firstSeen: firstSeen.toISOString(), lastSeen: lastSeen.toISOString(),
    observationCount: '9007199254740993',
  });
  expect(result.rows.find((row) => row.fingerprint === fingerprintOf(differentCase))?.rawUserAgent).toBe(differentCase);
});

dbTest('email-only is an optional fixed read filter, combined with literal case-insensitive search', async () => {
  const emails = await page({ email: '1', limit: '100' });
  expect(emails.rows.map((row) => row.rawUserAgent).sort()).toEqual([
    long, differentCase, `${fixture} contact: owner@sub.example.org`,
  ].sort());
  expect(emails.total).toBe(3);
  expect(emails.total_exact).toBe(false);
  expect(emails.has_more).toBe(false);
  expect((await page({ email: '1', q: `${fixture.toUpperCase()} CONTACT:` })).rows.map((row) => row.rawUserAgent))
    .toEqual([`${fixture} contact: owner@sub.example.org`]);
});

dbTest('wildcards, backslashes, regex syntax, quotes and whitespace are literal substring text', async () => {
  for (let length = 1; length <= special.length; length++) {
    const exact = await page({ q: `${fixture} Literal/${special.slice(0, length)}` });
    expect(exact.rows.map((row) => row.rawUserAgent)).toEqual([`${fixture} Literal/${special}`]);
  }
  expect((await page({ q: `${fixture} Literal/.*` })).rows).toEqual([]);
  expect((await page({ q: ` ${ordinary} ` })).rows).toEqual([]);
});

dbTest('limit-plus-one pages retain a stable fingerprint tie-breaker and lower-bound totals', async () => {
  const walked: string[] = [];
  for (let offset = 0; offset < expectedOrder.length; offset += 7) {
    const result = await page({ limit: '7', offset: String(offset) });
    expect(result.rows.map((row) => row.fingerprint)).toEqual(expectedOrder.slice(offset, offset + 7));
    expect(result.has_more).toBe(offset + 7 < expectedOrder.length);
    expect(result.total).toBe(offset + result.rows.length + (result.has_more ? 1 : 0));
    expect(result.total_exact).toBe(false);
    walked.push(...result.rows.map((row) => row.fingerprint));
  }
  expect(walked).toEqual(expectedOrder);
  expect(new Set(walked).size).toBe(expectedOrder.length);
  const exhausted = await page({ offset: '1000' });
  expect(exhausted.rows).toEqual([]);
  expect(exhausted.has_more).toBe(false);
  expect(exhausted.total).toBe(1000);
  expect(exhausted.total_exact).toBe(false);
});

dbTest('paging defaults and caps never allow malformed input to unbound the page', async () => {
  const defaultPage = await page();
  expect(defaultPage.rows).toHaveLength(50);
  expect(defaultPage.has_more).toBe(true);
  expect(defaultPage.total).toBe(51);
  const capped = await page({ limit: '100000' });
  expect(capped.limit).toBe(100);
  expect(capped.rows).toHaveLength(100);
  expect(capped.has_more).toBe(true);
  for (const limit of ['NaN', 'Infinity', '1.5', '2junk', '']) {
    const result = await page({ limit, offset: 'invalid' });
    expect(result.limit).toBe(50);
    expect(result.offset).toBe(0);
    expect(result.rows).toHaveLength(50);
  }
  expect((await page({ limit: '-1', offset: '-8' })).limit).toBe(1);
  expect((await page({ limit: '-1', offset: '-8' })).offset).toBe(0);
});
