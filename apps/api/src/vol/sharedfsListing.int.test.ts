// A recursive listing of a big shared volume pages through the files route
// with a cursor, the way a client walks a block volume: 25,000 entries at
// limit 5,000, each exactly once, in one stable order, all from one stamp
// even while the volume changes between pages.
import { afterAll, beforeAll, expect } from 'bun:test';
import { objectStorageForFile } from '../test/objectStorage';
objectStorageForFile();

const { dbTest, intPg, DB_READY } = await import('../test/integration');
const { cleanupOrg, makeHost, makeOrg } = await import('../test/factories');
const { loadConfig } = await import('../config');
const { hasGo, startTestMetad } = await import('../test/sharedfsMetad');
const { sfsFiles } = await import('./sharedfsFiles');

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

const t = hasGo ? dbTest : (name: string) => dbTest(name, async () => { console.warn(`[sharedfs] skipped (no Go toolchain): ${name}`); });

t('a recursive listing of 25,000 entries pages at limit 5,000 with a cursor', async () => {
  const a = await app();
  const cr = await a.request('/v1/volumes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'big-drive', type: 'sharedfs' }) });
  if (cr.status !== 201) throw new Error(`create: ${cr.status} ${await cr.text()}`);
  const vol = await cr.json() as any;

  // 25 folders x 999 files = 24,975 files + 25 folders = 25,000 entries
  const paths: string[] = [];
  for (let d = 0; d < 25; d++) for (let f = 0; f < 999; f++) paths.push(`/dir${String(d).padStart(2, '0')}/f${String(f).padStart(4, '0')}.txt`);
  const one = new Uint8Array([120]);
  const t0 = Date.now();
  for (let i = 0; i < paths.length; i += 32) {
    await Promise.all(paths.slice(i, i + 32).map((p) => sfsFiles.put(vol.id, p, one, { mkdirs: true })));
  }

  console.log(`[sharedfs-listing] wrote ${paths.length} files in ${Date.now() - t0} ms`);
  const seen: string[] = [];
  let cursor: string | null = null;
  let pages = 0;
  let stamp: string | null = null;
  do {
    const r = await a.request(`/v1/volumes/${vol.id}/files?path=/&recursive=true&limit=5000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    expect(r.status).toBe(200);
    const page = await r.json() as any;
    expect(page.entries.length).toBeLessThanOrEqual(5000);
    if (pages === 0) stamp = page.stamp;
    expect(page.stamp).toBe(stamp); // every page reads the first page's stamp
    for (const e of page.entries) seen.push(e.path);
    cursor = page.next_cursor;
    pages++;
    // a change between pages is not in this listing (it reads one stamp)
    if (pages === 2) await sfsFiles.put(vol.id, '/dir00/zz-later.txt', one, { mkdirs: true });
    expect(pages).toBeLessThan(10);
  } while (cursor);

  expect(pages).toBe(5);
  expect(seen.length).toBe(25_000);
  expect(new Set(seen).size).toBe(25_000);
  const want = Array.from({ length: 25 }, (_, d) => `/dir${String(d).padStart(2, '0')}`)
    .flatMap((dir) => [dir, ...Array.from({ length: 999 }, (_, f) => `${dir}/f${String(f).padStart(4, '0')}.txt`)]);
  expect(seen).toEqual(want);

  // a cursor the listing did not hand out is refused, not read as "from the start"
  const bad = await a.request(`/v1/volumes/${vol.id}/files?path=/&recursive=true&limit=5000&cursor=s..Zm9v`);
  expect(bad.status).toBe(400);
}, 900_000);

t('a write keeps a given mtime, and a new folder a given mode and mtime', async () => {
  const a = await app();
  await pg`UPDATE hosts SET last_heartbeat = now() WHERE id = ${hostId}`; // the test above outlives a heartbeat
  const cr = await a.request('/v1/volumes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'moved-drive', type: 'sharedfs' }) });
  if (cr.status !== 201) throw new Error(`create: ${cr.status} ${await cr.text()}`);
  const vol = await cr.json() as any;
  const then = Date.UTC(2024, 0, 2, 3, 4, 5, 678);

  const up = await a.request(`/v1/volumes/${vol.id}/files/content?path=/docs/a.txt&mtime_ms=${then}&mode=600`, { method: 'PUT', body: 'kept', headers: { 'content-length': '4' } });
  expect(up.status).toBe(201);
  const f = (await sfsFiles.stat(vol.id, '/docs/a.txt')).entry;
  expect([f.mtime, Number(f.mode) & 0o7777]).toEqual([then, 0o600]);

  const mk = await a.request(`/v1/volumes/${vol.id}/files/folder`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: '/private/inner', mode: 0o750, mtime_ms: then }) });
  expect(mk.status).toBe(201);
  const d = (await sfsFiles.stat(vol.id, '/private/inner')).entry;
  expect([d.type, d.mtime, Number(d.mode) & 0o7777]).toEqual(['dir', then, 0o750]);
  // an octal string works for mode too, as on the query form
  expect((await a.request(`/v1/volumes/${vol.id}/files/folder`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: '/o', mode: '0700' }) })).status).toBe(201);
  expect(Number((await sfsFiles.stat(vol.id, '/o')).entry.mode) & 0o7777).toBe(0o700);

  // without them: now, and the defaults
  const plain = await a.request(`/v1/volumes/${vol.id}/files/content?path=/now.txt`, { method: 'PUT', body: 'x', headers: { 'content-length': '1' } });
  expect(plain.status).toBe(201);
  expect(Math.abs((await sfsFiles.stat(vol.id, '/now.txt')).entry.mtime - Date.now())).toBeLessThan(120_000);

  // bad values are refused before anything is written
  for (const q of ['mtime_ms=-1', 'mtime_ms=soon', 'mtime_ms=1.5', 'mtime_ms=99999999999999999']) {
    const r = await a.request(`/v1/volumes/${vol.id}/files/content?path=/bad.txt&${q}`, { method: 'PUT', body: 'x', headers: { 'content-length': '1' } });
    expect([q, r.status]).toEqual([q, 400]);
  }
  for (const b of [{ mode: 0o17777 }, { mode: -1 }, { mode: 'rwx' }, { mtime_ms: -5 }, { mtime_ms: 'yesterday' }]) {
    const r = await a.request(`/v1/volumes/${vol.id}/files/folder`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: '/badf', ...b }) });
    expect([b, r.status]).toEqual([b, 400]);
  }
  expect((await a.request(`/v1/volumes/${vol.id}/files/stat?path=/bad.txt`)).status).toBe(404);
  expect((await a.request(`/v1/volumes/${vol.id}/files/stat?path=/badf`)).status).toBe(404);
}, 120_000);
