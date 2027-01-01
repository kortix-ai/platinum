import { afterAll, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';
import postgres from 'postgres';
import { z } from 'zod';
import { drizzle } from 'drizzle-orm/postgres-js';
import type { AuthCtx } from '../auth';

// Explicit disposable local DB only; never use an environment's ledger.
const url = process.env.DIAGNOSTICS_TEST_DATABASE_URL;
if (url && !/^postgres:\/\/[^/]+@(localhost|127\.0\.0\.1)(:\d+)?\/platinum_test$/.test(url)) {
  throw new Error('DIAGNOSTICS_TEST_DATABASE_URL must name local platinum_test');
}
const client = postgres(url ?? 'postgres://localhost:9/platinum_test', { max: 1 });
mock.module('../config', () => ({ cfgBool: () => true }));
mock.module('../db/client', () => ({ db: drizzle(client) }));
const { adminDeletionDiagnosticsRoute } = await import('./adminDeletionDiagnostics');
const app = new Hono<{ Variables: { auth: AuthCtx } }>();
app.use('*', async (c, next) => { c.set('auth', { role: 'admin', orgId: 'org_test', apiKeyId: null }); await next(); });
app.route('/internal/admin', adminDeletionDiagnosticsRoute);
afterAll(() => client.end());

test.skipIf(!url)('SQL classifies ledger statements, never returns private evidence, and enforces time and sample bounds', async () => {
  await client`CREATE TEMP TABLE sandbox_deletions (id serial, recorded_at timestamptz DEFAULT now(), hard_deleted boolean, had_backup boolean, query text)`;
  const statements = [
    [false, 'UPDATE sandboxes SET deleted_at = now()'],
    [true, `\n DELETE FROM "sandboxes" WHERE state = 'failed-start' AND backup_s3_key IS NULL RETURNING id`],
    [true, `DELETE FROM "sandboxes" WHERE id IN (SELECT id FROM "sandboxes" s WHERE s.state = 'failed-start' AND stopped_at < now() OR id NOT IN (SELECT id FROM sandboxes LIMIT 200))`],
    [true, `DELETE FROM "sandboxes" WHERE id IN (SELECT id FROM sandboxes) AND deleted_at < NOW() - make_interval(days => 30)`],
    [true, `DELETE FROM sandboxes WHERE id = ANY($1) AND org_id = 'private-org' AND deleted_at IS NOT NULL`],
    [true, `DELETE FROM sandboxes WHERE id = 'private-sandbox' /* s3://private/key owner@example.com */`],
  ] as const;
  for (const [hard, query] of statements) await client`INSERT INTO sandbox_deletions (hard_deleted, had_backup, query) VALUES (${hard}, true, ${query})`;
  await client`INSERT INTO sandbox_deletions (recorded_at, hard_deleted, had_backup, query) VALUES (now() - interval '2 hours', true, false, 'private-old')`;
  const response = await app.request('/internal/admin/deletion-diagnostics.json?hours=1');
  expect(response.status).toBe(200);
  const body = z.object({ groups: z.array(z.object({ cause: z.string(), count: z.string(), had_backup: z.boolean() })) }).parse(await response.json());
  expect(body.groups.map((row: { cause: string }) => row.cause).sort()).toEqual([
    'soft_delete', 'failed_start_ttl_candidate', 'failed_start_retention_candidate', 'tombstone_retention_candidate', 'org_erasure_candidate', 'unattributed',
  ].sort());
  expect(body.groups.every((row: { count: string; had_backup: boolean }) => row.count === '1' && row.had_backup)).toBe(true);
  expect(JSON.stringify(body)).not.toMatch(/private|owner@|s3:\/\/|DELETE|UPDATE/);
  await client`INSERT INTO sandbox_deletions (hard_deleted, had_backup, query) SELECT true, false, 'unknown' FROM generate_series(1, 1001)`;
  const bounded = z.object({ truncated: z.boolean(), groups: z.array(z.unknown()) }).parse(await (await app.request('/internal/admin/deletion-diagnostics.json?hours=24')).json());
  expect(bounded.truncated).toBe(true);
  expect(bounded.groups).toEqual([{ cause: 'unattributed', hard_deleted: true, had_backup: false, count: '1000' }]);
});
