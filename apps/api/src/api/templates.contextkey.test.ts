// A build-context key works only for the org that asked for it.
//
// POST /from-build/presign minted build-contexts/<ulid>.tar.gz, and /from-build
// and /from-patch took any build-contexts/ key, so org B could build or patch
// from org A's upload once it learned the key (it is in A's presign response
// and audit rows). Presign now mints build-contexts/<ulid>-<tag>.tar.gz with an
// org-bound tag (buildContextKey.ts); a tagged key from another org is a 400
// that never reaches a host. Untagged keys keep working: the legacy ones that
// existing apps store, and the placeholders the giga checks send.
// Run: `bun test src/api/templates.contextkey.test.ts`
import { test, expect, mock } from 'bun:test';
import { Hono } from 'hono';

process.env.PT_S3_BUCKET = 'ctx-test';
process.env.PT_S3_ENDPOINT = 'https://s3.example.com';
process.env.PT_S3_ACCESS_KEY = 'AKCTXTEST';
process.env.PT_S3_SECRET_KEY = 'ctx-test-secret';

const enqueued: any[] = [];

// Same DB stub as templates.dockerfile-path.test.ts: one row answers every execute().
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
const { mintBuildContextKey, FOREIGN_CONTEXT_KEY } = await import('../buildContextKey');

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: c.req.header('x-role') ?? 'org', orgId: c.req.header('x-org') ?? 'org_a', apiKeyId: 'key_test' });
  await next();
});
app.route('/', templatesRoute);
app.onError(apiOnError);

async function post(path: string, body: Record<string, unknown>, org = 'org_a', role = 'org') {
  enqueued.length = 0;
  const res = await app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-org': org, 'x-role': role },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => ({})) as any, payload: enqueued[0]?.payload };
}

const ULID = '01JDZ8Q3S7M5X2N4P6R8T0V1W3';
const LEGACY = `build-contexts/${ULID}.tar.gz`;
const build = (key: string, org?: string, role?: string) => post('/from-build', { name: 'ctx-key', context_s3_key: key }, org, role);
const patch = (keys: string[], org?: string) =>
  post('/from-patch', { name: 'ctx-patch', source_template_name: 'giga-no-such-src', files: keys.map((k, i) => ({ s3_key: k, guest_path: `/opt/f${i}` })) }, org);

test('presign mints a key tagged for the caller\'s org', async () => {
  const a = await post('/from-build/presign', {});
  expect(a.status).toBe(200);
  const m = /^build-contexts\/([0-9A-HJKMNP-TV-Z]{26})-([0-9a-f]{16})\.tar\.gz$/.exec(a.json.context_s3_key);
  expect(m).not.toBeNull();
  expect(a.json.context_s3_key).toBe(mintBuildContextKey('org_a', m![1]));
  expect(String(a.json.upload_url)).toContain(encodeURIComponent(a.json.context_s3_key).replace(/%2F/g, '/'));
  const b = await post('/from-build/presign', {}, 'org_b');
  expect(b.json.context_s3_key).toBe(mintBuildContextKey('org_b', /([0-9A-HJKMNP-TV-Z]{26})-/.exec(b.json.context_s3_key)![1]));
  expect(b.json.context_s3_key).not.toBe(mintBuildContextKey('org_a', /([0-9A-HJKMNP-TV-Z]{26})-/.exec(b.json.context_s3_key)![1]));
});

test('from-build: the minting org builds; another org gets a 400 that never reaches a host', async () => {
  const key = mintBuildContextKey('org_a', ULID);
  const own = await build(key);
  expect(own.status).toBe(202);
  expect(own.payload.contextS3Key).toBe(key);

  const other = await build(key, 'org_b');
  expect(other.status).toBe(400);
  expect(other.json).toEqual(FOREIGN_CONTEXT_KEY);
  expect(other.json).toEqual({ error: 'build context key does not belong to this organization', code: 'bad_request' });
  expect(other.payload).toBeUndefined();

  // One changed hex digit of the tag is another org's key too.
  const tag = key.slice(-23, -7);
  const forged = key.replace(tag, (tag[0] === '0' ? '1' : '0') + tag.slice(1));
  expect((await build(forged)).json).toEqual(FOREIGN_CONTEXT_KEY);
});

test('from-build: an admin may name any org\'s key', async () => {
  const r = await build(mintBuildContextKey('org_a', ULID), 'org_admin', 'admin');
  expect(r.status).toBe(202);
});

test('from-build: untagged keys work as before, from any org', async () => {
  for (const key of [LEGACY, 'build-contexts/x.tar.gz', 'build-contexts/fixture.tar.gz', `build-contexts/${ULID}-0123456789ABCDEF.tar.gz`]) {
    const r = await build(key, 'org_b');
    expect({ key, status: r.status }).toEqual({ key, status: 202 });
    expect(r.payload.contextS3Key).toBe(key);
  }
});

test('from-build: a "/" or ".." after the prefix is a 400 bad_request', async () => {
  for (const [key, why] of [
    ['build-contexts/sub/x.tar.gz', 'must not contain "/" after build-contexts/'],
    ['build-contexts/../x.tar.gz', 'must not contain "/" after build-contexts/'],
    ['build-contexts//x.tar.gz', 'must not contain "/" after build-contexts/'],
    ['build-contexts/x..tar.gz', 'must not contain ".."'],
    ['build-contexts/..', 'must not contain ".."'],
  ]) {
    const r = await build(key!);
    expect({ key, status: r.status, code: r.json.code }).toEqual({ key, status: 400, code: 'bad_request' });
    expect(r.json.error).toBe(`context_s3_key: ${why}`);
    expect(r.payload).toBeUndefined();
  }
  // The prefix check and its message are unchanged.
  const foreign = await build('elsewhere/x.tar.gz');
  expect(foreign.status).toBe(400);
  expect(foreign.json.error).toBe('context_s3_key: must be a build-contexts/ key from /from-build/presign');
});

test('from-patch: any file with another org\'s key is a 400, before the source is looked up', async () => {
  const mine = mintBuildContextKey('org_a', ULID);
  const theirs = mintBuildContextKey('org_b', '01JDZ8Q3S7M5X2N4P6R8T0V1W4');
  const r = await patch([mine, theirs]);
  expect(r.status).toBe(400);
  expect(r.json).toEqual(FOREIGN_CONTEXT_KEY);
  // Own keys (and untagged ones) reach the source lookup, which this stub answers with none.
  for (const keys of [[mine], [mine, LEGACY], ['build-contexts/x']]) {
    const ok = await patch(keys);
    expect({ keys, status: ok.status, code: ok.json.code }).toEqual({ keys, status: 404, code: 'source_not_found' });
  }
  const bad = await patch(['build-contexts/a/b.gz']);
  expect(bad.status).toBe(400);
  expect(bad.json.error).toBe('files.0.s3_key: must not contain "/" after build-contexts/');
});

test('presign reads at most 64 KiB of body: a bigger one is 413, not buffered and parsed', async () => {
  const big = JSON.stringify({ region: 'a'.repeat(70 * 1024) });
  const res = await app.request('/from-build/presign', { method: 'POST', headers: { 'content-type': 'text/plain', 'x-org': 'org_a' }, body: big });
  expect(res.status).toBe(413);
  expect(((await res.json()) as any).code).toBe('payload_too_large');
  // An empty body and a region name still mint a key.
  expect((await app.request('/from-build/presign', { method: 'POST', headers: { 'x-org': 'org_a' } })).status).toBe(200);
});
