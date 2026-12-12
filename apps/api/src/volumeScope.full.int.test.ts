// API keys confined to named volumes (`volume:<id>`, volumeScope.ts), through
// the WHOLE server: the decision is the /v1 scope middleware's, and the volume
// S3 API reaches it by sending its calls through /v1/volumes as the key, so a
// route-level harness would stub the gate it tests.
import { beforeAll, afterAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { createHash, randomBytes } from 'node:crypto';
import { AwsClient } from 'aws4fetch';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, cleanupOrg } from './test/factories';
import { useFakeObjectStorage } from './test/objectStorage';

process.env.PORT = '0';
const restoreStorage = useFakeObjectStorage();
let pg: ReturnType<typeof postgres> | null = null;
let srv: { port: number; stop?: (force?: boolean) => void } | null = null;
let ORG = '';
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const volId = () => 'vol_01' + Array.from(randomBytes(24), (b) => CROCKFORD[b % 32]).join('');
const A = { id: volId(), name: `scope-a-${randomBytes(3).toString('hex')}` };
const B = { id: volId(), name: `scope-b-${randomBytes(3).toString('hex')}` };
let full = '';

const url = (p: string) => `http://127.0.0.1:${srv!.port}${p}`;
const call = (token: string, method: string, p: string, body?: unknown) => fetch(url(p), {
  method, headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
  body: body ? JSON.stringify(body) : undefined,
});
async function mint(scopes: string[]): Promise<Response> {
  return call(full, 'POST', '/v1/auth/api-keys', { name: 'volume-scope test', scopes });
}
async function s3For(token: string): Promise<AwsClient> {
  const c = await (await call(token, 'POST', '/v1/volumes/s3-credentials')).json() as any;
  return new AwsClient({ accessKeyId: c.access_key_id, secretAccessKey: c.secret_access_key, service: 's3', region: 'auto' });
}
const s3 = async (c: AwsClient, method: string, p: string) => fetch(await c.sign(url(`/v1/s3${p}`), { method }));

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  for (const v of [A, B]) {
    await pg`INSERT INTO volumes (id, org_id, name, size_gb, state, type, driver) VALUES (${v.id}, ${ORG}, ${v.name}, 1, 'available', 'vol', 'vold')`;
  }
  const pub = `vs${randomBytes(5).toString('hex')}`;
  full = `pt_live_${pub}_${randomBytes(16).toString('hex')}`;
  await pg`INSERT INTO api_keys (id, org_id, prefix, hash, scopes, name)
           VALUES (${'key_' + pub}, ${ORG}, ${'pt_live_' + pub}, ${createHash('sha256').update(full).digest('hex')}, ${pg.json(['*'])}, 'volume-scope full')`;
  srv = (await import('./server')).default as any;
}, 60_000);   // the whole server's import

afterAll(async () => {
  restoreStorage();
  if (!pg) return;
  try { srv?.stop?.(true); } catch {}
  try {
    await pg`DELETE FROM api_keys WHERE org_id = ${ORG}`;
    await pg`DELETE FROM volumes WHERE org_id = ${ORG}`;
    await cleanupOrg(pg, ORG);
  } finally {
    await pg.end();
  }
});

dbTest('a key names volumes by name or id and stores ids; it cannot be widened at mint', async () => {
  const r = await mint(['volumes:write', `volume:${A.name}`]);
  expect(r.status).toBe(200);
  expect(((await r.json()) as any).scopes).toEqual(['volumes:write', `volume:${A.id}`]);
  for (const bad of [['*', `volume:${A.id}`], ['sandboxes:*', 'volumes:write', `volume:${A.id}`], [`volume:${A.id}`], ['volumes:read', 'volume:no-such-volume']]) {
    const res = await mint(bad);
    expect({ bad, status: res.status }).toEqual({ bad, status: 400 });
  }
}, 30_000);

dbTest('a confined key reaches only its volumes, over REST and S3; a full key is unchanged', async () => {
  const rw = ((await (await mint(['volumes:write', `volume:${A.id}`])).json()) as any).token as string;
  const list = (await (await call(rw, 'GET', '/v1/volumes')).json()) as any;
  expect(list.volumes.map((v: any) => v.id)).toEqual([A.id]);
  const all = (await (await call(full, 'GET', '/v1/volumes')).json()) as any;
  expect(all.volumes.map((v: any) => v.id).sort()).toEqual([A.id, B.id].sort());

  for (const [method, p, body] of [
    ['DELETE', `/v1/volumes/${B.name}`], ['DELETE', `/v1/volumes/${B.id}`], ['GET', `/v1/volumes/${B.name}/files?path=/`],
    ['PUT', `/v1/volumes/${B.name}/files/content?path=/x`], ['POST', '/v1/volumes', { name: 'scope-new' }],
    ['POST', `/v1/volumes/${A.name}/fork`, { name: 'scope-fork' }], ['POST', '/v1/volumes/s3-credentials', { volume: B.name }],
  ] as const) {
    const res = await call(rw, method, p, body);
    expect({ method, p, status: res.status }).toEqual({ method, p, status: 403 });
  }
  expect((await pg!`SELECT count(*)::int AS n FROM volumes WHERE id = ${B.id} AND deleted_at IS NULL`)[0]!.n).toBe(1);

  const c = await s3For(rw);
  const buckets = await (await s3(c, 'GET', '/')).text();
  expect(buckets).toContain(`<Name>${A.name}</Name>`);
  expect(buckets).not.toContain(B.name);
  expect((await s3(c, 'PUT', `/${B.name}/x`)).status).toBe(403);
  expect((await s3(c, 'DELETE', `/${B.name}/x`)).status).toBe(403);
  expect((await s3(c, 'DELETE', `/${B.name}`)).status).toBe(403);
  const fullBuckets = await (await s3(await s3For(full), 'GET', '/')).text();
  expect(fullBuckets).toContain(`<Name>${B.name}</Name>`);
}, 30_000);

dbTest('a read-only confined key cannot write or delete its own volume', async () => {
  const ro = ((await (await mint(['volumes:read', `volume:${A.id}`])).json()) as any).token as string;
  for (const [method, p] of [['DELETE', `/v1/volumes/${A.name}`], ['PUT', `/v1/volumes/${A.name}/files/content?path=/x`]] as const) {
    expect((await call(ro, method, p)).status).toBe(403);
  }
  const c = await s3For(ro);
  expect((await s3(c, 'PUT', `/${A.name}/x`)).status).toBe(403);
  expect((await s3(c, 'DELETE', `/${A.name}/x`)).status).toBe(403);
}, 30_000);
