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
//   - a shared volume refuses them (422) instead of dropping them, and a
//     volume moved from block to shared still returns the pair of its
//     earlier block commits;
//   - an upload commit's answer carries the pair of the commit it names, read
//     from that commit's row: also for a repeated call of the same upload, for
//     two calls the stand-in gateway answers with one commit id, and when
//     nothing changed;
//   - no other write's answer carries them (history does), and the OpenAPI
//     registry declares a new folder's answer as the route gives it.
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
const { COMPONENTS, RESPONSES } = await import('../openapi/registry');

const GIB = 1024 ** 3;
const hex = (s: string) => createHash('sha256').update(s).digest('hex');
const KEY_ID = 'key_attribution_test';

// The stand-in gateway builds every write as a new image named after its
// commit id, and remembers each upload plan's base.
let writes = 0;
type Ref = { commitId: string; imageSha: string; indexSha: string; sizeBytes: number };
const plans = new Map<string, { base: Ref; commitId: string }>();
// Two knobs for an upload's commit. `hold`: no commit call is answered until
// `want` of them have reached the stand-in gateway, so the control plane
// handles that many at once. `noopNext`: the next commit builds nothing new.
let hold: null | { want: number; arrived: number; release: () => void; gate: Promise<void> } = null;
let noopNext = false;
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
      const b = await req.json() as { base: Ref; commitId: string };
      const uploadId = `vu_attr_${plans.size + 1}`;
      plans.set(uploadId, { base: b.base, commitId: b.commitId });
      return Response.json({ uploadId, missing: [], expiresAt: new Date(Date.now() + 600_000).toISOString() });
    }
    // Copy, move, removal and folder creation (a mkdirs is an upload).
    if (u.pathname === '/v1/vol-gw/mutate' && req.method === 'POST') {
      const b = await req.json() as { commitId: string };
      writes++;
      return Response.json(built(b.commitId));
    }
    const m = /^\/v1\/vol-gw\/uploads\/([^/]+)\/commit$/.exec(u.pathname);
    if (m && req.method === 'POST') {
      const p = plans.get(decodeURIComponent(m[1]!));
      if (!p) return Response.json({ code: 'not_found', error: 'no such upload' }, { status: 404 });
      writes++;
      if (hold) {
        const h = hold;
        if (++h.arrived >= h.want) h.release();
        await h.gate;
      }
      if (noopNext) {
        noopNext = false;
        // Nothing changed: the base's image and index, under the planned commit id.
        return Response.json({ commit: { ...p.base, commitId: p.commitId }, logicalBytes: 100, fileCount: 1, stats: {}, base: p.base, files: 1 });
      }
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
let movedId = '';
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
  for (const v of [volId, sharedId, movedId].filter(Boolean)) {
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
  const { apiOnError } = await import('../apiOnError');
  const a = new Hono();
  // As server.ts mounts it: an over-cap body (JsonBodyTooLargeError) is its 413.
  a.onError(apiOnError);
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
  const answer = await json(r);
  // The answer names the commit; who and why are read from history.
  expect(answer).not.toHaveProperty('on_behalf_of');
  expect(answer).not.toHaveProperty('message');
  const { listed, one } = await newest(a);
  expect(listed.id).toBe(answer.commit_id);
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
  // Both: the pair is one unit. A commit call that names either field
  // replaces the plan's pair whole; the field it leaves out is null.
  expect(await upload({ on_behalf_of: AGENT, message: 'Plan message' }, { message: 'Commit message' }))
    .toMatchObject({ on_behalf_of: null, message: 'Commit message' });
  expect(await upload({ on_behalf_of: AGENT, message: 'Agent sync' }, { on_behalf_of: ALICE, message: null }))
    .toMatchObject({ on_behalf_of: ALICE, message: null });
  // A commit call that names neither (null is leaving it out) keeps the plan's pair.
  expect(await upload({ on_behalf_of: AGENT, message: 'Agent sync' }, { on_behalf_of: null, message: null }))
    .toMatchObject({ on_behalf_of: AGENT, message: 'Agent sync' });
  // Neither anywhere, with the {} clients send today.
  expect(await upload({}, {})).toMatchObject({ author: API_KEY_AUTHOR, on_behalf_of: null, message: null });
});

dbTest('an upload commit body that is not a JSON object is a 400, and the upload stays uncommitted', async () => {
  const a = await app();
  const p = await json(await post(a, `/v1/volumes/${volId}/files/upload`, planBody({})));
  const before = await head();
  for (const body of ['{"on_behalf_of":{"kind":"user","id":"u1","label":"A"},"message":"why",}', 'not json', '[]', '"x"']) {
    const c = await post(a, `/v1/volumes/${volId}/files/upload/${p.upload_id}/commit`, body);
    expect(c.status).toBe(400);
    expect((await json(c)).code).toBe('bad_request');
  }
  expect(await head()).toBe(before);
  // The same upload then commits with a body that is one.
  const ok = await post(a, `/v1/volumes/${volId}/files/upload/${p.upload_id}/commit`, { on_behalf_of: ALICE, message: 'why' });
  expect(ok.status).toBe(200);
  expect(await json(ok)).toMatchObject({ outcome: 'fast', on_behalf_of: ALICE, message: 'why' });
});

dbTest('a repeated commit of an upload keeps the first pair and answers it, so a caller sees its own pair was not used', async () => {
  const a = await app();
  const p = await json(await post(a, `/v1/volumes/${volId}/files/upload`, planBody({ on_behalf_of: AGENT, message: 'Plan message' })));
  const first = await json(await post(a, `/v1/volumes/${volId}/files/upload/${p.upload_id}/commit`, {}));
  expect(first).toMatchObject({ outcome: 'fast', on_behalf_of: AGENT, message: 'Plan message' });
  const w = writes;
  const again = await post(a, `/v1/volumes/${volId}/files/upload/${p.upload_id}/commit`, { on_behalf_of: ALICE, message: 'second call' });
  expect(again.status).toBe(200);
  expect(await json(again)).toMatchObject({ commit_id: first.commit_id, on_behalf_of: AGENT, message: 'Plan message' });
  expect(writes).toBe(w);
  const [row] = await pg`SELECT on_behalf_of, message FROM volume_commits WHERE id = ${first.commit_id}`;
  expect(row).toEqual({ on_behalf_of: AGENT, message: 'Plan message' });
});

dbTest('control plane: two commit calls of one upload that the stand-in gateway answers with one commit id record one pair, and both answers carry the recorded pair', async () => {
  const a = await app();
  const p = await json(await post(a, `/v1/volumes/${volId}/files/upload`, planBody({})));
  // This pins the control plane only: the answer is read from the recorded
  // row. The stand-in builds the same image twice; a real gateway builds an
  // upload's commit once (uploadRemoves.int.test.ts, volgw
  // upload_removes_test.go).
  // The stand-in answers neither call until both have reached it, so both read
  // the upload as not committed before either one lands the commit.
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  hold = { want: 2, arrived: 0, release, gate };
  const said = [{ on_behalf_of: ALICE, message: 'first caller' }, { on_behalf_of: AGENT, message: 'second caller' }];
  let answers: Response[];
  try {
    answers = await Promise.all(said.map((s) => post(a, `/v1/volumes/${volId}/files/upload/${p.upload_id}/commit`, s)));
  } finally {
    hold = null;
  }
  expect(answers.map((r) => r.status)).toEqual([200, 200]);
  const [b1, b2] = await Promise.all(answers.map(json));
  expect(b2.commit_id).toBe(b1.commit_id);
  const [row] = await pg`SELECT on_behalf_of, message FROM volume_commits WHERE id = ${b1.commit_id}`;
  // One call's pair was recorded, whole.
  expect(said).toContainEqual({ on_behalf_of: row!.on_behalf_of, message: row!.message });
  // Each answer carries the recorded pair, whatever its own call sent.
  for (const b of [b1, b2]) expect([b.on_behalf_of, b.message]).toEqual([row!.on_behalf_of, row!.message]);
  expect((await newest(a)).one).toMatchObject({ id: b1.commit_id, on_behalf_of: row!.on_behalf_of, message: row!.message });
}, 30_000);

dbTest('an upload commit that changes nothing records no commit and answers with the pair of the commit it left alone, not the pair the call sent', async () => {
  const a = await app();
  const q = (o: typeof ALICE, message: string) => ({ on_behalf_of_kind: o.kind, on_behalf_of_id: o.id, on_behalf_of_label: o.label, message });
  const commits = async () => (await pg`SELECT count(*)::int AS n FROM volume_commits WHERE volume_id = ${volId}`)[0]!.n as number;
  const noopCommit = async (uploadId: string, body: unknown) => {
    noopNext = true;
    try {
      return await post(a, `/v1/volumes/${volId}/files/upload/${uploadId}/commit`, body);
    } finally {
      noopNext = false;
    }
  };
  // The head carries a pair of its own.
  const w = await put(a, '/noop-head.txt', q(ALICE, 'Head pair'));
  expect(w.status).toBe(201);
  const headId = (await json(w)).commit_id;
  const p = await json(await post(a, `/v1/volumes/${volId}/files/upload`, planBody({ on_behalf_of: AGENT, message: 'Plan pair' })));
  const before = await commits();
  const c = await noopCommit(p.upload_id, { on_behalf_of: AGENT, message: 'Changes nothing' });
  expect(c.status).toBe(200);
  expect(await json(c)).toMatchObject({ outcome: 'noop', commit_id: headId, head_commit_id: headId, on_behalf_of: ALICE, message: 'Head pair' });
  expect(await head()).toBe(headId);
  expect(await commits()).toBe(before);

  // Another write moved the head after the plan: the upload changes nothing
  // in the commit it was planned on, so the answer names that commit, with
  // that commit's pair, and head_commit_id names the head.
  const p2 = await json(await post(a, `/v1/volumes/${volId}/files/upload`, planBody({})));
  const moved = await put(a, '/noop-moved.txt', q(AGENT, 'Moved the head'));
  expect(moved.status).toBe(201);
  const movedHeadId = (await json(moved)).commit_id;
  const c2 = await noopCommit(p2.upload_id, { on_behalf_of: AGENT, message: 'Changes nothing either' });
  expect(c2.status).toBe(200);
  expect(await json(c2)).toMatchObject({ outcome: 'noop', commit_id: headId, head_commit_id: movedHeadId, on_behalf_of: ALICE, message: 'Head pair' });
  expect(await head()).toBe(movedHeadId);
  expect(await commits()).toBe(before + 1);
});

dbTest('a new folder answers with the commit result, files and path, and no pair: the pair is on its commit', async () => {
  const a = await app();
  const r = await post(a, `/v1/volumes/${volId}/files/folder`, { path: '/shape', on_behalf_of: AGENT, message: 'Make a folder' });
  expect(r.status).toBe(201);
  const answer = await json(r);
  expect(Object.keys(answer).sort()).toEqual(['commit_id', 'duration_ms', 'files', 'head_commit_id', 'outcome', 'overwritten', 'overwritten_count', 'path', 'skipped']);
  expect(answer).toMatchObject({ outcome: 'fast', path: '/shape' });
  expect((await newest(a)).one).toMatchObject({ id: answer.commit_id, on_behalf_of: AGENT, message: 'Make a folder' });
  // The OpenAPI registry declares this answer: its status, and its keys as
  // the CommitResult fields plus the two named beside them. No pair.
  const declared = RESPONSES['POST /v1/volumes/{v}/files/folder'] ?? {};
  expect(Object.keys(declared)).toEqual([String(r.status)]);
  // A block volume's answer is the first of the two kinds (a shared volume's is the second).
  const [block, shared] = (declared['201'] as any).oneOf;
  expect(shared).toEqual({ $ref: '#/components/schemas/SharedfsFileWrite' });
  const [commitResult, beside] = block.allOf;
  expect(commitResult).toEqual({ $ref: '#/components/schemas/CommitResult' });
  const declaredKeys = [...Object.keys((COMPONENTS.CommitResult as any).properties), ...Object.keys(beside.properties)];
  expect(declaredKeys.sort()).toEqual(Object.keys(answer).sort());
});

dbTest('copy, move, removal and a new folder record on_behalf_of and message too', async () => {
  const a = await app();
  const said = { on_behalf_of: AGENT, message: 'Tidy the config' };
  const q = { on_behalf_of_kind: AGENT.kind, on_behalf_of_id: AGENT.id, on_behalf_of_label: AGENT.label, message: 'Tidy the config' };
  expect((await put(a, '/tidy.txt')).status).toBe(201);
  const calls: Array<[string, () => Promise<Response>]> = [
    ['copy', () => post(a, `/v1/volumes/${volId}/files/copy`, { src: '/tidy.txt', dst: '/tidy-copy.txt', ...said })],
    ['move', () => post(a, `/v1/volumes/${volId}/files/move`, { src: '/tidy-copy.txt', dst: '/tidy-moved.txt', ...said })],
    ['folder', () => post(a, `/v1/volumes/${volId}/files/folder`, { path: '/agents', ...said })],
    ['remove', () => a.request(`/v1/volumes/${volId}/files?${new URLSearchParams({ path: '/tidy-moved.txt', ...q })}`, { method: 'DELETE' })],
  ];
  for (const [what, call] of calls) {
    const r = await call();
    expect([what, r.status]).toEqual([what, what === 'folder' ? 201 : 200]);
    const answer = await json(r);
    // None of these answers carries the pair: it is read from history.
    expect([what, 'on_behalf_of' in answer, 'message' in answer]).toEqual([what, false, false]);
    const { listed, one } = await newest(a);
    expect(listed.id).toBe(answer.commit_id);
    for (const c of [listed, one]) expect([what, c.author, c.on_behalf_of, c.message]).toEqual([what, API_KEY_AUTHOR, AGENT, 'Tidy the config']);
  }
  // Without the fields: null, as before.
  const plain = await a.request(`/v1/volumes/${volId}/files?${new URLSearchParams({ path: '/tidy.txt' })}`, { method: 'DELETE' });
  expect(plain.status).toBe(200);
  expect((await newest(a)).one).toMatchObject({ on_behalf_of: null, message: null });
  // A partial or bad value is a 400 there too, and writes nothing.
  const before = await head();
  const bad = await a.request(`/v1/volumes/${volId}/files?${new URLSearchParams({ path: '/agents', message: 'Remove it', on_behalf_of_kind: 'user' })}`, { method: 'DELETE' });
  expect(bad.status).toBe(400);
  expect((await post(a, `/v1/volumes/${volId}/files/move`, { src: '/agents', dst: '/x', message: '' })).status).toBe(400);
  expect((await post(a, `/v1/volumes/${volId}/files/copy`, { src: '/agents', dst: '/x', on_behalf_of: { ...ALICE, extra: 1 } })).status).toBe(400);
  expect((await post(a, `/v1/volumes/${volId}/files/folder`, { path: '/y', message: 'a\u0007b' })).status).toBe(400);
  expect(await head()).toBe(before);
});

dbTest('a write that lost the race to head: the merge commit carries its pair when every side commit carries the same one', async () => {
  const a = await app();
  const { submitCommit, completeMerge, dispatchMerge } = await import('./commits');
  const side = async (base: string, onBehalfOf: typeof ALICE | null, message: string | null) => {
    const id = newCommitId();
    const r = await submitCommit({ volumeId: volId, commitId: id, baseCommitId: base, hostId, imageSha: hex(`img-${id}`), indexSha: hex(`idx-${id}`),
      sizeBytes: 10 * GIB, logicalBytes: 0, fileCount: 0, authorKind: 'api_key', authorId: KEY_ID, headKind: 'api', onBehalfOf, message });
    expect(r.outcome).toBe('queued');
    return id;
  };
  /** Moves head with a plain write, queues side commits based before it, and lands them as one merge. */
  const race = async (pairs: Array<[typeof ALICE | null, string | null]>) => {
    const base = await head();
    expect((await put(a, '/race.txt')).status).toBe(201);
    const ids: string[] = [];
    for (const [o, m] of pairs) ids.push(await side(base, o, m));
    await pg`UPDATE volume_merge_jobs SET state = 'pending', command_id = NULL WHERE volume_id = ${volId} AND state = 'running'`;
    await dispatchMerge(volId);
    const running = await pg`SELECT id, command_id FROM volume_merge_jobs WHERE volume_id = ${volId} AND state = 'running' ORDER BY seq`;
    expect(running.length).toBe(ids.length);
    const mergeId = newCommitId();
    await completeMerge(hostId, { commandId: running[0]!.command_id, headCommitId: await head(), commitId: mergeId,
      imageSha: hex(`img-${mergeId}`), indexSha: hex(`idx-${mergeId}`), sizeBytes: 10 * GIB, logicalBytes: 0, fileCount: 0,
      jobs: running.map((j: any) => ({ jobId: j.id })) });
    const { listed, one } = await newest(a);
    expect(listed.id).toBe(mergeId);
    expect(one.merged_from).toEqual(ids);
    return { listed, one, ids };
  };
  // One side commit: head shows who and why.
  const solo = await race([[ALICE, 'Queued behind another write']]);
  for (const c of [solo.listed, solo.one]) expect([c.kind, c.author.kind, c.on_behalf_of, c.message]).toEqual(['merge', 'system', ALICE, 'Queued behind another write']);
  // Several with the same pair: the same.
  const same = await race([[AGENT, 'Agent sync'], [AGENT, 'Agent sync']]);
  expect([same.one.on_behalf_of, same.one.message]).toEqual([AGENT, 'Agent sync']);
  // Different pairs (or one with none): the merge commit carries none, and each side commit keeps its own.
  const mixed = await race([[ALICE, 'One'], [AGENT, 'Two'], [null, null]]);
  expect([mixed.one.on_behalf_of, mixed.one.message]).toEqual([null, null]);
  const page = await json(await a.request(`/v1/volumes/${volId}/commits?limit=10&include_side=true`));
  const byId = new Map(page.commits.map((c: any) => [c.id, c]));
  expect(mixed.ids.map((id) => [(byId.get(id) as any)?.on_behalf_of, (byId.get(id) as any)?.message]))
    .toEqual([[ALICE, 'One'], [AGENT, 'Two'], [null, null]]);
});

dbTest('a body past 64 KiB on restore, an upload commit, copy, move or a new folder is a 413 before it is parsed', async () => {
  const a = await app();
  const big = { message: 'm'.repeat(100 * 1024) };
  const before = await head();
  for (const [path, body] of [
    [`/v1/volumes/${volId}/restore`, { to: initId, ...big }],
    [`/v1/volumes/${volId}/files/upload/vu_never_planned/commit`, big],
    [`/v1/volumes/${volId}/files/copy`, { src: '/a', dst: '/b', ...big }],
    [`/v1/volumes/${volId}/files/move`, { src: '/a', dst: '/b', ...big }],
    [`/v1/volumes/${volId}/files/folder`, { path: '/f', ...big }],
  ] as Array<[string, unknown]>) {
    const r = await post(a, path, body);
    expect([path, r.status]).toEqual([path, 413]);
    expect(await json(r)).toMatchObject({ code: 'payload_too_large', max_bytes: 64 * 1024 });
  }
  expect(await head()).toBe(before);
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
    [{ on_behalf_of: { ...ALICE, label: '   ' } }, /on_behalf_of\.label must not be blank/],
    [{ on_behalf_of: { ...ALICE, kind: ' ' } }, /on_behalf_of\.kind must not be blank/],
    [{ on_behalf_of: { ...ALICE, label: 'Admin\u202Eresu' } }, /on_behalf_of\.label must not contain bidirectional controls or line separators/],
    [{ on_behalf_of: { ...ALICE, id: 'u\u2066x' } }, /on_behalf_of\.id must not contain bidirectional controls/],
    [{ on_behalf_of: { ...ALICE, label: 'a\u2028b' } }, /on_behalf_of\.label must not contain bidirectional controls or line separators/],
    [{ on_behalf_of: { ...ALICE, label: 'a\u2029b' } }, /line separators/],
    // Nothing a reader can see: zero-width, word-joiner, filler and blank-pattern characters only.
    [{ on_behalf_of: { ...ALICE, label: '\u200B\u2060' } }, /on_behalf_of\.label must not be blank/],
    [{ on_behalf_of: { ...ALICE, id: '\u3164' } }, /on_behalf_of\.id must not be blank/],
    [{ on_behalf_of: { ...ALICE, kind: '\u2800\u00AD' } }, /on_behalf_of\.kind must not be blank/],
    [{ message: '   ' }, /message must not be blank/],
    [{ message: '\n\t\n' }, /message must not be blank/],
    [{ message: '\u200B' }, /message must not be blank/],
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
    [{ message: 'line one\r\nline two' }, /message must not contain control characters/],
    [{ on_behalf_of_kind: ' ', on_behalf_of_id: ' ', on_behalf_of_label: '   ' }, /on_behalf_of_kind must not be blank/],
    [{ on_behalf_of_kind: 'user', on_behalf_of_id: 'u', on_behalf_of_label: '\u200B' }, /on_behalf_of_label must not be blank/],
    [{ message: ' \n ' }, /message must not be blank/],
    [{ on_behalf_of_kind: 'user', on_behalf_of_id: 'u', on_behalf_of_label: 'Admin\u202Eresu' }, /on_behalf_of_label must not contain bidirectional controls/],
    [{ on_behalf_of_kind: 'user', on_behalf_of_id: 'u', on_behalf_of_label: 'a\u2028b' }, /on_behalf_of_label must not contain bidirectional controls or line separators/],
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

dbTest('a value with a visible character is stored as sent, with the direction marks and joiners real names and emoji use', async () => {
  const a = await app();
  // U+200E, U+200F and U+061C beside letters, an emoji joined with U+200D, a Persian word with U+200C.
  const who = { kind: 'user\u200E', id: 'usr\u200F1\u061C', label: '\u{1F469}\u200D\u{1F4BB} \u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645' };
  const message = '  \u200Bindented, with a zero-width space\n';
  const r = await post(a, `/v1/volumes/${volId}/restore`, { to: initId, on_behalf_of: who, message });
  expect(r.status).toBe(200);
  const restored = await json(r);
  expect(restored).toMatchObject({ on_behalf_of: who, message });
  const [row] = await pg`SELECT on_behalf_of, message FROM volume_commits WHERE id = ${restored.id}`;
  expect(row).toEqual({ on_behalf_of: who, message });
});

dbTest('a shared volume refuses on_behalf_of and message with 422 sharedfs_unsupported instead of dropping them', async () => {
  const a = await app();
  const w = await a.request(`/v1/volumes/${sharedId}/files/content?${new URLSearchParams({ path: '/a.txt', message: 'why' })}`, { method: 'PUT', body: 'x' });
  expect(w.status).toBe(422);
  expect(await json(w)).toMatchObject({ code: 'sharedfs_unsupported', error: expect.stringMatching(/does not record on_behalf_of or message/) });
  const r = await post(a, `/v1/volumes/${sharedId}/restore`, { to: 'head', on_behalf_of: ALICE });
  expect(r.status).toBe(422);
  expect((await json(r)).code).toBe('sharedfs_unsupported');
  // Move, removal and a new folder refuse them the same way (copy refuses every shared volume).
  for (const r of [
    await post(a, `/v1/volumes/${sharedId}/files/move`, { src: '/a', dst: '/b', message: 'why' }),
    await post(a, `/v1/volumes/${sharedId}/files/folder`, { path: '/f', on_behalf_of: ALICE }),
    await a.request(`/v1/volumes/${sharedId}/files?${new URLSearchParams({ path: '/a.txt', message: 'why' })}`, { method: 'DELETE' }),
  ]) {
    expect(r.status).toBe(422);
    expect((await json(r)).code).toBe('sharedfs_unsupported');
  }
  // A malformed value is still the 400, on either type.
  expect((await post(a, `/v1/volumes/${sharedId}/restore`, { to: 'head', message: '' })).status).toBe(400);
});

dbTest('a volume moved from block to shared keeps the pair on its earlier block commits: history lists them after its shared commits', async () => {
  const a = await app();
  const { __setSfsHistoryForTests } = await import('./sharedfsHistory');
  // A drive moved onto a shared volume is the same row, now shared, with its
  // block head and block commits kept (vol/driveToShared.ts).
  movedId = newVolumeId();
  const blockId = newCommitId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, fs_type)
           VALUES (${movedId}, ${orgId}, ${movedId.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 10, ${10 * GIB}, 'sharedfs')`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, author_id, image_sha, index_sha, size_bytes, s3_written, on_behalf_of, message)
           VALUES (${blockId}, ${movedId}, ${orgId}, 1, true, 'api', 'api_key', ${KEY_ID}, ${hex('moved-img')}, ${hex('moved-idx')}, ${10 * GIB}, true,
                   ${pg.json(ALICE)}, 'Written before the move')`;
  await pg`UPDATE volumes SET head_commit_id = ${blockId} WHERE id = ${movedId}`;
  // One shared commit, made after the move.
  const stamp = '2'.repeat(20);
  __setSfsHistoryForTests({ snapshots: async () => ({ head: stamp, snapshots: [{ name: 'api-1', stamp, kind: 'api', ns: 1, files: 1, bytes: 1 }] }) } as any);
  try {
    const page = await json(await a.request(`/v1/volumes/${movedId}/commits?limit=10`));
    expect(page.commits.map((c: any) => [c.id, c.on_behalf_of, c.message])).toEqual([[stamp, null, null], [blockId, ALICE, 'Written before the move']]);
    const one = await json(await a.request(`/v1/volumes/${movedId}/commits/${blockId}`));
    expect(one).toMatchObject({ id: blockId, kind: 'api', author: API_KEY_AUTHOR, on_behalf_of: ALICE, message: 'Written before the move' });
  } finally {
    __setSfsHistoryForTests(null);
  }
});
