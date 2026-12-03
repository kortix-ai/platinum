// A drive moved onto a shared volume keeps its history, through the routes
// CompanyOS calls: one timeline (the shared commits, then the drive's block
// commits), paging across the two, a block commit id that still resolves,
// and new versions as the volume is written (vol/sharedfsCheckpoint.ts).
// Reads and restores at a block commit go to a stand-in block gateway.
// A move that stops after its copy leaves the copy for the next run, unless
// the volume has its own retention by then: no run moves it, so the copy is
// removed.
import { afterAll, beforeAll, expect } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { objectStorageForFile } from '../test/objectStorage';
objectStorageForFile();

// A stand-in block gateway (TLS, as hosts serve it) holding the drive's block
// commits as trees: ls, stat and read (ranges included) of one commit.
const dir = mkdtempSync(join(tmpdir(), 'pt-drive-history-'));
const gen = Bun.spawnSync(['openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
  '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'), '-days', '1', '-subj', '/CN=127.0.0.1',
  '-addext', 'subjectAltName=IP:127.0.0.1']);
if (gen.exitCode !== 0) throw new Error(`openssl: ${gen.stderr.toString()}`);
const probe = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
const port = probe.port;
probe.stop(true);
process.env.PT_VSOCK_PROXY_PORT = String(port);
process.env.PT_VSOCK_PROXY_CA = join(dir, 'cert.pem');
process.env.PT_CACHE_GRANT_ACTIVE_KID = 'drive-history-int';
process.env.PT_CACHE_GRANT_PRIVATE_KEY = Buffer.alloc(32, 47).toString('base64url');

type F = { body: string; mtime: number };
const trees = new Map<string, Map<string, F>>();
const rel = (p: string | null) => (p ?? '/').replace(/^\//, '');
function entries(t: Map<string, F>) {
  const out: any[] = [];
  const dirs = new Set<string>();
  for (const [p, f] of t) {
    const segs = p.split('/');
    for (let i = 1; i < segs.length; i++) dirs.add(segs.slice(0, i).join('/'));
    out.push({ path: `/${p}`, type: 'file', size: Buffer.byteLength(f.body), mtime: f.mtime, mode: 0o100644, version: `v-${p}-${f.mtime}` });
  }
  for (const d of dirs) out.push({ path: `/${d}`, type: 'dir', size: 0, mtime: 1, mode: 0o40755 });
  return out.sort((a, b) => a.path.localeCompare(b.path));
}
/** Runs once, at the stand-in gateway's next request: what happens while a move copies. */
let onGatewayRequest: (() => Promise<void>) | null = null;
const gateway = Bun.serve({
  hostname: '127.0.0.1', port,
  tls: { cert: readFileSync(join(dir, 'cert.pem')), key: readFileSync(join(dir, 'key.pem')) },
  async fetch(req) {
    if (onGatewayRequest) { const f = onGatewayRequest; onGatewayRequest = null; await f(); }
    const u = new URL(req.url);
    const q = u.searchParams;
    const op = u.pathname.replace('/v1/vol-gw/', '');
    const t = trees.get(q.get('commit')!);
    if (!t) return Response.json({ code: 'commit_not_found', error: 'no such commit' }, { status: 404 });
    if (op === 'ls') return Response.json({ entries: entries(t), nextCursor: null });
    const e = entries(t).find((x) => x.path === `/${rel(q.get('path'))}`);
    if (!e) return Response.json({ code: 'path_not_found', error: 'no such file' }, { status: 404 });
    if (op === 'stat') return Response.json(e);
    if (op === 'read') {
      const b = Buffer.from(t.get(rel(q.get('path')))!.body);
      const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.get('range') ?? '');
      if (!m) return new Response(b, { headers: { 'content-length': String(b.length) } });
      const part = b.subarray(Number(m[1]), Number(m[2]) + 1);
      return new Response(part, { status: 206, headers: { 'content-length': String(part.length), 'content-range': `bytes ${m[1]}-${m[2]}/${b.length}` } });
    }
    return Response.json({ code: 'bad_request', error: `stand-in has no ${op}` }, { status: 400 });
  },
});

const { dbTest, intPg, DB_READY } = await import('../test/integration');
const { cleanupOrg, makeHost, makeOrg } = await import('../test/factories');
const { loadConfig } = await import('../config');
const { hasGo, startTestMetad } = await import('../test/sharedfsMetad');
const { newCommitId } = await import('./paths');
const { sfsChanges, sfsHistory } = await import('./sharedfsHistory');
const { sfsMeterBatch } = await import('./sharedfsFiles');
const { runSharedfsCheckpoints, __resetCheckpointsForTests } = await import('./sharedfsCheckpoint');

const pg = intPg();
let orgId = '';
let hostId = '';
let metad: Awaited<ReturnType<typeof startTestMetad>> | null = null;

beforeAll(async () => {
  if (!DB_READY || !hasGo) return;
  await loadConfig();
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg);
  await pg`UPDATE hosts SET metadata = jsonb_build_object('sharedfsV', 1), state = 'ready', vol_v = 1, vol_config_fingerprint = ${FP},
            internal_ip = '127.0.0.1', proxy_reachable = true WHERE id = ${hostId}`;
  metad = await startTestMetad();
}, 120_000);
const FP = 'e'.repeat(64);

afterAll(async () => {
  metad?.stop();
  gateway.stop(true);
  rmSync(dir, { recursive: true, force: true });
  if (!DB_READY) return pg.end();
  if (hostId) await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  if (orgId) {
    await pg`UPDATE volumes SET head_commit_id = NULL WHERE org_id = ${orgId}`;
    await pg`DELETE FROM volume_commits WHERE org_id = ${orgId}`;
    await pg`DELETE FROM volumes WHERE org_id = ${orgId}`;
    await pg`DELETE FROM volume_org_usage WHERE org_id = ${orgId}`;
    await cleanupOrg(pg, orgId);
  }
  await pg.end();
}, 60_000);

async function app() {
  const { Hono } = await import('hono');
  const { volumesRoute } = await import('../api/volumes');
  const a = new Hono();
  a.use('*', async (c: any, next: any) => { c.set('auth', { orgId, apiKeyId: null, userId: `usr_${orgId}`, role: 'org', scopes: ['*'] }); await next(); });
  a.route('/v1/volumes', volumesRoute);
  return a;
}
const json = (body: unknown, method = 'POST') => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const t = hasGo ? dbTest : (name: string) => dbTest(name, async () => { console.warn(`[sharedfs] skipped (no Go toolchain): ${name}`); });
const put = (a: any, vol: string, path: string, body: string) =>
  a.request(`/v1/volumes/${vol}/files/content?path=${encodeURIComponent(path)}`, { method: 'PUT', body, headers: { 'content-length': String(Buffer.byteLength(body)) } });
const sha = (s: string) => Buffer.from(s.padEnd(32, '0')).toString('hex').slice(0, 64);

t('a converted drive lists its block history after its shared commits, pages across both, and versions new writes', async () => {
  const a = await app();
  const vol = await (await a.request('/v1/volumes', json({ name: 'converted-drive', type: 'sharedfs' }))).json() as any;
  // The drive's block history, as the converter leaves it: commits on the
  // head chain and head_commit_id naming the last one.
  const now = Date.now();
  const blk = [newCommitId(), newCommitId(), newCommitId()];
  for (const [i, id] of blk.entries()) {
    await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, parent_id, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, sub_path, created_at)
             VALUES (${id}, ${vol.id}, ${orgId}, ${i + 1}, ${i ? blk[i - 1]! : null}, true, ${i ? 'merge' : 'init'}, ${i ? 'sandbox' : 'system'},
                     ${sha(`i${i}`)}, ${sha(`x${i}`)}, 1073741824, true, '', ${new Date(now - (3 - i) * 3600_000)})`;
  }
  await pg`UPDATE volumes SET head_commit_id = ${blk[2]!}, commit_seq = 3, sync_mode = 'drive', gateway_host_id = ${hostId},
            storage_config_fingerprint = ${FP} WHERE id = ${vol.id}`;
  const mt = (h: number) => now - h * 3600_000;
  trees.set(blk[0]!, new Map([['a.txt', { body: 'zero', mtime: mt(3) }]]));
  trees.set(blk[1]!, new Map([['a.txt', { body: 'block one', mtime: mt(2) }], ['d/b.txt', { body: 'b'.repeat(70_000), mtime: mt(2) }]]));
  trees.set(blk[2]!, new Map([['a.txt', { body: 'block two', mtime: mt(1) }], ['d/b.txt', { body: 'b'.repeat(70_000), mtime: mt(2) }]]));

  // new versions after the move: each files API write is one as it lands,
  // as a block write is a commit, so the settle pass has none left to make
  __resetCheckpointsForTests();
  const deps = { batch: sfsMeterBatch, history: sfsHistory, live: async () => [] as string[], changes: sfsChanges };
  expect((await put(a, vol.id, '/a.txt', 'one')).status).toBe(201);
  expect((await put(a, vol.id, '/a.txt', 'two')).status).toBe(201);
  expect((await put(a, vol.id, '/c.txt', 'new')).status).toBe(201);
  const t0 = Date.now();
  await runSharedfsCheckpoints(t0, deps);
  expect((await runSharedfsCheckpoints(t0 + 11_000, deps)).versioned).toBe(0);

  // one timeline: shared (newest first), then the block commits
  const h = await (await a.request(`/v1/volumes/${vol.id}/commits?limit=100`)).json() as any;
  const ids = h.commits.map((c: any) => c.id);
  expect(ids.length).toBe(6);
  expect(ids.slice(3)).toEqual([blk[2], blk[1], blk[0]]);
  expect(ids[0]).toMatch(/^[0-9a-f]{20}$/);
  expect(h.commits[2].parent_id).toBe(blk[2]); // the oldest shared commit follows the drive's last
  expect(h.commits.slice(0, 3).map((c: any) => c.kind)).toEqual(['api', 'api', 'api']);
  // each version counts what it changed (CompanyOS's "changes")
  for (const c of h.commits.slice(0, 3)) expect(c.stats).toMatchObject({ changed_paths: 1, deleted_paths: 0 });
  expect(h.commits[0].author.kind).toBe('api_key'); // CompanyOS: an edit by the drive
  expect(h.commits[4].kind).toBe('merge');
  const times = h.commits.map((c: any) => Date.parse(c.created_at));
  expect([...times].sort((x, y) => y - x)).toEqual(times); // newest first throughout
  expect(h.next_cursor).toBeNull();

  // paging one at a time walks the same timeline across the boundary
  const walked: string[] = [];
  let cur: string | null = null;
  for (let i = 0; i < 10; i++) {
    const p = await (await a.request(`/v1/volumes/${vol.id}/commits?limit=1${cur ? `&before=${cur}` : ''}`)).json() as any;
    walked.push(...p.commits.map((c: any) => c.id));
    cur = p.next_cursor;
    if (!cur) break;
  }
  expect(walked).toEqual(ids);

  // a block commit id still resolves; an unknown one is a 404
  const c1 = await (await a.request(`/v1/volumes/${vol.id}/commits/${blk[1]}`)).json() as any;
  expect(c1.id).toBe(blk[1]);
  expect(c1.parent_id).toBe(blk[0]);
  expect((await a.request(`/v1/volumes/${vol.id}/commits/${newCommitId()}`)).status).toBe(404);
  // a shared commit's look-up names the drive's head as the oldest one's parent
  expect((await (await a.request(`/v1/volumes/${vol.id}/commits/${ids[2]}`)).json() as any).parent_id).toBe(blk[2]);

  // GET /v1/volumes/:v names the head stamp, which moves with each write
  const g1 = await (await a.request(`/v1/volumes/${vol.id}`)).json() as any;
  expect(g1.head_stamp).toMatch(/^[0-9a-f]{20}$/);
  expect(g1.head_stamp).toBe(ids[0]);
  await put(a, vol.id, '/moved.txt', 'x');
  const g2 = await (await a.request(`/v1/volumes/${vol.id}`)).json() as any;
  expect(g2.head_stamp > g1.head_stamp).toBe(true);
  expect((await a.request(`/v1/volumes/${vol.id}/files?path=/moved.txt`, { method: 'DELETE' })).status).toBe(200);

  // the shared commits read as before
  expect(await (await a.request(`/v1/volumes/${vol.id}/files/content?path=/a.txt&at=${ids[2]}`)).text()).toBe('one');
  expect(await (await a.request(`/v1/volumes/${vol.id}/files/content?path=/a.txt&at=${ids[1]}`)).text()).toBe('two');
  expect((await a.request(`/v1/volumes/${vol.id}/files/stat?path=/c.txt&at=${ids[1]}`)).status).toBe(404);

  // the block commits read as they did on the drive: list, stat and content at an old id
  const l1 = await (await a.request(`/v1/volumes/${vol.id}/files?path=/&recursive=true&at=${blk[1]}`)).json() as any;
  expect(l1.entries.map((e: any) => e.path).sort()).toEqual(['/a.txt', '/d', '/d/b.txt']);
  expect(l1.commit_id).toBe(blk[1]);
  expect(await (await a.request(`/v1/volumes/${vol.id}/files/content?path=/a.txt&at=${blk[1]}`)).text()).toBe('block one');
  const st = await (await a.request(`/v1/volumes/${vol.id}/files/stat?path=/a.txt&at=${blk[2]}`)).json() as any;
  expect(st.size).toBe(9);
  expect(st.commit_id).toBe(blk[2]);
  // CompanyOS's artifact history: stat a file at every listed commit
  for (const c of h.commits) expect((await a.request(`/v1/volumes/${vol.id}/files/stat?path=/a.txt&at=${c.id}`)).status).toBe(200);

  // restore to a block commit: that tree, written into the shared volume, as a restore commit
  expect((await put(a, vol.id, '/d/new-after-move.txt', 'made on the shared side')).status).toBe(201);
  const r0 = await a.request(`/v1/volumes/${vol.id}/restore`, json({ to: blk[0] }));
  expect(r0.status).toBe(200);
  const rc = await r0.json() as any;
  expect(rc.kind).toBe('restore');
  expect(rc.restore.removed).toBeGreaterThan(0);
  const now0 = await (await a.request(`/v1/volumes/${vol.id}/files?path=/&recursive=true`)).json() as any;
  expect(now0.entries.map((e: any) => e.path)).toEqual(['/a.txt']);
  expect(await (await a.request(`/v1/volumes/${vol.id}/files/content?path=/a.txt`)).text()).toBe('zero');
  // ... and back to the newest shared version
  expect((await a.request(`/v1/volumes/${vol.id}/restore`, json({ to: ids[0] }))).status).toBe(200);
  expect(await (await a.request(`/v1/volumes/${vol.id}/files/content?path=/a.txt`)).text()).toBe('two');
  // the history holds both restores, newest first, then the rest as before
  const h2 = await (await a.request(`/v1/volumes/${vol.id}/commits?limit=100`)).json() as any;
  expect(h2.commits[0].kind).toBe('restore');
  expect(h2.commits[0].stats.changed_paths + h2.commits[0].stats.deleted_paths).toBeGreaterThan(0);
  const back = h2.commits.find((c: any) => c.kind === 'restore' && c.id !== h2.commits[0].id);
  expect(back.stats.deleted_paths).toBeGreaterThan(0); // the restore to the drive's first commit removed files
  expect(h2.commits.slice(-3).map((c: any) => c.id)).toEqual([blk[2], blk[1], blk[0]]);
  // a path restore to a block commit is refused, not half done
  expect((await a.request(`/v1/volumes/${vol.id}/restore`, json({ to: blk[1], path: '/d' }))).status).toBe(422);
}, 120_000);

t('a volume made shared has no block history: its list is its shared commits alone', async () => {
  const a = await app();
  const vol = await (await a.request('/v1/volumes', json({ name: 'born-shared', type: 'sharedfs' }))).json() as any;
  await put(a, vol.id, '/x', 'x');
  await a.request(`/v1/volumes/${vol.id}/commit`, json({}));
  const h = await (await a.request(`/v1/volumes/${vol.id}/commits`)).json() as any;
  expect(h.commits.length).toBe(2); // the write, then the commit
  expect(h.commits[1].parent_id).toBeNull();
  expect((await a.request(`/v1/volumes/${vol.id}/commits/${newCommitId()}`)).status).toBe(404);
}, 60_000);

t('an idle drive converts end to end: same id, the size of a shared volume, a first version, one timeline', async () => {
  const a = await app();
  const { newVolumeId } = await import('./paths');
  const { convertDrive } = await import('./driveToShared');
  const { volLimits } = await import('../config');
  const id = newVolumeId();
  const c0 = newCommitId(), c1 = newCommitId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, gateway_host_id, vol_format, commit_seq, sync_mode, fs_type)
           VALUES (${id}, ${orgId}, 'idle-drive', 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${hostId}, 1, 2, 'drive', 'block')`;
  const now = Date.now();
  for (const [i, cid] of [c0, c1].entries()) {
    await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, parent_id, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, sub_path, created_at)
             VALUES (${cid}, ${id}, ${orgId}, ${i + 1}, ${i ? c0 : null}, true, ${i ? 'api' : 'init'}, ${i ? 'api_key' : 'system'},
                     ${sha(`ii${i}`)}, ${sha(`xx${i}`)}, 1073741824, true, '', ${new Date(now - (2 - i) * 3600_000)})`;
  }
  await pg`UPDATE volumes SET head_commit_id = ${c1} WHERE id = ${id}`;
  trees.set(c0, new Map());
  trees.set(c1, new Map([['notes/a.md', { body: '# a', mtime: now - 3600_000 }], ['big.bin', { body: 'z'.repeat(40 * 1024 * 1024 + 7), mtime: now - 3600_000 }]]));

  const o = await convertDrive(id, { log: () => {} });
  expect(o.result).toBe('converted');
  const [row] = await pg`SELECT fs_type, max_bytes, size_gb, head_commit_id FROM volumes WHERE id = ${id}`;
  expect(row.fs_type).toBe('sharedfs');
  expect(row.head_commit_id).toBe(c1); // the block head stays: the drive's history
  const gib = volLimits(orgId).volMaxGiB;
  expect(Number(row.max_bytes)).toBe(Math.max(1, gib) * 1024 ** 3); // a shared volume's size, never smaller
  expect(Number(row.size_gb)).toBe(Math.max(1, gib));

  // the files, read the shared way (a 40 MiB file crossed the 32 MiB read ranges)
  expect(await (await a.request(`/v1/volumes/${id}/files/content?path=/notes/a.md`)).text()).toBe('# a');
  const big = await (await a.request(`/v1/volumes/${id}/files/stat?path=/big.bin`)).json() as any;
  expect(big.size).toBe(40 * 1024 * 1024 + 7);

  // one timeline: the version taken at the flip (no changes), then the block commits
  const h = await (await a.request(`/v1/volumes/${id}/commits`)).json() as any;
  expect(h.commits.map((c: any) => c.id).slice(1)).toEqual([c1, c0]);
  expect(h.commits[0].stats).toMatchObject({ changed_paths: 0, deleted_paths: 0 });
  expect(h.commits[0].parent_id).toBe(c1);
  // and the old ids read
  expect(await (await a.request(`/v1/volumes/${id}/files/content?path=/notes/a.md&at=${c1}`)).text()).toBe('# a');
}, 180_000);

t('a volume given its own retention while it is moved stays block: the flip refuses it and puts it back', async () => {
  const { newVolumeId } = await import('./paths');
  const { convertDrive } = await import('./driveToShared');
  const id = newVolumeId();
  const c0 = newCommitId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, gateway_host_id, vol_format, commit_seq, sync_mode, fs_type)
           VALUES (${id}, ${orgId}, 'retention-mid-move', 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${hostId}, 1, 1, 'drive', 'block')`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, sub_path)
           VALUES (${c0}, ${id}, ${orgId}, 1, true, 'api', 'api_key', ${sha('rm0')}, ${sha('rx0')}, 1073741824, true, '')`;
  await pg`UPDATE volumes SET head_commit_id = ${c0} WHERE id = ${id}`;
  trees.set(c0, new Map([['cfg.json', { body: '{}', mtime: Date.now() - 3600_000 }]]));
  // The check passed with no setting; a PATCH lands while the move copies.
  onGatewayRequest = async () => { await pg`UPDATE volumes SET retention = '{"mode":"never_expire"}'::jsonb WHERE id = ${id}`; };
  const o = await convertDrive(id, { log: () => {} });
  expect(onGatewayRequest).toBeNull();
  expect(o).toMatchObject({ result: 'failed', step: 'flip' });
  expect(o.detail).toContain('own_retention: the volume was given its own retention meanwhile');
  const [row] = await pg`SELECT fs_type, retention FROM volumes WHERE id = ${id}`;
  expect(row).toEqual({ fs_type: 'block', retention: { mode: 'never_expire' } });
  // The copy ran (cfg.json), and no later run moves this volume: nothing of the copy stays in its shared namespace.
  expect(o.passes![0]!.files).toBe(1);
  expect(o.detail).toContain('own_retention: the shared copy is removed (1 root entry)');
  const { sfsFiles } = await import('./sharedfsFiles');
  expect((await sfsFiles.list(id, { path: '/', recursive: true, max: 100 })).entries).toEqual([]);
}, 180_000);

t('a move stopped at its copy: the copy stays for the next run, unless the volume has its own retention by then', async () => {
  const { newVolumeId } = await import('./paths');
  const { convertDrive } = await import('./driveToShared');
  const { sfsFiles } = await import('./sharedfsFiles');
  for (const [name, retention] of [['copy-kept', null], ['copy-removed', '{"mode":"window","days":30,"keep_last":200}']] as const) {
    const id = newVolumeId();
    const c0 = newCommitId();
    await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, gateway_host_id, vol_format, commit_seq, sync_mode, fs_type)
             VALUES (${id}, ${orgId}, ${name}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${hostId}, 1, 1, 'drive', 'block')`;
    await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, sub_path)
             VALUES (${c0}, ${id}, ${orgId}, 1, true, 'api', 'api_key', ${sha(`${name}0`)}, ${sha(`${name}x`)}, 1073741824, true, '')`;
    await pg`UPDATE volumes SET head_commit_id = ${c0} WHERE id = ${id}`;
    trees.set(c0, new Map([['cfg.json', { body: '{}', mtime: Date.now() - 3600_000 }]]));
    // A PATCH lands while the move copies; the copy then fails after its first pass.
    if (retention) onGatewayRequest = async () => { await pg`UPDATE volumes SET retention = ${retention}::jsonb WHERE id = ${id}`; };
    const o = await convertDrive(id, { log: () => {}, failAt: 'copy' });
    expect(onGatewayRequest).toBeNull();
    expect(o).toMatchObject({ result: 'failed', step: 'copy' });
    expect(o.passes![0]!.files).toBe(1);
    const left = (await sfsFiles.list(id, { path: '/', recursive: true, max: 100 })).entries.map((e) => e.path);
    if (retention) {
      expect(o.detail).toContain('own_retention: the shared copy is removed (1 root entry)');
      expect(left).toEqual([]);
    } else {
      expect(o.detail).not.toContain('shared copy');
      expect(left).toEqual(['/cfg.json']);
    }
    const [row] = await pg`SELECT fs_type FROM volumes WHERE id = ${id}`;
    expect(row!.fs_type).toBe('block');
  }
}, 180_000);

/** A drive in this org whose head is one commit holding `files` (path to body). */
async function driveOf(name: string, files: Array<[string, string]>): Promise<string> {
  const { newVolumeId } = await import('./paths');
  const id = newVolumeId();
  const c0 = newCommitId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, gateway_host_id, vol_format, commit_seq, sync_mode, fs_type)
           VALUES (${id}, ${orgId}, ${name}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${hostId}, 1, 1, 'drive', 'block')`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, sub_path)
           VALUES (${c0}, ${id}, ${orgId}, 1, true, 'api', 'api_key', ${sha(`${name}0`)}, ${sha(`${name}x`)}, 1073741824, true, '')`;
  await pg`UPDATE volumes SET head_commit_id = ${c0} WHERE id = ${id}`;
  const mtime = Date.now() - 3600_000;
  trees.set(c0, new Map(files.map(([p, body]) => [p, { body, mtime }])));
  return id;
}
const sharedPaths = async (id: string) => (await (await import('./sharedfsFiles')).sfsFiles.list(id, { path: '/', recursive: true, max: 5000 })).entries.map((e) => e.path).sort();

t('two moves of one volume: the second stops at the check while the first is past its copy, so nothing empties the copy the first flips onto', async () => {
  const { convertDrive } = await import('./driveToShared');
  const id = await driveOf('two-moves', [['cfg.json', '{"a":1}']]);
  let second: any = null;
  // The reviewer's sequence: A is past its copy; a PATCH gives the volume a
  // retention; B starts; the PATCH is undone; A flips.
  const a = await convertDrive(id, {
    log: () => {},
    beforeFlip: async () => {
      await pg`UPDATE volumes SET retention = '{"mode":"never_expire"}'::jsonb WHERE id = ${id}`;
      second = await convertDrive(id, { log: () => {} });
      await pg`UPDATE volumes SET retention = NULL WHERE id = ${id}`;
    },
  });
  expect(second).toMatchObject({ volumeId: id, result: 'busy', step: 'check', detail: 'another run is moving it' });
  expect(a.result).toBe('converted');
  expect(await sharedPaths(id)).toEqual(['/cfg.json']);
  const a2 = await app();
  expect(await (await a2.request(`/v1/volumes/${id}/files/content?path=/cfg.json`)).text()).toBe('{"a":1}');
  // Both runs let go of the lease.
  expect((await pg`SELECT count(*)::int AS n FROM leader_lease WHERE scope = ${`drive-to-shared:${id}`}`)[0]!.n).toBe(0);
}, 180_000);

t('a move whose lease lapsed while another move of the volume emptied the copy does not flip: the volume stays block and keeps its drive', async () => {
  const { convertDrive } = await import('./driveToShared');
  const id = await driveOf('lease-lapsed', [['cfg.json', '{"b":2}']]);
  const [before] = await pg`SELECT head_commit_id FROM volumes WHERE id = ${id}`;
  let second: any = null;
  const a = await convertDrive(id, {
    log: () => {},
    beforeFlip: async () => {
      // A stalled past its lease's TTL: B may claim the volume.
      await pg`UPDATE leader_lease SET expires_at = now() - interval '1 second' WHERE scope = ${`drive-to-shared:${id}`}`;
      // B passes its check, then a PATCH gives the volume a retention while B copies; B's copy stops and empties the namespace.
      onGatewayRequest = async () => { await pg`UPDATE volumes SET retention = '{"mode":"never_expire"}'::jsonb WHERE id = ${id}`; };
      second = await convertDrive(id, { log: () => {}, failAt: 'copy' });
      // The PATCH is undone before A flips.
      await pg`UPDATE volumes SET retention = NULL WHERE id = ${id}`;
    },
  });
  expect(second).toMatchObject({ result: 'failed', step: 'copy' });
  expect(second.detail).toContain('own_retention: the shared copy is removed (1 root entry)');
  expect(a).toMatchObject({ result: 'failed', step: 'flip' });
  expect(a.detail).toContain('this run no longer holds the move lease');
  const [row] = await pg`SELECT fs_type, head_commit_id FROM volumes WHERE id = ${id}`;
  expect(row).toEqual({ fs_type: 'block', head_commit_id: before!.head_commit_id });
}, 180_000);

t('a move that lost its lease to another move does not empty the copy when it stops, even for a volume with its own retention', async () => {
  const { convertDrive } = await import('./driveToShared');
  const id = await driveOf('lease-taken', [['cfg.json', '{"d":4}']]);
  const scope = `drive-to-shared:${id}`;
  const a = await convertDrive(id, {
    log: () => {},
    beforeFlip: async () => {
      // Another move claimed the volume (A stalled past the TTL), and a PATCH gave it a retention.
      await pg`UPDATE leader_lease SET holder = 'another-move', expires_at = now() + interval '10 minutes' WHERE scope = ${scope}`;
      await pg`UPDATE volumes SET retention = '{"mode":"never_expire"}'::jsonb WHERE id = ${id}`;
    },
  });
  await pg`DELETE FROM leader_lease WHERE scope = ${scope}`;
  expect(a).toMatchObject({ result: 'failed', step: 'flip' });
  expect(a.detail).toContain('own_retention: the shared copy is NOT removed (this run no longer holds the move lease)');
  expect(await sharedPaths(id)).toEqual(['/cfg.json']);
}, 180_000);

t('a move whose shared copy changed after the final pass does not flip: the volume stays block', async () => {
  const { convertDrive } = await import('./driveToShared');
  const { sfsFiles } = await import('./sharedfsFiles');
  const id = await driveOf('copy-changed', [['cfg.json', '{"c":3}'], ['keep.txt', 'k']]);
  const a = await convertDrive(id, { log: () => {}, beforeFlip: async () => { await sfsFiles.remove(id, '/cfg.json', false); } });
  expect(a).toMatchObject({ result: 'failed', step: 'flip' });
  expect(a.detail).toContain('the shared copy changed after the final pass');
  expect((await pg`SELECT fs_type FROM volumes WHERE id = ${id}`)[0]!.fs_type).toBe('block');
}, 180_000);

t('a stopped move empties the whole shared copy of a volume with its own retention, past one listing page', async () => {
  const { convertDrive } = await import('./driveToShared');
  // 1,005 root entries: the file API lists 1,000 per page.
  const files = Array.from({ length: 1005 }, (_, i) => [`f${String(i).padStart(4, '0')}`, ''] as [string, string]);
  const id = await driveOf('many-roots', files);
  onGatewayRequest = async () => { await pg`UPDATE volumes SET retention = '{"mode":"window","days":30,"keep_last":200}'::jsonb WHERE id = ${id}`; };
  const o = await convertDrive(id, { log: () => {}, failAt: 'copy', parallel: 16 });
  expect(o).toMatchObject({ result: 'failed', step: 'copy' });
  expect(o.passes![0]!.files).toBe(1005);
  expect(o.detail).toContain('own_retention: the shared copy is removed (1005 root entries)');
  expect(await sharedPaths(id)).toEqual([]);
}, 180_000);

t('a stopped move whose removes fail in part says how many it removed, how many failed and how many remain', async () => {
  const { convertDrive } = await import('./driveToShared');
  const { sfsFiles } = await import('./sharedfsFiles');
  const id = await driveOf('part-removed', [['a', '1'], ['b', '2'], ['c', '3'], ['d', '4']]);
  onGatewayRequest = async () => { await pg`UPDATE volumes SET retention = '{"mode":"never_expire"}'::jsonb WHERE id = ${id}`; };
  const remove = sfsFiles.remove;
  sfsFiles.remove = (vol, path, recursive) => (vol === id && (path === '/b' || path === '/d') ? Promise.reject(new Error('refused (test)')) : remove(vol, path, recursive));
  let o: any;
  try { o = await convertDrive(id, { log: () => {}, failAt: 'copy' }); } finally { sfsFiles.remove = remove; }
  expect(o).toMatchObject({ result: 'failed', step: 'copy' });
  expect(o.detail).toMatch(/own_retention: the shared copy is NOT fully removed: 2 root entries removed, 2 failed, 2 remain \(\/[bd]: refused \(test\)\)/);
  expect(await sharedPaths(id)).toEqual(['/b', '/d']);
}, 180_000);

t('a stop whose retention read fails keeps its outcome: the real step, its detail and "retention not checked"', async () => {
  const { convertDrive } = await import('./driveToShared');
  const { db } = await import('../db/client');
  const id = await driveOf('read-fails', [['cfg.json', '{}']]);
  const text = (q: any) => (q?.queryChunks ?? []).map((c: any) => (Array.isArray(c?.value) ? c.value.join('') : '')).join('');
  const execute = db.execute;
  (db as any).execute = (q: any) => (text(q).includes('SELECT fs_type, retention FROM volumes') ? Promise.reject(new Error('connection lost (test)')) : execute.call(db, q));
  let o: any;
  try { o = await convertDrive(id, { log: () => {}, failAt: 'copy' }); } finally { (db as any).execute = execute; }
  expect(o).toMatchObject({ result: 'failed', step: 'copy' });
  expect(o.detail).toBe('forced failure after the first pass (failAt copy); retention not checked (connection lost (test))');
  expect((await pg`SELECT fs_type FROM volumes WHERE id = ${id}`)[0]!.fs_type).toBe('block');
}, 180_000);
