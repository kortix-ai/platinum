// Integration tests for the sandbox parent/child tree, against a REAL Postgres.
//
// The feature is one nullable self-referencing column, so the things worth
// pinning are not "does a column exist" but the invariants that make it safe to
// hand an agent the CLI inside a sandbox and let it spawn its own subtree:
//
//   1. NULL parent_id means root — the default, and what every pre-existing row
//      keeps after the migration (no backfill, nothing reshaped).
//   2. Children are found by an org-scoped lookup, so one tenant's tree can
//      never contain or reveal another's row.
//   3. Soft-deleted children stop counting, or a parent could never be deleted
//      after its children were.
//   4. A hard-deleted parent ORPHANS its children (ON DELETE SET NULL); it must
//      never cascade live compute away. This is the one destructive-by-accident
//      path the FK could have had, so it is asserted directly.
//
// Every row created here is torn down in afterAll. Nothing reads ambient rows —
// the dev CP shares this database.

import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type { AuthCtx } from '../auth';
import { sandboxesRoute } from './sandboxes';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from '../test/factories';

let pg: ReturnType<typeof postgres> | null = null;
let orgA = '', orgB = '', tplA = '';
const app = new Hono<{ Variables: { auth: AuthCtx } }>();
app.use('*', async (c, next) => {
  c.set('auth', { orgId: orgA, apiKeyId: null, role: 'org', scopes: [] });
  await next();
});
app.route('/v1/sandboxes', sandboxesRoute);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgA = await makeOrg(pg);
  orgB = await makeOrg(pg);
  tplA = await makeTemplate(pg);   // templates in this factory are global (no org)
});

afterAll(async () => {
  if (!pg) return;
  // Children first: the FK is ON DELETE SET NULL, but tearing down in tree
  // order keeps the intent obvious and survives a future switch to RESTRICT.
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id IN (${orgA}, ${orgB}))`;
  await pg`DELETE FROM sandboxes WHERE org_id IN (${orgA}, ${orgB}) AND parent_id IS NOT NULL`;
  await pg`DELETE FROM sandboxes WHERE org_id IN (${orgA}, ${orgB})`;
  await pg`DELETE FROM templates WHERE id = ${tplA}`;
  await cleanupOrg(pg, orgA);
  await cleanupOrg(pg, orgB);
  await pg.end();
});

// The children query the API runs, kept in ONE place so every case below
// exercises the same predicate the route does (org-scoped, live rows only).
const liveChildren = (p: NonNullable<typeof pg>, orgId: string, parentId: string) =>
  p`SELECT id FROM sandboxes WHERE parent_id = ${parentId} AND org_id = ${orgId} AND deleted_at IS NULL`;

dbTest('a sandbox with no parent_id is a root', async () => {
  const root = await makeSandbox(pg!, { orgId: orgA, templateId: tplA });
  const [row] = await pg!`SELECT parent_id FROM sandboxes WHERE id = ${root}`;
  expect(row.parent_id).toBeNull();
});

dbTest('children are listed under their parent, and the parent is not in its own list', async () => {
  const parent = await makeSandbox(pg!, { orgId: orgA, templateId: tplA });
  const c1 = await makeSandbox(pg!, { orgId: orgA, templateId: tplA });
  const c2 = await makeSandbox(pg!, { orgId: orgA, templateId: tplA });
  await pg!`UPDATE sandboxes SET parent_id = ${parent} WHERE id IN (${c1}, ${c2})`;

  const kids = await liveChildren(pg!, orgA, parent);
  expect(kids.map((r: any) => r.id).sort()).toEqual([c1, c2].sort());
  expect(kids.map((r: any) => r.id)).not.toContain(parent);
});

dbTest('child pages do not duplicate or skip tied rows during lifecycle updates', async () => {
  const parent = await makeSandbox(pg!, { orgId: orgA, templateId: tplA });
  const prefix = `${parent}_page_`;
  await pg!`INSERT INTO sandboxes (id, org_id, template_id, state, cpu, ram_mb, disk_gb, parent_id, created_at)
           SELECT ${prefix} || lpad(g::text, 3, '0'), ${orgA}, ${tplA}, 'archived', 1, 512, 2,
                  ${parent}, '2026-01-01T00:00:00Z'::timestamptz
             FROM generate_series(1, 80) g`;
  const expected = Array.from({ length: 80 }, (_, i) => `${prefix}${String(80 - i).padStart(3, '0')}`);
  const seen: string[] = [];
  for (let offset = 0; offset < 84; offset += 7) {
    const response = await app.request(`/v1/sandboxes/${parent}/children?limit=7&offset=${offset}`);
    expect(response.status).toBe(200);
    const rows = await response.json() as Array<{ id: string }>;
    seen.push(...rows.map(row => row.id));
    const flat = await app.request(`/v1/sandboxes?parent_id=${parent}&limit=7&offset=${offset}&paginated=true`);
    expect(flat.status).toBe(200);
    const page = await flat.json() as { rows: Array<{ id: string }>; total: number };
    expect(page.rows.map(row => row.id)).toEqual(rows.map(row => row.id));
    expect(page.total).toBe(80);
    // A state transition cannot change membership or the creation-time order.
    // It does move an indexed heap tuple: physical tie order is not a cursor.
    if (rows.length) {
      await pg!`UPDATE sandboxes SET state = CASE WHEN state = 'archived' THEN 'running' ELSE 'archived' END
                 WHERE id = ${rows[0].id} AND org_id = ${orgA} AND parent_id = ${parent}`;
    }
  }
  expect(seen).toEqual(expected);
});

dbTest('a tree never spans orgs: org B cannot see org A children', async () => {
  const parent = await makeSandbox(pg!, { orgId: orgA, templateId: tplA });
  const child  = await makeSandbox(pg!, { orgId: orgA, templateId: tplA });
  await pg!`UPDATE sandboxes SET parent_id = ${parent} WHERE id = ${child}`;

  // Same parent id, wrong org — the org-scoped predicate must yield nothing,
  // which is what makes "list my children" safe to expose to a tenant.
  const asOrgB = await liveChildren(pg!, orgB, parent);
  expect(asOrgB.length).toBe(0);
});

dbTest('a soft-deleted child stops blocking its parent delete', async () => {
  const parent = await makeSandbox(pg!, { orgId: orgA, templateId: tplA });
  const child  = await makeSandbox(pg!, { orgId: orgA, templateId: tplA });
  await pg!`UPDATE sandboxes SET parent_id = ${parent} WHERE id = ${child}`;
  expect((await liveChildren(pg!, orgA, parent)).length).toBe(1);   // guard blocks

  await pg!`UPDATE sandboxes SET deleted_at = now() WHERE id = ${child}`;
  expect((await liveChildren(pg!, orgA, parent)).length).toBe(0);   // guard clears
});

dbTest('hard-deleting a parent ORPHANS its children, never deletes them', async () => {
  const parent = await makeSandbox(pg!, { orgId: orgA, templateId: tplA });
  const child  = await makeSandbox(pg!, { orgId: orgA, templateId: tplA });
  await pg!`UPDATE sandboxes SET parent_id = ${parent} WHERE id = ${child}`;

  await pg!`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${parent}`;
  await pg!`DELETE FROM sandboxes WHERE id = ${parent}`;

  // The child must SURVIVE (still running compute someone is using) and simply
  // become a root. A cascade here would destroy live sandboxes as a side effect
  // of removing a grouping row.
  const [row] = await pg!`SELECT id, parent_id, deleted_at FROM sandboxes WHERE id = ${child}`;
  expect(row).toBeDefined();
  expect(row.parent_id).toBeNull();
  expect(row.deleted_at).toBeNull();
});

dbTest('parent_id must reference a real sandbox (FK is enforced)', async () => {
  const orphan = await makeSandbox(pg!, { orgId: orgA, templateId: tplA });
  let threw = false;
  try {
    await pg!`UPDATE sandboxes SET parent_id = 'sbx_does_not_exist' WHERE id = ${orphan}`;
  } catch { threw = true; }
  expect(threw).toBe(true);
});
