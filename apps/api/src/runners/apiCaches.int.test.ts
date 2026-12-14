// Named runner caches against real Postgres: a copy per VM, kept only on a
// clean, successful finish (last finish wins, whole), discarded on failure, on
// a delete without finish and when the VM never existed; the GitHub sticky
// sweep never touches them; list and delete; org isolation. The volume layer
// is faked at the StickyVolumes boundary (it needs object storage), as in
// sticky.int.test.ts.

import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { cleanupOrg, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { API_CACHE_REPO, CLEAN_STOP, LEASE_STALE_MS, settleSticky, type StickyVolumes } from './sticky';
import {
  bindCaches, cachesOf, cleanStopScript, copyRefusal, deleteCache, dropCaches, leaseCaches, listCaches, markFinished, settleCaches, CacheError,
  MAX_OPEN_API_COPIES, SETTLE_BATCH, resetSettleCursor,
} from './apiCaches';
import { K, cfgJson, loadConfig, setConfig, volLimits } from '../config';
import { runnerCachesRoute } from '../api/runnerCaches';
import { requiredScope } from '../scopes';

const pg = intPg();
let orgA = '', orgB = '', orgC = '', tpl = '';

type FakeVol = { org: string; from: string | null; mounted: boolean; deleted: boolean; cleanStop?: number | null; sizeGiB?: number };
const vols = new Map<string, FakeVol>();
let n = 0;
let failFork = false;
const fake: StickyVolumes = {
  async create(orgId, _name, sizeGiB) { const id = `fv_${++n}`; vols.set(id, { org: orgId, from: null, mounted: false, deleted: false, sizeGiB }); return { id }; },
  async fork(orgId, src, _name, sizeGiB) {
    if (failFork) throw new Error('fork refused');
    const s = vols.get(src);
    if (!s || s.org !== orgId || s.deleted) throw new Error(`volume ${src} is not this organization's`);
    const id = `fv_${++n}`; vols.set(id, { org: orgId, from: src, mounted: false, deleted: false, sizeGiB }); return { id };
  },
  async remove(orgId, id) {
    const v = vols.get(id);
    if (!v || v.org !== orgId) return 'gone';
    if (v.mounted) return 'busy';
    v.deleted = true; return 'gone';
  },
  async mounted(orgId, id) { const v = vols.get(id); return !!v && v.org === orgId && v.mounted; },
  async fileMtime(orgId, id, path) {
    const v = vols.get(id);
    if (!v || v.org !== orgId || path !== CLEAN_STOP) return null;
    return v.cleanStop === undefined ? Date.now() : v.cleanStop;
  },
};

/** A runner VM (sandbox row) with copies of `tags`, bound like the create binds them. */
async function runnerWith(org: string, tags: string[]) {
  const sbx = await makeSandbox(pg, { orgId: org, templateId: tpl });
  const copies = await leaseCaches(org, tags.map((t) => ({ tag: t, path: `/cache/${t}` })), `api:${sbx}`, fake);
  await bindCaches(org, copies.map((c) => c.leaseId), sbx);
  return { sbx, copies };
}
const deleteVm = (sbx: string) => pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${sbx}`;
const disk = async (org: string, tag: string) =>
  (await pg`SELECT * FROM runner_sticky_disks WHERE org_id=${org} AND repo=${API_CACHE_REPO} AND key=${tag}`)[0];
const lease = async (id: string) => (await pg`SELECT * FROM runner_sticky_leases WHERE id=${id}`)[0]!;

beforeAll(async () => {
  if (!DB_READY) return;
  orgA = await makeOrg(pg); orgB = await makeOrg(pg); orgC = await makeOrg(pg);
  tpl = await makeTemplate(pg);
}, 60_000);
afterAll(async () => {
  if (!DB_READY) return;
  for (const o of [orgA, orgB, orgC]) {
    await pg`DELETE FROM runner_sticky_leases WHERE org_id=${o}`;
    await pg`DELETE FROM runner_sticky_disks WHERE org_id=${o}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id=${o})`;
    await pg`DELETE FROM sandboxes WHERE org_id=${o}`.catch(() => {});
    await pg`DELETE FROM audit_events WHERE org_id=${o}`;
    await cleanupOrg(pg, o);
  }
  await pg`DELETE FROM templates WHERE id=${tpl}`;
  await pg.end();
}, 60_000);

dbTest('copyRefusal and the clean-stop script', () => {
  const at = new Date();
  expect(copyRefusal({ conclusion: null, finishedAt: null, diskId: 'd' })).toContain('without POST /runner/finish');
  expect(copyRefusal({ conclusion: 'failure', finishedAt: at, diskId: 'd' })).toContain('success: false');
  expect(copyRefusal({ conclusion: 'success', finishedAt: at, diskId: null })).toContain('deleted');
  expect(copyRefusal({ conclusion: 'success', finishedAt: at, diskId: 'd' })).toBeNull();
  const s = cleanStopScript(["/cache/it's", '/w/']);
  expect(s).toContain(`'/cache/it'\\''s/${CLEAN_STOP}'`);
  expect(s).toContain(`'/w/${CLEAN_STOP}'`);
  expect(s).toContain('sync');
  expect(s).toContain("fsfreeze -f '/w/'");
});

dbTest('first use: an empty copy; a clean successful finish makes it version 1, and the next runner forks it', async () => {
  const { sbx, copies } = await runnerWith(orgA, ['deps']);
  expect(copies).toHaveLength(1);
  expect(copies[0]!.cacheVolumeId).toBeNull();
  expect(vols.get(copies[0]!.forkVolumeId)!.from).toBeNull();
  // While the VM lives nothing is decided.
  await markFinished(orgA, [copies[0]!.leaseId], true, new Date());
  expect((await settleCaches(fake)).promoted).toBe(0);
  // Deleted, but its mount still saving: still nothing.
  await deleteVm(sbx);
  vols.get(copies[0]!.forkVolumeId)!.mounted = true;
  await settleCaches(fake);
  expect((await lease(copies[0]!.leaseId)).state).toBe('leased');
  vols.get(copies[0]!.forkVolumeId)!.mounted = false;
  await settleCaches(fake);
  expect((await lease(copies[0]!.leaseId)).state).toBe('current');
  const d = await disk(orgA, 'deps');
  expect(d!.volume_id).toBe(copies[0]!.forkVolumeId);
  expect(d!.generation).toBe(1);

  const next = await runnerWith(orgA, ['deps']);
  expect(next.copies[0]!.cacheVolumeId).toBe(copies[0]!.forkVolumeId);
  expect(vols.get(next.copies[0]!.forkVolumeId)!.from).toBe(copies[0]!.forkVolumeId);
  expect((await cachesOf(orgA, next.sbx)).map((c) => [c.tag, c.path, c.forkVolumeId])).toEqual([['deps', '/cache/deps', next.copies[0]!.forkVolumeId]]);
});

dbTest('failure, a delete without finish and a missing clean stop are discarded; the cache keeps its version', async () => {
  const base = (await disk(orgA, 'deps'))!;
  const failed = await runnerWith(orgA, ['deps']);
  await markFinished(orgA, [failed.copies[0]!.leaseId], false, new Date());
  const silent = await runnerWith(orgA, ['deps']);
  const unclean = await runnerWith(orgA, ['deps']);
  await markFinished(orgA, [unclean.copies[0]!.leaseId], true, new Date());
  vols.get(unclean.copies[0]!.forkVolumeId)!.cleanStop = null;
  for (const r of [failed, silent, unclean]) await deleteVm(r.sbx);
  await settleCaches(fake);
  expect((await lease(failed.copies[0]!.leaseId)).reason).toContain('success: false');
  expect((await lease(silent.copies[0]!.leaseId)).reason).toContain('without POST /runner/finish');
  expect((await lease(unclean.copies[0]!.leaseId)).reason).toContain('did not stop cleanly');
  for (const r of [failed, silent, unclean]) {
    expect(['discarding', 'discarded']).toContain((await lease(r.copies[0]!.leaseId)).state);
    expect(vols.get(r.copies[0]!.forkVolumeId)!.deleted).toBe(true);
  }
  const after = (await disk(orgA, 'deps'))!;
  expect(after.volume_id).toBe(base.volume_id);
  expect(after.generation).toBe(base.generation);
});

dbTest('last finish wins: an older finish settled after a newer one is discarded, and the replaced version goes', async () => {
  const older = await runnerWith(orgA, ['last']);
  const newer = await runnerWith(orgA, ['last']);
  await markFinished(orgA, [older.copies[0]!.leaseId], true, new Date(Date.now() - 60_000));
  await markFinished(orgA, [newer.copies[0]!.leaseId], true, new Date());
  await deleteVm(newer.sbx);
  await settleCaches(fake);
  expect((await disk(orgA, 'last'))!.volume_id).toBe(newer.copies[0]!.forkVolumeId);
  await deleteVm(older.sbx);
  await settleCaches(fake);
  expect((await lease(older.copies[0]!.leaseId)).reason).toContain('finished later');
  expect((await disk(orgA, 'last'))!.volume_id).toBe(newer.copies[0]!.forkVolumeId);
  // A third, newer still, replaces it; the replaced version is deleted.
  const third = await runnerWith(orgA, ['last']);
  await markFinished(orgA, [third.copies[0]!.leaseId], true, new Date());
  await deleteVm(third.sbx);
  await settleCaches(fake);
  expect((await disk(orgA, 'last'))!.volume_id).toBe(third.copies[0]!.forkVolumeId);
  expect((await disk(orgA, 'last'))!.generation).toBe(2);
  expect(vols.get(newer.copies[0]!.forkVolumeId)!.deleted).toBe(true);
});

dbTest('a copy no VM ever got is discarded past the stale time; a failed copy fails the whole set', async () => {
  const copies = await leaseCaches(orgA, [{ tag: 'orphan', path: '/o' }], 'api:never', fake);
  await settleCaches(fake);
  expect((await lease(copies[0]!.leaseId)).state).toBe('leased');
  await settleCaches(fake, Date.now() + LEASE_STALE_MS + 1000);
  expect((await lease(copies[0]!.leaseId)).reason).toContain('no runner VM');

  // 'orphan' has no version, so its copy is a create; 'deps' has one, so it is a fork, which fails.
  failFork = true;
  try {
    await expect(leaseCaches(orgA, [{ tag: 'orphan', path: '/o' }, { tag: 'deps', path: '/d' }], 'api:half', fake)).rejects.toBeInstanceOf(CacheError);
  } finally { failFork = false; }
  const half = await pg`SELECT state FROM runner_sticky_leases WHERE org_id=${orgA} AND runner_name='api:half'`;
  expect(half.length).toBe(2);
  expect(half.every((r) => r.state === 'discarding')).toBe(true);
});

dbTest('the open-copy cap', async () => {
  const open = (await pg`SELECT count(*)::int AS n FROM runner_sticky_leases WHERE org_id=${orgA} AND repo=${API_CACHE_REPO} AND state IN ('forking','leased')`)[0]!.n;
  const reqs = Array.from({ length: MAX_OPEN_API_COPIES - open + 1 }, (_, i) => ({ tag: `cap${i}`, path: `/c${i}` }));
  const err = await leaseCaches(orgA, reqs, 'api:cap', fake).catch((e) => e);
  expect(err).toBeInstanceOf(CacheError);
  expect(err.status).toBe(429);
});

dbTest('the GitHub sticky sweep leaves named-cache copies alone', async () => {
  const r = await runnerWith(orgA, ['gh-ignores']);
  await settleSticky(orgA, fake, Date.now() + LEASE_STALE_MS * 4);
  expect((await lease(r.copies[0]!.leaseId)).state).toBe('leased');
});

dbTest('list, delete, and org isolation', async () => {
  const b = await runnerWith(orgB, ['deps']);
  await markFinished(orgB, [b.copies[0]!.leaseId], true, new Date());
  await deleteVm(b.sbx);
  await settleCaches(fake);
  const a = await listCaches(orgA);
  const deps = a.caches.find((c) => c.tag === 'deps')!;
  expect(deps.versions).toBe(1);
  expect(deps.volume_id).not.toBe(b.copies[0]!.forkVolumeId);
  expect((await listCaches(orgB)).caches.map((c) => c.tag)).toEqual(['deps']);
  // Another org's copies of the same tag never come from orgA's version.
  expect(b.copies[0]!.cacheVolumeId).toBeNull();

  expect(await deleteCache(orgB, 'nope')).toBe(false);
  const was = (await disk(orgB, 'deps'))!.volume_id;
  expect(await deleteCache(orgB, 'deps')).toBe(true);
  expect(await disk(orgB, 'deps')).toBeUndefined();
  await settleCaches(fake);
  expect(vols.get(was)!.deleted).toBe(true);
  expect((await listCaches(orgA)).caches.some((c) => c.tag === 'deps')).toBe(true);
});

dbTest('a copy whose cache was deleted while it ran is discarded', async () => {
  const r = await runnerWith(orgA, ['gone-mid']);
  await deleteCache(orgA, 'gone-mid');
  await markFinished(orgA, [r.copies[0]!.leaseId], true, new Date());
  await deleteVm(r.sbx);
  await settleCaches(fake);
  expect((await lease(r.copies[0]!.leaseId)).reason).toContain('cache was deleted');
});

dbTest('GET / DELETE /v1/runners/caches: graded as sandboxes, a sandbox-scoped key refused', async () => {
  expect(requiredScope('GET', '/v1/runners/caches')).toEqual({ resource: 'sandboxes', action: 'read' });
  expect(requiredScope('DELETE', '/v1/runners/caches/deps')).toEqual({ resource: 'sandboxes', action: 'write' });
  let scopes: string[] = ['*'];
  const app = new Hono<{ Variables: { auth: any } }>();
  app.use('*', async (c, next) => { c.set('auth', { role: 'org', orgId: orgA, orgRole: 'owner', apiKeyId: null, scopes }); await next(); });
  app.route('/v1/runners/caches', runnerCachesRoute);
  const list = await (await app.request('/v1/runners/caches')).json() as any;
  expect(list.caches.map((c: any) => c.tag)).toContain('deps');
  expect((await app.request('/v1/runners/caches/none-such', { method: 'DELETE' })).status).toBe(404);
  expect((await app.request('/v1/runners/caches/last', { method: 'DELETE' })).status).toBe(200);
  scopes = ['sandbox:sbx_x'];
  expect((await app.request('/v1/runners/caches')).status).toBe(403);
});

dbTest('a full batch of copies whose VMs still run never keeps a gone VM\'s copy from being settled', async () => {
  // A batch's worth of copies, older than everything else, all on one VM that lives (another org: the open-copy cap is per org).
  const live = await makeSandbox(pg, { orgId: orgC, templateId: tpl });
  await pg`INSERT INTO runner_sticky_leases (id, org_id, repo, key, volume_id, base_generation, runner_name, state, mount_path, sandbox_id, created_at, updated_at)
           SELECT 'rsl_STARVE' || lpad(g::text, 5, '0'), ${orgC}, ${API_CACHE_REPO}, 'busy', 'fv_live_' || g, 0, 'api:live', 'leased', '/busy', ${live},
                  now() - interval '1 day', now() - interval '1 day' + g * interval '1 ms'
             FROM generate_series(1, ${SETTLE_BATCH + 5}) g`;
  try {
    const gone = await runnerWith(orgA, ['starve']);
    await markFinished(orgA, [gone.copies[0]!.leaseId], false, new Date());
    await deleteVm(gone.sbx);
    await settleCaches(fake);
    expect(['discarding', 'discarded']).toContain((await lease(gone.copies[0]!.leaseId)).state);
    // The live VM's copies are untouched.
    expect((await pg`SELECT count(*)::int AS n FROM runner_sticky_leases WHERE org_id=${orgC} AND state='leased'`)[0]!.n).toBe(SETTLE_BATCH + 5);
  } finally {
    await pg`DELETE FROM runner_sticky_leases WHERE org_id=${orgC}`;
  }
});

dbTest('copies a pass leaves as they are (mounts still saving) do not starve the next pass either', async () => {
  const held = await Promise.all(Array.from({ length: 3 }, () => runnerWith(orgA, ['held'])));
  for (const h of held) { await deleteVm(h.sbx); vols.get(h.copies[0]!.forkVolumeId)!.mounted = true; }
  const later = await runnerWith(orgA, ['held-later']);
  await markFinished(orgA, [later.copies[0]!.leaseId], false, new Date());
  await deleteVm(later.sbx);
  // A batch of 2: the first pass takes two held copies, the next goes on to the rest.
  resetSettleCursor();
  await settleCaches(fake, Date.now(), 2);
  await settleCaches(fake, Date.now(), 2);
  expect(['discarding', 'discarded']).toContain((await lease(later.copies[0]!.leaseId)).state);
  for (const h of held) {
    expect((await lease(h.copies[0]!.leaseId)).state).toBe('leased');
    vols.get(h.copies[0]!.forkVolumeId)!.mounted = false;
  }
  // The cursor stopped past them; the pass after the end starts over.
  resetSettleCursor();
  await settleCaches(fake);
  for (const h of held) expect(['discarding', 'discarded']).toContain((await lease(h.copies[0]!.leaseId)).state);
});

dbTest('size_gb: each copy is made at the size class that holds it, within the org\'s volume limit', async () => {
  const prev = cfgJson<Record<string, any>>(K.ORG_OVERRIDES) ?? {};
  await setConfig(K.ORG_OVERRIDES, { ...prev, [orgA]: { ...prev[orgA], volMaxGiB: 100 } }, 'apiCaches.int.test');
  await loadConfig();
  try {
    // First use: a new volume of the class. 'deps' has a version, so its copy is a fork grown to the class.
    const sized = await leaseCaches(orgA, [{ tag: 'sized', path: '/s', size_gb: 60 }, { tag: 'deps', path: '/d', size_gb: 20 }, { tag: 'plain', path: '/p' }], 'api:sized', fake);
    try {
      expect(vols.get(sized[0]!.forkVolumeId)!.from).toBeNull();
      expect(vols.get(sized[0]!.forkVolumeId)!.sizeGiB).toBe(100);
      expect(vols.get(sized[1]!.forkVolumeId)!.from).not.toBeNull();
      expect(vols.get(sized[1]!.forkVolumeId)!.sizeGiB).toBe(50);
      // No size_gb: the volume layer's own size.
      expect(vols.get(sized[2]!.forkVolumeId)!.sizeGiB).toBeUndefined();
    } finally {
      await dropCaches(orgA, sized.map((c) => c.leaseId), 'test');
    }
    // Past the org's per-volume limit: refused before any copy is made.
    const ceiling = volLimits(orgA).volMaxGiB;
    expect(ceiling).toBe(100);
    const made = n;
    const err = await leaseCaches(orgA, [{ tag: 'small', path: '/a' }, { tag: 'huge', path: '/h', size_gb: ceiling + 1 }], 'api:huge', fake).catch((e) => e);
    expect(err).toBeInstanceOf(CacheError);
    expect([err.status, err.code]).toEqual([400, 'cache_size_over_limit']);
    expect(n).toBe(made);
    expect((await pg`SELECT count(*)::int AS n FROM runner_sticky_leases WHERE runner_name='api:huge'`)[0]!.n).toBe(0);
  } finally {
    await setConfig(K.ORG_OVERRIDES, prev, 'apiCaches.int.test');
    await loadConfig();
  }
});
