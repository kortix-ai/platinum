// A host that fails the CP's :18048 dial probe but still beats and polls takes
// host commands. Merges and new volumes go to it as host commands, so a probe
// that flapped on every host must not stall them fleet-wide. File calls dial
// the gateway, so they still skip it.
import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg } from '../test/factories';
import { newCommitId, newMergeJobId, newVolumeId } from './paths';

const pg = intPg();
let orgId = '';
let hostId = '';
let volumeId = '';
const sha = (c: string) => c.repeat(64).slice(0, 64);
// Own object store: no other file's hosts can stand in for this one.
const FP = sha('7');

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"volChunkV": 1}'::jsonb, vol_v = 1, vol_config_fingerprint = ${FP}, internal_ip = '127.0.0.1', proxy_reachable = false WHERE id = ${hostId}`;
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  if (volumeId) {
    await pg`DELETE FROM volume_merge_jobs WHERE volume_id = ${volumeId}`;
    await pg`DELETE FROM volume_commits WHERE volume_id = ${volumeId}`;
    await pg`DELETE FROM volumes WHERE id = ${volumeId}`;
  }
  await pg`DELETE FROM host_commands WHERE host_id = ${hostId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

dbTest('a host the probe cannot dial is still picked for command work, never for file calls', async () => {
  const { pickGatewayHost } = await import('./gateway');
  expect((await pickGatewayHost(FP, null, undefined, 0, false))?.id).toBe(hostId);
  expect(await pickGatewayHost(FP)).toBeNull();
});

dbTest('a merge is dispatched to a gateway the probe cannot dial while it still beats', async () => {
  const { dispatchMerge } = await import('./commits');
  volumeId = newVolumeId();
  const head = newCommitId(), side = newCommitId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             gateway_host_id, vol_format, commit_seq)
           VALUES (${volumeId}, ${orgId}, ${volumeId.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${hostId}, 2, 1)`;
  for (const [id, onHead, base] of [[head, true, null], [side, false, head]] as const) {
    await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, base_id, author_kind, image_sha, index_sha, size_bytes, s3_written)
             VALUES (${id}, ${volumeId}, ${orgId}, ${onHead ? 1 : null}, ${onHead}, ${onHead ? 'init' : 'side'}, ${base}, 'system',
               ${sha(onHead ? '1' : '2')}, ${sha('e')}, 1073741824, true)`;
  }
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${volumeId}`;
  const job = newMergeJobId();
  await pg`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id) VALUES (${job}, ${volumeId}, ${side})`;
  const cmd = await dispatchMerge(volumeId);
  expect(cmd).toBeTruthy();
  const [c] = await pg`SELECT host_id, op FROM host_commands WHERE id = ${cmd}`;
  expect([c!.host_id, c!.op]).toEqual([hostId, 'volume.gateway.merge']);
  const [j] = await pg`SELECT state FROM volume_merge_jobs WHERE id = ${job}`;
  expect(j!.state).toBe('running');
});
