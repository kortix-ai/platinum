// A box restart and the auto-heal against a real database (boxRestart.ts):
// the record and the stop it starts, idempotency, the heal of a silent PTXP
// guest (and never of an answering or non-PTXP one), and how a restart finishes.
// The start itself is the route's (POST /:id/start, covered by its own tests).
import { afterAll, beforeAll, expect } from 'bun:test';
import { sql } from 'drizzle-orm';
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
// The heal, restart and lost-host passes scan every box in the database. CI's
// integration database is shared: other api-int jobs (other PRs, deploys) run
// this file at the same time, and an unscoped pass of theirs healed, fenced or
// restarted this file's fixtures, and ours theirs (#2667: a box marked hung
// 400 s before its own restart; a fence test that found its box already
// restarted, 2026-11-04, three runs in a row). Every pass here sees this org only.
const mine = () => sql`s.org_id = ${orgId}`;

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

/**
 * requestRestart kicks its driver without waiting for it (`void advanceRestart`).
 * A test that rewrites the box's row to stage what the host did next must not
 * do it while that kick is still reading the row, or the kick decides on a
 * half-staged box. A step of one box never overlaps another, so one more call
 * returns only after the kick has finished (the box is stopping: it waits).
 */
const afterKick = (id: string) => advanceRestart(id);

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
  await afterKick(id);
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
  await afterKick(id);
  // Stopped, started (the start route's part), running again.
  await pg`UPDATE sandboxes SET state = 'running', metadata = jsonb_set(metadata, '{restart,phase}', '"starting"') WHERE id = ${id}`;
  const r = await advanceRestart(id);
  expect(r).toMatchObject({ phase: 'done', data: 'crash_consistent', host_to: host });
  expect(r?.note).toContain('everything written to disk is kept');
  expect(restartOf((await row(id)).metadata)?.phase).toBe('done');
});

dbTest('the heal restarts a PTXP box whose guest has been silent past the threshold, once', async () => {
  const id = await box({ silentS: 400 });
  await healTick(Date.now(), mine());
  const r = await row(id);
  expect(r.state).toBe('stopping');
  expect(restartOf(r.metadata)).toMatchObject({ reason: 'heal', phase: 'stopping', hung: true });
  expect(r.metadata.heals).toHaveLength(1);
  await healTick(Date.now(), mine());
  expect(await stops(id)).toBe(1);
});

dbTest('the heal leaves alone an answering guest, a short silence, a freeze storm still draining, and boxes that are not PTXP', async () => {
  const answering = await box({ silentS: 0 });
  const short = await box({ silentS: 90 });
  const storm = await box({ silentS: 400, mountError: "guest_writing_hard: the guest's own sync timed out (it writes faster than its device takes it)" });
  const plain = await box({ silentS: 400, ptxp: false });
  await healTick(Date.now(), mine());
  for (const id of [answering, short, storm, plain]) {
    expect((await row(id)).state).toBe('running');
    expect(restartOf((await row(id)).metadata)).toBeNull();
    expect(await stops(id)).toBe(0);
  }
});

dbTest('a box healed recently is not healed again: it pages once and leaves it to its user', async () => {
  const id = await box({ silentS: 400 });
  await pg`UPDATE sandboxes SET metadata = metadata || jsonb_build_object('heals', jsonb_build_array(${new Date(Date.now() - 10 * 60_000).toISOString()}::text)) WHERE id = ${id}`;
  await healTick(Date.now(), mine());
  const r = await row(id);
  expect(r.state).toBe('running');
  expect(r.metadata.healExhaustedAt).toBeTruthy();
  expect(await stops(id)).toBe(0);
});

// ── fence, host loss, release (the stop that cannot finish) ────────────────

import { recoverLostHostBoxes } from './boxRestart';
import { settleStrandedRootMount } from './vol/rootVolume';

dbTest('a hung box whose stop has not finished after STOP_FENCE_S is fenced off its host: stopped, its stop abandoned, the start goes elsewhere', async () => {
  const id = await box({ silentS: 400 });
  await requestRestart(await row(id), { reason: 'heal' });
  await afterKick(id);
  const [cmd] = await pg`SELECT payload FROM host_commands WHERE sandbox_id = ${id} AND op = 'sandbox.stop'`;
  // The host is told the guest is hung: no sync, no freeze, kill first.
  expect((cmd as any).payload.guestHung).toBe(true);
  // The host never finishes it (a CH that cannot exit).
  // ISO, from this process's clock, as requestRestart writes it: the database's
  // now()::text is '2026-11-04 17:32:00.92+00', which Date.parse does not read
  // everywhere (NaN on the CI runner: no fence), and is the database's clock.
  const backdated = new Date(Date.now() - 200_000).toISOString();
  await pg`UPDATE sandboxes SET metadata = jsonb_set(metadata, '{restart,requested_at}', to_jsonb(${backdated}::text)) WHERE id = ${id}`;
  const r = await advanceRestart(id);
  expect(r).toMatchObject({ phase: 'starting', fenced: true, move: true });
  const after = await row(id);
  expect(after.state).toBe('stopped');
  const [c] = await pg`SELECT status, error_message FROM host_commands WHERE sandbox_id = ${id} AND op = 'sandbox.stop'`;
  expect((c as any).status).toBe('failed');
  expect((c as any).error_message).toContain('fenced');
  // The fence settles the bill too (finalizeInterval), which a contended CI
  // database made take ~5 s: the bound is sized for the work.
}, 30_000);

dbTest("a fenced restart's root mount is released at its last commit without waiting for the host, and the loss is on the record", async () => {
  const id = await box({ silentS: 400 });
  await pg`UPDATE sandboxes SET state = 'stopped', metadata = metadata || jsonb_build_object('restart', jsonb_build_object('id','rst_t','phase','starting','fenced',true,'reason','heal','hung',true,'requested_at',${new Date().toISOString()}::text,'attempts',0,'move',true))
           WHERE id = ${id}`;
  // The old host still holds the mount open (its CH cannot exit).
  const res = await settleStrandedRootMount(id, { ask: async () => ({ known: true, closed: false }) });
  expect(res).toBe('released');
  const [m] = await pg`SELECT state, error FROM volume_mounts WHERE sandbox_id = ${id} AND mount_path = '/'`;
  expect((m as any).state).toBe('parked');
  expect((m as any).error).toMatch(/^lost: host .* could not stop the machine/);
  expect(restartOf((await row(id)).metadata)?.losses?.[0]?.mount_path).toBe('/');
});

dbTest('a fenced host that is still uploading the closed mount keeps it: those writes are saved, not dropped', async () => {
  const id = await box({ silentS: 400 });
  await pg`UPDATE sandboxes SET state = 'stopped', metadata = metadata || jsonb_build_object('restart', jsonb_build_object('id','rst_t','phase','starting','fenced',true,'reason','heal','hung',true,'requested_at',${new Date().toISOString()}::text,'attempts',0,'move',true))
           WHERE id = ${id}`;
  expect(await settleStrandedRootMount(id, { ask: async () => ({ known: true, closed: true, clean: false }) })).toBe('held');
});

dbTest('a PTXP box on a lost host comes back elsewhere by itself; a non-PTXP one is left to the generic failover', async () => {
  const dead = await makeHost(pg, { state: 'lost' });
  await pg`UPDATE hosts SET last_heartbeat = now() - interval '20 minutes' WHERE id = ${dead}`;
  const ptxp = await box({});
  const plain = await box({ ptxp: false });
  await pg`UPDATE sandboxes SET host_id = ${dead} WHERE id IN (${ptxp}, ${plain})`;
  await pg`UPDATE volume_mounts SET host_id = ${dead} WHERE sandbox_id IN (${ptxp}, ${plain})`;
  const n = await recoverLostHostBoxes(10 * 60_000, mine(), { kick: false });
  expect(n).toBeGreaterThanOrEqual(1);
  const p = await row(ptxp);
  expect(p.state).toBe('stopped');
  expect(restartOf(p.metadata)).toMatchObject({ reason: 'host_lost', phase: 'starting', fenced: true, move: true, host_from: dead });
  expect((await row(plain)).state).toBe('running');
  // Its mount on the dead host is released without asking it.
  let asked = false;
  expect(await settleStrandedRootMount(ptxp, { ask: async () => { asked = true; return null; } })).toBe('released');
  expect(asked).toBe(false);
  await pg`UPDATE sandboxes SET host_id = ${host} WHERE id IN (${ptxp}, ${plain})`;
  await pg`UPDATE volume_mounts SET host_id = ${host} WHERE sandbox_id IN (${ptxp}, ${plain})`;
  await pg`DELETE FROM hosts WHERE id = ${dead}`;
});

dbTest("a box whose lost host's mounts were already marked lost says its unsaved writes are gone, never that everything on disk was kept", async () => {
  const { recoverLostHostBoxes, dataStatement } = await import('./boxRestart');
  const { markHostMountsLost } = await import('./vol/mounts');
  const dead = await makeHost(pg, { state: 'lost' });
  await pg`UPDATE hosts SET last_heartbeat = now() - interval '20 minutes' WHERE id = ${dead}`;
  const id = await box({});
  try {
    await pg`UPDATE sandboxes SET host_id = ${dead} WHERE id = ${id}`;
    await pg`UPDATE volume_mounts SET host_id = ${dead}, dirty_bytes = 1048576, unsaved_since = now() - interval '21 minutes' WHERE sandbox_id = ${id}`;
    // The minute reaper gets there first: the host went lost at 5 min, the box comes back at 10.
    expect(await markHostMountsLost(dead)).toBe(1);
    expect(await recoverLostHostBoxes(10 * 60_000, sql`s.id = ${id}`, { kick: false })).toBe(1);
    const r = restartOf((await pg`SELECT metadata FROM sandboxes WHERE id = ${id}`)[0]!.metadata)!;
    expect(r.losses?.map((l) => l.mount_path)).toEqual(['/']);
    // The start re-points the mount (its error cleared) before the restart finishes.
    await pg`UPDATE volume_mounts SET state = 'mounted', error = NULL, generation = 2, host_id = ${host} WHERE sandbox_id = ${id}`;
    const d = dataStatement(r, [{ error: null, lastCommitAt: new Date() }]);
    expect(d.data).toBe('lost');
    expect(d.note).toContain('could not be saved');
  } finally {
    await pg`UPDATE sandboxes SET host_id = ${host} WHERE id = ${id}`;
    await pg`UPDATE volume_mounts SET host_id = ${host} WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM host_events WHERE host_id = ${dead}`;
    await pg`DELETE FROM hosts WHERE id = ${dead}`;
  }
});
