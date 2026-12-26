// How long a git access token may be, and that a build gets the one it was given. The app routes that take one are in
// apps/githubFlow.int.test.ts. No database: stubs as in api/templates.cachescope.test.ts.
import { expect, mock, test } from 'bun:test';
import { Hono } from 'hono';

const enqueued: any[] = [];
mock.module('./db/client', () => {
  const none: any = { from() { return this; }, where() { return this; }, limit: async () => [] };
  const db: any = {
    execute: async () => [{ count: 0, id: 'host_test', region: 'fr-par', state: 'ready', railpack: false }],
    select: () => none,
    insert: () => ({ values: async () => undefined }),
    transaction: async (fn: (tx: any) => Promise<unknown>) => fn(db),
  };
  return { db, sql: {}, url: '' };
});
mock.module('./hostCommandPolicy', () => ({ enqueueHostCommand: async (args: any) => { enqueued.push(args); return 'cmd_test'; }, policyFor: () => ({}) }));

const { templatesRoute } = await import('./api/templates');
const { apiOnError } = await import('./apiOnError');
const { GIT_TOKEN_MAX_CHARS } = await import('./gitToken');
const { fakeInstallationToken } = await import('./test/gitToken');

const api = new Hono<{ Variables: { auth: any } }>();
api.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: 'org_test', apiKeyId: 'key_test' }); await next(); });
api.route('/', templatesRoute);
api.onError(apiOnError);
const build = async (token: string) => {
  enqueued.length = 0;
  const r = await api.request('/from-git', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'long-token', repo: 'https://github.com/example/repo', size_mb: 256, token }) });
  return { status: r.status, body: await r.json() as any };
};

test('a token as long as GitHub mints them, and one of the longest taken, reach the build host whole', async () => {
  const minted = fakeInstallationToken();
  expect(minted.length).toBeGreaterThan(512);
  for (const token of [minted, 'x'.repeat(GIT_TOKEN_MAX_CHARS)]) {
    expect((await build(token)).status).toBe(202);
    expect(enqueued.map((c) => [c.op, c.payload.token])).toEqual([['template.build_from_git', token]]);
  }
});

test('a longer one is refused in words that do not repeat it, and nothing is built', async () => {
  const token = 'x'.repeat(GIT_TOKEN_MAX_CHARS + 1), r = await build(token);
  expect([r.status, r.body.error]).toEqual([400, 'token: a git access token has at most 4096 characters']);
  expect(JSON.stringify(r.body)).not.toContain('xxxx');
  expect(enqueued).toEqual([]);
});
