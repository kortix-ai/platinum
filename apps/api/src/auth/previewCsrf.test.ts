// A state-changing /v1 request from a sandbox preview page is refused; every
// other caller is untouched.

import { describe, it, expect } from 'bun:test';
import { isAdminCrossSiteRead, isForeignSocket, isPreviewCsrf } from './previewCsrf';
import { __resetDashboardOriginsForTests } from '../dashboardOrigins';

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

describe('isForeignSocket', () => {
  const cookie = 'pt.session_token=abc.sig';
  // What infra/env.sh requires of the hosted production lane, and the wildcard its sign-in list carries.
  const hosted = { ...env, PT_AUTH_TRUSTED_ORIGINS: 'https://platinum.dev,https://api.platinum.dev,https://*.platinum.dev' } as NodeJS.ProcessEnv;
  const foreign = (o: Record<string, string>, e = hosted) => isForeignSocket(h({ cookie, host: 'api.platinum.dev', ...o }), e);

  it('refuses a session from a page that is not the dashboard', () => {
    for (const origin of [
      ...PREVIEWS, 'null', 'NULL', '', 'https://status.platinum.dev', 'https://a.dev.platinum.dev', 'http://www.platinum.dev',
      'https://www.platinum.dev:8443', 'https://platinum.dev.evil.example', 'https://evil.example', 'http://localhost:4000',
    ]) expect(foreign({ origin }), origin).toBe(true);
  });
  it('a preview is refused also when it is the request\'s own host', () => {
    expect(foreign({ origin: PREVIEWS[1], host: '3000-abc.sbx.platinum.dev' })).toBe(true);
  });
  it('keeps every hosted dashboard', () => {
    for (const d of ['', 'www.', 'app.', 'dev.', 'preview.', 'staging.', 'api.']) expect(foreign({ origin: `https://${d}platinum.dev` }), d).toBe(false);
  });
  it('keeps a self-hosted dashboard on another address', () => {
    const at = (origin: string, trusted: string, host = 'api.example.com') =>
      foreign({ origin, host }, { PT_SBX_DOMAIN: 'sbx.example.com', PT_AUTH_TRUSTED_ORIGINS: trusted } as NodeJS.ProcessEnv);
    expect(at('https://console.example.com', 'https://console.example.com')).toBe(false);
    expect(at('http://10.0.0.5:8080', 'http://10.0.0.5:8080', '10.0.0.5:3000')).toBe(false);
    expect(at('https://api.example.com', '')).toBe(false);                       // served by the control plane itself
    expect(at('http://localhost:3002', '', 'localhost:3002')).toBe(false);
    expect(at('https://team-a.example.com', 'https://*.example.com')).toBe(false);
    expect(at('https://team-a.example.com', '*.example.com')).toBe(false);
    expect(at('https://3000-x.sbx.example.com', 'https://*.example.com')).toBe(true);
    expect(at('https://xexample.com', '*.example.com')).toBe(true);
    expect(at('https://other.example.com', 'https://console.example.com')).toBe(true);
    expect(at('http://localhost:4000', '', 'localhost:3002')).toBe(true);        // another port shares the cookie, not the page
  });
  it('keeps PT_PUBLIC_APP_ORIGIN and PT_DASHBOARD_ORIGINS', () => {
    const before = { app: process.env.PT_PUBLIC_APP_ORIGIN, dash: process.env.PT_DASHBOARD_ORIGINS };
    const put = (k: string, v?: string) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; };
    try {
      put('PT_PUBLIC_APP_ORIGIN', 'https://app.example.com/'); put('PT_DASHBOARD_ORIGINS', 'https://ops.example.com');
      __resetDashboardOriginsForTests();
      for (const origin of ['https://app.example.com', 'https://ops.example.com']) expect(foreign({ origin }), origin).toBe(false);
    } finally {
      put('PT_PUBLIC_APP_ORIGIN', before.app); put('PT_DASHBOARD_ORIGINS', before.dash);
      __resetDashboardOriginsForTests();
    }
  });
  it('an Authorization header makes a page no other one', () => {
    for (const authorization of ['Bearer pt_live_x', 'Basic eDp5']) expect([foreign({ origin: PREVIEWS[0], authorization }), foreign({ origin: 'https://www.platinum.dev', authorization })]).toEqual([true, false]);
  });
  it('keeps a caller that is no browser, and a page with no session', () => {
    expect(foreign({})).toBe(false);
    expect(isForeignSocket(h({ origin: PREVIEWS[0] }), hosted)).toBe(false);
  });

  it('does not mistake a look-alike for a preview', () => {
    for (const origin of ['https://sbx.platinum.dev.evil.example', 'https://evilsbx.platinum.dev', 'https://sbxplatinum.dev']) {
      expect(isPreviewCsrf('POST', h({ origin }), env)).toBe(false);
    }
  });
});

describe('server wiring', () => {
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

// A cookie-authenticated READ of the admin plane from a page that is not
// first-party: the read itself is the harm (billing reconcile pages Stripe and
// runs on the shared pool; a CPU profile runs 30 s). Review 2026-11-16.
describe('isAdminCrossSiteRead', () => {
  const cookie = '__Secure-pt.session_token=s.sig';
  const read = (path: string, o: Record<string, string>, m = 'GET') => isAdminCrossSiteRead(m, path, h({ cookie, ...o }), env, () => ['https://platinum.dev']);
  const ADMIN = ['/internal/admin/billing/reconcile', '/internal/admin/cpu-profile', '/internal/gc/cas-sweep', '/v1/admin/hosts', '/internal'];

  it('refuses a preview page, an opaque origin and any same-site or cross-site page', () => {
    for (const p of ADMIN) {
      expect(read(p, { referer: PREVIEWS[0] + '/x', 'sec-fetch-site': 'same-site' })).toBe(true);
      expect(read(p, { origin: PREVIEWS[0] })).toBe(true);
      expect(read(p, { origin: 'null' })).toBe(true);
      expect(read(p, { 'sec-fetch-site': 'same-site' })).toBe(true);
      expect(read(p, { 'sec-fetch-site': 'cross-site' }, 'HEAD')).toBe(true);
    }
  });

  it('lets the admin panel (same-origin), typed URLs, bearer callers and cookie-less agents through', () => {
    for (const p of ADMIN) {
      expect(read(p, { 'sec-fetch-site': 'same-origin', referer: 'https://platinum.dev/_admin' })).toBe(false);
      expect(read(p, { 'sec-fetch-site': 'none' })).toBe(false);
      expect(read(p, {})).toBe(false);                                         // no Fetch Metadata: not a browser
      expect(read(p, { origin: 'https://platinum.dev', 'sec-fetch-site': 'same-site' })).toBe(false);
      expect(isAdminCrossSiteRead('GET', p, h({ authorization: 'Bearer x', cookie, 'sec-fetch-site': 'cross-site' }), env)).toBe(false);
      expect(isAdminCrossSiteRead('GET', p, h({ 'sec-fetch-site': 'cross-site' }), env)).toBe(false);
    }
  });

  it('leaves tenant /v1 reads and every state change to their own rules', () => {
    expect(read('/v1/sandboxes', { 'sec-fetch-site': 'same-site' })).toBe(false);
    expect(read('/v1/administrator', { 'sec-fetch-site': 'same-site' })).toBe(false);
    expect(read('/internalx', { 'sec-fetch-site': 'same-site' })).toBe(false);
    expect(read('/internal/admin/x', { 'sec-fetch-site': 'cross-site' }, 'POST')).toBe(false);   // isPreviewCsrf's
  });
});
