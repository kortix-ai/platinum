// volumes.state, volume_merge_jobs.state and volume_commit_intents.state are
// held to their sets by the database (0176_vol_state_checks): a write of any
// other value is refused, and every value the code writes, 'retired'
// included, is let through.
import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';
import { newCommitId, newVolumeId } from './paths';

const pg = intPg();
const sha = (c: string) => c.repeat(64).slice(0, 64);
let orgId = '';
let volId = '';
let commitId = '';

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  volId = newVolumeId();
  commitId = newCommitId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, vol_format, commit_seq)
           VALUES (${volId}, ${orgId}, ${volId.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, 1, 1)`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${commitId}, ${volId}, ${orgId}, false, 'side', 'system', ${sha('1')}, ${sha('2')}, 1073741824, true)`;
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  await pg`DELETE FROM volume_merge_jobs WHERE volume_id = ${volId}`;
  await pg`DELETE FROM volume_commit_intents WHERE volume_id = ${volId}`;
  await pg`DELETE FROM volume_commits WHERE volume_id = ${volId}`;
  await pg`DELETE FROM volume_billing_intervals WHERE resource_id = ${volId}`;
  await pg`DELETE FROM volumes WHERE id = ${volId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

const refused = async (q: Promise<unknown>) => {
  try { await q; return null; } catch (e: any) { return String(e?.constraint_name ?? e?.message); }
};

dbTest('a volume state outside the set is refused; every state the code writes is taken', async () => {
  for (const s of ['available', 'retired', 'deleted']) await pg`UPDATE volumes SET state = ${s} WHERE id = ${volId}`;
  expect(await refused(pg`UPDATE volumes SET state = 'availble' WHERE id = ${volId}`)).toBe('volumes_state_ck');
  await pg`UPDATE volumes SET state = 'available' WHERE id = ${volId}`;
});

dbTest('a merge job or commit intent state outside its set is refused', async () => {
  const [job] = await pg`INSERT INTO volume_merge_jobs (id, volume_id, side_commit_id, state) VALUES (${'vmj_' + volId.slice(4)}, ${volId}, ${commitId}, 'pending') RETURNING id`;
  for (const s of ['running', 'done', 'failed', 'pending']) await pg`UPDATE volume_merge_jobs SET state = ${s} WHERE id = ${job!.id}`;
  expect(await refused(pg`UPDATE volume_merge_jobs SET state = 'merged' WHERE id = ${job!.id}`)).toBe('volume_merge_jobs_state_ck');

  const [intent] = await pg`INSERT INTO volume_commit_intents (id, volume_id, org_id, host_id, commit_id, state, lease_expires_at)
    VALUES (${'vci_' + volId.slice(4)}, ${volId}, ${orgId}, 'host_x', ${commitId}, 'active', now()) RETURNING id`;
  for (const s of ['done', 'released', 'expired']) await pg`UPDATE volume_commit_intents SET state = ${s} WHERE id = ${intent!.id}`;
  expect(await refused(pg`UPDATE volume_commit_intents SET state = 'finished' WHERE id = ${intent!.id}`)).toBe('volume_commit_intents_state_ck');
});
