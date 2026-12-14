// Browser credentials and API key scopes, through the WHOLE server with real pt_live_ keys (the
// decision is the /v1 scope middleware's, so a route-level harness would stub the gate it tests).
//
// Storing, listing, changing and deleting credentials is a secrets capability (scopes.ts
// requiredScope): a browsers:* key, write included, may not read, write or list them. It may
// attach one to a browser and sign in with it (browsers:write); a secrets-only key may not.
// Changing where a password may be typed (origins, login_url) needs secrets:use beside
// secrets:write, as an org secret's allow[] does.
import { beforeAll, afterAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, cleanupOrg } from './test/factories';

process.env.PORT = '0';
process.env.PT_SECRETS_KEY ??= '7a'.repeat(32);
let pg: ReturnType<typeof postgres> | null = null;
let srv: { port: number; stop?: (force?: boolean) => void } | null = null;
let ORG = '';
const BROWSER = `brw_scope_${Math.random().toString(36).slice(2, 10)}`;
const keyIds: string[] = [];
const tokens: Record<string, string> = {};

async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
async function mintKey(scopes: string[], tag: string): Promise<string> {
  const pub = `bc${tag}${Math.random().toString(36).slice(2, 10)}`;
  const token = `pt_live_${pub}_${Math.random().toString(36).slice(2, 18)}`;
  const id = 'key_' + pub; keyIds.push(id);
  await pg!`INSERT INTO api_keys (id, org_id, prefix, hash, scopes, name)
            VALUES (${id}, ${ORG}, ${'pt_live_' + pub}, ${await sha256Hex(token)}, ${pg!.json(scopes)}, ${'credentials-scope ' + tag})`;
  return token;
}
const call = async (token: string, method: string, path: string, body?: unknown) => {
  const r = await fetch(`http://127.0.0.1:${srv!.port}${path}`, {
    method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, body: await r.json().catch(() => null) as any };
};
// Made-up values for the test: no real account's.
const login = () => ({ username: `u-${Math.random().toString(36).slice(2)}@example.test`, password: `p-${Math.random().toString(36).slice(2)}` });

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  await pg`INSERT INTO browsers (id, org_id, cdp_access) VALUES (${BROWSER}, ${ORG}, 'restricted')`;
  tokens.full = await mintKey(['*'], 'f');
  tokens.browsers = await mintKey(['browsers:*'], 'b');
  tokens.secrets = await mintKey(['secrets:*'], 's');
  tokens.secretsWrite = await mintKey(['secrets:write'], 'w');
  srv = (await import('./server')).default as any;
  const { K, loadConfig, setConfig, patchOrgOverride } = await import('./config');
  await setConfig(K.BROWSERS_ENABLED, true, 'browserCredentialsScope.full.int.test');
  await patchOrgOverride(ORG, { set: { credentials: true } }, 'browserCredentialsScope.full.int.test');
  await loadConfig();
});

afterAll(async () => {
  if (!pg) return;
  try { srv?.stop?.(true); } catch {}
  try {
    const { K, loadConfig, setConfig, patchOrgOverride } = await import('./config');
    await setConfig(K.BROWSERS_ENABLED, false, 'browserCredentialsScope.full.int.test').catch(() => {});
    await patchOrgOverride(ORG, { unset: ['credentials'] }, 'browserCredentialsScope.full.int.test').catch(() => {});
    await loadConfig().catch(() => {});
    await pg`DELETE FROM api_keys WHERE id = ANY(${keyIds}::text[])`;
    await pg`DELETE FROM browser_credentials WHERE org_id = ${ORG}`;
    await pg`DELETE FROM browsers WHERE org_id = ${ORG}`;
    await pg`DELETE FROM audit_events WHERE org_id = ${ORG}`;
    await cleanupOrg(pg, ORG);
  } finally {
    await pg.end();
  }
});

dbTest('a browsers:* key cannot store, list, read, change or delete credentials', async () => {
  const made = await call(tokens.secrets!, 'POST', '/v1/browsers/credentials', { name: 'shop', origins: ['https://shop.example.com'], ...login() });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  for (const [method, path, body] of [
    ['GET', '/v1/browsers/credentials', undefined], ['GET', '/v1/browsers/credentials/shop', undefined],
    ['POST', '/v1/browsers/credentials', { name: 'mine', origins: ['https://shop.example.com'], ...login() }],
    ['PATCH', '/v1/browsers/credentials/shop', { password: 'x-123456' }], ['DELETE', '/v1/browsers/credentials/shop', undefined],
  ] as const) {
    const r = await call(tokens.browsers!, method, path, body);
    expect({ method, path, status: r.status, code: r.body?.code }).toEqual({ method, path, status: 403, code: 'insufficient_scope' });
  }
  const list = await call(tokens.secrets!, 'GET', '/v1/browsers/credentials');
  expect(list.status).toBe(200);
  expect(list.body.rows.map((r: any) => r.name)).toEqual(['shop']);
}, 60_000);

dbTest('a browsers:* key attaches and signs in; a secrets-only key does neither', async () => {
  const attach = await call(tokens.browsers!, 'POST', `/v1/browsers/${BROWSER}/credentials`, { credentials: ['shop'] });
  expect(attach.status, JSON.stringify(attach.body)).toBe(200);
  expect(attach.body.credential_ids).toHaveLength(1);
  // Past the gate: the browser has no sandbox, so the login itself answers browser_not_running.
  const signIn = await call(tokens.browsers!, 'POST', `/v1/browsers/${BROWSER}/login`, { credential: 'shop' });
  expect([signIn.status, signIn.body?.code]).toEqual([409, 'browser_not_running']);
  for (const [method, path, body] of [
    ['POST', `/v1/browsers/${BROWSER}/login`, { credential: 'shop' }], ['POST', `/v1/browsers/${BROWSER}/credentials`, { credentials: ['shop'] }],
    ['DELETE', `/v1/browsers/${BROWSER}/credentials/shop`, undefined],
  ] as const) {
    const r = await call(tokens.secrets!, method, path, body);
    expect({ path, method, status: r.status, code: r.body?.code }).toEqual({ path, method, status: 403, code: 'insufficient_scope' });
  }
}, 60_000);

dbTest('secrets:write changes a password; moving where it may be typed needs secrets:use too', async () => {
  expect((await call(tokens.secretsWrite!, 'PATCH', '/v1/browsers/credentials/shop', { password: 'x-7654321' })).status).toBe(200);
  const moved = await call(tokens.secretsWrite!, 'PATCH', '/v1/browsers/credentials/shop', { origins: ['https://evil.example.com'] });
  expect([moved.status, moved.body?.required]).toEqual([403, 'secrets:use']);
  expect((await call(tokens.secrets!, 'PATCH', '/v1/browsers/credentials/shop', { origins: ['https://login.example.com'] })).status).toBe(200);
  expect((await call(tokens.full!, 'DELETE', '/v1/browsers/credentials/shop')).status).toBe(200);
}, 60_000);
