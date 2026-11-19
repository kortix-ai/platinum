// An unflushed row whose host no longer holds the mount, and whose ending
// report was lost. Prod 2026-10-29 (host_SW2ZMSRPPY00DAK4AEHCAM2989): three
// stops' closes timed out in the host-agent, which reported the mounts
// unflushed ('final commit failed; retrying'); the daemon then retired them
// with no report, and the rows refused every new writer of their volume
// (volume_flushing) for over an hour, through a host-agent restart. The host's
// complete volSave list no longer names them: past the grace, that ends them.
import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { newCommitId, newMountId, newVolumeId } from './paths';

const pg = intPg();
let orgId = '';
let hostId = '';
let templateId = '';
const vols: string[] = [];
const sbxs: string[] = [];
const sha = (c: string) => c.repeat(64).slice(0, 64);
const GIB = 1024 ** 3;

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  templateId = await makeTemplate(pg);
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  for (const v of vols) {
    await pg`DELETE FROM volume_mounts WHERE volume_id = ${v}`;
    await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volumes WHERE id = ${v}`;
  }
  for (const s of sbxs) {
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${s}`;
    await pg`DELETE FROM sandboxes WHERE id = ${s}`;
  }
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

/** An unflushed row as the host-agent's timed-out close left it, last touched `ago` back. */
async function ghost(opts: { sandbox: 'stopped' | 'deleted'; ago?: string }) {
  const id = newVolumeId();
  const b = newCommitId();
  vols.push(id);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, vol_format, commit_seq)
           VALUES (${id}, ${orgId}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 100, ${100 * GIB}, 1, 1)`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, base_id, author_kind, mount_id, sub_path,
             image_sha, index_sha, size_bytes, s3_written)
           VALUES (${b}, ${id}, ${orgId}, 1, true, 'init', null, 'system', null, '', ${sha('a')}, ${sha('e')}, ${100 * GIB}, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${b} WHERE id = ${id}`;
  const sbx = await makeSandbox(pg, { orgId, templateId, hostId }, { state: 'stopped' });
  sbxs.push(sbx);
  if (opts.sandbox === 'deleted') await pg`UPDATE sandboxes SET state = 'deleted', deleted_at = now() WHERE id = ${sbx}`;
  const m = newMountId();
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, generation, base_commit_id, mounted_commit_id,
             state, dirty_bytes, error, updated_at)
           VALUES (${m}, ${id}, ${orgId}, ${sbx}, ${hostId}, '/data', 1, ${b}, ${b}, 'unflushed', 4096, 'final commit failed; retrying',
             now() - ${opts.ago ?? '1 hour'}::interval)`;
  return m;
}

const row = async (m: string) => (await pg`SELECT state, unmounted_at, error, dirty_bytes FROM volume_mounts WHERE id = ${m}`)[0]!;

dbTest('an unflushed row its host stopped holding ends once missed past the grace', async () => {
  const { hostVolSave } = await import('./hostApi');
  const { GHOST_UNFLUSHED_ERROR } = await import('./mounts');
  const stopped = await ghost({ sandbox: 'stopped' });
  const gone = await ghost({ sandbox: 'deleted' });
  const held = await ghost({ sandbox: 'stopped' });
  const graceMs = 300;

  // First complete beat that misses them: the clock starts, nothing ends.
  await hostVolSave(hostId, [{ mountId: held, generation: 1, dirtyBytes: 4096 }], true, { ghostGraceMs: graceMs });
  expect((await row(stopped)).state).toBe('unflushed');
  // A beat that is not complete (an older host, or a stale list) says nothing
  // about absence, and restarts the clock.
  await Bun.sleep(graceMs + 50);
  await hostVolSave(hostId, [{ mountId: held, generation: 1, dirtyBytes: 4096 }], false, { ghostGraceMs: graceMs });
  await hostVolSave(hostId, [{ mountId: held, generation: 1, dirtyBytes: 4096 }], true, { ghostGraceMs: graceMs });
  expect((await row(stopped)).state).toBe('unflushed');
  expect((await row(gone)).state).toBe('unflushed');

  await Bun.sleep(graceMs + 50);
  await hostVolSave(hostId, [{ mountId: held, generation: 1, dirtyBytes: 4096 }], true, { ghostGraceMs: graceMs });
  // A stopped sandbox's mount parks, as the host's own unmounted report would
  // have left it: the next start remounts it at head, and it no longer refuses
  // the volume's other writers.
  const s = await row(stopped);
  expect(s.state).toBe('parked');
  expect(s.unmounted_at).toBeNull();
  expect(s.error).toBe(GHOST_UNFLUSHED_ERROR);
  expect(Number(s.dirty_bytes)).toBe(0);
  // A deleted sandbox's mount ends.
  const g = await row(gone);
  expect(g.state).toBe('unmounted');
  expect(g.unmounted_at).not.toBeNull();
  // The one the host still lists is still saving: it stays.
  expect((await row(held)).state).toBe('unflushed');
});

dbTest('an unflushed row a report touched within the grace is not ended', async () => {
  const { hostVolSave } = await import('./hostApi');
  const fresh = await ghost({ sandbox: 'stopped', ago: '0 seconds' });
  await hostVolSave(hostId, [], true, { ghostGraceMs: 60_000 });
  await hostVolSave(hostId, [], true, { ghostGraceMs: 60_000 });
  expect((await row(fresh)).state).toBe('unflushed');
});
