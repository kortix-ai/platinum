// The admin LIST endpoints must not ship host_commands.payload or .result.
//
// #665 closed sandboxes.env_vars and stopped there. The SAME secrets ride a
// second column on the SAME page: host_commands.payload is the argv the CP
// hands the host-agent, and for op='sandbox.create' that argv IS the tenant's
// env — the create command carries the whole env map verbatim.
//
// Measured on prod over the last 5000 host_commands rows (2026-08-14 23:30Z,
// covering 27.4 h): 253 rows carry an envVars object and ALL 253 are
// sandbox.create — 100% of creates, 5.1% of all commands. Those payloads
// average 13,625 bytes and reach 33,721.
//
// The 50-row window in overview.json is not "rarely" leaky. Replaying every
// 50-row window across those 5000 rows: 3314 of 4951 windows — 66.9% — contain
// at least one envVars payload, up to 45 of them at once, up to 812,904 bytes
// of env in a single response. A 50-row window spans ~16.4 minutes of fleet
// traffic, and creates arrive faster than that. Point-sampling the current 50
// rows is what makes this look intermittent: one observer measured 1/50 and
// another 0/50 an hour later, and neither number is the exposure.
//
// The key names in those payloads are live credentials, ours and the tenants':
// KORTIX_TOKEN, KORTIX_CLI_TOKEN, KORTIX_SANDBOX_TOKEN (238 rows each, 42-43
// byte values), KORTIX_LLM_API_KEY (130), and 77 distinct third-party secret
// keys belonging to customers — AWS_SECRET_ACCESS_KEY, VERCEL_TOKEN,
// GITHUB_WEBHOOK_SECRET, RESEND_API_KEY, DOTENV_PRIVATE_KEY_PROD, and so on.
//
// `result` goes with it. It is never rendered either, and for
// template.build_from_context it carries buildLogs — 33 of the 5000 rows, up
// to 31,494 bytes of build output, which is exactly where an echoed secret
// ends up.
//
// Neither column is rendered by the only consumer: `payload` and `result` (as
// a row field) appear ZERO times in apps/web/app/admin/admin-app.tsx. The
// commands table draws time/op/compute/host/status/error and nothing else, and
// its build-progress column comes from a templates JOIN, not from payload.
//
// Three endpoints served `SELECT *`/`SELECT c.*` over this table, all three
// polled by an open admin tab: overview.json every 3000 ms, commands.json
// every 5000 ms, stuck.json every 15000 ms.
//
// These tests pin BOTH properties, same as the #665 suite: the secret never
// leaves, and the columns the dashboard does render still do.
//
// Real Postgres; owns its fixtures; cleaned after.

import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from '../test/factories';
import { adminRoute } from './admin';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', SBX = '', HOST = '', TPL = '', CMD = '', CMD_STUCK = '';

// Values that cannot occur by accident anywhere else in the response. Plain
// words with no entropy: a realistic-looking token trips the gitleaks
// pre-commit hook (generic-api-key) on a string that is pure fixture.
const CANARY        = 'this-env-value-must-never-be-served-by-a-list-endpoint';
const CANARY_RESULT = 'this-build-log-must-never-be-served-by-a-list-endpoint';

const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { role: 'admin', orgId: ORG, apiKeyId: null });
  await next();
});
app.route('/a', adminRoute);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  HOST = await makeHost(pg);
  TPL = await makeTemplate(pg);
  SBX = await makeSandbox(pg, { orgId: ORG, templateId: TPL, hostId: HOST });

  // A finished create, shaped exactly as the CP enqueues one: the tenant's env
  // map inside payload.envVars, build output inside result. Newest row in the
  // table, so it lands in the DESC-ordered windows of overview/commands.
  CMD = `cmd_test_leak_${Date.now()}`;
  await pg`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, result, status, error_message, created_at)
           VALUES (${CMD}, ${HOST}, ${SBX}, 'sandbox.create',
                   ${pg.json({ sandboxId: SBX, cpu: 1, envVars: { KORTIX_CLI_TOKEN: CANARY, HOME: '/root' } })},
                   ${pg.json({ ok: true, buildLogs: CANARY_RESULT })},
                   'done', 'boom', now())`;

  // stuck.json's window is ORDER BY created_at ASC over pending/in_progress
  // rows older than 2 minutes. Dated far back so it sorts first regardless of
  // what else is sitting in the dev DB.
  CMD_STUCK = `cmd_test_stuck_${Date.now()}`;
  await pg`INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, created_at)
           VALUES (${CMD_STUCK}, ${HOST}, ${SBX}, 'sandbox.create',
                   ${pg.json({ sandboxId: SBX, envVars: { KORTIX_TOKEN: CANARY } })},
                   'pending', now() - interval '365 days')`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM host_commands WHERE id IN (${CMD}, ${CMD_STUCK})`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${SBX}`;
  await pg`DELETE FROM sandboxes WHERE id = ${SBX}`;
  await pg`DELETE FROM hosts     WHERE id = ${HOST}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

/** The row this suite's command occupies in a list response. */
function rowOf(rows: any[], id = CMD): any {
  const r = rows.find((x) => x.id === id);
  expect(r).toBeDefined();
  return r;
}

dbTest('overview.json does not serve host_commands.payload', async () => {
  const res = await app.request('/a/overview.json');
  expect(res.status).toBe(200);
  const text = await res.text();
  // Assert on the WIRE first: catches the secret arriving under any key at all.
  expect(text).not.toContain(CANARY);
  expect(text).not.toContain(CANARY_RESULT);
  const row = rowOf(JSON.parse(text).commands);
  expect('payload' in row).toBe(false);
  expect('result' in row).toBe(false);
});

dbTest('commands.json does not serve host_commands.payload', async () => {
  const res = await app.request('/a/commands.json');
  expect(res.status).toBe(200);
  const text = await res.text();
  expect(text).not.toContain(CANARY);
  expect(text).not.toContain(CANARY_RESULT);
  const row = rowOf(JSON.parse(text).rows);
  expect('payload' in row).toBe(false);
  expect('result' in row).toBe(false);
});

dbTest('stuck.json does not serve host_commands.payload', async () => {
  const res = await app.request('/a/stuck.json');
  expect(res.status).toBe(200);
  const text = await res.text();
  expect(text).not.toContain(CANARY);
  const row = rowOf(JSON.parse(text), CMD_STUCK);
  expect('payload' in row).toBe(false);
  expect('result' in row).toBe(false);
});

dbTest('the columns the commands table renders are all still there', async () => {
  // Exactly what CommandsTab draws (admin-app.tsx:1604-1624): time, op,
  // compute, host, status, error — plus the build-progress fields, which come
  // from the templates JOIN and must survive the projection change.
  const j: any = await (await app.request('/a/commands.json')).json();
  const row = rowOf(j.rows);
  expect(row.op).toBe('sandbox.create');
  expect(row.sandboxId).toBe(SBX);
  expect(row.hostId).toBe(HOST);
  expect(row.status).toBe('done');
  expect(row.errorMessage).toBe('boom');
  expect(row.createdAt).toBeDefined();
  expect('progressPhase' in row).toBe(true);
  expect('progressIdleS' in row).toBe(true);
});

dbTest('every non-secret host_commands column survives — no silent drift', async () => {
  // The list is derived from the drizzle schema, so this must hold for columns
  // nobody has written yet. Compare against the live table, not a hardcoded set.
  const cols = (await pg!`SELECT column_name FROM information_schema.columns
                           WHERE table_schema = 'public' AND table_name = 'host_commands'`)
    .map((r: any) => r.column_name as string);
  const camel = (s: string) => s.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
  const row = rowOf(await (await app.request('/a/overview.json')).json().then((j: any) => j.commands));
  const served = new Set(Object.keys(row));
  const missing = cols.filter((c) => c !== 'payload' && c !== 'result' && !served.has(camel(c)));
  expect(missing).toEqual([]);
});
