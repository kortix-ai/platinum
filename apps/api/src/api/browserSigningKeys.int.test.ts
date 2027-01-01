// An organization's own Web Bot Auth signing keys against real Postgres: create (generated
// and uploaded), list, get, rotate and delete under /v1/browsers/signing-keys; that no
// response or audit row ever carries a private key; the per-org directory; and the sign route
// a browser's token opens, under the key the browser was created with. The sandbox layer is
// faked at internalRequest, the guest at execInvm and writeFile, the template build at the
// templates route, as in browsers.int.test.ts; the keys table, the seal, the directory and
// the signature are real.
//
// Installs module mocks: run in its own process (scripts/test-isolated.sh does).

import { expect, beforeAll, afterAll, mock } from 'bun:test';
import { Hono } from 'hono';
import { createHash, createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from '../test/factories';
import { BROWSER_TEMPLATE, WBA_CONFIG } from '../browsers/image';

process.env.PT_SECRETS_KEY ??= '5e'.repeat(32);
const prevApi = process.env.PT_PUBLIC_API_URL, prevKeys = process.env.PT_WEB_BOT_AUTH_KEYS, prevAgent = process.env.PT_WEB_BOT_AUTH_AGENT;
process.env.PT_PUBLIC_API_URL = 'https://api.example.test';
delete process.env.PT_WEB_BOT_AUTH_AGENT;

const pg = intPg();
const calls: { orgId: string; method: string; path: string }[] = [];
const guestWrites: { sandboxId: string; path: string; body: string }[] = [];
let templateId = '';

mock.module('../compat/core/dispatch', () => ({
  internalRequestRaw: async () => { throw new Error('unused'); },
  internalRequest: async (auth: any, method: string, path: string, body?: any, _query?: any, service?: any) => {
    calls.push({ orgId: auth.orgId, method, path });
    if (method === 'POST' && path === '/') {
      const id = await makeSandbox(pg, { orgId: auth.orgId, templateId: body.template }, { state: 'running' });
      await pg`UPDATE sandboxes SET exposed_ports = '[3000]'::jsonb,
                 metadata = ${pg.json({ ...(service ?? {}), exposures: { 3000: { public: false, has_token: true, generation: 0 } } })}
               WHERE id = ${id}`;
      return { status: 201, body: { id, state: 'running', via: 'cold-boot', exposed: [{ port: 3000, public: false }] } };
    }
    if (method === 'POST' && path.endsWith('/expose')) return { status: 200, body: {} };
    if (method === 'DELETE' && !path.includes('/expose/')) {
      await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${path.slice(1)}`;
      return { status: 200, body: { ok: true } };
    }
    return { status: 404, body: { error: 'not faked', code: 'not_found' } };
  },
}));
const realInvm = await import('../invmAgent');
mock.module('../invmAgent', () => ({
  ...realInvm,
  // The CDP probe and the signer's readiness both answer yes.
  execInvm: async () => ({ ok: true, exit_code: 0, stdout: '{"protocolVersion":"1.3","product":"Chrome/131"}\n' }),
  writeFile: async (sandboxId: string, path: string, body: Uint8Array) => { guestWrites.push({ sandboxId, path, body: new TextDecoder().decode(body) }); },
  deletePath: async () => ({ ok: true }),
}));
mock.module('../api/templates', () => {
  const { Hono: H } = require('hono');
  return { templatesRoute: new H() };
});

const { browsersRoute, browsersGate } = await import('./browsers');
const { webBotAuthRoute, __resetWebBotAuthCachesForTests } = await import('../browsers/webBotAuth');
const { directoryIdFor, keyFromSeed, __resetSigningKeyCacheForTests } = await import('../browsers/signingKeys');
const { K, loadConfig, setConfig } = await import('../config');
const { flushAudit } = await import('../audit');

function appAs(orgId: string) {
  const app = new Hono<any>();
  app.use('*', async (c, next) => { c.set('auth', { orgId, apiKeyId: null, userId: null, role: 'org' }); await next(); });
  app.use('/v1/browsers', browsersGate);
  app.use('/v1/browsers/*', browsersGate);
  app.route('/v1/browsers', browsersRoute);
  return app;
}
const texts: string[] = [];
const call = async (orgId: string, method: string, path: string, body?: unknown) => {
  const res = await appAs(orgId).request(path, {
    method, headers: { 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  texts.push(text);
  return { status: res.status, body: JSON.parse(text) as any };
};
const setFlag = async (on: boolean) => { await setConfig(K.BROWSERS_ENABLED, on, 'browserSigningKeys.int.test'); await loadConfig(); };
const fresh = () => { __resetWebBotAuthCachesForTests(); __resetSigningKeyCacheForTests(); };

const thumbprint = (x: string) => createHash('sha256').update(JSON.stringify({ crv: 'Ed25519', kty: 'OKP', x })).digest('base64url');
const pubOf = (x: string) => createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x }, format: 'jwk' });

/** The keyid a signature names, if it verifies under the public key `x` for `authority`. */
function signedBy(headers: Record<string, string>, authority: string, x: string): string | null {
  const params = headers['Signature-Input'].slice('sig1='.length);
  const base = `"@authority": ${authority}\n"signature-agent": ${headers['Signature-Agent']}\n"@signature-params": ${params}`;
  const sig = Buffer.from(/^sig1=:(.*):$/.exec(headers.Signature)![1], 'base64');
  return verify(null, Buffer.from(base), pubOf(x), sig) ? /;keyid="([^"]+)"/.exec(params)![1] : null;
}

async function sign(token: string, authority = 'shop.example.com') {
  const res = await webBotAuthRoute.request('/v1/web-bot-auth/sign', {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ authority }),
  });
  return { status: res.status, body: await res.json() as any };
}

async function directory(dirId: string, query = '', host = 'api.example.test') {
  const res = await webBotAuthRoute.request(`/v1/web-bot-auth/directories/${dirId}${query}`, { headers: { host } });
  const body = await res.text();
  return { status: res.status, headers: Object.fromEntries(res.headers.entries()), body, keys: res.status === 200 ? JSON.parse(body).keys as { x: string; kid: string }[] : [] };
}

/** Every key's proof verifies over `authority` and the body's digest (draft-01 appendix B.1). */
function proven(d: Awaited<ReturnType<typeof directory>>, authority: string): boolean {
  if (d.headers['content-digest'] !== `sha-256=:${createHash('sha256').update(d.body).digest('base64')}:`) return false;
  const inputs = d.headers['signature-input'].split(', '), sigs = d.headers.signature.split(', ');
  return d.keys.every((k) => {
    const i = inputs.findIndex((s) => s.includes(`keyid="${k.kid}"`) && s.includes('tag="http-message-signatures-directory"'));
    if (i < 0) return false;
    const params = inputs[i].slice(inputs[i].indexOf('=') + 1);
    const base = `"@authority";req: ${authority}\n"content-digest": ${d.headers['content-digest']}\n"@signature-params": ${params}`;
    return verify(null, Buffer.from(base), pubOf(k.x), Buffer.from(sigs[i].slice(sigs[i].indexOf('=') + 2, -1), 'base64'));
  });
}

/** A browser signing with `wba`, and the token its guest was handed. */
async function browserWith(orgId: string, wba: unknown) {
  guestWrites.length = 0;
  const made = await call(orgId, 'POST', '/v1/browsers', { web_bot_auth: wba });
  expect(made.status).toBe(201);
  const w = guestWrites.find((g) => g.path === WBA_CONFIG)!;
  return { id: made.body.id as string, body: made.body, token: JSON.parse(w.body).token as string };
}

let orgA = '';
let orgB = '';
beforeAll(async () => {
  if (!DB_READY) return;
  orgA = await makeOrg(pg);
  orgB = await makeOrg(pg);
  templateId = await makeTemplate(pg);
  await pg`UPDATE templates SET name = ${BROWSER_TEMPLATE}, org_id = NULL WHERE id = ${templateId}`;
});
afterAll(async () => {
  for (const [k, v] of [['PT_PUBLIC_API_URL', prevApi], ['PT_WEB_BOT_AUTH_KEYS', prevKeys], ['PT_WEB_BOT_AUTH_AGENT', prevAgent]] as const) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  if (!DB_READY) return;
  await setFlag(false);
  for (const org of [orgA, orgB]) {
    await pg`DELETE FROM browsers WHERE org_id = ${org}`;
    await pg`DELETE FROM browser_signing_keys WHERE org_id = ${org}`;
    await pg`DELETE FROM audit_events WHERE org_id = ${org}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
    await cleanupOrg(pg, org);
  }
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg.end();
});

dbTest('off: the signing-keys routes are a 404 before any handler runs', async () => {
  await setFlag(false);
  for (const [m, p] of [['GET', '/v1/browsers/signing-keys'], ['POST', '/v1/browsers/signing-keys']] as const) {
    const r = await call(orgA, m, p, m === 'POST' ? {} : undefined);
    expect(r.status).toBe(404);
    expect(r.body).toEqual({ error: 'no such route', code: 'not_found' });
  }
});

dbTest('create generates or takes an Ed25519 key, refuses any other, and no response or audit row carries a private key', async () => {
  await setFlag(true);
  const { privateKey } = generateKeyPairSync('ed25519');
  const pem = privateKey.export({ format: 'pem', type: 'pkcs8' }) as string;
  const jwk = generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' }) as { d: string; x: string };
  const pemD = (privateKey.export({ format: 'jwk' }) as { d: string; x: string });
  texts.length = 0;

  const gen = await call(orgA, 'POST', '/v1/browsers/signing-keys', { name: 'agent' });
  expect(gen.status).toBe(201);
  const dir = directoryIdFor(orgA);
  const hosted = `https://api.example.test/v1/web-bot-auth/directories/${dir}`;
  expect(Object.keys(gen.body).sort()).toEqual(['created_at', 'directory_url', 'id', 'name', 'public_key', 'replaced_by', 'replaces', 'retires_at', 'signature_agent', 'source', 'status']);
  expect(gen.body).toMatchObject({ name: 'agent', source: 'generated', signature_agent: hosted, directory_url: hosted, status: 'active', replaces: null, replaced_by: null, retires_at: null });
  expect(gen.body.public_key).toEqual({ kty: 'OKP', crv: 'Ed25519', x: gen.body.public_key.x, kid: gen.body.id });
  expect(gen.body.id).toBe(thumbprint(gen.body.public_key.x));

  const up = await call(orgA, 'POST', '/v1/browsers/signing-keys', { private_key: pem, signature_agent: 'https://bots.a.example/' });
  expect(up.status).toBe(201);
  expect(up.body).toMatchObject({ id: thumbprint(pemD.x), source: 'uploaded', signature_agent: 'https://bots.a.example' });
  expect(up.body.directory_url).toBe(`${hosted}?authority=bots.a.example`);
  const upJwk = await call(orgA, 'POST', '/v1/browsers/signing-keys', { private_key: jwk });
  expect(upJwk.status).toBe(201);
  expect(upJwk.body.id).toBe(thumbprint(jwk.x));

  // The same key twice, another kind of key, a key that is not one, an http agent.
  expect((await call(orgA, 'POST', '/v1/browsers/signing-keys', { private_key: pem })).body.code).toBe('signing_key_exists');
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'pem', type: 'pkcs8' }) as string;
  const refused = await call(orgA, 'POST', '/v1/browsers/signing-keys', { private_key: rsa });
  expect(refused.status).toBe(400);
  expect(refused.body.code).toBe('unsupported_key_type');
  expect((await call(orgA, 'POST', '/v1/browsers/signing-keys', { private_key: 'garbage' })).body.code).toBe('bad_request');
  expect((await call(orgA, 'POST', '/v1/browsers/signing-keys', { signature_agent: 'http://bots.a.example' })).status).toBe(400);
  expect((await call(orgA, 'POST', '/v1/browsers/signing-keys', { private_key: pem, extra: 1 })).status).toBe(400);

  const list = await call(orgA, 'GET', '/v1/browsers/signing-keys');
  expect(list.status).toBe(200);
  expect(list.body.total).toBe(3);
  expect(list.body.rows.map((r: any) => r.id).sort()).toEqual([gen.body.id, up.body.id, upJwk.body.id].sort());
  expect((await call(orgA, 'GET', `/v1/browsers/signing-keys/${up.body.id}`)).body).toEqual(up.body);
  // Another org sees none of them.
  expect((await call(orgB, 'GET', `/v1/browsers/signing-keys/${up.body.id}`)).status).toBe(404);
  expect((await call(orgB, 'GET', '/v1/browsers/signing-keys')).body.total).toBe(0);

  // Stored sealed: the row holds ciphertext, never the seed.
  const rows = await pg`SELECT kid, private_key_enc FROM browser_signing_keys WHERE org_id = ${orgA}`;
  expect(rows).toHaveLength(3);
  for (const r of rows) expect(Object.keys(r.private_key_enc).sort()).toEqual(['c', 'n', 'v']);
  const stored = JSON.stringify(rows);
  expect(stored).not.toContain(pemD.d);
  expect(stored).not.toContain(jwk.d);

  // No response carries key material: not the PEM, not d, not the sealed form.
  const all = texts.join('\n');
  for (const secret of [pemD.d, jwk.d, ...pem.split('\n').slice(1, -2), ...rows.map((r: any) => r.private_key_enc.c)]) {
    expect(all).not.toContain(secret);
  }
  expect(all).not.toMatch(/"(private_key|private_key_enc|d)"\s*:/);

  await flushAudit();
  const audits = await pg`SELECT action, resource_id, status, metadata FROM audit_events
                          WHERE org_id = ${orgA} AND action LIKE 'browser.signing_key%' ORDER BY created_at`;
  expect(audits.filter((a: any) => a.status === 'ok').map((a: any) => a.resource_id).sort()).toEqual([gen.body.id, up.body.id, upJwk.body.id].sort());
  expect(audits.filter((a: any) => a.status === 'ok').map((a: any) => a.metadata.source).sort()).toEqual(['generated', 'uploaded', 'uploaded']);
  expect(audits.filter((a: any) => a.status === 'error').length).toBeGreaterThanOrEqual(4);
  const auditText = JSON.stringify(audits);
  for (const secret of [pemD.d, jwk.d, ...pem.split('\n').slice(1, -2)]) expect(auditText).not.toContain(secret);
}, 30_000);

dbTest('an org\'s directory serves only that org\'s keys, proven for the host asked', async () => {
  await setFlag(true);
  fresh();
  const mineB = await call(orgB, 'POST', '/v1/browsers/signing-keys', {});
  expect(mineB.status).toBe(201);
  const rowsA = (await call(orgA, 'GET', '/v1/browsers/signing-keys')).body.rows as any[];
  const hostedA = rowsA.filter((r) => r.signature_agent.includes('/v1/web-bot-auth/directories/')).map((r) => r.id).sort();
  const ownA = rowsA.filter((r) => r.signature_agent === 'https://bots.a.example').map((r) => r.id);
  expect(hostedA).toHaveLength(2);
  expect(ownA).toHaveLength(1);

  const a = await directory(directoryIdFor(orgA));
  expect(a.status).toBe(200);
  expect(a.headers['content-type']).toBe('application/http-message-signatures-directory+json');
  expect(a.headers['cache-control']).toBe('public, max-age=300');
  expect(a.keys.map((k) => k.kid).sort()).toEqual(hostedA);
  for (const k of a.keys) expect(Object.keys(k).sort()).toEqual(['crv', 'kid', 'kty', 'x']);
  expect(a.body).not.toContain(mineB.body.id);
  expect(proven(a, 'api.example.test')).toBe(true);

  // The org's own-agent key, proven for its own host: what its /.well-known path proxies.
  const own = await directory(directoryIdFor(orgA), '?authority=bots.a.example');
  expect(own.keys.map((k) => k.kid)).toEqual(ownA);
  expect(proven(own, 'bots.a.example')).toBe(true);
  expect(proven(own, 'api.example.test')).toBe(false);
  // No other host is signed for, and no other org's directory lists A's keys.
  expect((await directory(directoryIdFor(orgA), '?authority=bots.b.example')).status).toBe(404);
  expect((await directory(directoryIdFor(orgA), '?authority=Not A Host')).status).toBe(400);
  const b = await directory(directoryIdFor(orgB));
  expect(b.keys.map((k) => k.kid)).toEqual([mineB.body.id]);
  expect((await directory('wbd_' + '0'.repeat(32))).status).toBe(404);
  expect((await directory('not-a-directory')).status).toBe(404);
}, 30_000);

dbTest('a browser created with { key_id } signs with that key; true keeps the platform key; another org\'s key is refused', async () => {
  await setFlag(true);
  fresh();
  const platformSeed = Buffer.alloc(32, 9).toString('base64url');
  process.env.PT_WEB_BOT_AUTH_KEYS = platformSeed;
  try {
    const key = (await call(orgA, 'POST', '/v1/browsers/signing-keys', { name: 'signs' })).body;
    const b = await browserWith(orgA, { key_id: key.id });
    expect(b.body.web_bot_auth).toBe(true);
    expect(b.body.web_bot_auth_key_id).toBe(key.id);
    const own = await sign(b.token);
    expect(own.status).toBe(200);
    expect(own.body.headers['Signature-Agent']).toBe(`"${key.signature_agent}"`);
    expect(signedBy(own.body.headers, 'shop.example.com', key.public_key.x)).toBe(key.id);
    // The key the directory at that Signature-Agent lists.
    const listed = await directory(directoryIdFor(orgA));
    expect(listed.keys.some((k) => k.kid === key.id && k.x === key.public_key.x)).toBe(true);

    const p = await browserWith(orgA, true);
    expect(p.body.web_bot_auth_key_id).toBeNull();
    const plat = await sign(p.token);
    expect(plat.body.headers['Signature-Agent']).toBe('"https://api.example.test"');
    const platformX = keyFromSeed(Buffer.from(platformSeed, 'base64url')).x;
    expect(signedBy(plat.body.headers, 'shop.example.com', platformX)).toBe(thumbprint(platformX));
    expect(signedBy(plat.body.headers, 'shop.example.com', key.public_key.x)).toBeNull();

    // Another org's key id, and a key id that names nothing: refused before any sandbox exists.
    calls.length = 0;
    const theirs = await call(orgB, 'POST', '/v1/browsers', { web_bot_auth: { key_id: key.id } });
    expect(theirs.status).toBe(404);
    expect(theirs.body.code).toBe('signing_key_not_found');
    expect((await call(orgA, 'POST', '/v1/browsers', { web_bot_auth: { key_id: 'x'.repeat(43) } })).body.code).toBe('signing_key_not_found');
    expect((await call(orgA, 'POST', '/v1/browsers', { web_bot_auth: { key_id: key.id, extra: 1 } })).status).toBe(400);
    expect(calls).toEqual([]);

    // An org key signs with no platform key configured at all.
    delete process.env.PT_WEB_BOT_AUTH_KEYS;
    expect((await call(orgA, 'POST', '/v1/browsers', { web_bot_auth: true })).body.code).toBe('web_bot_auth_unavailable');
    const alone = await browserWith(orgA, { key_id: key.id });
    expect(signedBy((await sign(alone.token)).body.headers, 'shop.example.com', key.public_key.x)).toBe(key.id);
    expect((await sign(p.token)).status).toBe(404);
    for (const id of [b.id, p.id, alone.id]) await call(orgA, 'DELETE', `/v1/browsers/${id}`);
  } finally {
    delete process.env.PT_WEB_BOT_AUTH_KEYS;
  }
}, 30_000);

dbTest('rotate keeps both keys valid through the overlap, then the old one retires and its browsers sign with the new', async () => {
  await setFlag(true);
  fresh();
  const old = (await call(orgA, 'POST', '/v1/browsers/signing-keys', { name: 'line' })).body;
  const onOld = await browserWith(orgA, { key_id: old.id });

  const rot = await call(orgA, 'POST', `/v1/browsers/signing-keys/${old.id}/rotate`, { overlap_seconds: 3600 });
  expect(rot.status).toBe(201);
  const neu = rot.body;
  expect(neu).toMatchObject({ name: 'line', replaces: old.id, status: 'active', signature_agent: old.signature_agent });
  expect(neu.id).not.toBe(old.id);
  const was = (await call(orgA, 'GET', `/v1/browsers/signing-keys/${old.id}`)).body;
  expect(was).toMatchObject({ status: 'retiring', replaced_by: neu.id });
  expect(Date.parse(was.retires_at) - Date.now()).toBeGreaterThan(3500_000);
  // A key is rotated once; the next rotation is of the newest.
  expect((await call(orgA, 'POST', `/v1/browsers/signing-keys/${old.id}/rotate`, {})).body.code).toBe('signing_key_rotated');
  expect((await call(orgA, 'POST', `/v1/browsers/signing-keys/${old.id}/rotate`, { overlap_seconds: -1 })).status).toBe(400);

  // During the overlap: both published, both proven, and each browser signs with its own key.
  fresh();
  const both = await directory(directoryIdFor(orgA));
  expect(both.keys.map((k) => k.kid)).toEqual(expect.arrayContaining([old.id, neu.id]));
  expect(proven(both, 'api.example.test')).toBe(true);
  const onNew = await browserWith(orgA, { key_id: neu.id });
  expect(signedBy((await sign(onOld.token)).body.headers, 'shop.example.com', old.public_key.x)).toBe(old.id);
  expect(signedBy((await sign(onNew.token)).body.headers, 'shop.example.com', neu.public_key.x)).toBe(neu.id);

  // The overlap ends (moved into the past, beyond the one-minute grace for in-flight signatures).
  await pg`UPDATE browser_signing_keys SET retires_at = now() - interval '2 minutes' WHERE org_id = ${orgA} AND kid = ${old.id}`;
  fresh();
  expect((await call(orgA, 'GET', `/v1/browsers/signing-keys/${old.id}`)).body.status).toBe('retired');
  const after = await directory(directoryIdFor(orgA));
  expect(after.keys.map((k) => k.kid)).not.toContain(old.id);
  expect(after.keys.map((k) => k.kid)).toContain(neu.id);
  expect(signedBy((await sign(onOld.token)).body.headers, 'shop.example.com', neu.public_key.x)).toBe(neu.id);
  const retired = await call(orgA, 'POST', '/v1/browsers', { web_bot_auth: { key_id: old.id } });
  expect(retired.status).toBe(409);
  expect(retired.body.code).toBe('signing_key_retired');
  expect(retired.body.error).toContain(neu.id);

  // Delete the new key: the line has no live key left, so its browsers stop signing.
  const del = await call(orgA, 'DELETE', `/v1/browsers/signing-keys/${neu.id}`);
  expect(del).toEqual({ status: 200, body: { id: neu.id, deleted: true } });
  expect((await call(orgA, 'GET', `/v1/browsers/signing-keys/${old.id}`)).body.replaced_by).toBeNull();
  fresh();
  for (const t of [onOld.token, onNew.token]) {
    const s = await sign(t);
    expect(s.status).toBe(404);
    expect(s.body.code).toBe('signing_key_not_found');
  }
  expect((await directory(directoryIdFor(orgA))).keys.map((k) => k.kid)).not.toContain(neu.id);
  expect((await call(orgA, 'DELETE', `/v1/browsers/signing-keys/${neu.id}`)).status).toBe(404);
  expect((await call(orgB, 'DELETE', `/v1/browsers/signing-keys/${old.id}`)).status).toBe(404);

  await flushAudit();
  const audits = await pg`SELECT action, resource_id, metadata FROM audit_events
                          WHERE org_id = ${orgA} AND status = 'ok' AND action IN ('browser.signing_key_rotate', 'browser.signing_key_delete')`;
  expect(audits.map((a: any) => `${a.action} ${a.resource_id}`).sort()).toEqual([`browser.signing_key_delete ${neu.id}`, `browser.signing_key_rotate ${old.id}`]);
  expect(audits.find((a: any) => a.action === 'browser.signing_key_rotate')?.metadata).toMatchObject({ new_key_id: neu.id, overlap_seconds: 3600 });
  for (const id of [onOld.id, onNew.id]) await call(orgA, 'DELETE', `/v1/browsers/${id}`);
}, 30_000);
