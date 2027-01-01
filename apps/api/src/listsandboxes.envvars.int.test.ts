import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type { Sql } from 'postgres';
import { z } from 'zod';
import type { AuthCtx } from './auth';
import { sandboxesRoute } from './api/sandboxes';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from './test/factories';

// Synthetic private values are deliberately large enough to expose accidental
// serialization. Assert on actual route responses, never a duplicated query.
const privateEnv = {
  PRIVATE_TEST_TOKEN: 'fixture-private-token-' + 'X'.repeat(24 * 1024),
  PRIVATE_TEST_DSN: 'fixture-private-dsn-' + 'Y'.repeat(8 * 1024),
};
const rowSchema = z.object({
  id: z.string(), orgId: z.string(), state: z.string(), createdAt: z.string(),
  metadata: z.unknown(),
}).passthrough();
const rowsSchema = z.array(rowSchema);
const pageSchema = z.object({
  rows: rowsSchema, total: z.number().int().nonnegative(),
  offset: z.number().int().nonnegative(), has_more: z.boolean(),
});
let pg: Sql | undefined;
let orgId = '', templateId = '', hostId = '', parentId = '', childId = '';
const app = new Hono<{ Variables: { auth: AuthCtx } }>();
app.use('*', async (c, next) => {
  c.set('auth', { orgId, apiKeyId: null, role: 'org', scopes: [] });
  await next();
});
app.route('/v1/sandboxes', sandboxesRoute);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(1);
  orgId = await makeOrg(pg);
  templateId = await makeTemplate(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  parentId = await makeSandbox(pg, { orgId, templateId, hostId });
  childId = await makeSandbox(pg, { orgId, templateId, hostId });
  await pg`UPDATE sandboxes SET env_vars=${pg.json(privateEnv)} WHERE id IN (${parentId},${childId})`;
  await pg`UPDATE sandboxes SET parent_id=${parentId} WHERE id=${childId}`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (${parentId},${childId})`;
  await pg`DELETE FROM sandboxes WHERE org_id=${orgId}`;
  await pg`DELETE FROM templates WHERE id=${templateId}`;
  await pg`DELETE FROM hosts WHERE id=${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

async function responseWithoutPrivateValues(path: string): Promise<unknown> {
  const response = await app.request(path);
  expect(response.status).toBe(200);
  const text = await response.text();
  for (const value of Object.values(privateEnv)) expect(text).not.toContain(value);
  const body: unknown = JSON.parse(text);
  return body;
}

function assertPublicRows(rows: z.infer<typeof rowsSchema>) {
  for (const row of rows) {
    expect(row.orgId).toBe(orgId);
    expect(row.state).toBe('running');
    expect(row).toHaveProperty('metadata');
    expect(row).not.toHaveProperty('envVars');
    expect(row).not.toHaveProperty('env_vars');
  }
}

dbTest('the bare sandbox list preserves both rows without serializing private environment values', async () => {
  const rows = rowsSchema.parse(await responseWithoutPrivateValues('/v1/sandboxes?regions=local'));
  expect(rows.map(row => row.id).sort()).toEqual([parentId, childId].sort());
  assertPublicRows(rows);
});

dbTest('the paginated sandbox response preserves its page contract without private environment values', async () => {
  const page = pageSchema.parse(await responseWithoutPrivateValues('/v1/sandboxes?regions=local&paginated=true'));
  expect(page.rows.map(row => row.id).sort()).toEqual([parentId, childId].sort());
  expect(page.total).toBe(2);
  expect(page.has_more).toBe(false);
  assertPublicRows(page.rows);
});

dbTest('the children endpoint returns only the child and never its private environment values', async () => {
  const rows = rowsSchema.parse(await responseWithoutPrivateValues(`/v1/sandboxes/${parentId}/children`));
  expect(rows.map(row => row.id)).toEqual([childId]);
  expect(rows[0].parentId).toBe(parentId);
  assertPublicRows(rows);
});
