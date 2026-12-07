// The admin LIST endpoints must not ship env_vars.
//
// 2026-08-14: the control plane paged the user three times in 50 minutes
// (handovers 19:12:09, 19:36:40, 20:02:11) because one admin browser tab was
// left open. The tab polls /internal/admin/overview.json every 3000 ms
// (admin-app.tsx:4702). That endpoint did `SELECT * FROM sandboxes … LIMIT 200`,
// and measured on prod the 200-row window serialises to 3218 kB of which
// env_vars is 2791 kB — 86.7%. Twenty polls a minute of a 3.2 MB body is
// ~64 MB/min of allocation, and the CP's normal GC sawtooth already peaked at
// 1.81 GB with a ~30-minute period, so the extra bytes pushed the peak from
// ~1.8 GB through the 3.00 GB handover line. `envVars` appears ZERO times in
// admin-app.tsx — the dashboard never rendered a byte of it.
//
// It was also every tenant's secrets, cross-org, in an operator's browser.
//
// These tests pin BOTH properties: the secret never leaves, and the columns the
// dashboard does render still do. The second half matters as much as the first —
// the column list is derived from the drizzle schema precisely so that a new
// column keeps appearing without anyone remembering to add it here.
//
// Real Postgres; owns its fixtures; cleaned after.

import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeHost, makeSandbox, cleanupOrg } from '../test/factories';
import { adminRoute } from './admin';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '', SBX = '', HOST = '', TPL = '';

// A value that cannot occur by accident anywhere else in the response. Kept as
// plain words with no entropy: a realistic-looking key here trips the
// gitleaks pre-commit hook (generic-api-key) on a value that is pure fixture.
const CANARY = 'this-env-value-must-never-be-served-by-a-list-endpoint';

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
  // env_vars as production writes them, plus a metadata value the panel DOES
  // render — so a fix that simply dropped columns wholesale would fail below.
  await pg`UPDATE sandboxes
              SET env_vars = ${pg.json({ OPENAI_API_KEY: CANARY, HOME: '/root' })},
                  metadata = ${pg.json({ snapshot: 'keep-me' })},
                  internal_ip = '10.9.9.9'
            WHERE id = ${SBX}`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${SBX}`;
  await pg`DELETE FROM sandboxes WHERE id = ${SBX}`;
  await pg`DELETE FROM hosts     WHERE id = ${HOST}`;
  await pg`DELETE FROM templates WHERE id = ${TPL}`;
  await cleanupOrg(pg, ORG);
  await pg.end();
});

/** The row this suite's sandbox occupies in a list response. */
function rowOf(rows: any[]): any {
  const r = rows.find((x) => x.id === SBX);
  expect(r).toBeDefined();
  return r;
}

dbTest('overview.json does not serve env_vars', async () => {
  const res = await app.request('/a/overview.json');
  expect(res.status).toBe(200);
  const text = await res.text();
  // Assert on the WIRE first: catches the secret arriving under any key at all.
  expect(text).not.toContain(CANARY);
  const row = rowOf(JSON.parse(text).sandboxes);
  expect(row.envVars).toBeUndefined();
  expect('envVars' in row).toBe(false);
});

dbTest('sandboxes.json does not serve env_vars', async () => {
  const res = await app.request('/a/sandboxes.json');
  expect(res.status).toBe(200);
  const text = await res.text();
  expect(text).not.toContain(CANARY);
  const row = rowOf(JSON.parse(text).rows);
  expect(row.envVars).toBeUndefined();
  expect('envVars' in row).toBe(false);
});

dbTest('the columns the dashboard renders are all still there', async () => {
  const row = rowOf(await (await app.request('/a/overview.json')).json().then((j: any) => j.sandboxes));
  // A representative column of every kind the panel reads: identity, the
  // scheduler join, state, a number, a nullable string, and a jsonb that is
  // NOT env_vars — jsonb is the type that was over-broadly dropped by the
  // obvious wrong fix ("stop sending jsonb").
  expect(row.id).toBe(SBX);
  expect(row.orgId).toBe(ORG);
  expect(row.state).toBe('running');
  expect(row.ramMb).toBe(512);
  expect(row.internalIp).toBe('10.9.9.9');
  expect(row.metadata).toEqual({ snapshot: 'keep-me' });
  expect(row.createdAt).toBeDefined();
});

dbTest('every non-secret sandbox column survives — no silent drift', async () => {
  // The list is derived from the drizzle schema, so this must hold for columns
  // nobody has written yet. Compare against the live table, not a hardcoded set.
  const cols = (await pg!`SELECT column_name FROM information_schema.columns
                           WHERE table_schema = 'public' AND table_name = 'sandboxes'`)
    .map((r: any) => r.column_name as string);
  const camel = (s: string) => s.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
  const row = rowOf(await (await app.request('/a/overview.json')).json().then((j: any) => j.sandboxes));
  const served = new Set(Object.keys(row));
  // Retired from the schema; the column stays in the table until the
  // drop-retired-volume-engines hand migration removes it.
  const retired = new Set(['env_vars', 'backup_volume_attachment_manifest']);
  const missing = cols.filter((c) => !retired.has(c) && !served.has(camel(c)));
  expect(missing).toEqual([]);
  expect(served.has('envVars')).toBe(false);
});


dbTest('host and template views omit unrelated inventory without losing their selected data', async () => {
  const full = await (await app.request('/a/overview.json')).json() as any;
  const hosts = await (await app.request('/a/overview.json?view=hosts')).json() as any;
  const templates = await (await app.request('/a/overview.json?view=templates')).json() as any;
  expect(hosts.hosts.find((h: any) => h.id === HOST)).toEqual(full.hosts.find((h: any) => h.id === HOST));
  expect(hosts.sandboxes).toEqual([]);
  expect(hosts.templates).toEqual([]);
  expect(hosts.commands).toEqual([]);
  expect(templates.templates.find((t: any) => t.id === TPL)).toEqual(full.templates.find((t: any) => t.id === TPL));
  expect(templates.hosts).toEqual([]);
  expect(templates.sandboxes).toEqual([]);
  expect(templates.commands).toEqual([]);
});
