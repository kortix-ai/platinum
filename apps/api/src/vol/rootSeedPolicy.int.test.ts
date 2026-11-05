// vol.root_seed_policy, against a real schema. The default (eager) must build
// and retire seeds exactly as before the policy existed: every ready build
// queues its default disk size and PT_ROOT_SEED_SIZES_GB while
// flags.vol_root_volume_enabled is on. lazy builds a seed only for the sizes
// root volumes were made at from the template recently (none for a template
// nobody boots a root volume from), and retires the seeds no create used, in
// two steps: the row first, the seed's files a trash window later.
import { afterAll, beforeAll, beforeEach, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeTemplate } from '../test/factories';

const deletes: string[] = [];
const server = Bun.serve({
  port: 0,
  fetch(req) {
    if (req.method === 'DELETE') deletes.push(new URL(req.url).pathname.split('/').slice(2).map(decodeURIComponent).join('/'));
    return new Response(null, { status: 204 });
  },
});
process.env.PT_S3_BUCKET = `seedpolicy-${crypto.randomUUID()}`;
process.env.PT_S3_ENDPOINT = `http://127.0.0.1:${server.port}`;
process.env.PT_S3_REGION = 'test';
process.env.PT_S3_PREFIX = 'it';
process.env.PT_S3_ACCESS_KEY = 'test';
process.env.PT_S3_SECRET_KEY = 'test';

const rv = await import('./rootVolume');
const { volS3, volStorageFingerprint, __setVolCopyImpl } = await import('./s3');
const { setConfig, resetConfig, K } = await import('../config');

const pg = DB_READY ? intPg() : (null as any);
const H = 3_600_000;
const DAY = 24 * H;
const GIB = 1024 ** 3;
const by = 'rootSeedPolicy.int';
const sha = (c: string) => c.repeat(64).slice(0, 64);
const fp = () => volStorageFingerprint(volS3()!.cfg);
const stateKey = (key: string) => `vol.rootfs.${fp()}.${key}`;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
let orgId = '';
let host = '';
const tplIds: string[] = [];
const vols: string[] = [];

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  host = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET vol_v = 12, vol_config_fingerprint = ${fp()}, internal_ip = '127.0.0.1', proxy_reachable = true,
             last_heartbeat = now() WHERE id = ${host}`;
});
beforeEach(async () => {
  if (!DB_READY) return;
  deletes.length = 0;
  __setVolCopyImpl(null);
  await pg`DELETE FROM region_state WHERE key LIKE ${`vol.rootfs.${fp()}.%`}`;
  await resetConfig(K.VOL_ROOT_SEED_POLICY, by).catch(() => {});
  await resetConfig(K.VOL_PLATFORM_SWEEP, by).catch(() => {});
  await setConfig(K.VOL_ROOT_VOLUME, true, by);
});
afterAll(async () => {
  server.stop(true);
  __setVolCopyImpl(null);
  if (!DB_READY) return;
  await resetConfig(K.VOL_ROOT_SEED_POLICY, by).catch(() => {});
  await resetConfig(K.VOL_PLATFORM_SWEEP, by).catch(() => {});
  await resetConfig(K.VOL_ROOT_VOLUME, by).catch(() => {});
  await pg`DELETE FROM host_commands WHERE host_id = ${host}`;
  for (const v of vols) {
    await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volumes WHERE id = ${v}`;
  }
  await pg`DELETE FROM region_state WHERE key LIKE ${`vol.rootfs.${fp()}.%`}`;
  await pg`DELETE FROM templates WHERE id = ANY(${tplIds})`;
  await pg`DELETE FROM hosts WHERE id = ${host}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

/** A ready template on the test host, as reapRootSeeds and rootSeedKey read it. */
async function tpl(state = 'ready') {
  const id = await makeTemplate(pg, { state, hostId: host });
  tplIds.push(id);
  const [row] = await pg`SELECT id, rootfs_path, content_hash, manifest_s3_key, total_size_bytes, manifest_sha256 FROM templates WHERE id = ${id}`;
  return {
    id, rootfsPath: row.rootfs_path, contentHash: row.content_hash, manifestS3Key: row.manifest_s3_key,
    totalSizeBytes: row.total_size_bytes == null ? null : Number(row.total_size_bytes), manifestSha256: row.manifest_sha256,
  };
}
async function seedRow(key: string, value: Record<string, unknown>) {
  await pg`INSERT INTO region_state (key, value, updated_by) VALUES (${stateKey(key)}, ${pg.json(value)}, ${by})
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
}
const queued = async (templateId: string) => (await pg`
  SELECT payload->>'key' AS key, (payload->>'sizeGiB')::int AS size FROM host_commands
   WHERE op = 'volume.gateway.mkrootfs' AND payload->>'templateId' = ${templateId} ORDER BY size`) as Array<{ key: string; size: number }>;

dbTest('eager (the default): a ready build queues its default disk size and 10 GiB, exactly as before the policy', async () => {
  const t = await tpl();
  expect(await rv.buildRootSeedsForTemplate(t.id)).toBe(2);
  // makeTemplate's default_disk_gb is 2; PT_ROOT_SEED_SIZES_GB is unset (10).
  expect(await queued(t.id)).toEqual([{ key: rv.rootSeedKey(t, 2), size: 2 }, { key: rv.rootSeedKey(t, 10), size: 10 }]);
  expect(rv.seedSizesFor({ ...t, defaultDiskGb: 2 })).toEqual([2, 10]);
  // A seed already built is not queued again; one in flight is not queued twice.
  expect(await rv.buildRootSeedsForTemplate(t.id)).toBe(0);
  expect((await queued(t.id)).length).toBe(2);
  // Off globally: nothing, as before (an org override alone builds on its first create).
  const off = await tpl();
  await setConfig(K.VOL_ROOT_VOLUME, false, by);
  expect(await rv.buildRootSeedsForTemplate(off.id)).toBe(0);
  expect(await queued(off.id)).toEqual([]);
});

dbTest('lazy: a build of a template no root volume was made from queues nothing; one in use queues only the sizes it was used at', async () => {
  await setConfig(K.VOL_ROOT_SEED_POLICY, 'lazy', by);
  const unused = await tpl();
  expect(await rv.buildRootSeedsForTemplate(unused.id)).toBe(0);
  expect(await queued(unused.id)).toEqual([]);

  const used = await tpl();
  // The previous build's seeds: one used yesterday at 20 GiB (retired since:
  // a rebuild retires the old key, its use still counts), one last used a
  // month ago at 40 GiB.
  await seedRow(`${used.id}-0000000000aa-20`, { templateId: used.id, imageSha: sha('a'), indexSha: sha('b'), at: ago(20 * DAY), usedAt: ago(DAY), reapedAt: ago(H) });
  await seedRow(`${used.id}-0000000000bb-40`, { templateId: used.id, imageSha: sha('a'), indexSha: sha('b'), at: ago(60 * DAY), usedAt: ago(30 * DAY) });
  expect(await rv.usedSeedSizes(fp(), used.id)).toEqual([20]);
  expect(await rv.buildRootSeedsForTemplate(used.id)).toBe(1);
  expect(await queued(used.id)).toEqual([{ key: rv.rootSeedKey(used, 20), size: 20 }]);
});

dbTest('a create stamps its seed used (at most hourly); a retired seed serves no create', async () => {
  __setVolCopyImpl(async () => {});
  const t = await tpl();
  const key = rv.rootSeedKey(t, 2);
  await seedRow(key, { templateId: t.id, imageSha: sha('1'), indexSha: sha('2'), sizeBytes: 2 * GIB, at: ago(10 * DAY) });
  const v = await rv.createRootVolume(orgId, t, 2, { kind: 'system', id: 'test', userId: null } as any);
  vols.push(v.id);
  let used: string | null = null;
  for (let i = 0; i < 40 && !used; i++) {
    [{ used }] = await pg`SELECT value->>'usedAt' AS used FROM region_state WHERE key = ${stateKey(key)}`;
    if (!used) await Bun.sleep(50);
  }
  expect(Date.now() - Date.parse(used!)).toBeLessThan(60_000);
  expect(await rv.rootSeed(fp(), key, 2)).not.toBeNull();
  await pg`UPDATE region_state SET value = value || ${pg.json({ reapedAt: ago(0) })} WHERE key = ${stateKey(key)}`;
  expect(await rv.rootSeed(fp(), key, 2)).toBeNull();
});

dbTest('a seed whose files are gone: as before by default (the copy error), forgotten and 503 when retiring in two steps', async () => {
  __setVolCopyImpl(async (src, dst) => { throw new Error(`CopyObject ${src} -> ${dst}: HTTP 404: <Error><Code>NoSuchKey</Code></Error>`); });
  const t = await tpl();
  const key = rv.rootSeedKey(t, 2);
  await seedRow(key, { templateId: t.id, imageSha: sha('1'), indexSha: sha('2'), sizeBytes: 2 * GIB, at: ago(DAY) });
  const author = { kind: 'system', id: 'test', userId: null } as any;
  await expect(rv.createRootVolume(orgId, t, 2, author)).rejects.toThrow(/HTTP 404/);
  expect((await pg`SELECT 1 FROM region_state WHERE key = ${stateKey(key)}`).length).toBe(1);
  await setConfig(K.VOL_ROOT_SEED_POLICY, 'lazy', by);
  await expect(rv.createRootVolume(orgId, t, 2, author)).rejects.toMatchObject({ status: 503 });
  expect((await pg`SELECT 1 FROM region_state WHERE key = ${stateKey(key)}`).length).toBe(0);
});

dbTest('lazy: idle seeds are retired, used ones kept; a retired seed\'s files go only after the grace, then its row', async () => {
  await setConfig(K.VOL_ROOT_SEED_POLICY, 'lazy', by);
  const t = await tpl();
  const idle = rv.rootSeedKey(t, 2);
  const used = rv.rootSeedKey(t, 10);
  const legacy = `legacy_${crypto.randomUUID().slice(0, 8)}-000000000000-10`;
  const expired = `${t.id}-0000000000cc-30`;
  const graced = `${t.id}-0000000000dd-40`;
  await seedRow(idle, { templateId: t.id, at: ago(10 * DAY) });
  await seedRow(used, { templateId: t.id, at: ago(10 * DAY), usedAt: ago(DAY) });
  await seedRow(legacy, { at: ago(10 * DAY) });
  await seedRow(expired, { templateId: t.id, at: ago(20 * DAY), reapedAt: ago(3 * DAY) });
  await seedRow(graced, { templateId: t.id, at: ago(20 * DAY), reapedAt: ago(H) });

  expect(await rv.reapRootSeeds()).toEqual({ retired: 2, deleted: 1 });
  const rows = new Map<string, any>((await pg`SELECT key, value FROM region_state WHERE key LIKE ${`vol.rootfs.${fp()}.%`}`).map((r: any) => [r.key, r.value]));
  expect(rows.get(stateKey(idle))?.reapedAt).toBeString();
  expect(rows.get(stateKey(legacy))?.reapedAt).toBeString();
  expect(rows.get(stateKey(used))?.reapedAt).toBeUndefined();
  expect(rows.has(stateKey(expired))).toBe(false);
  expect(rows.get(stateKey(graced))?.reapedAt).toBeString();
  // Only the seed past its grace lost its files, index first.
  expect(deletes).toEqual([`it/vol/_platform/rootfs/${expired}/index.bin`, `it/vol/_platform/rootfs/${expired}/image.json`]);

  // A second cycle retires nothing more; the two just retired keep their files.
  deletes.length = 0;
  expect(await rv.reapRootSeeds()).toEqual({ retired: 0, deleted: 0 });
  expect(deletes).toEqual([]);
  // A grace later they go (the used one, last used a day ago, is still not idle).
  expect(await rv.reapRootSeeds(Date.now() + 3 * DAY)).toEqual({ retired: 0, deleted: 3 });
  // Unused for a week, it is retired too.
  expect(await rv.reapRootSeeds(Date.now() + 7 * DAY)).toEqual({ retired: 1, deleted: 0 });
});

dbTest('the platform sweep on alone also retires in two steps, by the eager rule', async () => {
  await setConfig(K.VOL_PLATFORM_SWEEP, 'dry_run', by);
  expect(rv.seedTwoPhase()).toBe(true);
  const gone = await tpl('failed');
  const key = rv.rootSeedKey(gone, 10);
  await seedRow(key, { templateId: gone.id, at: ago(2 * H) });
  const idle = await tpl();
  const idleKey = rv.rootSeedKey(idle, 10);
  await seedRow(idleKey, { templateId: idle.id, at: ago(30 * DAY) });
  const r = await rv.reapRootSeeds();
  expect(r).toEqual({ retired: 1, deleted: 0 });
  const [row] = await pg`SELECT value FROM region_state WHERE key = ${stateKey(key)}`;
  expect(row.value.reapedAt).toBeString();
  // eager: a current seed is never retired for being idle.
  const [kept] = await pg`SELECT value FROM region_state WHERE key = ${stateKey(idleKey)}`;
  expect(kept.value.reapedAt).toBeUndefined();
  expect(deletes.filter((d) => d.includes(key))).toEqual([]);
});
