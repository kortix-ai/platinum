import { expect, test } from 'bun:test';
import { makeClient, rateLimitWaitMs, RATE_LIMIT_RETRIES } from '../src/client';

// The org rate limiter refuses before running anything, so the CLI retries a 429 like the SDKs do
// (2026-11-17: `pt sandbox exec` failed the lane's own-clients check on "429 too many write requests").
function scripted(statuses: number[], headers: Record<string, string> = {}) {
  const calls: { method?: string; body?: unknown }[] = [];
  const waits: number[] = [];
  const client = makeClient({
    apiUrl: 'http://test',
    token: 'token',
    sleep: async (ms) => { waits.push(ms); },
    fetch: (async (_url: any, init: any) => {
      calls.push({ method: init?.method, body: init?.body });
      const status = statuses.shift() ?? 200;
      const body = status === 429 ? { error: 'too many write requests for this org (20/s sustained)', code: 'rate_limited' } : { ok: true };
      return new Response(JSON.stringify(body), { status, headers: status === 429 ? headers : {} });
    }) as typeof fetch,
  });
  return { client, calls, waits };
}

test('a 429 then success: the write is sent again and the caller sees the success', async () => {
  const { client, calls, waits } = scripted([429, 429, 200]);
  expect(await client.post('/v1/sandboxes/sbx_1/exec', { cmd: 'true' })).toEqual({ ok: true });
  expect(calls.length).toBe(3);
  expect(calls.every((c) => c.method === 'POST' && c.body === JSON.stringify({ cmd: 'true' }))).toBe(true);
  expect(waits).toEqual([500, 1000]);
});

test('Retry-After sets the wait, capped at 10 s', async () => {
  const { client, waits } = scripted([429, 200], { 'retry-after': '2' });
  await client.get('/v1/sandboxes');
  expect(waits).toEqual([2000]);
  expect(rateLimitWaitMs(1, '120')).toBe(10_000);
  expect(rateLimitWaitMs(1, 'soon')).toBe(500);
});

test('still 429 after the retries: the caller gets the rate_limited error', async () => {
  const { client, calls } = scripted(Array(RATE_LIMIT_RETRIES + 1).fill(429));
  await expect(client.post('/v1/sandboxes/sbx_1/exec', {})).rejects.toMatchObject({ status: 429, code: 'rate_limited' });
  expect(calls.length).toBe(RATE_LIMIT_RETRIES + 1);
});

test('other errors are not retried', async () => {
  const { client, calls } = scripted([500]);
  await expect(client.get('/v1/sandboxes')).rejects.toMatchObject({ status: 500 });
  expect(calls.length).toBe(1);
});
