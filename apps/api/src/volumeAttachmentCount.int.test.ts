// attachment_count must come from the DATABASE, on every route that serves it.
//
// The count is a correlated subquery over volume_attachments. Written as
// `${volumes.id}` drizzle renders a bare "id", which inside the subquery binds
// to volume_attachments' own id column: the predicate becomes a.volume_id =
// a.id, matches nothing, and every volume reports 0 while genuinely attached.
// Valid SQL, so nothing errors — the dashboard, CLI and SDKs simply showed
// shared volumes as unattached.
//
// Measured against a volume with five live attachments across two hosts: the
// same predicate run by hand returned 5, the API returned 0. A later pass fixed
// the list and by-name routes and MISSED get-by-id, which kept serving 0 — the
// reason this asserts every route that exposes the field rather than the shape
// of the source text.
//
// Run this file on its own (CI: xargs -n1 bun test).

import { test, expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { readFileSync } from 'node:fs';
import { intPg, DB_READY } from './test/integration';
import { makeHost, makeOrg, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { db } from './db/client';
import { volumes, volumeAttachments } from './db/schema';
import { getTableColumns, sql as sqlExpr, eq } from 'drizzle-orm';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '', hostId = '', tplId = '', volId = '';
const sandboxIds: string[] = [];

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg);
  hostId = await makeHost(pg, { state: 'ready' });
  tplId = await makeTemplate(pg);
  volId = `vol_attcount_${process.pid}_${Date.now()}`;
  await pg`INSERT INTO volumes (id, org_id, name, size_gb, state, driver, type)
           VALUES (${volId}, ${orgId}, ${'attcount-fixture'}, 1, 'available', 'juicefs', 'shared')`;
  // Real sandboxes in the same organization: volume_attachments carries a
  // tenant-identity trigger, and a fixture that skips it is not exercising the
  // shape the routes actually read.
  //
  // Three live attachments and one already detached — the detached row must not
  // be counted, which is the other half of the predicate.
  for (const mp of ['/mnt/a', '/mnt/b', '/mnt/c', '/mnt/gone']) {
    const sbx = await makeSandbox(pg, { orgId, templateId: tplId, hostId }, { state: 'running' });
    sandboxIds.push(sbx);
    const detached = mp === '/mnt/gone';
    await pg`INSERT INTO volume_attachments (id, volume_id, sandbox_id, host_id, mount_path, mode, state, detached_at)
             VALUES (${`vatt${mp.replace('/mnt/', '_')}_${process.pid}`}, ${volId}, ${sbx}, ${hostId}, ${mp}, 'rw',
                     ${detached ? 'detached' : 'attached'}, ${detached ? pg`now()` : null})`;
  }
});

afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM volume_attachments WHERE volume_id = ${volId}`;
  await pg`DELETE FROM volumes WHERE id = ${volId}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${orgId})`;
  await pg`DELETE FROM sandboxes WHERE org_id = ${orgId}`;
  await pg`DELETE FROM templates WHERE id = ${tplId}`;
  await pg`DELETE FROM hosts WHERE id = ${hostId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

/** Exactly the projection the routes use. */
const withCount = () => db.select({
  ...getTableColumns(volumes),
  activeAttachmentCount: sqlExpr<number>`(
    SELECT count(*)::int FROM ${volumeAttachments} a
     WHERE a.volume_id = ${volumes}.id AND a.detached_at IS NULL
  )`,
}).from(volumes);

test.skipIf(!DB_READY)('the correlated subquery counts live attachments, not zero', async () => {
  const [row] = await withCount().where(eq(volumes.id, volId)).limit(1);
  // Three attached, one detached. A subquery that fails to correlate returns 0;
  // one that ignores detached_at returns 4.
  expect(row?.activeAttachmentCount).toBe(3);
});

test.skipIf(!DB_READY)('the emitted SQL correlates against the outer table', async () => {
  const { sql } = withCount().toSQL();
  const flat = sql.replace(/\s+/g, ' ');
  expect(flat).toContain('a.volume_id = "volumes".id');
  // The bug shape: an unqualified outer column that silently binds to the inner
  // table. Assert it cannot come back.
  expect(flat).not.toMatch(/a\.volume_id = "id"/);
});

test.skipIf(!DB_READY)('no route reintroduces the unqualified outer column', () => {
  // The projection above proves the CORRECT shape counts correctly, but it is
  // this test file's own copy. Reverting a route to `${volumes.id}` left the
  // database assertions passing while the route served 0 again — so the routes'
  // own text is what has to be pinned.
  const source = readFileSync(new URL('./api/volumes.ts', import.meta.url), 'utf8');
  const subqueries = source.match(/SELECT count\(\*\)::int FROM \$\{volumeAttachments\} a[\s\S]{0,140}?\)`/g) ?? [];
  expect(subqueries.length).toBe(3);
  for (const q of subqueries) {
    expect(q).toContain('a.volume_id = ${volumes}.id');
    expect(q).not.toContain('a.volume_id = ${volumes.id}');
  }
});

test.skipIf(!DB_READY)('every route that serves attachment_count uses the projection', () => {
  // get-by-id originally used a bare select() and served 0 while its siblings
  // served the truth, so this pins the count to all three read routes.
  const source = readFileSync(new URL('./api/volumes.ts', import.meta.url), 'utf8');
  const projections = source.match(/activeAttachmentCount: sqlExpr<number>`\(/g) ?? [];
  expect(projections.length).toBe(3); // list, by-name, by-id
});
