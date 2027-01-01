// The guarded save's judgement (profiles.ts checkSaveGuard, cookieFor): which cookies count for an
// origin, and when a captured jar may replace a profile. The whole save, refusal and untouched
// profile included, runs in startUrlGuardedSave.int.test.ts.

import { expect, test } from 'bun:test';
import { checkSaveGuard, cookieFor, type StorageState } from './profiles';

type Cookie = StorageState['cookies'][number];
const c = (domain: string, more: Partial<Cookie> = {}): Cookie =>
  ({ name: 'n', value: 'v', domain, path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax', ...more });
const NOW = 1_800_000_000;

test('a cookie counts for an origin it would be sent to: host-only exactly, a domain cookie on the domain and below', () => {
  expect(cookieFor(c('app.example.com'), 'https://app.example.com', NOW)).toBe(true);
  expect(cookieFor(c('app.example.com'), 'https://www.app.example.com', NOW)).toBe(false);
  expect(cookieFor(c('app.example.com'), 'https://example.com', NOW)).toBe(false);
  expect(cookieFor(c('.example.com'), 'https://example.com', NOW)).toBe(true);
  expect(cookieFor(c('.example.com'), 'https://a.b.example.com:8443', NOW)).toBe(true);
  expect(cookieFor(c('.example.com'), 'https://badexample.com', NOW)).toBe(false);
  expect(cookieFor(c('.Example.COM'), 'https://App.Example.com', NOW)).toBe(true);
  expect(cookieFor(c('127.0.0.1'), 'http://127.0.0.1:8080', NOW)).toBe(true);
  // Ports do not part cookies.
  expect(cookieFor(c('app.example.com'), 'https://app.example.com:444', NOW)).toBe(true);
});

test('a Secure cookie counts only over https, and an expired one never', () => {
  expect(cookieFor(c('app.example.com', { secure: true }), 'http://app.example.com', NOW)).toBe(false);
  expect(cookieFor(c('app.example.com', { secure: true }), 'https://app.example.com', NOW)).toBe(true);
  expect(cookieFor(c('app.example.com', { expires: NOW - 1 }), 'https://app.example.com', NOW)).toBe(false);
  expect(cookieFor(c('app.example.com', { expires: NOW + 60 }), 'https://app.example.com', NOW)).toBe(true);
  // A session cookie has no expiry.
  expect(cookieFor(c('app.example.com', { expires: -1 }), 'https://app.example.com', NOW)).toBe(true);
});

test('require_origins: each origin needs min_cookies (default 1); min_cookies alone counts the whole jar; no guard always passes', () => {
  const jar = (...cookies: Cookie[]): StorageState => ({ cookies, origins: [] });
  const signedIn = jar(c('app.example.com', { name: 'sid', secure: true }), c('.example.com', { name: 'pref' }), c('other.test'));
  const signedOut = jar(c('.example.com', { name: 'pref' }));
  const empty = jar();

  expect(checkSaveGuard(empty, {}, NOW)).toEqual({ ok: true, missing: [] });
  expect(checkSaveGuard(signedIn, { require_origins: ['https://app.example.com', 'https://other.test'] }, NOW)).toEqual({ ok: true, missing: [] });
  expect(checkSaveGuard(empty, { require_origins: ['https://app.example.com'] }, NOW)).toEqual({ ok: false, missing: ['https://app.example.com'] });
  // Only the origins that fall short are named.
  expect(checkSaveGuard(signedOut, { require_origins: ['https://app.example.com', 'https://other.test'] }, NOW))
    .toEqual({ ok: false, missing: ['https://other.test'] });
  // A preference cookie left after a sign-out passes the origin; min_cookies 2 tells the two jars apart.
  expect(checkSaveGuard(signedOut, { require_origins: ['https://app.example.com'] }, NOW).ok).toBe(true);
  expect(checkSaveGuard(signedOut, { require_origins: ['https://app.example.com'], min_cookies: 2 }, NOW))
    .toEqual({ ok: false, missing: ['https://app.example.com'] });
  expect(checkSaveGuard(signedIn, { require_origins: ['https://app.example.com'], min_cookies: 2 }, NOW).ok).toBe(true);
  // min_cookies alone: the whole jar.
  expect(checkSaveGuard(signedIn, { min_cookies: 3 }, NOW)).toEqual({ ok: true, missing: [] });
  expect(checkSaveGuard(signedIn, { min_cookies: 4 }, NOW)).toEqual({ ok: false, missing: [] });
});
