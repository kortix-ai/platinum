// Internal protocol only: no HTTP create route uses this fence yet.
import { afterAll, beforeAll, expect } from 'bun:test';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { sql } from 'drizzle-orm';
import { DB_READY, dbTest, isDisposableTestDatabaseUrl } from './test/integration';
import { url, type db as regionalDb } from './db/client';
import * as schema from './db/schema';
import { pipelinedTransaction } from './db/pipeline';
import { withPreparedStatements } from './db/prepare';
import { initializeRegionalCreate, lockRegionalCreate, recordRegionalCreate, closeRegionalCreate, type RegionalCreateIdentity } from './regionalCreateFence';

let admin: ReturnType<typeof postgres>;
const orgId = `pdev-fence-${crypto.randomUUID()}`;
const table = `regional_fence_objects_${process.pid}`;
const objects = sql.identifier(table);
const identity = (generation = 1n): RegionalCreateIdentity => ({ orgId, operationId: crypto.randomUUID(), generation });
function barrier() {
  let release = () => {};
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}
beforeAll(async () => {
  if (!DB_READY) return;
  if (!isDisposableTestDatabaseUrl(url)) throw new Error('fence tests require disposable PostgreSQL');
  admin = postgres(url, { max: 4, onnotice() {} });
  await admin.unsafe(`CREATE TABLE ${table} (id text PRIMARY KEY, parent text REFERENCES ${table}(id) DEFERRABLE INITIALLY DEFERRED)`);
});
afterAll(async () => {
  if (!admin) return;
  await admin.unsafe(`DROP TABLE IF EXISTS ${table}`);
  await admin`DELETE FROM regional_create_generations WHERE org_id = ${orgId} OR org_id = ${orgId + '-other'}`;
  await admin.end();
});
async function fixture(prepare: boolean, run: (db: typeof regionalDb, peer: ReturnType<typeof postgres>) => Promise<void>) {
  const peer = postgres(url, { max: 2, prepare, onnotice() {} });
  try { await run(drizzle(withPreparedStatements(peer, prepare), { schema }), peer); }
  finally { await peer.end({ timeout: 2 }); }
}
async function blocked(pid: number) {
  for (let n = 0; n < 200; n++) {
    const [row] = await admin`SELECT cardinality(pg_blocking_pids(${pid})) > 0 AS blocked`;
    if (row?.blocked) return;
    await Bun.sleep(10);
  }
  throw new Error('expected actual PostgreSQL lock contention');
}
async function resourceCount(id: string) {
  const [row] = await admin.unsafe(`SELECT count(*)::int AS n FROM ${table} WHERE id=$1`, [id]);
  return row?.n;
}

for (const prepare of [false, true]) {
  dbTest(`close-before-initialize stays closed; missing fences refuse; prepare=${prepare}`, async () => fixture(prepare, async db => {
    const key = identity();
    await expect(db.transaction(tx => lockRegionalCreate(tx, key))).rejects.toThrow('not initialized');
    expect(await closeRegionalCreate(db, key)).toEqual({ resourceId: null });
    expect(await initializeRegionalCreate(db, key)).toBe(false);
    await expect(db.transaction(tx => lockRegionalCreate(tx, key))).rejects.toThrow('closed');
    expect(await closeRegionalCreate(db, key)).toEqual({ resourceId: null });
  }));

  dbTest(`concurrent absent-row initialization and closure cannot reopen; prepare=${prepare}`, async () => fixture(prepare, async db => {
    for (let n = 0; n < 8; n++) {
      const key = identity();
      await Promise.all([initializeRegionalCreate(db, key), closeRegionalCreate(db, key)]);
      expect(await initializeRegionalCreate(db, key)).toBe(false);
      await expect(db.transaction(tx => lockRegionalCreate(tx, key))).rejects.toThrow('closed');
      const [row] = await admin`SELECT count(*)::int AS n FROM regional_create_generations
        WHERE org_id = ${key.orgId} AND operation_id = ${key.operationId} AND generation = ${key.generation.toString()}`;
      expect(row?.n).toBe(1);
    }
  }));

  dbTest(`terminal COMMIT and rollback serialize close and preserve resource evidence; prepare=${prepare}`, async () => fixture(prepare, async db => {
    for (const fail of [false, true]) {
      const key = identity(), id = crypto.randomUUID();
      await initializeRegionalCreate(db, key);
      const ready = barrier(), release = barrier();
      let creatorPid = 0;
      const create = pipelinedTransaction(db, async tx => {
        // This is the native pipeline adapter: the same connection/transaction,
        // not an independently opened transaction or a post-COMMIT tail.
        const fenceTx = { select: tx.select.bind(tx), insert: tx.insert.bind(tx), update: tx.update.bind(tx) };
        expect(await lockRegionalCreate(fenceTx, key)).toEqual({ resourceId: null });
        const [pid] = await tx.execute(sql`SELECT pg_backend_pid() AS pid`);
        creatorPid = Number(pid.pid);
        await tx.execute(sql`INSERT INTO ${objects}(id, parent) VALUES (${id}, ${fail ? 'missing-parent' : null})`);
        await recordRegionalCreate(fenceTx, key, id);
        ready.release();
        await release.promise;
        await tx.send([sql`SELECT 1`], { commit: true });
      });
      const outcome = create.then(() => null, (e: unknown) => e);
      await ready.promise;
      const closer = postgres(url, { max: 1, prepare });
      try {
        const [pid] = await closer`SELECT pg_backend_pid() AS pid`;
        const close = closeRegionalCreate(drizzle(withPreparedStatements(closer, prepare), { schema }), key);
        await blocked(Number(pid?.pid));
        expect(creatorPid).not.toBe(Number(pid?.pid));
        release.release();
        const error = await outcome;
        expect(error !== null).toBe(fail);
        expect(await close).toEqual({ resourceId: fail ? null : id });
        expect(await resourceCount(id)).toBe(fail ? 0 : 1);
        await expect(db.transaction(tx => lockRegionalCreate(tx, key))).rejects.toThrow('closed');
      } finally { release.release(); await outcome; await closer.end({ timeout: 2 }); }
    }
  }));

  dbTest(`close waits while terminal COMMIT itself is blocked; prepare=${prepare}`, async () => fixture(prepare, async db => {
    const key = identity(), id = crypto.randomUUID();
    const fn = `fence_commit_${process.pid}`, trigger = `fence_commit_wait_${prepare ? 'p' : 'u'}`;
    const lockId = prepare ? 589002 : 589001;
    const gate = postgres(url, { max: 1 });
    const closer = postgres(url, { max: 1, prepare });
    await initializeRegionalCreate(db, key);
    // A real deferred trigger holds COMMIT, not just the callback before it.
    await admin.unsafe(`CREATE OR REPLACE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.id = TG_ARGV[0] THEN PERFORM pg_advisory_xact_lock(TG_ARGV[1]::bigint); END IF;
      RETURN NEW; END $$`);
    await admin.unsafe(`CREATE CONSTRAINT TRIGGER ${trigger} AFTER INSERT ON ${table}
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${fn}('${id}', '${lockId}')`);
    await gate`SELECT pg_advisory_lock(${lockId})`;
    const ready = barrier();
    let creatorPid = 0;
    const create = pipelinedTransaction(db, async tx => {
      const fenceTx = { select: tx.select.bind(tx), insert: tx.insert.bind(tx), update: tx.update.bind(tx) };
      await lockRegionalCreate(fenceTx, key);
      const [pid] = await tx.execute(sql`SELECT pg_backend_pid() AS pid`);
      creatorPid = Number(pid.pid);
      await tx.execute(sql`INSERT INTO ${objects}(id) VALUES (${id})`);
      await recordRegionalCreate(fenceTx, key, id);
      ready.release();
      await tx.send([sql`SELECT 1`], { commit: true });
    });
    const outcome = create.then(() => null, (e: unknown) => e);
    try {
      await ready.promise;
      await blocked(creatorPid);
      const [pid] = await closer`SELECT pg_backend_pid() AS pid`;
      const close = closeRegionalCreate(drizzle(withPreparedStatements(closer, prepare), { schema }), key);
      await blocked(Number(pid?.pid));
      await gate`SELECT pg_advisory_unlock(${lockId})`;
      expect(await outcome).toBeNull();
      expect(await close).toEqual({ resourceId: id });
      expect(await resourceCount(id)).toBe(1);
    } finally {
      await gate`SELECT pg_advisory_unlock_all()`;
      await outcome;
      await admin.unsafe(`DROP TRIGGER IF EXISTS ${trigger} ON ${table}`);
      await admin.unsafe(`DROP FUNCTION IF EXISTS ${fn}()`);
      await closer.end({ timeout: 2 }); await gate.end({ timeout: 2 });
    }
  }));

  dbTest(`record guards refuse missing, duplicate and closed generations; prepare=${prepare}`, async () => fixture(prepare, async db => {
    const key = identity();
    await expect(db.transaction(tx => recordRegionalCreate(tx, key, 'resource-a'))).rejects.toThrow('missing, closed or already committed');
    await expect(initializeRegionalCreate(db, { ...key, generation: 0n })).rejects.toThrow();
    await initializeRegionalCreate(db, key);
    await expect(db.transaction(tx => recordRegionalCreate(tx, key, ''))).rejects.toThrow('identity is required');
    await db.transaction(tx => recordRegionalCreate(tx, key, 'resource-a'));
    await expect(db.transaction(tx => recordRegionalCreate(tx, key, 'resource-b'))).rejects.toThrow('already committed');
    expect(await closeRegionalCreate(db, key)).toEqual({ resourceId: 'resource-a' });
    await expect(db.transaction(tx => recordRegionalCreate(tx, key, 'resource-b'))).rejects.toThrow('closed');
  }));

  dbTest(`duplicate callers recover once; old generation cannot reopen; prepare=${prepare}`, async () => fixture(prepare, async db => {
    const key = identity(), id = crypto.randomUUID();
    await initializeRegionalCreate(db, key);
    let writes = 0;
    const call = () => db.transaction(async tx => {
      const found = await lockRegionalCreate(tx, key);
      if (found.resourceId) return found.resourceId;
      writes++;
      await tx.execute(sql`INSERT INTO ${objects}(id) VALUES (${id})`);
      await recordRegionalCreate(tx, key, id);
      return id;
    });
    expect(await Promise.all([call(), call()])).toEqual([id, id]);
    expect(writes).toBe(1);
    expect(await closeRegionalCreate(db, key)).toEqual({ resourceId: id });
    const next = { ...key, generation: 2n };
    expect(await initializeRegionalCreate(db, next)).toBe(true);
    expect(await initializeRegionalCreate(db, key)).toBe(false);
    await expect(db.transaction(tx => lockRegionalCreate(tx, key))).rejects.toThrow('closed');
    // Deletion of the original object must not reopen an admitted generation.
    await admin.unsafe(`DELETE FROM ${table} WHERE id=$1`, [id]);
    expect(await closeRegionalCreate(db, key)).toEqual({ resourceId: id });
    expect(await closeRegionalCreate(db, next)).toEqual({ resourceId: null });
  }));

  dbTest(`lost acknowledgement of actual commits requires same-generation recovery; prepare=${prepare}`, async () => fixture(prepare, async db => {
    const key = identity(), id = crypto.randomUUID();
    await initializeRegionalCreate(db, key);
    // Inject at the application return boundary AFTER a real durable commit.
    // This is not a wire-level dropped-reply simulation.
    const lostCreate = async () => {
      await db.transaction(async tx => {
        await lockRegionalCreate(tx, key);
        await tx.execute(sql`INSERT INTO ${objects}(id) VALUES (${id})`);
        await recordRegionalCreate(tx, key, id);
      });
      throw new Error('synthetic lost create acknowledgement');
    };
    await expect(lostCreate()).rejects.toThrow('lost create acknowledgement');
    expect(await db.transaction(tx => lockRegionalCreate(tx, key))).toEqual({ resourceId: id });
    const lostClose = async () => {
      await closeRegionalCreate(db, key);
      throw new Error('synthetic lost close acknowledgement');
    };
    await expect(lostClose()).rejects.toThrow('lost close acknowledgement');
    expect(await closeRegionalCreate(db, key)).toEqual({ resourceId: id });
    expect(await resourceCount(id)).toBe(1);
    await expect(db.transaction(tx => lockRegionalCreate(tx, key))).rejects.toThrow('closed');
  }));

  dbTest(`closure timeout is not absence; org and operation identities are independent; prepare=${prepare}`, async () => fixture(prepare, async db => {
    const key = identity(), ready = barrier(), release = barrier();
    const otherOrg = { ...key, orgId: orgId + '-other' }, otherOperation = identity();
    await initializeRegionalCreate(db, key);
    await initializeRegionalCreate(db, otherOrg);
    await initializeRegionalCreate(db, otherOperation);
    const writer = db.transaction(async tx => {
      await lockRegionalCreate(tx, key);
      ready.release(); await release.promise;
    });
    await ready.promise;
    const closer = postgres(url, { max: 1 });
    try {
      await closer`SET lock_timeout = '50ms'`;
      await expect(closeRegionalCreate(drizzle(closer, { schema }), key)).rejects.toThrow();
      await db.transaction(async tx => {
        expect(await lockRegionalCreate(tx, otherOrg)).toEqual({ resourceId: null });
        expect(await lockRegionalCreate(tx, otherOperation)).toEqual({ resourceId: null });
      });
    } finally { release.release(); await writer; await closer.end({ timeout: 2 }); }
    expect(await closeRegionalCreate(db, key)).toEqual({ resourceId: null });
  }));
}
