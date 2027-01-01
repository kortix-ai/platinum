import { afterEach, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';
import type { AuthCtx } from '../auth';
import { PgDialect } from 'drizzle-orm/pg-core';

let reads = 0;
let enabled = true;
const queries: string[] = [];
mock.module('../config', () => ({ cfgBool: () => enabled }));
const execute = async (query: Parameters<PgDialect['sqlToQuery']>[0]) => {
  const text = new PgDialect().sqlToQuery(query).sql;
  queries.push(text);
  if (text.startsWith('SET LOCAL')) return [];
  reads++;
  return [{ cause: 'unattributed', hard_deleted: true, had_backup: true, count: '2' }];
};
mock.module('../db/client', () => ({ db: { transaction: async (run: (tx: { execute: typeof execute }) => unknown) => run({ execute }) } }));
const { adminDeletionDiagnosticsRoute } = await import('./adminDeletionDiagnostics');
function caller(auth?: AuthCtx) {
  const app = new Hono<{ Variables: { auth: AuthCtx | undefined } }>();
  app.use('*', async (c, next) => { c.set('auth', auth); await next(); });
  return app.route('/internal/admin', adminDeletionDiagnosticsRoute);
}
afterEach(() => { enabled = true; reads = 0; queries.length = 0; });

test('only an admin can read diagnostics; rejected callers never read the ledger', async () => {
  const callers: Array<AuthCtx | undefined> = [undefined,
    { role: 'org', orgId: 'private-org', orgRole: 'owner', apiKeyId: null },
    { role: 'host', hostId: 'private-host', orgId: 'private-org', apiKeyId: 'private-key' },
    { role: 'cache', orgId: 'private-org', apiKeyId: 'private-key' }];
  for (const auth of callers) expect((await caller(auth).request('/internal/admin/deletion-diagnostics.json')).status).toBe(403);
  expect(reads).toBe(0);
});

test('flag off returns 404 without a database read, including for admins', async () => {
  enabled = false;
  expect((await caller({ role: 'admin', orgId: 'org_test', apiKeyId: null }).request('/internal/admin/deletion-diagnostics.json')).status).toBe(404);
  expect(reads).toBe(0);
});

test('admin receives only aggregate counts for fixed windows with bounded ledger sampling', async () => {
  for (const hours of ['1', '24', '168']) {
    const response = await caller({ role: 'admin', orgId: 'org_test', apiKeyId: null }).request(`/internal/admin/deletion-diagnostics.json?hours=${hours}`);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ hours: Number(hours), sample_limit: 1000, truncated: false,
      attribution: 'statement_shape_only', groups: [{ cause: 'unattributed', hard_deleted: true, had_backup: true, count: '2' }] });
  }
  expect(reads).toBe(3);
  expect(queries.filter((query) => !query.startsWith('SET LOCAL')).every((query) => query.includes('LIMIT 1000'))).toBe(true);
  expect(queries.filter((query) => query === "SET LOCAL statement_timeout = '2s'")).toHaveLength(3);
  expect(queries.filter((query) => query === 'SET LOCAL transaction_read_only = on')).toHaveLength(3);
});

test('invalid windows are refused before reading customer data', async () => {
  for (const hours of ['0', '169', '1.5', 'Infinity', '1 OR 1=1', '']) {
    expect((await caller({ role: 'admin', orgId: 'org_test', apiKeyId: null }).request(`/internal/admin/deletion-diagnostics.json?hours=${encodeURIComponent(hours)}`)).status).toBe(400);
  }
  expect(reads).toBe(0);
});
