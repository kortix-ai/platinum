// Every Dockerfile build command carries its org's cache scope.
//
// buildah keeps RUN --mount=type=cache in one directory per host user, keyed
// only by the mount's id, so before this every org's `id=pip` was the same
// directory on a build host. The host agent now gives each scope its own
// (hosts/host-agent/cmd/host-agent/build_cache.go); these pin the CP half: each
// path that enqueues template.build_from_spec, _context or _git puts
// buildCacheScope(<the template's org_id>) in the payload, and nothing else
// (not the raw org id) under that name.
//
// No database: the same stubs as templates.maxsize.test.ts.

import { test, expect, mock } from 'bun:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import { Hono } from 'hono';

const enqueued: any[] = [];

/** The host every pick finds; one that asks for `ownStoreV` only if it has it. */
const host = { count: 0, id: 'host_test', region: 'fr-par', state: 'ready', railpack: false, ownStore: true };
mock.module('../db/client', () => {
  const row = host;
  const selectChain: any = {
    from() { return this; },
    where() { return this; },
    limit() { return Promise.resolve([]); },   // no name collision, no cached inline build
  };
  const db = {
    execute: async (q: any) => (row.ownStore || !new PgDialect().sqlToQuery(q).sql.includes('ownStoreV') ? [row] : []),
    select: () => selectChain,
    insert: () => ({ values: async () => undefined, onConflictDoUpdate: () => ({}) }),
    delete: () => ({ where: async () => undefined }),
    transaction: async (fn: (tx: any) => Promise<unknown>) => fn(db),
  };
  return { db, sql: {}, url: '' };
});

mock.module('../hostCommandPolicy', () => ({
  enqueueHostCommand: async (args: any) => { enqueued.push(args); return 'cmd_test'; },
  policyFor: () => ({}),
}));

const { templatesRoute, resolveImageSpecToTemplate, OWN_STORE_FENCE, RAILPACK_FENCE } = await import('./templates');
const { buildCacheScope } = await import('../buildCacheScope');
const { buildPathError } = await import('../buildPaths');

let currentAuth: any;
/** What an app's deploy adds, in process only (apps/platform.ts). */
let appBuild: any;
const app = new Hono<{ Variables: { auth: any; appBuild?: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); if (appBuild) c.set('appBuild', appBuild); await next(); });
app.route('/', templatesRoute);

async function post(auth: any, path: string, body: Record<string, unknown>) {
  currentAuth = auth;
  enqueued.length = 0;
  const res = await app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { res, cmd: enqueued[0] };
}

const ORG = { role: 'org', orgId: 'org_test', apiKeyId: 'key_test' };
const OTHER = { role: 'org', orgId: 'org_other', apiKeyId: 'key_other' };
const ADMIN = { role: 'admin', orgId: 'org_admin', apiKeyId: 'key_admin' };

const ROUTES: Array<{ path: string; op: string; body: Record<string, unknown> }> = [
  { path: '/from-spec', op: 'template.build_from_spec', body: { name: 'cs-spec', base_image: 'node:20', size_mb: 256 } },
  { path: '/from-build', op: 'template.build_from_context', body: { name: 'cs-ctx', context_s3_key: 'build-contexts/x.tar.gz', size_mb: 256 } },
  { path: '/from-git', op: 'template.build_from_git', body: { name: 'cs-git', repo: 'https://github.com/example/repo', size_mb: 256 } },
];

for (const r of ROUTES) {
  test(`${r.path}: ${r.op} carries the org's cache scope, not its id`, async () => {
    const a = await post(ORG, r.path, r.body);
    expect(a.res.status).toBe(202);
    expect(a.cmd.op).toBe(r.op);
    expect(a.cmd.payload.cacheScope).toBe(buildCacheScope('org_test'));
    expect(a.cmd.payload.cacheScope).toMatch(/^[a-f0-9]{16}$/);

    const b = await post(OTHER, r.path, r.body);
    expect(b.res.status).toBe(202);
    expect(b.cmd.payload.cacheScope).toBe(buildCacheScope('org_other'));
    expect(b.cmd.payload.cacheScope).not.toBe(a.cmd.payload.cacheScope);
  });

  test(`${r.path}: an admin's global template gets the global scope, an admin's org template its org's`, async () => {
    const g = await post(ADMIN, r.path, { ...r.body, global: true });
    expect(g.res.status).toBe(202);
    expect(g.cmd.payload.cacheScope).toBe(buildCacheScope(null));
    const o = await post(ADMIN, r.path, r.body);
    expect(o.res.status).toBe(202);
    expect(o.cmd.payload.cacheScope).toBe(buildCacheScope('org_admin'));
  });
}

test('inline image build (POST /v1/sandboxes with image) carries the org\'s cache scope', async () => {
  enqueued.length = 0;
  // waitTimeoutMs 0: return once the build is queued.
  await resolveImageSpecToTemplate({ base_image: 'node:20' }, ORG as any, { waitTimeoutMs: 0 });
  expect(enqueued).toHaveLength(1);
  expect(enqueued[0].op).toBe('template.build_from_spec');
  expect(enqueued[0].payload.cacheScope).toBe(buildCacheScope('org_test'));
});

test('Railpack is said for an app\'s build that names no Dockerfile, on a host that has it, and never by a request', async () => {
  // Outside the clone from any subdir a build may name: what a host agent that does not know `builder` refuses it for.
  for (const subdir of ['', 'a', 'a/'.repeat(100)]) expect(buildPathError(RAILPACK_FENCE, subdir)).not.toBeNull();
  const said = async (path: string, body: Record<string, unknown>, railpack?: boolean, can = true) => {
    host.railpack = can; appBuild = railpack === undefined ? undefined : { appId: 'app_a', commit: null, env: {}, envKey: '', secrets: [], railpack };
    try {
      const { payload } = (await post(ORG, path, body)).cmd;
      expect(payload.noDockerfile).toBe(railpack || undefined);
      return [payload.builder, payload.dockerfile];
    } finally { host.railpack = false; appBuild = undefined; }
  };
  const git = { name: 'rp-git', repo: 'https://github.com/example/repo', size_mb: 256 };
  const folder = { name: 'rp-ctx', context_s3_key: 'build-contexts/x.tar.gz', size_mb: 256, dockerfile: 'Dockerfile' };
  expect(await said('/from-git', git, true)).toEqual(['railpack', RAILPACK_FENCE]);
  expect(await said('/from-build', folder, true)).toEqual(['railpack', 'Dockerfile']);
  // A host that was not rolled: the Dockerfile the app layer names, so nixpacks never plans it.
  expect(await said('/from-git', { ...git, dockerfile: 'Dockerfile' }, true, false)).toEqual([undefined, 'Dockerfile']);
  expect(await said('/from-build', folder, true, false)).toEqual([undefined, 'Dockerfile']);
  // The app names a Dockerfile.
  expect(await said('/from-git', { ...git, dockerfile: 'deploy/Dockerfile' }, false)).toEqual([undefined, 'deploy/Dockerfile']);
  // Not an app's: a plain template build, whatever its body says.
  expect(await said('/from-git', { ...git, builder: 'railpack', railpack: true })).toEqual([undefined, '']);
  expect(await said('/from-build', { ...folder, builder: 'railpack' })).toEqual([undefined, 'Dockerfile']);
});

test('a store of its own is asked for in a field and in the path, by an app\'s deploy and never by a request', async () => {
  // Outside the clone from any subdir, whatever follows it: what a host agent that does not know `store` refuses it for.
  for (const subdir of ['', 'a', 'a/'.repeat(100)]) {
    for (const path of ['', 'Dockerfile', '../../Dockerfile', RAILPACK_FENCE]) expect(buildPathError(OWN_STORE_FENCE + path, subdir)).not.toBeNull();
  }
  const said = async (path: string, body: Record<string, unknown>, build?: { railpack: boolean; ownStore?: boolean }) => {
    host.railpack = true; appBuild = build && { appId: 'app_a', commit: null, env: {}, envKey: '', secrets: [], ...build };
    try {
      const { payload } = (await post(ORG, path, body)).cmd;
      return [payload.store, payload.builder, payload.dockerfile];
    } finally { host.railpack = false; appBuild = undefined; }
  };
  const git = { name: 'os-git', repo: 'https://github.com/example/repo', dockerfile: 'deploy/Dockerfile', size_mb: 256 };
  const folder = { name: 'os-ctx', context_s3_key: 'build-contexts/x.tar.gz', dockerfile: 'Dockerfile', size_mb: 256 };
  expect(await said('/from-git', git, { railpack: false, ownStore: true })).toEqual(['own', undefined, `${OWN_STORE_FENCE}deploy/Dockerfile`]);
  expect(await said('/from-git', git, { railpack: true, ownStore: true })).toEqual(['own', 'railpack', OWN_STORE_FENCE + RAILPACK_FENCE]);
  expect(await said('/from-build', folder, { railpack: true, ownStore: true })).toEqual(['own', 'railpack', `${OWN_STORE_FENCE}Dockerfile`]);
  // Any other app's, and a plain template build whatever its body says.
  expect(await said('/from-git', git, { railpack: false })).toEqual([undefined, undefined, 'deploy/Dockerfile']);
  const asked = { store: 'own', ownStore: true, own_store: true, appBuild: { ownStore: true } };
  expect(await said('/from-git', { ...git, ...asked })).toEqual([undefined, undefined, 'deploy/Dockerfile']);
  expect(await said('/from-build', { ...folder, ...asked })).toEqual([undefined, undefined, 'Dockerfile']);

  // No host has such stores: such a build is to be asked for again, and nothing is queued. Any other goes on.
  host.ownStore = false; appBuild = { appId: 'app_a', commit: null, env: {}, envKey: '', secrets: [], railpack: false, ownStore: true };
  try {
    for (const [path, body] of [['/from-git', git], ['/from-build', folder]] as const) {
      const { res, cmd } = await post(ORG, path, body);
      expect([res.status, await res.json(), cmd]).toEqual([503, expect.objectContaining({ code: 'unavailable', error: 'no healthy host available for a build with a store of its own' }), undefined]);
    }
    appBuild.ownStore = false;
    expect((await post(ORG, '/from-git', git)).res.status).toBe(202);
  } finally { host.ownStore = true; appBuild = undefined; }
});
