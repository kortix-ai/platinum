// Real route/real Postgres: the global create namespace belongs to an org, not an actor or endpoint.
import { afterAll, beforeAll, expect, spyOn } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import type { AuthCtx } from '../auth';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';

process.env.PT_WEBHOOK_ALLOW_PRIVATE = '1';
process.env.PT_SECRETS_KEY = '5e'.repeat(32);
process.env.PT_SECRETS_ACTIVE_KID = 'K1';
process.env.PT_SECRETS_KEY_K1 = 'a1'.repeat(32);
const { webhooksRoute } = await import('./webhooks');
const { secretsRoute } = await import('./secrets');
const { loadConfig } = await import('../config');
const { dbGlobal } = await import('../db/global');
const { resetKeyringCache } = await import('../orgSecrets/crypto');
const FLAG = 'flags.global_create_idempotency';
let pg: ReturnType<typeof postgres>;
let org = '', other = '';
const app = new Hono<{ Variables: { auth: AuthCtx } }>();
app.use('*', async (c, next) => {
  c.set('auth', { orgId: c.req.header('x-test-org') ?? org,
    apiKeyId: c.req.header('x-test-actor') ?? 'key_first', role: 'org', scopes: [],
    orgRole: c.req.header('x-test-member') ? 'member' : 'owner' });
  await next();
});
const { apiOnError } = await import('../apiOnError');
app.onError(apiOnError);
app.route('/v1/webhooks', webhooksRoute);
app.route('/v1/secrets', secretsRoute);
async function flag(on: boolean) {
  await pg`INSERT INTO app_config (key, value) VALUES (${FLAG}, ${pg.json(on)})
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
  await loadConfig();
}
beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(8);
  org = await makeOrg(pg); other = await makeOrg(pg);
  await flag(true);
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM app_config WHERE key = ${FLAG}`;
  await loadConfig();
  await pg`DELETE FROM webhook_create_receipts WHERE org_id IN (${org}, ${other})`;
  await pg`DELETE FROM webhooks WHERE org_id IN (${org}, ${other})`;
  await pg`DELETE FROM org_secrets WHERE org_id IN (${org}, ${other})`;
  await cleanupOrg(pg, org); await cleanupOrg(pg, other); await pg.end();
});
const hook = { url: 'http://127.0.0.1:9/pdev-global-retry', events: ['sandbox.created'] };
const secret = (name: string) => ({ name, value: 'synthetic-low-entropy', allow: ['api.example.com'], headers: ['authorization'] });
async function create(surface: 'secrets' | 'webhooks', key: string | null, input: unknown, headers: Record<string, string> = {}) {
  const r = await app.request(`/v1/${surface}`, { method: 'POST', headers: {
    'content-type': 'application/json', ...(key === null ? {} : { 'idempotency-key': key }), ...headers,
  }, body: JSON.stringify(input) });
  const raw: unknown = await r.json();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('expected JSON object');
  const body: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) body[k] = v;
  return { status: r.status, body };
}

dbTest('same org/key across actors returns exactly the first secret metadata response', async () => {
  const input = secret('global_original');
  const first = await create('secrets', 'secret-replay-0001', input);
  expect(first.status).toBe(201);
  const retry = await create('secrets', 'secret-replay-0001', { headers: input.headers, allow: input.allow, value: input.value, name: input.name }, { 'x-test-actor': 'key_second' });
  expect(retry).toEqual(first);
  expect(JSON.stringify(first.body)).not.toContain(input.value);
  await pg`UPDATE org_secrets SET description = 'changed', current_gen = 2 WHERE id = ${String(first.body.id)}`;
  expect(await create('secrets', 'secret-replay-0001', input)).toEqual(first);
  const [receipt] = await pg`SELECT * FROM webhook_create_receipts WHERE org_id = ${org} AND key = 'secret-replay-0001'`;
  expect(JSON.stringify(receipt)).not.toContain(input.value);
  expect(receipt.response).not.toHaveProperty('value');
});

dbTest('one key cannot name both global create operations, in either order', async () => {
  expect((await create('webhooks', 'cross-hook-first-0001', hook)).status).toBe(201);
  const noSecret = await create('secrets', 'cross-hook-first-0001', secret('cross_loser'));
  expect(noSecret.status).toBe(422); expect(noSecret.body.code).toBe('idempotency_key_reused');
  expect(await pg`SELECT id FROM org_secrets WHERE org_id = ${org} AND name = 'cross_loser'`).toHaveLength(0);
  expect((await create('secrets', 'cross-secret-first-0001', secret('cross_winner'))).status).toBe(201);
  expect((await create('webhooks', 'cross-secret-first-0001', hook)).status).toBe(422);
});

dbTest('concurrent requests and cross-operation races commit exactly one winner', async () => {
  const input = secret('global_concurrent');
  const all = await Promise.all(Array.from({ length: 5 }, (_, i) => create('secrets', 'secret-concurrent-0001', input, { 'x-test-actor': `key_${i}` })));
  for (const result of all) { expect(result.status).toBe(201); expect(result).toEqual(all[0]); }
  const results = await Promise.all([
    create('secrets', 'cross-race-key-0001', secret('global_cross_race')),
    create('webhooks', 'cross-race-key-0001', hook),
  ]);
  expect(results.map((r) => r.status).sort()).toEqual([201, 422]);
  const [receipt] = await pg`SELECT * FROM webhook_create_receipts WHERE org_id = ${org} AND key = 'cross-race-key-0001'`;
  const winner = results.find((r) => r.status === 201);
  expect(receipt.webhook_id).toBe(winner?.body.id);
  expect(receipt.response).toEqual(Object.fromEntries(Object.entries(winner?.body ?? {}).filter(([k]) => k !== 'secret_returned_once')));
  const [{ n }] = await pg`SELECT count(*)::int AS n FROM org_secrets WHERE org_id = ${org} AND name = 'global_cross_race'`;
  expect(Number(n)).toBe(results[0].status === 201 ? 1 : 0);
});

dbTest('changed raw fields or credential value return 422 before fresh-body validation', async () => {
  const input = secret('global_changed');
  expect((await create('secrets', 'secret-changed-0001', input)).status).toBe(201);
  for (const changed of [{ ...input, value: 'different' }, { ...input, ignored: true }, { ...input, value: '' }, { name: 'invalid' }]) {
    const result = await create('secrets', 'secret-changed-0001', changed);
    expect(result.status).toBe(422); expect(result.body.code).toBe('idempotency_key_reused');
  }
});

dbTest('org isolation, member refusal and the 8/255-character boundary hold at the real route', async () => {
  const input = secret('global_scoped');
  const first = await create('secrets', 'secret-scope-0001', input);
  const independent = await create('secrets', 'secret-scope-0001', input, { 'x-test-org': other });
  expect(independent.status).toBe(201); expect(independent.body.id).not.toBe(first.body.id);
  expect((await create('secrets', 'secret-scope-0001', input, { 'x-test-member': '1' })).status).toBe(403);
  for (const key of ['', 'a'.repeat(7), 'a'.repeat(256)]) expect((await create('secrets', key, secret('invalid_key'))).status).toBe(400);
  for (const size of [8, 255]) expect((await create('secrets', 'a'.repeat(size), secret(`boundary_${size}`))).status).toBe(201);
});

dbTest('deleted secrets cannot recreate, expiry can select another create operation', async () => {
  const input = secret('global_expiry');
  const first = await create('secrets', 'secret-expiry-0001', input);
  expect(first.status).toBe(201);
  await pg`UPDATE org_secrets SET deleted_at = now() WHERE id = ${String(first.body.id)}`;
  const gone = await create('secrets', 'secret-expiry-0001', input);
  expect(gone.status).toBe(409); expect(gone.body.code).toBe('idempotency_replay_gone');
  await pg`UPDATE webhook_create_receipts SET created_at = now() - interval '24 hours 1 minute' WHERE org_id = ${org} AND key = 'secret-expiry-0001'`;
  const next = await create('webhooks', 'secret-expiry-0001', hook);
  expect(next.status).toBe(201);
  expect(await create('webhooks', 'secret-expiry-0001', hook)).toEqual(next);
});

dbTest('receipt COMMIT failure rolls back both secret rows and retry creates one', async () => {
  const fn = `pdev_global_fail_${process.pid}`;
  await pg.unsafe(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.key = 'global-rollback-0001' THEN RAISE EXCEPTION 'synthetic receipt failure'; END IF; RETURN NEW; END $$`);
  await pg.unsafe(`CREATE CONSTRAINT TRIGGER ${fn} AFTER INSERT ON webhook_create_receipts DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
  try {
    expect((await create('secrets', 'global-rollback-0001', secret('global_rollback'))).status).toBe(500);
    expect(await pg`SELECT id FROM org_secrets WHERE org_id = ${org} AND name = 'global_rollback'`).toHaveLength(0);
    expect(await pg`SELECT key FROM webhook_create_receipts WHERE org_id = ${org} AND key = 'global-rollback-0001'`).toHaveLength(0);
  } finally {
    await pg.unsafe(`DROP TRIGGER ${fn} ON webhook_create_receipts`);
    await pg.unsafe(`DROP FUNCTION ${fn}()`);
  }
  const result = await create('secrets', 'global-rollback-0001', secret('global_rollback'));
  expect(result.status).toBe(201);
  expect(await pg`SELECT gen FROM org_secret_versions WHERE secret_id = ${String(result.body.id)}`).toHaveLength(1);
});

dbTest('disabled and headerless creates retain the old behavior', async () => {
  await flag(false);
  try {
    const a = await create('secrets', 'disabled-key-0001', secret('disabled_first'));
    const b = await create('secrets', 'disabled-key-0001', secret('disabled_second'));
    expect(a.status).toBe(201); expect(b.status).toBe(201); expect(a.body.id).not.toBe(b.body.id);
  } finally { await flag(true); }
  expect((await create('secrets', null, secret('headerless_first'))).status).toBe(201);
  expect((await create('secrets', null, secret('headerless_second'))).status).toBe(201);
});

dbTest('a committed transaction with a lost acknowledgement replays its original response', async () => {
  const original = dbGlobal.transaction.bind(dbGlobal);
  const lost = spyOn(dbGlobal, 'transaction').mockImplementation(async (fn, config) => {
    await original(fn, config);
    throw new Error('synthetic lost COMMIT acknowledgement');
  });
  try {
    expect((await create('secrets', 'lost-commit-ack-0001', secret('global_lost_ack'))).status).toBe(500);
  } finally { lost.mockRestore(); }
  const [receipt] = await pg`SELECT response FROM webhook_create_receipts WHERE org_id = ${org} AND key = 'lost-commit-ack-0001'`;
  const replay = await create('secrets', 'lost-commit-ack-0001', secret('global_lost_ack'));
  expect(replay).toEqual({ status: 201, body: receipt.response });
  expect(await pg`SELECT id FROM org_secrets WHERE org_id = ${org} AND name = 'global_lost_ack'`).toHaveLength(1);
});

dbTest('replay precedes quota and old fingerprints survive key rotation, but fail closed without their key', async () => {
  const input = secret('global_rotated_key');
  const first = await create('secrets', 'secret-rotation-0001', input);
  expect(first.status).toBe(201);
  process.env.PT_SECRETS_ACTIVE_KID = 'K2';
  process.env.PT_SECRETS_KEY_K2 = 'b2'.repeat(32);
  process.env.PT_SECRETS_PER_ORG_MAX = '1';
  resetKeyringCache();
  try {
    expect(await create('secrets', 'secret-rotation-0001', input)).toEqual(first);
    expect((await create('secrets', 'secret-at-cap-0001', secret('global_at_cap'))).status).toBe(409);
    delete process.env.PT_SECRETS_KEY_K1;
    resetKeyringCache();
    expect((await create('secrets', 'secret-rotation-0001', input)).status).toBe(500);
    expect(await pg`SELECT id FROM org_secrets WHERE org_id = ${org} AND name = 'global_rotated_key'`).toHaveLength(1);
  } finally {
    process.env.PT_SECRETS_KEY_K1 = 'a1'.repeat(32);
    process.env.PT_SECRETS_ACTIVE_KID = 'K1';
    delete process.env.PT_SECRETS_KEY_K2;
    delete process.env.PT_SECRETS_PER_ORG_MAX;
    resetKeyringCache();
  }
});

dbTest('a waiter evaluates 24-hour expiry after taking the global lock, not at BEGIN', async () => {
  const input = secret('global_expiry_wait');
  const first = await create('secrets', 'wait-expiry-key-0001', input);
  expect(first.status).toBe(201);
  let release = () => {};
  let locked = () => {};
  const ready = new Promise<void>((resolve) => { locked = resolve; });
  const hold = new Promise<void>((resolve) => { release = resolve; });
  const blocker = pg.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`webhook-create:${org}`}, 0))`;
    // A prior generation is not visible to the waiter's early lookup until
    // this transaction commits. It expires while the waiter holds an old BEGIN.
    await tx`INSERT INTO webhook_create_receipts (org_id, key, operation, request_hash, webhook_id, response, created_at)
      SELECT org_id, 'wait-hidden-key-0001', operation, request_hash, webhook_id, response,
        clock_timestamp() - interval '24 hours' + interval '1 second'
      FROM webhook_create_receipts WHERE org_id = ${org} AND key = 'wait-expiry-key-0001'`;
    locked(); await hold;
  });
  await ready;
  const waiter = create('secrets', 'wait-hidden-key-0001', secret('global_expiry_after_wait'));
  try { await Bun.sleep(1200); } finally { release(); await blocker; }
  const next = await waiter;
  expect(next.status).toBe(201); expect(next.body.id).not.toBe(first.body.id);
  expect(await create('secrets', 'wait-hidden-key-0001', secret('global_expiry_after_wait'))).toEqual(next);
}, 10_000);

dbTest('a regional control plane uses the global writer even with no local replicas', async () => {
  const input = secret('global_regional');
  const first = await create('secrets', 'secret-regional-0001', input);
  expect(first.status).toBe(201);
  const { url } = await import('../db/client');
  const regional = new URL(url);
  regional.searchParams.set('options', '-csearch_path=pdev_missing_replica');
  const route = new URL('./secrets.ts', import.meta.url).href;
  const config = new URL('../config.ts', import.meta.url).href;
  const global = new URL('../db/global.ts', import.meta.url).href;
  const child = Bun.spawn([process.execPath, '--eval', `
    import { Hono } from 'hono';
    import { secretsRoute } from ${JSON.stringify(route)};
    import { setConfig } from ${JSON.stringify(config)};
    import { GLOBAL_DB_IS_SEPARATE } from ${JSON.stringify(global)};
    await setConfig('flags.global_create_idempotency', true, 'synthetic-regional-test');
    const app = new Hono();
    app.use('*', async (c, next) => { c.set('auth', { orgId: process.env.TEST_ORG, role: 'org', apiKeyId: 'key_regional', scopes: [], orgRole: 'owner' }); await next(); });
    app.route('/v1/secrets', secretsRoute);
    const r = await app.request('/v1/secrets', { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': 'secret-regional-0001' }, body: process.env.TEST_BODY });
    console.log('RESULT ' + JSON.stringify({ separate: GLOBAL_DB_IS_SEPARATE, status: r.status, body: await r.json() }));
    process.exit(0);
  `], { env: { ...process.env, DATABASE_URL: regional.toString(), PT_DATABASE_URL_GLOBAL: url,
    TEST_ORG: org, TEST_BODY: JSON.stringify(input) }, stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  const line = stdout.split('\n').find((l) => l.startsWith('RESULT '));
  if (exit || !line) throw new Error(`regional child failed: ${stderr.slice(-1000)}`);
  expect(JSON.parse(line.slice(7))).toEqual({ separate: true, ...first });
}, 15_000);

dbTest('expired regional coordinator reservations block both global writers without new resources', async () => {
  const { admitGlobalRegionalCreate } = await import('../globalRegionalCreate');
  const receiptName = 'regional-reservation-0001';
  const admitted = await admitGlobalRegionalCreate(dbGlobal, { orgId: org, key: receiptName, operation: 'sandbox',
    requestHash: 'synthetic-raw-native-body', ownerRegion: 'another-region' });
  expect(admitted.kind).toBe('admitted');
  await pg`UPDATE webhook_create_receipts SET created_at=clock_timestamp()-interval '25 hours' WHERE org_id=${org} AND key=${receiptName}`;
  const results = await Promise.all([
    create('secrets', receiptName, secret('regional_reservation_loser')),
    create('webhooks', receiptName, hook),
  ]);
  for (const result of results) {
    expect(result.status).toBe(422); expect(result.body.code).toBe('idempotency_key_reused');
  }
  expect(await pg`SELECT id FROM org_secrets WHERE org_id=${org} AND name='regional_reservation_loser'`).toHaveLength(0);
  const [retained] = await pg`SELECT operation_id, operation FROM webhook_create_receipts WHERE org_id=${org} AND key=${receiptName}`;
  if (admitted.kind !== 'admitted') throw new Error('coordinator not admitted');
  expect(retained?.operation_id).toBe(admitted.identity.operationId);
  expect(retained?.operation).toBe('sandbox');
});

dbTest('legacy webhook receipts retain their namespace under the shared flag', async () => {
  const { canonicalJson, sha256hex } = await import('../idempotency');
  const id = `wh_legacy_global_${process.pid}`;
  const returnedSecret = 'synthetic-legacy-signing-secret';
  const response = { id, url: hook.url, events: hook.events };
  await pg`INSERT INTO webhooks (id, org_id, url, events, secret)
    VALUES (${id}, ${org}, ${hook.url}, ${pg.json(hook.events)}, ${returnedSecret})`;
  // Omitting operation is exactly the deployed pre-migration writer's INSERT.
  await pg`INSERT INTO webhook_create_receipts (org_id, key, request_hash, webhook_id, response)
    VALUES (${org}, 'legacy-shared-key-0001', ${sha256hex(canonicalJson(hook))}, ${id}, ${pg.json(response)})`;
  expect(await create('webhooks', 'legacy-shared-key-0001', hook)).toEqual({ status: 201,
    body: { ...response, secret_returned_once: returnedSecret } });
  expect((await create('secrets', 'legacy-shared-key-0001', secret('legacy_key_loser'))).status).toBe(422);
});

dbTest('retained native reservations block both global writers after all create flags are disabled', async () => {
  const { admitGlobalRegionalCreate } = await import('../globalRegionalCreate');
  const key = 'disabled-regional-reservation';
  expect((await admitGlobalRegionalCreate(dbGlobal, { orgId: org, key, operation: 'sandbox', requestHash: 'synthetic-native', ownerRegion: 'single' })).kind).toBe('admitted');
  await flag(false);
  try {
    for (const [surface, body] of [['secrets', secret('disabled_loser')], ['webhooks', hook]] as const) {
      const result = await create(surface, key, body);
      expect(result.status).toBe(422); expect(result.body.code).toBe('idempotency_key_reused');
    }
  } finally { await flag(true); }
});
