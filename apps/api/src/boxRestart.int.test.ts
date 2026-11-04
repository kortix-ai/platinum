// A box restart and the auto-heal against a real database (boxRestart.ts):
// the record and the stop it starts, idempotency, the heal of a silent PTXP
// guest (and never of an answering or non-PTXP one), and how a restart finishes.
// The start itself is the route's (POST /:id/start, covered by its own tests).
import { afterAll, beforeAll, expect } from 'bun:test';
import { dbTest, intPg, DB_READY } from './test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from './test/factories';
import { newCommitId, newMountId, newVolumeId } from './vol/paths';
import { advanceRestart, healTick, requestRestart, RestartRefused, restartOf } from './boxRestart';

const pg = intPg();
let orgId = '';
let host = '';
let templateId = '';
const vols: string[] = [];
const made: string[] = [];
const FP = 'b'.repeat(64);
const sha = (c: string) => c.repeat(64).slice(0, 64);

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  host = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET vol_v = 1, vol_config_fingerprint = ${FP}, internal_ip = '127.0.0.1' WHERE id = ${host}`;
  templateId = await makeTemplate(pg, {});
});

afterAll(async () => {
  if (!DB_READY) return pg.end();
  for (const s of made) {
    await pg`DELETE FROM volume_mounts WHERE sandbox_id = ${s}`;
    await pg`DELETE FROM host_commands WHERE sandbox_id = ${s}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${s}`;
    await pg`DELETE FROM sandboxes WHERE id = ${s}`;
  }
  for (const v of vols) {
    await pg`DELETE FROM volume_commits WHERE volume_id = ${v}`;
    await pg`DELETE FROM volumes WHERE id = ${v}`;
  }
  await pg`DELETE FROM templates WHERE id = ${templateId}`;
  await pg`DELETE FROM hosts WHERE id = ${host}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

/** A running PTXP box on a root volume; its guest silent for `silentS` (0: answering). */
async function box(opts: { silentS?: number; ptxp?: boolean; root?: boolean; mountError?: string | null } = {}) {
  const sbx = await makeSandbox(pg, { orgId, templateId, hostId: host }, { state: 'running' });
  made.push(sbx);
  const silent = opts.silentS ?? 0;
  const agent = silent > 0
    ? { ready: false, at: new Date(Date.now() - 10_000).toISOString(), misses: Math.max(2, Math.round(silent / 30)), unreadySince: new Date(Date.now() - silent * 1000).toISOString() }
    : { ready: true, at: new Date().toISOString(), misses: 0 };
  const md = { ...(opts.ptxp === false ? {} : { 'pt.experience': 'box', 'pt.box': 'main' }), agent };
  await pg`UPDATE sandboxes SET metadata = ${pg.json(md)}, started_at = now() - interval '1 hour', internal_ip = '10.0.0.9' WHERE id = ${sbx}`;
  if (opts.root !== false) {
    const vid = newVolumeId();
    const head = newCommitId();
    vols.push(vid);
    await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
               gateway_host_id, vol_format, commit_seq, mount_path, attached_to, created_at)
             VALUES (${vid}, ${orgId}, ${vid.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, ${host}, 1, 1, '/', ${sbx}, now())`;
    await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
             VALUES (${head}, ${vid}, ${orgId}, 1, true, 'init', 'system', ${sha('1')}, ${sha('2')}, 1073741824, true)`;
    await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${vid}`;
    await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, sub_path, read_only, generation,
               base_commit_id, mounted_commit_id, state, error, last_commit_at)
             VALUES (${newMountId()}, ${vid}, ${orgId}, ${sbx}, ${host}, '/', '', false, 1, ${head}, ${head}, 'mounted', ${opts.mountError ?? null}, now() - interval '20 seconds')`;
  }
  return sbx;
}

async function row(id: string) {
  const [r] = await pg`SELECT id, state, host_id AS "hostId", metadata, started_at AS "startedAt" FROM sandboxes WHERE id = ${id}`;
  return r as any;
}

async function stops(id: string): Promise<number> {
  const [r] = await pg`SELECT count(*)::int AS n FROM host_commands WHERE sandbox_id = ${id} AND op = 'sandbox.stop'`;
  return (r as any).n;
}

dbTest('a restart of a hung box records itself and starts its stop; asked again it is the same restart', async () => {
  const id = await box({ silentS: 400 });
  const rec = await requestRestart(await row(id), { reason: 'user' });
  expect(rec).toMatchObject({ reason: 'user', phase: 'stopping', hung: true, host_from: host, attempts: 0 });
  const r = await row(id);
  expect(r.state).toBe('stopping');
  expect(restartOf(r.metadata)?.id).toBe(rec.id);
  expect(await stops(id)).toBe(1);
  // A second click, the web app and the CLI at once: one restart, one stop.
  const again = await requestRestart(await row(id), { reason: 'user' });
  expect(again.id).toBe(rec.id);
  expect(await stops(id)).toBe(1);
  // The stop has not finished: nothing to do yet.
  expect((await advanceRestart(id))?.phase).toBe('stopping');
});

dbTest('a machine that is not on a root volume is refused, never half-restarted', async () => {
  const id = await box({ root: false });
  await expect(requestRestart(await row(id), { reason: 'user' })).rejects.toBeInstanceOf(RestartRefused);
  expect((await row(id)).state).toBe('running');
  expect(await stops(id)).toBe(0);
});

dbTest('a stop the host refused (it left the box running) is asked once more', async () => {
  const id = await box({ silentS: 400 });
  await requestRestart(await row(id), { reason: 'user' });
  // The host answered the stop with an error: back to running.
  await pg`UPDATE sandboxes SET state = 'running' WHERE id = ${id}`;
  await pg`UPDATE host_commands SET status = 'failed' WHERE sandbox_id = ${id}`;
  const r = await advanceRestart(id);
  expect(r).toMatchObject({ phase: 'stopping', attempts: 1 });
  expect(await stops(id)).toBe(2);
});

dbTest('a restart that reaches running is done, with what happened to the data', async () => {
  const id = await box({ silentS: 400 });
  await requestRestart(await row(id), { reason: 'user' });
  // Stopped, started (the start route's part), running again.
  await pg`UPDATE sandboxes SET state = 'running', metadata = jsonb_set(metadata, '{restart,phase}', '"starting"') WHERE id = ${id}`;
  const r = await advanceRestart(id);
  expect(r).toMatchObject({ phase: 'done', data: 'crash_consistent', host_to: host });
  expect(r?.note).toContain('everything written to disk is kept');
  expect(restartOf((await row(id)).metadata)?.phase).toBe('done');
});

dbTest('the heal restarts a PTXP box whose guest has been silent past the threshold, once', async () => {
  const id = await box({ silentS: 400 });
  await healTick();
  const r = await row(id);
  expect(r.state).toBe('stopping');
  expect(restartOf(r.metadata)).toMatchObject({ reason: 'heal', phase: 'stopping', hung: true });
  expect(r.metadata.heals).toHaveLength(1);
  await healTick();
  expect(await stops(id)).toBe(1);
});

dbTest('the heal leaves alone an answering guest, a short silence, a freeze storm still draining, and boxes that are not PTXP', async () => {
  const answering = await box({ silentS: 0 });
  const short = await box({ silentS: 90 });
  const storm = await box({ silentS: 400, mountError: 'the guest could not be frozen: an earlier thaw never answered' });
  const plain = await box({ silentS: 400, ptxp: false });
  await healTick();
  for (const id of [answering, short, storm, plain]) {
    expect((await row(id)).state).toBe('running');
    expect(restartOf((await row(id)).metadata)).toBeNull();
    expect(await stops(id)).toBe(0);
  }
});

dbTest('a box healed recently is not healed again: it pages once and leaves it to its user', async () => {
  const id = await box({ silentS: 400 });
  await pg`UPDATE sandboxes SET metadata = metadata || jsonb_build_object('heals', jsonb_build_array(${new Date(Date.now() - 10 * 60_000).toISOString()}::text)) WHERE id = ${id}`;
  await healTick();
  const r = await row(id);
  expect(r.state).toBe('running');
  expect(r.metadata.healExhaustedAt).toBeTruthy();
  expect(await stops(id)).toBe(0);
});
