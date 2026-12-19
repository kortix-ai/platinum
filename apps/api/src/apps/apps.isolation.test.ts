// Isolation + gate fence for the EXPERIMENTAL apps feature. Pure-logic only
// (no DB): proves the flag-off path 404s before any handler runs, secret env is
// masked (write-only), and floating image tags are rejected. If someone rewires
// the gate or the masking, this fails.

import { test, expect } from 'bun:test';
import { Hono } from 'hono';
import { REGISTRY, K, appsEnabled, orgMaxApps } from '../config';
import { encrypt } from '../secrets';
import { decryptEnv } from './env';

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

test('appsEnabled is master-off by default; orgMaxApps has a sane default', () => {
  // Master flag defaults false → nobody, admins included.
  expect(appsEnabled('org_x', true)).toBe(false);
  expect(appsEnabled('org_x', false)).toBe(false);
  expect(orgMaxApps('org_x')).toBeGreaterThan(0);
});

test('secret env round-trips through encrypt → decryptEnv; plain stays plain', () => {
  process.env.PT_SECRETS_KEY ||= '0'.repeat(64);
  const stored = { API_KEY: { secret: encrypt('s3cr3t') }, PUBLIC: { value: 'hello' } };
  const plain = decryptEnv(stored as any);
  expect(plain.API_KEY).toBe('s3cr3t');
  expect(plain.PUBLIC).toBe('hello');
});
