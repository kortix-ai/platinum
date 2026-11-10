// GET /v1/templates/:id returns buildLogs verbatim, and pip/progress output is
// full of control characters (\r, \x1b, \b, \0). The response is serialized by
// c.json, so every one of them must leave as an escape: a raw U+0000-U+001F in
// the body makes it invalid JSON for jq and strict parsers.
import { test, expect } from 'bun:test';
import { Hono } from 'hono';
import { publicTemplate } from './publicShape';

test('buildLogs with control characters serializes to valid, round-tripping JSON', async () => {
  const logs = 'Collecting x\r 10%\b\b\x1b[32mok\x1b[0m\x00\x1f\nline2\ttab';
  const shaped = publicTemplate({ role: 'admin', orgId: 'o' } as any, { id: 't', orgId: 'o', buildLogs: logs } as any);
  const app = new Hono().get('/t', (c) => c.json(shaped));
  const body = await (await app.request('/t')).text();
  expect(/[\u0000-\u001f]/.test(body)).toBe(false);
  expect(JSON.parse(body).buildLogs).toBe(logs);
});
