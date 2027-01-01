// The shared runner cache's control-plane side (runners/sharedcache) against
// real Postgres: the operator's storage view, one org or all, retention per
// org, the upload-lag line, and that none of it answers anyone but a
// platform admin. The cache nodes that write the entries are not here.

import { afterAll, beforeAll, beforeEach, describe, expect } from 'bun:test';
import { randomUUID } from 'crypto';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from '../../test/integration';
import { cleanupOrg, makeOrg } from '../../test/factories';
import { adminRunnersRoute } from '../../api/adminRunners';
import { cachePolicy, checkLag, resetLag, setCachePolicy } from './policy';

const pg = intPg();
const tag = randomUUID().slice(0, 8);
let orgA = '', orgB = '';
const REPO_ID = 900_000_000 + Math.floor(Math.random() * 99_000_000);

let seq = 0;
async function entry(o: { org: string; repo?: number; key?: string; size?: number; node?: string; s3At?: number | null; committedAt?: number; error?: string; state?: string }) {
  const now = Date.now();
  await pg`INSERT INTO runner_cache_entries (org_id, repo_id, owner_id, scope, key, version, state, blob_id, size, trusted, created_at,
                                             committed_at, last_access_at, node, s3_at, s3_error)
           VALUES (${o.org}, ${o.repo ?? REPO_ID}, 77, 'refs/heads/main', ${o.key ?? `k${++seq}`}, 'v1', ${o.state ?? 'committed'},
                   ${`${tag}${(++seq).toString(16).padStart(24, '0')}`}, ${o.size ?? 100}, 1, ${now}, ${o.committedAt ?? now}, ${now},
                   ${o.node ?? `node-a-${tag}`}, ${o.s3At === undefined ? now : o.s3At}, ${o.error ?? null})`;
}

function appAs(role: 'admin' | 'org') {
  const app = new Hono<any>();
  app.use('*', async (c, next) => {
    c.set('auth', { apiKeyId: null, role, orgId: orgA, userId: null, orgRole: 'owner', scopes: ['*'] });
    await next();
  });
  app.route('/internal/admin', adminRunnersRoute);
  return app;
}
const call = async (role: 'admin' | 'org', method: string, path: string, body?: unknown) => {
  const res = await appAs(role).request(`/internal/admin${path}`, {
    method, headers: { 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json() as any };
};

beforeAll(async () => {
  if (!DB_READY) return;
  orgA = await makeOrg(pg);
  orgB = await makeOrg(pg);
  await pg`UPDATE bauth_organization SET name = ${'cache A ' + tag} WHERE id = ${orgA}`;
  await pg`INSERT INTO runner_repos (org_id, full_name, repo_id, enabled) VALUES (${orgA}, 'acme/app', ${REPO_ID}, true)`;
});

beforeEach(async () => {
  if (!DB_READY) return;
  resetLag();
  await pg`DELETE FROM runner_cache_entries WHERE org_id IN (${orgA}, ${orgB})`;
  await pg`DELETE FROM runner_cache_policies WHERE org_id IN (${orgA}, ${orgB})`;
});

afterAll(async () => {
  if (!DB_READY) return;
  await pg`DELETE FROM runner_cache_entries WHERE org_id IN (${orgA}, ${orgB})`;
  await pg`DELETE FROM runner_cache_policies WHERE org_id IN (${orgA}, ${orgB})`;
  await pg`DELETE FROM runner_repos WHERE org_id IN (${orgA}, ${orgB})`;
  await cleanupOrg(pg, orgA);
  await cleanupOrg(pg, orgB);
});

describe('GET /internal/admin/runners/cache-storage.json', () => {
  dbTest('one org: durable bytes, what is still on one node, per repository by its current name', async () => {
    await entry({ org: orgA, size: 1000 });
    await entry({ org: orgA, size: 500, node: `node-b-${tag}`, s3At: null, error: 'Error: s3 503' });
    await entry({ org: orgA, size: 7, state: 'pending' });
    // Another org's entry of the same GitHub repository: never counted for this one.
    await entry({ org: orgB, size: 99_999 });
    const r = await call('admin', 'GET', `/runners/cache-storage.json?org=${orgA}`);
    expect(r.status).toBe(200);
    const s = r.body;
    expect(s.totals).toMatchObject({ entries: 2, bytes: 1500, durableEntries: 1, durableBytes: 1000, pendingEntries: 1, pendingBytes: 500 });
    expect(s.totals.oldestPendingAt).toBeGreaterThan(0);
    expect(s.nodes).toEqual([
      expect.objectContaining({ node: `node-a-${tag}`, entries: 1, pendingEntries: 0, lastError: null }),
      expect.objectContaining({ node: `node-b-${tag}`, entries: 1, pendingEntries: 1, pendingBytes: 500, lastError: 'Error: s3 503' }),
    ]);
    expect(s.repos).toEqual([expect.objectContaining({ repoId: REPO_ID, repo: 'acme/app', entries: 2, bytes: 1500, durableBytes: 1000, pendingEntries: 1 })]);
    expect(s.policy).toBeNull();
  });

  dbTest('every org: each one\'s totals, its name and retention', async () => {
    await entry({ org: orgA, size: 1000 });
    await entry({ org: orgB, size: 3000, s3At: null });
    await setCachePolicy(orgB, { retentionDays: 14 });
    const r = await call('admin', 'GET', '/runners/cache-storage.json');
    expect(r.status).toBe(200);
    const mine = r.body.orgs.filter((o: any) => o.orgId === orgA || o.orgId === orgB);
    expect(mine).toEqual([
      expect.objectContaining({ orgId: orgB, bytes: 3000, pendingBytes: 3000, retentionDays: 14 }),
      expect.objectContaining({ orgId: orgA, orgName: `cache A ${tag}`, bytes: 1000, durableBytes: 1000, retentionDays: null }),
    ]);
    expect(r.body.totals.bytes).toBeGreaterThanOrEqual(4000);
  });

  dbTest('platform admins only', async () => {
    expect((await call('org', 'GET', '/runners/cache-storage.json')).status).toBe(403);
    expect((await call('org', 'GET', `/runners/cache-storage.json?org=${orgA}`)).status).toBe(403);
    expect((await call('org', 'PUT', `/runners/cache-storage/${orgA}/policy`, { retentionDays: 5 })).status).toBe(403);
    expect((await call('org', 'DELETE', `/runners/cache-storage/${orgA}/policy`)).status).toBe(403);
    expect(await cachePolicy(orgA)).toBeNull();
  });
});

describe('retention', () => {
  dbTest('an operator sets and clears an org\'s retention; it is validated', async () => {
    const set = await call('admin', 'PUT', `/runners/cache-storage/${orgA}/policy`, { retentionDays: 30 });
    expect(set.status).toBe(200);
    expect(set.body).toMatchObject({ retentionDays: 30, plan: null });
    expect((await call('admin', 'GET', `/runners/cache-storage.json?org=${orgA}`)).body.policy).toMatchObject({ retentionDays: 30 });
    expect(await cachePolicy(orgB)).toBeNull();
    for (const retentionDays of [0, 3651, 1.5, 'x']) {
      expect((await call('admin', 'PUT', `/runners/cache-storage/${orgA}/policy`, { retentionDays })).status).toBe(400);
    }
    expect((await cachePolicy(orgA))!.retentionDays).toBe(30);
    expect((await call('admin', 'DELETE', `/runners/cache-storage/${orgA}/policy`)).status).toBe(200);
    expect(await cachePolicy(orgA)).toBeNull();
  });
});

describe('upload lag', () => {
  dbTest('logged once while an org\'s uploads are behind, and once when they caught up', async () => {
    const lines: string[] = [];
    const log = (l: string) => { lines.push(l); };
    await entry({ org: orgA, key: 'stuck', s3At: null, committedAt: Date.now() - 60 * 60_000 });
    await entry({ org: orgB, key: 'fine' });
    // A recent one not yet uploaded is not behind.
    await entry({ org: orgB, key: 'fresh', s3At: null });
    expect((await checkLag(Date.now(), log)).filter((o) => o === orgA || o === orgB)).toEqual([orgA]);
    expect((await checkLag(Date.now(), log)).filter((o) => o === orgA || o === orgB)).toEqual([orgA]);
    const mine = () => lines.filter((l) => l.includes(orgA) || l.includes(orgB));
    expect(mine()).toEqual([expect.stringMatching(new RegExp(`cache uploads to S3 are behind: org=${orgA} entries=1 bytes=100 oldest_min=60 nodes=node-a-${tag}`))]);
    await pg`UPDATE runner_cache_entries SET s3_at = ${Date.now()} WHERE org_id = ${orgA} AND key = 'stuck'`;
    expect((await checkLag(Date.now(), log)).filter((o) => o === orgA || o === orgB)).toEqual([]);
    expect(mine()[1]).toBe(`[runners] cache uploads to S3 caught up: org=${orgA}`);
  });
});
