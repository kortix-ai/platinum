// The sandbox list endpoint shipped every sandbox's environment variables.
//
// GET /v1/sandboxes and GET /v1/sandboxes/:id/children both ran `db.select()`
// — SELECT * — over `sandboxes`. That table has an `env_vars` jsonb holding the
// box's environment: customer API keys, tokens, connection strings.
//
// MEASURED ON PROD 2026-08-19, over non-deleted rows:
//
//   avg row       12 kB      max row       133 kB
//   avg env_vars  12 kB      max env_vars   18 kB
//   avg metadata  598 B      max metadata  903 B
//
//   one default page (50 rows) = 683 kB of JSON, 653 kB of it env_vars
//
// So env_vars was 98% of the bytes, and NOTHING CONSUMES IT: the SDK declares
// `envVars` on CreateSandboxOptions, which is an INPUT type, and `SandboxState`
// — what `sandboxes.list()` actually returns — has no such field. It rode along
// because the query selected everything and the column existed.
//
// WHAT IT COST. Call rate the same day: 570 → 2241 per hour over 12 h (4x, every
// one of them a bare call with no ?limit, so every one a 50-row page), bursting
// to 145/min. At 683 kB that burst is 99 MB/min of response buffers. The control
// plane's own [mem] line, during it:
//
//   rss=2.37 GB heapUsed=2.16 GB heapTotal=0.07 GB external=2.11 GB growth=84MB/min
//
// heapTotal 0.07 GB against external 2.11 GB — almost none of it is JS heap,
// which is exactly where serialised response bodies sit. rss crossed the 3.00 GB
// handover line at 01:05:16Z and the CP performed a blue-green handover. That
// mechanism's own message states its limit: "THIS DOES NOT FIX THE LEAK — it
// converts an ungraceful kill into a drained handover. A RISING count here is
// the leak getting worse and is the signal to escalate."
//
// This is #666's defect on a different table — that one stopped the admin list
// endpoints shipping host_commands.payload after 66.9% of polls were measured
// carrying live tokens. Same shape: a list query that selects everything, over a
// table with one sensitive fat column.
//
// Run this file on its own (CI: xargs -n1 bun test).

import { test, expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { readFileSync } from 'fs';
import { join } from 'path';
import { getTableColumns } from 'drizzle-orm';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeTemplate, makeHost, makeOrg, makeSandbox, cleanupOrg } from './test/factories';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '', tplId = '', hostId = '', sbxId = '', childId = '';

const SECRET = { OPENAI_API_KEY: 'sk-live-must-never-appear-in-a-list', DB_URL: 'postgres://u:p@h/db' };

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg);
  tplId = await makeTemplate(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  sbxId = await makeSandbox(pg, { orgId, templateId: tplId, hostId }, { state: 'running' });
  childId = await makeSandbox(pg, { orgId, templateId: tplId, hostId }, { state: 'running' });
  await pg`UPDATE sandboxes SET env_vars = ${pg.json(SECRET)} WHERE id IN (${sbxId}, ${childId})`;
  await pg`UPDATE sandboxes SET parent_id = ${sbxId} WHERE id = ${childId}`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (${sbxId}, ${childId})`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${orgId}`;
  await pg`DELETE FROM templates WHERE id = ${tplId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

// ── the projection itself ───────────────────────────────────────────────────

test('the list projection omits env_vars and NOTHING else', async () => {
  // Both halves matter. Omitting env_vars is the fix; omitting anything else is
  // a silent regression in every list response, which no behavioural test that
  // checks a handful of fields would catch.
  const { sandboxes } = await import('./db/schema');
  const all = Object.keys(getTableColumns(sandboxes));
  const src = readFileSync(join(import.meta.dir, 'api', 'sandboxes.ts'), 'utf8');
  const m = src.match(/export const \{ envVars: \w+, \.\.\.SANDBOX_LIST_COLUMNS \} = getTableColumns\(sandboxes\);/);
  expect(m, 'the list projection is no longer derived from getTableColumns — a hand-written '
    + 'allowlist silently drops any column added later').toBeTruthy();

  const { SANDBOX_LIST_COLUMNS } = await import('./api/sandboxes') as any;
  if (SANDBOX_LIST_COLUMNS) {
    const got = Object.keys(SANDBOX_LIST_COLUMNS);
    expect(got, 'env_vars is back in the list projection').not.toContain('envVars');
    expect(new Set(got)).toEqual(new Set(all.filter((k) => k !== 'envVars')));
  }
});

// ── behaviour, against a real Postgres ──────────────────────────────────────

dbTest('the list query returns no env_vars, but still returns the row', async () => {
  const { db } = await import('./db/client');
  const { sandboxes } = await import('./db/schema');
  const { eq } = await import('drizzle-orm');
  const { getTableColumns: gtc } = await import('drizzle-orm');
  const { envVars: _drop, ...proj } = gtc(sandboxes);

  const [row] = await db.select(proj).from(sandboxes).where(eq(sandboxes.id, sbxId)).limit(1) as any[];
  expect(row, 'the sandbox must still be listed').toBeTruthy();
  expect(Object.keys(row), 'env_vars must not be in a list row').not.toContain('envVars');
  expect(JSON.stringify(row), 'no secret value may survive anywhere in the serialised row')
    .not.toContain('sk-live-must-never-appear-in-a-list');
  // The fields a list actually exists to show are untouched.
  expect(row.id).toBe(sbxId);
  expect(row.state).toBe('running');
  expect(row.orgId).toBe(orgId);
  expect(row).toHaveProperty('metadata');
  expect(row).toHaveProperty('createdAt');
});

dbTest('the row is still readable WITH env_vars when something genuinely needs it', async () => {
  // The column is not being removed — /:id and the boot path still read it.
  // A fix that made env_vars unreachable would break sandbox creation.
  const { db } = await import('./db/client');
  const { sandboxes } = await import('./db/schema');
  const { eq } = await import('drizzle-orm');
  const [row] = await db.select().from(sandboxes).where(eq(sandboxes.id, sbxId)).limit(1) as any[];
  expect(row.envVars, 'the column itself must still be selectable').toMatchObject(SECRET);
});

dbTest('the payload actually got smaller — this is the whole point', async () => {
  // Guards against a "fix" that omits the column from the type but still ships
  // the bytes. Prod ratio was 653/683 = 96% of the page.
  const { db } = await import('./db/client');
  const { sandboxes } = await import('./db/schema');
  const { eq, getTableColumns: gtc } = await import('drizzle-orm');
  const { envVars: _drop, ...proj } = gtc(sandboxes);

  const [full] = await db.select().from(sandboxes).where(eq(sandboxes.id, sbxId)).limit(1) as any[];
  const [lean] = await db.select(proj).from(sandboxes).where(eq(sandboxes.id, sbxId)).limit(1) as any[];
  const fullBytes = JSON.stringify(full).length;
  const leanBytes = JSON.stringify(lean).length;
  expect(leanBytes, 'the lean row must be strictly smaller').toBeLessThan(fullBytes);
  expect(leanBytes).toBeLessThan(fullBytes - JSON.stringify(SECRET).length + 20);
});

// ── source contract ─────────────────────────────────────────────────────────
//
// Every behavioural test above passes if someone re-adds a bare db.select() to
// EITHER list handler, because they assert on a query they build themselves.
// Pin the call sites.

test('both list handlers use the lean projection — not a bare SELECT *', () => {
  const src = readFileSync(join(import.meta.dir, 'api', 'sandboxes.ts'), 'utf8')
    .split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');

  // GET /v1/sandboxes
  expect(src, 'the sandbox list is back to SELECT * — it would ship env_vars again')
    .toContain('db.select(SANDBOX_LIST_COLUMNS).from(sandboxes).where(where)');

  // GET /v1/sandboxes/:id/children — same rows, same exposure
  const kids = src.indexOf(".get('/:id/children'");
  expect(kids, 'the children route is gone').toBeGreaterThan(-1);
  const body = src.slice(kids, kids + 700);
  expect(body, 'the children list is back to SELECT * — it lists the same rows as the flat list')
    .toContain('db.select(SANDBOX_LIST_COLUMNS).from(sandboxes)');
});

test('no list path over `sandboxes` selects every column', () => {
  // The general form: catch a THIRD list endpoint added later with SELECT *.
  // Single-row reads (.limit(1)) are fine and deliberately excluded — /:id is
  // allowed to return env_vars.
  const src = readFileSync(join(import.meta.dir, 'api', 'sandboxes.ts'), 'utf8')
    .split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
  const offenders: string[] = [];
  const re = /db\.select\(\)\.from\(sandboxes\)([\s\S]{0,400}?);/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    const tail = m[1];
    if (!/\.limit\(1\)/.test(tail) && /\.offset\(/.test(tail)) offenders.push(tail.slice(0, 90));
  }
  expect(offenders, 'a paginated SELECT * over sandboxes ships env_vars to the client').toEqual([]);
});
