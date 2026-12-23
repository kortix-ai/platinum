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
import { Hono } from 'hono';

const enqueued: any[] = [];

mock.module('../db/client', () => {
  const row = { count: 0, id: 'host_test', region: 'fr-par', state: 'ready' };
  const selectChain: any = {
    from() { return this; },
    where() { return this; },
    limit() { return Promise.resolve([]); },   // no name collision, no cached inline build
  };
  const db = {
    execute: async () => [row],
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

const { templatesRoute, resolveImageSpecToTemplate, railpackTrial, RAILPACK_FENCE } = await import('./templates');
const { buildCacheScope } = await import('../buildCacheScope');
const { buildPathError } = await import('../buildPaths');

let currentAuth: any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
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

test('only an app enrolled in the Railpack trial is built with it, never a plain git build', async () => {
  const app = (appId: string) => ({ appId, commit: 'c', env: {}, envKey: '' }) as any;
  expect(railpackTrial(app('app_a'), undefined, 'app_b, app_a')).toEqual({ builder: 'railpack', dockerfile: RAILPACK_FENCE });
  for (const [b, dockerfile, apps] of [[app('app_a'), undefined, 'app_b'], [app('app_a'), undefined, ''], [app('app_a'), undefined, undefined], [app('app'), undefined, 'app_a'],
    [app(''), undefined, ','], [undefined, undefined, 'app_a'], [app('app_a'), 'deploy/Dockerfile', 'app_a']] as const)
    expect(railpackTrial(b, dockerfile, apps)).toEqual({});
  // Outside the clone from any subdir a build may name: what a host agent without the trial refuses it for.
  for (const subdir of ['', 'a', 'a/'.repeat(100)]) expect(buildPathError(RAILPACK_FENCE, subdir)).not.toBeNull();
  process.env.PT_RAILPACK_TRIAL_APPS = 'app_a';
  try {
    const { cmd } = await post(ORG, '/from-git', { name: 'rp-git', repo: 'https://github.com/example/repo', size_mb: 256, builder: 'railpack' });
    expect(cmd.payload).not.toHaveProperty('builder');
    expect(cmd.payload.dockerfile).toBe('');
  } finally { delete process.env.PT_RAILPACK_TRIAL_APPS; }
});
