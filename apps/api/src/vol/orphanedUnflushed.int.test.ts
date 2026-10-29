// An unflushed mount its host no longer holds. Prod 2026-10-29: a kernel
// lockup on node-4 timed out three stop-time closes of the Kortix company
// drive; the agent reported each "final commit failed; retrying", the daemon
// then finished the closes and retired the generations, and nothing ever told
// the CP. The host kept heartbeating with volUnflushed: [], so every new
// session's head mount of the drive waited on those rows and was refused
// (409 volume_flushing) for 1.5 h. Such a row now goes ahead and is ended,
// but only on a complete list whose daemon stats are newer than the row.
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from '../test/factories';
import { hostsRoute } from '../api/hosts';
import { newCommitId, newMountId, newVolumeId } from './paths';

const pg = intPg();
let orgId = '';
let templateId = '';
const vols: string[] = [];
const sbxs: string[] = [];
const hostsMade: string[] = [];
const sha = (c: string) => c.repeat(64).slice(0, 64);
const FP = 'f'.repeat(64);

beforeAll(async () => {
  if (!DB_READY) return;
  orgId = await makeOrg(pg);
  templateId = await makeTemplate(pg, {});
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
  for (const h of hostsMade) {
    await pg`DELETE FROM host_events WHERE host_id = ${h}`;
    await pg`DELETE FROM hosts WHERE id = ${h}`;
  }
  await cleanupOrg(pg, orgId);
  await pg.end();
});

async function host(): Promise<string> {
  const id = await makeHost(pg, { state: 'ready' });
  hostsMade.push(id);
  return id;
}

async function volume(): Promise<{ id: string; head: string }> {
  const id = newVolumeId();
  const head = newCommitId();
  vols.push(id);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint,
             vol_format, commit_seq)
           VALUES (${id}, ${orgId}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, ${FP}, 1, 1)`;
  await pg`INSERT INTO volume_commits (id, volume_id, org_id, seq, on_head, kind, author_kind, image_sha, index_sha, size_bytes, s3_written)
           VALUES (${head}, ${id}, ${orgId}, 1, true, 'init', 'system', ${sha('1')}, ${sha('2')}, 1073741824, true)`;
  await pg`UPDATE volumes SET head_commit_id = ${head} WHERE id = ${id}`;
  return { id, head };
}

/** A stopped sandbox's mount whose stop-time close the agent reported unflushed `agoS` seconds ago. */
async function unflushed(v: { id: string; head: string }, hostId: string, agoS: number): Promise<string> {
  const sbx = await makeSandbox(pg, { orgId, templateId, hostId }, { state: 'stopped' });
  sbxs.push(sbx);
  const id = newMountId();
  await pg`INSERT INTO volume_mounts (id, volume_id, org_id, sandbox_id, host_id, mount_path, sub_path, generation, base_commit_id,
             mounted_commit_id, state, dirty_bytes, error, updated_at)
           VALUES (${id}, ${v.id}, ${orgId}, ${sbx}, ${hostId}, '/drives/company', 'Company', 1, ${v.head}, ${v.head}, 'unflushed', 4096,
             'final commit failed; retrying', now() - make_interval(secs => ${agoS}))`;
  return id;
}

/** What the host's last beat left in hosts.metadata (hosts.ts): its list, and when its daemon stats were read. */
async function hostReports(hostId: string, list: Array<{ mountId: string }> | null, statsAgoS: number | null) {
  const md: Record<string, unknown> = {};
  if (list) md.volUnflushed = list.map((e) => ({ generation: 1, dirtyBytes: 4096, pendingJobs: 0, closed: true, error: null, sandboxId: null, ...e }));
  if (statsAgoS != null) md.volStatsAt = new Date(Date.now() - statsAgoS * 1000).toISOString();
  await pg`UPDATE hosts SET metadata = ${pg.json(md as any)}, last_heartbeat = now(), state = 'ready' WHERE id = ${hostId}`;
}

const row = async (id: string) => (await pg`SELECT state, error, unmounted_at FROM volume_mounts WHERE id = ${id}`)[0];

dbTest('a head mount goes ahead past an unflushed writer its live host no longer holds, and is refused while the host can still say otherwise', async () => {
  const { waitForDepartingWriters, departingWaits } = await import('./mounts');
  const v = await volume();
  const h = await host();
  const orphan = await unflushed(v, h, 20 * 60);
  const head = () => waitForDepartingWriters({ id: v.id, name: v.id }, 300, 'Company', { refuse: true });
  const code = (p: Promise<unknown>) => p.then(() => null, (e: any) => e.code);

  // The node-4 shape: the host beats with an empty list from stats taken
  // long after the row went unflushed. The mount goes ahead, counted.
  await hostReports(h, [], 30);
  const stuck = departingWaits.stuck;
  expect(await head()).toBe(false);
  expect(departingWaits.stuck).toBe(stuck + 1);

  // The host still lists it: its final commit is still being saved.
  await hostReports(h, [{ mountId: orphan }], 30);
  expect(await code(head())).toBe('volume_flushing');
  // An agent that predates volStatsAt, or a list the CP could not keep whole:
  // nobody can say the host has nothing, so nothing goes ahead.
  await hostReports(h, [], null);
  expect(await code(head())).toBe('volume_flushing');
  await hostReports(h, null, 30);
  expect(await code(head())).toBe('volume_flushing');
  // Stats from before the row went unflushed (a daemon too slow to answer
  // since) say nothing about this close.
  await hostReports(h, [], 25 * 60);
  expect(await code(head())).toBe('volume_flushing');
  // A row that changed minutes ago is in flux, however fresh the list.
  await pg`UPDATE volume_mounts SET updated_at = now() - interval '2 minutes' WHERE id = ${orphan}`;
  await hostReports(h, [], 0);
  expect(await code(head())).toBe('volume_flushing');
}, 30_000);

dbTest('the reaper ends only the unflushed rows their live host no longer holds', async () => {
  const { reapOrphanedUnflushed, orphanedUnflushedEnded } = await import('./gc');
  const { ORPHAN_UNFLUSHED_ERROR } = await import('./mounts');
  const v = await volume();
  const gone = await host();
  const listed = await host();
  const unknown = await host();
  const stale = await host();
  const silent = await host();
  const orphan = await unflushed(v, gone, 20 * 60);
  const saving = await unflushed(v, listed, 20 * 60);
  const old = await unflushed(v, unknown, 20 * 60);
  const slow = await unflushed(v, stale, 20 * 60);
  const quiet = await unflushed(v, silent, 20 * 60);
  const fresh = await unflushed(v, gone, 60);
  await hostReports(gone, [], 10);
  await hostReports(listed, [{ mountId: saving }], 10);
  await hostReports(unknown, [], null);
  await hostReports(stale, [], 19 * 60);
  await hostReports(silent, [], 10);
  // A silent host is the lost-host path's (markHostMountsLost), not this one's.
  await pg`UPDATE hosts SET last_heartbeat = now() - interval '10 minutes' WHERE id = ${silent}`;

  const before = orphanedUnflushedEnded.count;
  await reapOrphanedUnflushed();
  const o = await row(orphan);
  expect(o.state).toBe('unmounted');
  expect(o.unmounted_at).not.toBeNull();
  expect(o.error).toBe(`${ORPHAN_UNFLUSHED_ERROR} (was: final commit failed; retrying)`);
  expect(orphanedUnflushedEnded.count).toBe(before + 1);
  for (const id of [saving, old, slow, quiet, fresh]) expect(await row(id)).toMatchObject({ state: 'unflushed', unmounted_at: null });

  // Idempotent: a second pass finds nothing more.
  await reapOrphanedUnflushed();
  expect(orphanedUnflushedEnded.count).toBe(before + 1);
});

dbTest('the heartbeat keeps volStatsAt only with a whole list, and never ahead of the CP', async () => {
  const h = await host();
  const app = new Hono<{ Variables: { auth: any } }>();
  app.use('*', async (c, next) => {
    c.set('auth', { orgId: '', apiKeyId: `host:${h}`, role: 'host', hostId: h });
    await next();
  });
  app.route('/internal/hosts', hostsRoute);
  const beat = (body: unknown) => app.request(`/internal/hosts/${h}/heartbeat`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const md = async () => (await pg`SELECT metadata FROM hosts WHERE id = ${h}`)[0].metadata as Record<string, any>;
  const at = new Date(Date.now() - 5_000).toISOString();

  expect((await beat({ volUnflushed: [{ mountId: 'vm_a', generation: 1 }], volStatsAt: at })).status).toBe(200);
  expect((await md()).volStatsAt).toBe(at);
  expect((await md()).volUnflushed.map((e: any) => e.mountId)).toEqual(['vm_a']);
  // An entry the CP drops (malformed) leaves the list incomplete: no time.
  expect((await beat({ volUnflushed: [{ mountId: 'vm_a', generation: 1 }, { nope: true }], volStatsAt: at })).status).toBe(200);
  expect((await md()).volStatsAt).toBeUndefined();
  // An older agent sends no time; a garbage one is none.
  await beat({ volUnflushed: [], volStatsAt: at });
  expect((await md()).volStatsAt).toBe(at);
  await beat({ volUnflushed: [] });
  expect((await md()).volStatsAt).toBeUndefined();
  await beat({ volUnflushed: [], volStatsAt: 'yesterday' });
  expect((await md()).volStatsAt).toBeUndefined();
  // A host clock ahead of the CP's reads as now, not later.
  const ahead = new Date(Date.now() + 3600_000).toISOString();
  await beat({ volUnflushed: [], volStatsAt: ahead });
  expect(Date.parse((await md()).volStatsAt)).toBeLessThanOrEqual(Date.now());
});
