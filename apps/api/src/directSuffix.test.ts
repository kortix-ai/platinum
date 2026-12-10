// Direct names live on their own registrable domain (directSuffix.ts): never inside the dashboard
// cookie's, the API's, the dashboard's or the previews' domain; unset is refused too (security
// review of #4305: a host terminating TLS under platinum.dev receives users' platform cookies).
import { test, expect } from 'bun:test';
import { directSuffixConfig } from './directSuffix';

const prod = { PT_COOKIE_DOMAIN: '.platinum.dev', PT_PUBLIC_API_URL: 'https://api.platinum.dev', PT_PUBLIC_APP_ORIGIN: 'https://platinum.dev', PT_SBX_DOMAIN: 'sbx.platinum.dev' };

test('a separate registrable domain is the only one allowed', () => {
  expect(directSuffixConfig({ ...prod, PT_DIRECT_SUFFIX: 'h.platinum-direct.net' })).toEqual({ suffix: 'h.platinum-direct.net', problem: null });
  expect(directSuffixConfig({ ...prod, PT_DIRECT_SUFFIX: '.Direct-Example.co.uk.' })).toEqual({ suffix: 'direct-example.co.uk', problem: null });
});

test('inside the cookie, API, dashboard or previews domain, or unset: refused with the reason', () => {
  for (const suffix of ['h.sbx.platinum.dev', 'h.sbx-dev.platinum.dev', 'platinum.dev', 'x.y.platinum.dev']) {
    const r = directSuffixConfig({ ...prod, PT_DIRECT_SUFFIX: suffix });
    expect({ suffix, problem: r.problem?.includes('inside platinum.dev') }).toEqual({ suffix, problem: true });
  }
  // With nothing configured the hosted defaults still guard platinum.dev.
  expect(directSuffixConfig({ PT_DIRECT_SUFFIX: 'h.sbx.platinum.dev' }).problem).toContain('inside platinum.dev');
  // A self-hosted install guards its own domains.
  expect(directSuffixConfig({ PT_COOKIE_DOMAIN: '.acme.io', PT_PUBLIC_API_URL: 'https://api.acme.io', PT_DIRECT_SUFFIX: 'h.acme.io' }).problem).toContain('inside acme.io');
  expect(directSuffixConfig({ ...prod }).problem).toContain('unset');
  expect(directSuffixConfig({ ...prod, PT_DIRECT_SUFFIX: 'co.uk' }).problem).toContain('registrable');
  expect(directSuffixConfig({ ...prod, PT_DIRECT_SUFFIX: 'a..b.net' }).problem).toContain('not a domain');
  expect(directSuffixConfig({ ...prod, PT_DIRECT_SUFFIX: 'a b.net' }).problem).toContain('not a domain');
});
