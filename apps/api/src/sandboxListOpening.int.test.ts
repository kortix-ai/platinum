// Real authentication and real PostgreSQL: this opening must overlap the org
// tombstone read, not merely shorten a mocked route or expose an unauthorized page.
import { beforeAll, afterAll, expect } from 'bun:test';
import { NoopLogger, type Logger } from 'drizzle-orm/logger';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { sha256Hex } from './crypto';
import { authenticateRequest } from './auth';
import { __clearAuthCacheForTests } from './authCache';
import { _resetOrgTombstoneCache } from './orgTombstone';
import { sandboxesRoute } from './api/sandboxes';
import { roundTrips } from './test/roundTrips';
let pg: ReturnType<typeof intPg>, org = '', foreign = '', tpl = '', id = '', other = '', pooled = '';
const pub = 'listopen' + crypto.randomUUID().replaceAll('-', '');
const token = `pt_live_${pub}_${'x'.repeat(32)}`;
const keyId = `key_${pub}`;
const app = new Hono();
app.use('*', async (c, next) => {
  const auth = await authenticateRequest(c.req.header('authorization'), undefined, c.req.raw);
  if (!auth) return c.json({ error: 'unauthorized' }, 401);
  c.set('auth' as never, auth as never); await next();
});
app.route('/v1/sandboxes', sandboxesRoute);
const list = async (query = '?paginated=true&limit=50&regions=local') => app.request('/v1/sandboxes' + query, { headers: { authorization: `Bearer ${token}` } });
beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(); org = await makeOrg(pg); foreign = await makeOrg(pg); tpl = await makeTemplate(pg);
  id = await makeSandbox(pg, { orgId: org, templateId: tpl });
  other = await makeSandbox(pg, { orgId: foreign, templateId: tpl });
  await pg`INSERT INTO api_keys(id,org_id,prefix,hash,scopes,name) VALUES
    (${keyId},${org},${`pt_live_${pub}`},${await sha256Hex(token)},${pg.json(['sandboxes:read'])},'list opening test')`;
});
afterAll(async () => {
  if (!pg) return;
  await pg`DELETE FROM api_keys WHERE id=${keyId}`;
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (${id},${other},${pooled || id})`;
  await pg`DELETE FROM sandboxes WHERE id IN (${id},${other},${pooled || id})`;
  await pg`DELETE FROM templates WHERE id=${tpl}`;
  await cleanupOrg(pg,org); await cleanupOrg(pg,foreign); await pg.end();
});
dbTest('authenticated first LIST page shares its round trip with the org gate', async () => {
  await list(); // pool/module warmup, authenticatable key cached
  _resetOrgTombstoneCache();
  const { result, rt, stmts } = await roundTrips(() => list(), 30);
  expect(result.status).toBe(200);
  const body = await result.json() as any;
  expect(body.rows.map((r: any) => r.id)).toEqual([id]); expect(body.total).toBe(1);
  expect(body.rows[0]).toHaveProperty('live_resize'); expect(body.rows[0]).toHaveProperty('scratch_disk');
  expect(rt, stmts.map(s => `d${s.depth} ${s.sql}`).join('\n')).toBe(1);
  expect(stmts.filter(s => s.sql.startsWith('select "id", "name", "org_id"')), JSON.stringify(stmts)).toHaveLength(1);
});
dbTest('filtered and offset pages keep their own route query, not the speculative page', async () => {
  const offset = await list('?paginated=true&limit=50&offset=1&regions=local');
  expect(await offset.json()).toMatchObject({ rows: [], total: 1 });
  const filtered = await list('?paginated=true&state=deleted&regions=local');
  expect(await filtered.json()).toMatchObject({ rows: [], total: 0 });
});
dbTest('a tombstoned org never consumes or returns the speculative inventory', async () => {
  await pg`INSERT INTO org_tombstones(org_id) VALUES (${org})`;
  __clearAuthCacheForTests(); _resetOrgTombstoneCache();
  try { expect((await list()).status).toBe(401); }
  finally { await pg`DELETE FROM org_tombstones WHERE org_id=${org}`; __clearAuthCacheForTests(); _resetOrgTombstoneCache(); }
});
dbTest('a speculative annotation failure falls back to the ordinary page query', async () => {
  // The no-op implementation omits arguments, but drivers call the Logger
  // interface. Type the interception at that public contract.
  const logger: Logger = NoopLogger.prototype, original = logger.logQuery;
  let failures = 0;
  logger.logQuery = function(query, params) {
    if (!failures && query.includes('json_agg(annotation)')) {
      failures++; throw new Error('injected speculative projection failure');
    }
    return original.call(this, query, params);
  };
  try {
    const result = await list(); expect(result.status).toBe(200);
    expect((await result.json() as any).rows.map((r: any) => r.id)).toEqual([id]);
    expect(failures).toBe(1);
  } finally { logger.logQuery = original; }
});
dbTest('a request burst preserves org-scoped pages and rendering', async () => {
  for (const result of await Promise.all(Array.from({ length: 4 }, () => list()))) {
    expect(result.status).toBe(200);
    const page = await result.json() as any;
    expect(page.rows.map((r: any) => r.id)).toEqual([id]);
    expect(page.total).toBe(1);
  }
});
dbTest('route consumes an empty opening and still keeps ordinary rendering/total', async () => {
  await pg`UPDATE sandboxes SET deleted_at=now() WHERE id=${id}`;
  try {
    expect(await (await list()).json()).toMatchObject({ rows: [], total: 0 });
  } finally { await pg`UPDATE sandboxes SET deleted_at=NULL WHERE id=${id}`; }
});
dbTest('the speculative first page hides the org\'s warm-pool browsers, as every later page does', async () => {
  pooled = await makeSandbox(pg, { orgId: org, templateId: tpl });
  await pg`UPDATE sandboxes SET metadata = ${pg.json({ pool: 'true' })} WHERE id = ${pooled}`;
  try {
    await list();   // the cached key, as the round-trip test does
    const { result, stmts } = await roundTrips(() => list(), 30);
    const body = await result.json() as any;
    expect(body.rows.map((r: any) => r.id)).toEqual([id]);
    expect(body.total).toBe(1);
    expect(stmts.filter(s => s.sql.startsWith('select "id", "name", "org_id"')), JSON.stringify(stmts)).toHaveLength(1);
    const offset = await list('?paginated=true&limit=50&offset=0&regions=local');
    expect(await offset.json()).toMatchObject({ total: 1 });
  } finally {
    await pg`UPDATE sandboxes SET deleted_at = now() WHERE id = ${pooled}`;
  }
});
