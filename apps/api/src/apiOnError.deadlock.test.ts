// A deadlock that outlived its in-process retries answers a retryable 503,
// not the generic 500: the transaction rolled back whole, and a host's vold
// (or an SDK) retries a 503 at once instead of logging a server error.
import { expect, test } from 'bun:test';
import { Hono } from 'hono';
import { apiOnError } from './apiOnError';

test('an escaped 40P01 is a 503 with Retry-After; another SQLSTATE is still a 500', async () => {
  const app = new Hono();
  app.onError(apiOnError);
  app.get('/deadlock', () => { throw Object.assign(new Error('deadlock detected'), { code: '40P01' }); });
  app.get('/bug', () => { throw Object.assign(new Error('null value in column "x"'), { code: '23502' }); });
  const r = await app.request('/deadlock');
  expect(r.status).toBe(503);
  expect(r.headers.get('Retry-After')).toBe('1');
  expect(await r.json()).toMatchObject({ code: 'unavailable' });
  expect((await app.request('/bug')).status).toBe(500);
});
