// A drive volume with more receivers than one page of a fan-out (FAN_OUT_PAGE)
// and one mount pinned to a commit: a head move's volume.sync and an append's
// volume.logapply reach every receiver, page by page with one insert per
// page, and the pinned mount gets neither.
import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, DB_READY, intPg } from '../test/integration';
import { cleanupOrg, makeOrg, makeTemplate } from '../test/factories';
import { roundTrips } from '../test/roundTrips';
import { newCommitId, newVolumeId } from './paths';
import { VOL_V_DRIVE_LOG_INLINE } from './meta';
import { FAN_OUT_PAGE } from './pages';
import { objectStorageForFile } from '../test/objectStorage';
// Volumes follow object storage; a placeholder bucket turns them on.
objectStorageForFile();

const pg = intPg();
const FP = 'c'.repeat(64);
const sha = (c: string) => c.repeat(64).slice(0, 64);
const HOSTS = 4;
// Two full pages and one row more.
const N = 2 * FAN_OUT_PAGE + 1;
const RUN = Math.random().toString(36).slice(2, 8);
let ORG = '', tpl = '';
const VOL = newVolumeId();
const hostIds = Array.from({ length: HOSTS }, (_, i) => `host_fop_${RUN}_${i}`);
const mountId = (i: number) => `vmt_fop_${RUN}_${String(i).padStart(4, '0')}`;
const eligible = Array.from({ length: N }, (_, i) => mountId(i));
const PINNED = `vmt_fop_${RUN}_pinned`;

beforeAll(async () => {
  if (!DB_READY) return;
  ORG = await makeOrg(pg);
  tpl = await makeTemplate(pg);
  await pg`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb, last_heartbeat,
                              created_at, unarchive_refs_v, vol_v, vol_config_fingerprint)
           SELECT h, 'test-dc', 'tz', '203.0.113.98', 'ready', 0, 0, 0, now(), now(), 1, ${VOL_V_DRIVE_LOG_INLINE}, ${FP}
             FROM unnest(${hostIds}::text[]) h`;
  const old = newCommitId();
  const head = newCommitId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, commit_seq, sync_mode)
           VALUES (${VOL}, ${ORG}, ${VOL.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, 1, 2, 'drive')`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, sub_path, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${old}, ${VOL}, ${ORG}, 1, true, 'init', 'system', '', ${sha('a')}, ${sha('e')}, 1073741824, true),
                  (${head}, ${VOL}, ${ORG}, 2, true, 'merge', 'system', '', ${sha('b')}, ${sha('d')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${VOL}`;
  const ids = [...eligible, PINNED];
  await pg`INSERT INTO sandboxes (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb, created_at, runtime)
           SELECT 'sbx' || substr(m, 4), ${ORG}, ${tpl}, (${hostIds}::text[])[(i % ${HOSTS}) + 1], 'running', 1, 512, 2, now(), 'microvm'
             FROM unnest(${ids}::text[]) WITH ORDINALITY AS u(m, i)`;
  // Every mount behind head; the pinned one shows the old commit for good.
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, sub_path, generation, base_commit_id, mounted_commit_id,
                                      pinned_commit_id, state)
           SELECT m, ${VOL}, ${ORG}, 'sbx' || substr(m, 4), (${hostIds}::text[])[(i % ${HOSTS}) + 1], '/data', '', 1, ${old}, ${old},
                  CASE WHEN m = ${PINNED} THEN ${old} END, 'mounted'
             FROM unnest(${ids}::text[]) WITH ORDINALITY AS u(m, i)`;
}, 120_000);

afterAll(async () => {
  if (!DB_READY) return pg.end();
  await pg`DELETE FROM host_commands WHERE host_id IN ${pg(hostIds)}`;
  await pg`DELETE FROM volume_mounts WHERE volume_id = ${VOL}`;
  await pg`UPDATE volumes SET head_commit_id = NULL WHERE id = ${VOL}`;
  await pg`DELETE FROM volume_commits WHERE volume_id = ${VOL}`;
  await pg`DELETE FROM volume_billing_intervals WHERE resource_id = ${VOL}`;
  await pg`DELETE FROM volumes WHERE id = ${VOL}`;
  await pg`DELETE FROM sandboxes WHERE id LIKE ${`sbx_fop_${RUN}_%`}`;
  await pg`DELETE FROM hosts WHERE id IN ${pg(hostIds)}`;
  await pg`DELETE FROM templates WHERE id = ${tpl}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
}, 120_000);

/** Commands of `op` per receiver mount. */
async function perMount(op: string): Promise<Map<string, number>> {
  const rows = await pg`SELECT payload->>'mountId' AS m, count(*)::int AS n FROM host_commands
                         WHERE host_id IN ${pg(hostIds)} AND op = ${op} GROUP BY 1`;
  return new Map(rows.map((r: any) => [r.m as string, r.n as number]));
}

type Stmt = { sql: string };
/** The call's own statements: not the driver's one-off type lookup on a fresh connection. */
const own = (stmts: Stmt[]) => stmts.filter((s) => !/pg_catalog/.test(s.sql));
const inserts = (stmts: Stmt[]) => own(stmts).filter((s) => /^INSERT INTO host_commands/.test(s.sql)).length;
const pages = (rows: number) => Math.floor(rows / FAN_OUT_PAGE) + 1;

dbTest('a head move syncs every receiver past the first page, one insert per page, and never the pinned mount', async () => {
  const { scheduleDriveSync } = await import('./driveSync');
  await pg`DELETE FROM host_commands WHERE host_id IN ${pg(hostIds)}`;
  const { result, stmts } = await roundTrips(() => scheduleDriveSync(VOL), 1);
  expect(result).toBe(N);
  const got = await perMount('volume.sync');
  expect(got.size).toBe(N);
  for (const m of eligible) expect(got.get(m)).toBe(1);
  expect(got.has(PINNED)).toBe(false);
  // A read and an insert per page.
  expect(inserts(stmts)).toBe(pages(N));
  expect(own(stmts).length).toBe(2 * pages(N));
}, 120_000);

dbTest('an inline fan-out reaches every receiver past the first page, one statement per page, the carried rows to the first carriers over all pages', async () => {
  const { fanOutFresh, LOG_APPLY_INLINE_TOTAL_MAX } = await import('./driveLog');
  await pg`DELETE FROM host_commands WHERE host_id IN ${pg(hostIds)}`;
  const writer = eligible[0];
  const receivers = eligible.slice(1);
  // Entries sized so the carriers run out part way through the second page.
  const entries = [{ seq: 1, path: 'p'.repeat(6000), op: 'put' }];
  const carriers = Math.floor(LOG_APPLY_INLINE_TOTAL_MAX / JSON.stringify(entries).length);
  expect(carriers).toBeGreaterThan(FAN_OUT_PAGE);
  expect(carriers).toBeLessThan(receivers.length);
  const { result, stmts } = await roundTrips(() => fanOutFresh(VOL, ORG, writer, 1, 1, entries), 1);
  expect(result).toBe(receivers.length);
  const got = await perMount('volume.logapply');
  expect(got.size).toBe(receivers.length);
  for (const m of receivers) expect(got.get(m)).toBe(1);
  expect(got.has(writer)).toBe(false);
  expect(got.has(PINNED)).toBe(false);
  // Each page is one statement that reads the page and inserts its commands.
  expect(own(stmts).length).toBe(pages(receivers.length));
  for (const s of own(stmts)) expect(s.sql).toStartWith('WITH lc AS');
  const [{ n }] = await pg`SELECT count(*)::int AS n FROM host_commands
                            WHERE host_id IN ${pg(hostIds)} AND op = 'volume.logapply' AND payload ? 'entries'`;
  expect(n).toBe(carriers);
}, 120_000);

dbTest('the plain fan-out reaches every receiver past the first page and never the pinned mount', async () => {
  const { fanOutLogApply } = await import('./driveLog');
  await pg`DELETE FROM host_commands WHERE host_id IN ${pg(hostIds)}`;
  const writer = eligible[0];
  const receivers = eligible.slice(1);
  expect(await fanOutLogApply(VOL, writer, 1)).toBe(receivers.length);
  const got = await perMount('volume.logapply');
  expect(got.size).toBe(receivers.length);
  for (const m of receivers) expect(got.get(m)).toBe(1);
  expect(got.has(writer)).toBe(false);
  expect(got.has(PINNED)).toBe(false);
}, 120_000);
