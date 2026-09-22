import { test, expect } from 'bun:test';
import { EDGE_SERVED_HEADER, EDGE_VERDICT_HEADER, appendGuestResponseHeader, edgeVerdict, isEdgeOnlyResponseHeader, stampGuestResponse } from './verdict';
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

test('every response the raw guest forward generates itself is a verdict; only the guest\'s own responses are bare', () => {
  const src = readFileSync(new URL('./rawHttpForward.ts', import.meta.url), 'utf8');
  const all = src.split('\n').filter((l) => /new Response\(/.test(l));
  // Exactly the two guest responses: bodyless and streamed, both stamped first.
  expect(all.map((l) => l.trim())).toEqual([
    'resolve(new Response(null, { status, headers }));',
    'resolve(new Response(stream, { status, headers }));',
  ]);
});

test('reserved edge headers are stripped from guest responses before the edge stamps its own positive proof', () => {
  expect(isEdgeOnlyResponseHeader(EDGE_VERDICT_HEADER)).toBe(true);
  expect(isEdgeOnlyResponseHeader(EDGE_SERVED_HEADER)).toBe(true);
  expect(isEdgeOnlyResponseHeader('content-type')).toBe(false);
  const headers = new Headers();
  appendGuestResponseHeader(headers, 'content-type', 'text/plain');
  appendGuestResponseHeader(headers, EDGE_VERDICT_HEADER, 'token-required');
  appendGuestResponseHeader(headers, EDGE_SERVED_HEADER, '2');
  stampGuestResponse(headers);
  expect(headers.get('content-type')).toBe('text/plain');
  expect(headers.get(EDGE_VERDICT_HEADER)).toBeNull();
  expect(headers.get(EDGE_SERVED_HEADER)).toBe('1');
  const src = readFileSync(new URL('./rawHttpForward.ts', import.meta.url), 'utf8');
  // Guest copying must precede the edge-owned proof stamp in the HTTP path.
  const i = src.indexOf('appendGuestResponseHeader(headers, key, value)'); const j = src.indexOf('stampGuestResponse(headers)');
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
