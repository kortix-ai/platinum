// One drive volume on 100 hosts: an open node replica on each and 10,000
// private mounts (100 per host), beside another org's 6,000 open replicas on
// the same hosts with node share across hosts off. Every fan-out of a change
// (the append's, its fallback, the drain, the head-move sync, the minute
// reconcile, the stream's replica list) reaches every receiver of the volume
// in one call, and placement sees every replica host. Bare LIMITs of 500
// mounts, 200 replicas, 5,000 fleet-wide replicas and 64 placement replicas
// used to drop the rest without a trace.
import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeOrg, makeTemplate } from '../test/factories';
import { K, cfgJson, setConfig } from '../config';
import { newCommitId, newVolumeId } from './paths';
import { VOL_V_DRIVE_LOG_INLINE } from './meta';
import { objectStorageForFile } from '../test/objectStorage';
// Volumes follow object storage; a placeholder bucket turns them on.
objectStorageForFile();

const pg = intPg();
const FP = 'f'.repeat(64);
const sha = (c: string) => c.repeat(64).slice(0, 64);
const HOSTS = 100;
const MOUNTS = 10_000;
const OTHER_VOLUMES = 60; // x HOSTS = 6,000 other-org replicas: more than any old page
const RUN = Math.random().toString(36).slice(2, 8);
const FLAGS = [K.VOL_NODE_SHARE, K.VOL_NODE_SHARE_XNODE, K.VOL_SEQ_STREAM, K.ORG_OVERRIDES] as const;
let flagsBefore: Array<{ key: string; value: unknown }> = [];
let ORG = '', OTHER = '', tpl = '';
const VOL = newVolumeId();
const otherVols: string[] = [];
const hostIds = Array.from({ length: HOSTS }, (_, i) => `host_fan_${RUN}_${String(i).padStart(3, '0')}`);
const replicaOf = (i: number) => `vnr_fan_${RUN}_${String(i).padStart(3, '0')}`;
const mountOf = (i: number) => `vmt_fan_${RUN}_${String(i).padStart(5, '0')}`;
const WRITER = mountOf(0);

beforeAll(async () => {
  if (!DB_READY) return;
  flagsBefore = await pg`SELECT key, value FROM app_config WHERE key IN ${pg(FLAGS as unknown as string[])}` as any;
  for (const k of [K.VOL_NODE_SHARE, K.VOL_NODE_SHARE_XNODE, K.VOL_SEQ_STREAM]) await setConfig(k, true, 'fanOut.int');
  ORG = await makeOrg(pg);
  OTHER = await makeOrg(pg);
  const overrides = cfgJson<Record<string, unknown>>(K.ORG_OVERRIDES) || {};
  await setConfig(K.ORG_OVERRIDES, { ...overrides, [OTHER]: { volNodeShareXnode: false } }, 'fanOut.int');
  tpl = await makeTemplate(pg);
  await pg`INSERT INTO hosts (id, region, zone, public_ip, internal_ip, state, cpu_total, ram_total_mb, disk_total_gb, last_heartbeat,
                              created_at, unarchive_refs_v, vol_v, vol_config_fingerprint)
           SELECT h, 'test-dc', 'tz', '203.0.113.98', '10.9.1.1', 'ready', 0, 0, 0, now(), now(), 1, ${VOL_V_DRIVE_LOG_INLINE}, ${FP}
             FROM unnest(${hostIds}::text[]) h`;
  // The other org's replicas first: a read without an order meets them first.
  for (let v = 0; v < OTHER_VOLUMES; v++) {
    const id = newVolumeId();
    const head = newCommitId();
    otherVols.push(id);
    await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, commit_seq, sync_mode)
             VALUES (${id}, ${OTHER}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, 1, 1, 'drive')`;
    await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, sub_path, image_sha, index_sha, size_bytes, s3_written)
             VALUES (${head}, ${id}, ${OTHER}, 1, true, 'init', 'system', '', ${sha('a')}, ${sha('e')}, 1073741824, true)`;
    await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${id}`;
    await pg`INSERT INTO volume_node_replicas (id, volume_id, org_id, host_id, epoch, state)
             SELECT 'vnr_fan_' || ${RUN} || '_o' || ${v}::text || '_' || h, ${id}, ${OTHER}, h, 1, 'open' FROM unnest(${hostIds}::text[]) h`;
  }
  const old = newCommitId();
  const head = newCommitId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, commit_seq, sync_mode)
           VALUES (${VOL}, ${ORG}, ${VOL.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, 1, 2, 'drive')`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, sub_path, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${old}, ${VOL}, ${ORG}, 1, true, 'init', 'system', '', ${sha('a')}, ${sha('e')}, 1073741824, true),
                  (${head}, ${VOL}, ${ORG}, 2, true, 'merge', 'system', '', ${sha('b')}, ${sha('d')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${VOL}`;
  // Replica i on host i, updated i seconds ago: host 99's is the oldest.
  await pg`INSERT INTO volume_node_replicas (id, volume_id, org_id, host_id, epoch, state, mounted_commit_id, updated_at)
           SELECT 'vnr_fan_' || ${RUN} || '_' || lpad(i::text, 3, '0'), ${VOL}, ${ORG}, (${hostIds}::text[])[i + 1], 1, 'open', ${old},
                  now() - make_interval(secs => i)
             FROM generate_series(0, ${HOSTS - 1}) i`;
  await pg`INSERT INTO sandboxes (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb, created_at, runtime)
           SELECT 'sbx_fan_' || ${RUN} || '_' || lpad(i::text, 5, '0'), ${ORG}, ${tpl}, (${hostIds}::text[])[i % ${HOSTS} + 1],
                  'running', 1, 512, 2, now(), 'microvm'
             FROM generate_series(0, ${MOUNTS - 1}) i`;
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, sub_path, generation, base_commit_id, mounted_commit_id, state)
           SELECT 'vmt_fan_' || ${RUN} || '_' || lpad(i::text, 5, '0'), ${VOL}, ${ORG}, 'sbx_fan_' || ${RUN} || '_' || lpad(i::text, 5, '0'),
                  (${hostIds}::text[])[i % ${HOSTS} + 1], '/data', '', 1, ${old}, ${old}, 'mounted'
             FROM generate_series(0, ${MOUNTS - 1}) i`;
  // Host 99's replica serves 64 node attachments: at the cap, so full.
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, sub_path, generation, base_commit_id, mounted_commit_id,
                                      state, share_effective, replica_id)
           SELECT 'vmt_fan_' || ${RUN} || '_n' || lpad(i::text, 2, '0'), ${VOL}, ${ORG}, 'sbx_fan_' || ${RUN} || '_' || lpad(i::text, 5, '0'),
                  ${hostIds[HOSTS - 1]}, '/n', '', 1, ${old}, ${old}, 'mounted', 'node', ${replicaOf(HOSTS - 1)}
             FROM generate_series(0, 63) i`;
  // Statistics as a live database has them: the plan then reads the
  // replicas in host order, the other org's first on every host.
  for (const t of ['hosts', 'volumes', 'volume_mounts', 'volume_node_replicas']) await pg.unsafe(`ANALYZE ${t}`);
}, 120_000);

afterAll(async () => {
  if (!DB_READY) return pg.end();
  const vols = [VOL, ...otherVols];
  await pg`DELETE FROM host_commands WHERE host_id IN ${pg(hostIds)}`;
  await pg`DELETE FROM volume_mounts WHERE volume_id IN ${pg(vols)}`;
  await pg`DELETE FROM volume_node_replicas WHERE volume_id IN ${pg(vols)}`;
  await pg`DELETE FROM volume_drive_log WHERE volume_id IN ${pg(vols)}`;
  await pg`UPDATE volumes SET head_commit_id = NULL WHERE id IN ${pg(vols)}`;
  await pg`DELETE FROM volume_commits WHERE volume_id IN ${pg(vols)}`;
  await pg`DELETE FROM volume_billing_intervals WHERE resource_id IN ${pg(vols)}`;
  await pg`DELETE FROM volumes WHERE id IN ${pg(vols)}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id LIKE ${`sbx_fan_${RUN}_%`}`;
  await pg`DELETE FROM sandboxes WHERE id LIKE ${`sbx_fan_${RUN}_%`}`;
  await pg`DELETE FROM hosts WHERE id IN ${pg(hostIds)}`;
  await pg`DELETE FROM templates WHERE id = ${tpl}`;
  await cleanupOrg(pg, ORG);
  await cleanupOrg(pg, OTHER);
  await pg`DELETE FROM app_config WHERE key IN ${pg(FLAGS as unknown as string[])}`;
  for (const r of flagsBefore) await pg`INSERT INTO app_config (key, value, updated_by) VALUES (${r.key}, ${pg.json(r.value as any)}, 'fanOut.int')`;
  await pg.end();
}, 120_000);

const clear = () => pg`DELETE FROM host_commands WHERE host_id IN ${pg(hostIds)}`;

/** The receivers of `op` commands on our hosts: [mount ids, replica ids, other org's replica ids]. */
async function reached(op: string): Promise<{ mounts: Set<string>; replicas: Set<string>; other: number; inline: number }> {
  const rows = await pg`SELECT c.payload->>'mountId' AS m, c.payload->>'replicaId' AS r, c.payload ? 'entries' AS inl
                          FROM host_commands c WHERE c.host_id IN ${pg(hostIds)} AND c.op = ${op} AND c.status = 'pending'`;
  const mine = (id: string) => id.startsWith(`vnr_fan_${RUN}_`) && !id.startsWith(`vnr_fan_${RUN}_o`);
  return {
    mounts: new Set(rows.filter((x: any) => !x.r).map((x: any) => x.m as string)),
    replicas: new Set(rows.filter((x: any) => x.r && mine(x.r)).map((x: any) => x.r as string)),
    other: rows.filter((x: any) => x.r && !mine(x.r)).length,
    inline: rows.filter((x: any) => x.inl).length,
  };
}

const allMounts = (skip?: string) => new Set(Array.from({ length: MOUNTS }, (_, i) => mountOf(i)).filter((m) => m !== skip));
const allReplicas = () => new Set(Array.from({ length: HOSTS }, (_, i) => replicaOf(i)));

dbTest('an append fans out to all 9,999 other mounts and 100 replicas in one call, carried rows to the first that fit', async () => {
  const { fanOutFresh } = await import('./driveLog');
  await clear();
  // ~1 KiB of carried rows: about 4,000 receivers fit the 4 MiB total, fewer than the 10,099.
  const entries = [{ seq: 1, path: 'a.txt', op: 'put', data: 'x'.repeat(1000) }];
  const carriers = Math.floor((4 << 20) / JSON.stringify(entries).length);
  const sent = await fanOutFresh(VOL, ORG, WRITER, 1, 1, entries);
  const got = await reached('volume.logapply');
  expect(got.mounts).toEqual(allMounts(WRITER));
  expect(got.replicas).toEqual(allReplicas());
  expect(sent).toBe(MOUNTS - 1 + HOSTS);
  expect(got.inline).toBe(carriers);
}, 120_000);

dbTest('the fallback fan-out reaches every mount and replica too', async () => {
  const { fanOutLogApply } = await import('./driveLog');
  await clear();
  expect(await fanOutLogApply(VOL, WRITER, 1)).toBe(MOUNTS - 1 + HOSTS);
  const got = await reached('volume.logapply');
  expect(got.mounts).toEqual(allMounts(WRITER));
  expect(got.replicas).toEqual(allReplicas());
}, 120_000);

dbTest('the minute drain catches up every stalled mount, not the first 500', async () => {
  const { drainDriveLog } = await import('./driveLog');
  await clear();
  const [{ commit }] = await pg`SELECT head_commit_id AS commit FROM volumes WHERE id = ${VOL}`;
  await pg`INSERT INTO volume_drive_log (volume_id, seq, op_id, path, op, commit_id, image_sha, index_sha, mount_id, created_at)
           VALUES (${VOL}, 1, ${`op_fan_${RUN}`}, 'a.txt', 'put', ${commit}, ${sha('b')}, ${sha('d')}, ${WRITER}, now() - interval '1 minute')`;
  await pg`UPDATE volume_mounts SET drive_log_read_seq = 0 WHERE volume_id = ${VOL}`;
  try {
    await drainDriveLog();
    expect((await reached('volume.logapply')).mounts).toEqual(allMounts(WRITER));
  } finally {
    await pg`UPDATE volume_mounts SET drive_log_read_seq = NULL WHERE volume_id = ${VOL}`;
    await pg`DELETE FROM volume_drive_log WHERE volume_id = ${VOL}`;
  }
}, 120_000);

dbTest('a head move syncs all 10,000 mounts and 100 replicas', async () => {
  const { scheduleDriveSync } = await import('./driveSync');
  await clear();
  expect(await scheduleDriveSync(VOL)).toBe(MOUNTS + HOSTS);
  const got = await reached('volume.sync');
  expect(got.mounts).toEqual(allMounts());
  expect(got.replicas).toEqual(allReplicas());
}, 300_000);

dbTest('the minute reconcile reaches every replica of the volume, past 6,000 replicas of an org it skips', async () => {
  const { reconcileDriveSync } = await import('./driveSync');
  await clear();
  await reconcileDriveSync();
  const got = await reached('volume.sync');
  expect(got.mounts).toEqual(allMounts());
  expect(got.replicas).toEqual(allReplicas());
  expect(got.other).toBe(0);
}, 300_000);

dbTest('the stream lists every replica of a streaming volume, past 6,000 replicas of an org that does not stream', async () => {
  const { streamReplicas } = await import('./seqStream');
  const list = await streamReplicas();
  expect(new Set(list.filter((r) => r.volumeId === VOL).map((r) => r.id))).toEqual(allReplicas());
  expect(list.filter((r) => otherVols.includes(r.volumeId))).toEqual([]);
  const some = await streamReplicas(hostIds.slice(0, 3));
  expect(new Set(some.filter((r) => r.volumeId === VOL).map((r) => r.hostId))).toEqual(new Set(hostIds.slice(0, 3)));
}, 60_000);

dbTest('placement prefers all 99 replica hosts with room and knows the 100th, the oldest, is full', async () => {
  const { affinitySnapshot, volumeAffinityHosts } = await import('./mounts');
  const { db } = await import('../db/client');
  const { sql } = await import('drizzle-orm');
  const want = { preferHostIds: new Set(hostIds.slice(0, HOSTS - 1)), fullReplicaHostIds: [hostIds[HOSTS - 1]] };
  const a = await volumeAffinityHosts([{ vol: { id: VOL } }]);
  expect({ preferHostIds: new Set(a.preferHostIds), fullReplicaHostIds: a.fullReplicaHostIds }).toEqual(want);
  expect(a.preferHostIds[0]).toBe(hostIds[0]);
  const [{ s }] = await db.execute(sql`SELECT ${affinitySnapshot(ORG, [VOL])} AS s`) as any[];
  expect({ preferHostIds: new Set(s.preferHostIds), fullReplicaHostIds: s.fullReplicaHostIds }).toEqual(want);
  expect(s.preferHostIds).toEqual(a.preferHostIds);
}, 60_000);
