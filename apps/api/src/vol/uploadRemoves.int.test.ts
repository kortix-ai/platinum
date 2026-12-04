// Removes in an upload, and safe retries of an upload commit. Driven through
// the real /v1/volumes routes (and planUpload/commitUpload for a plan bound
// to a base) against a real schema and a stand-in gateway that answers over
// TLS like a host does. The stand-in keeps each commit's files, so a read at
// a commit shows its tree; the gateway's own Go tests (volgw
// upload_removes_test.go) build the same changes on a real ext4 image.
//
//   - one upload removes a file, writes a new one and edits a third: one
//     commit, and the commit before it keeps the old tree;
//   - the same plan bound to a base the head has left answers head_moved,
//     and nothing changes;
//   - a gateway that predates removes answers a plan without confirming
//     them: the plan is cancelled, 409 removes_unsupported, nothing changes;
//   - a remove of a path missing at the base refuses the commit (409
//     path_not_found) and releases the plan;
//   - a repeated commit call answers what the first answered: fast, merged
//     and noop;
//   - two commit calls at once, where the gateway builds once and refuses
//     the other call as committed: both answer the one commit;
//   - submitCommit refuses an API commit id recorded with another image, and
//     hands back the recorded row on every outcome;
//   - a gateway answer that says committed and released at once never
//     releases the plan: the first call's commit is recorded;
//   - a plan without overwrite subtracts what its removes free before the
//     volume's size check;
//   - its refusal says what the removes free, and "at least" when a bound
//     stopped the gateway's count;
//   - cancelling an upload whose commit changed nothing answers 200;
//   - a call refused as committed waits at most COMMITTED_WAIT_MS for the
//     commit to be recorded (a fake clock).
import { afterAll, beforeAll, expect, setSystemTime, spyOn } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { objectStorageForFile } from '../test/objectStorage';
// Volumes follow object storage; a placeholder bucket turns them on.
objectStorageForFile();

// The gateway port, its CA and the grant signer are read at import time.
const dir = mkdtempSync(join(tmpdir(), 'pt-vol-removes-'));
const gen = Bun.spawnSync(['openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
  '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'), '-days', '1', '-subj', '/CN=127.0.0.1',
  '-addext', 'subjectAltName=IP:127.0.0.1']);
if (gen.exitCode !== 0) throw new Error(`openssl: ${gen.stderr.toString()}`);
const probe = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
const port = probe.port;
probe.stop(true);
process.env.PT_VSOCK_PROXY_PORT = String(port);
process.env.PT_VSOCK_PROXY_CA = join(dir, 'cert.pem');
process.env.PT_CACHE_GRANT_ACTIVE_KID = 'vol-removes-int';
process.env.PT_CACHE_GRANT_PRIVATE_KEY = Buffer.alloc(32, 46).toString('base64url');

const { dbTest, intPg, DB_READY } = await import('../test/integration');
const { cleanupOrg, makeHost, makeOrg } = await import('../test/factories');
const { newCommitId, newVolumeId } = await import('./paths');
const { loadConfig } = await import('../config');

const GIB = 1024 ** 3;
const hex = (s: string | Uint8Array) => createHash('sha256').update(s).digest('hex');
const KEY_ID = 'key_removes_test';

// ── the stand-in gateway ────────────────────────────────────────────────────
// Each commit's files, by commit id: path -> bytes. A write or an upload
// commit copies its base's files and changes them.
type Ref = { commitId: string; imageSha: string; indexSha: string; sizeBytes: number };
const trees = new Map<string, Map<string, string>>();
const blocks = new Map<string, string>();
type Plan = { base: Ref; commitId: string; files: Array<{ path: string; blocks: string[] }>; removes: string[] };
const plans = new Map<string, Plan>();
const cancelled: string[] = [];
const planBodies: any[] = [];
let planned = 0;
// `oldGateway`: plans are answered as a gateway that predates removes
// answers them, with no count of removes. `noopNext`: the next commit builds
// nothing new. `committing`: commit calls of one upload are answered as the
// gateway answers two at once (the first builds; one that reaches it while
// that build runs waits, then is refused as committed).
let oldGateway = false;
let noopNext = false;
// `releasedToo`: a call refused as committed also says the plan was released
// (what a gateway before the fix answered in one interleaving).
// `committedOnly`: every commit call is refused as committed, and nothing
// records a commit.
let releasedToo = false;
let committedOnly = false;
// `freedPartial`: a plan's count of freed bytes stopped at the gateway's
// bound (removedBytesPartial).
let freedPartial = false;
let holdFirst: null | { gate: Promise<void> } = null;
const building = new Map<string, Promise<void>>();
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
      const b = await req.json() as Plan & { removes?: string[]; overwrite?: boolean };
      planBodies.push(b);
      const uploadId = `vu_removes_${++planned}`;
      plans.set(uploadId, { base: b.base, commitId: b.commitId, files: b.files, removes: oldGateway ? [] : b.removes ?? [] });
      const missing = [...new Set(b.files.flatMap((f) => f.blocks))].filter((s) => !blocks.has(s));
      const answer: Record<string, unknown> = { uploadId, missing, expiresAt: new Date(Date.now() + 600_000).toISOString(), codecs: [] };
      if (!oldGateway) answer.removes = (b.removes ?? []).length;
      if (!oldGateway && !b.overwrite) {
        let freed = 0;
        for (const [k, v] of trees.get(b.base.commitId) ?? []) {
          if ((b.removes ?? []).some((r) => k === r || k.startsWith(`${r}/`))) freed += Buffer.byteLength(v);
        }
        answer.removedBytes = freed;
        if (freedPartial) answer.removedBytesPartial = true;
      }
      return Response.json(answer);
    }
    const blk = /^\/v1\/vol-gw\/uploads\/([^/]+)\/blocks\/([0-9a-f]{64})$/.exec(u.pathname);
    if (blk && req.method === 'PUT') {
      blocks.set(blk[2]!, await req.text());
      return new Response(null, { status: 204 });
    }
    const del = /^\/v1\/vol-gw\/uploads\/([^/]+)$/.exec(u.pathname);
    if (del && req.method === 'DELETE') {
      cancelled.push(decodeURIComponent(del[1]!));
      plans.delete(decodeURIComponent(del[1]!));
      return Response.json({ stagedBytes: 0 });
    }
    const m = /^\/v1\/vol-gw\/uploads\/([^/]+)\/commit$/.exec(u.pathname);
    if (m && req.method === 'POST') {
      const id = decodeURIComponent(m[1]!);
      const refusedCommitted = { code: 'not_found', error: 'upload not found or expired: another commit call of it has committed it', committed: true,
        ...(releasedToo ? { uploadReleased: true, stagedBytes: 0 } : {}) };
      if (committedOnly) return Response.json(refusedCommitted, { status: 404 });
      const running = building.get(id);
      if (running) {
        // The volume's lock: wait for the build under way, then find the
        // upload committed.
        await running;
        return Response.json(refusedCommitted, { status: 404 });
      }
      const p = plans.get(id);
      if (!p) return Response.json({ code: 'not_found', error: 'upload not found or expired' }, { status: 404 });
      let done!: () => void;
      building.set(id, new Promise<void>((r) => { done = r; }));
      try {
        if (holdFirst) await holdFirst.gate;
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
        if (noopNext) {
          noopNext = false;
          return Response.json({ commit: { ...p.base, commitId: p.commitId }, logicalBytes: 100, fileCount: 1, stats: {}, base: p.base, files: p.files.length });
        }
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
const FP = 'd'.repeat(64);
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
  a.use('*', async (c: any, next: any) => { c.set('auth', { orgId, apiKeyId: KEY_ID, userId: 'usr_removes', role: 'org', scopes: ['*'] }); await next(); });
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
const fileOf = (path: string, text: string) => ({ path, size: Buffer.byteLength(text), blocks: [hex(text)], text });
/** Plan through the route, send the missing blocks, and return the plan's answer. */
async function plan(a: any, body: { removes?: unknown; files?: Array<ReturnType<typeof fileOf>>; dirs?: string[]; overwrite?: boolean }) {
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
const commit = (a: any, uploadId: string) => post(a, `/v1/volumes/${volId}/files/upload/${uploadId}/commit`, {});
const intentState = async (uploadId: string) => (await pg`SELECT state FROM volume_commit_intents WHERE upload_id = ${uploadId}`)[0]?.state as string | undefined;

dbTest('one upload removes a.txt, writes b.txt and edits c.txt as one commit; the commit before keeps the old tree', async () => {
  const a = await app();
  expect((await put(a, '/a.txt', 'a: old\n')).status).toBe(201);
  expect((await put(a, '/c.txt', 'c: old\n')).status).toBe(201);
  const before = await head();
  const listedBefore = (await json(await a.request(`/v1/volumes/${volId}/commits?limit=50`))).commits.map((c: any) => c.id);

  const p = await plan(a, { removes: ['/a.txt'], files: [fileOf('/b.txt', 'b: new bytes\n'), fileOf('/c.txt', 'c: edited\n')] });
  expect(p.status).toBe(200);
  // The plan's removes reach the gateway as the plan names them.
  expect(planBodies.at(-1)).toMatchObject({ removes: ['/a.txt'], dirs: [] });
  const r = await commit(a, p.answer.upload_id);
  expect(r.status).toBe(200);
  const done = await json(r);
  expect(done).toMatchObject({ outcome: 'fast', files: 2 });

  // GET /commits shows exactly one new commit, on top of the one before.
  const listed = (await json(await a.request(`/v1/volumes/${volId}/commits?limit=50`))).commits.map((c: any) => c.id);
  expect(listed).toEqual([done.commit_id, ...listedBefore]);
  expect(await head()).toBe(done.commit_id);
  // At the commit: a.txt is gone, b.txt and c.txt hold the new bytes.
  expect(await read(a, '/a.txt', done.commit_id)).toBe('404 path_not_found');
  expect(await read(a, '/b.txt', done.commit_id)).toBe('b: new bytes\n');
  expect(await read(a, '/c.txt', done.commit_id)).toBe('c: edited\n');
  // The commit before still holds the old tree.
  expect(await read(a, '/a.txt', before)).toBe('a: old\n');
  expect(await read(a, '/c.txt', before)).toBe('c: old\n');
  expect(await read(a, '/b.txt', before)).toBe('404 path_not_found');
});

dbTest('the same plan bound to a base that is no longer the head answers head_moved, and nothing changes', async () => {
  const a = await app();
  const { commitUpload, normalizePlan, planUpload } = await import('./files');
  const { volumes } = await import('../db/schema');
  const { db } = await import('../db/client');
  const { eq } = await import('drizzle-orm');
  const load = async () => (await db.select().from(volumes).where(eq(volumes.id, volId)))[0]!;
  expect((await put(a, '/x.txt', 'x: old\n')).status).toBe(201);
  const base = await head();
  const bytes = 'y: new\n';
  const body = normalizePlan({ overwrite: true, removes: ['/x.txt'], files: [{ path: '/y.txt', size: bytes.length, blocks: [hex(bytes)] }] });
  blocks.set(hex(bytes), bytes);
  const p = await planUpload(await load(), body, { baseId: base });
  // Another write moves the head after the plan was made on `base`.
  expect((await put(a, '/other.txt', 'other\n')).status).toBe(201);
  const moved = await head();
  const count = await commitCount();
  const author = { kind: 'api_key', id: KEY_ID } as const;
  await expect(commitUpload(await load(), author as any, p.upload_id, { baseId: base })).rejects.toMatchObject({ code: 'head_moved' });
  expect(await head()).toBe(moved);
  expect(await commitCount()).toBe(count);
  expect(await read(a, '/x.txt', moved)).toBe('x: old\n');
  expect(await read(a, '/y.txt', moved)).toBe('404 path_not_found');
  expect(await intentState(p.upload_id)).toBe('released');
  // A plan bound to a base the head has already left is refused at once.
  await expect(planUpload(await load(), body, { baseId: base })).rejects.toMatchObject({ code: 'head_moved' });
});

dbTest('a gateway that predates removes: the plan is cancelled and answers 409 removes_unsupported; nothing changes', async () => {
  const a = await app();
  expect((await put(a, '/keep.txt', 'keep\n')).status).toBe(201);
  const before = await head();
  const count = await commitCount();
  oldGateway = true;
  try {
    const p = await plan(a, { removes: ['/keep.txt'], files: [fileOf('/new.txt', 'new\n')] });
    expect(p.status).toBe(409);
    expect(p.answer).toMatchObject({ code: 'removes_unsupported', removes: 1 });
    // The gateway's plan was cancelled, and its intent released.
    const uploadId = `vu_removes_${planned}`;
    expect(cancelled).toContain(uploadId);
    expect((await pg`SELECT count(*)::int AS n FROM volume_commit_intents WHERE volume_id = ${volId} AND state = 'active'`)[0]!.n).toBe(0);
    expect((await json(await a.request(`/v1/volumes/${volId}/files/upload`))).uploads.map((u: any) => u.upload_id)).not.toContain(uploadId);
    // A plan without removes needs no count, from any gateway.
    const plain = await plan(a, { files: [fileOf('/plain.txt', 'plain\n')] });
    expect(plain.status).toBe(200);
    expect((await a.request(`/v1/volumes/${volId}/files/upload/${plain.answer.upload_id}`, { method: 'DELETE' })).status).toBe(200);
  } finally {
    oldGateway = false;
  }
  expect(await head()).toBe(before);
  expect(await commitCount()).toBe(count);
  expect(await read(a, '/keep.txt', before)).toBe('keep\n');
});

dbTest('a remove of a path missing at the base refuses the commit with 409 path_not_found and releases the plan', async () => {
  const a = await app();
  const before = await head();
  const count = await commitCount();
  const p = await plan(a, { removes: ['/never-was.txt'], files: [fileOf('/n.txt', 'n\n')] });
  expect(p.status).toBe(200);
  const r = await commit(a, p.answer.upload_id);
  expect(r.status).toBe(409);
  expect(await json(r)).toMatchObject({ code: 'path_not_found', path: '/never-was.txt', upload_released: true });
  expect(await head()).toBe(before);
  expect(await commitCount()).toBe(count);
  expect(await intentState(p.answer.upload_id)).toBe('released');
});

dbTest('a plan\'s removes are checked like its file paths; a plan of removes alone is valid', async () => {
  const a = await app();
  const f = fileOf('/w.txt', 'w\n');
  const refused: Array<[string, unknown]> = [
    ['removed and written', { removes: ['/w.txt'], files: [f] }],
    ['removed and made a folder', { removes: ['/d'], dirs: ['/d/'] }],
    ['the root', { removes: ['/'] }],
    ['lost+found', { removes: ['/lost+found'] }],
    ['twice', { removes: ['/a', '/a/'] }],
    ['not a string', { removes: [7] }],
    ['not an array', { removes: '/a' }],
    ['over the bound', { removes: Array.from({ length: 10_001 }, (_, i) => `/r${i}`) }],
  ];
  for (const [what, body] of refused) {
    const r = await post(a, `/v1/volumes/${volId}/files/upload`, { overwrite: true, ...(body as object) });
    expect([what, r.status, (await json(r)).code]).toEqual([what, 400, 'bad_request']);
  }
  expect((await put(a, '/gone.txt', 'gone\n')).status).toBe(201);
  const p = await plan(a, { removes: ['/gone.txt'] });
  expect(p.status).toBe(200);
  expect(planBodies.at(-1)).toMatchObject({ removes: ['/gone.txt'], files: [], dirs: [] });
  const r = await commit(a, p.answer.upload_id);
  expect(r.status).toBe(200);
  const done = await json(r);
  expect(await read(a, '/gone.txt', done.commit_id)).toBe('404 path_not_found');
});

dbTest('a repeated commit call answers what the first answered: fast, merged and noop', async () => {
  const a = await app();
  const { completeMerge, dispatchMerge } = await import('./commits');
  // fast
  const p1 = await plan(a, { files: [fileOf('/r1.txt', 'r1\n')] });
  const first = await json(await commit(a, p1.answer.upload_id));
  expect(first.outcome).toBe('fast');
  const again = await commit(a, p1.answer.upload_id);
  expect(again.status).toBe(200);
  expect(await json(again)).toMatchObject({ commit_id: first.commit_id, outcome: 'fast' });

  // merged: another write moves the head after the plan, so the commit is a
  // side commit; its merge lands while the first call waits.
  const p2 = await plan(a, { files: [fileOf('/r2.txt', 'r2\n')] });
  expect((await put(a, '/r2-mover.txt', 'mover\n')).status).toBe(201);
  const call = commit(a, p2.answer.upload_id);
  let job: any;
  for (let i = 0; i < 100 && !job; i++) {
    [job] = await pg`SELECT j.id FROM volume_merge_jobs j JOIN volume_commit_intents i ON i.commit_id = j.side_commit_id
                      WHERE i.upload_id = ${p2.answer.upload_id}`;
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
  const merged = await json(await call);
  expect(merged).toMatchObject({ outcome: 'merged', head_commit_id: mergeId });
  const mergedAgain = await commit(a, p2.answer.upload_id);
  expect(mergedAgain.status).toBe(200);
  expect(await json(mergedAgain)).toMatchObject({ commit_id: merged.commit_id, outcome: 'merged', head_commit_id: mergeId });

  // noop
  const p3 = await plan(a, { files: [fileOf('/r3.txt', 'r3\n')] });
  noopNext = true;
  const noop = await json(await commit(a, p3.answer.upload_id));
  expect(noop.outcome).toBe('noop');
  const noopAgain = await commit(a, p3.answer.upload_id);
  expect(noopAgain.status).toBe(200);
  expect(await json(noopAgain)).toMatchObject({ commit_id: noop.commit_id, outcome: 'noop' });
}, 30_000);

dbTest('two commit calls of one upload at once: the gateway builds once, and both calls answer the one commit', async () => {
  const a = await app();
  expect((await put(a, '/twice-old.txt', 'old\n')).status).toBe(201);
  const p = await plan(a, { removes: ['/twice-old.txt'], files: [fileOf('/twice.txt', 'twice\n')] });
  let open!: () => void;
  holdFirst = { gate: new Promise<void>((r) => { open = r; }) };
  const count = await commitCount();
  let answers: Response[];
  try {
    const first = commit(a, p.answer.upload_id);
    await Bun.sleep(200);
    const second = commit(a, p.answer.upload_id);
    await Bun.sleep(200);
    open();
    answers = await Promise.all([first, second]);
  } finally {
    holdFirst = null;
  }
  expect(answers.map((r) => r.status)).toEqual([200, 200]);
  const [b1, b2] = await Promise.all(answers.map(json));
  expect(b2).toMatchObject({ commit_id: b1.commit_id, outcome: b1.outcome });
  expect(await commitCount()).toBe(count + 1);
});

dbTest('submitCommit refuses an API commit id recorded with another image, and hands back the recorded row on every outcome', async () => {
  const { submitCommit } = await import('./commits');
  const base = await head();
  const id = newCommitId();
  const args = (img: string) => ({ volumeId: volId, commitId: id, baseCommitId: base, hostId, imageSha: hex(img), indexSha: hex(`idx-${img}`),
    sizeBytes: 10 * GIB, logicalBytes: 0, fileCount: 0, authorKind: 'api_key' as const, authorId: KEY_ID, headKind: 'api' as const });
  const landed = await submitCommit(args('first-build'));
  expect(landed.outcome).toBe('fast');
  expect(landed.record).toMatchObject({ id, imageSha: hex('first-build') });
  // The same build again: answered from the recorded row.
  const same = await submitCommit(args('first-build'));
  expect(same).toMatchObject({ outcome: 'fast', commitId: id });
  expect(same.record).toMatchObject({ id, imageSha: hex('first-build') });
  // A second build of the same id: refused, and the row is unchanged.
  await expect(submitCommit(args('second-build'))).rejects.toMatchObject({ status: 409, code: 'conflict' });
  const [row] = await pg`SELECT image_sha FROM volume_commits WHERE id = ${id}`;
  expect(row!.image_sha).toBe(hex('first-build'));
  // A host's submit (no headKind 'api') keeps the answer it always had.
  const host = await submitCommit({ ...args('host-build'), headKind: undefined, authorKind: 'system', authorId: null });
  expect(host).toMatchObject({ outcome: 'fast', commitId: id });
  // A noop hands back the base's row.
  const [cur] = await pg`SELECT id, image_sha, index_sha FROM volume_commits WHERE id = ${await head()}`;
  const noop = await submitCommit({ ...args('x'), commitId: newCommitId(), baseCommitId: cur!.id, imageSha: cur!.image_sha, indexSha: cur!.index_sha });
  expect(noop.outcome).toBe('noop');
  expect(noop.record).toMatchObject({ id: cur!.id });
});

dbTest('a gateway answer that says committed and released at once: the plan is not released, and the first call\'s commit is recorded', async () => {
  const a = await app();
  const p = await plan(a, { files: [fileOf('/both-flags.txt', 'both\n')] });
  let open!: () => void;
  holdFirst = { gate: new Promise<void>((r) => { open = r; }) };
  releasedToo = true;
  const count = await commitCount();
  let answers: Response[];
  try {
    const first = commit(a, p.answer.upload_id);
    await Bun.sleep(200);
    const second = commit(a, p.answer.upload_id);
    await Bun.sleep(200);
    open();
    answers = await Promise.all([first, second]);
  } finally {
    holdFirst = null;
    releasedToo = false;
  }
  expect(answers.map((r) => r.status)).toEqual([200, 200]);
  const [b1, b2] = await Promise.all(answers.map(json));
  expect(b2).toMatchObject({ commit_id: b1.commit_id });
  expect(await commitCount()).toBe(count + 1);
  expect(await head()).toBe(b1.commit_id);
  expect(await intentState(p.answer.upload_id)).toBe('done');
});

dbTest('a plan without overwrite: what its removes free counts before the size check; a plan that still does not fit is refused', async () => {
  const a = await app();
  const big = 'B'.repeat(60);
  const small = 's'.repeat(10);
  expect((await put(a, '/big.bin', big)).status).toBe(201);
  expect((await put(a, '/small.bin', small)).status).toBe(201);
  const max = 10 * GIB;
  const nearlyFull = async () => { await pg`UPDATE volumes SET logical_bytes = ${max - 50} WHERE id = ${volId}`; };
  try {
    // Holds max-50: remove 60, write 100: max-10 fits.
    await nearlyFull();
    const fits = await plan(a, { overwrite: false, removes: ['/big.bin'], files: [fileOf('/big2.bin', 'C'.repeat(100))] });
    expect([fits.status, fits.answer.code]).toEqual([200, undefined]);
    expect((await a.request(`/v1/volumes/${volId}/files/upload/${fits.answer.upload_id}`, { method: 'DELETE' })).status).toBe(200);
    // Remove 10, write 100: max+40 does not fit, and the gateway's plan is cancelled.
    const over = await plan(a, { overwrite: false, removes: ['/small.bin'], files: [fileOf('/big3.bin', 'D'.repeat(100))] });
    expect([over.status, over.answer.code]).toEqual([403, 'quota_exceeded']);
    expect(cancelled).toContain(`vu_removes_${planned}`);
    expect((await pg`SELECT count(*)::int AS n FROM volume_commit_intents WHERE volume_id = ${volId} AND state = 'active'`)[0]!.n).toBe(0);
    // No removes: refused before any gateway plan, as before.
    const plansBefore = planned;
    const plain = await plan(a, { overwrite: false, files: [fileOf('/big4.bin', 'E'.repeat(100))] });
    expect([plain.status, plain.answer.code]).toEqual([403, 'quota_exceeded']);
    expect(planned).toBe(plansBefore);
  } finally {
    await pg`UPDATE volumes SET logical_bytes = 100 WHERE id = ${volId}`;
  }
});

dbTest('a refused plan says what its removes free, and "at least" that when a bound stopped the gateway\'s count', async () => {
  const a = await app();
  expect((await put(a, '/ten.bin', 't'.repeat(10))).status).toBe(201);
  await pg`UPDATE volumes SET logical_bytes = ${10 * GIB - 50} WHERE id = ${volId}`;
  try {
    // Holds max-50: remove 10, write 100: max+40 does not fit.
    const whole = await plan(a, { overwrite: false, removes: ['/ten.bin'], files: [fileOf('/t1.bin', 'T'.repeat(100))] });
    expect([whole.status, whole.answer.code]).toEqual([403, 'quota_exceeded']);
    expect(whole.answer.error).toContain('the upload frees 10 and adds 100.');
    freedPartial = true;
    const partial = await plan(a, { overwrite: false, removes: ['/ten.bin'], files: [fileOf('/t2.bin', 'U'.repeat(100))] });
    expect([partial.status, partial.answer.code]).toEqual([403, 'quota_exceeded']);
    expect(partial.answer.error).toContain('the upload frees at least 10 and adds 100.');
    expect(cancelled).toContain(`vu_removes_${planned}`);
  } finally {
    freedPartial = false;
    await pg`UPDATE volumes SET logical_bytes = 100 WHERE id = ${volId}`;
  }
});

dbTest('cancelling an upload whose commit changed nothing answers 200 cancelled; one that made a commit answers 409', async () => {
  const a = await app();
  const p = await plan(a, { files: [fileOf('/noop-cancel.txt', 'n\n')] });
  noopNext = true;
  expect((await json(await commit(a, p.answer.upload_id))).outcome).toBe('noop');
  const c = await a.request(`/v1/volumes/${volId}/files/upload/${p.answer.upload_id}`, { method: 'DELETE' });
  expect(c.status).toBe(200);
  expect(await json(c)).toMatchObject({ upload_id: p.answer.upload_id, cancelled: true, staged_bytes: null });
  const q = await plan(a, { files: [fileOf('/real-cancel.txt', 'r\n')] });
  expect((await json(await commit(a, q.answer.upload_id))).outcome).toBe('fast');
  const d = await a.request(`/v1/volumes/${volId}/files/upload/${q.answer.upload_id}`, { method: 'DELETE' });
  expect([d.status, (await json(d)).code]).toEqual([409, 'conflict']);
});

dbTest('the answer names the commit from the row submitCommit hands back, not from a read after the commit landed', async () => {
  const a = await app();
  const commits = await import('./commits');
  const { uploadCommitId } = await import('./files');
  const { volumes } = await import('../db/schema');
  const { db } = await import('../db/client');
  const { eq } = await import('drizzle-orm');
  const p = await plan(a, { files: [fileOf('/row.txt', 'row\n')] });
  const vol = (await db.select().from(volumes).where(eq(volumes.id, volId)))[0]!;
  const id = await uploadCommitId(vol, p.answer.upload_id);
  const real = commits.commitById;
  // A read of the new commit after it landed fails (a replica behind, a
  // dropped connection): the call must not need it.
  const spy = spyOn(commits, 'commitById').mockImplementation(async (cid: string) => (cid === id ? null : real(cid)) as any);
  let r: Response;
  try {
    r = await post(a, `/v1/volumes/${volId}/files/upload/${p.answer.upload_id}/commit`, { message: 'from the row' });
  } finally {
    spy.mockRestore();
  }
  expect(r.status).toBe(200);
  expect(await json(r)).toMatchObject({ commit_id: id, outcome: 'fast', message: 'from the row' });
});

dbTest('a call refused as committed waits at most COMMITTED_WAIT_MS for the commit to be recorded, on a fake clock', async () => {
  const a = await app();
  const { COMMITTED_WAIT_MS } = await import('./files');
  expect(COMMITTED_WAIT_MS).toBeLessThanOrEqual(10_000);
  const p = await plan(a, { files: [fileOf('/never-recorded.txt', 'x\n')] });
  const t0 = Date.now();
  setSystemTime(new Date(t0));
  committedOnly = true;
  let settled = null as Response | null;
  try {
    const call: Promise<Response> = commit(a, p.answer.upload_id).then((r: Response) => { settled = r; return r; });
    await Bun.sleep(700);
    expect(settled).toBeNull();
    setSystemTime(new Date(t0 + COMMITTED_WAIT_MS - 1));
    await Bun.sleep(700);
    expect(settled).toBeNull();
    setSystemTime(new Date(t0 + COMMITTED_WAIT_MS + 1));
    const r = await Promise.race([call, Bun.sleep(2_000).then(() => null)]);
    expect(r?.status).toBe(404);
  } finally {
    committedOnly = false;
    setSystemTime();
  }
  expect(await intentState(p.answer.upload_id)).toBe('active');
  await a.request(`/v1/volumes/${volId}/files/upload/${p.answer.upload_id}`, { method: 'DELETE' });
}, 20_000);
