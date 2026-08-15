import { afterEach, expect, test } from 'bun:test';
import { makeClient, resolveClientUrl } from '../src/client';

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

test('client rejects absolute and protocol-relative cross-origin targets', () => {
  for (const path of ['https://evil.example/collect', '//evil.example/collect', 'http://api.example/v1']) {
    expect(() => resolveClientUrl('https://api.example', path)).toThrow('same origin');
  }
});

test('same-origin absolute URLs remain usable', () => {
  expect(resolveClientUrl('https://api.example', 'https://api.example/v1/health').href)
    .toBe('https://api.example/v1/health');
});

test('a rejected origin never receives the bearer', async () => {
  let calls = 0;
  globalThis.fetch = (async () => { calls++; return Response.json({ ok: true }); }) as typeof fetch;
  const client = makeClient({ apiUrl: 'https://api.example', token: 'secret-token' });
  await expect(client.get('https://evil.example/collect')).rejects.toThrow('same origin');
  expect(calls).toBe(0);
});
