import { dirname, join } from 'node:path';
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import { NoopLogger } from 'drizzle-orm/logger';
import type { Logger } from 'drizzle-orm/logger';
import type { Sql } from 'postgres';
import { z } from 'zod';
import type { AuthCtx } from './auth';
import { sandboxesRoute } from './api/sandboxes';
import { url } from './db/client';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeOrg, makeSandbox, makeTemplate } from './test/factories';

const pageSchema = z.object({
  rows: z.array(z.object({ id: z.string() })),
  total: z.number().int().nonnegative(),
  has_more: z.boolean(),
});
let pg: Sql | undefined;
let orgId = '', templateId = '', sandboxId = '';
let armed = false, injections = 0;
let operation: 'delete' | 'insert' = 'delete';
const loggerPrototype: Logger = NoopLogger.prototype;
const originalLog = loggerPrototype.logQuery;

// The logger changes only timing: both the route and the independent writer
// execute real SQL. The synchronous child commits between two of the route's
// statements, without sleeps, shared-table locks or mocked query results.
//
// Deletion: after the page statement executes but before its reply resolves.
// A route counting outside that snapshot would answer total 0 for a page of 1. Insertion: before the count of an empty page (that one keeps its
// repeatable-read transaction, so the count shares the page's snapshot).
const writer = `import postgres from 'postgres';
import { z } from 'zod';
const env=z.object({DATABASE_URL:z.string().min(1),PAGINATION_TEST_ID:z.string().min(1),PAGINATION_TEST_DELETE:z.enum(['0','1'])}).parse(process.env);
const pg=postgres(env.DATABASE_URL,{max:1,connect_timeout:5});
await pg\`UPDATE sandboxes SET deleted_at=CASE WHEN \${env.PAGINATION_TEST_DELETE==='1'} THEN now() ELSE NULL END WHERE id=\${env.PAGINATION_TEST_ID}\`;
await pg.end();`;

function concurrentWrite() {
  const child = Bun.spawnSync({
    cmd: [process.execPath, '-e', writer],
    env: { ...process.env, DATABASE_URL: url, PAGINATION_TEST_ID: sandboxId, PAGINATION_TEST_DELETE: operation === 'delete' ? '1' : '0' },
    stdout: 'pipe', stderr: 'pipe',
  });
  if (child.exitCode !== 0) throw new Error(`Concurrent pagination fixture writer exited ${child.exitCode}`);
  injections++;
}
let Query: any, originalHandle: any;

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
  sandboxId = await makeSandbox(pg, { orgId, templateId });
  // Delete AFTER PostgreSQL has captured the rows/total, but BEFORE the
  // request receives its page reply. No post-page statement is needed now.
  ({ Query } = await import(join(dirname(Bun.resolveSync('postgres', import.meta.dir)), 'query.js')));
  originalHandle = Query.prototype.handle;
  Query.prototype.handle = function(this: any) {
    if (!this.executed && armed && operation === 'delete' &&
        String(this.strings).includes('SELECT id FROM sandboxes WHERE')) {
      const resolve = this.resolve;
      this.resolve = (result: unknown) => {
        if (injections === 0) concurrentWrite();
        resolve(result);
      };
    }
    return originalHandle.call(this);
  };
  loggerPrototype.logQuery = function(query, params) {
    const isCount = /^select\s+count\(\*\)/i.test(query) && /\bfrom\s+"?sandboxes"?\b/i.test(query);
    const due = operation === 'insert' && isCount;
    if (armed && injections === 0 && due) {
      concurrentWrite();
    }
    originalLog.call(this, query, params);
  };
});

afterAll(async () => {
  armed = false;
  loggerPrototype.logQuery = originalLog;
  if (Query) Query.prototype.handle = originalHandle;
  if (!pg) return;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id=${sandboxId}`;
  await pg`DELETE FROM sandboxes WHERE id=${sandboxId}`;
  await pg`DELETE FROM templates WHERE id=${templateId}`;
  await cleanupOrg(pg, orgId);
  await pg.end();
});

async function racedPage(action: 'delete' | 'insert', offset = 0) {
  if (!pg) throw new Error('Integration fixture is unavailable');
  operation = action;
  await pg`UPDATE sandboxes SET deleted_at=${action === 'delete' ? null : new Date()} WHERE id=${sandboxId}`;
  injections = 0;
  armed = true;
  try {
    const response = await app.request(`/v1/sandboxes?paginated=true&regions=local&limit=200&offset=${offset}`);
    expect(response.status).toBe(200);
    expect(injections).toBe(1);
    const [{ deleted }] = await pg<{ deleted: boolean }[]>`SELECT deleted_at IS NOT NULL AS deleted FROM sandboxes WHERE id=${sandboxId}`;
    expect(deleted).toBe(action === 'delete');
    return pageSchema.parse(await response.json());
  } finally {
    armed = false;
  }
}

dbTest('a concurrent deletion cannot lower the total below the returned sandbox page', async () => {
  const page = await racedPage('delete');
  expect(page.rows.map(row => row.id)).toEqual([sandboxId]);
  expect(page.total).toBe(1);
  expect(page.has_more).toBe(false);
});

// An empty FIRST page proves total 0 in the page statement's own snapshot and
// reads nothing else; the empty page that still counts in a statement of its
// own is one past the end, so that is where the insertion races.
dbTest('a concurrent insertion cannot turn an empty snapshot into a phantom next page', async () => {
  const page = await racedPage('insert', 1);
  expect(page.rows).toEqual([]);
  expect(page.total).toBe(0);
  expect(page.has_more).toBe(false);
});
