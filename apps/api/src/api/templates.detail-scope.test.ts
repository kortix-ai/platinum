// GET /v1/templates/:id of a template the caller does not own (a global one)
// strips what the owner put into it: build logs and recipe, and the capture
// env and condition a stateful template bakes into its warm snapshot. The DB
// is a stub that returns one row.
import { test, expect, mock } from 'bun:test';
import { Hono } from 'hono';

let row: Record<string, unknown> | null = null;
mock.module('../db/client', () => {
  const chain = () => {
    const b: any = {
      from() { return b; }, where() { return b; }, orderBy() { return b; }, limit() { return b; }, offset() { return b; },
      then(res: any, rej: any) { return Promise.resolve(row ? [row] : []).then(res, rej); },
    };
    return b;
  };
  const db = { execute: async () => [], select: () => chain() };
  return { db, sql: {}, url: '' };
});

const { templatesRoute } = await import('./templates');

let currentAuth: any = { role: 'org', orgId: 'org_a', apiKeyId: 'key_a' };
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.route('/', templatesRoute);

const tpl = (orgId: string | null) => ({
  id: 'tpl_1', orgId, name: 'seed', state: 'ready', region: 'fr-par', version: '1.0.0',
  capture: 'stateful',
  captureEnv: { GITHUB_TOKEN: 'ghp_secret' },
  captureCondition: { cmd: 'curl -H "Authorization: Bearer s3cret" localhost:3000' },
  buildLogs: 'logs', buildSpec: { steps: [] },
});

test('a tenant reading a global template gets no capture env or condition, build logs or recipe', async () => {
  row = tpl(null);
  const r = await app.request('/tpl_1');
  expect(r.status).toBe(200);
  const b = await r.json() as any;
  expect(b.id).toBe('tpl_1');
  expect(b.capture).toBe('stateful');
  expect(b.captureEnv).toBeNull();
  expect(b.captureCondition).toBeNull();
  expect(b.buildLogs).toBeNull();
  expect(b.buildSpec).toBeNull();
  expect(JSON.stringify(b)).not.toContain('secret');
});

test('the owning org and an admin still read them', async () => {
  row = tpl('org_a');
  const own = await (await app.request('/tpl_1')).json() as any;
  expect(own.captureEnv).toEqual({ GITHUB_TOKEN: 'ghp_secret' });
  expect(own.captureCondition.cmd).toContain('curl');
  row = tpl(null);
  currentAuth = { role: 'admin', orgId: 'org_admin', apiKeyId: null };
  try {
    const adm = await (await app.request('/tpl_1')).json() as any;
    expect(adm.captureEnv).toEqual({ GITHUB_TOKEN: 'ghp_secret' });
    expect(adm.buildLogs).toBe('logs');
  } finally { currentAuth = { role: 'org', orgId: 'org_a', apiKeyId: 'key_a' }; }
});

test('the build log of an app\'s template is not read here, whoever asks: it can hold the app\'s secrets', async () => {
  row = { ...tpl('org_a'), appId: 'app_1', buildLogs: 'npm: NPM_TOKEN=s3cret-build-value' };
  const prev = currentAuth;
  try {
    for (const auth of [
      { role: 'org', orgId: 'org_a', apiKeyId: 'key_ro', scopes: ['templates:read'] }, { role: 'org', orgId: 'org_a', apiKeyId: 'key_rw', scopes: ['templates:write'] },
      { role: 'org', orgId: 'org_a', apiKeyId: null }, { role: 'admin', orgId: 'org_admin', apiKeyId: null },
    ]) {
      currentAuth = auth;
      const r = await app.request('/tpl_1');
      expect(r.status).toBe(200);
      const text = await r.text();
      expect(JSON.parse(text)).toMatchObject({ id: 'tpl_1', appId: 'app_1', state: 'ready', buildLogs: null });
      expect(text).not.toContain('s3cret-build-value');
    }
  } finally { currentAuth = prev; }
});

test('another org\'s template is still a 404', async () => {
  row = tpl('org_b');
  expect((await app.request('/tpl_1')).status).toBe(404);
});

test('in the owning org, a credential that cannot write templates sees the capture env names, not the values', async () => {
  // Before: a read-only key (or an OAuth templates:read token) read a stateful template's baked secrets.
  row = tpl('org_a');
  const prev = currentAuth;
  try {
    currentAuth = { role: 'org', orgId: 'org_a', apiKeyId: 'key_ro', scopes: ['templates:read', 'sandboxes:read'] };
    const ro = await (await app.request('/tpl_1')).json() as any;
    expect(ro.captureEnv).toEqual({ GITHUB_TOKEN: null });
    expect(JSON.stringify(ro.captureEnv)).not.toContain('ghp_secret');
    currentAuth = { role: 'org', orgId: 'org_a', apiKeyId: 'key_rw', scopes: ['templates:write'] };
    expect(((await (await app.request('/tpl_1')).json()) as any).captureEnv).toEqual({ GITHUB_TOKEN: 'ghp_secret' });
    currentAuth = { role: 'org', orgId: 'org_a', apiKeyId: 'key_all', scopes: ['*'] };
    expect(((await (await app.request('/tpl_1')).json()) as any).captureEnv).toEqual({ GITHUB_TOKEN: 'ghp_secret' });
  } finally { currentAuth = prev; }
});
