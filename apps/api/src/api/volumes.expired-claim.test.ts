// Restore, tag and fork onto an EXPIRED (not yet purged) commit first claim
// every object it reaches back from the sweep (vol/gc.ts claimCommitObjects:
// a HEAD on each object, 32 at a time, plus copies), and nothing bounded it.
//   - at most one claim in flight per org on a server: 429 + Retry-After;
//   - restore and tag onto an expired commit: a per-volume bucket of 10, one
//     more every 6 s (non-admin); a retained commit takes nothing;
//   - fork refuses over the volume count limit before it claims anything.
// The claim and the volume service are stubbed; the routes are real.
import { afterEach, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';

const COMMIT_EXPIRED = 'vc_01JDZ8Q3S7M5X2N4P6R8T0V1W3';
const COMMIT_LIVE = 'vc_01JDZ8Q3S7M5X2N4P6R8T0V1W4';
const commit = (id: string) => ({
  id, volumeId: 'vol_1', seq: 1, onHead: false, kind: 'commit', parentId: null, baseId: null, mergedFrom: [],
  authorKind: 'api_key', authorId: 'key_a', sandboxId: null, mountId: null, createdAt: new Date(), logicalBytes: 0, fileCount: 0,
  overwrittenCount: 0, stats: {}, overwritten: [],
  expiredAt: id === COMMIT_EXPIRED ? new Date(Date.now() - 86_400_000) : null, purgedAt: null,
});
const vol = (id: string, orgId = 'org_a') => ({ id, orgId, name: id, sizeGb: 1, maxBytes: 1 << 30, logicalBytes: 0, uniqueBytes: 0, fileCount: 0,
  createdAt: new Date(), headCommitId: COMMIT_LIVE });

type Held = () => void;
const held: Held[] = [];
let claims = 0;
let quotaFull = false;
const calls: string[] = [];

// No database: any query the routes make here is a test failure, not a connection attempt.
const noDb = (): never => { throw new Error('unexpected database access in this test'); };
const dbStub: any = new Proxy({}, { get: (_t, k) => (k === 'then' ? undefined : noDb) });
mock.module('../db/client', () => ({ db: dbStub, sql: dbStub, url: '' }));

const realGc = await import('../vol/gc');
mock.module('../vol/gc', () => ({
  ...realGc,
  claimCommitObjects: () => { claims++; calls.push('claim'); return new Promise<void>((r) => held.push(() => r())); },
}));
const realService = await import('../vol/service');
const { VolConflict } = await import('../vol/commits');
mock.module('../vol/service', () => ({
  ...realService,
  resolveVolume: async (org: string, v: string) => vol(v, org),
  resolveRef: async (_vol: unknown, ref: string) => commit(ref),
  restorableCommit: async (_vol: unknown, c: unknown) => c,
  restoreVolume: async () => commit(COMMIT_LIVE),
  putTag: async (_v: unknown, name: string, c: { id: string }) => ({ name, commitId: c.id, createdAt: new Date() }),
  serializeTag: (t: any) => ({ name: t.name, commit_id: t.commitId }),
  forkVolume: async () => { calls.push('fork'); return vol('vol_fork'); },
  assertCountQuota: async () => {
    calls.push('quota');
    if (quotaFull) throw new VolConflict(403, 'quota_exceeded', 'organization has reached its 3 volume limit', { limit: 'volumes', max: 3 });
  },
}));
const realConfig = await import('../config');
mock.module('../config', () => ({ ...realConfig, volumesAvailable: () => true, orgVolumesEnabled: () => true }));
const realGate = await import('../billingGate');
mock.module('../billingGate', () => ({ ...realGate, creditGateBlockReason: async () => null }));
const realAudit = await import('../audit');
mock.module('../audit', () => ({ ...realAudit, audit: async () => {} }));

const { volumesRoute, EXPIRED_CLAIM_PACE } = await import('./volumes');

let role = 'org';
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', { role, orgId: c.req.header('x-org') ?? 'org_a', apiKeyId: 'key_a' }); await next(); });
app.route('/', volumesRoute);
app.onError((e: any, c) => c.json({ error: String(e?.message ?? e) }, 500));

const post = (path: string, body: unknown, org = 'org_a') => app.request(path, {
  method: path.includes('/tags/') ? 'PUT' : 'POST', headers: { 'content-type': 'application/json', 'x-org': org }, body: JSON.stringify(body),
});
const restore = (v: string, to: string, org?: string) => post(`/${v}/restore`, { to }, org);
const tag = (v: string, t: string, at: string) => post(`/${v}/tags/${t}`, { commit: at });
const fork = (v: string, at: string, name = 'copy') => post(`/${v}/fork`, { at, name });
const settle = () => Bun.sleep(10);
const releaseAll = async () => { for (const h of held.splice(0)) h(); await settle(); };

afterEach(async () => { await releaseAll(); claims = 0; calls.length = 0; quotaFull = false; role = 'org'; });

test('a second claim of an expired commit while one is in flight in the org is a 429 with Retry-After', async () => {
  const first = restore('vol_a', COMMIT_EXPIRED);
  await settle();
  expect(claims).toBe(1);
  for (const r of [await restore('vol_a', COMMIT_EXPIRED), await tag('vol_b', 'v1', COMMIT_EXPIRED), await fork('vol_c', COMMIT_EXPIRED)]) {
    expect(r.status).toBe(429);
    expect(r.headers.get('retry-after')).toBe('2');
    expect(((await r.json()) as any).code).toBe('rate_limited');
  }
  expect(claims).toBe(1);
  // A retained commit needs no claim and is not held; another org is not held.
  expect((await restore('vol_a', COMMIT_LIVE)).status).toBe(200);
  const other = restore('vol_x', COMMIT_EXPIRED, 'org_b');
  await settle();
  expect(claims).toBe(2);
  await releaseAll();
  expect((await first).status).toBe(200);
  expect((await other).status).toBe(200);
  // The slot came back.
  const again = restore('vol_a', COMMIT_EXPIRED);
  await settle();
  await releaseAll();
  expect((await again).status).toBe(200);
});

test('restore and tag onto expired commits of one volume: 10 at once, then 429 until the bucket refills', async () => {
  expect(EXPIRED_CLAIM_PACE).toEqual({ ratePerS: 1 / 6, burst: 10 });
  const one = async (i: number) => {
    const p = i % 2 ? restore('vol_p', COMMIT_EXPIRED) : tag('vol_p', `t${i}`, COMMIT_EXPIRED);
    await settle(); await releaseAll();
    return p;
  };
  for (let i = 0; i < 10; i++) expect((await one(i)).status).toBe(200);
  const r = await one(10);
  expect(r.status).toBe(429);
  const wait = Number(r.headers.get('retry-after'));
  expect(wait).toBeGreaterThanOrEqual(1);
  expect(wait).toBeLessThanOrEqual(6);
  expect(claims).toBe(10);
  // Commits still in retention take nothing from the bucket; another volume has its own.
  for (let i = 0; i < 20; i++) expect((await restore('vol_p', COMMIT_LIVE)).status).toBe(200);
  const q = restore('vol_q', COMMIT_EXPIRED);
  await settle(); await releaseAll();
  expect((await q).status).toBe(200);
});

test('an admin is not held by the per-volume bucket', async () => {
  role = 'admin';
  for (let i = 0; i < 12; i++) {
    const p = restore('vol_adm', COMMIT_EXPIRED);
    await settle(); await releaseAll();
    expect((await p).status).toBe(200);
  }
});

test('fork over the volume count limit is refused before the expired commit is claimed', async () => {
  quotaFull = true;
  const r = await fork('vol_f', COMMIT_EXPIRED);
  expect(r.status).toBe(403);
  expect(((await r.json()) as any).code).toBe('quota_exceeded');
  expect(claims).toBe(0);
  expect(calls).toEqual(['quota']);
  quotaFull = false;
  calls.length = 0;
  const ok = fork('vol_f', COMMIT_EXPIRED);
  await settle(); await releaseAll();
  expect((await ok).status).toBe(201);
  expect(calls).toEqual(['quota', 'claim', 'fork']);
});
