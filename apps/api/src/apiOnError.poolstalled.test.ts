// A request the request pool refused while stalled (db/acquireDeadline.ts)
// answers a retryable 503 with Retry-After, which a host's commit client
// retries (host-agent cpTransient honours Retry-After), never a 500.
import { expect, test } from 'bun:test';
import { Hono } from 'hono';
import { apiOnError } from './apiOnError';
import { PoolStalledError } from './db/acquireDeadline';

test('a pool-stalled refusal is a 503 with Retry-After', async () => {
  const app = new Hono();
  app.onError(apiOnError);
  app.post('/internal/hosts/h/vol/commits', () => { throw new PoolStalledError(5000); });
  const r = await app.request('/internal/hosts/h/vol/commits', { method: 'POST' });
  expect(r.status).toBe(503);
  expect(Number(r.headers.get('Retry-After'))).toBeGreaterThan(0);
  expect(await r.json()).toMatchObject({ code: 'unavailable' });
});
