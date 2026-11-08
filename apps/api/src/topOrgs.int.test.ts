// orgs · activity against real Postgres: the numbers an admin reads, and what
// stops being listed. The plans are in hotPathIndexes.int.test.ts.

import { expect, beforeAll, afterAll, describe } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeHost, makeOrg, makeTemplate, cleanupOrg } from './test/factories';
import { db } from './db/client';
import { topOrgsQuery } from './topOrgsQuery';

let pg: postgres.Sql | null = null;
let busy = '', tombstoned = '', archivedOnly = '', empty = '', gone = '', signedUp = '', orphan = '', lastWeek = '', earlier = '';
let host = '', used = '', idle = '';
const tag = `${process.pid}_${Date.now().toString(36)}`;
let n = 0;
const USER = `usr_top_${tag}`;

async function sandbox(org: string, state: string, opts: { deleted?: boolean; ageHours?: number; tpl?: string; disk?: number; snap?: number; region?: string } = {}) {
  const id = `sbx_top_${tag}_${++n}`;
  const at = new Date(Date.now() - (opts.ageHours ?? 200) * 3_600_000);
  await pg!`INSERT INTO sandboxes (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb, created_at, runtime, deleted_at,
                                   snap_refs_rootfs_size, snap_refs_mem_size, region)
            VALUES (${id}, ${org}, ${opts.tpl ?? used}, ${host}, ${state}, 2, 1024, ${opts.disk ?? 10}, ${at}, 'microvm',
                    ${opts.deleted ? at : null}, ${opts.snap ?? 0}, 0, ${opts.region ?? 'nl-ams'})`;
}

const rowFor = async (org: string) =>
  ((await db.execute(topOrgsQuery())) as any[]).find((r) => r.org_id === org);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(2);
  [busy, tombstoned, archivedOnly, empty, gone, signedUp, orphan, lastWeek, earlier] = await Promise.all(
    Array.from({ length: 9 }, () => makeOrg(pg!)));
  host = await makeHost(pg, { state: 'ready' });
  used = await makeTemplate(pg, { state: 'ready' });
  idle = await makeTemplate(pg, { state: 'ready' });
  const old = new Date(Date.now() - 40 * 86_400_000);
  await pg`UPDATE templates SET org_id = ${busy}, total_size_bytes = 1000, created_at = ${old}, last_used_at = ${old} WHERE id IN (${used}, ${idle})`;

  await sandbox(busy, 'running', { snap: 100 });
  await sandbox(busy, 'running', { snap: 50, region: 'us-east' });
  await sandbox(busy, 'stopped', { snap: 7 });
  await sandbox(busy, 'failed-start');
  await sandbox(busy, 'archived', { disk: 30, snap: 9_000 });
  await sandbox(busy, 'deleted', { deleted: true, ageHours: 0.5, disk: 999, snap: 9_000 });
  await sandbox(busy, 'deleted', { deleted: true, ageHours: 5, disk: 999, tpl: idle });
  await sandbox(busy, 'deleted', { deleted: true, ageHours: 48, disk: 999, tpl: idle });

  await sandbox(archivedOnly, 'archived', { disk: 5 });
  await sandbox(tombstoned, 'stopped');
  await sandbox(empty, 'deleted', { deleted: true });
  await sandbox(gone, 'deleted', { deleted: true, ageHours: 1 });
  await pg`INSERT INTO org_tombstones (org_id, name) VALUES (${tombstoned}, 'a'), (${gone}, 'b')`;

  await pg`INSERT INTO bauth_user (id, name, email, email_verified, created_at, updated_at)
           VALUES (${USER}, 'n', ${`${USER}@example.test`}, true, now(), now())`;
  await pg`INSERT INTO bauth_member (id, organization_id, user_id, role, created_at)
           VALUES (${`mem_a_${tag}`}, ${signedUp}, ${USER}, 'owner', now()),
                  (${`mem_b_${tag}`}, ${lastWeek}, ${USER}, 'owner', now()),
                  (${`mem_c_${tag}`}, ${earlier}, ${USER}, 'owner', now())`;
  await pg`UPDATE bauth_organization SET created_at = now() - interval '5 hours' WHERE id = ${earlier}`;
  await pg`UPDATE bauth_organization SET created_at = now() - interval '3 days' WHERE id IN (${empty}, ${lastWeek})`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM org_tombstones WHERE org_id IN (${tombstoned}, ${gone})`;
  await pg`DELETE FROM sandboxes WHERE id LIKE ${`sbx_top_${tag}_%`}`;
  await pg`DELETE FROM templates WHERE id IN (${used}, ${idle})`;
  await pg`DELETE FROM bauth_member WHERE user_id = ${USER}`;
  await pg`DELETE FROM bauth_user WHERE id = ${USER}`;
  for (const o of [busy, tombstoned, archivedOnly, empty, gone, signedUp, orphan, lastWeek, earlier]) await cleanupOrg(pg, o);
  await pg.end();
});

describe('orgs · activity', () => {
  dbTest('live numbers leave out deleted rows, and created counts keep them', async () => {
    expect(await rowFor(busy)).toMatchObject({
      running: 2, stopped: 1, archived: 1, failed: 1,
      created_1h: 1, created_24h: 2,
      ram_mb_live: '2048', cpu_live: '4',
    });
  });

  dbTest('logical disk counts every live state, the snapshot bytes leave out archived', async () => {
    const r = await rowFor(busy);
    expect(Number(r.logical_disk_gb)).toBe(10 + 10 + 10 + 10 + 30);
    expect(Number(r.snapshot_manifest_bytes)).toBe(100 + 50 + 7);
  });

  dbTest('a template used only by deleted sandboxes is safe, one with a live sandbox is not', async () => {
    expect(await rowFor(busy)).toMatchObject({
      ready_templates: 2, inactive_ready_templates_7d: 2, inactive_ready_templates_30d: 2,
      safe_inactive_ready_templates_7d: 1,
    });
    expect(Number((await rowFor(busy)).safe_inactive_ready_template_source_bytes)).toBe(1000);
  });

  dbTest('running sandboxes are split by datacenter', async () => {
    const regions = (await rowFor(busy)).regions.map((x: any) => x.region).sort();
    expect(regions).toEqual(['nl-ams', 'us-east']);
  });

  dbTest('an org holding only archived sandboxes is listed', async () => {
    expect(await rowFor(archivedOnly)).toMatchObject({ archived: 1, running: 0 });
    expect(Number((await rowFor(archivedOnly)).logical_disk_gb)).toBe(5);
  });

  dbTest('an org with nothing to show has no row', async () => {
    expect(await rowFor(empty)).toBeUndefined();
  });

  dbTest('someone who just signed up is listed before their first sandbox', async () => {
    expect(await rowFor(signedUp)).toMatchObject({ running: 0, created_24h: 0, ready_templates: 0 });
  });

  dbTest('among signups with no activity, the newest comes first', async () => {
    const ids = ((await db.execute(topOrgsQuery())) as any[]).map((r) => r.org_id);
    expect(ids.indexOf(signedUp)).toBeLessThan(ids.indexOf(earlier));
    expect(ids.indexOf(earlier)).toBeGreaterThanOrEqual(0);
  });

  dbTest('a new org with no member, or a signup from days ago with no sandbox, has no row', async () => {
    expect(await rowFor(orphan)).toBeUndefined();
    expect(await rowFor(lastWeek)).toBeUndefined();
  });

  dbTest('an archived org with only recent deleted rows has no row', async () => {
    expect(await rowFor(gone)).toBeUndefined();
  });

  dbTest('an archived org that still holds a sandbox is listed', async () => {
    expect(await rowFor(tombstoned)).toMatchObject({ stopped: 1 });
  });
});
