// Real route and PostgreSQL: a lost create response must not make another hook.
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import type { AuthCtx } from '../auth';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';

process.env.PT_WEBHOOK_ALLOW_PRIVATE = '1';
process.env.PT_SECRETS_KEY = '5e'.repeat(32);
const { webhooksRoute } = await import('./webhooks');
const { loadConfig } = await import('../config');
const FLAG = 'flags.webhook_create_idempotency';
let pg: ReturnType<typeof postgres>;
let org = '', other = '';
const app = new Hono<{ Variables: { auth: AuthCtx } }>();
app.use('*', async (c, next) => {
  c.set('auth', { orgId: c.req.header('x-test-org') ?? org,
    apiKeyId: c.req.header('x-test-actor') ?? 'key_first', role: 'org', scopes: [],
    orgRole: c.req.header('x-test-member') ? 'member' : 'owner', oauth: c.req.header('x-test-oauth') === '1' });
  await next();
});
const { apiOnError } = await import('../apiOnError');
app.onError(apiOnError);
app.route('/v1/webhooks', webhooksRoute);

async function flag(on: boolean) {
  await pg`INSERT INTO app_config (key, value) VALUES (${FLAG}, ${pg.json(on)})
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
  await loadConfig();
}
beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(4);
  org = await makeOrg(pg); other = await makeOrg(pg);
  await flag(true);
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM app_config WHERE key = ${FLAG}`;
  await loadConfig();
  // The regression also runs against the baseline, before this table exists.
  const [{ present }] = await pg`SELECT to_regclass('webhook_create_receipts') IS NOT NULL AS present`;
  if (present) await pg`DELETE FROM webhook_create_receipts WHERE org_id IN (${org}, ${other})`;
  await pg`DELETE FROM webhooks WHERE org_id IN (${org}, ${other})`;
  await cleanupOrg(pg, org); await cleanupOrg(pg, other); await pg.end();
});
function idOf(response: { body: Record<string, unknown> }): string {
  const id = response.body.id;
  if (typeof id !== 'string') throw new Error('missing webhook id');
  return id;
}
const body = { url: 'http://127.0.0.1:9/pdev-retry', events: ['sandbox.created'] };
async function create(key: string | null, input: unknown = body, headers: Record<string, string> = {}) {
  const r = await app.request('/v1/webhooks', { method: 'POST', headers: {
    'content-type': 'application/json', ...(key === null ? {} : { 'idempotency-key': key }), ...headers,
  }, body: JSON.stringify(input) });
  const response: unknown = await r.json();
  if (!response || typeof response !== 'object' || Array.isArray(response)) throw new Error('expected JSON object');
  const object: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(response)) object[k] = v;
  return { status: r.status, body: object }; 
}

dbTest('same org and key returns the original 201 and generated secret across actors', async () => {
  const a = await create('same-key-0001');
  const b = await create('same-key-0001', { events: body.events, url: body.url }, { 'x-test-actor': 'key_second' });
  expect(a.status).toBe(201);
  expect(b).toEqual(a);
  expect((await pg`SELECT id FROM webhooks WHERE org_id = ${org} AND id = ${idOf(a)}`).length).toBe(1);
});

dbTest('concurrent retries commit one hook and one original response', async () => {
  const results = await Promise.all(Array.from({ length: 5 }, () => create('race-key-0001')));
  expect(results.every((r) => r.status === 201)).toBe(true);
  for (const r of results) expect(r).toEqual(results[0]);
});

dbTest('changed URL, event or supplied secret refuses reuse with 422', async () => {
  const input = { ...body, secret: 'synthetic-signing-secret-0000' };
  expect((await create('diff-key-0001', input)).status).toBe(201);
  for (const changed of [{ ...input, url: `${body.url}/other` }, { ...input, events: ['sandbox.deleted'] },
    { ...input, secret: 'synthetic-signing-secret-1111' },
    { ...input, secret: 'short' }, { ...input, events: ['not-an-event'] }, { url: 'bad' }]) {
    const r = await create('diff-key-0001', changed);
    expect(r.status).toBe(422);
    expect(r.body.code).toBe('idempotency_key_reused');
  }
});

dbTest('another org has its own key; a member cannot disclose the original secret', async () => {
  const a = await create('scope-key-0001');
  const b = await create('scope-key-0001', body, { 'x-test-org': other });
  expect(b.status).toBe(201); expect(b.body.id).not.toBe(a.body.id);
  const denied = await create('scope-key-0001', body, { 'x-test-member': '1' });
  expect(denied.status).toBe(403); expect(denied.body.secret_returned_once).toBeUndefined();
});

dbTest('invalid key boundaries are 400 and create no hook', async () => {
  for (const key of ['', 'a'.repeat(7), 'a'.repeat(256)]) {
    expect((await create(key)).status).toBe(400);
  }
  for (const key of ['a'.repeat(8), 'a'.repeat(255)]) expect((await create(key)).status).toBe(201);
});

dbTest('flag off and headerless requests preserve independent creates', async () => {
  await flag(false);
  try {
    const a = await create('legacy-key-0001'); const b = await create('legacy-key-0001');
    expect(a.status).toBe(201); expect(b.status).toBe(201); expect(b.body.id).not.toBe(a.body.id);
  } finally { await flag(true); }
  const a = await create(null); const b = await create(null);
  expect(a.status).toBe(201); expect(b.status).toBe(201); expect(b.body.id).not.toBe(a.body.id);
});

dbTest('replay at the cap survives PATCH and reads the secret only from its hook', async () => {
  const a = await create('cap-key-0001', body, { 'x-test-org': other });
  expect(a.status).toBe(201);
  await pg`UPDATE webhooks SET url = 'http://127.0.0.1:9/changed', events = '["*"]' WHERE id = ${idOf(a)}`;
  const [{ n }] = await pg`SELECT count(*)::int AS n FROM webhooks WHERE org_id = ${other}`;
  for (let i = Number(n); i < 20; i++) await pg`INSERT INTO webhooks (id, org_id, url, events, secret)
    VALUES (${`wh_cap_${process.pid}_${i}`}, ${other}, 'http://127.0.0.1:9/filler', '["*"]', 'synthetic-filler-secret')`;
  expect(await create('cap-key-0001', body, { 'x-test-org': other })).toEqual(a);
  const [receipt] = await pg`SELECT * FROM webhook_create_receipts WHERE org_id = ${other} AND key = 'cap-key-0001'`;
  expect(JSON.stringify(receipt)).not.toContain(a.body.secret_returned_once);
  expect(receipt.response).not.toHaveProperty('secret_returned_once');
  const denied = await create('cap-key-0001', body, { 'x-test-org': other, 'x-test-oauth': '1' });
  expect(denied.status).toBe(403); expect(denied.body.secret_returned_once).toBeUndefined();
  await pg`DELETE FROM webhooks WHERE id = ${idOf(a)}`;
  const gone = await create('cap-key-0001', body, { 'x-test-org': other });
  expect(gone.status).toBe(409); expect(gone.body.code).toBe('idempotency_replay_gone');
  expect((await pg`SELECT count(*)::int AS n FROM webhooks WHERE org_id = ${other}`)[0].n).toBe(19);
});

dbTest('24-hour expiry permits a fresh request without waiting for a sweeper', async () => {
  const a = await create('expiry-key-0001');
  expect(a.status).toBe(201);
  await pg`UPDATE webhook_create_receipts SET created_at = now() - interval '23 hours 59 minutes'
    WHERE org_id = ${org} AND key = 'expiry-key-0001'`;
  expect(await create('expiry-key-0001')).toEqual(a);
  await pg`UPDATE webhook_create_receipts SET created_at = now() - interval '24 hours 1 minute'
    WHERE org_id = ${org} AND key = 'expiry-key-0001'`;
  const b = await create('expiry-key-0001', { ...body, events: ['sandbox.deleted'] });
  expect(b.status).toBe(201); expect(b.body.id).not.toBe(a.body.id);
});

dbTest('a receipt COMMIT failure rolls back the hook and can be retried', async () => {
  const suffix = String(process.pid);
  const fn = `pdev_fail_receipt_${suffix}`;
  await pg.unsafe(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.key = 'rollback-key-0001' THEN RAISE EXCEPTION 'synthetic receipt commit failure'; END IF; RETURN NEW; END $$`);
  await pg.unsafe(`CREATE CONSTRAINT TRIGGER ${fn} AFTER INSERT ON webhook_create_receipts
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
  const [{ n: before }] = await pg`SELECT count(*)::int AS n FROM webhooks WHERE org_id = ${org}`;
  try {
    expect((await create('rollback-key-0001')).status).toBe(500);
    expect((await pg`SELECT count(*)::int AS n FROM webhooks WHERE org_id = ${org}`)[0].n).toBe(before);
    expect(await pg`SELECT key FROM webhook_create_receipts WHERE org_id = ${org} AND key = 'rollback-key-0001'`).toHaveLength(0);
  } finally {
    await pg.unsafe(`DROP TRIGGER ${fn} ON webhook_create_receipts`);
    await pg.unsafe(`DROP FUNCTION ${fn}()`);
  }
  expect((await create('rollback-key-0001')).status).toBe(201);
});

dbTest('a stale regional replica never supplies the replay or its signing secret', async () => {
  // Point the child's regional db at an empty schema. There is deliberately no
  // hook or receipt replica to read; the authoritative global db has both.
  const regionalKey = ['regional', 'key', '0001'].join('-');
  const a = await create(regionalKey);
  expect(a.status).toBe(201);
  const { url } = await import('../db/client');
  const regional = new URL(url);
  regional.searchParams.set('options', '-csearch_path=pdev_missing_replica');
  const route = new URL('./webhooks.ts', import.meta.url).href;
  const config = new URL('../config.ts', import.meta.url).href;
  const global = new URL('../db/global.ts', import.meta.url).href;
  const child = Bun.spawn([process.execPath, '--eval', `
    import { Hono } from 'hono';
    import { webhooksRoute } from ${JSON.stringify(route)};
    import { setConfig } from ${JSON.stringify(config)};
    import { GLOBAL_DB_IS_SEPARATE } from ${JSON.stringify(global)};
    await setConfig('flags.webhook_create_idempotency', true, 'synthetic-regional-test');
    const app = new Hono();
    app.use('*', async (c, next) => { c.set('auth', { orgId: process.env.TEST_ORG, role: 'org', apiKeyId: 'key_regional', scopes: [], orgRole: 'owner' }); await next(); });
    app.route('/v1/webhooks', webhooksRoute);
    const r = await app.request('/v1/webhooks', { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': process.env.TEST_KEY }, body: process.env.TEST_BODY });
    const b = await r.json();
    console.log('RESULT ' + JSON.stringify({ separate: GLOBAL_DB_IS_SEPARATE, status: r.status, id: b.id, sameSecret: b.secret_returned_once === process.env.TEST_SECRET }));
    process.exit(0);
  `], { env: { ...process.env, DATABASE_URL: regional.toString(), PT_DATABASE_URL_GLOBAL: url,
    TEST_ORG: org, TEST_KEY: regionalKey, TEST_BODY: JSON.stringify(body), TEST_SECRET: String(a.body.secret_returned_once) }, stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  const line = stdout.split('\n').find((l) => l.startsWith('RESULT '));
  if (exit || !line) throw new Error(`regional child failed: ${stderr.slice(-1000)}`);
  expect(JSON.parse(line.slice(7))).toEqual({ separate: true, status: 201, id: a.body.id, sameSecret: true });
}, 15_000);
