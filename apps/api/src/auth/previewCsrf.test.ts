// A state-changing /v1 request from a sandbox preview page is refused; every
// other caller is untouched.

import { describe, it, expect } from 'bun:test';
import { isPreviewCsrf, isPreviewTerminalHijack } from './previewCsrf';

const env = { PT_SBX_DOMAIN: 'sbx.platinum.dev' } as NodeJS.ProcessEnv;
const h = (o: Record<string, string>) => new Headers(o);

const PREVIEWS = [
  'https://8080-01m1qfw4jz4xamczfzymqj9vem.eu-west.sbx.platinum.dev',
  'https://3000-abc.sbx.platinum.dev',
  'https://myapp.apps.sbx.platinum.dev',
  'https://49983-sbx1.e2b.sbx.platinum.dev',
  'https://8080-x.eu-west.sbx-dev.platinum.dev',     // another lane's preview: same site as this API too
  'https://8080-x.us-east.sbx-staging.platinum.dev',
];

describe('isPreviewCsrf', () => {
  for (const origin of PREVIEWS) {
    it(`refuses a POST from ${new URL(origin).hostname}`, () => {
      expect(isPreviewCsrf('POST', h({ origin }), env)).toBe(true);
    });
  }

  it('refuses every unsafe method, by Origin or by Referer', () => {
    for (const m of ['POST', 'PUT', 'PATCH', 'DELETE', 'post']) {
      expect(isPreviewCsrf(m, h({ origin: PREVIEWS[0] }), env)).toBe(true);
    }
    expect(isPreviewCsrf('POST', h({ referer: `${PREVIEWS[1]}/settings` }), env)).toBe(true);
  });

  it('refuses even with a bearer header (a preview page cannot send one without a preflight the API never grants)', () => {
    expect(isPreviewCsrf('POST', h({ origin: PREVIEWS[0], authorization: 'Bearer pt_live_x' }), env)).toBe(true);
  });

  it('leaves safe methods from a preview alone', () => {
    for (const m of ['GET', 'HEAD', 'OPTIONS']) expect(isPreviewCsrf(m, h({ origin: PREVIEWS[0] }), env)).toBe(false);
  });

  it('leaves the dashboard, the API itself and non-browser callers alone', () => {
    for (const origin of ['https://platinum.dev', 'https://dev.platinum.dev', 'https://staging.platinum.dev',
      'https://api.platinum.dev', 'https://www.platinum.dev']) {
      expect(isPreviewCsrf('POST', h({ origin }), env)).toBe(false);
    }
    expect(isPreviewCsrf('POST', h({}), env)).toBe(false);                       // CLI, SDK, server-side sandbox code
    expect(isPreviewCsrf('POST', h({ referer: '/relative' }), env)).toBe(false);
    expect(isPreviewCsrf('POST', h({ origin: 'null' }), env)).toBe(false);       // no cookie: nothing to ride
  });

  const first = () => ['https://dev.platinum.dev'];
  const cookie = 'pt.session_token=abc.sig';

  it('refuses a cookie-authenticated POST with an opaque Origin (no-referrer fetch, sandboxed iframe)', () => {
    expect(isPreviewCsrf('POST', h({ origin: 'null', cookie }), env, first)).toBe(true);
    expect(isPreviewCsrf('POST', h({ origin: 'null', cookie, 'sec-fetch-site': 'same-site' }), env, first)).toBe(true);
    expect(isPreviewCsrf('DELETE', h({ origin: 'NULL', cookie }), env, first)).toBe(true);
  });

  it('refuses a cookie-authenticated POST the browser marks same-site or cross-site from a non-first-party origin', () => {
    expect(isPreviewCsrf('POST', h({ cookie, 'sec-fetch-site': 'same-site' }), env, first)).toBe(true);
    expect(isPreviewCsrf('POST', h({ origin: 'https://other.platinum.dev', cookie, 'sec-fetch-site': 'same-site' }), env, first)).toBe(true);
    expect(isPreviewCsrf('POST', h({ origin: 'https://evil.example', cookie, 'sec-fetch-site': 'cross-site' }), env, first)).toBe(true);
  });

  it('keeps the dashboard (same-origin rewrite or a first-party origin), bearer callers and server-side callers', () => {
    // apps/web rewrites /v1 through its own origin: the browser marks it same-origin.
    expect(isPreviewCsrf('POST', h({ origin: 'https://platinum.dev', cookie, 'sec-fetch-site': 'same-origin' }), env, first)).toBe(false);
    expect(isPreviewCsrf('POST', h({ origin: 'https://dev.platinum.dev', cookie, 'sec-fetch-site': 'same-site' }), env, first)).toBe(false);
    expect(isPreviewCsrf('POST', h({ origin: 'null', authorization: 'Bearer pt_live_x', cookie }), env, first)).toBe(false);
    expect(isPreviewCsrf('POST', h({ cookie }), env, first)).toBe(false);          // SSR forwarding the cookie
    expect(isPreviewCsrf('GET', h({ origin: 'null', cookie, 'sec-fetch-site': 'same-site' }), env, first)).toBe(false);
  });
});

describe('isPreviewTerminalHijack', () => {
  const cookie = 'pt.session_token=abc.sig';
  it('refuses a cookie-authenticated upgrade from a preview or an opaque origin', () => {
    expect(isPreviewTerminalHijack(h({ origin: PREVIEWS[0], cookie }), env)).toBe(true);
    expect(isPreviewTerminalHijack(h({ origin: 'null', cookie }), env)).toBe(true);
  });
  it('keeps the dashboard, bearer callers and non-browser callers', () => {
    expect(isPreviewTerminalHijack(h({ origin: 'https://dev.platinum.dev', cookie }), env)).toBe(false);
    expect(isPreviewTerminalHijack(h({ origin: PREVIEWS[0], authorization: 'Bearer pt_live_x' }), env)).toBe(false);
    expect(isPreviewTerminalHijack(h({ cookie }), env)).toBe(false);
    expect(isPreviewTerminalHijack(h({ origin: PREVIEWS[0] }), env)).toBe(false);   // no session to ride
  });

  it('does not mistake a look-alike for a preview', () => {
    for (const origin of ['https://sbx.platinum.dev.evil.example', 'https://evilsbx.platinum.dev', 'https://sbxplatinum.dev']) {
      expect(isPreviewCsrf('POST', h({ origin }), env)).toBe(false);
    }
  });
});

describe('server wiring', () => {
  it('the terminal upgrade refuses a preview hijack before the upgrade', async () => {
    const src = await Bun.file(new URL('../server.ts', import.meta.url)).text();
    const start = src.indexOf("if (url.pathname.endsWith('/terminal')");
    const gate = src.indexOf('isPreviewTerminalHijack(req.headers)', start);
    const upgrade = src.indexOf('srv.upgrade(req', start);
    expect(start).toBeGreaterThan(-1);
    expect(gate).toBeGreaterThan(start);
    expect(upgrade).toBeGreaterThan(gate);
  });

  it('the /v1 and /internal auth middleware refuses a preview CSRF before reading any credential', async () => {
    const src = await Bun.file(new URL('../server.ts', import.meta.url)).text();
    const start = src.indexOf('const authMiddleware = async');
    expect(start).toBeGreaterThan(-1);
    const body = src.slice(start, src.indexOf('\n};', start));
    const gate = body.indexOf('isPreviewCsrf(c.req.method, c.req.raw.headers)');
    const authn = body.indexOf('authenticateRequest(');
    expect(gate).toBeGreaterThan(-1);
    expect(authn).toBeGreaterThan(gate);
    expect(src).toMatch(/app\.use\('\/v1\/\*', authMiddleware\)/);
  });
});
