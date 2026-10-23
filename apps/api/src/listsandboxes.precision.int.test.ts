import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import type { Sql } from 'postgres';
import { z } from 'zod';
import type { AuthCtx } from './auth';
import { sandboxesRoute } from './api/sandboxes';
import { mergeRows } from './regionFanout';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeOrg, makeSandbox, makeTemplate } from './test/factories';

const rowSchema = z.object({
  id: z.string(), createdAt: z.string(), state: z.string(),
  metadata: z.object({ identity: z.string(), revision: z.number() }),
});
const pageSchema = z.object({
  rows: z.array(rowSchema), total: z.number().int(), has_more: z.boolean(),
});
let pg: Sql | undefined;
let orgId = '', foreignOrg = '', templateId = '';
const prefix = `sbx_precision_${crypto.randomUUID().replaceAll('-', '')}`;
// IDs deliberately oppose native creation order. Millisecond truncation must
// not turn these distinct PostgreSQL timestamps into an ID-sorted tie.
const newer = `${prefix}_a`, older = `${prefix}_z`, parent = `${prefix}_parent`;
const deleted = `${prefix}_deleted`, foreign = `${prefix}_foreign`;
const ids = [newer, older, parent, deleted, foreign];
const expected = [newer, older, parent];
const timestamps = [
  '2026-10-23T12:00:00.123002Z', '2026-10-23T12:00:00.123001Z',
  '2026-10-23T12:00:00.122999Z', '2026-10-23T12:00:00.123003Z',
  '2026-10-23T12:00:00.123004Z',
];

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
  foreignOrg = await makeOrg(pg);
  templateId = await makeTemplate(pg);
  for (const [index, id] of ids.entries()) {
    await makeSandbox(pg, { orgId: id === foreign ? foreignOrg : orgId, templateId }, { id });
    // Bind as text first: the driver's inferred timestamptz serializer otherwise
    // converts the string through Date and destroys the precision being tested.
    await pg`UPDATE sandboxes SET created_at=${timestamps[index]}::text::timestamptz,
      metadata=${pg.json({ identity: id, revision: 0 })}, deleted_at=${id === deleted ? new Date() : null}
      WHERE id=${id}`;
  }
  await pg`UPDATE sandboxes SET parent_id=${parent} WHERE id IN (${newer},${older})`;
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN ${pg(ids)}`;
  await pg`UPDATE sandboxes SET parent_id=NULL WHERE id IN ${pg(ids)}`;
  await pg`DELETE FROM sandboxes WHERE id IN ${pg(ids)}`;
  await pg`DELETE FROM templates WHERE id=${templateId}`;
  await cleanupOrg(pg, orgId);
  await cleanupOrg(pg, foreignOrg);
  await pg.end();
});

async function readPage(limit: number, suffix = '') {
  const response = await app.request(`/v1/sandboxes?regions=local&paginated=true&limit=${limit}${suffix}`);
  expect(response.status).toBe(200);
  const page = pageSchema.parse(await response.json());
  expect(page.rows.every(row => row.metadata.identity === row.id)).toBe(true);
  return page;
}

dbTest('flat inventory preserves native UTC creation precision and tenant/deletion boundaries', async () => {
  const page = await readPage(200);
  expect(page.rows.map(row => row.id)).toEqual(expected);
  expect(page.rows.map(row => row.createdAt)).toEqual(timestamps.slice(0, 3));
  expect(page.total).toBe(3);
  expect(page.has_more).toBe(false);
  const response = await app.request('/v1/sandboxes?regions=local&limit=200');
  expect(response.status).toBe(200);
  expect(z.array(rowSchema).parse(await response.json()).map(row => row.createdAt)).toEqual(timestamps.slice(0, 3));
});

dbTest('expanding regional prefixes do not duplicate fixed members after acknowledged state and metadata writes', async () => {
  if (!pg) throw new Error('Integration fixture is unavailable');
  for (const limit of [1, 2]) {
    const seen: string[] = [];
    for (let offset = 0; offset < expected.length; offset += limit) {
      const revision = offset + limit;
      const state = offset % 2 === 0 ? 'stopped' : 'running';
      const updated = await pg`UPDATE sandboxes SET state=${state}
        WHERE id=${newer} AND org_id=${orgId} RETURNING id,state`;
      expect(updated.map(row => row.id)).toEqual([newer]);
      expect(updated[0].state).toBe(state);
      const metadata = await pg`UPDATE sandboxes
        SET metadata=jsonb_set(metadata,'{revision}',to_jsonb(${revision}::int))
        WHERE id=${newer} AND org_id=${orgId} RETURNING id,metadata`;
      expect(metadata.map(row => row.id)).toEqual([newer]);
      expect(metadata[0].metadata.revision).toBe(revision);
      const local = await readPage(offset + limit);
      expect(local.total).toBe(expected.length);
      // Exercise the production regional merge on actual route/DB prefixes.
      // An empty peer is enough to expose truncation: the prefix is re-sorted
      // before the global offset applies, even when no remote row is inserted.
      const merged = mergeRows(local.rows, [{ region: 'us-east', ok: true, rows: [] }], { sortKey: 'createdAt' });
      seen.push(...merged.rows.slice(offset, offset + limit).map(row => row.id));
    }
    expect(seen).toEqual(expected);
  }
  const running = await readPage(200, '&state=running');
  expect(running.rows.map(row => row.id)).toEqual([older, parent]);
  expect(running.total).toBe(running.rows.length);
  expect(running.has_more).toBe(false);
});

dbTest('both child inventory forms retain the same native creation precision', async () => {
  const page = await readPage(200, `&parent_id=${parent}`);
  expect(page.rows.map(row => row.id)).toEqual([newer, older]);
  expect(page.rows.map(row => row.createdAt)).toEqual(timestamps.slice(0, 2));
  expect(page.total).toBe(2);
  const response = await app.request(`/v1/sandboxes/${parent}/children`);
  expect(response.status).toBe(200);
  expect(z.array(rowSchema).parse(await response.json()).map(row => row.createdAt)).toEqual(timestamps.slice(0, 2));
});
