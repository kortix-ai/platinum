// A credential revoked on one control-plane process is refused by every other
// one within the poll interval — against a REAL Postgres, with the other
// process being a real separate process.
//
// THE FINDING. authCache.ts evicted only in the process that revoked. Prod runs
// an EU and a US control plane, each with two colours during a blue-green swap,
// so a revoked key stayed valid elsewhere for the 30 s TTL: measured 30,180 ms
// EU→US (reports/us-east-repair-2026-09-27.md). invalidateFromRemote() existed
// with no caller.
//
// What is proved here:
//   1. a key revoked through the real route in ANOTHER process stops
//      authenticating in this one within POLL_MS (and the measured delay is
//      printed);
//   2. every revoke route writes its invalidation rows in its own transaction,
//      and a revoke that changed nothing writes none;
//   3. the replica ordering: on a lagging replica a revoked key is never
//      re-cached as valid — including by a read already in flight when the
//      invalidation arrives — and the alternative (polling the home database)
//      demonstrably would re-cache it;
//   4. retention prunes only rows older than the window that matters.
//
// Run: `bun test src/authInvalidation.int.test.ts`
import { expect, afterAll, describe } from 'bun:test';
import { join } from 'node:path';
import { Hono } from 'hono';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { eq } from 'drizzle-orm';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeOrg } from './test/factories';
import { authenticate, type AuthCtx } from './auth';
import { authRoute } from './api/auth';
import {
  cached, authCacheKey, invalidateFromRemote, invalidateAllFromRemote, __clearAuthCacheForTests,
} from './authCache';
import {
  POLL_MS, startAuthInvalidationPoller, createAuthInvalidationPoller, readInvalidations,
  recordAuthInvalidations, pruneAuthInvalidations,
} from './authInvalidation';
import { db, url } from './db/client';
import { apiKeys } from './db/schema';
import { sha256Hex, b32 } from './crypto';

const pg = intPg(3);

let seq = 0;
const uniq = (p: string) => `${p}_${process.pid}_${Date.now().toString(36)}_${seq++}`;
const orgs: string[] = [];
const users: string[] = [];
const prefixes: string[] = [];
const sessions: string[] = [];

async function org(): Promise<string> {
  const id = await makeOrg(pg);
  orgs.push(id);
  return id;
}

async function member(orgId: string, role = 'owner'): Promise<string> {
  const id = uniq('usr_inv');
  await pg`INSERT INTO bauth_user (id, name, email, email_verified, created_at, updated_at)
           VALUES (${id}, 'Invalidation Test', ${id + '@example.test'}, true, now(), now())`;
  await pg`INSERT INTO bauth_member (id, organization_id, user_id, role, created_at)
           VALUES (${uniq('mem')}, ${orgId}, ${id}, ${role}, now())`;
  users.push(id);
  return id;
}

/** A real, authenticatable key: the token's sha256 is stored, as /api-keys does. */
async function mintKey(orgId: string, userId: string | null = null): Promise<{ id: string; prefix: string; token: string }> {
  const id = uniq('key_inv');
  const pub = b32(8).toLowerCase();
  const token = `pt_live_${pub}_${b32(32).toLowerCase()}`;
  const prefix = `pt_live_${pub}`;
  await pg`INSERT INTO api_keys (id, org_id, user_id, prefix, hash, scopes, name)
           VALUES (${id}, ${orgId}, ${userId}, ${prefix}, ${await sha256Hex(token)}, ${pg.json(['*'])}, 'invalidation test')`;
  prefixes.push(prefix);
  return { id, prefix, token };
}

async function session(userId: string, orgId: string): Promise<string> {
  const id = uniq('sess_inv');
  await pg`INSERT INTO bauth_session (id, user_id, token, expires_at, created_at, updated_at, active_organization_id)
           VALUES (${id}, ${userId}, ${id}, now() + interval '1 day', now(), now(), ${orgId})`;
  sessions.push(id);
  return id;
}

function appAs(orgId: string, userId: string, orgRole: AuthCtx['orgRole'] = 'owner') {
  const app = new Hono();
  app.use('*', async (c: any, next: any) => {
    c.set('auth', { orgId, userId, apiKeyId: null, sessionId: 'sess_test', role: 'org', orgRole } as AuthCtx);
    await next();
  });
  app.route('/v1/auth', authRoute);
  return app;
}

const invalidationsFor = async (keys: string[]) =>
  (await pg`SELECT cache_key FROM auth_invalidations WHERE cache_key = ANY(${keys}) ORDER BY id`).map((r: any) => r.cache_key as string);

/** Revoke `keyId` in a separate bun process — another control plane. */
async function revokeInAnotherProcess(orgId: string, userId: string, keyId: string): Promise<{ status: number; committedAt: number }> {
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, 'test', 'authInvalidationPeer.ts'), orgId, userId, keyId], {
    cwd: join(import.meta.dir, '..'), env: process.env, stdout: 'pipe', stderr: 'pipe',
  });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  await proc.exited;
  const line = out.split('\n').find((l) => l.startsWith('PEER_RESULT '));
  if (!line) throw new Error(`peer process produced no result (exit ${proc.exitCode}):\n${out}\n${err}`);
  return JSON.parse(line.slice('PEER_RESULT '.length));
}

afterAll(async () => {
  if (DB_READY) {
    await pg`DELETE FROM auth_invalidations WHERE cache_key = ANY(${[
      ...prefixes.map((p) => authCacheKey.apiKey(p)), ...sessions.map((s) => authCacheKey.session(s)),
    ]})`;
    for (const id of orgs) {
      await pg`DELETE FROM auth_invalidations WHERE cache_key LIKE ${'member:' + id + ':%'}`;
      await pg`DELETE FROM api_keys WHERE org_id = ${id}`;
      await pg`DELETE FROM bauth_session WHERE active_organization_id = ${id}`;
      await pg`DELETE FROM bauth_member WHERE organization_id = ${id}`;
      await cleanupOrg(pg, id);
    }
    for (const id of users) {
      await pg`DELETE FROM bauth_session WHERE user_id = ${id}`;
      await pg`DELETE FROM bauth_user WHERE id = ${id}`;
    }
  }
  await pg.end();
});

describe('a revoke on another control-plane process', () => {
  dbTest('is refused here within the poll interval — not after the 30 s cache TTL', async () => {
    __clearAuthCacheForTests();
    const poller = startAuthInvalidationPoller();
    const delays: number[] = [];
    try {
      for (let i = 0; i < 3; i++) {
        const o = await org();
        const u = await member(o);
        const k = await mintKey(o);
        // This process authenticates the key and now holds its row in memory.
        expect((await authenticate(k.token))?.orgId).toBe(o);
        expect((await authenticate(k.token))?.orgId).toBe(o);

        const peer = await revokeInAnotherProcess(o, u, k.id);
        expect(peer.status).toBe(200);
        const [row] = await pg`SELECT revoked_at FROM api_keys WHERE id = ${k.id}`;
        expect(row.revoked_at).not.toBeNull();

        // Before this fix the cached row kept this answer for the whole TTL.
        const deadline = peer.committedAt + POLL_MS + 1_500;
        let refusedAt: number | null = null;
        while (Date.now() < deadline) {
          if ((await authenticate(k.token)) === null) { refusedAt = Date.now(); break; }
          await Bun.sleep(20);
        }
        expect(refusedAt, `revoked key still authenticated ${Date.now() - peer.committedAt} ms after another process revoked it`).not.toBeNull();
        delays.push(refusedAt! - peer.committedAt);
      }
    } finally {
      poller.stop();
    }
    const sorted = [...delays].sort((a, b) => a - b);
    console.log(`[authInvalidation.int] propagation delay with POLL_MS=${POLL_MS}: ${delays.join(', ')} ms (median ${sorted[1]} ms)`);
    for (const d of delays) expect(d).toBeLessThanOrEqual(POLL_MS + 1_500);
  }, 60_000);
});

describe('every revoke route records what it evicts, in its own transaction', () => {
  dbTest('DELETE /api-keys/:id records the key; an unknown id records nothing', async () => {
    const o = await org();
    const u = await member(o);
    const k = await mintKey(o);
    const missing = await appAs(o, u).request('/v1/auth/api-keys/key_01NOTAREALKEYIDATALL00000', { method: 'DELETE' });
    expect(missing.status).toBe(404);
    expect(await invalidationsFor([authCacheKey.apiKey(k.prefix)])).toEqual([]);
    const res = await appAs(o, u).request(`/v1/auth/api-keys/${k.id}`, { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect(await invalidationsFor([authCacheKey.apiKey(k.prefix)])).toEqual([authCacheKey.apiKey(k.prefix)]);
  });

  dbTest('DELETE /orgs/members/:userId records the member, every key they minted and every session it killed', async () => {
    const o = await org();
    const owner = await member(o, 'owner');
    const target = await member(o, 'member');
    const k1 = await mintKey(o, target);
    const k2 = await mintKey(o, target);
    const s = await session(target, o);
    const res = await appAs(o, owner).request(`/v1/auth/orgs/members/${target}`, { method: 'DELETE' });
    expect(res.status).toBe(200);
    const expected = [
      authCacheKey.apiKey(k1.prefix), authCacheKey.apiKey(k2.prefix),
      authCacheKey.member(o, target), authCacheKey.session(s),
    ];
    expect((await invalidationsFor(expected)).sort()).toEqual([...expected].sort());
  });

  dbTest('PATCH /orgs/members/:userId records the member whose role changed; a non-member records nothing', async () => {
    const o = await org();
    const owner = await member(o, 'owner');
    const target = await member(o, 'admin');
    const res = await appAs(o, owner).request(`/v1/auth/orgs/members/${target}`, {
      method: 'PATCH', body: JSON.stringify({ role: 'member' }), headers: { 'content-type': 'application/json' },
    });
    expect(res.status).toBe(200);
    expect(await invalidationsFor([authCacheKey.member(o, target)])).toEqual([authCacheKey.member(o, target)]);
    const ghost = 'usr_01NOTAMEMBEROFTHISORG0000';
    const nope = await appAs(o, owner).request(`/v1/auth/orgs/members/${ghost}`, {
      method: 'PATCH', body: JSON.stringify({ role: 'member' }), headers: { 'content-type': 'application/json' },
    });
    expect(nope.status).toBe(404);
    expect(await invalidationsFor([authCacheKey.member(o, ghost)])).toEqual([]);
  });

  dbTest('POST /orgs/leave records the leaver and their keys', async () => {
    const o = await org();
    await member(o, 'owner');
    const leaver = await member(o, 'member');
    const k = await mintKey(o, leaver);
    const res = await appAs(o, leaver, 'member').request('/v1/auth/orgs/leave', { method: 'POST' });
    expect(res.status).toBe(200);
    const expected = [authCacheKey.apiKey(k.prefix), authCacheKey.member(o, leaver)];
    expect((await invalidationsFor(expected)).sort()).toEqual([...expected].sort());
  });

  dbTest('a revoke transaction that rolls back leaves no invalidation row behind', async () => {
    const o = await org();
    const k = await mintKey(o);
    const key = authCacheKey.apiKey(k.prefix);
    await expect(db.transaction(async (tx) => {
      await tx.update(apiKeys).set({ revokedAt: new Date() }).where(eq(apiKeys.id, k.id));
      await recordAuthInvalidations(tx, [key]);
      throw new Error('abort');
    })).rejects.toThrow('abort');
    expect(await invalidationsFor([key])).toEqual([]);
    const [row] = await pg`SELECT revoked_at FROM api_keys WHERE id = ${k.id}`;
    expect(row.revoked_at).toBeNull();
  });
});

// THE REPLICA ORDERING. A regional control plane reads api_keys from a
// logically replicated copy that lags the home database. Simulated with a
// schema holding this test's replica of api_keys and auth_invalidations, which
// `replicate()` advances the way logical replication does: one upstream
// transaction applied as one downstream transaction, in commit order. The
// regional process's loader and poll both read that copy (search_path), as
// production's both read `db`.
describe('on a lagging replica', () => {
  const schema = `authinv_rep_${process.pid}`;
  let rep: ReturnType<typeof postgres> | null = null;
  const replica = () => {
    if (!rep) rep = postgres(url, { max: 2, connect_timeout: 5, connection: { search_path: schema } as any });
    return rep;
  };
  const repDb = () => drizzle(replica());
  // DDL on its own quiet connection: IF NOT EXISTS / CASCADE notices are noise.
  let ddl: ReturnType<typeof postgres> | null = null;
  const quiet = () => (ddl ??= postgres(url, { max: 1, connect_timeout: 5, onnotice: () => {} }));

  async function setupReplica() {
    await quiet().unsafe(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
    await quiet().unsafe(`CREATE TABLE IF NOT EXISTS ${schema}.api_keys (prefix text PRIMARY KEY, hash text NOT NULL, revoked_at timestamptz)`);
    await quiet().unsafe(`CREATE TABLE IF NOT EXISTS ${schema}.auth_invalidations (id bigint PRIMARY KEY, cache_key text NOT NULL, created_at timestamptz NOT NULL)`);
  }
  /** Initial copy of one key, as the subscription's table sync would. */
  async function seedReplica(prefix: string) {
    await pg.unsafe(`INSERT INTO ${schema}.api_keys SELECT prefix, hash, revoked_at FROM public.api_keys WHERE prefix = $1`, [prefix]);
  }
  /** Apply everything committed at home for these keys — atomically, as one transaction. */
  async function replicate(prefix: string) {
    await pg.begin(async (tx) => {
      await tx.unsafe(`UPDATE ${schema}.api_keys r SET revoked_at = h.revoked_at FROM public.api_keys h WHERE h.prefix = r.prefix AND r.prefix = $1`, [prefix]);
      await tx.unsafe(`INSERT INTO ${schema}.auth_invalidations
                         SELECT id, cache_key, created_at FROM public.auth_invalidations
                          WHERE cache_key = $1 ON CONFLICT (id) DO NOTHING`, [authCacheKey.apiKey(prefix)]);
    });
  }
  /** authenticate()'s api-key loader, pointed at the replica. */
  const replicaLoad = async (prefix: string) => {
    const [row] = await replica()`SELECT prefix, hash, revoked_at FROM api_keys WHERE prefix = ${prefix} AND revoked_at IS NULL LIMIT 1`;
    return row ?? null;
  };
  /** The revoke as a home-region control plane performs it. */
  async function revokeAtHome(keyId: string, prefix: string) {
    await db.transaction(async (tx) => {
      await tx.update(apiKeys).set({ revokedAt: new Date() }).where(eq(apiKeys.id, keyId));
      await recordAuthInvalidations(tx, [authCacheKey.apiKey(prefix)]);
    });
  }

  afterAll(async () => {
    if (rep) await (rep as ReturnType<typeof postgres>).end();
    if (DB_READY) await quiet().unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    if (ddl) await (ddl as ReturnType<typeof postgres>).end();
  });

  dbTest('a revoked key is never re-cached as valid — not even by a read in flight when the invalidation lands', async () => {
    __clearAuthCacheForTests();
    await setupReplica();
    const o = await org();
    const k = await mintKey(o);
    await seedReplica(k.prefix);
    const ck = authCacheKey.apiKey(k.prefix);
    const poller = createAuthInvalidationPoller({
      read: (s, l) => readInvalidations(repDb(), s, l),
      invalidate: invalidateFromRemote, invalidateAll: invalidateAllFromRemote,
    });
    await poller.pollOnce();

    expect(await cached(ck, () => replicaLoad(k.prefix))).not.toBeNull();
    await revokeAtHome(k.id, k.prefix);

    // The replica has not applied it. The poll sees nothing, and the cached row
    // is what an UNcached read of the replica would answer too — the lag is the
    // replica's, not the cache's.
    await poller.pollOnce();
    expect(await replicaLoad(k.prefix)).not.toBeNull();
    expect(await cached(ck, () => replicaLoad(k.prefix))).not.toBeNull();

    // A request misses and reads the replica BEFORE the revoke arrives there...
    __clearAuthCacheForTests();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const inFlight = cached(ck, async () => { const row = await replicaLoad(k.prefix); await gate; return row; });
    await Bun.sleep(50);
    // ...the replica applies the revoke and its invalidation in one transaction,
    // the poll evicts while that read is still in flight, then the read returns
    // the pre-revoke row it got.
    await replicate(k.prefix);
    expect((await poller.pollOnce()).applied).toBe(1);
    release();
    expect(await inFlight).not.toBeNull();

    // It answered its own request and was NOT stored: every read from here on
    // goes to the replica and is refused.
    let reloads = 0;
    expect(await cached(ck, async () => { reloads++; return replicaLoad(k.prefix); })).toBeNull();
    expect(reloads).toBe(1);
    expect(await cached(ck, () => replicaLoad(k.prefix))).toBeNull();
  });

  dbTest('why the poll reads the replica: polling the HOME database would re-cache the revoked key', async () => {
    __clearAuthCacheForTests();
    await setupReplica();
    const o = await org();
    const k = await mintKey(o);
    await seedReplica(k.prefix);
    const ck = authCacheKey.apiKey(k.prefix);
    // The design this module rejects: invalidations read from the home
    // database while the loader reads the replica.
    const homePoller = createAuthInvalidationPoller({
      read: (s, l) => readInvalidations(db, s, l),
      invalidate: invalidateFromRemote, invalidateAll: invalidateAllFromRemote,
    });
    await homePoller.pollOnce();
    expect(await cached(ck, () => replicaLoad(k.prefix))).not.toBeNull();
    await revokeAtHome(k.id, k.prefix);
    await homePoller.pollOnce();                                        // learns of it early, evicts
    expect(await cached(ck, () => replicaLoad(k.prefix))).not.toBeNull(); // reload from the lagging replica: re-cached
    await replicate(k.prefix);                                          // the replica catches up
    await homePoller.pollOnce();                                        // nothing new to say
    // Revoked at home AND on the replica, and still served from memory.
    expect(await cached(ck, async () => { throw new Error('not reloaded'); })).not.toBeNull();
    __clearAuthCacheForTests();
  });
});

describe('retention', () => {
  dbTest('prunes rows past the hour and keeps the recent ones', async () => {
    const oldKey = `apikey:pt_live_prune_old_${process.pid}`;
    const newKey = `apikey:pt_live_prune_new_${process.pid}`;
    await pg`INSERT INTO auth_invalidations (cache_key, created_at) VALUES (${oldKey}, now() - interval '2 hours')`;
    await pg`INSERT INTO auth_invalidations (cache_key) VALUES (${newKey})`;
    expect(await pruneAuthInvalidations()).toBeGreaterThanOrEqual(1);
    expect(await invalidationsFor([oldKey, newKey])).toEqual([newKey]);
    await pg`DELETE FROM auth_invalidations WHERE cache_key = ${newKey}`;
  });
});
