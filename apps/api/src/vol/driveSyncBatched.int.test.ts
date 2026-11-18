// A drive volume's head moves with 200 receivers behind it (a mount and an
// open node replica on each of 100 hosts): its volume.sync commands go in
// one INSERT, not one awaited insert per receiver, and each row is the one
// enqueueHostCommand writes for it.
import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeOrg, makeTemplate } from '../test/factories';
import { roundTrips } from '../test/roundTrips';
import { K, setConfig } from '../config';
import { newCommitId, newVolumeId } from './paths';
import { VOL_V_REPLICA_SYNC } from './meta';
import { objectStorageForFile } from '../test/objectStorage';
// Volumes follow object storage; a placeholder bucket turns them on.
objectStorageForFile();

const pg = intPg();
const FP = 'c'.repeat(64);
const sha = (c: string) => c.repeat(64).slice(0, 64);
const HOSTS = 100;
const RUN = Math.random().toString(36).slice(2, 8);
const FLAGS = [K.VOL_NODE_SHARE, K.VOL_NODE_SHARE_XNODE] as const;
let flagsBefore: Array<{ key: string; value: unknown }> = [];
let ORG = '', tpl = '';
const VOL = newVolumeId();
const hostIds = Array.from({ length: HOSTS }, (_, i) => `host_syb_${RUN}_${String(i).padStart(3, '0')}`);

beforeAll(async () => {
  if (!DB_READY) return;
  flagsBefore = await pg`SELECT key, value FROM app_config WHERE key IN ${pg(FLAGS as unknown as string[])}` as any;
  for (const k of FLAGS) await setConfig(k, true, 'driveSyncBatched.int');
  ORG = await makeOrg(pg);
  tpl = await makeTemplate(pg);
  await pg`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb, last_heartbeat,
                              created_at, unarchive_refs_v, vol_v, vol_config_fingerprint)
           SELECT h, 'test-dc', 'tz', '203.0.113.99', 'ready', 0, 0, 0, now(), now(), 1, ${VOL_V_REPLICA_SYNC}, ${FP}
             FROM unnest(${hostIds}::text[]) h`;
  const old = newCommitId();
  const head = newCommitId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, commit_seq, sync_mode)
           VALUES (${VOL}, ${ORG}, ${VOL.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, 1, 2, 'drive')`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, sub_path, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${old}, ${VOL}, ${ORG}, 1, true, 'init', 'system', '', ${sha('a')}, ${sha('e')}, 1073741824, true),
                  (${head}, ${VOL}, ${ORG}, 2, true, 'merge', 'system', '', ${sha('b')}, ${sha('d')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${VOL}`;
  await pg`INSERT INTO volume_node_replicas (id, volume_id, org_id, host_id, epoch, state, mounted_commit_id)
           SELECT 'vnr_syb_' || ${RUN} || '_' || lpad(i::text, 3, '0'), ${VOL}, ${ORG}, (${hostIds}::text[])[i + 1], 3, 'open', ${old}
             FROM generate_series(0, ${HOSTS - 1}) i`;
  await pg`INSERT INTO sandboxes (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb, created_at, runtime)
           SELECT 'sbx_syb_' || ${RUN} || '_' || lpad(i::text, 3, '0'), ${ORG}, ${tpl}, (${hostIds}::text[])[i + 1], 'running', 1, 512, 2, now(), 'microvm'
             FROM generate_series(0, ${HOSTS - 1}) i`;
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, sub_path, generation, base_commit_id, mounted_commit_id, state)
           SELECT 'vmt_syb_' || ${RUN} || '_' || lpad(i::text, 3, '0'), ${VOL}, ${ORG}, 'sbx_syb_' || ${RUN} || '_' || lpad(i::text, 3, '0'),
                  (${hostIds}::text[])[i + 1], '/data', '', 1, ${old}, ${old}, 'mounted'
             FROM generate_series(0, ${HOSTS - 1}) i`;
}, 60_000);

afterAll(async () => {
  if (!DB_READY) return pg.end();
  await pg`DELETE FROM host_commands WHERE host_id IN ${pg(hostIds)}`;
  await pg`DELETE FROM volume_mounts WHERE volume_id = ${VOL}`;
  await pg`DELETE FROM volume_node_replicas WHERE volume_id = ${VOL}`;
  await pg`UPDATE volumes SET head_commit_id = NULL WHERE id = ${VOL}`;
  await pg`DELETE FROM volume_commits WHERE volume_id = ${VOL}`;
  await pg`DELETE FROM volume_billing_intervals WHERE resource_id = ${VOL}`;
  await pg`DELETE FROM volumes WHERE id = ${VOL}`;
  await pg`DELETE FROM sandboxes WHERE id LIKE ${`sbx_syb_${RUN}_%`}`;
  await pg`DELETE FROM hosts WHERE id IN ${pg(hostIds)}`;
  await pg`DELETE FROM templates WHERE id = ${tpl}`;
  await cleanupOrg(pg, ORG);
  await pg`DELETE FROM app_config WHERE key IN ${pg(FLAGS as unknown as string[])}`;
  for (const r of flagsBefore) await pg`INSERT INTO app_config (key, value, updated_by) VALUES (${r.key}, ${pg.json(r.value as any)}, 'driveSyncBatched.int')`;
  await pg.end();
}, 60_000);

/** Our hosts' volume.sync rows, every column but the id and the insert time, keyed by receiver. */
async function written(): Promise<Map<string, unknown>> {
  const rows = await pg`SELECT c.payload->>'mountId' AS k, to_jsonb(c) - 'id' - 'created_at' AS row FROM host_commands c
                         WHERE c.host_id IN ${pg(hostIds)} AND c.op = 'volume.sync' ORDER BY c.id`;
  return new Map(rows.map((r: any) => [r.k as string, r.row]));
}

dbTest('a head move behind 200 receivers queues their syncs in one INSERT, each row as enqueueHostCommand writes it', async () => {
  const { scheduleDriveSync } = await import('./driveSync');
  const { enqueueHostCommand } = await import('../hostCommandPolicy');
  await pg`DELETE FROM host_commands WHERE host_id IN ${pg(hostIds)}`;
  const { result, rt, stmts } = await roundTrips(() => scheduleDriveSync(VOL), 1);
  expect(result).toBe(2 * HOSTS);
  // The two receiver reads and one insert, whatever the receiver count.
  expect(stmts.length).toBeLessThanOrEqual(3);
  expect(rt).toBeLessThanOrEqual(3);
  const ids = (await pg`SELECT id FROM host_commands WHERE host_id IN ${pg(hostIds)} AND op = 'volume.sync' ORDER BY created_at, id`).map((r: any) => r.id as string);
  expect(ids.length).toBe(2 * HOSTS);
  for (const id of ids) expect(id).toMatch(/^cmd_[0-9A-HJKMNP-TV-Z]{26}$/);
  const batched = await written();
  // The same receivers, each through enqueueHostCommand.
  const cmds = await pg`SELECT host_id, sandbox_id, payload FROM host_commands WHERE host_id IN ${pg(hostIds)} AND op = 'volume.sync'`;
  await pg`DELETE FROM host_commands WHERE host_id IN ${pg(hostIds)}`;
  for (const c of cmds as any[]) await enqueueHostCommand({ hostId: c.host_id, sandboxId: c.sandbox_id, op: 'volume.sync', payload: c.payload });
  expect(batched.size).toBe(2 * HOSTS);
  expect(batched).toEqual(await written());
}, 60_000);
