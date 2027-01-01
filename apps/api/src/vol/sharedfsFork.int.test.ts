// Branches of a shared volume (POST /v1/volumes/:v/fork) through the real
// routes and schema, against a real `sharedfs metad` that keeps its metadata
// in this Postgres, so it can be killed and started again: whose they are,
// what they count and bill, and what a creation cut short leaves behind.
import { afterAll, beforeAll, expect } from 'bun:test';
import { objectStorageForFile } from '../test/objectStorage';
objectStorageForFile();

const { dbTest, intPg, DB_READY } = await import('../test/integration');
const { url: DB_URL } = await import('../db/client');
const { cleanupOrg, makeHost, makeOrg } = await import('../test/factories');
const { loadConfig, patchOrgOverride } = await import('../config');
const { hasGo, startTestMetad } = await import('../test/sharedfsMetad');
const history = await import('./sharedfsHistory');
const drop = await import('./sharedfsDrop');
const { sfsMeter, sfsMeterBatch } = await import('./sharedfsFiles');
const { meterSharedfs } = await import('./sharedfsMeter');

const pg = intPg();
let orgId = '';
let otherOrg = '';
let hostId = '';
let saved: any[] = [];
let metad: Awaited<ReturnType<typeof startTestMetad>> | null = null;

beforeAll(async () => {
  if (!DB_READY || !hasGo) return;
  await loadConfig();
  orgId = await makeOrg(pg);
  otherOrg = await makeOrg(pg);
  hostId = await makeHost(pg);
  await pg`UPDATE hosts SET metadata = jsonb_build_object('sharedfsV', 1) WHERE id = ${hostId}`;
  saved = await pg`SELECT key, value, updated_by FROM app_config WHERE key = 'limits.org_overrides'` as any;
  for (const o of [orgId, otherOrg]) await patchOrgOverride(o, { set: { volMaxCount: 500 } }, 'sharedfsFork.int.test');
  metad = await startTestMetad({ requireCred: true, pg: `${DB_URL}${DB_URL.includes('?') ? '&' : '?'}search_path=sharedfs` });
}, 120_000);

afterAll(async () => {
  history.__setSfsHistoryForTests(null);
  metad?.stop();
  if (!DB_READY) return pg.end();
  await pg`DELETE FROM app_config WHERE key = 'limits.org_overrides'`;
  for (const r of saved) await pg`INSERT INTO app_config (key, value, updated_at, updated_by) VALUES (${r.key}, ${pg.json(r.value)}, NOW(), ${r.updated_by})`;
  if (hostId) await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  for (const o of [orgId, otherOrg].filter(Boolean)) {
    await pg`DELETE FROM volumes WHERE org_id = ${o}`;
    await pg`DELETE FROM volume_org_usage WHERE org_id = ${o}`;
    await cleanupOrg(pg, o);
  }
  await pg.end();
}, 60_000);

async function app(org = orgId) {
  const { Hono } = await import('hono');
  const { volumesRoute } = await import('../api/volumes');
  const a = new Hono();
  a.use('*', async (c: any, next: any) => { c.set('auth', { orgId: org, apiKeyId: null, userId: `usr_${org}`, role: 'org', scopes: ['*'] }); await next(); });
  a.route('/v1/volumes', volumesRoute);
  return a;
}
type App = Awaited<ReturnType<typeof app>>;
const json = (body: unknown, method = 'POST') => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const body = async (r: Response | Promise<Response>) => (await r).json() as Promise<any>;
const create = async (a: App, name: string) => body(a.request('/v1/volumes', json({ name, type: 'sharedfs' })));
const put = async (a: App, v: string, path: string, bytes: string | Uint8Array) => {
  const r = await a.request(`/v1/volumes/${v}/files/content?path=${encodeURIComponent(path)}&mkdirs=1`, { method: 'PUT', body: bytes as any });
  expect(r.status).toBeLessThan(300);
};
const read = async (a: App, v: string, path: string) => {
  const r = await a.request(`/v1/volumes/${v}/files/content?path=${encodeURIComponent(path)}`);
  return r.status === 200 ? r.text() : r.status;
};
const fork = (a: App, v: string, b: object) => a.request(`/v1/volumes/${v}/fork`, json(b));
const commit = async (a: App, v: string) => (await body(a.request(`/v1/volumes/${v}/commit`, json({})))).commit_id as string;
const fill = (n: number, seed: number) => { const b = new Uint8Array(n); for (let i = 0, x = seed; i < n; i++) { x = (x * 1103515245 + 12345) & 0x7fffffff; b[i] = x >> 16; } return b; };
async function until<T>(f: () => Promise<T | null | undefined | false>, ms = 40_000): Promise<T> {
  for (const t0 = Date.now(); ;) {
    const v = await f();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('timed out');
    await Bun.sleep(100);
  }
}
const t = hasGo ? dbTest : (name: string) => dbTest(name, async () => { console.warn(`[sharedfs] skipped (no Go toolchain): ${name}`); });

t('another organization cannot branch, read or open a volume or its branches', async () => {
  const a = await app(); const b = await app(otherOrg);
  const src = await create(a, 'mine');
  await put(a, src.id, '/secret.txt', 'secret');
  const kid = await body(fork(a, src.id, { name: 'mine-branch' }));
  const theirs = await create(b, 'theirs');
  const at = await commit(a, src.id);
  for (const v of [src.id, 'mine', kid.id, 'mine-branch']) {
    expect((await fork(b, v, { name: 'stolen' })).status).toBe(404);
    expect((await fork(b, v, { name: 'stolen', at })).status).toBe(404);
    expect((await b.request(`/v1/volumes/${v}`)).status).toBe(404);
    expect(await read(b, v, '/secret.txt')).toBe(404);
  }
  // a version of someone else's volume, asked of one's own: never their files
  expect((await fork(b, theirs.id, { name: 'stolen', at })).status).toBe(422);
  const [{ n }] = await pg`SELECT count(*)::int n FROM volumes WHERE org_id = ${otherOrg} AND forked_from_volume_id = ANY(${[src.id, kid.id]})` as any;
  expect(n).toBe(0);
}, 60_000);

t('a branch counts what it holds from the start, and is billed only what it adds', async () => {
  const a = await app();
  const src = await create(a, 'bill-src');
  const MB = 1 << 20;
  await put(a, src.id, '/a.bin', fill(2 * MB, 1));
  const early = await commit(a, src.id);
  await put(a, src.id, '/b.bin', fill(3 * MB, 2));

  const atHead = await body(fork(a, src.id, { name: 'bill-head' }));
  const atEarly = await body(fork(a, src.id, { name: 'bill-early', at: early }));
  expect([atHead.logical_bytes, atHead.file_count]).toEqual([5 * MB, 2]);
  expect([atEarly.logical_bytes, atEarly.file_count]).toEqual([2 * MB, 1]);
  expect(atEarly.forked_from).toEqual({ volume_id: src.id, commit_id: early });

  const bills = async () => {
    for (const v of [src.id, atHead.id, atEarly.id]) await until(async () => (await sfsMeter(v)).stored_exact);
    await meterSharedfs({ now: Date.now() + 2 * 3_600_000 }); // past the hourly record of an unmoved figure
    const rows = await pg`SELECT id, unique_bytes::bigint AS b FROM volumes WHERE id = ANY(${[src.id, atHead.id, atEarly.id]})` as any[];
    const by = new Map(rows.map((r) => [r.id, Number(r.b)]));
    return [src.id, atHead.id, atEarly.id].map((v) => by.get(v));
  };
  expect(await bills()).toEqual([5 * MB, 0, 0]);
  const d = await body(a.request(`/v1/volumes/${atHead.id}`));
  expect(d.usage).toMatchObject({ logical_bytes: 5 * MB, stored_bytes: 0, file_count: 2 });
  expect(d.branch).toEqual({ depth: 1, max_depth: 7 });

  // a fork the service has not measured keeps its bill: never its source's bytes
  const real = await sfsMeterBatch([{ id: atHead.id }]);
  await meterSharedfs({ now: Date.now() + 4 * 3_600_000, batch: async () => ({ errors: {}, volumes: { [atHead.id]: { ...real.volumes[atHead.id]!, stored_exact: false, stored: 5 * MB } } }) });
  const [{ b }] = await pg`SELECT unique_bytes::bigint AS b FROM volumes WHERE id = ${atHead.id}` as any;
  expect(Number(b)).toBe(0);

  // a branch made after the source changed shows its own bytes only
  await put(a, atHead.id, '/mine.bin', fill(MB, 3));
  const late = await body(fork(a, atHead.id, { name: 'bill-late' }));
  await until(async () => (await sfsMeter(late.id)).stored_exact);
  expect(await sfsMeter(late.id)).toMatchObject({ bytes: 6 * MB, stored: 0, depth: 2 });
}, 60_000);

t('a version older than the branch is refused in plain words, and leaves no volume', async () => {
  const a = await app();
  const src = await create(a, 'old-src');
  await put(a, src.id, '/a.txt', 'one');
  const old = await commit(a, src.id);
  await put(a, src.id, '/a.txt', 'two');
  const kid = await body(fork(a, src.id, { name: 'old-kid' }));
  const r = await fork(a, kid.id, { name: 'old-grandkid', at: old });
  expect(r.status).toBe(422);
  expect(JSON.stringify(await r.json())).toContain('older than this branch');
  expect((await a.request('/v1/volumes/old-grandkid')).status).toBe(404);
}, 60_000);

t('a creation whose answer is lost never shows a branch, frees its name and drops what was made', async () => {
  const a = await app();
  const src = await create(a, 'lost-src');
  await put(a, src.id, '/a.txt', 'kept');
  let id = '';
  history.__setSfsHistoryForTests({
    ...history.sfsHistory,
    async fork(v, child, at) {
      id = child;
      // while it is being made: not listed, not openable
      expect((await a.request('/v1/volumes/lost-kid')).status).toBe(404);
      await history.sfsHistory.fork(v, child, at);
      throw new Error('connection reset');
    },
  });
  const r = await fork(a, src.id, { name: 'lost-kid' });
  history.__setSfsHistoryForTests(null);
  expect(r.status).toBeGreaterThanOrEqual(500);
  expect((await a.request('/v1/volumes/lost-kid')).status).toBe(404);
  await until(async () => (await pg`SELECT 1 FROM volumes WHERE id = ${id} AND deletion_completed_at IS NOT NULL` as any[]).length);
  expect((await sfsMeter(id)).exists).toBe(false);
  // the same name works at once, and the source is untouched
  const again = await fork(a, src.id, { name: 'lost-kid' });
  expect(again.status).toBe(201);
  expect(await read(a, (await body(again)).id, '/a.txt')).toBe('kept');
}, 60_000);

t('killing the metadata service while branches are made: each is whole or gone', async () => {
  const a = await app();
  const src = await create(a, 'kill-src');
  for (let i = 0; i < 8; i++) await put(a, src.id, `/f${i}.txt`, `content ${i}`);
  // one more as a control plane that died between its two writes leaves it
  const { createSharedfsVolume } = await import('./service');
  const orphan = await createSharedfsVolume(orgId, 'kill-orphan', false, { kind: 'user', id: null }, Date.now(), { volumeId: src.id, stamp: '' });
  await history.sfsHistory.fork(src.id, orphan.id);

  let stop = false;
  const writer = (async () => { for (let i = 0; !stop; i++) await a.request(`/v1/volumes/${src.id}/files/content?path=/w${i % 5}.txt&mkdirs=1`, { method: 'PUT', body: `w ${i}` }); })().catch(() => undefined);
  const made = Array.from({ length: 40 }, async (_, i) => {
    await Bun.sleep(i * 12);
    const r = await fork(a, src.id, { name: `kill-${i}` });
    return { i, status: r.status };
  });
  await until(async () => (await pg`SELECT 1 FROM volumes WHERE org_id = ${orgId} AND name LIKE 'kill-%' AND deleted_at IS NULL` as any[]).length > 6);
  metad!.crash();
  await Bun.sleep(150);
  stop = true;
  await metad!.restart();
  const got = await Promise.all(made);
  await writer;
  const ok = got.filter((g) => g.status === 201).length;
  expect(ok).toBeGreaterThan(0);
  expect(ok).toBeLessThan(40);

  // the reapers find the rest once they are old enough to be abandoned
  await pg`UPDATE volumes SET updated_at = now() - interval '11 minutes' WHERE org_id = ${orgId} AND deletion_completed_at IS NULL AND deleted_at IS NOT NULL`;
  await until(async () => {
    await drop.runSharedfsDrops();
    await pg`UPDATE volumes SET updated_at = now() - interval '11 minutes' WHERE org_id = ${orgId} AND deletion_completed_at IS NULL AND deleted_at IS NOT NULL`;
    return !(await pg`SELECT 1 FROM volumes WHERE org_id = ${orgId} AND name LIKE 'kill-%' AND deleted_at IS NOT NULL AND deletion_completed_at IS NULL` as any[]).length;
  }, 90_000);
  const rows = await pg`SELECT id, name, deleted_at, logical_bytes::bigint AS b, file_count FROM volumes WHERE org_id = ${orgId} AND name LIKE 'kill-%' AND id <> ${src.id}` as any[];
  expect(rows.filter((r) => !r.deleted_at).length).toBe(ok);
  expect(rows.find((r) => r.id === orphan.id)?.deleted_at).toBeTruthy();
  for (const r of rows) {
    const m = await sfsMeter(r.id);
    if (r.deleted_at) { expect([r.name, m.exists]).toEqual([r.name, false]); continue; }
    for (let i = 0; i < 8; i++) expect([r.name, await read(a, r.id, `/f${i}.txt`)]).toEqual([r.name, `content ${i}`]);
    expect([Number(r.b), Number(r.file_count)]).toEqual([m.bytes, m.files]);
  }
}, 180_000);
