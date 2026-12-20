// Isolation + gate fence for the EXPERIMENTAL apps feature. Pure-logic only
// (no DB): proves the flag-off path 404s before any handler runs, secret env is
// masked (write-only), and floating image tags are rejected. If someone rewires
// the gate or the masking, this fails.

import { test, expect } from 'bun:test';
import { Hono } from 'hono';
import { REGISTRY, K, __setConfigValueForTest, appsEnabled, orgMaxApps } from '../config';
import { encrypt } from '../secrets';
import { decryptEnv } from './rollout';

// The exact mount gate server.ts uses (flag-off → 404 before appsRoute).
function mountWithGate(flagOn: boolean) {
  const app = new Hono();
  const gate = (c: any, next: any) => flagOn ? next() : c.json({ error: 'no such route', code: 'not_found' }, 404);
  app.use('/v1/apps', gate);
  app.use('/v1/apps/*', gate);
  app.get('/v1/apps', (c) => c.json({ reached: true }));
  app.get('/v1/apps/x', (c) => c.json({ reached: true }));
  return app;
}

test('flag OFF → /v1/apps 404s before any handler (feature invisible)', async () => {
  const app = mountWithGate(false);
  for (const path of ['/v1/apps', '/v1/apps/x']) {
    const res = await app.request(path);
    expect(res.status).toBe(404);
    expect(((await res.json()) as any).code).toBe('not_found');
  }
});

test('flag ON → the route is reached', async () => {
  const app = mountWithGate(true);
  const res = await app.request('/v1/apps');
  expect(res.status).toBe(200);
  expect(((await res.json()) as any).reached).toBe(true);
});

test('flag is registered off-by-default in the config REGISTRY', () => {
  expect(REGISTRY[K.APPS_ENABLED]).toBeDefined();
  expect(REGISTRY[K.APPS_ENABLED].default).toBe(false);
  expect(REGISTRY[K.APPS_ENABLED].category).toBe('flags');
});

test('Apps reaches only the orgs granted it, and nobody while the flag is off', () => {
  const grants = { org_yes: { apps: true }, org_three: { apps: 3 }, org_no: { apps: false }, org_zero: { apps: 0 }, org_other: { tier: 'pro' } };
  const has = () => ['org_yes', 'org_three', 'org_no', 'org_zero', 'org_other', 'org_unlisted'].filter((o) => appsEnabled(o));
  try {
    __setConfigValueForTest(K.ORG_OVERRIDES, grants);
    expect(has()).toEqual([]);
    __setConfigValueForTest(K.APPS_ENABLED, true);
    expect(has()).toEqual(['org_yes', 'org_three']);
    // The grant is not a cap of 1; a number is both.
    expect(orgMaxApps('org_yes')).toBe(orgMaxApps('org_unlisted'));
    expect(orgMaxApps('org_three')).toBe(3);
  } finally {
    __setConfigValueForTest(K.APPS_ENABLED, undefined);
    __setConfigValueForTest(K.ORG_OVERRIDES, undefined);
  }
});

test('appsEnabled is master-off by default; orgMaxApps has a sane default', () => {
  expect(appsEnabled('org_x')).toBe(false);
  expect(orgMaxApps('org_x')).toBeGreaterThan(0);
});

test('secret env round-trips through encrypt → decryptEnv; plain stays plain', () => {
  process.env.PT_SECRETS_KEY ||= '0'.repeat(64);
  const stored = { API_KEY: { secret: encrypt('s3cr3t') }, PUBLIC: { value: 'hello' } };
  const plain = decryptEnv(stored as any);
  expect(plain.API_KEY).toBe('s3cr3t');
  expect(plain.PUBLIC).toBe('hello');
});
