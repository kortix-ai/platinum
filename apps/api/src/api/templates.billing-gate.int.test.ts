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
//      the §3.1 reaper bills only when its streamed log shows the tenant's own
//      step failed; a stall from a host fault is not billed.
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

// ── a stalled build bills only when the tenant's own build failed ─────────
//
// The host enforces the build deadlines itself (45 min active, 90 min wall,
// buildio.go) and reports the outcome, a timeout included, through
// /commands/complete. The reaper only sees a build at 100 min, when the host
// never reported: the agent crashed, the host died, or the completion was
// lost. That is a platform fault, and docs/billing.md says a build that fails
// from a platform fault does not bill. Before this fix the reaper billed every
// such build. Now it bills one only when the log the host streamed shows the
// tenant's own step failed (isTenantBuildFault), the case where the result,
// not the build, was lost.

async function reapStalled(cmd: string): Promise<void> {
  const { expired } = await reapExpiredHostCommands();
  const mine = (expired as any[]).find((r) => r.id === cmd);
  expect(mine, 'the reaper must terminalize the stalled build and expose began/payload').toBeTruthy();
  expect(mine.began).toBeTruthy();
  await meterStalledBuildCommands(expired as any[]);
}

dbTest('a build reaped because its host never reported (a platform fault) is not billed', async () => {
  await enforce(true);
  const { tpl, cmd } = await buildingBuild(120, { visibilityS: 1 });   // picked 120s ago, 1s visibility → expired
  // The host streamed progress, then went silent: no tenant failure in the log.
  await pg!`UPDATE templates SET build_logs = ${'STEP 1/3: FROM alpine:3.20\nSTEP 2/3: RUN apk add curl\n'} WHERE id = ${tpl}`;
  await reapStalled(cmd);
  await Bun.sleep(200);
  const [{ n }] = await pg!`SELECT count(*)::int AS n FROM billing_events WHERE id = ${'bill_template-build:' + cmd}`;
  expect(Number(n)).toBe(0);
  const [{ l }] = await pg!`SELECT count(*)::int AS l FROM credit_ledger WHERE org_id = ${ORG} AND idempotency_key = ${'template-build:' + cmd}`;
  expect(Number(l)).toBe(0);
});

dbTest('a build reaped with no streamed log at all is not billed', async () => {
  await enforce(true);
  const { cmd } = await buildingBuild(120, { visibilityS: 1 });
  await reapStalled(cmd);
  await Bun.sleep(200);
  const [{ n }] = await pg!`SELECT count(*)::int AS n FROM billing_events WHERE id = ${'bill_template-build:' + cmd}`;
  expect(Number(n)).toBe(0);
});

dbTest('a build reaped after its own RUN step failed (the result was lost) is billed', async () => {
  await enforce(true);
  const { tpl, cmd } = await buildingBuild(120, { visibilityS: 1 });
  await pg!`UPDATE templates SET build_logs = ${'STEP 2/3: RUN make\nmake: *** [all] Error 2\nerror building at STEP "RUN make": while running runtime: exit status 2\n'} WHERE id = ${tpl}`;
  await reapStalled(cmd);
  const [ev] = await pg!`SELECT quantity FROM billing_events WHERE id = ${'bill_template-build:' + cmd}`;
  expect(ev, 'the tenant-fault stall must be metered').toBeTruthy();
  expect(Number(ev.quantity)).toBeGreaterThanOrEqual(100);
  const [led] = await pg!`SELECT metadata->>'outcome' AS outcome FROM credit_ledger
    WHERE org_id = ${ORG} AND idempotency_key = ${'template-build:' + cmd}`;
  expect(led.outcome).toBe('stalled');
});

// ── a build whose host asks for its token (buildToken.ts) or login (apps/imageLogin.ts) begins when it has it ──

dbTest('the wait of a build for its token or its login is not billed, cancelled or stalled', async () => {
  await enforce(true);
  const kinds = [
    { op: 'template.build_from_git', asks: { token: '', tokenSealed: { n: 'x', c: 'y' }, tokenGiven: '' }, given: 'tokenGiven' },
    { op: 'template.build_from_image', asks: { login: true }, given: 'loginGiven' }];
  /** `told`: how long ago its host had the token, if it did. `run`: of this run, or of one before. */
  const waiting = async (k: typeof kinds[number], told?: number, run: 'this' | 'before' = 'this') => {
    const b = await buildingBuild(120, { visibilityS: 1 });
    await pg!`UPDATE templates SET build_logs = ${'error building at STEP "RUN make": while running runtime: exit status 2\n'} WHERE id = ${b.tpl}`;
    await pg!`UPDATE host_commands SET op = ${k.op}, payload = payload || ${pg!.json(k.asks as any)} WHERE id = ${b.cmd}`;
    if (told != null) await pg!`UPDATE host_commands SET payload = payload || jsonb_build_object(
      ${k.given}::text, extract(epoch FROM picked_at - ${run === 'before' ? '1 hour' : '0'}::interval)::text, 'givenAt', extract(epoch FROM now()) - ${told}::int) WHERE id = ${b.cmd}`;
    return b;
  };
  const cancel = async (b: { tpl: string }) => expect((await app.request(`/${b.tpl}/cancel`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(200);
  const reap = async () => meterStalledBuildCommands((await reapExpiredHostCommands()).expired as any[]);
  for (const k of kinds) for (const end of [cancel, reap]) {
    const free = [await waiting(k), await waiting(k, 3000, 'before')], told = await waiting(k, 30);
    for (const b of [...free, told]) await end(b);
    const [secs] = await billedBuildSecs(told.cmd);
    expect(Math.abs(secs! - 30), `${k.op} ${end.name}: from when it had it`).toBeLessThanOrEqual(3);
    await Bun.sleep(300);
    for (const b of free) expect([...await pg!`SELECT quantity FROM billing_events WHERE id = ${'bill_template-build:' + b.cmd}`], `${k.op} ${end.name}`).toEqual([]);
  }
});
