import { afterAll, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { url } from '../db/client';
import { authCacheKey } from '../authCache';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg } from '../test/factories';

// A HOST OR CACHE NODE AND ITS MACHINE CREDENTIAL, ON A REGIONAL CONTROL PLANE.
//
// `hosts`, `cache_nodes` and `cache_node_bootstrap_tokens` are REGIONAL;
// `api_keys` and `auth_invalidations` are GLOBAL (db/ownership.ts). Host delete
// (api/cluster.ts), cache-node disable / delete / register (api/cacheNodes.ts)
// wrote both in one regional transaction, so on a regional database — where the
// application role has no write grant on the global copies
// (scripts/regional-grants.ts) — the credential half failed 42501 and rolled the
// whole thing back: the node stayed, and so did its live key. Host delete
// answered 409 "host has other dependencies"; the cache-node routes 500. They
// now run the credential half through inGlobalHalf (db/global.ts), which on a
// regional control plane commits it in the home database FIRST.
//
// Two things that order must also get right, both pinned here:
//   - an id that is not a row in THIS region never touches a credential. The
//     keys are global: revoke-first without that check would let `DELETE
//     /hosts/<an eu-west host>` on us-east answer 404 and kill a live machine;
//   - a revoke that committed while the row did not is harmless and finishes on
//     retry. Forced below with a deferred constraint trigger that fails the
//     regional COMMIT after the global half has committed.
//
// Same rig as api/auth.regional.int.test.ts: the routes run in a child process
// whose DATABASE_URL is a role carrying the real REVOKEs, with
// PT_DATABASE_URL_GLOBAL naming the owner URL, so dbGlobal is a separate
// connection. Both point at one database, so results read at once. The
// one-database path is unchanged and stays covered by cluster.hostdelete,
// cacheNodes.lifecycle and cacheNodes.enrollment (*.int.test.ts).

let pg: ReturnType<typeof postgres> | null = null;
const P = `${process.pid}_${Date.now().toString(36)}`;
const role = `pt_regional_mc_${process.pid}`;
const rolePassword = 'regional-machine-credentials';
const trigger = `pt_fail_commit_${process.pid}`;
let adminOrg = '';
const ids = {
  host: `host_mc_${P}`, flakyHost: `host_mc_flaky_${P}`, foreignHost: `host_mc_foreign_${P}`,
  disableNode: `cache_mc_disable_${P}`, deleteNode: `cache_mc_delete_${P}`,
  oldNode: `cache_mc_old_${P}`, newNode: `cache_mc_new_${P}`, ctok: `ctok_mc_${P}`,
};
const endpoint = `https://mc-${process.pid}.example.test:8443`;
const capacity = 8 * 1024 * 1024;
const keys: Record<string, { id: string; prefix: string }> = {};

function regionalUrl(): string {
  const u = new URL(url);
  u.username = role;
  u.password = rolePassword;
  return u.toString();
}

async function seedKey(name: string, binding: { hostId?: string; cacheNodeId?: string }): Promise<void> {
  const id = `key_mc_${name}_${P}`;
  const prefix = `pt_live_mc${name}${process.pid}`;
  await pg!`INSERT INTO api_keys (id, org_id, prefix, hash, scopes, name, host_id, cache_node_id)
            VALUES (${id}, ${adminOrg}, ${prefix}, 'x',
                    ${pg!.json(binding.hostId ? ['host:*'] : ['cache:*'])},
                    ${binding.hostId ? `host:${binding.hostId}` : `cache:${binding.cacheNodeId}`},
                    ${binding.hostId ?? null}, ${binding.cacheNodeId ?? null})`;
  keys[name] = { id, prefix };
}

async function cacheNode(id: string, state: string, ep: string): Promise<void> {
  await pg!`INSERT INTO cache_nodes (id, label, region, endpoint, state, capacity_bytes)
            VALUES (${id}, 'mc', 'mc-region', ${ep}, ${state}, ${capacity})`;
}

type Op = { name: string; method: string; path: string; auth?: Record<string, unknown>; body?: unknown };
type OpResult = { name: string; status: number; body: any };

async function runAsRegional(ops: Op[]): Promise<{ separate: boolean; results: OpResult[] }> {
  const cluster = new URL('./cluster.ts', import.meta.url).href;
  const cacheNodes = new URL('./cacheNodes.ts', import.meta.url).href;
  const global = new URL('../db/global.ts', import.meta.url).href;
  const child = Bun.spawn([process.execPath, '--eval', `
    import { Hono } from 'hono';
    import { clusterRoute } from ${JSON.stringify(cluster)};
    import { cacheNodesAdminRoute, cacheNodesInternalRoute } from ${JSON.stringify(cacheNodes)};
    import { GLOBAL_DB_IS_SEPARATE } from ${JSON.stringify(global)};
    const app = new Hono();
    app.use('*', async (c, next) => { c.set('auth', JSON.parse(c.req.header('x-test-auth'))); await next(); });
    app.onError((e, c) => c.json({ error: String(e?.message ?? e), code: e?.code ?? e?.cause?.code ?? null }, 500));
    app.route('/v1/cluster', clusterRoute);
    app.route('/v1/admin', cacheNodesAdminRoute);
    app.route('/internal/cache-nodes', cacheNodesInternalRoute);
    const admin = { orgId: process.env.PT_ADMIN_ORG_ID, apiKeyId: null, role: 'admin' };
    const results = [];
    for (const op of JSON.parse(process.env.MC_OPS)) {
      const res = await app.request(op.path, {
        method: op.method,
        headers: { 'content-type': 'application/json', 'x-test-auth': JSON.stringify(op.auth ?? admin) },
        ...(op.body === undefined ? {} : { body: JSON.stringify(op.body) }),
      });
      results.push({ name: op.name, status: res.status, body: await res.json().catch(() => null) });
    }
    console.log('RESULT ' + JSON.stringify({ separate: GLOBAL_DB_IS_SEPARATE, results }));
    process.exit(0);
  `], {
    env: {
      ...process.env,
      DATABASE_URL: regionalUrl(),
      PT_DATABASE_URL_GLOBAL: url,
      PT_REGION: 'us-east',
      PT_HOME_REGION: 'eu-west',
      PT_ADMIN_ORG_ID: adminOrg,
      PT_CACHE_GRANT_ACTIVE_KID: 'machine-credentials-regional',
      PT_CACHE_GRANT_PRIVATE_KEY: Buffer.alloc(32, 41).toString('base64url'),
      MC_OPS: JSON.stringify(ops),
    },
    stdout: 'pipe', stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  const line = stdout.split('\n').find((l) => l.startsWith('RESULT '));
  if (code !== 0 || !line) throw new Error(`regional child exited ${code}: ${stderr.slice(-2000)}`);
  return JSON.parse(line.slice('RESULT '.length));
}

const revokedAt = async (name: string) =>
  (await pg!`SELECT revoked_at FROM api_keys WHERE id = ${keys[name].id}`)[0].revoked_at as Date | null;
const invalidated = async (name: string) =>
  (await pg!`SELECT count(*)::int AS n FROM auth_invalidations WHERE cache_key = ${authCacheKey.apiKey(keys[name].prefix)}`)[0].n as number;
const rows = async (table: 'hosts' | 'cache_nodes', id: string) =>
  (await pg!.unsafe(`SELECT count(*)::int AS n FROM ${table} WHERE id = $1`, [id]))[0].n as number;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  adminOrg = await makeOrg(pg);
  await makeHost(pg, { id: ids.host });
  await makeHost(pg, { id: ids.flakyHost });
  await seedKey('host', { hostId: ids.host });
  await seedKey('flakyHost', { hostId: ids.flakyHost });
  // A live credential for a host that is NOT a row in this region's database.
  await seedKey('foreignHost', { hostId: ids.foreignHost });
  await cacheNode(ids.disableNode, 'ready', `https://mc-dis-${process.pid}.example.test:8443`);
  await cacheNode(ids.deleteNode, 'ready', `https://mc-del-${process.pid}.example.test:8443`);
  await seedKey('disableNode', { cacheNodeId: ids.disableNode });
  await seedKey('deleteNode', { cacheNodeId: ids.deleteNode });
  await pg`INSERT INTO cache_node_bootstrap_tokens (id, token_hash, node_id, label, region, endpoint, capacity_bytes, created_by, expires_at, used_at)
           VALUES (${`ctok_mc_del_${P}`}, ${`h_del_${P}`}, ${ids.deleteNode}, 'mc', 'mc-region',
                   ${`https://mc-del-${process.pid}.example.test:8443`}, ${capacity}, 'test', now() + interval '1 hour', now())`;
  // Register supersedes a DISABLED node on the same endpoint, revoking whatever
  // key it still carries, and mints the new node's key.
  await cacheNode(ids.oldNode, 'disabled', endpoint);
  await seedKey('oldNode', { cacheNodeId: ids.oldNode });
  await pg`INSERT INTO cache_node_bootstrap_tokens (id, token_hash, node_id, label, region, endpoint, capacity_bytes, created_by, expires_at)
           VALUES (${ids.ctok}, ${`h_new_${P}`}, ${ids.newNode}, 'mc', 'mc-region', ${endpoint}, ${capacity}, 'test', now() + interval '1 hour')`;
  await pg.unsafe(`DROP ROLE IF EXISTS ${role}`).catch(() => {});
  await pg.unsafe(`CREATE ROLE ${role} LOGIN PASSWORD '${rolePassword}'`);
  await pg.unsafe(`GRANT USAGE ON SCHEMA public TO ${role}`);
  await pg.unsafe(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role}`);
  await pg.unsafe(`GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO ${role}`);
  // The exact statements production runs on a regional database.
  const grants = Bun.spawnSync([process.execPath, new URL('../../scripts/regional-grants.ts', import.meta.url).pathname,
    'revoke', role], { stdout: 'pipe', stderr: 'pipe' });
  if (grants.exitCode !== 0) throw new Error(`regional-grants failed: ${grants.stderr.toString()}`);
  await pg.unsafe(grants.stdout.toString());
});

afterAll(async () => {
  if (!pg) return;
  await pg.unsafe(`DROP TRIGGER IF EXISTS ${trigger} ON hosts`).catch(() => {});
  await pg.unsafe(`DROP FUNCTION IF EXISTS ${trigger}()`).catch(() => {});
  const prefixes = Object.values(keys).map((k) => authCacheKey.apiKey(k.prefix));
  await pg`DELETE FROM auth_invalidations WHERE cache_key IN ${pg(prefixes)}`;
  await pg`DELETE FROM auth_invalidations WHERE cache_key IN (
             SELECT 'apikey:' || prefix FROM api_keys WHERE org_id = ${adminOrg})`;
  await pg`DELETE FROM api_keys WHERE org_id = ${adminOrg}`;
  await pg`DELETE FROM cache_node_bootstrap_tokens WHERE node_id IN ${pg([ids.deleteNode, ids.newNode, ids.oldNode])}`;
  await pg`DELETE FROM cache_nodes WHERE id IN ${pg([ids.disableNode, ids.deleteNode, ids.oldNode, ids.newNode])}`;
  await pg`DELETE FROM hosts WHERE id IN ${pg([ids.host, ids.flakyHost])}`;
  await cleanupOrg(pg, adminOrg);
  await pg.unsafe(`DROP OWNED BY ${role}`).catch(() => {});
  await pg.unsafe(`DROP ROLE IF EXISTS ${role}`).catch(() => {});
  await pg.end();
});

dbTest('the fixture really is a regional control plane: a direct key revoke is refused there', async () => {
  const regional = (await import('postgres')).default(regionalUrl(), { max: 1, connect_timeout: 5 });
  try {
    const err = await regional`UPDATE api_keys SET revoked_at = now() WHERE id = ${keys.host.id}`.then(() => null, (e: any) => e);
    expect(err?.code).toBe('42501');
  } finally { await regional.end(); }
});

dbTest('host delete and cache-node disable / delete / register revoke and mint through the global database', async () => {
  const cacheAuth = { role: 'cache', apiKeyId: `bootstrap-cache:${ids.ctok}`, cacheNodeId: ids.newNode, orgId: adminOrg };
  const run = await runAsRegional([
    { name: 'host delete', method: 'DELETE', path: `/v1/cluster/hosts/${ids.host}` },
    { name: 'foreign host delete', method: 'DELETE', path: `/v1/cluster/hosts/${ids.foreignHost}` },
    { name: 'cache disable', method: 'POST', path: `/v1/admin/cache-nodes/${ids.disableNode}/disable` },
    { name: 'cache delete', method: 'DELETE', path: `/v1/admin/cache-nodes/${ids.deleteNode}` },
    { name: 'cache register', method: 'POST', path: '/internal/cache-nodes/register', auth: cacheAuth,
      body: { agent_version: 'cache-agent/regional', endpoint, capacity_bytes: capacity } },
  ]);
  expect(run.separate).toBe(true);
  const status = Object.fromEntries(run.results.map((r) => [r.name, `${r.status} ${JSON.stringify(r.body)}`]));
  const result = (name: string) => run.results.find((r) => r.name === name)!;
  expect(result('host delete').status, status['host delete']).toBe(200);
  expect(result('foreign host delete').status, status['foreign host delete']).toBe(404);
  expect(result('cache disable').status, status['cache disable']).toBe(200);
  expect(result('cache delete').status, status['cache delete']).toBe(200);
  expect(result('cache register').status, status['cache register']).toBe(201);

  // Host delete: row gone, key revoked, every CP told.
  expect(result('host delete').body.revoked_api_keys).toBe(1);
  expect(await rows('hosts', ids.host)).toBe(0);
  expect(await revokedAt('host')).not.toBeNull();
  expect(await invalidated('host')).toBe(1);
  // Not a host here: the global key of whatever machine it is stays live.
  expect(await revokedAt('foreignHost')).toBeNull();
  expect(await invalidated('foreignHost')).toBe(0);

  expect(result('cache disable').body.revoked_api_keys).toBe(1);
  expect((await pg!`SELECT state FROM cache_nodes WHERE id = ${ids.disableNode}`)[0].state).toBe('disabled');
  expect(await revokedAt('disableNode')).not.toBeNull();
  expect(await invalidated('disableNode')).toBe(1);

  expect(result('cache delete').body.revoked_api_keys).toBe(1);
  expect(await rows('cache_nodes', ids.deleteNode)).toBe(0);
  expect((await pg!`SELECT count(*)::int AS n FROM cache_node_bootstrap_tokens WHERE node_id = ${ids.deleteNode}`)[0].n).toBe(0);
  expect(await revokedAt('deleteNode')).not.toBeNull();
  expect(await invalidated('deleteNode')).toBe(1);

  // Register: the disabled predecessor is superseded and its key revoked, the
  // new node is a row here, its key a row in the global database, the ctok spent.
  expect(await rows('cache_nodes', ids.oldNode)).toBe(0);
  expect(await revokedAt('oldNode')).not.toBeNull();
  expect(await invalidated('oldNode')).toBe(1);
  expect(await rows('cache_nodes', ids.newNode)).toBe(1);
  const minted = await pg!`SELECT prefix, scopes, revoked_at FROM api_keys WHERE cache_node_id = ${ids.newNode}`;
  expect(minted.length).toBe(1);
  expect(minted[0].scopes).toEqual(['cache:*']);
  expect(minted[0].revoked_at).toBeNull();
  expect(result('cache register').body.control_plane_api_key_returned_once.startsWith(`${minted[0].prefix}_`)).toBe(true);
  expect((await pg!`SELECT used_at FROM cache_node_bootstrap_tokens WHERE id = ${ids.ctok}`)[0].used_at).not.toBeNull();
}, 60_000);

dbTest('a regional commit that fails after the global revoke leaves a dead key on a live row, and a retry finishes', async () => {
  // Fail the REGIONAL commit, after inGlobalHalf has committed the revoke: a
  // deferred constraint trigger raises at COMMIT for this one host's delete.
  await pg!.unsafe(`CREATE OR REPLACE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS
    $$ BEGIN RAISE EXCEPTION 'injected regional commit failure'; END $$`);
  await pg!.unsafe(`CREATE CONSTRAINT TRIGGER ${trigger} AFTER DELETE ON hosts DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW WHEN (OLD.id = '${ids.flakyHost}') EXECUTE FUNCTION ${trigger}()`);
  const failed = await runAsRegional([{ name: 'host delete', method: 'DELETE', path: `/v1/cluster/hosts/${ids.flakyHost}` }]);
  expect(failed.results[0].status).toBe(409);
  expect(JSON.stringify(failed.results[0].body)).toContain('injected regional commit failure');
  // The harmless asymmetry: the host is still listed (an operator can see it),
  // its credential is already dead everywhere.
  expect(await rows('hosts', ids.flakyHost)).toBe(1);
  expect(await revokedAt('flakyHost')).not.toBeNull();
  expect(await invalidated('flakyHost')).toBe(1);

  await pg!.unsafe(`DROP TRIGGER ${trigger} ON hosts`);
  const retried = await runAsRegional([{ name: 'host delete', method: 'DELETE', path: `/v1/cluster/hosts/${ids.flakyHost}` }]);
  expect(retried.results[0].status).toBe(200);
  expect(retried.results[0].body.revoked_api_keys).toBe(0);
  expect(await rows('hosts', ids.flakyHost)).toBe(0);
}, 60_000);
