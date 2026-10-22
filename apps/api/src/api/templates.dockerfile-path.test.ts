// LM1 (security review 2026-10-22): /from-build and /from-git accepted any
// `dockerfile` string and enqueued it to the build host, which ran
// `podman build -f <context>/<dockerfile>` as root. A `../` value opened a host
// file outside the context (reproduced on a Dev host; see buildPaths.ts). These
// pin the API half of the fix: an escaping path is a 400 that never reaches a
// host, and every legitimate spelling still enqueues unchanged.

import { test, expect, mock } from 'bun:test';
import { Hono } from 'hono';

const enqueued: any[] = [];

// Same DB stub as templates.maxsize.test.ts: one row answers every execute().
mock.module('../db/client', () => {
  const row = { count: 0, id: 'host_test', region: 'fr-par', state: 'ready' };
  const selectChain: any = {
    from() { return this; },
    where() { return this; },
    limit() { return Promise.resolve([]); },
  };
  const db = {
    execute: async () => [row],
    select: () => selectChain,
    insert: () => ({ values: async () => undefined, onConflictDoUpdate: () => ({}) }),
    transaction: async (fn: (tx: any) => Promise<unknown>) => fn(db),
  };
  return { db, sql: {}, url: '' };
});

mock.module('../hostCommandPolicy', () => ({
  enqueueHostCommand: async (args: any) => { enqueued.push(args); return 'cmd_test'; },
  policyFor: () => ({}),
}));

const { templatesRoute } = await import('./templates');
const { apiOnError } = await import('../apiOnError');
const { buildPathError } = await import('../buildPaths');

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: 'org_test', apiKeyId: 'key_test' }); await next(); });
app.route('/', templatesRoute);
app.onError(apiOnError);

async function post(path: string, body: Record<string, unknown>) {
  enqueued.length = 0;
  const res = await app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { res, json: await res.json().catch(() => ({})) as any, payload: enqueued[0]?.payload };
}

const ESCAPES = [
  '../../../etc/passwd',
  '../Dockerfile',
  'docker/../../Dockerfile',
  '/etc/passwd',
  '..',
  'Dockerfile\u0000.txt',
];
const LEGIT = ['Dockerfile', './Dockerfile', 'docker/Dockerfile.prod', 'docker/../Dockerfile'];

test('from-build: a dockerfile outside the context is a 400 and never reaches a host', async () => {
  for (const dockerfile of ESCAPES) {
    const { res, json, payload } = await post('/from-build', { name: 'lm1-ctx', context_s3_key: 'build-contexts/x.tar.gz', dockerfile });
    expect({ dockerfile, status: res.status }).toEqual({ dockerfile, status: 400 });
    expect(json.code).toBe('bad_request');
    expect(String(json.error)).toStartWith('dockerfile: ');
    expect(payload).toBeUndefined();
  }
});

test('from-build: legitimate dockerfile paths still enqueue unchanged', async () => {
  for (const dockerfile of LEGIT) {
    const { res, payload } = await post('/from-build', { name: 'lm1-ctx', context_s3_key: 'build-contexts/x.tar.gz', dockerfile });
    expect({ dockerfile, status: res.status }).toEqual({ dockerfile, status: 202 });
    expect(payload.dockerfile).toBe(dockerfile);
  }
  const { res, payload } = await post('/from-build', { name: 'lm1-ctx', context_s3_key: 'build-contexts/x.tar.gz' });
  expect(res.status).toBe(202);
  expect(payload.dockerfile).toBe('Dockerfile');
});

test('from-git: dockerfile and subdir must stay inside the clone; relative-to-subdir still works', async () => {
  const repo = 'https://github.com/example/repo';
  for (const dockerfile of ESCAPES) {
    const { res, payload } = await post('/from-git', { name: 'lm1-git', repo, dockerfile });
    expect({ dockerfile, status: res.status }).toEqual({ dockerfile, status: 400 });
    expect(payload).toBeUndefined();
  }
  for (const subdir of ['../other', '/abs', 'apps/../../x']) {
    const { res, json } = await post('/from-git', { name: 'lm1-git', repo, subdir });
    expect({ subdir, status: res.status }).toEqual({ subdir, status: 400 });
    expect(String(json.error)).toStartWith('subdir: ');
  }
  // A monorepo package pointing at the repo-root Dockerfile, as `docker build -f` allows.
  const ok = await post('/from-git', { name: 'lm1-git', repo, subdir: 'apps/web', dockerfile: '../../Dockerfile' });
  expect(ok.res.status).toBe(202);
  expect(ok.payload.dockerfile).toBe('../../Dockerfile');
  expect(ok.payload.subdir).toBe('apps/web');
  const deeper = await post('/from-git', { name: 'lm1-git', repo, subdir: 'apps/web', dockerfile: '../../../Dockerfile' });
  expect(deeper.res.status).toBe(400);
  for (const dockerfile of LEGIT) {
    const { res } = await post('/from-git', { name: 'lm1-git', repo, dockerfile });
    expect({ dockerfile, status: res.status }).toEqual({ dockerfile, status: 202 });
  }
});

test('buildPathError: the rule itself', () => {
  for (const v of LEGIT) expect(buildPathError(v)).toBeNull();
  for (const v of ESCAPES) expect(buildPathError(v)).not.toBeNull();
  expect(buildPathError('../../Dockerfile', 'apps/web')).toBeNull();
  expect(buildPathError('../../../Dockerfile', 'apps/web')).not.toBeNull();
  expect(buildPathError('C:\\Dockerfile')).not.toBeNull();
});
