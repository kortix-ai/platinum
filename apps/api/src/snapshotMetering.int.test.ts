// User snapshot storage, against real rows: a user snapshot bills its unique
// bytes from creation, once however often the sweep runs; a fork's snapshot
// is free; and DELETE settles the tail in the transaction that removes the row.
// One settlement bills at most an hour, and a snapshot from an agent that does
// not report allocated bytes is never billed.
//
// Run:
//   DATABASE_URL=... bun test src/snapshotMetering.int.test.ts
import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, makeCreditAccount, cleanupOrg } from './test/factories';
import { K, loadConfig, setConfig } from './config';
import { sampleSnapshotBilling, snapshotMeterFields } from './snapshotMetering';
import { sandboxesRoute } from './api/sandboxes';

const ACTOR = 'snapshotMetering.int';
const GIB = 1024 ** 3;
const CFG_KEYS = [K.BILLING_WRITE_MODE, K.BILLING_ENFORCED, K.ENFORCE_ORG_ALLOWLIST, K.SNAPSHOT_PRICE];
let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', TPL = '', SBX = '';
let snapshot: any[] = [];

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'org', orgId: ORG, apiKeyId: null, userId: 'usr_snap_int', scopes: undefined });
  await next();
});
app.route('/v1/sandboxes', sandboxesRoute);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  snapshot = await pg`SELECT key, value, updated_by, updated_at::text AS updated_at FROM app_config WHERE key IN ${pg(CFG_KEYS)}`;
  await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
           VALUES (${K.BILLING_WRITE_MODE}, ${pg.json('dual' as any)}, ${ACTOR}, now())
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
  await setConfig(K.ENFORCE_ORG_ALLOWLIST, [], ACTOR);
  await setConfig(K.BILLING_ENFORCED, true, ACTOR);
  // 3600 µ$ per GiB-hour = 1 µ$ per GiB-second.
  await setConfig(K.SNAPSHOT_PRICE, 3600, ACTOR);
  await loadConfig();
  ORG = await makeOrg(pg);
  await makeCreditAccount(pg, ORG, 100_000_000);
  TPL = await makeTemplate(pg);
  SBX = await makeSandbox(pg, { orgId: ORG, templateId: TPL }, { createdBy: 'usr_snap_int' });
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM snapshots WHERE sandbox_id = ${SBX}`;
  await pg`DELETE FROM billing_usage_period_user WHERE org_id = ${ORG}`;
  await pg`DELETE FROM billing_usage_period_org WHERE org_id = ${ORG}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${SBX}`;
  await pg`DELETE FROM sandboxes WHERE id = ${SBX}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await cleanupOrg(pg, ORG);
  await pg`DELETE FROM app_config WHERE key IN ${pg(CFG_KEYS)}`;
  for (const row of snapshot) {
    await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
             VALUES (${row.key}, ${pg.json(row.value as any)}, ${row.updated_by}, ${row.updated_at}::timestamptz)`;
  }
  await loadConfig();
  await pg.end();
}, 60_000);

const T0 = Math.floor(Date.now() / 1000) * 1000 - 2 * 3600_000;
const snap = async (id: string, kind: string | null, bytes: number) => {
  await pg!`INSERT INTO snapshots (id, sandbox_id, manifest_key, manifest_signature, size_bytes, unique_bytes, kind, created_at)
            VALUES (${id}, ${SBX}, 'local://x', 'unsigned-v1', ${bytes * 4}, ${bytes}, ${kind}, ${new Date(T0).toISOString()}::timestamptz)`;
};
const charged = async () =>
  Number((await pg!`SELECT COALESCE(-SUM(amount_micros), 0)::bigint AS m FROM credit_ledger WHERE org_id = ${ORG} AND type = 'usage'`)[0].m);

dbTest('a user snapshot bills unique bytes once per interval; a fork snapshot is free', async () => {
  const user = `snap_user_${process.pid}`, fork = `snap_fork_${process.pid}`;
  await snap(user, 'user', 2 * GIB);
  await snap(fork, null, 2 * GIB);
  const now = new Date(T0 + 3600_000);
  await sampleSnapshotBilling({ now });
  await sampleSnapshotBilling({ now });
  const events = await pg!`SELECT quantity, user_id FROM billing_events WHERE org_id = ${ORG} AND event_type = 'sandbox.snapshot'`;
  // 2 GiB for one hour, billed on unique (not apparent) bytes.
  expect(events.map((e: any) => [Number(e.quantity), e.user_id])).toEqual([[7200, 'usr_snap_int']]);
  expect(await charged()).toBe(7200);
  const [o] = await pg!`SELECT accrued_micros, debited_micros FROM billing_usage_period_org WHERE org_id = ${ORG}`;
  expect([Number(o.accrued_micros), Number(o.debited_micros)]).toEqual([7200, 7200]);
  const [f] = await pg!`SELECT billed_through FROM snapshots WHERE id = ${fork}`;
  expect(f.billed_through).toBeNull();
});

dbTest('DELETE settles the tail in the transaction that removes the row', async () => {
  const id = `snap_user_${process.pid}`;
  const before = await charged();
  const res = await app.request(`/v1/sandboxes/${SBX}/snapshots/${id}`, { method: 'DELETE' });
  expect(res.status).toBe(200);
  expect((await pg!`SELECT 1 FROM snapshots WHERE id = ${id}`).length).toBe(0);
  // From the last settlement (T0 + 1 h) to the delete: 2 GiB-seconds per
  // second, billed up to the request, not to the next sweep.
  const tailSecs = Math.min(3600, (Date.now() - (T0 + 3600_000)) / 1000);
  const tail = (await charged()) - before;
  expect(Math.abs(tail - 2 * tailSecs), `tail=${tail} expected~${2 * tailSecs}`).toBeLessThan(10);
  // The sweep finds nothing left to bill.
  await sampleSnapshotBilling();
  expect((await charged()) - before).toBe(tail);
});

dbTest('one settlement bills at most the last hour', async () => {
  const id = `snap_old_${process.pid}`;
  const now = Date.now();
  await pg!`INSERT INTO snapshots (id, sandbox_id, manifest_key, manifest_signature, size_bytes, unique_bytes, kind, created_at)
            VALUES (${id}, ${SBX}, 'local://x', 'unsigned-v1', ${GIB}, ${GIB}, 'user', ${new Date(now - 5 * 3600_000).toISOString()}::timestamptz)`;
  await sampleSnapshotBilling({ now: new Date(now) });
  // 1 GiB for 5 hours unbilled: one hour of it, 3600 GiB-seconds at 1 µ$ each.
  const rows = await pg!`SELECT amount_micros FROM credit_ledger WHERE org_id = ${ORG} AND type = 'usage' AND metadata->>'snapshotId' = ${id}`;
  expect(rows.map((r: any) => Number(r.amount_micros))).toEqual([-3600]);
});

dbTest('an agent that reports no allocated bytes leaves the snapshot unbilled', () => {
  // An old agent's sizeBytes is the sparse apparent size: never bill on it.
  expect(snapshotMeterFields({ sizeBytes: 8 * GIB }, true)).toEqual({ uniqueBytes: 8 * GIB, kind: null });
  expect(snapshotMeterFields({ sizeBytes: 8 * GIB, allocatedBytes: GIB }, true)).toEqual({ uniqueBytes: GIB, kind: 'user' });
});
