// Every mount of a sub_path folder asks for the derived image of a new head at
// the same moment. They must share one derivation: two builds of the same
// image write different bytes to the same key, and a host holding the first
// build's sha then reads the second build's index.bin (a sha mismatch).
import { afterAll, beforeAll, expect } from 'bun:test';

const { dbTest, intPg, DB_READY } = await import('../test/integration');
const { cleanupOrg, makeHost, makeOrg } = await import('../test/factories');
const { newCommitId, newVolumeId } = await import('./paths');

const pg = intPg();
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'd'.repeat(64);
let orgId = '';
let hostId = '';
let volId = '';
let headId = '';

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"volChunkV": 1}'::jsonb, vol_v = 1, vol_config_fingerprint = ${FP}, internal_ip = '127.0.0.1', proxy_reachable = true WHERE id = ${hostId}`;
  volId = newVolumeId();
  headId = newCommitId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq)
           VALUES (${volId}, ${orgId}, ${volId.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${hostId}, 2, 1)`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${headId}, ${volId}, ${orgId}, 1, true, 'init', 'system', ${sha('1')}, ${sha('e')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${headId} WHERE id = ${volId}`;
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  await pg`DELETE FROM volume_commits WHERE volume_id = ${volId}`;
  await pg`DELETE FROM volumes WHERE id = ${volId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

dbTest('concurrent requests for one sub_path image enqueue a single derivation', async () => {
  const { ensureSubimage } = await import('./mounts');
  const { resolveVolume } = await import('./service');
  const { commitById } = await import('./commits');
  const vol = (await resolveVolume(orgId, volId))!;
  const head = (await commitById(headId))!;
  // Warm the imports and the gateway lookup first, so the concurrent callers
  // below all reach the look-then-enqueue together, as they do on a busy CP.
  await ensureSubimage({ ...vol }, head, 'Company', 0);
  await Promise.all(Array.from({ length: 12 }, () => ensureSubimage({ ...vol }, head, 'Users/admin', 0)));
  const rows = await pg`SELECT payload->>'subPath' AS sub FROM host_commands WHERE op = 'volume.gateway.subimage' AND payload->>'volumeId' = ${volId}`;
  expect(rows.filter((r) => r.sub === 'Users/admin').length).toBe(1);
  expect(rows.filter((r) => r.sub === 'Company').length).toBe(1);
});
