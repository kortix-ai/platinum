// Free-compute hardening for template builds (gap: build CPU was neither
// spend-gated nor metered when a build was cancelled/stalled).
//
//   1. A build path refuses an ENFORCED org at a $0/negative balance (the
//      prepaid-credit gate the dedicated build endpoints never ran), and lets
//      the SAME org through when enforcement is off (the shipped default), so
//      high-volume builders on default settings keep working.
//   2. A cancelled build bills the CPU it already burned before the SIGKILL.
//      Before this, POST /:id/cancel terminalized the command (finished_at set,
//      so the /commands/complete ratify path is a no-op) and billed nothing — a
//      start→cancel loop was free compute on the shared build fleet.
//   3. A build that stalls past its visibility timeout and is terminalized by
//      the §3.1 reaper bills too (same hole, slower exploit).
//
// Run:
//   DATABASE_URL=... bun test src/api/templates.billing-gate.int.test.ts
import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import type { AuthCtx } from '../auth';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeHost, makeTemplate, makeHostCommand, makeCreditAccount, cleanupOrg } from '../test/factories';
import { K, loadConfig, setConfig } from '../config';
import { templatesRoute } from './templates';
import { reapExpiredHostCommands } from '../hostCommandReaper';
import { meterStalledBuildCommands } from '../buildMetering';

const ACTOR = 'templates.billing-gate.int';
const CFG_KEYS = [K.BILLING_WRITE_MODE, K.BILLING_ENFORCED, K.ENFORCE_ORG_ALLOWLIST, K.BUILD_MINUTE_PRICE];
let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '';
let snapshot: any[] = [];
let currentAuth: AuthCtx;

const app = new Hono<{ Variables: { auth: AuthCtx } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.route('/', templatesRoute);

async function enforce(on: boolean): Promise<void> {
  await setConfig(K.BILLING_ENFORCED, on, ACTOR);
  await loadConfig();
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  snapshot = await pg`SELECT key, value, updated_by, updated_at::text AS updated_at FROM app_config WHERE key IN ${pg(CFG_KEYS)}`;
  await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
           VALUES (${K.BILLING_WRITE_MODE}, ${pg.json('dual' as any)}, ${ACTOR}, now())
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
  await setConfig(K.ENFORCE_ORG_ALLOWLIST, [], ACTOR);     // empty list = every org enforced
  await setConfig(K.BUILD_MINUTE_PRICE, 60, ACTOR);        // 60 µ$/min = 1 µ$/s
  await enforce(true);
  ORG = await makeOrg(pg);
  await makeCreditAccount(pg, ORG, 0);                     // broke: balance <= 0
  HOST = await makeHost(pg, { state: 'ready' });
  currentAuth = { role: 'org', orgId: ORG, apiKeyId: `key_${ORG}`, userId: 'usr_build_int' } as AuthCtx;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`;
  await pg`DELETE FROM host_events WHERE host_id = ${HOST}`;
  await pg`DELETE FROM billing_events WHERE org_id = ${ORG}`;
  await pg`DELETE FROM billing_settlement_outbox WHERE org_id = ${ORG}`;
  await pg`DELETE FROM credit_ledger WHERE org_id = ${ORG}`;
  await pg`DELETE FROM billing_usage_period_user WHERE org_id = ${ORG}`;
  await pg`DELETE FROM billing_usage_period_org WHERE org_id = ${ORG}`;
  await pg`DELETE FROM templates WHERE org_id = ${ORG}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await cleanupOrg(pg, ORG);
  await pg`DELETE FROM app_config WHERE key IN ${pg(CFG_KEYS)}`;
  for (const row of snapshot) {
    await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
             VALUES (${row.key}, ${pg.json(row.value as any)}, ${row.updated_by}, ${row.updated_at}::timestamptz)`;
  }
  await loadConfig();
  await pg.end();
}, 60_000);

const fromImage = async (name: string) => {
  const res = await app.request('/from-image', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, image: 'alpine:3.20', size_mb: 1024 }),
  });
  return { status: res.status, body: await res.json() as any };
};

// ── gap 1b: the prepaid-credit gate the build endpoints never ran ──────────

dbTest('an enforced org at a $0 balance is refused BEFORE a build starts', async () => {
  await enforce(true);
  const r = await fromImage('gate-enforced-broke');
  expect(r.status).toBe(402);
  expect(r.body.code).toBe('insufficient_credits');
  // Nothing was enqueued — the refusal is in front of podman.
  const [{ n }] = await pg!`SELECT count(*)::int AS n FROM host_commands
    WHERE host_id = ${HOST} AND op = 'template.build_from_image'
      AND payload->>'templateId' IN (SELECT id FROM templates WHERE org_id = ${ORG})`;
  expect(Number(n)).toBe(0);
});

dbTest('with enforcement OFF the same broke org builds (metered, not 402)', async () => {
  await enforce(false);
  try {
    const r = await fromImage('gate-unenforced-broke');
    expect(r.status).toBe(202);                          // admitted, not credit-blocked
    expect(r.body.state).toBe('building');
  } finally {
    await enforce(true);
  }
});

// ── gap 1a: a cancelled build bills the CPU it burned ──────────────────────

/** A building org template + its in-progress build command, picked up `agoSecs` ago. */
async function buildingBuild(agoSecs: number, opts: { visibilityS?: number } = {}): Promise<{ tpl: string; cmd: string }> {
  const tpl = await makeTemplate(pg!, { state: 'building' });
  await pg!`UPDATE templates SET org_id = ${ORG}, created_by = 'usr_build_int' WHERE id = ${tpl}`;
  const cmd = await makeHostCommand(pg!, { hostId: HOST, templateId: tpl },
    { op: 'template.build_from_image', status: 'in_progress', attempts: 0, maxAttempts: 1 });
  await pg!`UPDATE host_commands SET picked_at = now() - (${agoSecs} || ' seconds')::interval WHERE id = ${cmd}`;
  if (opts.visibilityS != null) await pg!`UPDATE host_commands SET visibility_timeout_s = ${opts.visibilityS} WHERE id = ${cmd}`;
  return { tpl, cmd };
}

// The meter runs off the response path and ships through the outbox; wait until
// the billing_events row exists and its outbox rows have shipped.
async function billedBuildSecs(cmd: string): Promise<number[]> {
  for (let i = 0; i < 100; i++) {
    const rows = await pg!`SELECT quantity FROM billing_events WHERE id = ${'bill_template-build:' + cmd}`;
    const pending = await pg!`SELECT 1 FROM billing_settlement_outbox WHERE key LIKE ${'template-build:' + cmd + '%'} AND shipped_at IS NULL LIMIT 1`;
    if (rows.length && pending.length === 0) return rows.map((r: any) => Number(r.quantity));
    await Bun.sleep(50);
  }
  throw new Error(`build ${cmd} was never metered`);
}

dbTest('cancelling a running build bills the CPU it already burned', async () => {
  await enforce(true);
  const { tpl, cmd } = await buildingBuild(90);
  const res = await app.request(`/${tpl}/cancel`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  expect(res.status).toBe(200);
  const secs = await billedBuildSecs(cmd);
  expect(secs.length).toBe(1);
  expect(Math.abs(secs[0] - 90)).toBeLessThanOrEqual(3);
  // The debit row (enforced) carries the meter metadata, incl. which outcome billed.
  const [led] = await pg!`SELECT metadata->>'outcome' AS outcome FROM credit_ledger
    WHERE org_id = ${ORG} AND idempotency_key = ${'template-build:' + cmd}`;
  expect(led.outcome).toBe('cancelled');
});

dbTest('cancelling a build that was never picked up bills nothing', async () => {
  await enforce(true);
  const tpl = await makeTemplate(pg!, { state: 'building' });
  await pg!`UPDATE templates SET org_id = ${ORG}, created_by = 'usr_build_int' WHERE id = ${tpl}`;
  const cmd = await makeHostCommand(pg!, { hostId: HOST, templateId: tpl },
    { op: 'template.build_from_image', status: 'pending', attempts: 0, maxAttempts: 1 });   // never picked → picked_at NULL
  const res = await app.request(`/${tpl}/cancel`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  expect(res.status).toBe(200);
  await Bun.sleep(200);
  const [{ n }] = await pg!`SELECT count(*)::int AS n FROM billing_events WHERE id = ${'bill_template-build:' + cmd}`;
  expect(Number(n)).toBe(0);
});

// ── gap 1a: a stalled build (visibility-timeout reaper) bills too ──────────

dbTest('a build reaped for stalling past its visibility timeout is billed', async () => {
  await enforce(true);
  const { tpl, cmd } = await buildingBuild(120, { visibilityS: 1 });   // picked 120s ago, 1s visibility → expired
  const { expired } = await reapExpiredHostCommands();
  const mine = (expired as any[]).find((r) => r.id === cmd);
  expect(mine, 'the reaper must terminalize the stalled build and expose picked_at/payload').toBeTruthy();
  expect(mine.picked_at).toBeTruthy();
  expect((mine.payload as any).templateId).toBe(tpl);
  await meterStalledBuildCommands(expired as any[]);
  const [ev] = await pg!`SELECT quantity FROM billing_events WHERE id = ${'bill_template-build:' + cmd}`;
  expect(ev, 'the stalled build must be metered').toBeTruthy();
  expect(Number(ev.quantity)).toBeGreaterThanOrEqual(100);
  const [led] = await pg!`SELECT metadata->>'outcome' AS outcome FROM credit_ledger
    WHERE org_id = ${ORG} AND idempotency_key = ${'template-build:' + cmd}`;
  expect(led.outcome).toBe('stalled');
});
