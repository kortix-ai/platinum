// A webhook test delivery is a real outbound POST to a URL the caller chose,
// so it is paced; the URL and the event list are bounded.
import { test, expect, beforeEach, describe } from 'bun:test';
import { takeWebhookTest, WEBHOOK_TEST_PACE, takeWebhookRetry, WEBHOOK_RETRY_PACE, webhookPatchBody } from './webhooks';
import { WEBHOOK_EVENTS } from '../webhookEmitter';
import { __resetBucketsForTest } from '../rateLimit';

beforeEach(() => __resetBucketsForTest());
const T0 = 1_900_000_000_000;

test('one webhook: 5 test sends, then one per 10 s', () => {
  for (let i = 0; i < WEBHOOK_TEST_PACE.hook.burst; i++) expect(takeWebhookTest('org_a', 'wh_1', T0).ok).toBe(true);
  const r = takeWebhookTest('org_a', 'wh_1', T0);
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.retryAfterS).toBeGreaterThan(0);
  expect(takeWebhookTest('org_a', 'wh_1', T0 + 10_500).ok).toBe(true);
});

test('one org across many webhooks: 20, then one per 3 s', () => {
  let sent = 0;
  for (let i = 0; i < 40; i++) if (takeWebhookTest('org_b', `wh_${i}`, T0).ok) sent++;
  expect(sent).toBe(WEBHOOK_TEST_PACE.org.burst);
});

test('another org is untouched', () => {
  for (let i = 0; i < 30; i++) takeWebhookTest('org_c', `wh_c${i}`, T0);
  expect(takeWebhookTest('org_d', 'wh_d', T0).ok).toBe(true);
});

test('a URL over 2048 characters and a padded event list are refused', () => {
  expect(webhookPatchBody.safeParse({ url: 'https://example.com/' + 'a'.repeat(2100) }).success).toBe(false);
  expect(webhookPatchBody.safeParse({ url: 'https://example.com/hook' }).success).toBe(true);
  expect(webhookPatchBody.safeParse({ events: Array(WEBHOOK_EVENTS.length + 2).fill('*') }).success).toBe(false);
  expect(webhookPatchBody.safeParse({ events: [...WEBHOOK_EVENTS, '*'] }).success).toBe(true);
});

test('the test route takes the pace before it delivers; admins are not held', async () => {
  const src = await Bun.file(new URL('./webhooks.ts', import.meta.url)).text();
  const route = src.slice(src.indexOf(".post('/:id/test'"));
  expect(route.indexOf('takeWebhookTest(')).toBeGreaterThan(0);
  expect(route.indexOf('takeWebhookTest(')).toBeLessThan(route.indexOf('deliverToHook('));
  expect(route.slice(0, route.indexOf('takeWebhookTest('))).toContain("auth.role !== 'admin'");
  // Replay precedes new-body validation; bound this guard by the create
  // handler, not a byte offset that depended on the old shorter preamble.
  const create = src.slice(src.indexOf(".post('/'"), src.indexOf(".get('/'"));
  expect(create).toContain('url:    hookUrl');
});

test('manual retries, one webhook: 10, then one per 10 s', () => {
  expect(WEBHOOK_RETRY_PACE.hook).toEqual({ ratePerS: 1 / 10, burst: 10 });
  for (let i = 0; i < 10; i++) expect(takeWebhookRetry('org_r', 'wh_r', T0).ok).toBe(true);
  const r = takeWebhookRetry('org_r', 'wh_r', T0);
  expect(r.ok).toBe(false);
  if (!r.ok) expect(r.retryAfterS).toBeGreaterThan(0);
  expect(takeWebhookRetry('org_r', 'wh_r', T0 + 5_000).ok).toBe(false);
  expect(takeWebhookRetry('org_r', 'wh_r', T0 + 10_500).ok).toBe(true);
});

test('manual retries, one org across many webhooks: 60, then one per second (60 a minute)', () => {
  expect(WEBHOOK_RETRY_PACE.org).toEqual({ ratePerS: 1, burst: 60 });
  let sent = 0;
  for (let i = 0; i < 100; i++) if (takeWebhookRetry('org_s', `wh_s${i}`, T0).ok) sent++;
  expect(sent).toBe(60);
  expect(takeWebhookRetry('org_s', 'wh_new', T0).ok).toBe(false);
  expect(takeWebhookRetry('org_s', 'wh_new', T0 + 1_100).ok).toBe(true);
  // Retries and test sends are separate budgets.
  expect(takeWebhookTest('org_s', 'wh_s0', T0).ok).toBe(true);
});

test('the retry route takes the pace after the webhook lookup and before the re-arm; admins are not held', async () => {
  const src = await Bun.file(new URL('./webhooks.ts', import.meta.url)).text();
  const route = src.slice(src.indexOf(".post('/:id/deliveries/:dlvId/retry'"));
  const lookup = route.indexOf("return c.json({ error: 'webhook not found' }, 404)");
  const take = route.indexOf('takeWebhookRetry(');
  expect(lookup).toBeGreaterThan(0);
  expect(take).toBeGreaterThan(lookup);
  expect(take).toBeLessThan(route.indexOf('UPDATE webhook_deliveries'));
  expect(route.slice(lookup, take)).toContain("auth.role !== 'admin'");
});

// Test sends and retries drive the org's signed event stream at a receiver: the
// same owner/admin rule as create, patch and delete, and never an OAuth client.
// A member or an OAuth `*` token re-armed dead-lettered real events before.
describe('test and retry are the owner\'s and admins\' (review 2026-11-16)', () => {
  const app = async () => {
    const { Hono } = await import('hono');
    const { webhooksRoute } = await import('./webhooks');
    return (auth: any) => {
      const a = new Hono<any>();
      a.use('*', async (c: any, next: any) => { c.set('auth', auth); await next(); });
      a.route('/v1/webhooks', webhooksRoute);
      return a;
    };
  };
  test('a member gets 403 before any lookup', async () => {
    const mk = await app();
    const member = mk({ role: 'org', orgId: 'org_m', orgRole: 'member', userId: 'u_m', sessionId: 's_m', scopes: undefined });
    for (const path of ['/v1/webhooks/wh_x/test', '/v1/webhooks/wh_x/deliveries/dlv_x/retry']) {
      const r = await member.request(path, { method: 'POST' });
      expect({ path, status: r.status }).toEqual({ path, status: 403 });
    }
  });
});
