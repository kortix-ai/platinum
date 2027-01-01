// A connected bucket through the real routes, a real schema, a real job
// queue, and the real control-plane write path (planUpload / putUploadBlock /
// commitUpload with baseId, submitCommit), against a stand-in gateway that
// answers over TLS like a host does and keeps each commit's files in memory.
// The customer's bucket is any S3-compatible server on loopback named by
// PT_TEST_S3_ENDPOINT (+ PT_TEST_S3_ACCESS_KEY / PT_TEST_S3_SECRET_KEY);
// without one the bucket-backed tests skip. Loopback is reached through the
// test-only transport seam: production refuses it (net/publicEgress.ts),
// which the "endpoint not allowed" test proves through the same route.
import { afterAll, beforeAll, expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { objectStorageForFile } from '../../test/objectStorage';
objectStorageForFile();

const dir = mkdtempSync(join(tmpdir(), 'pt-vol-source-'));
const gen = Bun.spawnSync(['openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
  '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'), '-days', '1', '-subj', '/CN=127.0.0.1',
  '-addext', 'subjectAltName=IP:127.0.0.1']);
if (gen.exitCode !== 0) throw new Error(`openssl: ${gen.stderr.toString()}`);
const probe = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
const port = probe.port;
probe.stop(true);
process.env.PT_VSOCK_PROXY_PORT = String(port);
process.env.PT_VSOCK_PROXY_CA = join(dir, 'cert.pem');
process.env.PT_CACHE_GRANT_ACTIVE_KID = 'vol-source-int';
process.env.PT_CACHE_GRANT_PRIVATE_KEY = Buffer.alloc(32, 47).toString('base64url');
process.env.PT_SECRETS_ACTIVE_KID ??= 'BYOBTEST';
process.env[`PT_SECRETS_KEY_${process.env.PT_SECRETS_ACTIVE_KID}`] ??= 'ab'.repeat(32);

const S3_ENDPOINT = process.env.PT_TEST_S3_ENDPOINT ?? '';
const S3_KEYS = { accessKeyId: process.env.PT_TEST_S3_ACCESS_KEY ?? '', secretAccessKey: process.env.PT_TEST_S3_SECRET_KEY ?? '' };

const { dbTest, intPg, DB_READY } = await import('../../test/integration');
const { cleanupOrg, makeHost, makeOrg } = await import('../../test/factories');
const { newCommitId, newVolumeId } = await import('../paths');
const { loadConfig } = await import('../../config');
const { BucketClient } = await import('./bucket');
const svc = await import('./service');
const { flushAudit } = await import('../../audit');
const { UPLOAD_MAX_FILES } = await import('../files');
const { RUN_MAX_OBJECTS } = await import('./mover');
const { __resetBucketsForTest } = await import('../../rateLimit');

const bucketTest = (name: string, fn: () => Promise<void>, ms = 60_000) => dbTest(name, S3_ENDPOINT ? fn : async () => { console.warn(`[vol-source] skipped (no PT_TEST_S3_ENDPOINT): ${name}`); }, ms);

// ── the stand-in gateway ────────────────────────────────────────────────
type F = { bytes: Uint8Array; mtime: number };
const trees = new Map<string, Map<string, F>>();
const blocks = new Map<string, Uint8Array>();
const plans = new Map<string, { base: string; commitId: string; files: Array<{ path: string; size: number; mtime: number; blocks: string[] }> }>();
const sha = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');
const rel = (p: string | null) => (p ?? '/').replace(/^\//, '');

function listing(tree: Map<string, F>) {
  const out: any[] = [];
  const dirs = new Set<string>();
  for (const [p, f] of tree) {
    const segs = p.split('/');
    for (let i = 1; i < segs.length; i++) dirs.add(segs.slice(0, i).join('/'));
    out.push({ path: `/${p}`, type: 'file', size: f.bytes.byteLength, mtime: f.mtime, mode: 420 });
  }
  for (const d of dirs) out.push({ path: `/${d}`, type: 'dir', size: 0, mtime: 0, mode: 493 });
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

const gateway = Bun.serve({
  hostname: '127.0.0.1', port,
  tls: { cert: readFileSync(join(dir, 'cert.pem')), key: readFileSync(join(dir, 'key.pem')) },
  async fetch(req) {
    const u = new URL(req.url);
    const q = u.searchParams;
    const p = u.pathname.replace('/v1/vol-gw/', '');
    if (p === 'ls') {
      const t = trees.get(q.get('commit')!);
      if (!t) return Response.json({ code: 'commit_not_found', error: 'no such commit' }, { status: 404 });
      return Response.json({ entries: listing(t), nextCursor: null });
    }
    if (p === 'diff') {
      const a = trees.get(q.get('from')!)!, b = trees.get(q.get('to')!)!;
      const changes: any[] = [];
      for (const k of new Set([...a.keys(), ...b.keys()])) {
        const x = a.get(k), y = b.get(k);
        if (x && y && x.mtime === y.mtime && sha(x.bytes) === sha(y.bytes)) continue;
        changes.push({ status: !x ? 'added' : !y ? 'deleted' : 'modified', path: `/${k}`, oldPath: null, type: 'file', before: null, after: null });
      }
      return Response.json({ changes, nextCursor: null });
    }
    if (p === 'read') {
      const f = trees.get(q.get('commit')!)?.get(rel(q.get('path')));
      if (!f) return Response.json({ code: 'path_not_found', error: 'no such file' }, { status: 404 });
      return new Response(f.bytes, { headers: { 'content-length': String(f.bytes.byteLength) } });
    }
    if (p === 'uploads' && req.method === 'POST') {
      const b = await req.json() as any;
      const id = `vu_${plans.size + 1}_${Date.now()}`;
      plans.set(id, { base: b.base.commitId, commitId: b.commitId, files: b.files.map((f: any) => ({ ...f, path: rel(f.path) })) });
      const missing = [...new Set(b.files.flatMap((f: any) => f.blocks as string[]))].filter((s: any) => !blocks.has(s));
      return Response.json({ uploadId: id, missing, expiresAt: new Date(Date.now() + 900_000).toISOString(), codecs: [] });
    }
    const blk = p.match(/^uploads\/([^/]+)\/blocks\/([0-9a-f]{64})$/);
    if (blk && req.method === 'PUT') {
      const bytes = new Uint8Array(await req.arrayBuffer());
      if (sha(bytes) !== blk[2]) return Response.json({ code: 'bad_request', error: 'block hash mismatch' }, { status: 400 });
      blocks.set(blk[2]!, bytes);
      return new Response(null, { status: 204 });
    }
    const cm = p.match(/^uploads\/([^/]+)\/commit$/);
    if (cm) {
      const plan = plans.get(cm[1]!)!;
      const t = new Map(trees.get(plan.base)!);
      for (const f of plan.files) {
        const parts = f.blocks.map((s) => blocks.get(s)!);
        if (parts.some((x) => !x)) return Response.json({ code: 'upload_incomplete', error: 'blocks missing' }, { status: 409 });
        t.set(f.path, { bytes: new Uint8Array(Buffer.concat(parts)), mtime: f.mtime });
      }
      trees.set(plan.commitId, t);
      const logical = [...t.values()].reduce((a, f) => a + f.bytes.byteLength, 0);
      return Response.json({
        commit: { commitId: plan.commitId, imageSha: sha(`img${plan.commitId}`), indexSha: sha(`idx${plan.commitId}`), sizeBytes: 1073741824 },
        base: { commitId: plan.base }, logicalBytes: logical, fileCount: t.size, files: plan.files.length,
        stats: { uploadedBytes: plan.files.reduce((a, f) => a + f.size, 0) },
      });
    }
    return Response.json({ code: 'unavailable', error: `stand-in gateway: ${p}` }, { status: 503 });
  },
});

// ── fixtures ───────────────────────────────────────────────────────────
const pg = intPg();
const FP = 'e'.repeat(64);
let orgId = '', otherOrg = '', hostId = '', volId = '', c1 = '';
const BUCKET = process.env.PT_TEST_S3_BUCKET ?? 'pt-source-int';
// Each run works under its own prefix of the one bucket.
const RUN = `run-${Date.now().toString(36)}`;
const P = `${RUN}/data/`;
let admin: InstanceType<typeof BucketClient>;
const loopback = (url: string, init: any) => fetch(url, { ...init, redirect: 'manual', ...(init.body instanceof ReadableStream ? { duplex: 'half' } : {}) });

beforeAll(async () => {
  if (!DB_READY) return;
  await loadConfig();
  orgId = await makeOrg(pg);
  otherOrg = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready', unarchiveRefsV: 1 });
  await pg`UPDATE hosts SET vol_v = 1, vol_config_fingerprint = ${FP}, internal_ip = '127.0.0.1', proxy_reachable = true WHERE id = ${hostId}`;
  volId = newVolumeId();
  c1 = newCommitId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, gateway_host_id, vol_format, commit_seq)
           VALUES (${volId}, ${orgId}, ${volId.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${hostId}, 1, 1)`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, parent_id, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, sub_path)
           VALUES (${c1}, ${volId}, ${orgId}, 1, NULL, true, 'init', 'system', ${sha('i1')}, ${sha('x1')}, 1073741824, true, '')`;
  await pg`UPDATE volumes SET head_commit_id = ${c1} WHERE id = ${volId}`;
  trees.set(c1, new Map());
  if (S3_ENDPOINT) {
    svc.__setSourceTransportForTests(loopback);
    admin = new BucketClient({ endpoint: S3_ENDPOINT, region: 'us-east-1', bucket: BUCKET }, S3_KEYS, loopback);
    const { AwsV4Signer } = await import('aws4fetch');
    const s = await new AwsV4Signer({ method: 'PUT', url: `${S3_ENDPOINT}/${BUCKET}`, service: 's3', region: 'us-east-1', ...S3_KEYS }).sign();
    // 200 created, 409 already ours: either way it exists.
    expect([200, 409]).toContain((await fetch(s.url, { method: 'PUT', headers: s.headers })).status);
  }
});

afterAll(async () => {
  svc.__setSourceTransportForTests(undefined);
  gateway.stop(true);
  rmSync(dir, { recursive: true, force: true });
  if (!DB_READY) return pg.end();
  await pg`DELETE FROM volume_sources WHERE org_id IN (${orgId}, ${otherOrg})`;
  await pg`DELETE FROM volume_commit_intents WHERE volume_id = ${volId}`;
  await pg`DELETE FROM volume_merge_jobs WHERE volume_id = ${volId}`;
  await pg`UPDATE volumes SET head_commit_id = NULL WHERE id = ${volId}`;
  await pg`DELETE FROM volume_commits WHERE volume_id = ${volId}`;
  await pg`DELETE FROM volumes WHERE id = ${volId}`;
  await pg`DELETE FROM volume_org_usage WHERE org_id = ${orgId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await cleanupOrg(pg, otherOrg);
  await loadConfig();
  await pg.end();
}, 60_000);

async function app(org = orgId) {
  const { Hono } = await import('hono');
  const { volumesRoute } = await import('../../api/volumes');
  const a = new Hono();
  a.use('*', async (c: any, next: any) => { c.set('auth', { orgId: org, apiKeyId: null, userId: `usr_${org}`, role: 'org', scopes: ['*'] }); await next(); });
  a.route('/v1/volumes', volumesRoute);
  return a;
}
const json = (body: unknown) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const source = (over: Record<string, unknown> = {}) => ({
  provider: 'custom', endpoint: 'https://s3.example.com', bucket: BUCKET, prefix: P, region: 'us-east-1',
  access_key_id: S3_KEYS.accessKeyId, secret_access_key: S3_KEYS.secretAccessKey, ...over,
});
// The routes normalise the endpoint to https; the test transport dials the loopback server instead.
// The Host header stays the signed name, as pinnedFetch keeps it.
const viaLoopback = () => svc.__setSourceTransportForTests((url, init) => {
  const headers = new Headers(init.headers);
  headers.set('host', 's3.example.com');
  return loopback(url.replace(/^https:\/\/s3\.example\.com/, S3_ENDPOINT), { ...init, headers });
});

async function waitIdle(a: any): Promise<any> {
  for (let i = 0; i < 200; i++) {
    const s = await (await a.request(`/v1/volumes/${volId}/source`)).json() as any;
    if (!['importing', 'exporting', 'verifying'].includes(s.state)) return s;
    await Bun.sleep(50);
  }
  throw new Error('the run did not finish');
}
const head = async () => (await pg`SELECT head_commit_id FROM volumes WHERE id = ${volId}`)[0]!.head_commit_id as string;
const put = (k: string, v: string) => admin.put(k, new TextEncoder().encode(v), { size: Buffer.byteLength(v) });

dbTest('the run cap is the upload plan file limit', async () => { expect(RUN_MAX_OBJECTS).toBe(UPLOAD_MAX_FILES); });

dbTest('production refuses a loopback or internal endpoint on the same route', async () => {
  svc.__setSourceTransportForTests(undefined);
  const a = await app();
  for (const endpoint of ['https://127.0.0.1:18333', 'https://[::1]', 'https://169.254.169.254', 'https://localhost']) {
    const r = await a.request('/v1/volumes/sources/test', json({ source: source({ endpoint, access_key_id: 'AKIAX', secret_access_key: 'not-a-real-secret-value' }) }));
    const body = await r.json() as any;
    expect([r.status, body.code]).toEqual([400, 'source_endpoint_not_allowed']);
    expect(JSON.stringify(body)).not.toContain('not-a-real-secret-value');
  }
  const r = await a.request('/v1/volumes/sources/test', json({ source: source({ endpoint: 'http://s3.example.com' }) }));
  expect((await r.json() as any).code).toBe('source_endpoint_not_allowed');
  if (S3_ENDPOINT) svc.__setSourceTransportForTests(loopback);
});

bucketTest('test connection: right keys succeed, wrong keys are named and never echoed', async () => {
  viaLoopback();
  const a = await app();
  await put(`${P}hello.txt`, 'hello');
  const ok = await a.request('/v1/volumes/sources/test', json({ source: source() }));
  expect(ok.status).toBe(200);
  expect(await ok.json()).toMatchObject({ ok: true, objects_found: 1 });
  const bad = await a.request('/v1/volumes/sources/test', json({ source: source({ secret_access_key: 'wrong-secret-0000' }) }));
  const b = await bad.json() as any;
  expect([bad.status, b.code]).toEqual([403, 'source_access_denied']);
  expect(JSON.stringify(b)).not.toContain('wrong-secret-0000');
  const nob = await a.request('/v1/volumes/sources/test', json({ source: source({ bucket: 'no-such-bucket-here' }) }));
  expect((await nob.json() as any).code).toBe('source_bucket_not_found');
});

bucketTest('a create with wrong keys creates no volume', async () => {
  viaLoopback();
  const a = await app();
  const before = (await pg`SELECT count(*)::int AS n FROM volumes WHERE org_id = ${orgId}`)[0]!.n;
  const r = await a.request('/v1/volumes', json({ name: 'from-bucket', type: 'block', source: source({ secret_access_key: 'wrong-secret-0000' }) }));
  expect(r.status).toBe(403);
  expect((await pg`SELECT count(*)::int AS n FROM volumes WHERE org_id = ${orgId}`)[0]!.n).toBe(before);
});

bucketTest('connect imports the bucket, edits flow back on export, conflicts keep both sides, disconnect forgets the keys', async () => {
  viaLoopback();
  const a = await app();
  await put(`${P}a.txt`, 'alpha');
  await put(`${P}dir/b.txt`, 'bravo');
  await put(`${P}bad\u0001name`, 'nope');
  const big = new Uint8Array(3 * 1024 * 1024 + 7).map((_, i) => i & 255);
  await admin.put(`${P}big.bin`, big, { size: big.byteLength });

  const r = await a.request(`/v1/volumes/${volId}/source`, json(source()));
  expect(r.status).toBe(201);
  const view = await r.json() as any;
  const text = JSON.stringify(view);
  expect(text).not.toContain(S3_KEYS.secretAccessKey);
  expect(text).not.toContain(S3_KEYS.accessKeyId);
  expect(view).toMatchObject({ provider: 'custom', bucket: BUCKET, prefix: P, state: 'importing' });
  // At rest: sealed, no plaintext.
  const [row] = await pg`SELECT keys_enc::text AS k FROM volume_sources WHERE volume_id = ${volId} AND disconnected_at IS NULL`;
  expect(row!.k).not.toContain(S3_KEYS.secretAccessKey);
  expect(JSON.parse(row!.k).v).toBe(2);
  // One run at a time.
  const busy = await a.request(`/v1/volumes/${volId}/source/sync`, json({ direction: 'import' }));
  expect([busy.status, (await busy.json() as any).code]).toEqual([409, 'source_busy']);

  const done = await waitIdle(a);
  expect(done.state).toBe('ready');
  expect(done.last_run).toMatchObject({ direction: 'import', state: 'done', copied: 4, conflicts: 0, skipped: 1 });
  // hello.txt (from the test-connection test), a.txt, dir/b.txt, big.bin; the control-byte key is refused.
  const tree = trees.get(await head())!;
  expect(new TextDecoder().decode(tree.get('a.txt')!.bytes)).toBe('alpha');
  expect(new TextDecoder().decode(tree.get('dir/b.txt')!.bytes)).toBe('bravo');
  expect(Buffer.compare(Buffer.from(tree.get('big.bin')!.bytes), Buffer.from(big))).toBe(0);
  expect([...tree.keys()].some((k) => k.includes('bad'))).toBe(false);
  // The commit landed on the head through submitCommit, as an API commit.
  expect((await pg`SELECT on_head FROM volume_commits WHERE id = ${await head()}`)[0]!.on_head).toBe(true);
  const vol = await (await a.request(`/v1/volumes/${volId}`)).json() as any;
  expect(vol.source.last_run.copied).toBe(4);
  const list = await (await a.request('/v1/volumes')).json() as any;
  expect(list.volumes.find((v: any) => v.id === volId).source.bucket).toBe(BUCKET);

  // Another org sees nothing.
  const b = await app(otherOrg);
  expect((await b.request(`/v1/volumes/${volId}/source`)).status).toBe(404);
  expect((await b.request(`/v1/volumes/${volId}/source/sync`, json({ direction: 'export' }))).status).toBe(404);
  expect((await b.request(`/v1/volumes/${volId}/source`, { method: 'DELETE' })).status).toBe(404);

  // A second import moves nothing.
  await a.request(`/v1/volumes/${volId}/source/sync`, json({ direction: 'import' }));
  expect((await waitIdle(a)).last_run).toMatchObject({ copied: 0, unchanged: 4 });

  // Someone edits the volume (a commit by another writer): a.txt changed, new.txt added; b.txt
  // changed on both sides.
  const h = await head();
  const next = newCommitId();
  const t2 = new Map(trees.get(h)!);
  t2.set('a.txt', { bytes: new TextEncoder().encode('alpha v2'), mtime: Date.now() });
  t2.set('new.txt', { bytes: new TextEncoder().encode('brand new'), mtime: Date.now() });
  t2.set('dir/b.txt', { bytes: new TextEncoder().encode('bravo from volume'), mtime: Date.now() });
  trees.set(next, t2);
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, parent_id, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, sub_path)
           VALUES (${next}, ${volId}, ${orgId}, 99, ${h}, true, 'api', 'system', ${sha(`img${next}`)}, ${sha(`idx${next}`)}, 1073741824, true, '')`;
  await pg`UPDATE volumes SET head_commit_id = ${next} WHERE id = ${volId}`;
  await put(`${P}dir/b.txt`, 'bravo from bucket');

  const ex = await a.request(`/v1/volumes/${volId}/source/sync`, json({ direction: 'export' }));
  expect(ex.status).toBe(202);
  const after = await waitIdle(a);
  expect(after.last_run).toMatchObject({ direction: 'export', state: 'done', copied: 2, conflicts: 1 });
  expect(after.last_run.problems).toEqual(expect.arrayContaining([{ path: '/dir/b.txt', reason: 'changed in both the bucket and the volume' }]));
  expect(await (await admin.get(`${P}a.txt`)).text()).toBe('alpha v2');
  expect(await (await admin.get(`${P}new.txt`)).text()).toBe('brand new');
  expect(await (await admin.get(`${P}dir/b.txt`)).text()).toBe('bravo from bucket');
  // And an import now keeps the volume's side of the conflict.
  await a.request(`/v1/volumes/${volId}/source/sync`, json({ direction: 'import' }));
  expect((await waitIdle(a)).last_run).toMatchObject({ copied: 0, conflicts: 1 });
  expect(new TextDecoder().decode(trees.get(await head())!.get('dir/b.txt')!.bytes)).toBe('bravo from volume');

  const runs = await (await a.request(`/v1/volumes/${volId}/source/runs`)).json() as any;
  expect(runs.runs.length).toBe(4);

  // Audit: every action recorded, no key anywhere in it.
  await flushAudit();
  const audits = await pg`SELECT action, metadata::text AS m FROM audit_events WHERE org_id = ${orgId} AND action LIKE 'volume.source.%'`;
  expect(audits.map((x: any) => x.action)).toEqual(expect.arrayContaining(['volume.source.connect', 'volume.source.sync', 'volume.source.test']));
  for (const x of audits) { expect(x.m).not.toContain(S3_KEYS.secretAccessKey); expect(x.m).not.toContain(S3_KEYS.accessKeyId); }

  // Disconnect: the keys are gone, the files stay.
  const d = await a.request(`/v1/volumes/${volId}/source`, { method: 'DELETE' });
  expect(d.status).toBe(200);
  expect((await pg`SELECT keys_enc FROM volume_sources WHERE volume_id = ${volId}`)[0]!.keys_enc).toBeNull();
  expect((await a.request(`/v1/volumes/${volId}/source`)).status).toBe(404);
  expect(trees.get(await head())!.has('a.txt')).toBe(true);
}, 120_000);

dbTest('connect and test are rate limited per org', async () => {
  __resetBucketsForTest();
  svc.__setSourceTransportForTests(undefined);
  const a = await app();
  const codes: number[] = [];
  for (let i = 0; i < 12; i++) codes.push((await a.request('/v1/volumes/sources/test', json({ source: source({ endpoint: 'https://127.0.0.1' }) }))).status);
  expect(codes.slice(0, 10).every((c) => c === 400)).toBe(true);
  expect(codes.slice(10)).toEqual([429, 429]);
  __resetBucketsForTest();
});

bucketTest('a run whose control plane died is resumed by the next claim', async () => {
  __resetBucketsForTest();
  viaLoopback();
  const a = await app();
  await put(`${P}later.txt`, 'resumed');
  const r = await a.request(`/v1/volumes/${volId}/source`, json(source()));
  expect(r.status).toBe(201);
  await waitIdle(a);
  // A run left 'running' with a lapsed lease, as a crashed process leaves it.
  const [s] = await pg`SELECT id FROM volume_sources WHERE volume_id = ${volId} AND disconnected_at IS NULL`;
  await pg`INSERT INTO volume_source_runs (id, source_id, org_id, volume_id, direction, state, lease_owner, lease_expires_at, attempts, started_at)
           VALUES ('vsr_crashed_' || ${Date.now()}, ${s!.id}, ${orgId}, ${volId}, 'import', 'running', 'dead-cp', now() - interval '1 minute', 1, now())`;
  svc.kickRun(null);
  const done = await waitIdle(a);
  expect(done.last_run.state).toBe('done');
  expect((await pg`SELECT state, lease_owner FROM volume_source_runs WHERE id LIKE 'vsr_crashed_%'`)[0]).toMatchObject({ state: 'done', lease_owner: null });

  // Verify compares the bucket with the volume and writes neither: dir/b.txt
  // holds the volume's side of the earlier conflict (same size, other bytes).
  expect((await a.request(`/v1/volumes/${volId}/source/sync`, json({ direction: 'sideways' }))).status).toBe(400);
  const nothing = await a.request(`/v1/volumes/${volId}/source/cancel`, json({}));
  expect([nothing.status, (await nothing.json() as any).code]).toEqual([409, 'no_active_run']);
  const nores = await a.request(`/v1/volumes/${volId}/source/sync`, json({ direction: 'import', resume: true }));
  expect([nores.status, (await nores.json() as any).code]).toEqual([409, 'nothing_to_resume']);
  const headBefore = await head();
  const v = await a.request(`/v1/volumes/${volId}/source/sync`, json({ direction: 'verify' }));
  expect(v.status).toBe(202);
  const verified = await waitIdle(a);
  expect(verified.last_run).toMatchObject({ direction: 'verify', state: 'done', failed: 1, copied: 0, scanned: 7 });
  expect(verified.last_run.summary).toMatchObject({ objects: 6, md5_checked: 6, sha256_checked: 1, content_mismatch: 1 });
  expect(verified.last_run.summary.missing).toBeUndefined();
  expect(verified.last_run.problems).toEqual(expect.arrayContaining([{ path: '/dir/b.txt', reason: 'content differs between the bucket and the volume' }]));
  expect(await head()).toBe(headBefore);
  await a.request(`/v1/volumes/${volId}/source`, { method: 'DELETE' });
});

bucketTest('deleting the volume forgets its bucket keys at once', async () => {
  __resetBucketsForTest();
  viaLoopback();
  const a = await app();
  expect((await a.request(`/v1/volumes/${volId}/source`, json(source()))).status).toBe(201);
  await waitIdle(a);
  expect((await a.request(`/v1/volumes/${volId}`, { method: 'DELETE' })).status).toBeLessThan(300);
  const rows = await pg`SELECT keys_enc, disconnected_at FROM volume_sources WHERE volume_id = ${volId}`;
  expect(rows.every((r: any) => r.keys_enc === null && r.disconnected_at !== null)).toBe(true);
});
