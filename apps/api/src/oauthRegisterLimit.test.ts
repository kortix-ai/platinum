// The decision behind the OAuth dynamic-registration limit (oauthRegisterLimit.ts).
// The end-to-end proof, through better-auth's handler and a real database, is
// oauth-register-hardening.int.test.ts; this file pins the arithmetic and the
// ordering without one.
//
// rateCheck's buckets are a module-global Map, so every case resets it and
// passes an explicit `now` (the preAuthGate / verifyEmailGate convention).

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { __resetBucketsForTest, rateLimitCounters } from './rateLimit';
import {
  OAUTH_REGISTER_DEFAULTS,
  oauthRegisterAdmit,
  oauthRegisterLimits,
  wildcardRedirectUri,
} from './oauthRegisterLimit';

const KNOBS = [
  'PT_OAUTH_REGISTER_IP_BURST', 'PT_OAUTH_REGISTER_IP_PER_HOUR',
  'PT_OAUTH_REGISTER_GLOBAL_BURST', 'PT_OAUTH_REGISTER_GLOBAL_PER_HOUR',
] as const;
const T0 = 1_800_000_000_000;

beforeEach(() => { __resetBucketsForTest(); for (const k of KNOBS) delete process.env[k]; });
afterEach(() => { for (const k of KNOBS) delete process.env[k]; });

describe('per-IP bucket', () => {
  test(`admits the default burst of ${OAUTH_REGISTER_DEFAULTS.ipBurst}, then refuses that IP`, () => {
    for (let i = 0; i < OAUTH_REGISTER_DEFAULTS.ipBurst; i++) {
      expect(oauthRegisterAdmit('203.0.113.1', T0 + i).ok).toBe(true);
    }
    const r = oauthRegisterAdmit('203.0.113.1', T0 + 100);
    expect(r).toMatchObject({ ok: false, bucket: 'ip' });
    // One token per minute at the default 60/h: never promise sooner than that.
    expect((r as any).retryAfterS).toBeGreaterThanOrEqual(59);
  });

  test('another IP is unaffected', () => {
    for (let i = 0; i <= OAUTH_REGISTER_DEFAULTS.ipBurst; i++) oauthRegisterAdmit('203.0.113.2', T0 + i);
    expect(oauthRegisterAdmit('203.0.113.3', T0 + 100).ok).toBe(true);
  });

  test('a token comes back after the refill interval', () => {
    process.env.PT_OAUTH_REGISTER_IP_BURST = '2';
    process.env.PT_OAUTH_REGISTER_IP_PER_HOUR = '60';
    oauthRegisterAdmit('203.0.113.4', T0);
    oauthRegisterAdmit('203.0.113.4', T0 + 1);
    expect(oauthRegisterAdmit('203.0.113.4', T0 + 2).ok).toBe(false);
    expect(oauthRegisterAdmit('203.0.113.4', T0 + 2 + 61_000).ok).toBe(true);
  });
});

describe('process-wide ceiling', () => {
  test('a flood that rotates its IP every request is still bounded', () => {
    for (let i = 0; i < OAUTH_REGISTER_DEFAULTS.globalBurst; i++) {
      expect(oauthRegisterAdmit(`10.${i >> 8}.${i & 255}.1`, T0 + i).ok).toBe(true);
    }
    expect(oauthRegisterAdmit('192.0.2.250', T0 + 1000)).toMatchObject({ ok: false, bucket: 'global' });
  });

  test('a single-IP flood is refused at its own bucket and does not spend the ceiling', () => {
    process.env.PT_OAUTH_REGISTER_IP_BURST = '3';
    process.env.PT_OAUTH_REGISTER_GLOBAL_BURST = '5';
    for (let i = 0; i < 3; i++) expect(oauthRegisterAdmit('198.51.100.66', T0 + i).ok).toBe(true);
    for (let i = 0; i < 500; i++) expect(oauthRegisterAdmit('198.51.100.66', T0 + 10 + i).ok).toBe(false);
    // Checked the other way round, those 500 refusals would each have taken a
    // shared token and these two agents would be locked out.
    expect(oauthRegisterAdmit('198.51.100.67', T0 + 600).ok).toBe(true);
    expect(oauthRegisterAdmit('198.51.100.68', T0 + 601).ok).toBe(true);
    expect(oauthRegisterAdmit('198.51.100.69', T0 + 602)).toMatchObject({ ok: false, bucket: 'global' });
  });

  test('refusals are counted on /metrics by bucket', () => {
    process.env.PT_OAUTH_REGISTER_IP_BURST = '1';
    process.env.PT_OAUTH_REGISTER_GLOBAL_BURST = '2';
    const before = rateLimitCounters();
    oauthRegisterAdmit('198.51.100.70', T0);
    oauthRegisterAdmit('198.51.100.70', T0 + 1);   // ip
    oauthRegisterAdmit('198.51.100.71', T0 + 2);
    oauthRegisterAdmit('198.51.100.72', T0 + 3);   // global
    const after = rateLimitCounters();
    expect((after.oauth_register_ip ?? 0) - (before.oauth_register_ip ?? 0)).toBe(1);
    expect((after.oauth_register_global ?? 0) - (before.oauth_register_global ?? 0)).toBe(1);
  });
});

describe('knobs', () => {
  test('are read per call, so an operator can loosen a mis-tuned limit without a restart', () => {
    process.env.PT_OAUTH_REGISTER_IP_BURST = '1';
    expect(oauthRegisterAdmit('203.0.113.9', T0).ok).toBe(true);
    expect(oauthRegisterAdmit('203.0.113.9', T0 + 1).ok).toBe(false);
    // A faster refill takes effect on the very next call to that same bucket…
    process.env.PT_OAUTH_REGISTER_IP_PER_HOUR = String(100 * 3600);   // 100/s
    expect(oauthRegisterAdmit('203.0.113.9', T0 + 50).ok).toBe(true);
    // …and a bigger burst on every bucket from then on.
    process.env.PT_OAUTH_REGISTER_IP_BURST = '3';
    for (let i = 0; i < 3; i++) expect(oauthRegisterAdmit('203.0.113.10', T0 + 100).ok).toBe(true);
    expect(oauthRegisterAdmit('203.0.113.10', T0 + 100).ok).toBe(false);
  });

  test('a zero or junk value cannot switch the limit off; it falls back to the default', () => {
    for (const v of ['0', '-5', 'off', '']) {
      for (const k of KNOBS) process.env[k] = v;
      const l = oauthRegisterLimits();
      expect(l.ipBurst).toBe(OAUTH_REGISTER_DEFAULTS.ipBurst);
      expect(l.globalBurst).toBe(OAUTH_REGISTER_DEFAULTS.globalBurst);
      expect(l.ipRatePerS).toBeCloseTo(OAUTH_REGISTER_DEFAULTS.ipPerHour / 3600);
      expect(l.globalRatePerS).toBeCloseTo(OAUTH_REGISTER_DEFAULTS.globalPerHour / 3600);
    }
  });
});

describe('wildcard redirect hosts', () => {
  test('finds a wildcard host in any position and in either redirect field', () => {
    expect(wildcardRedirectUri({ redirect_uris: ['https://*.example.com/cb'] })).toBe('https://*.example.com/cb');
    expect(wildcardRedirectUri({ redirect_uris: ['https://ok.example.com/cb', 'https://*/cb'] })).toBe('https://*/cb');
    expect(wildcardRedirectUri({ post_logout_redirect_uris: ['https://*.example.com/bye'] })).toBeString();
    // update-client nests the fields under `update`.
    expect(wildcardRedirectUri({ client_id: 'c', update: { redirect_uris: ['https://*.example.com/cb'] } })).toBeString();
  });

  test('a percent-encoded wildcard is decoded by host parsing and caught', () => {
    expect(wildcardRedirectUri({ redirect_uris: ['https://%2A.example.com/cb'] })).toBeString();
  });

  test('a wildcard in a private-use scheme host is caught too', () => {
    expect(wildcardRedirectUri({ redirect_uris: ['myapp://*.example/cb'] })).toBeString();
  });

  test('ordinary redirect URIs, and a * outside the host, pass', () => {
    expect(wildcardRedirectUri({ redirect_uris: [
      'https://agent.example.com/callback',
      'http://127.0.0.1:8765/callback',
      'cursor://anysphere.cursor-retrieval/oauth/callback',
      'com.example.agent:/oauth2redirect',
      'https://agent.example.com/cb?x=*',
    ] })).toBeNull();
  });

  test('junk is left to better-auth\'s own schema rather than thrown on', () => {
    expect(wildcardRedirectUri(undefined)).toBeNull();
    expect(wildcardRedirectUri('nope')).toBeNull();
    expect(wildcardRedirectUri({ redirect_uris: 'https://*.example.com' })).toBeNull();
    expect(wildcardRedirectUri({ redirect_uris: [42, null, 'not a url'] })).toBeNull();
  });
});
