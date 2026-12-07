// A folder is never too large to mount: a derivation asks for whatever its
// volume can hold, not for the folder cap (which limits the file API), and a
// derivation that failed is built again however it reported the failure.
import { afterAll, beforeAll, expect } from 'bun:test';

const { dbTest, intPg, DB_READY } = await import('../test/integration');
const { cleanupOrg, makeHost, makeOrg } = await import('../test/factories');
const { newCommitId, newVolumeId } = await import('./paths');

const pg = intPg();
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'd'.repeat(64);
// A 50 GiB volume, above the org's folder cap (vol.subdir_max_bytes).
const SIZE = 50 * 1024 ** 3;
const CAP = 10737418240;
let orgId = '';
let hostId = '';
let volId = '';
let seq = 0;

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"volChunkV": 1}'::jsonb, vol_v = 1, vol_config_fingerprint = ${FP}, internal_ip = '127.0.0.1', proxy_reachable = true WHERE id = ${hostId}`;
  volId = newVolumeId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq)
           VALUES (${volId}, ${orgId}, ${volId.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 50, ${SIZE}, ${FP}, ${hostId}, 2, 0)`;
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

async function head(): Promise<string> {
  const id = newCommitId();
  seq++;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${id}, ${volId}, ${orgId}, ${seq}, true, 'init', 'system', ${sha(String(seq % 10))}, ${sha('e')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${id}, commit_seq = ${seq} WHERE id = ${volId}`;
  return id;
}

/** A finished, failed derivation of subPath at commitId. */
async function failed(commitId: string, subPath: string, f: { error: string; result?: unknown; maxBytes?: number }) {
  const payload = { volumeId: volId, orgId, commit: { commitId }, subPath, maxBytes: f.maxBytes ?? CAP };
  await pg`INSERT INTO host_commands (id, host_id, op, payload, status, result, error_message, attempts, max_attempts)
           VALUES (${'cmd_' + crypto.randomUUID()}, ${hostId}, 'volume.gateway.subimage', ${pg.json(payload)}, 'failed',
                   ${f.result ? pg.json(f.result as any) : null}, ${f.error}, 1, 1)`;
}

const builds = async (commitId: string, subPath: string) => Number((await pg`
  SELECT count(*)::int AS n FROM host_commands WHERE op = 'volume.gateway.subimage' AND payload->>'volumeId' = ${volId}
     AND payload->'commit'->>'commitId' = ${commitId} AND payload->>'subPath' = ${subPath}`)[0]!.n);

/** ensureSubimage with no wait: the error code it raises, or 'pending'. */
async function ask(commitId: string, subPath: string): Promise<string> {
  const { ensureSubimage } = await import('./mounts');
  const { resolveVolume } = await import('./service');
  const { commitById } = await import('./commits');
  const vol = (await resolveVolume(orgId, volId))!;
  try {
    await ensureSubimage({ ...vol }, (await commitById(commitId))!, subPath, 0);
    return 'pending';
  } catch (e: any) {
    return `${e.status} ${e.code}`;
  }
}

dbTest('a derivation asks for what the volume can hold, not the folder cap', async () => {
  const h = await head();
  expect(await ask(h, 'big')).toBe('pending');
  const [cmd] = await pg`SELECT (payload->>'maxBytes')::bigint AS max FROM host_commands
    WHERE op = 'volume.gateway.subimage' AND payload->>'volumeId' = ${volId} AND payload->'commit'->>'commitId' = ${h} AND payload->>'subPath' = 'big'`;
  expect(Number(cmd!.max)).toBe(SIZE);
});

dbTest('a derivation that failed is built again, however it reported the failure', async () => {
  const tooLarge = { error: 'sub_path_too_large: too large', result: { code: 'sub_path_too_large', bytes: CAP + 1 } };
  const h = await head();
  await failed(h, 'm1', tooLarge);
  expect(await ask(h, 'm1')).toBe('pending');
  expect(await builds(h, 'm1')).toBe(2);

  // Untyped, as a host before the spilling build reported a folder under the cap.
  await failed(h, 'm3', { error: 'volgw: subimage m3/x: volimg: scratch image over budget' });
  expect(await ask(h, 'm3')).toBe('pending');
  expect(await builds(h, 'm3')).toBe(2);
});

dbTest('a finished derivation whose image row is gone is built again', async () => {
  const h = await head();
  const payload = { volumeId: volId, orgId, commit: { commitId: h }, subPath: 'gone', maxBytes: SIZE };
  await pg`INSERT INTO host_commands (id, host_id, op, payload, status, attempts, max_attempts)
           VALUES (${'cmd_' + crypto.randomUUID()}, ${hostId}, 'volume.gateway.subimage', ${pg.json(payload)}, 'done', 1, 1)`;
  expect(await ask(h, 'gone')).toBe('pending');
  expect(await builds(h, 'gone')).toBe(2);
});

dbTest('a derivation refused at the volume\'s own size answers at once and is not built again', async () => {
  const h = await head();
  await failed(h, 'full', { error: 'sub_path_too_large: cannot build', result: { code: 'sub_path_too_large', bytes: CAP + 1 }, maxBytes: SIZE });
  expect(await ask(h, 'full')).toBe('503 unavailable');
  expect(await builds(h, 'full')).toBe(1);
});
