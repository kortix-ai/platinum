// MONEY METERED IN A REGION REACHES THE GLOBAL DATABASE, AND CAPS SEE IT.
//
// Two real databases on one server: the test process is the HOME region (its
// DATABASE_URL is the global database), and a child process is a regional
// control plane, configured the way us-east is — its own database, a role that
// carries the real REVOKEs from scripts/regional-grants.ts on every global
// table, and PT_DATABASE_URL_GLOBAL pointing home. The global tables the region
// reads (organisations, configuration) are copied in by hand where production
// would replicate them.
//
//   1. Volume settlement in the region used to debit credit_ledger inside its
//      regional transaction: 42501, rolled back, no receipts and no debit,
//      forever. Its money now leaves through the settlement outbox.
//   2. The org and per-member caps used to read the home region's own usage
//      rows only, so spend accrued in another region never counted. They now
//      also read the global period totals every region's outbox writes.
import { afterAll, beforeAll, expect } from 'bun:test';
import postgres from 'postgres';
import { url } from './db/client';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeCreditAccount, makeOrg } from './test/factories';

const SUFFIX = `${process.pid}_${Date.now().toString(36)}`;
const REGION_DB = `pt_regbill_region_${SUFFIX}`;
const ROLE = `pt_regbill_role_${SUFFIX}`;
const PASSWORD = 'regional-billing-test';
const USER = `user_regbill_${SUFFIX}`;
const GIB = 1024 ** 3;
const HOUR = 3_600_000;
const API = new URL('..', import.meta.url).pathname;

let pg: ReturnType<typeof postgres> | null = null;
let region: ReturnType<typeof postgres> | null = null;
let org = '';

function dbUrl(name: string, as?: { user: string; password: string }): string {
  const u = new URL(url);
  u.pathname = `/${name}`;
  if (as) { u.username = as.user; u.password = as.password; }
  return u.toString();
}
const regionSuperUrl = () => dbUrl(REGION_DB);
const regionRoleUrl = () => dbUrl(REGION_DB, { user: ROLE, password: PASSWORD });

function run(cmd: string[], env: Record<string, string> = {}): void {
  const r = Bun.spawnSync(cmd, { cwd: API, env: { ...process.env, ...env }, stdout: 'pipe', stderr: 'pipe' });
  if (r.exitCode !== 0) throw new Error(`${cmd.join(' ')} exited ${r.exitCode}: ${r.stderr.toString().slice(-2000)}`);
}

type ChildOut = { separate: boolean; volume?: any; volumeError?: { code: string | null; message: string }; requests?: number };

/** One pass of a regional control plane: settle volumes, settle one request bucket. */
async function regionalPass(now: Date, batch?: unknown): Promise<ChildOut> {
  const mod = (p: string) => JSON.stringify(new URL(p, import.meta.url).href);
  const child = Bun.spawn([process.execPath, '--eval', `
    import { sampleVolumeBilling } from ${mod('./volumeMetering.ts')};
    import { settleRequestBucket } from ${mod('./requestMeter.ts')};
    import { GLOBAL_DB_IS_SEPARATE } from ${mod('./db/global.ts')};
    const out = { separate: GLOBAL_DB_IS_SEPARATE };
    try { out.volume = await sampleVolumeBilling({ now: new Date(${JSON.stringify(now.toISOString())}) }); }
    catch (e) { out.volumeError = { code: e?.code ?? e?.cause?.code ?? null, message: String(e?.message ?? e) }; }
    if (process.env.REQUEST_BATCH) out.requests = await settleRequestBucket(JSON.parse(process.env.REQUEST_BATCH));
    console.log('RESULT ' + JSON.stringify(out));
    process.exit(0);
  `], {
    cwd: API,
    env: {
      ...process.env,
      DATABASE_URL: regionRoleUrl(),
      PT_DATABASE_URL_GLOBAL: url,
      PT_REGION: 'us-east',
      PT_HOME_REGION: 'eu-west',
      REQUEST_BATCH: batch ? JSON.stringify(batch) : '',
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

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  const admin = postgres(dbUrl('postgres'), { max: 1, onnotice: () => {} });
  try { await admin.unsafe(`CREATE DATABASE "${REGION_DB}"`); } finally { await admin.end(); }
  // Both migration lanes, exactly as a regional database is built.
  run([process.execPath, 'src/db/migrate.ts'], { DATABASE_URL: regionSuperUrl() });
  const hand = [...new Bun.Glob('migrations/*.sql').scanSync({ cwd: API })].sort()
    .filter((f) => !f.endsWith('bauth_cutover.sql'));
  for (const f of hand) run(['psql', regionSuperUrl(), '-q', '-v', 'ON_ERROR_STOP=1', '-f', f]);

  region = postgres(regionSuperUrl(), { max: 2, onnotice: () => {} });
  await region.unsafe(`DROP ROLE IF EXISTS ${ROLE}`).catch(() => {});
  await region.unsafe(`CREATE ROLE ${ROLE} LOGIN PASSWORD '${PASSWORD}'`);
  await region.unsafe(`GRANT USAGE ON SCHEMA public TO ${ROLE}`);
  await region.unsafe(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${ROLE}`);
  await region.unsafe(`GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO ${ROLE}`);
  const grants = Bun.spawnSync([process.execPath, 'scripts/regional-grants.ts', 'revoke', ROLE],
    { cwd: API, stdout: 'pipe', stderr: 'pipe' });
  if (grants.exitCode !== 0) throw new Error(`regional-grants failed: ${grants.stderr.toString()}`);
  await region.unsafe(grants.stdout.toString());

  // Home: the org, its wallet and a $5 cap on the org and on one member.
  org = await makeOrg(pg);
  await makeCreditAccount(pg, org, 100_000_000);
  await pg`UPDATE credit_accounts SET usage_limit_micros = 5000000 WHERE org_id = ${org}`;
  await pg`INSERT INTO user_spend_limits (org_id, user_id, usage_limit_micros, period_start, alerted_mask, updated_at)
           VALUES (${org}, ${USER}, 5000000, date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC', 0, now())`;

  // Region: what replication would have copied, then a 2 GiB volume. Volumes
  // are billed at $1 per GiB-hour, enforced, from now on.
  await region`INSERT INTO bauth_organization (id, name, slug, created_at) VALUES (${org}, 'test org', ${org}, now())`;
  await region`INSERT INTO credit_accounts (org_id, balance_micros, updated_at) VALUES (${org}, 100000000, now())`;
  for (const [key, value] of [
    ['billing.write_mode', 'dual'], ['flags.billing_enforced', true], ['billing.enforce_org_allowlist', []],
    ['billing.volume_gib_hour_micros', 1_000_000], ['flags.bill_volumes', true],
  ] as const) {
    await region`INSERT INTO app_config (key, value, updated_by, updated_at)
                 VALUES (${key}, ${region.json(value as any)}, 'regionalBilling.int', now())
                 ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
  }
  await region`INSERT INTO volumes (id, org_id, name, size_gb, state, type, driver, unique_bytes, swept_bytes, swept_at)
               VALUES (${'vol_regbill_' + SUFFIX}, ${org}, 'regional', 10, 'available', 'vol', 'vold',
                       ${2 * GIB}, ${2 * GIB}, now())`;
}, 120_000);

afterAll(async () => {
  if (region) await region.end().catch(() => {});
  if (pg) {
    await pg`DELETE FROM user_spend_limits WHERE org_id = ${org}`.catch(() => {});
    await cleanupOrg(pg, org).catch(() => {});
    await pg.unsafe(`DROP DATABASE IF EXISTS "${REGION_DB}" WITH (FORCE)`).catch(() => {});
    await pg.unsafe(`DROP ROLE IF EXISTS ${ROLE}`).catch(() => {});
    await pg.end();
  }
}, 60_000);

dbTest('a regional volume settlement ships its debit and accrual home through the outbox', async () => {
  // Enrolment starts the interval now; settling two hours ahead bills two hours.
  const now = new Date(Date.now() + 2 * HOUR);
  let out: ChildOut | null = null;
  for (let i = 0; i < 3; i++) {
    out = await regionalPass(now);
    expect(out.separate).toBe(true);
    expect(out.volumeError).toBeUndefined();
  }

  const [rec] = await region!`SELECT COALESCE(SUM(amount_micros), 0)::bigint AS accrued, COALESCE(SUM(debited_micros), 0)::bigint AS debited
                                FROM volume_billing_usage WHERE org_id = ${org}` as any[];
  const accrued = Number(rec.accrued), debited = Number(rec.debited);
  // 2 GiB x 2 h x $1, give or take the settlement's millisecond edges.
  expect(Math.abs(accrued - 4_000_000)).toBeLessThan(10_000);
  expect(debited).toBe(accrued);

  // Every row the region owed has shipped.
  const [pending] = await region!`SELECT count(*)::int AS n FROM billing_settlement_outbox WHERE org_id = ${org} AND shipped_at IS NULL` as any[];
  expect(pending.n).toBe(0);

  // Home: the debit, under the volume meter and the region that metered it,
  // with the ledger key the in-place debit used.
  const ledger = await pg!`SELECT amount_micros, idempotency_key, metadata FROM credit_ledger
                            WHERE org_id = ${org} AND type = 'usage'` as any[];
  expect(ledger.length).toBeGreaterThan(0);
  expect(ledger.every((r) => r.metadata?.meter === 'volume_storage' && r.metadata?.region === 'us-east')).toBe(true);
  expect(ledger.every((r) => /^volume-storage:[0-9A-Z]{26}:/.test(r.idempotency_key))).toBe(true);
  expect(-ledger.reduce((a, r) => a + Number(r.amount_micros), 0)).toBe(debited);
  const [wallet] = await pg!`SELECT balance_micros FROM credit_accounts WHERE org_id = ${org}` as any[];
  expect(Number(wallet.balance_micros)).toBe(100_000_000 - debited);

  // The accrual lands in its own column: the sandbox counter is untouched.
  const [period] = await pg!`SELECT accrued_micros, debited_micros, volume_accrued_micros FROM billing_usage_period_org WHERE org_id = ${org}` as any[];
  expect(Number(period.volume_accrued_micros)).toBe(accrued);
  expect(Number(period.accrued_micros)).toBe(0);
  expect(Number(period.debited_micros)).toBe(0);
}, 180_000);

dbTest('the home region caps an org and a member on spend accrued in another region', async () => {
  const { evaluateSpendLimits, isOverLimit, getUsageLimits } = await import('./spendLimits');
  const { evaluateUserSpendLimits, isUserOverLimit, getUserLimit, listUserLimits } = await import('./userSpendLimits');

  // $6 of requests by one member, settled in us-east.
  const ts = new Date(); ts.setUTCMinutes(0, 0, 0);
  const batch = {
    id: `req_regbill_${SUFFIX}`, org_id: org, sandbox_id: `sbx_regbill_${SUFFIX}`, user_id: USER,
    ts: ts.toISOString(), from: 0, quantity: 6_000_000, unit: 1,
    rows_enabled: true, accumulators: true, enforced: true,
  };
  const out = await regionalPass(new Date(Date.now() + 2 * HOUR), batch);
  expect(out.requests).toBe(6_000_000);

  // The home database has no usage rows for this org at all: everything it
  // knows came through the global period totals.
  const [own] = await pg!`SELECT count(*)::int AS n FROM billing_events WHERE org_id = ${org}` as any[];
  expect(own.n).toBe(0);
  const [vol] = await pg!`SELECT volume_accrued_micros FROM billing_usage_period_org WHERE org_id = ${org}` as any[];
  const volumeMicros = Number(vol.volume_accrued_micros);
  expect(volumeMicros).toBeGreaterThan(0);

  await evaluateSpendLimits([org], { notify: false });
  expect(isOverLimit(org)).toBe(true);
  expect((await getUsageLimits(org)).periodSpendMicros).toBe(6_000_000 + volumeMicros);

  await evaluateUserSpendLimits({ notify: false });
  expect(isUserOverLimit(org, USER)).toBe(true);
  expect((await getUserLimit(org, USER)).periodSpendMicros).toBe(6_000_000);
  expect((await listUserLimits(org)).find((u) => u.userId === USER)?.periodSpendMicros).toBe(6_000_000);
}, 180_000);
