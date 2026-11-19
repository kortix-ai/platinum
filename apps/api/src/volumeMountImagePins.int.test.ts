// A derived sub_path image keeps history billed: the volume's usage says so.
//
// A mount of a sub_path boots from an image derived from one commit, and that
// image pins its commit for 7 days after its last use (vol/gc.ts
// pinnedCommitIds). The commit, and what it reaches, stays retained and billed
// past the volume's own retention, and before 2026-11-01 nothing told the org.
// GET /v1/billing/volume-usage now reports it per volume (mount_image_pins).
//
// Run:
//   DATABASE_URL=... bun test src/volumeMountImagePins.int.test.ts
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, cleanupOrg } from './test/factories';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '';
const RUN = `${process.pid}_${Date.now().toString(36)}`;
const DAY = 86_400_000;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM volume_billing_usage WHERE org_id = ${ORG}`;
  await pg`DELETE FROM volume_billing_intervals WHERE org_id = ${ORG}`;
  await pg`DELETE FROM volume_subimages WHERE volume_id IN (SELECT id FROM volumes WHERE org_id = ${ORG})`;
  await pg`DELETE FROM volume_commits WHERE org_id = ${ORG}`;
  await pg`DELETE FROM volumes WHERE org_id = ${ORG}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
}, 60_000);

async function commit(vol: string, id: string, o: { seq: number | null; onHead: boolean; agoMs: number; logical: number }) {
  await pg!`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, logical_bytes, s3_written, created_at)
            VALUES (${id}, ${vol}, ${ORG}, ${o.seq}, ${o.onHead}, 'side', 'system', ${'img_' + id}, ${'idx_' + id}, ${o.logical}, ${o.logical}, true,
                    ${new Date(Date.now() - o.agoMs).toISOString()}::timestamptz)`;
}

dbTest('a volume usage row reports the history its mount images keep retained and billed', async () => {
  const { getVolumeUsage } = await import('./volumeMeteringUsage');
  const pinned = `vol_mp_${RUN}_p`.slice(0, 40);
  const plain = `vol_mp_${RUN}_n`.slice(0, 40);
  for (const v of [pinned, plain]) {
    await pg!`INSERT INTO volumes (id, org_id, name, size_gb, state, type, driver, unique_bytes) VALUES (${v}, ${ORG}, ${'mp-' + v.slice(-10)}, 10, 'available', 'vol', 'vold', 1000)`;
    await pg!`INSERT INTO volume_billing_usage (org_id, resource_kind, resource_id, usage_day, gib_hours, cost_numerator, chargeable_numerator, exact_micros, chargeable_micros,
                                                amount_micros, debited_micros, uniform, last_bytes, last_rate, started_at, settled_through)
              VALUES (${ORG}, 'volume', ${v}, ${new Date().toISOString().slice(0, 10)}, 1, 0, 0, 0, 0, 10, 0, true, 1000, 82, now() - interval '1 hour', now())`;
  }
  const c = (s: string) => `vc_${RUN}_${s}`.slice(0, 40);
  // Head now; an off-head commit 10 days old (past the 7-day retention), and
  // another one 2 days old (inside it). A mount image used yesterday pins the
  // old one; another pins the recent one, which retention keeps anyway.
  await commit(pinned, c('head'), { seq: 1, onHead: true, agoMs: 0, logical: 5_000 });
  await commit(pinned, c('old'), { seq: null, onHead: false, agoMs: 10 * DAY, logical: 7_000_000 });
  await commit(pinned, c('new'), { seq: null, onHead: false, agoMs: 2 * DAY, logical: 3_000 });
  const used = new Date(Date.now() - DAY);
  await pg!`INSERT INTO volume_subimages (volume_id, commit_id, sub_path, image_sha, index_sha, size_bytes, last_used_at)
            VALUES (${pinned}, ${c('old')}, '/app', 'si1', 'sx1', 4096, ${used.toISOString()}::timestamptz),
                   (${pinned}, ${c('old')}, '/data', 'si2', 'sx2', 1024, ${used.toISOString()}::timestamptz),
                   (${pinned}, ${c('new')}, '/app', 'si3', 'sx3', 512, now())`;

  const usage = await getVolumeUsage(ORG);
  const p = usage.resources.find((r) => r.resource_id === pinned)!;
  const n = usage.resources.find((r) => r.resource_id === plain)!;
  expect(n.mount_image_pins).toBeNull();
  expect(p.mount_image_pins).toMatchObject({ mount_images: 3, mount_image_bytes: 5632, retained_commits: 1, retained_logical_bytes: 7_000_000 });
  const old = p.mount_image_pins!.commits.find((x) => x.commit_id === c('old'))!;
  expect(old).toMatchObject({ sub_paths: ['/app', '/data'], beyond_retention: true, logical_bytes: 7_000_000 });
  expect(Date.parse(old.pinned_until) - used.getTime()).toBe(7 * DAY);
  expect(p.mount_image_pins!.commits.find((x) => x.commit_id === c('new'))!.beyond_retention).toBe(false);
}, 60_000);
