import { test, expect } from 'bun:test';
import { EDGE_VERDICT_HEADER, edgeVerdict } from './verdict';
import { readFileSync } from 'node:fs';

test('an edge verdict carries the reason in the contract header, with the status and headers it was given', async () => {
  const r = edgeVerdict('<h1>404</h1>', 404, 'token-required', { 'content-type': 'text/html' });
  expect(r.status).toBe(404);
  expect(r.headers.get(EDGE_VERDICT_HEADER)).toBe('token-required');
  expect(r.headers.get('content-type')).toBe('text/html');
  expect(await r.text()).toBe('<h1>404</h1>');
});

test('every response server.ts generates itself is a verdict — a bare `new Response(` there is a rejection the meter would bill', () => {
  const src = readFileSync(new URL('./server.ts', import.meta.url), 'utf8');
  // The proxied response (status + headers copied from the sandbox) and the WS
  // upgrade failure are the only bare constructions allowed.
  const bare = src.split('\n').filter((l) => /new Response\(/.test(l) && !/status, headers: respHeaders|upgrade failed/.test(l));
  expect(bare, bare.join('\n')).toEqual([]);
});
