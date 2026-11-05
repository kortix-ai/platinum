// A socket reset escaping a route (read ECONNRESET, write EPIPE) answers the
// retryable 503 a pooler drop gets, not a 500 "unhandled". Prod 2026-11-02
// 15:59:24: a DB connection hung ~54 s, was reset, and GET /v1/volumes/:id and a
// host's meta-flushed answered 500; a host's vold does not retry a 500.
import { expect, test } from 'bun:test';
import { Hono } from 'hono';
import { apiOnError } from './apiOnError';

test('read ECONNRESET and write EPIPE are a 503; a bug that quotes them is still a 500', async () => {
  const app = new Hono();
  app.onError(apiOnError);
  app.get('/reset', () => { throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET', errno: -104, syscall: 'read' }); });
  app.get('/pipe', () => { throw Object.assign(new Error('write EPIPE'), { code: 'EPIPE', errno: -32, syscall: 'write' }); });
  app.get('/closed', () => { throw Object.assign(new Error('write CONNECTION_CLOSED x:6432'), { code: 'CONNECTION_CLOSED' }); });
  app.get('/bug', () => { throw new Error('template build log said: read ECONNRESET'); });
  for (const p of ['/reset', '/pipe', '/closed']) {
    const r = await app.request(p);
    expect(r.status).toBe(503);
    expect(await r.json()).toMatchObject({ code: 'unavailable' });
  }
  expect((await app.request('/bug')).status).toBe(500);
});
