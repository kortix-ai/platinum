// The public volume API (vol/publicApi.ts): 39 operations, and 22 earlier ones
// that still answer with a Deprecation header. Through the WHOLE server, so
// the scope gate, the volume confinement and the route table are the real ones.
//
// Each replacement must answer what the earlier route answers, and must need
// exactly the grant the earlier route needs: a field that lands on another
// route must not widen what a key can do.
import { beforeAll, afterAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { createHash, randomBytes } from 'node:crypto';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, cleanupOrg } from './test/factories';
import { useFakeObjectStorage } from './test/objectStorage';
import { PUBLIC_VOLUME_OPERATIONS, DEPRECATED_VOLUME_OPERATIONS, operationKey, deprecatedVolumeCallMetrics } from './vol/publicApi';

process.env.PORT = '0';
const restoreStorage = useFakeObjectStorage();
let pg: ReturnType<typeof postgres> | null = null;
let srv: { port: number; stop?: (force?: boolean) => void } | null = null;
let ORG = '';
const tag = randomBytes(3).toString('hex');
const A = `pub-a-${tag}`;
const B = `pub-b-${tag}`;
let full = '';
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const volId = () => 'vol_01' + Array.from(randomBytes(24), (b) => CROCKFORD[b % 32]).join('');

const url = (p: string) => `http://127.0.0.1:${srv!.port}${p}`;
const call = (token: string, method: string, p: string, body?: unknown) => fetch(url(p), {
  method, headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
  body: body !== undefined ? JSON.stringify(body) : undefined,
});
const json = async (r: Response) => ({ status: r.status, body: await r.json().catch(() => null) as any, r });
async function key(scopes: string[]): Promise<string> {
  const r = await call(full, 'POST', '/v1/auth/api-keys', { name: 'public-api test', scopes });
  expect(r.ok).toBe(true);
  return ((await r.json()) as any).token;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  const pub = `pa${randomBytes(5).toString('hex')}`;
  full = `pt_live_${pub}_${randomBytes(16).toString('hex')}`;
  await pg`INSERT INTO api_keys (id, org_id, prefix, hash, scopes, name)
           VALUES (${'key_' + pub}, ${ORG}, ${'pt_live_' + pub}, ${createHash('sha256').update(full).digest('hex')}, ${pg.json(['*'])}, 'public-api full')`;
  srv = (await import('./server')).default as any;
  // Rows as a create leaves them: a create needs a volume-capable host, which this test has none of.
  for (const name of [A, B]) {
    await pg`INSERT INTO volumes (id, org_id, name, size_gb, state, type, driver) VALUES (${volId()}, ${ORG}, ${name}, 1, 'available', 'vol', 'vold')`;
  }
}, 60_000);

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

dbTest('every live volume route is one of the 39 public operations or one of the 22 deprecated ones', async () => {
  const { volumesRoute, sandboxVolumesRoute } = await import('./api/volumes');
  const live = new Set<string>();
  for (const [prefix, r] of [['/v1/volumes', volumesRoute], ['/v1/sandboxes', sandboxVolumesRoute]] as const) {
    for (const route of (r as any).routes as Array<{ method: string; path: string }>) {
      if (route.method === 'ALL') continue;
      live.add(operationKey(route.method, (prefix + route.path).replace(/\/$/, '')));
    }
  }
  live.delete('POST /v1/sandboxes/{id}/layout'); // PTXP-only, outside the volume reference (apps/web/lib/openapi.ts)
  const pub = new Set<string>(PUBLIC_VOLUME_OPERATIONS);
  const dep = new Set(Object.keys(DEPRECATED_VOLUME_OPERATIONS));
  expect(pub.size).toBe(39);
  expect(dep.size).toBe(22);
  expect([...pub].filter((op) => dep.has(op))).toEqual([]);
  expect([...live].filter((op) => !pub.has(op) && !dep.has(op)).sort()).toEqual([]);
  expect([...pub, ...dep].filter((op) => !live.has(op)).sort()).toEqual([]);
});

dbTest('POST with if_exists "open" answers what PUT /v1/volumes/{name} answers', async () => {
  const put = await json(await call(full, 'PUT', `/v1/volumes/${A}`, {}));
  const open = await json(await call(full, 'POST', '/v1/volumes', { name: A, if_exists: 'open' }));
  expect(put.status).toBe(200);
  expect(open.status).toBe(200);
  expect(open.body.id).toBe(put.body.id);
  // the earlier route says what replaces it; the new one carries no such header
  expect(put.r.headers.get('deprecation')).toBe('true');
  expect(put.r.headers.get('x-pt-replaced-by')).toContain('if_exists');
  expect(open.r.headers.get('deprecation')).toBeNull();
  // a new name takes the create path: 201, or the create's own 503 where no host can hold it
  const made = await json(await call(full, 'POST', '/v1/volumes', { name: `pub-new-${tag}`, type: 'block', if_exists: 'open' }));
  const viaPut = await json(await call(full, 'PUT', `/v1/volumes/pub-new2-${tag}`, { type: 'block' }));
  expect(made.status).toBe(viaPut.status);
  expect([201, 503]).toContain(made.status);
  // without it, a taken name is never opened: a 409 (or the create's own 503 first, with no host)
  const taken = await json(await call(full, 'POST', '/v1/volumes', { name: A, type: 'block' }));
  expect([409, 503]).toContain(taken.status);
  expect((await call(full, 'POST', '/v1/volumes', { name: A, if_exists: 'maybe' })).status).toBe(400);
  expect((await call(full, 'POST', '/v1/volumes', { temporary: true, if_exists: 'open' })).status).toBe(400);
});

dbTest('include= answers what each earlier read answers', async () => {
  const limits = await json(await call(full, 'GET', '/v1/volumes/limits'));
  const list = await json(await call(full, 'GET', '/v1/volumes?include=limits'));
  expect(list.status).toBe(200);
  expect(list.body.limits).toEqual(limits.body);
  expect((await json(await call(full, 'GET', '/v1/volumes'))).body.limits).toBeUndefined();

  const got = await json(await call(full, 'GET', `/v1/volumes/${A}?include=usage,conversion,s3_config`));
  expect(got.status).toBe(200);
  expect(got.body.usage.scan).toEqual((await json(await call(full, 'GET', `/v1/volumes/${A}/usage`))).body);
  expect(got.body.conversion).toEqual((await json(await call(full, 'GET', `/v1/volumes/${A}/convert`))).body);
  expect(got.body.s3_config).toEqual((await json(await call(full, 'GET', `/v1/volumes/${A}/s3-config`))).body);
  const plain = (await json(await call(full, 'GET', `/v1/volumes/${A}`))).body;
  expect(plain.conversion).toBeUndefined();
  expect(plain.s3_config).toBeUndefined();
  expect(plain.usage.scan).toBeUndefined();

  const badInclude = await json(await call(full, 'GET', `/v1/volumes/${A}?include=usage,everything`));
  expect(badInclude.status).toBe(400);
  expect(JSON.stringify(badInclude.body)).toContain('everything');
  expect((await call(full, 'GET', '/v1/volumes?include=usage')).status).toBe(400);
});

dbTest('PATCH with s3_config sets what PATCH /s3-config sets, and needs the same grant', async () => {
  const cors = [{ allowed_origins: ['https://example.com'], allowed_methods: ['GET'] }];
  const p = await json(await call(full, 'PATCH', `/v1/volumes/${A}`, { s3_config: { cors } }));
  expect(p.status).toBe(200);
  expect(p.body.s3_config.cors).toEqual((await json(await call(full, 'GET', `/v1/volumes/${A}/s3-config`))).body.cors);
  // null removes a section, as on the earlier route
  expect((await json(await call(full, 'PATCH', `/v1/volumes/${A}`, { s3_config: { cors: null } }))).body.s3_config.cors).toBeUndefined();
  expect((await call(full, 'PATCH', `/v1/volumes/${A}`, { s3_config: {} })).status).toBe(400);
  expect((await call(full, 'PATCH', `/v1/volumes/${A}`, { s3_config: 'cors' })).status).toBe(400);
  // a rename and the settings in one call
  const both = await json(await call(full, 'PATCH', `/v1/volumes/${A}`, { name: `${A}-r`, s3_config: { cors } }));
  expect(both.status).toBe(200);
  expect(both.body.name).toBe(`${A}-r`);
  expect(both.body.s3_config.cors).toBeDefined();
  expect((await call(full, 'PATCH', `/v1/volumes/${A}-r`, { name: A })).status).toBe(200);

  // a read key may do neither
  const read = await key(['volumes:read']);
  expect((await call(read, 'PATCH', `/v1/volumes/${A}/s3-config`, { cors: null })).status).toBe(403);
  expect((await call(read, 'PATCH', `/v1/volumes/${A}`, { s3_config: { cors: null } })).status).toBe(403);
  // a key confined to B may change B's settings, never A's, on either route
  const onlyB = await key(['volumes:write', `volume:${B}`]);
  expect((await call(onlyB, 'PATCH', `/v1/volumes/${A}/s3-config`, { cors: null })).status).toBe(403);
  expect((await call(onlyB, 'PATCH', `/v1/volumes/${A}`, { s3_config: { cors: null } })).status).toBe(403);
  expect((await call(onlyB, 'PATCH', `/v1/volumes/${B}`, { s3_config: { cors } })).status).toBe(200);
  // a confined key could open its own volume by name; it can never create one, so POST is refused
  expect((await call(onlyB, 'PUT', `/v1/volumes/${B}`, {})).status).toBe(200);
  expect((await call(onlyB, 'POST', '/v1/volumes', { name: B, if_exists: 'open' })).status).toBe(403);
});

dbTest('the bucket: dry_run and include=runs answer what /source/test and /source/runs answer', async () => {
  const test = await json(await call(full, 'POST', `/v1/volumes/${A}/source/test`, {}));
  const dry = await json(await call(full, 'POST', `/v1/volumes/${A}/source`, { dry_run: true }));
  expect(test.status).toBe(404);
  expect(dry.status).toBe(test.status);
  expect(dry.body.code).toBe(test.body.code);
  const runs = await json(await call(full, 'GET', `/v1/volumes/${A}/source/runs`));
  const withRuns = await json(await call(full, 'GET', `/v1/volumes/${A}/source?include=runs`));
  expect(withRuns.status).toBe(runs.status);
  expect(withRuns.body.code).toBe(runs.body.code);
  // a connect still needs a body, and dry_run must be a boolean
  expect((await call(full, 'POST', `/v1/volumes/${A}/source`, {})).status).toBe(400);
  expect((await call(full, 'POST', `/v1/volumes/${A}/source`, { dry_run: 'yes' })).status).toBe(400);
  // a read key may test on neither route
  const read = await key(['volumes:read']);
  expect((await call(read, 'POST', `/v1/volumes/${A}/source/test`, {})).status).toBe(403);
  expect((await call(read, 'POST', `/v1/volumes/${A}/source`, { dry_run: true })).status).toBe(403);
});

// files/stat?include=usage against files/usage: vol/limitsRoutes.int.test.ts, which has a volume with real history.

dbTest('a deprecated call is counted; a public one is not', async () => {
  const before = deprecatedVolumeCallMetrics();
  const count = (text: string, op: string) => Number(new RegExp(`operation="${op.replace(/[{}/]/g, '\\$&')}"\\} (\\d+)`).exec(text)?.[1] ?? 0);
  await call(full, 'GET', `/v1/volumes/${A}/usage`);
  await call(full, 'GET', `/v1/volumes/${A}?include=usage`);
  const after = deprecatedVolumeCallMetrics();
  expect(count(after, 'GET /v1/volumes/:v/usage') - count(before, 'GET /v1/volumes/:v/usage')).toBe(1);
  expect(after).not.toContain('GET /v1/volumes/:v"');
  // Every sample reads as one line of exposition: no brace inside the label set.
  for (const line of after.split('\n').filter((l) => !l.startsWith('#'))) {
    expect(line).toMatch(/^[a-zA-Z_:][a-zA-Z0-9_:]*(\{[^}]*\})?\s+-?[0-9.eE+-]+$/);
  }
});

dbTest('calls made before these fields answer as they did', async () => {
  // A create without if_exists: the same checks in the same order, no deprecation mark.
  const bad = await fetch(url('/v1/volumes'), { method: 'POST', headers: { authorization: `Bearer ${full}`, 'content-type': 'application/json' }, body: '{not json' });
  expect(bad.status).toBe(400);
  expect(JSON.stringify(await bad.json())).toContain('the request body is not valid JSON');
  expect(bad.headers.get('deprecation')).toBeNull();
  const taken = await json(await call(full, 'POST', '/v1/volumes', { name: A }));
  expect([409, 503]).toContain(taken.status);
  expect(taken.r.headers.get('deprecation')).toBeNull();
  // Connecting a bucket: an empty body is the same 400 as before.
  const empty = await fetch(url(`/v1/volumes/${A}/source`), { method: 'POST', headers: { authorization: `Bearer ${full}` } });
  expect(empty.status).toBe(400);
  expect(JSON.stringify(await empty.json())).toContain('a JSON object body is required');
  // PATCH of an earlier field alone still needs no s3_config and returns no s3_config.
  const renamed = await json(await call(full, 'PATCH', `/v1/volumes/${B}`, { sync_mode: 'block' }));
  expect(renamed.status).toBe(200);
  expect(renamed.body.s3_config).toBeUndefined();
  // Every deprecated route still answers from its handler, not a 404 for a missing route.
  const limits = await call(full, 'GET', '/v1/volumes/limits');
  expect(limits.status).toBe(200);
  expect(limits.headers.get('deprecation')).toBe('true');
});
