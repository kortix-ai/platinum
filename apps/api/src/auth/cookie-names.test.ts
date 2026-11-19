// The preview proxies drop the platform's own cookies before a request reaches
// a guest, and drop a guest Set-Cookie that names one (C1, 2026-10-22). They
// recognise "ours" by better-auth's cookie prefix (apps/edge/src/platformCookies.ts),
// which lives in another package and cannot read this config. This file holds
// the two together: every cookie name the CONFIGURED better-auth instance emits
// — the session cookies and the ones its plugins create — must be recognised.
// Renaming the prefix, or a plugin adding a cookie outside it, turns this red
// instead of silently handing that cookie to every sandbox again.
import { expect, test } from 'bun:test';
import { auth } from './index';
import { isPlatformCookieName, isPlatformSetCookie, PLATFORM_COOKIE_PREFIX } from '../../../edge/src/platformCookies';

test('the configured cookie prefix is the one the preview proxies strip', () => {
  expect(auth.options.advanced?.cookiePrefix).toBe(PLATFORM_COOKIE_PREFIX);
});

test('every cookie better-auth emits here is recognised as a platform cookie', async () => {
  const ctx = await auth.$context;
  const names = [
    ...Object.values(ctx.authCookies).map((c) => c.name),
    // Created on demand by the plugins in use (admin impersonation keeps the
    // ADMIN's session in admin_session; social sign-in keeps oauth_state).
    ctx.createAuthCookie('admin_session').name,
    ctx.createAuthCookie('oauth_state').name,
  ];
  expect(names.length).toBeGreaterThanOrEqual(6);
  for (const name of names) {
    // As the browser sends it, as its cookie-cache chunks, and both under
    // `__Secure-` (production's https base URL) whatever this test env uses.
    for (const n of [name, `${name}.0`, `__Secure-${name.replace(/^__Secure-/, '')}`]) {
      expect(isPlatformCookieName(n), n).toBe(true);
      expect(isPlatformSetCookie(`${n}=v; Domain=.platinum.dev; Path=/`), n).toBe(true);
    }
  }
});
