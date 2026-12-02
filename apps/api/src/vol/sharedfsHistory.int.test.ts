// A shared volume's history through the real routes and schema, against a
// real `sharedfs metad` with its file API: commit, history, tags, files at a
// commit or tag, restore (whole and one path), fork, and the retention pass.
import { afterAll, beforeAll, expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { objectStorageForFile } from '../test/objectStorage';
// Volumes are available only with object storage configured (config.ts
// volumesAvailable); a shared volume's files live in metad, not the bucket.
objectStorageForFile();

const { dbTest, intPg, DB_READY } = await import('../test/integration');
const { cleanupOrg, makeHost, makeOrg } = await import('../test/factories');
const { loadConfig } = await import('../config');
const { hasGo, startTestMetad } = await import('../test/sharedfsMetad');
const { runSharedfsRetention, sfsHistory } = await import('./sharedfsHistory');
const { sfsFiles } = await import('./sharedfsFiles');

const pg = intPg();
let orgId = '';
let hostId = '';
let metad: Awaited<ReturnType<typeof startTestMetad>> | null = null;

beforeAll(async () => {
  if (!DB_READY || !hasGo) return;
  await loadConfig();
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg);
  await pg`UPDATE hosts SET metadata = jsonb_build_object('sharedfsV', 1) WHERE id = ${hostId}`;
  metad = await startTestMetad();
}, 120_000);

afterAll(async () => {
  metad?.stop();
  if (!DB_READY) return pg.end();
  if (hostId) await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  if (orgId) {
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

async function tree(a: any, vol: string, at?: string): Promise<Record<string, string>> {
  const q = at ? `&at=${at}` : '';
  const l = await (await a.request(`/v1/volumes/${vol}/files?path=/&recursive=true${q}`)).json() as any;
  const out: Record<string, string> = {};
  for (const e of l.entries) {
    if (e.type !== 'file') { out[e.path] = e.type; continue; }
    const b = new Uint8Array(await (await a.request(`/v1/volumes/${vol}/files/content?path=${encodeURIComponent(e.path)}${q}`)).arrayBuffer());
    out[e.path] = createHash('sha256').update(b).digest('hex');
  }
  return out;
}
const put = (a: any, vol: string, path: string, body: string | Uint8Array) =>
  a.request(`/v1/volumes/${vol}/files/content?path=${encodeURIComponent(path)}`, { method: 'PUT', body, headers: { 'content-length': String(typeof body === 'string' ? Buffer.byteLength(body) : body.length) } });

t('a shared volume has history: commit, tags, files at a version, restore, fork', async () => {
  const a = await app();
  const vol = await (await a.request('/v1/volumes', json({ name: 'shared-history', type: 'sharedfs' }))).json() as any;
  expect(vol.type).toBe('sharedfs');
  expect((await put(a, vol.id, '/a.txt', 'version one')).status).toBe(201);
  expect((await put(a, vol.id, '/d/big.bin', new Uint8Array(3 * 1024 * 1024 + 5).fill(7))).status).toBe(201);

  // commit = a snapshot now; its id is the stamp
  const c1 = await (await a.request(`/v1/volumes/${vol.id}/commit`, json({}))).json() as any;
  expect(c1.commit_id).toMatch(/^[0-9a-f]{20}$/);
  expect(c1.head_commit_id).toBe(c1.commit_id);
  const at1 = await tree(a, vol.id, c1.commit_id);

  // a tag of it, by name
  const tg = await a.request(`/v1/volumes/${vol.id}/tags/v1`, json({ commit: c1.commit_id }, 'PUT'));
  expect(tg.status).toBe(200);
  expect((await tg.json() as any).commit_id).toBe(c1.commit_id);
  expect((await (await a.request(`/v1/volumes/${vol.id}/tags`)).json() as any).tags.map((x: any) => x.name)).toEqual(['v1']);

  // change things
  await put(a, vol.id, '/a.txt', 'version two');
  await put(a, vol.id, '/new.txt', 'added later');
  expect((await a.request(`/v1/volumes/${vol.id}/files?path=/d&recursive=true`, { method: 'DELETE' })).status).toBe(200);
  const c2 = await (await a.request(`/v1/volumes/${vol.id}/commit`, json({}))).json() as any;

  // history: newest first, each with its parent, tags on the commit; each
  // files API write is a commit of its own, as on a block volume
  const h = await (await a.request(`/v1/volumes/${vol.id}/commits`)).json() as any;
  const ids = h.commits.map((x: any) => x.id);
  expect(ids.length).toBe(7); // 2 writes, c1, 3 writes, c2
  expect(ids[0]).toBe(c2.commit_id);
  expect(ids[4]).toBe(c1.commit_id);
  expect(h.commits[0].parent_id).toBe(ids[1]);
  expect(h.commits[4].tags).toEqual(['v1']);
  expect(h.commits.map((x: any) => x.kind)).toEqual(['api', 'api', 'api', 'api', 'api', 'api', 'api']);
  expect(h.commits[1].stats).toMatchObject({ changed_paths: 0, deleted_paths: 1 }); // the folder's removal
  expect((await (await a.request(`/v1/volumes/${vol.id}/commits/v1`)).json() as any).id).toBe(c1.commit_id);
  expect((await a.request(`/v1/volumes/${vol.id}/commits/nope`)).status).toBe(404);

  // files at a version: by commit id and by tag
  expect(await tree(a, vol.id, 'v1')).toEqual(at1);
  expect(await (await a.request(`/v1/volumes/${vol.id}/files/content?path=/a.txt&at=v1`)).text()).toBe('version one');

  // restore one path, then the whole volume: exact bytes back
  const rp = await a.request(`/v1/volumes/${vol.id}/restore`, json({ to: 'v1', path: '/a.txt' }));
  expect(rp.status).toBe(200);
  expect(await (await a.request(`/v1/volumes/${vol.id}/files/content?path=/a.txt`)).text()).toBe('version one');
  expect((await tree(a, vol.id))['/new.txt']).toBeTruthy();
  const rw = await (await a.request(`/v1/volumes/${vol.id}/restore`, json({ to: c1.commit_id }))).json() as any;
  expect(rw.kind).toBe('restore');
  expect(rw.restore.removed).toBeGreaterThan(0);
  expect(await tree(a, vol.id)).toEqual(at1);

  // fork at c2: a new shared volume, independent of its source
  const fr = await a.request(`/v1/volumes/${vol.id}/fork`, json({ name: 'shared-history-fork', at: c2.commit_id }));
  expect(fr.status).toBe(201);
  const fork = await fr.json() as any;
  expect(fork.type).toBe('sharedfs');
  expect(fork.forked_from).toEqual({ volume_id: vol.id, commit_id: c2.commit_id });
  expect(await tree(a, fork.id)).toEqual(await tree(a, vol.id, c2.commit_id));
  await put(a, fork.id, '/fork-only.txt', 'mine');
  expect((await tree(a, vol.id))['/fork-only.txt']).toBeUndefined();
  await put(a, vol.id, '/a.txt', 'source after fork');
  expect(await (await a.request(`/v1/volumes/${fork.id}/files/content?path=/a.txt`)).text()).toBe('version two');

  // untag
  expect((await a.request(`/v1/volumes/${vol.id}/tags/v1`, { method: 'DELETE' })).status).toBe(204);
  expect((await a.request(`/v1/volumes/${vol.id}/tags/v1`, { method: 'DELETE' })).status).toBe(404);

  // the retention pass takes an automatic commit of a changed volume, once
  // (a change no commit names: a mount's write, not a files API one)
  await sfsFiles.put(vol.id, '/mount-write.txt', new TextEncoder().encode('m'), { mkdirs: true, size: 1 });
  const before = (await sfsHistory.snapshots(vol.id)).snapshots.length;
  await runSharedfsRetention();
  const mid = (await sfsHistory.snapshots(vol.id)).snapshots;
  expect(mid.length).toBe(before + 1);
  expect(mid.some((s) => s.kind === 'auto' && s.name.startsWith('auto-'))).toBe(true);
  await runSharedfsRetention();
  expect((await sfsHistory.snapshots(vol.id)).snapshots.length).toBe(before + 1);
}, 120_000);

// The block volume's fields a client reads, on a shared volume: each commit's
// size, the volume's head commit, a write's commit id, and the written path.
t('a shared volume answers sizes, head commit and commit ids as a block volume does', async () => {
  const a = await app();
  const vol = await (await a.request('/v1/volumes', json({ name: 'shared-parity', type: 'sharedfs' }))).json() as any;
  const w1 = await (await put(a, vol.id, '/stems/a.wav', new Uint8Array(1_500_000).fill(3))).json() as any;
  expect(w1).toMatchObject({ path: "/stems/a.wav" });
  expect(w1.commit_id).toMatch(/^[0-9a-f]{20}$/);
  expect(w1.commit_id).toBe(w1.stamp);
  expect((await a.request(`/v1/volumes/${vol.id}/files/stat?path=/stems/a.wav`)).status).toBe(200);

  // a checkpoint names the head it read (sharedfsCheckpoint.ts): it carries the size too
  const cp = await sfsHistory.snapshot(vol.id, { name: 'sync-1~c1~d0', kind: 'api', at: w1.stamp });
  expect([cp.files, cp.bytes]).toEqual([2, 1_500_000]);
  const c1 = await (await a.request(`/v1/volumes/${vol.id}/commit`, json({}))).json() as any;
  const w2 = await (await put(a, vol.id, '/stems/a.wav', new Uint8Array(2_000_000).fill(4))).json() as any;
  await put(a, vol.id, '/stems/b.txt', 'b');
  // a point with later changes and no commit of its own: measured from a listing
  await a.request(`/v1/volumes/${vol.id}/tags/w2`, json({ commit: w2.commit_id }, 'PUT'));
  const c2 = await (await a.request(`/v1/volumes/${vol.id}/commit`, json({}))).json() as any;

  const h = await (await a.request(`/v1/volumes/${vol.id}/commits`)).json() as any;
  const by = Object.fromEntries(h.commits.map((x: any) => [x.id, x]));
  expect(by[c2.commit_id]).toMatchObject({ logical_bytes: 2_000_001, file_count: 3 });
  expect(by[w2.commit_id]).toMatchObject({ logical_bytes: 2_000_000, file_count: 2, tags: ['w2'] });
  expect(by[c1.commit_id]).toMatchObject({ logical_bytes: 1_500_000, file_count: 2 });
  expect(by[w1.stamp]).toMatchObject({ kind: 'api', logical_bytes: 1_500_000, file_count: 2 }); // the write's own commit
  expect((await (await a.request(`/v1/volumes/${vol.id}/commits/w2`)).json() as any).logical_bytes).toBe(2_000_000);

  // the head commit, in the block fields; head_stamp stays
  const v = await (await a.request(`/v1/volumes/${vol.id}`)).json() as any;
  expect(v.head_commit_id).toBe(c2.commit_id);
  expect(typeof v.last_commit_at).toBe('string');
  expect(v.head_stamp).toMatch(/^[0-9a-f]{20}$/);

  // a write's commit id reads that version and restores to it
  expect((await (await a.request(`/v1/volumes/${vol.id}/files/content?path=/stems/a.wav&at=${w1.commit_id}`)).arrayBuffer()).byteLength).toBe(1_500_000);
  const r = await a.request(`/v1/volumes/${vol.id}/restore`, json({ to: w1.commit_id, path: '/stems/a.wav' }));
  expect(r.status).toBe(200);
  expect((await r.json() as any).logical_bytes).toBe(1_500_001);
  expect((await (await a.request(`/v1/volumes/${vol.id}/files/content?path=/stems/a.wav`)).arrayBuffer()).byteLength).toBe(1_500_000);
}, 120_000);

// Where metad and its file API require a credential ("cred" in -allow), a
// fork goes through on the control plane's fork credential (source read,
// new volume written).
t('a fork of a shared volume where metad requires credentials', async () => {
  metad?.stop();
  metad = await startTestMetad({ requireCred: true });
  // an org of its own (the volume count limit)
  const first = orgId;
  orgId = await makeOrg(pg);
  try {
    const a = await app();
    const vol = await (await a.request('/v1/volumes', json({ name: 'shared-cred-src', type: 'sharedfs' }))).json() as any;
    expect((await put(a, vol.id, '/a.txt', 'one')).status).toBe(201);
    const c1 = await (await a.request(`/v1/volumes/${vol.id}/commit`, json({}))).json() as any;
    // the volume's counters come with its read credential
    const v = await (await a.request(`/v1/volumes/${vol.id}`)).json() as any;
    expect(v.head_stamp).toMatch(/^[0-9a-f]{20}$/);
    expect(v.usage.logical_bytes).toBe(3);
    await put(a, vol.id, '/a.txt', 'two');
    for (const [name, at] of [['shared-cred-fork', undefined], ['shared-cred-fork-at', c1.commit_id]] as const) {
      const fr = await a.request(`/v1/volumes/${vol.id}/fork`, json({ name, ...(at ? { at } : {}) }));
      expect(fr.status).toBe(201);
      const fork = await fr.json() as any;
      expect(fork.forked_from.volume_id).toBe(vol.id);
      expect(await (await a.request(`/v1/volumes/${fork.id}/files/content?path=/a.txt`)).text()).toBe(at ? 'one' : 'two');
      expect((await put(a, fork.id, '/mine.txt', 'mine')).status).toBe(201);
    }
    expect((await tree(a, vol.id))['/mine.txt']).toBeUndefined();
  } finally {
    await pg`DELETE FROM volumes WHERE org_id = ${orgId}`;
    await pg`DELETE FROM volume_org_usage WHERE org_id = ${orgId}`;
    await cleanupOrg(pg, orgId);
    orgId = first;
  }
}, 120_000);

// A drive's memory-page history, as its client reads it: save a page, save
// it again, and list its history at once. The client lists the newest 100
// commits, stats the page at each (a missing page is a 404) and collapses
// runs of one version; it reads and restores the page at a listed commit.
t('a page saved twice lists both saves at once, reads and restores at each', async () => {
  // an org of its own (the volume count limit)
  const first = orgId;
  orgId = await makeOrg(pg);
  try { await pageHistory(); } finally {
    await pg`DELETE FROM volumes WHERE org_id = ${orgId}`;
    await pg`DELETE FROM volume_org_usage WHERE org_id = ${orgId}`;
    await cleanupOrg(pg, orgId);
    orgId = first;
  }
}, 120_000);

async function pageHistory() {
  const a = await app();
  const vol = await (await a.request('/v1/volumes', json({ name: 'shared-page-history', type: 'sharedfs' }))).json() as any;
  const page = '/mykortix/decisions/pricing.md';
  const putQ = (path: string, body: string, q = '', headers: Record<string, string> = {}) =>
    a.request(`/v1/volumes/${vol.id}/files/content?path=${encodeURIComponent(path)}${q}`, { method: 'PUT', body, headers: { 'content-length': String(Buffer.byteLength(body)), ...headers } });
  // a probe page made and removed, and a file already in the folder
  expect((await putQ('/mykortix/root-probe.md', 'probe', '&overwrite=false')).status).toBe(201);
  expect((await a.request(`/v1/volumes/${vol.id}/files?path=/mykortix/root-probe.md`, { method: 'DELETE' })).status).toBe(200);
  expect((await putQ('/mykortix/launch-plan.md', '# Launch plan\n')).status).toBe(201);
  // create, then edit against the version it read
  expect((await putQ(page, '# Pricing\n\nWe charge $49 per seat.\n', '&overwrite=false')).status).toBe(201);
  const st = await (await a.request(`/v1/volumes/${vol.id}/files/stat?path=${page}`)).json() as any;
  expect((await putQ(page, '# Pricing\n\nWe charge $59 per seat.\n', '', { 'if-match': `"${st.version}"` })).status).toBe(201);

  // at once: the history
  const h = await (await a.request(`/v1/volumes/${vol.id}/commits?limit=100`)).json() as any;
  expect(h.commits.length).toBe(5);
  const runs: Array<{ commit: string; version: string | null }> = [];
  for (const c of h.commits) {
    const r = await a.request(`/v1/volumes/${vol.id}/files/stat?path=${page}&at=${c.id}`);
    expect([200, 404]).toContain(r.status);
    const version = r.status === 200 ? (await r.json() as any).version as string : null;
    const last = runs[runs.length - 1];
    if (last && last.version === version) last.commit = c.id; else runs.push({ commit: c.id, version });
  }
  expect(runs.map((r) => r.version === null)).toEqual([false, false, true]);
  const text = async (at: string) => (await a.request(`/v1/volumes/${vol.id}/files/content?path=${page}&at=${at}`)).text();
  expect(await text(runs[0]!.commit)).toBe('# Pricing\n\nWe charge $59 per seat.\n');
  expect(await text(runs[1]!.commit)).toBe('# Pricing\n\nWe charge $49 per seat.\n');
  // the folder's versions count each change: the probe's removal deleted one path
  expect(h.commits.map((c: any) => [c.stats.changed_paths, c.stats.deleted_paths])).toEqual([[1, 0], [1, 0], [1, 0], [0, 1], [1, 0]]);

  // restore the page to its first save: a new commit, the edit still listed
  const r = await a.request(`/v1/volumes/${vol.id}/restore`, json({ to: runs[1]!.commit, path: page }));
  expect(r.status).toBe(200);
  expect(await (await a.request(`/v1/volumes/${vol.id}/files/content?path=${page}`)).text()).toBe('# Pricing\n\nWe charge $49 per seat.\n');
  const h2 = await (await a.request(`/v1/volumes/${vol.id}/commits?limit=100`)).json() as any;
  expect(h2.commits[0].kind).toBe('restore');
  expect(h2.commits.map((c: any) => c.id)).toContain(runs[0]!.commit);
}
