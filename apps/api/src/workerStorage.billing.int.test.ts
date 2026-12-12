// Free-storage hardening for the worker object-storage S3 gateway
// (/v1/worker-storage). The gateway is mounted BEFORE the bearer middleware and
// a minted credential lives up to 12h, so the /v1 spend gate never sees these
// requests. Before this, a credentialed org could keep WRITING unlimited bytes
// no matter its standing, and nothing metered the bytes (0 worker% billing_events
// on dev, 2026-10-23).
//
//   1. Over the hard spend limit → a PUT (write) is refused; a DELETE (which only
//      frees storage) and reads stay open. (Tombstone/suspension were already
//      re-checked per request in grantIsLive — the suspended case below is a
//      guard, not a regression this change introduced.)
//   2. A successful PUT meters the bytes it stored through the shared pipeline.
//
// The over-limit / suspended refusals fire before the upstream S3 call, so they
// run without a provider; the metered-PUT case needs a real S3 (MinIO; CI sets
// PT_INT_S3_*), so it skips when none is configured.
//
// Run:
//   DATABASE_URL=... PT_INT_S3_ENDPOINT=... bun test src/workerStorage.billing.int.test.ts
import { test, expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { AwsClient } from 'aws4fetch';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeCreditAccount, cleanupOrg } from './test/factories';
import { K, loadConfig, setConfig } from './config';
import { setUsageLimits, __resetSpendGate } from './spendLimits';

const S3 = process.env.PT_INT_S3_ENDPOINT ?? '';
if (S3) {
  process.env.PT_S3_ENDPOINT = S3;
  process.env.PT_S3_BUCKET = process.env.PT_INT_S3_BUCKET ?? 'pt-int';
  process.env.PT_S3_ACCESS_KEY = process.env.PT_INT_S3_ACCESS_KEY ?? '';
  process.env.PT_S3_SECRET_KEY = process.env.PT_INT_S3_SECRET_KEY ?? '';
  process.env.PT_S3_REGION = process.env.PT_INT_S3_REGION ?? 'us-east-1';
}
const { handleWorkerStorage, _setKeyStatusForTests } = await import('./api/workerStorage');
const { mintWorkerStorageCredential, WORKER_STORAGE_REGION } = await import('./workerStorage');
const { s3Cfg, makeClient } = await import('./s3');
const s3Test = S3 ? dbTest : ((name: string, _fn: any) => test.skip(`SKIP: PT_INT_S3_ENDPOINT not set — ${name}`, () => {}));

const ACTOR = 'workerStorage.billing.int';
const CFG_KEYS = [K.BILLING_WRITE_MODE, K.WORKER_STORAGE_PRICE, K.CELL_RUNTIME];
let pg: ReturnType<typeof postgres> | null = null;
let snapshot: any[] = [];
const orgs: string[] = [];
const BASE = 'http://cp.test/v1/worker-storage';
const exp = () => Math.floor(Date.now() / 1000) + 600;

async function freshOrg(): Promise<string> {
  const id = await makeOrg(pg!);
  orgs.push(id);
  return id;
}
function cred(orgId: string, worker: string, apiKeyId: string | null = null) {
  return mintWorkerStorageCredential({ orgId, worker, expiresAt: exp(), apiKeyId, userId: null });
}
async function call(c: { accessKeyId: string; secretAccessKey: string }, method: string, path: string,
                    init: { body?: string | Uint8Array; query?: string } = {}) {
  const aws = new AwsClient({ ...c, region: WORKER_STORAGE_REGION, service: 's3' });
  const headers: Record<string, string> = {};
  if (init.body !== undefined) headers['content-length'] = String(typeof init.body === 'string' ? Buffer.byteLength(init.body) : init.body.byteLength);
  const req = await aws.sign(BASE + path + (init.query ?? ''), { method, body: init.body, headers });
  return handleWorkerStorage(req);
}
async function makeOverLimit(orgId: string): Promise<void> {
  const period = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1)).toISOString();
  await pg!`INSERT INTO billing_usage_period_org (org_id, period_start, accrued_micros)
            VALUES (${orgId}, ${period}::timestamptz, 1000000000)
            ON CONFLICT (org_id, period_start) DO UPDATE SET accrued_micros = EXCLUDED.accrued_micros`;
  await setUsageLimits(orgId, 1, null);   // cap 1 µ$, far below the seeded spend → over
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  snapshot = await pg`SELECT key, value, updated_by, updated_at::text AS updated_at FROM app_config WHERE key IN ${pg(CFG_KEYS)}`;
  await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
           VALUES (${K.BILLING_WRITE_MODE}, ${pg.json('dual' as any)}, ${ACTOR}, now())
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
  await setConfig(K.WORKER_STORAGE_PRICE, 40_000, ACTOR);   // 40000 µ$/GiB, so a write accrues
  await setConfig(K.CELL_RUNTIME, true, ACTOR);             // a storage credential needs Workers on
  await loadConfig();
  __resetSpendGate();
  _setKeyStatusForTests(async () => true);
});

afterAll(async () => {
  if (!pg) return;
  for (const o of orgs) {
    if (S3) { const c = makeClient(s3Cfg()!); const l = await c.list({ prefix: `orgs/${o}/` }); for (const x of (l.contents ?? []) as { key: string }[]) await c.delete(x.key).catch(() => {}); }
    await pg`DELETE FROM billing_events WHERE org_id = ${o}`;
    await pg`DELETE FROM billing_settlement_outbox WHERE org_id = ${o}`;
    await pg`DELETE FROM credit_ledger WHERE org_id = ${o}`;
    await pg`DELETE FROM billing_usage_period_org WHERE org_id = ${o}`;
    await pg`DELETE FROM org_suspensions WHERE org_id = ${o}`;
    await cleanupOrg(pg, o);
  }
  await pg`DELETE FROM app_config WHERE key IN ${pg(CFG_KEYS)}`;
  for (const row of snapshot) {
    await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
             VALUES (${row.key}, ${pg.json(row.value as any)}, ${row.updated_by}, ${row.updated_at}::timestamptz)`;
  }
  await loadConfig();
  await pg.end();
}, 60_000);

dbTest('an over-limit org cannot WRITE through the gateway, but a read still passes the gate', async () => {
  const orgId = await freshOrg();
  await makeOverLimit(orgId);
  const c = cred(orgId, 'shop');
  const put = await call(c, 'PUT', '/shop/deploy-blobs/x', { body: 'bytes' });
  expect(put.status).toBe(403);                           // write refused by the limit gate
  // A GET is not a write → NOT blocked by the limit gate. It falls through to
  // the provider (a 404 for the missing key, or 503 if S3 is unconfigured) —
  // never the gate's 403.
  const get = await call(c, 'GET', '/shop/deploy-blobs/x');
  expect(get.status).not.toBe(403);
});

dbTest('a suspended org cannot write through the gateway (guard: grantIsLive)', async () => {
  const orgId = await freshOrg();
  await pg!`INSERT INTO org_suspensions (org_id, reason, expires_at)
            VALUES (${orgId}, 'abuse', now() + interval '1 hour')`;
  const c = cred(orgId, 'shop');
  const put = await call(c, 'PUT', '/shop/deploy-blobs/x', { body: 'bytes' });
  expect(put.status).toBe(403);
});

s3Test('a normal PUT works AND meters the bytes it stored', async () => {
  const orgId = await freshOrg();
  await makeCreditAccount(pg!, orgId, 100_000_000);
  const c = cred(orgId, 'shop');
  const body = new Uint8Array(2048).fill(9);
  const put = await call(c, 'PUT', '/shop/deploy-blobs/obj.bin', { body });
  expect(put.status).toBe(200);                            // legit worker storage still works
  // The meter runs off the response path; wait for the usage row.
  let ev: any = null;
  for (let i = 0; i < 100 && !ev; i++) {
    const [row] = await pg!`SELECT quantity, size_class FROM billing_events
      WHERE org_id = ${orgId} AND event_type = 'worker.storage' ORDER BY ts DESC LIMIT 1`;
    ev = row ?? null;
    if (!ev) await Bun.sleep(50);
  }
  expect(ev, 'the stored bytes must be metered').toBeTruthy();
  expect(ev.size_class).toBe('worker_storage_bytes');
  expect(Number(ev.quantity)).toBe(2048);
});

s3Test('an over-limit org can still READ (GET) what it stored — only writes are refused', async () => {
  const orgId = await freshOrg();
  const c = cred(orgId, 'shop');
  // Store while under limit, then push over and prove reads stay open.
  expect((await call(c, 'PUT', '/shop/deploy-blobs/readable', { body: 'hello' })).status).toBe(200);
  await makeOverLimit(orgId);
  expect((await call(c, 'PUT', '/shop/deploy-blobs/blocked', { body: 'nope' })).status).toBe(403);
  const g = await call(c, 'GET', '/shop/deploy-blobs/readable');
  expect(g.status).toBe(200);
  expect(await g.text()).toBe('hello');
});
