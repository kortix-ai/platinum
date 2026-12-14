// GET /v1/volumes/{v} reads its volume in one statement (vol/volumeView.ts),
// and that statement answers what the separate reads it replaced answered.
//
// The oracle below is those reads as they were written before (the live mount
// count, the stored-bytes estimate, the mounted folders and their sizes, the
// durability on the live writable mounts, the connected bucket), run against
// the same rows: every case the view must agree with them on.
//
// Run:
//   DATABASE_URL=... bun test src/vol/volumeView.int.test.ts
import { afterAll, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { and, eq, gt, isNull, ne, or, sql } from 'drizzle-orm';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg } from '../test/factories';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '';
let HOST = '';
let OLD_HOST = '';
const RUN = `${process.pid}${Date.now().toString(36)}`.toUpperCase().replace(/[^0-9A-Z]/g, '');
let n = 0;
const vid = () => `vol_${(RUN + String(++n).padStart(6, '0')).padStart(26, '0').slice(-26)}`.replace(/[ILOU]/g, '0');

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg);
  OLD_HOST = await makeHost(pg);
  await pg`UPDATE hosts SET vol_v = 99 WHERE id = ${HOST}`;
  await pg`UPDATE hosts SET vol_v = 1 WHERE id = ${OLD_HOST}`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM volume_source_runs WHERE org_id = ${ORG}`;
  await pg`DELETE FROM volume_sources WHERE org_id = ${ORG}`;
  await pg`DELETE FROM volume_commit_intents WHERE org_id = ${ORG}`;
  await pg`DELETE FROM volume_mounts WHERE org_id = ${ORG}`;
  await pg`DELETE FROM volume_subimages WHERE volume_id IN (SELECT id FROM volumes WHERE org_id = ${ORG})`;
  await pg`DELETE FROM volume_commits WHERE org_id = ${ORG}`;
  await pg`DELETE FROM volume_billing_intervals WHERE org_id = ${ORG}`;
  await pg`DELETE FROM volumes WHERE org_id = ${ORG}`;
  await pg`DELETE FROM volume_org_usage WHERE org_id = ${ORG}`;
  await cleanupOrg(pg, ORG);
  await pg`DELETE FROM hosts WHERE id IN (${HOST}, ${OLD_HOST})`;
  await pg.end();
}, 60_000);

async function volume(o: { durability?: string; syncMode?: string; unique?: number } = {}): Promise<{ id: string; name: string }> {
  const id = vid();
  const name = `vv-${RUN.toLowerCase()}-${n}`;
  await pg!`INSERT INTO volumes (id, org_id, name, size_gb, state, type, driver, unique_bytes, swept_at, durability, sync_mode)
            VALUES (${id}, ${ORG}, ${name}, 10, 'available', 'vol', 'vold', ${o.unique ?? 1000}, now() - interval '2 hours',
                    ${o.durability ?? 'async'}, ${o.syncMode ?? 'drive'})`;
  return { id, name };
}

async function mount(volumeId: string, o: { state?: string; subPath?: string; readOnly?: boolean; ended?: boolean; held?: boolean;
  exclusive?: boolean; mountPath?: string; host?: string | null; opened?: string | null } = {}): Promise<string> {
  const id = `vm_${RUN}${++n}`;
  await pg!`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, sub_path, read_only, exclusive, state, unmounted_at, retry_at, opened_durability, generation)
            VALUES (${id}, ${volumeId}, ${ORG}, ${'sbx_' + id}, ${o.host === undefined ? HOST : o.host}, ${o.mountPath ?? `/m/${n}`}, ${o.subPath ?? ''},
                    ${o.readOnly ?? false}, ${o.exclusive ?? false}, ${o.state ?? 'mounted'},
                    ${o.ended ? new Date() : null}, ${o.held ? new Date(Date.now() + 60_000) : null}, ${o.opened ?? null}, 1)`;
  return id;
}

async function subimage(volumeId: string, subPath: string, bytes: number, ageDays: number): Promise<string> {
  const commit = `vc_${RUN}${++n}`;
  await pg!`INSERT INTO volume_subimages (volume_id, commit_id, sub_path, image_sha, index_sha, size_bytes, content_bytes, created_at, last_used_at)
            VALUES (${volumeId}, ${commit}, ${subPath}, 'img', 'idx', ${bytes}, ${bytes},
                    now() - make_interval(days => ${ageDays}), now() - make_interval(days => ${ageDays}))`;
  return commit;
}

/** The reads GET /v1/volumes/{v} made before it read in one statement. */
async function before(orgId: string, v: string) {
  const { db } = await import('../db/client');
  const { hosts, volumeMounts, volumeSubimages } = await import('../db/schema');
  const { resolveVolume, liveMountCounts } = await import('./service');
  const { sourceView } = await import('./source/service');
  const { subPathMaxBytes } = await import('./limits');
  const vol = await resolveVolume(orgId, v);
  if (!vol) return null;
  const [r] = await db.execute(sql`
    SELECT (SELECT v.unique_bytes FROM volumes v WHERE v.id = ${vol.id})::bigint
             + (SELECT COALESCE(sum(g.u), 0)::bigint FROM volumes v
                  CROSS JOIN LATERAL (SELECT COALESCE(sum(cu.uploaded_bytes), 0) AS u FROM volume_commit_uploads cu
                                       WHERE cu.volume_id = v.id AND cu.created_at > COALESCE(v.swept_at, '-infinity'::timestamptz)) g
                 WHERE v.id = ${vol.id}) AS b,
           (SELECT COALESCE(sum(pending_bytes), 0)::bigint FROM volume_commit_intents
              WHERE org_id = ${vol.orgId} AND volume_id = ${vol.id} AND state = 'active' AND pending_bytes > 0 AND lease_expires_at > now())
         + (SELECT COALESCE(sum(pending_bytes), 0)::bigint FROM volume_commit_intents
              WHERE org_id = ${vol.orgId} AND volume_id = ${vol.id} AND upload_id IS NOT NULL AND state <> 'done' AND pending_bytes > 0
                AND COALESCE(finished_at, lease_expires_at) > now() - interval '48 hours'
                AND NOT (state = 'active' AND lease_expires_at > now())) AS p`) as any[];
  const stored = Number(r?.b ?? 0) + Number(r?.p ?? 0);
  const [live, derived] = await Promise.all([
    db.selectDistinct({ p: volumeMounts.subPath }).from(volumeMounts)
      .where(and(eq(volumeMounts.volumeId, vol.id), isNull(volumeMounts.unmountedAt), ne(volumeMounts.subPath, ''))),
    db.selectDistinct({ p: volumeSubimages.subPath }).from(volumeSubimages)
      .where(and(eq(volumeSubimages.volumeId, vol.id),
        or(gt(volumeSubimages.lastUsedAt, sql`now() - make_interval(days => 7)`), gt(volumeSubimages.createdAt, sql`now() - make_interval(days => 7)`)))),
  ]);
  const names = [...new Set([...live, ...derived].map((x) => x.p).filter(Boolean))].sort();
  let folders: unknown[] = [];
  if (names.length) {
    const rows = await db.execute(sql`
      SELECT DISTINCT ON (sub_path) sub_path, commit_id, content_bytes, created_at FROM volume_subimages
       WHERE volume_id = ${vol.id} AND sub_path IN (${sql.join(names.map((f) => sql`${f}`), sql`, `)})
       ORDER BY sub_path, created_at DESC`) as any[];
    const by = new Map(rows.map((x: any) => [String(x.sub_path), x]));
    folders = names.map((f) => {
      const x: any = by.get(f);
      return { path: `/${f}`, bytes: x ? Number(x.content_bytes) : null, commit_id: x?.commit_id ?? null,
        measured_at: x ? new Date(x.created_at).toISOString() : null, max_bytes: subPathMaxBytes(vol), mountable: true };
    });
  }
  const mounts = await db.select({ m: volumeMounts, hostVolV: hosts.volV }).from(volumeMounts)
    .leftJoin(hosts, eq(hosts.id, volumeMounts.hostId))
    .where(and(eq(volumeMounts.volumeId, vol.id), isNull(volumeMounts.unmountedAt), eq(volumeMounts.readOnly, false)));
  const { durabilityEffectiveOf } = await import('./mounts');
  const durability = durabilityEffectiveOf(vol, mounts.map((x: any) => ({ ...x.m, hostVolV: x.hostVolV })));
  return { vol, liveMounts: (await liveMountCounts([vol.id])).get(vol.id) ?? 0, stored, folders, durability, source: await sourceView(vol.orgId, vol.id) };
}

async function same(v: string) {
  const { readVolumeView } = await import('./volumeView');
  const { sourceView } = await import('./source/service');
  const got = await readVolumeView(ORG, v);
  const want = await before(ORG, v);
  expect(got === null).toBe(want === null);
  if (!got || !want) return got;
  expect(got.vol).toEqual(want.vol);
  expect(got.liveMounts).toBe(want.liveMounts);
  expect(got.stored).toBe(want.stored);
  expect(got.folders).toEqual(want.folders as any);
  expect(got.durability).toEqual(want.durability);
  expect(got.sourceId ? await sourceView(ORG, got.vol.id) : null).toEqual(want.source);
  return got;
}

dbTest('a volume with nothing on it reads as the separate reads did, by name (any case) and by id', async () => {
  const v = await volume();
  const g = await same(v.name);
  expect(g!.liveMounts).toBe(0);
  expect(g!.folders).toEqual([]);
  expect(g!.durability).toEqual({ durability_effective: 'async', durability_fallback_reason: null });
  await same(v.name.toUpperCase());
  await same(v.id);
  expect(await same('no-such-volume')).toBeNull();
});

dbTest('live mounts count only live, unheld rows; folders are the live sub_path mounts and the recently used images, newest size each', async () => {
  const v = await volume();
  await mount(v.id, { state: 'mounted' });
  await mount(v.id, { state: 'pending' });
  await mount(v.id, { state: 'unflushed' });
  await mount(v.id, { state: 'parked' }); // not live
  await mount(v.id, { state: 'lost' }); // not live
  await mount(v.id, { state: 'pending', held: true }); // held: a request with no device
  await mount(v.id, { state: 'unmounted', ended: true });
  await mount(v.id, { state: 'mounted', subPath: 'media' });
  await mount(v.id, { state: 'mounted', subPath: 'Zeta' });
  await mount(v.id, { state: 'unmounted', subPath: 'gone', ended: true });
  await subimage(v.id, 'media', 100, 30);
  const newest = await subimage(v.id, 'media', 200, 1);
  await subimage(v.id, 'docs', 300, 2); // used lately, not mounted now
  await subimage(v.id, 'old', 400, 30); // neither
  const g = await same(v.name);
  expect(g!.liveMounts).toBe(5);
  expect(g!.folders.map((f) => f.path)).toEqual(['/Zeta', '/docs', '/media']);
  expect(g!.folders.find((f) => f.path === '/media')).toMatchObject({ bytes: 200, commit_id: newest });
  expect(g!.folders.find((f) => f.path === '/Zeta')).toMatchObject({ bytes: null, commit_id: null, measured_at: null });
});

dbTest('durability: fsync on peer mounts, the first commit mount names the fallback, not_mounted with none', async () => {
  const none = await volume({ durability: 'fsync' });
  expect((await same(none.name))!.durability).toEqual({ durability_effective: null, durability_fallback_reason: 'not_mounted' });
  const peer = await volume({ durability: 'fsync' });
  await mount(peer.id, { mountPath: '/', opened: 'peer' });
  await mount(peer.id, { readOnly: true }); // read-only mounts are not asked
  expect((await same(peer.name))!.durability).toEqual({ durability_effective: 'fsync', durability_fallback_reason: null });
  const restart = await volume({ durability: 'fsync' });
  await mount(restart.id, { mountPath: '/', exclusive: true });
  expect((await same(restart.name))!.durability).toEqual({ durability_effective: 'async', durability_fallback_reason: 'restart_pending' });
  const old = await volume({ durability: 'fsync' });
  await mount(old.id, { mountPath: '/', host: OLD_HOST });
  expect((await same(old.name))!.durability).toEqual({ durability_effective: 'async', durability_fallback_reason: 'host_too_old' });
  const shared = await volume({ durability: 'fsync' });
  await mount(shared.id, {});
  expect((await same(shared.name))!.durability).toEqual({ durability_effective: 'async', durability_fallback_reason: 'shared_mount' });
  const noHost = await volume({ durability: 'fsync' });
  await mount(noHost.id, { mountPath: '/', host: null });
  expect((await same(noHost.name))!.durability).toEqual({ durability_effective: 'async', durability_fallback_reason: 'no_host' });
});

dbTest('stored bytes: the swept bytes, uploads since the sweep and open reservations', async () => {
  const v = await volume({ unique: 5000 });
  await pg!`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, stats, created_at)
            VALUES (${`vc_${RUN}${++n}`}, ${v.id}, ${ORG}, NULL, false, 'side', 'sandbox', 'img', 'idx', 1, true, ${pg!.json({ uploadedBytes: 700 })}, now() - interval '1 hour'),
                   (${`vc_${RUN}${++n}`}, ${v.id}, ${ORG}, NULL, false, 'side', 'sandbox', 'img', 'idx', 1, true, ${pg!.json({ uploadedBytes: 900 })}, now() - interval '3 hours')`;
  await pg!`INSERT INTO volume_commit_intents (id, volume_id, org_id, host_id, commit_id, lease_expires_at, state, pending_bytes)
            VALUES (${`vci_${RUN}${++n}`}, ${v.id}, ${ORG}, ${HOST}, ${`vc_${RUN}${n}`}, now() + interval '5 minutes', 'active', 64)`;
  const g = await same(v.name);
  expect(g!.stored).toBe(5000 + 700 + 64);
});

dbTest('a connected bucket is named by id and read as before; a disconnected one is not', async () => {
  const v = await volume();
  const src = `vsrc_${RUN}${++n}`;
  await pg!`INSERT INTO volume_sources (id, org_id, volume_id, provider, endpoint, region, bucket)
            VALUES (${src}, ${ORG}, ${v.id}, 's3', 'https://s3.example.test', 'eu', 'b')`;
  expect((await same(v.name))!.sourceId).toBe(src);
  await pg!`UPDATE volume_sources SET disconnected_at = now() WHERE id = ${src}`;
  expect((await same(v.name))!.sourceId).toBeNull();
});

dbTest('the view is one statement', async () => {
  const { statementsRunBy } = await import('../test/statementLog');
  const { readVolumeView } = await import('./volumeView');
  const v = await volume({ durability: 'fsync' });
  await mount(v.id, { subPath: 'media' });
  await subimage(v.id, 'media', 10, 1);
  const ran = await statementsRunBy(() => readVolumeView(ORG, v.name));
  expect(ran.length).toBe(1);
});
