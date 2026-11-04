// A state-changing /v1 request from a sandbox preview page is refused; every
// other caller is untouched.

import { describe, it, expect } from 'bun:test';
import { isPreviewCsrf } from './previewCsrf';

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
    expect(isPreviewCsrf('POST', h({ origin: 'null' }), env)).toBe(false);       // opaque origin carries no Lax cookie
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
