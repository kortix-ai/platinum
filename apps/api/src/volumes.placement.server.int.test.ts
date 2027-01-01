// A volume us-east holds, addressed by id through the WHOLE eu-west server (flags.volumes_follow_placement):
// the router sits where server.ts mounts it, behind the real auth and the /v1 scope gate, so this is the path
// a caller of api.platinum.dev takes. With the flag on, the call reaches us-east with the caller's own key
// and the body's Content-Length over a real socket; a volume-scoped key reaches its own volume, never another;
// with the flag off the answer is 409 volume_in_other_region from here, as before.
import { beforeAll, afterAll, expect, mock } from 'bun:test';
import type postgres from 'postgres';
import { createHash, randomBytes } from 'node:crypto';
import { ulid } from 'ulid';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, cleanupOrg } from './test/factories';
import { useFakeObjectStorage } from './test/objectStorage';

type Seen = { method: string; path: string; authorization: string | null; hop: string | null; length: string | null; bytes: number };
const seen: Seen[] = [];
const usEast = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
  const url = new URL(req.url);
  const bytes = (await req.arrayBuffer()).byteLength;
  seen.push({ method: req.method, path: url.pathname, authorization: req.headers.get('authorization'), hop: req.headers.get('x-pt-proxied'), length: req.headers.get('content-length'), bytes });
  return Response.json({ id: url.pathname.split('/')[3], region: 'us-east', servedBy: 'us-east' });
} });
const realRegions = await import('./regions');
mock.module('./regions', () => ({
  ...realRegions,
  myDatacenters: () => ['eu-west'],
  apiOriginForRegion: (r: string) => (r === 'us-east' ? usEast.url.origin : 'http://127.0.0.1:9'),
}));

process.env.PORT = '0';
const restoreStorage = useFakeObjectStorage();
let pg: ReturnType<typeof postgres> | null = null;
let srv: { port: number; stop?: (force?: boolean) => void } | null = null;
let setConfig: (key: string, value: unknown, by: string) => Promise<unknown>;
let ORG = '', full = '', scoped = '';
const THERE = `vol_${ulid()}`, ALSO_THERE = `vol_${ulid()}`;
const FLAG = 'flags.volumes_follow_placement';

const url = (p: string) => `http://127.0.0.1:${srv!.port}${p}`;
const call = (token: string, method: string, p: string, body?: Uint8Array) => fetch(url(p), {
  method, body, headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/octet-stream' } : {}) },
});
async function key(scopes: string[]): Promise<string> {
  const pub = `vp${randomBytes(5).toString('hex')}`;
  const token = `pt_live_${pub}_${randomBytes(16).toString('hex')}`;
  await pg!`INSERT INTO api_keys (id, org_id, prefix, hash, scopes, name)
            VALUES (${'key_' + pub}, ${ORG}, ${'pt_live_' + pub}, ${createHash('sha256').update(token).digest('hex')}, ${pg!.json(scopes)}, 'volume placement')`;
  return token;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(2);
  ORG = await makeOrg(pg);
  for (const v of [THERE, ALSO_THERE]) {
    await pg`INSERT INTO volume_directory (volume_id, org_id, name, region, created_at) VALUES (${v}, ${ORG}, ${v.toLowerCase()}, 'us-east', now())`;
  }
  full = await key(['*']);
  scoped = await key(['volumes:write', `volume:${THERE}`]);
  srv = (await import('./server')).default as any;
  ({ setConfig } = await import('./config'));
  await setConfig(FLAG, true, 'volumes.placement.server.int.test');
}, 60_000);   // the whole server's import

afterAll(async () => {
  usEast.stop(true);
  restoreStorage();
  if (!pg) return;
  try { await setConfig(FLAG, false, 'volumes.placement.server.int.test'); } catch {}
  try { srv?.stop?.(true); } catch {}
  try {
    await pg`DELETE FROM api_keys WHERE org_id = ${ORG}`;
    await pg`DELETE FROM volume_directory WHERE org_id = ${ORG}`;
    await cleanupOrg(pg, ORG);
  } finally {
    await pg.end();
  }
});

dbTest('a read and a 70 KB write by id reach us-east with the caller\'s own key and the body\'s length', async () => {
  seen.length = 0;
  const got = await call(full, 'GET', `/v1/volumes/${THERE}`);
  expect(got.status).toBe(200);
  expect(got.headers.get('x-pt-served-by')).toBe(usEast.url.origin);
  const body = new Uint8Array(70_000).fill(7);
  const put = await call(full, 'PUT', `/v1/volumes/${THERE}/files/content?path=%2Fa.bin`, body);
  expect(put.status).toBe(200);
  expect(seen).toEqual([
    { method: 'GET', path: `/v1/volumes/${THERE}`, authorization: `Bearer ${full}`, hop: '1', length: null, bytes: 0 },
    { method: 'PUT', path: `/v1/volumes/${THERE}/files/content`, authorization: `Bearer ${full}`, hop: '1', length: '70000', bytes: 70_000 },
  ]);
}, 30_000);

dbTest('a volume-scoped key reaches its own volume in us-east, and is refused another there', async () => {
  seen.length = 0;
  const own = await call(scoped, 'GET', `/v1/volumes/${THERE}/files?path=/`);
  expect(own.status).toBe(200);
  const other = await call(scoped, 'GET', `/v1/volumes/${ALSO_THERE}`);
  expect(other.status).toBe(403);
  expect(((await other.json()) as any).code).toBe('volume_out_of_scope');
  expect(seen.map((s) => [s.method, s.path, s.authorization])).toEqual([['GET', `/v1/volumes/${THERE}/files`, `Bearer ${scoped}`]]);
}, 30_000);

dbTest('flag off: 409 volume_in_other_region from here, nothing sent', async () => {
  await setConfig(FLAG, false, 'volumes.placement.server.int.test');
  try {
    seen.length = 0;
    const r = await call(full, 'GET', `/v1/volumes/${THERE}`);
    expect(r.status).toBe(409);
    expect(((await r.json()) as any).code).toBe('volume_in_other_region');
    expect((await call(scoped, 'GET', `/v1/volumes/${THERE}`)).status).toBe(403);
    expect(seen).toHaveLength(0);
  } finally {
    await setConfig(FLAG, true, 'volumes.placement.server.int.test');
  }
}, 30_000);
