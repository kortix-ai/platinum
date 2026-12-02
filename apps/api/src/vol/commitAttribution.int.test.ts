// on_behalf_of and message: who a commit was written for, and why. Driven
// through the real /v1/volumes routes against a real schema and a stand-in
// gateway that answers over TLS like a host does:
//
//   - a single-file write (query parameters), an upload plan and its commit
//     (JSON bodies) and a restore record both on the commit;
//   - the history page and the single-commit read return them;
//   - the commit's author stays the authenticated API key, whatever
//     on_behalf_of says;
//   - a request without them records null, exactly as before;
//   - a malformed value is a 400 and writes nothing;
//   - a shared volume refuses them (422) instead of dropping them.
import { afterAll, beforeAll, expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { objectStorageForFile } from '../test/objectStorage';
// Volumes follow object storage; a placeholder bucket turns them on.
objectStorageForFile();

// The gateway port, its CA and the grant signer are read at import time.
const dir = mkdtempSync(join(tmpdir(), 'pt-vol-attribution-'));
const gen = Bun.spawnSync(['openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
  '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'), '-days', '1', '-subj', '/CN=127.0.0.1',
  '-addext', 'subjectAltName=IP:127.0.0.1']);
if (gen.exitCode !== 0) throw new Error(`openssl: ${gen.stderr.toString()}`);
const probe = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
const port = probe.port;
probe.stop(true);
process.env.PT_VSOCK_PROXY_PORT = String(port);
process.env.PT_VSOCK_PROXY_CA = join(dir, 'cert.pem');
process.env.PT_CACHE_GRANT_ACTIVE_KID = 'vol-attribution-int';
process.env.PT_CACHE_GRANT_PRIVATE_KEY = Buffer.alloc(32, 45).toString('base64url');

const { dbTest, intPg, DB_READY } = await import('../test/integration');
const { cleanupOrg, makeHost, makeOrg } = await import('../test/factories');
const { newCommitId, newVolumeId } = await import('./paths');
const { loadConfig } = await import('../config');
const { __setVolCopyImpl } = await import('./s3');

const GIB = 1024 ** 3;
const hex = (s: string) => createHash('sha256').update(s).digest('hex');
const KEY_ID = 'key_attribution_test';

// The stand-in gateway builds every write as a new image named after its
// commit id, and remembers each upload plan's base.
let writes = 0;
const plans = new Map<string, { base: unknown; commitId: string }>();
const built = (commitId: string) => ({
  commit: { commitId, imageSha: hex(`img-${commitId}`), indexSha: hex(`idx-${commitId}`), sizeBytes: 10 * GIB },
  logicalBytes: 100, fileCount: 1, stats: {},
});
const gateway = Bun.serve({
  hostname: '127.0.0.1', port,
  tls: { cert: readFileSync(join(dir, 'cert.pem')), key: readFileSync(join(dir, 'key.pem')) },
  async fetch(req) {
    const u = new URL(req.url);
    if (u.pathname === '/v1/vol-gw/write' && req.method === 'PUT') {
      await req.arrayBuffer();
      writes++;
      return Response.json(built(u.searchParams.get('commitId')!));
    }
    if (u.pathname === '/v1/vol-gw/uploads' && req.method === 'POST') {
      const b = await req.json() as { base: unknown; commitId: string };
      const uploadId = `vu_attr_${plans.size + 1}`;
      plans.set(uploadId, { base: b.base, commitId: b.commitId });
      return Response.json({ uploadId, missing: [], expiresAt: new Date(Date.now() + 600_000).toISOString() });
    }
    const m = /^\/v1\/vol-gw\/uploads\/([^/]+)\/commit$/.exec(u.pathname);
    if (m && req.method === 'POST') {
      const p = plans.get(decodeURIComponent(m[1]!));
      if (!p) return Response.json({ code: 'not_found', error: 'no such upload' }, { status: 404 });
      writes++;
      return Response.json({ ...built(p.commitId), base: p.base, files: 1 });
    }
    return Response.json({ code: 'unavailable', error: 'stand-in gateway' }, { status: 503 });
  },
});

const pg = intPg();
const FP = 'c'.repeat(64);
let orgId = '';
let hostId = '';
let volId = '';
let sharedId = '';
let initId = '';

beforeAll(async () => {
  if (!DB_READY) return;
  await loadConfig();
  // A restore copies the commit's files in S3: nothing to copy here.
  __setVolCopyImpl(async () => {});
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready', unarchiveRefsV: 1 });
  // A chunked (format 2) volume, as the Kortix config volume is: its gateway must serve chunks.
  await pg`UPDATE hosts SET vol_v = 1, vol_config_fingerprint = ${FP}, internal_ip = '127.0.0.1', proxy_reachable = true,
             metadata = COALESCE(metadata, '{}'::jsonb) || '{"volChunkV": 1}'::jsonb WHERE id = ${hostId}`;
  volId = newVolumeId();
  initId = newCommitId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, logical_bytes, file_count)
           VALUES (${volId}, ${orgId}, ${volId.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 10, ${10 * GIB}, ${FP}, ${hostId}, 2, 1, 0, 0)`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${initId}, ${volId}, ${orgId}, 1, true, 'init', 'system', ${hex('init-img')}, ${hex('init-idx')}, ${10 * GIB}, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${initId} WHERE id = ${volId}`;
  sharedId = newVolumeId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, fs_type)
           VALUES (${sharedId}, ${orgId}, ${sharedId.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 10, ${10 * GIB}, 'sharedfs')`;
}, 60_000);

afterAll(async () => {
  gateway.stop(true);
  rmSync(dir, { recursive: true, force: true });
  __setVolCopyImpl(null);
  if (!DB_READY) return pg.end();
  for (const v of [volId, sharedId]) {
    await pg`DELETE FROM volume_merge_jobs WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_commit_intents WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volumes WHERE id = ${v}`;
  }
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
}, 60_000);

async function app() {
  const { Hono } = await import('hono');
  const { volumesRoute } = await import('../api/volumes');
  const a = new Hono();
  a.use('*', async (c: any, next: any) => { c.set('auth', { orgId, apiKeyId: KEY_ID, userId: 'usr_attribution', role: 'org', scopes: ['*'] }); await next(); });
  a.route('/v1/volumes', volumesRoute);
  return a;
}

const json = (r: Response) => r.json() as Promise<any>;
const post = (a: any, path: string, body: unknown) => a.request(path, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body),
});
const put = (a: any, path: string, query: Record<string, string> = {}) => a.request(
  `/v1/volumes/${volId}/files/content?${new URLSearchParams({ path, ...query })}`, { method: 'PUT', body: 'hello' },
);
const planBody = (extra: Record<string, unknown> = {}) => ({ overwrite: true, files: [{ path: '/kortix.yaml', size: 5, blocks: [hex('b')] }], ...extra });
const head = async () => (await pg`SELECT head_commit_id FROM volumes WHERE id = ${volId}`)[0]!.head_commit_id as string;
/** The newest head commit as the history page returns it, and the same commit read alone. */
async function newest(a: any) {
  const page = await json(await a.request(`/v1/volumes/${volId}/commits?limit=1`));
  const one = await json(await a.request(`/v1/volumes/${volId}/commits/${page.commits[0].id}`));
  return { listed: page.commits[0], one };
}
const API_KEY_AUTHOR = { kind: 'api_key', id: KEY_ID, mount_id: null };
const ALICE = { kind: 'user', id: 'usr_synthetic_1', label: 'Test User Ünïcödé' };
const AGENT = { kind: 'agent', id: 'agt_synthetic_2', label: 'Config agent' };

dbTest('a single-file write without the fields records null for both, as before', async () => {
  const a = await app();
  const r = await put(a, '/plain.txt');
  expect(r.status).toBe(201);
  const body = await json(r);
  expect(body).not.toHaveProperty('on_behalf_of');
  const { listed, one } = await newest(a);
  expect(listed.id).toBe(body.commit_id);
  for (const c of [listed, one]) {
    expect(c).toMatchObject({ kind: 'api', author: API_KEY_AUTHOR, on_behalf_of: null, message: null });
  }
  const [row] = await pg`SELECT author_kind, author_id, on_behalf_of, message FROM volume_commits WHERE id = ${body.commit_id}`;
  expect(row).toEqual({ author_kind: 'api_key', author_id: KEY_ID, on_behalf_of: null, message: null });
});

dbTest('a single-file write records on_behalf_of and message from its query; the author stays the API key', async () => {
  const a = await app();
  const r = await put(a, '/kortix.yaml', {
    on_behalf_of_kind: ALICE.kind, on_behalf_of_id: ALICE.id, on_behalf_of_label: ALICE.label, message: 'Add the release agent\n\nSecond line',
  });
  expect(r.status).toBe(201);
  const { commit_id } = await json(r);
  const { listed, one } = await newest(a);
  expect(listed.id).toBe(commit_id);
  for (const c of [listed, one]) {
    expect(c).toMatchObject({ author: API_KEY_AUTHOR, on_behalf_of: ALICE, message: 'Add the release agent\n\nSecond line' });
  }
});

dbTest('on_behalf_of never replaces the author: an api_key kind with another id is stored as given, beside the real author', async () => {
  const a = await app();
  const spoof = { kind: 'api_key', id: 'key_someone_else', label: 'Someone else' };
  const r = await put(a, '/spoof.txt', { on_behalf_of_kind: spoof.kind, on_behalf_of_id: spoof.id, on_behalf_of_label: spoof.label });
  expect(r.status).toBe(201);
  const { one } = await newest(a);
  expect(one.author).toEqual(API_KEY_AUTHOR);
  expect(one.on_behalf_of).toEqual(spoof);
  expect(one.message).toBeNull();
});

dbTest('an upload commit records what its plan named; the commit call can name its own', async () => {
  const a = await app();
  const upload = async (plan: Record<string, unknown>, commit: unknown) => {
    const p = await post(a, `/v1/volumes/${volId}/files/upload`, planBody(plan));
    expect(p.status).toBe(200);
    const { upload_id } = await json(p);
    const c = await post(a, `/v1/volumes/${volId}/files/upload/${upload_id}/commit`, commit);
    expect(c.status).toBe(200);
    const res = await json(c);
    expect(res.outcome).toBe('fast');
    expect(await head()).toBe(res.commit_id);
    return (await newest(a)).one;
  };
  // Named at plan time only (the commit body is empty, as clients send it today).
  expect(await upload({ on_behalf_of: AGENT, message: 'Plan message' }, ''))
    .toMatchObject({ author: API_KEY_AUTHOR, on_behalf_of: AGENT, message: 'Plan message' });
  // Named at commit time only.
  expect(await upload({}, { on_behalf_of: ALICE, message: 'Commit message' }))
    .toMatchObject({ author: API_KEY_AUTHOR, on_behalf_of: ALICE, message: 'Commit message' });
  // Both: each field the commit names wins, the other comes from the plan.
  expect(await upload({ on_behalf_of: AGENT, message: 'Plan message' }, { message: 'Commit message' }))
    .toMatchObject({ on_behalf_of: AGENT, message: 'Commit message' });
  // Neither, and a commit body that is not JSON: ignored, as before.
  expect(await upload({}, 'not json')).toMatchObject({ author: API_KEY_AUTHOR, on_behalf_of: null, message: null });
});

dbTest('a restore records on_behalf_of and message on its restore commit, and null without them', async () => {
  const a = await app();
  const r = await post(a, `/v1/volumes/${volId}/restore`, { to: initId, on_behalf_of: ALICE, message: 'Back to the first version' });
  expect(r.status).toBe(200);
  const restored = await json(r);
  expect(restored).toMatchObject({ kind: 'restore', base_id: initId, author: API_KEY_AUTHOR, on_behalf_of: ALICE, message: 'Back to the first version' });
  const { listed } = await newest(a);
  expect(listed).toMatchObject({ id: restored.id, on_behalf_of: ALICE, message: 'Back to the first version' });

  const plain = await json(await post(a, `/v1/volumes/${volId}/restore`, { to: initId }));
  expect(plain).toMatchObject({ kind: 'restore', author: API_KEY_AUTHOR, on_behalf_of: null, message: null });
});

dbTest('malformed values are a 400 bad_request and write nothing', async () => {
  const a = await app();
  const before = await head();
  const w = writes;
  const long = (n: number) => 'x'.repeat(n);
  const badBodies: Array<[Record<string, unknown>, RegExp]> = [
    [{ on_behalf_of: 'usr_1' }, /on_behalf_of must be an object/],
    [{ on_behalf_of: [ALICE] }, /on_behalf_of must be an object/],
    [{ on_behalf_of: { kind: 'user', id: 'u' } }, /on_behalf_of\.label must be a string/],
    [{ on_behalf_of: { ...ALICE, email: 'x' } }, /takes only kind, id and label/],
    [{ on_behalf_of: { ...ALICE, kind: '' } }, /on_behalf_of\.kind must be 1 to 32 characters/],
    [{ on_behalf_of: { ...ALICE, kind: long(33) } }, /on_behalf_of\.kind must be 1 to 32 characters/],
    [{ on_behalf_of: { ...ALICE, id: long(129) } }, /on_behalf_of\.id must be 1 to 128 characters/],
    [{ on_behalf_of: { ...ALICE, label: long(201) } }, /on_behalf_of\.label must be 1 to 200 characters/],
    [{ on_behalf_of: { ...ALICE, label: 'a\nb' } }, /on_behalf_of\.label must not contain control characters/],
    [{ on_behalf_of: { ...ALICE, id: 42 } }, /on_behalf_of\.id must be a string/],
    [{ message: long(2001) }, /message must be 1 to 2000 characters/],
    [{ message: '' }, /message must be 1 to 2000 characters/],
    [{ message: 'a\u0000b' }, /message must not contain control characters/],
    [{ message: 'a\rb' }, /message must not contain control characters/],
    [{ message: 'a\u009bb' }, /message must not contain control characters/],
    [{ message: 'a\ud800b' }, /message must be valid Unicode text/],
    [{ message: 7 }, /message must be a string/],
  ];
  for (const [extra, why] of badBodies) {
    for (const r of [
      await post(a, `/v1/volumes/${volId}/files/upload`, planBody(extra)),
      await post(a, `/v1/volumes/${volId}/restore`, { to: initId, ...extra }),
      await post(a, `/v1/volumes/${volId}/files/upload/vu_never_planned/commit`, extra),
    ]) {
      expect(r.status).toBe(400);
      const b = await json(r);
      expect(b.code).toBe('bad_request');
      expect(b.error).toMatch(why);
    }
  }
  const badQueries: Array<[Record<string, string>, RegExp]> = [
    [{ on_behalf_of_kind: 'user' }, /go together/],
    [{ on_behalf_of_kind: 'user', on_behalf_of_id: 'u' }, /go together/],
    [{ on_behalf_of_kind: 'user', on_behalf_of_id: '', on_behalf_of_label: 'L' }, /on_behalf_of_id must be 1 to 128 characters/],
    [{ on_behalf_of_kind: 'user', on_behalf_of_id: 'u', on_behalf_of_label: 'a\tb' }, /on_behalf_of_label must not contain control characters/],
    [{ message: long(2001) }, /message must be 1 to 2000 characters/],
    [{ message: '' }, /message must be 1 to 2000 characters/],
  ];
  for (const [query, why] of badQueries) {
    const r = await put(a, '/never.txt', query);
    expect(r.status).toBe(400);
    expect(await json(r)).toMatchObject({ code: 'bad_request', error: expect.stringMatching(why) });
  }
  // At the limits: accepted. Characters are code points, so 200 two-unit emoji fit a label.
  const atLimit = await put(a, '/limits.txt', {
    on_behalf_of_kind: long(32), on_behalf_of_id: long(128), on_behalf_of_label: '\u{1F600}'.repeat(200), message: `${long(1998)}\n\t`,
  });
  expect(atLimit.status).toBe(201);
  expect(writes).toBe(w + 1);
  expect(await head()).not.toBe(before);
  const [row] = await pg`SELECT on_behalf_of, message FROM volume_commits WHERE id = ${(await json(atLimit)).commit_id}`;
  expect(row!.on_behalf_of).toEqual({ kind: long(32), id: long(128), label: '\u{1F600}'.repeat(200) });
  expect(row!.message).toBe(`${long(1998)}\n\t`);
});

dbTest('a shared volume refuses on_behalf_of and message with 422 sharedfs_unsupported instead of dropping them', async () => {
  const a = await app();
  const w = await a.request(`/v1/volumes/${sharedId}/files/content?${new URLSearchParams({ path: '/a.txt', message: 'why' })}`, { method: 'PUT', body: 'x' });
  expect(w.status).toBe(422);
  expect(await json(w)).toMatchObject({ code: 'sharedfs_unsupported', error: expect.stringMatching(/does not record on_behalf_of or message/) });
  const r = await post(a, `/v1/volumes/${sharedId}/restore`, { to: 'head', on_behalf_of: ALICE });
  expect(r.status).toBe(422);
  expect((await json(r)).code).toBe('sharedfs_unsupported');
  // A malformed value is still the 400, on either type.
  expect((await post(a, `/v1/volumes/${sharedId}/restore`, { to: 'head', message: '' })).status).toBe(400);
});
