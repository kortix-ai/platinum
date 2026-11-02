// Security review 2026-10-22, M3 + LM3: every route of the web app answered
// with no anti-framing header (so /cli-auth's "Authorize" — which mints a
// scopes:['*'] org key — and the dashboard could be clickjacked), no CSP, no
// nosniff and no Referrer-Policy. These pin the policy itself AND that
// next.config.ts serves it on every path, not just "/".
import { describe, expect, test } from 'bun:test';
import { CONTENT_SECURITY_POLICY, SECURITY_HEADERS } from '../lib/security-headers.ts';
import nextConfig from '../next.config.ts';

const header = (key) => SECURITY_HEADERS.find((h) => h.key.toLowerCase() === key.toLowerCase())?.value;
const directives = () => new Map(CONTENT_SECURITY_POLICY.split(';').map((d) => d.trim()).filter(Boolean)
  .map((d) => { const [name, ...values] = d.split(/\s+/); return [name, values.join(' ')]; }));

describe('web security headers', () => {
  test('no page can be framed: X-Frame-Options DENY and frame-ancestors none', () => {
    expect(header('X-Frame-Options')).toBe('DENY');
    expect(directives().get('frame-ancestors')).toBe("'none'");
  });

  test('baseline CSP: no <base> hijack, no plugins, forms post back to this origin only', () => {
    const d = directives();
    expect(d.get('base-uri')).toBe("'self'");
    expect(d.get('object-src')).toBe("'none'");
    expect(d.get('form-action')).toBe("'self'");
  });

  test('the CSP never restricts what WE frame or run (preview iframes, inline bootstrap)', () => {
    // Platinum Tabs and the dashboard iframe sandbox previews on *.sbx.* —
    // default-src / frame-src / child-src would blank them. script-src without
    // a nonce pipeline would break Next's inline bootstrap + the theme script.
    const d = directives();
    for (const banned of ['default-src', 'frame-src', 'child-src', 'script-src', 'connect-src']) {
      expect(d.has(banned)).toBe(false);
    }
  });

  test('nosniff and a referrer policy that never leaks a path cross-origin', () => {
    expect(header('X-Content-Type-Options')).toBe('nosniff');
    expect(header('Referrer-Policy')).toBe('strict-origin-when-cross-origin');
  });

  test('HSTS stays with Vercel (already max-age=63072000 on the domain), not duplicated here', () => {
    expect(header('Strict-Transport-Security')).toBeUndefined();
  });

  test('next.config.ts applies the set to EVERY path, and keeps the / discovery headers', async () => {
    const rules = await nextConfig.headers();
    const all = rules.find((r) => r.source === '/:path*');
    expect(all).toBeDefined();
    for (const { key, value } of SECURITY_HEADERS) {
      expect(all.headers).toContainEqual({ key, value });
    }
    const root = rules.find((r) => r.source === '/');
    expect(root?.headers.map((h) => h.key)).toEqual(['Link', 'Vary']);
  });
});
