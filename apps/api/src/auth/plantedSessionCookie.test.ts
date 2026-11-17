// Unit side of auth/plantedSessionCookie.ts: what counts as planted, what is
// stripped, and the Set-Cookie lines that clear the planted copies. The real
// better-auth proof is plantedSessionCookie.int.test.ts.
// Run: bun test src/auth/plantedSessionCookie.test.ts
import { test, expect } from 'bun:test';
import { Hono } from 'hono';
import {
  PLANTED_SESSION_HEADER, cookiePathsFor, expirePlantedSessionCookies, plantedSessionCookies, plantedSessionExpiry,
} from './plantedSessionCookie';

const T = '__Secure-pt.session_token', D = '__Secure-pt.session_data';

test('one session cookie, or none, is not planted', () => {
  expect(plantedSessionCookies(undefined)).toBeNull();
  expect(plantedSessionCookies('')).toBeNull();
  expect(plantedSessionCookies(`${T}=a.sig; ${D}=cache; theme=dark`)).toBeNull();
  expect(plantedSessionCookies('pt.session_token=a; other=1; other=2')).toBeNull(); // a repeated NON-session cookie is not ours to judge
  expect(plantedSessionCookies(`pt.session_token=a; ${T}=b`)).toBeNull();          // two different names
});

test('a session cookie name carried twice strips every session cookie and keeps the rest', () => {
  const p = plantedSessionCookies(`${T}=ATTACKER.sig; theme=dark; ${T}=VICTIM.sig; ${D}=victimcache; ${D}.0=chunk`);
  expect(p).not.toBeNull();
  expect(p!.names.sort()).toEqual([D, `${D}.0`, T].sort());
  expect(p!.stripped).toBe('theme=dark');
  expect(plantedSessionCookies(`${D}=a; ${D}=b`)!.stripped).toBe('');
  expect(plantedSessionCookies(`pt.session_token=a;pt.session_token=b`)!.names).toEqual(['pt.session_token']);
});

test('cookie paths: every prefix at a segment boundary, with and without the slash, never bare /', () => {
  expect(cookiePathsFor('/v1/secrets')).toEqual(['/v1', '/v1/', '/v1/secrets']);
  expect(cookiePathsFor('/api/auth/get-session')).toEqual(['/api', '/api/', '/api/auth', '/api/auth/', '/api/auth/get-session']);
  expect(cookiePathsFor('/')).toEqual([]);
  expect(cookiePathsFor('/' + Array.from({ length: 40 }, (_, i) => `s${i}`).join('/')).filter((p) => !p.endsWith('/')).length).toBe(16);
});

test('expiry: each prefix on the cookie domain, then Path=/ on the domain and host-only, Secure only for prefixed names', () => {
  const lines = expirePlantedSessionCookies([T, 'pt.session_data'], '/v1/secrets', '.platinum.dev', new Set());
  expect(lines).toContain(`${T}=; Path=/v1/secrets; Domain=.platinum.dev; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Secure; HttpOnly; SameSite=Lax`);
  expect(lines).toContain(`${T}=; Path=/; Domain=.platinum.dev; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Secure; HttpOnly; SameSite=Lax`);
  expect(lines).toContain(`${T}=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Secure; HttpOnly; SameSite=Lax`);
  expect(lines).toContain('pt.session_data=; Path=/v1; Domain=.platinum.dev; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Lax');
  expect(lines.length).toBe(2 * (3 + 2));
});

test('a response that sets the session anew (a sign-in) keeps it: no Path=/ expiry for that name', () => {
  const lines = expirePlantedSessionCookies([T, D], '/api/auth/sign-in/email', '.platinum.dev', new Set([T]));
  expect(lines.some((l) => l.startsWith(`${T}=; Path=/;`))).toBe(false);
  expect(lines.some((l) => l.startsWith(`${T}=; Path=/api/auth;`))).toBe(true);
  expect(lines.some((l) => l.startsWith(`${D}=; Path=/;`))).toBe(true);
});

test('middleware: only a marked request gets expiries, appended after the route\'s own cookies', async () => {
  const app = new Hono();
  app.use('*', plantedSessionExpiry(() => '.platinum.dev'));
  app.post('/api/auth/sign-in/email', (c) => {
    c.header('set-cookie', `${T}=FRESH.sig; Path=/; Domain=.platinum.dev; Secure; HttpOnly; SameSite=Lax`, { append: true });
    return c.json({ ok: true });
  });
  app.get('/v1/secrets', (c) => c.json({ error: 'unauthorized' }, 401));

  const clean = await app.request('/v1/secrets');
  expect(clean.headers.getSetCookie()).toEqual([]);

  const marked = await app.request('/v1/secrets', { headers: { [PLANTED_SESSION_HEADER]: `${T},${D}` } });
  expect(marked.status).toBe(401);
  const set = marked.headers.getSetCookie();
  expect(set).toContain(`${T}=; Path=/v1/secrets; Domain=.platinum.dev; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Secure; HttpOnly; SameSite=Lax`);
  expect(set.some((l) => l.startsWith(`${T}=; Path=/; Domain=.platinum.dev;`))).toBe(true);

  const signIn = await app.request('/api/auth/sign-in/email', { method: 'POST', headers: { [PLANTED_SESSION_HEADER]: T } });
  const s2 = signIn.headers.getSetCookie();
  expect(s2[0]).toStartWith(`${T}=FRESH.sig`);
  expect(s2.filter((l) => l.startsWith(`${T}=;`) && l.includes('Path=/;'))).toEqual([]);
});

test('server.ts strips at ingress before the peer header copy, and the expiry middleware is the first app.use', async () => {
  const src = await Bun.file(new URL('../server.ts', import.meta.url)).text();
  const strip = src.indexOf('planted = plantedSessionCookies(req.headers.get(\'cookie\'));');
  expect(strip).toBeGreaterThan(0);
  // The ingress copy the rest of the handler reads is made AFTER the strip.
  const copy = src.indexOf('const headers = new Headers(req.headers);', strip);
  expect(copy - strip).toBeGreaterThan(0);
  expect(copy - strip).toBeLessThan(2000);
  expect(src.lastIndexOf('fetch: automationIngress', strip)).toBeGreaterThan(src.lastIndexOf('const headers = new Headers(req.headers);', strip));
  // Client-sent marker values never survive ingress.
  expect(src.indexOf('headers.delete(PLANTED_SESSION_HEADER);')).toBeGreaterThan(copy);
  const firstUse = src.search(/^app\.use\(/m);
  expect(src.slice(firstUse, firstUse + 80)).toContain('plantedSessionExpiry');
});
