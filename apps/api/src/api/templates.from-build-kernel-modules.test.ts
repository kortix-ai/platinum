// /from-build carries the guest kernel module profile to the host build.
//
// A Dockerfile build had no way to request the `container` profile that
// /from-spec gets from `{ op: "kernel_modules", profile: "container" }`, so a
// context-built template shipped only the vsock/virtiofs modules and dockerd
// inside it could not load bridge, overlay, or netfilter.

import { test, expect, mock } from 'bun:test';
import { Hono } from 'hono';

const enqueued: any[] = [];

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

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: 'org_test', apiKeyId: 'key_test' }); await next(); });
app.route('/', templatesRoute);
app.onError((err, c) => c.json({ error: err.message }, 400));

async function fromBuild(extra: Record<string, unknown>) {
  enqueued.length = 0;
  const res = await app.request('/from-build', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'test-ctx', context_s3_key: 'build-contexts/abc.tar.gz', ...extra }),
  });
  return { res, payload: enqueued[0]?.payload };
}

test('from-build: omitted kernel_modules enqueues the runtime profile', async () => {
  const { res, payload } = await fromBuild({});
  expect(res.status).toBe(202);
  expect(payload.kernelModules).toBe('runtime');
});

test('from-build: kernel_modules=container reaches the host command', async () => {
  const { res, payload } = await fromBuild({ kernel_modules: 'container' });
  expect(res.status).toBe(202);
  expect(payload.kernelModules).toBe('container');
  expect(((await res.json()) as { kernel_modules?: string }).kernel_modules).toBe('container');
});

test('from-build: an unknown kernel_modules profile is rejected before a build is queued', async () => {
  const { res } = await fromBuild({ kernel_modules: 'all' });
  expect(res.status).toBe(400);
  expect(enqueued).toHaveLength(0);
});
