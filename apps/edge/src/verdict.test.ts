import { test, expect } from 'bun:test';
import { EDGE_VERDICT_HEADER, edgeVerdict, isEdgeOnlyResponseHeader } from './verdict';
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

test('the verdict header is the edge\'s alone — a sandbox response carrying it is stripped, so an app cannot make its requests free', () => {
  expect(isEdgeOnlyResponseHeader(EDGE_VERDICT_HEADER)).toBe(true);
  expect(isEdgeOnlyResponseHeader('content-type')).toBe(false);
  const src = readFileSync(new URL('./server.ts', import.meta.url), 'utf8');
  // The strip must sit in the upstream-response header copy, before append.
  const i = src.indexOf('isEdgeOnlyResponseHeader(k)'); const j = src.indexOf('respHeaders.append(k, v)');
  expect(i).toBeGreaterThan(0);
  expect(i).toBeLessThan(j);
});

test('a refused post-wake state poll is logged, not swallowed — the 30 s wait that ends in a 404 must say why', () => {
  // dev 2026-09-05: resume → 200, VM up in 778 ms, edge 404 at 30 s; the poll
  // was 403'd on every tick and `if (!r.ok) return null` said nothing.
  const src = readFileSync(new URL('./server.ts', import.meta.url), 'utf8');
  const mod = readFileSync(new URL('./autoResume.ts', import.meta.url), 'utf8');
  const poll = mod.slice(mod.indexOf('async function routeViaCP'), mod.indexOf('async function wakeIfNeeded'));
  expect(poll).toContain('state poll → ${r.status}');
  expect(poll).not.toContain('if (!r.ok) return null;');
});
