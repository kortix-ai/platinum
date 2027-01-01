// A global-database write the breaker gave up on after a connection had taken it
// (db/breaker.ts deadlineError) answers 500 outcome_unknown: it may have been
// applied, and the 503 a connect timeout gets would tell the caller to send it
// again. The not-sent deadline stays the retryable 503.
import { expect, test } from 'bun:test';
import { Hono } from 'hono';
import { apiOnError } from './apiOnError';

test('a write whose outcome is unknown is a 500 outcome_unknown, never a retryable 503', async () => {
  const app = new Hono();
  app.onError(apiOnError);
  app.get('/unknown', () => {
    throw Object.assign(new Error('global database did not answer within 10000ms after the statement was sent; it was cancelled, but it may have been applied'),
      { code: 'DB_OUTCOME_UNKNOWN', ptCallTimeout: true, ptOutcomeUnknown: true });
  });
  app.get('/not-sent', () => {
    throw Object.assign(new Error('global database did not answer within 10000ms'), { code: 'CONNECT_TIMEOUT', ptCallTimeout: true });
  });
  const r = await app.request('/unknown');
  expect(r.status).toBe(500);
  expect(r.headers.get('Should-Retry')).toBeNull();
  const body = await r.json() as Record<string, unknown>;
  expect(body.code).toBe('outcome_unknown');
  expect(body.retryable).toBeUndefined();
  const n = await app.request('/not-sent');
  expect(n.status).toBe(503);
  expect(await n.json()).toMatchObject({ code: 'unavailable' });
});
