// GET /internal/admin/volumes-perf.json against real Postgres: format 2 save
// time by size bucket, saves over 60 s, sandbox stops by org, and the storage
// dedupe ratios from the sweep's census. Owns its fixtures; cleaned after.

import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { _resetAnalyticsCache } from '../analyticsCache';
import { newCommitId, newVolumeId } from '../vol/paths';
import { sweepDedupKey } from '../vol/gc';
import { adminRoute } from './admin';

const pg = intPg();
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'f'.repeat(64);
let ORG = '', HOST = '', TPL = '', SBX = '';
const vols: string[] = [];

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'admin', orgId: ORG, apiKeyId: null }); await next(); });
app.route('/a', adminRoute);

async function volume(format: number): Promise<string> {
  const id = newVolumeId();
  vols.push(id);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, commit_seq)
           VALUES (${id}, ${ORG}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${format}, 1)`;
  return id;
}

async function save(volumeId: string, kind: string, dirty: number, durationMs: number, seq: number | null) {
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written, stats)
           VALUES (${newCommitId()}, ${volumeId}, ${ORG}, ${seq}, ${seq !== null}, ${kind}, 'sandbox', ${sha('1')}, ${sha('2')}, 1,
                   true, ${pg.json({ dirty_blocks: dirty, duration_ms: durationMs })})`;
}

async function stop(ms: number, status = 'done') {
  await pg`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at, picked_at, finished_at, max_attempts)
           VALUES (${'cmd_vp_' + Math.random().toString(36).slice(2, 10)}, ${HOST}, ${SBX}, 'sandbox.stop', ${pg.json({})}, ${status},
                   now() - interval '2 seconds', now() - interval '1 second' - (${ms} || ' milliseconds')::interval, now() - interval '1 second', 1)`;
}

beforeAll(async () => {
  if (!DB_READY) return;
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg, { state: 'ready' });
  TPL = await makeTemplate(pg);
  SBX = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST });
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  try {
    for (const v of vols) {
      await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
      await pg`DELETE FROM volumes WHERE id = ${v}`;
    }
    await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`;
    await pg`DELETE FROM region_state WHERE key = ${sweepDedupKey(ORG)}`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`;
    await pg`DELETE FROM hosts WHERE id = ${HOST}`;
    await pg`DELETE FROM templates WHERE id = ${TPL}`;
    await cleanupOrg(pg, ORG);
  } finally {
    await pg.end();
  }
});

dbTest('volumes-perf buckets format 2 saves by size, counts slow saves, ranks stops, and reads the dedupe census', async () => {
  const v2 = await volume(2);
  const v1 = await volume(1);
  // Today, format 2: two saves in each of the first two buckets, one over 60 s in the last.
  await save(v2, 'fast', 3, 1000, 2);
  await save(v2, 'fast', 8, 3000, 3);
  await save(v2, 'side', 9, 2000, null);
  await save(v2, 'fast', 64, 4000, 4);
  await save(v2, 'fast', 100, 90_000, 5);
  await save(v2, 'fast', 600, 5000, 6);
  // Not saves, not format 2, or no duration: all left out.
  await save(v2, 'merge', 3, 999_000, 7);
  await save(v2, 'fork', 3, 999_000, 8);
  await save(v1, 'fast', 3, 777_000, 2);
  await save(v2, 'fast', 3, 0, 9);

  for (const ms of [100, 200, 300, 400, 500]) await stop(ms);
  await stop(900_000, 'failed');

  await pg`INSERT INTO region_state (key, value, updated_at) VALUES (${sweepDedupKey(ORG)},
    ${pg.json({ all: { volumes: 2, logical: 800, raw: 400, stored: 200 }, census: { logical: 1000, billed: 500, kinds: {}, billedHeads: 0 } })}, now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;

  _resetAnalyticsCache();
  const res = await app.request('/a/volumes-perf.json');
  expect(res.status).toBe(200);
  const j: any = await res.json();

  expect(j.days).toHaveLength(7);
  const today = j.days[6];
  const b = (k: string) => j.saves.buckets.find((x: any) => x.key === k).points[6];
  expect(j.saves.buckets.map((x: any) => x.key)).toEqual(['le8', 'le64', 'le512', 'gt512']);
  expect(b('le8')).toEqual({ day: today, n: 2, p50Ms: 2000, p90Ms: 2800 });
  expect(b('le64')).toEqual({ day: today, n: 2, p50Ms: 3000, p90Ms: 3800 });
  expect(b('le512')).toMatchObject({ n: 1, p50Ms: 90_000 });
  expect(b('gt512')).toMatchObject({ n: 1, p50Ms: 5000 });
  expect(j.saves.buckets[0].points[0]).toEqual({ day: j.days[0], n: 0, p50Ms: null, p90Ms: null });
  expect(j.saves.over60s[6]).toEqual({ day: today, n: 1 });
  expect(j.saves.over60s[0].n).toBe(0);

  expect(j.stops.orgs).toHaveLength(1);
  expect(j.stops.orgs[0]).toMatchObject({ orgId: ORG, n: 5 });
  expect(j.stops.orgs[0].points[6]).toMatchObject({ n: 5, p50Ms: 300, p90Ms: 460 });

  const d = j.dedupe.orgs.find((o: any) => o.orgId === ORG);
  expect(d).toMatchObject({ logicalBytes: 1000, storedBytes: 200, billedBytes: 500, storedRatio: 4, billedRatio: 2 });
}, 30_000);
