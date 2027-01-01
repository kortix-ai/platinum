import { afterAll, beforeAll, expect } from 'bun:test';
import type postgres from 'postgres';
import { settleRequestBucket, type RequestBatch } from './requestMeter';
import { url } from './db/client';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeCreditAccount, makeOrg } from './test/factories';

// A REGIONAL CONTROL PLANE SETTLES REQUESTS WITHOUT LOCKING A REPLICATED ROW.
//
// us-east, 2026-10-02: every request settlement on the US control plane failed
// with 42501 (insufficient_privilege) for at least six hours — 124 batches
// pending, 9 failing streams, US request usage recorded nowhere. The settlement
// took `FOR KEY SHARE` on bauth_organization, a GLOBAL table (db/ownership.ts).
// In a regional database that table is a logical-replication copy and
// scripts/regional-grants.ts revokes UPDATE on it from the application role,
// and Postgres requires UPDATE privilege for any row lock.
//
// The regional case runs in a child process configured the way the US control
// plane is: its own database role carries the real REVOKEs from
// scripts/regional-grants.ts, and PT_DATABASE_URL_GLOBAL names a different
// database URL, so GLOBAL_DB_IS_SEPARATE is true. This process stays the home
// region (one database), which must keep taking the lock.

let pg: ReturnType<typeof postgres> | null = null;
let org = '';
let seq = 0;
const role = `pt_regional_test_${process.pid}`;
const password = 'regional-test';
const next = (prefix: string) => `${prefix}_${process.pid}_${Date.now().toString(36)}_${seq++}`;
const batch = (overrides: Partial<RequestBatch> = {}): RequestBatch => ({
  id: next('req'), sandbox_id: next('sbx'), org_id: org, user_id: 'user_regional_test',
  ts: '2026-10-02T13:00:00.000Z', from: 0, quantity: 3, unit: 7,
  rows_enabled: true, accumulators: true, enforced: true, ...overrides,
});
// Nothing in a bare batch references the organization through a foreign key:
// no billing_events row, no settlement rows to ship. The only row lock it can
// take on bauth_organization is the settlement's own.
const bare = (overrides: Partial<RequestBatch> = {}) =>
  batch({ rows_enabled: false, accumulators: false, enforced: false, ...overrides });

function regionalUrl(): string {
  const u = new URL(url);
  u.username = role;
  u.password = password;
  return u.toString();
}

type ChildResult = { separate: boolean; settled?: number; error?: string; code?: string | null };

async function settleAsRegional(b: RequestBatch): Promise<ChildResult> {
  const meter = new URL('./requestMeter.ts', import.meta.url).href;
  const global = new URL('./db/global.ts', import.meta.url).href;
  const child = Bun.spawn([process.execPath, '--eval', `
    import { settleRequestBucket } from ${JSON.stringify(meter)};
    import { GLOBAL_DB_IS_SEPARATE } from ${JSON.stringify(global)};
    const b = JSON.parse(process.env.REQUEST_BATCH);
    let out;
    try { out = { separate: GLOBAL_DB_IS_SEPARATE, settled: await settleRequestBucket(b) }; }
    catch (e) { out = { separate: GLOBAL_DB_IS_SEPARATE, error: String(e?.message ?? e), code: e?.code ?? e?.cause?.code ?? null }; }
    console.log('RESULT ' + JSON.stringify(out));
    process.exit(0);
  `], {
    env: {
      ...process.env,
      DATABASE_URL: regionalUrl(),
      PT_DATABASE_URL_GLOBAL: url,
      PT_REGION: 'us-east',
      PT_HOME_REGION: 'eu-west',
      REQUEST_BATCH: JSON.stringify(b),
    },
    stdout: 'pipe', stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  const line = stdout.split('\n').find((l) => l.startsWith('RESULT '));
  if (code !== 0 || !line) throw new Error(`regional child exited ${code}: ${stderr.slice(-2000)}`);
  return JSON.parse(line.slice('RESULT '.length));
}

/** Hold an exclusive row lock on the org for the duration of `fn`. */
async function whileOrgRowLocked<T>(fn: () => Promise<T>): Promise<T> {
  let result!: T;
  await pg!.begin(async (tx) => {
    await tx`SELECT id FROM bauth_organization WHERE id = ${org} FOR UPDATE`;
    result = await fn();
  });
  return result;
}

const receiptQuantity = async (id: string) =>
  Number((await pg!`SELECT quantity FROM billing_request_watermarks WHERE id = ${id}`)[0]?.quantity ?? -1);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  org = await makeOrg(pg);
  await makeCreditAccount(pg, org, 1_000_000);
  await pg.unsafe(`DROP ROLE IF EXISTS ${role}`).catch(() => {});
  await pg.unsafe(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
  await pg.unsafe(`GRANT USAGE ON SCHEMA public TO ${role}`);
  await pg.unsafe(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role}`);
  await pg.unsafe(`GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO ${role}`);
  // The exact statements production runs on a regional database.
  const grants = Bun.spawnSync([process.execPath, new URL('../scripts/regional-grants.ts', import.meta.url).pathname,
    'revoke', role], { stdout: 'pipe', stderr: 'pipe' });
  if (grants.exitCode !== 0) throw new Error(`regional-grants failed: ${grants.stderr.toString()}`);
  await pg.unsafe(grants.stdout.toString());
});

afterAll(async () => {
  if (!pg) return;
  await cleanupOrg(pg, org);
  await pg.unsafe(`DROP OWNED BY ${role}`).catch(() => {});
  await pg.unsafe(`DROP ROLE IF EXISTS ${role}`).catch(() => {});
  await pg.end();
});

dbTest('the regional fixture really is a regional control plane: the org row cannot be locked there', async () => {
  const regional = (await import('postgres')).default(regionalUrl(), { max: 1, connect_timeout: 5 });
  try {
    const [priv] = await regional`SELECT has_table_privilege(current_user, 'bauth_organization', 'UPDATE') AS upd,
                                         has_table_privilege(current_user, 'bauth_organization', 'SELECT') AS sel`;
    expect(priv).toEqual({ upd: false, sel: true });
    const err = await regional.begin(async (tx) => {
      await tx`SELECT id FROM bauth_organization WHERE id = ${org} FOR KEY SHARE`;
    }).catch((e: any) => e);
    expect(err?.code).toBe('42501');
  } finally {
    await regional.end();
  }
});

dbTest('a regional control plane settles a request batch end to end: receipt, event, accruals and debit', async () => {
  const b = batch();
  const out = await settleAsRegional(b);
  expect(out).toEqual({ separate: true, settled: 3 });
  expect(await receiptQuantity(b.id)).toBe(3);
  const [t] = await pg!`SELECT
    (SELECT count(*)::int FROM billing_events WHERE sandbox_id = ${b.sandbox_id}) AS events,
    (SELECT count(*)::int FROM credit_ledger WHERE org_id = ${org} AND type = 'usage') AS ledger`;
  expect(t).toEqual({ events: 1, ledger: 1 });
  // A replay of the same receipt is still a no-op.
  expect(await settleAsRegional(b)).toEqual({ separate: true, settled: 0 });
});

dbTest('a regional settlement takes no lock on the org row: it completes while another transaction holds one', async () => {
  const b = bare();
  const out = await whileOrgRowLocked(() => settleAsRegional(b));
  expect(out).toEqual({ separate: true, settled: 3 });
  expect(await receiptQuantity(b.id)).toBe(3);
});

dbTest('the home region still locks the org row: the same held lock stops its settlement', async () => {
  const b = bare();
  const err = await whileOrgRowLocked(() => settleRequestBucket(b).then(() => null, (e: any) => e));
  expect(err).not.toBeNull();
  expect(String(err?.code ?? err?.cause?.code ?? err?.message)).toMatch(/55P03|lock/);
  expect(await receiptQuantity(b.id)).toBe(-1);
  // Released, the same batch settles normally.
  expect(await settleRequestBucket(b)).toBe(3);
});

dbTest('a regional settlement for an organization that does not exist is still refused', async () => {
  const out = await settleAsRegional(bare({ org_id: next('org_missing') }));
  expect(out.separate).toBe(true);
  expect(out.error).toMatch(/organization missing/);
});
