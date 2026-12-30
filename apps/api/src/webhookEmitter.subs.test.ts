// THE SUBSCRIPTION CACHE CACHES — and a write through the API evicts it.
//
// fireWebhook used to SELECT an org's webhooks on every sandbox state
// transition. Four statements per create/stop/start/delete cycle on the
// us-east trace, each one round trip to the database, for orgs that have no
// webhook at all. These tests pin the two properties that make the cache
// safe to trust: within the TTL the database is asked once (empty results
// included), and invalidateWebhookSubs() forces the next read to the database.
import { test, expect, mock, beforeEach } from 'bun:test';

let executes = 0;
let rows: any[] = [];
mock.module('./db/client', () => ({
  db: { execute: async () => { executes++; return rows; } },
  sql: Object.assign(() => ({}), {}),
  url: 'postgres://mock',
}));

const { enabledSubscriptions, invalidateWebhookSubs, __resetWebhookSubsCacheForTests } = await import('./webhookEmitter');

beforeEach(() => { executes = 0; rows = []; __resetWebhookSubsCacheForTests(); });

test('an org with no webhooks costs one SELECT per TTL, not one per event', async () => {
  expect(await enabledSubscriptions('org_a')).toEqual([]);
  expect(await enabledSubscriptions('org_a')).toEqual([]);
  expect(await enabledSubscriptions('org_a')).toEqual([]);
  expect(executes).toBe(1);
});

test('orgs are cached independently', async () => {
  await enabledSubscriptions('org_a');
  await enabledSubscriptions('org_b');
  await enabledSubscriptions('org_a');
  expect(executes).toBe(2);
});

test('a write through the API evicts: the next read sees the new row', async () => {
  expect(await enabledSubscriptions('org_a')).toEqual([]);
  rows = [{ id: 'wh_1', url: 'https://example.com/h', events: ['*'] }];
  // Still the cached empty set: nothing evicted yet.
  expect(await enabledSubscriptions('org_a')).toEqual([]);
  invalidateWebhookSubs('org_a');
  expect(await enabledSubscriptions('org_a')).toEqual(rows);
  expect(executes).toBe(2);
});

test('a read under way while a write evicts is not kept', async () => {
  const before = enabledSubscriptions('org_a');
  invalidateWebhookSubs('org_a');
  expect(await before).toEqual([]);
  rows = [{ id: 'wh_1', url: 'https://example.com/h', events: ['*'] }];
  expect(await enabledSubscriptions('org_a')).toEqual(rows);
});

test('a database error is not cached', async () => {
  const good = rows;
  mock.module('./db/client', () => ({
    db: { execute: async () => { executes++; throw new Error('boom'); } }, sql: () => ({}), url: 'postgres://mock',
  }));
  const m = await import('./webhookEmitter');
  m.__resetWebhookSubsCacheForTests();
  await expect(m.enabledSubscriptions('org_err')).rejects.toThrow('boom');
  await expect(m.enabledSubscriptions('org_err')).rejects.toThrow('boom');
  expect(executes).toBe(2);
  rows = good;
});
