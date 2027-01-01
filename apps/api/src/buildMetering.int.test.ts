// Template build minutes, through the real completion route: a build that ends
// ready bills the wall-clock of its final attempt once, a build failed by the
// tenant's own step bills too (a step the host killed at its active-time
// ceiling included), a platform fault is forgiven, and
// the time a build waited for a host build slot is not billed.
//
// Run:
//   DATABASE_URL=... bun test src/buildMetering.int.test.ts
import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeHost, makeHostCommand, makeCreditAccount, cleanupOrg } from './test/factories';
import { K, loadConfig, setConfig } from './config';
import { BUILD_MAX_ATTEMPTS } from './buildRetry';
import { meterTemplateBuild } from './buildMetering';
import { hostsRoute } from './api/hosts';

const ACTOR = 'buildMetering.int';
const CFG_KEYS = [K.BILLING_WRITE_MODE, K.BILLING_ENFORCED, K.ENFORCE_ORG_ALLOWLIST, K.BUILD_MINUTE_PRICE];
let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', HOST = '';
let snapshot: any[] = [];

let currentHost = '';
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { orgId: 'org_admin', apiKeyId: 'k', role: 'host', hostId: currentHost, scopes: ['host:*'] });
  await next();
});
app.route('/', hostsRoute);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  snapshot = await pg`SELECT key, value, updated_by, updated_at::text AS updated_at FROM app_config WHERE key IN ${pg(CFG_KEYS)}`;
  await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
           VALUES (${K.BILLING_WRITE_MODE}, ${pg.json('dual' as any)}, ${ACTOR}, now())
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`;
  await setConfig(K.ENFORCE_ORG_ALLOWLIST, [], ACTOR);
  await setConfig(K.BILLING_ENFORCED, true, ACTOR);
  // 60 µ$ per build-minute = 1 µ$ per second.
  await setConfig(K.BUILD_MINUTE_PRICE, 60, ACTOR);
  await loadConfig();
  ORG = await makeOrg(pg);
  await makeCreditAccount(pg, ORG, 100_000_000);
  HOST = await makeHost(pg, { state: 'ready' });
  currentHost = HOST;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE host_id = ${HOST}`;
  await pg`DELETE FROM host_events WHERE host_id = ${HOST}`;
  await pg`DELETE FROM templates WHERE org_id = ${ORG}`;
  await pg`DELETE FROM hosts WHERE id = ${HOST}`;
  await pg`DELETE FROM billing_usage_period_user WHERE org_id = ${ORG}`;
  await pg`DELETE FROM billing_usage_period_org WHERE org_id = ${ORG}`;
  await cleanupOrg(pg, ORG);
  await pg`DELETE FROM app_config WHERE key IN ${pg(CFG_KEYS)}`;
  for (const row of snapshot) {
    await pg`INSERT INTO app_config (key, value, updated_by, updated_at)
             VALUES (${row.key}, ${pg.json(row.value as any)}, ${row.updated_by}, ${row.updated_at}::timestamptz)`;
  }
  await loadConfig();
  await pg.end();
}, 60_000);

/** A building org template and its build command (the final attempt unless told), picked up 90 s ago. */
async function build(attempts = BUILD_MAX_ATTEMPTS - 1): Promise<{ tpl: string; cmd: string }> {
  const tpl = await makeTemplate(pg!, { state: 'building' });
  await pg!`UPDATE templates SET org_id = ${ORG}, created_by = 'usr_build_int' WHERE id = ${tpl}`;
  const cmd = await makeHostCommand(pg!, { hostId: HOST, templateId: tpl },
    { op: 'template.build_from_image', status: 'in_progress', attempts, maxAttempts: 1 });
  await pg!`UPDATE host_commands SET picked_at = now() - interval '90 seconds' WHERE id = ${cmd}`;
  return { tpl, cmd };
}
const complete = (body: any) => app.request(`/${HOST}/commands/complete`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
/** The route meters off its response path: wait until this command's charge is recorded and shipped. */
async function settled(cmd: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const [r] = await pg!`SELECT
        EXISTS (SELECT 1 FROM billing_events WHERE id = ${'bill_template-build:' + cmd}) AS billed,
        EXISTS (SELECT 1 FROM billing_settlement_outbox WHERE key LIKE ${'template-build:' + cmd + '%'} AND shipped_at IS NULL) AS pending`;
    if (r.billed && !r.pending) return;
    await Bun.sleep(50);
  }
  throw new Error(`build ${cmd} was never metered`);
}
const billedSecs = async (tpl: string) => (await pg!`
  SELECT quantity FROM billing_events WHERE org_id = ${ORG} AND event_type = 'template.build'
     AND id IN (SELECT 'bill_template-build:' || id FROM host_commands WHERE payload->>'templateId' = ${tpl})`)
  .map((r: any) => Number(r.quantity));

dbTest('a ready build bills its final attempt once', async () => {
  const { tpl, cmd } = await build();
  const res = await complete({ commandId: cmd, status: 'done',
    result: { templateId: tpl, manifestS3Key: `local/templates/${tpl}/manifest.json` } });
  expect(res.status).toBe(200);
  await settled(cmd);
  const secs = await billedSecs(tpl);
  expect(secs.length).toBe(1);
  expect(Math.abs(secs[0] - 90)).toBeLessThanOrEqual(2);
  // A replayed completion and a replayed meter call record nothing more.
  await complete({ commandId: cmd, status: 'done', result: { templateId: tpl } });
  await meterTemplateBuild({ commandId: cmd, op: 'template.build_from_image', templateId: tpl, orgId: ORG,
    userId: 'usr_build_int', pickedAt: new Date(Date.now() - 500_000), finishedAt: new Date(), outcome: 'ready' });
  expect(await billedSecs(tpl)).toEqual(secs);
  const ledger = await pg!`SELECT amount_micros FROM credit_ledger WHERE org_id = ${ORG} AND type = 'usage'`;
  expect(ledger.map((l: any) => Number(l.amount_micros))).toEqual([-secs[0]]);
  const [u] = await pg!`SELECT accrued_micros FROM billing_usage_period_user WHERE org_id = ${ORG} AND user_id = 'usr_build_int'`;
  expect(Number(u.accrued_micros)).toBe(secs[0]);
});

dbTest('a tenant fault bills; a platform fault is forgiven', async () => {
  const tenant = await build();
  await complete({ commandId: tenant.cmd, status: 'failed',
    errorMessage: 'podman build: error building at STEP "RUN make": while running runtime: exit status 2',
    result: { templateId: tenant.tpl } });
  await settled(tenant.cmd);
  expect((await billedSecs(tenant.tpl)).length).toBe(1);

  const platform = await build();
  await complete({ commandId: platform.cmd, status: 'failed', errorMessage: 'podman: exit status 125: no space left on device',
    result: { templateId: platform.tpl } });
  const [t] = await pg!`SELECT state FROM templates WHERE id = ${platform.tpl}`;
  expect(t.state).toBe('failed');
  expect(await billedSecs(platform.tpl)).toEqual([]);
});

// The app's owner did nothing wrong: no host that can build their app took it.
dbTest('a build its host refused for want of Railpack is not billed; a Dockerfile the app names and lacks is', async () => {
  const said = 'Containerfile refused: there is no "Dockerfile" in the repository';
  const report = async (noDockerfile: boolean) => {
    const b = await build();
    if (noDockerfile) await pg!`UPDATE host_commands SET payload = payload || '{"noDockerfile":true}'::jsonb WHERE id = ${b.cmd}`;
    await complete({ commandId: b.cmd, status: 'failed', errorMessage: said, result: { templateId: b.tpl, buildLogs: said } });
    const [t] = await pg!`SELECT state, build_logs FROM templates WHERE id = ${b.tpl}`;
    return { ...b, state: t.state, logs: t.build_logs as string };
  };
  const ours = await report(true), theirs = await report(false);
  await settled(theirs.cmd); // the later one: the other had its time
  expect([ours.state, theirs.state]).toEqual(['failed', 'failed']);
  expect([(await billedSecs(ours.tpl)).length, (await billedSecs(theirs.tpl)).length]).toEqual([0, 1]);
  expect(ours.logs).not.toContain('refused');
  expect(theirs.logs).toContain(said);
});

dbTest('a build its host had no room for is not billed; one that needed more disk than its own store has is', async () => {
  const report = async (said: string) => {
    const b = await build();
    await pg!`UPDATE host_commands SET payload = payload || '{"store":"own"}'::jsonb WHERE id = ${b.cmd}`;
    await complete({ commandId: b.cmd, status: 'failed', errorMessage: said, result: { templateId: b.tpl, buildLogs: said } });
    const [t] = await pg!`SELECT state FROM templates WHERE id = ${b.tpl}`;
    expect(t.state).toBe('failed');
    return b;
  };
  const ours = await report('no room on this host for a build with a store of its own: it and its template take up to 79 GiB, and of the 90 GiB free, 40 GiB are kept');
  const theirs = await report('the build ran out of disk space, of which it can use 64 GiB: podman build: exit status 125');
  await settled(theirs.cmd); // the later one: the other had its time
  expect([(await billedSecs(ours.tpl)).length, (await billedSecs(theirs.tpl)).length]).toEqual([0, 1]);
});

dbTest('the wait for a build slot is not billed', async () => {
  // Picked up 90 s ago, but the agent ran the build for 30 s of it.
  const { tpl, cmd } = await build();
  await complete({ commandId: cmd, status: 'done',
    result: { templateId: tpl, manifestS3Key: `local/templates/${tpl}/manifest.json`, buildActiveMs: 30_000 } });
  await settled(cmd);
  expect(await billedSecs(tpl)).toEqual([30]);
});

// The host kills a build after 45 minutes of unpaused work (buildio.go
// buildActiveCeiling). No such kill was ever billed, so a Dockerfile whose RUN
// step never ends bought 3 x 45 minutes of build compute per build start for
// free. It is still retried (an apt mirror stall, prod 2026-08-05, is what the
// retry is for), and the attempt that ends the build is billed for the time the
// host reports it ran. The 90-minute wall backstop, which prints the same words
// when the host froze the build for guest boots, stays free.
const ceilingKill = (active: string, wall: string) =>
  `podman build: build killed: exceeded active-time ceiling 45m0s (active≈${active}, wall=${wall}, paused excluded) — treated as hung; signal: killed`;
const rowsFor = (tpl: string) => pg!`SELECT id, status, attempts FROM host_commands WHERE payload->>'templateId' = ${tpl}`;

dbTest('a step killed at the active-time ceiling is retried; the attempt that ends the build bills', async () => {
  // First attempt: retried, not billed.
  const first = await build(0);
  await complete({ commandId: first.cmd, status: 'failed', errorMessage: ceilingKill('45m3s', '46m10s'),
    result: { templateId: first.tpl, buildLogs: 'STEP 2/3: RUN apt-get update\n', buildActiveMs: 60_000 } });
  const [t1] = await pg!`SELECT state FROM templates WHERE id = ${first.tpl}`;
  expect(t1.state).toBe('building');
  expect((await rowsFor(first.tpl)).map((r: any) => [r.status, r.attempts])).toEqual([['pending', 1]]);
  await Bun.sleep(200);
  expect(await billedSecs(first.tpl)).toEqual([]);

  // Final attempt: the build fails and that attempt is billed.
  const { tpl, cmd } = await build();
  const res = await complete({ commandId: cmd, status: 'failed', errorMessage: ceilingKill('45m3s', '46m10s'),
    result: { templateId: tpl, buildLogs: 'STEP 2/3: RUN ./run-forever.sh\n', buildActiveMs: 60_000 } });
  expect(res.status).toBe(200);
  const [t] = await pg!`SELECT state FROM templates WHERE id = ${tpl}`;
  expect(t.state).toBe('failed');
  await settled(cmd);
  expect(await billedSecs(tpl)).toEqual([60]);           // the run time the host reported
});

dbTest('the wall backstop (the host froze the build) is retried and not billed', async () => {
  const { tpl, cmd } = await build(0);
  await complete({ commandId: cmd, status: 'failed', errorMessage: ceilingKill('20m4s', '1h30m5s'),
    result: { templateId: tpl, buildLogs: 'STEP 2/3: RUN apt-get update\n', buildActiveMs: 60_000 } });
  const [t] = await pg!`SELECT state FROM templates WHERE id = ${tpl}`;
  expect(t.state).toBe('building');
  const rows = await rowsFor(tpl);
  expect(rows.map((r: any) => [r.status, r.attempts])).toEqual([['pending', 1]]);
  expect(rows[0].id).not.toBe(cmd);                      // re-queued under a fresh id
  await Bun.sleep(200);
  expect(await billedSecs(tpl)).toEqual([]);
});
