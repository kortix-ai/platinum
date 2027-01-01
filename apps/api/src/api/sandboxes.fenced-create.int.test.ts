// Real public native route and PostgreSQL. Host commands are committed, not sent to a live host.
import { afterAll, beforeAll, expect, spyOn } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import type { AuthCtx } from '../auth';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg, makeOrg, makeTemplate, makeHost } from '../test/factories';
import { sandboxesRoute } from './sandboxes';
import { apiOnError } from '../apiOnError';
import { loadConfig } from '../config';
import * as coordinator from '../globalRegionalCreate';
import * as policy from '../hostCommandPolicy';
import * as wake from '../commandWake';

const FLAG = 'flags.regional_create_idempotency';
let pg: ReturnType<typeof postgres>, org = '', other = '', host = '', template = '';
const app = new Hono<{ Variables: { auth: AuthCtx } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'org', orgId: c.req.header('x-test-org') ?? org,
    apiKeyId: c.req.header('x-test-actor') ?? 'actor-first', scopes: c.req.header('x-test-read-only') ? ['sandboxes:read'] : ['*'] });
  await next();
});
app.onError(apiOnError);
app.route('/v1/sandboxes', sandboxesRoute);
async function flag(on: boolean) {
  await pg`INSERT INTO app_config (key, value) VALUES (${FLAG}, ${pg.json(on)}) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`;
  await loadConfig();
}
const input = () => ({ template, cpu: 1, ram_mb: 512, disk_gb: 2 });
async function create(key: string, body: unknown = input(), headers: Record<string, string> = {}) {
  const res = await app.request('/v1/sandboxes', { method: 'POST', headers: {
    'content-type': 'application/json', 'idempotency-key': key, ...headers,
  }, body: JSON.stringify(body) });
  const value: unknown = await res.json();
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('expected object response');
  return { status: res.status, body: Object.fromEntries(Object.entries(value)) };
}
beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(8); org = await makeOrg(pg); other = await makeOrg(pg);
  host = await makeHost(pg, { state: 'ready', region: 'fr-par' });
  await pg`UPDATE hosts SET cpu_total=100, ram_total_mb=131072, disk_total_gb=1000,
    metadata=${pg.json({ cpu_used_pct: 1, mem_used_pct: 1, s3Configured: 'true' })} WHERE id=${host}`;
  template = await makeTemplate(pg, { state: 'ready', hostId: host });
  await flag(true);
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM app_config WHERE key=${FLAG}`; await loadConfig();
  await pg`DELETE FROM host_commands WHERE host_id=${host}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id IN (${org}, ${other}))`;
  await pg`DELETE FROM sandbox_idempotency_keys WHERE org_id IN (${org}, ${other})`;
  await pg`DELETE FROM regional_create_generations WHERE org_id IN (${org}, ${other})`;
  await pg`DELETE FROM webhook_create_receipts WHERE org_id IN (${org}, ${other})`;
  await pg`DELETE FROM sandboxes WHERE org_id IN (${org}, ${other})`;
  await pg`DELETE FROM templates WHERE id=${template}`; await pg`DELETE FROM hosts WHERE id=${host}`;
  await cleanupOrg(pg, org); await cleanupOrg(pg, other); await pg.end();
});

dbTest('public native same org/key across actors returns original 201 and body; other org is independent', async () => {
  const key = 'fenced-native-actors';
  const first = await create(key);
  expect(first.status, JSON.stringify(first.body)).toBe(201);
  expect(await create(key, input(), { 'x-test-actor': 'actor-second' })).toEqual(first);
  expect(await pg`SELECT id FROM sandboxes WHERE org_id=${org}`).toHaveLength(1);
  const independent = await create(key, input(), { 'x-test-org': other });
  expect(independent.status).toBe(201); expect(independent.body.id).not.toBe(first.body.id);
  const changed = await create(key, { ...input(), ignored_vendor_field: 'different' });
  expect(changed.status).toBe(422); expect(changed.body.code).toBe('idempotency_key_reused');
});

dbTest('concurrent actors create one object and one command; mutable state never changes the original response', async () => {
  const key = 'fenced-native-concurrent';
  const responses = await Promise.all(Array.from({ length: 5 }, (_, n) => create(key, input(), { 'x-test-actor': `race-${n}` })));
  for (const result of responses) expect(result).toEqual(responses[0]);
  const id = String(responses[0]?.body.id);
  expect(responses[0]?.status).toBe(201);
  expect(await pg`SELECT id FROM host_commands WHERE sandbox_id=${id}`).toHaveLength(1);
  await pg`UPDATE sandboxes SET state='running' WHERE id=${id}`;
  expect(await create(key)).toEqual(responses[0]);
});

dbTest('flag-off recovery and deleted object retry never fall through to actor-local creation', async () => {
  const key = 'fenced-native-disabled'; const first = await create(key);
  expect(first.status).toBe(201);
  await flag(false);
  try {
    expect(await create(key, input(), { 'x-test-actor': 'after-disable' })).toEqual(first);
    await pg`UPDATE sandboxes SET state='deleted', deleted_at=now() WHERE id=${String(first.body.id)}`;
    const retry = await create(key, input(), { 'x-test-actor': 'after-delete' });
    expect(retry.status).toBe(409);
    expect(await pg`SELECT id FROM host_commands WHERE sandbox_id=${String(first.body.id)}`).toHaveLength(1);
  } finally { await flag(true); }
});

dbTest('lost global finalization acknowledgement recovers the exact original regional result', async () => {
  const original = coordinator.completeGlobalRegionalCreate;
  const failure = spyOn(coordinator, 'completeGlobalRegionalCreate').mockImplementation(async (...args) => {
    await original(...args); throw new Error('synthetic lost global acknowledgement');
  });
  let first: Awaited<ReturnType<typeof create>>;
  try { first = await create('fenced-native-global-lost'); } finally { failure.mockRestore(); }
  expect(first.status).toBe(201);
  expect(await create('fenced-native-global-lost', input(), { 'x-test-actor': 'recovery' })).toEqual(first);
});

dbTest('regional terminal COMMIT acknowledgement loss recovers one sandbox without enqueueing again', async () => {
  const original = policy.enqueueSpawnAndCommit;
  const failure = spyOn(policy, 'enqueueSpawnAndCommit').mockImplementation(async (...args) => {
    const out = await original(...args);
    throw Object.assign(new Error('synthetic lost regional acknowledgement'), { code: 'CONNECTION_CLOSED', result: out });
  });
  const quiet = spyOn(wake, 'wakeHost').mockImplementation(() => {});
  let first: Awaited<ReturnType<typeof create>>;
  try { first = await create('fenced-native-regional-lost'); } finally { failure.mockRestore(); quiet.mockRestore(); }
  expect(first.status, JSON.stringify(first.body)).toBe(201);
  expect(await create('fenced-native-regional-lost', input(), { 'x-test-actor': 'recovery' })).toEqual(first);
  expect(await pg`SELECT id FROM host_commands WHERE sandbox_id=${String(first.body.id)}`).toHaveLength(1);
});

dbTest('expired committed key fails closed rather than creating another generation', async () => {
  const key = 'fenced-native-expired'; const first = await create(key); expect(first.status).toBe(201);
  await pg`UPDATE webhook_create_receipts SET created_at=now()-interval '25 hours' WHERE org_id=${org} AND key=${key}`;
  const result = await create(key, input(), { 'x-test-actor': 'expired-actor' });
  expect(result.status).toBe(409); expect(result.body.code).toBe('idempotency_reconciliation_required');
  expect(await pg`SELECT id FROM host_commands WHERE sandbox_id=${String(first.body.id)}`).toHaveLength(1);
});

dbTest('unsupported runner, image and root-volume requests are refused before any preparation', async () => {
  const { planDeps } = await import('../runners/apiRunner');
  let planned = 0;
  const lease = spyOn(planDeps, 'lease').mockImplementation(async () => { planned++; throw new Error('must not prepare'); });
  try {
    for (const [n, body] of [
      { runner: { size: '2vcpu', caches: [{ tag: 'cache', path: '/cache' }] } },
      { image: { base_image: 'ubuntu:24.04' } }, { ...input(), root_volume: true },
      { ...input(), wait: true }, { ...input(), envVars: { SYNTHETIC: 'value' } },
    ].entries()) {
      const result = await create(`fenced-unsupported-${n}`, body);
      expect(result.status).toBe(400); expect(result.body.code).toBe('regional_create_unsupported');
    }
    expect(planned).toBe(0);
    expect(await pg`SELECT id FROM volumes WHERE org_id=${org}`).toHaveLength(0);
  } finally { lease.mockRestore(); }
});

dbTest('replay survives template deprecation; archived admission is refused authoritatively', async () => {
  const key = 'fenced-native-template-deprecated'; const first = await create(key); expect(first.status).toBe(201);
  await pg`UPDATE templates SET state='deprecated' WHERE id=${template}`;
  try { expect(await create(key, input(), { 'x-test-actor': 'template-retry' })).toEqual(first); }
  finally { await pg`UPDATE templates SET state='ready' WHERE id=${template}`; }
  await pg`INSERT INTO org_tombstones (org_id, deleted_at) VALUES (${org}, now())`;
  try {
    const result = await create('fenced-native-archived');
    expect(result.status).toBe(403); expect(result.body.code).toBe('org_archived');
  } finally { await pg`DELETE FROM org_tombstones WHERE org_id=${org}`; }
});

dbTest('org erasure barrier waits for the real resource transaction; late initializer stays closed', async () => {
  const { closeNativeCreatesForErasure } = await import('../fencedNativeCreate');
  const { initializeRegionalCreate, lockRegionalCreate } = await import('../regionalCreateFence');
  const { db } = await import('../db/client');
  const { dbGlobal } = await import('../db/global');
  const request = { orgId: org, key: 'fenced-erasure-paused', operation: 'sandbox' as const,
    requestHash: 'synthetic-erasure-input', ownerRegion: 'single' };
  const admitted = await coordinator.admitGlobalRegionalCreate(dbGlobal, request);
  if (admitted.kind !== 'admitted') throw new Error('admission expected');
  await initializeRegionalCreate(db, admitted.identity);
  let release = () => {};
  const pause = new Promise<void>(resolve => { release = resolve; });
  let acquired = () => {};
  const ready = new Promise<void>(resolve => { acquired = resolve; });
  const worker = db.transaction(async tx => {
    await lockRegionalCreate(tx, admitted.identity); acquired(); await pause;
  });
  await ready;
  await pg`INSERT INTO org_tombstones (org_id, deleted_at) VALUES (${org}, now())`;
  let finished = false;
  const closure = closeNativeCreatesForErasure(org, true).then(() => { finished = true; });
  try {
    let blocked = false;
    for (let n = 0; n < 100; n++) {
      const [row] = await pg`SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE cardinality(pg_blocking_pids(pid))>0 AND query LIKE '%regional_create_generations%') AS blocked`;
      if (row.blocked) { blocked = true; break; }
      await Bun.sleep(10);
    }
    expect(blocked).toBe(true); expect(finished).toBe(false);
    release(); await worker; await closure;
    expect(await initializeRegionalCreate(db, admitted.identity)).toBe(false);
    await expect(db.transaction(tx => lockRegionalCreate(tx, admitted.identity))).rejects.toThrow('closed');
    const denied = await coordinator.admitGlobalRegionalCreate(dbGlobal, { ...request, key: 'fenced-erasure-after' });
    expect(denied.kind).toBe('archived');
  } finally {
    release(); await worker; await closure;
    await pg`DELETE FROM org_tombstones WHERE org_id=${org}`;
  }
});

dbTest('enabling canary never re-admits a live actor-local key from before cutover', async () => {
  await flag(false);
  const key = 'fenced-legacy-cutover';
  const first = await create(key); expect(first.status).toBe(201);
  await flag(true);
  for (const actor of ['actor-first', 'actor-after-cutover']) {
    const result = await create(key, input(), { 'x-test-actor': actor });
    expect(result.status).toBe(409); expect(result.body.code).toBe('idempotency_reconciliation_required');
  }
  expect(await pg`SELECT id FROM host_commands WHERE sandbox_id=${String(first.body.id)}`).toHaveLength(1);
});

dbTest('Apps trusted loopback retains its actor-local ownership contract with canary enabled', async () => {
  const { loopback } = await import('../apps/loopback');
  const response = await loopback(sandboxesRoute, { role: 'org', orgId: org, apiKeyId: null }, 'POST', '/', {
    headers: { 'idempotency-key': 'fenced-apps-loopback' }, body: { ...input(), metadata: { app: 'synthetic' }, skipWarmPool: true },
    vars: { recordOwner: async () => true },
  });
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  expect(await pg`SELECT key FROM webhook_create_receipts WHERE org_id=${org} AND key='fenced-apps-loopback'`).toHaveLength(0);
});

dbTest('bounded raw body and scoped caller cannot reach fenced admission', async () => {
  const key = 'fenced-scoped-replay';
  expect((await create(key)).status).toBe(201);
  expect((await create(key, input(), { 'x-test-read-only': '1' })).status).toBe(403);
  const oversized = await app.request('/v1/sandboxes', { method: 'POST', headers: {
    'content-type': 'application/json', 'idempotency-key': 'fenced-oversized-body',
  }, body: JSON.stringify({ ...input(), ignored: 'x'.repeat(1024 * 1024) }) });
  expect(oversized.status).toBe(413);
  expect(await pg`SELECT key FROM webhook_create_receipts WHERE org_id=${org} AND key='fenced-oversized-body'`).toHaveLength(0);
});

for (const state of ['closed', 'expired']) {
  dbTest(`lost finalization ack racing ${state} never returns the regional response`, async () => {
    const key = `fenced-finalize-race-${state}`;
    const original = coordinator.completeGlobalRegionalCreate;
    const failure = spyOn(coordinator, 'completeGlobalRegionalCreate').mockImplementation(async (global, id, result) => {
      await original(global, id, result);
      if (state === 'closed') await pg`UPDATE webhook_create_receipts SET phase='closed' WHERE org_id=${id.orgId} AND key=${id.key}`;
      else await pg`UPDATE webhook_create_receipts SET created_at=now()-interval '25 hours' WHERE org_id=${id.orgId} AND key=${id.key}`;
      throw new Error('synthetic acknowledgement lost after racing transition');
    });
    try {
      const result = await create(key);
      expect(result.status).toBe(409); expect(result.body.code).toBe('idempotency_reconciliation_required');
    } finally { failure.mockRestore(); }
  });
}
