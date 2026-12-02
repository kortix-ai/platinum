// The drive-to-shared move (vol/driveToShared.ts) and a volume's own history
// retention (volumes.retention). A shared volume keeps its history on the
// default policy (vol/sharedfsHistory.ts), so a volume with a setting stays
// block: the batch does not list it, a move of it stops at the check with
// own_retention and changes nothing, and a PATCH that names a setting after a
// move flipped the volume is refused.
import { afterAll, beforeAll, expect } from 'bun:test';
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
  // Named by id too: the setting still keeps it out.
  expect((await listDriveCandidates({ only: [forever, win] })).length).toBe(0);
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
