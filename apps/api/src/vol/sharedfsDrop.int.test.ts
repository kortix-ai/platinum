// Deleting a shared volume frees its metadata (vol/sharedfsDrop.ts): the
// real route and schema, against a real `sharedfs metad` with its file API.
// The delete answers at once; the drop runs after it, and the reapers' pass
// retries what did not finish.
import { afterAll, beforeAll, expect } from 'bun:test';
import { objectStorageForFile } from '../test/objectStorage';
objectStorageForFile();

const { dbTest, intPg, DB_READY } = await import('../test/integration');
const { cleanupOrg, makeHost, makeOrg } = await import('../test/factories');
const { loadConfig } = await import('../config');
const { hasGo, startTestMetad } = await import('../test/sharedfsMetad');
const drop = await import('./sharedfsDrop');

const pg = intPg();
let orgId = '';
let hostId = '';
let metad: Awaited<ReturnType<typeof startTestMetad>> | null = null;

beforeAll(async () => {
  if (!DB_READY || !hasGo) return;
  await loadConfig();
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg);
  await pg`UPDATE hosts SET metadata = jsonb_build_object('sharedfsV', 1) WHERE id = ${hostId}`;
  metad = await startTestMetad();
}, 120_000);

afterAll(async () => {
  drop.__setSfsDropperForTests(null);
  metad?.stop();
  if (!DB_READY) return pg.end();
  if (hostId) await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  if (orgId) {
    await pg`DELETE FROM volumes WHERE org_id = ${orgId}`;
    await pg`DELETE FROM volume_org_usage WHERE org_id = ${orgId}`;
    await cleanupOrg(pg, orgId);
  }
  await pg.end();
}, 60_000);

async function app() {
  const { Hono } = await import('hono');
  const { volumesRoute } = await import('../api/volumes');
  const a = new Hono();
  a.use('*', async (c: any, next: any) => { c.set('auth', { orgId, apiKeyId: null, userId: `usr_${orgId}`, role: 'org', scopes: ['*'] }); await next(); });
  a.route('/v1/volumes', volumesRoute);
  return a;
}
const json = (body: unknown, method = 'POST') => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

async function row(id: string) {
  const [r] = await pg`SELECT deleted_at, deletion_started_at, deletion_completed_at, deletion_error FROM volumes WHERE id = ${id}`;
  return r as { deleted_at: Date | null; deletion_started_at: Date | null; deletion_completed_at: Date | null; deletion_error: string | null };
}

async function until<T>(f: () => Promise<T | null | undefined | false>, ms = 30_000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = await f();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('timed out');
    await Bun.sleep(100);
  }
}

const t = hasGo ? dbTest : (name: string) => dbTest(name, async () => { console.warn(`[sharedfs] skipped (no Go toolchain): ${name}`); });

t('DELETE a shared volume: answered at once, its metadata dropped after', async () => {
  const a = await app();
  const results: any[] = [];
  // the real file API, watched
  drop.__setSfsDropperForTests({ async drop(v) { const r = await drop.sfsDropper.drop(v); results.push({ v, ...r }); return r; } });
  const cr = await a.request('/v1/volumes', json({ name: 'drop-me', type: 'sharedfs' }));
  const vol = await cr.json() as any;
  expect([cr.status, vol.code]).toEqual([201, undefined]);
  for (const p of ['/a.txt', '/dir/b.txt']) {
    const put = await a.request(`/v1/volumes/${vol.id}/files/content?path=${encodeURIComponent(p)}&mkdirs=1`, { method: 'PUT', body: `bytes of ${p}` });
    expect(put.status).toBeLessThan(300);
  }
  const t0 = Date.now();
  const del = await a.request(`/v1/volumes/${vol.id}`, { method: 'DELETE' });
  expect(del.status).toBeLessThan(300);
  // the drop waits out metad's fence (seconds): the delete does not
  expect(Date.now() - t0).toBeLessThan(3_000);
  const r0 = await row(vol.id);
  expect(r0.deleted_at).toBeTruthy();
  expect(r0.deletion_started_at).toBeTruthy();
  const done = await until(async () => { const r = await row(vol.id); return r.deletion_completed_at ? r : null; });
  expect(done.deletion_error).toBeNull();
  const first = results.find((x) => x.v === vol.id && x.state === 'dropped');
  expect(first).toBeTruthy();
  expect(first.rows_deleted).toBeGreaterThan(0);
  // gone from the service: its files cannot be read, and a second drop has nothing left to delete
  const again = await drop.sfsDropper.drop(vol.id);
  expect(again).toMatchObject({ state: 'dropped', rows_deleted: 0 });
  expect((await a.request(`/v1/volumes/${vol.id}/files?path=/`)).status).toBe(404);
  // a completed row is not picked again
  const n = results.filter((x) => x.v === vol.id).length;
  await drop.runSharedfsDrops();
  expect(results.filter((x) => x.v === vol.id).length).toBe(n);
}, 60_000);

t('the reapers pass: retries a failed drop, waits out a retired one, finishes it when its fork goes', async () => {
  const a = await app();
  const mk = async (name: string) => (await (await a.request('/v1/volumes', json({ name, type: 'sharedfs' }))).json() as any).id as string;
  const src = await mk('drop-src');
  const kid = await mk('drop-kid');
  const calls: string[] = [];
  let mode: 'fail' | 'fake' = 'fail';
  drop.__setSfsDropperForTests({
    async drop(v) {
      calls.push(v);
      if (mode === 'fail') throw new Error('the shared volume service could not be reached; try again');
      if (v === src) return { state: 'retired', children: [kid] };
      return { state: 'dropped', rows_deleted: 7, cascaded: [src] };
    },
  });
  // the kick right after the delete fails: the row stays to be retried
  expect((await a.request(`/v1/volumes/${src}`, { method: 'DELETE' })).status).toBeLessThan(300);
  await until(async () => (await row(src)).deletion_error);
  expect((await row(src)).deletion_completed_at).toBeNull();
  // not due again within the minute after a failure
  mode = 'fake';
  let r = await drop.runSharedfsDrops();
  expect(calls.filter((c) => c === src).length).toBe(1);
  // due: retired (a fork reads it)
  await pg`UPDATE volumes SET updated_at = now() - interval '2 minutes' WHERE id = ${src}`;
  r = await drop.runSharedfsDrops();
  expect(r.retired).toBe(1);
  const ret = await row(src);
  expect(ret.deletion_completed_at).toBeNull();
  expect(ret.deletion_error).toContain('retired: ');
  expect(ret.deletion_error).toContain(kid);
  // a retired one waits ten minutes
  await drop.runSharedfsDrops();
  expect(calls.filter((c) => c === src).length).toBe(2);
  // the fork is deleted: its drop finishes the source as well
  expect((await a.request(`/v1/volumes/${kid}`, { method: 'DELETE' })).status).toBeLessThan(300);
  await until(async () => (await row(kid)).deletion_completed_at);
  const fin = await row(src);
  expect(fin.deletion_completed_at).toBeTruthy();
  expect(fin.deletion_error).toBeNull();
  // block volumes are never sent
  const blk = await mk('drop-block');
  await pg`UPDATE volumes SET fs_type = 'block' WHERE id = ${blk}`; // a block row (a real block create needs a block host)
  expect((await a.request(`/v1/volumes/${blk}`, { method: 'DELETE' })).status).toBeLessThan(300);
  await drop.runSharedfsDrops();
  expect(calls).not.toContain(blk);
  expect((await row(blk)).deletion_started_at).toBeNull();
}, 60_000);
