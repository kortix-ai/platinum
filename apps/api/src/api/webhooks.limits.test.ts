// A webhook test delivery is a real outbound POST to a URL the caller chose,
// so it is paced; the URL and the event list are bounded.
import { test, expect, beforeEach } from 'bun:test';
import { takeWebhookTest, WEBHOOK_TEST_PACE, webhookPatchBody } from './webhooks';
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
  const create = src.slice(src.indexOf(".post('/'"), src.indexOf(".post('/'") + 600);
  expect(create).toContain('url:    hookUrl');
});
