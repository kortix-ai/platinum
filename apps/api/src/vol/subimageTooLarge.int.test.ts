// A sub_path derivation that failed because the folder does not fit is not
// asked for again for the same commit, folder and cap: the mount gets the
// 422 at once. prod 2026-11-01: a host's "scratch image over budget" failure
// was a plain failure, and every pull of the mount enqueued the same doomed
// build again, ~45 s apart, for hours.
import { afterAll, beforeAll, expect } from 'bun:test';

const { dbTest, intPg, DB_READY } = await import('../test/integration');
const { cleanupOrg, makeHost, makeOrg } = await import('../test/factories');
const { newCommitId, newVolumeId } = await import('./paths');

const pg = intPg();
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'd'.repeat(64);
const CAP = 10737418240;
let orgId = '';
let hostId = '';
let volId = '';
let seq = 0;

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET vol_v = 1, vol_config_fingerprint = ${FP}, internal_ip = '127.0.0.1', proxy_reachable = true WHERE id = ${hostId}`;
  volId = newVolumeId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq)
           VALUES (${volId}, ${orgId}, ${volId.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${hostId}, 1, 0)`;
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

dbTest('a build that outgrew its scratch image is not asked for again', async () => {
  const h = await head();
  await failed(h, 'media', { error: 'volgw: subimage media/voice.wav: volimg: scratch image over budget' });
  for (let i = 0; i < 3; i++) expect(await ask(h, 'media')).toBe('422 sub_path_too_large');
  expect(await builds(h, 'media')).toBe(1);
});

dbTest('a folder over the cap is not asked for again', async () => {
  const h = await head();
  await failed(h, 'big', { error: 'sub_path_too_large: too large', result: { code: 'sub_path_too_large', bytes: CAP + 1 } });
  expect(await ask(h, 'big')).toBe('422 sub_path_too_large');
  expect(await builds(h, 'big')).toBe(1);
});

dbTest('a new commit, another cap, or any other failure builds again', async () => {
  const h = await head();
  await failed(h, 'm2', { error: 'volgw: subimage m2/x: volimg: scratch image over budget', maxBytes: CAP / 2 });
  expect(await ask(h, 'm2')).toBe('pending');
  expect(await builds(h, 'm2')).toBe(2);

  await failed(h, 'm3', { error: 'volgw: subimage m3/x: read block: s3 503' });
  expect(await ask(h, 'm3')).toBe('pending');
  expect(await builds(h, 'm3')).toBe(2);

  await failed(h, 'm4', { error: 'volgw: subimage m4/x: volimg: scratch image over budget' });
  const next = await head();
  expect(await ask(next, 'm4')).toBe('pending');
  expect(await builds(next, 'm4')).toBe(1);
});
