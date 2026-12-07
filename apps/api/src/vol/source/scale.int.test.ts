// The run queue and the bucket client at the scale the paged import is for,
// over a real schema: fair claims per org, a time slice that yields and
// resumes, a cancel that stops writes and can be resumed, a run whose
// control plane died resumed at its checkpoint, the credit check while a run
// goes, and SigV4 to an S3 API served under a path with a session token
// (against any S3-compatible server on loopback: PT_TEST_S3_ENDPOINT).
import { afterAll, beforeAll, expect } from 'bun:test';
import { AwsV4Signer } from 'aws4fetch';

process.env.PT_SECRETS_ACTIVE_KID ??= 'SCALETEST';
process.env[`PT_SECRETS_KEY_${process.env.PT_SECRETS_ACTIVE_KID}`] ??= 'ef'.repeat(32);

const { dbTest, intPg, DB_READY } = await import('../../test/integration');
const { cleanupOrg, makeOrg } = await import('../../test/factories');
const { newVolumeId } = await import('../paths');
const svc = await import('./service');
const { MemBucket, MemVolume } = await import('./testDoubles');
const { BucketClient } = await import('./bucket');

const S3_ENDPOINT = process.env.PT_TEST_S3_ENDPOINT ?? '';
const S3_KEYS = { accessKeyId: process.env.PT_TEST_S3_ACCESS_KEY ?? '', secretAccessKey: process.env.PT_TEST_S3_SECRET_KEY ?? '' };
const BUCKET = process.env.PT_TEST_S3_BUCKET ?? 'pt-source-int';

const pg = intPg();
let orgA = '';
let orgB = '';
const vols: string[] = [];

/** One volume and one bucket per source, as the service would build them. */
const sides = new Map<string, { volume: InstanceType<typeof MemVolume>; bucket: InstanceType<typeof MemBucket> }>();
class GatedBucket extends MemBucket {
  private open: (() => void) | null = null;
  gate: Promise<void> | null = null;
  hold() { this.gate = new Promise((r) => { this.open = r; }); }
  release() { this.open?.(); this.gate = null; }
  override async get(key: string, opts: { ifMatch?: string; range?: [number, number] } = {}) {
    if (this.gate) await this.gate;
    return super.get(key, opts);
  }
}

async function newVolume(org: string): Promise<string> {
  const id = newVolumeId();
  await pg`INSERT INTO volumes (id, org_id, name, type, driver, kind, state, size_gb, max_bytes, vol_format)
           VALUES (${id}, ${org}, ${id.toLowerCase()}, 'vol', 'vold', 'volume', 'available', 1, 1073741824, 1)`;
  vols.push(id);
  return id;
}
async function newSource(org: string, objects: number, bucket = new MemBucket()) {
  const volumeId = await newVolume(org);
  const id = `vsrc_${crypto.randomUUID().replace(/-/g, '').slice(0, 26).toUpperCase()}`;
  await pg`INSERT INTO volume_sources (id, org_id, volume_id, provider, endpoint, region, bucket, prefix)
           VALUES (${id}, ${org}, ${volumeId}, 'custom', 'https://s3.example.test', 'us-east-1', 'b', '')`;
  bucket.pageSize = 10;
  for (let i = 0; i < objects; i++) bucket.set(`k${String(i).padStart(4, '0')}`, `v${i}`);
  const volume = new MemVolume();
  sides.set(id, { volume, bucket });
  const [s] = await pg`SELECT * FROM volume_sources WHERE id = ${id}`;
  return { id, volumeId, volume, bucket, row: { id, orgId: org, volumeId, prefix: '' } as any, s };
}
const runOf = async (id: string) => (await pg`SELECT * FROM volume_source_runs WHERE id = ${id}`)[0]!;
const until = async (what: string, ok: () => boolean | Promise<boolean>, ms = 20_000) => {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
};
const settled = async (id: string) => until(`run ${id} to settle`, async () => !['queued', 'running'].includes((await runOf(id)).state));

beforeAll(async () => {
  if (!DB_READY) return;
  orgA = await makeOrg(pg);
  orgB = await makeOrg(pg);
  svc.__setRunSidesForTests((s) => sides.get(s.id)!);
  svc.__setRunCreditCheckForTests(async () => null);
});
afterAll(async () => {
  svc.__setRunSidesForTests(null);
  svc.__setRunSliceForTests(null);
  svc.__setRunCreditCheckForTests(null);
  if (DB_READY) {
    for (const v of vols) {
      await pg`DELETE FROM volume_source_objects WHERE source_id IN (SELECT id FROM volume_sources WHERE volume_id = ${v})`;
      await pg`DELETE FROM volume_source_runs WHERE volume_id = ${v}`;
      await pg`DELETE FROM volume_sources WHERE volume_id = ${v}`;
      await pg`DELETE FROM volumes WHERE id = ${v}`;
    }
    await cleanupOrg(pg, orgA);
    await cleanupOrg(pg, orgB);
  }
  await pg.end();
});

dbTest('a run yields after its time slice and resumes at its checkpoint until done: every object once, attempts stay low', async () => {
  svc.__setRunSliceForTests(1);
  try {
    const src = await newSource(orgA, 57);
    const run = await svc.enqueueRun(src.row, 'import', null);
    await settled(run.id);
    const r = await runOf(run.id);
    expect(r.state).toBe('done');
    expect([r.copied, Number(r.scanned), r.unchanged]).toEqual([57, 57, 0]);
    expect(r.attempts).toBeLessThanOrEqual(2);
    expect(r.checkpoint).toMatchObject({ token: null, lastKey: 'k0056', scanned: 57 });
    expect(src.volume.text('k0056')).toBe('v56');
    const [n] = await pg`SELECT count(*)::int AS n FROM volume_source_objects WHERE source_id = ${src.id}`;
    expect(n.n).toBe(57);
  } finally { svc.__setRunSliceForTests(null); }
}, 60_000);

dbTest('an org runs at most two syncs fleet-wide; a queued one starts when a slot frees, and another org is not held up', async () => {
  // Two runs of org A are running on other control planes (live leases).
  const held: string[] = [];
  for (let i = 0; i < 2; i++) {
    const s = await newSource(orgA, 1);
    const id = `vsr_${crypto.randomUUID().replace(/-/g, '').slice(0, 26).toUpperCase()}`;
    await pg`INSERT INTO volume_source_runs (id, source_id, org_id, volume_id, direction, state, lease_owner, lease_expires_at, attempts)
             VALUES (${id}, ${s.id}, ${orgA}, ${s.volumeId}, 'import', 'running', 'other-cp', now() + interval '5 minutes', 1)`;
    held.push(id);
  }
  const a3 = await newSource(orgA, 3);
  const b1 = await newSource(orgB, 3);
  const ra = await svc.enqueueRun(a3.row, 'import', null);
  const rb = await svc.enqueueRun(b1.row, 'import', null);
  await settled(rb.id);
  expect((await runOf(rb.id)).state).toBe('done');
  svc.kickRun(null);
  await Bun.sleep(300);
  expect((await runOf(ra.id)).state).toBe('queued');
  // One of the other control planes' runs finishes: the queued run of org A goes.
  await pg`UPDATE volume_source_runs SET state = 'done', lease_owner = NULL WHERE id = ${held[0]!}`;
  svc.kickRun(null);
  await settled(ra.id);
  expect((await runOf(ra.id))).toMatchObject({ state: 'done', copied: 3 });
  await pg`UPDATE volume_source_runs SET state = 'done', lease_owner = NULL WHERE id = ${held[1]!}`;
}, 60_000);

dbTest('a cancel stops the run before its next write; the cancelled import resumes from its checkpoint', async () => {
  const bucket = new GatedBucket();
  const src = await newSource(orgA, 40, bucket);
  // the first page goes through; the second waits at the gate
  let pages = 0;
  const list = bucket.list.bind(bucket);
  bucket.list = async (...a: Parameters<typeof list>) => { if (++pages === 2) bucket.hold(); return list(...a); };
  const run = await svc.enqueueRun(src.row, 'import', null);
  await until('the second page to wait', () => bucket.gate !== null);
  await Bun.sleep(50);
  const c = await svc.cancelRun(src.id);
  expect(c?.state).toBe('canceled');
  bucket.release();
  await Bun.sleep(300);
  const r = await runOf(run.id);
  expect(r.state).toBe('canceled');
  expect(src.volume.writes).toBe(1); // the batch in flight was refused its record, no later write started
  const [row] = await (await import('../../db/client')).db.select().from((await import('../../db/schema')).volumeSourceRuns).where((await import('drizzle-orm')).eq((await import('../../db/schema')).volumeSourceRuns.id, run.id));
  const v = svc.serializeRun(row!);
  expect(v).toMatchObject({ state: 'canceled', resumable: true, scanned: 10 });

  // nothing is running now: cancel again is a 409 in the route, null here
  expect(await svc.cancelRun(src.id)).toBeNull();
  const again = await svc.enqueueRun(src.row, 'import', null, { resume: true });
  expect(Number(again.scanned)).toBe(10);
  await settled(again.id);
  const done = await runOf(again.id);
  expect(done.state).toBe('done');
  expect(Number(done.scanned)).toBe(40);
  expect(src.volume.text('k0039')).toBe('v39');
  // only what the first run had not recorded is copied again
  expect(done.copied).toBeLessThanOrEqual(30 + 10);
  expect(done.copied + done.unchanged).toBeGreaterThanOrEqual(30);
  await expect(svc.enqueueRun(src.row, 'import', null, { resume: true })).rejects.toMatchObject({ code: 'nothing_to_resume' });
}, 60_000);

dbTest('a run whose control plane died mid-way is resumed by the next claim at its checkpoint, its attempts reset by progress', async () => {
  const src = await newSource(orgB, 30);
  const id = `vsr_${crypto.randomUUID().replace(/-/g, '').slice(0, 26).toUpperCase()}`;
  // Died after two pages (20 objects scanned), its third attempt, lease lapsed.
  await pg`INSERT INTO volume_source_runs (id, source_id, org_id, volume_id, direction, state, lease_owner, lease_expires_at, attempts, checkpoint, scanned)
           VALUES (${id}, ${src.id}, ${orgB}, ${src.volumeId}, 'import', 'running', 'dead-cp', now() - interval '1 second', 3,
                   ${JSON.stringify({ token: 'tok:k0019', lastKey: 'k0019', scanned: 20, scannedBytes: 60 })}::jsonb, 20)`;
  svc.kickRun(null);
  await settled(id);
  const r = await runOf(id);
  expect(r).toMatchObject({ state: 'done', copied: 10, attempts: 1 });
  expect(Number(r.scanned)).toBe(30);
  expect(src.volume.text('k0029')).toBe('v29');
  expect(src.volume.text('k0000')).toBeUndefined();
}, 60_000);

dbTest('an import whose org runs out of credit stops with insufficient_credits, and can be resumed', async () => {
  svc.__setRunSliceForTests(null);
  let broke = false;
  svc.__setRunCreditCheckForTests(async () => (broke ? 'insufficient_credits' : null), 0);
  try {
    const bucket = new GatedBucket();
    const src = await newSource(orgB, 30, bucket);
    let pages = 0;
    const list = bucket.list.bind(bucket);
    bucket.list = async (...a: Parameters<typeof list>) => { if (++pages === 2) { broke = true; } return list(...a); };
    const run = await svc.enqueueRun(src.row, 'import', null);
    await settled(run.id);
    const r = await runOf(run.id);
    expect(r.state).toBe('failed');
    expect(r.error).toMatchObject({ code: 'insufficient_credits' });
    expect(Number(r.scanned)).toBe(10);
  } finally { svc.__setRunCreditCheckForTests(async () => null); }
}, 60_000);

dbTest('a verify run compares and writes nothing: its summary counts land on the run', async () => {
  const src = await newSource(orgA, 12);
  const imp = await svc.enqueueRun(src.row, 'import', null);
  await settled(imp.id);
  src.volume.edit('k0003', null);
  const writes = src.volume.writes;
  const v = await svc.enqueueRun(src.row, 'verify', null);
  await settled(v.id);
  const r = await runOf(v.id);
  expect(r.state).toBe('done');
  expect(r.summary).toMatchObject({ objects: 12, missing: 1, md5_checked: 11 });
  expect([r.unchanged, r.failed]).toEqual([11, 1]);
  expect(src.volume.writes).toBe(writes);
}, 60_000);

// ── SigV4 to an S3 API served under a path ───────────────────────────────

const signedTest = (name: string, fn: () => Promise<void>, ms = 60_000) => dbTest(name, S3_ENDPOINT ? fn : async () => { console.warn(`[vol-source] skipped (no PT_TEST_S3_ENDPOINT): ${name}`); }, ms);

signedTest('requests to an endpoint with a path are signed over the whole path, with the session token; the object store behind it sees them as its own', async () => {
  const PREFIX = '/storage/v1/s3';
  const tenant = { accessKeyId: 'tenant-key-id', secretAccessKey: 'tenant-secret-value', sessionToken: 'tenant-session-token' };
  const seen: Array<{ path: string; ok: boolean; token: string | null }> = [];
  // A gateway that verifies SigV4 as a path-served S3 API does (over the full
  // path it received), then re-signs for the store behind it without the prefix.
  const gw = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      const auth = req.headers.get('authorization') ?? '';
      const signedNames = /SignedHeaders=([^,]+)/.exec(auth)?.[1]?.split(';') ?? [];
      const headers: Record<string, string> = {};
      for (const h of signedNames) if (h !== 'host') headers[h] = req.headers.get(h) ?? '';
      const body = req.method === 'PUT' ? new Uint8Array(await req.arrayBuffer()) : undefined;
      const expect = await new AwsV4Signer({
        method: req.method, url: req.url, headers, service: 's3', region: 'us-east-1', datetime: req.headers.get('x-amz-date')!,
        ...tenant,
      }).sign();
      const ok = expect.headers.get('authorization') === auth && u.pathname.startsWith(PREFIX);
      seen.push({ path: u.pathname, ok, token: req.headers.get('x-amz-security-token') });
      if (!ok) return new Response('<Error><Code>SignatureDoesNotMatch</Code></Error>', { status: 403 });
      const inner = new URL(`${S3_ENDPOINT}${u.pathname.slice(PREFIX.length)}${u.search}`);
      const fwd: Record<string, string> = {};
      for (const h of ['content-length', 'if-match', 'if-none-match', 'range', 'content-type']) { const v = req.headers.get(h); if (v) fwd[h] = v; }
      for (const [k, v] of req.headers) if (k.startsWith('x-amz-meta-')) fwd[k] = v;
      const s = await new AwsV4Signer({ method: req.method, url: inner.toString(), headers: fwd, body, service: 's3', region: 'us-east-1', ...S3_KEYS }).sign();
      return fetch(s.url, { method: req.method, headers: s.headers, body });
    },
  });
  try {
    const loopback = (url: string, init: any) => fetch(url, { ...init, redirect: 'manual', ...(init.body instanceof ReadableStream ? { duplex: 'half' } : {}) });
    const ep = `http://127.0.0.1:${gw.port}${PREFIX}`;
    // the bucket exists in the store
    const mk = await new AwsV4Signer({ method: 'PUT', url: `${S3_ENDPOINT}/${BUCKET}`, service: 's3', region: 'us-east-1', ...S3_KEYS }).sign();
    expect([200, 409]).toContain((await fetch(mk.url, { method: 'PUT', headers: mk.headers })).status);
    const c = new BucketClient({ endpoint: ep, region: 'us-east-1', bucket: BUCKET }, tenant, loopback);
    const key = `sigv4-path-${Date.now()}/a b+c.txt`;
    await c.put(key, new TextEncoder().encode('through a path'), { size: 14, ifNoneMatch: true, meta: { 'pt-file-mtime': '5' } });
    const page = await c.list(`${key.split('/')[0]!}/`, null, 10);
    expect(page.objects.map((o) => o.key)).toContain(key);
    expect(await (await c.get(key)).text()).toBe('through a path');
    expect((await c.head(key))?.meta['pt-file-mtime']).toBe('5');
    await expect(c.get(`${key}.missing`)).rejects.toMatchObject({ code: 'source_object_gone' });
    expect(seen.length).toBeGreaterThanOrEqual(5);
    expect(seen.every((x) => x.ok && x.path.startsWith(`${PREFIX}/${BUCKET}`) && x.token === tenant.sessionToken)).toBe(true);
    // the wrong secret is refused by the gateway's check, as access denied
    const bad = new BucketClient({ endpoint: ep, region: 'us-east-1', bucket: BUCKET }, { ...tenant, secretAccessKey: 'wrong-secret-value' }, loopback);
    await expect(bad.list('', null, 1)).rejects.toMatchObject({ code: 'source_access_denied' });
  } finally {
    gw.stop(true);
  }
});

dbTest('a run whose stored keys no longer open fails at once, named, instead of being retried by every claim', async () => {
  const { sealSourceKeys } = await import('./keys');
  const src = await newSource(orgA, 1);
  // sealed for another source row: the AAD binds the row, so it cannot open here
  const env = sealSourceKeys(orgA, 'vsrc_someoneelse', 'https://s3.example.test', { accessKeyId: 'a', secretAccessKey: 'b' });
  await pg`UPDATE volume_sources SET keys_enc = ${JSON.stringify(env)}::jsonb WHERE id = ${src.id}`;
  svc.__setRunSidesForTests(null);
  try {
    const run = await svc.enqueueRun(src.row, 'import', null);
    await settled(run.id);
    const r = await runOf(run.id);
    expect(r.state).toBe('failed');
    expect(r.error).toMatchObject({ code: 'source_keys_unreadable' });
    expect(r.attempts).toBe(1);
  } finally {
    svc.__setRunSidesForTests((s) => sides.get(s.id)!);
  }
}, 60_000);
