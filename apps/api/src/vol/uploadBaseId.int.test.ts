// base_id on the upload plan and the upload commit, driven through the real
// /v1/volumes routes against a real schema and a stand-in gateway that
// answers over TLS like a host does. The stand-in keeps each commit's files,
// so a read at a commit shows its tree.
//
//   - two plans from one head both name it: the first commit lands, the
//     second answers 409 head_moved, is released, and no merge is made;
//   - the head moves while the gateway builds a commit that names base_id:
//     409 head_moved, released, the head is the other write's;
//   - a plan whose base_id is not the head answers 409 head_moved and plans
//     nothing; an unknown or malformed one answers 404 commit_not_found;
//   - the plan answer echoes base_id, and only when the request named one;
//   - a commit whose base_id is not the plan's answers 400 base_mismatch and
//     keeps the upload;
//   - a commit call repeated after head_moved answers head_moved; one
//     repeated after success answers what the first answered;
//   - removes and base_id together are one commit;
//   - without base_id, a stale plan's commit is merged, as before;
//   - a pending merge refuses a plan with base_id (merge_pending), and a
//     commit refused on head_moved, for a pending merge or a call that waited
//     on another call's build, answers head_moved on every later call;
//   - a commit call of the same upload while the first one builds answers
//     the first one's commit, also when it reads the head after that landed;
//   - an upload planned with base_id needs the head at its base even when
//     its commit call names none;
//   - a gateway that fails to drop the plan still leaves it released.
import { afterAll, beforeAll, expect, spyOn } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { objectStorageForFile } from '../test/objectStorage';
// Volumes follow object storage; a placeholder bucket turns them on.
objectStorageForFile();

// The gateway port, its CA and the grant signer are read at import time.
const dir = mkdtempSync(join(tmpdir(), 'pt-vol-baseid-'));
const gen = Bun.spawnSync(['openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
  '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'), '-days', '1', '-subj', '/CN=127.0.0.1',
  '-addext', 'subjectAltName=IP:127.0.0.1']);
if (gen.exitCode !== 0) throw new Error(`openssl: ${gen.stderr.toString()}`);
const probe = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
const port = probe.port;
probe.stop(true);
process.env.PT_VSOCK_PROXY_PORT = String(port);
process.env.PT_VSOCK_PROXY_CA = join(dir, 'cert.pem');
process.env.PT_CACHE_GRANT_ACTIVE_KID = 'vol-baseid-int';
process.env.PT_CACHE_GRANT_PRIVATE_KEY = Buffer.alloc(32, 47).toString('base64url');

const { dbTest, intPg, DB_READY } = await import('../test/integration');
const { cleanupOrg, makeHost, makeOrg } = await import('../test/factories');
const { newCommitId, newVolumeId } = await import('./paths');
const { loadConfig } = await import('../config');

const GIB = 1024 ** 3;
const hex = (s: string | Uint8Array) => createHash('sha256').update(s).digest('hex');
const KEY_ID = 'key_baseid_test';

// ── the stand-in gateway ────────────────────────────────────────────────────
type Ref = { commitId: string; imageSha: string; indexSha: string; sizeBytes: number };
const trees = new Map<string, Map<string, string>>();
const blocks = new Map<string, string>();
type Plan = { base: Ref; commitId: string; files: Array<{ path: string; blocks: string[] }>; removes: string[] };
const plans = new Map<string, Plan>();
const cancelled: string[] = [];
const commitCalls: string[] = [];
let planned = 0;
// `holdBuild`: the next commit build waits for this gate (the volume's lock
// held while the gateway builds).
let holdBuild: null | { gate: Promise<void>; started: () => void } = null;
// Builds under way, by upload id: a second commit call of the same upload
// waits for the build, then is refused as committed (the volume's lock).
const building = new Map<string, Promise<void>>();
// Upload ids whose DELETE fails with a 500.
const deleteFails = new Set<string>();
const built = (commitId: string) => ({
  commit: { commitId, imageSha: hex(`img-${commitId}`), indexSha: hex(`idx-${commitId}`), sizeBytes: 10 * GIB },
  logicalBytes: 100, fileCount: 1, stats: {},
});
const exists = (t: Map<string, string>, p: string) => [...t.keys()].some((k) => k === p || k.startsWith(`${p}/`));
const gateway = Bun.serve({
  hostname: '127.0.0.1', port,
  tls: { cert: readFileSync(join(dir, 'cert.pem')), key: readFileSync(join(dir, 'key.pem')) },
  async fetch(req) {
    const u = new URL(req.url);
    const q = u.searchParams;
    if (u.pathname === '/v1/vol-gw/write' && req.method === 'PUT') {
      const body = await req.text();
      const t = new Map(trees.get(q.get('base')!) ?? []);
      t.set(q.get('path')!, body);
      trees.set(q.get('commitId')!, t);
      return Response.json(built(q.get('commitId')!));
    }
    if (u.pathname === '/v1/vol-gw/read' && req.method === 'GET') {
      const v = trees.get(q.get('commit')!)?.get(q.get('path')!);
      if (v === undefined) return Response.json({ code: 'path_not_found', error: 'path not found', path: q.get('path') }, { status: 404 });
      return new Response(v, { headers: { 'content-length': String(Buffer.byteLength(v)) } });
    }
    if (u.pathname === '/v1/vol-gw/uploads' && req.method === 'POST') {
      const b = await req.json() as Plan & { removes?: string[] };
      const uploadId = `vu_baseid_${++planned}`;
      plans.set(uploadId, { base: b.base, commitId: b.commitId, files: b.files, removes: b.removes ?? [] });
      const missing = [...new Set(b.files.flatMap((f) => f.blocks))].filter((s) => !blocks.has(s));
      return Response.json({ uploadId, missing, expiresAt: new Date(Date.now() + 600_000).toISOString(), codecs: [], removes: (b.removes ?? []).length });
    }
    const blk = /^\/v1\/vol-gw\/uploads\/([^/]+)\/blocks\/([0-9a-f]{64})$/.exec(u.pathname);
    if (blk && req.method === 'PUT') {
      blocks.set(blk[2]!, await req.text());
      return new Response(null, { status: 204 });
    }
    const del = /^\/v1\/vol-gw\/uploads\/([^/]+)$/.exec(u.pathname);
    if (del && req.method === 'DELETE') {
      const id = decodeURIComponent(del[1]!);
      cancelled.push(id);
      if (deleteFails.has(id)) return Response.json({ code: 'internal', error: 'stand-in gateway: delete failed' }, { status: 500 });
      if (!plans.delete(id)) return Response.json({ code: 'not_found', error: 'upload not found or expired' }, { status: 404 });
      return Response.json({ stagedBytes: 0 });
    }
    const m = /^\/v1\/vol-gw\/uploads\/([^/]+)\/commit$/.exec(u.pathname);
    if (m && req.method === 'POST') {
      const id = decodeURIComponent(m[1]!);
      commitCalls.push(id);
      const running = building.get(id);
      if (running) {
        await running;
        return Response.json({ code: 'not_found', error: 'upload not found or expired: another commit call of it has committed it', committed: true }, { status: 404 });
      }
      const p = plans.get(id);
      if (!p) return Response.json({ code: 'not_found', error: 'upload not found or expired' }, { status: 404 });
      let done!: () => void;
      building.set(id, new Promise<void>((r) => { done = r; }));
      try {
        if (holdBuild) {
          const h = holdBuild;
          holdBuild = null;
          h.started();
          await h.gate;
        }
        const t = new Map(trees.get(p.base.commitId) ?? []);
        for (const r of p.removes) {
          if (!exists(t, r)) {
            plans.delete(id);
            return Response.json({ code: 'path_not_found', error: 'a path the upload removes does not exist at its base', path: r, uploadReleased: true, stagedBytes: 0 }, { status: 409 });
          }
          for (const k of [...t.keys()]) if (k === r || k.startsWith(`${r}/`)) t.delete(k);
        }
        for (const f of p.files) t.set(f.path, f.blocks.map((s) => blocks.get(s) ?? '').join(''));
        plans.delete(id);
        trees.set(p.commitId, t);
        return Response.json({ ...built(p.commitId), base: p.base, files: p.files.length });
      } finally {
        done();
        building.delete(id);
      }
    }
    return Response.json({ code: 'unavailable', error: 'stand-in gateway' }, { status: 503 });
  },
});

const pg = intPg();
const FP = 'e'.repeat(64);
let orgId = '';
let hostId = '';
let volId = '';

beforeAll(async () => {
  if (!DB_READY) return;
  await loadConfig();
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready', unarchiveRefsV: 1 });
  await pg`UPDATE hosts SET vol_v = 1, vol_config_fingerprint = ${FP}, internal_ip = '127.0.0.1', proxy_reachable = true,
             metadata = COALESCE(metadata, '{}'::jsonb) || '{"volChunkV": 1}'::jsonb WHERE id = ${hostId}`;
  volId = newVolumeId();
  const initId = newCommitId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq, logical_bytes, file_count)
           VALUES (${volId}, ${orgId}, ${volId.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 10, ${10 * GIB}, ${FP}, ${hostId}, 2, 1, 0, 0)`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${initId}, ${volId}, ${orgId}, 1, true, 'init', 'system', ${hex('init-img')}, ${hex('init-idx')}, ${10 * GIB}, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${initId} WHERE id = ${volId}`;
  trees.set(initId, new Map());
}, 60_000);

afterAll(async () => {
  gateway.stop(true);
  rmSync(dir, { recursive: true, force: true });
  if (!DB_READY) return pg.end();
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  await pg`DELETE FROM volume_merge_jobs WHERE volume_id = ${volId}`;
  await pg`DELETE FROM volume_commit_intents WHERE volume_id = ${volId}`;
  await pg`DELETE FROM volume_commits WHERE volume_id = ${volId}`;
  await pg`DELETE FROM volumes WHERE id = ${volId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
}, 60_000);

async function app() {
  const { Hono } = await import('hono');
  const { volumesRoute } = await import('../api/volumes');
  const { apiOnError } = await import('../apiOnError');
  const a = new Hono();
  a.onError(apiOnError);
  a.use('*', async (c: any, next: any) => { c.set('auth', { orgId, apiKeyId: KEY_ID, userId: 'usr_baseid', role: 'org', scopes: ['*'] }); await next(); });
  a.route('/v1/volumes', volumesRoute);
  return a;
}

const json = (r: Response) => r.json() as Promise<any>;
const post = (a: any, path: string, body: unknown) => a.request(path, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const put = (a: any, path: string, body: string) => a.request(`/v1/volumes/${volId}/files/content?${new URLSearchParams({ path })}`, { method: 'PUT', body });
const read = async (a: any, path: string, at: string) => {
  const r = await a.request(`/v1/volumes/${volId}/files/content?${new URLSearchParams({ path, at })}`);
  return r.status === 200 ? await r.text() : `${r.status} ${(await json(r)).code}`;
};
const head = async () => (await pg`SELECT head_commit_id FROM volumes WHERE id = ${volId}`)[0]!.head_commit_id as string;
const commitCount = async () => (await pg`SELECT count(*)::int AS n FROM volume_commits WHERE volume_id = ${volId}`)[0]!.n as number;
const mergeJobs = async () => (await pg`SELECT count(*)::int AS n FROM volume_merge_jobs WHERE volume_id = ${volId}`)[0]!.n as number;
const activeIntents = async () => (await pg`SELECT count(*)::int AS n FROM volume_commit_intents WHERE volume_id = ${volId} AND state = 'active'`)[0]!.n as number;
const intentState = async (uploadId: string) => (await pg`SELECT state FROM volume_commit_intents WHERE upload_id = ${uploadId}`)[0]?.state as string | undefined;
const listed = async (a: any) => (await json(await a.request(`/v1/volumes/${volId}/commits?limit=100`))).commits as Array<{ id: string; kind: string }>;
const openUploads = async (a: any) => (await json(await a.request(`/v1/volumes/${volId}/files/upload`))).uploads.map((u: any) => u.upload_id) as string[];
const fileOf = (path: string, text: string) => ({ path, size: Buffer.byteLength(text), blocks: [hex(text)], text });
/** Plan through the route, send the missing blocks, and return the plan's answer. */
async function plan(a: any, body: { files?: Array<ReturnType<typeof fileOf>>; removes?: string[]; base_id?: unknown }) {
  const files = (body.files ?? []).map(({ text: _t, ...f }) => f);
  const r = await post(a, `/v1/volumes/${volId}/files/upload`, { overwrite: true, ...body, files });
  const answer = await json(r);
  if (r.status === 200) {
    for (const sha of answer.missing) {
      const f = body.files!.find((x) => x.blocks[0] === sha)!;
      const b = await a.request(`/v1/volumes/${volId}/files/upload/${answer.upload_id}/blocks/${sha}`, { method: 'PUT', body: f.text });
      expect(b.status).toBe(204);
    }
  }
  return { status: r.status as number, answer };
}
const commit = (a: any, uploadId: string, body: Record<string, unknown> = {}) =>
  post(a, `/v1/volumes/${volId}/files/upload/${uploadId}/commit`, body);
/** Hold the next gateway build: `started` resolves when it begins, `open()` lets it finish. */
function holdNextBuild() {
  let open!: () => void;
  let started!: () => void;
  const begun = new Promise<void>((r) => { started = r; });
  holdBuild = { gate: new Promise<void>((r) => { open = r; }), started };
  return { begun, open };
}
/** A pending merge job on the volume, as a queued side commit leaves; removed by the returned function. */
async function pendingMerge() {
  const id = `vmj_baseid_${Math.random().toString(36).slice(2)}`;
  await pg`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id, state) VALUES (${id}, ${volId}, ${newCommitId()}, 'pending')`;
  return async () => { await pg`DELETE FROM volume_merge_jobs WHERE id = ${id}`; };
}

dbTest('two plans from one head both name it: A lands, B answers 409 head_moved and is released, and no merge is made', async () => {
  const a = await app();
  const base = await head();
  const before = await listed(a);
  const jobs = await mergeJobs();
  const pa = await plan(a, { files: [fileOf('/race-a.txt', 'a\n')], base_id: base });
  const pb = await plan(a, { files: [fileOf('/race-b.txt', 'b\n')], base_id: base });
  expect([pa.status, pb.status]).toEqual([200, 200]);

  const ra = await commit(a, pa.answer.upload_id, { base_id: base });
  expect(ra.status).toBe(200);
  const done = await json(ra);
  expect(done).toMatchObject({ outcome: 'fast', head_commit_id: done.commit_id });

  const callsBefore = commitCalls.length;
  const rb = await commit(a, pb.answer.upload_id, { base_id: base });
  expect(rb.status).toBe(409);
  expect(await json(rb)).toMatchObject({ code: 'head_moved', head_commit_id: done.commit_id, upload_released: true });
  // Released at once: the gateway never built it, its plan is cancelled
  // there, its intent ended, and the volume no longer lists it.
  expect(commitCalls.length).toBe(callsBefore);
  expect(cancelled).toContain(pb.answer.upload_id);
  expect(await intentState(pb.answer.upload_id)).toBe('released');
  expect(await openUploads(a)).not.toContain(pb.answer.upload_id);

  // The head is A's commit; GET /commits shows A alone on top, no merge.
  expect(await head()).toBe(done.commit_id);
  const after = await listed(a);
  expect(after.map((c) => c.id)).toEqual([done.commit_id, ...before.map((c) => c.id)]);
  expect(after.some((c) => c.kind === 'merge')).toBe(false);
  expect(await mergeJobs()).toBe(jobs);
  expect(await read(a, '/race-b.txt', done.commit_id)).toBe('404 path_not_found');
});

dbTest('the head moves while the gateway builds a commit that names base_id: 409 head_moved, released, the other write stays the head', async () => {
  const a = await app();
  const base = await head();
  const p = await plan(a, { files: [fileOf('/slow.txt', 'slow\n')], base_id: base });
  expect(p.status).toBe(200);
  let open!: () => void;
  let started!: () => void;
  const building = new Promise<void>((r) => { started = r; });
  holdBuild = { gate: new Promise<void>((r) => { open = r; }), started };
  const count = await commitCount();
  const jobs = await mergeJobs();
  const call = commit(a, p.answer.upload_id, { base_id: base });
  await building;
  // Another write lands while the gateway builds on `base`.
  expect((await put(a, '/mover.txt', 'mover\n')).status).toBe(201);
  const moved = await head();
  open();
  const r = await call;
  expect(r.status).toBe(409);
  expect(await json(r)).toMatchObject({ code: 'head_moved', head_commit_id: moved });
  expect(await head()).toBe(moved);
  expect(await commitCount()).toBe(count + 1); // the other write's only
  expect(await mergeJobs()).toBe(jobs);
  expect(await intentState(p.answer.upload_id)).toBe('released');
  expect(await read(a, '/slow.txt', moved)).toBe('404 path_not_found');
});

dbTest('a plan whose base_id is not the head answers 409 head_moved and plans nothing; an unknown or malformed one answers 404 commit_not_found', async () => {
  const a = await app();
  const stale = await head();
  expect((await put(a, '/stale-mover.txt', 'm\n')).status).toBe(201);
  const now = await head();
  const plansBefore = planned;
  const active = await activeIntents();
  const r = await plan(a, { files: [fileOf('/stale.txt', 'stale\n')], base_id: stale });
  expect(r.status).toBe(409);
  expect(r.answer).toMatchObject({ code: 'head_moved', head_commit_id: now });
  // Nothing staged: no gateway plan, no intent, no upload slot.
  expect(planned).toBe(plansBefore);
  expect(await activeIntents()).toBe(active);

  for (const unknown of [newCommitId(), 'vc_not-a-commit-id', 'head', 'v1']) {
    const u = await plan(a, { files: [fileOf('/u.txt', 'u\n')], base_id: unknown });
    expect([unknown, u.status, u.answer.code, u.answer.ref]).toEqual([unknown, 404, 'commit_not_found', unknown]);
  }
  for (const wrong of [7, '', true, {}]) {
    const w = await plan(a, { files: [fileOf('/w.txt', 'w\n')], base_id: wrong });
    expect([wrong, w.status, w.answer.code]).toEqual([wrong, 400, 'bad_request']);
  }
  expect(planned).toBe(plansBefore);
  expect(await activeIntents()).toBe(active);
});

dbTest('the plan answer echoes base_id when the request named one, and has no base_id otherwise', async () => {
  const a = await app();
  const base = await head();
  const named = await plan(a, { files: [fileOf('/echo.txt', 'echo\n')], base_id: base });
  expect(named.status).toBe(200);
  expect(named.answer.base_id).toBe(base);
  const plain = await plan(a, { files: [fileOf('/plain.txt', 'plain\n')] });
  expect(plain.status).toBe(200);
  expect('base_id' in plain.answer).toBe(false);
  // A plan that named none commits with base_id equal to the head it was
  // planned on.
  expect((await json(await commit(a, plain.answer.upload_id, { base_id: base }))).outcome).toBe('fast');
  expect((await a.request(`/v1/volumes/${volId}/files/upload/${named.answer.upload_id}`, { method: 'DELETE' })).status).toBe(200);
});

dbTest('a commit whose base_id is not the plan\'s answers 400 base_mismatch, changes nothing, and keeps the upload', async () => {
  const a = await app();
  const older = await head();
  expect((await put(a, '/mm-mover.txt', 'm\n')).status).toBe(201);
  const base = await head();
  const p = await plan(a, { files: [fileOf('/mm.txt', 'mm\n')], base_id: base });
  const count = await commitCount();
  const callsBefore = commitCalls.length;
  for (const other of [older, newCommitId()]) {
    const r = await commit(a, p.answer.upload_id, { base_id: other });
    expect(r.status).toBe(400);
    expect(await json(r)).toMatchObject({ code: 'base_mismatch', base_id: other, plan_base_id: base });
  }
  const wrong = await commit(a, p.answer.upload_id, { base_id: 7 });
  expect([wrong.status, (await json(wrong)).code]).toEqual([400, 'bad_request']);
  expect(commitCalls.length).toBe(callsBefore);
  expect(await commitCount()).toBe(count);
  expect(await intentState(p.answer.upload_id)).toBe('active');
  // The upload is kept: the commit with the plan's base_id lands.
  const ok = await commit(a, p.answer.upload_id, { base_id: base });
  expect(ok.status).toBe(200);
  expect((await json(ok)).outcome).toBe('fast');
});

dbTest('a commit call repeated after head_moved answers head_moved; one repeated after success answers what the first answered', async () => {
  const a = await app();
  const base = await head();
  const pa = await plan(a, { files: [fileOf('/again-a.txt', 'a\n')], base_id: base });
  const pb = await plan(a, { files: [fileOf('/again-b.txt', 'b\n')], base_id: base });
  const first = await json(await commit(a, pa.answer.upload_id, { base_id: base }));
  expect(first.outcome).toBe('fast');
  const moved = await commit(a, pb.answer.upload_id, { base_id: base });
  expect([moved.status, (await json(moved)).code]).toEqual([409, 'head_moved']);
  for (let i = 0; i < 2; i++) {
    const again = await commit(a, pb.answer.upload_id, { base_id: base });
    expect(again.status).toBe(409);
    expect(await json(again)).toMatchObject({ code: 'head_moved', head_commit_id: first.commit_id, upload_released: true });
  }
  const repeated = await commit(a, pa.answer.upload_id, { base_id: base });
  expect(repeated.status).toBe(200);
  expect(await json(repeated)).toMatchObject({ commit_id: first.commit_id, outcome: 'fast' });
  expect(await head()).toBe(first.commit_id);
});

dbTest('removes and base_id together are one commit', async () => {
  const a = await app();
  expect((await put(a, '/old-name.txt', 'renamed\n')).status).toBe(201);
  expect((await put(a, '/edit.txt', 'v1\n')).status).toBe(201);
  const base = await head();
  const count = await commitCount();
  const p = await plan(a, { removes: ['/old-name.txt'], files: [fileOf('/new-name.txt', 'renamed\n'), fileOf('/edit.txt', 'v2\n')], base_id: base });
  expect(p.answer).toMatchObject({ removes: 1, base_id: base });
  const r = await commit(a, p.answer.upload_id, { base_id: base });
  expect(r.status).toBe(200);
  const done = await json(r);
  expect(done).toMatchObject({ outcome: 'fast', files: 2 });
  expect(await commitCount()).toBe(count + 1);
  const [row] = await pg`SELECT base_id FROM volume_commits WHERE id = ${done.commit_id}`;
  expect(row!.base_id).toBe(base);
  expect(await read(a, '/old-name.txt', done.commit_id)).toBe('404 path_not_found');
  expect(await read(a, '/new-name.txt', done.commit_id)).toBe('renamed\n');
  expect(await read(a, '/edit.txt', done.commit_id)).toBe('v2\n');
});

dbTest('without base_id a stale plan\'s commit is merged, as before', async () => {
  const a = await app();
  const { completeMerge, dispatchMerge } = await import('./commits');
  const p = await plan(a, { files: [fileOf('/legacy.txt', 'legacy\n')] });
  expect('base_id' in p.answer).toBe(false);
  expect((await put(a, '/legacy-mover.txt', 'mover\n')).status).toBe(201);
  const call = commit(a, p.answer.upload_id);
  let job: any;
  for (let i = 0; i < 100 && !job; i++) {
    [job] = await pg`SELECT j.id FROM volume_merge_jobs j JOIN volume_commit_intents i ON i.commit_id = j.side_commit_id
                      WHERE i.upload_id = ${p.answer.upload_id}`;
    if (!job) await Bun.sleep(50);
  }
  expect(job).toBeTruthy();
  await pg`UPDATE volume_merge_jobs SET state = 'pending', command_id = NULL WHERE volume_id = ${volId} AND state = 'running'`;
  await dispatchMerge(volId);
  const [running] = await pg`SELECT id, command_id FROM volume_merge_jobs WHERE id = ${job.id}`;
  const mergeId = newCommitId();
  await completeMerge(hostId, { commandId: running!.command_id, headCommitId: await head(), commitId: mergeId,
    imageSha: hex(`img-${mergeId}`), indexSha: hex(`idx-${mergeId}`), sizeBytes: 10 * GIB, logicalBytes: 0, fileCount: 0,
    jobs: [{ jobId: running!.id }] });
  const r = await call;
  expect(r.status).toBe(200);
  expect(await json(r)).toMatchObject({ outcome: 'merged', head_commit_id: mergeId });
}, 30_000);

dbTest('a pending merge: a plan with base_id answers 409 head_moved merge_pending and plans nothing; a commit answers the same, and so does every later call', async () => {
  const a = await app();
  const base = await head();
  const p = await plan(a, { files: [fileOf('/mp.txt', 'mp\n')], base_id: base });
  expect(p.status).toBe(200);
  const drop = await pendingMerge();
  try {
    const plansBefore = planned;
    const refused = await plan(a, { files: [fileOf('/mp2.txt', 'mp2\n')], base_id: base });
    expect(refused.status).toBe(409);
    expect(refused.answer).toMatchObject({ code: 'head_moved', head_commit_id: base, merge_pending: true });
    expect(planned).toBe(plansBefore);

    const callsBefore = commitCalls.length;
    const r = await commit(a, p.answer.upload_id, { base_id: base });
    expect(r.status).toBe(409);
    expect(await json(r)).toMatchObject({ code: 'head_moved', merge_pending: true, upload_released: true });
    expect(commitCalls.length).toBe(callsBefore);
  } finally {
    await drop();
  }
  // The merge is gone and the head is still the base: the upload was
  // released on head_moved, and every later call says so.
  expect(await head()).toBe(base);
  for (const body of [{ base_id: base }, {}]) {
    const again = await commit(a, p.answer.upload_id, body);
    expect(again.status).toBe(409);
    expect(await json(again)).toMatchObject({ code: 'head_moved', upload_released: true });
  }
});

dbTest('a call that waits on another call\'s build of the same upload, refused head_moved, answers head_moved, and so does a later call', async () => {
  const a = await app();
  const base = await head();
  const p = await plan(a, { files: [fileOf('/wait.txt', 'wait\n')], base_id: base });
  const hold = holdNextBuild();
  const first = commit(a, p.answer.upload_id, { base_id: base });
  await hold.begun;
  const second = commit(a, p.answer.upload_id, { base_id: base });
  // The second call reaches the gateway, which holds it behind the build.
  for (let i = 0; i < 100 && commitCalls.filter((c) => c === p.answer.upload_id).length < 2; i++) await Bun.sleep(20);
  expect((await put(a, '/wait-mover.txt', 'm\n')).status).toBe(201);
  const moved = await head();
  hold.open();
  const [r1, r2] = await Promise.all([first, second]);
  expect([r1.status, (await json(r1)).code]).toEqual([409, 'head_moved']);
  expect(r2.status).toBe(409);
  expect(await json(r2)).toMatchObject({ code: 'head_moved', upload_released: true });
  const again = await commit(a, p.answer.upload_id, { base_id: base });
  expect([again.status, (await json(again)).code]).toEqual([409, 'head_moved']);
  expect(await head()).toBe(moved);
});

dbTest('a commit call of the same upload while the first one builds answers the first one\'s commit, also when it reads the head after that landed', async () => {
  const a = await app();
  const commits = await import('./commits');
  const base = await head();
  const p = await plan(a, { files: [fileOf('/twice.txt', 'twice\n')], base_id: base });
  const hold = holdNextBuild();
  let landed!: () => void;
  const firstLanded = new Promise<void>((r) => { landed = r; });
  // The third call to check for a pending merge (the race call's) waits until
  // the first call has landed: it read the upload as active, and then reads
  // the head the first call moved.
  const real = commits.mergePending;
  let n = 0;
  const spy = spyOn(commits, 'mergePending').mockImplementation(async (...args: Parameters<typeof real>) => {
    if (++n === 3) await firstLanded;
    return real(...args);
  });
  let answers: any[];
  try {
    const first = commit(a, p.answer.upload_id, { base_id: base }).then(async (r: Response) => { const b = [r.status, await json(r)]; landed(); return b; });
    await hold.begun;
    const atGateway = commit(a, p.answer.upload_id, { base_id: base }).then(async (r: Response) => [r.status, await json(r)]);
    for (let i = 0; i < 100 && n < 2; i++) await Bun.sleep(20);
    const race = commit(a, p.answer.upload_id, { base_id: base }).then(async (r: Response) => [r.status, await json(r)]);
    for (let i = 0; i < 100 && n < 3; i++) await Bun.sleep(20);
    hold.open();
    answers = await Promise.all([first, atGateway, race]);
  } finally {
    spy.mockRestore();
  }
  const [[s1, b1], [s2, b2], [s3, b3]] = answers;
  expect([s1, b1.outcome]).toEqual([200, 'fast']);
  expect([s2, b2.commit_id, b2.outcome]).toEqual([200, b1.commit_id, 'fast']);
  expect([s3, b3.commit_id, b3.outcome]).toEqual([200, b1.commit_id, 'fast']);
  // A third write moves the head; the call answers the first one's outcome.
  expect((await put(a, '/twice-mover.txt', 'm\n')).status).toBe(201);
  const later = await commit(a, p.answer.upload_id, { base_id: base });
  expect(later.status).toBe(200);
  expect(await json(later)).toMatchObject({ commit_id: b1.commit_id, outcome: 'fast' });
});

dbTest('an upload planned with base_id needs the head at its base even when its commit call names none', async () => {
  const a = await app();
  const base = await head();
  const p = await plan(a, { files: [fileOf('/bound.txt', 'bound\n')], base_id: base });
  expect((await put(a, '/bound-mover.txt', 'm\n')).status).toBe(201);
  const moved = await head();
  const jobs = await mergeJobs();
  const r = await commit(a, p.answer.upload_id);
  expect(r.status).toBe(409);
  expect(await json(r)).toMatchObject({ code: 'head_moved', upload_released: true });
  expect(await head()).toBe(moved);
  expect(await mergeJobs()).toBe(jobs);
  expect(await read(a, '/bound.txt', moved)).toBe('404 path_not_found');
}, 15_000);

dbTest('a gateway that fails to drop the plan: the commit still answers 409 head_moved and the upload is released', async () => {
  const a = await app();
  const base = await head();
  const p = await plan(a, { files: [fileOf('/delfail.txt', 'd\n')], base_id: base });
  expect((await put(a, '/delfail-mover.txt', 'm\n')).status).toBe(201);
  deleteFails.add(p.answer.upload_id);
  try {
    const r = await commit(a, p.answer.upload_id, { base_id: base });
    expect(r.status).toBe(409);
    expect(await json(r)).toMatchObject({ code: 'head_moved', upload_released: true });
    expect(cancelled).toContain(p.answer.upload_id);
    expect(await intentState(p.answer.upload_id)).toBe('released');
    expect(await openUploads(a)).not.toContain(p.answer.upload_id);
  } finally {
    deleteFails.delete(p.answer.upload_id);
  }
});
