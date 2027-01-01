// Internal coordinator, not HTTP integration. Each regional database is independent.
import { afterAll, beforeAll, expect } from 'bun:test';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { sql } from 'drizzle-orm';
import { DB_READY, dbTest, intPg } from './test/integration';
import { url, type db as RegionalDb } from './db/client';
import { dbGlobal } from './db/global';
import * as schema from './db/schema';
import { makeOrg, cleanupOrg } from './test/factories';
import { globalCreateReceipt, purgeGlobalCreateResponses } from './globalCreateReceipt';
import { admitGlobalRegionalCreate, completeGlobalRegionalCreate, closeGlobalRegionalCreate, type GlobalRegionalIdentity } from './globalRegionalCreate';
import { initializeRegionalCreate, lockRegionalCreate, recordRegionalCreate } from './regionalCreateFence';
import { pipelinedTransaction } from './db/pipeline';
import { withPreparedStatements } from './db/prepare';

let pg: ReturnType<typeof postgres>, org = '', other = '';
const databases: string[] = [];
const clients: ReturnType<typeof postgres>[] = [];
const regions = new Map<string, typeof RegionalDb>();
function barrier() {
  let release = () => {};
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}
beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(4); org = await makeOrg(pg); other = await makeOrg(pg);
  for (const prepare of [false, true]) {
    const name = `platinum_test_coord_${process.pid}_${prepare ? 'p' : 'u'}`;
    await pg.unsafe(`CREATE DATABASE ${name}`); databases.push(name);
    const target = new URL(url); target.pathname = '/' + name;
    const client = postgres(target.toString(), { max: 4, prepare, onnotice() {} }); clients.push(client);
    await client.unsafe(await Bun.file(new URL('../drizzle/migrations/0279_regional_create_generations.sql', import.meta.url)).text());
    await client.unsafe('CREATE TABLE coordinator_objects (id text PRIMARY KEY)');
    regions.set(prepare ? 'region-p' : 'region-u', drizzle(withPreparedStatements(client, prepare), { schema }));
  }
});
afterAll(async () => {
  for (const client of clients) await client.end({ timeout: 2 });
  if (!pg) return;
  for (const name of databases) await pg.unsafe(`DROP DATABASE ${name} WITH (FORCE)`);
  await pg`DELETE FROM webhook_create_receipts WHERE org_id IN (${org}, ${other})`;
  await cleanupOrg(pg, org); await cleanupOrg(pg, other); await pg.end();
});
// This protocol fixture creates no preparation effects; public callers must supply
// their durable preparation-retirement barrier, not this fixture acknowledgement.
async function noPreparation() {}
async function region(name: string) {
  const db = regions.get(name);
  if (!db) throw new Error('unknown authoritative region');
  return db;
}
function request(key: string, ownerRegion = 'region-u') {
  return { orgId: org, key, ownerRegion, operation: 'sandbox' as const, requestHash: 'raw-adapter-fingerprint-a' };
}
async function admit(key: string, ownerRegion = 'region-u') {
  const result = await admitGlobalRegionalCreate(dbGlobal, request(key, ownerRegion));
  if (result.kind !== 'admitted') throw new Error(`expected admission, got ${result.kind}`);
  return result.identity;
}
async function expire(key: string) {
  await pg`UPDATE webhook_create_receipts SET created_at=clock_timestamp()-interval '25 hours' WHERE org_id=${org} AND key=${key}`;
}
async function create(id: GlobalRegionalIdentity) {
  const db = await region(id.ownerRegion);
  await initializeRegionalCreate(db, id);
  return pipelinedTransaction(db, async tx => {
    const fence = { select: tx.select.bind(tx), insert: tx.insert.bind(tx), update: tx.update.bind(tx) };
    const prior = await lockRegionalCreate(fence, id);
    if (prior.resourceId) return prior.resourceId;
    const resourceId = crypto.randomUUID();
    await tx.execute(sql`INSERT INTO coordinator_objects(id) VALUES (${resourceId})`);
    await recordRegionalCreate(fence, id, resourceId);
    await tx.send([sql`SELECT 1`], { commit: true });
    return resourceId;
  });
}

dbTest('org/key admission fixes identity and owner under concurrency; raw-body and operation conflict', async () => {
  const results = await Promise.all(Array.from({ length: 8 }, (_, n) => admitGlobalRegionalCreate(dbGlobal, request('coordinator-race', n % 2 ? 'region-p' : 'region-u'))));
  expect(results.filter(x => x.kind === 'admitted')).toHaveLength(1);
  const first = results[0];
  if (!('identity' in first)) throw new Error('missing identity');
  for (const result of results) {
    expect(['admitted', 'pending']).toContain(result.kind);
    if ('identity' in result) expect(result.identity).toEqual(first.identity);
  }
  expect((await admitGlobalRegionalCreate(dbGlobal, { ...request('coordinator-race'), requestHash: 'changed-ignored-vendor-field' })).kind).toBe('conflict');
  expect((await admitGlobalRegionalCreate(dbGlobal, { ...request('coordinator-race'), operation: 'e2b' })).kind).toBe('conflict');
  expect((await admitGlobalRegionalCreate(dbGlobal, { ...request('coordinator-race'), orgId: other })).kind).toBe('admitted');
});

for (const owner of ['region-u', 'region-p']) {
  dbTest(`commit recovery and outward finalization are immutable across independent DBs: ${owner}`, async () => {
    const key = 'coordinator-complete-' + owner, id = await admit(key, owner);
    const [a, b] = await Promise.all([create(id), create(id)]);
    expect(a).toBe(b);
    const result = { resourceId: a, status: 201, response: { id: a, original: true } };
    const lostAcknowledgement = async () => {
      expect(await completeGlobalRegionalCreate(dbGlobal, id, result)).toBe(true);
      throw new Error('lost finalization return after durable commit');
    };
    await expect(lostAcknowledgement()).rejects.toThrow('lost finalization');
    expect(await completeGlobalRegionalCreate(dbGlobal, id, { ...result, status: 202, response: { changed: true } })).toBe(false);
    expect(await admitGlobalRegionalCreate(dbGlobal, request(key, 'ingress-not-owner'))).toMatchObject({ kind: 'replay', identity: id, status: 201, response: result.response });
    await expire(key);
    expect((await admitGlobalRegionalCreate(dbGlobal, request(key))).kind).toBe('reconcile');
    expect(await closeGlobalRegionalCreate(dbGlobal, id, region, noPreparation)).toEqual({ resourceId: a });
    expect(await initializeRegionalCreate(await region(owner), id)).toBe(false);
    // Expired and closed, but a committed pointer is never permission to create again.
    expect(await admitGlobalRegionalCreate(dbGlobal, request(key))).toMatchObject({ kind: 'reconcile', resourceId: a });
  });

  dbTest(`failed global closure commit recovers the already-closed owner, never opens another generation: ${owner}`, async () => {
    const key = 'coordinator-close-failure-' + owner, id = await admit(key, owner);
    await initializeRegionalCreate(await region(owner), id); await expire(key);
    const trigger = `coordinator_close_failure_${process.pid}`;
    await pg.unsafe(`CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.key = '${key}' AND NEW.phase = 'closed' THEN RAISE EXCEPTION 'synthetic close publication failure'; END IF;
      RETURN NEW; END $$`);
    await pg.unsafe(`CREATE CONSTRAINT TRIGGER ${trigger} AFTER UPDATE ON webhook_create_receipts DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW EXECUTE FUNCTION ${trigger}()`);
    try {
      await expect(closeGlobalRegionalCreate(dbGlobal, id, region, noPreparation)).rejects.toThrow('synthetic close publication failure');
      expect(await initializeRegionalCreate(await region(owner), id)).toBe(false);
      expect((await admitGlobalRegionalCreate(dbGlobal, request(key))).kind).toBe('reconcile');
    } finally {
      await pg.unsafe(`DROP TRIGGER ${trigger} ON webhook_create_receipts`);
      await pg.unsafe(`DROP FUNCTION ${trigger}()`);
    }
    expect(await closeGlobalRegionalCreate(dbGlobal, id, region, noPreparation)).toEqual({ resourceId: null });
    expect((await admit(key)).generation).toBe(2n);
  });

  dbTest(`unknown closure cannot reuse; acknowledged closed-empty advances and fences stale completion: ${owner}`, async () => {
    const key = 'coordinator-empty-' + owner, id = await admit(key, owner);
    await expire(key);
    await expect(closeGlobalRegionalCreate(dbGlobal, id, async () => { throw new Error('lost owner connection'); }, noPreparation)).rejects.toThrow('lost owner connection');
    expect((await admitGlobalRegionalCreate(dbGlobal, request(key))).kind).toBe('reconcile');
    const lostClose = async () => {
      await closeGlobalRegionalCreate(dbGlobal, id, region, noPreparation);
      throw new Error('lost closure return after durable commit');
    };
    await expect(lostClose()).rejects.toThrow('lost closure return');
    expect(await closeGlobalRegionalCreate(dbGlobal, id, region, noPreparation)).toEqual({ resourceId: null });
    const next = await admit(key, owner === 'region-u' ? 'region-p' : 'region-u');
    expect(next.generation).toBe(2n); expect(next.operationId).not.toBe(id.operationId);
    expect(await completeGlobalRegionalCreate(dbGlobal, id, { resourceId: 'stale', status: 201, response: {} })).toBe(false);
    expect(await closeGlobalRegionalCreate(dbGlobal, id, region, noPreparation)).toBeNull();
    expect(await initializeRegionalCreate(await region(owner), id)).toBe(false);
    expect((await admitGlobalRegionalCreate(dbGlobal, request(key))).kind).toBe('pending');
  });
}

dbTest('regional closure waits on worker COMMIT without an open global org lock/transaction', async () => {
  const key = 'coordinator-contention', id = await admit(key);
  const db = await region(id.ownerRegion);
  await initializeRegionalCreate(db, id); await expire(key);
  const locked = barrier(), release = barrier(), selectingRegion = barrier();
  const write = db.transaction(async tx => {
    await lockRegionalCreate(tx, id); locked.release(); await release.promise;
    await tx.execute(sql`INSERT INTO coordinator_objects(id) VALUES ('contention-object')`);
    await recordRegionalCreate(tx, id, 'contention-object');
  });
  await locked.promise;
  let finished = false;
  const close = closeGlobalRegionalCreate(dbGlobal, id, async owner => { selectingRegion.release(); return region(owner); }, noPreparation);
  const closing = close.finally(() => { finished = true; });
  try {
    await selectingRegion.promise;
    // The global org lock must have been released while regional close waits.
    const unrelated = admitGlobalRegionalCreate(dbGlobal, request('unrelated-key'));
    expect(await Promise.race([unrelated.then(r => r.kind), Bun.sleep(2000).then(() => 'global-lock-held')])).toBe('admitted');
    expect(finished).toBe(false);
  } finally { release.release(); await write; }
  expect(await closing).toEqual({ resourceId: 'contention-object' });
});

dbTest('empty regional closure without preparation retirement never admits a new generation', async () => {
  const key = 'coordinator-preparation-unknown', id = await admit(key);
  await expire(key);
  await expect(closeGlobalRegionalCreate(dbGlobal, id, region, async actual => {
    expect(actual).toEqual(id);
    throw new Error('preparation retirement unacknowledged');
  })).rejects.toThrow('preparation retirement unacknowledged');
  expect((await admitGlobalRegionalCreate(dbGlobal, request(key))).kind).toBe('reconcile');
  expect(await initializeRegionalCreate(await region(id.ownerRegion), id)).toBe(false);
  await closeGlobalRegionalCreate(dbGlobal, id, region, noPreparation);
  expect((await admit(key)).generation).toBe(2n);
});

dbTest('conflicting global and regional committed evidence fails closed', async () => {
  const key = 'coordinator-mismatched-resource', id = await admit(key);
  const resource = await create(id);
  await completeGlobalRegionalCreate(dbGlobal, id, { resourceId: 'different-pointer', status: 201, response: {} });
  await expire(key);
  expect(await closeGlobalRegionalCreate(dbGlobal, id, region, noPreparation)).toBeNull();
  expect((await admitGlobalRegionalCreate(dbGlobal, request(key))).kind).toBe('reconcile');
  expect(await globalCreateReceipt(dbGlobal, org, key)).toMatchObject({ webhookId: 'different-pointer', phase: 'closing' });
  expect(resource).not.toBe('different-pointer');
});

dbTest('a delayed closer cannot overwrite a newer generation or its owner', async () => {
  const key = 'coordinator-delayed-close', id = await admit(key);
  await expire(key);
  const entered = barrier(), resume = barrier();
  const late = closeGlobalRegionalCreate(dbGlobal, id, async owner => { entered.release(); await resume.promise; return region(owner); }, noPreparation);
  await entered.promise;
  try {
    await closeGlobalRegionalCreate(dbGlobal, id, region, noPreparation);
    const next = await admit(key, 'region-p');
    resume.release();
    expect(await late).toBeNull();
    expect(await admitGlobalRegionalCreate(dbGlobal, request(key))).toMatchObject({ kind: 'pending', identity: next });
  } finally { resume.release(); await late; }
});

dbTest('live global receipts conflict; expired global receipts admit without altering the atomic writer contract', async () => {
  const key = 'coordinator-legacy-global';
  await pg`INSERT INTO webhook_create_receipts(org_id,key,operation,request_hash,webhook_id,response)
    VALUES (${org},${key},'secret','credential-hmac','original-secret','{}')`;
  expect((await admitGlobalRegionalCreate(dbGlobal, request(key))).kind).toBe('conflict');
  await expire(key);
  expect((await admit(key)).generation).toBe(1n);
});

dbTest('closure without expiry cannot authorize reuse, and malformed identities fail database constraints', async () => {
  const id = await admit('coordinator-early-close');
  await closeGlobalRegionalCreate(dbGlobal, id, region, noPreparation);
  expect((await admitGlobalRegionalCreate(dbGlobal, request(id.key))).kind).toBe('reconcile');
  for (const bad of [0n, -1n]) {
    await expect((async () => { await pg`UPDATE webhook_create_receipts SET generation=${bad.toString()} WHERE org_id=${org} AND key=${id.key}`; })()).rejects.toThrow();
  }
  await expect((async () => { await pg`UPDATE webhook_create_receipts SET owner_region=NULL WHERE org_id=${org} AND key=${id.key}`; })()).rejects.toThrow();
});

dbTest('response retention expires payload only; coordinator identity survives the real sweep', async () => {
  const id = await admit('coordinator-sweep');
  await completeGlobalRegionalCreate(dbGlobal, id, { resourceId: 'original-pointer', status: 201, response: { synthetic: true } });
  await expire(id.key);
  await purgeGlobalCreateResponses(dbGlobal);
  expect(await globalCreateReceipt(dbGlobal, org, id.key)).toMatchObject({ operationId: id.operationId, response: {}, webhookId: 'original-pointer' });
  expect((await admitGlobalRegionalCreate(dbGlobal, request(id.key))).kind).toBe('reconcile');
  await closeGlobalRegionalCreate(dbGlobal, id, region, noPreparation);
  // Even a missing regional pointer cannot discard the already-recorded global pointer.
  expect((await admitGlobalRegionalCreate(dbGlobal, request(id.key))).kind).toBe('reconcile');
});

dbTest('expired coordinator remains visible to secret/webhook lookup until explicit reconciliation', async () => {
  const id = await admit('coordinator-global-writer'); await expire(id.key);
  expect(await globalCreateReceipt(dbGlobal, org, id.key)).toMatchObject({ operation: 'sandbox', operationId: id.operationId });
  await closeGlobalRegionalCreate(dbGlobal, id, region, noPreparation);
  expect(await globalCreateReceipt(dbGlobal, org, id.key)).toMatchObject({ operationId: id.operationId, phase: 'closed' });
});

dbTest('late finalization cannot resurrect an expired response payload', async () => {
  const id = await admit('coordinator-expired-finalize');
  await expire(id.key);
  expect(await completeGlobalRegionalCreate(dbGlobal, id, { resourceId: 'old-resource', status: 201, response: { name: 'expired' } })).toBe(false);
  const [row] = await pg`SELECT response, response_status FROM webhook_create_receipts WHERE org_id=${org} AND key=${id.key}`;
  expect(row.response).toEqual({}); expect(row.response_status).toBeNull();
});
