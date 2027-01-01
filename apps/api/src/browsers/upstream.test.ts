// The browser API never answers 502 or 504 (upstream.ts): the edge swaps those bodies for its own page.
import { expect, test } from 'bun:test';
import { BrowserError } from './service';
import { upstreamRetryHint } from './upstream';

test('a refusal raised as 502 or 504 answers 500 with its code, marked upstream; any other status is its own', () => {
  for (const s of [502, 504]) {
    const e = new BrowserError(s, 'proxy_exit_country_mismatch', 'no exit in the country');
    expect([e.status, e.code, e.upstream]).toEqual([500, 'proxy_exit_country_mismatch', true]);
  }
  for (const s of [400, 404, 409, 429, 500, 503]) expect([new BrowserError(s, 'x', 'y').status, new BrowserError(s, 'x', 'y').upstream]).toEqual([s, false]);
});

test('an idempotent request keeps the SDKs\' retry of a 502/504 (Should-Retry: true); a POST gets no hint, as before', () => {
  const headers = (method: string, e: BrowserError) => {
    const h: Record<string, string> = {};
    upstreamRetryHint({ req: { method }, header: (k, v) => { h[k] = v; } }, e);
    return h;
  };
  const up = new BrowserError(502, 'browser_files_failed', 'guest unreachable');
  for (const m of ['GET', 'HEAD', 'OPTIONS', 'DELETE', 'get']) expect(headers(m, up)).toEqual({ 'Should-Retry': 'true' });
  for (const m of ['POST', 'PUT', 'PATCH']) expect(headers(m, up)).toEqual({});
  expect(headers('GET', new BrowserError(500, 'browser_init_failed', 'x'))).toEqual({});
});
