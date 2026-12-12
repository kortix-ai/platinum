// The drive-to-shared move (vol/driveToShared.ts) and a volume's own history
// retention (volumes.retention). A shared volume keeps its history on the
// default policy (vol/sharedfsHistory.ts), so a volume with a setting stays
// block: a batch by org does not list it; named by id, the candidate list and
// the admin dry run show it blocked with own_retention, and a run stops it at
// the check; a move of it stops at the check with own_retention and changes
// nothing; and a PATCH that names a setting after a move flipped the volume is
// refused.
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { cleanupOrg, makeOrg } from '../test/factories';
import { objectStorageForFile } from '../test/objectStorage';
objectStorageForFile();

const pg = intPg();
const GIB = 1024 ** 3;
let orgId = '';
const made: string[] = [];

beforeAll(async () => {
  if (!DB_READY) return;
  const { loadConfig } = await import('../config');
  await loadConfig();
  orgId = await makeOrg(pg);
});

/** The admin routes, as an operator's admin token reaches them. */
async function admin() {
  const { adminRoute } = await import('../api/admin');
  const a = new Hono<{ Variables: { auth: any } }>();
  a.use('*', async (c, next) => { c.set('auth', { role: 'admin', orgId, apiKeyId: null, userId: null }); await next(); });
  a.route('/internal/admin', adminRoute);
  return a;
}

afterAll(async () => {
  if (!DB_READY) return pg.end();
  if (made.length) await pg`DELETE FROM volumes WHERE id IN ${pg(made)}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

async function drive(retention: unknown): Promise<string> {
  const { newVolumeId } = await import('./paths');
  const id = newVolumeId();
  made.push(id);
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, storage_config_fingerprint, vol_format, sync_mode, fs_type, retention)
           VALUES (${id}, ${orgId}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, ${GIB}, ${'d'.repeat(64)}, 2, 'drive', 'block',
             ${retention === null ? null : pg.json(retention as any)})`;
  return id;
}

dbTest('the batch lists a drive with no setting and leaves out one with never_expire or a window', async () => {
  const { listDriveCandidates } = await import('./driveToShared');
  const plain = await drive(null);
  const forever = await drive({ mode: 'never_expire' });
  const win = await drive({ mode: 'window', days: 30, keep_last: 200 });
  const listed = (await listDriveCandidates({ orgs: [orgId] })).map((c) => c.id);
  expect(listed).toContain(plain);
  expect(listed).not.toContain(forever);
  expect(listed).not.toContain(win);
  expect((await listDriveCandidates({ orgs: [orgId] })).find((c) => c.id === plain)!.blocked).toBeNull();
}, 60_000);

dbTest('named by id, a drive with its own retention is listed blocked with own_retention: the candidate list, the admin dry run, and the run outcome', async () => {
  const { listDriveCandidates, startDriveBatch, driveBatch } = await import('./driveToShared');
  const plain = await drive(null);
  const forever = await drive({ mode: 'never_expire' });
  const win = await drive({ mode: 'window', days: 30, keep_last: 200 });
  const named = await listDriveCandidates({ only: [plain, forever, win] });
  expect(new Map(named.map((c) => [c.id, c.blocked]))).toEqual(new Map<string, 'own_retention' | null>([[plain, null], [forever, 'own_retention'], [win, 'own_retention']]));

  const r = await (await admin()).request('/internal/admin/vol/drive-to-shared', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ volumes: [forever, win], dry_run: true }),
  });
  const body = await r.json() as any;
  expect(r.status, JSON.stringify(body)).toBe(200);
  expect(body.candidates.map((c: any) => [c.id, c.blocked]).sort()).toEqual([[forever, 'own_retention'], [win, 'own_retention']].sort());

  // A run that names them stops each at the check with that reason, and changes nothing.
  const run = startDriveBatch({ only: [forever, win] });
  // No timer: each turn is a query while the run, in this process, finishes.
  while (driveBatch(run.id)!.state === 'running') await pg`SELECT 1`;
  const done = driveBatch(run.id)!;
  expect(done.total).toBe(2);
  expect(done.outcomes.map((o) => [o.volumeId, o.result, o.step, o.detail]).sort()).toEqual([
    [forever, 'blocked', 'check', 'own_retention'], [win, 'blocked', 'check', 'own_retention']].sort());
  const rows = await pg`SELECT fs_type FROM volumes WHERE id IN ${pg([forever, win])}`;
  expect(rows.map((x: any) => x.fs_type)).toEqual(['block', 'block']);
}, 60_000);

dbTest('named with max, a blocked drive takes no slot: {volumes:[a,b], max:1} with a blocked lists both and runs b', async () => {
  const { listDriveCandidates, startDriveBatch, driveBatch } = await import('./driveToShared');
  // a is blocked and smaller, so it sorts first.
  const a = await drive({ mode: 'never_expire' });
  const b = await drive(null);
  await pg`UPDATE volumes SET logical_bytes = 10 WHERE id = ${a}`;
  await pg`UPDATE volumes SET logical_bytes = 20 WHERE id = ${b}`;
  const listed = await listDriveCandidates({ only: [a, b], limit: 1 });
  expect(listed.map((c) => [c.id, c.blocked])).toEqual([[a, 'own_retention'], [b, null]]);

  const r = await (await admin()).request('/internal/admin/vol/drive-to-shared', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ volumes: [a, b], max: 1, dry_run: true }),
  });
  expect((await r.json() as any).candidates.map((c: any) => [c.id, c.blocked])).toEqual([[a, 'own_retention'], [b, null]]);

  const run = startDriveBatch({ only: [a, b], max: 1 });
  while (driveBatch(run.id)!.state === 'running') await pg`SELECT 1`;
  const done = driveBatch(run.id)!;
  expect(done.total).toBe(2);
  const of = new Map(done.outcomes.map((o) => [o.volumeId, o]));
  expect(of.get(a)).toMatchObject({ result: 'blocked', step: 'check', detail: 'own_retention' });
  // b was tried: it reached its own checks (this test has no shared volume file API), not left out.
  expect(of.get(b)).toBeDefined();
  expect(of.get(b)!.detail).not.toBe('own_retention');
}, 60_000);

dbTest('a move of a drive with its own retention stops at the check with own_retention, and the row is unchanged', async () => {
  const { convertDrive } = await import('./driveToShared');
  for (const retention of [{ mode: 'never_expire' }, { mode: 'window', days: 30, keep_last: 200 }]) {
    const id = await drive(retention);
    const [before] = await pg`SELECT fs_type, size_gb, max_bytes, retention, updated_at FROM volumes WHERE id = ${id}`;
    const o = await convertDrive(id, { log: () => {} });
    expect(o).toMatchObject({ result: 'blocked', step: 'check', detail: 'own_retention' });
    const [after] = await pg`SELECT fs_type, size_gb, max_bytes, retention, updated_at FROM volumes WHERE id = ${id}`;
    expect(after).toEqual(before);
  }
}, 60_000);

dbTest('a PATCH that names a setting on a volume a move flipped after the PATCH read it is a 400, and nothing is written', async () => {
  const { updateVolume } = await import('./service');
  const { db } = await import('../db/client');
  const { volumes } = await import('../db/schema');
  const { eq } = await import('drizzle-orm');
  const id = await drive(null);
  const [stale] = await db.select().from(volumes).where(eq(volumes.id, id));
  await pg`UPDATE volumes SET fs_type = 'sharedfs' WHERE id = ${id}`;
  const e = await updateVolume(stale!, { retention: { mode: 'never_expire' } }).then(() => null, (x: any) => x);
  expect(e).toMatchObject({ status: 400, code: 'bad_request' });
  expect(e.message).toMatch(/retention applies to block volumes only/);
  const [row] = await pg`SELECT retention FROM volumes WHERE id = ${id}`;
  expect(row!.retention).toBeNull();
  // null stays accepted.
  expect((await updateVolume(stale!, { retention: null })).retentionChanged).toBe(false);
}, 60_000);

dbTest('an API write prepared on block cannot publish during the final pass or after the switch', async () => {
  const { submitCommit } = await import('./commits');
  const { newCommitId } = await import('./paths');
  const volumeId = await drive(null);
  const commitId = newCommitId();
  const submit = () => submitCommit({
    volumeId, commitId, baseCommitId: null, authorKind: 'api_key', headKind: 'api',
    imageSha: '1'.repeat(64), indexSha: '2'.repeat(64), sizeBytes: GIB, logicalBytes: 0, fileCount: 0,
  });
  await pg`INSERT INTO volume_move_recovery(volume_id, slots, frozen) VALUES (${volumeId}, '[]', true)`;
  await expect(submit()).rejects.toMatchObject({ status: 503, code: 'volume_converting' });
  await pg`UPDATE volumes SET fs_type = 'sharedfs' WHERE id = ${volumeId}`;
  await pg`DELETE FROM volume_move_recovery WHERE volume_id = ${volumeId}`;
  await expect(submit()).rejects.toMatchObject({ status: 503, code: 'volume_converting' });
  expect(await pg`SELECT id FROM volume_commits WHERE id = ${commitId}`).toHaveLength(0);
});
