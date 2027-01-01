// A drive moved onto a shared volume keeps its history, through the routes
// CompanyOS calls: one timeline (the shared commits, then the drive's block
// commits), paging across the two, a block commit id that still resolves,
// and new versions as the volume is written (vol/sharedfsCheckpoint.ts).
// Reads and restores at a block commit go to a stand-in block gateway.
// A move that stops after its copy leaves the copy for the next run, unless
// the volume has its own retention by then: no run moves it, so the copy is
// removed.
import { afterAll, beforeAll, expect, spyOn } from 'bun:test';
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
    out.push({ path: `/${p}`, type: 'file', size: Buffer.byteLength(f.body), mtime: f.mtime, mode: 0o100644, nlink: 1, version: `v-${p}-${f.mtime}` });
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
    if (u.pathname.startsWith('/v1/vsock-rpc/')) { // a guest of this host: whatever it is asked works
      const reply = Buffer.from(JSON.stringify({ ok: true, exit_code: 0 }));
      const length = Buffer.alloc(4);
      length.writeUInt32BE(reply.length);
      return new Response(Buffer.concat([length, reply]));
    }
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
const { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } = await import('../test/factories');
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
    await pg`DELETE FROM volume_mounts WHERE org_id = ${orgId}`;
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
  const { volumesRoute, sandboxVolumesRoute } = await import('../api/volumes');
  const { sandboxesRoute } = await import('../api/sandboxes');
  const a = new Hono();
  a.use('*', async (c: any, next: any) => { c.set('auth', { orgId, apiKeyId: null, userId: `usr_${orgId}`, role: 'org', scopes: ['*'] }); await next(); });
  a.route('/v1/volumes', volumesRoute);
  a.route('/v1/sandboxes', sandboxVolumesRoute);
  a.route('/v1/sandboxes', sandboxesRoute);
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
  // The successor reconciles the fence before removing the copy. The
  // stale run must refuse the flip even if the empty tree has no head.
  expect(a).toMatchObject({ result: 'failed', step: 'flip' });
  expect(a.detail).toContain('this run no longer holds the move lease');
  expect(await sharedPaths(id)).toEqual([]);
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
  expect(a.detail).toContain('own_retention: the shared copy is NOT removed (this run no longer holds the move lease: a renew found it expired, released or held by another run)');
  expect(a.detail).toContain('recovery pending: lost move lease before recovery');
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

t('a move whose shared copy only saw the store stamp move after the final pass still flips', async () => {
  // On a PostgreSQL store every commit to ANY volume takes the next group stamp, so a copy's head stamp moves with
  // nothing written to it (release gate 861bcd04b, 2026-12-06, refused exactly that). This metad keeps per-volume
  // stamps, so the move is made by hand: after the final pass the copy's head reads as a later stamp, taken from a
  // write to another volume, and the copy's own log says nothing changed between the two.
  const { convertDrive } = await import('./driveToShared');
  const { sfsFiles } = await import('./sharedfsFiles');
  const id = await driveOf('stamp-moved', [['cfg.json', '{"s":1}']]);
  const other = await driveOf('stamp-mover', [['x.txt', 'x']]);
  expect((await convertDrive(other, { log: () => {} })).result).toBe('converted');
  const realHead = sfsFiles.head;
  let later: string | null = null;
  try {
    const a = await convertDrive(id, {
      log: () => {},
      beforeFlip: async () => {
        await sfsFiles.put(other, '/y.txt', new TextEncoder().encode('y'), { mkdirs: true });
        later = await realHead.call(sfsFiles, other);
        (sfsFiles as any).head = async (v: string) => (v === id ? later : realHead.call(sfsFiles, v));
      },
    });
    expect(later).not.toBeNull();
    expect(a.result).toBe('converted');
  } finally {
    (sfsFiles as any).head = realHead;
  }
  expect((await pg`SELECT fs_type FROM volumes WHERE id = ${id}`)[0]!.fs_type).toBe('sharedfs');
  expect(await sharedPaths(id)).toEqual(['/cfg.json']);
}, 180_000);

t('a stopped move empties the whole shared copy of a volume with its own retention, past one listing page', async () => {
  const { convertDrive, __setEmptyPageForTests } = await import('./driveToShared');
  // 7 root entries listed 3 per page: three pages. (With the real 1,000-entry
  // page this needed 1,005 entries, ~2,000 file API requests, and the test
  // metad then ran out of local ports on a busy Mac: connect EADDRNOTAVAIL.)
  const files = Array.from({ length: 7 }, (_, i) => [`f${i}`, ''] as [string, string]);
  const id = await driveOf('many-roots', files);
  onGatewayRequest = async () => { await pg`UPDATE volumes SET retention = '{"mode":"window","days":30,"keep_last":200}'::jsonb WHERE id = ${id}`; };
  __setEmptyPageForTests(3);
  let o: any;
  try { o = await convertDrive(id, { log: () => {}, failAt: 'copy' }); } finally { __setEmptyPageForTests(1000); }
  expect(o).toMatchObject({ result: 'failed', step: 'copy' });
  expect(o.passes![0]!.files).toBe(7);
  expect(o.detail).toContain('own_retention: the shared copy is removed (7 root entries)');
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

// ── a lost move lease stays lost ──────────────────────────────────────────

const leaseRows = async (id: string) => await pg`SELECT holder FROM leader_lease WHERE scope = ${`drive-to-shared:${id}`}` as unknown as Array<{ holder: string }>;

dbTest('a move lease that lapsed and was claimed and released by another move is never renewed: the row stays gone', async () => {
  const { claimMoveLease } = await import('./driveToShared');
  const id = `vol_leaselost${Date.now().toString(36)}`;
  const a = (await claimMoveLease(id))!;
  expect(await a.renew()).toBe(true);
  expect(a.lost()).toBeNull();
  // A stalled past its TTL; B claims the volume and releases it.
  await pg`UPDATE leader_lease SET expires_at = now() - interval '1 second' WHERE scope = ${`drive-to-shared:${id}`}`;
  const b = (await claimMoveLease(id))!;
  expect(b).not.toBeNull();
  await b.release();
  // A's renew (the timer's call) finds no live row of its own and creates none.
  expect(await a.renew()).toBe(false);
  expect(await leaseRows(id)).toEqual([]);
  expect(a.lost()).toBe('a renew found it expired, released or held by another run');
  await a.release();
}, 60_000);

dbTest('a move lease whose row lapsed is not renewed, though nobody claimed the volume meanwhile', async () => {
  const { claimMoveLease } = await import('./driveToShared');
  const id = `vol_leaselapse${Date.now().toString(36)}`;
  const a = (await claimMoveLease(id))!;
  await pg`UPDATE leader_lease SET expires_at = now() - interval '1 second' WHERE scope = ${`drive-to-shared:${id}`}`;
  expect(await a.renew()).toBe(false);
  expect((await pg`SELECT expires_at < now() AS lapsed FROM leader_lease WHERE scope = ${`drive-to-shared:${id}`}`)[0]!.lapsed).toBe(true);
  await a.release();
}, 60_000);

dbTest('a renew that lands after release() does not re-create the move lease: the next move claims the volume at once', async () => {
  const { claimMoveLease } = await import('./driveToShared');
  const id = `vol_leaserel${Date.now().toString(36)}`;
  const a = (await claimMoveLease(id))!;
  await a.release();
  // The timer's renew, sent before the release, reaches the database after its DELETE.
  expect(await a.renew()).toBe(false);
  expect(await leaseRows(id)).toEqual([]);
  const b = await claimMoveLease(id);
  expect(b).not.toBeNull();
  await b!.release();
}, 60_000);

dbTest('a move lease whose renews fail for a whole TTL is lost by the run\'s own clock, with the database error', async () => {
  const { claimMoveLease } = await import('./driveToShared');
  const { db } = await import('../db/client');
  const id = `vol_leaseclock${Date.now().toString(36)}`;
  let now = 0;
  const a = (await claimMoveLease(id, { clock: () => now }))!;
  const execute = db.execute;
  (db as any).execute = (q: any) => Promise.reject(new Error('connection lost (test)'));
  try {
    now = 30_000;
    await expect(a.renew()).rejects.toThrow('connection lost (test)');
    // Counted lost 120 s before the row can lapse (renew sent at 0, row until 600 s): not at 479.999 s, at 480 s.
    now = 479_999;
    expect(a.lost()).toBeNull();
    now = 480_000;
    expect(a.lost()).toBe('not renewed for 480 s, 120 s before the row lapses (connection lost (test))');
  } finally { (db as any).execute = execute; }
  // Its row is still there and its own, but the run gave it up: no renew, no write.
  expect(await a.renew()).toBe(false);
  expect((await leaseRows(id)).map((r) => r.holder)).toEqual([a.holder]);
  await a.release();
}, 60_000);

t('a move whose lease lapsed before its final pass, while another move emptied the copy, never flips: block, its drive head, every file', async () => {
  const { convertDrive } = await import('./driveToShared');
  // renewed: A's renew timer fires after B released the volume (probe r6-2); not renewed: it has not fired yet.
  for (const renewed of [true, false]) {
    const id = await driveOf(`lapse-final-${renewed}`, [['cfg.json', '{"p":1}'], ['data.txt', 'precious']]);
    const scope = `drive-to-shared:${id}`;
    const [before] = await pg`SELECT head_commit_id FROM volumes WHERE id = ${id}`;
    let lease: any = null;
    let second: any = null;
    let renewal = null as boolean | null;
    const a = await convertDrive(id, {
      log: () => {},
      onLease: (l) => { lease = l; },
      beforeFinal: async () => {
        await pg`UPDATE leader_lease SET expires_at = now() - interval '1 second' WHERE scope = ${scope}`;
        // B claims it; a PATCH gives it a retention while B copies; B stops and empties the copy.
        onGatewayRequest = async () => { await pg`UPDATE volumes SET retention = '{"mode":"never_expire"}'::jsonb WHERE id = ${id}`; };
        second = await convertDrive(id, { log: () => {}, failAt: 'copy' });
        await pg`UPDATE volumes SET retention = NULL WHERE id = ${id}`;
        if (renewed) renewal = await lease.renew();
      },
    });
    expect(second).toMatchObject({ result: 'failed', step: 'copy' });
    expect(second.detail).toContain('own_retention: the shared copy is removed (2 root entries)');
    if (renewed) {
      expect(renewal).toBe(false);
      expect(a).toMatchObject({ result: 'failed', step: 'final' });
    } else {
      expect(a).toMatchObject({ result: 'failed', step: 'flip' });
    }
    expect(a.detail).toContain('this run no longer holds the move lease');
    const [row] = await pg`SELECT fs_type, head_commit_id FROM volumes WHERE id = ${id}`;
    expect(row).toEqual({ fs_type: 'block', head_commit_id: before!.head_commit_id });
    // No data lost: the drive's head still holds every file.
    expect([...trees.get(before!.head_commit_id)!.entries()].map(([p, f]) => [p, f.body])).toEqual([['cfg.json', '{"p":1}'], ['data.txt', 'precious']]);
    expect(await leaseRows(id)).toEqual([]);
  }
}, 180_000);

t('a stopped move that stalls past its lease after reading the volume does not empty it: another move converted it meanwhile', async () => {
  const { convertDrive } = await import('./driveToShared');
  const id = await driveOf('leave-stall', [['cfg.json', '{"s":5}']]);
  let skew = 0;
  let second: any = null;
  onGatewayRequest = async () => { await pg`UPDATE volumes SET retention = '{"mode":"never_expire"}'::jsonb WHERE id = ${id}`; };
  const a = await convertDrive(id, {
    log: () => {},
    failAt: 'copy',
    clock: () => performance.now() + skew,
    afterLeaveRead: async () => {
      // A read block with a retention, then stalled past its TTL. Meanwhile
      // the PATCH is undone and B moves the volume, all of it.
      skew += 601_000;
      await pg`UPDATE leader_lease SET expires_at = now() - interval '1 second' WHERE scope = ${`drive-to-shared:${id}`}`;
      await pg`UPDATE volumes SET retention = NULL WHERE id = ${id}`;
      second = await convertDrive(id, { log: () => {} });
    },
  });
  expect(second).toMatchObject({ result: 'converted' });
  expect(a).toMatchObject({ result: 'failed', step: 'copy' });
  expect(a.detail).toContain('own_retention: the shared copy is NOT removed (this run no longer holds the move lease: not renewed for 480 s, 120 s before the row lapses)');
  expect((await pg`SELECT fs_type FROM volumes WHERE id = ${id}`)[0]!.fs_type).toBe('sharedfs');
  expect(await sharedPaths(id)).toEqual(['/cfg.json']);
  const a2 = await app();
  expect(await (await a2.request(`/v1/volumes/${id}/files/content?path=/cfg.json`)).text()).toBe('{"s":5}');
}, 180_000);

t('a move whose lease another move holds at the flip does not flip, though every earlier check passes', async () => {
  const { convertDrive } = await import('./driveToShared');
  const id = await driveOf('lease-held-at-flip', [['cfg.json', '{"e":6}']]);
  const scope = `drive-to-shared:${id}`;
  // A's own record still says held (no renew ran): only the flip's lease check sees the other holder.
  const a = await convertDrive(id, {
    log: () => {},
    beforeFlip: async () => { await pg`UPDATE leader_lease SET holder = 'another-move', expires_at = now() + interval '10 minutes' WHERE scope = ${scope}`; },
  });
  expect(a).toMatchObject({ result: 'failed', step: 'flip' });
  expect(a.detail).toContain('this run no longer holds the move lease');
  expect((await pg`SELECT fs_type FROM volumes WHERE id = ${id}`)[0]!.fs_type).toBe('block');
  // A's release left the other move's lease alone.
  expect((await leaseRows(id)).map((r) => r.holder)).toEqual(['another-move']);
  await pg`DELETE FROM leader_lease WHERE scope = ${scope}`;
}, 180_000);

t('the flip holds the move lease row locked to its commit: no other run can take the lease meanwhile', async () => {
  const { convertDrive } = await import('./driveToShared');
  const id = await driveOf('lease-locked-in-flip', [['cfg.json', '{"f":7}']]);
  let probe: unknown = 'not run';
  const a = await convertDrive(id, {
    log: () => {},
    inFlip: async () => {
      probe = await pg`SELECT holder FROM leader_lease WHERE scope = ${`drive-to-shared:${id}`} FOR UPDATE NOWAIT`.then(() => 'free', (e: any) => e?.code);
    },
  });
  expect(probe).toBe('55P03');
  expect(a.result).toBe('converted');
}, 180_000);

t('the flip reads the shared copy\'s head with neither the volume row nor the lease row locked', async () => {
  const { convertDrive } = await import('./driveToShared');
  const { sfsFiles } = await import('./sharedfsFiles');
  const id = await driveOf('head-unlocked', [['cfg.json', '{"g":8}']]);
  const locks: string[] = [];
  let armed = false;
  const head = sfsFiles.head;
  sfsFiles.head = async (vol: string) => {
    if (vol === id && armed) {
      locks.push(await pg`SELECT 1 FROM volumes WHERE id = ${id} FOR UPDATE NOWAIT`.then(() => 'volume free', (e: any) => `volume ${e?.code}`));
      locks.push(await pg`SELECT 1 FROM leader_lease WHERE scope = ${`drive-to-shared:${id}`} FOR UPDATE NOWAIT`.then(() => 'lease free', (e: any) => `lease ${e?.code}`));
    }
    return head(vol);
  };
  let a: any;
  try { a = await convertDrive(id, { log: () => {}, beforeFlip: async () => { armed = true; } }); } finally { sfsFiles.head = head; }
  expect(locks).toEqual(['volume free', 'lease free']);
  expect(a.result).toBe('converted');
}, 180_000);

t('a rollback of a volume that a move holds stops at the check, busy, and changes nothing', async () => {
  const { claimMoveLease, rollbackDrive } = await import('./driveToShared');
  const id = await driveOf('rollback-busy', [['cfg.json', '{}']]);
  await pg`UPDATE volumes SET fs_type = 'sharedfs' WHERE id = ${id}`;
  const move = (await claimMoveLease(id))!;
  let o: any;
  try { o = await rollbackDrive(id, { log: () => {} }); } finally { await move.release(); }
  expect(o).toMatchObject({ volumeId: id, result: 'busy', step: 'check', detail: 'another run is moving it' });
  expect((await pg`SELECT fs_type FROM volumes WHERE id = ${id}`)[0]!.fs_type).toBe('sharedfs');
}, 180_000);

t('what a lost host still sends of a one-writer mount is kept aside once its volume was shared and moved back, though its head never moved', async () => {
  const { convertDrive, rollbackDrive } = await import('./driveToShared');
  const { submitCommit } = await import('./commits');
  const { runRetention } = await import('./gc');
  const { holdAfterHostFailure } = await import('./optionalMounts');
  const { newMountId } = await import('./paths');
  const { SHAREDFS_SHARE_COLUMNS: share } = await import('./sharedfs');
  const { volLimits } = await import('../config');
  const size = volLimits(orgId).volNewGiB * 1024 ** 3;
  for (const path of ['/data', '/']) {
    // No files, and the size a new volume has: neither move writes a version, so the head says nothing.
    const id = await driveOf(path === '/' ? 'there-and-back-root' : 'there-and-back', []);
    await pg`UPDATE volume_commits SET size_bytes = ${size} WHERE volume_id = ${id}`;
    const head = (await pg`SELECT head_commit_id FROM volumes WHERE id = ${id}`)[0]!.head_commit_id as string;
    const ended = async (version: string | null, shared: string | null) => {
      const m = newMountId();
      await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, exclusive, generation, base_commit_id, mounted_commit_id, share_requested, share_effective, state, unmounted_at)
               VALUES (${m}, ${id}, ${orgId}, ${`sbx_${m}`}, ${hostId}, ${shared ? '/shared' : path}, ${!shared && path !== '/'}, 1, ${version}, ${version}, ${shared}, ${shared}, 'unmounted', now())`;
      return m;
    };
    const saveOf = async (mountId: string) => {
      const c = await submitCommit({ volumeId: id, commitId: newCommitId(), baseCommitId: head, imageSha: sha(`${mountId}i`), indexSha: sha('x'), sizeBytes: size, logicalBytes: 0, fileCount: 0,
        authorKind: 'sandbox', mountId, hostId, generation: 1 });
      const [v] = await pg`SELECT v.head_commit_id, j.error FROM volumes v LEFT JOIN volume_merge_jobs j ON j.side_commit_id = ${c.commitId} WHERE v.id = ${id}`;
      return v!.head_commit_id === c.commitId ? 'landed' : v!.head_commit_id === head ? v!.error : 'lost';
    };

    const before = await ended(head, null);
    expect(await convertDrive(id, { log: () => {} })).toMatchObject({ result: 'converted' });
    await ended(null, share.shareEffective); // had it as a shared one, and left it as it was
    expect(await rollbackDrive(id, { log: () => {} })).toMatchObject({ result: 'rolled_back' });
    expect((await pg`SELECT fs_type, head_commit_id FROM volumes WHERE id = ${id}`)[0]).toEqual({ fs_type: 'block', head_commit_id: head });
    // Neither a failure its host reports late nor the clean-up of ended mounts takes that back.
    expect(await holdAfterHostFailure(before, { code: 'attach_failed' })).toBe(false);
    await runRetention(Date.now(), async () => 0);
    expect(await saveOf(before), path).toContain('the volume has been a shared one since');
    // A one-writer mount of the volume as it is now is the last to have had it.
    expect(await saveOf(await ended(head, null)), path).toBe('landed');
  }
}, 180_000);

t('a move that loses its lease part way through a copy pass writes no further file', async () => {
  const { convertDrive } = await import('./driveToShared');
  const id = await driveOf('lost-mid-pass', [['a.txt', '1'], ['b.txt', '2'], ['c.txt', '3']]);
  let lease: any = null;
  // The pass's first gateway request (its listing): the lease lapses, B claims it, and A's timer records the loss.
  onGatewayRequest = async () => {
    await pg`UPDATE leader_lease SET holder = 'another-move', expires_at = now() + interval '10 minutes' WHERE scope = ${`drive-to-shared:${id}`}`;
    expect(await lease.renew()).toBe(false);
  };
  const a = await convertDrive(id, { log: () => {}, parallel: 1, onLease: (l) => { lease = l; } });
  await pg`DELETE FROM leader_lease WHERE scope = ${`drive-to-shared:${id}`}`;
  expect(a).toMatchObject({ result: 'failed', step: 'copy' });
  expect(a.detail).toContain('this run no longer holds the move lease');
  expect(await sharedPaths(id)).toEqual([]);
}, 180_000);

t('a move whose own clock says its lease went unrenewed for a TTL does not flip, though the row still names it', async () => {
  const { convertDrive } = await import('./driveToShared');
  const id = await driveOf('lapsed-by-clock', [['cfg.json', '{"h":9}']]);
  let skew = 0;
  const a = await convertDrive(id, { log: () => {}, clock: () => performance.now() + skew, beforeFlip: async () => { skew += 480_000; } });
  expect(a).toMatchObject({ result: 'failed', step: 'flip' });
  expect(a.detail).toContain('this run no longer holds the move lease (not renewed for 480 s, 120 s before the row lapses)');
  expect((await pg`SELECT fs_type FROM volumes WHERE id = ${id}`)[0]!.fs_type).toBe('block');
}, 180_000);

// ── a guarded write after the loss ─────────────────────────────────────────

t('a guarded put whose first attempt fails is not sent again once the lease is lost (probe r8-1)', async () => {
  const { convertDrive } = await import('./driveToShared');
  const { sfsFiles } = await import('./sharedfsFiles');
  const { VolConflict } = await import('./volConflict');
  const id = await driveOf('retry-after-loss', [['a.txt', 'A'], ['b.txt', 'B']]);
  let now = 0;
  let lease: any = null;
  const sent: string[] = [];
  const put = sfsFiles.put;
  sfsFiles.put = (async (vol: string, path: string, body: any, o: any) => {
    if (vol !== id) return put(vol, path, body, o);
    sent.push(`${path} lost=${lease?.lost() ? 'yes' : 'no'}`);
    // The first attempt fails with a 503 while the run stalls past its lease's limit.
    if (sent.length === 1) { now += 600_001; throw new VolConflict(503, 'unavailable', 'blip (test)'); }
    return put(vol, path, body, o);
  }) as any;
  let o: any;
  try { o = await convertDrive(id, { log: () => {}, parallel: 1, clock: () => now, onLease: (l) => { lease = l; } }); } finally { sfsFiles.put = put; }
  expect(sent).toEqual(['/a.txt lost=no']);
  expect(o).toMatchObject({ result: 'failed', step: 'copy' });
  expect(o.detail).toContain('this run no longer holds the move lease (not renewed for 480 s');
  expect(await sharedPaths(id)).toEqual([]);
}, 180_000);

t('a guarded put in flight is aborted when the run records the loss of its lease', async () => {
  const { convertDrive } = await import('./driveToShared');
  const { sfsFiles } = await import('./sharedfsFiles');
  const { VolConflict } = await import('./volConflict');
  const id = await driveOf('abort-in-flight', [['a.txt', 'A'], ['b.txt', 'B']]);
  let lease: any = null;
  const seen: string[] = [];
  const put = sfsFiles.put;
  sfsFiles.put = (async (vol: string, path: string, body: any, o: any) => {
    if (vol !== id) return put(vol, path, body, o);
    const signal: AbortSignal | undefined = o?.signal;
    if (!signal) { seen.push(`${path} no signal`); throw new VolConflict(400, 'bad_request', 'no signal (test)'); }
    // In flight: another run takes the volume, and the timer's renew records the loss.
    expect(signal.aborted).toBe(false);
    await pg`UPDATE leader_lease SET holder = 'another-move', expires_at = now() + interval '10 minutes' WHERE scope = ${`drive-to-shared:${id}`}`;
    expect(await lease.renew()).toBe(false);
    // Recording the loss aborts the signal at once (the client then aborts its fetch: the next test).
    seen.push(`${path} ${signal.aborted ? 'aborted' : 'not aborted'}`);
    throw new VolConflict(503, 'unavailable', 'the call was stopped by its caller');
  }) as any;
  let o: any;
  try { o = await convertDrive(id, { log: () => {}, parallel: 1, onLease: (l) => { lease = l; } }); } finally { sfsFiles.put = put; }
  await pg`DELETE FROM leader_lease WHERE scope = ${`drive-to-shared:${id}`}`;
  expect(seen).toEqual(['/a.txt aborted']);
  expect(o).toMatchObject({ result: 'failed', step: 'copy' });
  expect(o.detail).toContain('this run no longer holds the move lease (a renew found it expired, released or held by another run)');
}, 180_000);

t('a loss recorded between two removes of a stopped move\'s copy stops the removes after it, though the file API took no signal', async () => {
  const { convertDrive } = await import('./driveToShared');
  const { sfsFiles } = await import('./sharedfsFiles');
  const id = await driveOf('loss-between-removes', Array.from({ length: 7 }, (_, i) => [`r${i}`, `${i}`] as [string, string]));
  let lease: any = null;
  let calls = 0;
  let recorded: () => void = () => {};
  const lossRecorded = new Promise<void>((r) => { recorded = r; });
  onGatewayRequest = async () => { await pg`UPDATE volumes SET retention = '{"mode":"never_expire"}'::jsonb WHERE id = ${id}`; };
  const remove = sfsFiles.remove;
  // A remove that ignores the caller's signal (a request metad already has in
  // full). The first one records the loss; the 3 sent beside it complete after that.
  sfsFiles.remove = (async (vol: string, path: string, recursive: boolean) => {
    if (vol === id && ++calls === 1) {
      await pg`UPDATE leader_lease SET holder = 'another-move', expires_at = now() + interval '10 minutes' WHERE scope = ${`drive-to-shared:${id}`}`;
      expect(await lease.renew()).toBe(false);
      recorded();
    } else if (vol === id) await lossRecorded;
    return remove(vol, path, recursive);
  }) as any;
  let o: any;
  try { o = await convertDrive(id, { log: () => {}, failAt: 'copy', onLease: (l) => { lease = l; } }); } finally { sfsFiles.remove = remove; }
  await pg`DELETE FROM leader_lease WHERE scope = ${`drive-to-shared:${id}`}`;
  expect(o).toMatchObject({ result: 'failed', step: 'copy' });
  expect(o.detail).toContain('stopped: this run no longer holds the move lease');
  // 4 removes run at once: the 3 that start after the loss send nothing.
  expect(calls).toBe(4);
  expect((await sharedPaths(id)).length).toBe(3);
}, 180_000);

const leaseText = (q: any) => (q?.queryChunks ?? []).map((c: any) => (Array.isArray(c?.value) ? c.value.join('') : '')).join('').includes('leader_lease');

dbTest('a lease claimed by a slow request lives from the time it was sent, not the time the answer came', async () => {
  const { claimMoveLease } = await import('./driveToShared');
  const { db } = await import('../db/client');
  const id = `vol_leaseslowclaim${Date.now().toString(36)}`;
  let now = 0;
  const execute = db.execute;
  // The claim's request takes 200 s: the row lives until 600 s after it was sent.
  (db as any).execute = (q: any) => { if (leaseText(q)) now += 200_000; return execute.call(db, q); };
  let a: any;
  try { a = (await claimMoveLease(id, { clock: () => now }))!; } finally { (db as any).execute = execute; }
  now = 479_999;
  expect(a.lost()).toBeNull();
  now = 480_000;
  expect(a.lost()).toContain('not renewed for 480 s');
  await a.release();
}, 60_000);

dbTest('a renew answered slowly extends the lease from the time it was sent, not the time the answer came (mutation Y3)', async () => {
  const { claimMoveLease } = await import('./driveToShared');
  const { db } = await import('../db/client');
  const id = `vol_leaseslowrenew${Date.now().toString(36)}`;
  let now = 0;
  const a = (await claimMoveLease(id, { clock: () => now }))!;
  const execute = db.execute;
  now = 100_000;
  // Sent at 100 s, answered at 300 s: the row now lives until 700 s, so the run counts it lost at 580 s.
  (db as any).execute = (q: any) => { if (leaseText(q)) now += 200_000; return execute.call(db, q); };
  try { expect(await a.renew()).toBe(true); } finally { (db as any).execute = execute; }
  now = 579_999;
  expect(a.lost()).toBeNull();
  now = 580_000;
  expect(a.lost()).toContain('not renewed for 480 s');
  await a.release();
}, 60_000);

t('a move that loses its lease during the copy pass\'s removes aborts the remove in flight and sends no other (mutations Y1b, Y1c)', async () => {
  const { convertDrive } = await import('./driveToShared');
  const { sfsFiles } = await import('./sharedfsFiles');
  const id = await driveOf('loss-in-copy-removes', [['keep.txt', 'k']]);
  // What an earlier run left in the shared copy: the first pass removes it.
  for (const n of ['old1', 'old2', 'old3']) await sfsFiles.put(id, `/${n}`, new TextEncoder().encode(n));
  let lease: any = null;
  const seen: string[] = [];
  const remove = sfsFiles.remove;
  sfsFiles.remove = (async (vol: string, path: string, recursive: boolean, o?: any) => {
    if (vol !== id) return remove(vol, path, recursive, o);
    if (seen.length === 0) {
      // Another run takes the volume while the first remove is on its way.
      await pg`UPDATE leader_lease SET holder = 'another-move', expires_at = now() + interval '10 minutes' WHERE scope = ${`drive-to-shared:${id}`}`;
      expect(await lease.renew()).toBe(false);
    }
    seen.push(`${path} signal=${o?.signal ? (o.signal.aborted ? 'aborted' : 'live') : 'none'}`);
    return remove(vol, path, recursive, o);
  }) as any;
  let o: any;
  try { o = await convertDrive(id, { log: () => {}, parallel: 1, onLease: (l) => { lease = l; } }); } finally { sfsFiles.remove = remove; }
  await pg`DELETE FROM leader_lease WHERE scope = ${`drive-to-shared:${id}`}`;
  expect(seen).toHaveLength(1);
  expect(seen[0]).toEndWith('signal=aborted');
  expect(o).toMatchObject({ result: 'failed', step: 'copy' });
  expect(o.detail).toContain('this run no longer holds the move lease (a renew found it expired, released or held by another run)');
  expect(await sharedPaths(id)).toEqual(['/old1', '/old2', '/old3']);
}, 180_000);

t('an aborted call moves on to no other file API address and marks none down (mutation Y6)', async () => {
  const { sfsFiles, __setSharedfsFilesForTests } = await import('./sharedfsFiles');
  const id = await driveOf('abort-two-addresses', [['seed.txt', 's']]);
  await sfsFiles.put(id, '/seed.txt', new TextEncoder().encode('s'));
  let hits = 0;
  const second = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() { hits++; return new Response('second address (test)', { status: 500 }); } });
  __setSharedfsFilesForTests({ url: `${metad!.url},http://127.0.0.1:${second.port}`, token: metad!.token });
  try {
    const stop = new AbortController();
    stop.abort();
    expect(await sfsFiles.remove(id, '/seed.txt', false, { signal: stop.signal }).then(() => 'removed', (e: any) => e?.message)).toBe('the call was stopped by its caller');
    // The next call still goes to the first address: the abort did not mark it down.
    expect((await sfsFiles.stat(id, '/seed.txt')).entry.path).toBe('/seed.txt');
    expect(hits).toBe(0);
  } finally {
    __setSharedfsFilesForTests({ url: metad!.url, token: metad!.token });
    second.stop(true);
  }
}, 60_000);

t('a remove of a stopped move\'s copy that fails as the run loses its lease counts as stopped, not failed (mutation Y7)', async () => {
  const { convertDrive } = await import('./driveToShared');
  const { sfsFiles } = await import('./sharedfsFiles');
  const { VolConflict } = await import('./volConflict');
  const id = await driveOf('loss-in-failed-remove', [['only.txt', 'o']]);
  let lease: any = null;
  onGatewayRequest = async () => { await pg`UPDATE volumes SET retention = '{"mode":"never_expire"}'::jsonb WHERE id = ${id}`; };
  const remove = sfsFiles.remove;
  sfsFiles.remove = (async (vol: string, path: string, recursive: boolean, o?: any) => {
    if (vol !== id) return remove(vol, path, recursive, o);
    await pg`UPDATE leader_lease SET holder = 'another-move', expires_at = now() + interval '10 minutes' WHERE scope = ${`drive-to-shared:${id}`}`;
    expect(await lease.renew()).toBe(false);
    throw new VolConflict(409, 'conflict', 'refused (test)');
  }) as any;
  let o: any;
  try { o = await convertDrive(id, { log: () => {}, failAt: 'copy', onLease: (l) => { lease = l; } }); } finally { sfsFiles.remove = remove; }
  await pg`DELETE FROM leader_lease WHERE scope = ${`drive-to-shared:${id}`}`;
  expect(o).toMatchObject({ result: 'failed', step: 'copy' });
  expect(o.detail).toContain('0 root entries removed, 0 failed, 1 remain (stopped: this run no longer holds the move lease (a renew found it');
  expect(o.detail).not.toContain('refused (test)');
}, 180_000);

t('a guarded put that fails for good as the run loses its lease reports the lease, not the put\'s error (F3)', async () => {
  const { convertDrive } = await import('./driveToShared');
  const { sfsFiles } = await import('./sharedfsFiles');
  const { VolConflict } = await import('./volConflict');
  const id = await driveOf('loss-in-refused-put', [['a.txt', 'A']]);
  let lease: any = null;
  const put = sfsFiles.put;
  sfsFiles.put = (async (vol: string, path: string, body: any, o: any) => {
    if (vol !== id) return put(vol, path, body, o);
    await pg`UPDATE leader_lease SET holder = 'another-move', expires_at = now() + interval '10 minutes' WHERE scope = ${`drive-to-shared:${id}`}`;
    expect(await lease.renew()).toBe(false);
    throw new VolConflict(400, 'bad_request', 'refused (test)');
  }) as any;
  let o: any;
  try { o = await convertDrive(id, { log: () => {}, parallel: 1, onLease: (l) => { lease = l; } }); } finally { sfsFiles.put = put; }
  await pg`DELETE FROM leader_lease WHERE scope = ${`drive-to-shared:${id}`}`;
  expect(o).toMatchObject({ result: 'failed', step: 'copy' });
  expect(o.detail).toContain('this run no longer holds the move lease (a renew found it expired, released or held by another run)');
  expect(o.detail).not.toContain('refused (test)');
}, 180_000);

/** Polls `read` every 20 ms until `done` holds for what it returns or `ms` pass; returns the last value. */
async function settle<T>(read: () => Promise<T>, done: (x: T) => boolean, ms: number): Promise<T> {
  const until = performance.now() + ms;
  for (;;) {
    const x = await read();
    if (done(x) || performance.now() >= until) return x;
    await Bun.sleep(20);
  }
}

// Last in the file: a client that ignores the signal hangs this test until its timeout.
t('the file API client stops a put in flight when its caller aborts: metad keeps nothing of a put with a declared size, and of one without at most the bytes it received', async () => {
  const { sfsFiles } = await import('./sharedfsFiles');
  const id = await driveOf('client-abort', [['seed.txt', 's']]);
  await sfsFiles.put(id, '/seed.txt', new TextEncoder().encode('s'));
  const stop = new AbortController();
  // One chunk, then a body that never ends: the request is on the wire, not complete.
  const hanging = () => {
    let pulls = 0;
    let started: () => void = () => {};
    const inFlight = new Promise<void>((r) => { started = r; });
    const body = new ReadableStream<Uint8Array>({
      pull(ctl) { pulls++; if (pulls === 1) ctl.enqueue(new TextEncoder().encode('partial')); else { started(); return new Promise(() => {}); } },
    });
    return { body, inFlight };
  };
  const a = hanging();
  const b = hanging();
  const loose = sfsFiles.put(id, '/half.txt', a.body, { signal: stop.signal }).then(() => 'answered', (e: any) => e?.message);
  // As the copy pass sends a file: with its size.
  const sized = sfsFiles.put(id, '/sized.txt', b.body, { signal: stop.signal, size: 1000 }).then(() => 'answered', (e: any) => e?.message);
  await Promise.all([a.inFlight, b.inFlight]);
  stop.abort();
  expect(await loose).toBe('the call was stopped by its caller');
  expect(await sized).toBe('the call was stopped by its caller');
  // metad notices the closed request a few ms after the abort. It takes an
  // early end of the body as its end: a put without a size is published with
  // the bytes metad had received (all 7, or none when they were still in the
  // client's buffer). A file shows up at once and whole (a rename); when none
  // does within 2 s, metad kept none.
  const entryOf = (p: string) => () => sfsFiles.stat(id, p).then((r) => r.entry as any, () => null);
  const half = await settle(entryOf('/half.txt'), (e) => e !== null, 2_000);
  if (half) expect('partial'.startsWith(await (await sfsFiles.read(id, '/half.txt')).text())).toBe(true);
  // A declared size that the body does not reach: metad publishes nothing (400, its temporary file unlinked).
  expect(await settle(entryOf('/sized.txt'), (e) => e !== null, 2_000)).toBeNull();
  // An already aborted signal sends nothing.
  expect(await sfsFiles.remove(id, '/seed.txt', false, { signal: stop.signal }).then(() => 'removed', (e: any) => e?.message)).toBe('the call was stopped by its caller');
  expect((await sharedPaths(id)).filter((p) => p !== '/half.txt')).toEqual(['/seed.txt']);
}, 180_000);

// ── mounts that meet a change of the volume's type ──────────────────────────

type Box = { id: string; attach(vol: string, path: string): Promise<Response>; mount(vol: string, m: { state: string; retry_at?: Date; path?: string; required?: boolean }): Promise<string> };
/** Runs `f` with a maker of sandboxes (running ones) whose guests mount shared volumes, on a host that does what it is asked. */
async function withBoxes(f: (box: (state?: string) => Promise<Box>) => Promise<void>) {
  const { newMountId } = await import('./paths');
  const a = await app();
  const tpl = await makeTemplate(pg);
  await pg`UPDATE templates SET guest_caps = '["vol","vol1.nodefs"]'::jsonb WHERE id = ${tpl}`;
  await pg`UPDATE hosts SET vol_v = 5, cpu_total = 64, ram_total_mb = 262144, disk_total_gb = 2000,
            metadata = metadata || '{"cpu_used_pct":1,"mem_used_pct":1}'::jsonb WHERE id = ${hostId}`;
  let on = true;
  const host = (async () => {
    for (; on; await Bun.sleep(20)) {
      for (const c of await pg`SELECT id, op FROM host_commands WHERE host_id = ${hostId} AND status = 'pending'`) {
        if (/unmount$|detach$/.test(c.op)) await pg`UPDATE volume_mounts SET state = 'unmounted', unmounted_at = now() WHERE command_id = ${c.id}`;
        else await pg`UPDATE volume_mounts SET state = 'mounted' WHERE command_id = ${c.id}`;
        await pg`UPDATE host_commands SET status = 'done', result = '{}'::jsonb, finished_at = now() WHERE id = ${c.id}`;
      }
    }
  })();
  try {
    await f(async (state) => {
      const id = await makeSandbox(pg, { orgId, templateId: tpl, hostId }, { state });
      return {
        id,
        attach: async (vol, path) => a.request(`/v1/sandboxes/${id}/volumes/${encodeURIComponent(path)}`, json({ volume: vol })),
        async mount(vol, m) {
          const mountId = newMountId();
          const waits = m.retry_at !== undefined;
          await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, state, required, retry_at, error_detail, share_requested, share_effective, base_commit_id, mounted_commit_id)
                   SELECT ${mountId}, v.id, v.org_id, ${id}, ${hostId}, ${m.path ?? '/data'}, 1, ${m.state}, ${m.required ?? !waits}, ${m.retry_at ?? null}, '{"request":{}}'::jsonb,
                     s.share, s.share, CASE WHEN s.share IS NULL THEN v.head_commit_id END, CASE WHEN s.share IS NULL THEN v.head_commit_id END
                     FROM volumes v, LATERAL (SELECT CASE WHEN v.fs_type = 'sharedfs' THEN 'node' END AS share) s WHERE v.id = ${vol}`;
          return mountId;
        },
      };
    });
  } finally {
    on = false;
    await host;
    await pg`DELETE FROM volume_mounts WHERE org_id = ${orgId}`;
    await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${orgId}`;
    await pg`DELETE FROM templates WHERE id = ${tpl}`;
  }
}
/** Until `n` transactions of this database wait for a lock another one holds. */
async function waiting(n = 1) {
  for (let i = 0; i < 500; i++) {
    const [w] = await pg`SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()`;
    if (w!.n >= n) return;
    await Bun.sleep(10);
  }
  throw new Error(`nothing waits for a lock (${n} wanted)`);
}
/** The volume's type and its live mounts: a device of its own ('private') or the shared one ('shared'). */
async function typeAndMounts(vol: string) {
  const [v] = await pg`SELECT fs_type FROM volumes WHERE id = ${vol}`;
  const rows = await pg`SELECT share_effective, retry_at FROM volume_mounts WHERE volume_id = ${vol} AND unmounted_at IS NULL`;
  return [v!.fs_type, ...rows.map((r) => (r.retry_at ? 'waits' : r.share_effective === 'node' ? 'shared' : 'private')).sort()];
}
/** A drive with no files, of the size a new volume has: a move back to block has nothing to write. */
async function emptyDrive(name: string) {
  const { volLimits } = await import('../config');
  const vol = await driveOf(name, []);
  await pg`UPDATE volume_commits SET size_bytes = ${volLimits(orgId).volNewGiB * 1024 ** 3} WHERE volume_id = ${vol}`;
  return vol;
}
const quiet = { log: () => {} };

t('a mount prepared before its volume was made shared, or block again, is refused: nobody writes to the side that was given up', async () => {
  const { convertDrive, rollbackDrive } = await import('./driveToShared');
  const { prepareMounts } = await import('./mounts');
  const { writeCreateMounts } = await import('./createMounts');
  const { terminalCreateMountPlan, writeTerminalCreateMounts } = await import('./terminalCreateMounts');
  const { db } = await import('../db/client');
  const vol = await emptyDrive('changes-type');
  await pg`UPDATE volumes SET delete_with_sandbox = false WHERE id = ${vol}`;
  await withBoxes(async (box) => {
    for (const [move, result, now, before] of [[convertDrive, 'converted', 'sharedfs', 'private'], [rollbackDrive, 'rolled_back', 'block', 'shared']] as const) {
      const [attached, created, short] = [await box(), await box(), await box()];
      const [m] = await prepareMounts(orgId, [{ mountPath: '/data', volume: vol, readOnly: false, subdir: '' }], { subimageWaitMs: 0, mayCreateSubdirs: false });
      const plan = terminalCreateMountPlan(short.id, orgId, hostId, [m!]);
      expect(plan === null).toBe(before === 'shared'); // the short create is for block volumes only
      let answer!: Promise<Response>;
      await pg.begin(async (tx) => {
        await tx`SELECT 1 FROM sandboxes WHERE id = ${attached.id} FOR UPDATE`; // the attach has prepared, and waits here
        answer = attached.attach(vol, '/data');
        await waiting();
        expect((await move(vol, quiet)).result).toBe(result);
      });
      const refused = await answer;
      expect([refused.status, await refused.json()]).toMatchObject([409, { code: 'base_changed', retryable: true, retry_after: 1 }]);
      await expect(db.transaction((tx: any) => writeCreateMounts(tx, created.id, orgId, hostId, [m!], null, [], false))).rejects.toMatchObject({ status: 409, code: 'base_changed' });
      if (plan) await expect(db.transaction((tx: any) => writeTerminalCreateMounts(tx, plan))).rejects.toMatchObject({ code: 'PTA05' });
      expect(await typeAndMounts(vol)).toEqual([now]);
      // Asked for again, it is what the volume is now.
      expect((await attached.attach(vol, '/data')).status).toBe(201);
      expect(await typeAndMounts(vol)).toEqual([now, now === 'block' ? 'private' : 'shared']);
      await pg`UPDATE volume_mounts SET state = 'unmounted', unmounted_at = now() WHERE volume_id = ${vol}`;
    }
  });
}, 180_000);

t('a waiting mount\'s retry goes before a move or after it, never half way: the volume and the mount agree on what it is', async () => {
  const { convertDrive } = await import('./driveToShared');
  const { retryHeldMounts } = await import('./optionalMounts');
  await withBoxes(async (box) => {
    // Prepared, and first at its sandbox: the mount is there when the move looks.
    const first = await driveOf('retry-first', [['cfg.json', '{}']]);
    const s = await box();
    await s.mount(first, { state: 'pending', retry_at: new Date(Date.now() - 1000) });
    let tick!: Promise<unknown>;
    let move!: ReturnType<typeof convertDrive>;
    await pg.begin(async (tx) => {
      await tx`SELECT 1 FROM sandboxes WHERE id = ${s.id} FOR UPDATE`;
      await new Promise<void>((ready, failed) => {
        move = convertDrive(first, { ...quiet, beforeFlip: async () => { tick = retryHeldMounts(); await waiting().then(ready, failed); } });
      });
      await Promise.race([move, waiting(2)]);
    });
    expect([(await move).result, await tick]).toEqual(['failed', { claimed: 1, attached: 1 }]);
    expect(await typeAndMounts(first)).toEqual(['block', 'private']);

    // Begins to wait once the move has looked for waiting mounts: it finds the volume held, and then shared.
    const second = await driveOf('retry-second', [['cfg.json', '{}']]);
    const id = await (await box()).mount(second, { state: 'failed' });
    expect((await convertDrive(second, { ...quiet, inFlip: async () => {
      await pg`UPDATE volume_mounts SET state = 'pending', required = false, retry_at = now() - interval '1 second' WHERE id = ${id}`;
      tick = retryHeldMounts();
      await waiting();
    } })).result).toBe('converted');
    expect(await tick).toEqual({ claimed: 1, attached: 0 });
    expect(await typeAndMounts(second)).toEqual(['sharedfs', 'waits']);
    expect((await pg`SELECT error_code FROM volume_mounts WHERE id = ${id}`)[0]!.error_code).toBe('base_changed');
  });
}, 180_000);

t('an attach and a move of its volume: the first one goes first, and the database has to end neither', async () => {
  const { convertDrive, rollbackDrive } = await import('./driveToShared');
  await withBoxes(async (box) => {
    for (const [move, done, was, now] of [[convertDrive, 'converted', 'block', 'sharedfs'], [rollbackDrive, 'rolled_back', 'sharedfs', 'block']] as const) {
      const kind = (type: string) => (type === 'block' ? 'private' : 'shared');
      for (const first of ['move', 'attach'] as const) {
        const about = `${done}, ${first} first`;
        const vol = await emptyDrive(`meets-${was}-${first}`);
        if (was === 'sharedfs') expect((await convertDrive(vol, quiet)).result).toBe('converted');
        // It is mounted in the first sandbox, waits in the second and is new to the third.
        const [live, waits, fresh] = [await box(), await box(), await box()];
        await live.mount(vol, { state: 'mounted' });
        await waits.mount(vol, { state: 'pending', retry_at: new Date(Date.now() + 3600_000) });
        let answers!: Promise<Response[]>;
        const attachAll = () => { answers = Promise.all([live.attach(vol, '/other'), waits.attach(vol, '/data'), fresh.attach(vol, '/data')]); return waiting(3); };
        let held: Promise<unknown> | undefined;
        const o = await move(vol, { ...quiet, ...(first === 'move' ? {
          // Past deadlock_timeout: were the move to wait for one of them now, the database would end the move.
          inFlip: async () => { await attachAll(); await Bun.sleep(1_300); },
        } : {
          // Each has its sandbox, and is held before it asks for the volume until the move waits for them.
          beforeFlip: () => new Promise<void>((ready, failed) => {
            held = pg.begin(async (tx) => {
              await tx`SELECT pg_advisory_xact_lock(hashtext(${`rootvol:${vol}`}))`;
              await attachAll().then(ready);
              await waiting(4);
            }).catch(failed);
          }),
        }) });
        await held;
        const codes = await Promise.all((await answers).map(async (r) => (r.ok ? r.status : (await r.json() as any).code)));
        if (first === 'move') {
          expect([o.result, o.detail, ...codes], about).toEqual([done, undefined, 'base_changed', 'base_changed', 'base_changed']);
          expect(await typeAndMounts(vol), about).toEqual([now, kind(now), 'waits']);
        } else {
          expect([o.result, o.detail, ...codes], about).toEqual(['failed', expect.stringContaining('a mount came up meanwhile'), 201, 201, 201]);
          expect(await typeAndMounts(vol), about).toEqual([was, kind(was), kind(was), kind(was), kind(was)]);
        }
      }
    }
  });
}, 180_000);

t('a sandbox that comes up while its volume changes type gets what the volume is then, whichever of the two goes first', async () => {
  const { convertDrive, rollbackDrive } = await import('./driveToShared');
  const { enqueueHostCommand } = await import('../hostCommandPolicy');
  const { sql } = await import('drizzle-orm');
  const { db } = await import('../db/client');
  const mounts = await import('./mounts');
  const read = mounts.mountedStartContext;
  const a = await app();
  const kind = (type: string) => (type === 'block' ? 'private' : 'shared');
  await withBoxes(async (box) => {
    for (const [move, done, was, now] of [[convertDrive, 'converted', 'block', 'sharedfs'], [rollbackDrive, 'rolled_back', 'sharedfs', 'block']] as const) {
      for (const way of ['start', 'restore'] as const) for (const first of ['boot', 'move'] as const) {
        const about = `${done}, a ${way}, ${first} first`;
        const vol = await emptyDrive(`comes-up-${was}-${way}-${first}`);
        if (was === 'sharedfs') expect((await convertDrive(vol, quiet)).result).toBe('converted');
        const s = await box('stopped');
        await s.mount(vol, { state: 'parked' });
        // Both write the sandbox's state, then read the mounts, then send the command: a start one by one, a restore in one transaction.
        const boot = async (hasRead: () => Promise<unknown>) => {
          if (way === 'restore') {
            return db.transaction(async (tx: any) => {
              await tx.execute(sql`UPDATE sandboxes SET state = 'restoring' WHERE id = ${s.id}`);
              await enqueueHostCommand({ hostId, sandboxId: s.id, op: 'sandbox.restore_from_backup', payload: { sandboxId: s.id } } as any, tx);
              await hasRead();
            });
          }
          const spy = spyOn(mounts, 'mountedStartContext').mockImplementation(async (...x) => {
            const got = await read(...x);
            if (!x[3]) await hasRead(); // the read its command is made of, not the early one
            return got;
          });
          try { expect((await a.request(`/v1/sandboxes/${s.id}/start?wait=0`, { method: 'POST' })).status, about).toBe(200); } finally { spy.mockRestore(); }
        };
        let o!: ReturnType<typeof move>;
        let up!: Promise<unknown>;
        if (first === 'boot') await boot(() => { o = move(vol, quiet); return Promise.race([o, waiting()]); });
        else await (o = move(vol, { ...quiet, inFlip: async () => { up = boot(async () => {}); await waiting(); } }));
        await up;
        const { result, detail } = await o;
        expect([result, detail], about).toEqual(first === 'move' ? [done, undefined]
          : way === 'start' ? ['busy', expect.stringMatching(/^mounts not settled: vm_\w+=parked \(sandbox starting\)$/)]
          : ['failed', expect.stringMatching(/^a mount came up meanwhile: vm_\w+=\w+ \(sandbox restoring\)$/)]);
        const [sent] = await pg`SELECT payload->'volMounts'->0 AS mount FROM host_commands WHERE sandbox_id = ${s.id} AND payload ? 'volMounts'`;
        const type = first === 'move' ? now : was;
        expect([...await typeAndMounts(vol), sent!.mount.share === 'node' ? 'shared' : 'private'], about).toEqual([type, kind(type), kind(type)]);
      }
    }
  });
}, 180_000);

t('a volume keeps its type while a guest has a share its host has not reported, and when a mount is made as the move waits', async () => {
  const { convertDrive, rollbackDrive } = await import('./driveToShared');
  await withBoxes(async (box) => {
    const vol = await emptyDrive('not-reported');
    expect((await convertDrive(vol, quiet)).result).toBe('converted');
    const m = await (await box()).mount(vol, { state: 'parked' }); // back with its sandbox, until the host's word
    expect(await rollbackDrive(vol, quiet)).toMatchObject({ result: 'busy', step: 'fence', detail: `mounts not settled: ${m}=parked (sandbox running)` });
    await pg`UPDATE volume_mounts SET state = 'mounted' WHERE id = ${m}`;
    expect((await rollbackDrive(vol, quiet)).result).toBe('rolled_back');
    await pg`UPDATE volume_mounts SET state = 'unmounted', unmounted_at = now() WHERE volume_id = ${vol}`;

    // The move has looked for the volume's sandboxes and waits for one of them: another is not held by it, and may start.
    const [there, late] = [await box('stopped'), await box('stopped')];
    await there.mount(vol, { state: 'parked' });
    let held!: Promise<unknown>;
    const o = await convertDrive(vol, { ...quiet, beforeFlip: () => new Promise<void>((ready, failed) => {
      held = pg.begin(async (tx) => {
        await tx`SELECT 1 FROM sandboxes WHERE id = ${there.id} FOR UPDATE`;
        ready();
        await waiting();
        await late.mount(vol, { state: 'parked' });
      }).catch(failed);
    }) });
    await held;
    expect([o.result, o.detail]).toEqual(['failed', expect.stringMatching(/^a mount came up meanwhile: vm_\w+=parked \(sandbox stopped\)$/)]);
    expect(await typeAndMounts(vol)).toEqual(['block', 'private', 'private']);
  });
}, 180_000);

/** Starts a stopped sandbox by the API, and answers the volumes its host was given for it. */
async function startOf(id: string): Promise<string[]> {
  expect((await (await app()).request(`/v1/sandboxes/${id}/start?wait=0`, { method: 'POST' })).status).toBe(200);
  await pg`UPDATE sandboxes SET state = 'running' WHERE id = ${id}`;
  const [sent] = await pg`SELECT payload->'volMounts' AS mounts FROM host_commands WHERE sandbox_id = ${id} AND payload ? 'volMounts' ORDER BY created_at DESC LIMIT 1`;
  return sent!.mounts.map((m: { volumeId: string }) => m.volumeId);
}

t('a disk its sandbox had no room for does not keep the volume shared: it can go back, and a move that fails does', async () => {
  const { convertDrive, rollbackDrive } = await import('./driveToShared');
  const { patchOrgOverride } = await import('../config');
  await withBoxes(async (box) => {
    const [first, vol] = [await emptyDrive('has-room'), await emptyDrive('no-room')];
    const [full, stopped] = [await box('stopped'), await box('stopped')];
    await full.mount(first, { state: 'parked', path: '/a' }); // its boot takes it first: older, or before the other's /data
    const [left, rests] = [await full.mount(vol, { state: 'parked' }), await stopped.mount(vol, { state: 'parked' })];
    await patchOrgOverride(orgId, { set: { volMaxMountsPerSandbox: 1 } }, 'test');
    try { expect(await startOf(full.id)).toEqual([first]); } finally { await patchOrgOverride(orgId, { unset: ['volMaxMountsPerSandbox'] }, 'test'); }

    expect((await convertDrive(vol, quiet)).result).toBe('converted');
    // The stopped sandbox's host may still have a word to say about its last run.
    expect(Object.fromEntries((await pg`SELECT id, host_id FROM volume_mounts WHERE volume_id = ${vol}`).map((r) => [r.id, r.host_id]))).toEqual({ [left]: null, [rests]: hostId });
    const back = await rollbackDrive(vol, quiet);
    expect([back.result, back.detail]).toEqual(['rolled_back', undefined]);
    // Another sandbox's shared mount does not come up: the move goes back by itself.
    await (await box()).mount(vol, { state: 'mounted' });
    expect((await convertDrive(vol, { ...quiet, failAt: 'attach' })).result).toBe('rolled_back');
    expect(await typeAndMounts(vol)).toEqual(['block', 'private', 'private', 'private']);
  });
}, 180_000);

t('an optional shared mount its start left out does not keep the volume shared, until a start hands it over', async () => {
  const { convertDrive, rollbackDrive } = await import('./driveToShared');
  await withBoxes(async (box) => {
    const vol = await emptyDrive('left-out');
    for (const state of ['parked', 'pending', 'lost']) { // a start's, a create's, and one whose last host was lost
      expect((await convertDrive(vol, quiet)).result).toBe('converted');
      const s = await box('stopped');
      const m = await s.mount(vol, { state, required: false });
      await pg`UPDATE hosts SET metadata = metadata - 'sharedfsV' WHERE id = ${hostId}`;
      try { expect(await startOf(s.id), state).toEqual([]); } finally { await pg`UPDATE hosts SET metadata = metadata || '{"sharedfsV":1}'::jsonb WHERE id = ${hostId}`; }
      const back = await rollbackDrive(vol, quiet);
      expect([back.result, back.detail], state).toEqual(['rolled_back', undefined]);

      expect((await convertDrive(vol, quiet)).result).toBe('converted');
      await pg`UPDATE sandboxes SET state = 'stopped' WHERE id = ${s.id}`;
      expect(await startOf(s.id), state).toEqual([vol]);
      expect(await rollbackDrive(vol, quiet), state).toMatchObject({ result: 'busy', detail: `mounts not settled: ${m}=parked (sandbox running)` });
      await pg`UPDATE volume_mounts SET state = 'mounted' WHERE id = ${m}`;
      expect((await rollbackDrive(vol, quiet)).result).toBe('rolled_back');
      await pg`UPDATE volume_mounts SET state = 'unmounted', unmounted_at = now() WHERE volume_id = ${vol} AND unmounted_at IS NULL`;
    }
  });
}, 180_000);
